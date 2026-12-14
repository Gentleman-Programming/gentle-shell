import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import desktopRpc from "../extensions/gentle-desktop-rpc.ts";
import { INTERACTIVE_HOST_ENV } from "../lib/rpc-host.ts";
import { DESKTOP_RPC_SCHEMA, DesktopRpcRouter } from "../lib/desktop-rpc.ts";
import {
	DESKTOP_TELEMETRY_METHODS,
	INVALID_TELEMETRY_PARAMS,
	TELEMETRY_BINARY_MISSING,
	TELEMETRY_COMMAND_FAILED,
	TELEMETRY_OUTPUT_INVALID,
	TELEMETRY_POLICY_UNSUPPORTED,
	TELEMETRY_TIMEOUT,
	deriveTelemetryToggle,
} from "../lib/desktop-rpc-telemetry.ts";
import { DesktopTelemetryBridge } from "../lib/desktop-telemetry-service.ts";
import { DesktopTelemetryWatcher, telemetryStateDirectory } from "../lib/desktop-telemetry-watcher.ts";
import type { ExecFileRequest, ExecFileResult } from "../lib/native-review-cli.ts";

// get_telemetry / set_telemetry (gentle-shell#3586). The tests drive the real
// Desktop router with the bridge as its domain and a fake gentle-ai that
// models the binary's own policy decision (state file, first-run notice, env
// locks), counting every invocation.

const SECRET_INSTALL_ID = "11111111-2222-3333-4444-555555555555";
const SECRET_ENDPOINT = "https://telemetry.example.invalid/v1/events";

interface FakeState {
	/** undefined = the state file does not exist. */
	enabled?: boolean;
	noticeShown: boolean;
	/** An environment lock (DO_NOT_TRACK, GENTLE_AI_TELEMETRY, CI) wins over the state. */
	lock?: string;
}

function result(partial: Partial<ExecFileResult> = {}): ExecFileResult {
	return { stdout: "", stderr: "", exitCode: 0, signal: null, timedOut: false, outputLimitExceeded: false, ...partial };
}

function policyOf(state: FakeState): Record<string, unknown> {
	if (state.lock !== undefined) return { enabled: false, source: state.lock, reason: "disabled" };
	if (state.enabled === undefined) return { enabled: false, source: "state", reason: "state_unavailable" };
	if (!state.enabled) return { enabled: false, source: "state", reason: "disabled" };
	if (!state.noticeShown) return { enabled: false, source: "default", reason: "enrollment_pending" };
	return { enabled: true, source: "state", reason: "enabled" };
}

type Override = (args: readonly string[]) => ExecFileResult | undefined;

function fakeGentleAi(state: FakeState, override: Override = () => undefined) {
	const calls: Array<{ args: readonly string[]; request: ExecFileRequest }> = [];
	const exec = async (request: ExecFileRequest): Promise<ExecFileResult> => {
		calls.push({ args: request.arguments, request });
		const custom = override(request.arguments);
		if (custom !== undefined) return custom;
		const [group, verb] = request.arguments;
		assert.equal(group, "telemetry");
		if (verb === "policy") return result({ stdout: `${JSON.stringify(policyOf(state))}\n` });
		if (verb === "enable" || verb === "disable") {
			state.enabled = verb === "enable";
			// Real gentle-ai prints identifiers here; the bridge must drop them.
			return result({ stdout: JSON.stringify({ enabled: state.enabled, install_id: SECRET_INSTALL_ID, endpoint: SECRET_ENDPOINT }) });
		}
		if (verb === "status") {
			// `status` creates the state file as a side effect.
			state.enabled ??= false;
			return result({ stdout: "{}" });
		}
		return result({ exitCode: 2, stderr: `unknown telemetry command ${verb}` });
	};
	return { exec, calls, verbs: () => calls.map((call) => call.args.join(" ")) };
}

function harness(exec: (request: ExecFileRequest) => Promise<ExecFileResult>, options: { resolveBinary?: () => string } = {}) {
	const bridge = new DesktopTelemetryBridge({ exec, resolveBinary: options.resolveBinary ?? (() => "/fake/gentle-ai") });
	const lines: any[] = [];
	const router = new DesktopRpcRouter(["capabilities", "get_snapshot", ...DESKTOP_TELEMETRY_METHODS], [], () => ({}), (method, params) => bridge.handle(method, params));
	router.start((line) => lines.push(JSON.parse(line)));
	let n = 0;
	return {
		lines,
		async call(method: string, params: Record<string, unknown> = {}) {
			const requestId = `req-${++n}`;
			await router.handle(JSON.stringify({ schema: DESKTOP_RPC_SCHEMA, requestId, method, params }));
			const response = lines.find((line) => line.requestId === requestId);
			assert.ok(response, "exactly one response");
			return response;
		},
	};
}

function expectOk(response: any, data: Record<string, unknown>): void {
	assert.equal(response.ok, true);
	assert.deepEqual(response.data, data);
}

function expectError(response: any, error: { code: string; message: string }): void {
	assert.equal(response.ok, false);
	assert.deepEqual(response.error, error);
	assert.equal(response.data, undefined);
}

// ---- Capabilities ----

test("the methods are advertised, and the event only where a watcher backs it", async () => {
	// The bare router below is given no events: nothing backs telemetry_changed there.
	const app = harness(fakeGentleAi({ noticeShown: false }).exec);
	const response = await app.call("capabilities");
	assert.ok(response.data.methods.includes("get_telemetry"));
	assert.ok(response.data.methods.includes("set_telemetry"));
	assert.ok(!response.data.events.includes("telemetry_changed"));
});

// ---- S2 table, one case per row ----

