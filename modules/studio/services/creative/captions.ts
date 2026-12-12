/**
 * Caption writer (AI, advisory): post text, hashtags and alt text per channel from the design's
 * words, the linked event and the brand tone. The person edits the result; nothing is published.
 *
 * Safeguarding in this code, not just in the prompt: the design's text and the event facts go to
 * the model as untrusted data; the cap and the person's budget are checked before and recorded
 * after; a possible-minor photo adds a no-names instruction; the design is marked AI-touched.
 */
import { eq } from "drizzle-orm";
import { z } from "zod";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { defineAiFeature, definePrompt, generate, getAiFeature, recordAuditEvent, restorePii } from "@/modules/core/public";
import { StudioDesigns, type ChannelCopyJson } from "../../db/schema";
import { StudioPermissions as P } from "../../policies";
import { guardAiSpend, recordAiSpend } from "../aiSpend";
import type { Caller } from "./access";
import { getBrandKit } from "./brandKit";
import { assetIdsOf, loadDesign, visibleTo } from "./designAccess";
import { factsFor } from "./hooks";
import { STUDIO_POLICY_PROMPT } from "./policyPrompt";
import { parseBody } from "./validate";

export const CAPTIONS_FEATURE = "studio.captions";
export const CAPTIONS_PROMPT = "studio.captions";
const PLATFORMS = ["instagram", "facebook", "linkedin", "x", "tiktok", "youtube", "whatsapp"] as const;

const Output = z.object({
  captions: z.array(z.object({ platform: z.enum(PLATFORMS), caption: z.string(), hashtags: z.array(z.string()), altText: z.string() })),
});

let registered = false;
export function registerCaptionsAi(): void {
  if (registered) return;
  registered = true;
  if (!getAiFeature(CAPTIONS_FEATURE)) {
    defineAiFeature({ key: CAPTIONS_FEATURE, module: "studio", label: "Caption writer", description: "Drafts post text, hashtags and alt text for each channel from a design. A person edits it before use.", defaultEnabled: true });
  }
  definePrompt({
    id: CAPTIONS_PROMPT,
    version: 1,
    feature: CAPTIONS_FEATURE,
    effort: "low",
    maxTokens: 2048,
    dataClass: "INTERNAL",
    output: Output,
    system: [
      STUDIO_POLICY_PROMPT,
      "Task: write one social post draft per requested channel from the design's text and the event facts. Return JSON with a caption, hashtags (without the # sign) and alt text for each channel.",
      "Caption length: X up to 270 characters and at most 2 hashtags; LinkedIn a short professional paragraph; Instagram, Facebook, TikTok, YouTube and WhatsApp warm and short. At most 4 hashtags elsewhere.",
      "Alt text describes what the image shows and any text on it in one or two plain sentences, for someone who can't see it.",
    ].join(" "),
  });
}

const Body = z.object({ platforms: z.array(z.enum(PLATFORMS)).min(1, "Choose a channel").max(PLATFORMS.length) });

export async function writeCaptions(c: Caller, id: string, input: unknown): Promise<ChannelCopyJson[]> {
  c.need(P.EDIT);
  registerCaptionsAi();
  const platforms = [...new Set(parseBody(Body, input).platforms)];
  const d = await loadDesign(id);
  if (!(await visibleTo(c, d))) throw new ApiError("Design not found", 404);
  if (d.ownerId !== c.userId && !(c.can(P.BRAND_DRAFT) || c.can(P.BRAND_MANAGE))) throw new ApiError("Only the designer or the comms team can change this", 403);

  const texts = d.variants[0].scene.filter((e) => e.type === "text" && typeof e.text === "string" && e.text.trim() && !e.locked).map((e) => String(e.text).trim());
  if (!texts.length) throw new ApiError("Add some words to the design first, so the captions have something to say.", 422, "NO_TEXT");
  const facts = (await factsFor(assetIdsOf(d.variants))) ?? [];
  const kit = await getBrandKit();
  const minor = facts.some((f) => f.possibleMinor);

  await guardAiSpend({ userId: c.userId, featureKey: CAPTIONS_FEATURE, units: platforms.length });
  const documents = [
    { label: "design text", content: texts.join("\n") },
    ...facts.filter((f) => f.event).map((f) => ({ label: "linked event", content: `${f.event!.name}, ${f.event!.place}. Programme: ${f.event!.programme}.` })),
  ];
  const result = await generate<z.infer<typeof Output>>({
    prompt: CAPTIONS_PROMPT,
    actor: c.actor,
    input: [
      `Design title: ${d.title}`,
      `Channels: ${platforms.join(", ")}`,
      `Tone of voice: ${kit.tone}`,
      kit.banned.length ? `Never use these words: ${kit.banned.join(", ")}` : "",
      minor ? "A photo in this design may show a child: do not name anyone and add no detail that could identify a child." : "",
    ].filter(Boolean).join("\n"),
    documents,
  });
  if (result.status !== "OK" || !result.data) throw new ApiError("The caption writer couldn't produce a draft. Try again, or write the captions yourself.", 502, "AI_NO_RESULT");

  const banned = kit.banned.map((w) => w.toLowerCase());
  const fix = (s: string) => restorePii(s, result.piiMap).trim();
  const copy: ChannelCopyJson[] = platforms.map((p) => {
    const r = result.data!.captions.find((x) => x.platform === p);
    const caption = fix(r?.caption ?? "");
    const altText = fix(r?.altText ?? "");
    const hashtags = (r?.hashtags ?? []).map((h) => h.replace(/^#+/, "").replace(/\s+/g, "").slice(0, 40)).filter(Boolean).slice(0, p === "x" ? 2 : 5);
    // The tone guide's banned words never reach the screen as a draft.
    if ([caption, altText, ...hashtags].some((t) => banned.some((b) => b && t.toLowerCase().includes(b)))) return { platform: p, caption: "", hashtags: [], altText: "" };
    return { platform: p, caption, hashtags, altText };
  });
  if (copy.every((x) => !x.caption)) throw new ApiError("The draft broke YPF's tone guide, so it was thrown away. Try again.", 502, "AI_REJECTED");

  await dbClient.db.transaction(async (tx) => {
    await tx
      .update(StudioDesigns)
      .set({ copy, aiUsed: [...new Set([...d.aiUsed, CAPTIONS_FEATURE])], aiTouched: true })
      .where(eq(StudioDesigns.id, id));
    await recordAuditEvent(tx, { actor: c.actor, module: "studio", action: "design.captions_written", resource: { type: "design", id }, metadata: { platforms, interactionId: result.interactionId, minorFlag: minor }, request: c.request });
  });
  await recordAiSpend({ userId: c.userId, featureKey: CAPTIONS_FEATURE, units: platforms.length, refKind: "design", refId: id });
  return copy;
}
