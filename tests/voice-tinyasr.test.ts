import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { TINYASR_MODULE } from "../lib/voice-artifacts.ts";

// The packaged WebAssembly module itself. Recognizing speech needs the model,
// which is never downloaded by a test.

const { createTinyAsr, createTranscript } = createRequire(import.meta.url)("../scripts/voice-tinyasr.cjs");
const modulePath = fileURLToPath(new URL(`../${TINYASR_MODULE.path}`, import.meta.url));

test("the text keeps final words once and replaces the open ones", () => {
	const words = (...texts: string[]) => texts.map((text) => ({ text, start: 0, end: 0 }));
	const follow = createTranscript();
	assert.equal(follow([]), "");
	assert.equal(follow([{ type: "partial", open: words("Hola,", "mudo."), tail: words("que") }]), "Hola, mudo", "neither the first guess nor closing punctuation is shown yet");
	assert.equal(follow([{ type: "partial", open: words("Hola,", "mundo..."), tail: [] }, { type: "eou", at: 1, p: 0.2 }]), "Hola, mundo");
	assert.equal(follow([{ type: "commit", words: words("Hola,", "mundo.") }]), "Hola, mundo.");
	assert.equal(follow([{ type: "partial", open: [...words("Sí"), { text: "gue", start: 0, end: 0, join: true }], tail: [] }]), "Hola, mundo. Sígue");
	assert.equal(follow([{ type: "commit", words: words("Sigue...") }]), "Hola, mundo. Sigue");
	assert.equal(createTranscript()([{ type: "commit", words: words("otra") }]), "otra", "sessions share no text");
});

test("the packaged module is the pinned build and imports nothing", () => {
	const bytes = readFileSync(modulePath);
	assert.equal(createHash("sha256").update(bytes).digest("hex"), TINYASR_MODULE.sha256);
	assert.deepEqual(WebAssembly.Module.imports(new WebAssembly.Module(bytes)), []);
});

test("the module runs in its thread and refuses a model it cannot read", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "voice-tinyasr-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const recognizer = join(dir, "model.gz");
	writeFileSync(recognizer, gzipSync("not a model"));
	await assert.rejects(createTinyAsr({ recognizer, vad: recognizer }), /the model could not be loaded/);
	await assert.rejects(createTinyAsr({ recognizer: join(dir, "missing.gz"), vad: recognizer }), /ENOENT/);
});
