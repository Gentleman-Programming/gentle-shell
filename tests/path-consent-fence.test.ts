import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, parse, relative } from "node:path";
import test from "node:test";
import { runToolCall, type RunToolCallOptions } from "@earendil-works/pi-agent-core";
import { SessionManager, type ExtensionAPI, type ExtensionContext, type ToolCallEventResult } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createGentleAiExtension } from "../extensions/gentle-ai.ts";
import { isTempTarget, PATH_CONSENT_PARENT_ASKS_ENV, PATH_CONSENT_ROOTS_ENV, PATH_CONSENT_TARGETS_ENV } from "../lib/path-consent-fence.ts";
import type { PermissionMode } from "../lib/permission-mode-policy.ts";
import { SESSION_WORKTREE_ENTRY, SessionWorktreeRegistry, worktreeGitEnvironment } from "../lib/session-worktree-registry.ts";
import { PARENT_SUPER_YOLO_ENV } from "../lib/yolo-session-policy.ts";

// path-consent-reads-and-children S1: only write and edit ask, so the dialog names one scope.
const prompt = (tool: string, path: string) => ["Allow access outside the session worktree?", `${tool}: ${path} (approval covers only this target, here and in subagents, for the rest of the session)`];
const outsideDir = join(parse(process.cwd()).root, "__gentle_path_consent_fixture__");
const outside = join(outsideDir, "notes.md");
const declined = { block: true, reason: "Gentle AI safety policy blocked the path access because it was not confirmed." };
const headless = (path: string) => ({ block: true, reason: `Gentle AI safety policy requires interactive confirmation before accessing paths outside the session worktree: ${path}. Ask the user for an explicit safer plan.` });
const noHuman = (path: string) => ({ block: true, reason: `Gentle AI safety policy blocked the path access because no human could be asked to confirm it: ${path}. The parent session must approve this path first, or launch the subagent with access to it.` });

function fixture(t: test.TestContext, options: { mode?: PermissionMode; hasUI?: boolean; approve?: boolean; confirm?: () => Promise<boolean>; skills?: boolean; classify?: () => "allow" | "deny"; env?: NodeJS.ProcessEnv } = {}) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "path-consent-")));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const repo = join(dir, "repo"), config = join(dir, "config");
	// The exemption test names an existing directory outside the fixture as
	// TMPDIR. The hook is probed without executing a write.
	const temp = options.skills ? join(process.cwd(), "assets") : join(dir, "scratch");
	for (const path of [repo, config]) mkdirSync(path);
	if (options.skills) isolateFixedTempRoots(t, temp, realpathSync(process.cwd()), repo);
	else mkdirSync(temp);
	const gitConfig = join(dir, "git-config");
	writeFileSync(gitConfig, "");
	const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", `core.hooksPath=${config}`, "-c", "commit.gpgsign=false", ...args], {
		env: { ...worktreeGitEnvironment(), GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: "1" }, stdio: "pipe",
	});
	git("init", "--quiet", `--template=${config}`);
	writeFileSync(join(config, "permission-mode.json"), JSON.stringify({ schema: "gentle-pi.permission-mode/v1", mode: options.mode ?? "normal" }));
	const manager = SessionManager.inMemory(repo);
	const prompts: string[][] = [], permissionEvents: unknown[] = [];
	const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> | void }>();
	const handlers = new Map<string, ((event: any, ctx: ExtensionContext) => unknown)[]>();
	const pi = {
		on(name: string, handler: (event: any, ctx: ExtensionContext) => unknown) { handlers.set(name, [...handlers.get(name) ?? [], handler]); },
		events: { on() {}, emit(name: string, data: unknown) { if (name === "pi-permission-system:permission-request") permissionEvents.push(data); } },
		registerTool() {}, registerCommand(name: string, definition: { handler: (args: string, ctx: ExtensionContext) => Promise<void> | void }) { commands.set(name, definition); }, registerShortcut() {}, registerMessageRenderer() {}, registerFlag() {},
		getFlag: () => false, getActiveTools: () => [], getAllTools: () => [],
		appendEntry: (type: string, data: unknown) => { manager.appendCustomEntry(type, data); },
	};
	const env = { GENTLE_PI_AGENTS_CHILD: "0", GENTLE_PI_CONFIG_HOME: config, TMPDIR: temp, ...options.env };
	let classifications = 0;
	createGentleAiExtension({
		processEnv: env,
		nativeReviewCli: null,
		resolveTelemetryTriggerBinary: () => { throw new Error("No native telemetry in fixture"); },
		autoPermissionClassifier: { run: async () => { classifications++; return { status: "available", decision: options.classify?.() ?? "deny", reason: "Fixture restriction" }; }, cancel() {} },
	})(pi as unknown as ExtensionAPI);
	const ctx = {
		cwd: repo, mode: "tui", hasUI: options.hasUI ?? true, sessionManager: manager,
		model: { id: "fixture", provider: "fixture" }, signal: new AbortController().signal,
		ui: { confirm: async (...args: string[]) => { prompts.push(args); return options.confirm ? options.confirm() : options.approve === true; }, setStatus() {}, setWidget() {} },
	} as unknown as ExtensionContext;
	async function emit(name: string, event: unknown, on: ExtensionContext = ctx) {
		for (const fn of handlers.get(name) ?? []) {
			const verdict = await fn(event, on);
			if (verdict !== undefined) return verdict;
		}
		return undefined;
	}
	let callId = 0;
	return { dir, repo, config, temp, git, manager, ctx, pi, env, commands, prompts, permissionEvents, emit, classifications: () => classifications,
		call: (toolName: string, input: unknown, on?: ExtensionContext) => emit("tool_call", { type: "tool_call", toolName, input, toolCallId: `path-${++callId}` }, on),
	};
}

function isolateFixedTempRoots(t: test.TestContext, temp: string, target: string, repo: string) {
	const env = { TMPDIR: temp };
	if (isTempTarget(target, env)) {
		// A fixture target may live under a fixed temp root. Redirect only the
		// fixed aliases to the worktree so TMPDIR remains a distinct exemption.
		const native = realpathSync.native;
		t.mock.method(realpathSync, "native", (path: string) => native(path === "/tmp" || path === "/var/tmp" ? repo : path));
	}
	assert.equal(isTempTarget(target, env), false);
}

function worktreeFixture(t: test.TestContext) {
	const f = fixture(t, { hasUI: false });
	isolateFixedTempRoots(t, f.temp, f.dir, f.repo);
	return f;
}

const inputs = (path: string) => [
	["read", { path }], ["write", { path, content: "fixture" }], ["edit", { path, edits: [] }],
	["grep", { path, pattern: "fixture" }], ["find", { path, pattern: "*" }], ["ls", { path }],
] as const;

const mutating = (tool: string) => tool === "write" || tool === "edit";
const readOnlyInputs = (path: string) => inputs(path).filter(([tool]) => !mutating(tool));

