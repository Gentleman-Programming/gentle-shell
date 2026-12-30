import type { TranscriptionProvider } from "./voice-settings.ts";
import { spawn } from "node:child_process";
import type { EventEmitter } from "node:events";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { PARAKEET_MODEL_MANIFEST, VOICE_TARGETS, voiceRuntimeManifest, type VoiceModelManifest, type VoiceRuntimeManifest, type VoiceTarget } from "./voice-artifacts.ts";
import { readVoiceComponentStatus, resolveVoiceHome, voiceComponentPath } from "./voice-install.ts";

// One dictation session (S1-S3): record from the chosen or default
// microphone until stop,
// then transcribe with Parakeet or the configured endpoint. Capture, the
// blocking model load and the decode all run in scripts/voice-worker.cjs, a
// separate Node process, so nothing native is ever loaded into Gentle AI.
// Importing this module or constructing a session does no IO; only start()
// reads the install and spawns the worker. The transcript is returned to the
// caller and never submitted or inserted anywhere by this module.

export const VOICE_WORKER_SCHEMA = "gentle.voice/v1";
export const VOICE_WORKER_URL = new URL("../scripts/voice-worker.cjs", import.meta.url);

export const VOICE_SESSION_DEFAULTS = {
	// The worker stops capturing by itself at this length and transcribes.
	maxRecordingMs: 120_000,
	// Covers the runtime checks and opening the microphone.
	startTimeoutMs: 120_000,
	// Covers what is left of the model digest check (~670 MB, verified while
	// recording), loading the recognizer and the decode.
	transcribeTimeoutMs: 120_000,
	// How long a stopping or cancelled worker may take to exit before it is killed.
	exitGraceMs: 2_000,
	numThreads: 2,
} as const;

const MAX_LINE = 64 * 1024;
// In the longest recording, ten minutes, live partials (S3) arrive at most
// every 300 ms and voice levels every 100 ms: 8000 lines.
const MAX_LINES = 10_000;
const MAX_TEXT = 16 * 1024;
const RECORDING_MARGIN_MS = 10_000;

export const WORKER_ERROR_CODES = [
	"invalid-request",
	"node-version",
	"runtime-invalid",
	"model-invalid",
	"runtime-load",
	"model-load",
	"no-input-device",
	"microphone-missing",
	"unsupported-input",
	"capture",
	"empty-audio",
	"decode",
	"internal",
] as const;

type WorkerErrorCode = (typeof WORKER_ERROR_CODES)[number];

export type VoiceSessionErrorCode = WorkerErrorCode | "invalid-state" | "unsupported" | "not-installed" | "no-speech" | "timeout" | "protocol" | "worker-exited" | "cancelled";

// Fixed text only: no path, environment value or native error ever reaches it.
const MESSAGES: Record<VoiceSessionErrorCode, string> = {
	"invalid-state": "This voice session cannot do that in its current state.",
	unsupported: "Voice dictation has no pinned runtime for this platform.",
	"node-version": "Voice dictation needs Node 22 or newer.",
	"not-installed": "The voice runtime and model are not installed or cannot be read.",
	"invalid-request": "The voice worker rejected its request.",
	"runtime-invalid": "The installed voice runtime failed verification. Reinstall it.",
	"model-invalid": "The installed voice model failed verification. Reinstall it.",
	"runtime-load": "The voice runtime could not be loaded on this system.",
	"model-load": "The voice model could not be loaded.",
	"no-input-device": "No microphone was found.",
	"microphone-missing": "The chosen microphone is not connected.",
	"unsupported-input": "The microphone uses an unsupported audio format.",
	capture: "Microphone capture failed.",
	"empty-audio": "No audio was recorded.",
	"no-speech": "No speech was recognized.",
	decode: "Transcription failed.",
	internal: "The voice worker failed.",
	timeout: "The voice session took too long and was stopped.",
	protocol: "The voice worker sent an invalid response and was stopped.",
	"worker-exited": "The voice worker stopped unexpectedly.",
	cancelled: "Voice dictation was cancelled.",
};

