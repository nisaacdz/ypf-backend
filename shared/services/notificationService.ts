/**
 * UMS notifications, worked out from the state of things when asked (so
 * they're never out of date and nothing has to remember to send them).
 *
 * For everyone:
 *  - announcements sent to you
 *  - dues reminders for the current month
 *  - events you registered for that start within two days
 *  - decisions on role changes for you, and leadership roles given or removed
 *  - changes to your membership status, and your card running out soon
 *
 * For people who look after others:
 *  - role changes waiting for review (people who manage roles)
 *  - new contact form messages (admins)
 *  - new membership and volunteer applications (HR)
 *  - changes to the dues amount waiting for approval (the super admin),
 *  - membership card renewals members asked for (admins and the membership
 *    team), and the decision for whoever asked
 *
 * Each notification has a stable key; app.notification_reads remembers which
 * ones you've read. Announcements also keep their own read flag, which stays
 * in step both ways.
 */
import { and, desc, eq, gt, gte, inArray, isNull, lte, ne, or } from "drizzle-orm";
import dbClient from "@/configs/db";
import schema from "@/db/schema";
import { getRole } from "@/modules/core/public";
import { RENEWAL_WINDOW_DAYS, cardValidUntil, pendingRenewalRequests } from "@/shared/services/membershipRenewalService";
import { AuditEvents, RoleRequests } from "@/modules/core/db/schema";
import type { RoleVisibility } from "@/modules/core/policy/visibility";

const DAY = 86_400_000;

export type Notification = {
  id: string;
  at: string;
  kind: "announcement" | "dues" | "event" | "role" | "membership" | "review" | "message" | "application";
  title: string;
  body: string | null;
  href: string | null;
  tone: "good" | "warn" | "bad" | "info";
};

/** What the caller may see beyond their own notifications; worked out by the route. */
export type NotificationScope = {
  constituentId: string;
  /** Role requests in these apps (null = none, because they don't manage roles). */
  roles: RoleVisibility | null;
  /** Admins read the contact form inbox. */
  contactInbox: boolean;
  /** HR reviews membership and volunteer applications. */
  applications: boolean;
  /** The super admin approves changes to the dues amount. */
  duesApprover: boolean;
};

const roleLabel = (key: string) => getRole(key)?.label ?? key;
const fullName = (p: { firstName: string; lastName: string; preferredName?: string | null }) => `${p.preferredName || p.firstName} ${p.lastName}`.trim();
const day = (d: Date) => d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "Africa/Accra" });
const when = (d: Date) => d.toLocaleString("en-GB", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Africa/Accra" });
const monthOf = (d: Date) => d.toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });

async function namesOf(ids: (string | null)[]) {
  const want = [...new Set(ids.filter((x): x is string => !!x))];
  if (!want.length) return new Map<string, string>();
  const rows = await dbClient.db
    .select({ id: schema.Constituents.id, firstName: schema.Constituents.firstName, lastName: schema.Constituents.lastName, preferredName: schema.Constituents.preferredName })
    .from(schema.Constituents)
    .where(inArray(schema.Constituents.id, want));
  return new Map(rows.map((r) => [r.id, fullName(r)]));
}

