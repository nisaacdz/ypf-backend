# YPF Studio (backend module)

Design docs live in `studio-management/`. This file covers running the video pipeline locally and in production.

## Video pipeline (free, local tools only)

What runs where:

| Feature | Endpoint | Tool | Needs |
|---|---|---|---|
| Remove silences | `POST /api/v1/studio/videos/:id/silence` | FFmpeg `silencedetect` | FFmpeg |
| Highlight reel | `POST /api/v1/studio/videos/:id/highlights` | FFmpeg `astats` + transcript density | FFmpeg |
| Subtitles from speech | `POST /api/v1/studio/videos/:id/transcribe` | whisper.cpp | FFmpeg, whisper.cpp, a model |
| Server render (MP4) | `POST /api/v1/studio/videos/:id/render` | FFmpeg, sharp | FFmpeg, the worker process |

Silence and highlights are advisory: they return a proposal (the edit document's new clips, subtitles, overlays) and change nothing. The editor saves the proposal when the person clicks the button.
Without whisper.cpp set up, `transcribe` answers `503 TRANSCRIPTION_NOT_SET_UP` and never makes up text. The browser export in the video editor keeps working in every case.

### Install FFmpeg

- macOS: `brew install ffmpeg`
- Debian / Ubuntu (and the worker container): `apt-get install -y ffmpeg fonts-dejavu fonts-noto-core` (fonts matter: subtitles and text layers are drawn with the server's fonts, including the extra letters Twi uses, such as Ɛ and ɔ)
- Set `FFMPEG_PATH` if it isn't on the PATH (default `ffmpeg`; `ffprobe` is looked for next to it, or set `FFPROBE_PATH`).

### Install whisper.cpp (speech to text, English)

Nothing here is installed by the app. On the machine that runs the API:

```bash
brew install whisper-cpp                      # macOS; installs the `whisper-cli` command
# Linux: build from https://github.com/ggml-org/whisper.cpp  (cmake -B build && cmake --build build -j --config Release)
mkdir -p ~/whisper-models
curl -L -o ~/whisper-models/ggml-base.en.bin \
  https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.en.bin        # about 150 MB; "small.en" (about 480 MB) is more accurate with accents
```

Then set, for the API **and** the worker:

```
WHISPER_BIN=whisper-cli
WHISPER_MODEL=/home/you/whisper-models/ggml-base.en.bin
```

Optional: `WHISPER_THREADS` (default 4), `WHISPER_TIMEOUT_MS` (15 min), `STUDIO_TRANSCRIBE_MAX_SECONDS` (900).

**Twi.** Whisper has no Twi. English works with the model above. Twi is only offered when `WHISPER_MODEL_TW` names a ggml model fine-tuned for Twi (and `WHISPER_LANG_TW` the language flag it expects, default `auto`); every Twi transcript is then marked "review needed". Without it the endpoint answers `422 LANGUAGE_NOT_SUPPORTED` with that explanation.

### Server render settings

| Variable | Default | Meaning |
|---|---|---|
| `STUDIO_RENDER_MAX_SECONDS` | 600 | longest video a render accepts |
| `STUDIO_RENDER_MAX_MB` | 140 | largest output (library files stop at 150 MB) |
| `STUDIO_RENDER_TIMEOUT_MS` | 1800000 | a render that runs longer is stopped |
| `STUDIO_RENDER_THREADS` | 2 | FFmpeg threads per render |
| `STUDIO_RENDER_PER_USER` | 3 | renders one person may have waiting at once |
| `STUDIO_MUSIC_DIR` | unset | folder holding the app's `public/media/music/*.mp3`; tracks pointing at `/media/music/...` are left out (with a note) when unset |
| `STUDIO_LOGO_PATH` | unset | PNG of the YPF logo for logo layers and the intro/end cards; unset = text-only cards and logo layers skipped (with a note) |
| `STUDIO_FONT_BODY` / `STUDIO_FONT_DISPLAY` | `sans` / `serif` | font families (as fontconfig knows them) for text layers and subtitles |

Renders run in the pg-boss worker (`registerStudioVideoJobs`, one render at a time per worker process), in a private temp folder that is deleted afterwards. One render of a video at a time. FFmpeg is only ever started with an argument list (no shell); text from the edit document is drawn to PNG pictures first and never placed in an FFmpeg filter.

### What the server render does and doesn't match from the browser export

Same: clips (cut, speed, reverse, freeze frame, volume, mute), fit with zoom and pan, flip, filters and adjustments, Ken Burns on photos, fade and slide transitions, text / shapes / photos / stickers / logo layers (position, size, rotation, opacity, text style, rounded corners, borders, fade in/out), burnt-in subtitles in the five styles (karaoke highlights word by word, evenly spread across the line), intro and end cards, music / voice-over / sound-effect tracks with fades and ducking, 9:16 / 1:1 / 16:9 output (centre crop, with the editor's zoom and pan), H.264 + AAC MP4.

Approximated or left out (the render's `notes` tell the person each time it applies): dissolve, zoom, blur and wipe transitions are a fade; layer keyframe motion, loop effects and in/out animations other than fade show still; picture masks other than circles are rounded boxes; video overlays are left out; "AI clean-up" uses plain FFmpeg `deshake`, `hqdn3d` and `afftdn` filters (not AI); AI voices are mixed in only when a recording of the voice exists (the server doesn't make voices); subject-tracking reframe isn't done (reframes are a centre crop); the lower-third name caption isn't drawn (the browser export doesn't draw it either).
