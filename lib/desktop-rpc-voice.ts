// Gentle Desktop voice slice: the `voice` Desktop RPC domain. It drives the
// existing local dictation pipeline (`lib/voice-session.ts` → the separate
// `scripts/voice-worker.cjs` process) and the pinned installer
// (`lib/voice-install.ts`) directly — the TUI `/gentle:voice` command is not
// involved, and nothing here loads native code into this process. One bridge
// owns at most one dictation session and one install at a time; the transcript
// crosses only as the `voice_stop` answer and is never inserted or submitted
// here. Error strings on the wire are fixed codes/messages: raw install or
// worker failures can carry paths and device names, so none of them cross.
// Microphone names cross only as the list the app offers to choose from.

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { DesktopRpcOutcome } from "./desktop-rpc.ts";
import { installVoiceModel, installVoiceRuntime, readVoiceStatus, type VoiceInstallProgress } from "./voice-install.ts";
import { diagnoseVoicePlatform, readVoicePlatformProbe, type VoicePlatformProbe } from "./voice-platform.ts";
import { createVoiceSession, VoiceSessionError, type VoiceSession, type VoiceSessionOptions } from "./voice-session.ts";
import { listVoiceMicrophones, testVoiceMicrophone, type VoiceMicrophone, type VoiceMicrophoneTest } from "./voice-microphone.ts";
import { readVoiceEngine, readVoiceMaxRecordingMinutes, readVoiceMicrophone, readVoiceVocabulary, updateVoiceSettings, usableEngine, usableMicrophone, usableVocabulary, VOICE_VOCABULARY_LIMIT, type VoiceMicrophoneChoice, type VoiceSettingsOptions } from "./voice-settings.ts";
import { TINYASR_LANGUAGES, VOICE_ENGINE_MODELS, voiceModelBytes, type VoiceEngine, type VoiceTarget } from "./voice-artifacts.ts";

export const DESKTOP_VOICE_METHODS = ["voice_status", "voice_install", "voice_start", "voice_stop", "voice_cancel", "voice_settings", "voice_set_settings", "voice_test_start", "voice_test_stop"] as const;
export const DESKTOP_VOICE_EVENT = "voice_update";
export const DESKTOP_VOICE_MICROPHONE_EVENT = "voice_microphone";
export const DESKTOP_VOICE_EVENTS = [DESKTOP_VOICE_EVENT, DESKTOP_VOICE_MICROPHONE_EVENT] as const;

/** Install progress as the app reads it: overall bytes across runtime + model. */
export interface DesktopVoiceDownload {
	done_bytes: number;
	total_bytes: number;
}

/** The `voice_status` answer and the `voice_update` event's status fields. */
export interface DesktopVoiceStatus {
	installed: boolean;
	installing: boolean;
	download: DesktopVoiceDownload | null;
	recording: boolean;
	transcribing: boolean;
	/** The last failure's code (never a raw message), cleared by the next successful start/install/cancel. */
	error: string | null;
}

/** A finished dictation's transcript, delivered exactly once in a `voice_update`. */
export interface DesktopVoiceTranscript {
	text: string;
	truncated: boolean;
}

/** The `voice_update` event payload: status fields plus the one-shot transcript. */
export interface DesktopVoiceUpdate extends DesktopVoiceStatus {
	transcript?: DesktopVoiceTranscript;
	/** Live text so far while recording (S3); one-shot per event, like transcript. */
	partial?: string;
	/** How loud the speech is while recording, 0 (none) to 10; one-shot per event. */
	level?: number;
}

/** A speech engine the app can offer. */
export interface DesktopVoiceEngine {
	id: VoiceEngine["id"];
	/** The model is installed; the shared runtime may still be missing. */
	model_installed: boolean;
	/** The model's download. */
	download_bytes: number;
	/** One of these must be chosen; null when the engine detects the language. */
	languages: readonly string[] | null;
}

/** The `voice_settings` answer, and that of `voice_set_settings`. */
export interface DesktopVoiceSettings {
	installed: boolean;
	/** The chosen microphone, connected or not; null for the system default. */
	microphone: VoiceMicrophoneChoice | null;
	/** Null until a first listing finished; it arrives in `voice_microphone`. */
	microphones: VoiceMicrophone[] | null;
	vocabulary: string[];
	vocabulary_limit: number;
	/** The chosen engine: `installed`, `voice_status` and `voice_install` are about it. */
	engine: VoiceEngine;
	engines: DesktopVoiceEngine[];
}

