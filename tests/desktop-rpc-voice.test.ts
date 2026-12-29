import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import desktopRpc from "../extensions/gentle-desktop-rpc.ts";
import {
	DESKTOP_VOICE_EVENT,
	DESKTOP_VOICE_METHODS,
	INVALID_VOICE_PARAMS,
	VOICE_UNAVAILABLE,
	DesktopVoiceBridge,
	type DesktopVoiceStatus,
	type DesktopVoiceUpdate,
} from "../lib/desktop-rpc-voice.ts";
import { DESKTOP_RPC_SCHEMA, type DesktopRpcOutcome } from "../lib/desktop-rpc.ts";
import { INTERACTIVE_HOST_ENV } from "../lib/rpc-host.ts";
import { VoiceSessionError, type VoiceSession, type VoiceSessionOptions, type VoiceSessionState, type VoiceTranscript } from "../lib/voice-session.ts";
import type { VoiceInstallProgress, VoiceInstallResult } from "../lib/voice-install.ts";

// ---- Fixtures: fake install status, installers and dictation sessions ----
// The bridge contract is tested through its public handle/attach/wire/reset
// surface only. VoiceSession itself is covered by tests/voice-session.test.ts;
// here a stub session stands in for the worker-backed one. The contract is
// async (spec L5): start/stop answer immediately and recording state, failures
// and the one-shot transcript travel in `voice_update` events.

class FakeSession {
	state: VoiceSessionState = "idle";
	starts = 0;
	stops = 0;
	cancels = 0;
	readonly options: VoiceSessionOptions;
	startResult: Promise<void> = Promise.resolve();
	stopResult: Promise<VoiceTranscript> = Promise.resolve({ text: "hola mundo", truncated: false });

	constructor(options: VoiceSessionOptions) {
		this.options = options;
	}

	canResume(): boolean { return this.state === "finished"; }

	async startDesktop(): Promise<void> {
		this.starts += 1;
		this.state = "starting";
		this.options.onStateChange?.("starting");
		try {
			await this.startResult;
		} catch (error) {
			this.state = "finished";
			this.options.onStateChange?.("finished");
			throw error;
		}
		this.state = "recording";
		this.options.onStateChange?.("recording");
	}

	async stop(): Promise<VoiceTranscript> {
		this.stops += 1;
		if (this.state === "finished") {
			await this.startResult;
			return this.stopResult;
		}
		this.state = "transcribing";
		this.options.onStateChange?.("transcribing");
		const transcript = await this.stopResult;
		this.state = "finished";
		this.options.onStateChange?.("finished");
		return transcript;
	}

	async cancel(): Promise<void> {
		this.cancels += 1;
		this.state = "finished";
		this.options.onStateChange?.("finished");
	}

	finishAutomatically(): void {
		this.state = "transcribing";
		this.options.onStateChange?.("transcribing");
		this.state = "finished";
		this.options.onStateChange?.("finished");
	}
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
	return { promise, resolve, reject };
}

interface Fixture {
	bridge: DesktopVoiceBridge;
	emitted: Array<{ event: string; data: Record<string, unknown> }>;
	sessions: FakeSession[];
	installCalls: string[];
	setInstalled(value: boolean): void;
	installGate: ReturnType<typeof deferred<void>>;
	failInstall: { value: boolean };
	statusReads(): number;
}

