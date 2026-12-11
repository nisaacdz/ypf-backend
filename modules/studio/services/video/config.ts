/**
 * Settings for the video pipeline (all free, local tools). Everything has a default so a developer
 * machine with FFmpeg on the PATH works with no setup; speech-to-text needs WHISPER_BIN and
 * WHISPER_MODEL (see modules/studio/README.md). Read on every call so tests can change them.
 */
const num = (name: string, fallback: number, min: number, max: number): number => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= min && n <= max ? n : fallback;
};
const text = (name: string): string | null => process.env[name]?.trim() || null;

export const videoConfig = {
  ffmpeg: () => text("FFMPEG_PATH") ?? "ffmpeg",
  /** ffprobe sits next to ffmpeg unless FFPROBE_PATH says otherwise. */
  ffprobe: () => {
    const explicit = text("FFPROBE_PATH");
    if (explicit) return explicit;
    const f = text("FFMPEG_PATH");
    return f && /ffmpeg(\.exe)?$/.test(f) ? f.replace(/ffmpeg(\.exe)?$/, (m) => m.replace("ffmpeg", "ffprobe")) : "ffprobe";
  },
  whisperBin: () => text("WHISPER_BIN"),
  whisperModel: () => text("WHISPER_MODEL"),
  /** A ggml model fine-tuned for Twi; without it Twi isn't offered. */
  whisperModelTwi: () => text("WHISPER_MODEL_TW"),
  /** The language flag handed to a Twi-trained model (Whisper has no Twi code of its own). */
  whisperLangTwi: () => text("WHISPER_LANG_TW") ?? "auto",
  whisperThreads: () => num("WHISPER_THREADS", 4, 1, 32),
  whisperTimeoutMs: () => num("WHISPER_TIMEOUT_MS", 15 * 60_000, 10_000, 3 * 3600_000),
  /** Longest timeline we transcribe in one go (seconds). */
  transcribeMaxS: () => num("STUDIO_TRANSCRIBE_MAX_SECONDS", 900, 10, 7200),
  /** Longest timeline we analyse for silences and highlights (seconds). */
  analyseMaxS: () => num("STUDIO_ANALYSE_MAX_SECONDS", 1800, 10, 14400),
  analyseTimeoutMs: () => num("STUDIO_ANALYSE_TIMEOUT_MS", 5 * 60_000, 5_000, 3600_000),
  renderMaxS: () => num("STUDIO_RENDER_MAX_SECONDS", 600, 5, 7200),
  renderMaxMb: () => num("STUDIO_RENDER_MAX_MB", 140, 5, 150),
  renderTimeoutMs: () => num("STUDIO_RENDER_TIMEOUT_MS", 30 * 60_000, 30_000, 4 * 3600_000),
  renderThreads: () => num("STUDIO_RENDER_THREADS", 2, 1, 32),
  /** Renders a person may have waiting or running at once. */
  renderPerUser: () => num("STUDIO_RENDER_PER_USER", 3, 1, 20),
  /** Folder with the licensed music files (the app's /media/music), for tracks that point at /media/music/...; unset = those tracks are skipped with a note. */
  musicDir: () => text("STUDIO_MUSIC_DIR"),
  /** The YPF logo (png) for logo overlays and the intro and end cards; unset = text only cards, logo overlays skipped with a note. */
  logoPath: () => text("STUDIO_LOGO_PATH"),
  fontBody: () => text("STUDIO_FONT_BODY") ?? "sans",
  fontDisplay: () => text("STUDIO_FONT_DISPLAY") ?? "serif",
};
