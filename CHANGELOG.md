# Changelog

## Unreleased

## 0.1.2 - 2026-04-28

- Stop active playback and in-flight synthesis when a user submits a new message.
- Added macOS audio-active detection using `pmset -g assertions` before synthesis.
- TTS now skips playback by default when macOS reports active output audio or WebRTC audio activity.
- The Pi status line now indicates when TTS is blocked by active system audio, polling every 30 seconds by default and refreshing on startup, `/speak on`, and before ElevenLabs synthesis.
- Added `ELEVENLABS_SKIP_WHEN_AUDIO_ACTIVE` and `/speak skip-when-audio on|off` to control the behavior.