function makeFixture(options: {
	installed?: boolean;
	platform?: string;
	arch?: string;
	maxRecordingMinutes?: number;
	failStartWith?: "no-input-device" | "capture";
	startGate?: Promise<void>;
	beforeRead?: () => Promise<void> | undefined;
	modelCleanup?: Promise<void>;
} = {}): Fixture {
	let installed = options.installed ?? false;
	let statusReads = 0;
	const emitted: Array<{ event: string; data: Record<string, unknown> }> = [];
	const sessions: FakeSession[] = [];
	const installCalls: string[] = [];
	const installGate = deferred<void>();
	const failInstall = { value: false };
	const installedResult = (kind: "runtime" | "model"): VoiceInstallResult => ({ kind, path: `/voice/${kind}`, alreadyInstalled: false });
	const bridge = new DesktopVoiceBridge({
		probe: () => ({ platform: options.platform ?? "win32", arch: options.arch ?? "x64" }),
		voiceHome: "/voice",
		createSession: (sessionOptions) => {
			const session = new FakeSession(sessionOptions);
			if (options.startGate) session.startResult = options.startGate;
			if (options.failStartWith) session.startResult = Promise.reject(new VoiceSessionError(options.failStartWith));
			sessions.push(session);
			return session as unknown as VoiceSession;
		},
		readStatus: async () => {
			statusReads++;
			if (options.beforeRead) await options.beforeRead();
			return {
				voiceHome: "/voice",
				model: { kind: "model", state: installed ? "installed" : "missing", path: "/voice/model" },
				runtime: { kind: "runtime", state: installed ? "installed" : "missing", path: "/voice/runtime" },
			};
		},
		installRuntime: async (installOptions) => {
			installCalls.push("runtime");
			if (failInstall.value) throw new Error("download failed");
			installOptions.onProgress?.({ component: "runtime", phase: "download", item: "pkg", receivedBytes: 5, totalBytes: 10, overallReceivedBytes: 5, overallTotalBytes: 20 });
			await installGate.promise;
			return installedResult("runtime");
		},
		installModel: async (installOptions) => {
			installCalls.push("model");
			installOptions.onProgress?.({ component: "model", phase: "download", item: "encoder", receivedBytes: 15, totalBytes: 10, overallReceivedBytes: 15, overallTotalBytes: 20 });
			installed = true;
			if (options.modelCleanup) await options.modelCleanup;
			return installedResult("model");
		},
		maxRecordingMinutes: () => options.maxRecordingMinutes,
	});
	bridge.attach({} as ExtensionContext);
	bridge.wire((event, data) => emitted.push({ event, data }));
	return { bridge, emitted, sessions, installCalls, setInstalled: (value) => { installed = value; }, installGate, failInstall, statusReads: () => statusReads };
}

function okData(outcome: DesktopRpcOutcome | undefined): Record<string, unknown> {
	if (!outcome || !outcome.ok) throw new Error(`expected ok, got ${JSON.stringify(outcome)}`);
	return outcome.data;
}

function errorCode(outcome: DesktopRpcOutcome | undefined): string {
	// Positive discriminant: the repo compiles with strict:false, where the
	// negated form does not narrow the union.
	if (outcome && outcome.ok === false) return outcome.error.code;
	throw new Error(`expected an error, got ${JSON.stringify(outcome)}`);
}

const statusOf = async (fixture: Fixture): Promise<DesktopVoiceStatus> => {
	const outcome = await fixture.bridge.handle("voice_status", {});
	return okData(outcome) as unknown as DesktopVoiceStatus;
};

const call = (fixture: Fixture, method: string) => fixture.bridge.handle(method, {});

const updates = (fixture: Fixture): DesktopVoiceUpdate[] =>
	fixture.emitted.filter((entry) => entry.event === DESKTOP_VOICE_EVENT).map((entry) => entry.data as unknown as DesktopVoiceUpdate);

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

// ---- voice_status ----

test("voice_status reports a missing install with every field present", async () => {
	const fixture = makeFixture();
	assert.deepEqual(await statusOf(fixture), { installed: false, installing: false, download: null, recording: false, transcribing: false, error: null });
});

test("voice_status reports installed only when runtime and model are installed", async () => {
	const fixture = makeFixture({ installed: true });
	assert.equal((await statusOf(fixture)).installed, true);
});

test("unknown methods fall through and non-empty params are invalid_request", async () => {
	const fixture = makeFixture();
	assert.equal(await fixture.bridge.handle("list_jobs", {}), undefined);
	assert.equal(errorCode(await fixture.bridge.handle("voice_status", { extra: 1 })), INVALID_VOICE_PARAMS.code);
});

test("without an attached host every voice method answers voice_unavailable", async () => {
	const fixture = makeFixture();
	fixture.bridge.reset();
	assert.equal(errorCode(await call(fixture, "voice_status")), VOICE_UNAVAILABLE.code);
});

// ---- voice_install ----

test("voice_install starts the pinned install, reports progress and completion", async () => {
	const fixture = makeFixture();
	assert.deepEqual(okData(await call(fixture, "voice_install")), { started: true });
	assert.deepEqual(fixture.installCalls, ["runtime"]);
	const during = await statusOf(fixture);
	assert.equal(during.installing, true);
	assert.deepEqual(during.download, { done_bytes: 5, total_bytes: 20 });
	assert.ok(updates(fixture).some((update) => update.installing === true));
	fixture.installGate.resolve();
	await settle();
	const after = await statusOf(fixture);
	assert.equal(after.installing, false);
	assert.equal(after.installed, true);
	assert.equal(after.download, null);
	assert.deepEqual(fixture.installCalls, ["runtime", "model"]);
	assert.ok(updates(fixture).some((update) => update.installed === true && update.installing === false));
});

