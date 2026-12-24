# Changelog

## Unreleased

## 0.1.3 - 2026-12-24

- Added `VOICE:` line override: when a response ends with a `VOICE:` line, only that line is spoken, so screen formatting (tables, code, file names) stays out of speech.
- Truncation no longer appends a spoken "[response truncated for text to speech]" marker; long text now cuts at a word boundary.

## 0.1.2 - 2026-04-28

- Stop active playback and in-flight synthesis when a user submits a new message.
- Added macOS audio-active detection using `pmset -g assertions` before synthesis.
- TTS now skips playback by default when macOS reports active output audio or WebRTC audio activity.
- The Pi status line now indicates when TTS is blocked by active system audio, polling every 30 seconds by default and refreshing on startup, `/speak on`, and before ElevenLabs synthesis.
- Added `ELEVENLABS_SKIP_WHEN_AUDIO_ACTIVE` and `/speak skip-when-audio on|off` to control the behavior.
