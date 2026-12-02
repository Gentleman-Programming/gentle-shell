import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { gentlePiConfigHome } from "./agent-home.ts";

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
}

function parseVoicePreferences(raw: string): VoicePreferences | undefined {
	try {
		const value: unknown = JSON.parse(raw);
		if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
		const { schema, pushToTalk, maxRecordingMinutes, ...unknownFields } = value as Record<string, unknown>;
		if (schema !== VOICE_SETTINGS_SCHEMA || Object.keys(unknownFields).length !== 0) return undefined;
		return {
			pushToTalk: typeof pushToTalk === "boolean" ? pushToTalk : undefined,
			maxRecordingMinutes: typeof maxRecordingMinutes === "number" && Number.isInteger(maxRecordingMinutes) && maxRecordingMinutes >= 1 && maxRecordingMinutes <= 10
				? maxRecordingMinutes
				: undefined,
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

export function writeVoicePushToTalk(enabled: boolean, options: VoiceSettingsOptions = {}): string {
	const home = homeFor(options);
	const path = join(home, VOICE_SETTINGS_FILE);
	let raw: string | undefined;
	try {
		raw = readFileSync(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
	}
	const maxRecordingMinutes = raw === undefined ? undefined : parseVoicePreferences(raw)?.maxRecordingMinutes;
	const temporary = `${path}.${randomUUID()}.tmp`;
	mkdirSync(home, { recursive: true });
	try {
		writeFileSync(temporary, `${JSON.stringify({ schema: VOICE_SETTINGS_SCHEMA, pushToTalk: enabled, maxRecordingMinutes })}\n`, { flag: "wx", mode: 0o600 });
		renameSync(temporary, path);
	} finally {
		try { unlinkSync(temporary); } catch { /* Rename consumed the temporary file. */ }
	}
	return path;
}
