import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
	options: { deviceId: string; config: { sampleRate: number; channels: number; sampleFormat: string }; onData(data: ArrayBufferView, info?: { frames: number; callbackTimeNs: bigint; captureTimeNs: bigint }): void; onError(error: unknown): void; autoStart: boolean };
	closes: number;
	close(): Promise<void>;
}

interface FakeOptions {
	device?: unknown;
	devices?: unknown;
	defaults?: { sampleRate: number; channels: number; sampleFormat: string };
	formats?: string[];
	loadError?: string;
	recognizerError?: string;
	decodeError?: string;
	/** Run inside every load and decode, which stay pending until they settle. */
	onLoad?: () => void | Promise<void>;
	onDecode?: () => void | Promise<void>;
	/** A function answers from the samples of the decoded wave. */
	text?: string | ((samples: Float32Array) => string);
}

function harness(t: test.TestContext, fake: FakeOptions = {}, io: Record<string, unknown> = {}) {
	const paths = install(t);
	const input = new EventEmitter();
	// A failed assertion must not leave the session rescheduling partials.
	t.after(() => input.emit("end"));
	// Voice levels arrive between any other messages, so they are kept apart.
	const messages: Array<Record<string, unknown>> = [];
	const levels: number[] = [];
	const raw: string[] = [];
	const loaded: string[] = [];
	const streams: FakeStream[] = [];
	const recognizers: Array<{ config: any; waves: Array<{ sampleRate: number; samples: Float32Array }>; decodes: number; hotwords: Array<string | undefined>; pieces: string | undefined }> = [];
	// Native work in flight: the worker may never have two loads or decodes at once.
	const native = { inFlight: 0, most: 0 };
	const asNative = async <T>(work: () => Promise<T>) => {
		native.most = Math.max(native.most, ++native.inFlight);
		try {
			return await work();
		} finally {
			native.inFlight--;
		}
	};
	t.after(() => assert.ok(native.most <= 1, `${native.most} native calls in flight at once`));
	let exitCode: number | undefined;
	const convenience = {
		getDefaultInputDevice: () => ("device" in fake ? fake.device : { deviceId: "default-input" }),
		getDevices: () => {
			if (fake.devices instanceof Error) throw fake.devices;
			return fake.devices ?? [];
		},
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
		hotwords: Array<string | undefined> = [];
		pieces: string | undefined;
		constructor(config: unknown) {
			this.config = config;
			const { bpeVocab } = (config as any).modelConfig;
			if (bpeVocab) this.pieces = readFileSync(bpeVocab, "utf8");
			recognizers.push(this);
		}
		createStream(hotwords?: string) {
			this.hotwords.push(hotwords);
			const stream = {
				samples: new Float32Array() as Float32Array,
				acceptWaveform: (wave: { sampleRate: number; samples: Float32Array }) => {
					this.waves.push(wave);
					stream.samples = wave.samples;
				},
			};
			return stream;
		}
		decodeAsync(stream: { samples: Float32Array }) {
			return asNative(async () => {
				this.decodes++;
				await fake.onDecode?.();
				await new Promise((resolve) => setImmediate(resolve));
				if (fake.decodeError) throw new Error(fake.decodeError);
				const { text } = fake;
				return { text: typeof text === "function" ? text(stream.samples) : (text ?? "  hello world  ") };
			});
		}
	}
	// Only the non-blocking API exists here: the blocking one would stall capture.
	const sherpa = {
		OfflineRecognizer: {
			createAsync: (config: unknown) => asNative(async () => {
				await fake.onLoad?.();
				await new Promise((resolve) => setImmediate(resolve));
				if (fake.recognizerError) throw new Error(fake.recognizerError);
				return new OfflineRecognizer(config);
			}),
		},
	};
	const done: Promise<void> = runVoiceWorker({
		input,
		write: (line: string) => {
			raw.push(line);
			const message = JSON.parse(line);
			if (message.type === "level") levels.push(message.level);
			else messages.push(message);
		},
		exit: (code: number) => {
			exitCode = code;
		},
		loadModule: (file: string) => {
			loaded.push(file);
			if (fake.loadError) throw new Error(fake.loadError);
			if (file === join(paths.runtimeRoot, ...SHERPA_ENTRY.split("/"))) return sherpa;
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
	const waitFor = async (predicate: () => boolean, label = "condition", attempts = 500) => {
		for (let i = 0; i < attempts && !predicate(); i++) await new Promise((resolve) => setTimeout(resolve, 2));
		assert.ok(predicate(), `timed out waiting for ${label}; messages: ${JSON.stringify(messages)}`);
	};
	const types = () => messages.map((message) => message.type);
	return { paths, input, messages, levels, raw, loaded, streams, recognizers, native, done, send, waitFor, types, exitCode: () => exitCode };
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

for (const [name, code, message] of [
	["a buffer underrun or overrun", "XRUN", "A buffer underrun or overrun occurred."],
	["a full capture queue", "INPUT_OVERFLOW", "Input callback queue is full; audio data was dropped"],
] as const) {
	test(`${name} keeps capturing and the dictation is still transcribed`, async (t) => {
		const worker = harness(t);
		worker.send(startRequest(worker.paths));
		await worker.waitFor(() => worker.types().includes("recording"));
		const [stream] = worker.streams;
		// WASAPI reports an XRUN before the first buffer on some devices; others may report one between buffers.
		stream!.options.onError(cpalError(code, message));
		stream!.options.onData(interleaved(4800, 2, () => 16384));
		stream!.options.onError(cpalError(code, message));
		stream!.options.onData(interleaved(4800, 2, () => 16384));
		assert.equal(stream!.closes, 0, "capture stays open");
		worker.send({ schema: SCHEMA, type: "stop" });
		await worker.done;
		assert.deepEqual(worker.types(), ["recording", "transcribing", "result"]);
		assert.equal(worker.messages.at(-1)!.text, "hello world");
		assert.equal(worker.recognizers[0]!.waves[0]!.samples.length, 3200);
		assert.equal(stream!.closes, 1);
		assert.equal(worker.exitCode(), 0);
	});
}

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

for (const cap of [15_000, 120_000]) {
	test(`Desktop stops after fifteen seconds of initial silence (limit: ${cap} ms)`, async (t) => {
		const h = harness(t, { text: "" });
		h.send(startRequest(h.paths, { stopOnSilence: true, partials: true, maxRecordingMs: cap }));
		await h.waitFor(() => h.types().includes("recording"));
		const stream = h.streams[0]!;
		stream.options.onData(new Int16Array((48000 * 15 - 1) * 2).fill(12));
		assert.equal(stream.closes, 0);
		stream.options.onData(new Int16Array(2));
		assert.equal(stream.closes, 1);
		await h.done;
		assert.deepEqual(h.types(), ["recording", "transcribing", "result"]);
		assert.deepEqual(h.messages.at(-1), { schema: SCHEMA, type: "result", text: "", truncated: cap === 15_000 });
		assert.equal(h.exitCode(), 0);
	});
}

test("Desktop restarts the silence interval on speech and stops mid-buffer", async (t) => {
	const rate = 16000;
	const h = harness(t, { defaults: { sampleRate: rate, channels: 1, sampleFormat: "f32" } });
	h.send(startRequest(h.paths, { stopOnSilence: true }));
	await h.waitFor(() => h.types().includes("recording"));
	const stream = h.streams[0]!;
	const audio = new Float32Array(rate * 25 - 1);
	audio.fill(0.1, rate * 9, rate * 10);
	stream.options.onData(audio.subarray(0, rate * 9 + 37));
	stream.options.onData(audio.subarray(rate * 9 + 37));
	assert.equal(stream.closes, 0);
	// The first sample completes fifteen quiet seconds. Ignore the loud tail and late callbacks.
	stream.options.onData(new Float32Array(512).fill(0.2, 1));
	stream.options.onData(new Float32Array(512).fill(0.2));
	assert.equal(stream.closes, 1);
	await h.done;
	assert.deepEqual(h.types(), ["recording", "transcribing", "result"]);
	// Twenty-five seconds are decoded in four segments, which together hold all the audio.
	assert.deepEqual(h.messages.at(-1), { schema: SCHEMA, type: "result", text: "hello world hello world hello world hello world", truncated: false });
	const samples = h.recognizers[0]!.waves.flatMap((wave) => [...wave.samples]);
	assert.equal(samples[rate * 9], Math.fround(0.1));
	assert.equal(samples.length, rate * 25);
	assert.equal(samples.at(-1), 0);
	assert.equal(h.exitCode(), 0);
});

test("terminal recording with partials stays open through fifteen seconds of silence", async (t) => {
	const h = harness(t, { text: "" });
	h.send(startRequest(h.paths, { partials: true }));
	await h.waitFor(() => h.types().includes("recording"));
	const stream = h.streams[0]!;
	stream.options.onData(new Int16Array(48000 * 15 * 2));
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

// ---- Segmented decoding: every sample decoded once for the final text ----

const RATE = 16000;
const SPEECH = { defaults: { sampleRate: RATE, channels: 1, sampleFormat: "f32" }, formats: ["f32"] };

// Audio between two times of a take, in seconds. Every sample encodes its own
// index in the take, at a quiet level inside the gaps, so a decoded wave shows
// exactly which samples it holds.
const speech = (from: number, to: number, gaps: Array<[number, number]> = []) =>
	Float32Array.from({ length: Math.round((to - from) * RATE) }, (_, at) => {
		const index = Math.round(from * RATE) + at;
		return gaps.some(([start, end]) => index >= start * RATE && index < end * RATE) ? index / 2 ** 30 : 0.25 + index / 2 ** 21;
	});
const span = (samples: Float32Array) => {
	const index = (sample: number) => (sample >= 0.25 ? (sample - 0.25) * 2 ** 21 : sample * 2 ** 30);
	const [first, last] = [index(samples[0]!), index(samples.at(-1)!)];
	assert.equal(last - first + 1, samples.length, "a wave is contiguous audio");
	return `${first}-${last}`;
};
// Checks that the segments behind a text are at most ten seconds each and cover
// the take once, without gaps or overlap; returns where it was cut, in seconds.
const cutsOf = (text: unknown, seconds: number) => {
	const spans = String(text).split(" ").map((part) => part.split("-").map(Number) as [number, number]);
	let next = 0;
	for (const [first, last] of spans) {
		assert.equal(first, next, `contiguous segments: ${text}`);
		assert.ok(last - first + 1 <= RATE * 10, `segments of at most ten seconds: ${text}`);
		next = last + 1;
	}
	assert.equal(next, seconds * RATE, `every sample is covered: ${text}`);
	return spans.slice(1).map(([first]) => first / RATE);
};
const assertCutInside = (cuts: number[], gaps: Array<[number, number]>) => {
	assert.equal(cuts.length, gaps.length, `cuts: ${cuts}`);
	for (const [i, [start, end]] of gaps.entries()) assert.ok(cuts[i]! > start && cuts[i]! < end, `cut ${cuts[i]} inside ${start}-${end}`);
};
const GAPS: Array<[number, number]> = [[7, 7.4], [14, 14.4], [21, 21.4]];

async function segmented(t: test.TestContext, fake: FakeOptions = {}, overrides: Record<string, unknown> = { type: "start-desktop", partials: true }) {
	const h = harness(t, { ...SPEECH, text: span, ...fake });
	const start = startRequest(h.paths, overrides);
	h.send(start);
	await h.waitFor(() => h.types().includes("recording"));
	const partials = () => h.messages.filter((message) => message.type === "partial").map((message) => message.text);
	const stop = async () => {
		h.send({ schema: SCHEMA, type: "stop" });
		await h.waitFor(() => ["result", "error"].includes(String(h.types().at(-1))), "the final message");
		return h.messages.at(-1)!;
	};
	return { h, start, partials, stop };
}

test("a take without partials is decoded at stop in segments cut in the quiet gaps", async (t) => {
	const { h, stop } = await segmented(t, {}, {});
	h.streams[0]!.options.onData(speech(0, 25, GAPS));
	const result = await stop();
	assertCutInside(cutsOf(result.text, 25), GAPS);
	assert.equal(result.truncated, false);
	assert.equal(h.recognizers[0]!.waves.length, 4);
	await h.done;
	assert.equal(h.exitCode(), 0);
});

test("a long live take settles one segment per event loop turn and stop decodes only the rest", async (t) => {
	let turns = 0;
	const seen: number[] = [];
	const { h, partials, stop } = await segmented(t, { onDecode: () => {
		seen.push(turns);
		setImmediate(() => turns++);
	} });
	const { onData } = h.streams[0]!.options;
	onData(speech(0, 5, GAPS));
	await h.waitFor(() => partials().length === 1, "the first partial", 4000);
	assert.deepEqual(cutsOf(partials()[0], 5), []);
	onData(speech(5, 25, GAPS));
	await h.waitFor(() => partials().length === 2, "a partial that caught up", 4000);
	assertCutInside(cutsOf(partials()[1], 25), GAPS);
	assert.equal(new Set(seen).size, seen.length, "the event loop runs between decodes");
	onData(speech(25, 26));

	const { waves } = h.recognizers[0]!;
	const before = waves.length;
	const result = await stop();
	const cuts = cutsOf(result.text, 26);
	assertCutInside(cuts, GAPS);
	assert.deepEqual(waves.slice(before).map((wave) => wave.samples.length), [Math.round((26 - cuts.at(-1)!) * RATE)], "settled audio is not decoded again");
	assert.ok(waves.every((wave) => wave.samples.length <= RATE * 10));
});

test("a segment that fails to settle while recording is decoded again at stop", async (t) => {
	let failures = 0;
	let broken = true;
	const { h, partials, stop } = await segmented(t, { onDecode: () => {
		if (!broken) return;
		failures++;
		throw new Error("boom");
	} });
	h.streams[0]!.options.onData(speech(0, 12, [GAPS[0]!]));
	await h.waitFor(() => failures === 1, "a failed settle", 4000);
	assert.deepEqual(h.types(), ["recording"]);
	broken = false;
	const result = await stop();
	assertCutInside(cutsOf(result.text, 12), [GAPS[0]!]);
	assert.deepEqual(partials(), []);
});

test("quiet audio adds no partial decode but still reaches the final text", async (t) => {
	const { h, partials, stop } = await segmented(t);
	const { onData } = h.streams[0]!.options;
	onData(speech(0, 3));
	await h.waitFor(() => partials().length === 1, "the first partial", 4000);
	onData(speech(3, 6, [[3, 6]]));
	await new Promise((resolve) => setTimeout(resolve, 3200));
	assert.equal(h.recognizers[0]!.decodes, 1);
	onData(speech(6, 8));
	await h.waitFor(() => partials().length === 2, "a partial once speech resumes", 4000);
	assert.deepEqual(cutsOf(partials()[1], 8), []);
	onData(speech(8, 9, [[8, 9]]));
	assert.deepEqual(cutsOf((await stop()).text, 9), []);
});

test("a slow partial decode delays the next one by as long as it took", async (t) => {
	const slowMs = 2200;
	const started: number[] = [];
	const { h, partials } = await segmented(t, { onDecode: async () => {
		started.push(performance.now());
		if (started.length === 1) await new Promise((resolve) => setTimeout(resolve, slowMs));
	} });
	h.streams[0]!.options.onData(speech(0, 3));
	await h.waitFor(() => partials().length === 1, "the slow partial", 4000);
	h.streams[0]!.options.onData(speech(3, 6));
	await h.waitFor(() => partials().length === 2, "the next partial", 4000);
	assert.ok(started[1]! - started[0]! >= slowMs * 2 - 5, `waited ${started[1]! - started[0]! - slowMs} ms`);
});

test("a warm Desktop worker starts its next take without the settled text or audio", async (t) => {
	const { h, start, partials, stop } = await segmented(t);
	h.streams[0]!.options.onData(speech(0, 12, GAPS));
	await h.waitFor(() => partials().length === 1, "a partial after settling", 4000);
	assertCutInside(cutsOf((await stop()).text, 12), [GAPS[0]!]);
	h.send(start);
	await h.waitFor(() => h.streams.length === 2 && h.types().at(-1) === "recording");
	h.streams[1]!.options.onData(speech(0, 4));
	await h.waitFor(() => partials().length === 2, "a partial of the second take", 4000);
	assert.deepEqual(cutsOf(partials()[1], 4), []);
	assert.deepEqual(cutsOf((await stop()).text, 4), []);
	assert.equal(h.recognizers.length, 1);
});

// ---- Voice level, room noise and the pace of the live text ----

const level = (seconds: number, value: number) => new Float32Array(Math.round(RATE * seconds)).fill(value);

test("ordinary room noise is silence from the start, even after a muted warm-up", async (t) => {
	const { h } = await segmented(t, { text: "" }, { type: "start-desktop", stopOnSilence: true });
	const { onData } = h.streams[0]!.options;
	onData(level(0.2, 0));
	onData(level(14.7, 0.006));
	assert.equal(h.streams[0]!.closes, 0);
	onData(level(0.2, 0.006));
	assert.equal(h.streams[0]!.closes, 1);
	await h.done;
});

test("quiet speech does not end a Desktop recording", async (t) => {
	const { h } = await segmented(t, {}, { type: "start-desktop", stopOnSilence: true });
	for (let i = 0; i < 17; i++) for (const part of [level(0.9, 0.004), level(0.1, 0)]) h.streams[0]!.options.onData(part);
	assert.equal(h.streams[0]!.closes, 0);
	h.send({ schema: SCHEMA, type: "cancel" });
	await h.done;
});

test("live text follows speech closely", async (t) => {
	const { h, partials } = await segmented(t);
	const began = performance.now();
	for (let i = 1; i <= 3; i++) {
		h.streams[0]!.options.onData(speech((i - 1) / 2, i / 2));
		await h.waitFor(() => partials().length === i, `partial ${i}`, 2000);
	}
	assert.ok(performance.now() - began < 2000, "three updates used to take 4.5 seconds");
	h.send({ schema: SCHEMA, type: "cancel" });
	await h.done;
});

test("live text leaves out the closing punctuation the final text keeps", async (t) => {
	const { h, partials, stop } = await segmented(t, { text: "It costs 3.5 dollars." });
	h.streams[0]!.options.onData(speech(0, 3));
	await h.waitFor(() => partials().length === 1, "a partial", 4000);
	assert.deepEqual(partials(), ["It costs 3.5 dollars"]);
	assert.equal((await stop()).text, "It costs 3.5 dollars.");
});

test("the voice level follows speech, rests at zero in silence and only reports changes", async (t) => {
	const { h } = await segmented(t);
	const { onData } = h.streams[0]!.options;
	onData(level(1, 0.0005));
	assert.deepEqual(h.levels, [], "a silent room reports nothing");
	for (const value of [0.02, 0.2, 0]) for (let i = 0; i < 10; i++) onData(level(0.1, value));
	const [quiet, loud, rest, ...more] = h.levels;
	assert.ok(quiet! > 0 && quiet! < loud! && loud! <= 10, String(h.levels));
	assert.equal(rest, 0);
	assert.deepEqual(more, []);
	h.send({ schema: SCHEMA, type: "cancel" });
	await h.done;
});

test("terminal dictation reports no voice level", async (t) => {
	const { h } = await segmented(t, {}, {});
	h.streams[0]!.options.onData(level(1, 0.2));
	assert.deepEqual(h.levels, []);
	h.send({ schema: SCHEMA, type: "cancel" });
	await h.done;
});

// ---- Capture keeps running while a load or decode is in flight ----

// Holds native calls until the test releases or fails them.
function held() {
	const calls: Array<{ resolve(): void; reject(error: Error): void }> = [];
	let open = false;
	const hook = () => (open ? undefined : new Promise<void>((resolve, reject) => calls.push({ resolve, reject })));
	const release = () => {
		open = true;
		for (const call of calls) call.resolve();
	};
	return { calls, hook, release };
}

test("audio captured during a pending partial is kept and reported by the next one", async (t) => {
	const decode = held();
	const { h, partials, stop } = await segmented(t, { onDecode: decode.hook });
	h.streams[0]!.options.onData(speech(0, 3));
	await h.waitFor(() => decode.calls.length === 1, "a pending partial", 4000);
	h.streams[0]!.options.onData(speech(3, 6));
	decode.release();
	await h.waitFor(() => partials().length === 2, "a partial with the newer audio", 4000);
	assert.deepEqual(partials().map((text, i) => cutsOf(text, [3, 6][i]!)), [[], []]);
	assert.deepEqual(cutsOf((await stop()).text, 6), []);
});

test("audio captured during a pending settle is kept and reaches the final text", async (t) => {
	const decode = held();
	const { h, partials, stop } = await segmented(t, { onDecode: decode.hook });
	h.streams[0]!.options.onData(speech(0, 12, GAPS));
	await h.waitFor(() => decode.calls.length === 1, "a pending settle", 4000);
	h.streams[0]!.options.onData(speech(12, 16, GAPS));
	decode.release();
	await h.waitFor(() => partials().length === 1, "a partial after the settle", 4000);
	assertCutInside(cutsOf(partials()[0], 16), [GAPS[0]!]);
	assertCutInside(cutsOf((await stop()).text, 16), [GAPS[0]!]);
});

for (const outcome of ["completes", "fails"]) {
	test(`stop waits for a pending settle that ${outcome} and its audio is transcribed once`, async (t) => {
		const decode = held();
		const { h, stop } = await segmented(t, { onDecode: decode.hook });
		h.streams[0]!.options.onData(speech(0, 12, GAPS));
		await h.waitFor(() => decode.calls.length === 1, "a pending settle", 4000);
		const stopped = stop();
		await settle();
		assert.deepEqual(h.types(), ["recording", "transcribing"]);
		assert.equal(h.streams[0]!.closes, 1, "the microphone closes without waiting");
		assert.equal(decode.calls.length, 1, "no second decode while one is in flight");
		if (outcome === "fails") decode.calls[0]!.reject(new Error("boom"));
		decode.release();
		assertCutInside(cutsOf((await stopped).text, 12), [GAPS[0]!]);
		assert.equal(h.recognizers[0]!.decodes, outcome === "fails" ? 3 : 2);
	});
}

test("stop during a pending partial drops it, and the next take waits for the native work to end", async (t) => {
	const decode = held();
	const { h, start, partials, stop } = await segmented(t, { onDecode: decode.hook });
	h.streams[0]!.options.onData(speech(0, 3));
	await h.waitFor(() => decode.calls.length === 1, "a pending partial", 4000);
	const stopped = stop();
	await settle();
	assert.deepEqual(h.types(), ["recording", "transcribing"], "no result, so no next take, while work is in flight");
	assert.equal(decode.calls.length, 1);
	decode.release();
	assert.deepEqual(cutsOf((await stopped).text, 3), []);
	assert.equal(h.native.inFlight, 0);
	assert.deepEqual(partials(), []);
	h.send(start);
	await h.waitFor(() => h.streams.length === 2 && h.types().at(-1) === "recording");
	h.streams[1]!.options.onData(speech(0, 2));
	assert.deepEqual(cutsOf((await stop()).text, 2), []);
	assert.equal(h.recognizers.length, 1);
});

test("stop during a pending load skips the partial and transcribes with that recognizer", async (t) => {
	const load = held();
	const { h, partials, stop } = await segmented(t, { onLoad: load.hook });
	h.streams[0]!.options.onData(speech(0, 3));
	await h.waitFor(() => load.calls.length === 1, "a pending load", 4000);
	const stopped = stop();
	await settle();
	load.release();
	assert.deepEqual(cutsOf((await stopped).text, 3), []);
	assert.deepEqual(partials(), []);
	assert.deepEqual(h.recognizers.map((recognizer) => recognizer.decodes), [1]);
});

for (const [phase, action] of [["load", "cancel"], ["decode", "cancel"], ["final decode", "cancel"], ["decode", "stdin close"], ["load", "capture error"]] as const) {
	test(`${action} during a pending ${phase} closes capture at once and ignores the late result`, async (t) => {
		const work = held();
		const { h } = await segmented(t, phase === "load" ? { onLoad: work.hook } : { onDecode: work.hook });
		// Twelve seconds have a segment to settle, three only a partial.
		h.streams[0]!.options.onData(speech(0, action === "capture error" ? 12 : 3));
		if (phase === "final decode") h.send({ schema: SCHEMA, type: "stop" });
		await h.waitFor(() => work.calls.length === 1, `a pending ${phase}`, 4000);
		if (action === "cancel") h.send({ schema: SCHEMA, type: "cancel" });
		else if (action === "stdin close") h.input.emit("end");
		else h.streams[0]!.options.onError(cpalError("DEVICE_NOT_AVAILABLE", "gone"));
		await h.done;
		assert.equal(h.native.inFlight, 1, "ended without waiting for the native work");
		assert.equal(h.streams[0]!.closes, 1);
		work.release();
		await settle();
		const expected = [{ schema: SCHEMA, type: "recording" }, ...(phase === "final decode" ? [{ schema: SCHEMA, type: "transcribing" }] : []), ...(action === "capture error" ? [{ schema: SCHEMA, type: "error", code: "capture" }] : [])];
		assert.deepEqual(h.messages, expected);
		assert.equal(h.exitCode(), action === "capture error" ? 1 : 0);
		assert.equal(h.recognizers[0]!.decodes, phase === "load" ? 0 : 1, "no decode starts after the end");
	});
}

// ---- Dropped audio is marked with an ellipsis ----

// A buffer of the take between two times, in seconds, delivered with the time
// it was captured; `lost` is how much audio was dropped before it so far.
const buffer = (from: number, to: number, lost = 0) => {
	const captureTimeNs = BigInt(Math.round((100 + from + lost) * 1e9));
	const data = speech(from, to);
	return [data, { frames: data.length, callbackTimeNs: captureTimeNs, captureTimeNs }] as const;
};
const range = (from: number, to: number) => `${Math.round(from * RATE)}-${Math.round(to * RATE) - 1}`;
const overflow = () => cpalError("INPUT_OVERFLOW", "Input callback queue is full; audio data was dropped");

test("dropped audio is marked where it is missing, even when the error arrives before older buffers", async (t) => {
	const { h, partials, stop } = await segmented(t);
	const { onData, onError } = h.streams[0]!.options;
	onData(...buffer(0, 2));
	onError(overflow());
	onData(...buffer(2, 5));
	onData(...buffer(5, 8, 1));
	await h.waitFor(() => partials().length === 1, "a partial", 4000);
	// The ranges also show that no decode holds audio from both sides.
	const text = `${range(0, 5)}… ${range(5, 8)}`;
	assert.deepEqual(partials(), [text]);
	assert.deepEqual(await stop(), { schema: SCHEMA, type: "result", text, truncated: false });
});

test("the live text shows the marker when only quiet audio follows the drop", async (t) => {
	const { h, partials, stop } = await segmented(t);
	const { onData, onError } = h.streams[0]!.options;
	onData(...buffer(0, 2));
	await h.waitFor(() => partials().length === 1, "a partial before the drop", 4000);
	onError(overflow());
	const [, info] = buffer(2, 4, 1);
	onData(speech(2, 4, [[2, 4]]), info);
	await h.waitFor(() => partials().length === 2, "a partial with the marker", 4000);
	assert.equal(partials()[1], `${range(0, 2)}… ${range(2, 4)}`);
	await stop();
});

test("terminal dictation cuts a long segment before dropped audio and marks only the drop", async (t) => {
	const { h, stop } = await segmented(t, {}, {});
	const { onData, onError } = h.streams[0]!.options;
	onError(overflow());
	onData(...buffer(0, 12));
	onData(...buffer(12, 14, 0.1));
	const text = String((await stop()).text);
	assert.match(text, new RegExp(`^0-\\d+ \\d+-${12 * RATE - 1}… ${range(12, 14)}$`));
	cutsOf(text.replace("…", ""), 14);
});

test("consecutive drops with no text between them give one marker", async (t) => {
	const { h, stop } = await segmented(t, {}, {});
	const { onData, onError } = h.streams[0]!.options;
	onError(overflow());
	onData(...buffer(0, 2));
	onData(...buffer(2, 2.05, 1));
	onData(...buffer(2.05, 4, 2));
	assert.equal((await stop()).text, `${range(0, 2)}… ${range(2.05, 4)}`);
});

test("the marker replaces the punctuation the model puts at the cut", async (t) => {
	const { h, stop } = await segmented(t, { text: (samples) => (samples.length === RATE * 2 ? "La idea es." : "aparezca en la pantalla.") }, {});
	const { onData, onError } = h.streams[0]!.options;
	onError(overflow());
	onData(...buffer(0, 2));
	onData(...buffer(2, 5, 1));
	assert.equal((await stop()).text, "La idea es… aparezca en la pantalla.");
});

for (const [name, code, jump] of [["a time jump without an overflow", "XRUN", 1], ["an overflow without a time jump", "INPUT_OVERFLOW", 0.09]] as const) {
	test(`${name} marks nothing`, async (t) => {
		const { h, stop } = await segmented(t, {}, {});
		const { onData, onError } = h.streams[0]!.options;
		onError(cpalError(code, "some audio was dropped"));
		onData(...buffer(0, 2));
		onData(...buffer(2, 4, jump));
		assert.equal((await stop()).text, range(0, 4));
	});
}

test("a take with dropped audio and no words is still empty", async (t) => {
	const { h, stop } = await segmented(t, { text: "" }, {});
	const { onData, onError } = h.streams[0]!.options;
	onError(overflow());
	onData(...buffer(0, 2));
	onData(...buffer(2, 4, 1));
	assert.equal((await stop()).text, "");
	assert.equal(h.recognizers[0]!.decodes, 2, "each side is decoded on its own");
});

test("a segment that fails before dropped audio is decoded again and marked once", async (t) => {
	let failures = 0;
	let broken = true;
	const { h, stop } = await segmented(t, { onDecode: () => {
		if (!broken) return;
		failures++;
		throw new Error("boom");
	} });
	const { onData, onError } = h.streams[0]!.options;
	onError(overflow());
	onData(...buffer(0, 3));
	onData(...buffer(3, 6, 1));
	await h.waitFor(() => failures === 1, "a failed settle", 4000);
	broken = false;
	assert.equal((await stop()).text, `${range(0, 3)}… ${range(3, 6)}`);
});

test("the next warm take starts without the overflow of the previous one", async (t) => {
	const { h, start, stop } = await segmented(t);
	h.streams[0]!.options.onError(overflow());
	h.streams[0]!.options.onData(...buffer(0, 2));
	h.streams[0]!.options.onData(...buffer(2, 4, 1));
	assert.equal((await stop()).text, `${range(0, 2)}… ${range(2, 4)}`);
	h.send(start);
	await h.waitFor(() => h.streams.length === 2 && h.types().at(-1) === "recording");
	h.streams[1]!.options.onData(...buffer(0, 2));
	h.streams[1]!.options.onData(...buffer(2, 4, 1));
	assert.equal((await stop()).text, range(0, 4));
	assert.equal(h.recognizers.length, 1);
});

for (const [type, error] of [
	["start-desktop", Object.assign(new Error("Device does not support pausing"), { code: "UNSUPPORTED_OPERATION" })],
	["start-desktop", new Error("private device detail")],
	["start", new Error("private device detail")],
] as const) {
	test(`${type} delivers the take, then exits, when its stream failed to close: ${error.message}`, async (t) => {
		const late = () => h.streams[0]!.options.onData(interleaved(6000, 2, () => 1000));
		const h = harness(t, { onLoad: late });
		h.send(startRequest(h.paths, { type }));
		await h.waitFor(() => h.types().includes("recording"));
		h.streams[0]!.options.onData(interleaved(6000, 2, () => 1000));
		// The device keeps delivering audio around the failed close.
		h.streams[0]!.close = async () => {
			late();
			throw error;
		};
		h.send({ schema: SCHEMA, type: "stop" });
		await h.waitFor(() => h.exitCode() !== undefined, "the worker to exit");
		assert.deepEqual(h.messages, [
			{ schema: SCHEMA, type: "recording" },
			{ schema: SCHEMA, type: "transcribing" },
			{ schema: SCHEMA, type: "result", text: "hello world", truncated: false },
		]);
		assert.equal(h.exitCode(), 0);
		assert.deepEqual(h.recognizers[0]!.waves.map((wave) => wave.samples.length), [2000], "late audio is not transcribed");
	});
}

test("cancelling Desktop stays silent when the stream fails to close", async (t) => {
	const h = harness(t);
	h.send(startRequest(h.paths, { type: "start-desktop" }));
	await h.waitFor(() => h.types().includes("recording"));
	h.streams[0]!.close = async () => { throw new Error("private device detail"); };
	h.send({ schema: SCHEMA, type: "cancel" });
	await h.done;
	assert.deepEqual(h.types(), ["recording"]);
	assert.equal(h.exitCode(), 0);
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

test("the vocabulary guides each decode, and changing it reloads the recognizer", async (t) => {
	const h = harness(t);
	const tokens = "<unk> 0\n<|es|> 1\n▁en 2\ngram 3\n";
	writeFileSync(join(h.paths.modelRoot, "tokens.txt"), tokens);
	h.paths.modelFiles.tokens = { name: "tokens.txt", size: Buffer.byteLength(tokens), sha256: createHash("sha256").update(tokens).digest("hex") };
	const start = (vocabulary?: string[]) => startRequest(h.paths, { type: "start-desktop", ...(vocabulary ? { vocabulary } : {}) });
	for (const [take, vocabulary] of [undefined, ["engram", "Gentle Shell"], ["engram", "Gentle Shell"], ["codegraph"]].entries()) {
		h.send(start(vocabulary));
		await h.waitFor(() => h.types().filter((type) => type === "recording").length === take + 1);
		h.streams[take]!.options.onData(interleaved(6000, 2, () => 1000));
		h.send({ schema: SCHEMA, type: "stop" });
		await h.waitFor(() => h.types().filter((type) => type === "result").length === take + 1);
	}
	assert.deepEqual(h.recognizers.map(({ hotwords }) => hotwords), [[undefined], ["engram/Gentle Shell", "engram/Gentle Shell"], ["codegraph"]]);
	const [plain, guided] = h.recognizers;
	assert.equal(plain!.config.decodingMethod, undefined);
	assert.equal(guided!.config.decodingMethod, "modified_beam_search");
	assert.equal(guided!.config.modelConfig.modelingUnit, "bpe");
	assert.equal(guided!.pieces, "▁en\t-2\ngram\t-3\n");
	assert.equal(existsSync(guided!.config.modelConfig.bpeVocab), false, "the scratch file is gone");
	h.input.emit("end");
	await h.done;
});

test("a vocabulary the engine cannot take is refused", async (t) => {
	for (const vocabulary of [[], ["a/b"], ["a:9"], ["a\nb"], [7], "engram", Array(101).fill("a")]) {
		const h = harness(t);
		h.send(startRequest(h.paths, { vocabulary }));
		await h.done;
		assert.equal(h.messages.at(-1)!.code, "invalid-request", JSON.stringify(vocabulary));
	}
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

// ---- Choosing and testing a microphone (S14) ----

const DEVICES = [
	{ deviceId: "headset", name: "Headset", supportsInput: true, isDefaultInput: true },
	{ deviceId: "webcam", name: "Webcam", supportsInput: true, isDefaultInput: false },
	{ deviceId: "speakers", name: "Speakers", supportsInput: false, isDefaultInput: false },
	{ deviceId: "", name: "Broken", supportsInput: true, isDefaultInput: false },
];

const microphoneRequest = (paths: Install, type: string, overrides: Record<string, unknown> = {}) => ({
	schema: SCHEMA,
	type,
	target: "linux-x64",
	runtime: { root: paths.runtimeRoot, files: [SHERPA_ENTRY, CPAL_ENTRY, NATIVE] },
	...overrides,
});

test("lists the microphones without opening one or loading the recognizer", async (t) => {
	const worker = harness(t, { devices: DEVICES });
	worker.send(microphoneRequest(worker.paths, "list-microphones"));
	await worker.done;
	assert.deepEqual(worker.messages, [{ schema: SCHEMA, type: "microphones", microphones: [{ id: "headset", name: "Headset", default: true }, { id: "webcam", name: "Webcam", default: false }] }]);
	assert.equal(worker.streams.length, 0);
	assert.ok(!worker.loaded.some(isSherpa));
	assert.equal(worker.exitCode(), 0);
});

test("a failed microphone listing reports its code", async (t) => {
	const worker = harness(t, { devices: new Error("private detail") });
	worker.send(microphoneRequest(worker.paths, "list-microphones"));
	await worker.done;
	assert.deepEqual(worker.messages, [{ schema: SCHEMA, type: "error", code: "no-input-device" }]);
});

test("records from the chosen microphone", async (t) => {
	const worker = harness(t, { devices: DEVICES });
	worker.send(startRequest(worker.paths, { microphone: "webcam" }));
	await worker.waitFor(() => worker.types().includes("recording"));
	assert.equal(worker.streams[0]!.options.deviceId, "webcam");
	worker.send({ schema: SCHEMA, type: "cancel" });
	await worker.done;
});

test("a chosen microphone that is not connected is reported and no other one opens", async (t) => {
	for (const type of ["start", "test-microphone"]) {
		const worker = harness(t, { devices: DEVICES });
		worker.send(type === "start" ? startRequest(worker.paths, { microphone: "gone" }) : microphoneRequest(worker.paths, type, { microphone: "gone" }));
		await worker.done;
		assert.deepEqual(worker.messages, [{ schema: SCHEMA, type: "error", code: "microphone-missing" }]);
		assert.equal(worker.streams.length, 0);
	}
});

test("a microphone test reports the level only, then closes on stop without a transcript", async (t) => {
	const worker = harness(t, { devices: DEVICES, defaults: { sampleRate: 16000, channels: 1, sampleFormat: "f32" }, formats: ["f32"] });
	worker.send(microphoneRequest(worker.paths, "test-microphone", { microphone: "webcam" }));
	await worker.waitFor(() => worker.types().includes("recording"));
	const { onData, deviceId } = worker.streams[0]!.options;
	assert.equal(deviceId, "webcam");
	for (let i = 0; i < 5; i++) onData(new Float32Array(1600).fill(0.2));
	worker.send({ schema: SCHEMA, type: "stop" });
	await worker.done;
	assert.deepEqual(worker.types(), ["recording"]);
	assert.equal(worker.levels.length, 1);
	assert.equal(worker.streams[0]!.closes, 1);
	assert.ok(!worker.loaded.some(isSherpa));
	assert.equal(worker.exitCode(), 0);
});

test("a forgotten microphone test closes by itself after a minute", async (t) => {
	const worker = harness(t, { defaults: { sampleRate: 16000, channels: 1, sampleFormat: "f32" }, formats: ["f32"] });
	worker.send(microphoneRequest(worker.paths, "test-microphone"));
	await worker.waitFor(() => worker.types().includes("recording"));
	const { onData } = worker.streams[0]!.options;
	for (let i = 0; i < 59; i++) onData(new Float32Array(16000));
	assert.equal(worker.streams[0]!.closes, 0);
	onData(new Float32Array(16000));
	await worker.done;
	assert.equal(worker.streams[0]!.closes, 1);
	assert.deepEqual(worker.types(), ["recording"]);
});

test("refuses a microphone request with an unusable id or unknown fields", async (t) => {
	for (const overrides of [{ microphone: "" }, { microphone: 7 }, { microphone: "a\nb" }, { microphone: "x".repeat(513) }, { extra: 1 }]) {
		const worker = harness(t, { devices: DEVICES });
		worker.send(microphoneRequest(worker.paths, "test-microphone", overrides));
		await worker.done;
		assert.deepEqual(worker.messages, [{ schema: SCHEMA, type: "error", code: "invalid-request" }]);
	}
});

// ---- TinyASR: a streaming engine in place of the segment decoder ----

interface TinyAsrCall { type: string; samples?: Float32Array; language?: string; vocabulary?: string[] }

function tinyAsr(t: test.TestContext, fake: FakeOptions = {}, engine: { loadError?: boolean; pushError?: boolean; onPush?: () => Promise<void>; final?: string } = {}) {
	const calls: TinyAsrCall[] = [];
	let inFlight = 0;
	let files: Record<string, string> | undefined;
	let words = 0;
	const answer = async (call: TinyAsrCall, text: () => string) => {
		assert.equal(++inFlight, 1, "one engine call at a time");
		calls.push(call);
		if (call.type === "push") await engine.onPush?.();
		await new Promise((resolve) => setImmediate(resolve));
		inFlight--;
		if (engine.pushError && call.type === "push") throw new Error("trap");
		return text();
	};
	const worker = harness(t, fake, {
		loadTinyAsr: async (received: Record<string, string>) => {
			files = received;
			if (engine.loadError) throw new Error("bad model");
			return {
				open: (language: string, vocabulary?: string[]) => answer({ type: "open", language, vocabulary }, () => { words = 0; return ""; }),
				push: (samples: Float32Array) => answer({ type: "push", samples }, () => `word${++words}`),
				finish: () => answer({ type: "finish" }, () => engine.final ?? `final${words}.`),
			};
		},
	});
	const { encoder, decoder } = worker.paths.modelFiles;
	const request = (overrides: Record<string, unknown> = {}) => startRequest(worker.paths, {
		engine: { id: "tinyasr", language: "es" },
		model: { root: worker.paths.modelRoot, files: { recognizer: encoder, vad: decoder } },
		...overrides,
	});
	const pushed = () => calls.filter((call) => call.type === "push").reduce((sum, call) => sum + call.samples!.length, 0);
	return { ...worker, calls, request, pushed, files: () => files };
}

const mono = { defaults: { sampleRate: 48000, channels: 1, sampleFormat: "f32" }, formats: ["f32"] };

test("TinyASR streams every sample once while recording, shows partials and settles on stop", async (t) => {
	const worker = tinyAsr(t, mono);
	worker.send(worker.request({ partials: true, vocabulary: ["engram"] }));
	await worker.waitFor(() => worker.types().includes("recording"));
	const [stream] = worker.streams;
	for (let i = 0; i < 5; i++) {
		// 1000 samples do not resample to a whole number, so the rest waits.
		stream!.options.onData(new Float32Array(1000).fill(0.3));
		await worker.waitFor(() => worker.pushed() === Math.floor((1000 * (i + 1)) / 3));
	}
	await worker.waitFor(() => worker.types().includes("partial"));
	stream!.options.onData(new Float32Array(48000 * 3).fill(0.3));
	worker.send({ schema: SCHEMA, type: "stop" });
	await worker.done;
	assert.deepEqual(worker.calls[0], { type: "open", language: "es", vocabulary: ["engram"] });
	assert.equal(worker.calls.at(-1)!.type, "finish");
	assert.equal(worker.calls.filter((call) => call.type !== "push").length, 2);
	assert.equal(worker.pushed(), Math.floor((48000 * 3 + 5000) / 3));
	assert.ok(worker.calls.every((call) => !call.samples || (call.samples.length <= 16000 && call.samples.every((sample) => Math.abs(sample - 0.3) < 1e-6))));
	assert.match(String(worker.messages.at(-1)!.text), /^final\d+\.$/);
	assert.deepEqual(worker.files(), { recognizer: join(worker.paths.modelRoot, "encoder.int8.onnx"), vad: join(worker.paths.modelRoot, "decoder.int8.onnx") });
	assert.ok(!worker.loaded.some((file) => file.endsWith("non-streaming-asr.js")), "sherpa-onnx is never loaded");
});

test("TinyASR sends no partials the parent did not ask for, and capture goes on while it is busy", async (t) => {
	let release!: () => void;
	const busy = new Promise<void>((resolve) => { release = resolve; });
	const worker = tinyAsr(t, mono, { onPush: () => busy });
	worker.send(worker.request());
	await worker.waitFor(() => worker.types().includes("recording"));
	for (let i = 0; i < 3; i++) {
		worker.streams[0]!.options.onData(new Float32Array(4800).fill(0.3));
		await worker.waitFor(() => worker.calls.length === 2, "the first push");
	}
	worker.send({ schema: SCHEMA, type: "stop" });
	release();
	await worker.done;
	assert.equal(worker.pushed(), 4800);
	assert.deepEqual(worker.types(), ["recording", "transcribing", "result"]);
});

test("TinyASR never joins the words on both sides of dropped audio", async (t) => {
	const worker = tinyAsr(t, mono);
	worker.send(worker.request());
	await worker.waitFor(() => worker.types().includes("recording"));
	const { onData, onError } = worker.streams[0]!.options as unknown as { onData(data: Float32Array, info: { captureTimeNs: bigint }): void; onError(error: { code: string }): void };
	onData(new Float32Array(4800).fill(0.3), { captureTimeNs: 0n });
	onError({ code: "INPUT_OVERFLOW" });
	onData(new Float32Array(4800).fill(0.3), { captureTimeNs: 2_000_000_000n });
	worker.send({ schema: SCHEMA, type: "stop" });
	await worker.done;
	assert.deepEqual(worker.calls.map((call) => call.type), ["open", "push", "finish", "open", "push", "finish"]);
	assert.equal(worker.messages.at(-1)!.text, "final1… final1.");
});

test("TinyASR failures end the take with a fixed code", async (t) => {
	for (const [engine, code] of [[{ loadError: true }, "model-load"], [{ pushError: true }, "decode"]] as const) {
		const worker = tinyAsr(t, mono, engine);
		worker.send(worker.request());
		await worker.waitFor(() => worker.types().includes("recording"));
		worker.streams[0]!.options.onData(new Float32Array(4800).fill(0.3));
		await worker.done;
		assert.deepEqual(worker.messages.at(-1), { schema: SCHEMA, type: "error", code });
		assert.equal(worker.streams[0]!.closes, 1);
	}
});

test("TinyASR never starts on a model that fails verification", async (t) => {
	const worker = tinyAsr(t, mono);
	writeFileSync(join(worker.paths.modelRoot, "decoder.int8.onnx"), "DECODER weights");
	worker.send(worker.request());
	await worker.done;
	assert.equal(worker.messages.at(-1)!.code, "model-invalid");
	assert.equal(worker.files(), undefined);
});

test("TinyASR requests need a known engine, one supported language and its own model files", async (t) => {
	for (const engine of [{ id: "tinyasr" }, { id: "tinyasr", language: "fr" }, { id: "other", language: "es" }, { id: "tinyasr", language: "es", extra: 1 }]) {
		const worker = tinyAsr(t, mono);
		worker.send(worker.request({ engine }));
		await worker.done;
		assert.deepEqual(worker.messages, [{ schema: SCHEMA, type: "error", code: "invalid-request" }], JSON.stringify(engine));
	}
	const worker = tinyAsr(t, mono);
	worker.send(startRequest(worker.paths, { engine: { id: "tinyasr", language: "es" } }));
	await worker.done;
	assert.equal(worker.messages.at(-1)!.code, "invalid-request");
});

test("a finished Desktop take keeps the TinyASR engine for the next one", async (t) => {
	const worker = tinyAsr(t, mono);
	for (let take = 1; take <= 2; take++) {
		worker.send(worker.request({ type: "start-desktop", vocabulary: [`word${take}`] }));
		await worker.waitFor(() => worker.types().filter((type) => type === "recording").length === take);
		worker.streams[take - 1]!.options.onData(new Float32Array(4800).fill(0.3));
		worker.send({ schema: SCHEMA, type: "stop" });
		await worker.waitFor(() => worker.types().filter((type) => type === "result").length === take);
	}
	worker.input.emit("end");
	await worker.done;
	assert.deepEqual(worker.calls.filter((call) => call.type === "open").map((call) => call.vocabulary), [["word1"], ["word2"]]);
});
