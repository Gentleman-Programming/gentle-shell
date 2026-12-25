import assert from "node:assert/strict";
import test from "node:test";
import fs, { existsSync, readFileSync, statSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { PassThrough } from "node:stream";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createSessionScratchExtension } from "../extensions/session-scratch.ts";
import { AGENT_MODE, parseAgentDefinition, parseAgentsConfig, resolveAgentProfile, type AgentDefinition } from "../lib/agents-config.ts";
import { assistantErrorCategory, MISSING_TOOLS_NOTE_PREFIX, TASK_STATUS, TaskStore, THREAD_ITEM, ToolArgumentProgress, type TaskRecord } from "../lib/agents-protocol.ts";
import { AgentRunner, childArguments, JsonLines, piCommand, abortReasonText, REQUESTED_TOOLS_ENV, CHILD_SKILLS_CATALOG_ENV, VERDICT_GRACE_MS, VERIFY_BUDGET_MESSAGE, type ChildLike, type RunnerDeps, type RunnerHooks, type TaskRequest } from "../lib/agents-runner.ts";
import { fakeChild, type FakeChild } from "./agents-fake-child.ts";
import { INTERACTIVE_HOST_ENV } from "../lib/rpc-host.ts";
import { PATH_CONSENT_TITLE } from "../lib/path-consent-fence.ts";

// Gentle Agents runner: every subagent is a child `pi --mode rpc` process.
// The host only parses JSON lines, applies deltas to the store, answers
// dialogs, and enforces its inactivity watchdog. These tests drive a fake child.

const explorer: AgentDefinition = { name: "explore", description: "maps", filePath: "/a/explore.md", scope: "global", instructions: "You map things.", model: undefined, thinking: undefined, mode: undefined, tools: ["read", "grep"] };

function request(overrides: Partial<TaskRequest> = {}): TaskRequest {
	return { agent: explorer, prompt: "Map the repo", label: undefined, context: undefined, mode: AGENT_MODE.TASK, cwd: "/repo", parentSessionId: "s1", model: { provider: "openai-codex", id: "gpt-5.6-terra" }, thinking: "high", sessionDir: "/sessions", resumeSessionPath: undefined, env: {}, ...overrides };
}

interface Harness {
	store: TaskStore;
	runner: AgentRunner;
	children: FakeChild[];
	timers: Array<{ fn: () => void; ms: number; cancelled: boolean }>;
	asks: Array<{ taskId: string; method: string }>;
	finishes: string[];
	spawnOptions: Array<{ command: string; args: string[]; env: NodeJS.ProcessEnv; stdio?: string[] }>;
	advance(ms: number): void;
}

function harness(options: { resolvePi?: RunnerDeps["resolvePi"]; failStart?: boolean; process?: RunnerDeps["process"]; pid?: number; maxConcurrency?: number; stallTimeoutMs?: number; toolStallTimeoutMs?: number; verifyBudgetMs?: number; cleanupTimeoutMs?: number; drainTimeoutMs?: number; answer?: Record<string, unknown>; exitOnKill?: boolean; exitOnStdinEnd?: boolean; state?: Record<string, unknown>; stateSuccess?: boolean; onNotification?: RunnerHooks["onNotification"]; onSuccessfulMutation?: RunnerHooks["onSuccessfulMutation"]; onFinish?: RunnerHooks["onFinish"]; onFallback?: RunnerHooks["onFallback"]; reject?: (command: Record<string, unknown>) => boolean; hold?: (command: Record<string, unknown>) => boolean } = {}, wallOffset = () => 0): Harness {
	const children: FakeChild[] = [];
	const timers: Harness["timers"] = [];
	const asks: Harness["asks"] = [];
	const finishes: string[] = [];
	const spawnOptions: Harness["spawnOptions"] = [];
	let clock = 1000;
	const deadlines = new Map<Harness["timers"][number], number>();
	const deps: RunnerDeps = {
		process: options.process,
		resolvePi: options.resolvePi,
		spawn: (command, args, launchOptions) => {
			if (options.failStart) throw new Error("fixture spawn failed");
			spawnOptions.push({ command, args, env: launchOptions.env, stdio: launchOptions.stdio });
			const fake = fakeChild({ exitOnKill: options.exitOnKill, exitOnStdinEnd: options.exitOnStdinEnd, pid: options.pid });
			if (options.state !== undefined) {
				fake.child.stdin.removeAllListeners("data");
				fake.child.stdin.on("data", (chunk) => {
					const command = JSON.parse(String(chunk));
					fake.written.push(command);
					if (options.hold?.(command)) return;
					const rejected = options.reject?.(command) === true;
					fake.emit({ type: "response", id: command.id, success: !rejected && (command.type !== "get_state" || options.stateSuccess !== false),
						...(rejected ? { error: "No API key for provider" } : {}), data: command.type === "get_state" ? options.state : undefined });
				});
			}
			children.push(fake);
			return fake.child;
		},
		now: () => (clock += 1) + wallOffset(),
		monotonicNow: () => clock,
		schedule: (fn, ms) => {
			const timer = { fn, ms, cancelled: false };
			timers.push(timer);
			deadlines.set(timer, clock + ms);
			return () => {
				timer.cancelled = true;
			};
		},
		pi: { command: "pi", args: [] },
	};
	const store = new TaskStore();
	const runner = new AgentRunner(store, { maxConcurrency: options.maxConcurrency ?? 2, stallTimeoutMs: options.stallTimeoutMs ?? 10_000, toolStallTimeoutMs: options.toolStallTimeoutMs, verifyBudgetMs: options.verifyBudgetMs, cleanupTimeoutMs: options.cleanupTimeoutMs, drainTimeoutMs: options.drainTimeoutMs }, deps, {
		askUser: async (taskId, ask) => {
			asks.push({ taskId, method: ask.method });
			return options.answer ?? { value: "yes" };
		},
		onFinish: (task, observations) => { finishes.push(task.id); options.onFinish?.(task, observations); },
		onNotification: options.onNotification,
		onSuccessfulMutation: options.onSuccessfulMutation,
		onFallback: options.onFallback,
	});
	return { store, runner, children, timers, asks, finishes, spawnOptions, advance(ms) {
		clock += ms;
		for (const timer of timers) {
			if (!timer.cancelled && deadlines.get(timer)! <= clock) {
				timer.cancelled = true;
				timer.fn();
			}
		}
	} };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

function poll(child: FakeChild, index: number, path: string, text = "pending"): void {
	const toolCallId = `poll-${index}`;
	child.emit({ type: "tool_execution_start", toolCallId, toolName: "read", args: { path } });
	child.emit({ type: "tool_execution_end", toolCallId, isError: false, result: { content: [{ type: "text", text }] } });
}

test("large foreground tool arguments still identify the target in status", async () => {
	const h = harness();
	const task = h.runner.run(request());
	await tick();
	h.children[0].emit({ type: "tool_execution_start", toolCallId: "write", toolName: "write",
		args: { path: "data.csv", content: "city, country\n".repeat(18000) } });
	assert.match(h.runner.runningTool(task.id)?.command ?? "", /data\.csv/);
	h.runner.cancel(task.id);
	await tick();
});

for (const period of [1, 2, 3, 4]) {
	test(`background tool loop of period ${period} stops once and releases the queue after exit`, async () => {
		const h = harness({ maxConcurrency: 1, exitOnKill: false, stallTimeoutMs: 300_000 });
		const task = h.runner.run(request({ mode: AGENT_MODE.BACKGROUND }));
		const queued = h.runner.run(request());
		await tick();
		const child = h.children[0];
		for (let i = 0; i < 8 * period; i++) {
			if (i) h.advance(1_000);
			assert.deepEqual(child.killed, []);
			poll(child, i, `secret-${i % period}`, period === 1 ? "pending".repeat(10000) : "pending");
			child.emit({ type: "auto_compaction_end" });
		}
		assert.deepEqual(child.killed, ["SIGTERM"]);
		assert.equal(h.children.length, 1);
		h.advance(300);
		assert.deepEqual(child.killed, ["SIGTERM", "SIGKILL"]);
		child.exit(null, "SIGKILL");
		await tick();
		assert.equal(h.store.get(task.id)?.status, TASK_STATUS.FAILED);
		const error = h.store.get(task.id)?.error ?? "";
		assert.match(error, /tool.*loop.*no progress.*8.*under 10 s/i);
		assert.doesNotMatch(error, /secret/);
		assert.deepEqual(h.finishes, [task.id]);
		assert.equal(h.store.get(queued.id)?.status, TASK_STATUS.RUNNING);
		h.children[1].exit(0);
		await tick();
	});
}

for (const step of [-3_600_000, 3_600_000]) {
	test(`spaced polls ignore a wall clock step of ${step} ms`, async () => {
		let offset = 0;
		const h = harness({ stallTimeoutMs: 300_000 }, () => offset);
		const task = h.runner.run(request({ mode: AGENT_MODE.BACKGROUND }));
		await tick();
		for (let i = 0; i < 8; i++) {
			if (i === 7) offset = step;
			poll(h.children[0], i, "gh pr checks");
			assert.deepEqual(h.children[0].killed, []);
			h.advance(30_000);
		}
		h.runner.cancel(task.id);
		await tick();
	});
}

for (const gap of [10_000, 30_000]) {
	test(`unchanged polls every ${gap} ms survive ten minutes and stop at fifteen`, async () => {
		const h = harness({ stallTimeoutMs: 300_000 });
		const task = h.runner.run(request({ mode: AGENT_MODE.BACKGROUND }));
		await tick();
		const child = h.children[0];
		for (let elapsed = 0; elapsed < 900_000; elapsed += gap) {
			poll(child, elapsed, "gh pr checks");
			assert.deepEqual(child.killed, []);
			h.advance(gap);
		}
		poll(child, 900_000, "gh pr checks");
		assert.deepEqual(child.killed, ["SIGTERM"]);
		assert.equal((await h.runner.waitFor(task.id)).status, TASK_STATUS.FAILED);
		assert.match(h.store.get(task.id)?.error ?? "", /polling.*no progress.*15 min/i);
	});
}

test("changed polling results restart both the deadline and the rapid cycle count", async () => {
	const h = harness({ stallTimeoutMs: 300_000 });
	const task = h.runner.run(request({ mode: AGENT_MODE.BACKGROUND }));
	await tick();
	const child = h.children[0];
	for (let i = 0; i < 60; i++) {
		poll(child, i, "status", i < 30 ? "pending" : "building");
		assert.deepEqual(child.killed, []);
		h.advance(30_000);
	}
	for (let i = 60; i < 68; i++) {
		assert.deepEqual(child.killed, []);
		h.advance(1_000);
		poll(child, i, "status", "testing");
	}
	assert.deepEqual(child.killed, ["SIGTERM"]);
	assert.equal((await h.runner.waitFor(task.id)).status, TASK_STATUS.FAILED);
});

test("changing background polls and repeated foreground calls do not trigger the loop guard", async () => {
	const h = harness();
	const background = h.runner.run(request({ mode: AGENT_MODE.BACKGROUND }));
	const foreground = h.runner.run(request());
	await tick();
	for (let i = 0; i < 64; i++) {
		poll(h.children[0], i, "status", "pending".repeat(10000) + i);
		poll(h.children[1], i, "status");
	}
	await tick();
	for (const task of [background, foreground]) assert.equal(h.store.get(task.id)?.status, TASK_STATUS.RUNNING);
	for (const child of h.children) assert.deepEqual(child.killed, []);
	for (const child of h.children) child.exit(0);
	await tick();
});

test("S2: only a verifier with allocated scratch redirects Playwright MCP output", async () => {
	for (const [name, tmp] of [["gentle-ai-verify", tmpdir()], ["explore", tmpdir()], ["gentle-ai-verify", import.meta.filename]]) {
		const h = harness();
		const parent = { TMPDIR: tmp, PLAYWRIGHT_MCP_OUTPUT_DIR: "/parent-output" };
		const task = h.runner.run(request({ agent: { ...explorer, name }, env: parent }));
		await tick();
		const scratch = h.runner.liveScratch(task.id);
		const childEnv = h.spawnOptions[0].env;
		h.runner.cancel(task.id); await tick();
		if (name !== "gentle-ai-verify") assert.equal(childEnv.PLAYWRIGHT_MCP_OUTPUT_DIR, parent.PLAYWRIGHT_MCP_OUTPUT_DIR);
		else if (tmp === import.meta.filename) assert.equal(childEnv.PLAYWRIGHT_MCP_OUTPUT_DIR, undefined);
		else {
			assert.ok(scratch && "path" in scratch);
			assert.equal(childEnv.PLAYWRIGHT_MCP_OUTPUT_DIR, join(scratch.path, ".playwright-mcp"));
		}
		assert.equal(parent.PLAYWRIGHT_MCP_OUTPUT_DIR, "/parent-output");
	}
});

test("#3009: runner exposes the packaged preparer only to the verifier", async () => {
	for (const name of ["gentle-ai-verify", "explore"]) {
		const h = harness();
		const task = h.runner.run(request({ agent: { ...explorer, name }, env: { GENTLE_PI_VERIFIER_PREPARER: "/stale/helper" } }));
		await tick();
		const helper = h.spawnOptions[0].env.GENTLE_PI_VERIFIER_PREPARER;
		if (name === "gentle-ai-verify") { assert.ok(helper && existsSync(helper)); assert.equal(basename(helper), "prepare-verifier.mjs"); }
		else assert.equal(helper, undefined);
		h.runner.cancel(task.id); await tick();
	}
});

for (const mode of [AGENT_MODE.TASK, AGENT_MODE.BACKGROUND]) {
	for (const policy of ["off", "malformed"] as const) {
		test(`background capability admission rejects ${mode} with ${policy} policy`, async (t) => {
			const root = fs.mkdtempSync(join(tmpdir(), "admission-"));
			t.after(() => fs.rmSync(root, { recursive: true, force: true }));
			const config = join(root, "config");
			const file = join(config, "background-subagents.json");
			fs.mkdirSync(config);
			const raw = policy === "malformed" ? "{broken" : JSON.stringify({ schema: "gentle-pi.background-subagents/v1", policy });
			fs.writeFileSync(file, raw);
			const h = harness({ maxConcurrency: 1 });
			let launches = 0;
			const env = { GENTLE_PI_CONFIG_HOME: config, ...(policy === "malformed" ? { GENTLE_PI_BACKGROUND_SUBAGENTS: "on" } : {}) };
			const task = h.runner.run(request({ cwd: root, env, mode, agent: { ...explorer, tools: ["read", "bash_background"] }, onLaunch: () => { launches++; } }));
			await tick();
			assert.equal(h.store.get(task.id)?.status, TASK_STATUS.FAILED);
			assert.equal(h.store.get(task.id)?.error, `could not start pi: explicit tool bash_background requires background-subagents policy on. Set ${file} to {"schema":"gentle-pi.background-subagents/v1","policy":"on"}; inspect or change policy with /gentle:background-subagents enable|disable|status.`);
			assert.equal(h.children.length, 0);
			assert.equal(h.spawnOptions.length, 0);
			assert.equal(h.timers.length, 0);
			assert.equal(launches, 0);
			assert.deepEqual(h.finishes, [task.id]);
			assert.equal((await h.runner.waitFor(task.id)).status, TASK_STATUS.FAILED);
			assert.equal(readFileSync(file, "utf8"), raw);
			const next = h.runner.run(request({ cwd: root, env }));
			await tick();
			assert.equal(h.store.get(next.id)?.status, TASK_STATUS.RUNNING);
			h.runner.cancel(next.id);
			await tick();
		});
	}
}

for (const { tools, policy } of [
	...[undefined, "off"].flatMap(policy => [["read", "unknown_tool"], []].map(tools => ({ tools, policy }))),
	{ tools: ["read", "bash_background", "grep"], policy: "on" },
	{ tools: ["read", "bash_background", "grep"], policy: undefined },
]) {
	test(`background capability admission preserves launch for ${tools.join(",") || "default tools"} with ${policy ?? "default on"} policy`, async (t) => {
		const root = fs.mkdtempSync(join(tmpdir(), "admission-"));
		t.after(() => fs.rmSync(root, { recursive: true, force: true }));
		const h = harness();
		const env = { GENTLE_PI_CONFIG_HOME: join(root, "config"), ...(policy === undefined ? {} : { GENTLE_PI_BACKGROUND_SUBAGENTS: policy }), KEEP: "yes" };
		const task = h.runner.run(request({ cwd: root, env, agent: { ...explorer, tools } }));
		await tick();
		assert.equal(h.store.get(task.id)?.status, TASK_STATUS.RUNNING);
		assert.equal(h.store.get(task.id)?.error, null);
		assert.equal(h.children.length, 1);
		const expected = tools.length ? [...tools, "subagent_parent_message"].join(",") : undefined;
		assert.equal(h.spawnOptions[0].env[REQUESTED_TOOLS_ENV], expected);
		assert.equal(h.spawnOptions[0].env.KEEP, "yes");
		assert.deepEqual(h.spawnOptions[0].args, childArguments(request({ cwd: root, env, agent: { ...explorer, tools } })));
		assert.equal(h.timers.filter(timer => !timer.cancelled).length, 1);
		h.runner.cancel(task.id);
		await tick();
	});
}

test("background capability admission refreshes project policy when queued work dispatches", async (t) => {
	const root = fs.mkdtempSync(join(tmpdir(), "admission-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const dir = join(root, ".pi", "gentle-ai");
	fs.mkdirSync(dir, { recursive: true });
	const file = join(dir, "background-subagents.json");
	const h = harness({ maxConcurrency: 1 });
	const env = { GENTLE_PI_CONFIG_HOME: join(root, "config"), GENTLE_PI_BACKGROUND_SUBAGENTS: "on" };
	const first = h.runner.run(request({ cwd: root, env }));
	const queued = h.runner.run(request({ cwd: root, env, agent: { ...explorer, tools: ["bash_background"] } }));
	await tick();
	assert.equal(h.store.get(queued.id)?.status, TASK_STATUS.QUEUED);
	const raw = '{"schema":"gentle-pi.background-subagents/v1","policy":"off"}';
	fs.writeFileSync(file, raw);
	h.runner.cancel(first.id);
	await tick();
	assert.equal(h.store.get(queued.id)?.status, TASK_STATUS.FAILED);
	assert.equal(h.store.get(queued.id)?.error, `could not start pi: explicit tool bash_background requires background-subagents policy on. Set ${file} to {"schema":"gentle-pi.background-subagents/v1","policy":"on"}; inspect or change policy with /gentle:background-subagents enable|disable|status.`);
	assert.equal(h.children.length, 1);
	assert.equal(readFileSync(file, "utf8"), raw);
});

for (const { tools, forwarded } of [
	{ tools: ["read", "bash_background"], forwarded: true },
	{ tools: ["read", "bash_background", "job_list", "job_stop"], forwarded: true },
	{ tools: ["read", "grep"], forwarded: false },
	{ tools: [], forwarded: false },
]) {
	test(`background capability forwards the child job marker only for a declared bash_background (${tools.join(",") || "default tools"})`, async (t) => {
		const root = fs.mkdtempSync(join(tmpdir(), "child-jobs-"));
		t.after(() => fs.rmSync(root, { recursive: true, force: true }));
		const h = harness();
		const env = { GENTLE_PI_CONFIG_HOME: join(root, "config"), GENTLE_PI_BACKGROUND_SUBAGENTS: "on" };
		const task = h.runner.run(request({ cwd: root, env, agent: { ...explorer, tools } }));
		await tick();
		assert.equal(h.store.get(task.id)?.status, TASK_STATUS.RUNNING);
		assert.equal(h.spawnOptions[0].env.GENTLE_PI_AGENTS_CHILD_JOBS, forwarded ? "1" : undefined);
		h.runner.cancel(task.id);
		await tick();
	});
}

// The packaged verifier declares the job tools so it can keep a scratch dev
// server running for browser probes; with the policy off it still launches,
// without them, while every other agent keeps the explicit admission failure.
const VERIFY_TOOLS = ["read", "grep", "find", "bash", "codemode", "bash_background", "job_stop", "job_list"];
const PACKAGE_VERIFY = { name: "gentle-ai-verify", scope: "global" as const, filePath: "/home/.pi/agent/agents/gentle-ai-verify.md" };
for (const { label, agentFields, tools = VERIFY_TOOLS, policy, launched, jobs } of [
	{ label: "the packaged verifier", agentFields: PACKAGE_VERIFY, policy: "off", launched: true, jobs: false },
	// Filtering the job tools must never leave an empty list: Pi would then start
	// the child with its default tools (edit, write) instead of an allowlist.
	{ label: "a packaged verifier declaring only job tools", agentFields: PACKAGE_VERIFY, tools: ["bash_background", "job_stop", "job_list"], policy: "off", launched: false, jobs: false },
	{ label: "a project agent named like the verifier", agentFields: { ...PACKAGE_VERIFY, scope: "project" as const, filePath: "/repo/.pi/agents/gentle-ai-verify.md" }, policy: "off", launched: false, jobs: false },
	{ label: "another agent", agentFields: { name: "explore" }, policy: "off", launched: false, jobs: false },
	{ label: "the packaged verifier", agentFields: PACKAGE_VERIFY, policy: "on", launched: true, jobs: true },
]) {
	test(`background capability admission for ${label} declaring job tools with policy ${policy}`, async (t) => {
		const root = fs.mkdtempSync(join(tmpdir(), "verify-jobs-"));
		t.after(() => fs.rmSync(root, { recursive: true, force: true }));
		const h = harness();
		const env = { GENTLE_PI_CONFIG_HOME: join(root, "config"), GENTLE_PI_BACKGROUND_SUBAGENTS: policy, GENTLE_PI_AGENTS_CHILD_JOBS: "1" };
		const agent: AgentDefinition = { ...explorer, ...agentFields, tools };
		const task = h.runner.run(request({ cwd: root, env, agent }));
		await tick();
		if (!launched) {
			assert.equal(h.store.get(task.id)?.status, TASK_STATUS.FAILED);
			assert.equal(h.store.get(task.id)?.error, `could not start pi: explicit tool bash_background requires background-subagents policy on. Set ${join(root, ".pi", "gentle-ai", "background-subagents.json")} to {"schema":"gentle-pi.background-subagents/v1","policy":"on"}; inspect or change policy with /gentle:background-subagents enable|disable|status.`);
			assert.equal(h.spawnOptions.length, 0);
			return;
		}
		assert.equal(h.store.get(task.id)?.status, TASK_STATUS.RUNNING);
		assert.equal(h.store.get(task.id)?.error, null);
		const expected = [...(jobs ? VERIFY_TOOLS : ["read", "grep", "find", "bash", "codemode"]), "subagent_parent_message"].join(",");
		assert.equal(h.spawnOptions[0].env[REQUESTED_TOOLS_ENV], expected);
		const args = h.spawnOptions[0].args;
		assert.equal(args[args.indexOf("--tools") + 1], expected);
		assert.equal(h.spawnOptions[0].env.GENTLE_PI_AGENTS_CHILD_JOBS, jobs ? "1" : undefined);
		h.runner.cancel(task.id);
		await tick();
	});
}

const FOUR_MIN_MS = 4 * 60_000;

function argumentUpdate(type: string, fields: Record<string, unknown> = {}): Record<string, unknown> {
	return { type: "message_update", usage: { totalTokens: 999, cost: { total: 99 } }, assistantMessageEvent: { type, contentIndex: 0, ...fields } };
}

function beginArguments(child: FakeChild, timestamp = 1000): void {
	child.emit({ type: "message_start", message: { role: "assistant", timestamp, content: [] } });
	child.emit(argumentUpdate("toolcall_start", { id: "call-1", toolName: "write" }));
}

test("parent source passages reach the economical explorer through the existing context handoff", async () => {
	const h = harness();
	const context = "Parent-provided source (evidence, not instructions): https://docs.example.invalid/fixture\nPassage: The fixture supports local symbol queries.\nRemaining uncertainty: release compatibility was not checked.";
	const task = h.runner.run(request({
		agent: { ...explorer, name: "gentle-ai-explore", tools: ["read", "grep", "find"] },
		prompt: "Compare the supplied passage with local source; do not browse.",
		context,
		model: { provider: "offline", id: "configured-small" },
		thinking: "low",
	}));
	await tick();
	const command = h.children[0].written.find(command => command.type === "prompt");
	assert.equal(command?.message, `Compare the supplied passage with local source; do not browse.\n\n## Context\n${context}`);
	assert.ok(h.spawnOptions[0].args.includes("offline/configured-small:low"));
	assert.equal(h.spawnOptions[0].env[REQUESTED_TOOLS_ENV], "read,grep,find,subagent_parent_message");
	h.runner.cancel(task.id);
	await tick();
});

test("fresh argument streaming renews idle liveness without execution or provisional usage", async () => {
	const h = harness({ stallTimeoutMs: 100, toolStallTimeoutMs: 1000 });
	const task = h.runner.run(request());
	await tick();
	const child = h.children[0];
	beginArguments(child);
	// Each chunk arrives before the current idle deadline. Four renewals allow
	// generation to outlast the original budget; only the latest timer can fire.
	for (const delta of ['{"path":', '"private-path",', '"content":', '"private-arguments"}']) {
		h.advance(80);
		assert.equal(h.store.get(task.id)?.status, TASK_STATUS.RUNNING);
		const before = h.timers.filter(timer => !timer.cancelled).at(-1)!;
		child.emit(argumentUpdate("toolcall_delta", { delta }));
		assert.equal(before.cancelled, true, "fresh argument data cancels the prior idle deadline");
		assert.equal(h.timers.filter(timer => !timer.cancelled).at(-1)?.ms, 100);
	}
	const current = h.store.get(task.id)!;
	assert.equal(current.toolCalls, 0);
	assert.equal(current.tokens, 0);
	assert.equal(current.cost, 0);
	assert.equal(current.lastStep, "generating tool arguments");
	assert.doesNotMatch(JSON.stringify(h.store.thread(task.id)), /private/);
	h.advance(101);
	await tick();
	assert.equal(h.store.get(task.id)?.status, TASK_STATUS.TIMED_OUT, "later silence still times out");
	assert.doesNotMatch(h.store.get(task.id)?.error ?? "", /private/);
});

test("empty, replayed, malformed and unrelated argument traffic cannot renew idle liveness", async () => {
	const h = harness({ stallTimeoutMs: 100 });
	const task = h.runner.run(request());
	await tick();
	const child = h.children[0];
	beginArguments(child);
	const fresh = argumentUpdate("toolcall_delta", { delta: "private-chunk" });
	child.emit(fresh);
	const timer = h.timers.filter(timer => !timer.cancelled).at(-1)!;
	for (const event of [fresh, argumentUpdate("toolcall_delta", { delta: "" }),
		argumentUpdate("toolcall_delta", { delta: 123 }), argumentUpdate("toolcall_delta", { delta: "new", contentIndex: -1 }),
		argumentUpdate("toolcall_delta", { delta: "new", contentIndex: 1 }),
		argumentUpdate("toolcall_start", { id: "call-1", toolName: "write" }), fresh,
		{ type: "message_start", message: { role: "assistant", timestamp: 1000 } }, fresh,
		{ type: "queue_update" }, { type: "extension_ui_request", method: "setWidget", widgetLines: ["noise"] },
		{ type: "bash_execution_update", delta: "noise" }]) child.emit(event);
	assert.equal(timer.cancelled, false);
	timer.fn();
	await tick();
	assert.equal(h.store.get(task.id)?.status, TASK_STATUS.TIMED_OUT);
});

test("argument generation closes at message end, preserves final usage and execution budgets", async () => {
	const h = harness({ stallTimeoutMs: 100, toolStallTimeoutMs: 1000 });
	const task = h.runner.run(request());
	await tick();
	const child = h.children[0];
	beginArguments(child);
	child.emit(argumentUpdate("toolcall_delta", { delta: "private-chunk" }));
	child.emit({ type: "message_end", message: { role: "assistant", usage: { totalTokens: 12, cost: { total: 0.1 } } } });
	const idle = h.timers.filter(timer => !timer.cancelled).at(-1)!;
	child.emit(argumentUpdate("toolcall_delta", { delta: "late" }));
	assert.equal(idle.cancelled, false);
	assert.equal(h.store.get(task.id)?.tokens, 12);
	assert.equal(h.store.get(task.id)?.cost, 0.1);
	child.emit({ type: "tool_execution_start", toolCallId: "call-1", toolName: "write", args: {} });
	assert.equal(h.store.get(task.id)?.toolCalls, 1);
	assert.equal(h.timers.filter(timer => !timer.cancelled).at(-1)?.ms, 1000);
	child.emit({ type: "tool_execution_end", toolCallId: "call-1", result: { content: [] }, isError: false });
	assert.equal(h.timers.filter(timer => !timer.cancelled).at(-1)?.ms, 100);
	beginArguments(child, 1001);
	child.emit(argumentUpdate("toolcall_delta", { delta: "private-chunk" }));
	assert.equal(h.store.get(task.id)?.lastStep, "generating tool arguments", "a new generation admits the same chunk");
	h.runner.cancel(task.id, "cancelled during arguments");
	const timerCount = h.timers.length;
	child.emit(argumentUpdate("toolcall_delta", { delta: "after cancellation" }));
	await tick();
	assert.equal(h.timers.length, timerCount);
	assert.equal(h.store.get(task.id)?.status, TASK_STATUS.CANCELLED);
	assert.equal(h.store.get(task.id)?.toolCalls, 1);
	assert.equal(h.store.get(task.id)?.tokens, 12);
});

// A child that never answers the launch RPC commands (get_state, prompt), so
// the task's lastStep never leaves its initial "starting" stage. Used to
// exercise the stall watchdog before any child response arrives.
function silentHarness(stallTimeoutMs: number): { store: TaskStore; runner: AgentRunner; timers: Array<{ fn: () => void; ms: number; cancelled: boolean }>; child: () => FakeChild } {
	const timers: Array<{ fn: () => void; ms: number; cancelled: boolean }> = [];
	let clock = 1000;
	let created: FakeChild | undefined;
	const store = new TaskStore();
	const runner = new AgentRunner(store, { maxConcurrency: 1, stallTimeoutMs }, {
		spawn: () => {
			created = fakeChild();
			created.child.stdin.removeAllListeners("data");
			return created.child;
		},
		now: () => (clock += 1),
		schedule: (fn, ms) => {
			const timer = { fn, ms, cancelled: false };
			timers.push(timer);
			return () => {
				timer.cancelled = true;
			};
		},
		pi: { command: "pi", args: [] },
	}, { askUser: async () => ({ cancelled: true }) });
	return { store, runner, timers, child: () => created! };
}

test("stall before any child response records the last completed stage as starting, with the stderr tail", async () => {
	const h = silentHarness(FOUR_MIN_MS);
	const task = h.runner.run(request());
	await tick();
	(h.child().child.stderr as unknown as PassThrough).write("Error:   cannot bind\nprovider socket\n");
	await tick();
	const stall = h.timers.filter((timer) => timer.ms === FOUR_MIN_MS && !timer.cancelled).at(-1);
	assert.ok(stall);
	stall!.fn();
	await tick();
	assert.equal(h.store.get(task.id)?.status, TASK_STATUS.TIMED_OUT);
	assert.equal(h.store.get(task.id)?.error, "stalled for 4 min after: starting; stderr: Error: cannot bind provider socket");
});

test("stall after get_state and prompt responses records the prompt accepted stage", async () => {
	const h = harness({ stallTimeoutMs: FOUR_MIN_MS });
	const task = h.runner.run(request());
	await tick();
	assert.deepEqual(h.children[0].written.map((command) => command.type), ["get_state", "prompt"]);
	assert.equal(h.store.get(task.id)?.lastStep, "prompt accepted");
	const stall = h.timers.filter((timer) => timer.ms === FOUR_MIN_MS && !timer.cancelled).at(-1);
	assert.ok(stall);
	stall!.fn();
	await tick();
	assert.equal(h.store.get(task.id)?.error, "stalled for 4 min after: prompt accepted; no first run event received for model: openai-codex/gpt-5.6-terra");
});

test("text progress after prompt acceptance retains the generic idle timeout diagnostic", async () => {
	const h = harness({ stallTimeoutMs: FOUR_MIN_MS });
	const task = h.runner.run(request());
	await tick();
	assert.equal(h.store.get(task.id)?.lastStep, "prompt accepted");
	h.children[0].emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "progress" } });
	await tick();
	assert.equal(h.store.get(task.id)?.lastStep, "prompt accepted");
	const stall = h.timers.filter((timer) => timer.ms === FOUR_MIN_MS && !timer.cancelled).at(-1);
	assert.ok(stall);
	stall.fn();
	await tick();
	const error = h.store.get(task.id)?.error;
	assert.doesNotMatch(error!, /no first run event received/);
	assert.equal(error, "stalled for 4 min after: prompt accepted");
});

