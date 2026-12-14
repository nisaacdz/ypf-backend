/** Planned maintenance, status posts (written by a person, plain words) and the public status document apps and the status page read. */
import { and, desc, eq, gt, inArray, isNull } from "drizzle-orm";
import { z } from "zod";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import type { Subject } from "@/modules/core/public";
import { PulseMaintenance, PulseServiceState, PulseServices, PulseStatusPostUpdates, PulseStatusPosts } from "../../db/schema";
import { auditPulse, DAY, iso, notFound, requireOwnerOrBroad, type Caller } from "./common";

export const POST_STATES = ["investigating", "identified", "monitoring", "resolved"] as const;
export type PostState = (typeof POST_STATES)[number];

// ── Maintenance ─────────────────────────────────────────────────────────────
export const MaintenanceInput = z.object({
  serviceId: z.uuid(),
  startsAt: z.iso.datetime(),
  endsAt: z.iso.datetime(),
  message: z.string().trim().min(10, "Say what staff will see").max(400),
});
export interface MaintenanceDto { id: string; serviceId: string; startsAt: string; endsAt: string; message: string; by: string }
const mdto = (m: typeof PulseMaintenance.$inferSelect): MaintenanceDto => ({ id: m.id, serviceId: m.serviceId, startsAt: m.startsAt.toISOString(), endsAt: m.endsAt.toISOString(), message: m.message, by: m.createdBy ?? "" });

/** Windows that haven't ended (and weren't cancelled). */
export async function listMaintenance(serviceId?: string): Promise<MaintenanceDto[]> {
  const cond = [isNull(PulseMaintenance.cancelledAt), gt(PulseMaintenance.endsAt, new Date())];
  if (serviceId) cond.push(eq(PulseMaintenance.serviceId, serviceId));
  return (await dbClient.db.select().from(PulseMaintenance).where(and(...cond)).orderBy(PulseMaintenance.startsAt)).map(mdto);
}

export async function addMaintenance(caller: Caller, subject: Subject, input: z.infer<typeof MaintenanceInput>): Promise<MaintenanceDto> {
  const [svc] = await dbClient.db.select().from(PulseServices).where(eq(PulseServices.id, input.serviceId));
  if (!svc) throw notFound("Service");
  requireOwnerOrBroad(subject, svc.ownerId, caller.constituentId ?? "");
  const starts = new Date(input.startsAt);
  const ends = new Date(input.endsAt);
  if (ends <= starts) throw new ApiError("The end must be after the start", 422);
  if (ends.getTime() - starts.getTime() > 7 * DAY) throw new ApiError("A maintenance window can be at most 7 days", 422);
  if (ends.getTime() < Date.now()) throw new ApiError("That window has already ended", 422);
  return dbClient.db.transaction(async (tx) => {
    const [m] = await tx.insert(PulseMaintenance).values({ serviceId: svc.id, startsAt: starts, endsAt: ends, message: input.message, createdBy: caller.constituentId ?? null }).returning();
    await auditPulse(tx, caller, "maintenance.planned", { type: "service", id: svc.id }, { service: svc.name, startsAt: input.startsAt, endsAt: input.endsAt });
    return mdto(m);
  });
}

export async function cancelMaintenance(caller: Caller, subject: Subject, id: string): Promise<void> {
  const [m] = await dbClient.db.select().from(PulseMaintenance).where(eq(PulseMaintenance.id, id));
  if (!m || m.cancelledAt) throw notFound("Maintenance window");
  const [svc] = await dbClient.db.select().from(PulseServices).where(eq(PulseServices.id, m.serviceId));
  requireOwnerOrBroad(subject, svc?.ownerId ?? null, caller.constituentId ?? "");
  await dbClient.db.transaction(async (tx) => {
    await tx.update(PulseMaintenance).set({ cancelledAt: new Date() }).where(eq(PulseMaintenance.id, id));
    await auditPulse(tx, caller, "maintenance.cancelled", { type: "service", id: m.serviceId }, { service: svc?.name });
  });
}

// ── Status posts ────────────────────────────────────────────────────────────
export const PostInput = z.object({
  title: z.string().trim().max(120).default(""),
  state: z.enum(POST_STATES),
  services: z.array(z.uuid()).max(20).default([]),
  body: z.string().trim().min(10, "Write a short update people can understand").max(1000),
  public: z.boolean().default(false),
});
export interface PostDto { id: string; title: string; state: PostState; services: string[]; body: string; at: string; by: string; public: boolean; updates: { at: string; state: PostState; body: string; by: string }[] }

/** Technical detail doesn't belong on a status page. */
const TECHNICAL = /\b(\d{1,3}\.){3}\d{1,3}\b|stack|exception|ECONN|postgres|redis|:\d{4}\b/i;