test("voice_install refuses a concurrent install and an already installed one", async () => {
	const fixture = makeFixture();
	await call(fixture, "voice_install");
	assert.equal(errorCode(await call(fixture, "voice_install")), "already_installing");
	fixture.installGate.resolve();
	await settle();
	assert.equal(errorCode(await call(fixture, "voice_install")), "already_installed");
});

test("a failed install surfaces install_failed and stops installing", async () => {
	const fixture = makeFixture();
	fixture.failInstall.value = true;
	await call(fixture, "voice_install");
	await settle();
	const status = await statusOf(fixture);
	assert.equal(status.installing, false);
	assert.equal(status.error, "install_failed");
	assert.equal(status.installed, false);
});

test("voice_install on an unsupported platform answers voice_unavailable", async () => {
	const fixture = makeFixture({ platform: "win32", arch: "arm64" });
	assert.equal(errorCode(await call(fixture, "voice_install")), VOICE_UNAVAILABLE.code);
});

// ---- voice_start (async: the answer precedes the microphone) ----

test("a delayed second start cannot replace a stopped take awaiting its transcript", async () => {
	const preflight = deferred<void>();
	let reads = 0;
	const fixture = makeFixture({ installed: true, beforeRead: () => ++reads === 2 ? preflight.promise : undefined });
	const first = call(fixture, "voice_start");
	const second = call(fixture, "voice_start");
	assert.deepEqual(okData(await first), { ok: true });
	await settle();
	const stop = deferred<VoiceTranscript>();
	fixture.sessions[0]!.stopResult = stop.promise;
	assert.deepEqual(okData(await call(fixture, "voice_stop")), { ok: true });
	preflight.resolve();
	const result = await second;
	stop.resolve({ text: "keep this take", truncated: false });
	await settle();
	assert.equal(errorCode(result), "already_recording");
	assert.equal(fixture.sessions.length, 1);
	assert.deepEqual(updates(fixture).flatMap((update) => update.transcript ? [update.transcript.text] : []), ["keep this take"]);
});

test("late install cleanup failure cannot overwrite a working recording", async () => {
	const cleanup = deferred<void>();
	const mic = deferred<void>();
	const fixture = makeFixture({ modelCleanup: cleanup.promise, startGate: mic.promise });
	assert.deepEqual(okData(await call(fixture, "voice_install")), { started: true });
	fixture.installGate.resolve();
	await settle();
	assert.equal((await statusOf(fixture)).installed, true);
	assert.deepEqual(okData(await call(fixture, "voice_start")), { ok: true });
	cleanup.reject(new Error("staging cleanup failed"));
	await settle();
	mic.resolve();
	await settle();
	const status = await statusOf(fixture);
	assert.equal(status.installing, false);
	assert.equal(status.recording, true);
	assert.equal(status.error, null);
	assert.ok(updates(fixture).some((update) => update.recording && !update.installing));
	assert.ok(updates(fixture).every((update) => update.error === null));
});

test("voice_start without an install answers not_installed", async () => {
	const fixture = makeFixture();
	assert.equal(errorCode(await call(fixture, "voice_start")), "not_installed");
});

test("voice_start on an unsupported platform answers voice_unavailable", async () => {
	const fixture = makeFixture({ installed: true, platform: "win32", arch: "arm64" });
	assert.equal(errorCode(await call(fixture, "voice_start")), VOICE_UNAVAILABLE.code);
});

test("Desktop does not signal recording before the microphone is open", async () => {
	const gate = deferred<void>();
	const fixture = makeFixture({ installed: true, startGate: gate.promise });
	okData(await call(fixture, "voice_start"));
	await settle();
	assert.equal((await statusOf(fixture)).recording, false);
	assert.ok(updates(fixture).every(update => !update.recording));
	gate.resolve();
	await settle();
	assert.equal((await statusOf(fixture)).recording, true);
	assert.equal(updates(fixture).at(-1)?.recording, true);
	fixture.bridge.reset();
});

