/**
 * Text and shapes drawn to transparent PNGs with sharp (libvips: Pango for text, librsvg for shapes).
 * FFmpeg then only lays these pictures over the video, so no text ever reaches an FFmpeg filter
 * (nothing to escape, and it works with any FFmpeg build, with or without drawtext / libass).
 * Text is always escaped; colours are checked before they go into a shape.
 */
import sharp from "sharp";
import { videoConfig } from "../config";

export interface Img { buf: Buffer; w: number; h: number }

const esc = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** A colour we are happy to hand to SVG and Pango: #rgb, #rrggbb, or rgb()/rgba() with plain numbers. */
export function safeColor(value: unknown, fallback = "#ffffff"): string {
  const v = typeof value === "string" ? value.trim() : "";
  if (/^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(v)) return v;
  if (/^rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*(,\s*(0|1|0?\.\d+)\s*)?\)$/i.test(v)) return v;
  return fallback;
}
/** Pango wants #rrggbb: reduce a safe colour to that plus an opacity. */
export function splitColor(c: string): { hex: string; opacity: number } {
  const m = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+)\s*)?\)$/i.exec(c);
  if (m) {
    const h = [m[1], m[2], m[3]].map((x) => Math.min(255, Number(x)).toString(16).padStart(2, "0")).join("");
    return { hex: `#${h}`, opacity: m[4] === undefined ? 1 : Math.min(1, Number(m[4])) };
  }
  if (/^#[0-9a-f]{3}$/i.test(c)) return { hex: `#${[...c.slice(1)].map((x) => x + x).join("")}`, opacity: 1 };
  return { hex: c, opacity: 1 };
}

const family = (name: string): string => name.replace(/[^A-Za-z0-9 _-]/g, "").trim() || "sans";
const clampPx = (n: number): number => Math.max(6, Math.min(400, Math.round(n)));

export interface TextOpts {
  /** Segments of the text; each may have its own colour (karaoke). */
  parts: { text: string; color: string }[];
  px: number;
  weight: number;
  italic?: boolean;
  display?: boolean;
  align: "left" | "center" | "right";
  maxWidth: number;
  /** Dark outline thickness in px (0 = none). */
  stroke?: number;
}

/** Lays text out (wrapping at maxWidth) and returns it as a transparent PNG. */
export async function rasterText(o: TextOpts): Promise<Img | null> {
  const px = clampPx(o.px);
  const w = Math.max(20, Math.round(o.maxWidth));
  const fam = family(o.display ? videoConfig.fontDisplay() : videoConfig.fontBody());
  const font = `${fam} ${o.weight >= 600 ? "Bold " : ""}${o.italic ? "Italic " : ""}${px}`;
  const markup = (colorOf: (c: string) => string) => o.parts.map((p) => `<span foreground="${colorOf(splitColor(safeColor(p.color)).hex)}">${esc(p.text)}</span>`).join("");
  if (!o.parts.some((p) => p.text.trim())) return null;
  const make = (m: string) => sharp({ text: { text: m, font, width: w, align: o.align, rgba: true, dpi: 72, wrap: "word-char" } }).png().toBuffer({ resolveWithObject: true });
  const front = await make(markup((c) => c));
  const tw = front.info.width;
  const th = front.info.height;
  const r = Math.round(o.stroke ?? 0);
  if (!r) return { buf: front.data, w: tw, h: th };
  const back = (await make(markup(() => "#000000"))).data;
  const offsets: [number, number][] = [];
  for (let i = 0; i < 12; i++) offsets.push([Math.round(r + r * Math.cos((i / 12) * Math.PI * 2)), Math.round(r + r * Math.sin((i / 12) * Math.PI * 2))]);
  const out = await sharp({ create: { width: tw + r * 2, height: th + r * 2, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
    .composite([...offsets.map(([left, top]) => ({ input: back, left, top })), { input: front.data, left: r, top: r }])
    .png()
    .toBuffer();
  return { buf: out, w: tw + r * 2, h: th + r * 2 };
}

/** A filled rounded rectangle (radius in px). */
export async function rasterBox(w: number, h: number, fill: string, radius: number, opts: { border?: { width: number; color: string } } = {}): Promise<Img> {
  const W = Math.max(2, Math.round(w));
  const H = Math.max(2, Math.round(h));
  const { hex, opacity } = splitColor(safeColor(fill, "#4c1f78"));
  const b = opts.border && opts.border.width > 0 ? ` stroke="${splitColor(safeColor(opts.border.color)).hex}" stroke-width="${Math.min(40, opts.border.width)}"` : "";
  const r = Math.min(Math.max(0, radius), Math.min(W, H) / 2);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"><rect width="${W}" height="${H}" rx="${r}" fill="${hex}" fill-opacity="${opacity}"${b}/></svg>`;
  return { buf: await sharp(Buffer.from(svg)).png().toBuffer(), w: W, h: H };
}

/** Puts `layers` on a transparent canvas. */
export async function compose(w: number, h: number, layers: { img: Img; left: number; top: number }[]): Promise<Img> {
  const buf = await sharp({ create: { width: Math.round(w), height: Math.round(h), channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
    .composite(layers.map((l) => ({ input: l.img.buf, left: Math.max(0, Math.round(l.left)), top: Math.max(0, Math.round(l.top)) })))
    .png()
    .toBuffer();
  return { buf, w: Math.round(w), h: Math.round(h) };
}

/** A picture (photo bytes) fitted to a box like CSS `cover`, with optional rounded corners and a border. */
export async function rasterPicture(data: Buffer, w: number, h: number, radius: number, border?: { width: number; color: string }): Promise<Img> {
  const W = Math.max(2, Math.round(w));
  const H = Math.max(2, Math.round(h));
  const fit = await sharp(data, { limitInputPixels: 100_000_000 }).rotate().resize(W, H, { fit: "cover" }).ensureAlpha().png().toBuffer();
  const mask = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"><rect width="${W}" height="${H}" rx="${Math.min(radius, Math.min(W, H) / 2)}" fill="#fff"/></svg>`);
  let buf = await sharp(fit).composite([{ input: mask, blend: "dest-in" }]).png().toBuffer();
  if (border && border.width > 0) {
    const ring = await rasterBox(W, H, "rgba(0,0,0,0)", radius, { border });
    buf = await sharp(buf).composite([{ input: ring.buf }]).png().toBuffer();
  }
  return { buf, w: W, h: H };
}

/** Same picture, faded to `opacity` and turned by `degrees`; returns how far the canvas grew each side so the centre stays put. */
export async function finishOverlay(img: Img, opacity: number, degrees: number): Promise<{ img: Img; growX: number; growY: number }> {
  let s = sharp(img.buf).ensureAlpha();
  if (opacity < 0.999) s = s.linear([1, 1, 1, Math.max(0, opacity)], [0, 0, 0, 0]);
  if (Math.abs(degrees) > 0.1) s = s.rotate(degrees, { background: { r: 0, g: 0, b: 0, alpha: 0 } });
  const { data, info } = await s.png().toBuffer({ resolveWithObject: true });
  return { img: { buf: data, w: info.width, h: info.height }, growX: (info.width - img.w) / 2, growY: (info.height - img.h) / 2 };
}
