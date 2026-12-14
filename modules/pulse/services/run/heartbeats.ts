/**
 * Jobs and backups that must happen on time ("dead-man's switches").
 *   pgboss    every scheduled queue is found automatically; "last ran" is its last completed job.
 *   backup    the latest SUCCESS row in app.system_backups. It may be as old as twice the real backup rhythm (read from the
 *             pg-boss schedule of the backup queue) plus two hours; a manual override replaces that (see backupRhythm).
 *   checkin   anything else (a cron on a server, a GitHub Action) calls POST /pulse-public/checkin/:key with its secret.
 * When a job is later than its schedule plus grace, an alert is raised; it clears by itself when the job runs.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { expectedEveryMinutes } from "@/shared/services/healthService";
import { JobNames } from "@/shared/jobs/types/definitions";
import { PulseHeartbeats } from "../../db/schema";
import { raiseAlert, resolveAlert } from "../alertHub";
import { auditPulse, iso, MIN, notFound, rows, slugify, type Caller } from "./common";
import { hasPgBoss, SAFE_RETRY_QUEUES } from "./queues";

export interface HeartbeatDto { id: string; key: string; name: string; schedule: string; everyMin: number; graceMin: number; lastAt: string | null; owner: string; kind: "job" | "backup"; source: string; queue: string | null; state: "ok" | "late"; data: Record<string, string>; runnable: boolean }

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const humanCron = (cron: string): string => {
  const [m = "*", h = "*", dom = "*", , dow = "*"] = cron.trim().split(/\s+/);
  const step = /^\*\/(\d+)$/.exec(m);
  if (m === "*") return "Every minute";
  if (step) return `Every ${step[1]} minutes`;
  if (h === "*") return `Hourly at :${m.padStart(2, "0")}`;
  const times = h.split(",").map((x) => `${x.padStart(2, "0")}:${m.padStart(2, "0")}`).join(" and ");
  if (dom !== "*") return `Monthly on day ${dom} at ${times}`;
  if (dow !== "*" && /^[0-7]$/.test(dow)) return `Weekly on ${DAYS[Number(dow) % 7]} at ${times}`;
  return `Daily at ${times}`;
};
const labelOf = (queue: string) => queue === "database-backup" ? "Backup job (scheduled run)" : queue.replace(/^(hr|pulse|studio|core|finance)\./, "").replace(/[-_.]/g, " ").replace(/^./, (c) => c.toUpperCase());

interface Scheduled { queue: string; cron: string; expectedEveryMinutes: number; lastSucceededAt: Date | null; lastFailedAt: Date | null }
/** Every scheduled queue with its last success and failure (from pg-boss's job and archive tables). */
async function jobHeartbeats(): Promise<Scheduled[]> {
  if (!(await hasPgBoss())) return [];
  const out = await rows<{ name: string; cron: string; ok: Date | null; bad: Date | null }>(sql`
    SELECT s.name, s.cron,
      (SELECT max(j.completed_on) FROM (SELECT completed_on FROM pgboss.job WHERE name = s.name AND state = 'completed' UNION ALL SELECT completed_on FROM pgboss.archive WHERE name = s.name AND state = 'completed') j) AS ok,
      (SELECT max(j.completed_on) FROM (SELECT completed_on FROM pgboss.job WHERE name = s.name AND state = 'failed' UNION ALL SELECT completed_on FROM pgboss.archive WHERE name = s.name AND state = 'failed') j) AS bad
    FROM pgboss.schedule s ORDER BY s.name`);
  return out.map((r) => ({ queue: r.name, cron: r.cron, expectedEveryMinutes: expectedEveryMinutes(r.cron), lastSucceededAt: r.ok ? new Date(r.ok) : null, lastFailedAt: r.bad ? new Date(r.bad) : null }));
}