/** The `voice_microphone` event: the microphones and the running test. */
export interface DesktopVoiceMicrophones {
	microphones: VoiceMicrophone[] | null;
	testing: boolean;
	level: number;
	error: string | null;
}

export const INVALID_VOICE_PARAMS = { code: "invalid_request", message: "Invalid voice parameters" } as const;
export const VOICE_UNAVAILABLE = { code: "voice_unavailable", message: "Voice dictation is unavailable on this system" } as const;

const VOICE_ERRORS = {
	not_installed: { code: "not_installed", message: "The voice runtime and model are not installed" },
	already_installed: { code: "already_installed", message: "The voice runtime and model are already installed" },
	already_installing: { code: "already_installing", message: "A voice install is already running" },
	already_recording: { code: "already_recording", message: "A dictation is already recording" },
	not_recording: { code: "not_recording", message: "No dictation is recording" },
	microphone_missing: { code: "microphone_missing", message: "The chosen microphone is not connected" },
	settings_failed: { code: "settings_failed", message: "The voice settings could not be saved" },
	capture_failed: { code: "capture_failed", message: "Voice dictation could not start" },
	no_speech: { code: "no_speech", message: "No speech was recognized" },
	decode_failed: { code: "decode_failed", message: "Transcription failed" },
} as const;

type VoiceErrorCode = keyof typeof VOICE_ERRORS;

/** Test seams; production uses the real platform probe, install status, installers and sessions. */
export interface DesktopVoiceBridgeOptions {
	probe?: () => VoicePlatformProbe;
	voiceHome?: string;
	env?: NodeJS.ProcessEnv;
	createSession?: (options: VoiceSessionOptions) => VoiceSession;
	installRuntime?: typeof installVoiceRuntime;
	installModel?: typeof installVoiceModel;
	readStatus?: typeof readVoiceStatus;
	listMicrophones?: typeof listVoiceMicrophones;
	testMicrophone?: typeof testVoiceMicrophone;
	maxRecordingMinutes?: (options?: VoiceSettingsOptions) => number | undefined;
}

type Emit = (event: string, data: Record<string, unknown>) => void;

/** Install progress events are throttled so a fast download cannot flood the transport. */
const PROGRESS_THROTTLE_MS = 250;
const DEFAULT_MAX_RECORDING_MINUTES = 2;

function startErrorCode(error: unknown): VoiceErrorCode | "voice_unavailable" {
	if (error instanceof VoiceSessionError) {
		switch (error.code) {
			case "not-installed": return "not_installed";
			case "microphone-missing": return "microphone_missing";
			case "no-input-device":
			case "unsupported-input":
			case "capture": return "capture_failed";
			case "unsupported":
			case "node-version": return "voice_unavailable";
			case "invalid-state": return "already_recording";
			default: return "capture_failed";
		}
	}
	return "capture_failed";
}

function stopErrorCode(error: unknown): VoiceErrorCode {
	if (error instanceof VoiceSessionError) {
		switch (error.code) {
			case "empty-audio":
			case "no-speech": return "no_speech";
			case "invalid-state": return "not_recording";
			default: return "decode_failed";
		}
	}
	return "decode_failed";
}

/**
 * The Desktop domain slice for `voice_status`, `voice_install`, `voice_start`,
 * `voice_stop`, `voice_cancel`, and the `voice_update` event. The dictation
 * session is session-scoped: a reset (session replacement or shutdown) cancels
 * any recording so no microphone survives the session. The install is
 * machine-scoped (a verified download into the voice home) and survives a
 * reset; the next session reads its progress through `voice_status`.
 */