export async function listPosts(opts: { publicOnly?: boolean; sinceDays?: number } = {}): Promise<PostDto[]> {
  const cond = [gt(PulseStatusPosts.updatedAt, new Date(Date.now() - (opts.sinceDays ?? 30) * DAY))];
  if (opts.publicOnly) cond.push(eq(PulseStatusPosts.isPublic, true));
  const posts = await dbClient.db.select().from(PulseStatusPosts).where(and(...cond)).orderBy(desc(PulseStatusPosts.at)).limit(60);
  const ups = posts.length ? await dbClient.db.select().from(PulseStatusPostUpdates).where(inArray(PulseStatusPostUpdates.postId, posts.map((p) => p.id))).orderBy(PulseStatusPostUpdates.at) : [];
  return posts.map((p) => ({ id: p.id, title: p.title, state: p.state as PostState, services: p.serviceIds, body: p.body, at: p.at.toISOString(), by: p.postedBy ?? "", public: p.isPublic, updates: ups.filter((u) => u.postId === p.id).map((u) => ({ at: u.at.toISOString(), state: u.state as PostState, body: u.body, by: u.by ?? "" })) }));
}

export async function postStatus(caller: Caller, input: z.infer<typeof PostInput>, postId?: string): Promise<{ id: string }> {
  if (TECHNICAL.test(input.body) || TECHNICAL.test(input.title)) throw new ApiError("Keep technical details (addresses, errors, versions) off the status page", 422, "TECHNICAL_DETAIL");
  const by = caller.constituentId ?? null;
  return dbClient.db.transaction(async (tx) => {
    if (postId) {
      const [p] = await tx.select().from(PulseStatusPosts).where(eq(PulseStatusPosts.id, postId)).for("update");
      if (!p) throw notFound("Status post");
      await tx.insert(PulseStatusPostUpdates).values({ postId, state: input.state, body: input.body, by });
      await tx.update(PulseStatusPosts).set({ state: input.state, updatedAt: new Date() }).where(eq(PulseStatusPosts.id, postId));
      await auditPulse(tx, caller, "status.updated", { type: "status_post", id: postId }, { state: input.state, public: p.isPublic });
      return { id: postId };
    }
    if (input.title.length < 4) throw new ApiError("Give it a short title", 422);
    if (input.services.length) {
      const ok = await tx.select({ id: PulseServices.id }).from(PulseServices).where(inArray(PulseServices.id, input.services));
      if (ok.length !== new Set(input.services).size) throw new ApiError("One of those services isn't registered", 422);
    }
    const [p] = await tx.insert(PulseStatusPosts).values({ title: input.title, state: input.state, serviceIds: input.services, body: input.body, isPublic: input.public, postedBy: by }).returning({ id: PulseStatusPosts.id });
    await auditPulse(tx, caller, "status.posted", { type: "status_post", id: p.id }, { title: input.title, state: input.state, public: input.public });
    return p;
  });
}

// ── The public document ─────────────────────────────────────────────────────
const COMPONENT = { up: "operational", degraded: "degraded", down: "outage", maintenance: "maintenance", unknown: "unknown" } as const;

/** What anyone may read at GET /pulse-public/status: component states, people-written posts, planned maintenance. No addresses, versions or secrets. */
export async function publicStatus(opts: { app?: string } = {}) {
  const svcs = await dbClient.db.select({ id: PulseServices.id, name: PulseServices.name, app: PulseServices.app, kind: PulseServices.kind, state: PulseServiceState.state, since: PulseServiceState.since })
    .from(PulseServices).leftJoin(PulseServiceState, eq(PulseServiceState.serviceId, PulseServices.id))
    .where(and(eq(PulseServices.enabled, true), eq(PulseServices.showPublic, true))).orderBy(PulseServices.position);
  const comps = svcs.filter((s) => !opts.app || s.app.toLowerCase() === opts.app.toLowerCase() || s.app === "Platform");
  const names = new Map(svcs.map((s) => [s.id, s.name]));
  const posts = (await listPosts({ publicOnly: true, sinceDays: 14 })).map((p) => ({ id: p.id, title: p.title, state: p.state, at: p.at, resolved: p.state === "resolved", components: p.services.map((id) => names.get(id)).filter(Boolean), updates: [{ at: p.at, state: p.state, body: p.body }, ...p.updates].map((u) => ({ at: u.at, state: u.state, body: u.body })).sort((a, b) => b.at.localeCompare(a.at)) }));
  const maint = (await listMaintenance()).filter((m) => names.has(m.serviceId) && Date.parse(m.startsAt) < Date.now() + 7 * DAY);
  const states = comps.map((c) => COMPONENT[(c.state ?? "unknown") as keyof typeof COMPONENT]);
  const overall = states.includes("outage") ? "outage" : states.includes("degraded") ? "degraded" : states.includes("maintenance") ? "maintenance" : states.every((s) => s === "operational") ? "operational" : "unknown";
  return {
    updatedAt: new Date().toISOString(), overall,
    components: comps.map((c) => ({ name: c.name, app: c.app, state: COMPONENT[(c.state ?? "unknown") as keyof typeof COMPONENT], since: iso(c.since) })),
    incidents: posts.filter((p) => !p.resolved), recent: posts.filter((p) => p.resolved).slice(0, 10),
    maintenance: maint.map((m) => ({ id: m.id, component: names.get(m.serviceId), startsAt: m.startsAt, endsAt: m.endsAt, message: m.message, active: Date.parse(m.startsAt) <= Date.now() })),
  };
}
