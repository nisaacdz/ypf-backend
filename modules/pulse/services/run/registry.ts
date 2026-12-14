/** The service registry: which services Pulse watches and how. Only an engineer registers one, and the address is checked for safety. */
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import type { Subject } from "@/modules/core/public";
import { PulseChecks, PulseServiceState, PulseServices } from "../../db/schema";
import { auditPulse, managesAll, notFound, requireOwnerOrBroad, slugify, type Caller } from "./common";
import { parseServiceUrl } from "./netSafety";

export const APPS = ["UMS", "Website", "Finance", "People", "Studio", "Pulse", "Platform"] as const;
export const KINDS = ["web", "api", "database", "cache", "worker", "status"] as const;

export const CheckInput = z.object({
  kind: z.enum(["http", "deep", "tls", "db", "redis", "queue"]),
  target: z.string().trim().max(200).default(""),
  expectStatus: z.number().int().min(100).max(599).nullable().default(null),
  expectText: z.string().trim().max(200).nullable().default(null),
  timeoutMs: z.number().int().min(500).max(30_000).default(8000),
  useHealthToken: z.boolean().default(false),
  primary: z.boolean().default(false),
});
const fields = {
  name: z.string().trim().min(2).max(80),
  app: z.enum(APPS),
  kind: z.enum(KINDS),
  url: z.string().trim().max(300).nullable(),
  internal: z.boolean(),
  owner: z.uuid().nullable(),
  criticality: z.enum(["crown", "high", "medium"]),
  p95TargetMs: z.number().int().min(10).max(120_000),
  uptimeTarget: z.number().min(90).max(100),
  runbook: z.string().trim().max(60).nullable(),
  showPublic: z.boolean(),
  enabled: z.boolean(),
  checks: z.array(CheckInput).max(8),
};
/** A change: only the fields sent are touched (no defaults here, so an omitted field is never reset). */
export const ServicePatch = z.object(fields).partial();
export const ServiceInput = z.object({ key: z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9-]{1,40}$/, "Use lowercase letters, numbers and dashes").optional(), ...fields }).partial({ url: true, internal: true, owner: true, criticality: true, p95TargetMs: true, uptimeTarget: true, runbook: true, showPublic: true, enabled: true, checks: true })
  .transform((v) => ({ ...v, url: v.url ?? null, internal: v.internal ?? false, owner: v.owner ?? null, criticality: v.criticality ?? ("medium" as const), p95TargetMs: v.p95TargetMs ?? 1500, uptimeTarget: v.uptimeTarget ?? 99.5, runbook: v.runbook ?? null, showPublic: v.showPublic ?? true, enabled: v.enabled ?? true, checks: v.checks ?? [] }));
export type ServiceInputT = z.infer<typeof ServiceInput>;

function validate(input: Pick<ServiceInputT, "url" | "internal" | "checks">, subject: Subject) {
  if (input.internal && !managesAll(subject)) throw new ApiError("Only the lead or an analyst can register an internal service.", 403, "INTERNAL_NOT_ALLOWED");
  const webChecks = input.checks.filter((c) => ["http", "deep", "tls"].includes(c.kind));
  if (webChecks.length && !input.url) throw new ApiError("Add the service's web address first.", 422, "URL_REQUIRED");
  if (input.url) parseServiceUrl(input.url, input.internal);
  for (const c of input.checks) {
    if (["http", "deep"].includes(c.kind) && c.target && !/^\/(?!\/)/.test(c.target)) throw new ApiError("A check path starts with a single /, like /health", 422, "INVALID_PATH");
    if (c.useHealthToken && c.kind !== "deep") throw new ApiError("Only a deep check carries the health token.", 422);
  }
  if (input.checks.filter((c) => c.primary).length > 1) throw new ApiError("Only one check can be the main one.", 422);
}

async function writeChecks(tx: Parameters<Parameters<typeof dbClient.db.transaction>[0]>[0], serviceId: string, checks: ServiceInputT["checks"]) {
  const existing = await tx.select().from(PulseChecks).where(eq(PulseChecks.serviceId, serviceId));
  const wanted = checks.map((c, i) => ({ ...c, primary: c.primary || (!checks.some((x) => x.primary) && i === 0 && c.kind !== "tls") }));
  for (const c of wanted) {
    const row = { serviceId, kind: c.kind, target: c.target, expectStatus: c.expectStatus, expectText: c.expectText, timeoutMs: c.timeoutMs, useHealthToken: c.useHealthToken, primaryCheck: c.primary, enabled: true };
    const have = existing.find((e) => e.kind === c.kind && e.target === c.target);
    if (have) await tx.update(PulseChecks).set(row).where(eq(PulseChecks.id, have.id));
    else await tx.insert(PulseChecks).values(row);
  }
  for (const e of existing) if (!wanted.some((c) => c.kind === e.kind && c.target === e.target)) await tx.update(PulseChecks).set({ enabled: false, primaryCheck: false }).where(eq(PulseChecks.id, e.id));
}

