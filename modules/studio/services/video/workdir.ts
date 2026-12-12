/** An isolated temp folder per job. File names inside it are generated here, never taken from a person. */
import { mkdtemp, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import path from "path";

export interface WorkDir {
  dir: string;
  /** Absolute path of a file inside the folder; `name` must be plain (letters, digits, dot, dash, underscore). */
  file(name: string): string;
  write(name: string, data: Buffer | string): Promise<string>;
}

const PLAIN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;

export async function withWorkDir<T>(fn: (w: WorkDir) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(tmpdir(), "studio-video-"));
  const file = (name: string) => {
    if (!PLAIN.test(name) || name.includes("..")) throw new Error("Unsafe file name");
    return path.join(dir, name);
  };
  try {
    return await fn({ dir, file, write: async (name, data) => (await writeFile(file(name), data), file(name)) });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const EXT: Record<string, string> = {
  "video/mp4": "mp4",
  "video/quicktime": "mov",
  "video/webm": "webm",
  "audio/mpeg": "mp3",
  "audio/mp4": "m4a",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
};
/** The extension for a sniffed type (never from a file name). */
export const extFor = (mime: string): string => EXT[mime] ?? "bin";
