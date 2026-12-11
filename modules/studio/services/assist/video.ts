/**
 * Videos the assistant drafts from cleared footage, and the buttons under them. A draft is a rough cut: the clips
 * (cleared for social use, from what this person may see) in order, vertical, with YPF's recap look. Subtitles
 * and rendering aren't connected yet, so the assistant says so instead of pretending.
 */
import { z } from "zod";
import { ApiError } from "@/shared/types";
import type { ActionContext, ActionReply, AssistantCardRow } from "../ai/actions";
import type { Caller } from "../creative/access";
import { createVideo, deleteVideo, saveVideo } from "../creative/videos";
import { actionBody, auditAssistant, MADE_WITH } from "./common";
import { pickMedia, type PersonScope } from "./media";

export interface VideoBrief { prompt: string; title: string; assetIds: string[]; aspect: "9:16" | "1:1" | "16:9"; seconds: number; templateId: string; variation: number }
export interface VideoCard extends AssistantCardRow { kind: "video"; videoId: string; brief: VideoBrief; version: number; status: "draft" | "opened" | "discarded"; note?: string; versions?: unknown[] }

const SECONDS_PER_CLIP = 5;

/** A video from the cleared footage that matches the words. Returns null (and why) when there is none: nothing is made up. */
export async function makeVideoCard(c: Caller, scope: PersonScope, title: string, prompt: string): Promise<{ card: VideoCard } | { skipped: string }> {
  const footage = await pickMedia(scope, "video", `${title} ${prompt}`, 4);
  if (!footage.length) return { skipped: `no cleared footage in your library matched "${title}"` };
  const clips = footage.map((a, i) => ({ id: `ai-c${i + 1}`, assetId: a.id, in: 0, out: Math.max(1, Math.min(SECONDS_PER_CLIP, a.durationMs ? a.durationMs / 1000 : SECONDS_PER_CLIP)) }));
  const doc = {
    clips, subtitles: [], subtitleLanguage: "en", burnSubtitles: false, intro: false, outro: false, lowerThird: null, music: null,
    reframe: { "9:16": false, "1:1": false }, aspect: "9:16", overlays: [], audio: [], subtitleStyle: { preset: "classic", size: 5, color: "#ffffff" }, canvasBg: "#000000", markers: [],
  };
  const v = await createVideo(c, { title, doc }, MADE_WITH);
  await auditAssistant(c, "video_drafted", { type: "video", id: v.id }, { aiTouched: true, clips: clips.length });
  const brief: VideoBrief = { prompt, title, assetIds: footage.map((f) => f.id), aspect: "9:16", seconds: Math.round(clips.reduce((n, k) => n + (k.out - k.in), 0)), templateId: "vt-recap", variation: 0 };
  return { card: { kind: "video", videoId: v.id, brief, version: 1, status: "draft", note: "A rough cut from your cleared footage. Open it to trim, add words and music.", versions: [{ n: 1, brief, data: { title, clips, overlays: [], audio: [], aspect: "9:16", subtitles: [] }, at: new Date().toISOString() }] } };
}

const Refine = z.object({ note: z.string().trim().max(300).default("") });

export async function videoAction(ctx: ActionContext): Promise<ActionReply | void> {
  const c = ctx.caller;
  const card = ctx.card as VideoCard;
  const type = ctx.action.type;
  if (type === "opened") return { text: "", card: { ...card, status: "opened" } };
  if (type !== "subtitles" && !z.uuid().safeParse(card.videoId).success) throw new ApiError("That video is no longer here.", 404);
  if (type === "discard") {
    await deleteVideo(c, card.videoId);
    await auditAssistant(c, "video_discarded", { type: "video", id: card.videoId });
    return { text: "", card: { ...card, status: "discarded" } };
  }
  if (type === "subtitles") throw new ApiError("Subtitles aren't connected yet: there is no speech-to-text service behind Studio. Open the video and type them in.", 501, "NOT_CONNECTED");
  if (type === "refine") {
    const { note } = actionBody(Refine, ctx);
    const quoted = /["“]([^"”]{3,60})["”]/.exec(note)?.[1];
    const aspect = /\b(square|1:1)\b/i.test(note) ? "1:1" : /\b(wide|youtube|landscape|16:9)\b/i.test(note) ? "16:9" : /\b(vertical|story|reel|tiktok|9:16)\b/i.test(note) ? "9:16" : null;
    if (!quoted && !aspect) throw new ApiError('I can rename the video (put the new name in quotes) or change its shape (square, wide or vertical). Open it to do more.', 422, "CANT_REFINE");
    await saveVideo(c, card.videoId, { ...(quoted ? { title: quoted } : {}), ...(aspect ? { aspect } : {}) });
    await auditAssistant(c, "video_refined", { type: "video", id: card.videoId }, { aiTouched: true });
    const brief = { ...card.brief, title: quoted ?? card.brief.title, aspect: aspect ?? card.brief.aspect };
    return { text: "", card: { ...card, brief, version: card.version + 1, note: `Version ${card.version + 1}: ${[quoted ? `renamed "${quoted}"` : "", aspect ? `shape ${aspect}` : ""].filter(Boolean).join(", ")}.` } };
  }
  throw new ApiError("The assistant can't do that to a video.", 422, "UNKNOWN_ACTION");
}
