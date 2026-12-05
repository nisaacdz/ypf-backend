/**
 * UMS leadership roles: super admin, regular admin and president.
 *
 * Super admin and regular admin live in core.admins + core.admin_roles_assignments
 * (JWT roles ADMIN.SUPER_ADMIN / ADMIN.REGULAR_ADMIN). President is a member
 * title with no chapter or committee (alias "president", JWT role
 * MEMBER.president), created the first time someone is made president.
 *
 * Only a super admin changes these (the route checks that, two-step sign-in
 * and a fresh authenticator code). Rules here:
 *  - nobody changes their own leadership roles
 *  - the person must be an active member
 *  - there is one president at a time, and always at least one super admin
 *  - removing a role ends the person's sessions, so the access goes at once;
 *    a new role shows up when their sign-in next refreshes (within 30 minutes)
 * Every change is in the audit log (module "core", resource = the person).
 */
import { and, asc, eq, gt, isNull, lte, ne, or, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import dbClient from "@/configs/db";
import schema from "@/db/schema";
import { ApiError } from "@/shared/types";
import { recordAuditEvent, type Actor, type RequestContext, type Tx } from "@/modules/core/public";
import { revokeAllSessions } from "@/modules/core/identity/sessions";

export const LEADERSHIP_ROLES = ["SUPER_ADMIN", "REGULAR_ADMIN", "PRESIDENT"] as const;
export type LeadershipRole = (typeof LEADERSHIP_ROLES)[number];

export const LEADERSHIP_LABELS: Record<LeadershipRole, string> = {
  SUPER_ADMIN: "Super admin",
  REGULAR_ADMIN: "Admin",
  PRESIDENT: "President",
};

const PRESIDENT = { title: "President", alias: "president" };

export type LeadershipHolder = {
  constituentId: string;
  name: string;
  email: string | null;
  since: string;
};

const active = (t: { startedAt: AnyPgColumn; endedAt: AnyPgColumn }, now: Date) =>
  and(lte(t.startedAt, now), or(isNull(t.endedAt), gt(t.endedAt, now)));

const nameOf = (c: { firstName: string | null; lastName: string | null; email: string | null }) =>
  [c.firstName, c.lastName].filter(Boolean).join(" ") || c.email || "Unnamed member";

async function adminHolders(db: Tx | typeof dbClient.db, role: "SUPER_ADMIN" | "REGULAR_ADMIN", now: Date) {
  return db
    .select({
      constituentId: schema.Admins.constituentId,
      adminId: schema.Admins.id,
      assignmentId: schema.AdminRolesAssignments.id,
      since: schema.AdminRolesAssignments.startedAt,
      firstName: schema.Constituents.firstName,
      lastName: schema.Constituents.lastName,
      email: schema.Constituents.email,
    })
    .from(schema.AdminRolesAssignments)
    .innerJoin(schema.Admins, eq(schema.Admins.id, schema.AdminRolesAssignments.adminId))
    .innerJoin(schema.Constituents, eq(schema.Constituents.id, schema.Admins.constituentId))
    .where(and(eq(schema.AdminRolesAssignments.role, role), active(schema.AdminRolesAssignments, now), active(schema.Admins, now)))
    .orderBy(asc(schema.AdminRolesAssignments.startedAt));
}

async function presidentTitleId(db: Tx | typeof dbClient.db): Promise<string | null> {
  const [t] = await db
    .select({ id: schema.MemberTitles.id })
    .from(schema.MemberTitles)
    .where(and(eq(schema.MemberTitles.alias, PRESIDENT.alias), isNull(schema.MemberTitles.chapterId), isNull(schema.MemberTitles.committeeId)))
    .limit(1);
  return t?.id ?? null;
}

async function presidentHolders(db: Tx | typeof dbClient.db, now: Date) {
  const titleId = await presidentTitleId(db);
  if (!titleId) return [];
  return db
    .select({
      constituentId: schema.Members.constituentId,
      assignmentId: schema.MemberTitlesAssignments.id,
      since: schema.MemberTitlesAssignments.startedAt,
      firstName: schema.Constituents.firstName,
      lastName: schema.Constituents.lastName,
      email: schema.Constituents.email,
    })
    .from(schema.MemberTitlesAssignments)
    .innerJoin(schema.Members, eq(schema.Members.id, schema.MemberTitlesAssignments.memberId))
    .innerJoin(schema.Constituents, eq(schema.Constituents.id, schema.Members.constituentId))
    .where(and(eq(schema.MemberTitlesAssignments.titleId, titleId), active(schema.MemberTitlesAssignments, now)))
    .orderBy(asc(schema.MemberTitlesAssignments.startedAt));
}

const toHolder = (r: { constituentId: string; since: Date; firstName: string | null; lastName: string | null; email: string | null }): LeadershipHolder => ({
  constituentId: r.constituentId,
  name: nameOf(r),
  email: r.email,
  since: r.since.toISOString(),
});

/** Who holds each leadership role today. */
export async function listLeadership(now = new Date()): Promise<Record<LeadershipRole, LeadershipHolder[]>> {
  const [supers, admins, presidents] = await Promise.all([
    adminHolders(dbClient.db, "SUPER_ADMIN", now),
    adminHolders(dbClient.db, "REGULAR_ADMIN", now),
    presidentHolders(dbClient.db, now),
  ]);
  return { SUPER_ADMIN: supers.map(toHolder), REGULAR_ADMIN: admins.map(toHolder), PRESIDENT: presidents.map(toHolder) };
}

export type LeadershipChange = { constituentId: string; role: LeadershipRole; reason: string };

async function activeMember(tx: Tx, constituentId: string, now: Date) {
  const [m] = await tx
    .select({ id: schema.Members.id, firstName: schema.Constituents.firstName, lastName: schema.Constituents.lastName, email: schema.Constituents.email })
    .from(schema.Members)
    .innerJoin(schema.Constituents, eq(schema.Constituents.id, schema.Members.constituentId))
    .where(and(eq(schema.Members.constituentId, constituentId), eq(schema.Members.status, "ACTIVE"), active(schema.Members, now)))
    .limit(1);
  return m ?? null;
}

function guard(actor: Actor, change: LeadershipChange): string {
  if (actor.type !== "USER") throw new ApiError("Only a person can change leadership roles", 403);
  if (actor.constituentId === change.constituentId) {
    throw new ApiError("You can't change your own leadership roles. Ask another super admin.", 403, "SOD_SELF");
  }
  if (change.reason.trim().length < 5) throw new ApiError("Say why (at least 5 characters)", 422);
  return actor.constituentId;
}

/** One change at a time, so the "one president" and "last super admin" checks hold. */
const lock = (tx: Tx) => tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('ums.leadership'))`);

export async function grantLeadership(actor: Actor, change: LeadershipChange, request?: RequestContext, now = new Date()) {
  guard(actor, change);
  const label = LEADERSHIP_LABELS[change.role];
  return dbClient.db.transaction(async (tx) => {
    await lock(tx);
    const member = await activeMember(tx, change.constituentId, now);
    if (!member) throw new ApiError("Only an active member can be given a leadership role", 422, "NOT_ACTIVE_MEMBER");

    if (change.role === "PRESIDENT") {
      let titleId = await presidentTitleId(tx);
      if (!titleId) {
        const [t] = await tx
          .insert(schema.MemberTitles)
          .values({ title: PRESIDENT.title, alias: PRESIDENT.alias, description: "President of YPF Africa", _level: 0 })
          .returning({ id: schema.MemberTitles.id });
        titleId = t.id;
      }
      const holders = await presidentHolders(tx, now);
      if (holders.some((h) => h.constituentId === change.constituentId)) throw new ApiError(`${nameOf(member)} is already the president`, 409, "ALREADY_HOLDS");
      if (holders.length) throw new ApiError(`${nameOf(holders[0])} is the president. Remove them first.`, 409, "ONE_PRESIDENT");
      await tx.insert(schema.MemberTitlesAssignments).values({ memberId: member.id, titleId, startedAt: now });
    } else {
      const holders = await adminHolders(tx, change.role, now);
      if (holders.some((h) => h.constituentId === change.constituentId)) throw new ApiError(`${nameOf(member)} is already ${label.toLowerCase()}`, 409, "ALREADY_HOLDS");
      const [admin] = await tx
        .select({ id: schema.Admins.id })
        .from(schema.Admins)
        .where(and(eq(schema.Admins.constituentId, change.constituentId), active(schema.Admins, now)))
        .limit(1);
      const adminId = admin?.id ?? (await tx.insert(schema.Admins).values({ constituentId: change.constituentId, startedAt: now }).returning({ id: schema.Admins.id }))[0].id;
      await tx.insert(schema.AdminRolesAssignments).values({ adminId, role: change.role, startedAt: now });
    }

    await recordAuditEvent(tx, {
      actor,
      module: "core",
      action: "leadership.granted",
      resource: { type: "constituent", id: change.constituentId },
      after: { role: change.role },
      metadata: { role: change.role, label, name: nameOf(member) },
      reason: change.reason.trim(),
      request,
    });
    return { constituentId: change.constituentId, role: change.role, name: nameOf(member) };
  });
}

export async function removeLeadership(actor: Actor, change: LeadershipChange, request?: RequestContext, now = new Date()) {
  guard(actor, change);
  const label = LEADERSHIP_LABELS[change.role];
  const result = await dbClient.db.transaction(async (tx) => {
    await lock(tx);
    let name: string;
    if (change.role === "PRESIDENT") {
      const holder = (await presidentHolders(tx, now)).find((h) => h.constituentId === change.constituentId);
      if (!holder) throw new ApiError("They aren't the president", 404, "NOT_HELD");
      name = nameOf(holder);
      await tx.update(schema.MemberTitlesAssignments).set({ endedAt: now }).where(eq(schema.MemberTitlesAssignments.id, holder.assignmentId));
    } else {
      const holders = await adminHolders(tx, change.role, now);
      const holder = holders.find((h) => h.constituentId === change.constituentId);
      if (!holder) throw new ApiError(`They aren't ${label.toLowerCase()}`, 404, "NOT_HELD");
      if (change.role === "SUPER_ADMIN" && holders.length === 1) {
        throw new ApiError("YPF needs at least one super admin. Make someone else super admin first.", 409, "LAST_SUPER_ADMIN");
      }
      name = nameOf(holder);
      await tx.update(schema.AdminRolesAssignments).set({ endedAt: now }).where(eq(schema.AdminRolesAssignments.id, holder.assignmentId));
      // No admin roles left: the admin period ends too (no ADMIN profile).
      const [still] = await tx
        .select({ id: schema.AdminRolesAssignments.id })
        .from(schema.AdminRolesAssignments)
        .where(and(eq(schema.AdminRolesAssignments.adminId, holder.adminId), ne(schema.AdminRolesAssignments.id, holder.assignmentId), active(schema.AdminRolesAssignments, now)))
        .limit(1);
      if (!still) await tx.update(schema.Admins).set({ endedAt: now }).where(eq(schema.Admins.id, holder.adminId));
    }

    await recordAuditEvent(tx, {
      actor,
      module: "core",
      action: "leadership.removed",
      resource: { type: "constituent", id: change.constituentId },
      before: { role: change.role },
      metadata: { role: change.role, label, name },
      reason: change.reason.trim(),
      request,
    });
    // Their current sign-in still carries the role; end it so the access goes now.
    const ended = await revokeAllSessions(tx, change.constituentId, `Leadership role removed: ${label}`, actor, { request });
    return { constituentId: change.constituentId, role: change.role, name, sessionsEnded: ended };
  });
  return result;
}
