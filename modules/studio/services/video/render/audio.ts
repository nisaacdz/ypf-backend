/**
 * The sound track: each clip's own sound (volume, speed, reverse, muted), then music, voice-overs and
 * sound effects placed on the timeline with fades and, for music marked "duck", dipping while a voice speaks.
 * AI voice tracks are only mixed in when the video holds the recorded voice file; the server doesn't make voices.
 */
import { atempoChain, n } from "../ffutil";
import { clipLength, isFrozen, isReversed, speedOf } from "../timeline";
import { addInput, note, soundFile, type RenderCtx } from "./context";

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
const num = (v: unknown, fallback: number): number => (typeof v === "number" && Number.isFinite(v) ? v : fallback);

export async function buildSound(ctx: RenderCtx, clipInputs: number[]): Promise<{ filters: string[]; label: string }> {
  const { doc, total } = ctx;
  const filters: string[] = [];
  const fmt = "aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo";
  doc.clips.forEach((c, k) => {
    const L = clipLength(c);
    const hasAudio = ctx.sources.get(c.assetId)?.kind === "video" && ctx.probes.get(c.assetId)?.hasAudio === true;
    if (hasAudio && c.muted !== true && !isFrozen(c)) {
      const chain = [`atrim=start=${n(c.in)}:end=${n(c.out)}`, "asetpts=PTS-STARTPTS", ...(isReversed(c) && c.out - c.in <= 30 ? ["areverse"] : []), ...atempoChain(speedOf(c)), `volume=${n(clamp(num(c.volume, 1), 0, 2))}`, ...(c.denoise === true ? ["afftdn"] : []), fmt, `apad=whole_dur=${n(L)}`, `atrim=end=${n(L)}`, "asetpts=PTS-STARTPTS"];
      filters.push(`[${clipInputs[k]}:a]${chain.join(",")}[ca${k}]`);
    } else filters.push(`anullsrc=r=48000:cl=stereo,atrim=end=${n(L)},asetpts=PTS-STARTPTS[ca${k}]`);
  });
  filters.push(`${doc.clips.map((_, k) => `[ca${k}]`).join("")}concat=n=${doc.clips.length}:v=0:a=1[aclips]`);

  const voices = doc.audio.filter((a) => (a.kind === "voice" || a.kind === "tts") && a.start < total).map((a) => [a.start, Math.min(total, a.start + Math.max(0, a.out - a.in))] as const);
  const mix: string[] = ["[aclips]"];
  let i = 0;
  for (const t of doc.audio) {
    const length = Math.max(0, t.out - t.in);
    if (t.start >= total || length < 0.05) continue;
    const file = t.kind === "tts" && !t.src ? null : await soundFile(ctx, t.src);
    if (!file) {
      note(ctx, t.kind === "tts" ? `The AI voice "${t.name.slice(0, 40)}" has no recording yet, so the server render has no voice for it.` : `The sound "${t.name.slice(0, 40)}" couldn't be found on the server and was left out.`);
      continue;
    }
    if (t.kind === "tts") ctx.aiVoice = true;
    const idx = addInput(ctx, ["-i", file]);
    const fadeIn = clamp(num(t.fadeIn, 0), 0, length);
    const fadeOut = clamp(num(t.fadeOut, 0), 0, length);
    const ducks = t.duck === true && t.kind === "music" && voices.length > 0;
    const duck = ducks ? `volume='1-0.75*min(1,${voices.map(([a, b]) => `between(t,${n(a)},${n(b)})`).join("+")})':eval=frame` : null;
    const chain = [
      `atrim=start=${n(t.in)}:end=${n(t.out)}`,
      "asetpts=PTS-STARTPTS",
      `volume=${n(clamp(t.volume, 0, 2))}`,
      ...(fadeIn > 0 ? [`afade=t=in:st=0:d=${n(fadeIn)}`] : []),
      ...(fadeOut > 0 ? [`afade=t=out:st=${n(length - fadeOut)}:d=${n(fadeOut)}`] : []),
      fmt,
      `adelay=${Math.round(Math.max(0, t.start) * 1000)}:all=1`,
      ...(duck ? [duck] : []),
    ];
    filters.push(`[${idx}:a]${chain.join(",")}[t${i}]`);
    mix.push(`[t${i}]`);
    i++;
  }
  if (i === 0) filters.push(`[aclips]atrim=end=${n(total)},asetpts=PTS-STARTPTS[aout]`);
  else filters.push(`${mix.join("")}amix=inputs=${mix.length}:normalize=0:duration=longest,atrim=end=${n(total)},asetpts=PTS-STARTPTS,alimiter=limit=0.97[aout]`);
  return { filters, label: "aout" };
}
