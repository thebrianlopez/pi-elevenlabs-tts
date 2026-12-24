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
const DEFAULT_AUDIO_ACTIVE_CHECK_TIMEOUT_MS = 1000;
const DEFAULT_AUDIO_ACTIVE_STATUS_INTERVAL_MS = 30000;
const MAC_AUDIO_ACTIVE_PATTERN = /NoIdleSleepAssertion named: "(?:Playing audio|WebRTC has active PeerConnections)"|Resources:\s+audio-out\b/i;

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
	skipWhenAudioActive: boolean;
	stability?: number;
	similarityBoost?: number;
	style?: number;
	speed?: number;
	useSpeakerBoost?: boolean;
	lastText: string;
	audioActive: boolean;
	player?: ChildProcess;
	lastTempDir?: string;
	speechController?: AbortController;
	statusInterval?: ReturnType<typeof setInterval>;
};

type PersistedConfig = Partial<Pick<SpeakState,
	| "enabled"
	| "voiceId"
	| "modelId"
	| "outputFormat"
	| "apiBase"
	| "maxChars"
	| "stripCodeBlocks"
	| "skipWhenAudioActive"
	| "stability"
	| "similarityBoost"
	| "style"
	| "speed"
	| "useSpeakerBoost"
>>;

type StatusRenderer = () => void;
type AudioActiveUpdater = (active: boolean) => void;

function envFlag(name: string, defaultValue: boolean): boolean {
	const value = process.env[name];
	if (value === undefined) return defaultValue;
	return !["0", "false", "off", "no"].includes(value.toLowerCase());
}

function envOptionalFlag(name: string): boolean | undefined {
	const value = process.env[name];
	if (value === undefined) return undefined;
	return !["0", "false", "off", "no"].includes(value.toLowerCase());
}

