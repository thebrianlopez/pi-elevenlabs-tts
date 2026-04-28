import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@mariozechner/pi-coding-agent";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";

const EXTENSION_ID = "elevenlabs-tts";
const DEFAULT_VOICE_ID = "JBFqnCBsd6RMkjVDRZzb";
const DEFAULT_MODEL_ID = "eleven_turbo_v2_5";
const DEFAULT_OUTPUT_FORMAT = "mp3_44100_128";
const DEFAULT_API_BASE = "https://api.elevenlabs.io";
const DEFAULT_MAX_CHARS = 4000;

type AssistantMessage = {
	role: "assistant";
	content?: Array<{ type: string; text?: string; thinking?: string; id?: string; name?: string; arguments?: Record<string, unknown> }>;
	stopReason?: string;
};

type SpeakState = {
	enabled: boolean;
	voiceId: string;
	modelId: string;
	outputFormat: string;
	apiBase: string;
	maxChars: number;
	stripCodeBlocks: boolean;
	lastText: string;
	player?: ChildProcess;
	lastTempDir?: string;
};

function envFlag(name: string, defaultValue: boolean): boolean {
	const value = process.env[name];
	if (value === undefined) return defaultValue;
	return !["0", "false", "off", "no"].includes(value.toLowerCase());
}

function envInt(name: string, defaultValue: number): number {
	const value = process.env[name];
	if (!value) return defaultValue;
	const parsed = Number.parseInt(value, 10);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : defaultValue;
}

async function commandExists(command: string): Promise<boolean> {
	const paths = (process.env.PATH ?? "").split(path.delimiter);
	for (const dir of paths) {
		try {
			await access(path.join(dir, command), fsConstants.X_OK);
			return true;
		} catch {
			// Try next PATH entry.
		}
	}
	return false;
}

async function readApiKey(): Promise<string | undefined> {
	if (process.env.ELEVENLABS_API_KEY) return process.env.ELEVENLABS_API_KEY;

	try {
		const key = await readFile(path.join(homedir(), ".elevenlabs", "api_key"), "utf8");
		return key.trim() || undefined;
	} catch {
		return undefined;
	}
}

function hasToolCall(message: AssistantMessage): boolean {
	return message.stopReason === "toolUse" || (message.content ?? []).some((part) => part.type === "toolCall");
}

function extractAssistantText(message: AssistantMessage | undefined): string {
	if (!message?.content || hasToolCall(message)) return "";
	return message.content
		.filter((part) => part.type === "text" && typeof part.text === "string")
		.map((part) => part.text)
		.join("\n")
		.trim();
}

function latestAssistantText(messages: unknown[]): string {
	const assistants = messages.filter(
		(message): message is AssistantMessage =>
			typeof message === "object" && message !== null && (message as { role?: string }).role === "assistant",
	);

	for (let index = assistants.length - 1; index >= 0; index--) {
		const text = extractAssistantText(assistants[index]);
		if (text) return text;
	}

	return "";
}