/** Adds a row for every scheduled queue pg-boss knows about (never overwrites what an engineer set). */
export async function discoverScheduled(): Promise<number> {
  const found = await jobHeartbeats();
  for (const j of found) {
    await dbClient.db.insert(PulseHeartbeats).values({ key: `queue:${j.queue}`, name: labelOf(j.queue), kind: "job", source: "pgboss", queue: j.queue, schedule: humanCron(j.cron), everyMin: j.expectedEveryMinutes, graceMin: Math.max(30, Math.round(j.expectedEveryMinutes / 2)) }).onConflictDoNothing({ target: PulseHeartbeats.key });
  }
  await dbClient.db.insert(PulseHeartbeats).values({ key: "database-backup", name: "Database backup", kind: "backup", source: "backup", schedule: "Backup schedule not found", everyMin: 24 * 60, graceMin: 120 }).onConflictDoNothing({ target: PulseHeartbeats.key });
  return found.length;
}

async function backupState() {
  const [ok] = await rows<{ finished_at: Date; size_bytes: string | null; blob_container: string | null; checksum_sha256: string | null; trigger: string }>(sql`SELECT finished_at, size_bytes, blob_container, checksum_sha256, trigger FROM app.system_backups WHERE status = 'SUCCESS' ORDER BY finished_at DESC NULLS LAST LIMIT 1`).catch(() => []);
  const [bad] = await rows<{ started_at: Date; error_message: string | null }>(sql`SELECT started_at, error_message FROM app.system_backups WHERE status = 'FAILED' ORDER BY started_at DESC LIMIT 1`).catch(() => []);
  return { ok, bad };
}
const ageText = (min: number) => (min >= 2 * 24 * 60 ? `${Math.round(min / 1440)} days` : min >= 120 ? `${Math.round(min / 60)} hours` : `${min} minutes`);
const mb = (b: string | null) => (b ? `${(Number(b) / 1024 / 1024).toFixed(1)} MB` : "unknown size");

/** Extra time allowed on top of twice the backup rhythm (a slow run, a restart). */
export const BACKUP_SLACK_MIN = 120;
/** With no schedule to read, a daily backup is assumed (the old 26 h rule). */
const FALLBACK_BACKUP_EVERY_MIN = 24 * 60;

export interface BackupRhythm {
  /** The cron of the real backup schedule, or null when no schedule was found. */
  cron: string | null;
  /** "Monthly on day 1 at 02:00" */
  schedule: string;
  /** How often the backup is meant to run. */
  everyMin: number;
  /** The age at which Pulse alerts now. */
  maxAgeMin: number;
  /** What it would be without the manual override (twice the rhythm plus slack). */
  derivedMaxAgeMin: number;
  overridden: boolean;
  /** True when backups run less often than daily: worth a recommendation to run them more often. */
  slow: boolean;
}
const rhythmOf = (cron: string | null, override: number | null): BackupRhythm => {
  const everyMin = cron ? expectedEveryMinutes(cron) : FALLBACK_BACKUP_EVERY_MIN;
  const derivedMaxAgeMin = everyMin * 2 + BACKUP_SLACK_MIN;
  return { cron, schedule: cron ? humanCron(cron) : "No schedule found (assuming daily)", everyMin, maxAgeMin: override ?? derivedMaxAgeMin, derivedMaxAgeMin, overridden: override !== null, slow: everyMin > 36 * 60 };
};
export async function backupRhythm(): Promise<BackupRhythm> {
  const [h] = await dbClient.db.select({ max: PulseHeartbeats.maxAgeMin }).from(PulseHeartbeats).where(eq(PulseHeartbeats.key, "database-backup"));
  const cron = (await jobHeartbeats()).find((j) => j.queue === JobNames.DATABASE_BACKUP)?.cron ?? null;
  return rhythmOf(cron, h?.max ?? null);
}

/** The manual override (hours), or null to go back to working it out from the schedule. */
export const BackupThresholdInput = z.object({ maxAgeHours: z.number().min(1).max(24 * 100).nullable() });
export async function setBackupThreshold(caller: Caller, input: z.infer<typeof BackupThresholdInput>): Promise<BackupRhythm> {
  const maxAgeMin = input.maxAgeHours === null ? null : Math.round(input.maxAgeHours * 60);
  await discoverScheduled();
  await dbClient.db.transaction(async (tx) => {
    const [h] = await tx.update(PulseHeartbeats).set({ maxAgeMin, updatedAt: new Date() }).where(eq(PulseHeartbeats.key, "database-backup")).returning({ id: PulseHeartbeats.id });
    await auditPulse(tx, caller, "backup.threshold_set", { type: "heartbeat", id: h.id }, { maxAgeHours: input.maxAgeHours });
  });
  return backupRhythm();
}