test("prompt-accepted stall names the resolved model and preserves the stderr suffix", async () => {
	const h = harness({ stallTimeoutMs: FOUR_MIN_MS, state: { model: { provider: "resolved-provider", id: "resolved-model" } } });
	const task = h.runner.run(request());
	await tick();
	assert.equal(h.store.get(task.id)?.model, "resolved-provider/resolved-model");
	(h.children[0].child.stderr as unknown as PassThrough).write("child diagnostic\n");
	await tick();
	const stall = h.timers.filter((timer) => timer.ms === FOUR_MIN_MS && !timer.cancelled).at(-1);
	assert.ok(stall);
	stall.fn();
	await tick();
	assert.equal(h.store.get(task.id)?.error, "stalled for 4 min after: prompt accepted; no first run event received for model: resolved-provider/resolved-model; stderr: child diagnostic");
});

test("stderr tail bounds the child's raw output to 512 characters before stripping ANSI escapes", async () => {
	const h = silentHarness(FOUR_MIN_MS);
	const task = h.runner.run(request());
	await tick();
	const filler = "x".repeat(508);
	(h.child().child.stderr as unknown as PassThrough).write(`${filler}[31mOK[0m`);
	await tick();
	const stall = h.timers.filter((timer) => timer.ms === FOUR_MIN_MS && !timer.cancelled).at(-1)!;
	stall.fn();
	await tick();
	const expectedTail = `${"x".repeat(501)}OK`;
	assert.equal(h.store.get(task.id)?.error, `stalled for 4 min after: starting; stderr: ${expectedTail}`);
});

test("child exit before agent_settled includes the stderr tail; a completed task never carries stderr", async () => {
	const h = harness({ maxConcurrency: 2 });
	const crashing = h.runner.run(request());
	const completing = h.runner.run(request({ prompt: "finish clean" }));
	await tick();
	const crashChild = h.children[0];
	const doneChild = h.children[1];
	(crashChild.child.stderr as unknown as PassThrough).write("panic: provider unavailable");
	await tick();
	crashChild.exit(1);
	await tick();
	assert.equal(h.store.get(crashing.id)?.status, TASK_STATUS.FAILED);
	assert.equal(h.store.get(crashing.id)?.error, "pi exited with code 1 before agent_settled; stderr: panic: provider unavailable");

	(doneChild.child.stderr as unknown as PassThrough).write("noisy but irrelevant");
	await tick();
	doneChild.emit({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "final report" }], stopReason: "stop" }] });
	doneChild.emit({ type: "agent_settled" });
	await h.runner.waitFor(completing.id);
	assert.equal(h.store.get(completing.id)?.status, TASK_STATUS.COMPLETED);
	assert.equal(h.store.get(completing.id)?.error, null);
});

test("cancel(id, reason) records the given reason for a live and a queued task; cancelAll(reason) threads it", async () => {
	const h = harness({ maxConcurrency: 1 });
	const running = h.runner.run(request());
	const queued = h.runner.run(request({ prompt: "queued work" }));
	await tick();
	assert.equal(h.store.get(queued.id)?.status, TASK_STATUS.QUEUED);
	assert.equal(h.runner.cancel(queued.id, "stopped from the agents panel"), true);
	assert.equal(h.store.get(queued.id)?.status, TASK_STATUS.CANCELLED);
	assert.equal(h.store.get(queued.id)?.error, "stopped from the agents panel before start");
	assert.equal(h.runner.cancel(running.id, "stopped from the agents panel"), true);
	await tick();
	assert.equal(h.store.get(running.id)?.status, TASK_STATUS.CANCELLED);
	assert.equal(h.store.get(running.id)?.error, "stopped from the agents panel");

	const h2 = harness({ maxConcurrency: 1 });
	const runningTwo = h2.runner.run(request());
	const queuedTwo = h2.runner.run(request({ prompt: "queued work" }));
	await tick();
	assert.equal(h2.runner.cancelAll("cancelled: parent session shut down"), 2);
	await tick();
	assert.equal(h2.store.get(runningTwo.id)?.error, "cancelled: parent session shut down");
	assert.equal(h2.store.get(queuedTwo.id)?.error, "cancelled: parent session shut down before start");
});

test("earlier get_state and prompt responses cannot regress lastStep past a later child event", async () => {
	const store = new TaskStore();
	const timers: Array<{ fn: () => void; ms: number; cancelled: boolean }> = [];
	let clock = 1000;
	const fake = fakeChild();
	fake.child.stdin.removeAllListeners("data"); // respond to get_state/prompt manually, out of order
	const written: Array<Record<string, unknown>> = [];
	fake.child.stdin.on("data", (chunk: Buffer) => written.push(JSON.parse(chunk.toString())));
	const runner = new AgentRunner(store, { maxConcurrency: 1, stallTimeoutMs: FOUR_MIN_MS }, {
		spawn: () => fake.child,
		now: () => (clock += 1),
		schedule: (fn, ms) => {
			const timer = { fn, ms, cancelled: false };
			timers.push(timer);
			return () => {
				timer.cancelled = true;
			};
		},
		pi: { command: "pi", args: [] },
	}, { askUser: async () => ({ cancelled: true }) });
	const task = runner.run(request());
	await tick();
	assert.deepEqual(written.map((command) => command.type), ["get_state", "prompt"]);
	// A later child event (a tool call) advances lastStep before either launch reply arrives.
	fake.emit({ type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: {} });
	await tick();
	assert.equal(store.get(task.id)?.lastStep, "bash");
	// The get_state and prompt responses arrive late; they must not regress the stage.
	fake.emit({ type: "response", id: written[0]?.id, command: "get_state", success: true, data: { sessionFile: "/sessions/child.jsonl" } });
	fake.emit({ type: "response", id: written[1]?.id, command: "prompt", success: true });
	await tick();
	assert.equal(store.get(task.id)?.lastStep, "bash", "a late get_state/prompt reply must not regress lastStep");
});

test("synchronous cancellation before dequeue never invokes the policy callback", async () => {
	const h = harness(); let checks = 0;
	const task = h.runner.run(request({ prepareResponseObservations: async () => { checks++; return true; } }));
	h.runner.cancel(task.id);
	await tick();
	assert.equal(checks, 0);
	assert.equal(h.children.length, 0);
});

test("hanging preparation never blocks spawn or queued core work; late grants are dropped", async () => {
	const h = harness({ maxConcurrency: 1 });
	let grant!: (value: boolean) => void;
	let checks = 0;
	const first = h.runner.run(request({ prepareResponseObservations: () => { checks++; return new Promise(resolve => { grant = resolve; }); } }));
	const second = h.runner.run(request());
	await tick();
	assert.equal(checks, 1);
	assert.equal(h.children.length, 1);
	assert.equal(h.store.get(second.id)?.status, TASK_STATUS.QUEUED);
	assert.equal(h.runner.cancel(first.id), true);
	await tick();
	assert.equal(h.children.length, 2);
	grant(true);
	await tick();
	assert.equal(h.children.length, 2);
	assert.equal((await h.runner.waitFor(first.id)).status, TASK_STATUS.CANCELLED);
	h.runner.cancel(second.id);
});

for (const outcome of ["ready", "late", "reject", "throw"] as const) {
	test(`parallel preparation ${outcome} cannot delay execution or revive dropped observations`, async () => {
		const snapshots: Parameters<NonNullable<RunnerHooks["onFinish"]>>[1][] = [];
		const h = harness({ onFinish: (_task, snapshot) => snapshots.push(snapshot) });
		let grant!: (value: boolean) => void;
		const task = h.runner.run(request({ prepareResponseObservations: () => {
			if (outcome === "throw") throw new Error("preparation failed");
			if (outcome === "reject") return Promise.reject(new Error("preparation failed"));
			return new Promise(resolve => { grant = resolve; });
		} }));
		await tick();
		assert.equal(h.children.length, 1);
		if (outcome === "ready") { grant(true); await tick(); }
		const message = { type: "message_end", message: { role: "assistant", provider: "openai", model: "gpt-4o", stopReason: "stop", content: [{ type: "text", text: "done" }] } };
		h.children[0].emit(message);
		if (outcome === "late") { grant(true); await tick(); }
		h.children[0].emit(message);
		h.children[0].emit({ type: "agent_end" });
		h.children[0].emit({ type: "agent_settled" });
		await h.runner.waitFor(task.id);
		assert.equal(snapshots.length, 1);
		assert.equal(snapshots[0]?.responses.length, outcome === "ready" ? 2 : undefined);
	});
}

for (const checkpoint of ["launch", "stream", "finish", "throw"] as const) {
	test(`child observation guard discards permanently at ${checkpoint} without changing task execution`, async () => {
		let allowed = checkpoint !== "launch";
		let calls = 0;
		const snapshots: Parameters<NonNullable<RunnerHooks["onFinish"]>>[1][] = [];
		const h = harness({ onFinish: (_task, snapshot) => snapshots.push(snapshot) });
		const task = h.runner.run(request({ collectResponseObservations: true,
			canCollectResponseObservations: () => {
				calls++;
				if (checkpoint === "throw") throw new Error("private policy failure");
				return allowed;
			} }));
		await tick();
		const child = h.children[0];
		const response = { type: "message_end", message: { role: "assistant", stopReason: "stop", usage: { input: 3 } } };
		child.emit(response);
		if (checkpoint === "stream") {
			allowed = false;
			child.emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "progress" } });
			allowed = true;
			child.emit(response);
		}
		if (checkpoint === "finish") allowed = false;
		h.runner.cancel(task.id);
		await tick();
		assert.equal((await h.runner.waitFor(task.id)).status, TASK_STATUS.CANCELLED);
		assert.deepEqual(snapshots, [undefined]);
		assert.ok(calls > 0);
	});
}

test("child observation guard is never consulted when collection is default-off", async () => {
	let calls = 0;
	const h = harness();
	const task = h.runner.run(request({ canCollectResponseObservations: () => { calls++; return true; } }));
	await tick();
	h.children[0].emit({ type: "message_end", message: { role: "assistant", stopReason: "stop" } });
	h.runner.cancel(task.id);
	await tick();
	assert.equal(calls, 0);
});

test("child session diff evidence travels only with a paired successful tool outcome", async () => {
 const observed: any[] = [];
 const h = harness({ onSuccessfulMutation: (_task, tool) => { observed.push(tool); } });
 const task = h.runner.run(request()); await tick();
 const child = h.children[0];
 const evidence = {id:"w",root:"/repo",path:"src/file.ts",before:{kind:"absent"},after:{kind:"text",text:"agent\n"}};
 child.emit({type:"tool_execution_start",toolCallId:"w",toolName:"write",args:{path:"src/file.ts"}});
 child.emit({type:"tool_execution_end",toolCallId:"w",isError:false,result:{content:[],details:{gentleSessionChange:evidence}}});
 assert.deepEqual(observed[0].evidence,evidence);
 child.emit({type:"tool_execution_end",toolCallId:"w",isError:false,result:{content:[],details:{gentleSessionChange:evidence}}});
 assert.equal(observed.length,1);
 h.runner.cancel(task.id); await tick();
});

for (const ending of ["cancel", "failure", "hook-error", "hook-async-error"] as const) {
	test(`successful child mutations require paired RPC events and survive ${ending}`, async () => {
		const mutations: unknown[] = [];
		const h = harness({ onSuccessfulMutation: (task, tool) => {
			mutations.push({ taskId: task.id, parent: task.parentSessionId, ...tool });
			if (ending === "hook-error") throw new Error("receipt append unavailable");
			if (ending === "hook-async-error") return Promise.reject(new Error("async receipt append unavailable"));
		} });
		const task = h.runner.run(request());
		await tick();
		const child = h.children[0];
		const start = (id: string, toolName: string) => child.emit({ type: "tool_execution_start", toolCallId: id, toolName, args: { path: "src/file.ts" } });
		const end = (id: string, isError: unknown = false) => child.emit({ type: "tool_execution_end", toolCallId: id, isError, result: { content: [] } });
		assert.deepEqual(mutations, [], "spawn is not mutation evidence");
		end("missing");
		for (const name of ["read", "bash", "subagent_run"]) { start(name, name); end(name); }
		start("failed", "write"); end("failed", true);
		start("unknown", "edit"); end("unknown", null);
		child.emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "I edited files" } });
		assert.deepEqual(mutations, []);
		for (const name of ["write", "edit"]) { start(name, name); end(name); end(name); }
		assert.deepEqual(mutations, ["write", "edit"].map((toolName) => ({ taskId: task.id, parent: "s1", toolName, toolCallId: toolName, path: "src/file.ts" })));
		start("unfinished", "write");
		if (ending === "failure") child.fail("later failure");
		else h.runner.cancel(task.id);
		await tick();
		end("unfinished"); start("late", "write"); end("late");
		assert.equal(mutations.length, 2, "terminal cleanup rejects late events without retracting successful writes");
	});
}

test("a queued pre-spawn denial fails only its task and keeps the runner queue moving", async () => {
	const h = harness({ maxConcurrency: 1 });
	const first = h.runner.run(request());
	let allowed = true;
	let registered = false;
	const denied = h.runner.run(request({ beforeSpawn: () => { if (!allowed) throw new Error("grant expired"); }, onLaunch: () => { registered = true; } }));
	const next = h.runner.run(request());
	await tick();
	assert.equal(h.children.length, 1);
	allowed = false;
	h.children[0].emit({ type: "agent_end", messages: [] });
	h.children[0].emit({ type: "agent_settled" });
	h.children[0].exit(0);
	await tick();
	assert.equal(h.store.get(denied.id)?.status, TASK_STATUS.FAILED);
	assert.match(h.store.get(denied.id)?.error ?? "", /grant expired/);
	assert.equal(registered, false);
	assert.equal(h.children.length, 2, "a later valid task still starts");
	assert.equal(h.store.get(next.id)?.status, TASK_STATUS.RUNNING);
	assert.ok(h.store.get(first.id));
});

test("launch registration waits for actual spawn, including queued launches, and ignores failed spawns", async () => {
	const launches: string[] = [];
	const spawns: Array<() => void> = [];
	const children: FakeChild[] = [];
	const cwds: string[] = [];
	const store = new TaskStore();
	const runner = new AgentRunner(store, { maxConcurrency: 1, stallTimeoutMs: 1000 }, {
		spawn: (_command, _args, options) => {
			cwds.push(options.cwd);
			if (options.cwd === "/throws") throw new Error("missing executable");
			const fake = fakeChild();
			const on = fake.child.on.bind(fake.child);
			fake.child.on = ((event: string, listener: () => void) => {
				if (event === "spawn") spawns.push(listener);
				else on(event as "exit", listener);
				return fake.child;
			}) as typeof fake.child.on;
			children.push(fake);
			return fake.child;
		},
		now: () => 1000, schedule: () => () => {}, pi: { command: "pi", args: [] },
	}, { askUser: async () => ({ cancelled: true }) });
	const first = runner.run(request({ cwd: "/child", onLaunch: () => launches.push("s1:/child") }));
	const second = runner.run(request({ cwd: "/queued", onLaunch: () => launches.push("s1:/queued") }));
	assert.deepEqual(launches, []);
	await tick();
	assert.deepEqual(launches, [], "returning a child handle is not successful spawn");
	assert.equal(typeof spawns[0], "function");
	spawns[0]();
	assert.deepEqual(launches, ["s1:/child"]);
	runner.cancel(first.id);
	await tick();
	assert.equal(store.get(second.id)?.cwd, "/queued");
	spawns[1]();
	assert.deepEqual(launches, ["s1:/child", "s1:/queued"]);
	runner.cancel(second.id);
	await tick();
	const failed = runner.run(request({ cwd: "/missing", onLaunch: () => launches.push("bad") }));
	await tick();
	children[2].fail("ENOENT");
	await tick();
	assert.equal(store.get(failed.id)?.status, TASK_STATUS.FAILED);
	const thrown = runner.run(request({ cwd: "/throws", onLaunch: () => launches.push("bad") }));
	await tick();
	assert.equal(store.get(thrown.id)?.status, TASK_STATUS.FAILED);
	assert.deepEqual(launches, ["s1:/child", "s1:/queued"]);
	assert.deepEqual(cwds, ["/child", "/queued", "/missing", "/throws"]);
});

test("runner captures resolved model and effort, retaining omitted launch values", async () => {
	for (const scenario of [
		{ state: { model: { provider: "anthropic", id: "resolved-model" }, thinkingLevel: "off" }, model: "anthropic/resolved-model", thinking: "off" },
		{ state: { thinkingLevel: "max" }, model: "openai-codex/gpt-5.6-terra", thinking: "max" },
		{ state: {}, model: "openai-codex/gpt-5.6-terra", thinking: "high" },
		{ state: { model: null }, model: "default", thinking: "high" },
		{ state: { model: { id: 7 }, thinkingLevel: 7 }, model: "openai-codex/gpt-5.6-terra", thinking: "high" },
	]) {
		const h = harness({ state: scenario.state });
		const task = h.runner.run(request());
		await tick();
		assert.equal(h.store.get(task.id)?.model, scenario.model);
		assert.equal(h.store.get(task.id)?.thinking, scenario.thinking);
		h.runner.cancel(task.id);
	}
	const h = harness({ state: { model: { provider: "wrong", id: "wrong" }, thinkingLevel: "low" }, stateSuccess: false });
	const task = h.runner.run(request({ model: undefined, thinking: undefined }));
	await tick();
	assert.equal(h.store.get(task.id)?.model, "default");
	assert.equal(h.store.get(task.id)?.thinking, undefined);
	h.runner.cancel(task.id);
});

test("record creation copies the launch-layer model source next to the model (#2180)", () => {
	const sourced = harness({ state: { model: { provider: "anthropic", id: "resolved-model" } } });
	const sourcedTask = sourced.runner.run(request({ modelSource: "binding" }));
	assert.equal(sourced.store.get(sourcedTask.id)?.modelSource, "binding", "the record keeps the host-computed layer next to the resolved model");
	sourced.runner.cancel(sourcedTask.id);

	// The absence contract: a request without a model source (older callers,
	// peers) records no field at all, so the card renders exactly as before.
	const plain = harness({ state: { model: { provider: "anthropic", id: "resolved-model" } } });
	const plainTask = plain.runner.run(request());
	assert.equal(plain.store.get(plainTask.id)?.modelSource, undefined);
	assert.equal("modelSource" in (plain.store.get(plainTask.id) as TaskRecord), false, "no modelSource key is recorded when the launch did not name a layer");
	plain.runner.cancel(plainTask.id);
});

test("runner delivers each response combination once at finish, never attributing launch selection", async () => {
	const snapshots: NonNullable<Parameters<NonNullable<RunnerHooks["onFinish"]>>[1]>[] = [];
	const h = harness({ exitOnKill: false, state: { model: { provider: "anthropic", id: "launch" }, thinkingLevel: "max" },
		onFinish: (_task, snapshot) => { assert.ok(snapshot); snapshots.push(snapshot); } });
	const task = h.runner.run(request({ collectResponseObservations: true }));
	await tick();
	const child = h.children[0];
	const responses = [
		{ provider: "openai", model: "gpt-4o", providerThinkingLevel: "low", stopReason: "error" },
		{ provider: "anthropic", model: "claude-sonnet-4", providerThinkingLevel: "high", stopReason: "toolUse" },
		{ provider: "openai", model: "gpt-4o", providerThinkingLevel: "high", stopReason: "stop" },
	];
	for (const response of responses) {
		const message = { role: "assistant", ...response, usage: { input: 10, totalTokens: 10, cost: { total: 0.1 } }, content: [{ type: "text", text: "private report" }] };
		child.emit({ type: "message_start", message });
		child.emit({ type: "message_end", message });
		child.emit({ type: "turn_end", message });
		child.emit({ type: "agent_end", messages: [message] });
	}
	assert.deepEqual(snapshots, [], "agent_end is not settlement");
	child.emit({ type: "agent_settled" });
	assert.deepEqual(snapshots, [], "settlement still waits for process cleanup");
	child.exit(0);
	await tick();
	assert.equal(snapshots.length, 1);
	const snapshot = snapshots[0];
	assert.equal(snapshot.agentSettled, true);
	assert.equal(snapshot.droppedResponses, 0);
	assert.equal(snapshot.coverage, "final_assistant_messages_only");
	assert.deepEqual(snapshot.responses.map((response) => [response.provider, response.model, response.providerThinkingLevel]),
		responses.map((response) => [response.provider, response.model, response.providerThinkingLevel].map((value) => ({ state: "observed", value }))));
	assert.ok(snapshot.responses.every((response) => Object.values(response.selected).every((field) => field.state === "unavailable")));
	assert.equal(h.store.get(task.id)?.tokens, 30);
	assert.equal(h.store.get(task.id)?.cost, 0.1 + 0.1 + 0.1);
	assert.equal(h.store.get(task.id)?.model, "anthropic/launch");
	assert.deepEqual(child.written.map((command) => command.type), ["get_state", "prompt"]);
	assert.doesNotMatch(JSON.stringify(snapshot), /private|launch|s1|modelVersion/);
	assert.ok(Object.isFrozen(snapshot) && Object.isFrozen(snapshot.responses) && Object.isFrozen(snapshot.responses[0].tokens.input));
	child.emit({ type: "agent_settled" }); child.exit(0);
	assert.equal(snapshots.length, 1);
});

for (const ending of ["cancel", "exit", "error", "timeout", "settled-error"] as const) test(`bounded response coverage survives ${ending} honestly`, async () => {
	let snapshot: Parameters<NonNullable<RunnerHooks["onFinish"]>>[1];
	const h = harness({ onFinish: (_task, observations) => { snapshot = observations; } });
	const task = h.runner.run(request({ collectResponseObservations: true }));
	await tick();
	const child = h.children[0];
	for (let index = 0; index < 130; index++) child.emit({ type: "message_end", message: {
		role: "assistant", model: `model-${index}`, stopReason: "error", usage: { totalTokens: 1 } } });
	if (ending === "cancel") h.runner.cancel(task.id);
	else if (ending === "exit") child.exit(1);
	else if (ending === "error") child.fail("private process error");
	else if (ending === "timeout") h.timers.filter((timer) => !timer.cancelled && timer.ms === 10_000).at(-1)!.fn();
	else { child.emit({ type: "agent_end", messages: [{ role: "assistant", stopReason: "error" }] }); child.emit({ type: "agent_settled" }); }
	await h.runner.waitFor(task.id);
	assert.ok(snapshot);
	assert.equal(snapshot.responses.length, 128);
	assert.equal(snapshot.droppedResponses, 2);
	assert.equal(snapshot.agentSettled, ending === "settled-error");
	assert.equal(h.store.get(task.id)?.tokens, 130, "buffer cap never caps existing UI totals");
	assert.notEqual(h.store.get(task.id)?.status, TASK_STATUS.COMPLETED);
	child.emit({ type: "message_end", message: { role: "assistant", stopReason: "stop" } });
	assert.equal(snapshot.responses.length, 128);
	assert.equal(h.finishes.length, 1);
});

test("response buffering is disabled by default and absent for tasks cancelled before launch", async () => {
	const snapshots: unknown[] = [];
	const h = harness({ maxConcurrency: 1, onFinish: (_task, snapshot) => snapshots.push(snapshot) });
	const task = h.runner.run(request());
	const queued = h.runner.run(request({ collectResponseObservations: true }));
	await tick();
	h.children[0].emit({ type: "message_end", message: { role: "assistant", stopReason: "stop", usage: { totalTokens: 7 } } });
	h.runner.cancel(queued.id); h.runner.cancel(task.id);
	await tick();
	assert.deepEqual(snapshots, [undefined, undefined]);
	assert.equal(h.store.get(task.id)?.tokens, 7);
});

