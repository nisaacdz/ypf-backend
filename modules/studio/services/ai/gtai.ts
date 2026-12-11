/**
 * askGtai: the quick question box on every Studio screen. Same rules as the assistant (advisory,
 * grounded, blocked operations refused before the model), priced as "studio.gtai". Questions are not stored here.
 */
import { ApiError } from "@/shared/types";
import { recordAuditEvent, type Actor, type RequestContext } from "@/modules/core/public";
import dbClient from "@/configs/db";
import { ask } from "./ask";
import { StudioAi } from "./features";
import { blockedOperation } from "./safeguards";
import { guardAiSpend, recordAiSpend } from "./spend";

export interface GtaiAnswer {
  text: string;
  rows?: [string, string][];
  links?: { label: string; href: string }[];
  followUps?: string[];
}

export async function askGtai(actor: Actor & { type: "USER" }, question: string, request?: RequestContext): Promise<GtaiAnswer> {
  const q = question.trim();
  if (q.length < 2) throw new ApiError("Type a question", 400);
  const blocked = blockedOperation(q);
  if (blocked) {
    await recordAuditEvent(dbClient.db, { actor, module: "studio", action: "ai.request_blocked", metadata: { rule: blocked.rule, via: "gtai" }, request });
    return { text: blocked.reply };
  }
  await guardAiSpend({ userId: actor.constituentId, featureKey: "studio.gtai" });
  const a = await ask({ actor, prompt: StudioAi.GTAI_PROMPT, input: q });
  await recordAiSpend({ userId: actor.constituentId, featureKey: "studio.gtai", subject: "Quick question", refKind: "gtai" });
  return {
    text: a.text,
    rows: a.extras.rows.length ? a.extras.rows : undefined,
    links: a.extras.links.length ? a.extras.links : undefined,
    followUps: a.extras.followUps.length ? a.extras.followUps : undefined,
  };
}
