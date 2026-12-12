/** Small pure helpers for building FFmpeg filter text. Values placed into a filter are always numbers we formatted ourselves. */

/** A number safe to put in a filter expression. */
export const n = (v: number, digits = 3): string => {
  if (!Number.isFinite(v)) return "0";
  return String(Math.round(v * 10 ** digits) / 10 ** digits);
};

/** `atempo` only takes 0.5 to 2 in older FFmpeg, so a big change is a chain. */
export function atempoChain(speed: number): string[] {
  let s = Math.min(10, Math.max(0.1, speed));
  const out: string[] = [];
  while (s < 0.5) {
    out.push("atempo=0.5");
    s /= 0.5;
  }
  while (s > 2) {
    out.push("atempo=2");
    s /= 2;
  }
  if (Math.abs(s - 1) > 1e-3) out.push(`atempo=${n(s, 4)}`);
  return out;
}

/** "#rrggbb" or "#rgb" to FFmpeg's 0xRRGGBB, or the fallback for anything else. */
export function hexColor(value: string | undefined | null, fallback = "000000"): string {
  const m = /^#([0-9a-f]{6})$/i.exec((value ?? "").trim());
  if (m) return m[1].toLowerCase();
  const s = /^#([0-9a-f]{3})$/i.exec((value ?? "").trim());
  return s ? [...s[1]].map((c) => c + c).join("").toLowerCase() : fallback;
}