test("write and edit ask for the exact outside target and a refusal blocks; read-only tools never ask (S1)", async t => {
	const f = fixture(t);
	for (const [tool, input] of inputs(outside)) assert.deepEqual(await f.call(tool, input), mutating(tool) ? declined : undefined, tool);
	const asking = inputs(outside).filter(([tool]) => mutating(tool));
	assert.deepEqual(f.prompts, asking.map(([tool]) => prompt(tool, outside)));
	for (const [index, [toolName]] of asking.entries()) {
		const request = f.permissionEvents[2 * index] as { requestId: string };
		assert.ok(request.requestId);
		for (const [phase, state] of ["waiting", "denied"].entries()) {
			assert.deepEqual(f.permissionEvents[2 * index + phase], { requestId: request.requestId, state, source: "tool_call",
				message: "Gentle AI safety policy requires confirmation for this tool call.", toolName });
		}
	}
	assert.equal(f.permissionEvents.length, 4);
});

// S1: reading outside the worktree never asks, in every mode and every agent.
for (const mode of ["normal", "auto", "yolo", "super-yolo"] as const) {
	test(`${mode}: read-only tools outside the worktree never ask in the primary session (S1)`, async t => {
		const f = fixture(t, { mode, classify: () => "allow" });
		for (const [tool, input] of readOnlyInputs(outside)) assert.equal(await f.call(tool, input), undefined, tool);
		assert.deepEqual(f.prompts, []);
		assert.deepEqual(f.permissionEvents, []);
	});
}

const namedAgentStart = { type: "before_agent_start", prompt: "task", systemPrompt: "", systemPromptOptions: { appendSystemPrompt: "base" }, agent: { name: "worker" } };

test("an in-process subagent reads outside without asking and still asks to write (S1)", async t => {
	const f = fixture(t);
	await f.emit("before_agent_start", namedAgentStart);
	for (const [tool, input] of readOnlyInputs(outside)) assert.equal(await f.call(tool, input), undefined, tool);
	assert.deepEqual(await f.call("write", { path: outside, content: "fixture" }), declined);
	assert.deepEqual(f.prompts, [prompt("write", outside)]);
});

// S1 matrix: every mode × every subagent kind reads outside without a question.
for (const mode of ["normal", "auto", "yolo", "super-yolo"] as const) {
	for (const kind of ["in-process", "relayed", "headless"] as const) {
		test(`${mode}: a ${kind} subagent's read-only tools outside the worktree never ask (S1)`, async t => {
			const f = fixture(t, { mode, classify: () => "allow", ...kind === "in-process" ? {}
				: kind === "relayed" ? { env: { GENTLE_PI_AGENTS_CHILD: "1", [PATH_CONSENT_PARENT_ASKS_ENV]: "1" } }
				: { hasUI: false, env: { GENTLE_PI_AGENTS_CHILD: "1" } } });
			if (kind === "in-process") await f.emit("before_agent_start", namedAgentStart);
			for (const [tool, input] of readOnlyInputs(outside)) assert.equal(await f.call(tool, input), undefined, tool);
			assert.deepEqual(f.prompts, []);
			assert.deepEqual(f.permissionEvents, []);
		});
	}
}

for (const relayed of [false, true]) {
	test(`a ${relayed ? "relayed-UI" : "headless"} child process reads outside without asking and still asks to write (S1)`, async t => {
		const f = fixture(t, relayed
			? { env: { GENTLE_PI_AGENTS_CHILD: "1", [PATH_CONSENT_PARENT_ASKS_ENV]: "1" } }
			: { hasUI: false, env: { GENTLE_PI_AGENTS_CHILD: "1" } });
		for (const [tool, input] of readOnlyInputs(outside)) assert.equal(await f.call(tool, input), undefined, tool);
		assert.deepEqual(await f.call("write", { path: outside, content: "fixture" }), relayed ? declined : headless(outside));
		assert.deepEqual(f.prompts, relayed ? [prompt("write", outside)] : []);
	});
}

// S2: a child launched from a Super Yolo session is Super Yolo for permission asks;
// S3: sensitive-path denials still come first.
const guardedCommand = "git push origin main";
const unconfirmedCommand = { block: true, reason: "Gentle AI safety policy blocked the command because it was not confirmed." };

function isolateUserGuardrails(t: test.TestContext, config: string) {
	// Guarded-command configuration is read from the live process environment.
	const previous = process.env.GENTLE_PI_CONFIG_HOME;
	process.env.GENTLE_PI_CONFIG_HOME = config;
	t.after(() => { if (previous === undefined) delete process.env.GENTLE_PI_CONFIG_HOME; else process.env.GENTLE_PI_CONFIG_HOME = previous; });
}

for (const relayed of [false, true]) {
	test(`a ${relayed ? "relayed-UI" : "headless"} child of a Super Yolo session writes outside and runs a guarded command without asking, but secrets stay denied (S2, S3)`, async t => {
		const f = fixture(t, { hasUI: relayed, env: { GENTLE_PI_AGENTS_CHILD: "1", [PARENT_SUPER_YOLO_ENV]: "1", ...relayed ? { [PATH_CONSENT_PARENT_ASKS_ENV]: "1" } : {} } });
		isolateUserGuardrails(t, f.config);
		for (const [tool, input] of inputs(outside)) assert.equal(await f.call(tool, input), undefined, tool);
		assert.equal(await f.call("bash", { command: guardedCommand }), undefined);
		const secret = join(outsideDir, ".en" + "v");
		for (const [tool, input] of inputs(secret)) assert.deepEqual(await f.call(tool, input), sensitiveBlock(secret), tool);
		assert.deepEqual(f.prompts, []);
		assert.deepEqual(f.permissionEvents, []);
	});
}

for (const [label, env] of [
	["a child without the flag", { GENTLE_PI_AGENTS_CHILD: "1" }],
	...["0", "true", " 1", "", "1 ", "01", "yes", "TRUE"].map(value => [`a child with the flag ${JSON.stringify(value)}`, { GENTLE_PI_AGENTS_CHILD: "1", [PARENT_SUPER_YOLO_ENV]: value }] as const),
	["a primary session with the flag", { GENTLE_PI_AGENTS_CHILD: "0", [PARENT_SUPER_YOLO_ENV]: "1" }],
] as const) {
	test(`${label} keeps asking to write outside and to run a guarded command (S2)`, async t => {
		const f = fixture(t, { env: { [PATH_CONSENT_PARENT_ASKS_ENV]: "1", ...env } });
		isolateUserGuardrails(t, f.config);
		assert.deepEqual(await f.call("write", { path: outside, content: "fixture" }), declined);
		assert.deepEqual(await f.call("bash", { command: guardedCommand }), unconfirmedCommand);
		assert.equal(f.prompts.length, 2);
		assert.deepEqual(f.prompts[0], prompt("write", outside));
	});
}

test("a child reads the Super Yolo flag only at startup; setting it later grants nothing (S2)", async t => {
	const f = fixture(t, { env: { GENTLE_PI_AGENTS_CHILD: "1", [PATH_CONSENT_PARENT_ASKS_ENV]: "1" } });
	f.env[PARENT_SUPER_YOLO_ENV] = "1";
	assert.deepEqual(await f.call("write", { path: outside, content: "fixture" }), declined);
	assert.deepEqual(f.prompts, [prompt("write", outside)]);
});