const ROWS: Array<{ name: string; state: FakeState; policy: Record<string, unknown>; toggle: string; locked: boolean }> = [
	{ name: "enabled", state: { enabled: true, noticeShown: true }, policy: { enabled: true, source: "state", reason: "enabled" }, toggle: "on", locked: false },
	{ name: "enrollment_pending", state: { enabled: true, noticeShown: false }, policy: { enabled: false, source: "default", reason: "enrollment_pending" }, toggle: "on", locked: false },
	{ name: "disabled by the user's own state", state: { enabled: false, noticeShown: true }, policy: { enabled: false, source: "state", reason: "disabled" }, toggle: "off", locked: false },
	{ name: "disabled by DO_NOT_TRACK", state: { enabled: true, noticeShown: true, lock: "DO_NOT_TRACK" }, policy: { enabled: false, source: "DO_NOT_TRACK", reason: "disabled" }, toggle: "off", locked: true },
	{ name: "disabled by GENTLE_AI_TELEMETRY", state: { enabled: true, noticeShown: true, lock: "GENTLE_AI_TELEMETRY" }, policy: { enabled: false, source: "GENTLE_AI_TELEMETRY", reason: "disabled" }, toggle: "off", locked: true },
	{ name: "disabled by CI", state: { noticeShown: false, lock: "CI" }, policy: { enabled: false, source: "CI", reason: "disabled" }, toggle: "off", locked: true },
	{ name: "state_unavailable (missing state file)", state: { noticeShown: false }, policy: { enabled: false, source: "state", reason: "state_unavailable" }, toggle: "unset", locked: false },
];

for (const row of ROWS) {
	test(`get_telemetry: ${row.name} -> toggle ${row.toggle}, locked ${row.locked}`, async () => {
		const fake = fakeGentleAi(row.state);
		const app = harness(fake.exec);
		expectOk(await app.call("get_telemetry"), { ...row.policy, toggle: row.toggle, locked: row.locked });
		assert.deepEqual(fake.verbs(), ["telemetry policy --json"], "reads run policy --json only");
		assert.equal(fake.calls[0]!.request.timeoutMs, 5_000);
	});
}

test("the derivation never keys on source alone", () => {
	assert.deepEqual(deriveTelemetryToggle({ reason: "state_unavailable", source: "state" }), { toggle: "unset", locked: false });
	assert.deepEqual(deriveTelemetryToggle({ reason: "disabled", source: "state" }), { toggle: "off", locked: false });
	assert.deepEqual(deriveTelemetryToggle({ reason: "enabled", source: "CI" }), { toggle: "on", locked: false });
	assert.equal(deriveTelemetryToggle({ reason: "disabled", source: "something_new" }), undefined);
	assert.equal(deriveTelemetryToggle({ reason: "something_new", source: "state" }), undefined);
});

// ---- set_telemetry ----

test("set_telemetry enable on a fresh install answers on + enrollment_pending and never touches the notice", async () => {
	const state: FakeState = { noticeShown: false };
	const fake = fakeGentleAi(state);
	const app = harness(fake.exec);
	expectOk(await app.call("set_telemetry", { enabled: true }), { enabled: false, source: "default", reason: "enrollment_pending", toggle: "on", locked: false });
	assert.deepEqual(fake.verbs(), ["telemetry enable --json", "telemetry policy --json"]);
	assert.equal(state.noticeShown, false);
});

test("set_telemetry disable writes the preference and answers the re-read policy", async () => {
	const state: FakeState = { enabled: true, noticeShown: true };
	const fake = fakeGentleAi(state);
	const app = harness(fake.exec);
	expectOk(await app.call("set_telemetry", { enabled: false }), { enabled: false, source: "state", reason: "disabled", toggle: "off", locked: false });
	assert.deepEqual(fake.verbs(), ["telemetry disable --json", "telemetry policy --json"]);
	assert.equal(state.enabled, false);
});

test("set_telemetry on an unset install can enable and then disable", async () => {
	const app = harness(fakeGentleAi({ noticeShown: true }).exec);
	assert.equal((await app.call("get_telemetry")).data.toggle, "unset");
	assert.equal((await app.call("set_telemetry", { enabled: true })).data.toggle, "on");
	assert.equal((await app.call("set_telemetry", { enabled: false })).data.toggle, "off");
});

test("set_telemetry while locked still writes the preference and returns the locked policy", async () => {
	const state: FakeState = { enabled: false, noticeShown: true, lock: "DO_NOT_TRACK" };
	const fake = fakeGentleAi(state);
	const app = harness(fake.exec);
	expectOk(await app.call("set_telemetry", { enabled: true }), { enabled: false, source: "DO_NOT_TRACK", reason: "disabled", toggle: "off", locked: true });
	assert.deepEqual(fake.verbs(), ["telemetry enable --json", "telemetry policy --json"]);
	assert.equal(state.enabled, true, "the preference was written");
});

test("install_id and endpoint never reach the wire, and status is never invoked", async () => {
	const fake = fakeGentleAi({ noticeShown: false });
	const app = harness(fake.exec);
	await app.call("get_telemetry");
	await app.call("set_telemetry", { enabled: true });
	await app.call("set_telemetry", { enabled: false });
	const wire = JSON.stringify(app.lines);
	assert.ok(!wire.includes(SECRET_INSTALL_ID));
	assert.ok(!wire.includes(SECRET_ENDPOINT));
	assert.ok(!wire.includes("install_id"));
	assert.ok(!wire.includes("endpoint"));
	assert.ok(fake.calls.every((call) => call.args[1] !== "status"), "status is never run");
});

// ---- Parameters ----

test("invalid params are refused before gentle-ai runs", async () => {
	const fake = fakeGentleAi({ noticeShown: false });
	const app = harness(fake.exec);
	for (const params of [{}, { enabled: "yes" }, { enabled: 1 }, { enabled: true, extra: 1 }, { other: true }]) {
		expectError(await app.call("set_telemetry", params), INVALID_TELEMETRY_PARAMS);
	}
	expectError(await app.call("get_telemetry", { enabled: true }), INVALID_TELEMETRY_PARAMS);
	assert.equal(fake.calls.length, 0);
});

// ---- Typed errors ----

test("a missing binary is telemetry_binary_missing (resolver throws, or ENOENT)", async () => {
	const fake = fakeGentleAi({ noticeShown: false });
	const unresolved = harness(fake.exec, { resolveBinary: () => { throw new Error("C:\\secret\\path is missing"); } });
	expectError(await unresolved.call("get_telemetry"), TELEMETRY_BINARY_MISSING);
	expectError(await unresolved.call("set_telemetry", { enabled: true }), TELEMETRY_BINARY_MISSING);
	assert.equal(fake.calls.length, 0);
	const enoent = harness(async () => { throw Object.assign(new Error("spawn C:\\secret ENOENT"), { code: "ENOENT" }); });
	expectError(await enoent.call("get_telemetry"), TELEMETRY_BINARY_MISSING);
});

