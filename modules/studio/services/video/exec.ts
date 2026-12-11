/**
 * Runs the external tools. Always `execFile` / `spawn` with an argument array and no shell, so a
 * file name or a piece of text from an edit document can never become a command. Output is capped
 * and every run has a timeout (the process is killed when it passes it).
 */
import { execFile, spawn } from "child_process";
import { ApiError } from "@/shared/types";
import { videoConfig } from "./config";

const TAIL = 4000;

export class ToolError extends Error {
  constructor(message: string, readonly tail: string) {
    super(message);
  }
}

export interface RunResult {
  stdout: string;
  stderr: string;
}

/** Runs a tool to the end and returns its output. Throws ToolError (with the end of stderr) when it fails or times out. */
export function run(bin: string, args: string[], opts: { timeoutMs: number; maxBuffer?: number; cwd?: string } = { timeoutMs: 60_000 }): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: opts.timeoutMs, maxBuffer: opts.maxBuffer ?? 32 * 1024 * 1024, windowsHide: true, cwd: opts.cwd, killSignal: "SIGKILL" }, (err, stdout, stderr) => {
      if (!err) return resolve({ stdout: String(stdout), stderr: String(stderr) });
      const e = err as NodeJS.ErrnoException & { killed?: boolean };
      if (e.code === "ENOENT") return reject(new ToolError(`${bin} is not installed`, ""));
      reject(new ToolError(e.killed ? "The tool took too long and was stopped" : `The tool failed (${e.code ?? "error"})`, String(stderr).slice(-TAIL)));
    });
  });
}

/** Runs FFmpeg with a progress feed: `onProgress` gets the seconds of output produced so far. */
export function runFfmpegWithProgress(args: string[], opts: { timeoutMs: number; cwd?: string; onProgress: (outSeconds: number) => void; isCancelled?: () => Promise<boolean> }): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(videoConfig.ffmpeg(), ["-hide_banner", "-nostdin", "-nostats", "-progress", "pipe:1", ...args], { cwd: opts.cwd, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let tail = "";
    let buf = "";
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(poll);
      fn();
    };
    const kill = () => child.kill("SIGKILL");
    const timer = setTimeout(() => {
      kill();
      finish(() => reject(new ToolError("The render took too long and was stopped", tail)));
    }, opts.timeoutMs);
    const poll = setInterval(() => {
      void opts.isCancelled?.().then((c) => {
        if (c) {
          kill();
          finish(() => reject(new ToolError("Cancelled", tail)));
        }
      }).catch(() => undefined);
    }, 2000);
    child.stdout.on("data", (d: Buffer) => {
      buf += d.toString();
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        const m = /^out_time_us=(\d+)/.exec(line) ?? /^out_time_ms=(\d+)/.exec(line);
        if (m) opts.onProgress(Number(m[1]) / 1_000_000);
      }
    });
    child.stderr.on("data", (d: Buffer) => {
      tail = (tail + d.toString()).slice(-TAIL);
    });
    child.on("error", (e: NodeJS.ErrnoException) => finish(() => reject(new ToolError(e.code === "ENOENT" ? `${videoConfig.ffmpeg()} is not installed` : "FFmpeg could not start", tail))));
    child.on("close", (code) => finish(() => (code === 0 ? resolve() : reject(new ToolError(`FFmpeg stopped with code ${code}`, tail)))));
  });
}

let available: Promise<boolean> | null = null;
let availableFor = "";
/** Whether the FFmpeg binary can be started (cached per configured path). */
export function ffmpegAvailable(): Promise<boolean> {
  const bin = videoConfig.ffmpeg();
  if (!available || availableFor !== bin) {
    availableFor = bin;
    available = run(bin, ["-version"], { timeoutMs: 10_000 }).then(() => true, () => false);
  }
  return available;
}

/** 503 when FFmpeg isn't installed, so the screen can say so. */
export async function requireFfmpeg(): Promise<void> {
  if (!(await ffmpegAvailable())) throw new ApiError("Video tools (FFmpeg) aren't installed on the server yet. Ask whoever runs the server to install FFmpeg.", 503, "FFMPEG_NOT_SET_UP");
}

/** Turns a tool failure into a short plain message for the person, keeping the technical tail out of it. */
export function friendly(e: unknown, fallback: string): ApiError {
  if (e instanceof ApiError) return e;
  if (e instanceof ToolError) return new ApiError(e.message.includes("too long") ? "That took too long, so it was stopped. Try a shorter video." : fallback, 422, "MEDIA_TOOL_FAILED");
  return new ApiError(fallback, 500, "MEDIA_TOOL_FAILED");
}