test("voice_start answers immediately, records with the settings cap and emits the recording state", async () => {
	const fixture = makeFixture({ installed: true, maxRecordingMinutes: 5 });
	assert.deepEqual(okData(await call(fixture, "voice_start")), { ok: true });
	assert.equal(fixture.sessions.length, 1);
	assert.equal(fixture.sessions[0]!.starts, 1);
	assert.equal(fixture.sessions[0]!.options.maxRecordingMs, 5 * 60_000);
	await settle();
	const status = await statusOf(fixture);
	assert.equal(status.recording, true);
	assert.equal(status.error, null);
	assert.ok(updates(fixture).some((update) => update.recording === true));
	assert.equal(errorCode(await call(fixture, "voice_start")), "already_recording");
});

test("voice_start defaults the recording cap to two minutes", async () => {
	const fixture = makeFixture({ installed: true });
	await call(fixture, "voice_start");
	assert.equal(fixture.sessions[0]!.options.maxRecordingMs, 120_000);
});

test("finished before startup rejects preserves the installation error", async () => {
	const gate = deferred<void>();
	const fixture = makeFixture({ installed: true, startGate: gate.promise });
	assert.deepEqual(okData(await call(fixture, "voice_start")), { ok: true });
	gate.reject(new VoiceSessionError("not-installed"));
	await settle();
	assert.equal((await statusOf(fixture)).error, "not_installed");
	assert.deepEqual(updates(fixture).map((update) => update.error).filter(Boolean), ["not_installed"]);
});

test("a failed warm restart does not collect the previous recording", async () => {
	const fixture = makeFixture({ installed: true });
	okData(await call(fixture, "voice_start"));
	await settle();
	const session = fixture.sessions[0]!;
	session.finishAutomatically();
	await settle();
	const gate = deferred<void>();
	session.startResult = gate.promise;
	okData(await call(fixture, "voice_start"));
	gate.reject(new VoiceSessionError("not-installed"));
	await settle();
	assert.equal(session.starts, 2);
	assert.equal(session.stops, 1);
	assert.equal((await statusOf(fixture)).error, "not_installed");
});

test("a microphone failure travels as capture_failed in the status and events", async () => {
	const fixture = makeFixture({ installed: true, failStartWith: "no-input-device" });
	// The synchronous answer accepts the request; the failure settles later.
	assert.deepEqual(okData(await call(fixture, "voice_start")), { ok: true });
	await settle();
	const status = await statusOf(fixture);
	assert.equal(status.recording, false);
	assert.equal(status.error, "capture_failed");
	assert.equal(fixture.sessions[0]!.stops, 0);
	assert.ok(updates(fixture).some((update) => update.error === "capture_failed"));
	// The same failure on a later attempt must still end the starting indicator.
	const count = updates(fixture).length;
	assert.deepEqual(okData(await call(fixture, "voice_start")), { ok: true });
	await settle();
	assert.equal(updates(fixture).slice(count).filter(update => update.error === "capture_failed").length, 1);
});

// ---- voice_stop (async: the transcript travels in voice_update) ----

test("voice_stop without a dictation answers not_recording", async () => {
	const fixture = makeFixture({ installed: true });
	assert.equal(errorCode(await call(fixture, "voice_stop")), "not_recording");
});

test("voice_stop answers immediately and delivers the transcript exactly once", async () => {
	const fixture = makeFixture({ installed: true });
	await call(fixture, "voice_start");
	await settle();
	assert.deepEqual(okData(await call(fixture, "voice_stop")), { ok: true });
	await settle();
	assert.equal(fixture.sessions[0]!.stops, 1);
	const withTranscript = updates(fixture).filter((update) => update.transcript !== undefined);
	assert.equal(withTranscript.length, 1);
	assert.deepEqual(withTranscript[0]!.transcript, { text: "hola mundo", truncated: false });
	const status = await statusOf(fixture);
	assert.equal(status.recording, false);
	assert.equal(status.transcribing, false);
	assert.equal(status.error, null);
	assert.equal(errorCode(await call(fixture, "voice_stop")), "not_recording");
});

test("Desktop opts into silence detection and delivers the transcript once without a stop call", async () => {
	const fixture = makeFixture({ installed: true });
	await call(fixture, "voice_start");
	await settle();
	const session = fixture.sessions[0]!;
	assert.equal(session.options.stopOnSilence, true);
	session.finishAutomatically();
	await settle();
	assert.deepEqual(updates(fixture).flatMap((update) => update.transcript ?? []), [{ text: "hola mundo", truncated: false }]);
	assert.equal((await statusOf(fixture)).recording, false);
});

