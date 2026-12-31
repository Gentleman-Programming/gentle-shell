import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { gentlePiConfigHome } from "./agent-home.ts";
import { TINYASR_LANGUAGES, type TinyAsrLanguage, type VoiceEngine } from "./voice-artifacts.ts";

// Persisted voice preferences live in the Gentle AI config home, not inside
// the voice directory, so reading them touches no voice install. Each setting
// falls back independently when absent or invalid.

export const VOICE_SETTINGS_SCHEMA = "gentle-pi.voice-settings/v1";
export const VOICE_SETTINGS_FILE = "voice-settings.json";

export interface VoiceSettingsOptions {
	env?: NodeJS.ProcessEnv;
	gentlePiConfigHome?: string;
}

const homeFor = (options: VoiceSettingsOptions) => options.gentlePiConfigHome ?? gentlePiConfigHome(options.env);

interface VoicePreferences {
	pushToTalk?: boolean;
	maxRecordingMinutes?: number;
	vocabulary?: string[];
	microphone?: VoiceMicrophoneChoice;
	engine?: VoiceEngine;
}

/** The microphone to record from. Its name is kept to show it while it is unplugged. */
export interface VoiceMicrophoneChoice {
	id: string;
	name: string;
}

// Mirrors scripts/voice-worker.cjs.
const MICROPHONE_TEXT = /^[^\p{Cc}]{1,512}$/u;

export function usableMicrophone(value: unknown): VoiceMicrophoneChoice | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const { id, name } = value as Record<string, unknown>;
	return [id, name].every((text) => typeof text === "string" && MICROPHONE_TEXT.test(text)) ? { id: id as string, name: name as string } : undefined;
}

export function usableEngine(value: unknown): VoiceEngine | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const { id, language } = value as Record<string, unknown>;
	if (id === "parakeet") return { id };
	return id === "tinyasr" && TINYASR_LANGUAGES.includes(language as TinyAsrLanguage) ? { id, language: language as TinyAsrLanguage } : undefined;
}

/** Words the recognizer should favor. The worker refuses anything else. */
export const VOICE_VOCABULARY_LIMIT = 100;
const VOCABULARY_WORD = /^[\p{L}\p{N}][\p{L}\p{M}\p{N} .'+#_-]{0,39}$/u;

export function usableVocabulary(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const words = value.filter((word) => typeof word === "string").map((word) => word.trim()).filter((word) => VOCABULARY_WORD.test(word));
	return words.length === 0 ? undefined : [...new Set(words)].slice(0, VOICE_VOCABULARY_LIMIT);
}

function parseVoicePreferences(raw: string): VoicePreferences | undefined {
	try {
		const value: unknown = JSON.parse(raw);
		if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
		const { schema, pushToTalk, maxRecordingMinutes, vocabulary, microphone, engine, ...unknownFields } = value as Record<string, unknown>;
		if (schema !== VOICE_SETTINGS_SCHEMA || Object.keys(unknownFields).length !== 0) return undefined;
		return {
			pushToTalk: typeof pushToTalk === "boolean" ? pushToTalk : undefined,
			maxRecordingMinutes: typeof maxRecordingMinutes === "number" && Number.isInteger(maxRecordingMinutes) && maxRecordingMinutes >= 1 && maxRecordingMinutes <= 10
				? maxRecordingMinutes
				: undefined,
			vocabulary: usableVocabulary(vocabulary),
			microphone: usableMicrophone(microphone),
			engine: usableEngine(engine),
		};
	} catch { return undefined; }
}

export function parseVoiceSettingsFile(raw: string): boolean | undefined {
	return parseVoicePreferences(raw)?.pushToTalk;
}

function readVoicePreferences(options: VoiceSettingsOptions): VoicePreferences | undefined {
	try {
		return parseVoicePreferences(readFileSync(join(homeFor(options), VOICE_SETTINGS_FILE), "utf8"));
	} catch {
		return undefined;
	}
}

export function readVoicePushToTalk(options: VoiceSettingsOptions = {}): boolean {
	return readVoicePreferences(options)?.pushToTalk ?? false;
}

export function readVoiceMaxRecordingMinutes(options: VoiceSettingsOptions = {}): number | undefined {
	return readVoicePreferences(options)?.maxRecordingMinutes;
}

export function readVoiceVocabulary(options: VoiceSettingsOptions = {}): string[] {
	return readVoicePreferences(options)?.vocabulary ?? [];
}

export function readVoiceMicrophone(options: VoiceSettingsOptions = {}): VoiceMicrophoneChoice | undefined {
	return readVoicePreferences(options)?.microphone;
}

export function readVoiceEngine(options: VoiceSettingsOptions = {}): VoiceEngine {
	return readVoicePreferences(options)?.engine ?? { id: "parakeet" };
}

export function writeVoicePushToTalk(enabled: boolean, options: VoiceSettingsOptions = {}): string {
	return updateVoiceSettings({ pushToTalk: enabled }, options);
}

/** Saves the given settings and keeps the others. */
export function updateVoiceSettings(changes: VoicePreferences, options: VoiceSettingsOptions = {}): string {
	const home = homeFor(options);
	const path = join(home, VOICE_SETTINGS_FILE);
	let raw: string | undefined;
	try {
		raw = readFileSync(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
	}
	const { pushToTalk = false, maxRecordingMinutes, vocabulary, microphone, engine } = { ...(raw === undefined ? undefined : parseVoicePreferences(raw)), ...changes };
	const temporary = `${path}.${randomUUID()}.tmp`;
	mkdirSync(home, { recursive: true });
	try {
		writeFileSync(temporary, `${JSON.stringify({ schema: VOICE_SETTINGS_SCHEMA, pushToTalk, maxRecordingMinutes, vocabulary: vocabulary?.length ? vocabulary : undefined, microphone, engine: engine?.id === "parakeet" ? undefined : engine })}\n`, { flag: "wx", mode: 0o600 });
		renameSync(temporary, path);
	} finally {
		try { unlinkSync(temporary); } catch { /* Rename consumed the temporary file. */ }
	}
	return path;
}