test("an in-process subagent of a Super Yolo session writes outside and runs a guarded command without asking, but secrets stay denied (S2, S3)", async t => {
	const f = fixture(t, { mode: "super-yolo" });
	isolateUserGuardrails(t, f.config);
	assert.equal(await f.call("ls", {}), undefined, "a primary call settles the session mode, as session_start does");
	await f.emit("before_agent_start", namedAgentStart);
	for (const [tool, input] of inputs(outside)) assert.equal(await f.call(tool, input), undefined, tool);
	assert.equal(await f.call("bash", { command: guardedCommand }), undefined);
	const secret = join(outsideDir, ".en" + "v");
	assert.deepEqual(await f.call("read", { path: secret }), sensitiveBlock(secret));
	assert.deepEqual(f.prompts, []);
});

test("an in-process subagent of another session is not Super Yolo (S2)", async t => {
	const f = fixture(t, { mode: "super-yolo" });
	assert.equal(await f.call("ls", {}), undefined, "the primary session settles Super Yolo");
	const other = { ...f.ctx, sessionManager: SessionManager.inMemory(f.repo) } as ExtensionContext;
	await f.emit("before_agent_start", namedAgentStart, other);
	assert.deepEqual(await f.call("write", { path: outside, content: "fixture" }, other), declined);
	assert.deepEqual(f.prompts, [prompt("write", outside)]);
});

// S3: built at runtime so no literal secret path sits in this file.
const secretPaths = () => [join(outsideDir, "auth" + ".json"), join(homedir(), ".s" + "sh", "id_" + "rsa"), join(outsideDir, "sec" + "rets", "notes.md")];

for (const child of [false, true]) {
	test(`a Super Yolo ${child ? "child" : "primary session"} still denies auth.json, ~/.ssh/id_rsa and secrets/ for every file tool (S3)`, async t => {
		const f = fixture(t, child ? { env: { GENTLE_PI_AGENTS_CHILD: "1", [PARENT_SUPER_YOLO_ENV]: "1", [PATH_CONSENT_PARENT_ASKS_ENV]: "1" } } : { mode: "super-yolo" });
		for (const path of secretPaths()) for (const [tool, input] of inputs(path)) assert.deepEqual(await f.call(tool, input), sensitiveBlock(path), `${tool} ${path}`);
		assert.deepEqual(f.prompts, []);
		assert.deepEqual(f.permissionEvents, []);
	});
}

test("a Super Yolo child keeps the child block on recognized destructive commands (S2)", async t => {
	const f = fixture(t, { env: { GENTLE_PI_AGENTS_CHILD: "1", [PARENT_SUPER_YOLO_ENV]: "1", [PATH_CONSENT_PARENT_ASKS_ENV]: "1" } });
	const command = ["git", "reset", "--" + "hard"].join(" ");
	assert.deepEqual(await f.call("bash", { command }), { block: true, reason: "Gentle AI child safety blocked a recognized destructive command. Return an explicit safer plan to the parent; children cannot authorize data loss." });
	assert.deepEqual(f.prompts, []);
});

test("a rejected confirmation explicitly blocks execution and leaves no grant", async t => {
	const disconnect = new Error("fixture UI disconnected");
	const f = fixture(t, { confirm: async () => { throw disconnect; } });
	const blocked = { block: true, reason: "Gentle AI safety policy blocked the path access because it was not confirmed." };
	let executed = 0;
	let verdict: ToolCallEventResult | undefined;
	const result = await runToolCall({ type: "toolCall", name: "write", id: "disconnect", arguments: { path: outside, content: "fixture" } }, {
		assistantMessage: {} as RunToolCallOptions["assistantMessage"],
		context: { messages: [] },
		tools: [{ name: "write", label: "Fixture write", description: "Count executions without touching the file", parameters: Type.Object({ path: Type.String(), content: Type.String() }),
			execute: async () => { executed++; return { content: [], details: undefined }; } }],
		beforeToolCall: async ({ args }) => verdict = await f.call("write", args) as typeof verdict,
	});
	assert.equal(result.isError, true);
	assert.equal(executed, 0);
	const request = f.permissionEvents[0] as { requestId: string };
	assert.ok(request.requestId);
	assert.deepEqual(f.permissionEvents, ["waiting", "denied"].map(state => ({ requestId: request.requestId, state, source: "tool_call",
		message: "Gentle AI safety policy requires confirmation for this tool call.", toolName: "write" })));
	assert.deepEqual({ verdict, content: result.result.content }, { verdict: blocked, content: [{ type: "text", text: blocked.reason }] });
	Object.assign(f.ctx, { hasUI: false });
	assert.deepEqual(await f.call("write", { path: outside, content: "fixture" }), headless(outside));
	assert.deepEqual(f.prompts, [prompt("write", outside)]);
	assert.equal(f.permissionEvents.length, 2);
});

test("headless outside access is denied without showing an ask", async t => {
	const f = fixture(t, { hasUI: false, approve: true });
	assert.deepEqual(await f.call("write", { path: outside, content: "fixture" }), headless(outside));
	assert.deepEqual(f.prompts, []);
	assert.deepEqual(f.permissionEvents, []);
});

test("inside targets pass without rewriting the tool input", async t => {
	const f = worktreeFixture(t);
	f.ctx.cwd = join(f.repo, "session");
	mkdirSync(f.ctx.cwd);
	f.ctx.sessionManager = SessionManager.inMemory(f.ctx.cwd);
	for (const [tool, input] of inputs("../subdir/file.txt")) {
		const original = structuredClone(input);
		assert.equal(await f.call(tool, Object.freeze(input)), undefined, tool);
		assert.deepEqual(input, original);
	}
	assert.equal(await f.call("ls", {}), undefined);
	assert.deepEqual(f.prompts, []);
});

test("the existing session registry admits a linked worktree in the same clone", async t => {
	const f = worktreeFixture(t);
	f.git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--quiet", "--allow-empty", "-m", "Fixture");
	const linked = join(f.dir, "linked"), path = join(linked, "file.md");
	f.git("worktree", "add", "--quiet", "--detach", linked);
	assert.deepEqual(await f.call("write", { path, content: "fixture" }), headless(path));
	const registry = new SessionWorktreeRegistry(f.pi, f.manager, f.repo);
	assert.equal(registry.register(linked, "explicit"), linked);
	assert.equal(await f.call("write", { path, content: "fixture" }), undefined);
	assert.deepEqual(f.prompts, []);
});

test("session TMPDIR needs no consent; a skill file outside the worktree still asks to write", async t => {
	const f = fixture(t, { hasUI: false, skills: true });
	assert.equal(await f.call("write", { path: join(f.temp, "scratch.txt"), content: "fixture" }), undefined);
	const skill = join(process.cwd(), "skills", "chained-pr", "SKILL.md");
	assert.deepEqual(await f.call("write", { path: skill, content: "fixture" }), headless(realpathSync(skill)));
	assert.deepEqual(f.prompts, []);
});