export class DesktopVoiceBridge {
	private readonly options: DesktopVoiceBridgeOptions;
	private host: ExtensionContext | undefined;
	private emit: Emit | undefined;
	private generation = 0;
	private takeSequence = 0;
	private session: VoiceSession | undefined;
	/** The engine of the last take; a live session proves that its model is installed. */
	private sessionEngine: VoiceEngine["id"] | undefined;
	private warm: VoiceSession | undefined;
	private stopping = false;
	private pendingTranscript: DesktopVoiceTranscript | undefined;
	private pendingPartial: string | undefined;
	private pendingLevel: number | undefined;
	private installTask: Promise<void> | undefined;
	private installProgress: DesktopVoiceDownload | null = null;
	private lastError: string | null = null;
	private lastEmitted: string | undefined;
	private lastProgressEmit = 0;
	private microphones: VoiceMicrophone[] | null = null;
	private listing: Promise<void> | undefined;
	private test: VoiceMicrophoneTest | undefined;
	private emitChain: Promise<void> = Promise.resolve();

	constructor(options: DesktopVoiceBridgeOptions = {}) {
		this.options = options;
	}

	/** The live interactive context of this Desktop session; bound per command. */
	attach(context: ExtensionContext): void {
		this.host = context;
	}

	/** Route `voice_update` events through the router's sequencer. */
	wire(emit: Emit): void {
		this.emit = emit;
	}

	/** Session start/shutdown: cancel any recording; a previous host is invalid. */
	reset(): void {
		this.generation += 1;
		this.endTest();
		const session = this.session ?? this.warm;
		this.session = undefined;
		this.warm = undefined;
		if (session) void session.cancel().catch(() => {});
		this.host = undefined;
		this.emit = undefined;
		this.lastEmitted = undefined;
		this.lastError = null;
		this.stopping = false;
		this.pendingTranscript = undefined;
		this.pendingPartial = undefined;
	}

	async handle(method: string, params: Record<string, unknown>): Promise<DesktopRpcOutcome | undefined> {
		if (!(DESKTOP_VOICE_METHODS as readonly string[]).includes(method)) return undefined;
		if (!this.host) return { ok: false, error: VOICE_UNAVAILABLE };
		if (method === "voice_set_settings") return this.setSettings(params);
		// Every other voice method takes an empty object; parse before any owner work.
		if (Object.keys(params).length !== 0) return { ok: false, error: INVALID_VOICE_PARAMS };
		switch (method) {
			case "voice_status": return { ok: true, data: (await this.status()) as unknown as Record<string, unknown> };
			case "voice_install": return this.install();
			case "voice_start": return this.start();
			case "voice_stop": return this.stop();
			case "voice_cancel": return this.cancel();
			case "voice_settings": return this.settings();
			case "voice_test_start": return this.startTest();
			case "voice_test_stop":
				this.endTest();
				return { ok: true, data: { ok: true } };
			default: return undefined;
		}
	}

	private target(): VoiceTarget | undefined {
		return diagnoseVoicePlatform((this.options.probe ?? readVoicePlatformProbe)()).target;
	}

	/** The install status of the chosen engine, or of another one. */
	private readInstall(target: VoiceTarget | undefined, engine = readVoiceEngine({ env: this.options.env }).id) {
		const { voiceHome, env } = this.options;
		return (this.options.readStatus ?? readVoiceStatus)({ voiceHome, env, target, model: VOICE_ENGINE_MODELS[engine] });
	}

	private async status(engine = readVoiceEngine({ env: this.options.env }).id): Promise<DesktopVoiceStatus> {
		const target = this.target();
		// A dictation only starts on a verified install, so its events, several a
		// second, do not read it again.
		let installed = this.session !== undefined && this.sessionEngine === engine;
		if (target && !installed) {
			const read = await this.readInstall(target, engine);
			installed = read.model.state === "installed" && read.runtime?.state === "installed";
		}
		const state = this.session?.state;
		return {
			installed,
			installing: this.installTask !== undefined,
			download: this.installProgress,
			recording: state === "recording",
			transcribing: state === "transcribing",
			error: this.lastError,
		};
	}