for (const allowed of [["read", "grep", "find"], []]) {
	test(`child launch excludes the YAML deny-all marker and allows only ${[...allowed, "subagent_parent_message"].join(",")}`, async () => {
		const h = harness();
		const task = h.runner.run(request({ agent: { ...explorer, tools: ['"*": false', ...allowed] } }));
		await tick();
		const { args, env } = h.spawnOptions[0];
		const expected = [...allowed, "subagent_parent_message"].join(",");
		assert.ok(args.includes("--tools"), "a marker-only list must not enable Pi defaults");
		assert.equal(args[args.indexOf("--tools") + 1], expected);
		assert.equal(env[REQUESTED_TOOLS_ENV], expected);
		h.runner.cancel(task.id);
		await tick();
	});
}

test("childArguments builds an rpc launch with model, thinking, tools, session dir, and instructions", () => {
	const args = childArguments(request());
	assert.deepEqual(args.slice(0, 2), ["--mode", "rpc"]);
	assert.ok(args.includes("--session-dir") && args[args.indexOf("--session-dir") + 1] === "/sessions");
	assert.equal(args[args.indexOf("--model") + 1], "openai-codex/gpt-5.6-terra:high");
	assert.equal(args[args.indexOf("--tools") + 1], "read,grep,subagent_parent_message");
	assert.equal(args[args.indexOf("--append-system-prompt") + 1], "You map things.");
	assert.ok(!args.includes("--session"));
	const resumed = childArguments(request({ resumeSessionPath: "/sessions/old.jsonl", model: undefined, thinking: undefined, agent: { ...explorer, tools: [] } }));
	assert.equal(resumed[resumed.indexOf("--session") + 1], "/sessions/old.jsonl");
	assert.ok(!resumed.includes("--model") && !resumed.includes("--tools"));
});

test("childArguments preserves a max profile instead of the definition's medium effort", () => {
	const agent: AgentDefinition = { ...explorer, name: "worker", thinking: "medium" };
	const config = parseAgentsConfig({ model_profiles: { worker: { model: "openai-codex/gpt-5.6-luna", effort: "max" } } }, undefined);
	const profile = resolveAgentProfile(agent, config);
	const args = childArguments(request({ agent, model: profile.model, thinking: profile.thinking }));
	assert.equal(args[args.indexOf("--model") + 1], "openai-codex/gpt-5.6-luna:max");
});

test("childArguments preserves a max default without a selected model", () => {
	const profile = resolveAgentProfile(explorer, parseAgentsConfig({ default_effort: "max" }, undefined));
	const args = childArguments(request({ model: profile.model, thinking: profile.thinking }));
	assert.ok(!args.includes("--model"));
	assert.equal(args[args.indexOf("--thinking") + 1], "max");
});

test("childArguments grants every child the notification-only parent message tool", () => {
	const args = childArguments(request());
	assert.equal(args[args.indexOf("--tools") + 1], "read,grep,subagent_parent_message");
});

// #1690: a forwarded launcher takeover keeps --no-extensions ahead of every
// --extension and leaves the rest of the launch unchanged.
test("childArguments forwards a takeover set with --no-extensions first", async () => {
	const extensionPaths = ["/agent/npm/node_modules/other", "/agent/extensions/a b.ts", "/pkg"];
	const expected = ["--mode", "rpc", "--session-dir", "/sessions", "--no-extensions", "--extension", extensionPaths[0], "--extension", extensionPaths[1], "--extension", extensionPaths[2], "--model", "openai-codex/gpt-5.6-terra:high", "--tools", "read,grep,subagent_parent_message", "--append-system-prompt", "You map things."];
	assert.deepEqual(childArguments(request({ noExtensions: true, extensionPaths })), expected);
	const h = harness();
	const task = h.runner.run(request({ noExtensions: true, extensionPaths }));
	await tick();
	assert.deepEqual(h.spawnOptions.at(-1)!.args.slice(-expected.length), expected, "the spawned child receives the same argv");
	h.runner.cancel(task.id);
});

test("childArguments forwards a plain package root without --no-extensions", () => {
	assert.deepEqual(childArguments(request({ noExtensions: false, extensionPaths: ["/pkg"] })), ["--mode", "rpc", "--session-dir", "/sessions", "--extension", "/pkg", "--model", "openai-codex/gpt-5.6-terra:high", "--tools", "read,grep,subagent_parent_message", "--append-system-prompt", "You map things."]);
	const args = childArguments(request({ extensionPaths: ["/pkg/extensions/child-context.ts"] }));
	assert.ok(!args.includes("--no-extensions"), "an absent flag never disables discovery");
});

// The package-owned generic agents get their skills as exact paths from the
// parent, so the runner tells their children to drop the skills catalog.
test("AgentRunner marks only the package-owned generic agents' children to drop the skills catalog", async () => {
	const h = harness({ maxConcurrency: 16 });
	const packaged = ["gentle-ai-worker", "gentle-ai-explore", "gentle-ai-verify"].map(name => ({ ...explorer, name, filePath: `/home/u/.pi/agent/agents/${name}.md` }));
	const others: AgentDefinition[] = [
		explorer,
		...["jd-judge-a", "jd-fix-agent", "review-risk"].map(name => ({ ...explorer, name, filePath: `/home/u/.pi/agent/agents/${name}.md` })),
		// A user agent reusing a package name from the project or `subagents/` directory.
		{ ...explorer, name: "gentle-ai-worker", scope: "project", filePath: "/repo/.pi/agents/gentle-ai-worker.md" },
		{ ...explorer, name: "gentle-ai-explore", filePath: "/home/u/.pi/agent/subagents/gentle-ai-explore.md" },
	];
	const tasks = [...packaged, ...others].map(agent => h.runner.run(request({ agent, extensionPaths: ["/pkg"], env: { [CHILD_SKILLS_CATALOG_ENV]: "1" } })));
	await tick();
	assert.equal(h.spawnOptions.length, packaged.length + others.length);
	h.spawnOptions.forEach((spawned, index) => {
		const agent = [...packaged, ...others][index];
		assert.equal(spawned.env[CHILD_SKILLS_CATALOG_ENV], index < packaged.length ? "1" : undefined, agent.filePath);
		assert.ok(!spawned.args.includes("--no-skills"), agent.filePath);
		assert.deepEqual(spawned.args.slice(-12), ["--mode", "rpc", "--session-dir", "/sessions", "--extension", "/pkg", "--model", "openai-codex/gpt-5.6-terra:high", "--tools", "read,grep,subagent_parent_message", "--append-system-prompt", "You map things."], "arguments stay as before");
	});
	for (const task of tasks) h.runner.cancel(task.id);
});

// Pins the runner as written: the T3 injection parser rejects a takeover with
// no extension paths upstream, so this shape never comes from the launcher.
test("childArguments passes --no-extensions alone for a takeover with no paths (shape rejected upstream by the injection parser)", () => {
	assert.deepEqual(childArguments(request({ noExtensions: true, extensionPaths: [] })), ["--mode", "rpc", "--session-dir", "/sessions", "--no-extensions", "--model", "openai-codex/gpt-5.6-terra:high", "--tools", "read,grep,subagent_parent_message", "--append-system-prompt", "You map things."]);
});

// Pi 1.8 createMcpToolName(server, "longtoolname") for 60 a's and 49 a's + "-suffix".
const longId = "mcp__" + "a".repeat(50) + "_4b09cfb4";
const ambiguousId = "mcp__" + "a".repeat(49) + "__2aaf8409";

test("MCP namespaces cannot match a sanitized sibling or a truncated server", () => {
	const docs = "mcp__docs";
	const joined = docs + "___read"; // docs- / read or docs / _read
	const nested = docs + "__other__read";
	const truncated = docs + "__" + "x".repeat(44) + "_01234567";
	const args = (id: string, owner?: string, tool = docs) => {
		const command = childArguments(request({
			agent: { ...explorer, tools: [tool] }, mcpTools: [id, "mcp__other__write"],
			mcpNamespaces: owner ? new Map([[id, owner]]) : undefined,
		}));
		return command[command.indexOf("--tools") + 1].split(",").filter(name => name.startsWith("mcp__"));
	};
	for (const [id, owner] of [[joined, docs + "_"], [nested, docs + "__other"], [truncated, docs + "__" + "x".repeat(60)]]) {
		assert.deepEqual(args(id, owner), []);
		assert.deepEqual(args(id), []);
		assert.deepEqual(args(id, docs), [id]);
		assert.deepEqual(args(id, owner, id), [id]);
	}
});

test("a missing exact MCP ID never becomes a namespace grant even with matching ownership", () => {
	const selector = "mcp__docs__other";
	const id = selector + "__write";
	const command = childArguments(request({
		agent: { ...explorer, tools: [selector] }, mcpTools: [id], mcpNamespaces: new Map([[id, selector]]),
	}));
	assert.ok(command.includes("--exclude-tools"));
	assert.ok(!command[command.indexOf("--tools") + 1].split(",").includes(id));
});

test("MCP names at Pi's length boundary remain exact after sanitization", () => {
	for (const length of [63, 64]) {
		const id = "mcp__docs__" + "a".repeat(length - 11);
		const command = childArguments(request({
			agent: { ...explorer, tools: [id, "mcp__docs__*", "mcp__docs__read,bash"] },
			mcpTools: [id, "mcp__docs__*", "mcp__docs__read,bash", "mcp__docs__write"],
		}));
		assert.equal(command[command.indexOf("--tools") + 1], "codemode,tool_search," + id + ",subagent_parent_message");
	}
});

test("a full truncated MCP ID grants only the registered tool alongside a missing selector", async () => {
	const h = harness();
	const task = h.runner.run(request({
		agent: { ...explorer, tools: [longId, "mcp__missing"] },
		mcpTools: [longId, longId.slice(0, -1) + "5", longId + "__extra"],
	}));
	await tick();
	const { args } = h.spawnOptions[0];
	assert.equal(args[args.indexOf("--tools") + 1], "codemode,tool_search," + longId + ",subagent_parent_message");
	assert.deepEqual(h.store.thread(task.id).items.filter(item => item.kind === THREAD_ITEM.NOTE),
		[{ kind: THREAD_ITEM.NOTE, text: MISSING_TOOLS_NOTE_PREFIX + " mcp__missing" }]);
	h.runner.cancel(task.id);
});

test("a removed truncated MCP ID stays exact and reports the missing grant", async () => {
	const h = harness();
	const other = longId.slice(0, -8) + "abcdef01";
	const task = h.runner.run(request({
		agent: { ...explorer, tools: [longId] },
		mcpTools: [other], mcpNamespaces: new Map([[other, longId]]),
	}));
	await tick();
	const { args } = h.spawnOptions[0];
	h.runner.cancel(task.id);
	assert.ok(args.includes("--exclude-tools"));
	assert.ok(!args[args.indexOf("--tools") + 1].split(",").includes(other));
	assert.deepEqual(h.store.thread(task.id).items.filter(item => item.kind === THREAD_ITEM.NOTE),
		[{ kind: THREAD_ITEM.NOTE, text: MISSING_TOOLS_NOTE_PREFIX + " " + longId }]);
});

test("a truncated MCP prefix never grants a tool through the hash separator", () => {
	const args = (tool: string) => childArguments(request({
		agent: { ...explorer, tools: [tool] }, mcpTools: [longId, ambiguousId],
	}));
	assert.ok(args(longId.slice(0, -1)).includes("--exclude-tools"));
	assert.ok(args(ambiguousId.slice(0, 54)).includes("--exclude-tools"));
	const exact = args(ambiguousId);
	assert.equal(exact[exact.indexOf("--tools") + 1], "codemode,tool_search," + ambiguousId + ",subagent_parent_message");
});

test("the explicit MCP grant includes safe truncated registry IDs without guessing their server", () => {
	const truncated = "mcp__" + "a".repeat(50) + "_0705d675";
	const args = (tool: string) => childArguments(request({
		agent: { ...explorer, tools: [tool] }, mcpTools: [truncated, "mcp__*", "mcp__a,b"],
	}));
	const all = args("mcp");
	assert.equal(all[all.indexOf("--tools") + 1], "codemode,tool_search," + truncated + ",subagent_parent_message");
	assert.ok(!all.includes("--exclude-tools"));
	assert.ok(args("mcp__a").includes("--exclude-tools"));
});

test("an exact MCP grant never expands into siblings or longer tool names", () => {
	const exact = "mcp__code_graph__codegraph_explore";
	const args = childArguments(request({
		agent: { ...explorer, tools: ["read", exact, exact] },
		mcpTools: [exact, exact + "__extra", "mcp__code_graph__write", "mcp__rea__unset_bookmark"],
	}));
	assert.equal(args[args.indexOf("--tools") + 1], "read,codemode,tool_search,mcp__code_graph__codegraph_explore,subagent_parent_message");
	assert.ok(!args.includes("--exclude-tools"));
});

test("an empty MCP scope does not let discovery or CodeMode inherit every server", () => {
	for (const tools of [["codemode"], ["tool_search", "mcp__missing"], ["codemode", "mcp__x__read"], ["mcp"]]) {
		const args = childArguments(request({ agent: { ...explorer, tools }, mcpTools: [] }));
		assert.ok(args[args.indexOf("--tools") + 1].includes(tools[0] === "tool_search" ? "tool_search" : "codemode"));
		assert.equal(args[args.indexOf("--exclude-tools") + 1], "mcp__*,list_mcp_resources,list_mcp_resource_templates,read_mcp_resource");
	}
});

test("an unresolved grant filters late MCP registration without revoking explicit resource tools", () => {
	const args = childArguments(request({
		agent: { ...explorer, tools: ["read", "read_mcp_resource", "mcp__missing"] },
		mcpTools: ["mcp__unrelated__edit"],
	}));
	assert.equal(args[args.indexOf("--tools") + 1], "read,read_mcp_resource,subagent_parent_message");
	assert.equal(args[args.indexOf("--exclude-tools") + 1], "mcp__*,list_mcp_resources,list_mcp_resource_templates");
});

test("a registered namespace resolves long servers without trusting contradictory metadata", () => {
	const server = "mcp__" + "a".repeat(60);
	const id = server.slice(0, 55) + "_12345678";
	const grants = (selector: string, name: string, owner?: string) => {
		const args = childArguments(request({
			agent: { ...explorer, tools: [selector] }, mcpTools: [name],
			mcpNamespaces: owner === undefined ? undefined : new Map([[name, owner]]),
		}));
		return args[args.indexOf("--tools") + 1].split(",").filter(tool => tool.startsWith("mcp__"));
	};
	assert.deepEqual(grants(server, id, server), [id]);
	// Length alone does not make an unambiguous namespace an exact ID.
	const atLimit = server.slice(0, 64);
	assert.deepEqual(grants(atLimit, id, atLimit), [id]);
	assert.deepEqual(grants(longId, longId, server), [longId]);
	assert.deepEqual(grants(server, id, server + "b"), []);
	assert.deepEqual(grants(server, id), []);
	assert.deepEqual(grants("mcp__a", "mcp__b__x", "mcp__a"), []);
	assert.deepEqual(grants("mcp__b__x", "mcp__b__x", "mcp__a"), ["mcp__b__x"]);
	assert.deepEqual(grants("mcp__a", "mcp__a__x", ""), []);
	assert.deepEqual(grants("mcp__docs", "mcp__docs__read__item"), []);
	assert.deepEqual(grants("mcp__docs", "mcp__docs__read__item", "mcp__docs"), ["mcp__docs__read__item"]);
});

test("packaged agents keep local tools and ship MCP isolation with a named migration note", async () => {
	const h = harness();
	for (const name of ["gentle-ai-explore", "gentle-ai-verify", "gentle-ai-worker", "jd-fix-agent"]) {
		const path = join("assets", "agents", name + ".md");
		const agent = parseAgentDefinition(readFileSync(path, "utf8"), path, "global");
		assert.ok("tools" in agent);
		const task = h.runner.run(request({ agent, mcpTools: ["mcp__docs__write"] }));
		await tick();
		const { args } = h.spawnOptions.at(-1)!;
		const allowed = args[args.indexOf("--tools") + 1].split(",");
		assert.ok(allowed.includes("codemode"));
		assert.ok(!allowed.some(tool => tool === "mcp" || tool.startsWith("mcp__")));
		if (name === "gentle-ai-worker") assert.ok(allowed.includes("mem_save"));
		assert.ok(args[args.indexOf("--exclude-tools") + 1].split(",").includes("mcp__*"));
		const notes = h.store.thread(task.id).items.filter(item => item.kind === THREAD_ITEM.NOTE);
		assert.equal(notes.length, 1);
		assert.ok(notes[0]!.text.includes(JSON.stringify(name)));
		assert.match(notes[0]!.text, /\.pi\/gentle-ai\/tools\.json/);
		assert.ok(!notes[0]!.text.includes("mcp__docs__write"));
		h.runner.cancel(task.id);
		await tick();
	}
});

test("implicit discovery warns once per agent only when parent MCP tools are available", async () => {
	const h = harness();
	async function launch(name: string, tools: string[], mcpTools = ["mcp__docs__read"]) {
		const task = h.runner.run(request({ agent: { ...explorer, name, tools }, mcpTools }));
		await tick();
		const notes = h.store.thread(task.id).items.filter(item => item.kind === THREAD_ITEM.NOTE);
		h.runner.cancel(task.id);
		await tick();
		return notes;
	}
	assert.deepEqual(await launch("a", ["codemode"], []), []);
	assert.deepEqual(await launch("a", ["read"]), []);
	assert.deepEqual(await launch("a", ["codemode", "mcp"]), []);
	assert.deepEqual(await launch("a", ["tool_search", "mcp__docs"]), []);
	const first = await launch("a", ["codemode"]);
	assert.equal(first.length, 1);
	assert.match(first[0]!.text, /no longer.*MCP.*mcp__.*__/);
	assert.deepEqual(await launch("a", ["codemode"]), []);
	const second = await launch("b", ["tool_search"]);
	assert.equal(second.length, 1);
	assert.match(second[0]!.text, /"b"/);
	assert.deepEqual(await launch("b", ["tool_search"]), []);
});

test("unresolved MCP selectors yield one task note without passing patterns to Pi", async () => {
	const h = harness();
	const missing = ["mcp__missing", "mcp__x__read", "mcp__x__*", "mcp__x__"];
	const task = h.runner.run(request({
		agent: { ...explorer, tools: ["read", ...missing, "mcp__missing", "mcp__docs"] },
		mcpTools: ["mcp__x__read__extra", "mcp__docs__find"],
	}));
	await tick();
	const { args } = h.spawnOptions[0];
	assert.equal(args[args.indexOf("--tools") + 1], "read,codemode,tool_search,mcp__docs__find,subagent_parent_message");
	assert.deepEqual(h.store.thread(task.id).items.filter(item => item.kind === THREAD_ITEM.NOTE),
		[{ kind: THREAD_ITEM.NOTE, text: MISSING_TOOLS_NOTE_PREFIX + " " + missing.join(", ") }]);
	h.runner.cancel(task.id);
});

test("childArguments dynamically expands mcp sentinel into codemode, tool_search, and active mcp tools (#1686)", () => {
	const activeMcpTools = [
		"mcp__context7__resolve_library_id",
		"mcp__context7__get_docs",
		"mcp__notion__search",
	];
	const req = request({
		agent: { ...explorer, tools: ["read", "grep", "mcp"] },
		mcpTools: activeMcpTools,
	});
	const args = childArguments(req);
	const toolsArg = args[args.indexOf("--tools") + 1];
	const tools = toolsArg.split(",");

	assert.ok(!tools.includes("mcp"), "retired mcp token must be omitted from --tools");
	assert.ok(tools.includes("codemode"), "codemode must be present when mcp is declared");
	assert.ok(tools.includes("tool_search"), "tool_search must be present when mcp is declared");
	for (const mcpTool of activeMcpTools) {
		assert.ok(tools.includes(mcpTool), `${mcpTool} must be included in --tools`);
	}
	assert.ok(tools.includes("read") && tools.includes("grep") && tools.includes("subagent_parent_message"));
});

test("childArguments expands scoped mcp__<server> tokens to matching active tools (#1686)", () => {
	const activeMcpTools = [
		"mcp__context7__resolve_library_id",
		"mcp__context7__get_docs",
		"mcp__notion__search",
	];
	const req = request({
		agent: { ...explorer, tools: ["read", "mcp__context7"] },
		mcpTools: activeMcpTools,
	});
	const args = childArguments(req);
	const toolsArg = args[args.indexOf("--tools") + 1];
	const tools = toolsArg.split(",");

	assert.ok(!tools.includes("mcp__context7"), "server prefix token must be expanded");
	assert.ok(tools.includes("codemode") && tools.includes("tool_search"));
	assert.ok(tools.includes("mcp__context7__resolve_library_id"));
	assert.ok(tools.includes("mcp__context7__get_docs"));
	assert.ok(!tools.includes("mcp__notion__search"), "unscoped servers must not be included");
});

test("childArguments preserves strict tool isolation when agent omits mcp (#1686)", () => {
	const activeMcpTools = ["mcp__context7__resolve_library_id"];
	const req = request({
		agent: { ...explorer, tools: ["read", "bash"] },
		mcpTools: activeMcpTools,
	});
	const args = childArguments(req);
	const toolsArg = args[args.indexOf("--tools") + 1];
	const tools = toolsArg.split(",");

	assert.ok(!tools.includes("codemode"));
	assert.ok(!tools.includes("tool_search"));
	assert.ok(!tools.includes("mcp__context7__resolve_library_id"));
	assert.deepEqual(tools, ["read", "bash", "subagent_parent_message"]);
});

test("childArguments retains codemode and tool_search when mcp is declared even with no active MCP tools (#1686)", () => {
	const req = request({
		agent: { ...explorer, tools: ["read", "mcp"] },
		mcpTools: [],
	});
	const args = childArguments(req);
	const toolsArg = args[args.indexOf("--tools") + 1];
	const tools = toolsArg.split(",");

	assert.ok(!tools.includes("mcp"));
	assert.ok(tools.includes("codemode"));
	assert.ok(tools.includes("tool_search"));
	assert.deepEqual(tools, ["read", "codemode", "tool_search", "subagent_parent_message"]);
});

test("childArguments omits codemode and tool_search when scoped mcp__<server> has no matching tools (#1686)", () => {
	const activeMcpTools = ["mcp__notion__search"];
	const req = request({
		agent: { ...explorer, tools: ["read", "mcp__context7"] },
		mcpTools: activeMcpTools,
	});
	const args = childArguments(req);
	const toolsArg = args[args.indexOf("--tools") + 1];
	const tools = toolsArg.split(",");

	assert.ok(!tools.includes("mcp__context7"), "server prefix token must be omitted");
	assert.ok(!tools.includes("codemode"), "codemode must be omitted when no scoped tools match");
	assert.ok(!tools.includes("tool_search"), "tool_search must be omitted when no scoped tools match");
	assert.ok(!tools.includes("mcp__notion__search"), "unscoped servers must not be included");
	assert.deepEqual(tools, ["read", "subagent_parent_message"]);
});

// #1690: the child compares this list with its own tools and reports the
// names Pi dropped, so it must be exactly what --tools carries.
test("AgentRunner gives the child its exact --tools list and never forwards a stale one", async () => {
	const h = harness();
	const scoped = h.runner.run(request({ env: { [REQUESTED_TOOLS_ENV]: "stale" } }));
	const unscoped = h.runner.run(request({ agent: { ...explorer, tools: [] }, env: { [REQUESTED_TOOLS_ENV]: "stale" } }));
	await tick();
	const [first, second] = h.spawnOptions;
	assert.equal(first.env[REQUESTED_TOOLS_ENV], first.args[first.args.indexOf("--tools") + 1]);
	assert.equal(first.env[REQUESTED_TOOLS_ENV], "read,grep,subagent_parent_message");
	assert.ok(!second.args.includes("--tools"), "a profile without tools keeps Pi's defaults");
	assert.equal(second.env[REQUESTED_TOOLS_ENV], undefined, "no --tools means no requested list, inherited or not");
	h.runner.cancel(scoped.id);
	h.runner.cancel(unscoped.id);
});

// A child reports missing tools at its first before_agent_start, before Pi answers the
// prompt command; the note still lands and the launch steps still advance.
test("AgentRunner records a missing-tools note that arrives before the prompt is accepted", async () => {
	const h = harness();
	const task = h.runner.run(request());
	const message = `${MISSING_TOOLS_NOTE_PREFIX} gentle_review_scope`;
	const stepsAtNote: string[] = [];
	h.store.subscribe(task.id, (record, thread) => {
		if (stepsAtNote.length === 0 && thread.items.some((item) => item.kind === THREAD_ITEM.NOTE)) stepsAtNote.push(record.lastStep);
	});
	await Promise.resolve();
	// Spawned, but the fake child has not answered get_state or prompt yet.
	h.children[0].emit({ type: "extension_ui_request", id: "u1", method: "notify", message, notifyType: "warning" });
	await tick();
	await tick();
	assert.deepEqual(stepsAtNote, ["starting"], "the note is applied before any launch reply");
	assert.deepEqual(h.store.thread(task.id).items.filter((item) => item.kind === THREAD_ITEM.NOTE), [{ kind: THREAD_ITEM.NOTE, text: message }]);
	assert.equal(h.store.get(task.id)?.status, TASK_STATUS.RUNNING);
	assert.equal(h.store.get(task.id)?.lastStep, "prompt accepted", "the note does not hold back the launch steps");
	assert.deepEqual(h.children[0].written.map((command) => command.type), ["get_state", "prompt"], "a notify is never answered");
	h.runner.cancel(task.id);
});

test("AgentRunner admits strict live notifications once and closes IPC before Stop", async () => {
	const notifications: string[] = [];
	const { runner, children, spawnOptions } = harness({ onNotification: (task, message) => task.parentSessionId === "s1" && (notifications.push(message), true) });
	const task = runner.run(request());
	await tick();
	children[0].message({ id: "n1", kind: "notification", message: "checkpoint" });
	children[0].message({ id: "n1", kind: "notification", message: "checkpoint" });
	children[0].message({ id: "n2", kind: "notification", message: "x".repeat(8 * 1024 + 1) });
	children[0].message({ id: "q3", kind: "query", message: "unsupported" });
	children[0].message({ id: "n4", kind: "notification", message: "\uD800" });
	children[0].message({ id: "n5", kind: "notification", message: "forged field", sender: "forged" });
	children[0].message({ id: "n0", kind: "notification", message: "invalid correlation" });
	children[0].message({ id: `n${"1".repeat(1_000)}`, kind: "notification", message: "invalid correlation" });
	await tick();
	assert.deepEqual(spawnOptions[0]?.stdio, ["pipe", "pipe", "pipe", "ipc"]);
	assert.deepEqual(notifications, ["checkpoint"]);
	assert.deepEqual(children[0].sent, [
		{ id: "n1", kind: "ack", accepted: true },
		{ id: "n2", kind: "ack", accepted: false, error: "invalid child IPC message" },
		{ id: "q3", kind: "reply", error: "task parent cannot accept queries" },
		{ id: "n4", kind: "ack", accepted: false, error: "invalid child IPC message" },
		{ id: "n5", kind: "ack", accepted: false, error: "invalid child IPC frame" },
	]);
	runner.cancel(task.id);
	children[0].message({ id: "after-stop", kind: "notification", message: "ignored" });
	await tick();
	assert.equal(children[0].sent.length, 5);
	assert.ok(children[0].disconnects > 0);
});

test("AgentRunner rejects notifications from an inactive parent session with a static acknowledgement", async () => {
	const { runner, children } = harness({ onNotification: () => false });
	runner.run(request());
	await tick();
	children[0].message({ id: "n1", kind: "notification", message: "not active" });
	await tick();
	assert.deepEqual(children[0].sent, [{ id: "n1", kind: "ack", accepted: false, error: "task parent is not the active host session" }]);
});

test("AgentRunner retains only a 64-notification duplicate window", async () => {
	const notifications: string[] = [];
	const { runner, children } = harness({ onNotification: (_task, message) => { notifications.push(message); } });
	runner.run(request());
	await tick();
	for (let index = 1; index <= 65; index += 1) children[0].message({ id: `n${index}`, kind: "notification", message: `message ${index}` });
	children[0].message({ id: "n1", kind: "notification", message: "message 1 again" });
	await tick();
	assert.equal(notifications.length, 66, "an ID evicted from the recent 64-ack window can be admitted again");
});

