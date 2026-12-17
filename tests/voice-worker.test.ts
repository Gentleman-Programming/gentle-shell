import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";

// The voice worker (S1-S3) runs in its own process; here its entry function is
// driven in-process with fake capture and recognizer modules, so no native code
// or microphone is ever touched. The installed files it validates are real
// files in an owned scratch directory under tmp/.

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const { runVoiceWorker } = createRequire(import.meta.url)("../scripts/voice-worker.cjs");

const SCHEMA = "gentle.voice/v1";
const SHERPA_ENTRY = "node_modules/sherpa-onnx-node/non-streaming-asr.js";
const CPAL_ENTRY = "node_modules/node-cpal/index.js";
const PULSE_ENTRY = "node_modules/node-cpal/backend-pulseaudio.js";
const PULSE_NATIVE = "node_modules/node-cpal/bin/backend-pulseaudio/linux-x64/index.node";
const NATIVE = "node_modules/sherpa-onnx-linux-x64/sherpa-onnx.node";
const uid = typeof process.getuid === "function" ? process.getuid() : undefined;

interface Install {
	runtimeRoot: string;
	modelRoot: string;
	modelFiles: Record<string, { name: string; size: number; sha256: string }>;
}

function install(t: test.TestContext): Install {
	const base = join(repoRoot, "tmp");
	mkdirSync(base, { recursive: true });
	const dir = mkdtempSync(join(base, "voice-worker-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const runtimeRoot = join(dir, "runtime");
	for (const file of [SHERPA_ENTRY, CPAL_ENTRY, NATIVE, PULSE_ENTRY, PULSE_NATIVE]) {
		mkdirSync(dirname(join(runtimeRoot, file)), { recursive: true });
		writeFileSync(join(runtimeRoot, file), `// ${file}\n`);
	}
	const modelRoot = join(dir, "model");
	mkdirSync(modelRoot);
	const modelFiles: Install["modelFiles"] = {};
	for (const [role, name] of [["encoder", "encoder.int8.onnx"], ["decoder", "decoder.int8.onnx"], ["joiner", "joiner.int8.onnx"], ["tokens", "tokens.txt"]]) {
		const data = Buffer.from(`${role} weights`);
		writeFileSync(join(modelRoot, name), data);
		modelFiles[role] = { name, size: data.length, sha256: createHash("sha256").update(data).digest("hex") };
	}
	return { runtimeRoot, modelRoot, modelFiles };
}

function startRequest(paths: Install, overrides: Record<string, unknown> = {}) {
	return {
		schema: SCHEMA,
		type: "start",
		target: "linux-x64",
		maxRecordingMs: 120_000,
		numThreads: 2,
		runtime: { root: paths.runtimeRoot, files: [SHERPA_ENTRY, CPAL_ENTRY, NATIVE] },
		model: { root: paths.modelRoot, files: paths.modelFiles },
		...overrides,
	};
}

interface FakeStream {
	options: { config: { sampleRate: number; channels: number; sampleFormat: string }; onData(data: ArrayBufferView): void; onError(error: unknown): void; autoStart: boolean };
	closes: number;
	close(): Promise<void>;
}

interface FakeOptions {
	device?: unknown;
	defaults?: { sampleRate: number; channels: number; sampleFormat: string };
	formats?: string[];
	loadError?: string;
	recognizerError?: string;
	decodeError?: string;
	text?: string;
}

function harness(t: test.TestContext, fake: FakeOptions = {}, io: Record<string, unknown> = {}) {
	const paths = install(t);
	const input = new EventEmitter();
	const messages: Array<Record<string, unknown>> = [];
	const raw: string[] = [];
	const loaded: string[] = [];
	const streams: FakeStream[] = [];
	const recognizers: Array<{ config: any; waves: Array<{ sampleRate: number; samples: Float32Array }>; decodes: number }> = [];
	let exitCode: number | undefined;
	const convenience = {
		getDefaultInputDevice: () => ("device" in fake ? fake.device : { deviceId: "default-input" }),
		getDefaultInputConfig: () => fake.defaults ?? { sampleRate: 48000, channels: 2, sampleFormat: "i16" },
		getSupportedFormats: () => fake.formats ?? ["i16"],
		createInputStream: async (options: FakeStream["options"]) => {
			const stream: FakeStream = { options, closes: 0, close: async () => void stream.closes++ };
			streams.push(stream);
			return stream;
		},
	};
	class OfflineRecognizer {
		config: any;
		waves: Array<{ sampleRate: number; samples: Float32Array }> = [];
		decodes = 0;
		constructor(config: unknown) {
			if (fake.recognizerError) throw new Error(fake.recognizerError);
			this.config = config;
			recognizers.push(this);
		}
		createStream() {
			return { acceptWaveform: (wave: { sampleRate: number; samples: Float32Array }) => this.waves.push(wave) };
		}
		decode() {
			this.decodes++;
			if (fake.decodeError) throw new Error(fake.decodeError);
		}
		getResult() {
			return { text: fake.text ?? "  hello world  " };
		}
	}
	const done: Promise<void> = runVoiceWorker({
		input,
		write: (line: string) => {
			raw.push(line);
			messages.push(JSON.parse(line));
		},
		exit: (code: number) => {
			exitCode = code;
		},
		loadModule: (file: string) => {
			loaded.push(file);
			if (fake.loadError) throw new Error(fake.loadError);
			if (file === join(paths.runtimeRoot, ...SHERPA_ENTRY.split("/"))) return { OfflineRecognizer };
			if ([CPAL_ENTRY, PULSE_ENTRY].some((entry) => file === join(paths.runtimeRoot, ...entry.split("/")))) return { convenience };
			throw new Error(`unexpected module ${file}`);
		},
		platform: "linux",
		arch: "x64",
		nodeVersion: "22.12.0",
		uid,
		...io,
	});
	const send = (message: unknown) => input.emit("data", `${typeof message === "string" ? message : JSON.stringify(message)}\n`);
	const waitFor = async (predicate: () => boolean, label = "condition") => {
		for (let i = 0; i < 500 && !predicate(); i++) await new Promise((resolve) => setTimeout(resolve, 2));
		assert.ok(predicate(), `timed out waiting for ${label}; messages: ${JSON.stringify(messages)}`);
	};
	const types = () => messages.map((message) => message.type);
	return { paths, input, messages, raw, loaded, streams, recognizers, done, send, waitFor, types, exitCode: () => exitCode };
}

const interleaved = (frames: number, channels: number, value: (frame: number, channel: number) => number) => {
	const data = new Int16Array(frames * channels);
	for (let frame = 0; frame < frames; frame++) for (let channel = 0; channel < channels; channel++) data[frame * channels + channel] = value(frame, channel);
	return data;
};

test("WSL uses the shipped PulseAudio backend without loading ALSA", async (t) => {
	const h = harness(t, {}, { kernelRelease: "6.18-microsoft-standard-WSL2" });
	h.send(startRequest(h.paths));
	await h.waitFor(() => h.types().includes("recording"));
	h.send({ schema: SCHEMA, type: "cancel" });
	await h.done;
	assert.deepEqual(h.loaded, [join(h.paths.runtimeRoot, PULSE_ENTRY)]);
	assert.equal(h.streams[0].closes, 1);
});

test("ordinary Linux keeps the default capture backend", async (t) => {
	const h = harness(t, {}, { kernelRelease: "6.8.0-generic" });
	h.send(startRequest(h.paths));
	await h.waitFor(() => h.types().includes("recording"));
	h.send({ schema: SCHEMA, type: "cancel" });
	await h.done;
	assert.deepEqual(h.loaded, [join(h.paths.runtimeRoot, CPAL_ENTRY)]);
});

test("WSL refuses an incomplete PulseAudio backend before native loading", async (t) => {
	const h = harness(t, {}, { kernelRelease: "6.18-microsoft-standard-WSL2" });
	rmSync(join(h.paths.runtimeRoot, PULSE_NATIVE));
	h.send(startRequest(h.paths));
	await h.done;
	assert.deepEqual(h.loaded, []);
	assert.deepEqual(h.messages, [{ schema: SCHEMA, type: "error", code: "runtime-invalid" }]);
	assert.equal(h.exitCode(), 1);
});

test("records multichannel audio, resamples it to 16 kHz mono and closes its retained stream once on stop", async (t) => {
	const worker = harness(t);
	worker.send(startRequest(worker.paths));
	await worker.waitFor(() => worker.types().includes("recording"));
	const [stream] = worker.streams;
	assert.deepEqual(stream!.options.config, { sampleRate: 48000, channels: 2, sampleFormat: "i16" });
	assert.equal(stream!.options.autoStart, true);

	// Left at half scale, right silent: the mono downmix is a quarter scale.
	stream!.options.onData(interleaved(4800, 2, (_frame, channel) => (channel === 0 ? 16384 : 0)));
	stream!.options.onData(interleaved(4800, 2, (_frame, channel) => (channel === 0 ? 16384 : 0)));
	worker.send({ schema: SCHEMA, type: "stop" });
	await worker.done;
	stream!.options.onData(interleaved(4800, 2, () => 32767));

	assert.deepEqual(worker.types(), ["recording", "transcribing", "result"]);
	assert.deepEqual(worker.messages.at(-1), { schema: SCHEMA, type: "result", text: "hello world", truncated: false });
	assert.equal(stream!.closes, 1);
	assert.equal(worker.exitCode(), 0);
	const config = worker.recognizers[0]!.config;
	assert.equal(config.modelConfig.modelType, "nemo_transducer");
	assert.equal(config.modelConfig.transducer.encoder, join(worker.paths.modelRoot, "encoder.int8.onnx"));
	assert.equal(config.modelConfig.tokens, join(worker.paths.modelRoot, "tokens.txt"));
	assert.deepEqual(config.featConfig, { sampleRate: 16000, featureDim: 80 });
	const [wave] = worker.recognizers[0]!.waves;
	assert.equal(wave!.sampleRate, 16000);
	assert.equal(wave!.samples.length, 3200);
	assert.ok(wave!.samples.every((sample) => Math.abs(sample - 0.25) < 1e-6));
});

test("prefers float input and transcribes on its own when the recording limit is reached", async (t) => {
	const worker = harness(t, { defaults: { sampleRate: 8000, channels: 1, sampleFormat: "i16" }, formats: ["i16", "f32"] });
	worker.send(startRequest(worker.paths, { maxRecordingMs: 1000 }));
	await worker.waitFor(() => worker.types().includes("recording"));
	const [stream] = worker.streams;
	assert.equal(stream!.options.config.sampleFormat, "f32");
	stream!.options.onData(new Float32Array(6000).fill(0.5));
	stream!.options.onData(new Float32Array(6000).fill(0.5));
	await worker.done;
	assert.deepEqual(worker.types(), ["recording", "transcribing", "result"]);
	assert.equal(worker.messages.at(-1)!.truncated, true);
	// 8000 samples kept at 8 kHz, upsampled to one second at 16 kHz.
	assert.equal(worker.recognizers[0]!.waves[0]!.samples.length, 16000);
	assert.equal(stream!.closes, 1);
});

test("cancel closes capture, discards the audio and reports nothing", async (t) => {
	const worker = harness(t);
	worker.send(startRequest(worker.paths));
	await worker.waitFor(() => worker.types().includes("recording"));
	const [stream] = worker.streams;
	stream!.options.onData(interleaved(9600, 2, () => 1000));
	worker.send({ schema: SCHEMA, type: "cancel" });
	await worker.done;
	stream!.options.onData(interleaved(9600, 2, () => 1000));
	worker.send({ schema: SCHEMA, type: "stop" });
	assert.deepEqual(worker.types(), ["recording"]);
	assert.equal(worker.recognizers.length, 0, "the recognizer is never created for a cancelled session");
	assert.ok(!worker.loaded.some((file) => file.endsWith("non-streaming-asr.js")));
	assert.equal(stream!.closes, 1);
	assert.equal(worker.exitCode(), 0);
});

test("a closed stdin ends the session like a cancel", async (t) => {
	const worker = harness(t);
	worker.send(startRequest(worker.paths));
	await worker.waitFor(() => worker.types().includes("recording"));
	worker.input.emit("end");
	await worker.done;
	assert.deepEqual(worker.types(), ["recording"]);
	assert.equal(worker.streams[0]!.closes, 1);
});

test("rejects malformed and unknown requests before loading anything", async (t) => {
	const cases: Array<(paths: Install) => unknown> = [
		() => "not json",
		(paths) => ({ ...startRequest(paths), extra: true }),
		(paths) => startRequest(paths, { runtime: { root: "relative/runtime", files: [SHERPA_ENTRY, CPAL_ENTRY] } }),
		(paths) => startRequest(paths, { runtime: { root: paths.runtimeRoot, files: [SHERPA_ENTRY] } }),
		(paths) => startRequest(paths, { runtime: { root: paths.runtimeRoot, files: [SHERPA_ENTRY, CPAL_ENTRY, "../outside.js"] } }),
		(paths) => startRequest(paths, { target: "win32-arm64" }),
		(paths) => startRequest(paths, { stopOnSilence: "yes" }),
		(paths) => startRequest(paths, { maxRecordingMs: 10 }),
		() => ({ schema: SCHEMA, type: "stop" }),
	];
	for (const [index, request] of cases.entries()) {
		await t.test(`case ${index}`, async (st) => {
			const worker = harness(st);
			worker.send(request(worker.paths));
			await worker.done;
			assert.deepEqual(worker.messages, [{ schema: SCHEMA, type: "error", code: "invalid-request" }]);
			assert.deepEqual(worker.loaded, []);
			assert.equal(worker.exitCode(), 1);
		});
	}
});

test("refuses runtime links, missing runtime files and a foreign target before native loading", async (t) => {
	const cases: Array<[string, (paths: Install) => Record<string, unknown> | void, string]> = [
		["symlinked runtime file", (paths) => {
			rmSync(join(paths.runtimeRoot, NATIVE));
			symlinkSync(join(paths.modelRoot, "tokens.txt"), join(paths.runtimeRoot, NATIVE));
		}, "runtime-invalid"],
		["missing runtime file", (paths) => rmSync(join(paths.runtimeRoot, CPAL_ENTRY)), "runtime-invalid"],
		["other target", () => ({ target: "darwin-arm64" }), "runtime-invalid"],
	];
	for (const [name, tamper, code] of cases) {
		await t.test(name, async (st) => {
			const worker = harness(st);
			const overrides = (tamper(worker.paths) as Record<string, unknown> | undefined) ?? {};
			worker.send(startRequest(worker.paths, overrides));
			await worker.done;
			assert.deepEqual(worker.messages, [{ schema: SCHEMA, type: "error", code }]);
			assert.deepEqual(worker.loaded, []);
		});
	}
});

test("reports native load failures by code only, never their private detail", async (t) => {
	for (const [fake, code] of [[{ loadError: "dlopen failed: /home/someone/.secret/voice/sherpa-onnx.node TOKEN=abc" }, "runtime-load"], [{ recognizerError: "cannot read /home/someone/model" }, "model-load"]] as const) {
		await t.test(code, async (st) => {
			const worker = harness(st, fake);
			worker.send(startRequest(worker.paths));
			if (code === "model-load") {
				// The recognizer is loaded only after stop.
				await worker.waitFor(() => worker.types().includes("recording"));
				worker.streams[0]!.options.onData(interleaved(4800, 2, () => 1000));
				worker.send({ schema: SCHEMA, type: "stop" });
			}
			await worker.done;
			assert.deepEqual(worker.messages.at(-1), { schema: SCHEMA, type: "error", code });
			assert.deepEqual(worker.types(), code === "model-load" ? ["recording", "transcribing", "error"] : ["error"]);
			assert.ok(!worker.raw.join("").includes("someone"));
			assert.ok(!worker.raw.join("").includes(worker.paths.runtimeRoot));
		});
	}
});

test("reports a missing microphone, an unusable format and empty audio", async (t) => {
	const cases: Array<[FakeOptions, string, boolean]> = [
		[{ device: null }, "no-input-device", false],
		[{ defaults: { sampleRate: 48000, channels: 1, sampleFormat: "i64" }, formats: ["i64"] }, "unsupported-input", false],
		[{}, "empty-audio", true],
	];
	for (const [fake, code, stop] of cases) {
		await t.test(code, async (st) => {
			const worker = harness(st, fake);
			worker.send(startRequest(worker.paths));
			if (stop) {
				await worker.waitFor(() => worker.types().includes("recording"));
				worker.streams[0]!.options.onData(interleaved(100, 2, () => 1000));
				worker.send({ schema: SCHEMA, type: "stop" });
			}
			await worker.done;
			assert.deepEqual(worker.messages.at(-1), { schema: SCHEMA, type: "error", code });
			assert.equal(worker.exitCode(), 1);
			for (const stream of worker.streams) assert.equal(stream.closes, 1);
		});
	}
});

// node-cpal reports stream errors as CpalError objects with a string code.
const cpalError = (code: string, message: string) => Object.assign(new Error(message), { code });

test("a buffer underrun or overrun keeps capturing and the dictation is still transcribed", async (t) => {
	const worker = harness(t);
	worker.send(startRequest(worker.paths));
	await worker.waitFor(() => worker.types().includes("recording"));
	const [stream] = worker.streams;
	// WASAPI reports one before the first buffer on some devices; others may report one between buffers.
	stream!.options.onError(cpalError("XRUN", "A buffer underrun or overrun occurred."));
	stream!.options.onData(interleaved(4800, 2, () => 16384));
	stream!.options.onError(cpalError("XRUN", "A buffer underrun or overrun occurred."));
	stream!.options.onData(interleaved(4800, 2, () => 16384));
	worker.send({ schema: SCHEMA, type: "stop" });
	await worker.done;
	assert.deepEqual(worker.types(), ["recording", "transcribing", "result"]);
	assert.equal(worker.messages.at(-1)!.text, "hello world");
	assert.equal(worker.recognizers[0]!.waves[0]!.samples.length, 3200);
	assert.equal(stream!.closes, 1);
	assert.equal(worker.exitCode(), 0);
});

test("any other stream error ends the session with capture", async (t) => {
	for (const error of [cpalError("DEVICE_NOT_AVAILABLE", "The requested audio device is not available."), cpalError("OTHER", "backend failure"), new Error("no code"), undefined]) {
		await t.test(String(error?.message), async (st) => {
			const worker = harness(st);
			worker.send(startRequest(worker.paths));
			await worker.waitFor(() => worker.types().includes("recording"));
			const [stream] = worker.streams;
			stream!.options.onData(interleaved(4800, 2, () => 16384));
			stream!.options.onError(error);
			await worker.done;
			assert.deepEqual(worker.messages.at(-1), { schema: SCHEMA, type: "error", code: "capture" });
			assert.equal(worker.exitCode(), 1);
			assert.equal(stream!.closes, 1);
			assert.equal(worker.recognizers.length, 0);
		});
	}
});

test("refuses to run on Node older than 22", async (t) => {
	const worker = harness(t, {}, { nodeVersion: "20.18.0" });
	await worker.done;
	assert.deepEqual(worker.messages, [{ schema: SCHEMA, type: "error", code: "node-version" }]);
	assert.deepEqual(worker.loaded, []);
});

// --- capture before model verification (T4) -----------------------------------

const isSherpa = (file: string) => file.endsWith("non-streaming-asr.js");
const isCpal = (file: string) => file.endsWith(join("node-cpal", "index.js"));
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

// Reads model files through streams that deliver nothing until released, so a
// test controls exactly when model verification can finish.
function gatedReads() {
	let release!: () => void;
	const gate = new Promise<void>((resolve) => { release = resolve; });
	const opened: string[] = [];
	const openRead = (file: string) => {
		opened.push(file);
		return Readable.from((async function* () {
			await gate;
			yield readFileSync(file);
		})());
	};
	return { openRead, opened, release };
}

test("capture opens and reports recording before the model is verified; sherpa loads only after stop and verification", async (t) => {
	const reads = gatedReads();
	const worker = harness(t, {}, { openRead: reads.openRead });
	worker.send(startRequest(worker.paths));
	await worker.waitFor(() => worker.types().includes("recording"));
	assert.equal(worker.streams.length, 1, "capture is open");
	assert.equal(worker.loaded.length, 1);
	assert.ok(isCpal(worker.loaded[0]!), "only node-cpal is loaded while recording");
	// Recording is reported before verification starts; the first digest read
	// opens asynchronously while recording, so wait for it instead of racing
	// the model tree walk (#2435).
	await worker.waitFor(() => reads.opened.length >= 1, "model digests are streamed while recording");
	// Audio captured during verification is kept.
	worker.streams[0]!.options.onData(interleaved(4800, 2, (_frame, channel) => (channel === 0 ? 16384 : 0)));
	worker.send({ schema: SCHEMA, type: "stop" });
	await worker.waitFor(() => worker.types().includes("transcribing"));
	await settle();
	assert.equal(worker.streams[0]!.closes, 1, "capture stops at once on stop");
	assert.ok(!worker.loaded.some(isSherpa), "no sherpa load before every digest matched");
	assert.equal(worker.recognizers.length, 0);
	reads.release();
	await worker.done;
	assert.deepEqual(worker.types(), ["recording", "transcribing", "result"]);
	assert.ok(isSherpa(worker.loaded[1]!));
	assert.equal(reads.opened.length, 4, "every model file was hashed");
	assert.equal(worker.recognizers[0]!.waves[0]!.samples.length, 1600);
	assert.equal(worker.exitCode(), 0);
});

test("a model digest mismatch found while recording closes capture, reports model-invalid and never loads sherpa", async (t) => {
	const worker = harness(t);
	writeFileSync(join(worker.paths.modelRoot, "joiner.int8.onnx"), "JOINER weights");
	worker.send(startRequest(worker.paths));
	await worker.done;
	assert.deepEqual(worker.messages, [{ schema: SCHEMA, type: "recording" }, { schema: SCHEMA, type: "error", code: "model-invalid" }]);
	assert.equal(worker.streams[0]!.closes, 1);
	assert.ok(!worker.loaded.some(isSherpa));
	assert.equal(worker.recognizers.length, 0);
	assert.equal(worker.exitCode(), 1);
});

test("an invalid model tree is reported while recording and never loads sherpa", async (t) => {
	const worker = harness(t);
	symlinkSync(worker.paths.runtimeRoot, join(worker.paths.modelRoot, "linked"));
	worker.send(startRequest(worker.paths));
	await worker.done;
	assert.deepEqual(worker.types(), ["recording", "error"]);
	assert.equal(worker.messages.at(-1)!.code, "model-invalid");
	assert.ok(!worker.loaded.some(isSherpa));
});

test("a mismatch found after stop reports model-invalid instead of a transcript", async (t) => {
	const reads = gatedReads();
	const worker = harness(t, {}, { openRead: reads.openRead });
	writeFileSync(join(worker.paths.modelRoot, "joiner.int8.onnx"), "JOINER weights");
	worker.send(startRequest(worker.paths));
	await worker.waitFor(() => worker.types().includes("recording"));
	worker.streams[0]!.options.onData(interleaved(4800, 2, () => 1000));
	worker.send({ schema: SCHEMA, type: "stop" });
	await worker.waitFor(() => worker.types().includes("transcribing"));
	reads.release();
	await worker.done;
	assert.deepEqual(worker.messages.at(-1), { schema: SCHEMA, type: "error", code: "model-invalid" });
	assert.ok(!worker.loaded.some(isSherpa));
	assert.equal(worker.recognizers.length, 0);
});

test("cancel during model verification discards everything, stops hashing and never loads sherpa", async (t) => {
	const reads = gatedReads();
	const worker = harness(t, {}, { openRead: reads.openRead });
	worker.send(startRequest(worker.paths));
	await worker.waitFor(() => worker.types().includes("recording"));
	worker.streams[0]!.options.onData(interleaved(4800, 2, () => 1000));
	// Cancel must interrupt a digest that is actually in flight: wait for the
	// first model read to open, otherwise an early cancel is indistinguishable
	// from verification that never started (#2435).
	await worker.waitFor(() => reads.opened.length === 1, "the first digest read is in flight");
	worker.send({ schema: SCHEMA, type: "cancel" });
	await worker.done;
	reads.release();
	await settle();
	worker.send({ schema: SCHEMA, type: "stop" });
	await settle();
	assert.deepEqual(worker.types(), ["recording"]);
	assert.equal(worker.streams[0]!.closes, 1);
	assert.ok(!worker.loaded.some(isSherpa));
	assert.equal(reads.opened.length, 1, "no further model file is opened after cancel");
	assert.equal(worker.exitCode(), 0);
});

test("the recording limit during verification transcribes once the model is verified", async (t) => {
	const reads = gatedReads();
	const worker = harness(t, { defaults: { sampleRate: 8000, channels: 1, sampleFormat: "f32" }, formats: ["f32"] }, { openRead: reads.openRead });
	worker.send(startRequest(worker.paths, { maxRecordingMs: 1000 }));
	await worker.waitFor(() => worker.types().includes("recording"));
	worker.streams[0]!.options.onData(new Float32Array(9000).fill(0.5));
	await worker.waitFor(() => worker.types().includes("transcribing"));
	assert.ok(!worker.loaded.some(isSherpa));
	reads.release();
	await worker.done;
	assert.deepEqual(worker.messages.at(-1), { schema: SCHEMA, type: "result", text: "hello world", truncated: true });
});

for (const cap of [10_000, 120_000]) {
	test(`Desktop stops after ten seconds of initial silence (limit: ${cap} ms)`, async (t) => {
		const h = harness(t, { text: "" });
		h.send(startRequest(h.paths, { stopOnSilence: true, partials: true, maxRecordingMs: cap }));
		await h.waitFor(() => h.types().includes("recording"));
		const stream = h.streams[0]!;
		stream.options.onData(new Int16Array((48000 * 10 - 1) * 2).fill(12));
		assert.equal(stream.closes, 0);
		stream.options.onData(new Int16Array(2));
		assert.equal(stream.closes, 1);
		await h.done;
		assert.deepEqual(h.types(), ["recording", "transcribing", "result"]);
		assert.deepEqual(h.messages.at(-1), { schema: SCHEMA, type: "result", text: "", truncated: cap === 10_000 });
		assert.equal(h.exitCode(), 0);
	});
}

test("Desktop restarts the silence interval on speech and stops mid-buffer", async (t) => {
	const rate = 16000;
	const h = harness(t, { defaults: { sampleRate: rate, channels: 1, sampleFormat: "f32" } });
	h.send(startRequest(h.paths, { stopOnSilence: true }));
	await h.waitFor(() => h.types().includes("recording"));
	const stream = h.streams[0]!;
	const audio = new Float32Array(rate * 20 - 1);
	audio.fill(0.1, rate * 9, rate * 10);
	stream.options.onData(audio.subarray(0, rate * 9 + 37));
	stream.options.onData(audio.subarray(rate * 9 + 37));
	assert.equal(stream.closes, 0);
	// The first sample completes ten quiet seconds. Ignore the loud tail and late callbacks.
	stream.options.onData(new Float32Array(512).fill(0.2, 1));
	stream.options.onData(new Float32Array(512).fill(0.2));
	assert.equal(stream.closes, 1);
	await h.done;
	assert.deepEqual(h.types(), ["recording", "transcribing", "result"]);
	assert.deepEqual(h.messages.at(-1), { schema: SCHEMA, type: "result", text: "hello world", truncated: false });
	const samples = h.recognizers[0]!.waves[0]!.samples;
	assert.equal(samples[rate * 9], Math.fround(0.1));
	assert.equal(samples.length, rate * 20);
	assert.equal(samples.at(-1), 0);
	assert.equal(h.exitCode(), 0);
});

test("terminal recording with partials stays open through ten seconds of silence", async (t) => {
	const h = harness(t, { text: "" });
	h.send(startRequest(h.paths, { partials: true }));
	await h.waitFor(() => h.types().includes("recording"));
	const stream = h.streams[0]!;
	stream.options.onData(new Int16Array(48000 * 10 * 2));
	assert.deepEqual(h.types(), ["recording"]);
	assert.equal(stream.closes, 0);
	h.send({ schema: SCHEMA, type: "stop" });
	await h.done;
	assert.equal(stream.closes, 1);
	assert.deepEqual(h.types(), ["recording", "transcribing", "result"]);
	assert.deepEqual(h.messages.at(-1), { schema: SCHEMA, type: "result", text: "", truncated: false });
	assert.equal(h.exitCode(), 0);
});

// ---- Live partials (S3): chunked re-decode while recording ----

test("partials flag emits live partial decodes while recording and still finishes on stop", async (t) => {
	const h = harness(t, { text: "hola parcial" });
	h.send({ ...startRequest(h.paths), partials: true });
	await h.waitFor(() => h.types().includes("recording"));
	h.streams[0]!.options.onData(interleaved(48000 * 3, 2, () => 1000));
	for (let i = 0; i < 4000 && !h.types().includes("partial"); i++) await new Promise((r) => setTimeout(r, 2));
	assert.ok(h.types().includes("partial"), `partial emitted; messages: ${JSON.stringify(h.messages)}`);
	assert.equal(h.messages.find((m) => m.type === "partial")!.text, "hola parcial");
	h.send({ schema: SCHEMA, type: "stop" });
	await h.done;
	assert.equal(h.messages[h.messages.length - 1]!.type, "result");
	assert.equal(h.exitCode(), 0);
});

test("without the partials flag the worker never emits partial messages", async (t) => {
	const h = harness(t);
	h.send(startRequest(h.paths));
	await h.waitFor(() => h.types().includes("recording"));
	h.streams[0]!.options.onData(interleaved(48000 * 3, 2, () => 1000));
	await new Promise((r) => setTimeout(r, 3200));
	assert.ok(!h.types().includes("partial"), "no partials without the flag");
	h.send({ schema: SCHEMA, type: "cancel" });
	await h.done;
});

test("a failing partial decode keeps the session alive until the final decode", async (t) => {
	const h = harness(t, { decodeError: "boom" });
	h.send({ ...startRequest(h.paths), partials: true });
	await h.waitFor(() => h.types().includes("recording"));
	h.streams[0]!.options.onData(interleaved(48000 * 3, 2, () => 1000));
	await new Promise((r) => setTimeout(r, 3200));
	assert.ok(!h.types().includes("error"), "a partial failure must not end the session");
	h.send({ schema: SCHEMA, type: "stop" });
	await h.done;
	assert.deepEqual(h.messages[h.messages.length - 1], { schema: SCHEMA, type: "error", code: "decode" });
});

test("Desktop exits instead of keeping a worker whose stream failed to close", async (t) => {
	const h = harness(t);
	h.send(startRequest(h.paths, { type: "start-desktop", partials: true }));
	await h.waitFor(() => h.types().includes("recording"));
	h.streams[0]!.options.onData(interleaved(6000, 2, () => 1000));
	h.streams[0]!.close = async () => { throw new Error("private device detail"); };
	h.send({ schema: SCHEMA, type: "stop" });
	await h.done;
	assert.deepEqual(h.messages.at(-1), { schema: SCHEMA, type: "error", code: "capture" });
	assert.equal(h.exitCode(), 1);
});

test("a warm Desktop worker still rejects a changed model before decoding again", async (t) => {
	const h = harness(t);
	const start = startRequest(h.paths, { type: "start-desktop", partials: true });
	h.send(start);
	await h.waitFor(() => h.types().includes("recording"));
	h.streams[0]!.options.onData(interleaved(6000, 2, () => 1000));
	h.send({ schema: SCHEMA, type: "stop" });
	await h.waitFor(() => h.types().includes("result"));
	const tokens = join(h.paths.modelRoot, "tokens.txt");
	writeFileSync(tokens, Buffer.alloc(readFileSync(tokens).length));
	h.send(start);
	await h.done;
	assert.equal(h.messages.at(-1)!.code, "model-invalid");
	assert.deepEqual(h.streams.map(stream => stream.closes), [1, 1]);
	assert.equal(h.recognizers[0]!.decodes, 1);
});

test("Desktop opens each take separately but constructs one recognizer", async (t) => {
	const h = harness(t);
	const start = startRequest(h.paths, { type: "start-desktop", partials: true });
	for (const i of [0, 1]) {
		h.send(start);
		await h.waitFor(() => h.types().filter(type => type === "recording").length === i + 1);
		if (i) {
			h.streams[0]!.options.onData(interleaved(6000, 2, () => 900));
			h.streams[0]!.options.onError({ code: "late" });
		}
		h.streams[i]!.options.onData(interleaved(6000, 2, () => 1000 + i));
		h.send({ schema: SCHEMA, type: "stop" });
		await h.waitFor(() => h.types().filter(type => type === "result").length === i + 1);
		assert.deepEqual(h.streams.map(stream => stream.closes), Array(i + 1).fill(1));
	}
	assert.equal(h.recognizers.length, 1);
	assert.deepEqual(h.recognizers[0]!.waves.map(w => [w.samples.length, w.samples[0]]), [[2000, 1000 / 32768], [2000, 1001 / 32768]]);
	h.input.emit("end");
	await h.done;
	assert.equal(h.exitCode(), 0);
});
