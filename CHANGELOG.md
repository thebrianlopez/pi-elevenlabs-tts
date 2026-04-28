# Changelog

## Unreleased

- Added macOS audio-active detection using `pmset -g assertions` before synthesis.
- TTS now skips playback by default when macOS reports active output audio or WebRTC audio activity.
- Added `ELEVENLABS_SKIP_WHEN_AUDIO_ACTIVE` and `/speak skip-when-audio on|off` to control the behavior.
