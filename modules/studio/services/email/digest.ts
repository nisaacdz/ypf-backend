/**
 * Email for the "tell me when" choices (Work stores them: review, decisions, requests, renders; each has an
 * In-app and an Email switch). The in-app list is worked out from the data when asked, so email works the same
 * way: every few minutes, for each person who has Email on for something, take the notifications they would see
 * in the app, keep the kinds they switched Email on for, drop the ones already emailed, and send them in ONE email.
 *
 *  · What goes out is the notification's title and a link, never its body: no comment text, no names of
 *    children, no consent details. Consent withdrawals and takedowns have no switch (they are never emailed).
 *  · Never twice: each notification key is recorded per person (studio.email_sent) in the same step that sends.
 *  · Rate limit: at most one email per person every 30 minutes and 6 a day; what doesn't fit goes in the next one
 *    (for up to a day), at most 10 titles per email with "and N more" after them.
 *  · A failed send records nothing, so the next run tries again. Tests stub the mail sender.
 */
import { randomUUID } from "crypto";
import { and, eq, gte, inArray, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import variables from "@/configs/env";
import logger from "@/configs/logger";
import { Constituents } from "@/db/schema/core";
import { sendEmail } from "@/shared/utils/email";
import { StudioEmailSent, StudioNotifyPrefs } from "../../db/schema";
import { registerCreativeSources } from "../creative/sources";
import { registerLibrarySources } from "../library/sources";
import { registerPublishing } from "../publishing";
import { collectNotes, type StudioNote } from "../sources";
import { studioRolesOf, viewerFor, isStudioStaff } from "../work/access";
import { notifyKind, type NotifyPrefs } from "../work/inbox";

export const LOOKBACK_MS = 24 * 3_600_000;
export const MIN_GAP_MS = 30 * 60_000;
export const MAX_PER_DAY = 6;
export const MAX_TITLES = 10;

const studioUrl = (): string => (variables.app.studioUrl?.trim() || (variables.app.isProduction ? "https://studio.ypfafrica.org" : "http://localhost:3300")).replace(/\/+$/, "");
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
// eslint-disable-next-line no-control-regex
const clean = (s: string) => s.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 140);

export interface DigestResult {
  people: number;
  emails: number;
  notifications: number;
}

/** The notifications this person asked to be emailed about and hasn't been yet, newest first. */
async function dueNotes(constituentId: string, prefs: NotifyPrefs, now: Date): Promise<StudioNote[]> {
  const viewer = await viewerFor(constituentId);
  if (!isStudioStaff(viewer.subject)) return [];
  const notes = await collectNotes({ constituentId, roles: studioRolesOf(viewer.subject) }, new Date(now.getTime() - LOOKBACK_MS));
  const wanted = notes.filter((n) => {
    const kind = notifyKind(n);
    return !!kind && prefs[kind]?.email === true && !!n.href?.startsWith("/");
  });
  if (!wanted.length) return [];
  const sent = new Set((await dbClient.db.select({ k: StudioEmailSent.noteKey }).from(StudioEmailSent).where(and(eq(StudioEmailSent.constituentId, constituentId), inArray(StudioEmailSent.noteKey, wanted.map((n) => n.id))))).map((r) => r.k));
  return wanted.filter((n) => !sent.has(n.id));
}

/** Whether the rate limit lets an email out now. */
async function mayEmail(constituentId: string, now: Date): Promise<boolean> {
  const [r] = await dbClient.db
    .select({ last: sql<Date | null>`max(${StudioEmailSent.sentAt})`, today: sql<number>`count(distinct ${StudioEmailSent.batchId})::int` })
    .from(StudioEmailSent)
    .where(and(eq(StudioEmailSent.constituentId, constituentId), gte(StudioEmailSent.sentAt, new Date(now.getTime() - LOOKBACK_MS))));
  if ((r?.today ?? 0) >= MAX_PER_DAY) return false;
  return !r?.last || now.getTime() - new Date(r.last).getTime() >= MIN_GAP_MS;
}

