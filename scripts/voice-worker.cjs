"use strict";
// Voice dictation worker (S1-S3). lib/voice-session.ts runs this file as its own
// Node process, so capture callbacks, the recognizer load and the decode never
// run inside Gentle AI. It speaks JSON lines: stdin receives a `start`
// request, then `stop` or `cancel`; stdout carries `recording`, `transcribing`,
// and one final `result` or `error`. Errors carry a closed code only, never a
// message, path or native error text. Desktop sends `start-desktop` per take;
// only a successful take leaves a recognizer waiting for the next request, and
// only when its microphone closed: otherwise the worker exits after the result.
//
// An explicit OpenAI-compatible provider still uses verified microphone
// capture. It skips the local model entirely and accepts only a final take.
//
// Capture starts as soon as the runtime files pass validation and node-cpal is
// loaded, so the first words are recorded. The model digests are then verified
// while recording, by streamed hashing that never blocks capture for long.
// sherpa-onnx and the model are loaded only after every digest matched. Their
// load and every decode are asynchronous, because this thread also receives the
// capture callbacks: blocking it drops audio. A mismatch found while recording
// ends the session with model-invalid at once.
//
// The optional native packages are loaded only after the files they come from
// pass validation, and only from the roots in the start request, which the
// parent computes from its pinned manifests. The validation refuses links, special
// files, foreign owners and digest mismatches; it does not make the install
// tamper-proof against the same user, who can replace the files at any time.

