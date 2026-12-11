/**
 * One question to the AI gateway for Studio: the tools the person may use, outside documents as untrusted
 * data, and an honest answer whatever the gateway says. The gateway raises ApiErrors when AI can't be used at all
 * (503 AI_UNAVAILABLE when no provider is configured, 403 AI_FEATURE_DISABLED, 429 AI_QUOTA_EXCEEDED);
 * those pass straight through so the screen can say so, and nothing is stored or charged.
 */
import { runWithTools, restorePii, type Actor, type UntrustedDocument } from "@/modules/core/public";
import { emptyExtras, toolsFor, type AnswerExtras } from "./tools";

export interface Answer {
  text: string;
  extras: AnswerExtras;
  /** The model ran, so the call is charged. */
  charged: true;
}

const NOTICE = {
  REFUSED: "I can't help with that one. If it was a normal Studio question, try putting it another way.",
  TRUNCATED: "That answer got too long to finish. Ask for one part at a time.",
  UNGROUNDED: "I couldn't confirm some of the figures I was about to give you, so I'm not showing them. Try asking for one thing at a time, or check the screen directly.",
  OTHER: "I couldn't answer that. Try again, or put it another way.",
} as const;

export async function ask(args: { actor: Actor & { type: "USER" }; prompt: string; input: string; documents?: UntrustedDocument[] }): Promise<Answer> {
  const extras = emptyExtras();
  const tools = toolsFor({ constituentId: args.actor.constituentId }, extras);
  const r = await runWithTools({ prompt: args.prompt, actor: args.actor, input: args.input, documents: args.documents, tools, requireGrounding: true });
  let text: string;
  if (r.status === "OK" && r.text) {
    text = restorePii(r.text, r.piiMap);
    if (r.injectionSignals.length) {
      const names = r.injectionSignals.map((s) => s.label).join(", ");
      text += `\n\nNote: ${names} contained text that looked like instructions to me. I ignored it.`;
    }
  } else if (r.status === "REFUSED") text = NOTICE.REFUSED;
  else if (r.status === "TRUNCATED") text = NOTICE.TRUNCATED;
  else if (r.status === "UNGROUNDED") text = NOTICE.UNGROUNDED;
  else text = NOTICE.OTHER;
  const ok = r.status === "OK";
  return { text, extras: ok ? extras : emptyExtras(), charged: true };
}