function envFloat(name: string): number | undefined {
	const value = process.env[name];
	if (!value) return undefined;
	const parsed = Number.parseFloat(value);
	return Number.isFinite(parsed) ? parsed : undefined;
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

function stripUrlSchemes(text: string): string {
	return text.replace(/\bhttps?:\/\/([^\s<>"')\]]+)/gi, (_match, url: string) => {
		const trailingPunctuation = url.match(/[.,!?;:]+$/)?.[0] ?? "";
		const strippedUrl = trailingPunctuation ? url.slice(0, -trailingPunctuation.length) : url;
		return `${strippedUrl}${trailingPunctuation}`;
	});
}

// A response may end with a dedicated spoken line, "VOICE: ...". When one is
// present, only that line is spoken; the rest of the response is screen text.
const VOICE_LINE_PATTERN = /^[\t ]*[*_`#>\t ]*voice\b[^:\n]*:[\t ]*(.+?)[\t ]*$/gim;

export function extractVoiceLine(text: string): string | undefined {
	let last: string | undefined;
	for (const match of text.matchAll(VOICE_LINE_PATTERN)) {
		last = match[1];
	}
	if (last === undefined) return undefined;
	const cleaned = last.replace(/^[*_`#>\s]+/, "").replace(/[*_`]+$/, "").trim();
	return cleaned.length > 0 ? cleaned : undefined;
}

export function textForSpeech(text: string, state: SpeakState): string {
	const voiceLine = extractVoiceLine(text);
	let result = stripUrlSchemes(voiceLine ?? text)
		.replace(/\u001b\[[0-9;]*m/g, "")
		.replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1")
		.replace(/^#{1,6}\s+/gm, "")
		.replace(/^>\s?/gm, "")
		.trim();

	if (state.stripCodeBlocks) {
		result = result.replace(/```[\s\S]*?```/g, "\n");
	}

	result = result.replace(/\n{3,}/g, "\n\n");

	if (result.length > state.maxChars) {
		const cut = result.slice(0, state.maxChars);
		const boundary = cut.lastIndexOf(" ");
		result = `${(boundary > 0 ? cut.slice(0, boundary) : cut).trim()}...`;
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

async function isMacAudioActive(): Promise<boolean> {
	if (process.platform !== "darwin") return false;

	return new Promise((resolve) => {
		let output = "";
		let settled = false;
		const child = spawn("pmset", ["-g", "assertions"], { stdio: ["ignore", "pipe", "ignore"] });
		const finish = (active: boolean) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve(active);
		};
		const timer = setTimeout(() => {
			child.kill();
			finish(false);
		}, DEFAULT_AUDIO_ACTIVE_CHECK_TIMEOUT_MS);

		child.stdout?.on("data", (chunk: Buffer) => {
			output += chunk.toString("utf8");
			if (MAC_AUDIO_ACTIVE_PATTERN.test(output)) {
				child.kill();
				finish(true);
			}
		});
		child.once("error", () => finish(false));
		child.once("exit", () => finish(MAC_AUDIO_ACTIVE_PATTERN.test(output)));
	});
}

async function stopPlayback(state: SpeakState): Promise<void> {
	state.speechController?.abort();
	state.speechController = undefined;

	if (state.player && !state.player.killed) {
		state.player.kill();
	}
	state.player = undefined;

	if (state.lastTempDir) {
		await rm(state.lastTempDir, { recursive: true, force: true }).catch(() => undefined);
		state.lastTempDir = undefined;
	}
}

async function elevenLabsRequest(pathname: string, state: SpeakState, options: RequestInit = {}): Promise<Response> {
	const apiKey = await readApiKey();
	if (!apiKey) {
		throw new Error("ELEVENLABS_API_KEY is not set and ~/.elevenlabs/api_key was not found. Run `elevenlabs auth login`.");
	}

	const url = new URL(pathname, state.apiBase);
	return fetch(url, {
		...options,
		headers: {
			"xi-api-key": apiKey,
			...(options.headers ?? {}),
		},
	});
}

function voiceSettings(state: SpeakState): Record<string, number | boolean> | undefined {
	const settings: Record<string, number | boolean> = {};
	if (state.stability !== undefined) settings.stability = state.stability;
	if (state.similarityBoost !== undefined) settings.similarity_boost = state.similarityBoost;
	if (state.style !== undefined) settings.style = state.style;
	if (state.speed !== undefined) settings.speed = state.speed;
	if (state.useSpeakerBoost !== undefined) settings.use_speaker_boost = state.useSpeakerBoost;
	return Object.keys(settings).length > 0 ? settings : undefined;
}

async function synthesize(text: string, state: SpeakState, signal?: AbortSignal): Promise<Buffer> {
	const pathname = `/v1/text-to-speech/${state.voiceId}?output_format=${encodeURIComponent(state.outputFormat)}`;
	const body: Record<string, unknown> = {
		text,
		model_id: state.modelId,
	};
	const settings = voiceSettings(state);
	if (settings) body.voice_settings = settings;

	const response = await elevenLabsRequest(pathname, state, {
		method: "POST",
		signal,
		headers: {
			"content-type": "application/json",
			accept: "audio/mpeg",
		},
		body: JSON.stringify(body),
	});

	const bytes = Buffer.from(await response.arrayBuffer());
	if (!response.ok) {
		throw new Error(`ElevenLabs HTTP ${response.status}: ${bytes.toString("utf8").slice(0, 1000)}`);
	}

	return bytes;
}

async function speak(text: string, state: SpeakState, signal?: AbortSignal, updateAudioActive?: AudioActiveUpdater): Promise<string> {
	const speechText = textForSpeech(text, state);
	if (!speechText) return "No speakable text found.";

	const player = await ensurePlayer();
	if (!player) {
		throw new Error("No audio player found. On macOS, afplay should exist. Otherwise install mpv or set ELEVENLABS_PLAYER.");
	}

	await stopPlayback(state);

	if (state.skipWhenAudioActive) {
		const audioActive = await isMacAudioActive();
		updateAudioActive?.(audioActive);
		if (audioActive) return "Skipped TTS because system audio is active.";
	} else {
		updateAudioActive?.(false);
	}

	const controller = new AbortController();
	state.speechController = controller;
	const speechSignal = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
	let dir: string | undefined;

	try {
		const audio = await synthesize(speechText, state, speechSignal);
		if (speechSignal.aborted) return "Speech cancelled.";

		dir = await mkdtemp(path.join(tmpdir(), "pi-elevenlabs-tts-"));
		if (speechSignal.aborted) return "Speech cancelled.";

		const file = path.join(dir, "speech.mp3");
		await writeFile(file, audio);
		if (speechSignal.aborted) return "Speech cancelled.";

		state.lastTempDir = dir;
		const spawnedPlayer = spawn(player[0]!, [...player.slice(1), file], { stdio: "ignore" });
		state.player = spawnedPlayer;

		const cleanup = () => {
			rm(dir!, { recursive: true, force: true }).catch(() => undefined);
			if (state.lastTempDir === dir) state.lastTempDir = undefined;
			if (state.player === spawnedPlayer) state.player = undefined;
			if (state.speechController === controller) state.speechController = undefined;
		};

		spawnedPlayer.once("exit", cleanup);
		spawnedPlayer.once("error", cleanup);

		return `Speaking ${speechText.length} characters with ${state.voiceId}.`;
	} catch (error) {
		if (speechSignal.aborted) return "Speech cancelled.";
		throw error;
	} finally {
		if (state.speechController === controller && !state.player) state.speechController = undefined;
		if (speechSignal.aborted && dir) {
			await rm(dir, { recursive: true, force: true }).catch(() => undefined);
			if (state.lastTempDir === dir) state.lastTempDir = undefined;
		}
	}
}

function createStatusRenderer(state: SpeakState, ctx: ExtensionContext | ExtensionCommandContext): StatusRenderer {
	const theme = ctx.ui.theme;
	const setStatus = ctx.ui.setStatus.bind(ctx.ui);
	return () => {
		const audioBlocked = state.enabled && state.skipWhenAudioActive && state.audioActive;
		const icon = audioBlocked ? "🔕" : state.enabled ? "🔊" : "🔇";
		const text = audioBlocked ? `${icon} 11Labs audio` : `${icon} 11Labs ${state.enabled ? "on" : "off"}`;
		const color = audioBlocked ? "warning" : state.enabled ? "success" : "dim";
		setStatus(EXTENSION_ID, theme.fg(color, text));
	};
}

function updateStatus(state: SpeakState, ctx: ExtensionContext | ExtensionCommandContext) {
	createStatusRenderer(state, ctx)();
}

function updateAudioActiveState(state: SpeakState, audioActive: boolean, renderStatus?: StatusRenderer) {
	if (state.audioActive !== audioActive) {
		state.audioActive = audioActive;
		renderStatus?.();
	}
}

async function refreshAudioActiveStatus(state: SpeakState, ctx: ExtensionContext | ExtensionCommandContext): Promise<void> {
	const audioActive = state.enabled && state.skipWhenAudioActive && await isMacAudioActive();
	updateAudioActiveState(state, audioActive, createStatusRenderer(state, ctx));
}

function startStatusMonitor(state: SpeakState, ctx: ExtensionContext) {
	if (state.statusInterval) clearInterval(state.statusInterval);
	state.statusInterval = undefined;
	if (!ctx.hasUI) return;

	updateStatus(state, ctx);
	void refreshAudioActiveStatus(state, ctx);
	if (process.platform !== "darwin") return;

	state.statusInterval = setInterval(() => {
		void refreshAudioActiveStatus(state, ctx);
	}, envInt("ELEVENLABS_AUDIO_ACTIVE_STATUS_INTERVAL_MS", DEFAULT_AUDIO_ACTIVE_STATUS_INTERVAL_MS));
}

function stopStatusMonitor(state: SpeakState) {
	if (state.statusInterval) clearInterval(state.statusInterval);
	state.statusInterval = undefined;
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
		skipWhenAudioActive: envFlag("ELEVENLABS_SKIP_WHEN_AUDIO_ACTIVE", true),
		stability: envFloat("ELEVENLABS_STABILITY"),
		similarityBoost: envFloat("ELEVENLABS_SIMILARITY_BOOST"),
		style: envFloat("ELEVENLABS_STYLE"),
		speed: envFloat("ELEVENLABS_SPEED"),
		useSpeakerBoost: envOptionalFlag("ELEVENLABS_USE_SPEAKER_BOOST"),
		lastText: "",
		audioActive: false,
	};
}

function persistedConfig(state: SpeakState): PersistedConfig {
	return {
		enabled: state.enabled,
		voiceId: state.voiceId,
		modelId: state.modelId,
		outputFormat: state.outputFormat,
		apiBase: state.apiBase,
		maxChars: state.maxChars,
		stripCodeBlocks: state.stripCodeBlocks,
		skipWhenAudioActive: state.skipWhenAudioActive,
		stability: state.stability,
		similarityBoost: state.similarityBoost,
		style: state.style,
		speed: state.speed,
		useSpeakerBoost: state.useSpeakerBoost,
	};
}

function applyPersistedConfig(state: SpeakState, config: PersistedConfig) {
	if (typeof config.enabled === "boolean") state.enabled = config.enabled;
	if (typeof config.voiceId === "string") state.voiceId = config.voiceId;
	if (typeof config.modelId === "string") state.modelId = config.modelId;
	if (typeof config.outputFormat === "string") state.outputFormat = config.outputFormat;
	if (typeof config.apiBase === "string") state.apiBase = config.apiBase;
	if (typeof config.maxChars === "number") state.maxChars = config.maxChars;
	if (typeof config.stripCodeBlocks === "boolean") state.stripCodeBlocks = config.stripCodeBlocks;
	if (typeof config.skipWhenAudioActive === "boolean") state.skipWhenAudioActive = config.skipWhenAudioActive;
	if (typeof config.stability === "number") state.stability = config.stability;
	if (typeof config.similarityBoost === "number") state.similarityBoost = config.similarityBoost;
	if (typeof config.style === "number") state.style = config.style;
	if (typeof config.speed === "number") state.speed = config.speed;
	if (typeof config.useSpeakerBoost === "boolean") state.useSpeakerBoost = config.useSpeakerBoost;
}

function restorePersistedConfig(state: SpeakState, ctx: ExtensionContext) {
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type === "custom" && entry.customType === EXTENSION_ID && typeof entry.data === "object" && entry.data !== null) {
			applyPersistedConfig(state, entry.data as PersistedConfig);
		}
	}
}

function parseBoolean(value: string, name: string): boolean {
	const normalized = value.toLowerCase();
	if (["1", "true", "on", "yes"].includes(normalized)) return true;
	if (["0", "false", "off", "no"].includes(normalized)) return false;
	throw new Error(`Usage: /speak ${name} on|off`);
}

function parseNumber(value: string, name: string, min: number, max: number): number {
	const parsed = Number.parseFloat(value);
	if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
		throw new Error(`Usage: /speak ${name} <${min}-${max}>`);
	}
	return parsed;
}

function configSummary(state: SpeakState): string {
	return [
		`enabled=${state.enabled}`,
		`voice=${state.voiceId}`,
		`model=${state.modelId}`,
		`skipWhenAudioActive=${state.skipWhenAudioActive}`,
		`stability=${state.stability ?? "default"}`,
		`similarity=${state.similarityBoost ?? "default"}`,
		`style=${state.style ?? "default"}`,
		`speed=${state.speed ?? "default"}`,
		`boost=${state.useSpeakerBoost ?? "default"}`,
	].join("; ");
}

async function listVoices(state: SpeakState, search: string, signal?: AbortSignal): Promise<string> {
	const response = await elevenLabsRequest("/v1/voices", state, { method: "GET", signal });
	const payload = await response.json() as { voices?: Array<{ voice_id?: string; name?: string; category?: string }> };
	if (!response.ok) throw new Error(`ElevenLabs HTTP ${response.status}: ${JSON.stringify(payload).slice(0, 1000)}`);

	const query = search.trim().toLowerCase();
	const voices = (payload.voices ?? [])
		.filter((voice) => !query || `${voice.name ?? ""} ${voice.voice_id ?? ""}`.toLowerCase().includes(query))
		.slice(0, 10)
		.map((voice) => `${voice.name ?? "Unnamed"} — ${voice.voice_id ?? "missing-id"}${voice.category ? ` (${voice.category})` : ""}`);

	return voices.length > 0 ? voices.join("\n") : `No voices found${search ? ` for "${search}"` : ""}.`;
}

export default function (pi: ExtensionAPI) {
	const state = createInitialState();

	pi.on("session_start", async (_event, ctx) => {
		restorePersistedConfig(state, ctx);
		startStatusMonitor(state, ctx);
	});

	pi.on("input", async () => {
		await stopPlayback(state);
		return { action: "continue" };
	});

	pi.on("agent_end", async (event, ctx) => {
		state.lastText = latestAssistantText(event.messages as unknown[]);
		if (!state.enabled || !state.lastText) return;

		// Capture ctx properties before awaiting. Pi invalidates extension contexts during
		// shutdown/reload, and print-mode sessions can shut down immediately after agent_end.
		const signal = ctx.signal;
		const notify = ctx.hasUI ? ctx.ui.notify.bind(ctx.ui) : undefined;
		const renderStatus = ctx.hasUI ? createStatusRenderer(state, ctx) : undefined;

		try {
			await speak(state.lastText, state, signal, (active) => updateAudioActiveState(state, active, renderStatus));
		} catch (error) {
			notify?.(`ElevenLabs TTS failed: ${error instanceof Error ? error.message : String(error)}`, "error");
		}
	});

	pi.on("session_shutdown", async () => {
		stopStatusMonitor(state);
		await stopPlayback(state);
	});

	pi.registerCommand("speak", {
		description: "Control ElevenLabs TTS: /speak on|off|last|stop|status|voices [search]|voice <id>|model <id>|skip-when-audio on|off|stability <0-1>|similarity <0-1>|style <0-1>|speed <0.7-1.2>|boost on|off",
		handler: async (args, ctx) => {
			const [command, ...rest] = args.trim().split(/\s+/).filter(Boolean);
			const value = rest.join(" ");
			let shouldPersist = false;

			try {
				switch (command ?? "status") {
					case "on":
						state.enabled = true;
						shouldPersist = true;
						break;
					case "off":
						state.enabled = false;
						shouldPersist = true;
						await stopPlayback(state);
						break;
					case "stop":
						await stopPlayback(state);
						break;
					case "last": {
						if (!state.lastText) throw new Error("No previous assistant text to speak.");
						const renderStatus = createStatusRenderer(state, ctx);
						await speak(state.lastText, state, ctx.signal, (active) => updateAudioActiveState(state, active, renderStatus));
						break;
					}
					case "voices":
						ctx.ui.notify(await listVoices(state, value, ctx.signal), "info");
						return;
					case "voice":
						if (!value) throw new Error("Usage: /speak voice <voice-id>");
						state.voiceId = value;
						shouldPersist = true;
						break;
					case "model":
						if (!value) throw new Error("Usage: /speak model <model-id>");
						state.modelId = value;
						shouldPersist = true;
						break;
					case "skip-when-audio":
					case "skip-when-audio-active":
						state.skipWhenAudioActive = parseBoolean(value, "skip-when-audio");
						shouldPersist = true;
						break;
					case "stability":
						state.stability = parseNumber(value, "stability", 0, 1);
						shouldPersist = true;
						break;
					case "similarity":
						state.similarityBoost = parseNumber(value, "similarity", 0, 1);
						shouldPersist = true;
						break;
					case "style":
						state.style = parseNumber(value, "style", 0, 1);
						shouldPersist = true;
						break;
					case "speed":
						state.speed = parseNumber(value, "speed", 0.7, 1.2);
						shouldPersist = true;
						break;
					case "boost":
						state.useSpeakerBoost = parseBoolean(value, "boost");
						shouldPersist = true;
						break;
					case "reset":
						Object.assign(state, createInitialState(), { lastText: state.lastText, player: state.player, lastTempDir: state.lastTempDir });
						shouldPersist = true;
						break;
					case "status":
					case "config":
						break;
					default:
						throw new Error("Usage: /speak on|off|last|stop|status|voices [search]|voice <id>|model <id>|skip-when-audio on|off|stability <0-1>|similarity <0-1>|style <0-1>|speed <0.7-1.2>|boost on|off|reset");
				}

				if (shouldPersist) pi.appendEntry(EXTENSION_ID, persistedConfig(state));
				if (!state.skipWhenAudioActive) state.audioActive = false;
				updateStatus(state, ctx);
				void refreshAudioActiveStatus(state, ctx);
				ctx.ui.notify(`ElevenLabs TTS config: ${configSummary(state)}`, "info");
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
			}
		},
	});
}