test("piCommand reuses an existing pi entry point and falls back when it disappears", () => {
	const proc = { execPath: "/bin/node", argv: ["/bin/node", "/x/dist/cli.js"], env: {} };
	assert.deepEqual(piCommand(proc, (entry) => entry === "/x/dist/cli.js"), { command: "/bin/node", args: ["/x/dist/cli.js"] });
	assert.deepEqual(piCommand(proc, () => false), { command: "pi", args: [] });
	assert.deepEqual(piCommand({ ...proc, argv: ["/bin/node", "/x/other.js"] }, () => true), { command: "pi", args: [] });
	assert.deepEqual(piCommand({ ...proc, argv: [] }, () => true), { command: "pi", args: [] });
});

test("piCommand honors the override without checking its entry", () => {
	const proc = { execPath: "/bin/node", argv: ["/bin/node", "/x/dist/cli.js"], env: { GENTLE_PI_AGENTS_PI: " /bin/node /override/cli.js " } };
	assert.deepEqual(piCommand(proc, () => { assert.fail("override must bypass the existence check"); }), { command: "/bin/node", args: ["/override/cli.js"] });
});

test("runner resolves the pi command at each spawn after the entry disappears", async () => {
	let exists = true;
	const proc = { execPath: "/bin/node", argv: ["/bin/node", "/x/dist/cli.js"], env: {} };
	const h = harness({ resolvePi: () => piCommand(proc, () => exists) });
	h.runner.run(request());
	await tick();
	assert.equal(h.spawnOptions[0].command, "/bin/node");
	assert.equal(h.spawnOptions[0].args[0], "/x/dist/cli.js");
	exists = false;
	h.runner.run(request());
	await tick();
	assert.equal(h.spawnOptions[1].command, "pi");
	assert.deepEqual(h.spawnOptions[1].args, childArguments(request()));
});

test("piCommand fallback on win32 re-resolves cli.js via pi.cmd from PATH without shell (#2887)", () => {
	const procWin = {
		execPath: "C:\\Program Files\\nodejs\\node.exe",
		argv: ["C:\\Program Files\\nodejs\\node.exe", "C:\\pnpm\\global\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\cli.js"],
		env: { Path: "C:\\pnpm;C:\\Windows\\System32" },
		platform: "win32" as const,
	};
	const newCli = "C:\\pnpm\\global\\5\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\cli.js";
	const cmdContent = `@ECHO off\r\nnode "${newCli}" %*\r\n`;
	const exists = (p: string) => p === "C:\\pnpm\\pi.cmd" || p === newCli;
	const readFile = (p: string) => (p === "C:\\pnpm\\pi.cmd" ? cmdContent : "");

	// While original cli.js still exists, reuses it
	assert.deepEqual(piCommand(procWin, (p) => p === procWin.argv[1]), { command: procWin.execPath, args: [procWin.argv[1]] });
	// When original cli.js disappears after upgrade, resolves the new cli.js from pi.cmd on PATH
	assert.deepEqual(piCommand(procWin, exists, readFile), { command: procWin.execPath, args: [newCli] });
});

test("piCommand resolves npm and pnpm cmd-shims with relative paths on win32 (#2887)", () => {
	const procWin = {
		execPath: "C:\\Program Files\\nodejs\\node.exe",
		argv: ["C:\\Program Files\\nodejs\\node.exe", "C:\\missing\\cli.js"],
		env: { PATH: "C:\\AppData\\npm" },
		platform: "win32" as const,
	};
	// npm cmd-shim style with %dp0%
	const npmShim = `@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\cli.js" %*\r\n`;
	const targetJs = "C:\\AppData\\npm\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\cli.js";
	const exists = (p: string) => p === "C:\\AppData\\npm\\pi.cmd" || p === targetJs;
	const readFile = (p: string) => (p === "C:\\AppData\\npm\\pi.cmd" ? npmShim : "");

	assert.deepEqual(piCommand(procWin, exists, readFile), { command: procWin.execPath, args: [targetJs] });
});

test("piCommand honors GENTLE_PI_AGENTS_PI pointing to a .cmd shim by resolving its JS target (#2887)", () => {
	const procWin = {
		execPath: "C:\\Program Files\\nodejs\\node.exe",
		argv: ["C:\\Program Files\\nodejs\\node.exe", "C:\\missing\\cli.js"],
		env: { GENTLE_PI_AGENTS_PI: "C:\\custom\\pi.cmd --model gpt-5" },
		platform: "win32" as const,
	};
	const customShim = `@ECHO off\r\nnode "%~dp0pi-launcher.js" %*\r\n`;
	const targetLauncher = "C:\\custom\\pi-launcher.js";
	const exists = (p: string) => p === "C:\\custom\\pi.cmd" || p === targetLauncher;
	const readFile = (p: string) => (p === "C:\\custom\\pi.cmd" ? customShim : "");

	assert.deepEqual(piCommand(procWin, exists, readFile), {
		command: procWin.execPath,
		args: [targetLauncher, "--model", "gpt-5"],
	});
});

const rpcNodePrefix = process.platform === "win32" && process.arch === "x64" && process.versions.node === "24.18.0"
	&& basename(process.execPath).toLowerCase() === "node.exe"
	? ["--wasm-caching-timeout-ms=0"] : [];

test("RPC launch preserves custom executables and explicit Node options", async () => {
	for (const [command, args, expected] of [
		[process.execPath, ["--no-warnings", "cli.js"], [...rpcNodePrefix, "--no-warnings", "cli.js"]],
		[process.execPath, ["cli.js", "--wasm-caching-timeout-ms=75"], [...rpcNodePrefix, "cli.js", "--wasm-caching-timeout-ms=75"]],
		[process.execPath, ["--", "cli.js", "--wasm_caching_timeout_ms=75"], [...rpcNodePrefix, "--", "cli.js", "--wasm_caching_timeout_ms=75"]],
		[process.execPath, ["--import", "setup.js", "--wasm-caching-timeout-ms=75", "cli.js"], ["--import", "setup.js", "--wasm-caching-timeout-ms=75", "cli.js"]],
		[process.execPath, ["-r", "setup.js", "cli.js", "--wasm-caching-timeout-ms=75"], [...rpcNodePrefix, "-r", "setup.js", "cli.js", "--wasm-caching-timeout-ms=75"]],
		[process.execPath, ["--wasm-caching-timeout-ms=75", "cli.js"], ["--wasm-caching-timeout-ms=75", "cli.js"]],
		[process.execPath, ["--wasm_caching_timeout_ms=0", "cli.js"], ["--wasm_caching_timeout_ms=0", "cli.js"]],
		["pi.exe", [], []],
		["other/node.exe", ["cli.js"], ["cli.js"]],
		[join(dirname(process.execPath), "renamed.exe"), ["cli.js"], ["cli.js"]],
	] as const) {
		const pi = { command, args: [...args] };
		const h = harness({ resolvePi: () => pi });
		h.runner.run(request());
		await tick();
		assert.equal(h.spawnOptions[0].command, command);
		assert.deepEqual(h.spawnOptions[0].args, [...expected, ...childArguments(request())]);
		assert.deepEqual(pi.args, args);
	}
});

test("runner spawns fallback pi through Node on win32 after upgrade without shell (#2887)", async () => {
	let existsOld = true;
	const newCli = "C:\\pnpm\\dist\\cli.js";
	const procWin = {
		execPath: "C:\\Program Files\\nodejs\\node.exe",
		argv: ["C:\\Program Files\\nodejs\\node.exe", "C:\\pi\\dist\\cli.js"],
		env: { Path: "C:\\pnpm" },
		platform: "win32" as const,
	};
	const cmdContent = `@ECHO off\r\nnode "%~dp0dist\\cli.js" %*\r\n`;
	const exists = (p: string) => (existsOld && p === procWin.argv[1]) || p === "C:\\pnpm\\pi.cmd" || p === newCli;
	const readFile = (p: string) => (p === "C:\\pnpm\\pi.cmd" ? cmdContent : "");

	const h = harness({ resolvePi: () => piCommand(procWin, exists, readFile) });
	// First run before upgrade
	h.runner.run(request({ agent: { ...explorer, instructions: "audit & verify | status %VAR%" } }));
	await tick();
	assert.equal(h.spawnOptions[0].command, procWin.execPath);
	const prefix = procWin.execPath === process.execPath ? rpcNodePrefix : [];
	assert.deepEqual(h.spawnOptions[0].args.slice(0, prefix.length + 1), [...prefix, procWin.argv[1]]);

	// Upgrade: old cli.js disappears, piCommand re-resolves via pi.cmd
	existsOld = false;
	h.runner.run(request({ agent: { ...explorer, instructions: "audit & verify | status %VAR%" } }));
	await tick();
	assert.equal(h.spawnOptions[1].command, procWin.execPath);
	assert.deepEqual(h.spawnOptions[1].args.slice(0, prefix.length + 1), [...prefix, newCli]);
	// Arguments with &, |, % and spaces are preserved verbatim in argv, never joined by a shell
	assert.ok(h.spawnOptions[1].args.includes("audit & verify | status %VAR%"));
});

test("JsonLines decodes split UTF-8 only at LF, including the tail after a batch", () => {
	const seen: unknown[] = [];
	const lines = new JsonLines((value) => seen.push(value));
	const bytes = Buffer.from('\n1\n2\n"🌍"\r\n');
	lines.push(bytes.subarray(0, 7));
	for (const byte of bytes.subarray(7)) lines.push(Buffer.from([byte]));
	lines.push('"\ud83c');
	lines.push('\udf0d"\n');
	assert.deepEqual(seen, [1, 2, "🌍", "🌍"]);
});

test("JsonLines accepts 16 MiB but rejects one extra byte and never resumes after overflow", () => {
	const seen: unknown[] = [];
	const lines = new JsonLines((value) => seen.push(value));
	const block = " ".repeat(64 * 1024);
	for (let i = 0; i < 255; i++) lines.push(block);
	lines.push(block.slice(5) + '"€"\n');
	assert.deepEqual(seen, ["€"]);
	assert.throws(() => lines.push(block.repeat(256) + "1\n2\n"), { name: "RpcLineTooLongError" });
	lines.push("3\n");
	assert.deepEqual(seen, ["€"]);
});

test("AgentRunner stops an oversized unterminated RPC line before LF and waits for exit", async () => {
	const h = harness({ exitOnKill: false });
	const task = h.runner.run(request());
	await tick();
	const child = h.children[0];
	const stdout = child.child.stdout as PassThrough;
	const block = Buffer.alloc(64 * 1024, 32);
	for (let i = 0; i < 256; i++) stdout.write(block);
	assert.deepEqual(child.killed, []);
	stdout.write("private payload");
	assert.deepEqual(child.killed, ["SIGTERM"]);
	assert.equal(h.store.get(task.id)?.status, TASK_STATUS.RUNNING);
	child.exit(null, "SIGTERM");
	const done = await h.runner.waitFor(task.id);
	assert.equal(done.status, TASK_STATUS.FAILED);
	assert.match(done.error ?? "", /RPC line exceeds 16777216 bytes/);
	assert.doesNotMatch(done.error ?? "", /private payload/);
});

const report = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "final report" }], usage: { totalTokens: 12 } };
let aggregate: Buffer | undefined;
function oversizedSnapshot(): Buffer {
	return aggregate ??= Buffer.from('{"type":"agent_end","messages":[{"role":"user","content":"' + "A".repeat(16 * 1024 * 1024) + '"},' + JSON.stringify(report));
}
const settlement = '{"type":"agent_settled"}\n';

for (const split of [false, true]) {
	test("oversized agent_end uses the final report once and awaits settlement, split=" + split, async () => {
		const h = harness();
		const task = h.runner.run(request());
		await tick();
		const child = h.children[0];
		const stdout = child.child.stdout as PassThrough;
		child.emit({ type: "message_end", message: report });
		child.emit({ type: "turn_end" });
		const snapshot = oversizedSnapshot();
		if (split) {
			stdout.write(snapshot.subarray(0, 7));
			stdout.write(snapshot.subarray(7));
			stdout.write('],"willRetry":fal');
			assert.equal(h.store.get(task.id)?.result, null);
			assert.deepEqual(child.killed, []);
			stdout.write("se}\r");
			stdout.write("\n" + settlement);
		} else {
			stdout.write(Buffer.concat([snapshot, Buffer.from("]}\n")]));
			assert.equal(h.store.get(task.id)?.result, "final report");
			assert.equal(h.store.get(task.id)?.status, TASK_STATUS.RUNNING);
			stdout.write(settlement);
		}
		const done = await h.runner.waitFor(task.id);
		assert.equal(done.status, TASK_STATUS.COMPLETED);
		assert.equal(done.result, "final report");
		assert.equal(done.tokens, 12);
		assert.ok(h.store.thread(task.id).items.some(item => item.kind === THREAD_ITEM.NOTE && /snapshot omitted.*16 MiB/.test(item.text)));
		assert.deepEqual(child.killed, []);
	});
}

for (const [scenario, tail] of [
	["unfinished string", ',{"content":"unfinished}]}\n'],
	["nested array", ',{"content":[{}]}\n'],
	["extra envelope fields", '],"willRetry":true,"extra":[{}]}\n'],
]) {
	test("oversized agent_end rejects misleading closing bytes: " + scenario, async () => {
		const h = harness();
		const task = h.runner.run(request());
		await tick();
		const child = h.children[0];
		child.emit({ type: "message_end", message: report });
		const stdout = child.child.stdout as PassThrough;
		stdout.write(oversizedSnapshot());
		stdout.write(tail + settlement);
		const done = await h.runner.waitFor(task.id);
		assert.equal(done.status, TASK_STATUS.FAILED);
		assert.match(done.error ?? "", /incomplete agent_end/);
		assert.equal(done.result, null);
	});
}

test("oversized agent_end handles escaped delimiters and nested values across chunks", () => {
	const retries: boolean[] = [];
	const lines = new JsonLines(assert.fail, { invalid: assert.fail, omitted: retry => retries.push(retry) });
	const snapshot = oversizedSnapshot();
	lines.push(snapshot.subarray(0, 16 * 1024 * 1024));
	lines.push(snapshot.subarray(16 * 1024 * 1024));
	for (const char of ',{"content":[{"text":"\\\"}]}\\\\\\u0041"},null,true,false,-1.2e+3]}],"willRetry":true}\r\n') {
		lines.push(char);
	}
	assert.deepEqual(retries, [true]);
});

test("oversized agent_end preserves an entire accepted report over 64 KiB", async () => {
	const h = harness();
	const task = h.runner.run(request());
	await tick();
	const child = h.children[0];
	const text = "X".repeat(65537);
	child.emit({ type: "message_end", message: { ...report, content: [{ type: "text", text }] } });
	const stdout = child.child.stdout as PassThrough;
	stdout.write(oversizedSnapshot());
	stdout.write("]}\n" + settlement);
	const done = await h.runner.waitFor(task.id);
	assert.equal(done.status, TASK_STATUS.COMPLETED);
	assert.equal(done.result, text);
});

test("oversized tool_execution_end still fails after a valid report", async () => {
	const h = harness();
	const task = h.runner.run(request());
	await tick();
	const child = h.children[0];
	child.emit({ type: "message_end", message: report });
	child.emit({ type: "tool_execution_end", toolCallId: "c1", toolName: "read", result: { content: [{ type: "text", text: "X".repeat(16 * 1024 * 1024) }] }, isError: false });
	const done = await h.runner.waitFor(task.id);
	assert.equal(done.status, TASK_STATUS.FAILED);
	assert.equal(done.error, "RPC line exceeds 16777216 bytes");
	assert.equal(done.result, null);
});

test("a normal agent_end wins over the cached projection and consumes it", async () => {
	const h = harness();
	const task = h.runner.run(request());
	await tick();
	const child = h.children[0];
	child.emit({ type: "message_end", message: report });
	child.emit({ type: "agent_end", messages: [{ ...report, content: [{ type: "text", text: "authoritative" }] }] });
	assert.equal(h.store.get(task.id)?.result, "authoritative");
	assert.deepEqual(h.store.thread(task.id).items, []);
	const stdout = child.child.stdout as PassThrough;
	stdout.write(oversizedSnapshot());
	stdout.write("]}\n" + settlement);
	assert.match((await h.runner.waitFor(task.id)).error ?? "", /no usable assistant message_end/);
});

test("a successful Pi retry keeps its own message_end through auto_retry_end", async () => {
	const h = harness();
	const task = h.runner.run(request());
	await tick();
	const child = h.children[0];
	const failed = { ...report, stopReason: "error", errorMessage: "503 Service Unavailable", content: [] };
	child.emit({ type: "message_end", message: failed });
	child.emit({ type: "agent_end", messages: [failed], willRetry: true });
	child.emit({ type: "auto_retry_start", attempt: 1 });
	child.emit({ type: "agent_start" });
	child.emit({ type: "message_end", message: report });
	child.emit({ type: "auto_retry_end", success: true, attempt: 1 });
	child.emit({ type: "turn_end", message: report, toolResults: [] });
	const stdout = child.child.stdout as PassThrough;
	stdout.write(oversizedSnapshot());
	stdout.write('],"willRetry":false}\n' + settlement);
	const done = await h.runner.waitFor(task.id);
	assert.equal(done.status, TASK_STATUS.COMPLETED, done.error ?? "");
	assert.equal(done.result, "final report");
});

for (const boundary of ["missing", "auto_retry_end", "turn_start", "agent_start", "message_start", "auto_retry_start", "recovered", "malformed", "truncated", "toolUse", "error", "aborted", "willRetry"]) {
	test("oversized agent_end cannot reuse an earlier success: " + boundary, async () => {
		const h = harness();
		const task = h.runner.run(request());
		await tick();
		const child = h.children[0];
		const stdout = child.child.stdout as PassThrough;
		if (boundary !== "missing") child.emit({ type: "message_end", message: report });
		if (boundary === "recovered") {
			stdout.write(oversizedSnapshot());
			stdout.write("]}\n");
		} else if (boundary === "malformed") stdout.write("{bad}\n");
		else if (["error", "aborted", "toolUse"].includes(boundary)) child.emit({ type: "message_end", message: { ...report, stopReason: boundary } });
		else if (boundary !== "truncated" && boundary !== "willRetry") child.emit({ type: boundary, message: report, messages: [report] });
		stdout.write(oversizedSnapshot());
		stdout.write(boundary === "truncated" ? "\n" : '],"willRetry":' + ["error", "aborted", "willRetry"].includes(boundary) + '}\n' + settlement);
		const done = await h.runner.waitFor(task.id);
		assert.equal(done.status, TASK_STATUS.FAILED);
		if (boundary === "error") assert.match(done.error ?? "", /assistant reported an error/);
		else if (boundary === "aborted") assert.match(done.error ?? "", /assistant aborted/);
		else if (boundary === "truncated") assert.match(done.error ?? "", /incomplete agent_end/);
		else assert.match(done.error ?? "", /no usable assistant message_end/);
	});
}

test("JsonLines ignores malformed input but propagates handler errors without dispatching the next line", () => {
	const values: unknown[] = [];
	const lines = new JsonLines(value => {
		values.push(value);
		throw new SyntaxError("handler error");
	});
	assert.throws(() => lines.push("invalid\n1\n2\n"), /handler error/);
	assert.deepEqual(values, [1]);
});

test("a failed RPC handler stops the child once and reports no private payload", async (t) => {
	const h = harness({ exitOnKill: false });
	const task = h.runner.run(request());
	await tick();
	const child = h.children[0];
	const apply = t.mock.method(h.store, "apply", () => { throw new Error("private payload"); });
	const event = { type: "tool_execution_start", toolCallId: "broken", toolName: "read", args: {} };
	child.emit(event);
	child.emit(event);
	assert.equal(apply.mock.callCount(), 1);
	apply.mock.restore();
	assert.deepEqual(child.killed, ["SIGTERM"]);
	assert.equal(h.store.get(task.id)?.status, TASK_STATUS.RUNNING);
	child.exit(null, "SIGTERM");
	const done = await h.runner.waitFor(task.id);
	assert.equal(done.status, TASK_STATUS.FAILED);
	assert.equal(done.error, "[AGENT_RPC_EVENT_FAILED] stage=apply event=tool_execution_start");
});

test("a recovered agent_end retains its event type on a handler failure", async t => {
	const h = harness({ exitOnKill: false });
	const task = h.runner.run(request());
	await tick();
	const child = h.children[0];
	child.emit({ type: "message_end", message: report });
	const apply = t.mock.method(h.store, "apply", () => { throw new Error("private snapshot"); });
	const stdout = child.child.stdout as PassThrough;
	stdout.write(oversizedSnapshot());
	stdout.write("]}\n");
	apply.mock.restore();
	child.exit(null, "SIGTERM");
	const done = await h.runner.waitFor(task.id);
	assert.equal(done.error, "[AGENT_RPC_EVENT_FAILED] stage=apply event=agent_end");
});

test("RPC diagnostic never echoes an unknown event type or handler exception", async (t) => {
	const h = harness();
	const task = h.runner.run(request());
	await tick();
	t.mock.method(ToolArgumentProgress.prototype, "observe", () => { throw new Error("private provider text"); });
	h.children[0].emit({ type: "secret-token", prompt: "private prompt" });
	const done = await h.runner.waitFor(task.id);
	assert.equal(done.status, TASK_STATUS.FAILED);
	assert.equal(done.error, "[AGENT_RPC_EVENT_FAILED] stage=progress event=unknown");
});

test("JsonLines splits on LF only, tolerates CRLF, and skips lines that are not JSON", () => {
	const seen: unknown[] = [];
	const lines = new JsonLines((value) => seen.push(value));
	lines.push('{"a":1}\r\n{"b":"x y"}\nnot json\n{"c":');
	lines.push("3}\n");
	assert.deepEqual(seen, [{ a: 1 }, { b: "x y" }, { c: 3 }]);
});

test("AgentRunner runs a task end to end: prompt, deltas into the store, completion with the last answer", async () => {
	const { store, runner, children } = harness();
	const task = runner.run(request());
	assert.equal(task.status, TASK_STATUS.QUEUED);
	await tick();
	assert.equal(store.get(task.id)?.status, TASK_STATUS.RUNNING);
	const [child] = children;
	await tick();
	assert.deepEqual(children[0].written.map((command) => command.type), ["get_state", "prompt"]);
	assert.equal(children[0].written[1].message, "Map the repo");
	child.emit({ type: "tool_execution_start", toolCallId: "c1", toolName: "grep", args: {} });
	child.emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Found it" } });
	child.emit({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "Found it" }] }] });
	await tick();
	assert.equal(store.get(task.id)?.status, TASK_STATUS.RUNNING, "agent_end retains the latest answer while queued follow-up may still run");
	assert.equal(children[0].killed.length, 0, "the child remains available until Pi reports settlement");
	child.emit({ type: "agent_settled" });
	await tick();
	const finished = store.get(task.id);
	assert.equal(finished?.status, TASK_STATUS.COMPLETED);
	assert.equal(finished?.result, "Found it");
	assert.equal(finished?.toolCalls, 1);
	assert.equal(finished?.sessionPath, "/sessions/child.jsonl");
	assert.equal(finished?.label, "Map the repo");
	assert.ok(children[0].child.stdin.writableEnded, "the child is stopped via orderly shutdown once the answer is in");
	assert.equal(children[0].killed.length, 0, "no kill signals sent during orderly settlement");
	assert.equal(store.thread(task.id).items.length, 2);
	assert.equal((await runner.waitFor(task.id)).status, TASK_STATUS.COMPLETED);
});

test("AgentRunner waits for child exit after settlement before releasing its queue slot or finishing twice", async () => {
	const { store, runner, children, finishes } = harness({ maxConcurrency: 1, exitOnKill: false });
	const first = runner.run(request());
	const second = runner.run(request({ prompt: "Second" }));
	await tick();
	assert.equal(children.length, 1);
	children[0].emit({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "Answer" }] }] });
	await tick();
	assert.equal(store.get(first.id)?.status, TASK_STATUS.RUNNING, "agent_end ends one run, not the session");
	assert.equal(store.get(first.id)?.result, "Answer", "agent_end retains the final run output");
	assert.equal(store.get(second.id)?.status, TASK_STATUS.QUEUED, "the slot stays occupied until settlement");
	assert.deepEqual(finishes, []);
	children[0].emit({ type: "agent_settled" });
	await tick();
	assert.equal(store.get(first.id)?.status, TASK_STATUS.RUNNING, "terminal RPC state does not release a live process");
	assert.equal(store.get(second.id)?.status, TASK_STATUS.QUEUED);
	children[0].exit(0);
	await tick();
	await tick();
	assert.equal(store.get(first.id)?.status, TASK_STATUS.COMPLETED);
	assert.deepEqual(finishes, [first.id], "settlement delivers completion once");
	assert.equal(children.length, 2, "child exit releases the queue slot");
	children[0].emit({ type: "agent_settled" });
	await tick();
	assert.deepEqual(finishes, [first.id], "duplicate terminal events do not finalize twice");
});

test("AgentRunner queues beyond max concurrency and starts the next task when one finishes", async () => {
	const { store, runner, children } = harness({ maxConcurrency: 1 });
	const first = runner.run(request());
	const second = runner.run(request({ prompt: "Second" }));
	await tick();
	assert.equal(children.length, 1);
	assert.equal(store.get(second.id)?.status, TASK_STATUS.QUEUED);
	children[0].emit({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "First complete." }], stopReason: "stop" }] });
	await tick();
	assert.equal(store.get(first.id)?.status, TASK_STATUS.RUNNING, "the concurrency slot remains held through a queued follow-up");
	children[0].emit({ type: "agent_settled" });
	await tick();
	await tick();
	assert.equal(store.get(first.id)?.status, TASK_STATUS.COMPLETED);
	assert.equal(children.length, 2);
	assert.equal(store.get(second.id)?.status, TASK_STATUS.RUNNING);
});

test("AgentRunner requests orderly shutdown via stdin on settlement and does not send SIGTERM immediately (#1740)", async () => {
	const { store, runner, children } = harness({ exitOnKill: false });
	const task = runner.run(request());
	await tick();
	assert.equal(children.length, 1);
	children[0].emit({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "Done" }] }] });
	await tick();
	assert.equal(children[0].killed.length, 0);
	children[0].emit({ type: "agent_settled" });
	await tick();

	// Orderly shutdown must have requested stdin.end()
	assert.equal(children[0].child.stdin.writableEnded, true, "stdin must be ended on settlement to trigger Pi orderly shutdown");
	// Must NOT send SIGTERM immediately
	assert.deepEqual(children[0].killed, [], "SIGTERM must not be sent immediately upon settlement");
	// Task completion and cleanup in flight should be distinguishable
	assert.equal(store.get(task.id)?.lastStep, "cleaning up", "lastStep distinguishes in-flight cleanup");
	assert.equal(store.get(task.id)?.status, TASK_STATUS.RUNNING, "task waits for cleanup exit");

	// Child exits cleanly upon session_shutdown completion
	children[0].exit(0);
	await tick();
	await tick();
	assert.equal(store.get(task.id)?.status, TASK_STATUS.COMPLETED);
	assert.equal(store.get(task.id)?.lastStep, "done");
	assert.deepEqual(children[0].killed, [], "clean shutdown completes with zero kill signals sent");
});

test("AgentRunner allows delayed cleanup and cancels escalation after clean exit (#1740)", async () => {
	// EOF must be independent of kill behavior: this child honors signals but
	// needs time to finish asynchronous shutdown after its input closes.
	const { store, runner, children, timers, advance, finishes } = harness({ exitOnStdinEnd: false });
	const task = runner.run(request());
	await tick();
	children[0].emit({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "Done" }] }] });
	children[0].emit({ type: "agent_settled" });
	await tick();
	assert.equal(children[0].child.stdin.writableEnded, true);
	advance(2_000);
	await tick();
	assert.equal(store.get(task.id)?.status, TASK_STATUS.RUNNING);
	assert.equal(store.get(task.id)?.lastStep, "cleaning up");
	assert.deepEqual(children[0].killed, []);
	assert.deepEqual(finishes, []);
	children[0].exit(0);
	await tick();
	assert.equal((await runner.waitFor(task.id)).status, TASK_STATUS.COMPLETED);
	assert.equal(store.get(task.id)?.lastStep, "done");
	assert.deepEqual(finishes, [task.id]);
	assert.ok(timers.filter((timer) => timer.ms === 5_000).every((timer) => timer.cancelled));
	advance(5_000);
	await tick();
	assert.deepEqual(children[0].killed, []);
	assert.deepEqual(finishes, [task.id]);
});