test("a timeout is telemetry_timeout, on a read and on the write", async () => {
	const app = harness(fakeGentleAi({ noticeShown: false }, () => result({ timedOut: true, exitCode: 1 })).exec);
	expectError(await app.call("get_telemetry"), TELEMETRY_TIMEOUT);
	expectError(await app.call("set_telemetry", { enabled: false }), TELEMETRY_TIMEOUT);
});

test("a non-zero exit is telemetry_command_failed and never carries the process output", async () => {
	const app = harness(fakeGentleAi({ noticeShown: false }, () => result({ exitCode: 1, stderr: `boom ${SECRET_ENDPOINT} C:\\secret` })).exec);
	expectError(await app.call("get_telemetry"), TELEMETRY_COMMAND_FAILED);
	expectError(await app.call("set_telemetry", { enabled: true }), TELEMETRY_COMMAND_FAILED);
	assert.ok(!JSON.stringify(app.lines).includes("secret"));
});

test("a failed write does not re-read or answer a policy", async () => {
	const fake = fakeGentleAi({ noticeShown: false }, (args) => (args[1] === "enable" ? result({ exitCode: 1 }) : undefined));
	const app = harness(fake.exec);
	expectError(await app.call("set_telemetry", { enabled: true }), TELEMETRY_COMMAND_FAILED);
	assert.deepEqual(fake.verbs(), ["telemetry enable --json"]);
});

test("a lock source differing only in case or whitespace is telemetry_output_invalid", async () => {
	for (const source of ["ci", "DO_NOT_TRACK "]) {
		const app = harness(fakeGentleAi({ noticeShown: false }, () => result({ stdout: JSON.stringify({ enabled: false, source, reason: "disabled" }) })).exec);
		expectError(await app.call("get_telemetry"), TELEMETRY_OUTPUT_INVALID);
	}
});

test("unparseable policy output is telemetry_output_invalid, never a fabricated policy", async () => {
	const outputs = [
		"not json",
		"[]",
		"null",
		"{}",
		"",
		JSON.stringify({ enabled: "yes", source: "state", reason: "enabled" }),
		JSON.stringify({ enabled: false, source: "state", reason: "brand_new_reason" }),
		JSON.stringify({ enabled: false, source: "elsewhere", reason: "disabled" }),
	];
	for (const stdout of outputs) {
		const app = harness(fakeGentleAi({ noticeShown: false }, () => result({ stdout })).exec);
		expectError(await app.call("get_telemetry"), TELEMETRY_OUTPUT_INVALID);
	}
	const exceeded = harness(fakeGentleAi({ noticeShown: false }, () => result({ outputLimitExceeded: true })).exec);
	expectError(await exceeded.call("get_telemetry"), TELEMETRY_OUTPUT_INVALID);
});

test("v2.7.0 (telemetry group, no policy): the write works, the re-read is telemetry_policy_unsupported", async () => {
	const v270: Override = (args) => (args[1] === "policy" ? result({ exitCode: 1, stderr: "Error: unknown telemetry command \"policy\"\n" }) : undefined);
	const app = harness(fakeGentleAi({ noticeShown: false }, v270).exec);
	expectError(await app.call("get_telemetry"), TELEMETRY_POLICY_UNSUPPORTED);
	expectError(await app.call("set_telemetry", { enabled: true }), TELEMETRY_POLICY_UNSUPPORTED);
});

test("older gentle-ai strings: v2.6.0 (no telemetry group) and v2.7.0 (no policy) are telemetry_policy_unsupported; other failures are not", async () => {
	const stderrOnly = (stderr: string): Override => () => result({ exitCode: 1, stderr });
	const v260 = "Error: unknown command \"telemetry\" — run 'gentle-ai help' for available commands\n";
	const v270 = "Error: unknown telemetry command \"policy\"\n";
	for (const stderr of [v260, v270]) {
		const app = harness(fakeGentleAi({ noticeShown: false }, stderrOnly(stderr)).exec);
		expectError(await app.call("get_telemetry"), TELEMETRY_POLICY_UNSUPPORTED);
		// v2.6.0 fails on the write already: the group is missing for every verb.
		if (stderr === v260) expectError(await app.call("set_telemetry", { enabled: true }), TELEMETRY_POLICY_UNSUPPORTED);
	}
	const unrelated = [
		"Error: unknown command \"foo\" — run 'gentle-ai help' for available commands\n",
		"Error: unknown telemetry command \"bogus\"\n",
		"Error: permission denied\n",
	];
	for (const stderr of unrelated) {
		const app = harness(fakeGentleAi({ noticeShown: false }, stderrOnly(stderr)).exec);
		expectError(await app.call("get_telemetry"), TELEMETRY_COMMAND_FAILED);
	}
});

// ---- Transport wiring ----

test("the Desktop transport advertises get_telemetry and set_telemetry, telemetry_changed only when its watcher is wired, and answers through gentle:desktop", async (t) => {
	const previous = process.env[INTERACTIVE_HOST_ENV];
	process.env[INTERACTIVE_HOST_ENV] = "1";
	t.after(() => {
		if (previous === undefined) delete process.env[INTERACTIVE_HOST_ENV];
		else process.env[INTERACTIVE_HOST_ENV] = previous;
	});
	const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> }>();
	const handlers = new Map<string, Array<(event: unknown, ctx: any) => unknown>>();
	const pi = {
		registerCommand(name: string, command: any) { commands.set(name, command); },
		registerShortcut() {},
		on(name: string, handler: any) { handlers.set(name, [...(handlers.get(name) ?? []), handler]); },
		events: { on() { return () => {}; }, emit() {} },
	} as unknown as ExtensionAPI;
	const fake = fakeGentleAi({ noticeShown: false });
	// The watch seam refuses: the event must not be advertised without a watcher.
	desktopRpc(pi, { telemetryExec: fake.exec, telemetryResolveBinary: () => "/fake/gentle-ai", watch: () => { throw new Error("cannot watch"); } });
	const widgets: string[] = [];
	const ctx = {
		mode: "rpc",
		cwd: "/home/devel/project",
		sessionManager: { getCwd: () => "/home/devel/project", getSessionId: () => "session-a", getEntries: () => [] },
		ui: { setWidget(_key: string, lines: string[]) { widgets.push(...lines); } },
	};
	for (const handler of handlers.get("session_start") ?? []) handler({}, ctx);
	const invoke = (requestId: string, method: string, params: Record<string, unknown> = {}) =>
		commands.get("gentle:desktop")!.handler(JSON.stringify({ schema: DESKTOP_RPC_SCHEMA, requestId, method, params }), ctx);
	await invoke("cap", "capabilities");
	await invoke("set", "set_telemetry", { enabled: true });
	await invoke("get", "get_telemetry");
	const responses = widgets.map((line) => JSON.parse(line));
	const caps = responses.find((response) => response.requestId === "cap");
	assert.equal(caps.data.methods.filter((method: string) => method === "get_telemetry").length, 1);
	assert.equal(caps.data.methods.filter((method: string) => method === "set_telemetry").length, 1);
	assert.ok(!caps.data.events.includes("telemetry_changed"));
	const expected = { enabled: false, source: "default", reason: "enrollment_pending", toggle: "on", locked: false };
	assert.deepEqual(responses.find((response) => response.requestId === "set").data, expected);
	assert.deepEqual(responses.find((response) => response.requestId === "get").data, expected);
});

