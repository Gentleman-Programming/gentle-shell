import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isExtensionContextActive, isStaleContextError } from "../lib/extension-ctx.ts";
import { createAgentStatusExtension } from "../extensions/gentle-agent-status.ts";
import { createHerdrActivityExtension } from "../extensions/gentle-herdr-activity.ts";
import { createHerdrAgentExtension } from "../extensions/gentle-herdr-agent.ts";
import { createDesktopFeedExtension } from "../extensions/gentle-desktop-feed.ts";
import { createNotificationExtension } from "../extensions/gentle-notifications.ts";
import { createTowerPublisher } from "../extensions/gentle-tower.ts";
import { writeTowerAction } from "../lib/tower-actions.ts";
import { towerHubDir } from "../lib/tower-hub.ts";
import gentleShell from "../extensions/gentle-shell.ts";
import gentleAgents from "../extensions/gentle-agents.ts";

const STALE_MESSAGE =
	"This extension ctx is stale after session replacement or reload. Do not use a captured pi or command ctx after ctx.newSession(), ctx.fork(), ctx.switchSession(), or ctx.reload().";

function makeFakePi() {
	const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
	const bus = new Map<string, Set<(data: unknown) => void>>();
	const messages: string[] = [];
	const pi = {
		on(event: string, handler: (event: any, ctx: any) => any) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => {
				const arr = handlers.get(event);
				if (!arr) return;
				const idx = arr.indexOf(handler);
				if (idx >= 0) arr.splice(idx, 1);
			};
		},
		events: {
			on(channel: string, fn: (data: unknown) => void) {
				const set = bus.get(channel) ?? new Set();
				set.add(fn);
				bus.set(channel, set);
				return () => set.delete(fn);
			},
			emit(channel: string, data: unknown) {
				for (const fn of bus.get(channel) ?? []) fn(data);
			},
		},
		registerTool() {},
		registerCommand() {},
		registerShortcut() {},
		registerMessageRenderer() {},
		registerEntryRenderer() {},
		registerFlag() {},
		getFlag: () => undefined,
		getActiveTools: () => [],
		setActiveTools() {},
		getAllTools: () => [],
		appendEntry() {},
		sendUserMessage(text: string) { messages.push(text); },
		getCommands: () => [],
		getThinkingLevel: () => "medium",
		setThinkingLevel() {},
		setModel: async () => true,
	} as unknown as ExtensionAPI;

	const emit = async (event: string, payload: any, ctx: any) => {
		for (const handler of [...(handlers.get(event) ?? [])]) {
			await handler(payload, ctx);
		}
	};
	return { pi, emit, messages };
}

function makeInvalidatableCtx(cwd: string, sessionId = "sess-1") {
	let stale = false;
	let isIdleReads = 0;
	const aborted: number[] = [];
	const notices: string[] = [];
	const target = {
		mode: "tui",
		hasUI: true,
		cwd,
		model: { provider: "openai", id: "gpt-5", reasoning: true },
		modelRegistry: { find: () => undefined },
		ui: {
			notify: (msg: string) => notices.push(msg),
			confirm: async () => false,
			setEditorComponent() {},
			setStatus() {},
			setWidget() {},
			setFooter() {},
			setHeader() {},
			onTerminalInput: () => () => {},
		},
		isIdle: () => { isIdleReads += 1; return true; },
		abort: () => aborted.push(1),
		getContextUsage: () => ({ percent: 10, tokens: 1000, contextWindow: 10000 }),
		sessionManager: {
			getSessionId: () => sessionId,
			getSessionName: () => "Test session",
			getCwd: () => cwd,
			getBranch: () => [],
			getEntries: () => [],
			getSessionFile: () => undefined,
		},
	};
	const ctx = new Proxy(target, {
		get(obj, prop, receiver) {
			if (prop === "isIdle") isIdleReads += 1;
			if (stale) throw new Error(STALE_MESSAGE);
			return Reflect.get(obj, prop, receiver);
		},
	}) as unknown as ExtensionContext;
	return {
		ctx,
		invalidate() { stale = true; },
		aborted,
		notices,
		getIsIdleReads: () => isIdleReads,
		resetIsIdleReads: () => { isIdleReads = 0; },
	};
}