export async function listHeartbeats(): Promise<HeartbeatDto[]> {
  await discoverScheduled();
  const all = await dbClient.db.select().from(PulseHeartbeats).where(eq(PulseHeartbeats.enabled, true)).orderBy(PulseHeartbeats.kind, PulseHeartbeats.name);
  const scheduled = await jobHeartbeats();
  const sched = new Map(scheduled.map((j) => [j.queue, j]));
  const bk = await backupState();
  return all.map((h) => {
    let last: Date | null = h.lastAt;
    let data: Record<string, string> = Object.fromEntries(Object.entries(h.lastData as Record<string, unknown>).map(([k, v]) => [k, String(v)]));
    let failed = h.lastOk === false;
    if (h.source === "pgboss") {
      const s = sched.get(h.queue ?? "");
      last = s?.lastSucceededAt ?? null;
      if (s?.lastFailedAt && (!last || s.lastFailedAt > last)) { failed = true; data = { Last: "The most recent run failed" }; }
    } else if (h.source === "backup") {
      last = bk.ok?.finished_at ? new Date(bk.ok.finished_at) : null;
      data = bk.ok ? { Size: mb(bk.ok.size_bytes), Stored: `Azure Blob (${bk.ok.blob_container ?? "backups"})`, ...(bk.ok.checksum_sha256 ? { Checksum: bk.ok.checksum_sha256.slice(0, 12) } : {}) } : { Last: "No successful backup recorded" };
      if (bk.bad && (!last || bk.bad.started_at > last)) { failed = true; data.Failed = (bk.bad.error_message ?? "a backup failed").slice(0, 120); }
    }
    const since = last ?? h.createdAt;
    let { schedule, everyMin, graceMin } = h;
    let allowedMin = h.everyMin + h.graceMin;
    const live = h.source === "pgboss" ? sched.get(h.queue ?? "") : undefined;
    if (live) { schedule = humanCron(live.cron); everyMin = live.expectedEveryMinutes; }
    if (h.source === "backup") {
      const r = rhythmOf(sched.get(JobNames.DATABASE_BACKUP)?.cron ?? null, h.maxAgeMin);
      allowedMin = r.maxAgeMin;
      everyMin = r.everyMin;
      graceMin = Math.max(0, r.maxAgeMin - r.everyMin);
      schedule = `${r.schedule} · alert after ${ageText(r.maxAgeMin)}${r.overridden ? " (set by hand)" : ""}`;
    }
    const late = failed || (h.source === "backup" && !last) || Date.now() > since.getTime() + allowedMin * MIN;
    return { id: h.id, key: h.key, name: h.name, schedule, everyMin, graceMin, lastAt: iso(last), owner: h.ownerId ?? "", kind: h.kind as "job" | "backup", source: h.source, queue: h.queue, state: late ? "late" : "ok", data, runnable: h.source === "pgboss" && !!h.queue && SAFE_RETRY_QUEUES.has(h.queue) };
  });
}

/** Raises or clears the "missed job" alert for each one. */
export async function sweepHeartbeats(): Promise<{ late: number }> {
  const list = await listHeartbeats();
  let late = 0;
  for (const h of list) {
    const key = `heartbeat:${h.key}`;
    if (h.state === "ok") { await resolveAlert(key, "It ran"); continue; }
    late++;
    await raiseAlert({ kind: h.kind === "backup" ? "backup" : "job", severity: h.kind === "backup" ? "critical" : "high", title: h.kind === "backup" ? "No recent database backup" : `${h.name} didn't run on time`, detail: h.lastAt ? `Last ran ${new Date(h.lastAt).toLocaleString("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "UTC" })} UTC. Expected ${h.schedule.toLowerCase()}.` : `It has never run. Expected ${h.schedule.toLowerCase()}.`, subject: { type: "heartbeat", id: h.key }, dedupeKey: key, href: "/jobs" });
  }
  return { late };
}