export async function createService(caller: Caller, subject: Subject, input: ServiceInputT) {
  validate(input, subject);
  const key = input.key ?? slugify(input.name);
  const [taken] = await dbClient.db.select({ id: PulseServices.id }).from(PulseServices).where(eq(PulseServices.key, key));
  if (taken) throw new ApiError("A service with that key is already registered.", 409, "SERVICE_EXISTS");
  return dbClient.db.transaction(async (tx) => {
    const [s] = await tx.insert(PulseServices).values({ key, name: input.name, app: input.app, kind: input.kind, url: input.url, internal: input.internal, ownerId: input.owner ?? caller.constituentId ?? null, criticality: input.criticality, p95TargetMs: input.p95TargetMs, uptimeTarget: String(input.uptimeTarget), runbookSlug: input.runbook, showPublic: input.showPublic, enabled: input.enabled }).returning();
    await tx.insert(PulseServiceState).values({ serviceId: s.id });
    await writeChecks(tx, s.id, input.checks);
    await auditPulse(tx, caller, "service.registered", { type: "service", id: s.id }, { key, name: input.name, url: input.url, internal: input.internal, checks: input.checks.map((c) => `${c.kind} ${c.target}`.trim()) });
    return s;
  });
}

export async function updateService(caller: Caller, subject: Subject, id: string, patch: z.infer<typeof ServicePatch>) {
  const [cur] = await dbClient.db.select().from(PulseServices).where(eq(PulseServices.id, id));
  if (!cur) throw notFound("Service");
  requireOwnerOrBroad(subject, cur.ownerId, caller.constituentId ?? "");
  const url = patch.url === undefined ? cur.url : patch.url;
  const internal = patch.internal ?? cur.internal;
  if (patch.owner !== undefined && patch.owner !== cur.ownerId && !managesAll(subject)) throw new ApiError("Only the lead or an analyst can hand a service to someone else.", 403);
  if (internal !== cur.internal || url !== cur.url) validate({ url, internal, checks: patch.checks ?? [] }, subject);
  else if (patch.checks) validate({ url, internal, checks: patch.checks }, subject);
  return dbClient.db.transaction(async (tx) => {
    const [s] = await tx.update(PulseServices).set({
      ...(patch.name !== undefined && { name: patch.name }), ...(patch.app && { app: patch.app }), ...(patch.kind && { kind: patch.kind }),
      url, internal, ...(patch.owner !== undefined && { ownerId: patch.owner }), ...(patch.criticality && { criticality: patch.criticality }),
      ...(patch.p95TargetMs && { p95TargetMs: patch.p95TargetMs }), ...(patch.uptimeTarget && { uptimeTarget: String(patch.uptimeTarget) }),
      ...(patch.runbook !== undefined && { runbookSlug: patch.runbook }), ...(patch.showPublic !== undefined && { showPublic: patch.showPublic }), ...(patch.enabled !== undefined && { enabled: patch.enabled }), updatedAt: new Date(),
    }).where(eq(PulseServices.id, id)).returning();
    if (patch.checks) await writeChecks(tx, id, patch.checks);
    await auditPulse(tx, caller, "service.updated", { type: "service", id }, { ...patch, checks: patch.checks?.length });
    return s;
  });
}

export async function removeService(caller: Caller, subject: Subject, id: string) {
  const [cur] = await dbClient.db.select().from(PulseServices).where(and(eq(PulseServices.id, id)));
  if (!cur) throw notFound("Service");
  if (!managesAll(subject)) throw new ApiError("Only the lead or an analyst can remove a service.", 403);
  await dbClient.db.transaction(async (tx) => {
    await tx.delete(PulseServices).where(eq(PulseServices.id, id));
    await auditPulse(tx, caller, "service.removed", { type: "service", id }, { key: cur.key, name: cur.name });
  });
}