	/** Serialized, deduped status events; a missing wire (reset) drops them. */
	private queueStatus(): void {
		this.emitChain = this.emitChain
			.then(async () => {
				const emit = this.emit;
				if (!emit) return;
				const generation = this.generation;
				const status = await this.status();
				if (generation !== this.generation) return;
				const transcript = this.pendingTranscript;
				const partial = this.pendingPartial;
				const payload: DesktopVoiceUpdate = { ...status };
				if (transcript) payload.transcript = transcript;
				if (partial !== undefined) payload.partial = partial;
				if (this.pendingLevel !== undefined && status.recording) payload.level = this.pendingLevel;
				const key = JSON.stringify(payload);
				if (key === this.lastEmitted) return;
				this.lastEmitted = key;
				// The transcript and the live partial cross exactly once, with this event.
				this.pendingTranscript = undefined;
				this.pendingPartial = undefined;
				this.pendingLevel = undefined;
				emit(DESKTOP_VOICE_EVENT, payload as unknown as Record<string, unknown>);
			})
			.catch(() => {});
	}

	private async install(): Promise<DesktopRpcOutcome> {
		const target = this.target();
		if (!target) return { ok: false, error: VOICE_UNAVAILABLE };
		// Installation can publish the model before staging cleanup finishes.
		// A newer take owns the error field, even after it has stopped.
		const take = this.takeSequence;
		// The engine checked here is the one installed, even if another is chosen meanwhile.
		const engine = readVoiceEngine({ env: this.options.env }).id;
		if ((await this.status(engine)).installed) return { ok: false, error: VOICE_ERRORS.already_installed };
		if (this.installTask) return { ok: false, error: VOICE_ERRORS.already_installing };
		const onProgress = (progress: VoiceInstallProgress) => {
			this.installProgress = { done_bytes: progress.overallReceivedBytes, total_bytes: progress.overallTotalBytes };
			const now = Date.now();
			if (now - this.lastProgressEmit >= PROGRESS_THROTTLE_MS) {
				this.lastProgressEmit = now;
				this.queueStatus();
			}
		};
		const common = { voiceHome: this.options.voiceHome, env: this.options.env, onProgress };
		const manifest = VOICE_ENGINE_MODELS[engine];
		const task = (async () => {
			await (this.options.installRuntime ?? installVoiceRuntime)({ ...common, target });
			await (this.options.installModel ?? installVoiceModel)({ ...common, manifest });
		})();
		this.installTask = task;
		if (take === this.takeSequence) this.lastError = null;
		this.queueStatus();
		void task.then(
			() => {
				if (this.installTask !== task) return;
				this.installTask = undefined;
				this.installProgress = null;
				if (take === this.takeSequence) this.lastError = null;
				this.queueStatus();
			},
			() => {
				if (this.installTask !== task) return;
				this.installTask = undefined;
				this.installProgress = null;
				// Raw install errors carry URLs and paths; only the code crosses.
				if (take === this.takeSequence) this.lastError = "install_failed";
				this.queueStatus();
			},
		);
		return { ok: true, data: { started: true } };
	}

