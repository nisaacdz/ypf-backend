/**
 * The sound of the timeline (the clips as cut, in order) as one 16 kHz mono WAV. Silence detection,
 * highlight scoring and transcription all work on this, so every time they report is a timeline time.
 */
import { ApiError } from "@/shared/types";
import { videoConfig } from "./config";
import { run, friendly } from "./exec";
import { atempoChain, n } from "./ffutil";
import { probe } from "./probe";
import { isFrozen, isReversed, clipLength, offsetsOf, speedOf, totalLength, type ClipT, type Interval } from "./timeline";
import type { SourceFile } from "./project";
import type { WorkDir } from "./workdir";

export interface TimelineAudio {
  path: string;
  durationS: number;
  /** Timeline spans that really carry the clip's own sound (so a quiet stretch there means silence, not "no audio"). */
  analysable: Interval[];
}

export const MAX_CLIPS_FOR_AUDIO = 100;

export async function buildTimelineAudio(work: WorkDir, clips: ClipT[], sources: Map<string, SourceFile>): Promise<TimelineAudio> {
  if (!clips.length) throw new ApiError("There are no clips yet.", 422, "NO_CLIPS");
  if (clips.length > MAX_CLIPS_FOR_AUDIO) throw new ApiError(`This works on up to ${MAX_CLIPS_FOR_AUDIO} clips at a time.`, 422, "TOO_MANY_CLIPS");
  const total = totalLength(clips);
  const have = new Map<string, boolean>();
  for (const s of sources.values()) have.set(s.assetId, s.kind === "video" ? (await probe(s.path)).hasAudio : false);

  const starts = offsetsOf(clips);
  const args: string[] = ["-y", "-hide_banner", "-nostdin"];
  const parts: string[] = [];
  const analysable: Interval[] = [];
  let inputs = 0;
  clips.forEach((c, k) => {
    const L = clipLength(c);
    const src = sources.get(c.assetId);
    const real = !!src && have.get(c.assetId) === true && c.muted !== true && !isFrozen(c);
    if (real) {
      args.push("-i", src.path);
      const chain = [`atrim=start=${n(c.in)}:end=${n(c.out)}`, "asetpts=PTS-STARTPTS", ...(isReversed(c) ? ["areverse"] : []), ...atempoChain(speedOf(c)), "aresample=16000", "aformat=sample_fmts=fltp:channel_layouts=mono", `apad=whole_dur=${n(L)}`, `atrim=end=${n(L)}`, "asetpts=PTS-STARTPTS"];
      parts.push(`[${inputs++}:a]${chain.join(",")}[a${k}]`);
      analysable.push([starts[k], starts[k] + L]);
    } else {
      parts.push(`anullsrc=r=16000:cl=mono,atrim=end=${n(L)},asetpts=PTS-STARTPTS[a${k}]`);
    }
  });
  parts.push(`${clips.map((_, k) => `[a${k}]`).join("")}concat=n=${clips.length}:v=0:a=1,aformat=sample_fmts=s16:channel_layouts=mono[out]`);
  const out = work.file("timeline.wav");
  args.push("-filter_complex", parts.join(";"), "-map", "[out]", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", out);
  try {
    await run(videoConfig.ffmpeg(), args, { timeoutMs: videoConfig.analyseTimeoutMs() });
  } catch (e) {
    throw friendly(e, "The sound of this video couldn't be read.");
  }
  return { path: out, durationS: total, analysable };
}
