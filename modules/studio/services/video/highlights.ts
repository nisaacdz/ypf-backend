/**
 * Highlights without a model: each second of the timeline is scored from how loud it is (FFmpeg
 * `astats`) and how much is said (words per second from the transcript, or from the subtitles), and
 * the best non-overlapping stretches that add up to the length asked for are suggested. Same video,
 * same answer. Advisory: the person applies the cut, or doesn't.
 */
import { videoConfig } from "./config";
import { run, friendly } from "./exec";
import { round2, type Interval } from "./timeline";

export interface Word { start: number; end: number }
export interface Segment { start: number; end: number; score: number; reasons: string[] }

/** RMS level of each whole second of the WAV, in dB (silence is -Infinity). */
export async function energyPerSecond(wav: string, seconds: number): Promise<number[]> {
  let out = "";
  try {
    const r = await run(videoConfig.ffmpeg(), ["-hide_banner", "-nostdin", "-i", wav, "-af", "asetnsamples=n=16000:p=0,astats=metadata=1:reset=1,ametadata=print:key=lavfi.astats.Overall.RMS_level:file=-", "-f", "null", "-"], { timeoutMs: videoConfig.analyseTimeoutMs(), maxBuffer: 64 * 1024 * 1024 });
    out = r.stdout;
  } catch (e) {
    throw friendly(e, "The loudness of this video couldn't be measured.");
  }
  const levels: number[] = [];
  for (const line of out.split("\n")) {
    const m = /lavfi\.astats\.Overall\.RMS_level=(-?inf|-?[\d.]+)/.exec(line);
    if (m) levels.push(m[1].includes("inf") ? -Infinity : Number(m[1]));
  }
  while (levels.length < Math.ceil(seconds)) levels.push(-Infinity);
  return levels.slice(0, Math.ceil(seconds));
}

const loudness = (db: number): number => (Number.isFinite(db) ? Math.min(1, Math.max(0, (db + 60) / 45)) : 0);

/** Score for each second, 0..1. Stretches without the clip's own sound (photos) get a neutral score. */
export function scoreSeconds(levels: number[], words: Word[], analysable: Interval[], haveSpeech: boolean): { score: number[]; energy: number[]; speech: number[] } {
  const bins = levels.length;
  const speech = new Array<number>(bins).fill(0);
  for (const w of words) {
    const mid = (w.start + w.end) / 2;
    const i = Math.min(bins - 1, Math.max(0, Math.floor(mid)));
    speech[i] += 1;
  }
  const energy = levels.map(loudness);
  const score = energy.map((e, i) => {
    const real = analysable.some(([a, b]) => i + 0.5 >= a && i + 0.5 <= b);
    if (!real) return 0.3;
    const d = Math.min(1, speech[i] / 3);
    return haveSpeech ? 0.5 * e + 0.5 * d : e;
  });
  return { score, energy, speech };
}

/** Best stretches adding up to about `target` seconds, in timeline order. Windows start on half-second steps. */
export function pickSegments(score: number[], energy: number[], speech: number[], total: number, target: number, words: Word[]): Segment[] {
  const count = Math.max(1, Math.round(target / 6), Math.ceil(target / 12));
  const len = Math.min(total, target / count);
  const mean = (a: number, b: number, arr: number[]) => {
    let sum = 0;
    let weight = 0;
    for (let i = Math.floor(a); i < Math.ceil(b) && i < arr.length; i++) {
      const w = Math.min(b, i + 1) - Math.max(a, i);
      sum += arr[i] * w;
      weight += w;
    }
    return weight ? sum / weight : 0;
  };
  const windows: { a: number; s: number }[] = [];
  for (let a = 0; a + len <= total + 1e-6; a += 0.5) windows.push({ a, s: mean(a, a + len, score) });
  windows.sort((x, y) => y.s - x.s || x.a - y.a);
  const chosen: { a: number; s: number }[] = [];
  for (const w of windows) {
    if (chosen.length >= count) break;
    if (chosen.every((c) => w.a >= c.a + len + 0.5 || w.a + len + 0.5 <= c.a)) chosen.push(w);
  }
  return chosen
    .sort((x, y) => x.a - y.a)
    .map((w) => {
      let start = w.a;
      let end = Math.min(total, w.a + len);
      // Don't start or stop in the middle of a word when we know where the words are.
      const s = words.find((x) => x.start <= start + 1e-6 && x.end > start + 0.05);
      if (s && start - s.start <= 0.8) start = s.start;
      const e = words.find((x) => x.start < end - 0.05 && x.end >= end - 1e-6);
      if (e && e.end - end <= 0.8) end = Math.min(total, e.end);
      const reasons: string[] = [];
      if (mean(w.a, w.a + len, energy) > 0.55) reasons.push("loud, lively sound");
      if (mean(w.a, w.a + len, speech) > 1.2) reasons.push("a lot is said");
      return { start: round2(start), end: round2(end), score: Math.round(w.s * 100) / 100, reasons: reasons.length ? reasons : ["the strongest stretch left"] };
    });
}