/** Your own: announcements, dues, events, role decisions, membership. */
async function personal(me: string, now: Date): Promise<{ notes: Notification[]; readAnnouncements: Set<string> }> {
  const since = new Date(now.getTime() - 30 * DAY);
  const notes: Notification[] = [];

  const [announcements, dues, events, decisions, memberships, policyDecisions, leadership] = await Promise.all([
    dbClient.db
      .select({ id: schema.Announcements.id, title: schema.Announcements.title, content: schema.Announcements.content, publishedAt: schema.Announcements.publishedAt, isRead: schema.ConstituentAnnouncements.isRead })
      .from(schema.ConstituentAnnouncements)
      .innerJoin(schema.Announcements, eq(schema.Announcements.id, schema.ConstituentAnnouncements.announcementId))
      .where(
        and(
          eq(schema.ConstituentAnnouncements.constituentId, me),
          eq(schema.Announcements.status, "PUBLISHED"),
          gt(schema.Announcements.publishedAt, since),
          or(isNull(schema.Announcements.expiresAt), gt(schema.Announcements.expiresAt, now)),
        ),
      )
      .orderBy(desc(schema.Announcements.publishedAt))
      .limit(50),
    dbClient.db
      .select({ id: schema.DuesReminders.id, createdAt: schema.DuesReminders.createdAt, amount: schema.Dues.amount, currency: schema.Dues.currency, periodStart: schema.Dues.periodStart, periodEnd: schema.Dues.periodEnd })
      .from(schema.DuesReminders)
      .innerJoin(schema.Dues, eq(schema.Dues.id, schema.DuesReminders.duesId))
      .where(and(eq(schema.DuesReminders.constituentId, me), eq(schema.DuesReminders.dismissed, false)))
      .orderBy(desc(schema.DuesReminders.createdAt))
      .limit(6),
    dbClient.db
      .select({ id: schema.Events.id, name: schema.Events.name, start: schema.Events.scheduledStart, location: schema.Events.location, meetingLink: schema.Events.meetingLink, registeredAt: schema.EventAttendees.registeredAt })
      .from(schema.EventAttendees)
      .innerJoin(schema.Events, eq(schema.Events.id, schema.EventAttendees.eventId))
      .where(
        and(
          eq(schema.EventAttendees.constituentId, me),
          inArray(schema.EventAttendees.status, ["ACCEPTED", "INVITED"]),
          eq(schema.Events.status, "UPCOMING"),
          gt(schema.Events.scheduledStart, now),
          lte(schema.Events.scheduledStart, new Date(now.getTime() + 2 * DAY)),
        ),
      ),
    dbClient.db
      .select()
      .from(RoleRequests)
      .where(and(eq(RoleRequests.constituentId, me), inArray(RoleRequests.status, ["APPROVED", "DECLINED"]), gt(RoleRequests.decidedAt, since)))
      .orderBy(desc(RoleRequests.decidedAt))
      .limit(20),
    dbClient.db.select().from(schema.Members).where(eq(schema.Members.constituentId, me)).orderBy(desc(schema.Members.startedAt)).limit(1),
    dbClient.db
      .select()
      .from(schema.DuesPolicyRequests)
      .where(and(eq(schema.DuesPolicyRequests.requestedBy, me), inArray(schema.DuesPolicyRequests.status, ["APPROVED", "DECLINED"]), gt(schema.DuesPolicyRequests.decidedAt, since)))
      .orderBy(desc(schema.DuesPolicyRequests.decidedAt))
      .limit(10),
    dbClient.db
      .select({ id: AuditEvents.id, action: AuditEvents.action, metadata: AuditEvents.metadata, actorId: AuditEvents.actorId, occurredAt: AuditEvents.occurredAt })
      .from(AuditEvents)
      .where(
        and(
          eq(AuditEvents.module, "core"),
          inArray(AuditEvents.action, ["leadership.granted", "leadership.removed"]),
          eq(AuditEvents.resourceType, "constituent"),
          eq(AuditEvents.resourceId, me),
          gt(AuditEvents.occurredAt, since),
        ),
      )
      .orderBy(desc(AuditEvents.occurredAt))
      .limit(10),
  ]);

  for (const a of announcements) {
    notes.push({
      id: `ann:${a.id}`,
      at: a.publishedAt!.toISOString(),
      kind: "announcement",
      title: a.title,
      body: a.content.replace(/<[^>]+>/g, " ").replace(/[#*_`>]/g, "").replace(/\s+/g, " ").trim().slice(0, 160) || null,
      href: `/dashboard/me/announcements/${a.id}`,
      tone: "info",
    });
  }
  for (const d of dues) {
    notes.push({
      id: `dues:${d.id}`,
      at: d.createdAt.toISOString(),
      kind: "dues",
      title: `Your dues for ${monthOf(d.periodStart)} aren't fully paid`,
      body: `${d.currency} ${Number(d.amount).toFixed(2)} · due by ${day(d.periodEnd)}`,
      href: "/dashboard/me/dues",
      tone: "warn",
    });
  }
  for (const e of events) {
    notes.push({
      id: `event:${e.id}:soon`,
      // Shown from two days before, so it sorts as arriving then.
      at: new Date(Math.max(e.start.getTime() - 2 * DAY, e.registeredAt.getTime())).toISOString(),
      kind: "event",
      title: `Coming up: ${e.name}`,
      body: [when(e.start), e.location || (e.meetingLink ? "Online" : null)].filter(Boolean).join(" · "),
      href: `/dashboard/directory/events/${e.id}`,
      tone: "info",
    });
  }

  const deciders = await namesOf([...decisions.map((d) => d.decidedBy), ...policyDecisions.map((d) => d.decidedBy)]);
  for (const r of policyDecisions) {
    const approved = r.status === "APPROVED";
    notes.push({
      id: `duespolicy:${r.id}:${r.status}`,
      at: r.decidedAt!.toISOString(),
      kind: "dues",
      title: approved ? `Approved: dues are now ${r.currency} ${r.amount} a month` : `Declined: dues change to ${r.currency} ${r.amount}`,
      body: [r.decidedBy ? `By ${deciders.get(r.decidedBy) ?? "the super admin"}` : null, r.decisionComment].filter(Boolean).join(" · ") || null,
      href: "/dashboard/admin/dues",
      tone: approved ? "good" : "bad",
    });
  }
  for (const r of decisions) {
    const label = roleLabel(r.role);
    const approved = r.status === "APPROVED";
    const title =
      r.action === "REVOKE"
        ? approved ? `Your ${label} role was removed` : `Your ${label} role stays`
        : approved ? `You now have the ${label} role` : `The request to give you the ${label} role was declined`;
    notes.push({
      id: `role:${r.id}:${r.status}`,
      at: r.decidedAt!.toISOString(),
      kind: "role",
      title,
      body: [r.decidedBy ? `By ${deciders.get(r.decidedBy) ?? "an admin"}` : null, r.decisionComment].filter(Boolean).join(" · ") || null,
      href: null,
      tone: r.action === "REVOKE" ? (approved ? "warn" : "info") : approved ? "good" : "bad",
    });
  }

  const leaders = await namesOf(leadership.map((l) => l.actorId));
  for (const l of leadership) {
    const label = String((l.metadata as { label?: unknown } | null)?.label ?? "leadership");
    const granted = l.action === "leadership.granted";
    notes.push({
      id: `leadership:${l.id}`,
      at: l.occurredAt.toISOString(),
      kind: "role",
      title: granted ? `You are now ${label.toLowerCase()}` : `You are no longer ${label.toLowerCase()}`,
      body: l.actorId ? `By ${leaders.get(l.actorId) ?? "a super admin"}` : null,
      href: null,
      tone: granted ? "good" : "warn",
    });
  }

  const membership = memberships[0];
  if (membership) {
    const changes = await dbClient.db
      .select()
      .from(schema.MemberStatusChanges)
      .where(and(eq(schema.MemberStatusChanges.memberId, membership.id), gt(schema.MemberStatusChanges.changedAt, since), or(isNull(schema.MemberStatusChanges.changedBy), ne(schema.MemberStatusChanges.changedBy, me))))
      .orderBy(desc(schema.MemberStatusChanges.changedAt))
      .limit(10);
    for (const c of changes) {
      notes.push({
        id: `member:${c.id}`,
        at: c.changedAt.toISOString(),
        kind: "membership",
        title: `Your membership is now ${c.toStatus.toLowerCase()}`,
        body: c.reason,
        href: "/dashboard/me/membership-card",
        tone: c.toStatus === "ACTIVE" ? "good" : "warn",
      });
    }
    // Same date the card prints; it moves forward each time it's renewed.
    const validUntil = cardValidUntil(membership);
    const active = membership.status === "ACTIVE" && (!membership.endedAt || membership.endedAt > now);
    if (active && validUntil > now && validUntil.getTime() - now.getTime() <= RENEWAL_WINDOW_DAYS * DAY) {
      notes.push({
        id: `card:${membership.id}:${validUntil.toISOString().slice(0, 10)}`,
        at: new Date(validUntil.getTime() - RENEWAL_WINDOW_DAYS * DAY).toISOString(),
        kind: "membership",
        title: `Your membership card runs out on ${day(validUntil)}`,
        body: membership.renewalRequestedAt
          ? "You've asked to renew it. We'll let you know when it's done."
          : "Ask to renew it from your membership card page. After that date, a scan of your card shows it as expired.",
        href: "/dashboard/me/membership-card",
        tone: "warn",
      });
    }
    if (active && validUntil <= now) {
      notes.push({
        id: `card-expired:${membership.id}:${validUntil.toISOString().slice(0, 10)}`,
        at: validUntil.toISOString(),
        kind: "membership",
        title: "Your membership card has run out",
        body: membership.renewalRequestedAt
          ? "You've asked to renew it. We'll let you know when it's done."
          : "Ask to renew it from your membership card page.",
        href: "/dashboard/me/membership-card",
        tone: "bad",
      });
    }
    const renewals = await dbClient.db
      .select()
      .from(schema.MemberRenewals)
      .where(and(eq(schema.MemberRenewals.memberId, membership.id), gt(schema.MemberRenewals.renewedAt, since)))
      .orderBy(desc(schema.MemberRenewals.renewedAt))
      .limit(5);
    for (const r of renewals) {
      notes.push({
        id: `renewed:${r.id}`,
        at: r.renewedAt.toISOString(),
        kind: "membership",
        title: `Your membership card is renewed until ${day(r.toValidUntil)}`,
        body: null,
        href: "/dashboard/me/membership-card",
        tone: "good",
      });
    }
  }

  return { notes, readAnnouncements: new Set(announcements.filter((a) => a.isRead).map((a) => `ann:${a.id}`)) };
}

/** For people who look after others: reviews, messages, applications. */
async function stewardship(scope: NotificationScope, now: Date): Promise<Notification[]> {
  const since = new Date(now.getTime() - 30 * DAY);
  const me = scope.constituentId;
  const notes: Notification[] = [];

  const [requests, messages, applications, policyRequests] = await Promise.all([
    scope.roles
      ? dbClient.db
          .select()
          .from(RoleRequests)
          .where(
            and(
              eq(RoleRequests.status, "PENDING"),
              ne(RoleRequests.requestedBy, me),
              ne(RoleRequests.constituentId, me),
              scope.roles.all ? undefined : inArray(RoleRequests.module, scope.roles.modules.length ? scope.roles.modules : ["-"]),
            ),
          )
          .orderBy(desc(RoleRequests.requestedAt))
          .limit(50)
      : Promise.resolve([]),
    scope.contactInbox
      ? dbClient.db
          .select({ id: schema.ContactSubmissions.id, name: schema.ContactSubmissions.name, subject: schema.ContactSubmissions.subject, createdAt: schema.ContactSubmissions.createdAt })
          .from(schema.ContactSubmissions)
          .where(and(eq(schema.ContactSubmissions.status, "NEW"), gte(schema.ContactSubmissions.createdAt, since)))
          .orderBy(desc(schema.ContactSubmissions.createdAt))
          .limit(50)
      : Promise.resolve([]),
    scope.applications
      ? dbClient.db
          .select({
            id: schema.Applications.id,
            createdAt: schema.Applications.createdAt,
            firstName: schema.Constituents.firstName,
            lastName: schema.Constituents.lastName,
            preferredName: schema.Constituents.preferredName,
            membership: schema.MembershipApplications.id,
            volunteer: schema.VolunteerApplications.id,
          })
          .from(schema.Applications)
          .innerJoin(schema.Constituents, eq(schema.Constituents.id, schema.Applications.constituentId))
          .leftJoin(schema.MembershipApplications, eq(schema.MembershipApplications.applicationId, schema.Applications.id))
          .leftJoin(schema.VolunteerApplications, eq(schema.VolunteerApplications.applicationId, schema.Applications.id))
          .where(and(eq(schema.Applications.status, "PENDING"), gte(schema.Applications.createdAt, since)))
          .orderBy(desc(schema.Applications.createdAt))
          .limit(50)
      : Promise.resolve([]),
    scope.duesApprover
      ? dbClient.db
          .select()
          .from(schema.DuesPolicyRequests)
          .where(and(eq(schema.DuesPolicyRequests.status, "PENDING"), ne(schema.DuesPolicyRequests.requestedBy, me)))
      : Promise.resolve([]),
  ]);

  if (scope.duesApprover || scope.applications || scope.contactInbox) {
    for (const r of await pendingRenewalRequests()) {
      if (!r.requestedAt || r.constituentId === me) continue;
      notes.push({
        id: `review:renewal:${r.memberId}:${r.requestedAt.toISOString().slice(0, 10)}`,
        at: r.requestedAt.toISOString(),
        kind: "review",
        title: `To renew: ${`${r.preferredName || r.firstName} ${r.lastName}`.trim()}'s membership card`,
        body: "They asked for a renewal",
        href: "/dashboard/admin/users?card=requested",
        tone: "info",
      });
    }
  }

  const names = await namesOf([...requests.flatMap((r) => [r.constituentId, r.requestedBy]), ...policyRequests.map((r) => r.requestedBy)]);
  for (const r of policyRequests) {
    notes.push({
      id: `review:duespolicy:${r.id}`,
      at: r.requestedAt.toISOString(),
      kind: "review",
      title: `To approve: dues change to ${r.currency} ${r.amount} a month`,
      body: [r.previousAmount ? `Now ${r.previousCurrency} ${r.previousAmount}` : null, `Asked by ${names.get(r.requestedBy) ?? "Finance"}`, r.reason].filter(Boolean).join(" · "),
      href: "/dashboard/approvals",
      tone: "info",
    });
  }
  for (const r of requests) {
    const label = roleLabel(r.role);
    notes.push({
      id: `review:${r.id}`,
      at: r.requestedAt.toISOString(),
      kind: "review",
      title: r.action === "REVOKE" ? `To review: remove ${label} from ${names.get(r.constituentId) ?? "someone"}` : `To review: give ${names.get(r.constituentId) ?? "someone"} the ${label} role`,
      body: `Asked by ${names.get(r.requestedBy) ?? "someone"} · ${r.reason}`,
      href: `/dashboard/admin/access?tab=waiting&review=${r.id}`,
      tone: "info",
    });
  }
  for (const m of messages) {
    notes.push({ id: `message:${m.id}`, at: m.createdAt.toISOString(), kind: "message", title: `New message: ${m.subject}`, body: `From ${m.name}`, href: "/dashboard/admin/contact-submissions", tone: "info" });
  }
  for (const a of applications) {
    const what = a.membership ? "membership" : a.volunteer ? "volunteer" : null;
    if (!what) continue;
    notes.push({
      id: `application:${a.id}`,
      at: a.createdAt.toISOString(),
      kind: "application",
      title: `New ${what} application`,
      body: fullName(a),
      href: `/dashboard/directory/registrations?tab=${what}`,
      tone: "info",
    });
  }
  return notes;
}

async function compute(scope: NotificationScope, now: Date) {
  const [mine, others] = await Promise.all([personal(scope.constituentId, now), stewardship(scope, now)]);
  const notes = [...mine.notes, ...others].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 200);
  return { notes, readAnnouncements: mine.readAnnouncements };
}

export async function listNotifications(scope: NotificationScope, now = new Date()) {
  const { notes, readAnnouncements } = await compute(scope, now);
  const read = notes.length
    ? new Set(
        (
          await dbClient.db
            .select({ key: schema.UmsNotificationReads.key })
            .from(schema.UmsNotificationReads)
            .where(and(eq(schema.UmsNotificationReads.constituentId, scope.constituentId), inArray(schema.UmsNotificationReads.key, notes.map((n) => n.id))))
        ).map((r) => r.key),
      )
    : new Set<string>();
  const items = notes.map((n) => ({ ...n, read: read.has(n.id) || readAnnouncements.has(n.id) }));
  return { items, unread: items.filter((n) => !n.read).length };
}

/** Marks some (or all current) notifications read. Announcements are marked read in their own table too. */
export async function markNotificationsRead(scope: NotificationScope, ids?: string[], now = new Date()) {
  const keys = ids?.length ? ids : (await compute(scope, now)).notes.map((n) => n.id);
  if (!keys.length) return;
  await dbClient.db
    .insert(schema.UmsNotificationReads)
    .values(keys.slice(0, 500).map((key) => ({ constituentId: scope.constituentId, key })))
    .onConflictDoNothing();
  const announcementIds = keys.filter((k) => k.startsWith("ann:")).map((k) => k.slice(4)).filter((id) => /^[0-9a-f-]{36}$/i.test(id));
  if (announcementIds.length) {
    await dbClient.db
      .update(schema.ConstituentAnnouncements)
      .set({ isRead: true, readAt: now })
      .where(and(eq(schema.ConstituentAnnouncements.constituentId, scope.constituentId), inArray(schema.ConstituentAnnouncements.announcementId, announcementIds), eq(schema.ConstituentAnnouncements.isRead, false)));
  }
}