	private async start(): Promise<DesktopRpcOutcome> {
		const target = this.target();
		if (!target) return { ok: false, error: VOICE_UNAVAILABLE };
		if (this.session) return { ok: false, error: VOICE_ERRORS.already_recording };
		const generation = this.generation;
		const take = this.takeSequence;
		if (this.pendingTranscript) await this.emitChain;
		// The take uses the engine checked here, even if another is chosen meanwhile.
		const engine = readVoiceEngine({ env: this.options.env });
		const { installed } = await this.status(engine.id);
		if (generation !== this.generation) return { ok: false, error: VOICE_UNAVAILABLE };
		// Another start may have claimed the microphone during the install check.
		if (take !== this.takeSequence) return { ok: false, error: VOICE_ERRORS.already_recording };
		if (this.warm && (!installed || !this.warm.canResume(target, engine))) {
			void this.warm.cancel().catch(() => {});
			this.warm = undefined;
		}
		if (!installed) return { ok: false, error: VOICE_ERRORS.not_installed };
		this.endTest();
		const minutes = (this.options.maxRecordingMinutes ?? readVoiceMaxRecordingMinutes)({ env: this.options.env }) ?? DEFAULT_MAX_RECORDING_MINUTES;
		let reachedRecording = false;
		const session: VoiceSession = this.warm ?? (this.options.createSession ?? createVoiceSession)({
			target,
			voiceHome: this.options.voiceHome,
			env: this.options.env,
			maxRecordingMs: minutes * 60_000,
			stopOnSilence: true,
			engine,
			vocabulary: () => readVoiceVocabulary({ env: this.options.env }),
			microphone: () => readVoiceMicrophone({ env: this.options.env })?.id,
			onPartial: (text) => {
				if (this.session !== session || this.stopping) return;
				this.pendingPartial = text;
				this.queueStatus();
			},
			onLevel: (level) => {
				if (this.session !== session || this.stopping) return;
				this.pendingLevel = level;
				this.queueStatus();
			},
			onStateChange: (state) => {
				if (this.session !== session) return;
				// Warm takes reuse this callback, including its capture flag.
				if (state === "starting") {
					reachedRecording = false;
					this.pendingLevel = undefined;
				}
				if (state === "recording") reachedRecording = true;
				this.queueStatus();
				// A failed startup also emits "finished". Let start() map its error.
				if (state === "finished" && reachedRecording && !this.stopping) this.collect(session);
			},
		});
		this.session = session;
		this.sessionEngine = engine.id;
		this.warm = undefined;
		this.takeSequence += 1;
		this.stopping = false;
		// start() can publish "starting" before the microphone opens.
		this.lastError = null;
		this.lastEmitted = undefined;
		// The serial Desktop RPC channel must not wait for the microphone: the
		// start settles in the background and its state travels in events.
		void session.startDesktop(minutes * 60_000).then(
			() => {
				if (generation !== this.generation) {
					if (this.session === session) this.session = undefined;
					void session.cancel().catch(() => {});
					return;
				}
				if (this.session !== session) return;
				this.queueStatus();
			},
			(error) => {
				if (this.session !== session) return;
				this.session = undefined;
				this.stopping = false;
				this.lastError = startErrorCode(error);
				this.queueStatus();
			},
		);
		return { ok: true, data: { ok: true } };
	}

	private async stop(): Promise<DesktopRpcOutcome> {
		const session = this.session;
		if (!session || session.state === "idle" || session.state === "starting" || this.stopping) {
			return { ok: false, error: VOICE_ERRORS.not_recording };
		}
		this.collect(session);
		return { ok: true, data: { ok: true } };
	}

	/** End recording and deliver the outcome through `voice_update`, once. */
	private collect(session: VoiceSession): void {
		this.stopping = true;
		void session.stop().then(
			(transcript) => {
				if (this.session !== session) return;
				this.session = undefined;
				this.stopping = false;
				this.lastError = null;
				this.pendingPartial = undefined;
				this.warm = session;
				this.pendingTranscript = { text: transcript.text, truncated: transcript.truncated };
				this.queueStatus();
			},
			(error) => {
				if (this.session !== session) return;
				this.session = undefined;
				this.stopping = false;
				this.pendingPartial = undefined;
				this.lastError = stopErrorCode(error);
				this.queueStatus();
			},
		);
	}

	private async cancel(): Promise<DesktopRpcOutcome> {
		this.generation += 1;
		this.stopping = false;
		const session = this.session ?? this.warm;
		this.session = undefined;
		this.warm = undefined;
		this.pendingTranscript = undefined;
		this.pendingPartial = undefined;
		this.lastError = null;
		if (session) await session.cancel().catch(() => {});
		this.queueStatus();
		return { ok: true, data: { ok: true } };
	}

	/** The saved settings at once; a fresh microphone list follows in `voice_microphone`. */
	private async settings(): Promise<DesktopRpcOutcome> {
		const settings = await this.readSettings();
		if (settings.installed) this.listMicrophones();
		return { ok: true, data: settings as unknown as Record<string, unknown> };
	}

	private async readSettings(): Promise<DesktopVoiceSettings> {
		const { env } = this.options;
		const target = this.target();
		const engine = readVoiceEngine({ env });
		const read = await this.readInstall(target, engine.id);
		const engines = await Promise.all((["parakeet", "tinyasr"] as const).map(async (id): Promise<DesktopVoiceEngine> => ({
			id,
			model_installed: (id === engine.id ? read : await this.readInstall(target, id)).model.state === "installed",
			download_bytes: voiceModelBytes(id),
			languages: id === "tinyasr" ? TINYASR_LANGUAGES : null,
		})));
		return {
			installed: target !== undefined && read.model.state === "installed" && read.runtime?.state === "installed",
			microphone: readVoiceMicrophone({ env }) ?? null,
			microphones: this.microphones,
			vocabulary: readVoiceVocabulary({ env }),
			vocabulary_limit: VOICE_VOCABULARY_LIMIT,
			engine,
			engines,
		};
	}

