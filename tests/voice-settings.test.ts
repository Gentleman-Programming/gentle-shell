import assert from "node:assert/strict";
import fs, { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import test from "node:test";
import { parseVoiceSettingsFile, readVoiceEngine, readVoiceMaxRecordingMinutes, readVoicePushToTalk, readVoiceVocabulary, VOICE_SETTINGS_FILE, VOICE_SETTINGS_SCHEMA, writeVoicePushToTalk, readVoiceMicrophone, updateVoiceSettings } from "../lib/voice-settings.ts";

// The persisted preferences, in isolated scratch config homes.
const homes: string[] = [];
const scratchHome = () => {
	const home = mkdtempSync(join(tmpdir(), "voice-settings-"));
	homes.push(home);
	return home;
};
after(() => {
	for (const home of homes) rmSync(home, { recursive: true, force: true });
});

test("push-to-talk is off until written, and a written value survives a fresh read", () => {
	const home = scratchHome();
	const options = { gentlePiConfigHome: home };
	assert.equal(readVoicePushToTalk(options), false);
	assert.deepEqual(readdirSync(home), []);
	const path = writeVoicePushToTalk(true, options);
	assert.equal(path, join(home, VOICE_SETTINGS_FILE));
	assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { schema: VOICE_SETTINGS_SCHEMA, pushToTalk: true });
	assert.deepEqual(readdirSync(home), [VOICE_SETTINGS_FILE]);
	// A reload only re-reads the file.
	assert.equal(readVoicePushToTalk({ gentlePiConfigHome: home }), true);
	writeVoicePushToTalk(false, options);
	assert.equal(readVoicePushToTalk(options), false);
});

test("a malformed or foreign settings file reads as off", () => {
	const home = scratchHome();
	const path = join(home, VOICE_SETTINGS_FILE);
	for (const raw of ["not json", "[]", `{"schema":"${VOICE_SETTINGS_SCHEMA}","pushToTalk":"yes"}`, `{"schema":"other","pushToTalk":true}`, `{"schema":"${VOICE_SETTINGS_SCHEMA}","pushToTalk":true,"extra":1}`]) {
		writeFileSync(path, raw);
		assert.equal(readVoicePushToTalk({ gentlePiConfigHome: home }), false, raw);
	}
});

test("the public parser still returns booleans or undefined for legacy files", () => {
	for (const pushToTalk of [true, false, "yes", undefined]) {
		const raw = JSON.stringify({ schema: VOICE_SETTINGS_SCHEMA, pushToTalk });
		assert.equal(parseVoiceSettingsFile(raw), typeof pushToTalk === "boolean" ? pushToTalk : undefined);
	}
});

test("the vocabulary keeps usable words and survives toggling push-to-talk", () => {
	const home = scratchHome();
	const options = { gentlePiConfigHome: home };
	const path = join(home, VOICE_SETTINGS_FILE);
	assert.deepEqual(readVoiceVocabulary(options), []);
	const write = (vocabulary: unknown) => writeFileSync(path, JSON.stringify({ schema: VOICE_SETTINGS_SCHEMA, pushToTalk: false, maxRecordingMinutes: 5, vocabulary }));
	write([" Gentle Shell ", "engram", "engram", "C#", "ñandú", "", "a/b", "score:9", "two\nlines", "x".repeat(41), 7, null]);
	assert.deepEqual(readVoiceVocabulary(options), ["Gentle Shell", "engram", "C#", "ñandú"]);
	writeVoicePushToTalk(true, options);
	assert.deepEqual(readVoiceVocabulary(options), ["Gentle Shell", "engram", "C#", "ñandú"]);
	assert.equal(readVoiceMaxRecordingMinutes(options), 5);
	write(Array.from({ length: 150 }, (_, i) => `word${i}`));
	assert.equal(readVoiceVocabulary(options).length, 100);
	for (const vocabulary of ["engram", {}, null, undefined]) {
		write(vocabulary);
		assert.deepEqual(readVoiceVocabulary(options), []);
		assert.equal(readVoiceMaxRecordingMinutes(options), 5, "the other settings still count");
	}
});

