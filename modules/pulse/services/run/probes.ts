/** The checks themselves: web address, deep health, certificate, database, cache and queue. Each returns a ProbeResult and never throws. */
import http from "node:http";
import https from "node:https";
import tls from "node:tls";
import { sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import redisClient from "@/configs/redis";
import variables from "@/configs/env";
import { guardedLookup, parseServiceUrl } from "./netSafety";
import { queueStats } from "./queues";

export interface ProbeResult { ok: boolean; latencyMs: number | null; statusCode?: number; error?: string; detail: string; /** TLS: when the certificate ends. */ certExpiresAt?: Date }
export interface ProbeSpec { kind: string; target: string; expectStatus: number | null; expectText: string | null; timeoutMs: number; useHealthToken: boolean }
export interface ProbeService { url: string | null; internal: boolean }

const MAX_BODY = 64 * 1024;
const secs = (ms: number) => `${ms.toLocaleString("en-GB")} ms`;

function request(url: URL, internal: boolean, timeoutMs: number, headers: Record<string, string>): Promise<{ status: number; body: string; ms: number }> {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const lib = url.protocol === "https:" ? https : http;
    const req = lib.request(url, { method: "GET", headers: { "user-agent": "YPF-Pulse-Checker/1.0", accept: "*/*", ...headers }, lookup: guardedLookup(internal) as never, agent: false, timeout: timeoutMs }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (c: Buffer) => { size += c.length; if (size <= MAX_BODY) chunks.push(c); else res.destroy(); });
      const done = () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8"), ms: Date.now() - t0 });
      res.on("end", done);
      res.on("close", done);
      res.on("error", () => done());
    });
    req.on("timeout", () => req.destroy(Object.assign(new Error(`No answer within ${timeoutMs / 1000} s`), { code: "ETIMEDOUT" })));
    req.on("error", reject);
    req.end();
  });
}

const plainError = (e: unknown): string => {
  const x = e as NodeJS.ErrnoException;
  if (x.code === "EPRIVATE") return x.message;
  if (x.code === "ENOTFOUND") return "The name doesn't resolve (DNS)";
  if (x.code === "ECONNREFUSED") return "Connection refused";
  if (x.code === "ETIMEDOUT" || /No answer/.test(x.message)) return x.message.startsWith("No answer") ? x.message : "No answer in time";
  if (x.code === "ECONNRESET") return "Connection dropped";
  if (/certificate|self.signed|SSL|TLS/i.test(x.message)) return "The certificate was refused";
  return (x.message || "Failed").slice(0, 160);
};

export async function httpProbe(svc: ProbeService, spec: ProbeSpec): Promise<ProbeResult> {
  if (!svc.url) return { ok: false, latencyMs: null, detail: "No address set", error: "No address set" };
  try {
    const path = spec.target || "/";
    if (!/^\/(?!\/)/.test(path)) throw new Error("A check path must start with a single /");
    const url = parseServiceUrl(`${new URL(svc.url).origin}${path}`, svc.internal);
    const headers: Record<string, string> = {};
    const token = variables.security.healthToken;
    if (spec.useHealthToken && token) headers["x-health-token"] = token;
    const r = await request(url, svc.internal, spec.timeoutMs, headers);
    const statusOk = spec.expectStatus ? r.status === spec.expectStatus : r.status >= 200 && r.status < 400;
    if (!statusOk) {
      const why = spec.kind === "deep" ? deepDetail(r.body, r.ms) : null;
      return { ok: false, latencyMs: r.ms, statusCode: r.status, error: why ? `Answered ${r.status}: ${why}` : `Answered ${r.status}`, detail: why ? `Answered ${r.status}: ${why}` : `Answered ${r.status} (expected ${spec.expectStatus ?? "200 to 399"}) in ${secs(r.ms)}` };
    }
    if (spec.expectText && !r.body.includes(spec.expectText)) return { ok: false, latencyMs: r.ms, statusCode: r.status, error: "The page didn't contain the expected text", detail: `${r.status} in ${secs(r.ms)}, but the expected text is missing` };
    let detail = `${r.status} in ${secs(r.ms)}`;
    if (spec.kind === "deep") detail = deepDetail(r.body, r.ms) ?? detail;
    return { ok: true, latencyMs: r.ms, statusCode: r.status, detail };
  } catch (e) {
    const msg = plainError(e);
    return { ok: false, latencyMs: null, error: msg, detail: msg };
  }
}

/** "db ok · redis ok · jobs on time" from the API's /healthz answer. */
function deepDetail(body: string, ms: number): string | null {
  try {
    const j = JSON.parse(body) as { data?: { checks?: { name: string; ok: boolean }[]; jobsOk?: boolean; jobs?: { overdue: boolean }[] } };
    const parts = (j.data?.checks ?? []).map((c) => `${c.name} ${c.ok ? "ok" : "failing"}`);
    if (j.data?.jobs) parts.push(j.data.jobsOk ? "jobs on time" : `${j.data.jobs.filter((x) => x.overdue).length} job(s) overdue`);
    return parts.length ? `${parts.join(" · ")} · ${secs(ms)}` : null;
  } catch { return null; }
}

