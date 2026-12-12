/**
 * What the assistant makes: a design brief (words, picture, colours, size) and the layout for it in YPF's brand.
 * The same shape the Studio screens use for assistant cards (ypf-studio/lib/studio/assistant.ts), laid out here so the
 * server can draft a design when someone presses a button. Positions are % of the canvas, text sizes % of its width.
 */
import { orientationOf, sizeOf } from "../creative/formats";

export const BRAND = { purple: "#4c1f78", deep: "#2c0e4a", orange: "#ff7f0b", teal: "#005f56", cream: "#fff7ee", white: "#ffffff" };
export const PALETTES = [
  { name: "YPF purple", bg: BRAND.purple, text: BRAND.white, sub: "#e9ddf7", accent: BRAND.orange },
  { name: "Deep purple", bg: BRAND.deep, text: BRAND.white, sub: "#cdb8ea", accent: BRAND.orange },
  { name: "Teal", bg: BRAND.teal, text: BRAND.white, sub: "#bfe3de", accent: BRAND.orange },
  { name: "Cream", bg: BRAND.cream, text: BRAND.deep, sub: BRAND.purple, accent: BRAND.orange },
];

export interface DesignBrief {
  prompt: string;
  headline: string;
  sub: string;
  cta: string | null;
  photoId: string | null;
  format: string;
  style: "band" | "type";
  palette: number;
  number: string | null;
  numberLabel: string | null;
  minimal: boolean;
  scale: number;
  align: "left" | "center";
  eventId: string | null;
}

export interface SceneEl {
  id: string;
  type: "rect" | "text" | "image" | "logo";
  x: number;
  y: number;
  w: number;
  h: number;
  [k: string]: unknown;
}

const r1 = (n: number) => Math.round(n * 10) / 10;
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

export function newBrief(over: Partial<DesignBrief> & { prompt: string; headline: string }): DesignBrief {
  return { cta: null, photoId: null, format: "ig_post", style: over.photoId ? "band" : "type", palette: 0, number: null, numberLabel: null, minimal: false, scale: 1, align: "center", eventId: null, ...over, headline: clip(over.headline, 90), sub: clip(over.sub ?? "YPF Africa", 120) };
}

