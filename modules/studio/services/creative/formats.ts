/** Platform sizes, and colour maths for the brand check. Mirrors ypf-studio/lib/studio/brand.ts. */
export type Orientation = "portrait" | "square" | "landscape";
export const ORIENTATIONS: Orientation[] = ["portrait", "square", "landscape"];

const FORMATS: Record<string, [number, number]> = {
  ig_post: [1080, 1350],
  ig_square: [1080, 1080],
  ig_story: [1080, 1920],
  linkedin: [1200, 627],
  x: [1600, 900],
  facebook: [1200, 630],
  yt_thumb: [1280, 720],
  a4: [2480, 3508],
};

/** A listed size, or "custom:WIDTHxHEIGHT" (each 100 to 8000). */
export function sizeOf(format: string): [number, number] | null {
  const known = FORMATS[format];
  if (known) return known;
  const m = /^custom:(\d{3,4})x(\d{3,4})$/.exec(format);
  if (!m) return null;
  const w = Number(m[1]);
  const h = Number(m[2]);
  return w >= 100 && w <= 8000 && h >= 100 && h <= 8000 ? [w, h] : null;
}

export function orientationOf(format: string): Orientation {
  const [w, h] = sizeOf(format) ?? [1, 1];
  return h / w > 1.1 ? "portrait" : w / h > 1.1 ? "landscape" : "square";
}

export const isHex = (s: unknown): s is string => typeof s === "string" && /^#[0-9a-f]{6}$/i.test(s);

function luminance(hex: string): number {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}

/** WCAG contrast ratio between two #rrggbb colours. */
export function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}
