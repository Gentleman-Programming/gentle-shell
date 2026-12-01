import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse, resolve } from "node:path";
import test, { after } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import gentleAgents, { type SessionTransportFactory } from "../extensions/gentle-agents.ts";
import { PATH_CONSENT_READ_ROOTS_ENV, recordPathGrant } from "../lib/path-consent-fence.ts";
import { fakeChild } from "./agents-fake-child.ts";

// #3633: the launcher hands the session's approved read roots to each child.

const root = realpathSync(mkdtempSync(join(tmpdir(), "path-consent-launch-")));
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
const agentHome = join(root, "agent");
const cwd = join(root, "project");
mkdirSync(join(root, "config"));
mkdirSync(join(agentHome, "agents"), { recursive: true });
mkdirSync(cwd);
writeFileSync(join(agentHome, "agents", "gentle-ai-explore.md"), readFileSync(new URL("../assets/agents/gentle-ai-explore.md", import.meta.url)));

const outside = join(parse(root).root, "__gentle_path_consent_fixture__");
const inertSessionTransport: SessionTransportFactory = {
	createRegistry: async () => ({ list: async () => [], listActivations: async () => [] }),
	createListener: (registry) => ({ registry, start: async () => {}, close: async () => {} }),
	createClient: () => ({ close() {}, sendNotification: async () => { throw new Error("no messaging in fixture"); } }),
};
const tick = () => new Promise((done) => setImmediate(done));

/** Launches one explorer after `grant` ran on the parent session manager; returns the child's environment. */
async function launch(sessionId: string, parentEnv: NodeJS.ProcessEnv, grant: (manager: object) => void): Promise<NodeJS.ProcessEnv> {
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
	const sessionManager = { getSessionId: () => sessionId, getCwd: () => cwd, getEntries: () => [], getBranch: () => [], getSessionFile: () => undefined };
	const ctx = {
		cwd, hasUI: false, mode: "tui", model: { provider: "openai", id: "gpt-4o" }, isIdle: () => true,
		ui: { notify() {}, setWidget() {}, setStatus() {} }, sessionManager,
	} as unknown as ExtensionContext;
	const fire = async (event: string) => { for (const handler of handlers.get(event) ?? []) await handler({ reason: "quit" }, ctx); };
	await fire("session_start");
	try {
		grant(sessionManager);
		await tools.get("subagent_run")!.execute("run", { agent: "gentle-ai-explore", task: "Map it.", mode: "background" }, undefined, undefined, ctx);
		await tick();
		assert.equal(spawned.length, 1, "the launch reached the spawn");
		return spawned[0]!;
	} finally {
		await fire("session_shutdown");
		await tick();
	}
}

test("a child receives the read roots approved in the launching session, never its write targets", async () => {
	const env = await launch("roots-granted", {}, manager => {
		recordPathGrant(manager, "roots-granted", "ls", outside);
		recordPathGrant(manager, "roots-granted", "write", join(outside, "written.md"));
	});
	assert.deepEqual(JSON.parse(env[PATH_CONSENT_READ_ROOTS_ENV] ?? "null"), [outside]);
});

test("without approved read roots the child gets none, and a primary session never passes on an inherited value", async () => {
	const env = await launch("roots-none", { [PATH_CONSENT_READ_ROOTS_ENV]: JSON.stringify([outside]) }, () => {});
	assert.equal(env[PATH_CONSENT_READ_ROOTS_ENV], undefined);
});