	/** Saves exactly one setting, or refuses it whole. */
	private async setSettings(params: Record<string, unknown>): Promise<DesktopRpcOutcome> {
		const invalid: DesktopRpcOutcome = { ok: false, error: INVALID_VOICE_PARAMS };
		if (Object.keys(params).length !== 1) return invalid;
		const { vocabulary, microphone, engine } = params;
		const chosenEngine = usableEngine(engine);
		if (engine !== undefined) {
			// The running download and its progress belong to the current engine.
			if (this.installTask) return { ok: false, error: VOICE_ERRORS.already_installing };
			if (!chosenEngine || Object.keys(engine as object).length !== Object.keys(chosenEngine).length) return invalid;
		} else if (Array.isArray(vocabulary)) {
			if (JSON.stringify(usableVocabulary(vocabulary) ?? []) !== JSON.stringify(vocabulary)) return invalid;
		} else if (microphone === undefined || (microphone !== null && !usableMicrophone(microphone))) return invalid;
		const { env } = this.options;
		try {
			updateVoiceSettings(chosenEngine ? { engine: chosenEngine } : Array.isArray(vocabulary) ? { vocabulary: vocabulary as string[] } : { microphone: usableMicrophone(microphone) }, { env });
		} catch {
			return { ok: false, error: VOICE_ERRORS.settings_failed };
		}
		return { ok: true, data: (await this.readSettings()) as unknown as Record<string, unknown> };
	}

	private emitMicrophones(update: { testing: boolean; level?: number; error?: string }): void {
		const payload: DesktopVoiceMicrophones = { microphones: this.microphones, testing: update.testing, level: update.level ?? 0, error: update.error ?? null };
		this.emit?.(DESKTOP_VOICE_MICROPHONE_EVENT, payload as unknown as Record<string, unknown>);
	}

	private listMicrophones(): void {
		const target = this.target();
		if (this.listing || !target) return;
		const { voiceHome, env } = this.options;
		this.listing = (this.options.listMicrophones ?? listVoiceMicrophones)({ target, voiceHome, env })
			.then(
				(microphones) => {
					this.microphones = microphones;
					if (!this.test) this.emitMicrophones({ testing: false });
				},
				() => {
					if (!this.test) this.emitMicrophones({ testing: false, error: "microphones_failed" });
				},
			)
			.finally(() => {
				this.listing = undefined;
			});
	}

	private async startTest(): Promise<DesktopRpcOutcome> {
		const target = this.target();
		if (!target) return { ok: false, error: VOICE_UNAVAILABLE };
		const { generation } = this;
		const { installed } = await this.readSettings();
		if (generation !== this.generation) return { ok: false, error: VOICE_UNAVAILABLE };
		if (!installed) return { ok: false, error: VOICE_ERRORS.not_installed };
		if (this.session) return { ok: false, error: VOICE_ERRORS.already_recording };
		if (this.test) return { ok: true, data: { ok: true } };
		const { voiceHome, env } = this.options;
		const report = (update: Parameters<typeof this.emitMicrophones>[0]) => {
			if (this.test === test) this.emitMicrophones(update);
		};
		const test: VoiceMicrophoneTest = (this.options.testMicrophone ?? testVoiceMicrophone)({
			target,
			voiceHome,
			env,
			microphone: readVoiceMicrophone({ env })?.id,
			onOpen: () => report({ testing: true }),
			onLevel: (level) => report({ testing: true, level }),
		});
		this.test = test;
		const finish = (error?: string) => {
			report({ testing: false, error });
			if (this.test === test) this.test = undefined;
		};
		test.done.then(
			() => finish(),
			(error) => {
				const code = error instanceof VoiceSessionError ? error.code : undefined;
				finish(code === "no-input-device" ? "no_microphone" : startErrorCode(error));
			},
		);
		return { ok: true, data: { ok: true } };
	}

	private endTest(): void {
		const { test } = this;
		if (!test) return;
		this.test = undefined;
		this.emitMicrophones({ testing: false });
		test.stop();
	}
}
