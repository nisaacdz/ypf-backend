/** What a media file holds (ffprobe): length, whether it has sound, its size. */
import { videoConfig } from "./config";
import { run } from "./exec";

export interface Probe {
  durationS: number;
  hasAudio: boolean;
  hasVideo: boolean;
  width: number | null;
  height: number | null;
}

export async function probe(file: string): Promise<Probe> {
  const { stdout } = await run(videoConfig.ffprobe(), ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", file], { timeoutMs: 30_000 });
  const j = JSON.parse(stdout) as { format?: { duration?: string }; streams?: { codec_type?: string; width?: number; height?: number; duration?: string }[] };
  const streams = j.streams ?? [];
  const v = streams.find((s) => s.codec_type === "video");
  const d = Number(j.format?.duration ?? v?.duration ?? streams.find((s) => s.codec_type === "audio")?.duration);
  return { durationS: Number.isFinite(d) ? d : 0, hasAudio: streams.some((s) => s.codec_type === "audio"), hasVideo: !!v, width: v?.width ?? null, height: v?.height ?? null };
}