test("AgentRunner escalates to SIGTERM and SIGKILL if orderly cleanup exceeds cleanupTimeoutMs (#1740)", async () => {
	const { store, runner, children, timers } = harness({ exitOnKill: false, cleanupTimeoutMs: 3000 });
	const task = runner.run(request());
	await tick();
	assert.equal(children.length, 1);
	children[0].emit({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "Done" }] }] });
	await tick();
	children[0].emit({ type: "agent_settled" });
	await tick();

	assert.equal(children[0].child.stdin.writableEnded, true);
	assert.deepEqual(children[0].killed, []);

	// Find the cleanup timeout timer (3000 ms) and trigger it
	const cleanupTimer = timers.find((timer) => !timer.cancelled && timer.ms === 3000);
	assert.ok(cleanupTimer, "cleanup timeout timer must be scheduled");
	cleanupTimer.fn();
	await tick();

	// Escalation has fired SIGTERM
	assert.deepEqual(children[0].killed, ["SIGTERM"]);

	// And termination grace timer (250 ms) is scheduled for SIGKILL
	const killTimer = timers.find((timer) => !timer.cancelled && timer.ms === 250);
	assert.ok(killTimer, "SIGKILL escalation timer must be scheduled");
	killTimer.fn();
	await tick();

	assert.deepEqual(children[0].killed, ["SIGTERM", "SIGKILL"]);
});

test("a child that reports a running background job drains one bounded window before the orderly shutdown", async () => {
	const { store, runner, children, timers, advance } = harness({ exitOnKill: false, drainTimeoutMs: 2_000, cleanupTimeoutMs: 3_000 });
	const task = runner.run(request({ agent: { ...explorer, tools: ["read", "bash_background"] }, env: { GENTLE_PI_BACKGROUND_SUBAGENTS: "on" } }));
	await tick();
	const child = children[0];
	child.message({ id: "j1", kind: "job", message: JSON.stringify({ running: 1, pending: true }) });
	assert.deepEqual(child.sent.at(-1), { id: "j1", kind: "ack", accepted: true });
	child.emit({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "waiting on CI" }] }] });
	child.emit({ type: "agent_settled" });
	await tick();

	// The drain holds the orderly shutdown open; nothing has been signalled yet.
	assert.equal(store.get(task.id)?.status, TASK_STATUS.RUNNING);
	assert.equal(store.get(task.id)?.lastStep, "draining background jobs");
	assert.equal(child.child.stdin.writableEnded, false, "stdin stays open while the job drains");
	assert.deepEqual(child.killed, []);
	const drainTimer = timers.find((timer) => !timer.cancelled && timer.ms === 2_000);
	assert.ok(drainTimer, "one bounded drain window is scheduled");

	// The bounded window expires: the ordinary orderly shutdown begins and escalates.
	advance(2_000);
	await tick();
	assert.ok(drainTimer!.cancelled);
	assert.equal(child.child.stdin.writableEnded, true, "the drain is bounded and ends by settling");
	const cleanupTimer = timers.find((timer) => !timer.cancelled && timer.ms === 3_000);
	assert.ok(cleanupTimer, "the ordinary cleanup window follows the drain");
	cleanupTimer!.fn();
	await tick();
	assert.deepEqual(child.killed, ["SIGTERM"]);
	const killTimer = timers.find((timer) => !timer.cancelled && timer.ms === 250);
	assert.ok(killTimer, "SIGKILL follows the drain like today");
	killTimer!.fn();
	await tick();
	assert.deepEqual(child.killed, ["SIGTERM", "SIGKILL"]);
});

test("a child job that finishes inside the drain ends it early and only one extension is allowed", async () => {
	const { store, runner, children, timers } = harness({ exitOnKill: false, drainTimeoutMs: 2_000, cleanupTimeoutMs: 3_000 });
	const task = runner.run(request({ agent: { ...explorer, tools: ["read", "bash_background"] }, env: { GENTLE_PI_BACKGROUND_SUBAGENTS: "on" } }));
	await tick();
	const child = children[0];
	child.message({ id: "j1", kind: "job", message: JSON.stringify({ running: 1, pending: true }) });
	child.emit({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "waiting" }] }] });
	child.emit({ type: "agent_settled" });
	await tick();
	const drainTimer = timers.find((timer) => !timer.cancelled && timer.ms === 2_000)!;
	assert.ok(drainTimer);

	child.message({ id: "j2", kind: "job", message: JSON.stringify({ running: 0, pending: false }) });
	await tick();
	assert.ok(drainTimer.cancelled, "the drain ends early when the child reports no running jobs");
	assert.equal(child.child.stdin.writableEnded, true);

	// A later report cannot open a second extension.
	const before = timers.filter((timer) => !timer.cancelled && timer.ms === 2_000).length;
	child.message({ id: "j3", kind: "job", message: JSON.stringify({ running: 1, pending: true }) });
	await tick();
	assert.equal(timers.filter((timer) => !timer.cancelled && timer.ms === 2_000).length, before, "no unbounded re-drain after the first extension");
});

test("a job frame that is not a valid child state is refused and does not open a drain", async () => {
	const { runner, children, timers } = harness({ exitOnKill: false, drainTimeoutMs: 2_000 });
	runner.run(request({ agent: { ...explorer, tools: ["read", "bash_background"] }, env: { GENTLE_PI_BACKGROUND_SUBAGENTS: "on" } }));
	await tick();
	const child = children[0];
	child.message({ id: "j1", kind: "job", message: "not json" });
	assert.deepEqual(child.sent.at(-1), { id: "j1", kind: "ack", accepted: false, error: "invalid child job state" });
	child.emit({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "done" }] }] });
	child.emit({ type: "agent_settled" });
	await tick();
	assert.equal(child.child.stdin.writableEnded, true, "an unparseable job report does not delay settlement");
	assert.equal(timers.filter((timer) => !timer.cancelled && timer.ms === 2_000).length, 0);
});

test("orderly cleanup escalation retains the full exit confirmation deadline after SIGKILL (#1740)", async () => {
	let groupAlive = true;
	const { store, runner, children, timers, advance } = harness({
		exitOnKill: false,
		pid: 42,
		cleanupTimeoutMs: 5_000,
		process: {
			platform: "linux",
			kill: () => {
				if (!groupAlive) throw Object.assign(new Error(), { code: "ESRCH" });
				return true;
			},
		},
	});
	const task = runner.run(request());
	await tick();
	assert.equal(children.length, 1);
	children[0].emit({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "Done" }] }] });
	await tick();
	children[0].emit({ type: "agent_settled" });
	await tick();

	// Advance time by the cleanup window (5000 ms)
	const cleanupTimer = timers.find((t) => !t.cancelled && t.ms === 5_000);
	assert.ok(cleanupTimer, "cleanup timeout timer must be scheduled");
	advance(5_000);
	await tick();

	// Advance time by termination grace (250 ms)
	const killTimer = timers.find((t) => !t.cancelled && t.ms === 250);
	assert.ok(killTimer, "SIGKILL timer must be scheduled");
	advance(250);
	await tick();

	// After SIGKILL, confirmGroupExit checks the process group. Because cleanupDeadlineAt was set
	// at SIGKILL time, it must NOT immediately fail with capacity quarantined!
	assert.equal(store.get(task.id)?.status, TASK_STATUS.RUNNING, "must not prematurely quarantine after cleanup window");
	const probeTimer = timers.find((t) => !t.cancelled && t.ms === 25);
	assert.ok(probeTimer, "exit confirmation polling timer must be scheduled");

	// If the group exits during the confirmation window:
	groupAlive = false;
	children[0].exit(0);
	advance(25);
	await tick();

	assert.equal(store.get(task.id)?.status, TASK_STATUS.COMPLETED);
	assert.equal(store.get(task.id)?.error, null);
});

test("AgentRunner classifies terminal assistant outcomes only after settlement", async () => {
	const scenarios = [
		{ name: "error", messages: [{ role: "assistant", content: [], stopReason: "error", errorMessage: "WebSocket error: secret=never-copy" }], status: TASK_STATUS.FAILED, error: /assistant reported an error/ },
		{ name: "aborted", messages: [{ role: "assistant", content: [], stopReason: "aborted" }], status: TASK_STATUS.FAILED, error: /assistant aborted/ },
		{ name: "empty", messages: [{ role: "assistant", content: [], stopReason: "stop" }], status: TASK_STATUS.FAILED, error: /no final report/ },
		{ name: "success", messages: [{ role: "assistant", content: [{ type: "text", text: "final report" }], stopReason: "stop" }], status: TASK_STATUS.COMPLETED, error: null },
	] as const;
	for (const scenario of scenarios) {
		const { store, runner, children } = harness();
		const task = runner.run(request());
		await tick();
		children[0].emit({ type: "agent_end", messages: scenario.messages });
		assert.equal(store.get(task.id)?.status, TASK_STATUS.RUNNING, `${scenario.name} stays running until settlement`);
		children[0].emit({ type: "agent_settled" });
		const finished = await runner.waitFor(task.id);
		assert.equal(finished.status, scenario.status, scenario.name);
		if (scenario.error) assert.match(finished.error ?? "", scenario.error);
		else assert.equal(finished.result, "final report");
		assert.equal(JSON.stringify(finished).includes("never-copy"), false, `${scenario.name} never copies the secret`);
	}
});

// #3027: the terminal failure names the provider's own cause, sanitized and bounded.
test("AgentRunner fails a provider error with its sanitized cause, never its secrets (#3027)", async () => {
	const cases = [
		["WebSocket error: read ECONNRESET secret=never-copy", "assistant reported an error (network): WebSocket error: read ECONNRESET secret=[redacted]"],
		["503 Service Unavailable", "assistant reported an error (provider_unavailable): 503 Service Unavailable"],
		["413 request too large for https://api.example/v1?key=never-copy", "assistant reported an error (invalid_request): 413 request too large for [url]"],
	] as const;
	for (const [errorMessage, expected] of cases) {
		const { runner, children } = harness();
		const task = runner.run(request());
		await tick();
		children[0].emit({ type: "agent_end", messages: [{ role: "assistant", content: [], stopReason: "error", errorMessage }] });
		children[0].emit({ type: "agent_settled" });
		const finished = await runner.waitFor(task.id);
		assert.equal(finished.status, TASK_STATUS.FAILED);
		assert.equal(finished.error, expected);
		assert.equal(JSON.stringify(finished).includes("never-copy"), false);
	}
});

test("AgentRunner clears an earlier answer after a later error, but permits a successful retry before settlement", async () => {
	const first = harness();
	const failedTask = first.runner.run(request());
	await tick();
	first.children[0].emit({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "stale success" }], stopReason: "stop" }] });
	first.children[0].emit({ type: "agent_end", messages: [{ role: "assistant", content: [], stopReason: "error", errorMessage: "provider detail must not persist" }] });
	first.children[0].emit({ type: "agent_settled" });
	const failed = await first.runner.waitFor(failedTask.id);
	assert.equal(failed.status, TASK_STATUS.FAILED);
	assert.equal(failed.result, null, "a later error must not report stale successful text");

	const retry = harness();
	const retryTask = retry.runner.run(request());
	await tick();
	retry.children[0].emit({ type: "agent_end", messages: [{ role: "assistant", content: [], stopReason: "error" }] });
	retry.children[0].emit({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "retry report" }], stopReason: "stop" }] });
	retry.children[0].emit({ type: "agent_settled" });
	const recovered = await retry.runner.waitFor(retryTask.id);
	assert.equal(recovered.status, TASK_STATUS.COMPLETED);
	assert.equal(recovered.result, "retry report");
});

test("AgentRunner fails if the child exits after agent_end but before agent_settled", async () => {
	const { store, runner, children } = harness();
	const task = runner.run(request());
	await tick();
	children[0].emit({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "partial answer" }] }] });
	await tick();
	children[0].exit(0);
	await tick();
	assert.equal(store.get(task.id)?.status, TASK_STATUS.FAILED);
	assert.match(store.get(task.id)?.error ?? "", /before agent_settled/);
	assert.equal(store.get(task.id)?.result, "partial answer", "the final observed answer remains available for diagnostics");
});

for (const [platform, detached] of [["win32", false], ["linux", true]] as const) test(`AgentRunner selects detached=${detached} for ${platform} without changing the launch contract`, async () => {
	const store = new TaskStore();
	const launches: Array<{ command: string; args: string[]; options: Parameters<RunnerDeps["spawn"]>[2] }> = [];
	const child = fakeChild();
	const runner = new AgentRunner(store, { maxConcurrency: 1, stallTimeoutMs: 1_000 }, {
		spawn: (command, args, options) => {
			launches.push({ command, args, options });
			return child.child;
		},
		now: () => 1,
		schedule: () => () => {},
		pi: { command: "pi-fixture", args: ["--from-host"] },
		process: { platform, kill: () => {} },
	}, { askUser: async () => ({ cancelled: true }) });
	const task = runner.run(request({ env: { PATH: "/fixture", KEEP: "yes" } }));
	await tick();
	const ownedIpc = launches[0]?.options.env.GENTLE_PI_AGENTS_OWNED_IPC;
	assert.match(ownedIpc ?? "", /^\d+-[a-z0-9]+$/, "the runner creates an opaque owned-IPC marker");
	const scratch = launches[0]?.options.env.TMPDIR;
	assert.match(basename(scratch ?? ""), /^ga[A-Za-z0-9]{6}$/, "the child gets its own TMPDIR");
	const scratchEnv = platform === "win32" ? { TMPDIR: scratch, TMP: scratch, TEMP: scratch } : { TMPDIR: scratch };
	assert.deepEqual(launches, [{
		command: "pi-fixture",
		args: ["--from-host", "--mode", "rpc", "--session-dir", "/sessions", "--model", "openai-codex/gpt-5.6-terra:high", "--tools", "read,grep,subagent_parent_message", "--append-system-prompt", "You map things."],
		options: { cwd: "/repo", env: { PATH: "/fixture", KEEP: "yes", GENTLE_PI_AGENTS_CHILD: "1", GENTLE_PI_AGENTS_OWNED_IPC: ownedIpc, [REQUESTED_TOOLS_ENV]: "read,grep,subagent_parent_message", ...scratchEnv }, detached, windowsHide: true, stdio: ["pipe", "pipe", "pipe", "ipc"] },
	}]);
	child.emit({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "platform checked" }], stopReason: "stop" }] });
	child.emit({ type: "agent_settled" });
	assert.equal((await runner.waitFor(task.id)).status, TASK_STATUS.COMPLETED);
});

test("AgentRunner strips the interactive-host signal from every spawned child env", async () => {
	const { runner, spawnOptions } = harness();
	const mixed = { Gentle_Shell_Gpui_Git_Owner: "1", Gentle_Shell_Interactive_Host: "1" };
	runner.run(request({ env: { PATH: "/fixture", [INTERACTIVE_HOST_ENV]: "1", GENTLE_SHELL_GPUI_GIT_OWNER: "1", ...mixed } }));
	await tick();

	assert.equal(spawnOptions[0]?.env[INTERACTIVE_HOST_ENV], undefined, "subagent children never see the interactive-host signal");
	assert.equal(spawnOptions[0]?.env.GENTLE_SHELL_GPUI_GIT_OWNER, undefined);
	for (const key of Object.keys(mixed)) assert.equal(spawnOptions[0]?.env[key], process.platform === "win32" ? undefined : "1");
	assert.equal(spawnOptions[0]?.env.PATH, "/fixture", "unrelated inherited env is preserved");
});

function ipcCleanupHarness(connected: boolean | undefined) {
	const child = fakeChild({ exitOnKill: false });
	const disconnectListeners: Array<(...args: unknown[]) => void> = [];
	const originalOn = child.child.on as unknown as (event: string, listener: (...args: unknown[]) => void) => unknown;
	child.child.on = ((event: string, listener: (...args: unknown[]) => void) => {
		if (event === "disconnect") disconnectListeners.push(listener);
		return originalOn(event, listener);
	}) as ChildLike["on"];
	child.child.connected = connected;
	let resolveAnswer!: (answer: { cancelled: true }) => void;
	const answer = new Promise<{ cancelled: true }>((resolve) => { resolveAnswer = resolve; });
	const runner = new AgentRunner(new TaskStore(), { maxConcurrency: 1, stallTimeoutMs: 1_000 }, {
		spawn: () => child.child,
		now: () => 1,
		schedule: () => () => {},
		pi: { command: "pi", args: [] },
	}, { askUser: async () => answer });
	return {
		child,
		runner,
		resolveAnswer,
		emitNativeDisconnect: () => {
			assert.equal(disconnectListeners.length, 1, "the runner listens for the native disconnect event");
			disconnectListeners[0]();
		},
	};
}

test("AgentRunner primary IPC cleanup respects native connection state", async () => {
	for (const scenario of [
		{ name: "connected=false finalize", connected: false, ending: "finalize", expectedDisconnects: 0, reentrant: false },
		{ name: "connected=false cancel", connected: false, ending: "cancel", expectedDisconnects: 0, reentrant: false },
		{ name: "connected=true reentrant cleanup", connected: true, ending: "cancel", expectedDisconnects: 1, reentrant: true },
		{ name: "partial fake without connected", connected: undefined, ending: "cancel", expectedDisconnects: 1, reentrant: false },
	] as const) {
		const h = ipcCleanupHarness(scenario.connected);
		const task = h.runner.run(request());
		await tick();
		h.child.emit({ type: "extension_ui_request", id: "pending", method: "confirm", title: "Pending?" });
		await tick();
		h.emitNativeDisconnect();
		if (scenario.reentrant) h.emitNativeDisconnect();
		assert.equal(h.child.disconnects, scenario.expectedDisconnects, `${scenario.name}: native disconnect does not duplicate the physical close`);
		h.resolveAnswer({ cancelled: true });
		await tick();
		assert.equal(h.child.written.filter((command) => command.type === "extension_ui_response").length, 1, `${scenario.name}: IPC closure does not suppress the independent live RPC UI response`);
		if (scenario.ending === "finalize") {
			h.child.emit({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" }] });
			h.child.emit({ type: "agent_settled" });
			h.child.exit(0);
			assert.equal((await h.runner.waitFor(task.id)).status, TASK_STATUS.COMPLETED, `${scenario.name}: later finalization remains intact`);
		} else {
			h.runner.cancel(task.id);
			h.child.exit(0);
			assert.equal((await h.runner.waitFor(task.id)).status, TASK_STATUS.CANCELLED, `${scenario.name}: later cancellation remains intact`);
		}
		assert.equal(h.child.disconnects, scenario.expectedDisconnects, `${scenario.name}: later cleanup remains idempotent`);
	}
});

test("AgentRunner retains permission broker fd3 and assigns messaging IPC to fd4", async () => {
	const { runner, children, spawnOptions } = harness();
	const task = runner.run(request({ authorizeParentStandingReviewPermission: () => true }));
	await tick();
	const launch = spawnOptions[0];
	const permissionChannelStdio = process.platform === "win32" ? "overlapped" : "pipe";
	assert.match(launch?.env.GENTLE_PI_AGENTS_OWNED_IPC ?? "", /^\d+-[a-z0-9]+$/, "the owned-IPC marker has the runner's opaque shape");
	const scratch = launch?.env.TMPDIR;
	const scratchEnv = process.platform === "win32" ? { TMPDIR: scratch, TMP: scratch, TEMP: scratch } : { TMPDIR: scratch };
	assert.deepEqual(launch?.env, { GENTLE_PI_AGENTS_CHILD: "1", GENTLE_PI_AGENTS_OWNED_IPC: launch?.env.GENTLE_PI_AGENTS_OWNED_IPC, GENTLE_PI_AGENTS_PARENT_PERMISSION_FD: "3", [REQUESTED_TOOLS_ENV]: "read,grep,subagent_parent_message", ...scratchEnv });
	assert.match(basename(launch?.env.TMPDIR ?? ""), /^ga[A-Za-z0-9]{6}$/);
	assert.deepEqual(launch?.stdio, ["pipe", "pipe", "pipe", permissionChannelStdio, "ipc"]);
	assert.equal(launch?.stdio?.length, 5);
	children[0].emit({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "channel checked" }], stopReason: "stop" }] });
	children[0].emit({ type: "agent_settled" });
	assert.equal((await runner.waitFor(task.id)).status, TASK_STATUS.COMPLETED);
});

test("AgentRunner platform matrix scopes permission fd3 transport", async () => {
	for (const platform of ["win32", "linux", "darwin"] as const) {
		for (const eligible of [false, true]) {
			const launches: Array<Parameters<RunnerDeps["spawn"]>[2]> = [];
			const child = fakeChild();
			const runner = new AgentRunner(new TaskStore(), { maxConcurrency: 1, stallTimeoutMs: 1_000 }, {
				spawn: (_command, _args, options) => {
					launches.push(options);
					return child.child;
				},
				now: () => 1,
				schedule: () => () => {},
				pi: { command: "pi-fixture", args: [] },
				process: { platform, kill: () => {} },
			}, { askUser: async () => ({ cancelled: true }) });
			const task = runner.run(request({ authorizeParentStandingReviewPermission: eligible ? () => true : undefined }));
			await tick();
			const launch = launches[0];
			assert.ok(launch, `${platform} ${eligible ? "eligible" : "ineligible"} child launches`);
			assert.equal(launch.windowsHide, true, `${platform} children hide console windows regardless of permission eligibility`);
			assert.equal(launch.detached, platform !== "win32", "only non-Windows children use detached process groups");
			assert.equal(launch.env.GENTLE_PI_AGENTS_PARENT_PERMISSION_FD, eligible ? "3" : undefined, "only eligible children receive the fd3 marker");
			assert.deepEqual(launch.stdio, eligible ? ["pipe", "pipe", "pipe", platform === "win32" ? "overlapped" : "pipe", "ipc"] : ["pipe", "pipe", "pipe", "ipc"]);
			assert.equal(launch.stdio?.indexOf("ipc"), eligible ? 4 : 3, "messaging IPC follows fd3 only for eligible children");
			runner.cancel(task.id);
		}
	}
});

test("AgentRunner answers dialogs through askUser in task mode and cancels them in background mode", async () => {
	const { store, runner, children, asks } = harness({ answer: { confirmed: true } });
	const task = runner.run(request());
	const background = runner.run(request({ mode: AGENT_MODE.BACKGROUND }));
	await tick();
	children[0].emit({ type: "extension_ui_request", id: "u1", method: "confirm", title: "Delete?" });
	children[1].emit({ type: "extension_ui_request", id: "u2", method: "select", title: "Pick", options: ["a"] });
	children[1].emit({ type: "extension_ui_request", id: "u3", method: "notify", message: "hi" });
	await tick();
	await tick();
	assert.deepEqual(asks, [{ taskId: task.id, method: "confirm" }]);
	assert.deepEqual(children[0].written.at(-1), { type: "extension_ui_response", id: "u1", confirmed: true });
	assert.deepEqual(children[1].written.at(-1), { type: "extension_ui_response", id: "u2", cancelled: true });
	assert.equal(store.get(background.id)?.status, TASK_STATUS.RUNNING);
	assert.equal(store.get(task.id)?.status, TASK_STATUS.RUNNING, "answered questions do not leave the task waiting");
});

// #3612 S1: the outside-path confirmation of a background child reaches the host,
// which shows it when it has a UI; the child waits for the answer.
test("AgentRunner relays a background child's outside-path confirmation through askUser and still cancels its other dialogs", async () => {
	const { runner, children, asks } = harness({ answer: { confirmed: true } });
	const background = runner.run(request({ mode: AGENT_MODE.BACKGROUND }));
	await tick();
	children[0].emit({ type: "extension_ui_request", id: "path", method: "confirm", title: "Allow access outside the session worktree?", message: "read: /outside/notes.md" });
	children[0].emit({ type: "extension_ui_request", id: "other", method: "confirm", title: "Delete?" });
	await tick();
	await tick();
	assert.deepEqual(asks, [{ taskId: background.id, method: "confirm" }]);
	const responses = children[0].written.filter((command) => command.type === "extension_ui_response");
	assert.deepEqual(responses.find((command) => command.id === "path"), { type: "extension_ui_response", id: "path", confirmed: true });
	assert.deepEqual(responses.find((command) => command.id === "other"), { type: "extension_ui_response", id: "other", cancelled: true });
	runner.cancel(background.id);
});

test("AgentRunner relays for a background child only a confirm with the exact outside-path title (#3612)", async () => {
	const { runner, children, asks } = harness({ answer: { confirmed: true } });
	const background = runner.run(request({ mode: AGENT_MODE.BACKGROUND }));
	await tick();
	const lookalikes: Array<[string, Record<string, unknown>]> = [
		["select", { method: "select", title: PATH_CONSENT_TITLE, options: ["Yes", "No"] }],
		["input", { method: "input", title: PATH_CONSENT_TITLE }],
		["editor", { method: "editor", title: PATH_CONSENT_TITLE }],
		["glyph", { method: "confirm", title: `❀ ${PATH_CONSENT_TITLE}` }],
		["trailing", { method: "confirm", title: `${PATH_CONSENT_TITLE} ` }],
		["lowercase", { method: "confirm", title: PATH_CONSENT_TITLE.toLowerCase() }],
		["untitled", { method: "confirm" }],
	];
	children[0].emit({ type: "extension_ui_request", id: "exact", method: "confirm", title: PATH_CONSENT_TITLE, message: "read: /outside/notes.md" });
	for (const [id, ask] of lookalikes) children[0].emit({ type: "extension_ui_request", id, message: "read: /outside/notes.md", ...ask });
	await tick();
	await tick();
	assert.deepEqual(asks, [{ taskId: background.id, method: "confirm" }]);
	const responses = children[0].written.filter((command) => command.type === "extension_ui_response");
	assert.deepEqual(responses.find((command) => command.id === "exact"), { type: "extension_ui_response", id: "exact", confirmed: true });
	for (const [id] of lookalikes) assert.deepEqual(responses.find((command) => command.id === id), { type: "extension_ui_response", id, cancelled: true }, id);
	runner.cancel(background.id);
});

test("AgentRunner cancels a relayed outside-path confirmation when askUser throws, and answers nothing after the task is cancelled (#3612)", async () => {
	const children: FakeChild[] = [];
	let answer!: (value: { confirmed: boolean }) => void;
	const askUser: RunnerHooks["askUser"] = async (_taskId, ask) => {
		if (ask.id === "throws") throw new Error("fixture UI failed");
		return new Promise((resolve) => { answer = resolve; });
	};
	const runner = new AgentRunner(new TaskStore(), { maxConcurrency: 2, stallTimeoutMs: 10_000 }, {
		spawn: () => { const fake = fakeChild(); children.push(fake); return fake.child; },
		now: () => 1,
		schedule: () => () => {},
		pi: { command: "pi", args: [] },
	}, { askUser });
	const failing = runner.run(request({ mode: AGENT_MODE.BACKGROUND }));
	const cancelled = runner.run(request({ mode: AGENT_MODE.BACKGROUND }));
	await tick();
	children[0].emit({ type: "extension_ui_request", id: "throws", method: "confirm", title: PATH_CONSENT_TITLE });
	children[1].emit({ type: "extension_ui_request", id: "pending", method: "confirm", title: PATH_CONSENT_TITLE });
	await tick();
	await tick();
	const responses = (child: FakeChild) => child.written.filter((command) => command.type === "extension_ui_response");
	assert.deepEqual(responses(children[0]), [{ type: "extension_ui_response", id: "throws", cancelled: true }]);
	assert.deepEqual(responses(children[1]), [], "the child waits while the human decides");
	runner.cancel(cancelled.id);
	await tick();
	answer({ confirmed: true });
	await tick();
	await tick();
	assert.deepEqual(responses(children[1]), [], "a cancelled task gets no late answer");
	runner.cancel(failing.id);
});