test("the recording limit delivers its transcript without a stop call", async () => {
	const fixture = makeFixture({ installed: true });
	await call(fixture, "voice_start");
	await settle();
	fixture.sessions[0]!.stopResult = Promise.resolve({ text: "dictado largo", truncated: true });
	fixture.sessions[0]!.finishAutomatically();
	await settle();
	const withTranscript = updates(fixture).filter((update) => update.transcript !== undefined);
	assert.equal(withTranscript.length, 1);
	assert.deepEqual(withTranscript[0]!.transcript, { text: "dictado largo", truncated: true });
	assert.equal((await statusOf(fixture)).recording, false);
});

test("retrying after silence clears the previous error before the microphone opens", async () => {
	const options = { installed: true, startGate: Promise.resolve() };
	const fixture = makeFixture(options);
	await call(fixture, "voice_start");
	await settle();
	fixture.sessions[0]!.stopResult = Promise.reject(new VoiceSessionError("no-speech"));
	await call(fixture, "voice_stop");
	await settle();
	assert.equal((await statusOf(fixture)).error, "no_speech");

	const gate = deferred<void>();
	options.startGate = gate.promise;
	fixture.emitted.length = 0;
	assert.deepEqual(okData(await call(fixture, "voice_start")), { ok: true });
	await settle();
	assert.equal((await statusOf(fixture)).error, null);
	assert.ok(updates(fixture).length > 0);
	assert.ok(updates(fixture).every((update) => update.error === null));
	assert.ok(updates(fixture).every((update) => !update.recording));
	gate.resolve();
	await settle();
	assert.equal((await statusOf(fixture)).recording, true);
	assert.ok(updates(fixture).every((update) => update.error === null));
});

test("no-speech and decode failures travel as their codes", async () => {
	const fixture = makeFixture({ installed: true });
	await call(fixture, "voice_start");
	await settle();
	fixture.sessions[0]!.stopResult = Promise.reject(new VoiceSessionError("no-speech"));
	await call(fixture, "voice_stop");
	await settle();
	assert.equal((await statusOf(fixture)).error, "no_speech");
	assert.ok(updates(fixture).some((update) => update.error === "no_speech"));
	await call(fixture, "voice_start");
	await settle();
	fixture.sessions[1]!.stopResult = Promise.reject(new VoiceSessionError("decode"));
	await call(fixture, "voice_stop");
	await settle();
	assert.equal((await statusOf(fixture)).error, "decode_failed");
});

// ---- voice_cancel ----

test("late warm cancellation after reset cannot clear a replacement capture failure", async () => {
	const options = { installed: true, startGate: Promise.resolve() };
	const fixture = makeFixture(options);
	okData(await call(fixture, "voice_start"));
	await settle();
	okData(await call(fixture, "voice_stop"));
	await settle();
	const cleanup = deferred<void>();
	const warm = fixture.sessions[0]!;
	warm.cancel = () => { warm.cancels += 1; return cleanup.promise; };
	const cancelling = call(fixture, "voice_cancel");
	assert.equal(warm.cancels, 1);
	fixture.bridge.reset();
	fixture.bridge.attach({} as ExtensionContext);
	fixture.bridge.wire((event, data) => fixture.emitted.push({ event, data }));

	const mic = deferred<void>();
	options.startGate = mic.promise;
	okData(await call(fixture, "voice_start"));
	mic.reject(new VoiceSessionError("capture"));
	await settle();
	assert.equal((await statusOf(fixture)).error, "capture_failed");
	cleanup.resolve();
	okData(await cancelling);
	await settle();
	assert.equal((await statusOf(fixture)).error, "capture_failed");
	assert.equal(updates(fixture).at(-1)?.error, "capture_failed");
});

