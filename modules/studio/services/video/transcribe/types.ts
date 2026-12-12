/** What a speech-to-text engine looks like to the rest of Studio. Add an engine by implementing this and registering it. */
export type TranscribeLanguage = "en" | "tw";
export interface TimedText { start: number; end: number; text: string }

export interface TranscribeInput {
  /** 16 kHz mono WAV of the timeline. */
  wavPath: string;
  language: TranscribeLanguage;
  /** A private folder the engine may write to. */
  workDir: string;
  durationS: number;
}
export interface TranscribeOutput {
  segments: TimedText[];
  words: TimedText[];
  /** The model that did it, for the record. */
  model: string;
}

export type LanguageSupport = { ok: true; reviewNeeded: boolean } | { ok: false; reason: string };

export interface TranscriberAdapter {
  /** Short name stored with each transcript. */
  name: string;
  /** Whether the engine is set up at all (binary and model named). */
  isConfigured(): boolean;
  supports(language: TranscribeLanguage): LanguageSupport;
  transcribe(input: TranscribeInput): Promise<TranscribeOutput>;
}
