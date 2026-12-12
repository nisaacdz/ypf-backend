/** What the video tools can do on this server right now, so a screen can explain before someone clicks. */
import { videoConfig } from "./config";
import { ffmpegAvailable } from "./exec";
import { transcriptionConfigured } from "./transcribe";
import { whisperCpp } from "./transcribe/whisperCpp";

export async function videoToolStatus() {
  const ffmpeg = await ffmpegAvailable();
  const speech = transcriptionConfigured();
  return {
    ffmpeg,
    silenceTrim: ffmpeg,
    highlights: ffmpeg,
    render: ffmpeg,
    transcription: { configured: speech, engine: whisperCpp.name, english: speech && whisperCpp.supports("en").ok, twi: speech && whisperCpp.supports("tw").ok },
    limits: { renderMaxSeconds: videoConfig.renderMaxS(), transcribeMaxSeconds: videoConfig.transcribeMaxS(), analyseMaxSeconds: videoConfig.analyseMaxS() },
  };
}
