/**
 * Operations the safeguarding rules forbid (studio-management/06 §3). The editors disable them;
 * this refuses them on the server too, so a modified client can't save them either. A saved
 * design or video may not carry a flag that asks for any of them.
 */
import { ApiError } from "@/shared/types";

export const BLOCKED_AI_OPERATIONS: Record<string, string> = {
  voiceclone: "Cloning a person's voice isn't allowed.",
  clonevoice: "Cloning a person's voice isn't allowed.",
  lipsync: "Changing how someone's lips move isn't allowed.",
  alterspeech: "Changing what someone said isn't allowed.",
  faceswap: "Swapping or altering a real person's face isn't allowed.",
  generateperson: "Generating a person in a real photo isn't allowed.",
  fakeperson: "AI-made people can't be presented as real.",
};

const normal = (k: string) => k.toLowerCase().replace(/[^a-z]/g, "");

/** Looks through a document for a flag asking for a blocked operation, or an AI voice that imitates someone. */
export function assertNoBlockedAi(value: unknown, what: string): void {
  const walk = (v: unknown, depth: number): void => {
    if (depth > 14 || !v || typeof v !== "object") return;
    if (Array.isArray(v)) return v.forEach((x) => walk(x, depth + 1));
    const o = v as Record<string, unknown>;
    for (const [k, x] of Object.entries(o)) {
      const reason = BLOCKED_AI_OPERATIONS[normal(k)];
      if (reason && x) throw new ApiError(`${reason} (${what})`, 422, "AI_BLOCKED");
    }
    if (o.kind === "tts" && typeof o.voice === "string" && /clone|mimic|impersonat|lookalike|sound.?like/i.test(o.voice)) {
      throw new ApiError(`${BLOCKED_AI_OPERATIONS.voiceclone} (${what})`, 422, "AI_BLOCKED");
    }
    Object.values(o).forEach((x) => walk(x, depth + 1));
  };
  walk(value, 0);
}
