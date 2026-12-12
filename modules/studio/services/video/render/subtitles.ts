/**
 * Burnt-in subtitles. Every line is drawn as a full-frame transparent picture (karaoke: one picture per
 * word, with the spoken word in the highlight colour), and the pictures are played as one timed
 * sequence (FFmpeg's concat demuxer) laid over the video once. One input however many lines there are.
 */
import { n } from "../ffutil";
import { addInput, nextName, note, type RenderCtx } from "./context";
import { compose, rasterBox, rasterText, safeColor, type Img } from "./raster";

const MAX_STATES = 1500;
const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

interface Style {
  preset: string;
  size: number;
  color: string;
  bg: string | null;
  position: "bottom" | "middle" | "top";
  uppercase: boolean;
  active: string;
}

function styleOf(raw: Record<string, unknown>): Style {
  return {
    preset: String(raw.preset ?? "classic"),
    size: clamp(typeof raw.size === "number" ? raw.size : 3.4, 1, 12),
    color: safeColor(raw.color, "#ffffff"),
    bg: typeof raw.bg === "string" ? safeColor(raw.bg, "") || null : null,
    position: raw.position === "top" || raw.position === "middle" ? raw.position : "bottom",
    uppercase: raw.uppercase === true,
    active: safeColor(raw.active, "#ff7f0b"),
  };
}

async function lineFrame(ctx: RenderCtx, st: Style, text: string, active: number): Promise<Img | null> {
  const { W, H } = ctx;
  const px = (st.size / 100) * W;
  const words = (st.uppercase ? text.toUpperCase() : text).split(/\s+/).filter(Boolean);
  const parts = words.flatMap((w, i) => [{ text: i ? ` ${w}` : w, color: i === active ? st.active : st.color }]);
  const outline = st.preset === "bold" || st.preset === "karaoke" ? Math.max(2, px * 0.09) : 0;
  const t = await rasterText({ parts, px, weight: 700, align: "center", maxWidth: W * 0.88 - px, stroke: outline });
  if (!t) return null;
  const padX = st.bg ? px * 0.45 : 0;
  const padY = st.bg ? px * 0.25 : 0;
  const top = st.position === "top" ? H * 0.08 : st.position === "middle" ? H * 0.46 : H * 0.93 - t.h - padY;
  const left = (W - t.w) / 2;
  const layers: { img: Img; left: number; top: number }[] = [];
  if (st.bg) {
    layers.push({ img: await rasterBox(t.w + padX * 2, t.h + padY * 2, st.bg, px * 0.25), left: Math.max(0, left - padX), top: Math.max(0, top - padY) });
  }
  layers.push({ img: t, left, top });
  return compose(W, H, layers);
}

/** Lays the subtitles over `label`; returns it unchanged when there is nothing to burn. */
export async function buildSubtitles(ctx: RenderCtx, label: string): Promise<{ filters: string[]; label: string }> {
  const { doc, total, W, H } = ctx;
  if (!doc.burnSubtitles || !doc.subtitles.length) return { filters: [], label };
  const st = styleOf(doc.subtitleStyle as Record<string, unknown>);
  const lines = [...doc.subtitles].filter((s) => s.text.trim() && s.start < total).sort((a, b) => a.start - b.start);
  await ctx.work.write("blank.png", (await compose(W, H, [])).buf);
  const list: string[] = ["ffconcat version 1.0"];
  const entry = (file: string, dur: number) => list.push(`file '${file}'`, `duration ${n(dur, 4)}`);
  let at = 0;
  let states = 0;
  for (const s of lines) {
    const start = Math.max(s.start, at);
    const end = Math.min(total, s.end);
    if (end - start < 0.1) continue;
    const words = s.text.split(/\s+/).filter(Boolean);
    const steps = st.preset === "karaoke" ? Math.min(words.length, 40) : 1;
    if (states + steps > MAX_STATES) {
      note(ctx, "There are very many subtitle lines; the ones after the limit were left out of the server render.");
      break;
    }
    if (start > at) entry("blank.png", start - at);
    for (let i = 0; i < steps; i++) {
      const img = await lineFrame(ctx, st, s.text, steps > 1 ? Math.min(words.length - 1, Math.floor((i / steps) * words.length)) : -1);
      const dur = (end - start) / steps;
      if (!img) {
        entry("blank.png", dur);
        continue;
      }
      const name = nextName(ctx, "png");
      await ctx.work.write(name, img.buf);
      entry(name, dur);
      states++;
    }
    at = end;
  }
  if (!states) return { filters: [], label };
  if (total > at) entry("blank.png", total - at);
  list.push("file 'blank.png'");
  const listPath = await ctx.work.write("subs.txt", `${list.join("\n")}\n`);
  const idx = addInput(ctx, ["-f", "concat", "-safe", "0", "-i", listPath]);
  return { filters: [`[${idx}:v]format=rgba[subs]`, `[${label}][subs]overlay=x=0:y=0:eof_action=pass:format=auto[wsub]`], label: "wsub" };
}