test("a grant covers the approved canonical target for every tool and only in the current session", async t => {
	const f = fixture(t, { approve: true });
	assert.equal(await f.call("write", { path: outside, content: "fixture" }), undefined);
	assert.equal(await f.call("edit", { path: outside, edits: [] }), undefined);
	const neighbor = join(outsideDir, "other.md");
	assert.equal(await f.call("write", { path: neighbor, content: "fixture" }), undefined);
	f.ctx.sessionManager = SessionManager.inMemory(f.repo);
	assert.equal(await f.call("write", { path: outside, content: "fixture" }), undefined);
	assert.deepEqual(f.prompts, [prompt("write", outside), prompt("write", neighbor), prompt("write", outside)]);
});

test("read-only tools reach any outside path without asking; write and edit under it still ask (S1)", async t => {
	const f = fixture(t, { approve: true });
	for (const tool of ["read", "grep", "find", "ls"]) assert.equal(await f.call(tool, { path: join(outsideDir, "deep", `${tool}.md`) }), undefined);
	const under = join(outsideDir, "deep", "new.md");
	assert.equal(await f.call("write", { path: under, content: "fixture" }), undefined);
	assert.equal(await f.call("edit", { path: join(outsideDir, "deep", "read.md"), edits: [] }), undefined);
	assert.deepEqual(f.prompts, [prompt("write", under), prompt("edit", join(outsideDir, "deep", "read.md"))]);
});

test("an approved write target covers only itself, not what is under it", async t => {
	const f = fixture(t, { approve: true });
	assert.equal(await f.call("write", { path: outsideDir, content: "fixture" }), undefined);
	const under = join(outsideDir, "notes.md");
	assert.equal(await f.call("write", { path: under, content: "fixture" }), undefined);
	assert.deepEqual(f.prompts, [prompt("write", outsideDir), prompt("write", under)]);
});

// #3612 S3: the exact targets the human approved in the parent and the repository
// roots approved for a launch hold in the child for every tool, writes included.
const repositoryRoot = join(parse(outside).root, "__gentle_path_consent_repository_fixture__");
const handedOver = { [PATH_CONSENT_TARGETS_ENV]: JSON.stringify([outside, "relative"]), [PATH_CONSENT_ROOTS_ENV]: JSON.stringify([repositoryRoot, 7]) };

test("a child writes the exact targets and inside the repository roots its parent approved; other paths still ask (#3612)", async t => {
	const f = fixture(t, { env: { GENTLE_PI_AGENTS_CHILD: "1", [PATH_CONSENT_PARENT_ASKS_ENV]: "1", ...handedOver } });
	const inside = join(repositoryRoot, "src", "index.ts");
	for (const path of [outside, inside]) for (const [tool, input] of inputs(path)) assert.equal(await f.call(tool, input), undefined, `${tool} ${path}`);
	const neighbor = join(outsideDir, "other.md"), beside = `${repositoryRoot}-neighbor`;
	assert.deepEqual(await f.call("write", { path: neighbor, content: "fixture" }), declined);
	assert.deepEqual(await f.call("edit", { path: beside, edits: [] }), declined);
	const sensitive = join(repositoryRoot, ".en" + "v");
	assert.deepEqual(await f.call("read", { path: sensitive }), { block: true, reason: `Gentle AI safety policy blocked access to sensitive path: ${sensitive}. Ask the user for an explicit safer plan.` });
	assert.deepEqual(f.prompts, [prompt("write", neighbor), prompt("edit", beside)]);
});

test("a primary session ignores handed-over targets and repository roots (#3612)", async t => {
	const f = fixture(t, { env: handedOver });
	const inside = join(repositoryRoot, "src", "index.ts");
	assert.deepEqual(await f.call("write", { path: outside, content: "fixture" }), declined);
	assert.deepEqual(await f.call("write", { path: inside, content: "fixture" }), declined);
	assert.deepEqual(f.prompts, [prompt("write", outside), prompt("write", inside)]);
});

// #3612 S2: a child whose parent cannot show the dialog says so instead of
// reporting a refusal nobody gave; a human's "no" keeps its own reason.
test("a child whose parent cannot ask a human is refused with that reason and no dialog (#3612)", async t => {
	const f = fixture(t, { approve: true, env: { GENTLE_PI_AGENTS_CHILD: "1" } });
	assert.equal(await f.call("read", { path: outside }), undefined, "S1: a read never asks");
	assert.deepEqual(await f.call("write", { path: outside, content: "fixture" }), noHuman(outside));
	assert.deepEqual(f.prompts, []);
	assert.deepEqual(f.permissionEvents, []);
});

test("a child whose parent relays the confirmation proceeds on approval and keeps the declined reason (#3612)", async t => {
	let approve = false;
	const f = fixture(t, { confirm: async () => approve, env: { GENTLE_PI_AGENTS_CHILD: "1", [PATH_CONSENT_PARENT_ASKS_ENV]: "1" } });
	assert.deepEqual(await f.call("write", { path: outside, content: "fixture" }), declined);
	approve = true;
	assert.equal(await f.call("write", { path: outside, content: "fixture" }), undefined);
	assert.deepEqual(f.prompts, [prompt("write", outside), prompt("write", outside)]);
});

// #3612 regression probes: outside paths live in their own mkdtemp, beyond the fixture TMPDIR.
function outsideBase(t: test.TestContext): string {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "path-consent-outside-")));
	t.after(() => rmSync(base, { recursive: true, force: true }));
	return base;
}

function probeFixture(t: test.TestContext, base: string, env: NodeJS.ProcessEnv, options: { hasUI?: boolean; approve?: boolean; mode?: PermissionMode; classify?: () => "allow" | "deny" } = {}) {
	const f = fixture(t, { ...options, env });
	isolateFixedTempRoots(t, f.temp, base, f.repo);
	return f;
}

const sensitiveBlock = (path: string) => ({ block: true, reason: `Gentle AI safety policy blocked access to sensitive path: ${path}. Ask the user for an explicit safer plan.` });
const handedOverKeys = [PATH_CONSENT_TARGETS_ENV, PATH_CONSENT_ROOTS_ENV] as const;

test("sensitive files under an inherited repository root stay blocked for every file tool, with no dialog (#3612)", async t => {
	const base = outsideBase(t), root = join(base, "repo");
	const f = probeFixture(t, base, { GENTLE_PI_AGENTS_CHILD: "1", [PATH_CONSENT_PARENT_ASKS_ENV]: "1", [PATH_CONSENT_ROOTS_ENV]: JSON.stringify([root]) }, { approve: true });
	assert.equal(await f.call("write", { path: join(root, "notes.md"), content: "fixture" }), undefined, "the inherited root is in force");
	for (const path of [join(root, ".en" + "v"), join(root, ".ssh", "config"), join(root, "sub", ".en" + "v.local")]) {
		for (const [tool, input] of inputs(path)) assert.deepEqual(await f.call(tool, input), sensitiveBlock(path), `${tool} ${path}`);
	}
	assert.deepEqual(f.prompts, []);
	assert.deepEqual(f.permissionEvents, []);
});

