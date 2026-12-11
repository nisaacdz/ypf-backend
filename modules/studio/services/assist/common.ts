import dbClient from "@/configs/db";
import { recordAuditEvent } from "@/modules/core/public";
import { ApiError } from "@/shared/types";
import { z } from "zod";
import type { ActionContext, AssistantCardRow } from "../ai/actions";
import type { Caller } from "../creative/access";

/** The AI label put on anything the assistant wrote the words of. */
export const AI_FEATURE = "studio.assistant";
export const MADE_WITH: { ai: string[]; source: string } = { ai: [AI_FEATURE], source: "assistant" };

/** One audit row for a button press, on top of the audit rows the Creative, Work and Publishing services write themselves. */
export function auditAssistant(c: Caller, action: string, resource: { type: string; id: string }, metadata: Record<string, unknown> = {}) {
  return recordAuditEvent(dbClient.db, { actor: c.actor, module: "studio", action: `assistant.${action}`, resource, metadata: { source: "assistant", ...metadata }, request: c.request });
}

/** Reads an action's fields; a bad one is a 422 with the first problem, never a 500. */
export function actionBody<T extends z.ZodType>(schema: T, ctx: ActionContext): z.infer<T> {
  const r = schema.safeParse(ctx.action);
  if (!r.success) throw new ApiError(r.error.issues[0]?.message ?? "That button isn't valid.", 422, "INVALID_ACTION");
  return r.data;
}

export const asCard = <T extends AssistantCardRow>(c: T): AssistantCardRow => c;
export const nextVersion = (c: { versions?: { n: number }[]; version: number }) => Math.max(c.version, ...(c.versions ?? []).map((v) => v.n)) + 1;