export class VoiceSessionError extends Error {
	readonly code: VoiceSessionErrorCode;

	constructor(code: VoiceSessionErrorCode) {
		super(MESSAGES[code]);
		this.name = "VoiceSessionError";
		this.code = code;
	}
}

export type VoiceSessionState = "idle" | "starting" | "recording" | "transcribing" | "finished";

export interface VoiceTranscript {
	text: string;
	// True when the recording limit ended capture before stop() was called.
	truncated: boolean;
}

export interface VoiceWorkerSpawnOptions {
	readonly cwd: string;
	readonly shell: false;
	readonly windowsHide: true;
	readonly detached: false;
	readonly stdio: readonly ["pipe", "pipe", "pipe"];
	readonly env: NodeJS.ProcessEnv;
}

export interface VoiceWorkerChild {
	stdin: { write(chunk: string): unknown; end(): unknown; on(event: "error", listener: (error: unknown) => void): unknown } | null;
	stdout: EventEmitter | null;
	stderr: EventEmitter | null;
	kill(signal: NodeJS.Signals): boolean;
	once(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface VoiceSessionOptions {
	target: VoiceTarget;
	// Defaults to resolveVoiceHome(env).
	voiceHome?: string;
	provider?: TranscriptionProvider;
	env?: NodeJS.ProcessEnv;
	maxRecordingMs?: number;
	stopOnSilence?: boolean;
	// Words the recognizer should favor, read at each take.
	vocabulary?: () => string[];
	// The chosen microphone's id, read at each take; the system default when absent.
	microphone?: () => string | undefined;
	startTimeoutMs?: number;
	transcribeTimeoutMs?: number;
	exitGraceMs?: number;
	onStateChange?: (state: VoiceSessionState) => void;
	// Live partials (S3): when set, the worker re-decodes while recording and
	// each text so far arrives here. The TUI leaves it unset: no partials.
	onPartial?: (text: string) => void;
	// How loud the speech is, from 0 (none) to 10, each time it changes. Sent
	// along with partials.
	onLevel?: (level: number) => void;
	// The pinned manifests are the default; overriding them selects other
	// installed components under the same voice home, as the installer allows.
	manifests?: { model?: VoiceModelManifest; runtime?: VoiceRuntimeManifest };
	spawn?: (executable: string, args: string[], options: VoiceWorkerSpawnOptions) => VoiceWorkerChild;
	workerPath?: string;
	nodeVersion?: string;
}

type WorkerMessage = { type: "recording" } | { type: "transcribing" } | { type: "partial"; text: string } | { type: "level"; level: number } | { type: "result"; text: string; truncated: boolean } | { type: "error"; code: WorkerErrorCode };

const hasExactKeys = (value: Record<string, unknown>, keys: string[]) => Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));

// Accepts only the known messages with exactly their fields.
function parseWorkerLine(line: string): WorkerMessage | undefined {
	let value: unknown;
	try {
		value = JSON.parse(line);
	} catch {
		return undefined;
	}
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const record = value as Record<string, unknown>;
	if (record.schema !== VOICE_WORKER_SCHEMA) return undefined;
	switch (record.type) {
		case "recording":
		case "transcribing":
			return hasExactKeys(record, ["schema", "type"]) ? { type: record.type } : undefined;
		case "partial":
			if (!hasExactKeys(record, ["schema", "type", "text"]) || typeof record.text !== "string" || record.text.length > MAX_TEXT) return undefined;
			return { type: "partial", text: record.text };
		case "level":
			if (!hasExactKeys(record, ["schema", "type", "level"]) || !Number.isInteger(record.level) || (record.level as number) < 0 || (record.level as number) > 10) return undefined;
			return { type: "level", level: record.level as number };
		case "result":
			if (!hasExactKeys(record, ["schema", "type", "text", "truncated"]) || typeof record.text !== "string" || record.text.length > MAX_TEXT || typeof record.truncated !== "boolean") return undefined;
			return { type: "result", text: record.text, truncated: record.truncated };
		case "error":
			if (!hasExactKeys(record, ["schema", "type", "code"]) || !WORKER_ERROR_CODES.includes(record.code as WorkerErrorCode)) return undefined;
			return { type: "error", code: record.code as WorkerErrorCode };
		default:
			return undefined;
	}
}