// ---- telemetry_changed (S7) ----

/** Manual timers: nothing fires until the test advances them. */
function manualTimers() {
	let now = 0;
	let next = 0;
	const pending = new Map<number, { at: number; fn: () => void }>();
	return {
		timers: {
			set(fn: () => void, ms: number) { const id = ++next; pending.set(id, { at: now + ms, fn }); return id; },
			clear(handle: unknown) { pending.delete(handle as number); },
		},
		open: () => pending.size,
		async advance(ms: number) {
			now += ms;
			for (const [id, timer] of [...pending]) {
				if (timer.at > now) continue;
				pending.delete(id);
				timer.fn();
			}
			// Let the re-read the timer started settle.
			for (let i = 0; i < 20; i += 1) await Promise.resolve();
			await new Promise((resolve) => setImmediate(resolve));
		},
	};
}

/** A watch seam that records every watched directory and lets a test fire changes. */
function fakeWatch(fails: boolean) {
	const watched = new Map<string, Array<(filename: string | undefined, removed?: boolean) => void>>();
	const closed: string[] = [];
	const hooks = new Map<(filename: string | undefined, removed?: boolean) => void, () => void>();
	/** Watchers that closed themselves on a runtime error: they deliver nothing any more. */
	const dead = new Set<(filename: string | undefined, removed?: boolean) => void>();
	return {
		watch: (dir: string, onChange: (filename: string | undefined, removed?: boolean) => void, onClosed?: () => void) => {
			if (fails) throw new Error("cannot watch");
			watched.set(dir, [...(watched.get(dir) ?? []), onChange]);
			if (onClosed) hooks.set(onChange, onClosed);
			return () => { closed.push(dir); };
		},
		watched,
		closed,
		fire(dir: string, filename: string | undefined = "telemetry.json") {
			for (const listener of watched.get(dir) ?? []) if (!dead.has(listener)) listener(filename);
		},
		/** A runtime watcher error: the newest live watcher on `dir` closes itself and reports it. */
		error(dir: string) {
			const live = (watched.get(dir) ?? []).filter((listener) => !dead.has(listener));
			const listener = live[live.length - 1];
			assert.ok(listener, "a live watcher to fail");
			dead.add(listener);
			hooks.get(listener)?.();
		},
	};
}

async function wiredTransport(t: any, state: FakeState, options: { createDirectory?: boolean; watchFails?: boolean; override?: Override } = {}) {
	const previous = process.env[INTERACTIVE_HOST_ENV];
	process.env[INTERACTIVE_HOST_ENV] = "1";
	const root = mkdtempSync(join(tmpdir(), "gs-telemetry-watch-"));
	const stateDirectory = join(root, "gentle-ai");
	if (options.createDirectory !== false) mkdirSync(stateDirectory);
	t.after(() => {
		if (previous === undefined) delete process.env[INTERACTIVE_HOST_ENV];
		else process.env[INTERACTIVE_HOST_ENV] = previous;
		rmSync(root, { recursive: true, force: true });
	});
	const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> }>();
	const handlers = new Map<string, Array<(event: unknown, ctx: any) => unknown>>();
	const pi = {
		registerCommand(name: string, command: any) { commands.set(name, command); },
		registerShortcut() {},
		on(name: string, handler: any) { handlers.set(name, [...(handlers.get(name) ?? []), handler]); },
		events: { on() { return () => {}; }, emit() {} },
	} as unknown as ExtensionAPI;
	const fake = fakeGentleAi(state, options.override);
	const timers = manualTimers();
	const fs = fakeWatch(options.watchFails === true);
	desktopRpc(pi, {
		telemetryExec: fake.exec,
		telemetryResolveBinary: () => "/fake/gentle-ai",
		telemetryStateDirectory: () => stateDirectory,
		watch: fs.watch,
		timers: timers.timers,
	});
	const widgets: string[] = [];
	const ctx = {
		mode: "rpc",
		cwd: "/home/devel/project",
		sessionManager: { getCwd: () => "/home/devel/project", getSessionId: () => "session-a", getEntries: () => [] },
		ui: { setWidget(_key: string, lines: string[]) { widgets.push(...lines); } },
	};
	for (const handler of handlers.get("session_start") ?? []) handler({}, ctx);
	const shutdown = () => { for (const handler of handlers.get("session_shutdown") ?? []) handler({}, ctx); };
	const invoke = (requestId: string, method: string, params: Record<string, unknown> = {}) =>
		commands.get("gentle:desktop")!.handler(JSON.stringify({ schema: DESKTOP_RPC_SCHEMA, requestId, method, params }), ctx);
	const parsed = () => widgets.map((line) => JSON.parse(line));
	return {
		fake, timers, fs, invoke, shutdown, root, stateDirectory,
		// The config bridge shares the watch seam: only this test's own directories count.
		watchedHere: () => [...fs.watched.keys()].filter((dir) => dir.startsWith(root)),
		events: () => parsed().filter((line) => line.kind === "event" && line.event === "telemetry_changed"),
		response: (requestId: string) => parsed().find((line) => line.requestId === requestId),
	};
}

