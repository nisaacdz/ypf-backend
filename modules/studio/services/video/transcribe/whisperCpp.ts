/**
 * whisper.cpp command-line adapter (free, runs on the server's own CPU, no audio leaves YPF).
 * Set WHISPER_BIN (for example `whisper-cli`) and WHISPER_MODEL (a ggml model file). Steps are in
 * modules/studio/README.md. Whisper has no Twi: Twi only works if WHISPER_MODEL_TW names a model fine-tuned for it,
 * and then every transcript is marked "review needed".
 */
import { access, readFile } from "fs/promises";
import path from "path";
import { ApiError } from "@/shared/types";
import { videoConfig } from "../config";
import { run, ToolError } from "../exec";
import { parseSrt, parseWhisperJson } from "./parse";
import type { LanguageSupport, TranscribeInput, TranscribeLanguage, TranscribeOutput, TranscriberAdapter } from "./types";

export const NOT_SET_UP = "Subtitles from speech aren't set up on this server yet. Ask whoever runs the server to install the free speech tool (whisper.cpp) and a model; the steps are in the Studio README. Until then you can type subtitles by hand.";

const modelFor = (language: TranscribeLanguage): string | null => (language === "tw" ? videoConfig.whisperModelTwi() : videoConfig.whisperModel());

export const whisperCpp: TranscriberAdapter = {
  name: "whisper.cpp",
  isConfigured: () => !!videoConfig.whisperBin() && !!videoConfig.whisperModel(),
  supports(language): LanguageSupport {
    if (language === "en") return { ok: true, reviewNeeded: false };
    if (videoConfig.whisperModelTwi()) return { ok: true, reviewNeeded: true };
    return { ok: false, reason: "The speech model YPF runs (Whisper) can't read Twi, so no Twi text was made. English works. Type the Twi subtitles by hand, or ask an admin to add a Twi-trained model." };
  },
  async transcribe(input: TranscribeInput): Promise<TranscribeOutput> {
    const bin = videoConfig.whisperBin();
    const model = modelFor(input.language);
    if (!bin || !model) throw new ApiError(NOT_SET_UP, 503, "TRANSCRIPTION_NOT_SET_UP");
    try {
      await access(model);
    } catch {
      throw new ApiError(`The speech model file isn't where the server was told (${path.basename(model)}). ${NOT_SET_UP}`, 503, "TRANSCRIPTION_NOT_SET_UP");
    }
    const prefix = path.join(input.workDir, "whisper");
    const lang = input.language === "tw" ? videoConfig.whisperLangTwi() : "en";
    try {
      await run(bin, ["-m", model, "-f", input.wavPath, "-l", lang, "-t", String(videoConfig.whisperThreads()), "-np", "-ojf", "-osrt", "-of", prefix], { timeoutMs: videoConfig.whisperTimeoutMs(), maxBuffer: 8 * 1024 * 1024 });
    } catch (e) {
      if (e instanceof ToolError && e.message.endsWith("is not installed")) throw new ApiError(NOT_SET_UP, 503, "TRANSCRIPTION_NOT_SET_UP");
      throw new ApiError(e instanceof ToolError && e.message.includes("too long") ? "Reading the speech took too long and was stopped. Try a shorter video." : "The speech tool couldn't read this video's sound.", 422, "TRANSCRIPTION_FAILED");
    }
    let parsed: { segments: { start: number; end: number; text: string }[]; words: { start: number; end: number; text: string }[] };
    try {
      parsed = parseWhisperJson(await readFile(`${prefix}.json`, "utf8"));
    } catch {
      try {
        parsed = parseSrt(await readFile(`${prefix}.srt`, "utf8"));
      } catch {
        throw new ApiError("The speech tool finished but its result couldn't be read.", 422, "TRANSCRIPTION_FAILED");
      }
    }
    return { ...parsed, model: path.basename(model) };
  },
};
