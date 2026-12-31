import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { VOICE_TARGETS, type VoiceModelManifest, type VoiceNpmPackage, type VoiceRuntimeManifest, type VoiceTarget } from "../lib/voice-artifacts.ts";
import { DesktopVoiceBridge, type DesktopVoiceUpdate } from "../lib/desktop-rpc-voice.ts";
import { installVoiceModel, installVoiceRuntime, voiceComponentPath, type VoiceFetch } from "../lib/voice-install.ts";
import { createVoiceSession, VOICE_WORKER_SCHEMA, VoiceSessionError, type VoiceSessionOptions, type VoiceSessionState, type VoiceWorkerSpawnOptions } from "../lib/voice-session.ts";
import { listVoiceMicrophones, testVoiceMicrophone } from "../lib/voice-microphone.ts";

// A voice session owns one worker, reusable only by Desktop. Most tests
// replace the process with a scripted fake; the last ones run the real
// scripts/voice-worker.cjs against fake capture and recognizer modules that the
// real installer placed in an owned scratch voice home. No native module,
// microphone or network is used.

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const hostTarget = VOICE_TARGETS.find((target) => target === `${process.platform}-${process.arch}`);

const FAKE_ASR = `exports.OfflineRecognizer = class {
	createStream() { const stream = { samples: 0, acceptWaveform: (wave) => { stream.samples += wave.samples.length; } }; return stream; }
	static async createAsync() { return new this(); }
	async decodeAsync(stream) { return { text: stream.samples > 0 ? " fake transcript " : "" }; }
};
`;
const FAKE_CPAL = `exports.convenience = {
	getDefaultInputDevice: () => ({ deviceId: "fake" }),
	getDefaultInputConfig: () => ({ sampleRate: 16000, channels: 1, sampleFormat: "f32" }),
	getSupportedFormats: () => ["f32"],
	createInputStream: async (options) => {
		const timer = setInterval(() => options.onData(new Float32Array(1600).fill(0.1)), 5);
		return { close: async () => clearInterval(timer) };
	},
};
`;

function tarball(files: Record<string, string>): Buffer {
	const blocks: Buffer[] = [];
	for (const [name, content] of Object.entries(files)) {
		const data = Buffer.from(content);
		const header = Buffer.alloc(512);
		header.write(`package/${name}`, 0);
		header.write("0000644\0", 100);
		header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124);
		header.fill(0x20, 148, 156);
		header.write("0", 156);
		header.write("ustar\0", 257);
		let sum = 0;
		for (const byte of header) sum += byte;
		header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
		blocks.push(header, data, Buffer.alloc((512 - (data.length % 512)) % 512));
	}
	blocks.push(Buffer.alloc(1024));
	return gzipSync(Buffer.concat(blocks));
}

interface Fixture {
	voiceHome: string;
	target: VoiceTarget;
	manifests: { model: VoiceModelManifest; runtime: VoiceRuntimeManifest };
}

