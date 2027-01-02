import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, isAbsolute, join } from "node:path";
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

export interface TranscriptionProvider {
	type: "openai-compatible";
	endpoint: string;
	model: string;
	language?: string;
	apiKeyEnv?: string;
}

interface VoicePreferences {
	provider?: TranscriptionProvider | null;
	pushToTalk?: boolean;
	maxRecordingMinutes?: number;
	vocabulary?: string[];
	microphone?: VoiceMicrophoneChoice;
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

/** Words the recognizer should favor. The worker refuses anything else. */
export const VOICE_VOCABULARY_LIMIT = 100;
const VOCABULARY_WORD = /^[\p{L}\p{N}][\p{L}\p{M}\p{N} .'+#_-]{0,39}$/u;

export function usableVocabulary(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const words = value.filter((word) => typeof word === "string").map((word) => word.trim()).filter((word) => VOCABULARY_WORD.test(word));
	return words.length === 0 ? undefined : [...new Set(words)].slice(0, VOICE_VOCABULARY_LIMIT);
}

// Optional in the user settings file only. Reject a broken explicit provider
// instead of treating it as a request to install the built-in recognizer.
function parseProvider(value: unknown): TranscriptionProvider | null | undefined {
	if (value === undefined) return undefined;
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const { type, endpoint, model, language, apiKeyEnv, ...rest } = value as Record<string, unknown>;
	if (type === "builtin" && Object.keys(value).length === 1) return undefined;
	if (type !== "openai-compatible" || Object.keys(rest).length !== 0) return null;
	if (typeof model !== "string" || !/^[!-~]{1,128}$/.test(model)) return null;
	if (language !== undefined && (typeof language !== "string" || !/^[A-Za-z0-9-]{1,35}$/.test(language))) return null;
	if (apiKeyEnv !== undefined && (typeof apiKeyEnv !== "string" || !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(apiKeyEnv))) return null;
	if (typeof endpoint !== "string" || endpoint.length > 2048 || /[\s\\?#\p{Cc}]/u.test(endpoint)) return null;
	const authority = /^https?:\/\/([^/]+)/i.exec(endpoint)?.[1];
	if (!authority || authority.includes("@") || !URL.canParse(endpoint)) return null;
	if (new URL(endpoint).protocol === "http:" && !/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(authority)) return null;
	return value as TranscriptionProvider;
}

export function providerInfo(provider: TranscriptionProvider) {
	const { origin, hostname } = new URL(provider.endpoint);
	return { type: provider.type, origin, local: ["localhost", "127.0.0.1", "[::1]"].includes(hostname), partials: false };
}

export function readVoiceProvider(options: VoiceSettingsOptions = {}): TranscriptionProvider | null | undefined {
	const provider = readVoicePreferences(options)?.provider;
	if (provider?.apiKeyEnv && !/^[!-~]{1,4096}$/.test((options.env ?? process.env)[provider.apiKeyEnv] ?? "")) return null;
	return provider;
}

function parseVoicePreferences(raw: string): VoicePreferences | undefined {
	try {
		const value: unknown = JSON.parse(raw);
		if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
		const { schema, provider, pushToTalk, maxRecordingMinutes, vocabulary, microphone, ...unknownFields } = value as Record<string, unknown>;
		if (schema !== VOICE_SETTINGS_SCHEMA || Object.keys(unknownFields).length !== 0) return undefined;
		return {
			provider: parseProvider(provider),
			pushToTalk: typeof pushToTalk === "boolean" ? pushToTalk : undefined,
			maxRecordingMinutes: typeof maxRecordingMinutes === "number" && Number.isInteger(maxRecordingMinutes) && maxRecordingMinutes >= 1 && maxRecordingMinutes <= 10
				? maxRecordingMinutes
				: undefined,
			vocabulary: usableVocabulary(vocabulary),
			microphone: usableMicrophone(microphone),
		};
	} catch { return undefined; }
}

export function parseVoiceSettingsFile(raw: string): boolean | undefined {
	return parseVoicePreferences(raw)?.pushToTalk;
}

// An endpoint can receive both microphone audio and a credential. Check the
// settings file we actually read and its immediate config directory. A toggle
// edit must never turn an untrusted provider into a trusted one.
function loadVoicePreferences(home: string): VoicePreferences | undefined {
	const path = join(home, VOICE_SETTINGS_FILE);
	// A linked dotfile can supply local preferences, but never an upload destination.
	const original = lstatSync(path);
	const linked = original.isSymbolicLink();
	const source = linked ? realpathSync(path) : path;
	const entry = linked ? lstatSync(source) : original;
	if (!entry.isFile()) return { provider: null };
	const fd = openSync(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
	try {
		const file = fstatSync(fd);
		if (!file.isFile() || file.dev !== entry.dev || file.ino !== entry.ino) return { provider: null };
		const settings = parseVoicePreferences(readFileSync(fd, "utf8"));
		if (settings?.provider) {
			const directory = lstatSync(dirname(path));
			const uid = process.getuid?.();
			const shared = uid !== undefined && [directory, file].some((info) => info.uid !== uid || (info.mode & 0o022) !== 0);
			if (linked || !isAbsolute(home) || !directory.isDirectory() || shared) settings.provider = null;
		}
		return settings;
	} finally {
		closeSync(fd);
	}
}

function readVoicePreferences(options: VoiceSettingsOptions): VoicePreferences | undefined {
	try {
		return loadVoicePreferences(homeFor(options));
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

export function writeVoicePushToTalk(enabled: boolean, options: VoiceSettingsOptions = {}): string {
	return updateVoiceSettings({ pushToTalk: enabled }, options);
}

/** Saves the given settings and keeps the others. */
export function updateVoiceSettings(changes: VoicePreferences, options: VoiceSettingsOptions = {}): string {
	const home = homeFor(options);
	const path = join(home, VOICE_SETTINGS_FILE);
	let current: VoicePreferences | undefined;
	try {
		current = loadVoicePreferences(home);
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
	}
	const { provider, pushToTalk = false, maxRecordingMinutes, vocabulary, microphone } = { ...current, ...changes };
	if (parseProvider(provider) === null) throw new Error("Invalid voice transcription provider in voice-settings.json.");
	const temporary = `${path}.${randomUUID()}.tmp`;
	mkdirSync(home, { recursive: true });
	try {
		writeFileSync(temporary, `${JSON.stringify({ schema: VOICE_SETTINGS_SCHEMA, provider, pushToTalk, maxRecordingMinutes, vocabulary: vocabulary?.length ? vocabulary : undefined, microphone })}\n`, { flag: "wx", mode: 0o600 });
		renameSync(temporary, path);
	} finally {
		try { unlinkSync(temporary); } catch { /* Rename consumed the temporary file. */ }
	}
	return path;
}
