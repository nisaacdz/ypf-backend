/**
 * Text, shapes, photos, stickers and the logo laid over the picture for their stretch of the timeline.
 * Each is drawn once as a PNG at its own size, then placed with FFmpeg `overlay` between its start and end.
 * Supported: position, size, rotation, opacity, text style (size, weight, italic, colour, background box,
 * outline), rounded corners, borders, and a fade in or out. Not supported (noted for the person): keyframe
 * motion, other in/out animations, shape masks beyond circles, video overlays.
 */
import { n } from "../ffutil";
import type { VideoDocT } from "../../creative/validate";
import { FPS, addInput, nextName, note, pictureBytes, type RenderCtx } from "./context";
import { logoDisc } from "./cards";
import { compose, finishOverlay, rasterBox, rasterPicture, rasterText, safeColor, type Img } from "./raster";

type Ov = VideoDocT["overlays"][number];
const MAX_OVERLAYS = 60;
const num = (v: unknown, fallback: number): number => (typeof v === "number" && Number.isFinite(v) ? v : fallback);
const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

async function textImage(ctx: RenderCtx, o: Ov, bw: number, bh: number): Promise<Img | null> {
  const px = (clamp(num(o.size, 4), 0.5, 40) / 100) * ctx.W;
  const bg = typeof o.bg === "string" ? safeColor(o.bg, "") : "";
  const padX = bg ? px * 0.55 : 0;
  const padY = bg ? px * 0.25 : 0;
  const align = o.align === "left" || o.align === "right" ? o.align : "center";
  const t = await rasterText({ parts: [{ text: String(o.text ?? ""), color: safeColor(o.color, "#ffffff") }], px, weight: num(o.weight, 400), italic: o.italic === true, display: o.font === "display", align, maxWidth: bw - padX * 2, stroke: o.stroke === true ? px * 0.1 : 0 });
  if (!t) return null;
  const H = Math.max(bh, t.h + padY * 2);
  const left = align === "left" ? padX : align === "right" ? bw - padX - t.w : (bw - t.w) / 2;
  const top = (H - t.h) / 2;
  const layers: { img: Img; left: number; top: number }[] = [];
  if (bg) layers.push({ img: await rasterBox(t.w + padX * 2, t.h + padY * 2, bg, px * 0.3), left: Math.max(0, left - padX), top: Math.max(0, top - padY) });
  layers.push({ img: t, left: Math.max(0, left), top });
  return compose(Math.max(bw, t.w + padX * 2), H, layers);
}

async function imageFor(ctx: RenderCtx, o: Ov, bw: number, bh: number): Promise<Img | null> {
  const radius = o.mask === "circle" ? Math.min(bw, bh) / 2 : (clamp(num(o.radius, 0), 0, 50) / 100) * Math.min(bw, bh);
  if (o.mask && o.mask !== "circle") note(ctx, `The "${String(o.mask)}" picture shape is drawn as a rounded box on the server.`);
  const bytes = await pictureBytes(ctx, { src: o.src, assetId: typeof o.assetId === "string" ? o.assetId : null });
  if (!bytes) return null;
  const bw2 = num(o.borderWidth, 0);
  return rasterPicture(bytes, bw, bh, radius, bw2 > 0 ? { width: (bw2 / 100) * ctx.W, color: safeColor(o.borderColor, "#ffffff") } : undefined);
}

async function overlayImage(ctx: RenderCtx, o: Ov, bw: number, bh: number): Promise<Img | null> {
  switch (o.kind) {
    case "text":
      return textImage(ctx, o, bw, bh);
    case "shape": {
      if (o.mask && o.mask !== "circle") note(ctx, `The "${String(o.mask)}" shape is drawn as a rounded box on the server.`);
      return rasterBox(bw, bh, safeColor(o.fill, "#4c1f78"), o.mask === "circle" ? Math.min(bw, bh) / 2 : (clamp(num(o.radius, 0), 0, 50) / 100) * Math.min(bw, bh));
    }
    case "image":
      return imageFor(ctx, o, bw, bh);
    case "logo": {
      const d = await logoDisc(ctx, bw);
      if (!d) note(ctx, "The logo wasn't added: no logo file is set up on the server.");
      return d;
    }
    case "sticker":
      return o.text ? textImage(ctx, { ...o, size: o.size ?? 8 }, bw, bh) : imageFor(ctx, o, bw, bh);
    case "video":
      note(ctx, "A video laid over the picture isn't supported by the server render and was left out.");
      return null;
  }
}

export async function buildOverlays(ctx: RenderCtx, label: string): Promise<{ filters: string[]; label: string }> {
  const { doc, total, W, H } = ctx;
  const filters: string[] = [];
  let cur = label;
  let used = 0;
  for (const o of doc.overlays) {
    const start = clamp(o.start, 0, total);
    const end = clamp(o.end, 0, total);
    if (end - start < 0.1) continue;
    if (used >= MAX_OVERLAYS) {
      note(ctx, `Only the first ${MAX_OVERLAYS} text and picture layers are in the server render.`);
      break;
    }
    if (Array.isArray(o.keyframes) && o.keyframes.length) note(ctx, "Layers that move (keyframes) show still in the server render.");
    if (o.loop && o.loop !== "none") note(ctx, "Looping layer effects (pulse, spin, wobble, float) aren't in the server render.");
    const animIn = o.animIn === "fade";
    const animOut = o.animOut === "fade";
    if ((o.animIn && !animIn && o.animIn !== "none") || (o.animOut && !animOut && o.animOut !== "none")) note(ctx, "Layer animations other than fade show without the motion in the server render.");
    const bw = (clamp(o.w, 0.5, 400) / 100) * W;
    const bh = (clamp(o.h, 0.5, 400) / 100) * H;
    const img = await overlayImage(ctx, o, bw, bh);
    if (!img) continue;
    const fin = await finishOverlay(img, clamp(num(o.opacity, 1), 0, 1), clamp(num(o.rotation, 0), -360, 360));
    const file = await ctx.work.write(nextName(ctx, "png"), fin.img.buf);
    const x = Math.round((o.x / 100) * W - fin.growX);
    const y = Math.round((o.y / 100) * H - fin.growY);
    const dur = end - start;
    const fade = animIn || animOut;
    const idx = addInput(ctx, ["-loop", "1", "-framerate", String(fade ? FPS : 10), "-t", n(dur + 0.1), "-i", file]);
    const d = Math.min(0.4, dur / 2);
    const chain = ["format=rgba", ...(animIn ? [`fade=t=in:st=0:d=${n(d)}:alpha=1`] : []), ...(animOut ? [`fade=t=out:st=${n(dur - d)}:d=${n(d)}:alpha=1`] : []), `setpts=PTS+${n(start)}/TB`];
    filters.push(`[${idx}:v]${chain.join(",")}[ov${used}]`);
    filters.push(`[${cur}][ov${used}]overlay=x=${x}:y=${y}:enable='between(t,${n(start)},${n(end)})':eof_action=pass:format=auto[wo${used}]`);
    cur = `wo${used}`;
    used++;
  }
  return { filters, label: cur };
}