test("only integer recording limits from 1 through 10 are accepted independently of the toggle", () => {
	const home = scratchHome();
	const options = { gentlePiConfigHome: home };
	const path = join(home, VOICE_SETTINGS_FILE);
	for (const [value, expected] of [[1, 1], [6, 6], [10, 10], [undefined, undefined], [0, undefined], [11, undefined], [-1, undefined], [1.5, undefined], ["5", undefined], [true, undefined], [null, undefined], [{}, undefined]] as const) {
		const raw = JSON.stringify({ schema: VOICE_SETTINGS_SCHEMA, pushToTalk: true, maxRecordingMinutes: value });
		writeFileSync(path, raw);
		assert.equal(parseVoiceSettingsFile(raw), true, raw);
		assert.equal(readVoicePushToTalk(options), true, raw);
		assert.equal(readVoiceMaxRecordingMinutes(options), expected, raw);
		assert.equal(readFileSync(path, "utf8"), raw, "reading never changes preferences");
	}
	assert.equal(readVoiceMaxRecordingMinutes({ gentlePiConfigHome: scratchHome() }), undefined, "missing file");
	for (const pushToTalk of [false, "yes", undefined]) {
		writeFileSync(path, JSON.stringify({ schema: VOICE_SETTINGS_SCHEMA, pushToTalk, maxRecordingMinutes: 5 }));
		assert.equal(readVoiceMaxRecordingMinutes(options), 5);
		assert.equal(readVoicePushToTalk(options), false);
	}
	for (const raw of ["not json", "[]", '{"schema":"other","maxRecordingMinutes":5}']) {
		writeFileSync(path, raw);
		assert.equal(readVoiceMaxRecordingMinutes(options), undefined, raw);
		assert.equal(readVoicePushToTalk(options), false, raw);
	}
});

test("a denied settings read keeps reads tolerant and rejects toggle writes before creating a temporary file", (t) => {
	const home = scratchHome();
	const options = { gentlePiConfigHome: home };
	const path = join(home, VOICE_SETTINGS_FILE);
	writeFileSync(path, `${JSON.stringify({ schema: VOICE_SETTINGS_SCHEMA, pushToTalk: true, maxRecordingMinutes: 10 }, null, 2)}\n`);
	const before = readFileSync(path);
	const entries = readdirSync(home);
	const denied = Object.assign(new Error("fixture access denied"), { code: "EACCES" });
	const originalRead = fs.readFileSync;
	t.mock.method(fs, "readFileSync", (...args: Parameters<typeof fs.readFileSync>) => {
		if (args[0] === path) throw denied;
		return originalRead(...args);
	});
	const writes = t.mock.method(fs, "writeFileSync");
	syncBuiltinESMExports();
	try {
		assert.equal(readVoicePushToTalk(options), false);
		assert.equal(readVoiceMaxRecordingMinutes(options), undefined);
		assert.throws(() => writeVoicePushToTalk(false, options), (error) => error === denied);
		assert.equal(writes.mock.callCount(), 0);
	} finally {
		t.mock.restoreAll();
		syncBuiltinESMExports();
	}
	assert.deepEqual(readFileSync(path), before);
	assert.deepEqual(readdirSync(home), entries);
});

test("toggle writes preserve valid limits, omit invalid limits and keep the file private", () => {
	const home = scratchHome();
	const options = { gentlePiConfigHome: home };
	const path = join(home, VOICE_SETTINGS_FILE);
	writeFileSync(path, JSON.stringify({ schema: VOICE_SETTINGS_SCHEMA, pushToTalk: false, maxRecordingMinutes: 10 }), { mode: 0o644 });
	for (const enabled of [true, false]) {
		assert.equal(writeVoicePushToTalk(enabled, options), path);
		assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { schema: VOICE_SETTINGS_SCHEMA, pushToTalk: enabled, maxRecordingMinutes: 10 });
		assert.equal(readVoiceMaxRecordingMinutes(options), 10);
		assert.equal(readVoicePushToTalk(options), enabled);
		if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o777, 0o600);
		assert.deepEqual(readdirSync(home), [VOICE_SETTINGS_FILE]);
	}
	for (const raw of [JSON.stringify({ schema: VOICE_SETTINGS_SCHEMA, pushToTalk: false, maxRecordingMinutes: 11 }), "not json"]) {
		writeFileSync(path, raw);
		assert.equal(writeVoicePushToTalk(true, options), path);
		assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { schema: VOICE_SETTINGS_SCHEMA, pushToTalk: true });
		assert.deepEqual(readdirSync(home), [VOICE_SETTINGS_FILE]);
	}
});

