/**
 * Membership card validity and renewal.
 *
 * A card is valid for a year from joining (members.valid_until). Super admins
 * and the membership team (HR) renew it a year at a time: from the current end
 * date while it's still valid, or from today once it has run out, so a late
 * renewal still gives a full year. "Member since" (started_at) never changes.
 * Renewal is a deliberate decision; it isn't tied to dues.
 *
 * A member can ask for a renewal from 30 days before their card runs out. The
 * request shows in the admins' and membership team's notifications and clears
 * when renewed.
 */
import { and, desc, eq, gte, inArray, isNull, lte, or, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import schema from "@/db/schema";
import { ApiError } from "@/shared/types";
import { recordAuditEvent, type Actor, type RequestContext } from "@/modules/core/public";

const DAY = 86_400_000;
/** How long before the end date a member may ask, and is reminded. */
export const RENEWAL_WINDOW_DAYS = 30;

/** One membership term (a year) after `from`. */
export function addTerm(from: Date): Date {
  const d = new Date(from);
  d.setFullYear(d.getFullYear() + 1);
  return d;
}

/** When a membership's card runs out. Rows from before valid_until fall back to the original rule. */
export function cardValidUntil(m: { startedAt: Date; validUntil: Date | null }): Date {
  return m.validUntil ?? addTerm(m.startedAt);
}

/** The same date in SQL, for filters. */
export const validUntilSql = sql<Date>`coalesce(${schema.Members.validUntil}, ${schema.Members.startedAt} + interval '1 year')`;

/** A person's current membership (started, not ended), newest first. */
function currentMembershipOf(constituentIds: string[]) {
  return and(
    inArray(schema.Members.constituentId, constituentIds),
    lte(schema.Members.startedAt, sql`now()`),
    or(isNull(schema.Members.endedAt), gte(schema.Members.endedAt, sql`now()`)),
  );
}

export type RenewalResult = {
  renewed: { constituentId: string; name: string; validUntil: string }[];
  skipped: { constituentId: string; name: string | null; reason: string }[];
};

export async function renewMemberships(input: {
  constituentIds: string[];
  renewedBy: string;
  actor?: Actor;
  request?: RequestContext;
  now?: Date;
}): Promise<RenewalResult> {
  const now = input.now ?? new Date();
  const ids = [...new Set(input.constituentIds)];
  const actor: Actor = input.actor ?? { type: "USER", constituentId: input.renewedBy };

  return dbClient.db.transaction(async (tx) => {
    const rows = await tx
      .select({
        memberId: schema.Members.id,
        constituentId: schema.Members.constituentId,
        startedAt: schema.Members.startedAt,
        validUntil: schema.Members.validUntil,
        renewalRequestedAt: schema.Members.renewalRequestedAt,
        status: schema.Members.status,
        firstName: schema.Constituents.firstName,
        lastName: schema.Constituents.lastName,
        preferredName: schema.Constituents.preferredName,
      })
      .from(schema.Members)
      .innerJoin(schema.Constituents, eq(schema.Constituents.id, schema.Members.constituentId))
      .where(currentMembershipOf(ids))
      .orderBy(desc(schema.Members.startedAt))
      .for("update");

    // Newest current membership per person.
    const byPerson = new Map<string, (typeof rows)[number]>();
    for (const r of rows) if (!byPerson.has(r.constituentId)) byPerson.set(r.constituentId, r);

    const result: RenewalResult = { renewed: [], skipped: [] };
    for (const id of ids) {
      const m = byPerson.get(id);
      if (!m) {
        result.skipped.push({ constituentId: id, name: null, reason: "No current membership" });
        continue;
      }
      const name = `${m.preferredName || m.firstName} ${m.lastName}`.trim();
      if (m.status !== "ACTIVE") {
        result.skipped.push({ constituentId: id, name, reason: `Membership is ${m.status.toLowerCase()}` });
        continue;
      }
      const from = cardValidUntil(m);
      const to = addTerm(from > now ? from : now);
      await tx
        .update(schema.Members)
        .set({ validUntil: to, renewalRequestedAt: null })
        .where(eq(schema.Members.id, m.memberId));
      await tx.insert(schema.MemberRenewals).values({
        memberId: m.memberId,
        fromValidUntil: from,
        toValidUntil: to,
        renewedBy: input.renewedBy,
      });
      await recordAuditEvent(tx, {
        actor,
        module: "core",
        action: "membership.renewed",
        resource: { type: "member", id: m.memberId },
        before: {
          validUntil: from.toISOString(),
          renewalRequestedAt: m.renewalRequestedAt?.toISOString() ?? null,
        },
        after: {
          validUntil: to.toISOString(),
          renewalRequestedAt: null,
        },
        metadata: { constituentId: id, memberName: name },
        request: input.request,
      });
      result.renewed.push({ constituentId: id, name, validUntil: to.toISOString() });
    }
    return result;
  });
}

/** A member asks for their card to be renewed. Asking twice is fine. */
export async function requestRenewal(constituentId: string, now = new Date()) {
  const [m] = await dbClient.db
    .select({
      id: schema.Members.id,
      startedAt: schema.Members.startedAt,
      validUntil: schema.Members.validUntil,
      status: schema.Members.status,
      renewalRequestedAt: schema.Members.renewalRequestedAt,
    })
    .from(schema.Members)
    .where(currentMembershipOf([constituentId]))
    .orderBy(desc(schema.Members.startedAt))
    .limit(1);
  if (!m) throw new ApiError("You don't have a current membership to renew.", 404);
  if (m.status !== "ACTIVE") throw new ApiError(`Your membership is ${m.status.toLowerCase()}. Please contact the membership team.`, 409);

  const validUntil = cardValidUntil(m);
  const opensAt = new Date(validUntil.getTime() - RENEWAL_WINDOW_DAYS * DAY);
  if (now < opensAt) {
    throw new ApiError(
      `Your card is valid until ${validUntil.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" })}. You can ask to renew it from ${opensAt.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" })}.`,
      409,
    );
  }
  const requestedAt = m.renewalRequestedAt ?? now;
  if (!m.renewalRequestedAt) {
    await dbClient.db.update(schema.Members).set({ renewalRequestedAt: now }).where(eq(schema.Members.id, m.id));
  }
  return { validUntil: validUntil.toISOString(), renewalRequestedAt: requestedAt.toISOString() };
}

/** Every renewal across a person's memberships, newest first. */
export async function getRenewalHistory(constituentId: string) {
  const rows = await dbClient.db
    .select({
      id: schema.MemberRenewals.id,
      fromValidUntil: schema.MemberRenewals.fromValidUntil,
      toValidUntil: schema.MemberRenewals.toValidUntil,
      renewedAt: schema.MemberRenewals.renewedAt,
      renewedByFirst: schema.Constituents.firstName,
      renewedByLast: schema.Constituents.lastName,
    })
    .from(schema.MemberRenewals)
    .innerJoin(schema.Members, eq(schema.Members.id, schema.MemberRenewals.memberId))
    .leftJoin(schema.Constituents, eq(schema.Constituents.id, schema.MemberRenewals.renewedBy))
    .where(eq(schema.Members.constituentId, constituentId))
    .orderBy(desc(schema.MemberRenewals.renewedAt));
  return rows.map((r) => ({
    id: r.id,
    fromValidUntil: r.fromValidUntil.toISOString(),
    toValidUntil: r.toValidUntil.toISOString(),
    renewedAt: r.renewedAt.toISOString(),
    renewedBy: r.renewedByFirst ? `${r.renewedByFirst} ${r.renewedByLast ?? ""}`.trim() : undefined,
  }));
}

/** Members waiting for a renewal they asked for (for admins and the membership team). */
export async function pendingRenewalRequests() {
  return dbClient.db
    .select({
      memberId: schema.Members.id,
      constituentId: schema.Members.constituentId,
      requestedAt: schema.Members.renewalRequestedAt,
      firstName: schema.Constituents.firstName,
      lastName: schema.Constituents.lastName,
      preferredName: schema.Constituents.preferredName,
    })
    .from(schema.Members)
    .innerJoin(schema.Constituents, eq(schema.Constituents.id, schema.Members.constituentId))
    .where(
      and(
        sql`${schema.Members.renewalRequestedAt} is not null`,
        isNull(schema.Members.endedAt),
        eq(schema.Members.status, "ACTIVE"),
      ),
    )
    .orderBy(desc(schema.Members.renewalRequestedAt))
    .limit(100);
}
