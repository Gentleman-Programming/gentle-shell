import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { __testing, createGentleAiExtension } from "../extensions/gentle-ai.ts";
import {
	BACKGROUND_SUBAGENTS_DEFAULT_ON_MARKER,
	migrateBackgroundSubagentsDefaultOn,
	resolveBackgroundSubagentsPolicy,
} from "../lib/background-subagents-policy.ts";

// Background subagents default on, and a user whose global file still says
// `off` from the old opt-in default is switched on exactly once. A later
// explicit `off` is a choice made under the new default and is never flipped.

const POLICY_FILE = "background-subagents.json";

function scratch(t: TestContext): { cwd: string; configHome: string } {
	const root = mkdtempSync(join(tmpdir(), "gp-bg-on-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const cwd = join(root, "repo");
	mkdirSync(cwd, { recursive: true });
	return { cwd, configHome: join(root, "gentle-ai") };
}

function writePolicy(dir: string, body: string): string {
	mkdirSync(dir, { recursive: true });
	const path = join(dir, POLICY_FILE);
	writeFileSync(path, body);
	return path;
}

const policyBody = (policy: string) => JSON.stringify({ schema: "gentle-pi.background-subagents/v1", policy });
const resolve = (cwd: string, configHome: string) => resolveBackgroundSubagentsPolicy(cwd, { gentlePiConfigHome: configHome, env: {} });

test("no file and no env resolves on by default, and the migration writes nothing", (t) => {
	const { cwd, configHome } = scratch(t);
	assert.deepEqual([resolve(cwd, configHome).policy, resolve(cwd, configHome).source], ["on", "default"]);
	assert.equal(migrateBackgroundSubagentsDefaultOn(configHome), false);
	assert.equal(existsSync(configHome), false, "nothing is created in the config home");
});

test("an explicit env off still decides off when no file exists", (t) => {
	const { cwd, configHome } = scratch(t);
	const resolution = resolveBackgroundSubagentsPolicy(cwd, { gentlePiConfigHome: configHome, env: { GENTLE_PI_BACKGROUND_SUBAGENTS: "off" } });
	assert.deepEqual([resolution.policy, resolution.source], ["off", "environment"]);
});

test("a global off from the old default is switched on once and the marker is recorded", (t) => {
	const { cwd, configHome } = scratch(t);
	const file = writePolicy(configHome, policyBody("off"));
	assert.equal(resolve(cwd, configHome).policy, "off");
	assert.equal(migrateBackgroundSubagentsDefaultOn(configHome), true);
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { schema: "gentle-pi.background-subagents/v1", policy: "on" });
	assert.equal(existsSync(join(configHome, BACKGROUND_SUBAGENTS_DEFAULT_ON_MARKER)), true);
	assert.deepEqual([resolve(cwd, configHome).policy, resolve(cwd, configHome).source], ["on", "global_file"]);
});

test("after the migration ran, a user who sets off again keeps off", (t) => {
	const { cwd, configHome } = scratch(t);
	const file = writePolicy(configHome, policyBody("off"));
	assert.equal(migrateBackgroundSubagentsDefaultOn(configHome), true);
	writeFileSync(file, policyBody("off"));
	const before = readFileSync(file);
	assert.equal(migrateBackgroundSubagentsDefaultOn(configHome), false);
	assert.deepEqual(readFileSync(file), before);
	assert.equal(resolve(cwd, configHome).policy, "off");
});

test("an off written by the policy writer under the new default is never flipped", (t) => {
	const { cwd, configHome } = scratch(t);
	const file = __testing.writeGlobalBackgroundSubagentsPolicy("off", configHome);
	assert.equal(existsSync(join(configHome, BACKGROUND_SUBAGENTS_DEFAULT_ON_MARKER)), true, "the writer records the marker");
	const before = readFileSync(file);
	assert.equal(migrateBackgroundSubagentsDefaultOn(configHome), false);
	assert.deepEqual(readFileSync(file), before);
	assert.equal(resolve(cwd, configHome).policy, "off");
});

test("a malformed global file stays fail-closed off and is not rewritten", (t) => {
	const { cwd, configHome } = scratch(t);
	const file = writePolicy(configHome, "{malformed");
	assert.equal(migrateBackgroundSubagentsDefaultOn(configHome), false);
	assert.equal(readFileSync(file, "utf8"), "{malformed");
	assert.deepEqual(readdirSync(configHome), [POLICY_FILE], "no marker is written");
	const resolution = resolve(cwd, configHome);
	assert.deepEqual([resolution.policy, resolution.malformed], ["off", true]);
});

test("a global file already on is left alone and no marker is written", (t) => {
	const { configHome } = scratch(t);
	const file = writePolicy(configHome, policyBody("on"));
	const before = readFileSync(file);
	assert.equal(migrateBackgroundSubagentsDefaultOn(configHome), false);
	assert.deepEqual(readFileSync(file), before);
	assert.deepEqual(readdirSync(configHome), [POLICY_FILE]);
});

test("a project file off is an explicit per-project choice and is never touched", (t) => {
	const { cwd, configHome } = scratch(t);
	const project = writePolicy(join(cwd, ".pi", "gentle-ai"), policyBody("off"));
	const before = readFileSync(project);
	assert.equal(migrateBackgroundSubagentsDefaultOn(configHome), false);
	assert.deepEqual(readFileSync(project), before);
	assert.deepEqual([resolve(cwd, configHome).policy, resolve(cwd, configHome).source], ["off", "project_file"]);
});

function startSession(env: NodeJS.ProcessEnv): Promise<unknown> {
	const handlers: Array<(event: unknown, ctx: unknown) => unknown> = [];
	const pi = {
		on(name: string, handler: (event: unknown, ctx: unknown) => unknown) { if (name === "session_start") handlers.push(handler); },
		registerTool() {},
		registerCommand() {},
	} as unknown as ExtensionAPI;
	createGentleAiExtension({ nativeReviewCli: null, processEnv: env })(pi);
	return Promise.allSettled(handlers.map(async (handler) => handler({ type: "session_start", reason: "startup" }, { sessionManager: {}, hasUI: false })));
}

test("a primary session start runs the one-time switch; a child session never writes", async (t) => {
	const primary = scratch(t);
	const primaryFile = writePolicy(primary.configHome, policyBody("off"));
	const previousConfigHome = process.env.GENTLE_PI_CONFIG_HOME;
	t.after(() => {
		if (previousConfigHome === undefined) delete process.env.GENTLE_PI_CONFIG_HOME;
		else process.env.GENTLE_PI_CONFIG_HOME = previousConfigHome;
	});
	process.env.GENTLE_PI_CONFIG_HOME = primary.configHome;
	await startSession({ ...process.env, GENTLE_PI_AGENTS_CHILD: undefined });
	assert.deepEqual(JSON.parse(readFileSync(primaryFile, "utf8")).policy, "on");
	assert.equal(existsSync(join(primary.configHome, BACKGROUND_SUBAGENTS_DEFAULT_ON_MARKER)), true);

	const child = scratch(t);
	const childFile = writePolicy(child.configHome, policyBody("off"));
	const before = readFileSync(childFile);
	process.env.GENTLE_PI_CONFIG_HOME = child.configHome;
	await startSession({ ...process.env, GENTLE_PI_AGENTS_CHILD: "1" });
	assert.deepEqual(readFileSync(childFile), before);
	assert.deepEqual(readdirSync(child.configHome), [POLICY_FILE]);
});

// R3-002: tests inject a partial `processEnv` ({}, or only GENTLE_PI_AGENTS_CHILD)
// while the suite runner pins GENTLE_PI_CONFIG_HOME on process.env only. The
// switch must follow the config home the policy resolver and the command use
// (process.env), never fall back to the real home through that partial env.
test("a session start with a partial injected env switches the pinned config home, never the home directory", async (t) => {
	const pinned = scratch(t);
	const home = join(pinned.configHome, "..", "home");
	const homeFile = writePolicy(join(home, ".pi", "gentle-ai"), policyBody("off"));
	const pinnedFile = writePolicy(pinned.configHome, policyBody("off"));
	const previous = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, GENTLE_PI_CONFIG_HOME: process.env.GENTLE_PI_CONFIG_HOME };
	t.after(() => {
		for (const [key, value] of Object.entries(previous)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});
	process.env.HOME = home;
	process.env.USERPROFILE = home;
	process.env.GENTLE_PI_CONFIG_HOME = pinned.configHome;
	const homeBefore = readFileSync(homeFile);
	for (const env of [{}, { GENTLE_PI_AGENTS_CHILD: "0" }]) await startSession(env);
	assert.deepEqual(readFileSync(homeFile), homeBefore, "the home directory's policy file is untouched");
	assert.deepEqual(readdirSync(join(home, ".pi", "gentle-ai")), [POLICY_FILE], "no marker lands in the home directory");
	assert.equal(JSON.parse(readFileSync(pinnedFile, "utf8")).policy, "on");
	assert.equal(existsSync(join(pinned.configHome, BACKGROUND_SUBAGENTS_DEFAULT_ON_MARKER)), true, "the marker belongs to the pinned config home");
});

test("an unrecognized env value falls through to the on default", (t) => {
	const { cwd, configHome } = scratch(t);
	const resolved = resolveBackgroundSubagentsPolicy(cwd, { gentlePiConfigHome: configHome, env: { GENTLE_PI_BACKGROUND_SUBAGENTS: "ON" } });
	assert.deepEqual([resolved.policy, resolved.source], ["on", "default"]);
});

test("an off file with an extra key is malformed and never migrated", (t) => {
	const { configHome } = scratch(t);
	const raw = JSON.stringify({ schema: "gentle-pi.background-subagents/v1", policy: "off", extra: 1 });
	const file = writePolicy(configHome, raw);
	assert.equal(migrateBackgroundSubagentsDefaultOn(configHome), false);
	assert.equal(readFileSync(file, "utf8"), raw);
	assert.deepEqual(readdirSync(configHome), [POLICY_FILE]);
});

// A failed rewrite must not leave the claimed marker behind: it would stop every
// later start from retrying the one-time switch, keeping the old `off` forever.
test("a failed rewrite releases the marker it claimed, so a later start retries", (t) => {
	const { cwd, configHome } = scratch(t);
	const file = writePolicy(configHome, policyBody("off"));
	// The directory stays writable, so the scratch teardown removes the file either way.
	chmodSync(file, 0o444);
	try {
		writeFileSync(file, policyBody("off"));
		t.skip("chmod does not make the file read-only here (Windows or root)");
		return;
	} catch { /* read-only as intended */ }
	assert.throws(() => migrateBackgroundSubagentsDefaultOn(configHome));
	assert.equal(existsSync(join(configHome, BACKGROUND_SUBAGENTS_DEFAULT_ON_MARKER)), false, "the claimed marker is released");
	assert.equal(resolve(cwd, configHome).policy, "off");
	chmodSync(file, 0o644);
	assert.equal(migrateBackgroundSubagentsDefaultOn(configHome), true);
	assert.equal(resolve(cwd, configHome).policy, "on");
	assert.equal(existsSync(join(configHome, BACKGROUND_SUBAGENTS_DEFAULT_ON_MARKER)), true);
});
