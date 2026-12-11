/**
 * The social accounts YPF posts to.
 *
 * Honest about what exists: there is no platform API access yet, so every account is "manual".
 * Adding or connecting an account records that YPF has it and that the comms lead says a person on
 * the team can post to it; it does not log in anywhere and stores no password or token. When a real
 * adapter (OAuth) is added, its connect flow stores encrypted tokens through the core field encryptor.
 * Only the comms lead can change accounts; connecting and disconnecting need the authenticator step-up.
 */
import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { StudioPostChannels, StudioPosts, StudioSocialAccounts, type PlatformName } from "../../db/schema";
import { StudioPermissions as P } from "../../policies";
import { namesOf } from "../work/people";
import type { Caller } from "./access";
import { adapterFor, PLATFORM_LABEL } from "./adapters";
import { recordAuditEvent, type DbOrTx } from "@/modules/core/public";

const text = (what: string) => z.string().trim().min(2, `Add the account's ${what}`).max(100);
export const NewAccount = z.object({ platform: z.enum(["instagram", "facebook", "linkedin", "x", "tiktok", "youtube", "whatsapp"]), name: text("name"), handle: text("handle") });
export const EditAccount = z.object({ name: text("name"), handle: text("handle") });

type Row = typeof StudioSocialAccounts.$inferSelect;
const dto = (a: Row) => ({ id: a.id, platform: a.platform, name: a.name, handle: a.handle, status: a.status, connectedBy: a.connectedBy, canDelete: adapterFor(a.platform).canDelete });

async function audit(c: Caller, action: string, a: Pick<Row, "id" | "platform" | "handle">, detail?: Record<string, unknown>, tx: DbOrTx = dbClient.db) {
  await recordAuditEvent(tx, { actor: c.actor, module: "studio", action, resource: { type: "social_account", id: a.id }, metadata: { platform: a.platform, handle: a.handle, ...detail }, request: c.request });
}

async function load(id: string): Promise<Row> {
  const [a] = await dbClient.db.select().from(StudioSocialAccounts).where(eq(StudioSocialAccounts.id, id));
  if (!a) throw new ApiError("Account not found", 404);
  return a;
}

/** Everyone on the Studio team may see the accounts (not tokens: there are none to show). */
export async function listAccounts(c: Caller) {
  c.needAny([P.LIBRARY_READ, P.AUDIT_READ]);
  const rows = await dbClient.db.select().from(StudioSocialAccounts).orderBy(StudioSocialAccounts.platform);
  return { rows: rows.map(dto), names: await namesOf(rows.map((r) => r.connectedBy)) };
}

const leadOnly = (c: Caller) => {
  if (!c.isLead) throw new ApiError("Only the comms lead manages the social accounts.", 403, "NOT_LEAD");
};

export async function addAccount(c: Caller, input: z.infer<typeof NewAccount>): Promise<void> {
  leadOnly(c);
  // WhatsApp is only ever a manual broadcast: there is nothing to connect, so it is ready straight away.
  const ready = input.platform === "whatsapp";
  try {
    await dbClient.db.transaction(async (tx) => {
      const [a] = await tx
        .insert(StudioSocialAccounts)
        .values({ ...input, status: ready ? "connected" : "not_connected", connectedBy: ready ? c.userId : null, connectedAt: ready ? new Date() : null, createdBy: c.userId })
        .returning();
      await audit(c, "account.added", a, { manual: true, ready }, tx);
    });
  } catch (e) {
    if ((e as { cause?: { code?: string }; code?: string })?.cause?.code === "23505" || (e as { code?: string }).code === "23505") throw new ApiError("That platform already has an account. Edit it, or remove it first.", 409, "EXISTS");
    throw e;
  }
}

export async function updateAccount(c: Caller, id: string, patch: z.infer<typeof EditAccount>): Promise<void> {
  leadOnly(c);
  const a = await load(id);
  await dbClient.db.transaction(async (tx) => {
    await tx.update(StudioSocialAccounts).set({ name: patch.name, handle: patch.handle, updatedAt: new Date() }).where(eq(StudioSocialAccounts.id, id));
    await audit(c, "account.edited", a, { before: `${a.name} ${a.handle}`, after: `${patch.name} ${patch.handle}` }, tx);
  });
}

/** Records that the account is ready for the team to post to by hand. Needs the authenticator step-up. */
export async function connectAccount(c: Caller, id: string): Promise<void> {
  c.need(P.ACCOUNTS_CONNECT);
  const a = await load(id);
  await dbClient.db.transaction(async (tx) => {
    await tx.update(StudioSocialAccounts).set({ status: "connected", mode: "manual", connectedBy: c.userId, connectedAt: new Date(), updatedAt: new Date() }).where(eq(StudioSocialAccounts.id, id));
    await audit(c, "account.connected", a, { mode: "manual", oauth: false }, tx);
  });
}

export async function disconnectAccount(c: Caller, id: string): Promise<void> {
  c.need(P.ACCOUNTS_CONNECT);
  const a = await load(id);
  await dbClient.db.transaction(async (tx) => {
    await tx
      .update(StudioSocialAccounts)
      .set({ status: "not_connected", tokenEncrypted: null, refreshEncrypted: null, connectedBy: null, connectedAt: null, updatedAt: new Date() })
      .where(eq(StudioSocialAccounts.id, id));
    await audit(c, "account.disconnected", a, undefined, tx);
  });
}

export async function removeAccount(c: Caller, id: string): Promise<void> {
  leadOnly(c);
  const [a] = await dbClient.db.select().from(StudioSocialAccounts).where(eq(StudioSocialAccounts.id, id));
  if (!a) return;
  const waiting = await dbClient.db
    .selectDistinct({ id: StudioPosts.id })
    .from(StudioPosts)
    .innerJoin(StudioPostChannels, eq(StudioPostChannels.postId, StudioPosts.id))
    .where(and(inArray(StudioPosts.status, ["approved", "scheduled"]), eq(StudioPostChannels.platform, a.platform as PlatformName)));
  if (waiting.length) throw new ApiError(`${waiting.length} approved or scheduled post${waiting.length > 1 ? "s use" : " uses"} it. Move ${waiting.length > 1 ? "them" : "it"} to other channels first.`, 409, "IN_USE");
  await dbClient.db.transaction(async (tx) => {
    await tx.delete(StudioSocialAccounts).where(eq(StudioSocialAccounts.id, id));
    await audit(c, "account.removed", a, { label: PLATFORM_LABEL[a.platform] }, tx);
  });
}

