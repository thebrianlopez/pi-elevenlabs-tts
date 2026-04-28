# AGENTS.md

Guidance for coding agents working in this repository.

## Project

This is a Pi package that provides an ElevenLabs text-to-speech extension for Pi.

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
