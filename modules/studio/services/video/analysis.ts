/**
 * Advisory edits: where the quiet stretches are (and the cut that removes them), and which moments
 * make the best highlight reel of a given length. Both return a proposal; nothing in the project
 * changes until the person saves it from the editor. Free: FFmpeg only.
 */
import { z } from "zod";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { recordAuditEvent } from "@/modules/core/public";
import type { Caller } from "../creative/access";
import { parseBody } from "../creative/validate";
import { videoConfig } from "./config";
import { requireFfmpeg } from "./exec";
import { energyPerSecond, pickSegments, scoreSeconds, type Segment, type Word } from "./highlights";
import { loadProject, materialiseAssets, timelineHash, type Project } from "./project";
import { DEFAULT_SILENCE, cutsFromSilences, detectSilences } from "./silence";
import { estimateWords } from "./transcribe/parse";
import { buildTimelineAudio, type TimelineAudio } from "./timelineAudio";
import { complement, cutTimeline, round2, totalLength, type CutResult } from "./timeline";
import { wordsForTimeline } from "./transcripts";
import { withWorkDir, type WorkDir } from "./workdir";

/** Two analyses at a time on this server. */
let busy = 0;
const MAX_BUSY = 2;
async function exclusive<T>(fn: () => Promise<T>): Promise<T> {
  if (busy >= MAX_BUSY) throw new ApiError("Studio is busy checking other videos. Try again in a minute.", 429, "BUSY");
  busy++;
  try {
    return await fn();
  } finally {
    busy--;
  }
}

async function prepare(c: Caller, id: string): Promise<{ project: Project; total: number }> {
  const project = await loadProject(c, id);
  if (!project.doc.clips.length) throw new ApiError("There are no clips yet.", 422, "NO_CLIPS");
  await requireFfmpeg();
  const total = totalLength(project.doc.clips);
  if (total > videoConfig.analyseMaxS()) throw new ApiError(`This works on videos up to ${Math.round(videoConfig.analyseMaxS() / 60)} minutes.`, 422, "TOO_LONG");
  return { project, total };
}

const audioFor = async (work: WorkDir, p: Project): Promise<TimelineAudio> => buildTimelineAudio(work, p.doc.clips, await materialiseAssets(work, p.doc.clips.map((x) => x.assetId)));

/** What the editor saves to apply a cut: the pieces of the edit document that change. */
export type CutProposal = Pick<CutResult, "clips" | "subtitles" | "overlays" | "markers" | "audio" | "lowerThird">;
const proposalOf = ({ clips, subtitles, overlays, markers, audio, lowerThird }: CutResult): CutProposal => ({ clips, subtitles, overlays, markers, audio, lowerThird });

// ── Silences ────────────────────────────────────────────────────────────

const SilenceBody = z.object({
  noiseDb: z.number().min(-70).max(-15).default(DEFAULT_SILENCE.noiseDb),
  minSeconds: z.number().min(0.3).max(10).default(DEFAULT_SILENCE.minSeconds),
  padSeconds: z.number().min(0).max(1).default(DEFAULT_SILENCE.padSeconds),
});

export interface SilenceSuggestion {
  cuts: { start: number; end: number; seconds: number }[];
  savedSeconds: number;
  totalSeconds: number;
  resultSeconds: number;
  proposal: CutProposal | null;
  /** Why a stretch wasn't checked (photos, muted clips, clips without sound). */
  notes: string[];
}

export async function suggestSilenceCuts(c: Caller, id: string, input: unknown): Promise<SilenceSuggestion> {
  const o = parseBody(SilenceBody, input ?? {});
  const { project, total } = await prepare(c, id);
  return exclusive(async () => {
    const out = await withWorkDir(async (work) => {
      const audio = await audioFor(work, project);
      const silences = await detectSilences(audio.path, total, o);
      return { audio, cuts: cutsFromSilences(silences, audio.analysable, total, o) };
    });
    const unchecked = total - out.audio.analysable.reduce((n, [a, b]) => n + (b - a), 0);
    const notes = unchecked > 0.5 ? [`${Math.round(unchecked)} s of the video has no sound of its own (photos, muted or frozen clips, or footage without audio), so nothing was cut there.`] : [];
    const cuts = out.cuts.map(([start, end]) => ({ start, end, seconds: round2(end - start) }));
    const saved = round2(cuts.reduce((n, x) => n + x.seconds, 0));
    const proposal = cuts.length ? cutTimeline(project.doc, complement(cuts.map((x) => [x.start, x.end]), total)) : null;
    await dbClient.db.transaction((tx) =>
      recordAuditEvent(tx, { actor: c.actor, module: "studio", action: "video.silence_checked", resource: { type: "video", id }, metadata: { cuts: cuts.length, savedSeconds: saved, noiseDb: o.noiseDb, minSeconds: o.minSeconds }, request: c.request }),
    );
    return { cuts, savedSeconds: saved, totalSeconds: round2(total), resultSeconds: round2(total - saved), proposal: proposal ? proposalOf(proposal) : null, notes };
  });
}

// ── Highlights ──────────────────────────────────────────────────────────

const HighlightBody = z.object({ seconds: z.number().min(3).max(600) });

export interface HighlightSuggestion {
  segments: Segment[];
  totalSeconds: number;
  resultSeconds: number;
  /** What the scoring used: "sound" always, "speech" when there are words (transcript or subtitles). */
  basis: ("sound" | "speech")[];
  proposal: CutProposal | null;
}

export async function suggestHighlights(c: Caller, id: string, input: unknown): Promise<HighlightSuggestion> {
  const { seconds } = parseBody(HighlightBody, input);
  const { project, total } = await prepare(c, id);
  if (seconds >= total) throw new ApiError(`The footage is only ${Math.round(total)} s long`, 422, "TOO_SHORT");
  const words: Word[] = (await wordsForTimeline(id, timelineHash(project.doc))) ?? project.doc.subtitles.flatMap((s) => estimateWords({ start: s.start, end: s.end, text: s.text }));
  return exclusive(async () => {
    const { levels, analysable } = await withWorkDir(async (work) => {
      const audio = await audioFor(work, project);
      return { levels: await energyPerSecond(audio.path, total), analysable: audio.analysable };
    });
    const { score, energy, speech } = scoreSeconds(levels, words, analysable, words.length > 0);
    const segments = pickSegments(score, energy, speech, total, seconds, words);
    const cut = segments.length ? cutTimeline(project.doc, segments.map((s): [number, number] => [s.start, s.end])) : null;
    await dbClient.db.transaction((tx) =>
      recordAuditEvent(tx, { actor: c.actor, module: "studio", action: "video.highlights_checked", resource: { type: "video", id }, metadata: { targetSeconds: seconds, segments: segments.length, basis: words.length ? "sound+speech" : "sound" }, request: c.request }),
    );
    return { segments, totalSeconds: round2(total), resultSeconds: cut?.total ?? 0, basis: words.length ? ["sound", "speech"] : ["sound"], proposal: cut ? proposalOf(cut) : null };
  });
}
