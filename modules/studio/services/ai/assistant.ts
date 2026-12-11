/**
 * The Studio assistant (GTAI for Studio): a person's conversations, kept per person.
 *
 *  · Replies come from the core AI gateway and are advisory: grounded on tool results the person may see,
 *    attached documents are untrusted data, personal identifiers are redacted, restricted fields never leave.
 *  · A request for a blocked operation (06 §3) is refused here, before any model call, and costs nothing.
 *  · Each answered message is priced and recorded against the AI budget in the same transaction that saves it.
 *  · If AI can't be used (no provider, switched off, daily token cap) the gateway's 503/403/429 passes straight
 *    through and nothing is saved: the screen shows the message and keeps the person's text.
 *  · Attached library items are kept as ids only; media is never sent to an AI provider (children's images).
 */
import { and, asc, desc, eq, gte, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import { Constituents } from "@/db/schema/core";
import { ApiError } from "@/shared/types";
import { recordAuditEvent, type Actor, type RequestContext, type UntrustedDocument } from "@/modules/core/public";
import { StudioAiChatMessages, StudioAiChatShares, StudioAiChats } from "../../db/schema";
import { registerNoteSource } from "../sources";
import type { Caller as ActionCaller } from "../creative/access";
import { runAssistantAction, type AssistantCardRow } from "./actions";
import { studioPeople } from "./admin";
import { ask } from "./ask";
import { StudioAi } from "./features";
import { blockedOperation } from "./safeguards";
import { guardAiSpend, recordAiSpend } from "./spend";

type Caller = Actor & { type: "USER" };

export interface AssistantMessageDto {
  id: string;
  role: "user" | "assistant";
  text: string;
  at: string;
  cards?: unknown[];
  followUps?: string[];
  attachments?: string[];
  docs?: string[];
}
export interface AssistantChatDto {
  id: string;
  title: string;
  ownerId: string;
  updatedAt: string;
  messages: AssistantMessageDto[];
  sharedWith?: string[];
}

const MAX_MESSAGES = 200;
const HISTORY = 8;

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

async function loadChat(viewerId: string, chatId: string, ownerOnly: boolean) {
  const [chat] = await dbClient.db.select().from(StudioAiChats).where(eq(StudioAiChats.id, chatId));
  if (!chat) throw new ApiError("Conversation not found", 404);
  if (chat.ownerId !== viewerId) {
    if (ownerOnly) throw new ApiError("Conversation not found", 404);
    const [share] = await dbClient.db.select().from(StudioAiChatShares).where(and(eq(StudioAiChatShares.chatId, chatId), eq(StudioAiChatShares.userId, viewerId)));
    if (!share) throw new ApiError("Conversation not found", 404);
  }
  return chat;
}

async function chatDto(viewerId: string, chatId: string): Promise<AssistantChatDto> {
  const chat = await loadChat(viewerId, chatId, false);
  const msgs = await dbClient.db.select().from(StudioAiChatMessages).where(eq(StudioAiChatMessages.chatId, chatId)).orderBy(asc(StudioAiChatMessages.seq));
  const owner = chat.ownerId === viewerId;
  const shares = owner ? await dbClient.db.select({ u: StudioAiChatShares.userId }).from(StudioAiChatShares).where(eq(StudioAiChatShares.chatId, chatId)) : [];
  return {
    id: chat.id,
    title: chat.title,
    ownerId: chat.ownerId,
    updatedAt: chat.updatedAt.toISOString(),
    messages: msgs.map((m) => ({
      id: m.id,
      role: m.role as "user" | "assistant",
      text: m.text,
      at: m.at.toISOString(),
      ...(m.cards?.length ? { cards: m.cards } : {}),
      ...(m.followUps?.length ? { followUps: m.followUps } : {}),
      ...(m.attachments?.length ? { attachments: m.attachments } : {}),
      ...(m.docs?.length ? { docs: m.docs } : {}),
    })),
    ...(owner ? { sharedWith: shares.map((s) => s.u) } : {}),
  };
}

export async function assistantChats(viewerId: string) {
  const rows = await dbClient.db.select().from(StudioAiChats).where(eq(StudioAiChats.ownerId, viewerId)).orderBy(desc(StudioAiChats.updatedAt));
  return rows.map((c) => ({ id: c.id, title: c.title, updatedAt: c.updatedAt.toISOString() }));
}

export const assistantChat = chatDto;

export async function sharedChats(viewerId: string) {
  const rows = await dbClient.db
    .select({ id: StudioAiChats.id, title: StudioAiChats.title, updatedAt: StudioAiChats.updatedAt, ownerId: StudioAiChats.ownerId })
    .from(StudioAiChatShares)
    .innerJoin(StudioAiChats, eq(StudioAiChats.id, StudioAiChatShares.chatId))
    .where(eq(StudioAiChatShares.userId, viewerId))
    .orderBy(desc(StudioAiChats.updatedAt));
  return rows.map((c) => ({ ...c, updatedAt: c.updatedAt.toISOString() }));
}

export async function assistantDelete(viewerId: string, chatId: string): Promise<void> {
  await dbClient.db.delete(StudioAiChats).where(and(eq(StudioAiChats.id, chatId), eq(StudioAiChats.ownerId, viewerId)));
}

export interface SendInput {
  chatId: string | null;
  text: string;
  attachments: string[];
  docs: { name: string; text: string }[];
}

async function history(chatId: string): Promise<string> {
  const rows = await dbClient.db.select().from(StudioAiChatMessages).where(eq(StudioAiChatMessages.chatId, chatId)).orderBy(desc(StudioAiChatMessages.seq)).limit(HISTORY);
  return rows
    .reverse()
    .map((m) => `${m.role === "user" ? "Person" : "GTAI"}: ${clip(m.text, 800)}`)
    .join("\n");
}

type NewMessage = Omit<typeof StudioAiChatMessages.$inferInsert, "chatId" | "seq" | "id">;

/** One turn: the person's message and the assistant's reply, saved together. */
export async function assistantSend(actor: Caller, input: SendInput, request?: RequestContext): Promise<AssistantChatDto> {
  const text = input.text.trim();
  if (text.length < 2) throw new ApiError("Type a message", 400);
  const me = actor.constituentId;
  const existing = input.chatId ? await loadChat(me, input.chatId, true) : null;
  if (existing) {
    const [n] = await dbClient.db.select({ n: sql<number>`count(*)::int` }).from(StudioAiChatMessages).where(eq(StudioAiChatMessages.chatId, existing.id));
    if ((n?.n ?? 0) >= MAX_MESSAGES) throw new ApiError("This conversation is full. Start a new one.", 422, "CHAT_FULL");
  }

  const userMsg: NewMessage = { role: "user", text, attachments: input.attachments, docs: input.docs.map((d) => d.name), at: new Date() };
  let reply: { text: string; cards?: unknown[]; followUps?: string[] };
  let charge = false;

  const blocked = blockedOperation(text);
  if (blocked) {
    reply = { text: blocked.reply, followUps: ["How do I make a story?", "Which photos can't we post yet?"] };
    await recordAuditEvent(dbClient.db, { actor, module: "studio", action: "ai.request_blocked", metadata: { rule: blocked.rule, via: "assistant" }, request });
  } else {
    await guardAiSpend({ userId: me, featureKey: "studio.assistant" });
    const past = existing ? await history(existing.id) : "";
    const prompt = past ? `Conversation so far:\n${past}\n\nNew message from the person:\n${text}` : text;
    const documents: UntrustedDocument[] = input.docs.map((d) => ({ label: d.name, content: d.text }));
    const a = await ask({ actor, prompt: StudioAi.ASSISTANT_PROMPT, input: prompt, documents });
    reply = {
      text: a.text,
      cards: a.extras.rows.length || a.extras.links.length || a.extras.cards.length ? [...(a.extras.rows.length || a.extras.links.length ? [{ kind: "rows", rows: a.extras.rows, links: a.extras.links.length ? a.extras.links : undefined }] : []), ...a.extras.cards] : undefined,
      followUps: a.extras.followUps.length ? a.extras.followUps : undefined,
    };
    charge = true;
  }

  const chatId = await dbClient.db.transaction(async (tx) => {
    let id: string;
    let seq: number;
    if (existing) {
      id = existing.id;
      await tx.select({ id: StudioAiChats.id }).from(StudioAiChats).where(eq(StudioAiChats.id, id)).for("update");
      const [m] = await tx.select({ m: sql<number>`coalesce(max(${StudioAiChatMessages.seq}), 0)::int` }).from(StudioAiChatMessages).where(eq(StudioAiChatMessages.chatId, id));
      seq = (m?.m ?? 0) + 1;
      await tx.update(StudioAiChats).set({ updatedAt: new Date() }).where(eq(StudioAiChats.id, id));
    } else {
      [{ id }] = await tx.insert(StudioAiChats).values({ ownerId: me, title: clip(text.replace(/\s+/g, " "), 52) }).returning({ id: StudioAiChats.id });
      seq = 1;
    }
    await tx.insert(StudioAiChatMessages).values([
      { ...userMsg, chatId: id, seq },
      { chatId: id, seq: seq + 1, role: "assistant", text: reply.text, cards: reply.cards ?? null, followUps: reply.followUps ?? null, at: new Date() },
    ]);
    if (charge) await recordAiSpend({ userId: me, featureKey: "studio.assistant", subject: "Assistant question", refKind: "assistant_chat", refId: id, db: tx });
    return id;
  });
  return chatDto(me, chatId);
}

/** The buttons on a result. Cards made by other areas are handled by the area that registered them. */
export async function assistantAct(caller: ActionCaller, chatId: string, messageId: string, cardIndex: number, action: { type: string; [k: string]: unknown }): Promise<AssistantChatDto> {
  const me = caller.userId;
  const chat = await loadChat(me, chatId, true);
  // One button press at a time per conversation: a double click can't make a plan's requests twice. The card is read again once we hold the lock.
  await dbClient.db.transaction(async (lock) => {
    await lock.execute(sql`select pg_advisory_xact_lock(hashtext(${`studio.assistant.act:${chat.id}`}))`);
    const [msg] = await lock.select().from(StudioAiChatMessages).where(and(eq(StudioAiChatMessages.chatId, chat.id), eq(StudioAiChatMessages.id, messageId)));
    const card = msg?.role === "assistant" ? (msg.cards?.[cardIndex] as AssistantCardRow | undefined) : undefined;
    if (!card) throw new ApiError("That result is no longer here", 404);
    const out = await runAssistantAction({ viewerId: me, caller, chatId: chat.id, card, action });
    if (!out) return;
    await lock.select({ id: StudioAiChats.id }).from(StudioAiChats).where(eq(StudioAiChats.id, chat.id)).for("update");
    const [m] = await lock.select({ m: sql<number>`coalesce(max(${StudioAiChatMessages.seq}), 0)::int` }).from(StudioAiChatMessages).where(eq(StudioAiChatMessages.chatId, chat.id));
    if (out.text) await lock.insert(StudioAiChatMessages).values({ chatId: chat.id, seq: (m?.m ?? 0) + 1, role: "assistant", text: out.text, cards: out.cards ?? null, followUps: out.followUps ?? null });
    await lock.update(StudioAiChats).set({ updatedAt: new Date() }).where(eq(StudioAiChats.id, chat.id));
    if (out.card && msg.cards) await lock.update(StudioAiChatMessages).set({ cards: msg.cards.map((c, i) => (i === cardIndex ? out.card! : c)) }).where(eq(StudioAiChatMessages.id, msg.id));
  });
  return chatDto(me, chat.id);
}

/** Share a conversation read-only with people who hold a Studio role. */
export async function shareChat(actor: Caller, chatId: string, userIds: string[], request?: RequestContext): Promise<void> {
  const me = actor.constituentId;
  const chat = await loadChat(me, chatId, true);
  const ids = [...new Set(userIds)].filter((u) => u !== me);
  if (!ids.length) return;
  const allowed = new Set(await studioPeople());
  if (ids.some((u) => !allowed.has(u))) throw new ApiError("You can only share with people who have a Studio role.", 422, "NOT_STUDIO_PERSON");
  await dbClient.db.transaction(async (tx) => {
    await tx.insert(StudioAiChatShares).values(ids.map((userId) => ({ chatId: chat.id, userId, sharedBy: me }))).onConflictDoNothing();
    await recordAuditEvent(tx, { actor, module: "studio", action: "ai_chat.shared", resource: { type: "ai_chat", id: chat.id }, metadata: { with: ids }, request });
  });
}

// "Alex shared a conversation" in the notification list.
registerNoteSource("ai.shares", async (v, since) => {
  const rows = await dbClient.db
    .select({ chatId: StudioAiChats.id, title: StudioAiChats.title, at: StudioAiChatShares.at, first: Constituents.firstName, last: Constituents.lastName })
    .from(StudioAiChatShares)
    .innerJoin(StudioAiChats, eq(StudioAiChats.id, StudioAiChatShares.chatId))
    .innerJoin(Constituents, eq(Constituents.id, StudioAiChatShares.sharedBy))
    .where(and(eq(StudioAiChatShares.userId, v.constituentId), gte(StudioAiChatShares.at, since)));
  return rows.map((r) => ({
    id: `ai-share-${r.chatId}`,
    at: r.at.toISOString(),
    title: `${r.first} ${r.last} shared a conversation`,
    body: r.title,
    href: `/assistant?c=${r.chatId}`,
    tone: "info" as const,
  }));
});