test("a pending stop from a reset host cannot fail the replacement recording", async () => {
	const options = { installed: true, startGate: Promise.resolve() };
	const fixture = makeFixture(options);
	const stop = deferred<VoiceTranscript>();
	await call(fixture, "voice_start");
	await settle();
	fixture.sessions[0]!.stopResult = stop.promise;
	assert.deepEqual(okData(await call(fixture, "voice_stop")), { ok: true });
	fixture.bridge.reset();
	fixture.bridge.attach({} as ExtensionContext);
	fixture.emitted.length = 0;
	fixture.bridge.wire((event, data) => fixture.emitted.push({ event, data }));

	const next = deferred<void>();
	options.startGate = next.promise;
	assert.deepEqual(okData(await call(fixture, "voice_start")), { ok: true });
	stop.reject(new VoiceSessionError("cancelled"));
	await settle();
	next.resolve();
	await settle();
	const status = await statusOf(fixture);
	assert.equal(status.recording, true);
	assert.equal(status.error, null);
	assert.ok(updates(fixture).some((update) => update.recording));
	assert.ok(updates(fixture).every((update) => update.error === null));
});

test("a cancelled startup cannot report an error on the next recording", async () => {
	const first = deferred<void>();
	const second = deferred<void>();
	const options = { installed: true, startGate: first.promise };
	const fixture = makeFixture(options);
	assert.deepEqual(okData(await call(fixture, "voice_start")), { ok: true });
	assert.deepEqual(okData(await call(fixture, "voice_cancel")), { ok: true });
	await settle();
	fixture.emitted.length = 0;

	options.startGate = second.promise;
	assert.deepEqual(okData(await call(fixture, "voice_start")), { ok: true });
	first.reject(new VoiceSessionError("cancelled"));
	await settle();
	second.resolve();
	await settle();

	const status = await statusOf(fixture);
	assert.equal(status.recording, true);
	assert.equal(status.error, null);
	assert.ok(updates(fixture).some((update) => update.recording));
	assert.ok(updates(fixture).every((update) => update.error === null));
});

test("voice_cancel discards the recording and is a no-op without one", async () => {
	const fixture = makeFixture({ installed: true });
	assert.deepEqual(okData(await call(fixture, "voice_cancel")), { ok: true });
	await call(fixture, "voice_start");
	await settle();
	assert.deepEqual(okData(await call(fixture, "voice_cancel")), { ok: true });
	assert.equal(fixture.sessions[0]!.cancels, 1);
	assert.equal(fixture.sessions[0]!.stops, 0);
	assert.equal((await statusOf(fixture)).recording, false);
	assert.equal(updates(fixture).filter((update) => update.transcript !== undefined).length, 0);
});

// ---- lifecycle ----

test("reset cancels an active recording so no microphone survives the session", async () => {
	const fixture = makeFixture({ installed: true });
	await call(fixture, "voice_start");
	await settle();
	fixture.bridge.reset();
	await settle();
	assert.equal(fixture.sessions[0]!.cancels, 1);
});

// ---- transport integration ----

function desktopHarness(t: test.TestContext) {
	const previous = process.env[INTERACTIVE_HOST_ENV];
	process.env[INTERACTIVE_HOST_ENV] = "1";
	t.after(() => {
		if (previous === undefined) delete process.env[INTERACTIVE_HOST_ENV];
		else process.env[INTERACTIVE_HOST_ENV] = previous;
	});
	const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
	const events = new Map<string, (event: unknown, ctx: unknown) => void>();
	const pi = {
		registerCommand(name: string, command: { handler: (args: string, ctx: unknown) => Promise<void> }) { commands.set(name, command); },
		on(name: string, handler: (event: unknown, ctx: unknown) => void) { events.set(name, handler); },
	} as unknown as ExtensionAPI;
	const telemetryRoot = mkdtempSync(join(tmpdir(), "gs-voice-telemetry-"));
	t.after(() => rmSync(telemetryRoot, { recursive: true, force: true }));
	desktopRpc(pi, { telemetryStateDirectory: () => telemetryRoot, watch: () => () => {} });
	const widgets: Array<{ key: string; lines: string[] }> = [];
	const ctx = { mode: "rpc", ui: { setWidget(key: string, lines: string[]) { widgets.push({ key, lines }); } } };
	events.get("session_start")?.({}, ctx);
	return { commands, events, ctx, widgets };
}

test("the Desktop transport advertises the voice methods and event", (t) => {
	const app = desktopHarness(t);
	void app.commands.get("gentle:desktop")!.handler(
		JSON.stringify({ schema: DESKTOP_RPC_SCHEMA, requestId: "cap-voice", method: "capabilities", params: {} }),
		app.ctx,
	);
	const response = JSON.parse(app.widgets[0]!.lines[0]!);
	for (const method of DESKTOP_VOICE_METHODS) assert.ok(response.data.methods.includes(method), `capabilities advertise ${method}`);
	assert.ok(response.data.events.includes(DESKTOP_VOICE_EVENT), "capabilities advertise voice_update");
});