test("telemetry_changed is advertised once the watcher is wired, and watches gentle-ai's state directory", async (t) => {
	const app = await wiredTransport(t, { enabled: true, noticeShown: true });
	await app.invoke("cap", "capabilities");
	assert.equal(app.response("cap").data.events.filter((event: string) => event === "telemetry_changed").length, 1);
	assert.deepEqual(app.watchedHere(), [app.stateDirectory]);
});

test("an external change fires telemetry_changed with the get_telemetry payload, from policy --json only", async (t) => {
	const state: FakeState = { enabled: true, noticeShown: true };
	const app = await wiredTransport(t, state);
	await app.invoke("before", "get_telemetry");
	state.enabled = false; // `gentle-ai telemetry disable` in a terminal
	app.fs.fire(app.stateDirectory);
	assert.equal(app.events().length, 0, "nothing before the debounce window closes");
	await app.timers.advance(250);
	await app.invoke("after", "get_telemetry");
	const events = app.events();
	assert.equal(events.length, 1);
	assert.deepEqual(events[0].data, app.response("after").data);
	assert.deepEqual(events[0].data, { enabled: false, source: "state", reason: "disabled", toggle: "off", locked: false });
	assert.ok(app.fake.verbs().every((verb) => verb === "telemetry policy --json"), `only policy reads: ${app.fake.verbs()}`);
});

test("a burst of changes is one debounced re-read and one event", async (t) => {
	const state: FakeState = { enabled: true, noticeShown: true };
	const app = await wiredTransport(t, state);
	await app.invoke("before", "get_telemetry");
	const before = app.fake.calls.length;
	state.enabled = false;
	for (let i = 0; i < 5; i += 1) {
		app.fs.fire(app.stateDirectory);
		await app.timers.advance(100);
	}
	assert.equal(app.events().length, 0, "each change restarts the window");
	await app.timers.advance(250);
	assert.equal(app.events().length, 1);
	assert.equal(app.fake.calls.length - before, 1);
});

test("an unrelated file in the directory is ignored", async (t) => {
	const state: FakeState = { enabled: true, noticeShown: true };
	const app = await wiredTransport(t, state);
	state.enabled = false;
	app.fs.fire(app.stateDirectory, "state.json");
	assert.equal(app.timers.open(), 0);
	await app.timers.advance(1000);
	assert.equal(app.events().length, 0);
});

test("the Desktop's own set_telemetry is not echoed", async (t) => {
	const state: FakeState = { enabled: true, noticeShown: true };
	const app = await wiredTransport(t, state);
	await app.invoke("set", "set_telemetry", { enabled: false });
	assert.equal(app.response("set").ok, true);
	app.fs.fire(app.stateDirectory); // the file change the write caused
	await app.timers.advance(250);
	assert.equal(app.events().length, 0);
	// A later genuine change still gets through.
	state.enabled = true;
	app.fs.fire(app.stateDirectory);
	await app.timers.advance(250);
	assert.equal(app.events().length, 1);
	assert.equal(app.events()[0].data.toggle, "on");
});

test("a file change that settles while set_telemetry is still writing is not an event", async (t) => {
	const state: FakeState = { enabled: true, noticeShown: true };
	let app: Awaited<ReturnType<typeof wiredTransport>> | undefined;
	app = await wiredTransport(t, state, {
		override: (args) => {
			// The write's own file change settles its debounce window mid-write.
			if (args[1] === "disable") {
				app!.fs.fire(app!.stateDirectory);
				void app!.timers.advance(250);
			}
			return undefined;
		},
	});
	await app.invoke("set", "set_telemetry", { enabled: false });
	await app.timers.advance(250);
	assert.equal(app.events().length, 0);
});

test("enable/disable succeeds but the re-read fails: set_telemetry is the typed error, and the write's own settled window emits the real state once", async (t) => {
	const state: FakeState = { enabled: true, noticeShown: true };
	let rereadFails = false;
	const app = await wiredTransport(t, state, { override: (args) => (rereadFails && args[1] === "policy" ? result({ exitCode: 1, stderr: "boom" }) : undefined) });
	await app.invoke("before", "get_telemetry");
	rereadFails = true;
	await app.invoke("set", "set_telemetry", { enabled: false });
	assert.equal(app.response("set").ok, false);
	assert.deepEqual(app.response("set").error, TELEMETRY_COMMAND_FAILED);
	assert.equal(state.enabled, false, "the write itself happened");
	rereadFails = false;
	app.fs.fire(app.stateDirectory); // the file change the write caused
	assert.equal(app.events().length, 0, "nothing before the window settles");
	await app.timers.advance(250);
	assert.equal(app.events().length, 1, "the Desktop never received the new state, so this is not an echo");
	assert.deepEqual(app.events()[0].data, { enabled: false, source: "state", reason: "disabled", toggle: "off", locked: false });
	// The baseline is the emitted payload now: a further rewrite of the same state is silent.
	app.fs.fire(app.stateDirectory);
	await app.timers.advance(250);
	assert.equal(app.events().length, 1, "not doubled");
});

test("a rewrite that leaves the policy unchanged (a heartbeat timestamp) is not an event", async (t) => {
	const app = await wiredTransport(t, { enabled: true, noticeShown: true });
	await app.invoke("before", "get_telemetry");
	app.fs.fire(app.stateDirectory);
	await app.timers.advance(250);
	assert.equal(app.events().length, 0);
});

test("a runtime watcher error is re-armed: the event stays advertised and a later external change still fires", async (t) => {
	const state: FakeState = { enabled: true, noticeShown: true };
	const app = await wiredTransport(t, state);
	await app.invoke("before", "get_telemetry");
	app.fs.error(app.stateDirectory);
	await app.invoke("cap", "capabilities");
	assert.ok(app.response("cap").data.events.includes("telemetry_changed"), "still advertised");
	assert.equal(app.watchedHere().length, 1);
	assert.equal(app.fs.watched.get(app.stateDirectory)!.length, 2, "the directory was watched again");
	await app.timers.advance(250); // the re-arm's own recompute: nothing changed, so no event
	assert.equal(app.events().length, 0);
	state.enabled = false;
	app.fs.fire(app.stateDirectory);
	await app.timers.advance(250);
	assert.equal(app.events().length, 1);
	assert.equal(app.events()[0].data.toggle, "off");
});

