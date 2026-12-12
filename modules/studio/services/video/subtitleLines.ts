/** Turns timed words (or segments) into subtitle lines short enough to read on a phone. */
import type { TimedText } from "./transcribe/types";

export interface SubtitleLine { id: string; start: number; end: number; text: string }
const MAX_CHARS = 42;
const MAX_SECONDS = 4;
const r1 = (n: number): number => Math.round(n * 10) / 10;

export function subtitleLines(words: TimedText[], segments: TimedText[], total: number): SubtitleLine[] {
  const src = words.length ? words : segments;
  const lines: { start: number; end: number; text: string }[] = [];
  let cur: { start: number; end: number; text: string } | null = null;
  for (const w of src) {
    const next = cur ? `${cur.text} ${w.text}` : w.text;
    const long = cur && (next.length > MAX_CHARS || w.end - cur.start > MAX_SECONDS);
    // A sentence end closes the line, so lines follow the speech.
    if (cur && (long || /[.!?]$/.test(cur.text))) {
      lines.push(cur);
      cur = null;
    }
    cur = cur ? { start: cur.start, end: w.end, text: `${cur.text} ${w.text}` } : { start: w.start, end: w.end, text: w.text };
  }
  if (cur) lines.push(cur);
  return lines
    .map((l) => ({ start: Math.max(0, r1(l.start)), end: Math.min(total, Math.max(r1(l.end), r1(l.start) + 0.5)), text: l.text }))
    .filter((l) => l.text && l.end > l.start)
    .map((l, i) => ({ id: `s${i + 1}`, ...l }));
}