test("voice_status answers through the transport", async (t) => {
	const app = desktopHarness(t);
	await app.commands.get("gentle:desktop")!.handler(
		JSON.stringify({ schema: DESKTOP_RPC_SCHEMA, requestId: "voice-1", method: "voice_status", params: {} }),
		app.ctx,
	);
	const response = JSON.parse(app.widgets[0]!.lines[0]!);
	assert.equal(response.ok, true);
	// The real install state of the running machine is not a test premise; the
	// bridge tests with seams cover installed/missing semantics.
	assert.equal(typeof response.data.installed, "boolean");
	assert.equal(response.data.recording, false);
	assert.equal(response.data.transcribing, false);
	assert.equal(response.data.installing, false);
});
// ---- Live partials (S3) ----

test("live partials travel one-shot in voice_update and clear on stop", async () => {
	const fixture = makeFixture({ installed: true });
	await call(fixture, "voice_start");
	await settle();
	fixture.sessions[0]!.options.onPartial?.("hola");
	await settle();
	const withPartial = updates(fixture).filter((update) => update.partial !== undefined);
	assert.equal(withPartial.length, 1);
	assert.equal(withPartial[0]!.partial, "hola");
	fixture.sessions[0]!.options.onPartial?.("hola mundo");
	await settle();
	assert.equal(updates(fixture).filter((update) => update.partial !== undefined).length, 2);
	await call(fixture, "voice_stop");
	await settle();
	assert.equal((await statusOf(fixture)).recording, false);
	assert.equal(updates(fixture).at(-1)!.partial, undefined);
});

test("the voice level travels one-shot while recording, without reading the install again", async () => {
	const fixture = makeFixture({ installed: true });
	await call(fixture, "voice_start");
	await settle();
	const reads = fixture.statusReads();
	const { onLevel } = fixture.sessions[0]!.options;
	onLevel?.(6);
	await settle();
	onLevel?.(0);
	await settle();
	assert.deepEqual(updates(fixture).flatMap((update) => update.level ?? []), [6, 0]);
	assert.ok(updates(fixture).every((update) => update.installed));
	assert.equal(fixture.statusReads(), reads);
	await call(fixture, "voice_stop");
	onLevel?.(9);
	await settle();
	assert.equal(updates(fixture).at(-1)!.level, undefined);
	fixture.bridge.reset();
});

test("concurrent starts and a cancelled final cannot clobber the next take", async () => {
	const fixture = makeFixture({ installed: true });
	const [first, duplicate] = await Promise.all([call(fixture, "voice_start"), call(fixture, "voice_start")]);
	okData(first);
	assert.equal(errorCode(duplicate), "already_recording");
	await settle();
	const late = deferred<VoiceTranscript>();
	fixture.sessions[0]!.stopResult = late.promise;
	await call(fixture, "voice_stop");
	await call(fixture, "voice_cancel");
	okData(await call(fixture, "voice_start"));
	await settle();
	late.resolve({ text: "discard", truncated: false });
	fixture.sessions[0]!.options.onPartial?.("discard");
	await settle();
	assert.equal((await statusOf(fixture)).recording, true);
	assert.ok(updates(fixture).every(u => !u.transcript && !u.partial));
	fixture.bridge.reset();
});

test("successive Desktop takes reuse the session until reset and deliver distinct results", async () => {
	const fixture = makeFixture({ installed: true });
	for (const text of ["first", "second"]) {
		okData(await call(fixture, "voice_start"));
		await settle();
		const session = fixture.sessions.at(-1)!;
		session.options.onPartial?.(text);
		await settle();
		session.stopResult = Promise.resolve({ text, truncated: false });
		okData(await call(fixture, "voice_stop"));
		await settle();
	}
	assert.deepEqual(updates(fixture).flatMap(u => u.partial ?? []), ["first", "second"]);
	assert.deepEqual(updates(fixture).flatMap(u => u.transcript?.text ?? []), ["first", "second"]);
	assert.equal(fixture.sessions.length, 1);
	fixture.bridge.reset();
	assert.equal(fixture.sessions[0]!.cancels, 1);
});
