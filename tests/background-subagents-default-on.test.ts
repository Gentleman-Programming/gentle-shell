import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
	await startSession({ ...process.env, GENTLE_PI_CONFIG_HOME: primary.configHome, GENTLE_PI_AGENTS_CHILD: undefined });
	assert.deepEqual(JSON.parse(readFileSync(primaryFile, "utf8")).policy, "on");
	assert.equal(existsSync(join(primary.configHome, BACKGROUND_SUBAGENTS_DEFAULT_ON_MARKER)), true);

	const child = scratch(t);
	const childFile = writePolicy(child.configHome, policyBody("off"));
	const before = readFileSync(childFile);
	await startSession({ ...process.env, GENTLE_PI_CONFIG_HOME: child.configHome, GENTLE_PI_AGENTS_CHILD: "1" });
	assert.deepEqual(readFileSync(childFile), before);
	assert.deepEqual(readdirSync(child.configHome), [POLICY_FILE]);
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