test("a symlink inside an inherited root that points outside it asks again (#3612)", { skip: process.platform === "win32" }, async t => {
	const base = outsideBase(t), root = join(base, "repo"), elsewhere = join(base, "elsewhere");
	for (const dir of [root, elsewhere]) mkdirSync(dir);
	const real = join(elsewhere, "notes.md");
	writeFileSync(real, "fixture");
	symlinkSync(real, join(root, "link.md"), "file");
	const f = probeFixture(t, base, { GENTLE_PI_AGENTS_CHILD: "1", [PATH_CONSENT_PARENT_ASKS_ENV]: "1", [PATH_CONSENT_ROOTS_ENV]: JSON.stringify([root]) });
	assert.equal(await f.call("read", { path: join(root, "link.md") }), undefined, "S1: a read never asks");
	assert.deepEqual(await f.call("write", { path: join(root, "link.md"), content: "fixture" }), declined);
	assert.deepEqual(f.prompts, [prompt("write", real)]);
});

for (const marker of [undefined, "0", "true", " 1"]) {
	test(`a primary session with GENTLE_PI_AGENTS_CHILD=${JSON.stringify(marker)} ignores every handed-over variable (#3612)`, async t => {
		const base = outsideBase(t), root = join(base, "repo"), file = join(root, "notes.md");
		const f = probeFixture(t, base, { GENTLE_PI_AGENTS_CHILD: marker, [PATH_CONSENT_TARGETS_ENV]: JSON.stringify([file]), [PATH_CONSENT_ROOTS_ENV]: JSON.stringify([root]), [PATH_CONSENT_PARENT_ASKS_ENV]: "1" });
		assert.deepEqual(await f.call("write", { path: file, content: "fixture" }), declined);
		assert.deepEqual(await f.call("edit", { path: file, edits: [] }), declined);
		assert.deepEqual(f.prompts, [prompt("write", file), prompt("edit", file)]);
	});
}

for (const [label, value] of [["malformed JSON", "{"], ["relative paths", "REL"], ["a string", "ROOT"], ["an object", "OBJECT"], ["null", "null"]] as const) {
	test(`handed-over variables holding ${label} grant a child nothing (#3612)`, async t => {
		const base = outsideBase(t), root = join(base, "repo"), file = join(root, "notes.md");
		// Relative to this process, so dropping the isAbsolute filter would resolve them onto the real target.
		const encoded = value === "REL" ? JSON.stringify([relative(process.cwd(), root), relative(process.cwd(), file)]) : value === "ROOT" ? JSON.stringify(file) : value === "OBJECT" ? JSON.stringify({ 0: file, path: root }) : value;
		const f = probeFixture(t, base, { GENTLE_PI_AGENTS_CHILD: "1", [PATH_CONSENT_PARENT_ASKS_ENV]: "1", ...Object.fromEntries(handedOverKeys.map(key => [key, encoded])) });
		assert.deepEqual(await f.call("write", { path: file, content: "fixture" }), declined);
		assert.deepEqual(await f.call("edit", { path: file, edits: [] }), declined);
		assert.deepEqual(f.prompts, [prompt("write", file), prompt("edit", file)]);
	});
}

test("an inherited exact target does not cover what is under it, for read or write (#3612)", async t => {
	const base = outsideBase(t), dir = join(base, "approved"), under = join(dir, "notes.md");
	const f = probeFixture(t, base, { GENTLE_PI_AGENTS_CHILD: "1", [PATH_CONSENT_PARENT_ASKS_ENV]: "1", [PATH_CONSENT_TARGETS_ENV]: JSON.stringify([dir]) });
	assert.equal(await f.call("write", { path: dir, content: "fixture" }), undefined, "the exact target itself is granted");
	assert.deepEqual(await f.call("edit", { path: under, edits: [] }), declined);
	assert.deepEqual(await f.call("write", { path: under, content: "fixture" }), declined);
	assert.deepEqual(f.prompts, [prompt("edit", under), prompt("write", under)]);
});

for (const asks of [undefined, "0", "true", "", " 1"]) {
	test(`a child with PARENT_ASKS=${JSON.stringify(asks)} is refused with the no-human reason, while granted paths still pass (#3612)`, async t => {
		const base = outsideBase(t), granted = join(base, "granted.md"), other = join(base, "other.md");
		const f = probeFixture(t, base, { GENTLE_PI_AGENTS_CHILD: "1", [PATH_CONSENT_PARENT_ASKS_ENV]: asks, [PATH_CONSENT_TARGETS_ENV]: JSON.stringify([granted]) }, { approve: true });
		assert.equal(await f.call("read", { path: other }), undefined, "S1: a read never asks");
		assert.deepEqual(await f.call("write", { path: other, content: "fixture" }), noHuman(other));
		assert.equal(await f.call("write", { path: granted, content: "fixture" }), undefined);
		assert.deepEqual(f.prompts, []);
		assert.deepEqual(f.permissionEvents, []);
	});
}

test("a child whose parent relays the confirmation keeps the declined reason for an outside path (#3612)", async t => {
	const base = outsideBase(t), other = join(base, "other.md");
	const f = probeFixture(t, base, { GENTLE_PI_AGENTS_CHILD: "1", [PATH_CONSENT_PARENT_ASKS_ENV]: "1" });
	assert.deepEqual(await f.call("write", { path: other, content: "fixture" }), declined);
	assert.deepEqual(f.prompts, [prompt("write", other)]);
});

test("a relative dangling symlink to an outside file requests consent (#1659)", { skip: process.platform === "win32" }, async t => {
	const f = fixture(t);
	const dangling = join(parse(outside).root, "__gentle_path_consent_dangling_fixture__.md");
	symlinkSync(relative(f.repo, dangling), join(f.repo, "alias"), "file");
	assert.deepEqual(await f.call("write", { path: "alias", content: "fixture" }), declined);
	assert.deepEqual(f.prompts, [prompt("write", dangling)]);
	assert.equal(existsSync(dangling), false);
});

test("a dangling outside link with an ordinary parent segment asks", { skip: process.platform === "win32" }, async t => {
	const f = fixture(t, { skills: true });
	const work = realpathSync(process.cwd());
	const leaf = "__gentle_path_consent_missing_leaf__.md";
	const target = join(work, leaf);
	assert.equal(existsSync(target), false);
	symlinkSync(`${relative(f.repo, work)}/skills/../${leaf}`, join(f.repo, "alias"), "file");
	assert.deepEqual(await f.call("write", { path: "alias", content: "fixture" }), declined);
	assert.deepEqual(f.prompts, [prompt("write", target)]);
	assert.equal(existsSync(target), false);

	// Lexically cancelling prefix/.. would leave this path inside f.repo.
	symlinkSync(join(work, "skills"), join(f.repo, "prefix"), "dir");
	symlinkSync(`prefix/../${leaf}`, join(f.repo, "redirected"), "file");
	assert.deepEqual(await f.call("write", { path: "redirected", content: "fixture" }), declined);
	assert.deepEqual(f.prompts, [prompt("write", target), prompt("write", target)]);
	assert.equal(existsSync(target), false);
});

test("an empty or malformed durable registration cannot widen the worktree boundary (#1660)", async t => {
	const f = fixture(t, { hasUI: false });
	for (const root of ["", ".", "../repo", parse(outside).root]) {
		f.manager.appendCustomEntry(SESSION_WORKTREE_ENTRY, { sessionId: f.manager.getSessionId(), root, evidence: "malformed fixture" });
	}
	assert.deepEqual(await f.call("write", { path: outside, content: "fixture" }), headless(outside));
	assert.deepEqual(new SessionWorktreeRegistry(f.pi, f.manager, f.repo).roots(), []);
	assert.deepEqual(f.prompts, []);
});

