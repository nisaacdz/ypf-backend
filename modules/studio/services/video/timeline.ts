/**
 * The edit document's timeline in plain numbers: where each clip starts, how long it runs, and how
 * to cut pieces out of it (silences, highlights) while keeping subtitles, overlays and markers in step.
 * Nothing here touches a database or a file.
 */
import type { VideoDocT } from "../creative/validate";

export type ClipT = VideoDocT["clips"][number];
export type Interval = [number, number];

export const round2 = (n: number): number => Math.round(n * 100) / 100;
export const speedOf = (c: ClipT): number => (typeof c.speed === "number" && c.speed > 0 ? c.speed : 1);
/** How long a clip plays on the timeline. */
export const clipLength = (c: ClipT): number => Math.max(0.05, (c.out - c.in) / speedOf(c));
export const isReversed = (c: ClipT): boolean => c.reverse === true;
export const isFrozen = (c: ClipT): boolean => typeof c.freezeAt === "number";

export function offsetsOf(clips: ClipT[]): number[] {
  const out: number[] = [];
  let acc = 0;
  for (const c of clips) {
    out.push(acc);
    acc += clipLength(c);
  }
  return out;
}
export const totalLength = (clips: ClipT[]): number => clips.reduce((n, c) => n + clipLength(c), 0);

/** Sorts, merges and trims intervals into [0, total]. */
export function normalise(list: Interval[], total: number): Interval[] {
  const sorted = list.map(([a, b]): Interval => [Math.max(0, a), Math.min(total, b)]).filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  const out: Interval[] = [];
  for (const [a, b] of sorted) {
    const last = out[out.length - 1];
    if (last && a <= last[1] + 1e-6) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

/** The parts of [0, total] not covered by `cuts`. */
export function complement(cuts: Interval[], total: number): Interval[] {
  const out: Interval[] = [];
  let at = 0;
  for (const [a, b] of normalise(cuts, total)) {
    if (a > at) out.push([at, a]);
    at = Math.max(at, b);
  }
  if (at < total) out.push([at, total]);
  return out;
}

/** Subtracts `holes` from `list`. */
export function subtract(list: Interval[], holes: Interval[]): Interval[] {
  const out: Interval[] = [];
  const hs = normalise(holes, Number.MAX_SAFE_INTEGER);
  for (const [a, b] of list) {
    let at = a;
    for (const [ha, hb] of hs) {
      if (hb <= at || ha >= b) continue;
      if (ha > at) out.push([at, ha]);
      at = Math.max(at, hb);
    }
    if (at < b) out.push([at, b]);
  }
  return out;
}

export interface CutResult {
  clips: ClipT[];
  subtitles: VideoDocT["subtitles"];
  overlays: VideoDocT["overlays"];
  markers: VideoDocT["markers"];
  audio: VideoDocT["audio"];
  lowerThird: VideoDocT["lowerThird"];
  /** Seconds left after the cut. */
  total: number;
}

/**
 * Keeps only the given timeline intervals. Clips are sliced (reversed clips map backwards), the
 * rest of the document is moved to the new timeline: subtitles and overlays that fall in a cut
 * shrink or go; music keeps playing from where it was placed.
 */
export function cutTimeline(doc: Pick<VideoDocT, "clips" | "subtitles" | "overlays" | "markers" | "audio" | "lowerThird">, keepsIn: Interval[]): CutResult {
  const total = totalLength(doc.clips);
  const keeps = normalise(keepsIn, total).filter(([a, b]) => b - a >= 0.05);
  const starts = offsetsOf(doc.clips);
  const newTime = (t: number): number => {
    let acc = 0;
    for (const [a, b] of keeps) {
      if (t <= a) break;
      acc += Math.min(t, b) - a;
    }
    return round2(acc);
  };

  const clips: ClipT[] = [];
  doc.clips.forEach((c, i) => {
    const o = starts[i];
    const len = clipLength(c);
    const s = speedOf(c);
    let n = 0;
    for (const [ka, kb] of keeps) {
      const a = Math.max(o, ka);
      const b = Math.min(o + len, kb);
      if (b - a < 0.05) continue;
      const [from, to] = isReversed(c) ? [c.out - (b - o) * s, c.out - (a - o) * s] : [c.in + (a - o) * s, c.in + (b - o) * s];
      const startsAtHead = a - o < 0.02;
      clips.push({ ...c, id: n === 0 ? c.id : `${c.id}-p${n + 1}`, in: round2(from), out: round2(to), transition: n === 0 && startsAtHead ? c.transition : "none" });
      n++;
    }
  });

  const map = <T extends { start: number; end: number }>(list: T[], minLen: number): T[] =>
    list.flatMap((x) => {
      const start = newTime(x.start);
      const end = newTime(x.end);
      return end - start >= minLen ? [{ ...x, start, end }] : [];
    });

  return {
    clips,
    subtitles: map(doc.subtitles, 0.2),
    overlays: map(doc.overlays, 0.2),
    markers: doc.markers.map((m) => ({ ...m, t: newTime(m.t) })),
    audio: doc.audio.map((a) => ({ ...a, start: newTime(a.start) })),
    lowerThird: doc.lowerThird ? { ...doc.lowerThird, at: newTime(doc.lowerThird.at) } : null,
    total: round2(keeps.reduce((n, [a, b]) => n + (b - a), 0)),
  };
}
