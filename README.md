# pi-elevenlabs-tts

Pi extension that reads assistant text responses aloud with ElevenLabs text-to-speech. Tool calls and tool results are ignored.

## Requirements

- Pi (`@mariozechner/pi-coding-agent`)
- ElevenLabs API key
- An audio player:
  - macOS: built-in `afplay`
  - Linux/other: `mpv` or `ffplay`, or set `ELEVENLABS_PLAYER`

## Setup

Install and authenticate the ElevenLabs CLI:

```bash
npm install -g @elevenlabs/cli
elevenlabs auth login
```

The extension reads the API key from either:

1. `ELEVENLABS_API_KEY`, or
2. `~/.elevenlabs/api_key` created by `elevenlabs auth login`

## Try locally

From this package directory:

```bash
pi -e ./extensions/elevenlabs-tts/index.ts
```

Or install as a local Pi package:

```bash
pi install /Users/ajsharp/code/pi-elevenlabs-tts
```

Then restart Pi or run `/reload`.

## Commands

Inside Pi:

```text
/speak status
/speak on
/speak off
/speak stop
/speak last
/speak voice <voice-id>
/speak model <model-id>
```

## Configuration

Environment variables:

| Variable | Default | Description |
| --- | --- | --- |
| `ELEVENLABS_API_KEY` | read from `~/.elevenlabs/api_key` | ElevenLabs API key |
| `ELEVENLABS_TTS_ENABLED` | `true` | Auto-read responses aloud |
| `ELEVENLABS_VOICE_ID` | `JBFqnCBsd6RMkjVDRZzb` | Voice ID |
| `ELEVENLABS_MODEL_ID` | `eleven_turbo_v2_5` | TTS model |
| `ELEVENLABS_OUTPUT_FORMAT` | `mp3_44100_128` | ElevenLabs output format |
| `ELEVENLABS_API_BASE` | `https://api.elevenlabs.io` | API base URL |
| `ELEVENLABS_MAX_CHARS` | `4000` | Max characters spoken per response |
| `ELEVENLABS_STRIP_CODE_BLOCKS` | `true` | Replace fenced code blocks with a short marker |
| `ELEVENLABS_PLAYER` | `afplay` on macOS, `mpv --really-quiet` elsewhere | Audio player command |

Example:

```bash
export ELEVENLABS_VOICE_ID="JBFqnCBsd6RMkjVDRZzb"
export ELEVENLABS_MODEL_ID="eleven_turbo_v2_5"
pi -e ./extensions/elevenlabs-tts/index.ts
```