test("a sensitive outside path still denies first with its existing message", async t => {
	const f = fixture(t, { approve: true });
	const path = join(outside, ".env");
	assert.deepEqual(await f.call("read", { path }), { block: true, reason: `Gentle AI safety policy blocked access to sensitive path: ${path}. Ask the user for an explicit safer plan.` });
	assert.deepEqual(f.prompts, []);
	assert.deepEqual(f.permissionEvents, []);
});

const autoDenied = { block: true, reason: "Auto denied this action: Fixture restriction. Find a materially safer alternative within the request, or ask the user; do not pursue the same effect through another tool." };
// #3533: an interactive host offers the one-action Auto approval dialog after a denial; declining keeps the denial.
const autoDeclined = { block: true, reason: `${autoDenied.reason} The user declined this action in the approval dialog.` };

test("Normal asks for outside access and does not invoke Auto", async t => {
	const f = fixture(t, { mode: "normal", approve: true });
	assert.equal(await f.call("write", { path: outside, content: "fixture" }), undefined);
	assert.deepEqual(f.prompts, [prompt("write", outside)]);
	assert.equal(f.classifications(), 0);
});

test("Auto still classifies after outside consent, and its denial still wins", async t => {
	// The human grants the outside-path consent, then declines the separate Auto approval dialog.
	let answers = 0;
	const f = fixture(t, { mode: "auto", confirm: async () => ++answers === 1 });
	assert.deepEqual(await f.call("write", { path: outside, content: "fixture" }), autoDeclined);
	assert.equal(f.prompts.length, 2);
	assert.deepEqual(f.prompts[0], prompt("write", outside));
	assert.equal(f.prompts[1][0], "Auto could not approve this action");
	assert.equal(f.classifications(), 1);
});

test("Auto blocks a target retargeted during classification without granting either path", { skip: process.platform === "win32" }, async t => {
	let retarget: (() => void) | undefined;
	const f = fixture(t, { mode: "auto", approve: true, classify: () => { retarget?.(); return "allow"; } });
	const alias = join(f.repo, "alias"), replacement = join(f.repo, "replacement"), other = `${outside}.other`;
	symlinkSync(outside, alias, "file");
	symlinkSync(other, replacement, "file");
	retarget = () => { renameSync(replacement, alias); retarget = undefined; };
	assert.deepEqual(await f.call("write", { path: "alias", content: "fixture" }), {
		block: true, reason: "Gentle AI safety policy blocked the path access because its target changed during Auto classification. Retry to request fresh consent.",
	});
	assert.deepEqual(f.prompts, [prompt("write", outside)]);
	assert.equal(f.classifications(), 1);
	for (const path of [outside, other]) assert.equal(await f.call("write", { path, content: "fixture" }), undefined);
	assert.deepEqual(f.prompts, [prompt("write", outside), prompt("write", outside), prompt("write", other)]);
});

test("Auto blocks a worktree alias retargeted outside during classification without granting access", { skip: process.platform === "win32" }, async t => {
	let retarget: (() => void) | undefined;
	const f = fixture(t, { mode: "auto", approve: true, classify: () => { retarget?.(); return "allow"; } });
	const inside = join(f.repo, "inside.md"), other = join(f.dir, "outside.md");
	isolateFixedTempRoots(t, f.temp, other, f.repo);
	writeFileSync(inside, "fixture");
	writeFileSync(other, "fixture");
	const alias = join(f.repo, "alias"), replacement = join(f.repo, "replacement");
	symlinkSync(inside, alias, "file");
	symlinkSync(other, replacement, "file");
	retarget = () => { renameSync(replacement, alias); retarget = undefined; };
	assert.deepEqual(await f.call("write", { path: "alias", content: "fixture" }), {
		block: true, reason: "Gentle AI safety policy blocked the path access because its target changed during Auto classification. Retry to request fresh consent.",
	});
	assert.equal(f.classifications(), 1);
	assert.deepEqual(f.prompts, []);
	assert.deepEqual(f.permissionEvents, []);
	assert.equal(await f.call("write", { path: "alias", content: "fixture" }), undefined);
	assert.deepEqual(f.prompts, [prompt("write", other)]);
});

test("Auto allows an unchanged worktree alias without asking", { skip: process.platform === "win32" }, async t => {
	const f = fixture(t, { mode: "auto", classify: () => "allow" });
	const inside = join(f.repo, "inside.md");
	writeFileSync(inside, "fixture");
	symlinkSync(inside, join(f.repo, "alias"), "file");
	assert.equal(await f.call("read", { path: "alias" }), undefined);
	// An in-project read whose alias resolves inside the project runs without the classifier (#3533 S5).
	assert.equal(f.classifications(), 0);
	assert.deepEqual(f.prompts, []);
	assert.deepEqual(f.permissionEvents, []);
});

test("YOLO allows non-sensitive outside reads and listings but not outside mutations", async t => {
	const f = fixture(t, { mode: "yolo" });
	for (const [tool, input] of inputs(outside)) assert.deepEqual(await f.call(tool, input), tool === "write" || tool === "edit" ? declined : undefined, tool);
	assert.deepEqual(f.prompts, [prompt("write", outside), prompt("edit", outside)]);
	assert.equal(f.classifications(), 0);
});

// #3632: an in-process subagent's agent_end must pair off its depth even when
// the review reminder returns early (no native review CLI), or the parent is
// evaluated as a subagent and loses its selected mode (Auto classifies only the primary).
test("Auto is honored after an in-process subagent ends while the review reminder returns early", async t => {
	const f = fixture(t, { mode: "auto" });
	const options = { appendSystemPrompt: "base" };
	await f.emit("before_agent_start", { type: "before_agent_start", prompt: "task", systemPrompt: "", systemPromptOptions: options, agent: { name: "worker" } });
	await f.emit("agent_end", { type: "agent_end", messages: [] });
	assert.deepEqual(await f.call("read", { path: outside }), autoDeclined);
	assert.equal(f.prompts.length, 1, "only the Auto approval dialog, declined by this fixture");
	assert.equal(f.prompts[0][0], "Auto could not approve this action");
	assert.equal(f.classifications(), 1);
});

test("a child-process agent_end never decrements the parent's subagent depth", async t => {
	const f = fixture(t, { mode: "auto" });
	await f.emit("before_agent_start", { type: "before_agent_start", prompt: "task", systemPrompt: "", systemPromptOptions: { appendSystemPrompt: "base" }, agent: { name: "worker" } });
	const childHandlers: ((event: any, ctx: ExtensionContext) => unknown)[] = [];
	createGentleAiExtension({
		processEnv: { GENTLE_PI_AGENTS_CHILD: "1", GENTLE_PI_CONFIG_HOME: f.config, TMPDIR: f.temp },
		nativeReviewCli: null,
		resolveTelemetryTriggerBinary: () => { throw new Error("No native telemetry in fixture"); },
	})({
		on(name: string, handler: (event: any, ctx: ExtensionContext) => unknown) { if (name === "agent_end") childHandlers.push(handler); },
		events: { on() {}, emit() {} },
		registerTool() {}, registerCommand() {}, registerShortcut() {}, registerMessageRenderer() {}, registerFlag() {},
		getFlag: () => false, getActiveTools: () => [], getAllTools: () => [], appendEntry() {},
	} as unknown as ExtensionAPI);
	for (const handler of childHandlers) await handler({ type: "agent_end", messages: [] }, f.ctx);
	assert.equal(await f.call("read", { path: outside }), undefined);
	assert.equal(f.classifications(), 0, "parent is still inside the subagent run, so Auto does not classify");
	assert.deepEqual(f.prompts, []);
});