test("isExtensionContextActive and isStaleContextError detect invalidated Pi contexts", () => {
	const dir = mkdtempSync(join(tmpdir(), "gs-stale-ctx-"));
	try {
		const { ctx, invalidate } = makeInvalidatableCtx(dir);
		assert.equal(isExtensionContextActive(undefined), false);
		assert.equal(isExtensionContextActive(ctx), true);
		invalidate();
		assert.equal(isExtensionContextActive(ctx), false);
		assert.equal(isStaleContextError(new Error(STALE_MESSAGE)), true);
		assert.equal(isStaleContextError(new Error("network failed")), false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("gentle-agent-status skips stale ctx on flush, watch tick, agent_settled, and cleans up on stale session_shutdown", async () => {
	const dir = mkdtempSync(join(tmpdir(), "gs-agent-status-stale-"));
	try {
		let tickFn: (() => void) | undefined;
		let flushFn: (() => void) | undefined;
		let watchStopped = false;
		let removed = false;
		const writes: unknown[] = [];

		const { pi, emit } = makeFakePi();
		createAgentStatusExtension({
			gentlePiConfigHome: dir,
			env: { ...process.env, GENTLE_PI_AGENTS_CHILD: "0" },
			now: () => 20_000,
			watch: (tick) => { tickFn = tick; return () => { watchStopped = true; }; },
			schedule: (flush) => { flushFn = flush; return () => { flushFn = undefined; }; },
			store: () => ({
				write: (v) => { writes.push(v); return true; },
				remove: () => { removed = true; },
			}),
		})(pi);

		const { ctx, invalidate } = makeInvalidatableCtx(dir, "s-status");
		await emit("session_start", {}, ctx);
		invalidate();

		// Scheduled flush, watch tick, and agent_settled must not throw on a stale ctx.
		assert.doesNotThrow(() => flushFn?.());
		assert.doesNotThrow(() => tickFn?.());
		await assert.doesNotReject(() => emit("agent_settled", {}, ctx));
		assert.equal(writes.length, 0);

		// session_shutdown with a stale ctx still cleans up the watch timer and store.
		await assert.doesNotReject(() => emit("session_shutdown", {}, ctx));
		assert.equal(watchStopped, true);
		assert.equal(removed, true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("gentle-tower ignores stale ctx across turn_end, publish, and session_shutdown", async () => {
	const dir = mkdtempSync(join(tmpdir(), "gs-tower-stale-"));
	try {
		const { pi, emit } = makeFakePi();
		createTowerPublisher(pi, {
			env: { ...process.env, GENTLE_PI_AGENTS_CHILD: "0", GENTLE_TOWER_HOME: join(dir, "sessions") },
			debounceMs: 5,
			inboxMs: 50,
		});
		const { ctx, invalidate } = makeInvalidatableCtx(dir, "s-tower");
		await emit("session_start", {}, ctx);
		invalidate();

		await assert.doesNotReject(() => emit("turn_end", {}, ctx));
		await assert.doesNotReject(() => emit("agent_end", {}, ctx));
		await new Promise((r) => setTimeout(r, 20));
		await assert.doesNotReject(() => emit("session_shutdown", {}, ctx));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("gentle-tower continues inbox batch when a same-session event delivers a fresh ctx", async () => {
	const dir = mkdtempSync(join(tmpdir(), "gs-tower-same-session-"));
	try {
		const env = { ...process.env, GENTLE_PI_AGENTS_CHILD: "0", GENTLE_TOWER_HOME: join(dir, "sessions") };
		const hubDir = towerHubDir(env);
		const { pi, emit, messages } = makeFakePi();
		let releaseReview: (() => void) | undefined;
		let reviewStarted = false;
		createTowerPublisher(pi, {
			env,
			debounceMs: 5,
			inboxMs: 15,
			reviewCli: async (args) => {
				if (args[1] === "mode" && args[2] === "enable") {
					reviewStarted = true;
					await new Promise<void>((resolve) => { releaseReview = resolve; });
					return "{}";
				}
				return JSON.stringify({ status: { effective: "on" } });
			},
		});

		const first = makeInvalidatableCtx(dir, "s-same");
		const fresh = makeInvalidatableCtx(dir, "s-same");
		await emit("session_start", {}, first.ctx);

		writeTowerAction(hubDir, { type: "review", sessionId: "s-same", enabled: true });
		writeTowerAction(hubDir, { type: "message", sessionId: "s-same", text: "still same session" });

		// Wait until the review action starts executing.
		for (let i = 0; i < 40 && !reviewStarted; i++) await new Promise((r) => setTimeout(r, 10));
		assert.equal(reviewStarted, true);

		// Simulate an ordinary same-session event replacing ctx with a fresh active object.
		await emit("model_select", {}, fresh.ctx);
		releaseReview?.();

		for (let i = 0; i < 40 && messages.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
		assert.deepEqual(messages, ["still same session"]);

		await emit("session_shutdown", {}, fresh.ctx);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("gentle-tower preserves remaining queued actions in order when same-ID session_start interrupts a drain", async () => {
	const dir = mkdtempSync(join(tmpdir(), "gs-tower-same-id-reload-"));
	try {
		const env = { ...process.env, GENTLE_PI_AGENTS_CHILD: "0", GENTLE_TOWER_HOME: join(dir, "sessions") };
		const hubDir = towerHubDir(env);
		const { pi, emit, messages } = makeFakePi();
		let releaseReview: (() => void) | undefined;
		let reviewEnableCalls = 0;
		createTowerPublisher(pi, {
			env,
			debounceMs: 5,
			inboxMs: 15,
			reviewCli: async (args) => {
				if (args[1] === "mode" && args[2] === "enable") {
					reviewEnableCalls += 1;
					await new Promise<void>((resolve) => { releaseReview = resolve; });
					return "{}";
				}
				return JSON.stringify({ status: { effective: "on" } });
			},
		});

		const first = makeInvalidatableCtx(dir, "s-reload");
		const reloaded = makeInvalidatableCtx(dir, "s-reload");
		await emit("session_start", {}, first.ctx);

		writeTowerAction(hubDir, { type: "review", sessionId: "s-reload", enabled: true });
		writeTowerAction(hubDir, { type: "message", sessionId: "s-reload", text: "queued before reload" });

		// Wait until the review action starts executing.
		for (let i = 0; i < 40 && reviewEnableCalls === 0; i++) await new Promise((r) => setTimeout(r, 10));
		assert.equal(reviewEnableCalls, 1);

		// A third action arrives while review is in flight, then a same-ID session_start replaces the session epoch.
		writeTowerAction(hubDir, { type: "message", sessionId: "s-reload", text: "queued after reload" });
		first.invalidate();
		await emit("session_start", {}, reloaded.ctx);
		releaseReview?.();

		for (let i = 0; i < 60 && messages.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
		assert.equal(reviewEnableCalls, 1);
		assert.deepEqual(messages, ["queued before reload", "queued after reload"]);

		await emit("session_shutdown", {}, reloaded.ctx);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("gentle-desktop-feed ignores stale ctx on agent_settled", async () => {
	const dir = mkdtempSync(join(tmpdir(), "gs-feed-stale-"));
	try {
		const { pi, emit } = makeFakePi();
		createDesktopFeedExtension({
			agentDir: dir,
			env: { ...process.env, GENTLE_PI_AGENTS_CHILD: "0", PI_PROGRAM_STATUS_APP: "gentle-shell" },
			sweep: () => {},
		})(pi);
		const { ctx, invalidate } = makeInvalidatableCtx(dir, "s-feed");
		await emit("session_start", {}, ctx);
		invalidate();

		await assert.doesNotReject(() => emit("agent_settled", {}, ctx));
		await assert.doesNotReject(() => emit("session_shutdown", {}, ctx));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("gentle-agents, gentle-shell, gentle-herdr-agent, gentle-herdr-activity, and gentle-notifications handle stale ctx on agent_settled", async () => {
	const dir = mkdtempSync(join(tmpdir(), "gs-all-settled-stale-"));
	try {
		const env = { ...process.env, GENTLE_PI_AGENTS_CHILD: "0", HERDR_ENV: "1", HERDR_PANE_ID: "pane-1", HERDR_SOCKET_PATH: join(dir, "herdr.sock") };

		// 1. gentle-agents
		{
			const { pi, emit } = makeFakePi();
			gentleAgents(pi, env, { home: dir });
			const { ctx, invalidate, notices } = makeInvalidatableCtx(dir, "s-agents");
			await emit("session_start", {}, ctx);
			notices.length = 0;
			invalidate();
			await assert.doesNotReject(() => emit("agent_settled", { aborted: false }, ctx));
			await assert.doesNotReject(() => emit("session_shutdown", {}, ctx));
			assert.deepEqual(notices, []);
		}

		// 2. gentle-shell
		{
			const { pi, emit } = makeFakePi();
			gentleShell(pi);
			const { ctx, invalidate } = makeInvalidatableCtx(dir, "s-shell");
			invalidate();
			await assert.doesNotReject(() => emit("agent_settled", {}, ctx));
		}

		// 3. gentle-herdr-agent
		{
			const sent: Array<{ method: string }> = [];
			const { pi, emit } = makeFakePi();
			createHerdrAgentExtension({
				env: { ...env, GENTLE_SHELL_HERDR_REPORTER: "1" },
				send: async (req) => { sent.push({ method: req.method }); },
			})(pi);
			const { ctx, invalidate, getIsIdleReads, resetIsIdleReads } = makeInvalidatableCtx(dir, "s-herdr-agent");
			await emit("session_start", {}, ctx);
			assert.equal(sent.some((r) => r.method === "pane.report_agent_session"), true);
			invalidate();
			resetIsIdleReads();
			await assert.doesNotReject(() => emit("agent_settled", {}, ctx));
			// Guard must short-circuit before touching ctx.isIdle on a stale context.
			assert.equal(getIsIdleReads(), 0);
		}

		// 4. gentle-herdr-activity
		{
			let stopped = false;
			const { pi, emit } = makeFakePi();
			createHerdrActivityExtension({
				gentlePiConfigHome: dir,
				env,
				isSocket: () => true,
				send: async () => {},
				watch: () => () => { stopped = true; },
			})(pi);
			const { ctx, invalidate } = makeInvalidatableCtx(dir, "s-herdr-activity");
			await emit("session_start", {}, ctx);
			invalidate();
			await assert.doesNotReject(() => emit("agent_settled", {}, ctx));
			await assert.doesNotReject(() => emit("session_shutdown", {}, ctx));
			assert.equal(stopped, true);
		}

		// 5. gentle-notifications
		{
			const { pi, emit } = makeFakePi();
			const retire = createNotificationExtension(pi);
			const { ctx, invalidate } = makeInvalidatableCtx(dir, "s-notif");
			await emit("session_start", {}, ctx);
			invalidate();
			await assert.doesNotReject(() => emit("agent_settled", {}, ctx));
			await assert.doesNotReject(() => emit("turn_end", { outcome: "done" }, ctx));
			await assert.doesNotReject(() => emit("session_shutdown", {}, ctx));
			retire();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
