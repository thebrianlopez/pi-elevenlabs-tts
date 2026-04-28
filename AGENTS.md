# AGENTS.md

Guidance for coding agents working in this repository.

## Project

This is a Pi package that provides an ElevenLabs text-to-speech extension for Pi.
The extension entrypoint is `extensions/elevenlabs-tts/index.ts`, and `package.json` exposes it via the `pi.extensions` package metadata.

## Pi extension context

Useful Pi lifecycle details for this extension, to avoid re-reading the Pi docs for common work:

- Extensions export a default factory function receiving `ExtensionAPI` from `@mariozechner/pi-coding-agent`.
- `pi.on("session_start", ...)` runs when a session starts/reloads; this package restores persisted `/speak` config there and updates footer status when UI is available.
- `pi.on("input", ...)` fires after extension commands are checked, but before skill/template expansion and agent startup. Use it for behavior tied to a user-submitted message. Return `{ action: "continue" }` to let Pi proceed normally.
- `pi.on("agent_end", ...)` fires once per user prompt after the agent finishes. This package extracts the latest assistant text there and starts ElevenLabs playback.
- `pi.on("session_shutdown", ...)` is the cleanup hook; stop any child audio player and remove temp audio dirs there.
- `pi.registerCommand("speak", ...)` defines the `/speak` command family. Extension commands are handled before the `input` event, so command-specific stop behavior must be implemented in the command handler if needed.
- macOS audio-active detection uses `pmset -g assertions` before synthesis and skips TTS when it sees active output audio or WebRTC audio assertions. This is permission-free but heuristic-based.
- Persist session-scoped extension state with `pi.appendEntry(customType, data)` and restore it by scanning `ctx.sessionManager.getBranch()` for `custom` entries with `customType === EXTENSION_ID`.
- `ctx.hasUI` should be checked before UI-only status/notification work outside command handlers or other guaranteed-UI contexts.

Primary Pi docs, if deeper API details are needed: `/Users/ajsharp/.nvm/versions/node/v24.13.0/lib/node_modules/@mariozechner/pi-coding-agent/docs/extensions.md`.

## Development

- Run `npm run check` before committing TypeScript changes.
- Keep package metadata in `package.json` aligned with npm/GitHub releases.
- Do not commit generated tarballs from `npm pack`.

## Commits

- Commit messages should include an agent prefix, for example `[agent:<coding-model-id>]`.
- Every agent-authored commit must include a `Co-authored-by:` trailer for the actual coding model that made the change.
- Do **not** use `pi-agent` as the co-author identity unless Pi itself authored the commit. Prefer the coding model identity, for example:

  ```text
  Co-authored-by: OpenAI Codex <codex@openai.com>
  ```