test("Super Yolo waives outside permission asks, but not sensitive-path denials", async t => {
	const f = fixture(t, { mode: "super-yolo" });
	assert.equal(await f.call("write", { path: outside, content: "fixture" }), undefined);
	const path = join(outside, ".env");
	assert.deepEqual(await f.call("read", { path }), { block: true, reason: `Gentle AI safety policy blocked access to sensitive path: ${path}. Ask the user for an explicit safer plan.` });
	assert.deepEqual(f.prompts, []);
	assert.equal(f.classifications(), 0);
});

// #3662: a delegated child never writes the parent session scratch (`gp…`) that its
// own TMPDIR (`gp…/ga…`) lives in without consent.
function childFixture(t: test.TestContext) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "path-consent-parent-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const parent = join(root, "gpAbC123"), child = join(parent, "gaXyZ789");
	mkdirSync(child, { recursive: true });
	const f = fixture(t, { hasUI: false, env: { GENTLE_PI_AGENTS_CHILD: "1", TMPDIR: child } });
	// Keep the fixed /tmp aliases from exempting the fixture on hosts where the OS temp lives there.
	isolateFixedTempRoots(t, child, parent, f.repo);
	return { ...f, root, parent, child };
}

test("a child still needs confirmation to write or edit the parent session scratch", async t => {
	const f = childFixture(t);
	const file = join(f.parent, "report.md");
	writeFileSync(file, "fixture");
	assert.deepEqual(await f.call("write", { path: file, content: "fixture" }), headless(file));
	assert.deepEqual(await f.call("edit", { path: file, edits: [] }), headless(file));
	assert.deepEqual(f.prompts, []);
});

test("a sensitive file in the parent session scratch stays blocked", async t => {
	const f = childFixture(t);
	const path = join(f.parent, ".en" + "v");
	writeFileSync(path, "FIXTURE=1");
	assert.deepEqual(await f.call("read", { path }), { block: true, reason: `Gentle AI safety policy blocked access to sensitive path: ${path}. Ask the user for an explicit safer plan.` });
});

test("a symlink in the parent session scratch resolves to its real target", { skip: process.platform === "win32" }, async t => {
	const f = childFixture(t);
	const real = join(f.root, "elsewhere.md");
	writeFileSync(real, "fixture");
	symlinkSync(real, join(f.parent, "link.md"));
	assert.deepEqual(await f.call("write", { path: join(f.parent, "link.md"), content: "fixture" }), headless(real));
});

// User-level additional directories outside the session worktree apply to the
// primary session and its subagents; repository config never widens the fence.
const writeAdditionalDirectories = (config: string, directories: unknown) => writeFileSync(join(config, "additional-directories.json"), JSON.stringify({ schema: "gentle-pi.additional-directories/v1", directories }));

test("a user-configured additional directory allows writes and edits under it in the primary session", async t => {
	const base = outsideBase(t), allowed = join(base, "allowed"), nested = join(allowed, "deep");
	mkdirSync(nested, { recursive: true });
	const f = probeFixture(t, base, {}, { hasUI: false });
	writeAdditionalDirectories(f.config, [allowed]);
	for (const [tool, input] of [
		["write", { path: join(nested, "notes.md"), content: "fixture" }],
		["edit", { path: join(allowed, "notes.md"), edits: [] }],
		["read", { path: join(nested, "notes.md") }],
	] as const) assert.equal(await f.call(tool, input), undefined, tool);
	const neighbor = join(base, "neighbor.md");
	assert.deepEqual(await f.call("write", { path: neighbor, content: "fixture" }), headless(neighbor));
	assert.deepEqual(f.prompts, []);
});

test("a child process honors the user-configured additional directory without a parent dialog", async t => {
	const base = outsideBase(t), allowed = join(base, "allowed"), file = join(allowed, "notes.md");
	mkdirSync(allowed, { recursive: true });
	const f = probeFixture(t, base, { GENTLE_PI_AGENTS_CHILD: "1" }, { hasUI: false });
	writeAdditionalDirectories(f.config, [allowed]);
	assert.equal(await f.call("write", { path: file, content: "fixture" }), undefined);
	assert.equal(await f.call("edit", { path: file, edits: [] }), undefined);
	const outside = join(base, "outside.md");
	assert.deepEqual(await f.call("write", { path: outside, content: "fixture" }), headless(outside));
	assert.deepEqual(f.prompts, []);
});

test("a symlink inside an additional directory that points outside it still needs consent", { skip: process.platform === "win32" }, async t => {
	const base = outsideBase(t), allowed = join(base, "allowed"), elsewhere = join(base, "elsewhere");
	mkdirSync(allowed);
	mkdirSync(elsewhere);
	const real = join(elsewhere, "notes.md");
	writeFileSync(real, "fixture");
	symlinkSync(real, join(allowed, "link.md"), "file");
	const f = probeFixture(t, base, { GENTLE_PI_AGENTS_CHILD: "1" }, { hasUI: false });
	writeAdditionalDirectories(f.config, [allowed]);
	assert.deepEqual(await f.call("write", { path: join(allowed, "link.md"), content: "fixture" }), headless(real));
});

test("repository-controlled additional-directories configuration never widens the fence", async t => {
	const base = outsideBase(t), file = join(base, "notes.md");
	const f = probeFixture(t, base, {}, { hasUI: false });
	mkdirSync(join(f.repo, ".pi", "gentle-ai"), { recursive: true });
	for (const path of [join(f.repo, ".pi", "gentle-ai", "additional-directories.json"), join(f.repo, "additional-directories.json")]) {
		writeFileSync(path, JSON.stringify({ schema: "gentle-pi.additional-directories/v1", directories: [base] }));
	}
	assert.deepEqual(await f.call("write", { path: file, content: "fixture" }), headless(file));
	assert.deepEqual(f.prompts, []);
});

for (const [label, payload] of [
	["malformed JSON", "{"],
	["wrong schema", JSON.stringify({ schema: "gentle-pi.additional-directories/v0", directories: [] })],
	["extra key", JSON.stringify({ schema: "gentle-pi.additional-directories/v1", directories: [], extra: true })],
	["relative entry", JSON.stringify({ schema: "gentle-pi.additional-directories/v1", directories: ["relative"] })],
	["filesystem root", JSON.stringify({ schema: "gentle-pi.additional-directories/v1", directories: [parse(outside).root] })],
] as const) {
	test(`additional-directories config holding ${label} grants nothing`, async t => {
		const base = outsideBase(t), file = join(base, "notes.md");
		const f = probeFixture(t, base, {}, { hasUI: false });
		writeFileSync(join(f.config, "additional-directories.json"), payload);
		assert.deepEqual(await f.call("write", { path: file, content: "fixture" }), headless(file));
		assert.deepEqual(f.prompts, []);
	});
}