// ── Check-ins ───────────────────────────────────────────────────────────────
export const CheckinBody = z.object({ ok: z.boolean().default(true), data: z.record(z.string().max(40), z.union([z.string().max(200), z.number(), z.boolean()])).refine((d) => Object.keys(d).length <= 10, "At most 10 values").default({}) });
export async function checkin(key: string, secret: string, body: z.infer<typeof CheckinBody>): Promise<void> {
  const [h] = await dbClient.db.select().from(PulseHeartbeats).where(eq(PulseHeartbeats.key, key));
  const given = Buffer.from(hash(secret));
  const real = Buffer.from(h?.secretHash ?? hash("no such job"));
  const same = given.length === real.length && timingSafeEqual(given, real);
  if (!h || !h.secretHash || !same) throw new ApiError("Not allowed.", 401, "BAD_SECRET");
  await dbClient.db.update(PulseHeartbeats).set({ lastAt: new Date(), lastOk: body.ok, lastData: body.data, updatedAt: new Date() }).where(eq(PulseHeartbeats.id, h.id));
  if (body.ok) await resolveAlert(`heartbeat:${h.key}`, "Checked in");
  else await raiseAlert({ kind: "job", severity: "high", title: `${h.name} reported a failure`, detail: "The job checked in but said it didn't finish properly.", subject: { type: "heartbeat", id: h.key }, dedupeKey: `heartbeat:${h.key}`, href: "/jobs" });
}

export const HeartbeatInput = z.object({
  name: z.string().trim().min(3).max(80), kind: z.enum(["job", "backup"]).default("job"),
  schedule: z.string().trim().min(3).max(80), everyMin: z.number().int().min(1).max(60 * 24 * 40), graceMin: z.number().int().min(0).max(60 * 24 * 7).default(60), owner: z.uuid().nullable().default(null),
});
/** Makes a check-in job. The secret is returned once and only its hash is kept. */
export async function createCheckinJob(caller: Caller, input: z.infer<typeof HeartbeatInput>): Promise<{ key: string; secret: string; url: string }> {
  const key = slugify(input.name);
  const secret = `pcs_${randomBytes(24).toString("base64url")}`;
  const [taken] = await dbClient.db.select({ id: PulseHeartbeats.id }).from(PulseHeartbeats).where(eq(PulseHeartbeats.key, key));
  if (taken) throw new ApiError("A job with that name already exists.", 409);
  await dbClient.db.transaction(async (tx) => {
    const [h] = await tx.insert(PulseHeartbeats).values({ key, name: input.name, kind: input.kind, source: "checkin", schedule: input.schedule, everyMin: input.everyMin, graceMin: input.graceMin, ownerId: input.owner ?? caller.constituentId ?? null, secretHash: hash(secret) }).returning({ id: PulseHeartbeats.id });
    await auditPulse(tx, caller, "heartbeat.created", { type: "heartbeat", id: h.id }, { key, schedule: input.schedule });
  });
  return { key, secret, url: `/api/v1/pulse-public/checkin/${key}` };
}
export async function rotateCheckinSecret(caller: Caller, key: string): Promise<{ key: string; secret: string }> {
  const [h] = await dbClient.db.select().from(PulseHeartbeats).where(eq(PulseHeartbeats.key, key));
  if (!h || h.source !== "checkin") throw notFound("Job");
  const secret = `pcs_${randomBytes(24).toString("base64url")}`;
  await dbClient.db.transaction(async (tx) => {
    await tx.update(PulseHeartbeats).set({ secretHash: hash(secret), updatedAt: new Date() }).where(eq(PulseHeartbeats.id, h.id));
    await auditPulse(tx, caller, "heartbeat.secret_rotated", { type: "heartbeat", id: h.id }, { key });
  });
  return { key, secret };
}
export { expectedEveryMinutes };