const { createHash } = require("node:crypto");
const { createReadStream, mkdtempSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const { lstat, readdir } = require("node:fs/promises");
const path = require("node:path");
const { release, tmpdir } = require("node:os");
const { addAbortSignal } = require("node:stream");

const SCHEMA = "gentle.voice/v1";
const TARGETS = ["darwin-x64", "darwin-arm64", "linux-x64", "linux-arm64", "win32-x64"];
const MODEL_ROLES = ["encoder", "decoder", "joiner", "tokens"];
// The only runtime files ever loaded; sherpa-onnx and the default capture
// facade must be listed as required files, the PulseAudio facade is required
// only where it is selected.
const SHERPA_ENTRY = "node_modules/sherpa-onnx-node/non-streaming-asr.js";
const CPAL_ENTRY = "node_modules/node-cpal/index.js";
// The PulseAudio facade loads its own native file: bin/backend-pulseaudio/<target>/index.node.
const PULSE_ENTRY = "node_modules/node-cpal/backend-pulseaudio.js";
const pulseNative = (target) => `node_modules/node-cpal/bin/backend-pulseaudio/${target}/index.node`;
const MAX_INPUT_LINE = 64 * 1024;
const MAX_TREE_ENTRIES = 256;
const MAX_TEXT = 16 * 1024;
const TARGET_RATE = 16000;
// Less than a tenth of a second of audio is treated as no audio at all.
const MIN_SECONDS = 0.1;
const DESKTOP_SILENCE_SECONDS = 15;
// Speech is anything above twice the background level, which is followed down at
// once and up by a quarter per second, and never below this floor (-56 dBFS).
const MIN_SPEECH_RMS = 0.0015;
// The background assumed until the microphone shows a lower one (-46 dBFS).
const START_NOISE_RMS = 0.005;
const NOISE_RISE_PER_WINDOW = 1.005;
const WINDOWS_PER_SECOND = 50;
// The voice level the app draws, from 0 (no speech) to 10, over 100 ms.
const LEVEL_WINDOWS = WINDOWS_PER_SECOND / 10;
// Speech runs from about -50 dBFS to -15 dBFS.
const voiceLevel = (rms) => (rms > 0 ? Math.max(1, Math.min(10, Math.round((20 * Math.log10(rms) + 50) / 3.5))) : 0);
// Live partial cadence: a new partial only after this much new audio, and
// never while a previous decode is still running.
const PARTIAL_INTERVAL_MS = 300;
const PARTIAL_MIN_NEW_SECONDS = 0.3;
// No decode gets more audio than this. Longer audio is cut at its quietest
// moment, searched from the minimum on, and each segment is decoded only once.
const SEGMENT_SECONDS = 10;
const SEGMENT_MIN_SECONDS = 5;
const CUT_WINDOW_SECONDS = 0.2;
// Shown where capture dropped audio: after an overflow, a buffer captured this
// much later than the previous one ended starts after a gap.
const GAP_MARK = "…";
const GAP_NS = 100_000_000n;
const MICROPHONE_REQUESTS = ["list-microphones", "test-microphone"];
// A test nobody stops closes the microphone by itself.
const MICROPHONE_TEST_MS = 60_000;
const SAFE_SEGMENT = /^[A-Za-z0-9@_][A-Za-z0-9._@+-]*$/;
// Integer formats are scaled to [-1, 1]; unsigned formats are centred first.
const SAMPLE_FORMATS = {
	f32: { offset: 0, scale: 1 },
	f64: { offset: 0, scale: 1 },
	i8: { offset: 0, scale: 128 },
	i16: { offset: 0, scale: 32768 },
	i24: { offset: 0, scale: 8388608 },
	i32: { offset: 0, scale: 2147483648 },
	u8: { offset: 128, scale: 128 },
	u16: { offset: 32768, scale: 32768 },
	u32: { offset: 2147483648, scale: 2147483648 },
};

class WorkerFailure extends Error {
	constructor(code) {
		super(code);
		this.code = code;
	}
}

const fail = (code) => {
	throw new WorkerFailure(code);
};

const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const hasExactKeys = (value, keys) => isRecord(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
const isSafeRelative = (value) => typeof value === "string" && value.split("/").every((segment) => segment !== "." && segment !== ".." && SAFE_SEGMENT.test(segment));
// Mirrors lib/voice-settings.ts: "/" and ":" separate and weigh the engine's hotwords.
const isVocabulary = (value) => Array.isArray(value) && value.length > 0 && value.length <= 100 && value.every((word) => typeof word === "string" && /^[\p{L}\p{N}][\p{L}\p{M}\p{N} .'+#_-]{0,39}$/u.test(word));
// Mirrors lib/voice-settings.ts.
const isMicrophoneId = (value) => typeof value === "string" && /^[^\p{Cc}]{1,512}$/u.test(value);
const isInteger = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;

function checkRuntimeRequest(runtime) {
	if (!hasExactKeys(runtime, ["root", "files"]) || typeof runtime.root !== "string" || !path.isAbsolute(runtime.root)) fail("invalid-request");
	const { files } = runtime;
	if (!Array.isArray(files) || files.length > MAX_TREE_ENTRIES || !files.every(isSafeRelative)) fail("invalid-request");
	if (!files.includes(SHERPA_ENTRY) || !files.includes(CPAL_ENTRY)) fail("invalid-request");
}

// Listing the microphones, or testing one: neither needs a model.
function parseMicrophoneRequest(message) {
	const keys = ["schema", "type", "target", "runtime"];
	if (message.type === "test-microphone" && isMicrophoneId(message.microphone)) keys.push("microphone");
	if (!hasExactKeys(message, keys) || message.schema !== SCHEMA || !TARGETS.includes(message.target)) fail("invalid-request");
	checkRuntimeRequest(message.runtime);
	return message;
}

// The parent resolves the configured credential. Accept it only on an explicit
// provider request, never mixed with a local model, vocabulary or live partials.
function checkProvider(provider) {
	const keys = ["type", "endpoint", "model"];
	if (typeof provider?.language === "string" && /^[A-Za-z0-9-]{1,35}$/.test(provider.language)) keys.push("language");
	if (typeof provider?.apiKey === "string" && /^[!-~]{1,4096}$/.test(provider.apiKey)) keys.push("apiKey");
	if (!hasExactKeys(provider, keys) || provider.type !== "openai-compatible") fail("invalid-request");
	const { endpoint, model } = provider;
	if (typeof model !== "string" || !/^[!-~]{1,128}$/.test(model)) fail("invalid-request");
	if (typeof endpoint !== "string" || endpoint.length > 2048 || /[\s\\?#\p{Cc}]/u.test(endpoint)) fail("invalid-request");
	const authority = /^https?:\/\/([^/]+)/i.exec(endpoint)?.[1];
	if (!authority || authority.includes("@") || !URL.canParse(endpoint)) fail("invalid-request");
	const url = new URL(endpoint);
	if (url.protocol === "http:" && !/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(authority)) fail("invalid-request");
}

// PCM16 mono. Keep the complete recording in memory and send it only once,
// after capture closes. No prompts, microphone name or other settings leave.
function encodeWav(samples) {
	const size = samples.length * 2;
	const wav = Buffer.alloc(44 + size);
	wav.write("RIFF");
	wav.writeUInt32LE(36 + size, 4);
	wav.write("WAVEfmt ", 8);
	wav.writeUInt32LE(16, 16);
	wav.writeUInt16LE(1, 20);
	wav.writeUInt16LE(1, 22);
	wav.writeUInt32LE(TARGET_RATE, 24);
	wav.writeUInt32LE(TARGET_RATE * 2, 28);
	wav.writeUInt16LE(2, 32);
	wav.writeUInt16LE(16, 34);
	wav.write("data", 36);
	wav.writeUInt32LE(size, 40);
	for (let i = 0; i < samples.length; i++) {
		wav.writeInt16LE(Math.round(samples[i] * (samples[i] < 0 ? 32768 : 32767)), 44 + i * 2);
	}
	return wav;
}

async function transcribeWithProvider(provider, samples, signal) {
	try {
		const body = new FormData();
		body.set("file", new Blob([encodeWav(samples)], { type: "audio/wav" }), "voice.wav");
		body.set("model", provider.model);
		body.set("response_format", "json");
		if (provider.language) body.set("language", provider.language);
		const response = await fetch(provider.endpoint, {
			method: "POST",
			body,
			headers: provider.apiKey ? { Authorization: `Bearer ${provider.apiKey}` } : {},
			redirect: "error",
			signal: AbortSignal.any([signal, AbortSignal.timeout(110_000)]),
		});
		if (!response.ok || !response.body) {
			await response.body?.cancel();
			fail("decode");
		}
		const chunks = [];
		let bytes = 0;
		for await (const chunk of response.body) {
			bytes += chunk.length;
			if (bytes > 64 * 1024) fail("decode");
			chunks.push(chunk);
		}
		const text = JSON.parse(Buffer.concat(chunks).toString("utf8"))?.text;
		if (typeof text !== "string" || text.length > MAX_TEXT) fail("decode");
		return text.trim();
	} catch {
		// A server error, redirect or transport exception may contain secrets.
		fail("decode");
	}
}

function parseStart(message) {
	if (MICROPHONE_REQUESTS.includes(message?.type)) return parseMicrophoneRequest(message);
	const provider = message?.provider !== undefined;
	const baseKeys = ["schema", "type", "target", "maxRecordingMs", "numThreads", "runtime", provider ? "provider" : "model"];
	if (typeof message?.stopOnSilence === "boolean") baseKeys.push("stopOnSilence");
	if (!provider && typeof message?.partials === "boolean") baseKeys.push("partials");
	if (!provider && isVocabulary(message?.vocabulary)) baseKeys.push("vocabulary");
	if (isMicrophoneId(message?.microphone)) baseKeys.push("microphone");
	if (!hasExactKeys(message, baseKeys)) fail("invalid-request");
	if (message.schema !== SCHEMA || !["start", "start-desktop"].includes(message.type) || !TARGETS.includes(message.target)) fail("invalid-request");
	if (!isInteger(message.maxRecordingMs, 1000, 600000) || !isInteger(message.numThreads, 1, 8)) fail("invalid-request");
	checkRuntimeRequest(message.runtime);
	if (provider) {
		checkProvider(message.provider);
		return message;
	}
	const { model } = message;
	if (!hasExactKeys(model, ["root", "files"]) || typeof model.root !== "string" || !path.isAbsolute(model.root)) fail("invalid-request");
	if (!hasExactKeys(model.files, MODEL_ROLES)) fail("invalid-request");
	for (const role of MODEL_ROLES) {
		const file = model.files[role];
		const valid = hasExactKeys(file, ["name", "size", "sha256"]) && isSafeRelative(file.name) && !file.name.includes("/") && isInteger(file.size, 1, Number.MAX_SAFE_INTEGER) && /^[0-9a-f]{64}$/.test(file.sha256);
		if (!valid) fail("invalid-request");
	}
	return message;
}

// Walks an installed component and returns its regular files by relative path.
// Anything that is not a plain directory or regular file, is owned by another
// user, or is writable by everyone makes the whole component invalid. Ownership
// and modes are not checked on Windows, where Node reports neither.
async function readTree(root, uid, code) {
	const files = new Map();
	let entries = 0;
	const check = (info) => {
		if (uid !== undefined && (info.uid !== uid || (info.mode & 0o002) !== 0)) fail(code);
	};
	const rootInfo = await lstat(root).catch(() => fail(code));
	if (!rootInfo.isDirectory()) fail(code);
	check(rootInfo);
	const walk = async (directory, prefix) => {
		for (const name of await readdir(directory)) {
			if (++entries > MAX_TREE_ENTRIES) fail(code);
			const relative = prefix ? `${prefix}/${name}` : name;
			const info = await lstat(path.join(directory, name));
			check(info);
			if (info.isDirectory()) await walk(path.join(directory, name), relative);
			else if (info.isFile()) files.set(relative, info);
			else fail(code);
		}
	};
	await walk(root, "").catch((error) => {
		throw error instanceof WorkerFailure ? error : new WorkerFailure(code);
	});
	return files;
}

// Hashes a file chunk by chunk, so capture callbacks keep running in between.
function sha256(openRead, file, signal) {
	return new Promise((resolve, reject) => {
		const hash = createHash("sha256");
		addAbortSignal(signal, openRead(file))
			.on("data", (chunk) => hash.update(chunk))
			.on("error", reject)
			.on("end", () => resolve(hash.digest("hex")));
	});
}

/**
 * Fails with `runtime-invalid` unless every file the request names, plus the
 * `extraFiles` a selected backend needs, exists in the validated runtime tree.
 */
async function validateRuntime(runtime, uid, extraFiles = []) {
	const files = await readTree(runtime.root, uid, "runtime-invalid");
	for (const required of [...runtime.files, ...extraFiles]) if (!files.has(required)) fail("runtime-invalid");
}

async function validateModel(model, uid, openRead, signal) {
	const files = await readTree(model.root, uid, "model-invalid");
	for (const role of MODEL_ROLES) {
		const pin = model.files[role];
		if (files.get(pin.name)?.size !== pin.size) fail("model-invalid");
	}
	// The digests are checked on every session: the marker only records sizes.
	for (const role of MODEL_ROLES) {
		if (signal.aborted) fail("model-invalid");
		const pin = model.files[role];
		const digest = await sha256(openRead, path.join(model.root, pin.name), signal).catch(() => fail("model-invalid"));
		if (digest !== pin.sha256) fail("model-invalid");
	}
}

function listMicrophones(convenience) {
	try {
		return convenience.getDevices()
			.filter((device) => device.supportsInput && isMicrophoneId(device.deviceId) && isMicrophoneId(device.name))
			.map((device) => ({ id: device.deviceId, name: device.name, default: device.isDefaultInput === true }));
	} catch {
		return fail("no-input-device");
	}
}

// Prefers 32-bit float input; otherwise keeps the device default when it is a
// format this worker can scale. Rates and channel counts stay at the default.
function chooseInputConfig(convenience, deviceId) {
	const defaults = convenience.getDefaultInputConfig(deviceId);
	const formats = convenience.getSupportedFormats(deviceId);
	if (!isRecord(defaults) || !isInteger(defaults.sampleRate, 8000, 384000) || !isInteger(defaults.channels, 1, 64)) fail("unsupported-input");
	const sampleFormat = Array.isArray(formats) && formats.includes("f32") ? "f32" : defaults.sampleFormat;
	if (!Object.hasOwn(SAMPLE_FORMATS, sampleFormat)) fail("unsupported-input");
	return { sampleRate: defaults.sampleRate, channels: defaults.channels, sampleFormat };
}

// Follows the voice in 20 ms windows across device callbacks. Count captured
// samples, not wall time: a slow partial decode is not a pause in speech.
class VoiceMeter {
	constructor(sampleRate) {
		this.silenceLimit = sampleRate * DESKTOP_SILENCE_SECONDS;
		this.windowSize = Math.round(sampleRate / WINDOWS_PER_SECOND);
		this.noise = START_NOISE_RMS;
		this.live = false;
		this.at = 0;
		// Captured samples up to the last speech heard.
		this.speechEnd = 0;
		this.quiet = 0;
		this.count = 0;
		this.energy = 0;
		this.level = 0;
		this.loudest = 0;
		this.levelWindows = 0;
	}

	// Returns true once the recording has been silent for the whole limit.
	push(sample) {
		this.energy += sample * sample;
		this.at++;
		this.count++;
		if (this.count < this.windowSize && this.quiet + this.count !== this.silenceLimit) return false;
		const rms = Math.sqrt(this.energy / this.count);
		const speech = rms > Math.max(MIN_SPEECH_RMS, this.noise * 2);
		// Devices can deliver zeros while they open; they say nothing of the room.
		this.live ||= rms > 0;
		if (rms >= this.noise) this.noise = Math.min(rms, Math.max(this.noise, MIN_SPEECH_RMS / 2) * NOISE_RISE_PER_WINDOW);
		else if (this.live) this.noise = rms;
		this.quiet = speech ? 0 : this.quiet + this.count;
		if (speech) {
			this.speechEnd = this.at;
			this.loudest = Math.max(this.loudest, rms);
		}
		if (++this.levelWindows === LEVEL_WINDOWS) {
			this.level = voiceLevel(this.loudest);
			this.loudest = 0;
			this.levelWindows = 0;
		}
		this.count = 0;
		this.energy = 0;
		return this.quiet >= this.silenceLimit;
	}
}

// Collects interleaved device frames as mono samples at the device rate, and
// holds them until their text is settled. `length` counts every captured sample.
class MonoRecorder {
	constructor(config, maxSamples, stopOnSilence) {
		this.stopOnSilence = stopOnSilence;
		this.voice = new VoiceMeter(config.sampleRate);
		this.config = config;
		this.format = SAMPLE_FORMATS[config.sampleFormat];
		this.maxSamples = maxSamples;
		this.chunks = [];
		this.length = 0;
		this.released = 0;
		// Set once this take reported dropped audio. The report can overtake
		// buffers captured earlier, so capture times tell where audio is missing.
		this.overflowed = false;
		this.capturedUntil = undefined;
		// Positions, in captured samples, that dropped audio precedes.
		this.gaps = [];
	}

	append(data, captureTime) {
		const { channels, sampleRate } = this.config;
		if (typeof captureTime === "bigint") {
			if (this.overflowed && this.capturedUntil !== undefined && captureTime - this.capturedUntil >= GAP_NS) this.gaps.push(this.length);
			this.capturedUntil = captureTime + BigInt(Math.round((data.length / channels / sampleRate) * 1e9));
		}
		const { offset, scale } = this.format;
		const frames = Math.min(Math.floor(data.length / channels), this.maxSamples - this.length);
		const mono = new Float32Array(frames);
		for (let frame = 0; frame < frames; frame++) {
			let sum = 0;
			for (let channel = 0; channel < channels; channel++) sum += (Number(data[frame * channels + channel]) - offset) / scale;
			const value = sum / channels;
			mono[frame] = Number.isFinite(value) ? Math.max(-1, Math.min(1, value)) : 0;
			if (this.voice.push(mono[frame]) && this.stopOnSilence) {
				this.chunks.push(mono.subarray(0, frame + 1));
				this.length += frame + 1;
				return this.length === this.maxSamples ? "limit" : "silence";
			}
		}
		this.chunks.push(mono);
		this.length += frames;
		return this.length === this.maxSamples ? "limit" : undefined;
	}

	get pending() {
		return this.length - this.released;
	}

	// Copies the first `count` unsettled samples.
	read(count) {
		const part = new Float32Array(count);
		let at = 0;
		for (const chunk of this.chunks) {
			if (at === count) break;
			const piece = chunk.subarray(0, count - at);
			part.set(piece, at);
			at += piece.length;
		}
		return part;
	}

	// Drops the first `count` unsettled samples; true when that reaches a gap.
	release(count) {
		this.released += count;
		let whole = 0;
		while (count >= this.chunks[whole]?.length) count -= this.chunks[whole++].length;
		this.chunks.splice(0, whole);
		if (count > 0) this.chunks[0] = this.chunks[0].subarray(count);
		if (this.released !== this.gaps[0]) return false;
		this.gaps.shift();
		return true;
	}

	// The next segment to settle: up to the next gap or, when that is too long,
	// cut at the centre of its quietest window. Undefined while everything
	// unsettled fits in one decode.
	nextSegment() {
		const { sampleRate } = this.config;
		const count = (this.gaps[0] ?? this.length) - this.released;
		if (count <= sampleRate * SEGMENT_SECONDS) return this.gaps.length > 0 ? this.read(count) : undefined;
		const audio = this.read(sampleRate * SEGMENT_SECONDS);
		const width = Math.round(sampleRate * CUT_WINDOW_SECONDS);
		const first = sampleRate * SEGMENT_MIN_SECONDS;
		let energy = 0;
		let quietest = Infinity;
		let cut = 0;
		for (let end = first; end < audio.length; end++) {
			energy += audio[end] ** 2;
			const start = end - width + 1;
			if (start < first) continue;
			if (energy < quietest) {
				quietest = energy;
				cut = start + Math.floor(width / 2);
			}
			energy -= audio[start] ** 2;
		}
		return audio.slice(0, cut);
	}
}

// Converts to 16 kHz. Downsampling averages each output sample's input window,
// a box filter that keeps most aliasing out of the speech band; upsampling
// interpolates linearly.
function resample(input, fromRate) {
	if (fromRate === TARGET_RATE) return input;
	const step = fromRate / TARGET_RATE;
	const output = new Float32Array(Math.floor(input.length / step));
	for (let i = 0; i < output.length; i++) {
		const start = i * step;
		if (step > 1) {
			const from = Math.floor(start);
			const to = Math.min(input.length, Math.max(from + 1, Math.floor(start + step)));
			let sum = 0;
			for (let j = from; j < to; j++) sum += input[j];
			output[i] = sum / (to - from);
		} else {
			const j = Math.floor(start);
			const next = input[Math.min(j + 1, input.length - 1)];
			output[i] = input[j] + (next - input[j]) * (start - j);
		}
	}
	return output;
}

class WorkerSession {
	constructor(io, exit, warm) {
		this.warm = warm;
		this.io = io;
		this.exit = exit;
		this.state = "waiting";
		this.stream = undefined;
		// Set once closing the stream failed, so its device may still be open.
		this.closeFailed = false;
		this.recorder = undefined;
		this.request = undefined;
		// Settles once every model digest matched; rejects with model-invalid.
		this.modelVerified = undefined;
		this.verification = new AbortController();
		this.truncated = false;
		// Live partials (S3): decoding while recording, only when the parent
		// asked for them.
		this.partials = false;
		// A microphone test reports the level and nothing else.
		this.testing = false;
		this.recognizer = undefined;
		this.partialTimer = undefined;
		// The live pass in flight, if any; never rejects.
		this.livePass = undefined;
		this.lastPartialSamples = 0;
		this.lastLevel = 0;
		// Final text of the segments already decoded and released.
		this.settledText = "";
	}


	send(message) {
		this.io.write(`${JSON.stringify({ schema: SCHEMA, ...message })}\n`);
	}

	// Ends the session once: closes capture, reports at most one final message.
	async end(final) {
		if (this.state === "ended") return;
		this.state = "ended";
		if (this.partialTimer) clearTimeout(this.partialTimer);
		this.verification.abort();
		await this.closeStream();
		this.recorder = undefined;
		if (final) this.send(final);
		// Never park a worker whose device may still be open: exiting releases it.
		if (this.request?.type === "start-desktop" && !this.request.provider && final?.type === "result" && final.text && !this.closeFailed) {
			this.exit(0, { request: this.request, recognizer: this.recognizer });
		} else {
			this.exit(final?.type === "error" ? 1 : 0);
		}
	}

	async closeStream() {
		const stream = this.stream;
		this.stream = undefined;
		if (!stream) return;
		try {
			await stream.close();
		} catch {
			// Some devices cannot pause and always reject. The captured audio is
			// complete all the same, so the take goes on.
			this.closeFailed = true;
		}
	}

	async handle(message) {
		if (this.state === "waiting" && !(this.warm && ["stop", "cancel"].includes(message?.type))) {
			return this.begin(parseStart(message));
		}
		if (!hasExactKeys(message, ["schema", "type"]) || message.schema !== SCHEMA) fail("invalid-request");
		if (message.type === "cancel") return this.end(undefined);
		if (message.type === "stop") {
			if (this.testing) return this.end(undefined);
			if (this.state === "recording") return this.transcribe();
			if (this.state === "loading") fail("invalid-request");
			return undefined;
		}
		fail("invalid-request");
	}

	/**
	 * Validates the runtime, picks the capture backend for this kernel and opens
	 * the microphone; the model is verified later, while recording.
	 */
	async begin(request) {
		this.state = "loading";
		const { io } = this;
		if (request.target !== `${io.platform}-${io.arch}`) fail("runtime-invalid");
		// WSLg exposes audio through a PulseAudio server, not an ALSA device, so a
		// Microsoft kernel selects node-cpal's PulseAudio facade. That facade falls
		// back to the default binary when its own native file is missing, so the
		// facade and its native file are validated before anything is loaded.
		const usePulse = io.platform === "linux" && /microsoft/i.test(io.kernelRelease ?? "");
		const captureEntry = usePulse ? PULSE_ENTRY : CPAL_ENTRY;
		// A cancel can arrive during any await; each step re-checks before going on.
		await validateRuntime(request.runtime, io.uid, usePulse ? [PULSE_ENTRY, pulseNative(request.target)] : []);
		if (this.state !== "loading") return;
		if (this.warm) {
			const previous = this.warm.request;
			if (request.type !== previous.type || request.numThreads !== previous.numThreads ||
				JSON.stringify(request.runtime) !== JSON.stringify(previous.runtime) ||
				JSON.stringify(request.model) !== JSON.stringify(previous.model)) fail("invalid-request");
			// Both decode paths still await this take's model verification. The
			// recognizer is built for one vocabulary; another one loads it again.
			if (JSON.stringify(request.vocabulary) === JSON.stringify(previous.vocabulary)) this.recognizer = this.warm.recognizer;
			this.warm = undefined;
		}
		this.request = request;
		this.partials = request.partials === true;
		let cpal;
		try {
			cpal = io.loadModule(this.fromRuntime(captureEntry));
		} catch {
			fail("runtime-load");
		}
		if (request.type === "list-microphones") return this.end({ type: "microphones", microphones: listMicrophones(cpal?.convenience) });
		this.testing = request.type === "test-microphone";
		await this.openCapture(cpal?.convenience, this.testing ? MICROPHONE_TEST_MS : request.maxRecordingMs);
	}

	// Starts in the same step that enters recording, so no stop can see a
	// session without a pending verification.
	verifyModel() {
		this.modelVerified = validateModel(this.request.model, this.io.uid, this.io.openRead ?? createReadStream, this.verification.signal);
		// While recording, a failed verification ends the session at once: the
		// audio could never be transcribed. Later, transcribe() reports it.
		this.modelVerified.catch((error) => {
			if (this.state === "recording") void this.fail(error);
		});
	}

	fromRuntime(entry) {
		return path.join(this.request.runtime.root, ...entry.split("/"));
	}

	// Loads sherpa-onnx and the recognizer; only called once the model verified.
	async loadRecognizer() {
		const { request } = this;
		let scratch;
		const fromModel = (role) => path.join(request.model.root, request.model.files[role].name);
		let asr;
		try {
			asr = this.io.loadModule(this.fromRuntime(SHERPA_ENTRY));
		} catch {
			fail("runtime-load");
		}
		try {
			// The engine splits vocabulary words with a file the model does not ship:
			// its own pieces, the earliest merged first.
			let guided = {};
			if (request.vocabulary) {
				scratch = mkdtempSync(path.join(tmpdir(), "gentle-voice-"));
				const bpeVocab = path.join(scratch, "bpe.vocab");
				const pieces = readFileSync(fromModel("tokens"), "utf8").split("\n").map((line) => /^(\S+) (\d+)$/.exec(line)).filter((match) => match && !/^<.*>$/.test(match[1]));
				writeFileSync(bpeVocab, pieces.map(([, piece, id]) => `${piece}\t-${id}\n`).join(""), { mode: 0o600 });
				guided = { modelingUnit: "bpe", bpeVocab };
			}
			return await asr.OfflineRecognizer.createAsync({
				featConfig: { sampleRate: TARGET_RATE, featureDim: 80 },
				modelConfig: {
					transducer: { encoder: fromModel("encoder"), decoder: fromModel("decoder"), joiner: fromModel("joiner") },
					tokens: fromModel("tokens"),
					numThreads: request.numThreads,
					provider: "cpu",
					modelType: "nemo_transducer",
					...guided,
				},
				// More weight than this starts to break ordinary words.
				...(request.vocabulary ? { decodingMethod: "modified_beam_search", maxActivePaths: 4, hotwordsScore: 1.5 } : {}),
			});
		} catch {
			fail("model-load");
		} finally {
			if (scratch) rmSync(scratch, { recursive: true, force: true });
		}
	}

	async openCapture(convenience, maxRecordingMs) {
		if (!isRecord(convenience)) fail("runtime-load");
		const chosen = this.request.microphone;
		let deviceId = chosen;
		if (chosen !== undefined) {
			// Never another one in its place: the user has to know who is listening.
			if (!listMicrophones(convenience).some((microphone) => microphone.id === chosen)) fail("microphone-missing");
		} else {
			try {
				deviceId = convenience.getDefaultInputDevice().deviceId;
			} catch {
				fail("no-input-device");
			}
			if (typeof deviceId !== "string" || deviceId.length === 0) fail("no-input-device");
		}
		let config;
		try {
			config = chooseInputConfig(convenience, deviceId);
		} catch (error) {
			throw error instanceof WorkerFailure ? error : new WorkerFailure("unsupported-input");
		}
		const maxSamples = Math.ceil((config.sampleRate * maxRecordingMs) / 1000);
		const recorder = (this.recorder = new MonoRecorder(config, maxSamples, this.request.stopOnSilence));
		try {
			// The native layer holds the stream weakly; this session keeps it alive.
			this.stream = await convenience.createInputStream({
				deviceId,
				config,
				onData: (data, info) => this.onData(data, info),
				// A buffer underrun or overrun, or a full callback queue, drops some
				// audio but the stream keeps running; WASAPI reports an XRUN at start
				// on some devices.
				onError: (error) => {
					if (error?.code === "INPUT_OVERFLOW") recorder.overflowed = true;
					if (isRecord(error) && ["XRUN", "INPUT_OVERFLOW"].includes(error.code)) return;
					void this.fail(new WorkerFailure("capture"));
				},
				autoStart: true,
				// Preparing live audio still takes this loop a few milliseconds, more on
				// a loaded machine; a deeper queue keeps capture from overrunning.
				queueCapacityBuffers: this.partials ? 512 : 64,
			});
		} catch {
			fail("capture");
		}
		if (this.state !== "loading") return this.closeStream();
		this.state = "recording";
		this.send({ type: "recording" });
		if (this.testing || this.request.provider) return;
		this.verifyModel();
		if (this.partials) {
			this.modelVerified.then(() => this.schedulePartial()).catch(() => {});
		}
	}

	// Decodes at most one segment of audio. Only called once the model verified,
	// and never while another load or decode is in flight.
	async decode(captured) {
		const { sampleRate } = this.recorder.config;
		// Only a gap leaves a piece this short.
		if (captured.length < sampleRate * MIN_SECONDS) return "";
		const samples = resample(captured, sampleRate);
		this.recognizer ??= await this.loadRecognizer();
		// The session ended during the load: start no work nobody waits for.
		if (this.state === "ended") fail("decode");
		let text;
		try {
			const stream = this.recognizer.createStream(this.request.vocabulary?.join("/"));
			stream.acceptWaveform({ sampleRate: TARGET_RATE, samples });
			text = (await this.recognizer.decodeAsync(stream))?.text;
		} catch {
			fail("decode");
		}
		if (typeof text !== "string") fail("decode");
		return text.trim();
	}

	// Decodes the next due segment for good; false when none is due. A failure
	// leaves its audio unsettled. Capture may grow meanwhile, and stop may
	// arrive: the segment counts all the same.
	async settleSegment() {
		const { recorder } = this;
		const segment = recorder.nextSegment();
		if (!segment) return false;
		const text = await this.decode(segment);
		if (this.state === "ended") return false;
		this.settledText = this.withSettled(text);
		// One mark per gap, in place of the punctuation the model put at the cut.
		if (recorder.release(segment.length)) {
			this.settledText = this.settledText.replace(/[.,;:…]+$/, "") + GAP_MARK;
			// The mark is new text to show, even if only quiet follows.
			this.lastPartialSamples = Math.min(this.lastPartialSamples, recorder.released - 1);
		}
		return true;
	}

	withSettled(text) {
		return `${this.settledText} ${text}`.trim().slice(0, MAX_TEXT);
	}

	// Live partials: once the model verified, every pass either settles one due
	// segment or reports the settled text plus the unsettled audio's. A failure
	// here is dropped: the final decode retries that audio and reports errors.
	schedulePartial(delay = PARTIAL_INTERVAL_MS) {
		if (this.state !== "recording" || !this.partials) return;
		this.partialTimer = setTimeout(() => {
			this.livePass = this.runPartial();
		}, delay);
	}

	async runPartial() {
		const started = performance.now();
		let settled = false;
		try {
			settled = await this.settleSegment();
			if (!settled && this.state === "recording") await this.sendPartial();
		} catch {
			// Live work is best effort; the final decode owns error reporting.
		}
		// After a slow partial, wait as long as it took, so a loaded machine gets
		// less live work.
		this.schedulePartial(settled ? 0 : Math.max(PARTIAL_INTERVAL_MS, performance.now() - started));
	}

	async sendPartial() {
		const { recorder } = this;
		const { sampleRate } = recorder.config;
		// Capture keeps growing during the decode; this partial covers up to here.
		const captured = recorder.length;
		if (captured - this.lastPartialSamples < sampleRate * PARTIAL_MIN_NEW_SECONDS) return;
		// Audio settled since the last partial has text to show, even if quiet followed.
		if (this.lastPartialSamples >= recorder.released && recorder.voice.speechEnd <= this.lastPartialSamples) return;
		const samples = recorder.read(recorder.pending);
		this.recognizer ??= await this.loadRecognizer();
		if (this.state !== "recording") return;
		// The recognizer ends every decode as if the sentence were finished, so the
		// text still open is shown without its closing punctuation.
		const open = (await this.decode(samples)).replace(/[\s.,;:!?…]+$/u, "");
		if (this.state !== "recording") return;
		const text = this.withSettled(open);
		this.lastPartialSamples = captured;
		if (text) this.send({ type: "partial", text });
	}

	onData(data, info) {
		if (this.state !== "recording" || !ArrayBuffer.isView(data)) return;
		const reason = this.recorder.append(data, info?.captureTimeNs);
		if (reason) {
			if (this.testing) return void this.end(undefined);
			this.truncated = reason === "limit";
			void this.transcribe().catch((error) => this.fail(error));
			return;
		}
		const { level } = this.recorder.voice;
		if ((this.partials || this.testing || (this.request.provider && this.request.type === "start-desktop")) && level !== this.lastLevel) {
			this.lastLevel = level;
			this.send({ type: "level", level });
		}
	}

	async transcribe() {
		this.state = "transcribing";
		if (this.partialTimer) clearTimeout(this.partialTimer);
		this.send({ type: "transcribing" });
		await this.closeStream();
		if (this.state !== "transcribing") return;
		if (this.request.provider) {
			const { recorder } = this;
			if (recorder.length < recorder.config.sampleRate * MIN_SECONDS) fail("empty-audio");
			const samples = resample(recorder.read(recorder.pending), recorder.config.sampleRate);
			const text = await transcribeWithProvider(this.request.provider, samples, this.verification.signal);
			return this.end({ type: "result", text, truncated: this.truncated });
		}
		// Nothing from sherpa-onnx or the model is loaded before every digest matched.
		if (!this.modelVerified) fail("model-invalid");
		await this.modelVerified;
		if (this.state !== "transcribing") return;
		const { recorder } = this;
		if (recorder.length < recorder.config.sampleRate * MIN_SECONDS) fail("empty-audio");
		// At most one load or decode at a time: let the live one finish first. A
		// segment it settles is not decoded again, and one it fails is still due.
		await this.livePass;
		if (this.state !== "transcribing") return;
		while (await this.settleSegment());
		if (this.state !== "transcribing") return;
		const text = this.withSettled(await this.decode(recorder.read(recorder.pending)));
		// Dropped audio without a single word around it is still no speech.
		const wordless = recorder.overflowed && text === GAP_MARK;
		await this.end({ type: "result", text: wordless ? "" : text, truncated: this.truncated });
	}

	fail(error) {
		const code = error instanceof WorkerFailure ? error.code : "internal";
		return this.end({ type: "error", code });
	}
}

// Runs one worker process. `io` supplies stdin, stdout, exit, the module
// loader, an optional file reader (`openRead`, fs.createReadStream by default)
// and the process facts, so tests can drive the worker in-process with
// fake modules; the real entry point below passes Node's own.
// Resolves after the session has ended and `io.exit` was called once.
function runVoiceWorker(io) {
	return new Promise((resolve) => {
		let buffered = "";
		const finish = (code, warm) => {
			if (warm) {
				session = new WorkerSession(io, finish, warm);
				return;
			}
			io.input.removeListener("data", onData);
			io.input.removeListener("end", onEnd);
			io.exit(code);
			resolve();
		};
		let session = new WorkerSession(io, finish);
		// Messages are handled as they arrive, not queued: a cancel must reach the
		// session while it is still validating or loading.
		const dispatch = (handler) => {
			const current = session;
			try {
				void Promise.resolve(handler()).catch((error) => current.fail(error));
			} catch (error) {
				void session.fail(error);
			}
		};
		const onData = (chunk) => {
			buffered += String(chunk);
			let newline;
			while ((newline = buffered.indexOf("\n")) !== -1) {
				const line = buffered.slice(0, newline);
				buffered = buffered.slice(newline + 1);
				dispatch(() => {
					let message;
					try {
						message = line.length <= MAX_INPUT_LINE ? JSON.parse(line) : undefined;
					} catch {
						message = undefined;
					}
					return session.handle(message);
				});
			}
			if (buffered.length > MAX_INPUT_LINE) {
				buffered = "";
				dispatch(() => fail("invalid-request"));
			}
		};
		// A closed stdin means the parent is gone: stop capturing and leave.
		const onEnd = () => dispatch(() => session.end(undefined));
		io.input.on("data", onData);
		io.input.on("end", onEnd);
		if (!isInteger(Number(String(io.nodeVersion).split(".")[0]), 22, Number.MAX_SAFE_INTEGER)) {
			void session.end({ type: "error", code: "node-version" });
		}
	});
}

module.exports = { runVoiceWorker };

if (require.main === module) {
	const io = {
		input: process.stdin,
		write: (line) => process.stdout.write(line),
		exit: (code) => process.stdout.write("", () => process.exit(code)),
		loadModule: (file) => require(file),
		platform: process.platform,
		kernelRelease: release(),
		arch: process.arch,
		nodeVersion: process.versions.node,
		uid: typeof process.getuid === "function" ? process.getuid() : undefined,
	};
	process.on("uncaughtException", () => {
		process.stdout.write(`${JSON.stringify({ schema: SCHEMA, type: "error", code: "internal" })}\n`, () => process.exit(1));
	});
	process.stdin.setEncoding("utf8");
	void runVoiceWorker(io);
}