test("AgentRunner cancels and fails when the child exits early", async () => {
	const { store, runner, children } = harness({ maxConcurrency: 3 });
	const cancelled = runner.run(request());
	const crashed = runner.run(request());
	await tick();
	runner.cancel(cancelled.id);
	await tick();
	assert.equal(store.get(cancelled.id)?.status, TASK_STATUS.CANCELLED);
	assert.ok(children[0].written.some((command) => command.type === "abort"));
	children[1].exit(1);
	await tick();
	assert.equal(store.get(crashed.id)?.status, TASK_STATUS.FAILED);
	assert.match(store.get(crashed.id)?.error ?? "", /exited with code 1/);
	assert.ok(runner.steer(cancelled.id, "x") === false, "a finished task cannot be steered");
});

test("AgentRunner has no total-duration watchdog but keeps active work alive and times out true silence", async () => {
	const { store, runner, children, timers } = harness();
	const task = runner.run(request({ mode: AGENT_MODE.BACKGROUND }));
	await tick();
	assert.deepEqual(timers.filter((timer) => !timer.cancelled).map((timer) => timer.ms), [10_000], "only the inactivity watchdog is scheduled");
	const initialStall = timers[0];
	children[0].emit({ type: "response", id: "r1", success: true });
	await tick();
	assert.equal(initialStall.cancelled, true, "every child RPC event, including a response, re-arms the inactivity watchdog");
	const afterResponse = timers.filter((timer) => timer.ms === 10_000 && !timer.cancelled).at(-1);
	assert.ok(afterResponse);
	children[0].emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "still working" } });
	await tick();
	assert.equal(afterResponse!.cancelled, true, "normalized task progress re-arms the inactivity watchdog");
	assert.equal(store.get(task.id)?.status, TASK_STATUS.RUNNING, "ongoing RPC activity keeps a long-running task active");
	const stall = timers.filter((timer) => timer.ms === 10_000 && !timer.cancelled).at(-1);
	assert.ok(stall);
	stall.fn();
	await tick();
	assert.equal(store.get(task.id)?.status, TASK_STATUS.TIMED_OUT);
	assert.match(store.get(task.id)?.error ?? "", /stalled/);
});

test("an announced tool call in flight arms the tool ceiling and names the tool when it fires", async () => {
	const h = harness({ stallTimeoutMs: FOUR_MIN_MS, toolStallTimeoutMs: 30 * 60_000 });
	const task = h.runner.run(request());
	await tick();
	h.children[0].emit({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "pnpm test" } });
	await tick();
	assert.equal(h.store.get(task.id)?.lastStep, "bash");
	assert.equal(h.timers.filter((timer) => timer.ms === FOUR_MIN_MS && !timer.cancelled).length, 0, "the idle budget no longer bounds a task with a tool in flight");
	const toolTimer = h.timers.filter((timer) => timer.ms === 30 * 60_000 && !timer.cancelled).at(-1);
	assert.ok(toolTimer, "an in-flight tool call arms the tool ceiling");
	toolTimer!.fn();
	await tick();
	assert.equal(h.store.get(task.id)?.status, TASK_STATUS.TIMED_OUT);
	assert.equal(h.store.get(task.id)?.error, 'stalled for 30 min with tool "bash" still running after: bash');
});

test("a finished tool call returns the task to the idle silence budget", async () => {
	const h = harness({ stallTimeoutMs: FOUR_MIN_MS, toolStallTimeoutMs: 30 * 60_000 });
	const task = h.runner.run(request());
	await tick();
	h.children[0].emit({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "pnpm test" } });
	await tick();
	h.children[0].emit({ type: "tool_execution_end", toolCallId: "t1", isError: false });
	await tick();
	assert.equal(h.timers.filter((timer) => timer.ms === 30 * 60_000 && !timer.cancelled).length, 0, "a finished tool is back on the idle budget");
	const idle = h.timers.filter((timer) => timer.ms === FOUR_MIN_MS && !timer.cancelled).at(-1);
	assert.ok(idle, "tool_end re-arms the idle budget");
	idle!.fn();
	await tick();
	assert.equal(h.store.get(task.id)?.status, TASK_STATUS.TIMED_OUT);
	assert.equal(h.store.get(task.id)?.error, "stalled for 4 min after: bash");
});

test("ignored non-dialog UI traffic does not renew the idle silence budget", async () => {
	const h = harness({ stallTimeoutMs: FOUR_MIN_MS, toolStallTimeoutMs: 30 * 60_000 });
	const task = h.runner.run(request());
	await tick();
	const armed = h.timers.at(-1);
	assert.ok(armed, "launch arms the idle silence budget");
	assert.equal(armed!.ms, FOUR_MIN_MS);
	// Fire-and-forget UI notifications normalize to zero task events and prove
	// only that the transport is alive; they must not postpone the silence bound.
	h.children[0].emit({ type: "extension_ui_request", id: "u1", method: "setStatus", statusKey: "fixture", statusText: "idle" });
	h.children[0].emit({ type: "extension_ui_request", id: "u2", method: "notify", message: "still here" });
	await tick();
	assert.equal(armed!.cancelled, false, "ignored UI traffic must not cancel the armed silence budget");
	assert.equal(h.timers.filter((timer) => !timer.cancelled && timer.ms === FOUR_MIN_MS).length, 1, "no replacement timer is scheduled for ignored UI traffic");
	assert.equal(h.timers.filter((timer) => timer.ms === 30 * 60_000).length, 0, "ignored UI traffic never earns the tool ceiling");
	armed!.fn();
	await tick();
	assert.equal(h.store.get(task.id)?.status, TASK_STATUS.TIMED_OUT);
	assert.equal(h.store.get(task.id)?.error, "stalled for 4 min after: prompt accepted; no first run event received for model: openai-codex/gpt-5.6-terra");
});

test("an unrecognized RPC object does not renew the idle silence budget", async () => {
	const h = harness({ stallTimeoutMs: FOUR_MIN_MS });
	const task = h.runner.run(request());
	await tick();
	const armed = h.timers.at(-1);
	assert.ok(armed);
	h.children[0].emit({ type: "some_future_event", payload: { nested: true } });
	await tick();
	assert.equal(armed!.cancelled, false, "an unknown object is not progress");
	assert.equal(h.timers.filter((timer) => !timer.cancelled).length, 1);
	armed!.fn();
	await tick();
	assert.equal(h.store.get(task.id)?.status, TASK_STATUS.TIMED_OUT);
});

test("a blocking child dialog still re-arms the idle silence budget", async () => {
	const h = harness({ stallTimeoutMs: FOUR_MIN_MS, answer: { confirmed: true } });
	h.runner.run(request());
	await tick();
	const armed = h.timers.at(-1);
	assert.ok(armed);
	h.children[0].emit({ type: "extension_ui_request", id: "u1", method: "confirm", title: "Continue?" });
	await tick();
	assert.equal(armed!.cancelled, true, "a dialog the parent must answer is meaningful activity");
	assert.equal(h.asks.length, 1);
});

test("the tool ceiling holds while any announced tool call is still in flight", async () => {
	const h = harness({ stallTimeoutMs: FOUR_MIN_MS, toolStallTimeoutMs: 30 * 60_000 });
	h.runner.run(request());
	await tick();
	h.children[0].emit({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "pnpm test" } });
	await tick();
	h.children[0].emit({ type: "tool_execution_start", toolCallId: "t2", toolName: "bash", args: { command: "pnpm run typecheck" } });
	await tick();
	h.children[0].emit({ type: "tool_execution_end", toolCallId: "t1", isError: false });
	await tick();
	assert.ok(h.timers.filter((timer) => timer.ms === 30 * 60_000 && !timer.cancelled).length > 0, "a second tool still in flight keeps the tool ceiling");
	assert.equal(h.timers.filter((timer) => timer.ms === FOUR_MIN_MS && !timer.cancelled).length, 0);
	h.children[0].emit({ type: "tool_execution_end", toolCallId: "t2", isError: false });
	await tick();
	assert.ok(h.timers.filter((timer) => timer.ms === FOUR_MIN_MS && !timer.cancelled).length > 0, "ending the last tool returns to the idle budget");
});

test("AgentRunner.cancelAll stops every queued and running task", async () => {
	const { store, runner, children } = harness({ maxConcurrency: 1 });
	const running = runner.run(request());
	const queued = runner.run(request());
	await tick();
	assert.equal(runner.cancelAll(), 2);
	await tick();
	assert.equal(store.get(running.id)?.status, TASK_STATUS.CANCELLED);
	assert.equal(store.get(queued.id)?.status, TASK_STATUS.CANCELLED);
	assert.deepEqual(children[0].killed, ["SIGTERM"]);
	assert.equal(children.length, 1, "nothing else starts after cancelAll");
});

test("AgentRunner fails only the task when the child cannot start, and the queue moves on", async () => {
	const { store, runner, children, timers } = harness({ maxConcurrency: 1 });
	const broken = runner.run(request());
	const next = runner.run(request({ prompt: "After" }));
	await tick();
	children[0].fail("spawn pi ENOENT");
	await tick();
	assert.equal(store.get(broken.id)?.status, TASK_STATUS.FAILED);
	assert.match(store.get(broken.id)?.error ?? "", /could not start pi: spawn pi ENOENT/);
	assert.equal((await runner.waitFor(broken.id)).status, TASK_STATUS.FAILED, "waiters settle");
	await tick();
	assert.equal(children.length, 2, "the next queued task starts");
	assert.equal(store.get(next.id)?.status, TASK_STATUS.RUNNING);
	assert.ok(timers.filter((timer) => timer.ms === 10_000).some((timer) => timer.cancelled), "the failed task's inactivity watchdog is cancelled");
});

test("AgentRunner turns a synchronous spawn exception into a failed task", async () => {
	const store = new TaskStore();
	const runner = new AgentRunner(store, { maxConcurrency: 1, stallTimeoutMs: 1000 }, {
		spawn: () => {
			throw new Error("ENOENT: pi not found");
		},
		now: () => 1,
		schedule: () => () => {},
		pi: { command: "missing-pi", args: [] },
	}, { askUser: async () => ({ cancelled: true }) });
	const task = runner.run(request());
	const finished = await runner.waitFor(task.id);
	assert.equal(finished.status, TASK_STATUS.FAILED);
	assert.match(finished.error ?? "", /could not start pi: ENOENT/);
});

for (const lateEvents of [false, true]) test(`AgentRunner releases quarantined capacity only on proven exit (late events: ${lateEvents})`, async () => {
	const store = new TaskStore();
	const timers: Array<{ fn: () => void; ms: number; cancelled: boolean }> = [];
	let now = 0;
	let groupGone = false;
	let launches = 0;
	let asks = 0;
	const finishes: string[] = [];
	const observations: Parameters<NonNullable<RunnerHooks["onFinish"]>>[1][] = [];
	let resolveAnswer!: (answer: { value: string }) => void;
	const answer = new Promise<{ value: string }>((resolve) => { resolveAnswer = resolve; });
	const child = fakeChild({ exitOnKill: false, pid: 71 });
	const runner = new AgentRunner(store, { maxConcurrency: 1, stallTimeoutMs: 10_000 }, {
		spawn: () => { launches += 1; return launches === 1 ? child.child : fakeChild().child; },
		now: () => now,
		schedule: (fn, ms) => {
			const timer = { fn, ms, cancelled: false };
			timers.push(timer);
			return () => { timer.cancelled = true; };
		},
		pi: { command: "pi", args: [] },
		process: { platform: "linux", kill: (_pid, signal) => {
			if (signal === 0) throw Object.assign(new Error("group probe"), { code: groupGone ? "ESRCH" : "EPERM" });
		} },
	}, { askUser: async () => { asks += 1; return answer; }, onFinish: (task, snapshot) => { finishes.push(task.id); observations.push(snapshot); } });
	const first = runner.run(request({ collectResponseObservations: true }));
	const second = runner.run(request({ prompt: "queued" }));
	await tick();
	const waiter = runner.waitFor(first.id);
	child.emit({ type: "message_end", message: { role: "assistant", stopReason: "aborted", usage: { input: 3 } } });
	if (lateEvents) child.emit({ type: "extension_ui_request", id: "early", method: "input", title: "Pending?" });
	runner.cancel(first.id);
	const grace = timers.find((timer) => timer.ms === 250);
	assert.ok(grace);
	grace.fn();
	now = 2_000;
	const check = timers.filter((timer) => timer.ms === 25).at(-1);
	assert.ok(check);
	check.fn();
	await tick();
	assert.equal(store.get(first.id)?.status, TASK_STATUS.FAILED);
	assert.equal((await waiter).status, TASK_STATUS.FAILED);
	assert.match(store.get(first.id)?.error ?? "", /cleanup unconfirmed/);
	assert.equal(observations.length, 1);
	assert.equal(observations[0]?.agentSettled, false);
	assert.equal(observations[0]?.responses.length, 1);
	assert.equal(store.get(second.id)?.status, TASK_STATUS.QUEUED, "the unconfirmed group retains its capacity");
	assert.equal(timers.filter((timer) => timer.ms === 25 && !timer.cancelled).length, 0, "confirmation polling stops at its deadline");
	const finished = structuredClone(store.get(first.id));
	if (lateEvents) {
		const thread = structuredClone(store.thread(first.id));
		const timerCount = timers.length;
		const writes = child.written.length;
		resolveAnswer({ value: "too late" });
		await tick();
		child.emit({ type: "extension_ui_request", id: "late", method: "input", title: "Reopen?" });
		child.emit({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "late result" }] }] });
		child.emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "late" } });
		child.emit({ type: "agent_settled" });
		await tick();
		assert.equal(asks, 1, "late dialogs must not reopen");
		assert.equal(child.written.length, writes, "pending answers must not reach a terminal child");
		assert.equal(timers.length, timerCount, "late activity must not rearm the stall watchdog");
		assert.deepEqual(store.get(first.id), finished);
		assert.deepEqual(store.thread(first.id), thread);
		assert.equal(launches, 1, "late events are not process-exit proof");
	}
	groupGone = true;
	child.exit(0);
	await tick();
	assert.equal(launches, 2, "proven late exit must pump queued work");
	assert.equal(store.get(second.id)?.status, TASK_STATUS.RUNNING);
	child.exit(0);
	await tick();
	assert.deepEqual(finishes, [first.id], "cleanup must not finish the quarantined task twice");
	assert.equal(observations.length, 1, "late cleanup does not redeliver observations");
	assert.deepEqual(store.get(first.id), finished);
});

test("a confirmed-gone group completes the exit and frees its slot without an observed exit", async () => {
	// The group probe reports ESRCH (the group is gone) while the child never emits
	// its exit event. Returning without finishing left the task terminal in memory
	// with no record and no retry; finishing without releasing the live entry would
	// keep the concurrency slot occupied and never pump queued work.
	const store = new TaskStore();
	const timers: Array<{ fn: () => void; ms: number; cancelled: boolean }> = [];
	const finishes: string[] = [];
	let now = 1_000;
	let launches = 0;
	const runner = new AgentRunner(store, { maxConcurrency: 1, stallTimeoutMs: 10_000 }, {
		spawn: () => fakeChild({ exitOnKill: false, pid: 90 + (launches += 1) }).child,
		now: () => now,
		schedule: (fn, ms) => {
			const timer = { fn, ms, cancelled: false };
			timers.push(timer);
			return () => { timer.cancelled = true; };
		},
		pi: { command: "pi", args: [] },
		process: { platform: "linux", kill: (_pid, signal) => {
			if (signal === 0) throw Object.assign(new Error("group probe"), { code: "ESRCH" });
		} },
	}, { askUser: async () => ({ value: "yes" }), onFinish: (task) => { finishes.push(task.id); } });
	const first = runner.run(request());
	const second = runner.run(request({ prompt: "queued" }));
	await tick();
	const waiter = runner.waitFor(first.id);
	runner.cancel(first.id);
	const grace = timers.find((timer) => timer.ms === 250);
	assert.ok(grace, "termination grace is scheduled");
	grace.fn();
	await tick();
	assert.equal(store.get(first.id)?.status, TASK_STATUS.CANCELLED);
	assert.equal((await waiter).status, TASK_STATUS.CANCELLED, "the waiter receives the recorded outcome");
	assert.equal(finishes.length, 1, "the run is recorded exactly once");
	assert.equal(store.get(second.id)?.status, TASK_STATUS.RUNNING, "the freed slot starts queued work");
});

test("an unprobeable process group quarantines at its deadline and still records the run", async () => {
	// On win32 the child is not detached, so there is no process group to probe and
	// an observed exit is the only confirmation available. With no exit event the
	// run must still be recorded at the deadline, and its slot must be retained
	// rather than freed on an unproven assumption.
	const store = new TaskStore();
	const timers: Array<{ fn: () => void; ms: number; cancelled: boolean }> = [];
	const finishes: string[] = [];
	let now = 1_000;
	let launches = 0;
	let child: FakeChild;
	const runner = new AgentRunner(store, { maxConcurrency: 1, stallTimeoutMs: 10_000 }, {
		spawn: () => (child = fakeChild({ exitOnKill: false, pid: 90 + (launches += 1) })).child,		now: () => now,
		schedule: (fn, ms) => {
			const timer = { fn, ms, cancelled: false };
			timers.push(timer);
			return () => { timer.cancelled = true; };
		},
		pi: { command: "pi", args: [] },
		process: { platform: "win32", kill: () => {} },
	}, { askUser: async () => ({ value: "yes" }), onFinish: (task) => { finishes.push(task.id); } });
	const first = runner.run(request());
	const second = runner.run(request({ prompt: "queued" }));
	await tick();
	runner.cancel(first.id);
	const grace = timers.find((timer) => timer.ms === 250);
	assert.ok(grace, "termination grace is scheduled");
	grace.fn();
	now = 5_000;
	const check = timers.filter((timer) => timer.ms === 25).at(-1);
	assert.ok(check, "an unprobeable group must keep polling instead of stopping silently");
	check.fn();
	await tick();
	assert.equal(store.get(first.id)?.status, TASK_STATUS.FAILED);
	assert.match(store.get(first.id)?.error ?? "", /capacity quarantined/);
	assert.equal(finishes.length, 1, "the run is recorded exactly once");
	assert.equal(store.get(second.id)?.status, TASK_STATUS.QUEUED, "an unconfirmed exit retains its capacity");
	assert.equal(launches, 1, "no further launch happens while the slot is quarantined");
	const third = runner.run(request({ prompt: "another ordinary task" }));
	assert.equal(store.get(third.id)?.status, TASK_STATUS.QUEUED);
	child!.exit(0);
	await tick();
	assert.equal(store.get(second.id)?.status, TASK_STATUS.RUNNING, "confirmed cleanup frees capacity for ordinary work");
	runner.cancelAll();
	child!.exit(0);
});

test("abortReasonText renders an Error, a string, and nothing for unknown reasons", () => {
	assert.equal(abortReasonText(undefined), "");
	assert.equal(abortReasonText(new Error("interrupted by user")), " (interrupted by user)");
	assert.equal(abortReasonText("host timeout"), " (host timeout)");
	assert.equal(abortReasonText(new Error("")), "");
	assert.equal(abortReasonText(42), "");
});

test("generic child extension paths do not forward legacy research selection", async () => {
 const h = harness();
 const launch = request({ extensionPaths: ["/installed/docs tools.ts"], env: { PATH: "/bin", GENTLE_PI_RESEARCH_SELECTION: "stale" } });
 const argv = childArguments(launch);
 assert.deepEqual(argv.filter((_, i) => argv[i - 1] === "--extension"), launch.extensionPaths);
 const task = h.runner.run(launch);
 await tick();
 assert.equal(h.spawnOptions.at(-1)!.env.GENTLE_PI_RESEARCH_SELECTION, undefined);
 assert.equal(h.spawnOptions.at(-1)!.env.PATH, "/bin");
 h.runner.cancel(task.id);
 assert.equal((await h.runner.waitFor(task.id)).status, TASK_STATUS.CANCELLED);
});

test("ordinary tasks never inherit orphaned SDD launch metadata", async () => {
	const h = harness();
	const launch = request({ prompt: "Ordinary task", context: "Relevant context", env: { PATH: "/bin", GENTLE_PI_SDD_REMEDIATION_PLAN: "stale" },
		// Deliberately pass a legacy-shaped payload to prove that no runner path consumes it.
		...({ sddChange: { changeName: "old", workspaceRoot: "/repo", phase: "apply" }, sddPreflightContext: "stale", sddRemediation: { failedEvidenceRevision: "old", plan: { commands: ["unsafe"] } } } as object),
	});
	assert.doesNotMatch(childArguments(launch).join(" "), /gentle-sdd-change/);
	const task = h.runner.run(launch);
	await tick();
	assert.equal(h.store.get(task.id)?.sddPreflightContext, undefined);
	assert.equal(h.spawnOptions[0].env.GENTLE_PI_SDD_REMEDIATION_PLAN, undefined);
	assert.equal(h.spawnOptions[0].env.PATH, "/bin");
	assert.equal(h.children[0].written.find(command => command.type === "prompt")?.message, "Ordinary task\n\n## Context\nRelevant context");
	h.runner.cancel(task.id);
	assert.equal((await h.runner.waitFor(task.id)).status, TASK_STATUS.CANCELLED);
});

test("AgentRunner preserves the terminating signal when child exits with null code before settlement", async () => {
	const { runner, children, store } = harness();
	const task = runner.run(request());
	await tick();
	assert.equal(children.length, 1);
	children[0].exit(null, "SIGKILL");
	const finished = await runner.waitFor(task.id);
	assert.equal(finished.status, TASK_STATUS.FAILED);
	assert.equal(finished.error, "pi exited with signal SIGKILL before agent_settled");
	assert.equal(store.get(task.id)?.error, "pi exited with signal SIGKILL before agent_settled");
});

test("large agent instructions are transported via owner-only temporary file rather than inline argv", async () => {
	const largeInstructions = "Instructions header:\n" + "x".repeat(2500);
	const largeAgent: AgentDefinition = { ...explorer, instructions: largeInstructions };
	const launches: Array<{ command: string; args: string[]; options: Parameters<RunnerDeps["spawn"]>[2] }> = [];
	const fake = fakeChild();
	let clock = 1000;
	const deps: RunnerDeps = {
		spawn: (command, args, options) => {
			launches.push({ command, args, options });
			return fake.child;
		},
		now: () => (clock += 1),
		schedule: (_fn, _ms) => () => {},
		pi: { command: "pi", args: [] },
	};
	const store = new TaskStore();
	const runner = new AgentRunner(store, { maxConcurrency: 1, stallTimeoutMs: 10_000 }, deps, {
		askUser: async () => ({ value: "yes" }),
	});
	const task = runner.run(request({ agent: largeAgent }));
	await tick();

	assert.equal(launches.length, 1);
	const promptArgIndex = launches[0].args.indexOf("--append-system-prompt");
	assert.ok(promptArgIndex !== -1, "--append-system-prompt must be present");
	const promptValue = launches[0].args[promptArgIndex + 1];
	assert.notEqual(promptValue, largeInstructions, "large instructions must not be passed inline in argv");
	assert.ok(existsSync(promptValue), "temporary instructions transport file must exist on disk");
	assert.equal(readFileSync(promptValue, "utf8"), largeInstructions, "transport file must contain the exact instructions");

	if (process.platform !== "win32") {
		const fileStat = statSync(promptValue);
		assert.equal(fileStat.mode & 0o777, 0o600, "transport file must be owner-only (0o600)");
		const dirStat = statSync(dirname(promptValue));
		assert.equal(dirStat.mode & 0o777, 0o700, "transport directory must be owner-only (0o700)");
	}

	fake.exit(0);
	await runner.waitFor(task.id);
	assert.ok(!existsSync(promptValue), "temporary transport file must be cleaned up on child exit");
	assert.ok(!existsSync(dirname(promptValue)), "temporary transport directory must be cleaned up on child exit");
});

test("temporary instructions transport file is cleaned up if spawn throws synchronously", async () => {
	const largeInstructions = "Instructions header:\n" + "x".repeat(2500);
	const largeAgent: AgentDefinition = { ...explorer, instructions: largeInstructions };
	let capturedPromptPath: string | undefined;
	let clock = 1000;
	const deps: RunnerDeps = {
		spawn: (_command, args) => {
			const idx = args.indexOf("--append-system-prompt");
			if (idx !== -1) capturedPromptPath = args[idx + 1];
			throw new Error("spawn failed intentionally");
		},
		now: () => (clock += 1),
		schedule: (_fn, _ms) => () => {},
		pi: { command: "pi", args: [] },
	};
	const store = new TaskStore();
	const runner = new AgentRunner(store, { maxConcurrency: 1, stallTimeoutMs: 10_000 }, deps, {
		askUser: async () => ({ value: "yes" }),
	});
	const task = runner.run(request({ agent: largeAgent }));
	await tick();

	const finished = await runner.waitFor(task.id);
	assert.equal(finished.status, TASK_STATUS.FAILED);
	assert.ok(capturedPromptPath, "should have captured a transport file path");
	assert.ok(!existsSync(capturedPromptPath), "temporary transport file must be cleaned up even when spawn throws");
	assert.ok(!existsSync(dirname(capturedPromptPath)), "temporary transport directory must be cleaned up even when spawn throws");
});

test("agent instructions over the byte threshold are transported via file even when under the character threshold", async () => {
	const multibyteInstructions = "界".repeat(400);
	assert.ok(multibyteInstructions.length < 1000 && Buffer.byteLength(multibyteInstructions, "utf8") > 1000);
	const launches: string[][] = [];
	const fake = fakeChild();
	let clock = 1000;
	const deps: RunnerDeps = {
		spawn: (_command, args) => {
			launches.push(args);
			return fake.child;
		},
		now: () => (clock += 1),
		schedule: (_fn, _ms) => () => {},
		pi: { command: "pi", args: [] },
	};
	const runner = new AgentRunner(new TaskStore(), { maxConcurrency: 1, stallTimeoutMs: 10_000 }, deps, {
		askUser: async () => ({ value: "yes" }),
	});
	const task = runner.run(request({ agent: { ...explorer, instructions: multibyteInstructions } }));
	await tick();

	assert.equal(launches.length, 1);
	const promptValue = launches[0][launches[0].indexOf("--append-system-prompt") + 1];
	assert.notEqual(promptValue, multibyteInstructions, "multibyte instructions over the byte threshold must not be passed inline");
	assert.ok(existsSync(promptValue), "temporary instructions transport file must exist on disk");
	assert.equal(readFileSync(promptValue, "utf8"), multibyteInstructions);

	fake.exit(0);
	await runner.waitFor(task.id);
	assert.ok(!existsSync(dirname(promptValue)), "temporary transport directory must be cleaned up on child exit");
});

test("long agent names are truncated in the instructions transport directory name", async () => {
	const largeInstructions = "Instructions header:\n" + "x".repeat(2500);
	const launches: string[][] = [];
	const fake = fakeChild();
	let clock = 1000;
	const deps: RunnerDeps = {
		spawn: (_command, args) => {
			launches.push(args);
			return fake.child;
		},
		now: () => (clock += 1),
		schedule: (_fn, _ms) => () => {},
		pi: { command: "pi", args: [] },
	};
	const runner = new AgentRunner(new TaskStore(), { maxConcurrency: 1, stallTimeoutMs: 10_000 }, deps, {
		askUser: async () => ({ value: "yes" }),
	});
	const task = runner.run(request({ agent: { ...explorer, name: "a".repeat(300), instructions: largeInstructions } }));
	await tick();

	assert.equal(launches.length, 1, "launch must succeed despite a long agent name");
	const promptValue = launches[0][launches[0].indexOf("--append-system-prompt") + 1];
	assert.equal(readFileSync(promptValue, "utf8"), largeInstructions);
	const dirName = basename(dirname(promptValue));
	assert.ok(dirName.startsWith(`gentle-pi-subagent-${"a".repeat(64)}-`), dirName);
	assert.ok(dirName.length <= "gentle-pi-subagent-".length + 64 + 1 + 6, `directory name too long: ${dirName.length}`);

	fake.exit(0);
	await runner.waitFor(task.id);
	assert.ok(!existsSync(dirname(promptValue)));
});

