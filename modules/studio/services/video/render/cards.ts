/** The YPF intro and end cards, and the logo disc (also used for logo overlays). Drawn as pictures, laid over the video. */
import { readFile } from "fs/promises";
import sharp from "sharp";
import { videoConfig } from "../config";
import { n } from "../ffutil";
import { FPS, addInput, nextName, note, type RenderCtx } from "./context";
import { compose, rasterBox, rasterText, type Img } from "./raster";

/** A white disc with the logo inside, or null when no logo file is set up. */
export async function logoDisc(ctx: RenderCtx, d: number): Promise<Img | null> {
  const p = videoConfig.logoPath();
  if (!p) return null;
  let data: Buffer;
  try {
    data = await readFile(p);
  } catch {
    note(ctx, "The logo file the server was told about can't be read, so the logo was left out.");
    return null;
  }
  const size = Math.max(8, Math.round(d));
  const disc = await rasterBox(size, size, "#ffffff", size / 2);
  const inner = Math.round(size * 0.92);
  const logo = await sharp(data, { limitInputPixels: 50_000_000 }).resize(inner, inner, { fit: "contain", background: { r: 255, g: 255, b: 255, alpha: 0 } }).png().toBuffer();
  const left = Math.round((size - inner) / 2);
  return compose(size, size, [{ img: disc, left: 0, top: 0 }, { img: { buf: logo, w: inner, h: inner }, left, top: left }]);
}

async function card(ctx: RenderCtx, bg: string, lines: { text: string; pct: number; color: string; weight: number; display?: boolean }[]): Promise<Img> {
  const { W, H } = ctx;
  const d = Math.min(W, H) * 0.18;
  const layers: { img: Img; left: number; top: number }[] = [{ img: await rasterBox(W, H, bg, 0), left: 0, top: 0 }];
  const logo = await logoDisc(ctx, d);
  if (logo) layers.push({ img: logo, left: (W - logo.w) / 2, top: H / 2 - d * 0.6 - d / 2 });
  let y = H / 2 + d * 0.15 - (lines[0] ? (lines[0].pct / 100) * W * 0.6 : 0);
  for (const l of lines) {
    const t = await rasterText({ parts: [{ text: l.text, color: l.color }], px: (l.pct / 100) * W, weight: l.weight, display: l.display, align: "center", maxWidth: W * 0.86 });
    if (!t) continue;
    layers.push({ img: t, left: (W - t.w) / 2, top: y });
    y += t.h + (l.pct / 100) * W * 0.5;
  }
  return compose(W, H, layers);
}

/** Adds the cards over `label` when the project asks for them. */
export async function buildCards(ctx: RenderCtx, label: string): Promise<{ filters: string[]; label: string }> {
  const { doc, total } = ctx;
  const filters: string[] = [];
  let cur = label;
  if (doc.intro) {
    const img = await card(ctx, "#4c1f78", [{ text: "YPF Africa", pct: 5, color: "#ffffff", weight: 500, display: true }]);
    const path = await ctx.work.write(nextName(ctx, "png"), img.buf);
    const idx = addInput(ctx, ["-loop", "1", "-framerate", String(FPS), "-t", "1.3", "-i", path]);
    filters.push(`[${idx}:v]format=rgba,fade=t=out:st=0.9:d=0.4:alpha=1[intro]`);
    filters.push(`[${cur}][intro]overlay=x=0:y=0:enable='between(t,0,1.3)':eof_action=pass:format=auto[wi]`);
    cur = "wi";
  }
  if (doc.outro && total > 3) {
    const img = await card(ctx, "#2c0e4a", [
      { text: "Join us · ypfafrica.org", pct: 4, color: "#ffffff", weight: 700 },
      { text: "Youths Pioneering a Future Africa", pct: 2.6, color: "#ff7f0b", weight: 500 },
    ]);
    const path = await ctx.work.write(nextName(ctx, "png"), img.buf);
    const idx = addInput(ctx, ["-loop", "1", "-framerate", String(FPS), "-t", "2.5", "-i", path]);
    const at = total - 2.5;
    filters.push(`[${idx}:v]format=rgba,fade=t=in:st=0:d=0.5:alpha=1,setpts=PTS+${n(at)}/TB[outro]`);
    filters.push(`[${cur}][outro]overlay=x=0:y=0:enable='gte(t,${n(at)})':eof_action=repeat:format=auto[wo]`);
    cur = "wo";
  }
  return { filters, label: cur };
}