test("a failed re-read emits nothing and never fabricates a policy", async (t) => {
	let broken = false;
	const app = await wiredTransport(t, { enabled: true, noticeShown: true }, { override: () => (broken ? result({ exitCode: 1, stderr: "boom" }) : undefined) });
	await app.invoke("before", "get_telemetry");
	broken = true;
	app.fs.fire(app.stateDirectory);
	await app.timers.advance(250);
	assert.equal(app.events().length, 0);
});

test("a missing state directory (fresh install) is watched through its parent and fires once gentle-ai creates it", async (t) => {
	const state: FakeState = { noticeShown: false };
	const app = await wiredTransport(t, state, { createDirectory: false });
	await app.invoke("cap", "capabilities");
	assert.ok(app.response("cap").data.events.includes("telemetry_changed"));
	assert.deepEqual(app.watchedHere(), [app.root]);
	await app.invoke("before", "get_telemetry");
	assert.equal(app.response("before").data.toggle, "unset");
	// gentle-ai creates its home and the user enables from a terminal.
	mkdirSync(app.stateDirectory);
	state.enabled = true;
	state.noticeShown = true;
	app.fs.fire(app.root, "gentle-ai");
	await app.timers.advance(250);
	assert.equal(app.events().length, 1);
	assert.equal(app.events()[0].data.toggle, "on");
	assert.deepEqual(app.watchedHere(), [app.root, app.stateDirectory], "now watches the real directory");
});

test("a watcher that cannot be created leaves the event unadvertised and the methods working", async (t) => {
	const app = await wiredTransport(t, { enabled: true, noticeShown: true }, { watchFails: true });
	await app.invoke("cap", "capabilities");
	await app.invoke("get", "get_telemetry");
	assert.ok(!app.response("cap").data.events.includes("telemetry_changed"));
	assert.equal(app.response("get").ok, true);
});

test("shutdown closes the watcher, cancels the pending window and emits nothing after", async (t) => {
	const state: FakeState = { enabled: true, noticeShown: true };
	const app = await wiredTransport(t, state);
	await app.invoke("before", "get_telemetry");
	state.enabled = false;
	app.fs.fire(app.stateDirectory);
	assert.equal(app.timers.open(), 1);
	app.shutdown();
	assert.deepEqual(app.fs.closed.filter((dir) => dir.startsWith(app.root)), [app.stateDirectory]);
	assert.equal(app.timers.open(), 0);
	await app.timers.advance(1000);
	assert.equal(app.events().length, 0);
	app.fs.fire(app.stateDirectory);
	assert.equal(app.timers.open(), 0);
});


// ---- the watcher on its own (CodeRabbit follow-ups on #3597) ----

const OK_A = { ok: true as const, data: { enabled: true, toggle: "on" } };
const OK_B = { ok: true as const, data: { enabled: false, toggle: "off" } };

function directWatcher() {
	const timers = manualTimers();
	const fs = fakeWatch(false);
	const watcher = new DesktopTelemetryWatcher({ stateDirectory: () => "/state", exists: () => true, watch: fs.watch, timers: timers.timers });
	const events: unknown[] = [];
	return { watcher, timers, fs, events, emit: (_event: string, data: Record<string, unknown>) => { events.push(data); } };
}

test("a window that closes during an own write is read once when the write ends, and a changed payload is an event", async () => {
	const app = directWatcher();
	let reads = 0;
	let current = OK_A;
	app.watcher.start(async () => { reads += 1; return current; }, app.emit);
	await app.watcher.own(async () => {
		app.watcher.observe(OK_A, app.watcher.lifetime); // the set's answer is the baseline
		current = OK_B; // an external disable lands after that read
		app.fs.fire("/state");
		await app.timers.advance(250); // its window closes before the bracket does
		assert.equal(reads, 0, "no read mid-write");
	});
	for (let i = 0; i < 20; i += 1) await Promise.resolve();
	assert.equal(reads, 1, "exactly one recompute once the last bracket closed");
	assert.deepEqual(app.events, [OK_B.data]);
});

test("the read pending after an own write still never echoes the write's own payload", async () => {
	const app = directWatcher();
	let reads = 0;
	app.watcher.start(async () => { reads += 1; return OK_A; }, app.emit);
	await app.watcher.own(async () => {
		app.watcher.observe(OK_A, app.watcher.lifetime);
		app.fs.fire("/state");
		await app.timers.advance(250);
	});
	for (let i = 0; i < 20; i += 1) await Promise.resolve();
	assert.equal(reads, 1);
	assert.deepEqual(app.events, []);
});

test("a read still pending from a stopped generation neither swallows the new generation's change nor emits", async () => {
	const app = directWatcher();
	let release1!: (outcome: typeof OK_A) => void;
	const read1 = () => new Promise<typeof OK_A>((resolve) => { release1 = resolve; });
	app.watcher.start(read1, app.emit);
	app.fs.fire("/state");
	await app.timers.advance(250); // generation 1 is now reading, unresolved
	app.watcher.stop();
	let reads2 = 0;
	app.watcher.start(async () => { reads2 += 1; return OK_B; }, app.emit);
	app.watcher.observe(OK_A, app.watcher.lifetime);
	app.fs.fire("/state");
	await app.timers.advance(250);
	assert.equal(reads2, 1, "the current generation reads while the obsolete read is pending");
	assert.deepEqual(app.events, [OK_B.data]);
	// The obsolete read finally settles with a payload that would be an event: it is dropped.
	release1({ ok: true, data: { enabled: true, toggle: "on", obsolete: true } as any });
	for (let i = 0; i < 20; i += 1) await Promise.resolve();
	assert.deepEqual(app.events, [OK_B.data]);
});

test("wired follows an actually open watcher: a failed re-arm after the directory vanished unwires it", () => {
	const timers = manualTimers();
	const present = new Set(["/", "/state"]);
	const opened: Array<{ dir: string; onChange: (f: string | undefined, removed?: boolean) => void }> = [];
	let failNext = false;
	const watcher = new DesktopTelemetryWatcher({
		stateDirectory: () => "/state",
		exists: (path) => present.has(path),
		timers: timers.timers,
		watch: (dir, onChange) => {
			if (failNext) throw new Error("cannot watch");
			opened.push({ dir, onChange });
			return () => {};
		},
	});
	watcher.start(async () => OK_A, () => {});
	assert.equal(watcher.wired, true);
	present.delete("/state");
	failNext = true;
	opened[0]!.onChange(undefined, true); // the directory is gone and the ancestor cannot be watched
	assert.equal(watcher.wired, false);
});