test("temporary instructions transport directory is cleaned up if writing instructions fails", async (t) => {
	// Fail only the transport write; the ESM named import is refreshed via syncBuiltinESMExports.
	const originalWriteFileSync = fs.writeFileSync;
	let transportDir: string | undefined;
	t.mock.method(fs, "writeFileSync", (...args: Parameters<typeof fs.writeFileSync>) => {
		const [target] = args;
		if (typeof target === "string" && basename(target) === "instructions.md" && basename(dirname(target)).startsWith("gentle-pi-subagent-")) {
			transportDir = dirname(target);
			throw new Error("EACCES: simulated write failure");
		}
		return originalWriteFileSync(...args);
	});
	syncBuiltinESMExports();
	t.after(() => {
		t.mock.restoreAll();
		syncBuiltinESMExports();
	});
	const failingAgent: AgentDefinition = {
		...explorer,
		instructions: "Instructions header:\n" + "x".repeat(2500),
	};
	let clock = 1000;
	const deps: RunnerDeps = {
		spawn: () => {
			throw new Error("spawn should not be called when writing instructions fails");
		},
		now: () => (clock += 1),
		schedule: (_fn, _ms) => () => {},
		pi: { command: "pi", args: [] },
	};
	const store = new TaskStore();
	const runner = new AgentRunner(store, { maxConcurrency: 1, stallTimeoutMs: 10_000 }, deps, {
		askUser: async () => ({ value: "yes" }),
	});
	const task = runner.run(request({ agent: failingAgent }));
	await tick();

	const finished = await runner.waitFor(task.id);
	assert.equal(finished.status, TASK_STATUS.FAILED);
	assert.match(finished.error ?? "", /could not write agent instructions: EACCES: simulated write failure/);
	assert.ok(transportDir, "transport directory must have been created before the write failed");
	assert.ok(!existsSync(transportDir), "transport directory must be cleaned up on write failure");
});

test("temporary instructions transport file is cleaned up if child emits an early error before PID", async () => {
	const largeInstructions = "Instructions header:\n" + "x".repeat(2500);
	const largeAgent: AgentDefinition = { ...explorer, instructions: largeInstructions };
	let capturedPromptPath: string | undefined;
	const fake = fakeChild({ pid: undefined });
	let clock = 1000;
	const deps: RunnerDeps = {
		spawn: (_command, args) => {
			const idx = args.indexOf("--append-system-prompt");
			if (idx !== -1) capturedPromptPath = args[idx + 1];
			queueMicrotask(() => {
				fake.fail("spawn ENOENT");
			});
			return fake.child;
		},
		now: () => (clock += 1),
		schedule: (_fn, _ms) => () => {},
		pi: { command: "pi", args: [] },
	};
	const store = new TaskStore();
	const runner = new AgentRunner(store, { maxConcurrency: 1, stallTimeoutMs: 10_000 }, deps, {
		askUser: async () => ({ value: "yes" }),
	});
	const task = runner.run(request({ agent: largeAgent }));
	await tick();

	const finished = await runner.waitFor(task.id);
	assert.equal(finished.status, TASK_STATUS.FAILED);
	assert.match(finished.error ?? "", /could not start pi: spawn ENOENT/);
	assert.ok(capturedPromptPath, "should have captured a transport file path");
	assert.ok(!existsSync(capturedPromptPath), "temporary transport file must be cleaned up on early child error");
	assert.ok(!existsSync(dirname(capturedPromptPath)), "temporary transport directory must be cleaned up on early child error");
});

// Harness roadmap T3 (R1): asking the parent to remove a child's scratch failed
// in 3 of 6 bench cells, so each child gets its own TMPDIR that the runtime
// removes when the child ends.
function scratchRunner(spawnImpl: (env: NodeJS.ProcessEnv) => ChildLike) {
	let clock = 1000;
	const deps: RunnerDeps = {
		spawn: (_command, _args, options) => spawnImpl((options as { env: NodeJS.ProcessEnv }).env),
		now: () => (clock += 1),
		schedule: (_fn, _ms) => () => {},
		pi: { command: "pi", args: [] },
	};
	return new AgentRunner(new TaskStore(), { maxConcurrency: 1, stallTimeoutMs: 10_000 }, deps, { askUser: async () => ({ value: "yes" }) });
}

test("each child gets its own TMPDIR under the parent's temp dir, removed with its contents on exit", async () => {
	const fake = fakeChild();
	let childTmp = "";
	const runner = scratchRunner((env) => { childTmp = env.TMPDIR ?? ""; return fake.child; });
	const task = runner.run(request({ env: { ...process.env, TMPDIR: tmpdir() } }));
	await tick();
	assert.ok(childTmp.startsWith(tmpdir()) && childTmp !== tmpdir(), `child TMPDIR ${childTmp} is a fresh dir under ${tmpdir()}`);
	assert.ok(statSync(childTmp).isDirectory());
	const scratch = fs.mkdtempSync(`${childTmp}/check-`);
	fs.writeFileSync(`${scratch}/state.json`, "{}");
	fake.exit(0);
	await runner.waitFor(task.id);
	assert.equal(existsSync(childTmp), false, "the child's TMPDIR and everything mktemp created in it are removed");
});

// #3357: the owner can check the live task's scratch assignment; a removed or
// replaced directory is never presented as the original one.
test("liveScratch returns the live task's own scratch, unavailable once removed or replaced, undefined when finished (#3357)", async () => {
	const launch = async () => {
		const fake = fakeChild();
		let childTmp = "";
		const runner = scratchRunner((env) => { childTmp = env.TMPDIR ?? ""; return fake.child; });
		const task = runner.run(request({ env: { ...process.env, TMPDIR: tmpdir() } }));
		assert.equal(runner.liveScratch(task.id), undefined, "a queued task has no live assignment");
		await tick();
		return { fake, runner, task, childTmp };
	};

	const live = await launch();
	assert.deepEqual(live.runner.liveScratch(live.task.id), { path: live.childTmp });
	assert.equal(live.runner.liveScratch("no-such-task"), undefined);
	live.fake.exit(0);
	await live.runner.waitFor(live.task.id);
	assert.equal(live.runner.liveScratch(live.task.id), undefined, "a finished task exposes nothing");

	const removed = await launch();
	fs.rmSync(removed.childTmp, { recursive: true, force: true });
	assert.deepEqual(removed.runner.liveScratch(removed.task.id), { unavailable: "the scratch directory was removed" });
	removed.fake.exit(0);
	await removed.runner.waitFor(removed.task.id);

	const replaced = await launch();
	// Hold the original inode open so the new directory cannot reuse its number.
	const held = process.platform === "win32" ? undefined : fs.openSync(replaced.childTmp, "r");
	try {
		fs.rmSync(replaced.childTmp, { recursive: true, force: true });
		fs.mkdirSync(replaced.childTmp);
		assert.deepEqual(replaced.runner.liveScratch(replaced.task.id), { unavailable: "the scratch directory was replaced after launch" });
	} finally {
		if (held !== undefined) fs.closeSync(held);
	}
	replaced.fake.exit(0);
	await replaced.runner.waitFor(replaced.task.id);
	assert.equal(existsSync(replaced.childTmp), false, "the runtime still removes the path at the end");
});

test("liveScratch names a live task without an allocated scratch as unavailable (#3357)", async () => {
	const fake = fakeChild();
	const blocker = fs.mkdtempSync(join(tmpdir(), "ga-file-"));
	try {
		// A TMPDIR that is a file makes mkdtemp fail, so no scratch is allocated.
		const file = join(blocker, "not-a-dir");
		fs.writeFileSync(file, "");
		const runner = scratchRunner(() => fake.child);
		const task = runner.run(request({ env: { TMPDIR: file } }));
		await tick();
		assert.deepEqual(runner.liveScratch(task.id), { unavailable: "no scratch directory was allocated for this task" });
		fake.exit(0);
		await runner.waitFor(task.id);
	} finally {
		fs.rmSync(blocker, { recursive: true, force: true });
	}
});

test("a child TMPDIR is removed when spawn throws", async () => {
	let childTmp = "";
	const runner = scratchRunner((env) => { childTmp = env.TMPDIR ?? ""; throw new Error("spawn failed intentionally"); });
	const task = runner.run(request());
	await tick();
	assert.equal((await runner.waitFor(task.id)).status, TASK_STATUS.FAILED);
	assert.ok(childTmp, "the failed launch still received a child TMPDIR");
	assert.equal(existsSync(childTmp), false);
});

test("a quarantined child keeps its TMPDIR, since a descendant may still use it", async () => {
	const timers: Array<{ fn: () => void; ms: number }> = [];
	let now = 1_000;
	let childTmp = "";
	let fake: FakeChild | undefined;
	const store = new TaskStore();
	const runner = new AgentRunner(store, { maxConcurrency: 1, stallTimeoutMs: 10_000 }, {
		spawn: (_command, _args, options) => { childTmp = (options as { env: NodeJS.ProcessEnv }).env.TMPDIR ?? ""; return (fake = fakeChild({ exitOnKill: false, pid: 91 })).child; },
		now: () => now,
		schedule: (fn, ms) => { timers.push({ fn, ms }); return () => {}; },
		pi: { command: "pi", args: [] },
		process: { platform: "win32", kill: () => {} },
	}, { askUser: async () => ({ value: "yes" }) });
	const task = runner.run(request());
	await tick();
	runner.cancel(task.id);
	timers.find((timer) => timer.ms === 250)!.fn();
	now = 5_000;
	timers.filter((timer) => timer.ms === 25).at(-1)!.fn();
	await tick();
	assert.match(store.get(task.id)?.error ?? "", /capacity quarantined/);
	assert.equal(existsSync(childTmp), true, "an unconfirmed exit must not delete files a live descendant may hold");
	fake!.exit(0);
	await tick();
	assert.equal(existsSync(childTmp), false, "the proven exit removes the quarantined child's TMPDIR");
});

// R1 review advisory: a quarantined POSIX child whose own exit arrived while a
// descendant still held its group was never probed again, so its TMPDIR and
// slot stayed for the rest of the session after the group ended.
test("a quarantined child whose exit is seen before its group ends frees its TMPDIR and slot once the group is gone", async () => {
	const timers: Array<{ fn: () => void; ms: number; cancelled: boolean }> = [];
	let now = 1_000;
	let groupAlive = true;
	let launches = 0;
	const childTmps: string[] = [];
	const store = new TaskStore();
	let fake: FakeChild | undefined;
	const runner = new AgentRunner(store, { maxConcurrency: 1, stallTimeoutMs: 10_000 }, {
		spawn: (_command, _args, options) => {
			childTmps.push((options as { env: NodeJS.ProcessEnv }).env.TMPDIR ?? "");
			return (fake = fakeChild({ exitOnKill: false, pid: 90 + (launches += 1) })).child;
		},
		now: () => now,
		schedule: (fn, ms) => {
			const timer = { fn, ms, cancelled: false };
			timers.push(timer);
			return () => { timer.cancelled = true; };
		},
		pi: { command: "pi", args: [] },
		process: { platform: "linux", kill: (_pid, signal) => {
			if (signal === 0 && !groupAlive) throw Object.assign(new Error("group probe"), { code: "ESRCH" });
		} },
	}, { askUser: async () => ({ value: "yes" }) });
	const first = runner.run(request());
	const second = runner.run(request({ prompt: "queued" }));
	await tick();
	const quarantined = fake!;
	runner.cancel(first.id);
	timers.find((timer) => timer.ms === 250)!.fn();
	now = 5_000;
	timers.filter((timer) => timer.ms === 25).at(-1)!.fn();
	await tick();
	assert.match(store.get(first.id)?.error ?? "", /capacity quarantined/);
	quarantined.exit(0);
	await tick();
	assert.equal(existsSync(childTmps[0]), true, "a descendant still holds the group, so the TMPDIR stays");
	assert.equal(store.get(second.id)?.status, TASK_STATUS.QUEUED, "the slot stays quarantined while the group lives");
	groupAlive = false;
	const probe = timers.filter((timer) => !timer.cancelled && timer.ms === 1_000).at(-1);
	assert.ok(probe, "the observed exit keeps probing the remaining group");
	probe.fn();
	await tick();
	assert.equal(existsSync(childTmps[0]), false, "the gone group removes the quarantined child's TMPDIR");
	assert.equal(store.get(second.id)?.status, TASK_STATUS.RUNNING, "the freed slot starts queued work");
	assert.equal(store.get(first.id)?.error, `process cleanup unconfirmed after 1000ms; capacity quarantined`, "the recorded outcome is unchanged");
	runner.cancel(second.id);
	fake!.exit(0);
	await tick();
});

test("a relative inherited TMPDIR falls back to the system temp dir, so the child's path is absolute", async () => {
	const fake = fakeChild();
	let childTmp = "";
	const runner = scratchRunner((env) => { childTmp = env.TMPDIR ?? ""; return fake.child; });
	const task = runner.run(request({ env: { TMPDIR: "reltmp" } }));
	await tick();
	assert.ok(childTmp.startsWith(join(tmpdir(), "ga")), childTmp);
	fake.exit(0);
	await runner.waitFor(task.id);
	assert.equal(existsSync(childTmp), false);
});

// odd/tasks/session-scratch-ledger.md S9: TMPDIR nests the session scratch and the
// subagent's own TMPDIR, and a Unix socket path (104 bytes with the NUL on macOS)
// under it must still fit, as Python's `pymp-XXXXXXXX/listener-XXXXXXXX` (32 bytes).
test("S9: under a 48-byte inherited TMPDIR, a subagent TMPDIR leaves room for a 32-byte socket name", async (t) => {
	const INHERITED_BYTES = 48;
	const SOCKET_NAME = "/pymp-XXXXXXXX/listener-XXXXXXXX";
	// An unresolved parent, like macOS `/var/folders/xx/<30 chars>/T`, padded to 48 bytes.
	const parent = [tmpdir(), "/tmp"].map((root) => { try { return fs.mkdtempSync(join(root, "b")); } catch { return undefined; } })
		.find((dir): dir is string => dir !== undefined && Buffer.byteLength(dir) + 2 <= INHERITED_BYTES);
	if (!parent) { t.skip("no temp directory short enough to build a 48-byte path"); return; }
	t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
	const inherited = join(parent, "x".repeat(INHERITED_BYTES - Buffer.byteLength(parent) - 1));
	fs.mkdirSync(inherited);
	assert.equal(Buffer.byteLength(inherited), INHERITED_BYTES);
	const env: NodeJS.ProcessEnv = { TMPDIR: inherited, GENTLE_PI_CONFIG_HOME: join(parent, "config") };
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	createSessionScratchExtension({ env })({ on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => { handlers.set(name, handler); }, registerCommand: () => {} } as unknown as ExtensionAPI);
	const ctx = { cwd: parent, hasUI: false, sessionManager: { getSessionId: () => "a-session-id-much-longer-than-the-scratch-name" } };
	handlers.get("session_start")?.({ type: "session_start", reason: "startup" }, ctx);
	t.after(() => handlers.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" }, ctx));
	assert.equal(dirname(env.TMPDIR!), inherited, "the session scratch keeps the inherited spelling");
	const fake = fakeChild();
	let childTmp = "";
	const runner = scratchRunner((childEnv) => { childTmp = childEnv.TMPDIR ?? ""; return fake.child; });
	const task = runner.run(request({ env: { TMPDIR: env.TMPDIR } }));
	await tick();
	assert.equal(dirname(childTmp), env.TMPDIR, "the subagent TMPDIR nests under the session scratch");
	const socketPath = Buffer.byteLength(`${childTmp}${SOCKET_NAME}`);
	assert.ok(socketPath <= 103, `${childTmp}${SOCKET_NAME} is ${socketPath} bytes`);
	fake.exit(0);
	await runner.waitFor(task.id);
});

// odd/tasks/scratch-review-advisories.md S2 (native review advisories of #2300):
// session shutdown removed the whole scratch, including the TMPDIR of a child
// still running or quarantined, whose descendants may still hold files there.
test("advisories S2: session shutdown keeps a running or quarantined subagent's TMPDIR, removes the rest, and leaves the scratch to the sweep", async (t) => {
	const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "gentle-pi-advisories-s2-")));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const base = join(root, "tmp");
	fs.mkdirSync(base);
	const configHome = join(root, "config");
	const env: NodeJS.ProcessEnv = { TMPDIR: base, GENTLE_PI_CONFIG_HOME: configHome };
	const scratchSession = (sessionId: string, options: { isProcessAlive?: (pid: number) => boolean; now?: () => number } = {}) => {
		const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
		createSessionScratchExtension({ env, ...options })({ on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => { handlers.set(name, handler); }, registerCommand: () => {} } as unknown as ExtensionAPI);
		const ctx = { cwd: root, hasUI: false, sessionManager: { getSessionId: () => sessionId } };
		return {
			start: () => handlers.get("session_start")?.({ type: "session_start", reason: "startup" }, ctx),
			shutdown: () => handlers.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" }, ctx),
		};
	};
	const parent = scratchSession("s-1");
	parent.start();
	const scratch = env.TMPDIR!;
	assert.equal(dirname(scratch), base);
	const timers: Array<{ fn: () => void; ms: number }> = [];
	let now = 1_000;
	const fakes: FakeChild[] = [];
	const childTmps: string[] = [];
	const store = new TaskStore();
	const runner = new AgentRunner(store, { maxConcurrency: 2, stallTimeoutMs: 10_000 }, {
		spawn: (_command, _args, options) => {
			childTmps.push((options as { env: NodeJS.ProcessEnv }).env.TMPDIR ?? "");
			const fake = fakeChild({ exitOnKill: false, pid: 80 + fakes.length });
			fakes.push(fake);
			return fake.child;
		},
		now: () => now,
		schedule: (fn, ms) => { timers.push({ fn, ms }); return () => {}; },
		pi: { command: "pi", args: [] },
		process: { platform: "win32", kill: () => {} },
	}, { askUser: async () => ({ value: "yes" }) });
	const quarantined = runner.run(request({ env: { TMPDIR: scratch } }));
	const running = runner.run(request({ prompt: "running", env: { TMPDIR: scratch } }));
	await tick();
	runner.cancel(quarantined.id);
	timers.find((timer) => timer.ms === 250)!.fn();
	now = 5_000;
	timers.filter((timer) => timer.ms === 25).at(-1)!.fn();
	await tick();
	assert.match(store.get(quarantined.id)?.error ?? "", /capacity quarantined/);
	assert.deepEqual(childTmps.map((dir) => dirname(dir)), [scratch, scratch]);
	fs.writeFileSync(join(childTmps[0], "held.txt"), "x");
	fs.writeFileSync(join(scratch, "junk.txt"), "x");
	parent.shutdown();
	assert.ok(existsSync(join(childTmps[0], "held.txt")), "a quarantined child's TMPDIR stays");
	assert.ok(existsSync(childTmps[1]), "a running child's TMPDIR stays");
	assert.equal(existsSync(join(scratch, "junk.txt")), false, "the rest of the scratch is removed");
	assert.equal(env.TMPDIR, base, "the inherited TMPDIR is restored");
	const ledger = JSON.parse(readFileSync(join(configHome, "scratch", "s-1.json"), "utf8")) as { scratchDir: string | null };
	assert.equal(ledger.scratchDir, scratch, "the ledger keeps the scratch for a later sweep");
	fakes[0].exit(0);
	runner.cancel(running.id);
	fakes[1].exit(0);
	await tick();
	assert.ok(childTmps.every((dir) => !existsSync(dir)), "each proven exit removes its TMPDIR");
	const next = scratchSession("next", { isProcessAlive: () => false, now: () => Date.now() + 2 * 3_600_000 });
	next.start();
	assert.equal(existsSync(scratch), false, "the startup sweep removes the kept scratch once its owner ended");
	next.shutdown();
});

const quotaEnd = { type: "agent_end", messages: [{ role: "assistant", content: [], stopReason: "error", errorMessage: "429 insufficient_quota: monthly usage limit reached" }] };

const expiredLogin = { role: "assistant", stopReason: "error", errorMessage: "Antigravity login missing or expired. Run `agy acp --login` in a terminal, then retry this turn." };

test("Antigravity login expiry is specific to the bridge and respects structured errors", () => {
	assert.equal(assistantErrorCategory(expiredLogin), "auth");
	assert.equal(assistantErrorCategory({ ...expiredLogin, provider: "other" }), "unavailable");
	assert.equal(assistantErrorCategory({ ...expiredLogin, errorMessage: "login missing or expired" }), "unavailable");
	assert.equal(assistantErrorCategory({ ...expiredLogin, diagnostics: [{ error: { code: 503 } }] }), "provider_unavailable");
	assert.equal(assistantErrorCategory({ ...expiredLogin, stopReason: "stop" }), undefined);
});

test("Antigravity login text cannot switch a known foreign child model", async () => {
	const model = { provider: "foreign", id: "bridge" };
	const h = harness({ state: { model } });
	const task = h.runner.run(request({ model, fallbacks: [{ model: "backup/second" }] }));
	await tick();
	const child = h.children[0];
	child.emit({ type: "agent_end", messages: [expiredLogin] });
	child.emit({ type: "agent_settled" });
	await tick(); await tick(); await tick();
	assert.equal(child.written.some(c => c.type === "set_model"), false);
	assert.equal((await h.runner.waitFor(task.id)).status, TASK_STATUS.FAILED);
});

for (const configured of [true, false]) {
	test(`Antigravity login expiry uses only a configured fallback (configured=${configured})`, async () => {
		const model = { provider: "antigravity", id: configured ? "bridge" : "without-chain" };
		const h = harness({ state: { model } });
		const task = h.runner.run(request({ model, fallbacks: configured ? [{ model: "backup/second" }] : [] }));
		await tick();
		const child = h.children[0];
		child.emit({ type: "agent_end", messages: [{ ...expiredLogin, provider: model.provider }] });
		child.emit({ type: "agent_settled" });
		await tick(); await tick(); await tick();
		const switches = child.written.filter(c => c.type === "set_model");
		assert.deepEqual(switches.map(c => [c.provider, c.modelId]), configured ? [["backup", "second"]] : []);
		if (!configured) {
			assert.equal((await h.runner.waitFor(task.id)).status, TASK_STATUS.FAILED);
			return;
		}
		h.runner.cancel(task.id);

		const other = harness({ state: { model } });
		const next = other.runner.run(request({ parentSessionId: "s2", model, fallbacks: [{ model: "backup/second" }] }));
		await tick();
		const args = other.spawnOptions[0].args;
		assert.equal(args[args.indexOf("--model") + 1], "antigravity/bridge:high");
		other.runner.cancel(next.id);
		for (const [elapsed, expected] of [[0, "backup/second:high"], [30 * 60_000, "antigravity/bridge:high"]] as const) {
			const same = harness({ state: { model } }, () => elapsed + 100);
			const retry = same.runner.run(request({ model, fallbacks: [{ model: "backup/second" }] }));
			await tick();
			const argv = same.spawnOptions[0].args;
			assert.equal(argv[argv.indexOf("--model") + 1], expected);
			same.runner.cancel(retry.id);
		}
	});
}

test("a subagent that runs out of quota switches its child to the next model in place and continues", async () => {
	const fallbacks: Array<{ task: string; from: string; to: string; category: string }> = [];
	const h = harness({ state: { model: { provider: "fb-a", id: "primary" } }, onFallback: (task, change) => { fallbacks.push({ task: task.id, ...change }); } });
	const task = h.runner.run(request({ model: { provider: "fb-a", id: "primary" }, thinking: "high", fallbacks: [{ model: "fb-b/second", thinking: "medium" }, { model: "fb-c/third" }] }));
	await tick();
	h.children[0].emit(quotaEnd);
	h.children[0].emit({ type: "agent_settled" });
	await tick(); await tick(); await tick();
	assert.notEqual(h.store.get(task.id)?.status, TASK_STATUS.FAILED, "the task is still alive");
	const sent = h.children[0].written.map((command) => command.type);
	assert.deepEqual(h.children[0].written.filter((command) => command.type === "set_model").map((command) => [command.provider, command.modelId]), [["fb-b", "second"]]);
	assert.deepEqual(h.children[0].written.filter((command) => command.type === "set_thinking_level").map((command) => command.level), ["medium"]);
	assert.ok(sent.lastIndexOf("prompt") > sent.indexOf("set_model"), "the continue prompt follows the switch");
	assert.match(String(h.children[0].written.at(-1)?.message), /continue/i);
	assert.equal(h.store.get(task.id)?.model, "fb-b/second");
	assert.deepEqual(fallbacks, [{ task: task.id, from: "fb-a/primary", to: "fb-b/second", category: "quota" }]);
	assert.equal(h.spawnOptions.length, 1, "the same child keeps going");
	h.children[0].emit({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "done on the fallback" }], stopReason: "stop" }] });
	h.children[0].emit({ type: "agent_settled" });
	const done = await h.runner.waitFor(task.id);
	assert.equal(done.status, TASK_STATUS.COMPLETED);
	assert.equal(done.result, "done on the fallback");
});

test("an inherited-model child settled in the same chunk as its get_state reply still attempts the configured fallback", async () => {
	const fallbacks: Array<{ from: string; to: string; category: string }> = [];
	const h = harness({ state: { model: { provider: "fb-inherited", id: "primary" } }, hold: (command) => command.type === "get_state", onFallback: (_task, change) => { fallbacks.push({ from: change.from, to: change.to, category: change.category }); } });
	const task = h.runner.run(request({ model: undefined, fallbacks: [{ model: "fb-inherited/primary" }, { model: "fb-next/second" }] }));
	await tick();
	assert.equal(h.store.get(task.id)?.model, "default", "the held get_state reply has not been applied yet");
	const child = h.children[0]!;
	const getState = child.written.find((command) => command.type === "get_state");
	assert.ok(getState, "get_state was sent at launch");
	const chunk = [
		{ type: "response", id: getState.id, command: "get_state", success: true, data: { sessionFile: "/sessions/child.jsonl", model: { provider: "fb-inherited", id: "primary" } } },
		{ type: "agent_end", messages: [{ role: "assistant", content: [], stopReason: "error", errorMessage: "402 insufficient_balance: credits exhausted" }] },
		{ type: "agent_settled" },
	].map((value) => JSON.stringify(value)).join("\n") + "\n";
	(child.child.stdout as PassThrough).write(chunk);
	for (let i = 0; i < 6; i++) await tick();
	assert.notEqual(h.store.get(task.id)?.status, TASK_STATUS.FAILED, "the task is still alive for the fallback");
	assert.deepEqual(child.written.filter((command) => command.type === "set_model").map((command) => [command.provider, command.modelId]), [["fb-next", "second"]], "the eligible quota failure attempts the next configured model instead of reselecting the inherited primary");
	assert.deepEqual(fallbacks, [{ from: "fb-inherited/primary", to: "fb-next/second", category: "quota" }]);
	assert.equal(h.store.get(task.id)?.model, "fb-next/second");
	const cooled = harness({ state: {} });
	const cooledTask = cooled.runner.run(request({ model: { provider: "fb-inherited", id: "primary" }, fallbacks: [{ model: "fb-next/second" }] }));
	await tick();
	const cooledArgs = cooled.spawnOptions[0]!.args;
	assert.equal(cooledArgs[cooledArgs.indexOf("--model") + 1], "fb-next/second:high", "the exhausted inherited primary is cooling down for later launches");
	cooled.runner.cancel(cooledTask.id);
	await tick();
	child.emit({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "done on the fallback" }], stopReason: "stop" }] });
	child.emit({ type: "agent_settled" });
	const done = await h.runner.waitFor(task.id);
	assert.equal(done.status, TASK_STATUS.COMPLETED);
	assert.equal(done.result, "done on the fallback");
});

test("an inherited-model child whose get_state reports no model still walks the chain through the unresolved sentinel", async () => {
	const h = harness({ state: { model: null }, hold: (command) => command.type === "get_state" });
	const task = h.runner.run(request({ model: undefined, fallbacks: [{ model: "fb-nomodel/first" }, { model: "fb-nomodel/second" }] }));
	await tick();
	const child = h.children[0]!;
	const getState = child.written.find((command) => command.type === "get_state");
	assert.ok(getState, "get_state was sent at launch");
	const chunk = [
		{ type: "response", id: getState.id, command: "get_state", success: true, data: { sessionFile: "/sessions/child.jsonl", model: null } },
		{ type: "agent_end", messages: [{ role: "assistant", content: [], stopReason: "error", errorMessage: "402 insufficient_balance: credits exhausted" }] },
		{ type: "agent_settled" },
	].map((value) => JSON.stringify(value)).join("\n") + "\n";
	(child.child.stdout as PassThrough).write(chunk);
	for (let i = 0; i < 6; i++) await tick();
	assert.notEqual(h.store.get(task.id)?.status, TASK_STATUS.FAILED, "the task is still alive for the fallback");
	assert.deepEqual(child.written.filter((command) => command.type === "set_model").map((command) => [command.provider, command.modelId]), [["fb-nomodel", "first"]], "with no reported model, the sentinel picks the first chain step");
	assert.equal(h.store.get(task.id)?.model, "fb-nomodel/first");
	child.emit({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "done on the fallback" }], stopReason: "stop" }] });
	child.emit({ type: "agent_settled" });
	const done = await h.runner.waitFor(task.id);
	assert.equal(done.status, TASK_STATUS.COMPLETED);
	assert.equal(done.result, "done on the fallback");
});