// The child environment is an allowlist: home, temp, locale and the audio
// session variables survive; credentials, NODE_OPTIONS, NODE_PATH, loader
// overrides and PATH are dropped.
const CHILD_ENV_KEYS = ["HOME", "USERPROFILE", "SystemRoot", "SYSTEMROOT", "windir", "TEMP", "TMP", "TMPDIR", "XDG_RUNTIME_DIR", "PULSE_SERVER", "PULSE_COOKIE", "LANG", "LC_ALL", "LC_CTYPE"];

export function voiceWorkerEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const key of CHILD_ENV_KEYS) if (source[key] !== undefined) env[key] = source[key];
	env.NODE_NO_WARNINGS = "1";
	env.GENTLE_PI_AGENTS_CHILD = "1";
	return env;
}

export function spawnVoiceWorker(executable: string, args: string[], options: VoiceWorkerSpawnOptions): VoiceWorkerChild {
	// SAFETY: ChildProcess provides stdin/stdout/stderr/kill/once compatible with the narrower VoiceWorkerChild; the cast only bridges that narrowing.
	return spawn(executable, args, { ...options, stdio: ["pipe", "pipe", "pipe"] }) as unknown as VoiceWorkerChild;
}

interface Deferred<T> {
	promise: Promise<T>;
	resolve(value: T): void;
	reject(error: unknown): void;
}