function textForSpeech(text: string, state: SpeakState): string {
	let result = text
		.replace(/\u001b\[[0-9;]*m/g, "")
		.replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1")
		.replace(/^#{1,6}\s+/gm, "")
		.replace(/^>\s?/gm, "")
		.trim();

	if (state.stripCodeBlocks) {
		result = result.replace(/```[\s\S]*?```/g, "\n[code block omitted]\n");
	}

	result = result.replace(/\n{3,}/g, "\n\n");

	if (result.length > state.maxChars) {
		result = `${result.slice(0, state.maxChars)}\n\n[response truncated for text to speech]`;
	}

	return result.trim();
}

function playerCommand(): string[] {
	const configured = process.env.ELEVENLABS_PLAYER?.trim();
	if (configured) return configured.match(/(?:[^\s"]+|"[^"]*")+/g)?.map((part) => part.replace(/^"|"$/g, "")) ?? [configured];
	return process.platform === "darwin" ? ["afplay"] : ["mpv", "--really-quiet"];
}

async function ensurePlayer(): Promise<string[] | undefined> {
	const configured = playerCommand();
	if (await commandExists(configured[0]!)) return configured;

	if (process.platform !== "darwin") {
		for (const fallback of [["mpv", "--really-quiet"], ["ffplay", "-nodisp", "-autoexit", "-loglevel", "quiet"]]) {
			if (await commandExists(fallback[0]!)) return fallback;
		}
	}

	return undefined;
}

async function stopPlayback(state: SpeakState): Promise<void> {
	if (state.player && !state.player.killed) {
		state.player.kill();
	}
	state.player = undefined;

	if (state.lastTempDir) {
		await rm(state.lastTempDir, { recursive: true, force: true }).catch(() => undefined);
		state.lastTempDir = undefined;
	}
}

async function synthesize(text: string, state: SpeakState, signal?: AbortSignal): Promise<Buffer> {
	const apiKey = await readApiKey();
	if (!apiKey) {
		throw new Error("ELEVENLABS_API_KEY is not set and ~/.elevenlabs/api_key was not found. Run `elevenlabs auth login`.");
	}

	const url = new URL(`/v1/text-to-speech/${state.voiceId}`, state.apiBase);
	url.searchParams.set("output_format", state.outputFormat);

	const response = await fetch(url, {
		method: "POST",
		signal,
		headers: {
			"xi-api-key": apiKey,
			"content-type": "application/json",
			accept: "audio/mpeg",
		},
		body: JSON.stringify({
			text,
			model_id: state.modelId,
		}),
	});

	const bytes = Buffer.from(await response.arrayBuffer());
	if (!response.ok) {
		throw new Error(`ElevenLabs HTTP ${response.status}: ${bytes.toString("utf8").slice(0, 1000)}`);
	}

	return bytes;
}

async function speak(text: string, state: SpeakState, signal?: AbortSignal): Promise<string> {
	const speechText = textForSpeech(text, state);
	if (!speechText) return "No speakable text found.";

	const player = await ensurePlayer();
	if (!player) {
		throw new Error("No audio player found. On macOS, afplay should exist. Otherwise install mpv or set ELEVENLABS_PLAYER.");
	}

	await stopPlayback(state);

	const audio = await synthesize(speechText, state, signal);
	const dir = await mkdtemp(path.join(tmpdir(), "pi-elevenlabs-tts-"));
	const file = path.join(dir, "speech.mp3");
	await writeFile(file, audio);

	state.lastTempDir = dir;
	state.player = spawn(player[0]!, [...player.slice(1), file], { stdio: "ignore" });
	state.player.once("exit", () => {
		rm(dir, { recursive: true, force: true }).catch(() => undefined);
		if (state.lastTempDir === dir) state.lastTempDir = undefined;
	});

	state.player.once("error", () => {
		rm(dir, { recursive: true, force: true }).catch(() => undefined);
		if (state.lastTempDir === dir) state.lastTempDir = undefined;
	});

	return `Speaking ${speechText.length} characters with ${state.voiceId}.`;
}

function updateStatus(state: SpeakState, ctx: ExtensionContext | ExtensionCommandContext) {
	const theme = ctx.ui.theme;
	const icon = state.enabled ? "🔊" : "🔇";
	const text = `${icon} 11Labs ${state.enabled ? "on" : "off"}`;
	ctx.ui.setStatus(EXTENSION_ID, theme.fg(state.enabled ? "success" : "dim", text));
}

function createInitialState(): SpeakState {
	return {
		enabled: envFlag("ELEVENLABS_TTS_ENABLED", true),
		voiceId: process.env.ELEVENLABS_VOICE_ID ?? DEFAULT_VOICE_ID,
		modelId: process.env.ELEVENLABS_MODEL_ID ?? DEFAULT_MODEL_ID,
		outputFormat: process.env.ELEVENLABS_OUTPUT_FORMAT ?? DEFAULT_OUTPUT_FORMAT,
		apiBase: process.env.ELEVENLABS_API_BASE ?? DEFAULT_API_BASE,
		maxChars: envInt("ELEVENLABS_MAX_CHARS", DEFAULT_MAX_CHARS),
		stripCodeBlocks: envFlag("ELEVENLABS_STRIP_CODE_BLOCKS", true),
		lastText: "",
	};
}

export default function (pi: ExtensionAPI) {
	const state = createInitialState();

	pi.on("session_start", async (_event, ctx) => {
		if (ctx.hasUI) updateStatus(state, ctx);
	});

	pi.on("agent_end", async (event, ctx) => {
		state.lastText = latestAssistantText(event.messages as unknown[]);
		if (!state.enabled || !state.lastText) return;

		// Capture ctx properties before awaiting. Pi invalidates extension contexts during
		// shutdown/reload, and print-mode sessions can shut down immediately after agent_end.
		const signal = ctx.signal;
		const notify = ctx.hasUI ? ctx.ui.notify.bind(ctx.ui) : undefined;

		try {
			await speak(state.lastText, state, signal);
		} catch (error) {
			notify?.(`ElevenLabs TTS failed: ${error instanceof Error ? error.message : String(error)}`, "error");
		}
	});

	pi.on("session_shutdown", async () => {
		await stopPlayback(state);
	});

	pi.registerCommand("speak", {
		description: "Control ElevenLabs TTS read-aloud: /speak on|off|last|stop|status|voice <id>|model <id>",
		handler: async (args, ctx) => {
			const [command, ...rest] = args.trim().split(/\s+/).filter(Boolean);
			const value = rest.join(" ");

			try {
				switch (command ?? "status") {
					case "on":
						state.enabled = true;
						break;
					case "off":
						state.enabled = false;
						await stopPlayback(state);
						break;
					case "stop":
						await stopPlayback(state);
						break;
					case "last":
						if (!state.lastText) throw new Error("No previous assistant text to speak.");
						await speak(state.lastText, state, ctx.signal);
						break;
					case "voice":
						if (!value) throw new Error("Usage: /speak voice <voice-id>");
						state.voiceId = value;
						break;
					case "model":
						if (!value) throw new Error("Usage: /speak model <model-id>");
						state.modelId = value;
						break;
					case "status":
						break;
					default:
						throw new Error("Usage: /speak on|off|last|stop|status|voice <id>|model <id>");
				}

				updateStatus(state, ctx);
				ctx.ui.notify(
					`ElevenLabs TTS ${state.enabled ? "on" : "off"}; voice=${state.voiceId}; model=${state.modelId}`,
					"info",
				);
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
			}
		},
	});
}