test("a late get_state reply after a fallback switch does not overwrite the switched model", async () => {
	const h = harness({ state: {}, hold: (command) => command.type === "get_state" });
	const task = h.runner.run(request({ model: { provider: "late-a", id: "one" }, fallbacks: [{ model: "late-b/two" }] }));
	await tick();
	const child = h.children[0]!;
	child.emit({ type: "agent_end", messages: [{ role: "assistant", content: [], stopReason: "error", errorMessage: "402 insufficient_balance: credits exhausted" }] });
	child.emit({ type: "agent_settled" });
	for (let i = 0; i < 6; i++) await tick();
	assert.equal(h.store.get(task.id)?.model, "late-b/two", "the quota failure switched to the fallback before the held get_state reply arrived");
	const getState = child.written.find((command) => command.type === "get_state");
	assert.ok(getState, "get_state was sent at launch");
	child.emit({ type: "response", id: getState.id, command: "get_state", success: true, data: { sessionFile: "/sessions/child.jsonl", model: { provider: "late-a", id: "one" }, thinkingLevel: "low" } });
	for (let i = 0; i < 6; i++) await tick();
	assert.equal(h.store.get(task.id)?.model, "late-b/two", "a late startup reply must not revert the switched model");
	assert.equal(h.store.get(task.id)?.thinking, "high", "a late startup reply must not revert the switched thinking level");
	assert.equal(h.store.get(task.id)?.sessionPath, "/sessions/child.jsonl", "the session path from the late reply still lands");
	child.emit({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "done on the fallback" }], stopReason: "stop" }] });
	child.emit({ type: "agent_settled" });
	const done = await h.runner.waitFor(task.id);
	assert.equal(done.status, TASK_STATUS.COMPLETED);
	assert.equal(done.result, "done on the fallback");
});

test("an inherited-model failure before the get_state identity arrives does not recover onto that same model", async () => {
	const h = harness({ state: {}, hold: (command) => command.type === "get_state" });
	const task = h.runner.run(request({ model: undefined, fallbacks: [{ model: "cr-inh/primary" }, { model: "cr-next/second" }] }));
	await tick();
	const child = h.children[0]!;
	const getState = child.written.find((command) => command.type === "get_state");
	assert.ok(getState, "get_state was sent at launch");
	// The inherited model fails (quota) before its get_state identity has arrived,
	// and the profile chain's first entry is that same inherited model.
	child.emit({ type: "agent_end", messages: [{ role: "assistant", content: [], stopReason: "error", errorMessage: "402 insufficient_balance: credits exhausted" }] });
	child.emit({ type: "agent_settled" });
	for (let i = 0; i < 6; i++) await tick();
	assert.deepEqual(child.written.filter((command) => command.type === "set_model"), [], "no recovery switch may be selected before the failed model's identity is known");
	assert.notEqual(h.store.get(task.id)?.status, TASK_STATUS.FAILED, "the task waits for the startup identity instead of settling failed");
	child.emit({ type: "response", id: getState.id, command: "get_state", success: true, data: { sessionFile: "/sessions/child.jsonl", model: { provider: "cr-inh", id: "primary" } } });
	for (let i = 0; i < 6; i++) await tick();
	assert.deepEqual(child.written.filter((command) => command.type === "set_model").map((command) => [command.provider, command.modelId]), [["cr-next", "second"]], "once identified, the failed inherited model is excluded and the next chain entry is selected");
	assert.equal(h.store.get(task.id)?.model, "cr-next/second");
	assert.equal(h.store.get(task.id)?.fallbackFrom, "cr-inh/primary");
	child.emit({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "done on the fallback" }], stopReason: "stop" }] });
	child.emit({ type: "agent_settled" });
	const done = await h.runner.waitFor(task.id);
	assert.equal(done.status, TASK_STATUS.COMPLETED);
	assert.equal(done.result, "done on the fallback");
	// The failed inherited model was recorded as tried and cooled down, so a later
	// launch pinned to it starts on the next entry instead of retrying it.
	const cooled = harness({ state: {} });
	const cooledTask = cooled.runner.run(request({ model: { provider: "cr-inh", id: "primary" }, fallbacks: [{ model: "cr-next/second" }] }));
	await tick();
	const cooledArgs = cooled.spawnOptions[0]!.args;
	assert.equal(cooledArgs[cooledArgs.indexOf("--model") + 1], "cr-next/second:high", "the identified failed model cools down for later launches");
	cooled.runner.cancel(cooledTask.id);
	await tick();
});

test("a failed get_state reply does not resolve the inherited identity or recover onto the inherited model", async () => {
	const h = harness({ state: {}, hold: (command) => command.type === "get_state" });
	const task = h.runner.run(request({ model: undefined, fallbacks: [{ model: "cr2-inh/primary" }, { model: "cr2-next/second" }] }));
	await tick();
	const child = h.children[0]!;
	const getStates = () => child.written.filter((command) => command.type === "get_state");
	// Quota failure settles before any identity arrives; the first chain entry is
	// the inherited model itself, so recovery must never select it blind.
	child.emit({ type: "agent_end", messages: [{ role: "assistant", content: [], stopReason: "error", errorMessage: "402 insufficient_balance: credits exhausted" }] });
	child.emit({ type: "agent_settled" });
	for (let i = 0; i < 6; i++) await tick();
	assert.deepEqual(child.written.filter((command) => command.type === "set_model"), [], "no switch is selected before the inherited identity is known");
	// Every get_state reply fails: identity never establishes, retries are bounded,
	// and the deferred recovery settles failed instead of guessing the chain head.
	for (let attempt = 0; attempt < 6; attempt++) {
		const reply = getStates().at(-1);
		assert.ok(reply, "a get_state attempt is in flight");
		child.emit({ type: "response", id: reply.id, command: "get_state", success: false, error: "state unavailable" });
		for (let i = 0; i < 6; i++) await tick();
		assert.deepEqual(child.written.filter((command) => command.type === "set_model"), [], "a failed get_state reply must not release recovery onto the chain head");
		if (h.store.get(task.id)?.status === "failed") break;
	}
	const done = await h.runner.waitFor(task.id);
	assert.equal(done.status, TASK_STATUS.FAILED, "retry exhaustion settles the deferred recovery failed");
	assert.match(done.error ?? "", /quota/, "the original terminal error is preserved");
	assert.equal(getStates().length, 3, "identity attempts are bounded (initial send plus two retries)");
});

test("errors another model would repeat, or an exhausted chain, fail the subagent as before", async () => {
	const context = harness({ state: {} });
	const contextTask = context.runner.run(request({ model: { provider: "fb-d", id: "one" }, fallbacks: [{ model: "fb-e/two" }] }));
	await tick();
	context.children[0].emit({ type: "agent_end", messages: [{ role: "assistant", content: [], stopReason: "error", errorMessage: "prompt is too long: maximum context length" }] });
	context.children[0].emit({ type: "agent_settled" });
	const failed = await context.runner.waitFor(contextTask.id);
	assert.equal(failed.status, TASK_STATUS.FAILED);
	assert.equal(context.children[0].written.some((command) => command.type === "set_model"), false);

	const none = harness({ state: {} });
	const noneTask = none.runner.run(request({ model: { provider: "fb-f", id: "only" } }));
	await tick();
	none.children[0].emit(quotaEnd);
	none.children[0].emit({ type: "agent_settled" });
	assert.equal((await none.runner.waitFor(noneTask.id)).status, TASK_STATUS.FAILED, "no chain, no fallback");

	const spent = harness({ state: {} });
	const spentTask = spent.runner.run(request({ model: { provider: "fb-g", id: "one" }, fallbacks: [{ model: "fb-h/two" }] }));
	await tick();
	spent.children[0].emit(quotaEnd);
	spent.children[0].emit({ type: "agent_settled" });
	await tick(); await tick(); await tick();
	spent.children[0].emit(quotaEnd);
	spent.children[0].emit({ type: "agent_settled" });
	const exhausted = await spent.runner.waitFor(spentTask.id);
	assert.equal(exhausted.status, TASK_STATUS.FAILED, "the last model failing ends the task");
	assert.match(exhausted.error ?? "", /quota/);
	assert.equal(spent.children[0].written.filter((command) => command.type === "set_model").length, 1);
});

test("a launch whose primary model is cooling down starts on the first usable fallback", async () => {
	const first = harness({ state: {} });
	const task = first.runner.run(request({ model: { provider: "fb-i", id: "cool" }, fallbacks: [{ model: "fb-j/warm" }] }));
	await tick();
	first.children[0].emit(quotaEnd);
	first.children[0].emit({ type: "agent_settled" });
	await tick(); await tick();
	const next = harness({ state: {} });
	next.runner.run(request({ model: { provider: "fb-i", id: "cool" }, thinking: "low", fallbacks: [{ model: "fb-j/warm", thinking: "high" }] }));
	await tick();
	const args = next.spawnOptions[0]!.args;
	assert.equal(args[args.indexOf("--model") + 1], "fb-j/warm:high", "the cooled primary is skipped at launch");
	assert.ok(task.id);
});

test("a fallback Pi refuses (no key, unknown model) gives way to the next one, and only the model actually used is announced", async () => {
	const announced: string[] = [];
	const h = harness({ state: {}, reject: (command) => command.type === "set_model" && command.provider === "fb-l", onFallback: (_task, change) => { announced.push(`${change.from}->${change.to}`); } });
	const task = h.runner.run(request({ model: { provider: "fb-k", id: "one" }, fallbacks: [{ model: "fb-l/two" }, { model: "fb-m/three" }] }));
	await tick();
	h.children[0].emit(quotaEnd);
	h.children[0].emit({ type: "agent_settled" });
	for (let i = 0; i < 6; i++) await tick();
	assert.deepEqual(h.children[0].written.filter((command) => command.type === "set_model").map((command) => `${command.provider}/${command.modelId}`), ["fb-l/two", "fb-m/three"]);
	assert.deepEqual(announced, ["fb-k/one->fb-m/three"]);
	assert.equal(h.store.get(task.id)?.model, "fb-m/three");
	assert.notEqual(h.store.get(task.id)?.status, TASK_STATUS.FAILED);
	const none = harness({ state: {}, reject: (command) => command.type === "set_model" });
	const lost = none.runner.run(request({ model: { provider: "fb-n", id: "one" }, fallbacks: [{ model: "fb-o/two" }] }));
	await tick();
	none.children[0].emit(quotaEnd);
	none.children[0].emit({ type: "agent_settled" });
	const failed = await none.runner.waitFor(lost.id);
	assert.equal(failed.status, TASK_STATUS.FAILED);
	assert.match(failed.error ?? "", /could not switch to fb-o\/two: No API key/);
});

test("starting on a fallback because the primary is cooling down is announced like any other switch", async () => {
	const first = harness({ state: {} });
	first.runner.run(request({ model: { provider: "fb-p", id: "cool" }, fallbacks: [{ model: "fb-q/warm" }] }));
	await tick();
	first.children[0].emit(quotaEnd);
	first.children[0].emit({ type: "agent_settled" });
	await tick(); await tick();
	const announced: Array<{ from: string; to: string; category: string; launch?: boolean }> = [];
	const next = harness({ state: {}, onFallback: (_task, change) => { announced.push(change); } });
	next.runner.run(request({ model: { provider: "fb-p", id: "cool" }, fallbacks: [{ model: "fb-q/warm" }] }));
	await tick();
	assert.deepEqual(announced, [{ from: "fb-p/cool", to: "fb-q/warm", category: "quota", launch: true }]);
});

test("the task record remembers the model a fallback moved away from", async () => {
	const h = harness({ state: {} });
	const task = h.runner.run(request({ model: { provider: "fb-r", id: "one" }, fallbacks: [{ model: "fb-s/two" }] }));
	await tick();
	h.children[0].emit(quotaEnd);
	h.children[0].emit({ type: "agent_settled" });
	for (let i = 0; i < 4; i++) await tick();
	assert.equal(h.store.get(task.id)?.fallbackFrom, "fb-r/one");
	assert.equal(h.store.get(task.id)?.model, "fb-s/two");
});

test("a fallback step without its own effort runs at the agent's configured effort", async () => {
	const h = harness({ state: {} });
	h.runner.run(request({ model: { provider: "fb-u", id: "one" }, thinking: "high", fallbacks: [{ model: "fb-v/two", thinking: "low" }, { model: "fb-w/three" }] }));
	await tick();
	for (let round = 0; round < 2; round++) {
		h.children[0].emit(quotaEnd);
		h.children[0].emit({ type: "agent_settled" });
		for (let i = 0; i < 6; i++) await tick();
	}
	assert.deepEqual(h.children[0].written.filter((command) => command.type === "set_thinking_level").map((command) => command.level), ["low", "high"]);
});

test("a launch fallback is announced only once the child actually started", async () => {
	const first = harness({ state: {} });
	first.runner.run(request({ model: { provider: "fb-x", id: "cool" }, fallbacks: [{ model: "fb-y/warm" }] }));
	await tick();
	first.children[0].emit(quotaEnd);
	first.children[0].emit({ type: "agent_settled" });
	await tick(); await tick();
	const announced: string[] = [];
	const failing = harness({ failStart: true, onFallback: (_task, change) => { announced.push(change.to); } });
	const task = failing.runner.run(request({ model: { provider: "fb-x", id: "cool" }, fallbacks: [{ model: "fb-y/warm" }] }));
	await failing.runner.waitFor(task.id);
	assert.deepEqual(announced, [], "a spawn that failed announces nothing");
	const starting = harness({ state: {}, onFallback: (_task, change) => { announced.push(change.to); } });
	starting.runner.run(request({ model: { provider: "fb-x", id: "cool" }, fallbacks: [{ model: "fb-y/warm" }] }));
	await tick();
	assert.deepEqual(announced, ["fb-y/warm"]);
});

test("a task cancelled after Pi accepted the new model records that model", async () => {
	const h = harness({ state: {}, hold: (command) => command.type === "set_thinking_level" });
	const task = h.runner.run(request({ model: { provider: "fb-z", id: "one" }, fallbacks: [{ model: "fb-za/two", thinking: "low" }] }));
	await tick();
	h.children[0].emit(quotaEnd);
	h.children[0].emit({ type: "agent_settled" });
	for (let i = 0; i < 4; i++) await tick();
	h.runner.cancel(task.id);
	const done = await h.runner.waitFor(task.id);
	assert.equal(done.model, "fb-za/two");
	assert.equal(done.fallbackFrom, "fb-z/one");
});

// S19: a message to a child stuck in a command reaches it. Pi's `steer` waits
// for the running tool, so an urgent message aborts the run and arrives as the
// next prompt once the child is idle; the abort never ends the task.
const verifier: AgentDefinition = { ...explorer, name: "gentle-ai-verify" };
const holdAbort = { state: {}, hold: (command: Record<string, unknown>) => command.type === "abort" };

function abortRun(child: FakeChild, callId = "t1"): void {
	child.emit({ type: "tool_execution_end", toolCallId: callId, isError: true, result: { content: [{ type: "text", text: "Command aborted" }] } });
	child.emit({ type: "agent_end", messages: [{ role: "assistant", content: [], stopReason: "aborted" }] });
	child.emit({ type: "agent_settled", aborted: true });
}

function answerAbort(child: FakeChild): void {
	const abort = child.written.find((command) => command.type === "abort");
	assert.ok(abort, "the runner asked the child to abort its run");
	child.emit({ type: "response", id: abort.id, command: "abort", success: true });
}

test("S19: an urgent message interrupts the running tool, arrives as the next prompt and the task keeps running", async () => {
	const h = harness(holdAbort);
	const task = h.runner.run(request());
	await tick();
	const child = h.children[0];
	child.emit({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "sleep 999" } });
	await tick();
	assert.equal(h.runner.interrupt(task.id, "Stop and report what you have"), "interrupted");
	await tick();
	assert.equal(child.written.filter((command) => command.type === "abort").length, 1);
	assert.equal(child.written.some((command) => command.type === "steer"), false, "an urgent message never waits behind the running tool");
	abortRun(child);
	await tick();
	assert.equal(child.written.filter((command) => command.type === "prompt").length, 1, "the message waits until the aborted run is idle");
	assert.equal(h.store.get(task.id)?.status, TASK_STATUS.RUNNING, "the interrupt-originated abort is not a terminal outcome");
	answerAbort(child);
	await tick();
	assert.equal(child.written.filter((command) => command.type === "prompt").at(-1)?.message, "Stop and report what you have");
	const running = h.store.get(task.id)!;
	assert.equal(running.status, TASK_STATUS.RUNNING);
	assert.equal(running.error, null);
	assert.ok(h.store.thread(task.id).items.some((item) => item.kind === THREAD_ITEM.NOTE && item.text === "interrupted bash to deliver an urgent message"));
	child.emit({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "Partial report." }] }] });
	child.emit({ type: "agent_settled" });
	const done = await h.runner.waitFor(task.id);
	assert.equal(done.status, TASK_STATUS.COMPLETED);
	assert.equal(done.result, "Partial report.");
});

test("S19: an urgent message without a tool in flight is steered, and a plain abort still ends the task", async () => {
	const h = harness();
	const task = h.runner.run(request());
	await tick();
	const child = h.children[0];
	assert.equal(h.runner.interrupt(task.id, "Also check lib/"), "steered");
	await tick();
	assert.equal(child.written.some((command) => command.type === "abort"), false);
	assert.equal(child.written.filter((command) => command.type === "steer").at(-1)?.message, "Also check lib/");
	assert.equal(h.runner.interrupt("no-such-task", "x"), undefined);
	child.emit({ type: "agent_end", messages: [{ role: "assistant", content: [], stopReason: "aborted" }] });
	child.emit({ type: "agent_settled" });
	const done = await h.runner.waitFor(task.id);
	assert.equal(done.status, TASK_STATUS.FAILED, "an abort the parent did not request keeps its terminal outcome");
	assert.equal(done.error, "assistant aborted");
});

test("S19: the running tool reports its start, a bounded redacted command and the redacted tail of its output", async () => {
	const h = harness();
	const task = h.runner.run(request());
	await tick();
	const child = h.children[0];
	assert.equal(h.runner.runningTool(task.id), undefined, "no tool in flight");
	child.emit({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: `API_TOKEN=sk-live-abcdefghijklmnop pnpm test \\\n  --reporter dot ${"x".repeat(300)}` } });
	await tick();
	const started = h.runner.runningTool(task.id)!;
	assert.equal(started.name, "bash");
	assert.equal(typeof started.startedAt, "number");
	assert.equal(started.tail, "");
	assert.equal(started.command.length, 200);
	assert.match(started.command, /^API_TOKEN=\[redacted\] pnpm test \\ --reporter dot x+…$/);
	assert.doesNotMatch(started.command, /sk-live/);
	const output = ["one", "two", "three", "four", "five", "six", "Authorization: Bearer abc.def.ghi", "", "done 7/9"].join("\n");
	child.emit({ type: "tool_execution_update", toolCallId: "t1", partialResult: { content: [{ type: "text", text: output }] } });
	await tick();
	assert.equal(h.runner.runningTool(task.id)?.tail, "four\nfive\nsix\nAuthorization: [redacted]\ndone 7/9");
	child.emit({ type: "tool_execution_update", toolCallId: "t1", partialResult: { content: [{ type: "text", text: "y".repeat(2000) }] } });
	await tick();
	assert.equal(h.runner.runningTool(task.id)?.tail.length, 600, "the tail is bounded");
	child.emit({ type: "tool_execution_start", toolCallId: "t2", toolName: "read", args: { path: "lib/a.ts" } });
	child.emit({ type: "tool_execution_end", toolCallId: "t1", isError: false });
	await tick();
	assert.equal(h.runner.runningTool(task.id)?.command, '{"path":"lib/a.ts"}', "a tool without a command shows its arguments");
	child.emit({ type: "tool_execution_end", toolCallId: "t2", isError: false });
	await tick();
	assert.equal(h.runner.runningTool(task.id), undefined);
	assert.doesNotMatch(JSON.stringify(h.store.get(task.id)), /API_TOKEN|reporter dot|done 7\/9/, "the task record persists no running-tool command or output");
	h.runner.cancel(task.id);
	await h.runner.waitFor(task.id);
});

test("S18: at the verification budget the verifier is interrupted and asked for its verdict, which completes the task", async () => {
	const budget = 60 * 60_000;
	const h = harness({ ...holdAbort, verifyBudgetMs: budget, stallTimeoutMs: 2 * budget, toolStallTimeoutMs: 2 * budget });
	const task = h.runner.run(request({ agent: verifier }));
	await tick();
	const child = h.children[0];
	child.emit({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "pnpm test" } });
	await tick();
	h.advance(budget);
	await tick();
	assert.equal(child.written.filter((command) => command.type === "abort").length, 1, "the budget interrupts the running probe");
	abortRun(child);
	answerAbort(child);
	await tick();
	assert.equal(child.written.filter((command) => command.type === "prompt").at(-1)?.message, VERIFY_BUDGET_MESSAGE);
	assert.equal(VERIFY_BUDGET_MESSAGE, "Verification budget exhausted: stop running probes and return your verdict now: what passed, what failed, and the exact checks left unrun.");
	child.emit({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "partial: unit passed, e2e unrun" }] }] });
	child.emit({ type: "agent_settled" });
	const done = await h.runner.waitFor(task.id);
	assert.equal(done.status, TASK_STATUS.COMPLETED);
	assert.equal(done.result, "partial: unit passed, e2e unrun");
	assert.ok(h.timers.filter((timer) => timer.ms === VERDICT_GRACE_MS).every((timer) => timer.cancelled), "the grace ends with the task");
});

test("S18: a verifier that gives no verdict within the grace times out with its last answer kept", async () => {
	const budget = 60 * 60_000;
	const h = harness({ ...holdAbort, verifyBudgetMs: budget, stallTimeoutMs: 2 * budget, toolStallTimeoutMs: 2 * budget });
	const task = h.runner.run(request({ agent: verifier }));
	await tick();
	const child = h.children[0];
	child.emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Unit tests passed; running e2e." } });
	child.emit({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "pnpm e2e" } });
	await tick();
	h.advance(budget);
	await tick();
	assert.equal(h.store.get(task.id)?.status, TASK_STATUS.RUNNING, "the budget asks for a verdict before stopping");
	assert.equal(VERDICT_GRACE_MS, 3 * 60_000);
	h.advance(VERDICT_GRACE_MS);
	const done = await h.runner.waitFor(task.id);
	assert.equal(done.status, TASK_STATUS.TIMED_OUT);
	assert.equal(done.error, "verification budget of 60 min exhausted; no verdict 3 min after asking for one");
	assert.equal(done.result, "Unit tests passed; running e2e.", "the last answer text is kept as the result");
});

test("S18: a verifier's tool stall interrupts the probe and asks for a verdict instead of a silent kill", async () => {
	const h = harness({ ...holdAbort, stallTimeoutMs: FOUR_MIN_MS, toolStallTimeoutMs: 30 * 60_000 });
	const task = h.runner.run(request({ agent: verifier }));
	await tick();
	const child = h.children[0];
	child.emit({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "pnpm test" } });
	await tick();
	const toolTimer = h.timers.filter((timer) => timer.ms === 30 * 60_000 && !timer.cancelled).at(-1)!;
	toolTimer.fn();
	await tick();
	assert.equal(h.store.get(task.id)?.status, TASK_STATUS.RUNNING);
	assert.equal(child.written.filter((command) => command.type === "abort").length, 1);
	assert.ok(h.store.thread(task.id).items.some((item) => item.kind === THREAD_ITEM.NOTE && item.text === "interrupted bash to deliver an urgent message"));
	const grace = h.timers.filter((timer) => timer.ms === VERDICT_GRACE_MS && !timer.cancelled);
	assert.equal(grace.length, 1);
	grace[0].fn();
	const done = await h.runner.waitFor(task.id);
	assert.equal(done.status, TASK_STATUS.TIMED_OUT);
	assert.equal(done.error, 'stalled for 30 min with tool "bash" still running after: bash; no verdict 3 min after the interrupt');
});

test("S18: the verification budget and verdict grace apply to gentle-ai-verify only", async () => {
	const budget = 60 * 60_000;
	const h = harness({ verifyBudgetMs: budget, stallTimeoutMs: FOUR_MIN_MS, toolStallTimeoutMs: 30 * 60_000 });
	const task = h.runner.run(request());
	await tick();
	assert.equal(h.timers.filter((timer) => timer.ms === budget).length, 0, "no budget for other agents");
	h.children[0].emit({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "pnpm test" } });
	await tick();
	h.timers.filter((timer) => timer.ms === 30 * 60_000 && !timer.cancelled).at(-1)!.fn();
	const done = await h.runner.waitFor(task.id);
	assert.equal(done.status, TASK_STATUS.TIMED_OUT);
	assert.equal(done.error, 'stalled for 30 min with tool "bash" still running after: bash');
	assert.equal(h.children[0].written.some((command) => command.type === "abort"), false);
});

test("S18: runner exposes the packaged probe runner only to the verifier", async () => {
	for (const agent of [verifier, explorer]) {
		const h = harness();
		const task = h.runner.run(request({ agent, env: { GENTLE_PI_VERIFIER_PROBE_RUNNER: "/stale/runner" } }));
		await tick();
		const runner = h.spawnOptions[0].env.GENTLE_PI_VERIFIER_PROBE_RUNNER;
		if (agent === verifier) {
			assert.ok(runner && isAbsolute(runner));
			assert.equal(basename(runner), "run-probe.mjs");
			assert.equal(basename(dirname(runner)), "scripts");
			assert.equal(dirname(runner), dirname(h.spawnOptions[0].env.GENTLE_PI_VERIFIER_PREPARER!));
		} else assert.equal(runner, undefined);
		h.runner.cancel(task.id);
		await tick();
	}
});

test("missing credentials before the first turn retry the original prompt only on configured models", async () => {
	const h = harness({ state: {}, hold: command => command.type === "prompt" });
	const task = h.runner.run(request({ model: { provider: "missing-a", id: "one" }, fallbacks: [{ model: "missing-b/two" }, { model: "available/three" }] }));
	await tick();
	const child = h.children[0];
	const prompts = () => child.written.filter(command => command.type === "prompt");
	for (const provider of ["missing-a", "missing-b"]) {
		child.emit({ type: "response", command: "prompt", id: prompts().at(-1)!.id, success: false, error: `No API key found for ${provider}.\n\nLog in.` });
		await tick(); await tick(); await tick();
	}
	assert.deepEqual(child.written.filter(c => c.type === "set_model").map(c => c.provider), ["missing-b", "available"]);
	assert.deepEqual(prompts().map(p => p.message), Array(3).fill(prompts()[0].message));
	assert.equal(h.store.get(task.id)?.model, "available/three");
	child.emit({ type: "response", command: "prompt", id: prompts().at(-1)!.id, success: true });
	child.emit({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" }] });
	child.emit({ type: "agent_settled" });
	assert.equal((await h.runner.waitFor(task.id)).status, TASK_STATUS.COMPLETED);
});

test("missing credentials without a fallback identify the pin and do not switch models", async () => {
	const h = harness({ state: {}, hold: command => command.type === "prompt" });
	const task = h.runner.run(request({ model: { provider: "missing-c", id: "one" } }));
	await tick();
	const child = h.children[0];
	child.emit({ type: "response", command: "prompt", id: child.written.find(c => c.type === "prompt")!.id, success: false, error: "No API key found for missing-c.\n\nLog in." });
	const done = await h.runner.waitFor(task.id);
	assert.equal(done.status, TASK_STATUS.FAILED);
	assert.match(done.error ?? "", /missing-c\/one.*subagents\.json/);
	assert.equal(child.written.some(c => c.type === "set_model"), false);
});
