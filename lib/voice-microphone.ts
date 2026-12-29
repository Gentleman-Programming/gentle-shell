import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { VOICE_TARGETS, voiceRuntimeManifest, type VoiceRuntimeManifest, type VoiceTarget } from "./voice-artifacts.ts";
import { readVoiceComponentStatus, resolveVoiceHome, voiceComponentPath } from "./voice-install.ts";
import { VOICE_SESSION_DEFAULTS, VOICE_WORKER_SCHEMA, VOICE_WORKER_URL, VoiceSessionError, WORKER_ERROR_CODES, voiceWorkerEnv, spawnVoiceWorker, type VoiceSessionOptions, type VoiceWorkerChild } from "./voice-session.ts";

// Lists the microphones and tests one (S14), each in its own short-lived
// scripts/voice-worker.cjs process, so nothing native is loaded into Gentle AI
// and no recognizer is loaded at all. A test keeps no audio.

export interface VoiceMicrophone {
	id: string;
	name: string;
	default: boolean;
}

export interface VoiceMicrophoneOptions extends Pick<VoiceSessionOptions, "target" | "voiceHome" | "env" | "spawn" | "workerPath" | "exitGraceMs"> {
	target: VoiceTarget;
	manifest?: VoiceRuntimeManifest;
	// How long the worker may take to list the microphones or to open one.
	timeoutMs?: number;
}

export interface VoiceMicrophoneTestOptions extends VoiceMicrophoneOptions {
	// The chosen microphone; the system default when absent.
	microphone?: string;
	onOpen(): void;
	// How loud the speech is, from 0 (none) to 10, each time it changes.
	onLevel(level: number): void;
}

export interface VoiceMicrophoneTest {
	// Settles once the microphone is closed; rejects when the test failed.
	done: Promise<void>;
	stop(): void;
}

const TIMEOUT_MS = 10_000;
const MAX_LINE = 64 * 1024;

const isMicrophone = (value: unknown): value is VoiceMicrophone => {
	if (typeof value !== "object" || value === null || Object.keys(value).length !== 3) return false;
	const { id, name, default: isDefault } = value as Record<string, unknown>;
	return typeof id === "string" && id.length > 0 && typeof name === "string" && typeof isDefault === "boolean";
};

function parseLine(line: string): Record<string, unknown> | undefined {
	try {
		const value: unknown = JSON.parse(line);
		if (typeof value !== "object" || value === null) return undefined;
		const record = value as Record<string, unknown>;
		return record.schema === VOICE_WORKER_SCHEMA ? record : undefined;
	} catch {
		return undefined;
	}
}

interface Run {
	done: Promise<void>;
	stop(): void;
}

// Runs one worker request until its process closes. `onMessage` returns false
// for a message that does not belong to the request.
function runWorker(options: VoiceMicrophoneOptions, message: Record<string, unknown>, onMessage: (message: Record<string, unknown>, ready: () => void) => boolean): Run {
	const graceMs = options.exitGraceMs ?? VOICE_SESSION_DEFAULTS.exitGraceMs;
	let child: VoiceWorkerChild | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let failure: VoiceSessionError | undefined;
	let ending = false;
	const kill = () => {
		try {
			child?.kill("SIGKILL");
		} catch {
			// close still follows; keep waiting for it.
		}
	};
	const send = (value: Record<string, unknown>) => {
		try {
			child?.stdin?.write(`${JSON.stringify({ schema: VOICE_WORKER_SCHEMA, ...value })}\n`);
		} catch {
			// A worker that cannot be written to is gone; close settles the run.
		}
	};
	const end = (error?: VoiceSessionError) => {
		if (ending) return;
		ending = true;
		failure = error;
		clearTimeout(timer);
		child?.stdin?.end();
		timer = setTimeout(kill, graceMs);
	};
	const start = async () => {
		const { target } = options;
		if (!VOICE_TARGETS.includes(target)) throw new VoiceSessionError("unsupported");
		const manifest = options.manifest ?? voiceRuntimeManifest(target);
		const voiceHome = options.voiceHome ?? resolveVoiceHome(options.env);
		const status = await readVoiceComponentStatus({ voiceHome, kind: "runtime", manifest });
		if (ending) return clearTimeout(timer);
		if (status.state !== "installed") throw new VoiceSessionError("not-installed");
		const root = voiceComponentPath(voiceHome, "runtime", manifest);
		await new Promise<void>((resolve) => {
			const worker = (options.spawn ?? spawnVoiceWorker)(process.execPath, [options.workerPath ?? fileURLToPath(VOICE_WORKER_URL)], {
				cwd: root,
				shell: false,
				windowsHide: true,
				detached: false,
				stdio: ["pipe", "pipe", "pipe"],
				env: voiceWorkerEnv(options.env ?? process.env),
			});
			child = worker;
			let buffered = "";
			const decoder = new StringDecoder("utf8");
			worker.stdout?.on("data", (chunk: unknown) => {
				buffered += typeof chunk === "string" ? chunk : decoder.write(chunk as Buffer);
				let newline: number;
				while ((newline = buffered.indexOf("\n")) !== -1) {
					const record = parseLine(buffered.slice(0, newline));
					buffered = buffered.slice(newline + 1);
					if (ending) continue;
					const code = WORKER_ERROR_CODES.find((known) => record?.type === "error" && record.code === known);
					if (code) end(new VoiceSessionError(code));
					else if (!record || !onMessage(record, () => clearTimeout(timer))) end(new VoiceSessionError("protocol"));
				}
				if (buffered.length > MAX_LINE) end(new VoiceSessionError("protocol"));
			});
			// Drained and dropped: native libraries may print paths there.
			worker.stderr?.on("data", () => {});
			worker.stdin?.on("error", () => {});
			worker.once("error", () => {
				/* Node emits close after spawn errors; keep waiting */
			});
			worker.once("close", (code) => {
				clearTimeout(timer);
				// A test ends by itself, cleanly, once its time is up.
				if (!ending && code !== 0) failure = new VoiceSessionError("worker-exited");
				resolve();
			});
			timer = setTimeout(() => end(new VoiceSessionError("timeout")), options.timeoutMs ?? TIMEOUT_MS);
			send({ target, runtime: { root, files: manifest.packages.flatMap((pkg) => pkg.requiredFiles.map((file) => `node_modules/${pkg.name}/${file}`)) }, ...message });
		});
		if (failure) throw failure;
	};
	return {
		done: start(),
		stop: () => {
			if (ending) return;
			send({ type: "stop" });
			end();
		},
	};
}

export async function listVoiceMicrophones(options: VoiceMicrophoneOptions): Promise<VoiceMicrophone[]> {
	let microphones: VoiceMicrophone[] | undefined;
	const run: Run = runWorker(options, { type: "list-microphones" }, (message) => {
		if (message.type !== "microphones" || !Array.isArray(message.microphones) || !message.microphones.every(isMicrophone)) return false;
		microphones = message.microphones;
		run.stop();
		return true;
	});
	await run.done;
	if (!microphones) throw new VoiceSessionError("worker-exited");
	return microphones;
}

export function testVoiceMicrophone(options: VoiceMicrophoneTestOptions): VoiceMicrophoneTest {
	const { microphone, onOpen, onLevel } = options;
	return runWorker(options, { type: "test-microphone", ...(microphone ? { microphone } : {}) }, ({ type, level }, ready) => {
		if (type === "recording") {
			ready();
			onOpen();
			return true;
		}
		if (type !== "level" || typeof level !== "number" || !Number.isInteger(level) || level < 0 || level > 10) return false;
		onLevel(level);
		return true;
	});
}