test("wired stays true when the removed directory is re-armed on an ancestor", () => {
	const timers = manualTimers();
	const present = new Set(["/", "/state"]);
	const opened: Array<{ dir: string; onChange: (f: string | undefined, removed?: boolean) => void }> = [];
	const watcher = new DesktopTelemetryWatcher({
		stateDirectory: () => "/state",
		exists: (path) => present.has(path),
		timers: timers.timers,
		watch: (dir, onChange) => { opened.push({ dir, onChange }); return () => {}; },
	});
	watcher.start(async () => OK_A, () => {});
	present.delete("/state");
	opened[0]!.onChange(undefined, true);
	assert.equal(watcher.wired, true);
	assert.equal(opened[1]!.dir, "/");
});

// ---- State directory ----

test("the state directory follows gentle-ai's own rule: GENTLE_AI_HOME only when absolute, else ~/.gentle-ai", () => {
	const fallback = join(homedir(), ".gentle-ai");
	const absolute = resolve("gentle-ai-home-under-test");
	assert.equal(telemetryStateDirectory({ GENTLE_AI_HOME: absolute }), absolute);
	for (const home of ["relative/gentle-ai", "./gentle-ai", "gentle-ai", ""]) {
		assert.equal(telemetryStateDirectory({ GENTLE_AI_HOME: home }), fallback, `ignored: "${home}"`);
	}
	assert.equal(telemetryStateDirectory({}), fallback);
});

// ---- Review fixes on #3597 (T6, S11) ----

test("a stop()/restart while an own write runs cannot drive the write counter negative: a later own write is still not echoed", async () => {
	const app = directWatcher();
	let current = OK_A;
	const read = async () => current;
	app.watcher.start(read, app.emit);
	// A set_telemetry is running when the session switches (stop + wire).
	let finishFirst!: () => void;
	const first = app.watcher.own(() => new Promise<void>((resolve) => { finishFirst = resolve; }));
	app.watcher.start(read, app.emit);
	app.watcher.observe(OK_A, app.watcher.lifetime);
	finishFirst();
	await first;
	// A second Desktop write: its file change settles before its own answer lands.
	await app.watcher.own(async () => {
		current = OK_B;
		app.fs.fire("/state");
		await app.timers.advance(250);
		app.watcher.observe(OK_B, app.watcher.lifetime);
	});
	for (let i = 0; i < 20; i += 1) await Promise.resolve();
	assert.deepEqual(app.events, [], "the Desktop's own write is never echoed");
	// A genuine external change afterwards is still reported.
	current = OK_A;
	app.fs.fire("/state");
	await app.timers.advance(250);
	assert.deepEqual(app.events, [OK_A.data]);
});

test("get_telemetry (through decodeTelemetryPolicy) forwards only the contract fields: install_id, endpoint and unknown fields never cross", async () => {
	const stdout = JSON.stringify({
		schema: "gentle-ai.telemetry-policy/v1",
		operation: "policy",
		enabled: true,
		source: "state",
		reason: "enabled",
		install_id: SECRET_INSTALL_ID,
		endpoint: SECRET_ENDPOINT,
		future_field: "x",
	});
	const app = harness(fakeGentleAi({ noticeShown: true }, (args) => (args[1] === "policy" ? result({ stdout }) : undefined)).exec);
	const response = await app.call("get_telemetry");
	assert.equal(response.ok, true);
	assert.deepEqual(response.data, {
		enabled: true,
		source: "state",
		reason: "enabled",
		toggle: "on",
		locked: false,
	});
	assert.equal(JSON.stringify(response).includes(SECRET_INSTALL_ID), false);
	assert.equal(JSON.stringify(response).includes(SECRET_ENDPOINT), false);
});

// ---- Late results after a session reset (T8, S12) ----

/** A bridge on a fake watch seam whose next `policy --json` read blocks until the test releases it. */
function lateReadBridge(state: FakeState) {
	const base = fakeGentleAi(state);
	const fs = fakeWatch(false);
	const timers = manualTimers();
	let armed = false;
	let release!: (stdout: string) => void;
	let entered!: () => void;
	const blocked = new Promise<void>((resolve) => { entered = resolve; });
	const exec = async (request: ExecFileRequest): Promise<ExecFileResult> => {
		if (armed && request.arguments[1] === "policy") {
			armed = false;
			entered();
			return result({ stdout: await new Promise<string>((resolve) => { release = resolve; }) });
		}
		return base.exec(request);
	};
	const bridge = new DesktopTelemetryBridge({
		exec,
		resolveBinary: () => "/fake/gentle-ai",
		watch: { stateDirectory: () => "/state", watch: fs.watch, timers: timers.timers, exists: () => true },
	});
	const events: Array<Record<string, unknown>> = [];
	const emit = (_event: string, data: Record<string, unknown>) => { events.push(data); };
	bridge.wire(emit);
	return {
		bridge, fs, timers, events, blocked,
		arm: () => { armed = true; },
		/** The next session: reset() then wire(), as session_start does. */
		restart: () => { bridge.reset(); bridge.wire(emit); },
		finish: (policy: FakeState) => release(`${JSON.stringify(policyOf(policy))}\n`),
	};
}

test("a get_telemetry that completes after reset() answers its caller but never becomes the next session's baseline", async () => {
	const state: FakeState = { enabled: true, noticeShown: true };
	const app = lateReadBridge(state);
	app.arm();
	const late = app.bridge.handle("get_telemetry", {});
	await app.blocked;
	app.restart(); // session B
	const sessionB = await app.bridge.handle("get_telemetry", {});
	assert.equal((sessionB as any).data.toggle, "on");
	app.finish({ enabled: false, noticeShown: true }); // session A's read resolves with OFF
	const answered = (await late) as any;
	assert.equal(answered.ok, true);
	assert.equal(answered.data.toggle, "off", "the late caller still gets its own answer");
	// The CLI disables: the policy now reads OFF, which differs from B's ON baseline.
	state.enabled = false;
	app.fs.fire("/state");
	await app.timers.advance(250);
	assert.deepEqual(app.events, [{ enabled: false, source: "state", reason: "disabled", toggle: "off", locked: false }]);
});

