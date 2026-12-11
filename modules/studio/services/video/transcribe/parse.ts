/** Reading what whisper.cpp writes: its JSON (with tokens, so we get word times) or, failing that, SRT. */
import type { TimedText } from "./types";

const clean = (s: string): string => s.replace(/\s+/g, " ").trim();
const sec = (ms: number): number => Math.round(ms) / 1000;

interface WToken { text?: string; offsets?: { from?: number; to?: number } }
interface WSegment { text?: string; offsets?: { from?: number; to?: number }; tokens?: WToken[] }

/** Tokens such as [_BEG_] or <|en|> are the model's own markers, not speech. */
const isMarker = (t: string): boolean => /^\s*(\[_[A-Z0-9_]+\]|<\|[^|]*\|>)\s*$/.test(t);

/** Joins tokens into words: a token that starts with a space starts a new word; punctuation sticks to the word before. */
export function wordsFromTokens(tokens: WToken[]): TimedText[] {
  const words: TimedText[] = [];
  for (const t of tokens) {
    const raw = t.text ?? "";
    if (!raw || isMarker(raw) || t.offsets?.from == null || t.offsets.to == null) continue;
    const start = sec(t.offsets.from);
    const end = Math.max(start, sec(t.offsets.to));
    const startsWord = /^\s/.test(raw) || words.length === 0;
    const piece = raw.trim();
    if (!piece) continue;
    if (startsWord) words.push({ start, end, text: piece });
    else {
      const last = words[words.length - 1];
      last.text += piece;
      last.end = Math.max(last.end, end);
    }
  }
  return words;
}

/** Spreads a segment's words evenly between its start and end (only when the engine gave no word times). */
export function estimateWords(seg: TimedText): TimedText[] {
  const list = clean(seg.text).split(" ").filter(Boolean);
  if (!list.length) return [];
  const step = (seg.end - seg.start) / list.length;
  return list.map((text, i) => ({ start: Math.round((seg.start + i * step) * 1000) / 1000, end: Math.round((seg.start + (i + 1) * step) * 1000) / 1000, text }));
}

export function parseWhisperJson(raw: string): { segments: TimedText[]; words: TimedText[] } {
  const j = JSON.parse(raw) as { transcription?: WSegment[] };
  if (!Array.isArray(j.transcription)) throw new Error("No transcription in the output");
  const segments: TimedText[] = [];
  const words: TimedText[] = [];
  for (const s of j.transcription) {
    const text = clean(s.text ?? "");
    if (!text || isMarker(text) || s.offsets?.from == null || s.offsets.to == null) continue;
    const seg = { start: sec(s.offsets.from), end: sec(s.offsets.to), text };
    segments.push(seg);
    const w = s.tokens ? wordsFromTokens(s.tokens) : [];
    words.push(...(w.length ? w : estimateWords(seg)));
  }
  return { segments, words };
}

const stamp = (s: string): number => {
  const m = /^(\d+):(\d{2}):(\d{2})[,.](\d{1,3})$/.exec(s.trim());
  return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4].padEnd(3, "0")) / 1000 : NaN;
};

export function parseSrt(raw: string): { segments: TimedText[]; words: TimedText[] } {
  const segments: TimedText[] = [];
  for (const block of raw.replace(/\r/g, "").split(/\n{2,}/)) {
    const lines = block.split("\n").filter((l) => l.trim());
    const t = lines.find((l) => l.includes("-->"));
    if (!t) continue;
    const [a, b] = t.split("-->");
    const start = stamp(a);
    const end = stamp(b);
    const text = clean(lines.slice(lines.indexOf(t) + 1).join(" "));
    if (Number.isFinite(start) && Number.isFinite(end) && text && !isMarker(text)) segments.push({ start, end, text });
  }
  return { segments, words: segments.flatMap(estimateWords) };
}