test("the config home follows the environment when no home is given", () => {
	const home = scratchHome();
	writeVoicePushToTalk(true, { gentlePiConfigHome: home });
	assert.equal(readVoicePushToTalk({ env: { GENTLE_PI_CONFIG_HOME: home } }), true);
});

test("the microphone and the vocabulary are saved one at a time and keep the rest", () => {
	const options = { gentlePiConfigHome: scratchHome() };
	const path = join(options.gentlePiConfigHome, VOICE_SETTINGS_FILE);
	writeFileSync(path, JSON.stringify({ schema: VOICE_SETTINGS_SCHEMA, pushToTalk: true, maxRecordingMinutes: 5, vocabulary: ["engram"] }));
	assert.equal(readVoiceMicrophone(options), undefined);
	updateVoiceSettings({ microphone: { id: "wasapi:{1}", name: "Headset" } }, options);
	updateVoiceSettings({ vocabulary: ["clippy", "Vetácora"] }, options);
	writeVoicePushToTalk(false, options);
	assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { schema: VOICE_SETTINGS_SCHEMA, pushToTalk: false, maxRecordingMinutes: 5, vocabulary: ["clippy", "Vetácora"], microphone: { id: "wasapi:{1}", name: "Headset" } });
	updateVoiceSettings({ microphone: undefined }, options);
	updateVoiceSettings({ vocabulary: [] }, options);
	assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { schema: VOICE_SETTINGS_SCHEMA, pushToTalk: false, maxRecordingMinutes: 5 });
});

test("a malformed microphone falls back to the default and keeps the other settings", () => {
	const options = { gentlePiConfigHome: scratchHome() };
	for (const microphone of ["headset", { id: "" }, { id: "a", name: 3 }, { id: "a\nb", name: "x" }, { id: "x".repeat(513), name: "x" }]) {
		writeFileSync(join(options.gentlePiConfigHome, VOICE_SETTINGS_FILE), JSON.stringify({ schema: VOICE_SETTINGS_SCHEMA, pushToTalk: true, microphone }));
		assert.equal(readVoiceMicrophone(options), undefined);
		assert.equal(readVoicePushToTalk(options), true);
	}
});

test("the speech engine is Parakeet until a usable one is saved, and choosing it keeps the other settings", () => {
	const home = scratchHome();
	const options = { gentlePiConfigHome: home };
	const path = join(home, VOICE_SETTINGS_FILE);
	assert.deepEqual(readVoiceEngine(options), { id: "parakeet" });
	for (const engine of ["tinyasr", { id: "tinyasr" }, { id: "tinyasr", language: "fr" }, { id: "other" }]) {
		writeFileSync(path, JSON.stringify({ schema: VOICE_SETTINGS_SCHEMA, pushToTalk: true, vocabulary: ["engram"], engine }));
		assert.deepEqual(readVoiceEngine(options), { id: "parakeet" }, JSON.stringify(engine));
		assert.equal(readVoicePushToTalk(options), true);
	}
	updateVoiceSettings({ engine: { id: "tinyasr", language: "es" } }, options);
	assert.deepEqual(readVoiceEngine(options), { id: "tinyasr", language: "es" });
	writeVoicePushToTalk(false, options);
	assert.deepEqual(readVoiceEngine(options), { id: "tinyasr", language: "es" });
	assert.deepEqual(readVoiceVocabulary(options), ["engram"]);
	// Back to Parakeet leaves a file an older Gentle Shell still reads.
	updateVoiceSettings({ engine: { id: "parakeet" } }, options);
	assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { schema: VOICE_SETTINGS_SCHEMA, pushToTalk: false, vocabulary: ["engram"] });
});
