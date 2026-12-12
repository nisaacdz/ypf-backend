/**
 * /api/v1/studio/ai: the assistant (GTAI for Studio). Advisory only; chats are private to their owner
 * unless shared read-only.
 *
 *   GET    /ai/assistant/chats               my conversations
 *   GET    /ai/assistant/shared              conversations shared with me
 *   GET    /ai/assistant/chats/:id           one conversation (mine or shared with me)
 *   DELETE /ai/assistant/chats/:id
 *   POST   /ai/assistant/send                { chatId|null, text, attachments?, docs? }  one turn
 *   POST   /ai/assistant/chats/:id/act       { messageId, cardIndex, action }            buttons on a result
 *   POST   /ai/assistant/chats/:id/share     { userIds }
 *   POST   /ai/gtai                          { question }                                quick question
 * AI unavailable (no provider, switched off, daily token cap): 503 AI_UNAVAILABLE, 403 AI_FEATURE_DISABLED, 429 AI_QUOTA_EXCEEDED.
 * Over budget: 402 AI_BUDGET_EXCEEDED.
 */
import { Router } from "express";
import { z } from "zod";
import { idempotent } from "@/modules/core/public";
import { validateBody, validateParams } from "@/shared/middlewares/validate";
import { callerOf as sessionCaller } from "../../../services/creative/access";
import "../../../services/assist";
import { assistantAct, assistantChat, assistantChats, assistantDelete, assistantSend, shareChat, sharedChats } from "../../../services/ai/assistant";
import { askGtai } from "../../../services/ai/gtai";
import { callerOf, ok, wrap } from "../../util";
import { MEDIA_WORKERS, STUDIO_PEOPLE, needAny, refuseReadOnlyOversight } from "./access";

const router = Router();
const Id = z.object({ id: z.uuid() });

router.get("/ai/assistant/chats", wrap(async (req, res) => {
  await needAny(req, MEDIA_WORKERS);
  ok(res, await assistantChats(callerOf(req).constituentId));
}));

router.get("/ai/assistant/shared", wrap(async (req, res) => {
  await needAny(req, STUDIO_PEOPLE);
  ok(res, await sharedChats(callerOf(req).constituentId));
}));

router.get("/ai/assistant/chats/:id", validateParams(Id, 404), wrap(async (req, res) => {
  await needAny(req, STUDIO_PEOPLE);
  ok(res, await assistantChat(callerOf(req).constituentId, req.params.id as string));
}));

router.delete("/ai/assistant/chats/:id", validateParams(Id, 404), wrap(async (req, res) => {
  await needAny(req, MEDIA_WORKERS);
  await assistantDelete(callerOf(req).constituentId, req.params.id as string);
  ok(res, null);
}));

const Send = z.object({
  chatId: z.uuid().nullable().default(null),
  text: z.string().min(1).max(4000),
  attachments: z.array(z.string().min(1).max(64)).max(6).default([]),
  docs: z.array(z.object({ name: z.string().min(1).max(200), text: z.string().max(20_000) })).max(3).default([]),
});
router.post("/ai/assistant/send", idempotent({ required: false }), validateBody(Send), wrap(async (req, res) => {
  await needAny(req, MEDIA_WORKERS);
  const c = callerOf(req);
  ok(res, await assistantSend(c.actor, req.Body as z.infer<typeof Send>, c.request));
}));

const Act = z.object({ messageId: z.uuid(), cardIndex: z.number().int().min(0).max(20), action: z.object({ type: z.string().min(1).max(40) }).passthrough() });
router.post("/ai/assistant/chats/:id/act", idempotent({ required: false }), validateParams(Id, 404), validateBody(Act), wrap(async (req, res) => {
  await needAny(req, MEDIA_WORKERS);
  const b = req.Body as z.infer<typeof Act>;
  ok(res, await assistantAct(await sessionCaller(req), req.params.id as string, b.messageId, b.cardIndex, b.action));
}));

router.post("/ai/assistant/chats/:id/share", idempotent({ required: false }), validateParams(Id, 404), validateBody(z.object({ userIds: z.array(z.uuid()).min(1).max(20) })), wrap(async (req, res) => {
  await needAny(req, MEDIA_WORKERS);
  const c = callerOf(req);
  await shareChat(c.actor, req.params.id as string, (req.Body as { userIds: string[] }).userIds, c.request);
  ok(res, null, 200, "Shared");
}));

router.post("/ai/gtai", validateBody(z.object({ question: z.string().min(2).max(500) })), wrap(async (req, res) => {
  await needAny(req, STUDIO_PEOPLE);
  await refuseReadOnlyOversight(req);
  const c = callerOf(req);
  ok(res, await askGtai(c.actor, (req.Body as { question: string }).question, c.request));
}));

export default router;