/** Applies a note like "darker, bigger title, text only, another layout" to a brief. Returns what it changed (nothing: the layout is shuffled). */
export function refineBrief(b: DesignBrief, note: string): { brief: DesignBrief; changes: string[] } {
  const t = note.toLowerCase();
  const n = { ...b };
  const ch: string[] = [];
  const quoted = [...note.matchAll(/["“]([^"”]{2,90})["”]/g)].map((m) => m[1].trim());
  if (quoted[0]) { n.headline = quoted[0]; ch.push("new headline"); }
  if (quoted[1]) { n.sub = clip(quoted[1], 120); ch.push("new second line"); }
  if (/dark/.test(t)) { n.palette = 1; ch.push("darker colours"); }
  if (/\b(light|lighter|bright|brighter|cream|white)\b/.test(t)) { n.palette = 3; ch.push("lighter colours"); }
  if (/teal|green/.test(t)) { n.palette = 2; ch.push("teal"); }
  if (/purple/.test(t)) { n.palette = 0; ch.push("YPF purple"); }
  if (/\b(minimal|simple|clean|less)\b/.test(t)) { n.minimal = true; ch.push("simpler"); }
  if (/\b(more text|details|busier|richer)\b/.test(t)) { n.minimal = false; ch.push("more detail"); }
  if (/\b(bigger|bolder|louder|larger)\b/.test(t)) { n.scale = Math.min(1.5, r1(n.scale + 0.2)); ch.push("bigger headline"); }
  if (/\b(smaller|subtle|quieter)\b/.test(t)) { n.scale = Math.max(0.7, r1(n.scale - 0.15)); ch.push("smaller headline"); }
  if (/\b(text only|no photo|without (the )?photo|typography)\b/.test(t)) { n.photoId = null; n.style = "type"; ch.push("text only"); }
  if (/\bleft\b/.test(t)) { n.align = "left"; ch.push("left aligned"); }
  if (/\bcentre|center\b/.test(t)) { n.align = "center"; ch.push("centred"); }
  if (/\bno (cta|button|link)\b/.test(t)) { n.cta = null; ch.push("no button"); }
  if (!ch.length || /\b(another|different|new|other) (layout|look|design|style|version)|\b(try again|again|shuffle|refresh)\b/.test(t)) {
    n.style = n.photoId && n.style === "type" ? "band" : "type";
    if (!/dark|light|teal|purple/.test(t)) n.palette = (n.palette + 1) % PALETTES.length;
    ch.push("a fresh layout");
  }
  return { brief: n, changes: ch };
}

/** Lays a brief out for one size, in YPF's brand. */
export function composeScene(b: DesignBrief, format: string): SceneEl[] {
  const [w, h] = sizeOf(format) ?? [1080, 1080];
  const o = orientationOf(format);
  const hA = w / h;
  const pal = PALETTES[b.palette % PALETTES.length];
  const T = o === "landscape" ? { h: 4.6, s: 2.1, c: 1.8 } : o === "square" ? { h: 6.4, s: 2.8, c: 2.4 } : h / w > 1.6 ? { h: 7.8, s: 3.4, c: 3 } : { h: 7, s: 3, c: 2.6 };
  const id = (s: string) => `ai-${s}`;
  const pad = o === "landscape" ? 5 : 7;
  const tw = 100 - pad * 2;
  const logoW = o === "landscape" ? 8 : 12;
  const text = (key: string, t: string, p: Partial<SceneEl> & { x: number; y: number; w: number; h: number }): SceneEl => ({ id: id(key), type: "text", slot: key, text: t, font: "body", color: pal.text, align: b.align, ...p });
  const els: SceneEl[] = [{ id: "bg", type: "rect", x: 0, y: 0, w: 100, h: 100, fill: pal.bg }];
  const cta = (x: number, y: number, cw: number): SceneEl[] =>
    b.cta && !b.minimal
      ? [
          { id: id("cta-bg"), type: "rect", x, y, w: cw, h: r1(T.c * 2.6 * hA), fill: pal.accent, radius: 50 },
          text("cta", b.cta, { x, y: r1(y + T.c * 0.75 * hA), w: cw, h: r1(T.c * 1.4 * hA), size: T.c, weight: 700, color: BRAND.white, align: "center" }),
        ]
      : [];
  const logo: SceneEl = { id: id("logo"), type: "logo", x: 100 - logoW - 4, y: r1(100 - logoW * hA - 4), w: logoW, h: r1(logoW * hA) };
  if (b.style === "band" && b.photoId) {
    const wide = o === "landscape";
    const ph = wide ? 100 : o === "square" ? 56 : 60;
    els.push({ id: id("photo"), type: "image", slot: "photo", assetId: b.photoId, x: 0, y: 0, w: wide ? 52 : 100, h: ph, fit: "cover" });
    const x = wide ? 57 : pad;
    const ty = wide ? 24 : ph + 7;
    els.push({ id: id("accent"), type: "rect", x: wide ? 57 : b.align === "center" ? 45 : pad, y: wide ? 18 : ph + 4, w: 10, h: r1(0.9 * hA * (wide ? 1.8 : 1)), fill: pal.accent });
    els.push(text("title", b.headline, { x, y: ty, w: wide ? 38 : tw, h: wide ? 34 : 16, size: T.h * b.scale, font: "display", weight: 700, align: wide ? "left" : b.align }));
    if (!b.minimal) els.push(text("sub", b.sub, { x, y: wide ? 60 : ph + (o === "square" ? 26 : 24), w: wide ? 38 : tw - 14, h: wide ? 8 : 6, size: T.s, color: pal.sub, align: wide ? "left" : b.align }));
    els.push(...cta(wide ? 57 : b.align === "center" ? 30 : pad, wide ? 72 : ph + (o === "square" ? 33 : 31), wide ? 26 : 40), logo);
  } else {
    if (!b.minimal) {
      els.push({ id: id("shape1"), type: "rect", x: 68, y: r1(-10 * hA), w: 46, h: r1(46 * hA), fill: pal.accent, radius: 50, opacity: 0.9 });
      els.push({ id: id("shape2"), type: "rect", x: -12, y: r1(100 - 22 * hA), w: 30, h: r1(30 * hA), fill: pal.text, radius: 50, opacity: 0.12 });
    }
    els.push(text("title", b.headline, { x: pad, y: o === "landscape" ? 28 : 32, w: tw, h: 26, size: T.h * 1.25 * b.scale, font: "display", weight: 800 }));
    if (!b.minimal) els.push(text("sub", b.sub, { x: pad, y: o === "landscape" ? 64 : 58, w: tw, h: 6, size: T.s * 1.1, color: pal.sub }));
    els.push(...cta(b.align === "center" ? 30 : pad, o === "landscape" ? 74 : 68, 40), logo);
  }
  return els;
}

export const formatLabel = (f: string) => ({ ig_post: "Instagram post", ig_square: "Square", ig_story: "Story", linkedin: "LinkedIn", x: "X", facebook: "Facebook", yt_thumb: "YouTube thumbnail", a4: "A4 flyer" })[f] ?? f;
