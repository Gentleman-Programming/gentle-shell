import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import test from "node:test";
import { parseVoiceSettingsFile, readVoiceMaxRecordingMinutes, readVoicePushToTalk, VOICE_SETTINGS_FILE, VOICE_SETTINGS_SCHEMA, writeVoicePushToTalk } from "../lib/voice-settings.ts";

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
	const path = writeVoicePushToTalk(true, options);
	assert.equal(path, join(home, VOICE_SETTINGS_FILE));
	assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { schema: VOICE_SETTINGS_SCHEMA, pushToTalk: true });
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
	writeFileSync(path, JSON.stringify({ schema: VOICE_SETTINGS_SCHEMA, pushToTalk: false, maxRecordingMinutes: 11 }));
	writeVoicePushToTalk(true, options);
	assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { schema: VOICE_SETTINGS_SCHEMA, pushToTalk: true });
});

test("the config home follows the environment when no home is given", () => {
	const home = scratchHome();
	writeVoicePushToTalk(true, { gentlePiConfigHome: home });
	assert.equal(readVoicePushToTalk({ env: { GENTLE_PI_CONFIG_HOME: home } }), true);
});