// Installs a fake runtime and model through the real installer, so status,
// markers and layout are exactly what /gentle:voice will find.
async function installFixture(t: test.TestContext, target: VoiceTarget, cpal = FAKE_CPAL): Promise<Fixture> {
	const base = join(repoRoot, "tmp");
	mkdirSync(base, { recursive: true });
	const dir = mkdtempSync(join(base, "voice-session-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const voiceHome = join(dir, "voice");
	const bodies = new Map<string, Buffer>();
	const pkg = (name: string, files: Record<string, string>): VoiceNpmPackage => {
		const data = tarball(files);
		const tarballUrl = `https://registry.npmjs.org/${name}/-/${name}-0.0.0.tgz`;
		bodies.set(tarballUrl, data);
		return {
			name,
			version: "0.0.0",
			license: "MIT",
			tarball: tarballUrl,
			size: data.length,
			integrity: `sha512-${createHash("sha512").update(data).digest("base64")}`,
			unpackedSize: Object.values(files).reduce((sum, content) => sum + Buffer.byteLength(content), 0),
			fileCount: Object.keys(files).length,
			requiredFiles: Object.keys(files),
		};
	};
	const runtime: VoiceRuntimeManifest = {
		id: `test-runtime-${target}`,
		target,
		packages: [pkg("sherpa-onnx-node", { "package.json": "{}", "non-streaming-asr.js": FAKE_ASR }), pkg("node-cpal", { "package.json": "{}", "index.js": cpal })],
		redirects: [],
	};
	const model: VoiceModelManifest = { id: "test-model", revision: "test", baseUrl: "https://huggingface.co/test", files: [], redirects: [] };
	for (const name of ["encoder.int8.onnx", "decoder.int8.onnx", "joiner.int8.onnx", "tokens.txt"]) {
		const data = Buffer.from(`fake ${name}`);
		bodies.set(`${model.baseUrl}/${name}`, data);
		model.files.push({ name, size: data.length, sha256: createHash("sha256").update(data).digest("hex") });
	}
	const fetch: VoiceFetch = async (url) => {
		const body = bodies.get(url);
		return body ? new Response(new Uint8Array(body), { status: 200, headers: { "content-length": String(body.length) } }) : new Response(null, { status: 404 });
	};
	await installVoiceRuntime({ voiceHome, target, manifest: runtime, fetch });
	await installVoiceModel({ voiceHome, manifest: model, fetch });
	return { voiceHome, target, manifests: { model, runtime } };
}

// A scripted worker: records what it is sent and exits when its stdin ends,
// unless told to hang so only a kill can end it.
class FakeWorker extends EventEmitter {
	stdin = new PassThrough();
	stdout = new EventEmitter();
	stderr = new EventEmitter();
	received: Array<Record<string, unknown>> = [];
	signals: string[] = [];
	hang = false;
	exited = false;

	constructor() {
		super();
		this.stdin.setEncoding("utf8");
		let buffered = "";
		this.stdin.on("data", (chunk: string) => {
			buffered += chunk;
			for (let newline; (newline = buffered.indexOf("\n")) !== -1; buffered = buffered.slice(newline + 1)) this.received.push(JSON.parse(buffered.slice(0, newline)));
		});
		this.stdin.on("end", () => {
			if (!this.hang) this.exit();
		});
	}

	kill(signal: string): boolean {
		this.signals.push(signal);
		setImmediate(() => this.exit());
		return true;
	}

	exit(code = 0): void {
		if (this.exited) return;
		this.exited = true;
		setImmediate(() => this.emit("close", code, null));
	}

	say(message: Record<string, unknown>): void {
		this.line(JSON.stringify({ schema: VOICE_WORKER_SCHEMA, ...message }));
	}

	line(text: string): void {
		this.stdout.emit("data", `${text}\n`);
	}
}

function scripted(fixture: Fixture, options: Partial<VoiceSessionOptions> = {}) {
	const workers: FakeWorker[] = [];
	const launches: Array<{ executable: string; args: string[]; options: VoiceWorkerSpawnOptions }> = [];
	const states: VoiceSessionState[] = [];
	const session = createVoiceSession({
		target: fixture.target,
		voiceHome: fixture.voiceHome,
		manifests: fixture.manifests,
		workerPath: "/fixed/voice-worker.cjs",
		exitGraceMs: 20,
		env: { HOME: "/home/someone", SECRET_TOKEN: "abc", NODE_OPTIONS: "--require /evil.js", PATH: "/usr/bin" },
		onStateChange: (state) => states.push(state),
		spawn: (executable, args, spawnOptions) => {
			launches.push({ executable, args, options: spawnOptions });
			const worker = new FakeWorker();
			workers.push(worker);
			return worker;
		},
		...options,
	});
	const worker = () => workers[0]!;
	const until = async (predicate: () => boolean) => {
		for (let i = 0; i < 500 && !predicate(); i++) await new Promise((resolve) => setTimeout(resolve, 2));
		assert.ok(predicate(), "timed out waiting for the session");
	};
	return { session, workers, launches, states, worker, until };
}

async function rejectsWith(promise: Promise<unknown>, code: string) {
	await assert.rejects(promise, (error: unknown) => error instanceof VoiceSessionError && error.code === code);
}

test("does nothing until start, and a missing install never launches a worker", async (t) => {
	const base = join(repoRoot, "tmp");
	mkdirSync(base, { recursive: true });
	const dir = mkdtempSync(join(base, "voice-session-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const voiceHome = join(dir, "voice");
	const fixture: Fixture = { voiceHome, target: "linux-x64", manifests: undefined as never };
	const run = scripted(fixture, { manifests: undefined });
	assert.equal(run.session.state, "idle");
	assert.equal(existsSync(voiceHome), false);
	await rejectsWith(run.session.start(), "not-installed");
	assert.equal(run.session.state, "finished");
	assert.equal(run.launches.length, 0);
	assert.equal(existsSync(voiceHome), false);
	await rejectsWith(run.session.start(), "invalid-state");

	for (const [options, code] of [[{ nodeVersion: "20.18.0" }, "node-version"], [{ target: "win32-arm64" as VoiceTarget }, "unsupported"]] as const) {
		const other = scripted(fixture, { manifests: undefined, ...options });
		await rejectsWith(other.session.start(), code);
		assert.equal(other.launches.length, 0);
	}
});

test("records, stops and returns the transcript from a fixed, scrubbed worker launch", async (t) => {
	const fixture = await installFixture(t, "linux-x64");
	const run = scripted(fixture);
	const started = run.session.start();
	await run.until(() => run.workers.length === 1 && run.worker().received.length === 1);

	const [launch] = run.launches;
	assert.equal(launch!.executable, process.execPath);
	assert.deepEqual(launch!.args, ["/fixed/voice-worker.cjs"]);
	const runtimeRoot = voiceComponentPath(fixture.voiceHome, "runtime", fixture.manifests.runtime);
	assert.equal(launch!.options.cwd, runtimeRoot);
	assert.equal(launch!.options.shell, false);
	assert.equal(launch!.options.detached, false);
	assert.deepEqual(Object.keys(launch!.options.env).sort(), ["GENTLE_PI_AGENTS_CHILD", "HOME", "NODE_NO_WARNINGS"]);

	const request = run.worker().received[0] as any;
	assert.equal(request.type, "start");
	assert.equal(request.runtime.root, runtimeRoot);
	assert.deepEqual(request.runtime.files, ["node_modules/sherpa-onnx-node/package.json", "node_modules/sherpa-onnx-node/non-streaming-asr.js", "node_modules/node-cpal/package.json", "node_modules/node-cpal/index.js"]);
	assert.equal(request.model.root, voiceComponentPath(fixture.voiceHome, "model", fixture.manifests.model));
	assert.deepEqual(request.model.files.encoder, fixture.manifests.model.files[0]);
	assert.equal(request.maxRecordingMs, 120_000);

	run.worker().say({ type: "recording" });
	await started;
	assert.equal(run.session.state, "recording");
	const stopped = run.session.stop();
	assert.deepEqual(run.worker().received.at(-1), { schema: VOICE_WORKER_SCHEMA, type: "stop" });
	run.worker().say({ type: "transcribing" });
	run.worker().say({ type: "result", text: "  dictated text ", truncated: false });
	assert.deepEqual(await stopped, { text: "dictated text", truncated: false });
	assert.deepEqual(run.worker().signals, []);
	assert.deepEqual(run.states, ["starting", "recording", "transcribing", "finished"]);
});

test("cancel discards the transcript, ignores late results and leaves no worker", async (t) => {
	const fixture = await installFixture(t, "linux-x64");

	await t.test("while recording, from a worker that must be killed", async () => {
		const run = scripted(fixture);
		const started = run.session.start();
		await run.until(() => run.workers.length === 1);
		run.worker().say({ type: "recording" });
		await started;
		run.worker().hang = true;
		await run.session.cancel();
		assert.deepEqual(run.worker().received.at(-1), { schema: VOICE_WORKER_SCHEMA, type: "cancel" });
		assert.deepEqual(run.worker().signals, ["SIGKILL"]);
		assert.equal(run.worker().exited, true);
		run.worker().say({ type: "result", text: "late", truncated: false });
		await rejectsWith(run.session.stop(), "cancelled");
		assert.equal(run.session.state, "finished");
	});

	await t.test("after the result arrived but before the worker exited", async () => {
		const run = scripted(fixture);
		const started = run.session.start();
		await run.until(() => run.workers.length === 1);
		run.worker().say({ type: "recording" });
		await started;
		run.worker().hang = true;
		const stopped = run.session.stop();
		run.worker().say({ type: "transcribing" });
		run.worker().say({ type: "result", text: "do not keep", truncated: false });
		await run.session.cancel();
		await rejectsWith(stopped, "cancelled");
	});

	await t.test("while starting", async () => {
		const run = scripted(fixture);
		const started = run.session.start();
		await run.until(() => run.workers.length === 1);
		await run.session.cancel();
		await rejectsWith(started, "cancelled");
		run.worker().say({ type: "recording" });
		assert.equal(run.session.state, "finished");
		await run.session.dispose();
	});
});

test("an invalid worker response stops the worker", async (t) => {
	const fixture = await installFixture(t, "linux-x64");
	const cases: Array<[string, (worker: FakeWorker) => void]> = [
		["not json", (worker) => worker.line("{oops")],
		["unknown type", (worker) => worker.say({ type: "progress" })],
		["extra field", (worker) => worker.say({ type: "recording", path: "/home/someone" })],
		["wrong schema", (worker) => worker.line(JSON.stringify({ schema: "other", type: "recording" }))],
		["unknown error code", (worker) => worker.say({ type: "error", code: "EACCES /home/someone" })],
		["result before recording", (worker) => worker.say({ type: "result", text: "x", truncated: false })],
		["unterminated oversized line", (worker) => worker.stdout.emit("data", "x".repeat(70 * 1024))],
	];
	for (const [name, misbehave] of cases) {
		await t.test(name, async () => {
			const run = scripted(fixture);
			const started = run.session.start();
			await run.until(() => run.workers.length === 1);
			misbehave(run.worker());
			await rejectsWith(started, "protocol");
			assert.deepEqual(run.worker().signals, ["SIGKILL"]);
		});
	}
});

test("worker failures surface as fixed messages; stderr is never forwarded", async (t) => {
	const fixture = await installFixture(t, "linux-x64");
	const run = scripted(fixture);
	const started = run.session.start();
	await run.until(() => run.workers.length === 1);
	run.worker().stderr.emit("data", `Error: cannot load ${fixture.voiceHome}/runtime TOKEN=abc\n`.repeat(1000));
	run.worker().say({ type: "error", code: "runtime-load" });
	const error = await started.then(() => undefined, (reason: unknown) => reason);
	assert.ok(error instanceof VoiceSessionError);
	assert.equal(error.code, "runtime-load");
	assert.equal(error.message, "The voice runtime could not be loaded on this system.");
	assert.deepEqual(run.worker().signals, []);
});

test("a model-invalid error while recording ends the session and a later stop reports it", async (t) => {
	// The worker verifies the model digests while it records (T4).
	const fixture = await installFixture(t, "linux-x64");
	const run = scripted(fixture);
	const started = run.session.start();
	await run.until(() => run.workers.length === 1);
	run.worker().say({ type: "recording" });
	await started;
	run.worker().say({ type: "error", code: "model-invalid" });
	await run.until(() => run.session.state === "finished");
	await rejectsWith(run.session.stop(), "model-invalid");
	assert.deepEqual(run.states, ["starting", "recording", "finished"]);
	assert.ok(!run.worker().received.some((message) => message.type === "stop"), "no stop is sent to a finished worker");
});

test("timeouts, a silent transcript and an early exit fail cleanly", async (t) => {
	const fixture = await installFixture(t, "linux-x64");

	await t.test("start timeout", async () => {
		const run = scripted(fixture, { startTimeoutMs: 20 });
		await rejectsWith(run.session.start(), "timeout");
		assert.deepEqual(run.workers[0]!.signals, ["SIGKILL"]);
	});

	await t.test("transcribe timeout", async () => {
		const run = scripted(fixture, { transcribeTimeoutMs: 20 });
		const started = run.session.start();
		await run.until(() => run.workers.length === 1);
		run.worker().say({ type: "recording" });
		await started;
		await rejectsWith(run.session.stop(), "timeout");
		assert.deepEqual(run.worker().signals, ["SIGKILL"]);
	});

	await t.test("empty transcript", async () => {
		const run = scripted(fixture);
		const started = run.session.start();
		await run.until(() => run.workers.length === 1);
		run.worker().say({ type: "recording" });
		await started;
		const stopped = run.session.stop();
		run.worker().say({ type: "transcribing" });
		run.worker().say({ type: "result", text: "   ", truncated: false });
		await rejectsWith(stopped, "no-speech");
	});

	await t.test("exit while recording", async () => {
		const run = scripted(fixture);
		const started = run.session.start();
		await run.until(() => run.workers.length === 1);
		run.worker().say({ type: "recording" });
		await started;
		run.worker().exit();
		await run.until(() => run.session.state === "finished");
		await rejectsWith(run.session.stop(), "worker-exited");
	});
});

test("a transcript split inside UTF-8 characters at any byte is decoded exactly", async (t) => {
	const fixture = await installFixture(t, "linux-x64");
	const text = "canción del niño 🎤 añadida";
	const bytes = Buffer.from(`${JSON.stringify({ schema: VOICE_WORKER_SCHEMA, type: "result", text, truncated: false })}\n`);
	for (let split = 1; split < bytes.length; split++) {
		const run = scripted(fixture);
		const started = run.session.start();
		await run.until(() => run.workers.length === 1);
		run.worker().say({ type: "recording" });
		await started;
		const stopped = run.session.stop();
		run.worker().say({ type: "transcribing" });
		run.worker().stdout.emit("data", bytes.subarray(0, split));
		run.worker().stdout.emit("data", bytes.subarray(split));
		assert.deepEqual(await stopped, { text, truncated: false }, `split at byte ${split}`);
	}
});

test("a session forwards the silence opt-in and retains the autonomous transcript", async (t) => {
	const fixture = await installFixture(t, "linux-x64");
	const run = scripted(fixture, { stopOnSilence: true });
	const started = run.session.start();
	await run.until(() => run.workers.length === 1);
	run.worker().say({ type: "recording" });
	await started;
	run.worker().say({ type: "transcribing" });
	run.worker().say({ type: "result", text: "finished", truncated: false });
	run.worker().exit();
	await run.until(() => run.session.state === "finished");
	assert.deepEqual(await run.session.stop(), { text: "finished", truncated: false });
	assert.equal(run.worker().received[0]!.stopOnSilence, true);
});

test("a transcript produced by the recording limit is returned by a later stop", async (t) => {
	const fixture = await installFixture(t, "linux-x64");
	const run = scripted(fixture, { maxRecordingMs: 1000 });
	const started = run.session.start();
	await run.until(() => run.workers.length === 1);
	assert.equal((run.worker().received[0] as any).maxRecordingMs, 1000);
	run.worker().say({ type: "recording" });
	await started;
	run.worker().say({ type: "transcribing" });
	run.worker().say({ type: "result", text: "cut short", truncated: true });
	run.worker().exit();
	await run.until(() => run.session.state === "finished");
	assert.deepEqual(await run.session.stop(), { text: "cut short", truncated: true });
});

test("the real worker process records and transcribes through fake installed modules", { skip: !hostTarget && "no pinned voice target for this host" }, async (t) => {
	const fixture = await installFixture(t, hostTarget!);
	const session = createVoiceSession({ target: fixture.target, voiceHome: fixture.voiceHome, manifests: fixture.manifests, startTimeoutMs: 10_000, transcribeTimeoutMs: 10_000 });
	await session.start();
	assert.equal(session.state, "recording");
	await new Promise((resolve) => setTimeout(resolve, 150));
	assert.deepEqual(await session.stop(), { text: "fake transcript", truncated: false });
	assert.equal(session.state, "finished");

	const cancelled = createVoiceSession({ target: fixture.target, voiceHome: fixture.voiceHome, manifests: fixture.manifests, startTimeoutMs: 10_000 });
	await cancelled.start();
	await cancelled.cancel();
	assert.equal(cancelled.state, "finished");
	await rejectsWith(cancelled.stop(), "cancelled");
});

test("the real Desktop worker resumes after a recording limit and cancels the next take", { skip: !hostTarget }, async (t) => {
	const fixture = await installFixture(t, hostTarget!);
	let finished!: () => void;
	const limited = new Promise<void>(resolve => { finished = resolve; });
	const session = createVoiceSession({
		target: fixture.target,
		voiceHome: fixture.voiceHome,
		manifests: fixture.manifests,
		onStateChange: state => { if (state === "finished") finished(); },
	});
	t.after(() => session.dispose());
	await session.startDesktop(1000);
	await limited;
	assert.deepEqual(await session.stop(), { text: "fake transcript", truncated: true });
	await session.startDesktop(120000);
	await session.cancel();
	await rejectsWith(session.stop(), "cancelled");
	assert.equal(session.canResume(fixture.target), false);
});

test("Desktop reuses one child across takes, refreshes the limit and disposes the idle worker", async (t) => {
	const fixture = await installFixture(t, "linux-x64");
	const partials: string[] = [];
	const run = scripted(fixture, { onPartial: text => partials.push(text) });
	for (const i of [0, 1]) {
		const limit = (i + 1) * 1000;
		const starting = run.session.startDesktop(limit);
		await run.until(() => run.worker()?.received.length === 2 * i + 1);
		const worker = run.worker();
		assert.equal(worker.received.at(-1)!.type, "start-desktop");
		assert.equal(worker.received.at(-1)!.maxRecordingMs, limit);
		worker.say({ type: "recording" });
		await starting;
		worker.say({ type: "partial", text: String(i) });
		const stopping = run.session.stop();
		worker.say({ type: "result", text: String(i), truncated: false });
		assert.deepEqual(await stopping, { text: String(i), truncated: false });
		assert.equal(run.session.canResume(fixture.target), true);
	}
	assert.deepEqual(partials, ["0", "1"]);
	assert.equal(run.launches.length, 1);
	await run.session.dispose();
	assert.equal(run.worker().exited, true);
});

// A worker whose microphone failed to close exits by itself after its result, so
// the next take can start while that worker is still on its way out.
async function firstDesktopTake(run: ReturnType<typeof scripted>) {
	const starting = run.session.startDesktop(1000);
	await run.until(() => run.worker()?.received.length === 1);
	run.worker().say({ type: "recording" });
	await starting;
	const stopping = run.session.stop();
	run.worker().say({ type: "result", text: "first", truncated: false });
	assert.deepEqual(await stopping, { text: "first", truncated: false });
}

for (const moment of ["before", "after"] as const) {
	test(`Desktop starts a new worker when the previous one exits ${moment} the next request reaches it`, async (t) => {
		const fixture = await installFixture(t, "linux-x64");
		const run = scripted(fixture);
		await firstDesktopTake(run);
		const starting = run.session.startDesktop(2000);
		starting.catch(() => {});
		if (moment === "after") await run.until(() => run.worker().received.length === 3);
		run.worker().exited = true;
		run.worker().emit("close", 0, null);
		await run.until(() => run.workers[1]?.received.length === 1);
		const next = run.workers[1]!;
		assert.equal(next.received[0]!.type, "start-desktop");
		assert.equal(next.received[0]!.maxRecordingMs, 2000);
		next.say({ type: "recording" });
		await starting;
		const stopping = run.session.stop();
		next.say({ type: "result", text: "second", truncated: false });
		assert.deepEqual(await stopping, { text: "second", truncated: false });
		assert.deepEqual(run.states, ["starting", "recording", "transcribing", "finished", "starting", "recording", "transcribing", "finished"]);
		assert.equal(run.session.canResume(fixture.target), true);
		await run.session.dispose();
		assert.equal(next.exited, true);
	});
}

test("a warm worker that crashes, or a new one that exits at once, still fails the take", async (t) => {
	const fixture = await installFixture(t, "linux-x64");
	const run = scripted(fixture);
	await firstDesktopTake(run);
	const starting = run.session.startDesktop(1000);
	starting.catch(() => {});
	await run.until(() => run.worker().received.length === 3);
	run.worker().exit(1);
	await rejectsWith(starting, "worker-exited");
	assert.equal(run.workers.length, 1);

	const fresh = scripted(fixture);
	const first = fresh.session.startDesktop(1000);
	first.catch(() => {});
	await fresh.until(() => fresh.worker()?.received.length === 1);
	fresh.worker().exit();
	await rejectsWith(first, "worker-exited");
	assert.equal(fresh.workers.length, 1);
});

test("cancelling while the previous worker is still exiting starts no other", async (t) => {
	const fixture = await installFixture(t, "linux-x64");
	const run = scripted(fixture);
	await firstDesktopTake(run);
	const starting = run.session.startDesktop(1000);
	starting.catch(() => {});
	await run.until(() => run.worker().received.length === 3);
	await run.session.cancel();
	await rejectsWith(starting, "cancelled");
	assert.equal(run.workers.length, 1);
});

test("the Desktop bridge delivers back-to-back takes from real workers whose microphone fails to close", { skip: !hostTarget }, async (t) => {
	const cpal = FAKE_CPAL.replace("close: async () => clearInterval(timer)", `close: async () => {
			clearInterval(timer);
			throw Object.assign(new Error("Device does not support pausing"), { code: "UNSUPPORTED_OPERATION" });
		}`);
	assert.notEqual(cpal, FAKE_CPAL);
	const fixture = await installFixture(t, hostTarget!, cpal);
	const [platform, arch] = hostTarget!.split("-") as [string, string];
	const bridge = new DesktopVoiceBridge({
		probe: () => ({ platform, arch, glibcVersion: "2.39" }),
		readStatus: async () => ({
			voiceHome: fixture.voiceHome,
			model: { kind: "model", state: "installed", path: "model" },
			runtime: { kind: "runtime", state: "installed", path: "runtime" },
		}),
		maxRecordingMinutes: () => 1,
		createSession: (options) => createVoiceSession({ ...options, voiceHome: fixture.voiceHome, manifests: fixture.manifests }),
	});
	t.after(() => bridge.reset());
	const transcripts: string[] = [];
	const errors: string[] = [];
	const starts: unknown[] = [];
	let finish!: () => void;
	const finished = new Promise<void>((resolve) => { finish = resolve; });
	bridge.attach({} as never);
	bridge.wire((_event, data) => {
		const update = data as unknown as DesktopVoiceUpdate;
		if (update.error) {
			errors.push(update.error);
			finish();
		}
		// Let some audio arrive before stopping.
		if (update.recording && update.partial === undefined) setTimeout(() => void bridge.handle("voice_stop", {}), 100);
		if (!update.transcript) return;
		transcripts.push(update.transcript.text);
		// The next take starts the moment the text arrives.
		if (transcripts.length === 3) finish();
		else void bridge.handle("voice_start", {}).then((answer) => starts.push(answer));
	});
	starts.push(await bridge.handle("voice_start", {}));
	await finished;
	assert.deepEqual(errors, []);
	assert.deepEqual(transcripts, ["fake transcript", "fake transcript", "fake transcript"]);
	assert.deepEqual(starts, Array(3).fill({ ok: true, data: { ok: true } }));
});

// ---- Live partials (S3) ----

test("onPartial forwards live partials and the start request enables them", async (t) => {
	const fixture = await installFixture(t, "linux-x64");
	const partials: string[] = [];
	const run = scripted(fixture, { onPartial: (text) => partials.push(text) });
	const starting = run.session.start();
	await run.until(() => run.workers.length === 1);
	run.worker().say({ type: "recording" });
	await starting;
	assert.equal(run.worker().received[0]!.stopOnSilence, undefined);
	assert.equal(run.worker().received[0]!.partials, true);
	run.worker().say({ type: "partial", text: "hola" });
	run.worker().say({ type: "partial", text: "hola mundo" });
	await run.until(() => partials.length === 2);
	assert.deepEqual(partials, ["hola", "hola mundo"]);
	const stopping = run.session.stop();
	run.worker().say({ type: "transcribing" });
	run.worker().say({ type: "result", text: "hola mundo", truncated: false });
	assert.deepEqual(await stopping, { text: "hola mundo", truncated: false });
});

test("partial messages without a callback are ignored and many partial lines do not abort the protocol", async (t) => {
	const fixture = await installFixture(t, "linux-x64");
	const run = scripted(fixture);
	const starting = run.session.start();
	await run.until(() => run.workers.length === 1);
	run.worker().say({ type: "recording" });
	await starting;
	assert.equal(run.worker().received[0]!.partials, false);
	for (let i = 0; i < 40; i++) run.worker().say({ type: "partial", text: `p${i}` });
	const stopping = run.session.stop();
	run.worker().say({ type: "transcribing" });
	run.worker().say({ type: "result", text: "final", truncated: false });
	assert.deepEqual(await stopping, { text: "final", truncated: false });
});

test("onLevel receives the voice level and a malformed one ends the session", async (t) => {
	const fixture = await installFixture(t, "linux-x64");
	const levels: number[] = [];
	const run = scripted(fixture, { onPartial: () => {}, onLevel: (level) => levels.push(level) });
	const starting = run.session.startDesktop(1000);
	await run.until(() => run.worker()?.received.length === 1);
	run.worker().say({ type: "recording" });
	await starting;
	run.worker().say({ type: "level", level: 7 });
	run.worker().say({ type: "level", level: 0 });
	assert.deepEqual(levels, [7, 0]);
	run.worker().say({ type: "level", level: 11 });
	await rejectsWith(run.session.stop(), "protocol");
	assert.deepEqual(levels, [7, 0]);
});

test("a ten-minute dictation never runs out of live partials and levels", async (t) => {
	const fixture = await installFixture(t, "linux-x64");
	let partials = 0;
	const run = scripted(fixture, { onPartial: () => partials++ });
	const starting = run.session.startDesktop(1000);
	await run.until(() => run.worker()?.received.length === 1);
	run.worker().say({ type: "recording" });
	await starting;
	// One every 300 ms, the worker's pace.
	for (let i = 0; i < 2000; i++) run.worker().say({ type: "partial", text: "word" });
	// And a voice level every 100 ms.
	for (let i = 0; i < 6000; i++) run.worker().say({ type: "level", level: i % 11 });
	const stopping = run.session.stop();
	run.worker().say({ type: "result", text: "word", truncated: false });
	assert.deepEqual(await stopping, { text: "word", truncated: false });
	assert.equal(partials, 2000);
	await run.session.cancel();
});

test("each take sends the vocabulary as it is then, and none when it is empty", async (t) => {
	const fixture = await installFixture(t, "linux-x64");
	let vocabulary: string[] = [];
	const run = scripted(fixture, { vocabulary: () => vocabulary });
	for (const [take, words] of [[], ["engram"]].entries()) {
		vocabulary = words;
		const starting = run.session.startDesktop(1000);
		await run.until(() => run.worker()?.received.filter((message) => message.type === "start-desktop").length === take + 1);
		assert.deepEqual(run.worker().received.at(-1)!.vocabulary, take ? ["engram"] : undefined);
		run.worker().say({ type: "recording" });
		await starting;
		const stopping = run.session.stop();
		run.worker().say({ type: "transcribing" });
		run.worker().say({ type: "result", text: "ok", truncated: false });
		await stopping;
	}
	await run.session.cancel();
});

test("each take sends the microphone chosen then, and none for the default", async (t) => {
	const fixture = await installFixture(t, "linux-x64");
	let microphone: string | undefined;
	const run = scripted(fixture, { microphone: () => microphone });
	for (const [take, id] of [undefined, "webcam"].entries()) {
		microphone = id;
		const starting = run.session.startDesktop(1000);
		await run.until(() => run.worker()?.received.filter((message) => message.type === "start-desktop").length === take + 1);
		assert.equal(run.worker().received.at(-1)!.microphone, id);
		run.worker().say({ type: "recording" });
		await starting;
		const stopping = run.session.stop();
		run.worker().say({ type: "transcribing" });
		run.worker().say({ type: "result", text: "ok", truncated: false });
		await stopping;
	}
	await run.session.cancel();
});

// ---- Listing and testing microphones (S14) ----

function microphoneRun(fixture: Fixture) {
	const workers: FakeWorker[] = [];
	const environments: NodeJS.ProcessEnv[] = [];
	const options = {
		target: fixture.target,
		voiceHome: fixture.voiceHome,
		manifest: fixture.manifests.runtime,
		workerPath: "/fixed/voice-worker.cjs",
		exitGraceMs: 20,
		env: { HOME: "/home/someone", SECRET_TOKEN: "abc" },
		spawn: (_executable: string, _args: string[], spawnOptions: VoiceWorkerSpawnOptions) => {
			environments.push(spawnOptions.env);
			const worker = new FakeWorker();
			workers.push(worker);
			return worker;
		},
	};
	const until = async (predicate: () => boolean) => {
		for (let i = 0; i < 500 && !predicate(); i++) await new Promise((resolve) => setTimeout(resolve, 2));
		assert.ok(predicate(), "timed out waiting for the worker");
	};
	return { options, workers, environments, until };
}

test("the microphone list comes from a worker that then exits", async (t) => {
	const run = microphoneRun(await installFixture(t, "linux-x64"));
	const listing = listVoiceMicrophones(run.options);
	await run.until(() => run.workers[0]?.received.length === 1);
	assert.equal(run.workers[0]!.received[0]!.type, "list-microphones");
	assert.equal(run.environments[0]!.SECRET_TOKEN, undefined);
	const microphones = [{ id: "a", name: "Headset", default: true }];
	run.workers[0]!.say({ type: "microphones", microphones });
	assert.deepEqual(await listing, microphones);
	assert.equal(run.workers[0]!.exited, true);
});

test("a malformed, failed or silent listing rejects and leaves no worker", async (t) => {
	const fixture = await installFixture(t, "linux-x64");
	const cases: Array<[string, (worker: FakeWorker) => void]> = [
		["protocol", (worker) => worker.say({ type: "microphones", microphones: [{ id: "a" }] })],
		["no-input-device", (worker) => worker.say({ type: "error", code: "no-input-device" })],
		["worker-exited", (worker) => worker.exit()],
		["timeout", () => {}],
	];
	for (const [code, act] of cases) {
		const run = microphoneRun(fixture);
		const listing = listVoiceMicrophones({ ...run.options, timeoutMs: code === "timeout" ? 30 : 5000 });
		const rejected = rejectsWith(listing, code);
		await run.until(() => run.workers[0]?.received.length === 1);
		act(run.workers[0]!);
		await rejected;
		await run.until(() => run.workers[0]!.exited);
	}
});

test("a microphone test reports opening and level, and stop closes the worker", async (t) => {
	const run = microphoneRun(await installFixture(t, "linux-x64"));
	const seen: unknown[] = [];
	const microphoneTest = testVoiceMicrophone({ ...run.options, microphone: "webcam", onOpen: () => seen.push("open"), onLevel: (level) => seen.push(level) });
	await run.until(() => run.workers[0]?.received.length === 1);
	const worker = run.workers[0]!;
	assert.deepEqual([worker.received[0]!.type, worker.received[0]!.microphone], ["test-microphone", "webcam"]);
	worker.say({ type: "recording" });
	worker.say({ type: "level", level: 4 });
	worker.hang = true;
	microphoneTest.stop();
	await microphoneTest.done;
	assert.deepEqual(seen, ["open", 4]);
	assert.equal(worker.received.at(-1)!.type, "stop");
	assert.deepEqual(worker.signals, ["SIGKILL"], "a worker that hangs is killed");
});

test("a microphone test stopped before its worker started opens nothing", async (t) => {
	const run = microphoneRun(await installFixture(t, "linux-x64"));
	const microphoneTest = testVoiceMicrophone({ ...run.options, onOpen: () => {}, onLevel: () => {} });
	microphoneTest.stop();
	await microphoneTest.done;
	assert.equal(run.workers.length, 0);
});

test("a microphone test that fails rejects with its code", async (t) => {
	const run = microphoneRun(await installFixture(t, "linux-x64"));
	const microphoneTest = testVoiceMicrophone({ ...run.options, microphone: "gone", onOpen: () => {}, onLevel: () => {} });
	const rejected = rejectsWith(microphoneTest.done, "microphone-missing");
	await run.until(() => run.workers[0]?.received.length === 1);
	run.workers[0]!.say({ type: "error", code: "microphone-missing" });
	await rejected;
});

test("a TinyASR session needs its own model, sends its request and is not resumed for another engine", async (t) => {
	const fixture = await installFixture(t, "linux-x64");
	const engine = { id: "tinyasr", language: "es" } as const;
	const missing = scripted(fixture, { engine, manifests: { runtime: fixture.manifests.runtime } });
	await rejectsWith(missing.session.start(), "not-installed");
	assert.equal(missing.launches.length, 0);

	const model: VoiceModelManifest = { id: "test-tinyasr", revision: "test", baseUrl: "https://huggingface.co/test", files: [], redirects: [] };
	const bodies = new Map<string, Buffer>();
	for (const name of ["en-es-it-pt.tzf.gz", "silero_vad.onnx.gz"]) {
		const data = Buffer.from(name);
		bodies.set(`${model.baseUrl}/${name}`, data);
		model.files.push({ name, size: data.length, sha256: createHash("sha256").update(data).digest("hex") });
	}
	await installVoiceModel({ voiceHome: fixture.voiceHome, manifest: model, fetch: async (url) => new Response(new Uint8Array(bodies.get(url)!), { status: 200 }) });
	const run = scripted(fixture, { engine, manifests: { runtime: fixture.manifests.runtime, model } });
	const started = run.session.startDesktop(60_000);
	await run.until(() => run.workers.length === 1 && run.worker().received.length === 1);
	const request = run.worker().received[0] as { engine: unknown; model: { files: Record<string, unknown> } };
	assert.deepEqual(request.engine, engine);
	assert.deepEqual(request.model.files, { recognizer: model.files[0], vad: model.files[1] });
	run.worker().say({ type: "recording" });
	await started;
	const stopped = run.session.stop();
	run.worker().say({ type: "transcribing" });
	run.worker().say({ type: "result", text: "hola", truncated: false });
	assert.deepEqual(await stopped, { text: "hola", truncated: false });
	assert.equal(run.session.canResume(fixture.target, engine), true);
	assert.equal(run.session.canResume(fixture.target, { id: "parakeet" }), false);
	assert.equal(run.session.canResume(fixture.target, { id: "tinyasr", language: "en" }), false);
	await run.session.cancel();
});
