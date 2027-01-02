"use strict";
// TinyASR for the voice worker: a streaming recognizer compiled to WebAssembly
// (assets/voice/tinyasr.wasm), so one file serves every platform and nothing
// native is loaded. It runs in its own thread, because recognizing a step can
// take half a second and the worker's main thread receives the capture
// callbacks. The caller verifies the model files before it starts this thread.

const { readFileSync } = require("node:fs");
const path = require("node:path");
const { isMainThread, parentPort, Worker, workerData } = require("node:worker_threads");
const { gunzipSync } = require("node:zlib");

const MODULE = path.join(__dirname, "..", "assets", "voice", "tinyasr.wasm");
const API_VERSION = 10;
const ERROR_BYTES = 512;
// The engine writes this after a sentence it thinks the speaker left open.
const UNFINISHED = /\s*(\.{3}|…)$/;
// Closing punctuation comes and goes until a sentence is final.
const CLOSING = /[\s.,;:!?…]+$/;

const joinWords = (words) => words.reduce((text, word) => (text && !word.join ? `${text} ${word.text}` : text + word.text), "");

/**
 * Follows one session's events; each call answers all the text recognized so
 * far. The engine's `tail`, its first guess at the latest sounds, is left out:
 * those words change most, and most arrive settled just as soon.
 */
function createTranscript() {
	let final = [];
	let open = [];
	return (events) => {
		for (const event of events) {
			if (event.type === "commit") {
				final.push(...event.words);
				open = [];
			} else if (event.type === "partial") {
				open = event.open;
			}
		}
		return joinWords([...final, ...open]).trim().replace(open.length > 0 ? CLOSING : UNFINISHED, "");
	};
}

function loadEngine(files) {
	const api = new WebAssembly.Instance(new WebAssembly.Module(readFileSync(MODULE))).exports;
	if (api.tinyasr_version() !== API_VERSION) throw new Error("unexpected TinyASR version");
	const errorText = api.tinylid_alloc(ERROR_BYTES);
	// Copies bytes into the engine for one call; the engine keeps its own copy.
	const lend = (bytes, use) => {
		const at = api.tinylid_alloc(bytes.length);
		if (!at) throw new Error("out of memory");
		new Uint8Array(api.memory.buffer, at, bytes.length).set(bytes);
		try {
			return use(at, bytes.length);
		} finally {
			api.tinylid_dealloc(at, bytes.length);
		}
	};
	const lendText = (text, use) => lend(Buffer.from(`${text}\0`), use);
	// The engine reuses the returned text on its next call, so it is copied here.
	const readText = (at) => {
		const memory = Buffer.from(api.memory.buffer);
		return memory.toString("utf8", at, memory.indexOf(0, at));
	};
	const readEvents = (at) => JSON.parse(readText(at));
	const models = lend(gunzipSync(readFileSync(files.recognizer)), (asr, asrBytes) =>
		lend(gunzipSync(readFileSync(files.vad)), (vad, vadBytes) => api.tinyasr_load(asr, asrBytes, vad, vadBytes, errorText, ERROR_BYTES)));
	if (!models) throw new Error(`the model could not be loaded: ${readText(errorText)}`);

	let session = 0;
	let follow;
	return {
		open({ language, vocabulary }) {
			api.tinyasr_session_free(session);
			follow = createTranscript();
			session = lendText(language, (code) => api.tinyasr_session_new(models, code, 0, 0, 0, errorText, ERROR_BYTES));
			if (!session) throw new Error(`the session could not start: ${readText(errorText)}`);
			if (vocabulary) lendText(vocabulary.join(", "), (words) => api.tinyasr_session_set_context(session, words, 0, 0, 0));
		},
		push: ({ samples }) => follow(readEvents(lend(new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength), (at) => api.tinyasr_session_push(session, at, samples.length)))),
		finish() {
			const text = follow(readEvents(api.tinyasr_session_finish(session)));
			api.tinyasr_session_free(session);
			session = 0;
			return text;
		},
	};
}

/**
 * Starts the recognizer's thread and loads the model. The caller waits for each
 * call before the next one. `push` and `finish` answer all the text recognized
 * since `open`. Any failure is final: later calls reject too.
 */
async function createTinyAsr(files) {
	const thread = new Worker(__filename, { workerData: files });
	let pending;
	let failure;
	const settle = (error, value) => {
		failure ??= error;
		const waiting = pending;
		pending = undefined;
		if (error) waiting?.reject(error);
		else waiting?.resolve(value);
	};
	thread.on("message", (value) => settle(undefined, value));
	thread.on("error", (error) => settle(error));
	thread.on("exit", () => settle(new Error("the recognizer stopped")));
	const call = (message) => new Promise((resolve, reject) => {
		if (failure) return reject(failure);
		pending = { resolve, reject };
		if (message) thread.postMessage(message);
	});
	await call();
	return {
		open: (language, vocabulary) => call({ type: "open", language, vocabulary }),
		push: (samples) => call({ type: "push", samples }),
		finish: () => call({ type: "finish" }),
		close: () => thread.terminate(),
	};
}

module.exports = { createTinyAsr, createTranscript };

if (!isMainThread && workerData?.recognizer) {
	const engine = loadEngine(workerData);
	parentPort.on("message", (message) => parentPort.postMessage(engine[message.type](message)));
	parentPort.postMessage(undefined);
}