function deferred<T>(): Deferred<T> {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

const fail = (code: VoiceSessionErrorCode) => new VoiceSessionError(code);

function unref(handle: ReturnType<typeof setTimeout>): ReturnType<typeof setTimeout> {
	(handle as { unref?: () => void }).unref?.();
	return handle;
}

// start() remains single use. Desktop owns the session until cancel/reset:
// a successful take finishes without closing the child, but never keeps
// capture open. A child that could not close its microphone exits by itself
// after its result; a take that reaches it on its way out gets a new child.
// A failure, cancellation or disposal waits for process close.
export class VoiceSession {
	private readonly options: VoiceSessionOptions;
	private currentState: VoiceSessionState = "idle";
	private child: VoiceWorkerChild | undefined;
	private outcome: { transcript: VoiceTranscript } | { error: VoiceSessionError } | undefined;
	private recording = deferred<void>();
	private finished = deferred<void>();
	private lines = 0;
	private readonly closed = deferred<void>();
	// Only while a new take waits on the previous take's child: resolves when that
	// child exits normally without answering.
	private retired: Deferred<void> | undefined;
	private timer: ReturnType<typeof setTimeout> | undefined;
	private exitTimer: ReturnType<typeof setTimeout> | undefined;

	constructor(options: VoiceSessionOptions) {
		this.options = { ...options };
		// Settled by close; a session that never starts never awaits it.
		this.closed.promise.catch(() => {});
	}

	get state(): VoiceSessionState {
		return this.currentState;
	}

	canResume(target: VoiceTarget): boolean {
		return !this.options.provider && target === this.options.target && this.currentState === "finished" && !!this.child && !this.outcome;
	}

	// Resolves once the microphone is recording.
	start(): Promise<void> {
		return this.startTake("start");
	}

	startDesktop(maxRecordingMs: number): Promise<void> {
		return this.startTake("start-desktop", maxRecordingMs);
	}

	private async startTake(type: "start" | "start-desktop", maxRecordingMs?: number): Promise<void> {
		if (type === "start-desktop" && this.canResume(this.options.target)) {
			this.recording = deferred<void>();
			this.finished = deferred<void>();
			this.retired = deferred<void>();
		} else if (this.currentState !== "idle") {
			throw fail("invalid-state");
		}
		if (maxRecordingMs !== undefined) this.options.maxRecordingMs = maxRecordingMs;
		this.lines = 0;
		this.setState("starting");
		try {
			const launch = await this.prepare();
			const request = () => {
				if (this.outcome) throw this.outcomeError();
				if (!this.child) this.launch(launch.root, type);
				this.arm(this.options.startTimeoutMs ?? VOICE_SESSION_DEFAULTS.startTimeoutMs);
				this.send({ ...launch.request, type });
			};
			request();
			if (this.retired) {
				await Promise.race([this.recording.promise, this.finished.promise, this.retired.promise]);
				if (!this.child) request();
			}
		} catch (error) {
			this.outcome ??= { error: error instanceof VoiceSessionError ? error : fail("not-installed") };
			if (this.child) {
				this.endWorker(this.options.exitGraceMs ?? VOICE_SESSION_DEFAULTS.exitGraceMs);
				await this.closed.promise;
			}
			this.setState("finished");
			throw this.outcomeError();
		}
		const exited = this.finished.promise.then(() => {
			throw this.outcomeError();
		});
		exited.catch(() => {});
		await Promise.race([this.recording.promise, exited]);
	}

	// Ends recording and resolves with the transcript, or rejects with
	// "empty-audio" or "no-speech" when nothing usable was said.
	async stop(): Promise<VoiceTranscript> {
		if (this.currentState === "idle" || this.currentState === "starting") throw fail("invalid-state");
		if (this.currentState === "recording" && !this.outcome) {
			this.send({ schema: VOICE_WORKER_SCHEMA, type: "stop" });
			this.enterTranscribing();
		}
		// A finished session answers with its outcome, such as a transcript the
		// recording limit produced before stop() was called.
		if (this.child) await this.finished.promise;
		if (this.outcome && "transcript" in this.outcome) {
			const transcript = this.outcome.transcript;
			// Only Desktop can finish with a live child. Do not retain its text
			// in the idle session or allow another take before collection.
			if (this.child) this.outcome = undefined;
			return transcript;
		}
		throw this.outcomeError();
	}

	// Discards the session: any transcript, including one that arrives late, is
	// dropped. Resolves after the worker has exited.
	async cancel(): Promise<void> {
		if (!this.child) {
			if (this.currentState !== "finished") {
				this.outcome ??= { error: fail("cancelled") };
				this.setState("finished");
			}
			return;
		}
		this.outcome = { error: fail("cancelled") };
		this.send({ schema: VOICE_WORKER_SCHEMA, type: "cancel" });
		this.endWorker(this.options.exitGraceMs ?? VOICE_SESSION_DEFAULTS.exitGraceMs);
		await this.closed.promise;
	}

	dispose(): Promise<void> {
		return this.cancel();
	}

	private setState(state: VoiceSessionState): void {
		if (this.currentState === state) return;
		this.currentState = state;
		this.options.onStateChange?.(state);
	}

	private outcomeError(): VoiceSessionError {
		return this.outcome && "error" in this.outcome ? this.outcome.error : fail("worker-exited");
	}

	private async prepare(): Promise<{ root: string; request: Record<string, unknown> }> {
		const { target, provider } = this.options;
		if (!VOICE_TARGETS.includes(target)) throw fail("unsupported");
		if (Number((this.options.nodeVersion ?? process.versions.node).split(".")[0]) < 22) throw fail("node-version");
		const model = this.options.manifests?.model ?? PARAKEET_MODEL_MANIFEST;
		const runtime = this.options.manifests?.runtime ?? voiceRuntimeManifest(target);
		if (runtime.target !== target) throw fail("unsupported");
		const voiceHome = this.options.voiceHome ?? resolveVoiceHome(this.options.env);
		const statuses = await Promise.all([
			readVoiceComponentStatus({ voiceHome, kind: "runtime", manifest: runtime }),
			...(provider ? [] : [readVoiceComponentStatus({ voiceHome, kind: "model", manifest: model })]),
		]);
		if (statuses.some((status) => status.state !== "installed")) throw fail("not-installed");
		const pick = (prefix: string) => {
			const file = model.files.find((candidate) => candidate.name.startsWith(prefix));
			if (!file) throw fail("model-invalid");
			return { name: file.name, size: file.size, sha256: file.sha256 };
		};
		const root = voiceComponentPath(voiceHome, "runtime", runtime);
		const vocabulary = provider ? [] : this.options.vocabulary?.() ?? [];
		const microphone = this.options.microphone?.();
		const request = {
			schema: VOICE_WORKER_SCHEMA,
			target,
			...(!provider ? { partials: this.options.onPartial !== undefined } : {}),
			...(this.options.stopOnSilence ? { stopOnSilence: true } : {}),
			...(vocabulary.length > 0 ? { vocabulary } : {}),
			...(microphone ? { microphone } : {}),
			maxRecordingMs: this.options.maxRecordingMs ?? VOICE_SESSION_DEFAULTS.maxRecordingMs,
			numThreads: VOICE_SESSION_DEFAULTS.numThreads,
			runtime: { root, files: runtime.packages.flatMap((pkg) => pkg.requiredFiles.map((file) => `node_modules/${pkg.name}/${file}`)) },
		};
		if (provider) {
			const { apiKeyEnv, ...config } = provider;
			const apiKey = apiKeyEnv ? (this.options.env ?? process.env)[apiKeyEnv] : undefined;
			if (apiKeyEnv && !/^[!-~]{1,4096}$/.test(apiKey ?? "")) throw fail("invalid-request");
			return { root, request: { ...request, provider: { ...config, apiKey } } };
		}
		const localModel = {
			root: voiceComponentPath(voiceHome, "model", model),
			files: { encoder: pick("encoder."), decoder: pick("decoder."), joiner: pick("joiner."), tokens: pick("tokens.") },
		};
		return { root, request: { ...request, model: localModel } };
	}

	private launch(root: string, type: "start" | "start-desktop"): void {
		const workerPath = this.options.workerPath ?? fileURLToPath(VOICE_WORKER_URL);
		// The worker runs from the runtime directory, never the user's project.
		const child = (this.options.spawn ?? spawnVoiceWorker)(process.execPath, [workerPath], {
			cwd: root,
			shell: false,
			windowsHide: true,
			detached: false,
			stdio: ["pipe", "pipe", "pipe"],
			env: voiceWorkerEnv(this.options.env ?? process.env),
		});
		this.child = child;
		this.retired = undefined;
		let buffered = "";
		// Pipe chunks can end inside a multibyte character; the decoder holds the
		// partial bytes until the rest arrives.
		const decoder = new StringDecoder("utf8");
		const onStdout = (chunk: unknown) => {
			buffered += typeof chunk === "string" ? chunk : decoder.write(chunk as Buffer);
			let newline: number;
			while ((newline = buffered.indexOf("\n")) !== -1) {
				const line = buffered.slice(0, newline);
				buffered = buffered.slice(newline + 1);
				const message = ++this.lines <= MAX_LINES && line.length <= MAX_LINE ? parseWorkerLine(line) : undefined;
				if (message) this.onMessage(message, type);
				else this.abort("protocol");
			}
			if (buffered.length > MAX_LINE) this.abort("protocol");
		};
		// stderr is drained so the worker never blocks on it, and then dropped:
		// native libraries may print paths or device names there.
		const onStderr = () => {};
		child.stdout?.on("data", onStdout);
		child.stderr?.on("data", onStderr);
		child.stdin?.on("error", () => {});
		child.once("error", () => {
			/* Node emits close after spawn errors; keep waiting */
		});
		child.once("close", (code) => {
			child.stdout?.removeListener("data", onStdout);
			child.stderr?.removeListener("data", onStderr);
			this.clearTimers();
			this.child = undefined;
			// Not a crash: startTake() launches a new child for the waiting take.
			if (this.retired && this.currentState === "starting" && code === 0 && !this.outcome) return this.retired.resolve();
			this.outcome ??= { error: fail("worker-exited") };
			this.setState("finished");
			this.finished.resolve();
			this.closed.resolve();
		});
	}

	private onMessage(message: WorkerMessage, type: "start" | "start-desktop"): void {
		if (this.outcome) return;
		switch (message.type) {
			case "recording":
				if (this.currentState !== "starting") return this.abort("protocol");
				this.setState("recording");
				this.arm((this.options.maxRecordingMs ?? VOICE_SESSION_DEFAULTS.maxRecordingMs) + RECORDING_MARGIN_MS);
				this.recording.resolve();
				return;
			case "transcribing":
				// Sent after stop(), or on its own when the recording limit is reached.
				if (this.currentState === "recording") this.enterTranscribing();
				else if (this.currentState !== "transcribing") this.abort("protocol");
				return;
			case "partial":
				// Live text so far; only meaningful while recording. Without a
				// callback (the TUI) partials are dropped, never an error.
				if (this.currentState === "recording") this.options.onPartial?.(message.text);
				return;
			case "level":
				if (this.currentState === "recording") this.options.onLevel?.(message.level);
				return;
			case "result":
				if (this.currentState !== "transcribing") return this.abort("protocol");
				this.outcome = message.text.trim() ? { transcript: { text: message.text.trim(), truncated: message.truncated } } : { error: fail("no-speech") };
				if (type === "start-desktop" && !this.options.provider && "transcript" in this.outcome) {
					this.clearTimers();
					this.setState("finished");
					this.finished.resolve();
					return;
				}
				this.endWorker(this.options.exitGraceMs ?? VOICE_SESSION_DEFAULTS.exitGraceMs);
				return;
			case "error":
				this.outcome = { error: fail(message.code) };
				this.endWorker(this.options.exitGraceMs ?? VOICE_SESSION_DEFAULTS.exitGraceMs);
		}
	}

	private enterTranscribing(): void {
		this.setState("transcribing");
		this.arm(this.options.transcribeTimeoutMs ?? VOICE_SESSION_DEFAULTS.transcribeTimeoutMs);
	}

	// Records a failure and kills the worker at once.
	private abort(code: VoiceSessionErrorCode): void {
		if (this.outcome) return;
		this.outcome = { error: fail(code) };
		this.kill();
	}

	// The worker exits by itself after its final message or a cancel; it is
	// killed only if it is still running after the grace period.
	private endWorker(graceMs: number): void {
		this.clearTimers();
		this.child?.stdin?.end();
		this.exitTimer = unref(setTimeout(() => this.kill(), graceMs));
	}

	private arm(ms: number): void {
		if (this.timer) clearTimeout(this.timer);
		this.timer = unref(
			setTimeout(() => {
				this.outcome = { error: fail("timeout") };
				this.kill();
			}, ms),
		);
	}

	private clearTimers(): void {
		if (this.timer) clearTimeout(this.timer);
		if (this.exitTimer) clearTimeout(this.exitTimer);
		this.timer = this.exitTimer = undefined;
	}

	private kill(): void {
		this.clearTimers();
		try {
			this.child?.kill("SIGKILL");
		} catch {
			// close still follows; keep waiting for it.
		}
	}

	private send(message: Record<string, unknown>): void {
		try {
			this.child?.stdin?.write(`${JSON.stringify(message)}\n`);
		} catch {
			// A worker that cannot be written to is gone; close settles the session.
		}
	}
}

export function createVoiceSession(options: VoiceSessionOptions): VoiceSession {
	return new VoiceSession(options);
}
