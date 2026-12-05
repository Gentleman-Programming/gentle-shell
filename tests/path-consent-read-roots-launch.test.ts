import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, parse, resolve } from "node:path";
import test, { after } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import gentleAgents, { type SessionTransportFactory } from "../extensions/gentle-agents.ts";
import { createSessionScratchExtension } from "../extensions/session-scratch.ts";
import { isParentScratchReadTarget, PATH_CONSENT_PARENT_ASKS_ENV, PATH_CONSENT_READ_ROOTS_ENV, PATH_CONSENT_ROOTS_ENV, PATH_CONSENT_TARGETS_ENV, recordPathGrant, recordRepositoryRootGrant } from "../lib/path-consent-fence.ts";
import { fakeChild } from "./agents-fake-child.ts";

// #3633, #3612: the launcher hands the session's approvals to each child.

const root = realpathSync(mkdtempSync(join(tmpdir(), "path-consent-launch-")));
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
const agentHome = join(root, "agent");
const cwd = join(root, "project");
mkdirSync(join(root, "config"));
mkdirSync(join(root, "temp"));
mkdirSync(join(agentHome, "agents"), { recursive: true });
mkdirSync(cwd);
writeFileSync(join(agentHome, "agents", "gentle-ai-explore.md"), readFileSync(new URL("../assets/agents/gentle-ai-explore.md", import.meta.url)));

const outside = join(parse(root).root, "__gentle_path_consent_fixture__");
const repository = join(parse(root).root, "__gentle_path_consent_repository_fixture__");
const inertSessionTransport: SessionTransportFactory = {
	createRegistry: async () => ({ list: async () => [], listActivations: async () => [] }),
	createListener: (registry) => ({ registry, start: async () => {}, close: async () => {} }),
	createClient: () => ({ close() {}, sendNotification: async () => { throw new Error("no messaging in fixture"); } }),
};
const tick = () => new Promise((done) => setImmediate(done));

type LaunchOptions = {
	hasUI?: boolean;
	mode?: "task" | "background";
	/** Loads the session scratch extension on the same environment, as Pi does. */
	scratch?: boolean;
	/** Runs while the parent session is still live. */
	inspect?: (child: NodeJS.ProcessEnv, parent: NodeJS.ProcessEnv) => void;
};

