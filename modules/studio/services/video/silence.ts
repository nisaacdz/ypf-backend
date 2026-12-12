/** Finding the quiet stretches of the timeline with FFmpeg's `silencedetect`, and turning them into cut suggestions. */
import { videoConfig } from "./config";
import { run, friendly } from "./exec";
import { complement, normalise, round2, subtract, type Interval } from "./timeline";

export interface SilenceOptions {
  /** Quieter than this counts as silence (dB). */
  noiseDb: number;
  /** A quiet stretch must last this long (seconds) to be suggested. */
  minSeconds: number;
  /** Kept either side of the speech so cuts don't clip words. */
  padSeconds: number;
}
export const DEFAULT_SILENCE: SilenceOptions = { noiseDb: -35, minSeconds: 0.6, padSeconds: 0.15 };

/** Parses `silence_start` / `silence_end` lines from FFmpeg's log. A silence still open at the end runs to `total`. */
export function parseSilence(log: string, total: number): Interval[] {
  const out: Interval[] = [];
  let open: number | null = null;
  for (const line of log.split("\n")) {
    const s = /silence_start:\s*(-?[\d.]+)/.exec(line);
    if (s) open = Math.max(0, Number(s[1]));
    const e = /silence_end:\s*(-?[\d.]+)/.exec(line);
    if (e && open !== null) {
      out.push([open, Number(e[1])]);
      open = null;
    }
  }
  if (open !== null && total > open) out.push([open, total]);
  return out.filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b) && b > a);
}

export async function detectSilences(wav: string, total: number, o: SilenceOptions): Promise<Interval[]> {
  try {
    const { stderr } = await run(videoConfig.ffmpeg(), ["-hide_banner", "-nostdin", "-i", wav, "-af", `silencedetect=noise=${o.noiseDb}dB:d=${o.minSeconds}`, "-f", "null", "-"], { timeoutMs: videoConfig.analyseTimeoutMs() });
    return parseSilence(stderr, total);
  } catch (e) {
    throw friendly(e, "The sound of this video couldn't be checked for silence.");
  }
}

/** The cuts to suggest: silences inside stretches that have the clip's own sound, trimmed by the padding. */
export function cutsFromSilences(silences: Interval[], analysable: Interval[], total: number, o: SilenceOptions): Interval[] {
  const real = subtract(normalise(silences, total), complement(analysable, total));
  return real.map(([a, b]): Interval => [a + o.padSeconds, b - o.padSeconds]).filter(([a, b]) => b - a >= 0.3).map(([a, b]): Interval => [round2(a), round2(b)]);
}