test("additional-directories entries that are files or missing directories grant nothing", async t => {
	const base = outsideBase(t), file = join(base, "notes.md");
	writeFileSync(file, "fixture");
	const f = probeFixture(t, base, {}, { hasUI: false });
	writeAdditionalDirectories(f.config, [file, join(base, "missing")]);
	assert.deepEqual(await f.call("write", { path: join(base, "other.md"), content: "fixture" }), headless(join(base, "other.md")));
	assert.deepEqual(await f.call("write", { path: file, content: "fixture" }), headless(file));
	assert.deepEqual(f.prompts, []);
});

test("sensitive paths under an additional directory stay blocked for every file tool", async t => {
	const base = outsideBase(t), allowed = join(base, "allowed");
	mkdirSync(allowed);
	const f = probeFixture(t, base, { GENTLE_PI_AGENTS_CHILD: "1" }, { hasUI: false });
	writeAdditionalDirectories(f.config, [allowed]);
	assert.equal(await f.call("write", { path: join(allowed, "notes.md"), content: "fixture" }), undefined);
	for (const path of [join(allowed, ".en" + "v"), join(allowed, ".ssh", "config")]) {
		for (const [tool, input] of inputs(path)) assert.deepEqual(await f.call(tool, input), sensitiveBlock(path), `${tool} ${path}`);
	}
});

for (const mode of ["normal", "auto", "yolo", "super-yolo"] as const) {
	test(`${mode}: an authorized additional directory bypasses the outside path prompt and keeps its mode behavior`, async t => {
		const base = outsideBase(t), allowed = join(base, "allowed"), file = join(allowed, "notes.md");
		mkdirSync(allowed, { recursive: true });
		const f = probeFixture(t, base, {}, { mode, classify: () => "allow" });
		writeAdditionalDirectories(f.config, [allowed]);
		assert.equal(await f.call("write", { path: file, content: "fixture" }), undefined, mode);
		assert.deepEqual(f.prompts, []);
		assert.equal(f.classifications(), mode === "auto" ? 1 : 0, mode);
	});
}

test("the allowed-directories command adds and removes a user-level additional directory", async t => {
	const base = outsideBase(t), allowed = join(base, "allowed"), file = join(allowed, "notes.md");
	mkdirSync(allowed, { recursive: true });
	const f = probeFixture(t, base, {}, { hasUI: false });
	const command = f.commands.get("gentle:allowed-directories");
	assert.ok(command);
	const notifications: Array<[string, string | undefined]> = [];
	const ctx = { ...f.ctx, ui: { ...f.ctx.ui, notify: (message: string, type?: string) => notifications.push([message, type]) } } as unknown as ExtensionContext;
	await command.handler(`add ${allowed}`, ctx);
	assert.match(notifications[0]?.[0] ?? "", /Added additional directory/);
	assert.equal(await f.call("write", { path: file, content: "fixture" }), undefined);
	await command.handler("status", ctx);
	assert.ok((notifications[1]?.[0] ?? "").includes(allowed));
	await command.handler(`remove ${allowed}`, ctx);
	assert.match(notifications[2]?.[0] ?? "", /Removed additional directory/);
	assert.deepEqual(await f.call("write", { path: file, content: "fixture" }), headless(file));
});

test("the additional-directories config file stays human-controlled even inside an authorized directory", async t => {
	const base = outsideBase(t);
	const f = probeFixture(t, base, {}, { hasUI: false });
	const policyFile = join(f.config, "additional-directories.json");
	writeFileSync(policyFile, JSON.stringify({ schema: "gentle-pi.additional-directories/v1", directories: [f.config] }));
	const blocked = await f.call("write", { path: policyFile, content: "{}" }) as { block?: boolean; reason?: string } | undefined;
	assert.equal(blocked?.block, true);
	assert.match(blocked?.reason ?? "", /human-controlled/);
});

test("an authorized directory replaced by a symlink does not transfer its grant", { skip: process.platform === "win32" }, async t => {
	const base = outsideBase(t), allowed = join(base, "allowed"), elsewhere = join(base, "elsewhere");
	mkdirSync(allowed);
	mkdirSync(elsewhere);
	const f = probeFixture(t, base, { GENTLE_PI_AGENTS_CHILD: "1" }, { hasUI: false });
	writeAdditionalDirectories(f.config, [allowed]);
	assert.equal(await f.call("write", { path: join(allowed, "ok.md"), content: "fixture" }), undefined);
	rmSync(allowed, { recursive: true });
	symlinkSync(elsewhere, allowed, "dir");
	const target = join(elsewhere, "notes.md");
	assert.deepEqual(await f.call("write", { path: target, content: "fixture" }), headless(target));
	assert.deepEqual(await f.call("write", { path: join(allowed, "notes.md"), content: "fixture" }), headless(target));
	assert.deepEqual(f.prompts, []);
});

for (const child of [false, true]) {
	test(`a relative GENTLE_PI_CONFIG_HOME beside the checkout grants no ${child ? "child" : "primary"} authority`, async t => {
		const base = outsideBase(t), file = join(base, "notes.md");
		const f = probeFixture(t, base, { ...(child ? { GENTLE_PI_AGENTS_CHILD: "1" } : {}), GENTLE_PI_CONFIG_HOME: "local-config" }, { hasUI: false });
		mkdirSync(join(f.repo, "local-config"));
		writeFileSync(join(f.repo, "local-config", "additional-directories.json"), JSON.stringify({ schema: "gentle-pi.additional-directories/v1", directories: [base] }));
		assert.deepEqual(await f.call("write", { path: file, content: "fixture" }), headless(file));
		assert.deepEqual(f.prompts, []);
	});
}

test("the allowed-directories command keeps inactive entries visible and removes an unavailable one", async t => {
	const base = outsideBase(t), allowed = join(base, "allowed"), file = join(allowed, "notes.md");
	mkdirSync(allowed, { recursive: true });
	const f = probeFixture(t, base, {}, { hasUI: false });
	const command = f.commands.get("gentle:allowed-directories");
	assert.ok(command);
	const notifications: Array<[string, string | undefined]> = [];
	const ctx = { ...f.ctx, ui: { ...f.ctx.ui, notify: (message: string, type?: string) => notifications.push([message, type]) } } as unknown as ExtensionContext;
	await command.handler(`add ${allowed}`, ctx);
	assert.equal(await f.call("write", { path: file, content: "fixture" }), undefined);
	rmSync(allowed, { recursive: true });
	await command.handler("status", ctx);
	assert.match(notifications[1]?.[0] ?? "", /inactive: missing/);
	assert.deepEqual(await f.call("write", { path: file, content: "fixture" }), headless(file));
	await command.handler(`remove ${allowed}`, ctx);
	assert.match(notifications[2]?.[0] ?? "", /Removed additional directory/);
	await command.handler("status", ctx);
	assert.match(notifications[3]?.[0] ?? "", /\(none\)/);
	await command.handler("bogus", ctx);
	assert.match(notifications[4]?.[0] ?? "", /Usage:/);
});
