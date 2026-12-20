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
import gentleShell from "../extensions/gentle-shell.ts";
import gentleAgents from "../extensions/gentle-agents.ts";

const STALE_MESSAGE =
	"This extension ctx is stale after session replacement or reload. Do not use a captured pi or command ctx after ctx.newSession(), ctx.fork(), ctx.switchSession(), or ctx.reload().";

function makeFakePi() {
	const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
	const bus = new Map<string, Set<(data: unknown) => void>>();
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
		sendUserMessage() {},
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
	return { pi, emit };
}

function makeInvalidatableCtx(cwd: string, sessionId = "sess-1") {
	let stale = false;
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
		isIdle: () => true,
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
			if (stale) throw new Error(STALE_MESSAGE);
			return Reflect.get(obj, prop, receiver);
		},
	}) as unknown as ExtensionContext;
	return {
		ctx,
		invalidate() { stale = true; },
		aborted,
		notices,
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
			env: { ...process.env, GENTLE_PI_AGENTS_CHILD: "0", GENTLE_TOWER_DIR: dir },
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
			const { pi, emit } = makeFakePi();
			createHerdrAgentExtension({ env, send: async () => {} })(pi);
			const { ctx, invalidate } = makeInvalidatableCtx(dir, "s-herdr-agent");
			await emit("session_start", {}, ctx);
			invalidate();
			await assert.doesNotReject(() => emit("agent_settled", {}, ctx));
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
