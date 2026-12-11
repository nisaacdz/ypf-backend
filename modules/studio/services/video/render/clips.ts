/**
 * The picture track: each clip is cut, sped up or reversed, fitted to the frame (cover, with the
 * editor's zoom and pan), graded, and joined to the next one. Mirrors the browser exporter
 * (components/studio/video-export.tsx). Transitions: fade and slide are real; dissolve, zoom, blur
 * and wipe are rendered as a fade-in from the canvas colour (noted for the person).
 */
import { hexColor, n } from "../ffutil";
import { clipLength, isFrozen, isReversed, speedOf, type ClipT } from "../timeline";
import { FPS, addInput, note, type RenderCtx } from "./context";

const num = (v: unknown, fallback: number): number => (typeof v === "number" && Number.isFinite(v) ? v : fallback);
const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

/** The same looks as the editor's presets, in FFmpeg's terms. */
const PRESETS: Record<string, string[]> = {
  "YPF warm": ["eq=saturation=1.12:contrast=1.05", "colorbalance=rs=0.05:bs=-0.05"],
  Bright: ["eq=brightness=0.06:contrast=1.04"],
  "Purple dusk": ["hue=h=-8", "eq=saturation=1.05:contrast=1.08:brightness=-0.01"],
  Mono: ["hue=s=0", "eq=contrast=1.1"],
};

function gradeFilters(c: ClipT, ctx: RenderCtx): string[] {
  const out: string[] = [];
  const preset = typeof c.filter === "string" ? c.filter : null;
  if (preset) {
    if (PRESETS[preset]) out.push(...PRESETS[preset]);
    else note(ctx, `The filter "${preset.slice(0, 40)}" isn't available on the server and was skipped.`);
  }
  const a = c.adjust as { exposure?: number; contrast?: number; saturation?: number; warmth?: number } | undefined;
  if (a) {
    const e = clamp(num(a.exposure, 0), -100, 100);
    const ct = clamp(num(a.contrast, 0), -100, 100);
    const s = clamp(num(a.saturation, 0), -100, 100);
    const w = clamp(num(a.warmth, 0), -100, 100);
    if (e || ct || s) out.push(`eq=brightness=${n((e / 100) * 0.4)}:contrast=${n(1 + ct / 100)}:saturation=${n(Math.max(0, 1 + s / 100))}`);
    if (w) out.push(`colorbalance=rs=${n(w / 400)}:bs=${n(-w / 400)}`);
  }
  return out;
}

/** The cover fit with zoom and pan, as the browser draws it (the picture fills the frame, then shifts). */
function coverFit(W: number, H: number, c: ClipT): string[] {
  const Z = clamp(num(c.zoom, 1), 1, 4);
  const sw = Math.ceil(W * Z);
  const sh = Math.ceil(H * Z);
  const px = (clamp(num(c.panX, 0), -50, 50) / 100) * W * Z;
  const py = (clamp(num(c.panY, 0), -50, 50) / 100) * H * Z;
  return [
    `scale=${sw}:${sh}:force_original_aspect_ratio=increase`,
    `crop=${W}:${H}:x='min(max((iw-${W})/2-${n(px)},0),iw-${W})':y='min(max((ih-${H})/2-${n(py)},0),ih-${H})'`,
  ];
}

/** Adds each clip's chain; returns the filters, the label of the joined picture and the input index of each clip. */
export function buildPicture(ctx: RenderCtx): { filters: string[]; label: string; clipInputs: number[] } {
  const { W, H, doc } = ctx;
  const bg = hexColor(doc.canvasBg, "000000");
  const filters: string[] = [];
  const clipInputs: number[] = [];
  doc.clips.forEach((c, k) => {
    const L = clipLength(c);
    const src = ctx.sources.get(c.assetId)!;
    const chain: string[] = [];
    if (src.kind === "photo") {
      const idx = addInput(ctx, ["-loop", "1", "-framerate", String(FPS), "-t", n(L + 0.1), "-i", src.path]);
      clipInputs.push(idx);
      if (c.kenBurns === true) {
        const Z = clamp(num(c.zoom, 1), 1, 4);
        chain.push(`scale=${W * 2}:${H * 2}:force_original_aspect_ratio=increase`, `crop=${W * 2}:${H * 2}`, `zoompan=z='${n(Z)}*(1+0.12*min(1,on/${n(L * FPS)}))':x='iw/2-iw/zoom/2':y='ih/2-ih/zoom/2':d=1:s=${W}x${H}:fps=${FPS}`);
      } else chain.push(...coverFit(W, H, c));
      filters.push(`[${idx}:v]${[...chain, ...(c.flip === true ? ["hflip"] : []), ...gradeFilters(c, ctx)].join(",")}[p${k}]`);
    } else {
      const idx = addInput(ctx, ["-i", src.path]);
      clipInputs.push(idx);
      const s = speedOf(c);
      if (isFrozen(c)) {
        const f = clamp(num(c.freezeAt, c.in), 0, 1e6);
        chain.push(`trim=start=${n(f)}:end=${n(f + 0.5)}`, "setpts=PTS-STARTPTS", `fps=${FPS}`, `tpad=stop_mode=clone:stop_duration=${n(L)}`);
      } else {
        chain.push(`trim=start=${n(c.in)}:end=${n(c.out)}`, "setpts=PTS-STARTPTS");
        if (isReversed(c)) {
          if (c.out - c.in <= 30) chain.push("reverse", "setpts=PTS-STARTPTS");
          else note(ctx, "A clip longer than 30 s was set to play backwards; it plays forwards in the server render.");
        }
        if (Math.abs(s - 1) > 1e-3) chain.push(`setpts=PTS/${n(s, 4)}`);
        chain.push(`fps=${FPS}`);
      }
      chain.push(...coverFit(W, H, c));
      if (c.flip === true) chain.push("hflip");
      if (c.stabilise === true) chain.push("deshake");
      if (c.denoise === true) chain.push("hqdn3d");
      chain.push(...gradeFilters(c, ctx));
      filters.push(`[${idx}:v]${chain.join(",")}[p${k}]`);
    }
    // Hold the exact length, even when the source ends early.
    const tail: string[] = [`tpad=stop_mode=clone:stop_duration=${n(L)}`, `trim=duration=${n(L)}`, "setpts=PTS-STARTPTS", "setsar=1", "format=yuv420p"];
    const tr = k > 0 && typeof c.transition === "string" ? c.transition : "none";
    const d = Math.min(0.5, L / 2);
    if (tr === "slide") {
      filters.push(`[p${k}]${tail.join(",")}[q${k}]`);
      filters.push(`color=c=0x${bg}:s=${W}x${H}:r=${FPS}:d=${n(L)}[g${k}]`);
      filters.push(`[g${k}][q${k}]overlay=x='if(lt(t,${n(d)}),(1-t/${n(d)})*${W},0)':y=0:shortest=1,format=yuv420p[v${k}]`);
    } else {
      if (tr !== "none") {
        if (tr !== "fade") note(ctx, `The "${tr}" transition is rendered as a fade on the server.`);
        filters.push(`[p${k}]${tail.join(",")},fade=t=in:st=0:d=${n(d)}:color=0x${bg}[v${k}]`);
      } else filters.push(`[p${k}]${tail.join(",")}[v${k}]`);
    }
  });
  const label = "vbase";
  filters.push(doc.clips.length === 1 ? "[v0]null[vbase]" : `${doc.clips.map((_, k) => `[v${k}]`).join("")}concat=n=${doc.clips.length}:v=1:a=0[vbase]`);
  return { filters, label, clipInputs };
}
