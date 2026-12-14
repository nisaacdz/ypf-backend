/**
 * YPF Pulse run area: registry safety (SSRF), the checker's two-failures rule, maintenance, status posts and the public
 * status document, credits and expiries, jobs and heartbeats, integrity checks, the signed deploy webhook, on-call and runbooks.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import request from "supertest";
import { eq, inArray, sql } from "drizzle-orm";
import server from "@/configs/server";
import dbClient from "@/configs/db";
import { AuditEvents, OutboxEvents } from "@/modules/core/db/schema";
import { PulseCheckResults, PulseProviders, PulseServices } from "@/modules/pulse/db/schema";
import { PulseRoles } from "@/modules/pulse/public";
import { registerAlertSink } from "@/modules/pulse/services/alertHub";
import { checkService, nextState } from "@/modules/pulse/services/run/checker";
import { addressClass } from "@/modules/pulse/services/run/netSafety";
import { seedRunDefaults } from "@/modules/pulse/services/run/seed";
import { onCallFor, escalationChain, weekStartOf } from "@/modules/pulse/services/run/oncall";
import { sign } from "@/modules/pulse/services/run/deploys";
import { syncExpiryAlerts } from "@/modules/pulse/services/run/expiry";
import { sweepHeartbeats } from "@/modules/pulse/services/run/heartbeats";
import { makeKit, inDays } from "../pulseHelpers";

const kit = makeKit("pulse-run", "Run");
const api = kit.api;
const raised: { key: string; severity: string }[] = [];
const resolved: string[] = [];
let lead: Awaited<ReturnType<typeof kit.person>>, engineer: Awaited<ReturnType<typeof kit.person>>, other: Awaited<ReturnType<typeof kit.person>>, outsider: Awaited<ReturnType<typeof kit.person>>, board: Awaited<ReturnType<typeof kit.person>>, analyst: Awaited<ReturnType<typeof kit.person>>;
let target: http.Server, port = 0, mode: "ok" | "fail" = "ok";
const audit = async (action: string) => (await dbClient.db.select().from(AuditEvents).where(eq(AuditEvents.action, action))).length;

beforeAll(async () => {
  registerAlertSink({ raise: async (i) => void raised.push({ key: i.dedupeKey, severity: i.severity }), resolve: async (k) => void resolved.push(k) });
  await seedRunDefaults();
  lead = await kit.person("lead", { grant: [PulseRoles.LEAD] });
  analyst = await kit.person("analyst", { grant: [PulseRoles.ANALYST] });
  engineer = await kit.person("eng", { grant: [PulseRoles.ENGINEER] });
  other = await kit.person("eng2", { grant: [PulseRoles.ENGINEER] });
  board = await kit.person("board", { grant: [PulseRoles.BOARD_VIEWER] });
  outsider = await kit.person("nobody");
  target = http.createServer((req, res) => { res.statusCode = mode === "ok" ? 200 : 500; res.end(req.url === "/page" ? "welcome to ypf" : "ok"); });
  await new Promise<void>((r) => target.listen(0, "127.0.0.1", r));
  port = (target.address() as AddressInfo).port;
});
afterAll(async () => {
  target.close();
  await dbClient.db.delete(PulseServices).where(sql`${PulseServices.key} LIKE ${`t${kit.tag}%`}`);
  await dbClient.db.execute(sql`DELETE FROM pulse.oncall WHERE primary_id IN (SELECT id FROM core.constituents WHERE email LIKE 'pulse-run-%')`);
  await dbClient.db.execute(sql`DELETE FROM pulse.runbooks WHERE slug LIKE ${`t${kit.tag}%`} OR title LIKE ${`%${kit.tag}%`}`);
  if (kit.made.length) await dbClient.db.execute(sql`DELETE FROM core.constituents WHERE id IN (${sql.join(kit.made.map((i) => sql`${i}::uuid`), sql`, `)})`).catch(() => undefined);
});

const svcBody = (key: string, over: object = {}) => ({ key: `t${kit.tag}${key}`, name: `Test ${key}`, app: "Platform", kind: "web", url: `http://127.0.0.1:${port}`, internal: true, checks: [{ kind: "http", target: "/", primary: true }], ...over });

describe("Pulse run: permissions", () => {
  it("is for the technical team only", async () => {
    for (const p of [outsider, board]) await api(p).get("/services").expect(403);
    await api(engineer).get("/services").expect(200);
    await api(engineer).get("/overview").expect(200);
    await api(engineer).put(`/oncall/weeks/${weekStartOf(new Date())}`, { primary: lead.id, backup: engineer.id }).expect(403);
    await api(engineer).post("/deploy-hooks", { app: "Finance", env: "production" }).expect(403);
    await request(server).get("/api/v1/pulse/services").expect(401);
  });
});

describe("Pulse run: registry safety", () => {
  it("classifies addresses", () => {
    expect(addressClass("8.8.8.8")).toBe("public");
    for (const ip of ["10.0.0.1", "192.168.1.5", "172.16.0.1", "127.0.0.1", "::1", "fd00::1"]) expect(addressClass(ip)).toBe("private");
    for (const ip of ["169.254.169.254", "0.0.0.0", "fe80::1", "224.0.0.1", "::ffff:169.254.169.254"]) expect(addressClass(ip)).toBe("never");
  });
  it("refuses private, link-local, odd-port and non-http addresses", async () => {
    for (const url of ["http://10.0.0.5", "http://localhost:3000", "http://169.254.169.254/latest", "ftp://example.org", "https://u:p@example.org", "http://example.org:5432"]) {
      await api(engineer).post("/services", svcBody("bad", { url, internal: false })).expect(422);
    }
    await api(engineer).post("/services", svcBody("int", { internal: true })).expect(403); // only lead/analyst flag internal
    await api(lead).post("/services", svcBody("meta", { url: "http://169.254.169.254" })).expect(422); // never, even internal
    await api(lead).post("/services", svcBody("path", { checks: [{ kind: "http", target: "//evil.example" }] })).expect(422);
    await api(engineer).post("/services", svcBody("ok", { url: "https://example.org", internal: false, checks: [{ kind: "http", target: "/", primary: true }] })).expect(201);
  });
  it("a check never follows a name to a private address unless the service is internal", async () => {
    const [s] = await dbClient.db.insert(PulseServices).values({ key: `t${kit.tag}ext`, name: "Ext", app: "Platform", kind: "web", url: `http://localhost:${port}`, internal: false }).returning();
    await dbClient.db.execute(sql`INSERT INTO pulse.checks (service_id, kind, target, primary_check) VALUES (${s.id}::uuid, 'http', '/', true)`);
    const out = await checkService(s.id);
    expect(out.results[0].ok).toBe(false);
    expect(out.results[0].detail).toMatch(/private/);
  });
  it("engineers manage only their own services; every change is audited", async () => {
    const mine = (await api(engineer).post("/services", svcBody("mine", { internal: false, url: "https://example.org" })).expect(201)).body.data.id;
    await api(other).patch(`/services/${mine}`, { name: "Hijack" }).expect(403);
    await api(engineer).patch(`/services/${mine}`, { name: "Mine renamed" }).expect(200);
    await api(analyst).patch(`/services/${mine}`, { p95TargetMs: 900 }).expect(200);
    await api(engineer).del(`/services/${mine}`).expect(403);
    await api(lead).del(`/services/${mine}`).expect(200);
    expect(await audit("service.registered")).toBeGreaterThan(0);
    expect(await audit("service.removed")).toBeGreaterThan(0);
  });
});

describe("Pulse run: checker", () => {
  it("applies the state rules", () => {
    const t0 = new Date("2026-01-01");
    const up = { state: "up" as const, failures: 0, since: t0 };
    const one = nextState(up, { ok: false, latencies: [], p95TargetMs: 100, inMaintenance: false });
    expect(one.state).toBe("up");
    expect(nextState(one, { ok: false, latencies: [], p95TargetMs: 100, inMaintenance: false }).state).toBe("down");
    expect(nextState(up, { ok: true, latencies: [200, 200, 200, 200, 50], p95TargetMs: 100, inMaintenance: false }).state).toBe("degraded");
    expect(nextState(up, { ok: true, latencies: [200, 50, 60, 70, 80], p95TargetMs: 100, inMaintenance: false }).state).toBe("up");
    expect(nextState(up, { ok: false, latencies: [], p95TargetMs: 100, inMaintenance: true }).state).toBe("maintenance");
  });
  it("needs two failures in a row to go down, raises one alert, and resolves on recovery", async () => {
    const id = (await api(lead).post("/services", svcBody("live", { checks: [{ kind: "http", target: "/", primary: true }, { kind: "http", target: "/page", expectText: "welcome" }] })).expect(201)).body.data.id;
    mode = "ok";
    expect((await checkService(id)).state).toBe("up");
    mode = "fail";
    expect((await checkService(id)).state).toBe("up"); // one blip
    expect(raised.filter((r) => r.key.endsWith("live:down"))).toHaveLength(0);
    expect((await checkService(id)).state).toBe("down");
    expect(raised.filter((r) => r.key.endsWith("live:down"))).toHaveLength(1);
    mode = "ok";
    expect((await checkService(id)).state).toBe("up");
    expect(resolved).toContain(`service:t${kit.tag}live:down`);
    const detail = (await api(engineer).get(`/services/${id}`).expect(200)).body.data.service;
    expect(detail.checks).toHaveLength(2);
    expect(detail.uptime.h24).toBeLessThan(100);
    const now = (await api(engineer).post(`/services/${id}/check`).expect(200)).body.data;
    expect(now.state).toBe("up");
  });
  it("silences alerts during maintenance and cancels it", async () => {
    const id = (await api(lead).post("/services", svcBody("maint")).expect(201)).body.data.id;
    const start = new Date(Date.now() - 60_000).toISOString();
    const end = new Date(Date.now() + 3_600_000).toISOString();
    await api(lead).post("/maintenance", { serviceId: id, startsAt: end, endsAt: start, message: "Upgrading the thing" }).expect(422);
    await api(lead).post("/maintenance", { serviceId: id, startsAt: start, endsAt: end, message: "short" }).expect(400);
    await api(other).post("/maintenance", { serviceId: id, startsAt: start, endsAt: end, message: "Not my service at all" }).expect(403);
    const m = (await api(lead).post("/maintenance", { serviceId: id, startsAt: start, endsAt: end, message: "Upgrading the database" }).expect(201)).body.data;
    mode = "fail";
    await checkService(id); const out = await checkService(id);
    mode = "ok";
    expect(out.state).toBe("maintenance");
    expect(raised.filter((r) => r.key.endsWith("maint:down"))).toHaveLength(0);
    const pub = (await request(server).get("/api/v1/pulse-public/status").expect(200)).body.data;
    expect(pub.maintenance.some((x: { id: string; active: boolean }) => x.id === m.id && x.active)).toBe(true);
    await api(lead).del(`/maintenance/${m.id}`).expect(200);
    expect((await api(lead).get("/services").expect(200)).body.data.maintenance.some((x: { id: string }) => x.id === m.id)).toBe(false);
  });
  it("computes uptime windows and the error budget from stored results", async () => {
    const id = (await api(lead).post("/services", svcBody("slo", { uptimeTarget: 99.9 })).expect(201)).body.data.id;
    const [c] = await dbClient.db.execute(sql`SELECT id FROM pulse.checks WHERE service_id = ${id}::uuid`) as unknown as { id: string }[];
    const rowsIn = [...Array(98).fill(true), false, false].map((ok) => ({ checkId: c.id, serviceId: id, ok, latencyMs: 50, at: new Date(Date.now() - 5 * 3_600_000) }));
    await dbClient.db.insert(PulseCheckResults).values(rowsIn);
    const s = (await api(lead).get(`/services/${id}`).expect(200)).body.data.service;
    expect(s.uptime.h24).toBe(98);
    expect(s.slo.usedMinutes).toBe(2);
    expect(s.slo.meeting).toBe(false);
    expect(s.days.slice(-2)).toContain(98); // 5 hours ago is yesterday for the first 5 hours of the (UTC) day
  });
});

describe("Pulse run: status posts", () => {
  it("keeps technical detail off, and shows only public posts to the world", async () => {
    const svc = (await api(lead).get("/services").expect(200)).body.data.services[0].id;
    const post = { title: "Studio is slow", state: "investigating", services: [svc], body: "We are looking into it now.", public: true };
    await api(engineer).post("/status/posts", post).expect(403);
    await api(lead).post("/status/posts", { ...post, body: "Error ECONN at 10.1.1.1 on postgres" }).expect(422);
    const id = (await api(lead).post("/status/posts", post).expect(201)).body.data.id;
    await api(lead).post("/status/posts", { ...post, title: "Internal only note", public: false }).expect(201);
    await api(lead).post(`/status/posts/${id}/updates`, { state: "resolved", body: "Fixed. Everything is working again." }).expect(200);
    const pub = (await request(server).get("/api/v1/pulse-public/status").expect(200)).body.data;
    const titles = [...pub.incidents, ...pub.recent].map((p: { title: string }) => p.title);
    expect(titles).toContain("Studio is slow");
    expect(titles).not.toContain("Internal only note");
    expect(JSON.stringify(pub)).not.toMatch(/127\.0\.0\.1|localhost|https?:\/\//);
    expect(await audit("status.posted")).toBeGreaterThan(0);
  });
});

describe("Pulse run: credits and expiries", () => {
  it("estimates SMS from recorded top-ups, validates thresholds, and asks Finance", async () => {
    const list = async () => (await api(engineer).get("/credits").expect(200)).body.data;
    const sms = (await list()).providers.find((p: { key: string }) => p.key === "sms");
    expect(sms.known).toBe(false);
    await api(engineer).post(`/providers/${sms.id}/topups`, { units: -5 }).expect(400);
    await api(engineer).post(`/providers/${sms.id}/topups`, { units: 6000, amount: 600 }).expect(201);
    const after = (await list()).providers.find((p: { key: string }) => p.key === "sms");
    expect(after.known).toBe(true);
    expect(after.estimated).toBe(true);
    expect(after.balance).toBeGreaterThan(5000);
    await api(engineer).put(`/providers/${sms.id}/thresholds`, { warnDays: 2, criticalDays: 5 }).expect(400);
    await api(engineer).put(`/providers/${sms.id}/thresholds`, { warnDays: 10, criticalDays: 3 }).expect(200);
    await api(engineer).post(`/providers/${sms.id}/request-topup`, { amount: "abc" }).expect(400);
    const ref = (await api(engineer).post(`/providers/${sms.id}/request-topup`, { amount: "600.00" }).expect(201)).body.data.ref;
    expect(ref).toMatch(/^PULSE-TU-\d{4}$/);
    expect((await dbClient.db.select().from(OutboxEvents).where(eq(OutboxEvents.eventType, "pulse.topup.requested"))).length).toBeGreaterThan(0);
    expect((await list()).providers.find((p: { key: string }) => p.key === "sms").extra["Top-up requested"]).toContain(ref);
    const ai = (await list()).providers.find((p: { key: string }) => p.key === "ai_studio");
    await api(engineer).post(`/providers/${ai.id}/topups`, { units: 5 }).expect(422);
  });
  it("says Paystack is not connected when its balance can't be read", async () => {
    const f = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 401 }));
    await dbClient.db.update(PulseProviders).set({ updatedAt: new Date() }).where(eq(PulseProviders.key, "paystack"));
    const p = (await api(engineer).get("/credits").expect(200)).body.data.providers.find((x: { key: string }) => x.key === "paystack");
    f.mockRestore();
    expect(p.connected).toBe(false);
    expect(p.note).toMatch(/refused/);
    expect(p.f.level).toBe("unknown");
  });
  it("keeps the expiry calendar and warns at 30, 7 and 1 day", async () => {
    await api(engineer).post("/expiries", { kind: "api_key", name: "x", expiresAt: inDays(5) }).expect(400);
    const e = (await api(engineer).post("/expiries", { kind: "api_key", name: `Rotate key ${kit.tag}`, expiresAt: inDays(5) }).expect(201)).body.data;
    expect(raised.some((r) => r.key === `expiry:${e.id}:7` && r.severity === "high")).toBe(true);
    await api(engineer).post(`/expiries/${e.id}/renew`, { expiresAt: inDays(2) }).expect(422);
    await api(engineer).post(`/expiries/${e.id}/renew`, { expiresAt: inDays(200) }).expect(200);
    await syncExpiryAlerts();
    expect(resolved).toContain(`expiry:${e.id}:7`);
    const [auto] = await dbClient.db.execute(sql`INSERT INTO pulse.expiries (kind, name, expires_at, source, host) VALUES ('certificate', ${`Cert ${kit.tag}`}, now() + interval '3 days', 'auto', ${`h${kit.tag}.test`}) RETURNING id`) as unknown as { id: string }[];
    await api(engineer).post(`/expiries/${auto.id}/renew`, { expiresAt: inDays(300) }).expect(409);
    await dbClient.db.execute(sql`DELETE FROM pulse.expiries WHERE id IN (${e.id}::uuid, ${auto.id}::uuid)`);
  });
});

describe("Pulse run: jobs, backups and integrity", () => {
  it("accepts check-ins with the right secret only, and raises a missed-job alarm", async () => {
    const made = (await api(engineer).post("/jobs/heartbeats", { name: `Nightly sync ${kit.tag}`, schedule: "Every night", everyMin: 60, graceMin: 0 }).expect(201)).body.data;
    expect(made.secret).toMatch(/^pcs_/);
    const url = `/api/v1/pulse-public/checkin/${made.key}`;
    await request(server).post(url).send({}).expect(401);
    await request(server).post(url).set("x-checkin-secret", "pcs_wrong").send({}).expect(401);
    await request(server).post(url).set("x-checkin-secret", made.secret).send({ ok: true, data: { rows: 12 } }).expect(200);
    let beat = (await api(engineer).get("/jobs").expect(200)).body.data.heartbeats.find((h: { key: string }) => h.key === made.key);
    expect(beat.state).toBe("ok");
    expect(beat.data.rows).toBe("12");
    await dbClient.db.execute(sql`UPDATE pulse.heartbeats SET last_at = now() - interval '3 hours' WHERE key = ${made.key}`);
    await sweepHeartbeats();
    expect(raised.some((r) => r.key === `heartbeat:${made.key}`)).toBe(true);
    beat = (await api(engineer).get("/jobs").expect(200)).body.data.heartbeats.find((h: { key: string }) => h.key === made.key);
    expect(beat.state).toBe("late");
    await api(engineer).post(`/jobs/heartbeats/${made.key}/run`).expect(409); // runs elsewhere
    const rot = (await api(engineer).post(`/jobs/heartbeats/${made.key}/rotate`).expect(200)).body.data;
    await request(server).post(url).set("x-checkin-secret", made.secret).send({}).expect(401);
    await request(server).post(url).set("x-checkin-secret", rot.secret).send({}).expect(200);
    await dbClient.db.execute(sql`DELETE FROM pulse.heartbeats WHERE key = ${made.key}`);
  });
  it("reads the backup from system_backups and records restore tests", async () => {
    await dbClient.db.execute(sql`INSERT INTO app.system_backups (trigger, status, size_bytes, blob_container, started_at, finished_at) VALUES ('SCHEDULED', 'SUCCESS', 5242880, 'backups', now() - interval '30 hours', now() - interval '30 hours')`);
    const beats = (await api(engineer).get("/jobs").expect(200)).body.data.heartbeats;
    const bk = beats.find((h: { kind: string }) => h.kind === "backup");
    // The allowed age comes from the real schedule (twice the rhythm plus slack), not a fixed 26 hours.
    const rhythm = (await api(engineer).get("/jobs").expect(200)).body.data.backupRhythm;
    expect(rhythm).toMatchObject({ overridden: false, derivedMaxAgeMin: rhythm.everyMin * 2 + 120 });
    expect(bk.state).toBe(rhythm.maxAgeMin < 30 * 60 ? "late" : "ok");
    expect(bk.data.Size).toBe("5.0 MB");
    await api(board).put("/jobs/backup-threshold", { maxAgeHours: 24 }).expect(403);
    await api(engineer).put("/jobs/backup-threshold", { maxAgeHours: 0 }).expect(400);
    const set = (await api(engineer).put("/jobs/backup-threshold", { maxAgeHours: 24 }).expect(200)).body.data;
    expect(set).toMatchObject({ overridden: true, maxAgeMin: 1440 });
    const after = (await api(engineer).get("/jobs").expect(200)).body.data;
    expect(after.heartbeats.find((h: { kind: string }) => h.kind === "backup").state).toBe("late");
    expect(after.heartbeats.find((h: { kind: string }) => h.kind === "backup").schedule).toContain("set by hand");
    expect((await api(engineer).put("/jobs/backup-threshold", { maxAgeHours: null }).expect(200)).body.data.overridden).toBe(false);
    expect(await audit("backup.threshold_set")).toBeGreaterThan(1);
    await api(engineer).post("/jobs/drills", { minutes: 0, ok: true }).expect(400);
    await api(engineer).post("/jobs/drills", { minutes: 22, ok: true, note: "Row counts matched" }).expect(201);
    expect((await api(engineer).get("/jobs").expect(200)).body.data.drills[0]).toMatchObject({ minutes: 22, ok: true });
    await dbClient.db.execute(sql`DELETE FROM app.system_backups WHERE blob_container = 'backups' AND size_bytes = 5242880`);
  });
  it("refuses to retry a job that isn't on the safe list", async () => {
    await api(engineer).post("/jobs/failed/00000000-0000-4000-8000-000000000000/retry").expect(404);
  });
  it("runs the integrity checks and keeps history", async () => {
    await api(board).post("/jobs/integrity/run").expect(403);
    const r = (await api(lead).post("/jobs/integrity/run").expect(200)).body.data as { name: string; ok: boolean }[];
    expect(r.map((x) => x.name).sort()).toEqual(["audit_chain", "trial_balance"]);
    expect(r.find((x) => x.name === "audit_chain")!.ok).toBe(true);
    const j = (await api(lead).get("/jobs").expect(200)).body.data;
    expect(j.integrity.length).toBe(2);
    expect(j.integrityHistory.length).toBeGreaterThanOrEqual(2);
  });
});

describe("Pulse run: releases", () => {
  const post = (secret: string, body: object, opts: { ts?: string; sig?: string } = {}) => {
    const raw = JSON.stringify(body);
    const ts = opts.ts ?? String(Math.floor(Date.now() / 1000));
    return request(server).post("/api/v1/pulse-public/deploys").set("content-type", "application/json").set("x-pulse-timestamp", ts).set("x-pulse-signature", opts.sig ?? sign(secret, ts, raw)).send(raw);
  };
  it("accepts a signed deploy once, refuses forgeries, and stores the secret encrypted", async () => {
    await api(engineer).post("/deploy-hooks", { app: "People", env: "production" }).expect(403);
    const hook = (await api(analyst).post("/deploy-hooks", { app: "People", env: "production" }).expect(201)).body.data;
    expect(hook.secret).toMatch(/^pdh_/);
    const [stored] = await dbClient.db.execute(sql`SELECT secret_enc FROM pulse.deploy_hooks WHERE app = 'People' AND env = 'production'`) as unknown as { secret_enc: string }[];
    expect(stored.secret_enc).not.toContain(hook.secret);
    expect(JSON.stringify((await api(lead).get("/deploy-hooks").expect(200)).body.data)).not.toContain(hook.secret);
    const body = { app: "People", env: "production", version: `v${kit.tag}`, commit: "abcdef1234567", actor: "gabby-tech1", note: "Leave balances fix" };
    expect((await post(hook.secret, body).expect(201)).body.data.recorded).toBe(true);
    expect((await post(hook.secret, body).expect(200)).body.data.recorded).toBe(false); // retried by CI: no duplicate
    await post("pdh_wrong", body).expect(401);
    await post(hook.secret, { ...body, version: "v2" }, { sig: sign(hook.secret, "1", "x") }).expect(401);
    await post(hook.secret, { ...body, version: "v3" }, { ts: String(Math.floor(Date.now() / 1000) - 3600) }).expect(401);
    await post(hook.secret, { ...body, app: "Studio", version: "v4" }).expect(401); // no secret for that app
    await post(hook.secret, { ...body, commit: "not hex!" }).expect(400);
    const rel = (await api(engineer).get("/releases").expect(200)).body.data;
    const d = rel.deploys.find((x: { version: string }) => x.version === `v${kit.tag}`);
    expect(d).toMatchObject({ app: "People", actor: "gabby-tech1", commit: "abcdef1" });
    expect(rel.timeline.some((t: { kind: string; app: string }) => t.kind === "deploy" && t.app === "People")).toBe(true);
    expect(await audit("deploy.recorded")).toBeGreaterThan(0);
  });
});

describe("Pulse run: on-call and runbooks", () => {
  it("sets the rota with the right checks and exposes onCallFor for alert routing", async () => {
    const week = weekStartOf(new Date());
    const base = { primary: engineer.id, backup: other.id };
    await api(lead).put(`/oncall/weeks/${week}`, { ...base, backup: engineer.id }).expect(422);
    await api(lead).put(`/oncall/weeks/${week}`, { ...base, backup: outsider.id }).expect(422);
    await api(lead).put(`/oncall/weeks/${weekStartOf(new Date(Date.now() - 14 * 86_400_000))}`, base).expect(422);
    await api(lead).put("/oncall/weeks/2026-01-01", base).expect(422);
    await api(lead).put(`/oncall/weeks/${week}`, base).expect(200);
    expect(await onCallFor()).toMatchObject({ primary: engineer.id, backup: other.id });
    const chain = await escalationChain();
    expect(chain.map((c) => c.afterMinutes)).toEqual([0, 15, 30]);
    expect(chain[2].people).toContain(lead.id);
    const o = (await api(engineer).get("/oncall").expect(200)).body.data;
    expect(o.weeks.find((w: { weekStart: string }) => w.weekStart === week).primary).toBe(engineer.id);
    expect(await audit("oncall.set")).toBeGreaterThan(0);
  });
  it("creates and edits runbooks", async () => {
    await api(board).put("/runbooks", { title: `Fix ${kit.tag}`, steps: ["one"] }).expect(403);
    await api(engineer).put("/runbooks", { title: `Fix ${kit.tag}`, steps: ["", " "] }).expect(400);
    const rb = (await api(engineer).put("/runbooks", { title: `Fix ${kit.tag}`, steps: ["Restart it", "Check it"], services: ["api"] }).expect(200)).body.data;
    expect(rb.steps).toHaveLength(2);
    const again = (await api(engineer).put("/runbooks", { slug: rb.slug, title: `Fix ${kit.tag}`, steps: ["Only step"] }).expect(200)).body.data;
    expect(again.slug).toBe(rb.slug);
    expect((await api(engineer).get(`/runbooks/${rb.slug}`).expect(200)).body.data.steps).toEqual(["Only step"]);
    await api(engineer).put("/runbooks", { slug: "nope-nope", title: "Does not exist", steps: ["x"] }).expect(404);
  });
});