/** Launches one explorer after `grant` ran on the parent session manager; returns the child's environment. */
async function launch(sessionId: string, parentEnv: NodeJS.ProcessEnv, grant: (manager: object) => void, options: LaunchOptions = {}): Promise<NodeJS.ProcessEnv> {
	const spawned: NodeJS.ProcessEnv[] = [];
	const tools = new Map<string, { execute(id: string, params: unknown, signal: undefined, onUpdate: undefined, ctx: ExtensionContext): Promise<unknown> }>();
	const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
	const base: Record<string, unknown> = {
		registerTool: (tool: { name: string }) => tools.set(tool.name, tool as never),
		on: (event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
		events: { emit: () => undefined, on: () => () => undefined },
		getAllTools: () => [],
	};
	const pi = new Proxy(base, { get: (target, prop: string) => (prop in target ? target[prop] : () => undefined) }) as unknown as ExtensionAPI;
	const env = { PATH: "/bin", GENTLE_PI_CONFIG_HOME: join(root, "config"), ...parentEnv };
	gentleAgents(pi, env, {
		env,
		home: join(root, "home"),
		agentHome,
		spawn: (_command, _args, options) => { spawned.push(options.env); return fakeChild().child; },
		now: () => Date.now(),
		schedule: () => () => {},
		pi: { command: "pi", args: [] },
		resolveWorktree: (path, base) => ({ root: resolve(base, path), commonDir: "/fixture/common" }),
		sessionTransport: inertSessionTransport,
		childExtensionPaths: [],
		runtimeMetricsPolicy: { resolve: () => { throw new Error("no metrics policy in fixture"); } },
	});
	// Pi loads extension entries in file order: gentle-agents before session-scratch.
	if (options.scratch) createSessionScratchExtension({ env, configHome: join(root, "config") })(pi);
	const sessionManager = { getSessionId: () => sessionId, getCwd: () => cwd, getEntries: () => [], getBranch: () => [], getSessionFile: () => undefined };
	const ctx = {
		cwd, hasUI: options.hasUI ?? false, mode: "tui", model: { provider: "openai", id: "gpt-4o" }, isIdle: () => true,
		ui: { notify() {}, setWidget() {}, setStatus() {} }, sessionManager,
	} as unknown as ExtensionContext;
	const fire = async (event: string, reason: string) => { for (const handler of handlers.get(event) ?? []) await handler({ reason }, ctx); };
	await fire("session_start", "startup");
	let running: Promise<unknown> | undefined;
	try {
		grant(sessionManager);
		// A task-mode run settles only when its child does; the shutdown below ends it.
		running = tools.get("subagent_run")!.execute("run", { agent: "gentle-ai-explore", task: "Map it.", mode: options.mode ?? "background" }, undefined, undefined, ctx).catch((error: unknown) => error);
		for (let i = 0; i < 20 && spawned.length === 0; i++) await tick();
		assert.equal(spawned.length, 1, "the launch reached the spawn");
		options.inspect?.(spawned[0]!, env);
		return spawned[0]!;
	} finally {
		await fire("session_shutdown", "quit");
		await running;
		await tick();
	}
}

test("a child receives the read roots, exact targets, and repository roots approved in the launching session", async () => {
	const written = join(outside, "written.md");
	const env = await launch("roots-granted", {}, manager => {
		recordPathGrant(manager, "roots-granted", "ls", outside);
		recordPathGrant(manager, "roots-granted", "write", written);
		recordRepositoryRootGrant(manager, "roots-granted", repository);
	});
	assert.deepEqual(JSON.parse(env[PATH_CONSENT_READ_ROOTS_ENV] ?? "null"), [outside], "a write target is never a read root");
	assert.deepEqual(JSON.parse(env[PATH_CONSENT_TARGETS_ENV] ?? "null"), [outside, written]);
	assert.deepEqual(JSON.parse(env[PATH_CONSENT_ROOTS_ENV] ?? "null"), [repository]);
});

test("without approvals the child gets none, and a primary session never passes on an inherited value", async () => {
	const inherited = { [PATH_CONSENT_READ_ROOTS_ENV]: JSON.stringify([outside]), [PATH_CONSENT_TARGETS_ENV]: JSON.stringify([outside]), [PATH_CONSENT_ROOTS_ENV]: JSON.stringify([repository]), [PATH_CONSENT_PARENT_ASKS_ENV]: "1" };
	const env = await launch("roots-none", inherited, () => {});
	for (const key of Object.keys(inherited)) assert.equal(env[key], undefined, key);
});

test("only a parent with an interactive UI tells its child that path confirmations reach a human (#3612)", async () => {
	assert.equal((await launch("asks-ui", {}, () => {}, { hasUI: true }))[PATH_CONSENT_PARENT_ASKS_ENV], "1");
	assert.equal((await launch("asks-headless", {}, () => {}, { hasUI: false }))[PATH_CONSENT_PARENT_ASKS_ENV], undefined);
});

// #3612 S4: the child's TMPDIR nests under the live session scratch in both modes,
// which is what lets the child read the parent's scratch without a prompt.
for (const mode of ["task", "background"] as const) {
	test(`a ${mode} child's TMPDIR nests under the parent session scratch, which it may read (#3612)`, async () => {
		let checked = false;
		await launch(`scratch-${mode}`, { TMPDIR: join(root, "temp") }, () => {}, { mode, scratch: true, inspect: (child, parent) => {
			assert.match(basename(parent.TMPDIR ?? ""), /^gp[A-Za-z0-9]{6}$/, "the session scratch is the parent's TMPDIR");
			assert.equal(dirname(child.TMPDIR ?? ""), parent.TMPDIR);
			const probe = join(parent.TMPDIR!, "repro", "probe.txt");
			mkdirSync(dirname(probe));
			writeFileSync(probe, "fixture");
			assert.equal(isParentScratchReadTarget("read", realpathSync(probe), child), true);
			checked = true;
		} });
		assert.equal(checked, true);
	});
}
