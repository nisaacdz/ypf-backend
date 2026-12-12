/** Picks the speech-to-text engine. Only whisper.cpp ships; `registerTranscriber` lets another be added (or a test double). */
import { ApiError } from "@/shared/types";
import { NOT_SET_UP, whisperCpp } from "./whisperCpp";
import type { TranscriberAdapter } from "./types";

export type { TranscribeLanguage, TranscriberAdapter, TimedText } from "./types";

let current: TranscriberAdapter = whisperCpp;
export const registerTranscriber = (a: TranscriberAdapter): void => void (current = a);
export const resetTranscriber = (): void => void (current = whisperCpp);

/** The engine, or 503 TRANSCRIPTION_NOT_SET_UP when none is configured. Never invents text. */
export function transcriber(): TranscriberAdapter {
  if (!current.isConfigured()) throw new ApiError(NOT_SET_UP, 503, "TRANSCRIPTION_NOT_SET_UP");
  return current;
}
export const transcriptionConfigured = (): boolean => current.isConfigured();