export function compose(notes: StudioNote[]): { subject: string; html: string; text: string } {
  const shown = notes.slice(0, MAX_TITLES);
  const more = notes.length - shown.length;
  const base = studioUrl();
  const subject = notes.length === 1 ? `YPF Studio: ${clean(notes[0].title)}`.slice(0, 160) : `YPF Studio: ${notes.length} updates for you`;
  const items = shown.map((n) => ({ title: clean(n.title), url: `${base}${n.href}` }));
  const settings = `${base}/settings`;
  const html = [
    "<p>Hello,</p>",
    `<p>${notes.length === 1 ? "There is an update for you in YPF Studio:" : "There are updates for you in YPF Studio:"}</p>`,
    `<ul>${items.map((i) => `<li><a href="${esc(i.url)}">${esc(i.title)}</a></li>`).join("")}</ul>`,
    more > 0 ? `<p>and ${more} more. <a href="${esc(`${base}/notifications`)}">Open your notifications</a>.</p>` : "",
    `<p style="color:#71717a;font-size:12px">You get this because Email is switched on for these updates. Change it in <a href="${esc(settings)}">Studio settings</a>. Details stay in Studio; this email only has titles.</p>`,
  ].join("");
  const text = [notes.length === 1 ? "An update for you in YPF Studio:" : "Updates for you in YPF Studio:", ...items.map((i) => `- ${i.title}: ${i.url}`), more > 0 ? `and ${more} more: ${base}/notifications` : "", `Change this in Studio settings: ${settings}`].filter(Boolean).join("\n");
  return { subject, html, text };
}

/** One person's turn: returns how many notifications went out (0 when none, rate-limited, or no address). */
export async function emailPerson(constituentId: string, prefs: NotifyPrefs, now: Date): Promise<number> {
  if (!Object.values(prefs).some((p) => p?.email === true)) return 0;
  const [c] = await dbClient.db.select({ email: Constituents.email, orgEmail: Constituents.orgEmail }).from(Constituents).where(eq(Constituents.id, constituentId));
  const to = c?.orgEmail || c?.email;
  if (!to) return 0;
  const notes = await dueNotes(constituentId, prefs, now);
  if (!notes.length || !(await mayEmail(constituentId, now))) return 0;
  const batch = notes.slice(0, MAX_TITLES);
  const batchId = randomUUID();
  // Claim first: the primary key makes a second runner (or a retry racing this one) lose, so nothing goes twice.
  const claimed = await dbClient.db.insert(StudioEmailSent).values(batch.map((n) => ({ constituentId, noteKey: n.id, batchId, sentAt: now }))).onConflictDoNothing().returning({ k: StudioEmailSent.noteKey });
  const won = new Set(claimed.map((r) => r.k));
  const mine = batch.filter((n) => won.has(n.id));
  if (!mine.length) return 0;
  const mail = compose(mine);
  try {
    await sendEmail(to, mail.subject, mail.html, mail.text);
  } catch (err) {
    // Give the claim back so the next run tries again.
    await dbClient.db.delete(StudioEmailSent).where(and(eq(StudioEmailSent.constituentId, constituentId), eq(StudioEmailSent.batchId, batchId)));
    logger.warn({ err }, "Studio notification email not sent");
    return 0;
  }
  return mine.length;
}

export async function runEmailDigest(now = new Date()): Promise<DigestResult> {
  // The notification sources register when each area's router loads; make sure they have, wherever this runs.
  registerLibrarySources();
  registerCreativeSources();
  registerPublishing();
  const rows = await dbClient.db.select({ id: StudioNotifyPrefs.constituentId, prefs: StudioNotifyPrefs.prefs }).from(StudioNotifyPrefs);
  const result: DigestResult = { people: 0, emails: 0, notifications: 0 };
  for (const r of rows) {
    try {
      const n = await emailPerson(r.id, r.prefs ?? {}, now);
      if (n) {
        result.emails += 1;
        result.notifications += n;
      }
      result.people += 1;
    } catch (err) {
      logger.warn({ err }, "Studio notification email failed for one person");
    }
  }
  return result;
}
