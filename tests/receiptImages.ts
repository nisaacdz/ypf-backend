/** Deterministic test "receipt photos" generated with sharp (no binary fixtures). */
import sharp from "sharp";

export async function testImage(seed: number, opts: { brightness?: number; exif?: boolean } = {}): Promise<Buffer> {
  const w = 320, h = 240;
  const px = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const v = (Math.sin((x + seed * 37) / 23) * Math.cos((y - seed * 11) / 17) + 1) * 110 + (opts.brightness ?? 0);
      const i = (y * w + x) * 3;
      px[i] = px[i + 1] = px[i + 2] = Math.max(0, Math.min(255, Math.round(v)));
    }
  }
  let img = sharp(px, { raw: { width: w, height: h, channels: 3 } }).jpeg();
  if (opts.exif) img = img.withMetadata({ exif: { IFD0: { Copyright: "secret-gps-and-device-data" } } });
  return img.toBuffer();
}