/** Reads the certificate a host presents (even an expired one, so the check can say so). */
export function tlsProbe(svc: ProbeService, spec: ProbeSpec): Promise<ProbeResult> {
  return new Promise((resolve) => {
    let u: URL;
    try { u = parseServiceUrl(svc.url ?? "", svc.internal); } catch (e) { return resolve({ ok: false, latencyMs: null, error: (e as Error).message, detail: (e as Error).message }); }
    if (u.protocol !== "https:") return resolve({ ok: true, latencyMs: null, detail: "Not an https address, nothing to read" });
    const host = spec.target || u.hostname;
    const t0 = Date.now();
    const sock = tls.connect({ host: u.hostname, port: Number(u.port || 443), servername: host, rejectUnauthorized: false, lookup: guardedLookup(svc.internal) as never, timeout: spec.timeoutMs }, () => {
      const cert = sock.getPeerCertificate();
      const trusted = sock.authorized;
      const err = sock.authorizationError ? String(sock.authorizationError) : null;
      sock.end();
      if (!cert || !cert.valid_to) return resolve({ ok: false, latencyMs: Date.now() - t0, error: "No certificate", detail: "The host presented no certificate" });
      const ends = new Date(cert.valid_to);
      const days = Math.floor((ends.getTime() - Date.now()) / 86_400_000);
      const ok = trusted && days >= 0;
      resolve({ ok, latencyMs: Date.now() - t0, certExpiresAt: ends, error: ok ? undefined : err ?? "Certificate expired", detail: ok ? `Certificate valid for ${days} day${days === 1 ? "" : "s"}` : days < 0 ? `Certificate expired ${-days} day(s) ago` : `Certificate not trusted (${err})` });
    });
    sock.on("timeout", () => { sock.destroy(); resolve({ ok: false, latencyMs: null, error: "No answer in time", detail: "No answer in time" }); });
    sock.on("error", (e) => resolve({ ok: false, latencyMs: null, error: plainError(e), detail: plainError(e) }));
  });
}

export async function dbProbe(): Promise<ProbeResult> {
  const t0 = Date.now();
  try {
    const r = (await dbClient.db.execute(sql`SELECT (SELECT count(*) FROM pg_stat_activity WHERE datname = current_database()) AS conns, current_setting('max_connections')::int AS max`)) as unknown as { conns: string; max: number }[];
    const ms = Date.now() - t0;
    return { ok: true, latencyMs: ms, detail: `${secs(ms)} · ${r[0].conns} of ${r[0].max} connections` };
  } catch (e) { return { ok: false, latencyMs: null, error: plainError(e), detail: plainError(e) }; }
}

export async function redisProbe(): Promise<ProbeResult> {
  const r = (redisClient as unknown as { _redis?: { ping: () => Promise<string> } })._redis;
  if (!r) return { ok: true, latencyMs: null, detail: "Redis isn't configured here, so nothing to check" };
  const t0 = Date.now();
  try { await Promise.race([r.ping(), new Promise((_, rej) => setTimeout(() => rej(new Error("No answer in time")), 3000))]); const ms = Date.now() - t0; return { ok: true, latencyMs: ms, detail: `PING ${secs(ms)}` }; }
  catch (e) { return { ok: false, latencyMs: null, error: plainError(e), detail: plainError(e) }; }
}

/** Workers: unhealthy when the oldest waiting job is over 15 minutes old. The "response time" is that age in ms. */
export async function queueProbe(): Promise<ProbeResult> {
  try {
    const stats = await queueStats();
    const worst = stats.reduce((a, s) => (s.oldestSec > a.oldestSec ? s : a), { name: "", oldestSec: 0, waiting: 0 } as { name: string; oldestSec: number; waiting: number });
    const waiting = stats.reduce((n, s) => n + s.waiting, 0);
    const ok = worst.oldestSec <= 15 * 60;
    const detail = waiting === 0 ? "No jobs waiting" : `${waiting} waiting, oldest ${Math.round(worst.oldestSec / 60)} min (${worst.name})`;
    return { ok, latencyMs: worst.oldestSec * 1000, detail, error: ok ? undefined : `A job has waited ${Math.round(worst.oldestSec / 60)} minutes in ${worst.name}` };
  } catch (e) { return { ok: false, latencyMs: null, error: plainError(e), detail: plainError(e) }; }
}

export async function runProbe(svc: ProbeService, spec: ProbeSpec): Promise<ProbeResult> {
  switch (spec.kind) {
    case "http": case "deep": return httpProbe(svc, spec);
    case "tls": return tlsProbe(svc, spec);
    case "db": return dbProbe();
    case "redis": return redisProbe();
    case "queue": return queueProbe();
    default: return { ok: false, latencyMs: null, detail: "Unknown check", error: "Unknown check" };
  }
}