test("a set_telemetry re-read that completes after reset() is neither echoed nor the next session's baseline", async () => {
	const state: FakeState = { enabled: true, noticeShown: true };
	const app = lateReadBridge(state);
	app.arm(); // blocks the re-read that follows the write
	const late = app.bridge.handle("set_telemetry", { enabled: false });
	await app.blocked;
	app.restart(); // session B
	const sessionB = await app.bridge.handle("get_telemetry", {});
	assert.equal((sessionB as any).data.toggle, "off");
	app.finish({ enabled: true, noticeShown: true }); // A's stale re-read answer: ON
	const answered = (await late) as any;
	assert.equal(answered.ok, true);
	assert.equal(answered.data.toggle, "on", "the late caller still gets its own answer");
	await app.timers.advance(250);
	assert.deepEqual(app.events, [], "the write's own result is not an event");
	// An external enable: the policy reads ON, which differs from B's OFF baseline.
	state.enabled = true;
	app.fs.fire("/state");
	await app.timers.advance(250);
	assert.deepEqual(app.events, [{ enabled: true, source: "state", reason: "enabled", toggle: "on", locked: false }]);
});

/** A bridge whose chosen verbs block until released; the gated call runs gentle-ai only on release, so it sees the state at that moment. */
function gatedBridge(state: FakeState) {
	const base = fakeGentleAi(state);
	const fs = fakeWatch(false);
	const timers = manualTimers();
	const queues = new Map<string, Array<{ enter: () => void; open: Promise<void> }>>();
	const exec = async (request: ExecFileRequest): Promise<ExecFileResult> => {
		const gate = queues.get(request.arguments[1] ?? "")?.shift();
		if (gate) {
			gate.enter();
			await gate.open;
		}
		return base.exec(request);
	};
	const bridge = new DesktopTelemetryBridge({
		exec,
		resolveBinary: () => "/fake/gentle-ai",
		watch: { stateDirectory: () => "/state", watch: fs.watch, timers: timers.timers, exists: () => true },
	});
	const events: Array<Record<string, unknown>> = [];
	const emit = (_event: string, data: Record<string, unknown>) => { events.push(data); };
	bridge.wire(emit);
	return {
		bridge, fs, timers, events,
		/** The next call of `verb` blocks: `entered` settles once it is running, `release()` lets it through. */
		gate(verb: string) {
			let enter!: () => void;
			let release!: () => void;
			const entered = new Promise<void>((resolve) => { enter = resolve; });
			const open = new Promise<void>((resolve) => { release = resolve; });
			queues.set(verb, [...(queues.get(verb) ?? []), { enter, open }]);
			return { entered, release };
		},
		restart: () => { bridge.reset(); bridge.wire(emit); },
	};
}

test("within one session an older overlapping get_telemetry that resolves last still becomes the baseline (the token is the lifetime, not the baseline version)", async () => {
	const state: FakeState = { enabled: true, noticeShown: true };
	const app = gatedBridge(state);
	const older = app.gate("policy");
	const first = app.bridge.handle("get_telemetry", {});
	await older.entered;
	const second = (await app.bridge.handle("get_telemetry", {})) as any; // resolves first: ON
	assert.equal(second.data.toggle, "on");
	state.enabled = false;
	older.release(); // the older read resolves last, with OFF
	assert.equal(((await first) as any).data.toggle, "off");
	// OFF is the baseline: a change back to ON is a real change and is reported once.
	state.enabled = true;
	app.fs.fire("/state");
	await app.timers.advance(250);
	assert.deepEqual(app.events, [{ enabled: true, source: "state", reason: "enabled", toggle: "on", locked: false }]);
});

test("a set_telemetry spanning reset() while the new session read the old state: one truthful telemetry_changed follows the write, never a duplicate", async () => {
	const state: FakeState = { enabled: true, noticeShown: true };
	const app = gatedBridge(state);
	const write = app.gate("disable");
	const set = app.bridge.handle("set_telemetry", { enabled: false });
	await write.entered;
	app.restart(); // session B
	assert.equal(((await app.bridge.handle("get_telemetry", {})) as any).data.toggle, "on", "B read the state before the write landed");
	const reread = app.gate("policy"); // armed after B's read, for the write's own re-read
	write.release();
	await reread.entered; // the write landed; its re-read is pending
	app.fs.fire("/state");
	await app.timers.advance(250); // the window settles inside the write: read deferred
	assert.deepEqual(app.events, []);
	reread.release();
	assert.equal(((await set) as any).data.toggle, "off", "the caller still gets its own answer");
	await app.timers.advance(250);
	assert.deepEqual(app.events, [{ enabled: false, source: "state", reason: "disabled", toggle: "off", locked: false }]);
});

test("two overlapping set_telemetry calls never run gentle-ai writes side by side, and each answers its own write", async () => {
	const state: FakeState = { enabled: false, noticeShown: true };
	const base = fakeGentleAi(state);
	let inFlight = 0;
	let maxInFlight = 0;
	const gates: Array<() => void> = [];
	const exec = async (request: ExecFileRequest): Promise<ExecFileResult> => {
		const verb = request.arguments[1];
		if (verb === "enable" || verb === "disable") {
			inFlight += 1;
			maxInFlight = Math.max(maxInFlight, inFlight);
			await new Promise<void>((resolve) => gates.push(resolve));
			inFlight -= 1;
		}
		return base.exec(request);
	};
	const settle = async () => {
		for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve));
	};
	const bridge = new DesktopTelemetryBridge({ exec, resolveBinary: () => "/fake/gentle-ai" });

	const first = bridge.handle("set_telemetry", { enabled: true });
	await settle();
	assert.equal(gates.length, 1, "the first write runs");
	const second = bridge.handle("set_telemetry", { enabled: false });
	await settle();

	assert.equal(maxInFlight, 1, "a second write must wait for the first instead of running beside it");
	assert.equal(gates.length, 1, "only the first write reached gentle-ai");

	gates.shift()!(); // the enable lands
	await settle();
	assert.equal(gates.length, 1, "the queued write runs once the first answered");

	gates.shift()!(); // the disable lands
	const [enabled, disabled] = (await Promise.all([first, second])) as any[];
	assert.equal(enabled.data.toggle, "on", "the enable answers its own write");
	assert.equal(disabled.data.toggle, "off", "the disable answers its own write");
	assert.equal(maxInFlight, 1);
});
