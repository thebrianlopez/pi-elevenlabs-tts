import { describe, expect, it } from "vitest";
import { extractVoiceLine, textForSpeech } from "../extensions/elevenlabs-tts/index.js";

const baseState = {
	enabled: true,
	voiceId: "test-voice",
	modelId: "eleven_turbo_v2_5",
	outputFormat: "mp3_44100_128",
	apiBase: "https://api.elevenlabs.io",
	maxChars: 4000,
	stripCodeBlocks: true,
	stability: undefined,
	similarityBoost: undefined,
	style: undefined,
	speed: undefined,
	useSpeakerBoost: undefined,
	player: undefined,
	audioActiveCheckTimeoutMs: 1000,
	audioActiveStatusIntervalMs: 30000,
	skipWhenAudioActive: false,
} as any;

describe("extractVoiceLine", () => {
	it("extracts a plain VOICE line", () => {
		expect(extractVoiceLine("before\nVOICE: hello boss\nafter")).toBe("hello boss");
	});

	it("does not speak anything when no VOICE marker exists", () => {
		expect(extractVoiceLine("just a normal reply")).toBeUndefined();
	});

	it("strips markdown wrappers around the marker and snippet", () => {
		expect(extractVoiceLine("**VOICE:** *hello there*")).toBe("hello there");
		expect(extractVoiceLine("> VOICE: quoted")).toBe("quoted");
	});

	it("is case-insensitive on the marker", () => {
		expect(extractVoiceLine("voice: shout")).toBe("shout");
		expect(extractVoiceLine("Voice: mixed case")).toBe("mixed case");
	});

	it("uses the last VOICE line when several exist", () => {
		expect(extractVoiceLine("VOICE: first\nmid\nVOICE: second")).toBe("second");
	});

	it("treats an empty snippet as absent so the fallback speaks the full text", () => {
		expect(extractVoiceLine("something before\nVOICE:")).toBeUndefined();
	});

	it("does not match 'invoice:' or other words ending in voice", () => {
		expect(extractVoiceLine("invoice: 1234")).toBeUndefined();
	});
});

describe("textForSpeech", () => {
	it("speaks only the VOICE snippet when present", () => {
		const text = "| table | of | dates |\n\n- item one\n- item two\n\nVOICE: short spoken line";
		expect(textForSpeech(text, baseState)).toBe("short spoken line");
	});

	it("falls back to the whole response, without code blocks, when no VOICE line exists", () => {
		const text = "prose here\n\n```js\nconst x = 1;\n```\nafter code";
		const spoken = textForSpeech(text, baseState);
		expect(spoken).toContain("prose here");
		expect(spoken).not.toContain("const x");
	});

	it("flattens markdown links to their label in the fallback", () => {
		expect(textForSpeech("see [the docs](https://example.com)", baseState)).toBe("see the docs");
	});
});
