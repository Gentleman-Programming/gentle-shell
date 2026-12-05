import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse, relative } from "node:path";
import test from "node:test";
import { runToolCall, type RunToolCallOptions } from "@earendil-works/pi-agent-core";
import { loadSkills, SessionManager, type ExtensionAPI, type ExtensionContext, type ToolCallEventResult } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createChildContextExtension } from "../extensions/child-context.ts";
import { createGentleAiExtension } from "../extensions/gentle-ai.ts";
import skillRegistry from "../extensions/skill-registry.ts";
import { hidePiSkillCatalog, isReadOnlyPathTool, isTempTarget, PATH_CONSENT_PARENT_ASKS_ENV, PATH_CONSENT_READ_ROOTS_ENV, PATH_CONSENT_ROOTS_ENV, PATH_CONSENT_TARGETS_ENV } from "../lib/path-consent-fence.ts";
import type { PermissionMode } from "../lib/permission-mode-policy.ts";
import { SESSION_WORKTREE_ENTRY, SessionWorktreeRegistry, worktreeGitEnvironment } from "../lib/session-worktree-registry.ts";

const prompt = (tool: string, path: string) => ["Allow access outside the session worktree?", `${tool}: ${path} (${isReadOnlyPathTool(tool)
	? "approval covers this exact path for every tool, and everything under it for read-only tools here and in subagents, for the rest of the session"
	: "approval covers only this target, here and in subagents, for the rest of the session"})`];
const outsideDir = join(parse(process.cwd()).root, "__gentle_path_consent_fixture__");
const outside = join(outsideDir, "notes.md");
const declined = { block: true, reason: "Gentle AI safety policy blocked the path access because it was not confirmed." };
const headless = (path: string) => ({ block: true, reason: `Gentle AI safety policy requires interactive confirmation before accessing paths outside the session worktree: ${path}. Ask the user for an explicit safer plan.` });
const noHuman = (path: string) => ({ block: true, reason: `Gentle AI safety policy blocked the path access because no human could be asked to confirm it: ${path}. The parent session must approve this path first, or launch the subagent with access to it.` });

function fixture(t: test.TestContext, options: { mode?: PermissionMode; hasUI?: boolean; approve?: boolean; confirm?: () => Promise<boolean>; skills?: boolean; childCatalogHidden?: boolean; classify?: () => "allow" | "deny"; env?: NodeJS.ProcessEnv } = {}) {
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
	const handlers = new Map<string, ((event: any, ctx: ExtensionContext) => unknown)[]>();
	const pi = {
		on(name: string, handler: (event: any, ctx: ExtensionContext) => unknown) { handlers.set(name, [...handlers.get(name) ?? [], handler]); },
		events: { on() {}, emit(name: string, data: unknown) { if (name === "pi-permission-system:permission-request") permissionEvents.push(data); } },
		registerTool() {}, registerCommand() {}, registerShortcut() {}, registerMessageRenderer() {}, registerFlag() {},
		getFlag: () => false, getActiveTools: () => [], getAllTools: () => [],
		appendEntry: (type: string, data: unknown) => { manager.appendCustomEntry(type, data); },
	};
	const env = { GENTLE_PI_AGENTS_CHILD: "0", GENTLE_PI_CONFIG_HOME: config, TMPDIR: temp, ...options.env };
	if (options.childCatalogHidden !== undefined) {
		env.GENTLE_PI_AGENTS_CHILD = "1";
		const previous = process.env.GENTLE_PI_AGENTS_CHILD;
		process.env.GENTLE_PI_AGENTS_CHILD = "1"; // The registry reads the live child marker.
		t.after(() => {
			if (previous === undefined) delete process.env.GENTLE_PI_AGENTS_CHILD;
			else process.env.GENTLE_PI_AGENTS_CHILD = previous;
		});
		// Pi's package loader registers child-context before gentle-ai, then skill-registry.
		createChildContextExtension({ ...env, GENTLE_PI_AGENTS_NO_SKILLS_CATALOG: options.childCatalogHidden ? "1" : "0" })(pi as unknown as ExtensionAPI);
	}
	let classifications = 0;
	createGentleAiExtension({
		processEnv: env,
		nativeReviewCli: null,
		resolveTelemetryTriggerBinary: () => { throw new Error("No native telemetry in fixture"); },
		autoPermissionClassifier: { run: async () => { classifications++; return { status: "available", decision: options.classify?.() ?? "deny", reason: "Fixture restriction" }; }, cancel() {} },
	})(pi as unknown as ExtensionAPI);
	if (options.skills || options.childCatalogHidden !== undefined) skillRegistry(pi as unknown as ExtensionAPI);
	const ctx = {
		cwd: repo, mode: "tui", hasUI: options.hasUI ?? true, sessionManager: manager,
		model: { id: "fixture", provider: "fixture" }, signal: new AbortController().signal,
		ui: { confirm: async (...args: string[]) => { prompts.push(args); return options.confirm ? options.confirm() : options.approve === true; }, setStatus() {}, setWidget() {} },
	} as unknown as ExtensionContext;
	async function emit(name: string, event: unknown) {
		for (const fn of handlers.get(name) ?? []) {
			const verdict = await fn(event, ctx);
			if (verdict !== undefined) return verdict;
		}
		return undefined;
	}
	let callId = 0;
	return { dir, repo, config, temp, git, manager, ctx, pi, prompts, permissionEvents, emit, classifications: () => classifications,
		call: (toolName: string, input: unknown) => emit("tool_call", { type: "tool_call", toolName, input, toolCallId: `path-${++callId}` }),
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

test("all six file tools ask for the exact outside target and a refusal blocks", async t => {
	const f = fixture(t);
	for (const [tool, input] of inputs(outside)) assert.deepEqual(await f.call(tool, input), declined, tool);
	assert.deepEqual(f.prompts, inputs(outside).map(([tool]) => prompt(tool, outside)));
	for (const [index, [toolName]] of inputs(outside).entries()) {
		const request = f.permissionEvents[2 * index] as { requestId: string };
		assert.ok(request.requestId);
		for (const [phase, state] of ["waiting", "denied"].entries()) {
			assert.deepEqual(f.permissionEvents[2 * index + phase], { requestId: request.requestId, state, source: "tool_call",
				message: "Gentle AI safety policy requires confirmation for this tool call.", toolName });
		}
	}
	assert.equal(f.permissionEvents.length, 12);
});

test("a rejected confirmation explicitly blocks execution and leaves no grant", async t => {
	const disconnect = new Error("fixture UI disconnected");
	const f = fixture(t, { confirm: async () => { throw disconnect; } });
	const blocked = { block: true, reason: "Gentle AI safety policy blocked the path access because it was not confirmed." };
	let executed = 0;
	let verdict: ToolCallEventResult | undefined;
	const result = await runToolCall({ type: "toolCall", name: "read", id: "disconnect", arguments: { path: outside } }, {
		assistantMessage: {} as RunToolCallOptions["assistantMessage"],
		context: { messages: [] },
		tools: [{ name: "read", label: "Fixture read", description: "Count executions without touching the file", parameters: Type.Object({ path: Type.String() }),
			execute: async () => { executed++; return { content: [], details: undefined }; } }],
		beforeToolCall: async ({ args }) => verdict = await f.call("read", args) as typeof verdict,
	});
	assert.equal(result.isError, true);
	assert.equal(executed, 0);
	const request = f.permissionEvents[0] as { requestId: string };
	assert.ok(request.requestId);
	assert.deepEqual(f.permissionEvents, ["waiting", "denied"].map(state => ({ requestId: request.requestId, state, source: "tool_call",
		message: "Gentle AI safety policy requires confirmation for this tool call.", toolName: "read" })));
	assert.deepEqual({ verdict, content: result.result.content }, { verdict: blocked, content: [{ type: "text", text: blocked.reason }] });
	Object.assign(f.ctx, { hasUI: false });
	assert.deepEqual(await f.call("read", { path: outside }), headless(outside));
	assert.deepEqual(f.prompts, [prompt("read", outside)]);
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
	assert.deepEqual(await f.call("read", { path }), headless(path));
	const registry = new SessionWorktreeRegistry(f.pi, f.manager, f.repo);
	assert.equal(registry.register(linked, "explicit"), linked);
	assert.equal(await f.call("read", { path }), undefined);
	assert.deepEqual(f.prompts, []);
});

test("session TMPDIR and exact files from both session skill indexes need no consent", async t => {
	const f = fixture(t, { hasUI: false, skills: true });
	// Use real checked-in skill files beyond this fixture's worktree. An isolated
	// HOME prevents the loose registry scan from consulting the developer's home.
	for (const [key, value] of Object.entries({ HOME: f.dir, USERPROFILE: f.dir, CODEX_HOME: process.cwd(), GENTLE_PI_NO_SKILL_REGISTRY: "0" })) {
		const previous = process.env[key];
		process.env[key] = value;
		t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
	}
	const native = join(process.cwd(), "skills", "branch-pr", "SKILL.md");
	const loose = join(process.cwd(), "skills", "chained-pr", "SKILL.md");
	const options = { skills: [{ name: "branch-pr", description: "A fixture skill", filePath: native }], appendSystemPrompt: "" };
	await f.emit("before_agent_start", { prompt: "Load indexed skill files", systemPrompt: "", systemPromptOptions: options });
	assert.match(options.appendSystemPrompt, /Effective session skills/);
	assert.ok(options.appendSystemPrompt.includes(loose));
	assert.equal(await f.call("write", { path: join(f.temp, "scratch.txt"), content: "fixture" }), undefined);
	for (const path of [native, loose]) assert.equal(await f.call("read", { path }), undefined, path);
	assert.deepEqual(await f.call("write", { path: loose, content: "fixture" }), headless(realpathSync(loose)));
	const other = join(process.cwd(), "skills", "chained-pr", "not-indexed.md");
	assert.deepEqual(await f.call("read", { path: other }), headless(join(realpathSync(process.cwd()), "skills", "chained-pr", "not-indexed.md")));
	assert.deepEqual(f.prompts, []);
});

for (const hidden of [false, true]) {
	test(`an exact host-loaded skill remains readable with the child catalog ${hidden ? "hidden" : "visible"} (#3611)`, async t => {
		const f = fixture(t, { hasUI: false, childCatalogHidden: hidden });
		const path = realpathSync(join(process.cwd(), "skills", "branch-pr", "SKILL.md"));
		isolateFixedTempRoots(t, f.temp, path, f.repo);
		const { skills } = loadSkills({ cwd: f.repo, agentDir: f.config, skillPaths: [path], includeDefaults: false });
		const skill = skills.find(entry => entry.filePath === path);
		assert.ok(skill && !skill.disableModelInvocation, "Pi must load the exact enabled skill");

		const disabled = realpathSync(join(process.cwd(), "skills", "chained-pr", "SKILL.md"));
		const skillDir = join(path, "..");
		const neighbor = join(skillDir, "not-indexed.md");
		const missing = join(skillDir, "removed-skill.md");
		const sensitive = join(skillDir, ".env");
		const beginTurn = async (skills: typeof skill[]) => {
			const options = { skills, appendSystemPrompt: "" };
			await f.emit("before_agent_start", { type: "before_agent_start", prompt: "Read the assigned skill", systemPrompt: "", systemPromptOptions: options });
			return options;
		};
		const hostSkills = [
			skill,
			{ ...skill, filePath: disabled, disableModelInvocation: true },
			{ ...skill, filePath: missing }, // Stale metadata whose file is gone.
			{ ...skill, filePath: skillDir }, // An existing directory is not a skill file.
			{ ...skill, filePath: sensitive },
		];
		const options = await beginTurn([...hostSkills]);
		assert.deepEqual(options.skills, hidden ? [] : hostSkills);
		assert.doesNotMatch(options.appendSystemPrompt, /Effective session skills/);
		const exact = await f.call("read", { path });
		for (const candidate of [neighbor, disabled, missing, skillDir]) {
			assert.deepEqual(await f.call("read", { path: candidate }), headless(candidate));
		}
		assert.deepEqual(await f.call("read", { path: sensitive }), {
			block: true, reason: `Gentle AI safety policy blocked access to sensitive path: ${sensitive}. Ask the user for an explicit safer plan.`,
		});
		for (const [tool, input] of inputs(path).slice(1)) {
			assert.deepEqual(await f.call(tool, input), headless(path), tool);
		}

		let canonicalAlias: unknown;
		if (process.platform !== "win32") {
			const alias = join(f.repo, "assigned-skill");
			symlinkSync(path, alias, "file");
			canonicalAlias = await f.call("read", { path: alias });
			const replacement = join(f.repo, "replacement-link");
			symlinkSync(disabled, replacement, "file");
			renameSync(replacement, alias);
			assert.deepEqual(await f.call("read", { path: alias }), headless(disabled));
		}

		const otherCwd = join(f.repo, "other-context");
		mkdirSync(otherCwd);
		f.ctx.cwd = otherCwd;
		assert.deepEqual(await f.call("read", { path }), headless(path));
		f.ctx.cwd = f.repo;
		f.ctx.sessionManager = SessionManager.inMemory(f.repo);
		assert.deepEqual(await f.call("read", { path }), headless(path));
		f.ctx.sessionManager = f.manager;
		await beginTurn([]);
		assert.deepEqual(await f.call("read", { path }), headless(path), "a later turn without the skill must not reuse its exemption");
		assert.deepEqual(f.prompts, []);
		assert.deepEqual(f.permissionEvents, []);
		assert.equal(exact, undefined, "the exact enabled skill should not require outside-path consent");
		if (process.platform !== "win32") assert.equal(canonicalAlias, undefined, "an alias resolves to the indexed exact file");

		// Like Pi, start each turn from a fresh copy of the authoritative skills.
		const laterOptions = await beginTurn(hostSkills.map(entry => ({ ...entry })));
		assert.deepEqual(laterOptions.skills, hidden ? [] : hostSkills);
		assert.equal(await f.call("read", { path }), undefined, "a fresh host-provided skill is indexed again on a later turn");
	});
}

test("hiding the same child skill catalog twice before indexing preserves exact host skill reads (#3611)", async t => {
	const f = fixture(t, { hasUI: false, childCatalogHidden: true });
	const skillsDir = realpathSync(join(process.cwd(), "skills"));
	isolateFixedTempRoots(t, f.temp, skillsDir, f.repo);
	const skillPaths = ["branch-pr", "chained-pr"].map(name => realpathSync(join(skillsDir, name, "SKILL.md")));
	const textOnlyPath = realpathSync(join(skillsDir, "comment-writer", "SKILL.md"));
	const { skills } = loadSkills({ cwd: f.repo, agentDir: f.config, skillPaths, includeDefaults: false });
	assert.deepEqual(skills.filter(skill => !skill.disableModelInvocation).map(skill => skill.filePath).sort(), [...skillPaths].sort());
	const options = { skills, appendSystemPrompt: "" };

	// The child hook hides these same options again before gentle-ai indexes them.
	hidePiSkillCatalog(options);
	await f.emit("before_agent_start", { type: "before_agent_start", prompt: `Read the assigned skill at ${textOnlyPath}`, systemPrompt: "", systemPromptOptions: options });

	assert.deepEqual(options.skills, []);
	assert.doesNotMatch(options.appendSystemPrompt, /Effective session skills/);
	for (const path of skillPaths) assert.equal(await f.call("read", { path }), undefined, path);
	assert.deepEqual(await f.call("read", { path: textOnlyPath }), headless(textOnlyPath));
	assert.deepEqual(await f.call("write", { path: skillPaths[0], content: "fixture" }), headless(skillPaths[0]));
});

test("a grant covers the approved canonical target for every tool and only in the current session", async t => {
	const f = fixture(t, { approve: true });
	assert.equal(await f.call("read", { path: outside }), undefined);
	assert.equal(await f.call("write", { path: outside, content: "fixture" }), undefined);
	const neighbor = join(outsideDir, "other.md");
	assert.equal(await f.call("read", { path: neighbor }), undefined);
	f.ctx.sessionManager = SessionManager.inMemory(f.repo);
	assert.equal(await f.call("read", { path: outside }), undefined);
	assert.deepEqual(f.prompts, [prompt("read", outside), prompt("read", neighbor), prompt("read", outside)]);
});

test("an approved read-only target covers everything under it for read-only tools, not writes or neighbors (#3633)", async t => {
	const f = fixture(t, { approve: true });
	assert.equal(await f.call("ls", { path: outsideDir }), undefined);
	for (const tool of ["read", "grep", "find", "ls"]) assert.equal(await f.call(tool, { path: join(outsideDir, "deep", `${tool}.md`) }), undefined);
	const under = join(outsideDir, "deep", "new.md"), beside = `${outsideDir}-neighbor`;
	assert.equal(await f.call("write", { path: under, content: "fixture" }), undefined);
	assert.equal(await f.call("edit", { path: join(outsideDir, "deep", "read.md"), edits: [] }), undefined);
	assert.equal(await f.call("read", { path: beside }), undefined);
	assert.deepEqual(f.prompts, [prompt("ls", outsideDir), prompt("write", under), prompt("edit", join(outsideDir, "deep", "read.md")), prompt("read", beside)]);
});

test("an approved write target is no read root (#3633)", async t => {
	const f = fixture(t, { approve: true });
	assert.equal(await f.call("write", { path: outsideDir, content: "fixture" }), undefined);
	const under = join(outsideDir, "notes.md");
	assert.equal(await f.call("read", { path: under }), undefined);
	assert.deepEqual(f.prompts, [prompt("write", outsideDir), prompt("read", under)]);
});

test("a child reads under the roots its parent handed over without asking; writes and other paths still ask (#3633)", async t => {
	const env = { GENTLE_PI_AGENTS_CHILD: "1", [PATH_CONSENT_PARENT_ASKS_ENV]: "1", [PATH_CONSENT_READ_ROOTS_ENV]: JSON.stringify([outsideDir, "relative", 7]) };
	const f = fixture(t, { env });
	for (const tool of ["read", "grep", "find", "ls"]) assert.equal(await f.call(tool, { path: outside }), undefined);
	const beside = `${outsideDir}-neighbor`;
	assert.deepEqual(await f.call("write", { path: outside, content: "fixture" }), declined);
	assert.deepEqual(await f.call("read", { path: beside }), declined);
	assert.deepEqual(await f.call("read", { path: join(parse(outside).root, "relative") }), declined);
	assert.deepEqual(f.prompts, [prompt("write", outside), prompt("read", beside), prompt("read", join(parse(outside).root, "relative"))]);
});

test("a primary session ignores handed-over read roots (#3633)", async t => {
	const f = fixture(t, { env: { [PATH_CONSENT_READ_ROOTS_ENV]: JSON.stringify([outsideDir]) } });
	assert.deepEqual(await f.call("read", { path: outside }), declined);
	assert.deepEqual(f.prompts, [prompt("read", outside)]);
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
	assert.deepEqual(await f.call("read", { path: outside }), noHuman(outside));
	assert.deepEqual(await f.call("write", { path: outside, content: "fixture" }), noHuman(outside));
	assert.deepEqual(f.prompts, []);
	assert.deepEqual(f.permissionEvents, []);
});

test("a child whose parent relays the confirmation proceeds on approval and keeps the declined reason (#3612)", async t => {
	let approve = false;
	const f = fixture(t, { confirm: async () => approve, env: { GENTLE_PI_AGENTS_CHILD: "1", [PATH_CONSENT_PARENT_ASKS_ENV]: "1" } });
	assert.deepEqual(await f.call("read", { path: outside }), declined);
	approve = true;
	assert.equal(await f.call("read", { path: outside }), undefined);
	assert.deepEqual(f.prompts, [prompt("read", outside), prompt("read", outside)]);
});

// #3612 regression probes: outside paths live in their own mkdtemp, beyond the fixture TMPDIR.
function outsideBase(t: test.TestContext): string {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "path-consent-outside-")));
	t.after(() => rmSync(base, { recursive: true, force: true }));
	return base;
}

function probeFixture(t: test.TestContext, base: string, env: NodeJS.ProcessEnv, options: { approve?: boolean } = {}) {
	const f = fixture(t, { ...options, env });
	isolateFixedTempRoots(t, f.temp, base, f.repo);
	return f;
}

const sensitiveBlock = (path: string) => ({ block: true, reason: `Gentle AI safety policy blocked access to sensitive path: ${path}. Ask the user for an explicit safer plan.` });
const handedOverKeys = [PATH_CONSENT_TARGETS_ENV, PATH_CONSENT_ROOTS_ENV, PATH_CONSENT_READ_ROOTS_ENV] as const;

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
	const f = probeFixture(t, base, { GENTLE_PI_AGENTS_CHILD: "1", [PATH_CONSENT_PARENT_ASKS_ENV]: "1", [PATH_CONSENT_ROOTS_ENV]: JSON.stringify([root]), [PATH_CONSENT_READ_ROOTS_ENV]: JSON.stringify([root]) });
	assert.deepEqual(await f.call("read", { path: join(root, "link.md") }), declined);
	assert.deepEqual(await f.call("write", { path: join(root, "link.md"), content: "fixture" }), declined);
	assert.deepEqual(f.prompts, [prompt("read", real), prompt("write", real)]);
});

for (const marker of [undefined, "0", "true", " 1"]) {
	test(`a primary session with GENTLE_PI_AGENTS_CHILD=${JSON.stringify(marker)} ignores every handed-over variable (#3612)`, async t => {
		const base = outsideBase(t), root = join(base, "repo"), file = join(root, "notes.md");
		const f = probeFixture(t, base, { GENTLE_PI_AGENTS_CHILD: marker, [PATH_CONSENT_TARGETS_ENV]: JSON.stringify([file]), [PATH_CONSENT_ROOTS_ENV]: JSON.stringify([root]), [PATH_CONSENT_READ_ROOTS_ENV]: JSON.stringify([root]), [PATH_CONSENT_PARENT_ASKS_ENV]: "1" });
		assert.deepEqual(await f.call("read", { path: file }), declined);
		assert.deepEqual(await f.call("write", { path: file, content: "fixture" }), declined);
		assert.deepEqual(f.prompts, [prompt("read", file), prompt("write", file)]);
	});
}

for (const [label, value] of [["malformed JSON", "{"], ["relative paths", "REL"], ["a string", "ROOT"], ["an object", "OBJECT"], ["null", "null"]] as const) {
	test(`handed-over variables holding ${label} grant a child nothing (#3612)`, async t => {
		const base = outsideBase(t), root = join(base, "repo"), file = join(root, "notes.md");
		// Relative to this process, so dropping the isAbsolute filter would resolve them onto the real target.
		const encoded = value === "REL" ? JSON.stringify([relative(process.cwd(), root), relative(process.cwd(), file)]) : value === "ROOT" ? JSON.stringify(file) : value === "OBJECT" ? JSON.stringify({ 0: file, path: root }) : value;
		const f = probeFixture(t, base, { GENTLE_PI_AGENTS_CHILD: "1", [PATH_CONSENT_PARENT_ASKS_ENV]: "1", ...Object.fromEntries(handedOverKeys.map(key => [key, encoded])) });
		assert.deepEqual(await f.call("read", { path: file }), declined);
		assert.deepEqual(await f.call("write", { path: file, content: "fixture" }), declined);
		assert.deepEqual(f.prompts, [prompt("read", file), prompt("write", file)]);
	});
}

test("an inherited exact target does not cover what is under it, for read or write (#3612)", async t => {
	const base = outsideBase(t), dir = join(base, "approved"), under = join(dir, "notes.md");
	const f = probeFixture(t, base, { GENTLE_PI_AGENTS_CHILD: "1", [PATH_CONSENT_PARENT_ASKS_ENV]: "1", [PATH_CONSENT_TARGETS_ENV]: JSON.stringify([dir]) });
	assert.equal(await f.call("ls", { path: dir }), undefined, "the exact target itself is granted");
	assert.deepEqual(await f.call("read", { path: under }), declined);
	assert.deepEqual(await f.call("write", { path: under, content: "fixture" }), declined);
	assert.deepEqual(f.prompts, [prompt("read", under), prompt("write", under)]);
});

for (const asks of [undefined, "0", "true", "", " 1"]) {
	test(`a child with PARENT_ASKS=${JSON.stringify(asks)} is refused with the no-human reason, while granted paths still pass (#3612)`, async t => {
		const base = outsideBase(t), granted = join(base, "granted.md"), readRoot = join(base, "read-root"), other = join(base, "other.md");
		const f = probeFixture(t, base, { GENTLE_PI_AGENTS_CHILD: "1", [PATH_CONSENT_PARENT_ASKS_ENV]: asks, [PATH_CONSENT_TARGETS_ENV]: JSON.stringify([granted]), [PATH_CONSENT_READ_ROOTS_ENV]: JSON.stringify([readRoot]) }, { approve: true });
		assert.deepEqual(await f.call("read", { path: other }), noHuman(other));
		assert.deepEqual(await f.call("write", { path: other, content: "fixture" }), noHuman(other));
		assert.equal(await f.call("write", { path: granted, content: "fixture" }), undefined);
		assert.equal(await f.call("read", { path: join(readRoot, "notes.md") }), undefined);
		assert.deepEqual(f.prompts, []);
		assert.deepEqual(f.permissionEvents, []);
	});
}

test("a child whose parent relays the confirmation keeps the declined reason for an outside path (#3612)", async t => {
	const base = outsideBase(t), other = join(base, "other.md");
	const f = probeFixture(t, base, { GENTLE_PI_AGENTS_CHILD: "1", [PATH_CONSENT_PARENT_ASKS_ENV]: "1" });
	assert.deepEqual(await f.call("read", { path: other }), declined);
	assert.deepEqual(f.prompts, [prompt("read", other)]);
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
	assert.deepEqual(await f.call("read", { path: outside }), headless(outside));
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

test("Normal asks for outside access and does not invoke Auto", async t => {
	const f = fixture(t, { mode: "normal", approve: true });
	assert.equal(await f.call("read", { path: outside }), undefined);
	assert.deepEqual(f.prompts, [prompt("read", outside)]);
	assert.equal(f.classifications(), 0);
});

test("Auto still classifies after outside consent, and its denial still wins", async t => {
	const f = fixture(t, { mode: "auto", approve: true });
	assert.deepEqual(await f.call("read", { path: outside }), { block: true, reason: "Auto denied this action: Fixture restriction. Find a materially safer alternative within the request, or ask the user; do not pursue the same effect through another tool." });
	assert.deepEqual(f.prompts, [prompt("read", outside)]);
	assert.equal(f.classifications(), 1);
});

test("Auto blocks a target retargeted during classification without granting either path", { skip: process.platform === "win32" }, async t => {
	let retarget: (() => void) | undefined;
	const f = fixture(t, { mode: "auto", approve: true, classify: () => { retarget?.(); return "allow"; } });
	const alias = join(f.repo, "alias"), replacement = join(f.repo, "replacement"), other = `${outside}.other`;
	symlinkSync(outside, alias, "file");
	symlinkSync(other, replacement, "file");
	retarget = () => { renameSync(replacement, alias); retarget = undefined; };
	assert.deepEqual(await f.call("read", { path: "alias" }), {
		block: true, reason: "Gentle AI safety policy blocked the path access because its target changed during Auto classification. Retry to request fresh consent.",
	});
	assert.deepEqual(f.prompts, [prompt("read", outside)]);
	assert.equal(f.classifications(), 1);
	for (const path of [outside, other]) assert.equal(await f.call("read", { path }), undefined);
	assert.deepEqual(f.prompts, [prompt("read", outside), prompt("read", outside), prompt("read", other)]);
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
	assert.deepEqual(await f.call("read", { path: "alias" }), {
		block: true, reason: "Gentle AI safety policy blocked the path access because its target changed during Auto classification. Retry to request fresh consent.",
	});
	assert.equal(f.classifications(), 1);
	assert.deepEqual(f.prompts, []);
	assert.deepEqual(f.permissionEvents, []);
	assert.equal(await f.call("read", { path: "alias" }), undefined);
	assert.deepEqual(f.prompts, [prompt("read", other)]);
});

test("Auto allows an unchanged worktree alias without asking", { skip: process.platform === "win32" }, async t => {
	const f = fixture(t, { mode: "auto", classify: () => "allow" });
	const inside = join(f.repo, "inside.md");
	writeFileSync(inside, "fixture");
	symlinkSync(inside, join(f.repo, "alias"), "file");
	assert.equal(await f.call("read", { path: "alias" }), undefined);
	assert.equal(f.classifications(), 1);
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
// evaluated as a subagent and loses its selected YOLO.
test("YOLO is honored after an in-process subagent ends while the review reminder returns early", async t => {
	const f = fixture(t, { mode: "yolo" });
	const options = { appendSystemPrompt: "base" };
	await f.emit("before_agent_start", { type: "before_agent_start", prompt: "task", systemPrompt: "", systemPromptOptions: options, agent: { name: "worker" } });
	await f.emit("agent_end", { type: "agent_end", messages: [] });
	assert.equal(await f.call("read", { path: outside }), undefined);
	assert.deepEqual(f.prompts, []);
	assert.equal(f.classifications(), 0);
});

test("a child-process agent_end never decrements the parent's subagent depth", async t => {
	const f = fixture(t, { mode: "yolo" });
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
	assert.deepEqual(await f.call("read", { path: outside }), declined);
	assert.deepEqual(f.prompts, [prompt("read", outside)], "parent is still inside the subagent run, so Normal prompts");
});

test("Super Yolo waives outside permission asks, but not sensitive-path denials", async t => {
	const f = fixture(t, { mode: "super-yolo" });
	assert.equal(await f.call("write", { path: outside, content: "fixture" }), undefined);
	const path = join(outside, ".env");
	assert.deepEqual(await f.call("read", { path }), { block: true, reason: `Gentle AI safety policy blocked access to sensitive path: ${path}. Ask the user for an explicit safer plan.` });
	assert.deepEqual(f.prompts, []);
	assert.equal(f.classifications(), 0);
});

// #3662: a delegated child may read the parent session scratch (`gp…`) that its
// own TMPDIR (`gp…/ga…`) lives in, but never write it.
function childFixture(t: test.TestContext, options: { parent?: string; child?: string; isChild?: boolean } = {}) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "path-consent-parent-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const parent = join(root, options.parent ?? "gpAbC123"), child = join(parent, options.child ?? "gaXyZ789");
	mkdirSync(child, { recursive: true });
	const f = fixture(t, { hasUI: false, env: { GENTLE_PI_AGENTS_CHILD: options.isChild === false ? "0" : "1", TMPDIR: child } });
	// Keep the fixed /tmp aliases from exempting the fixture on hosts where the OS temp lives there.
	isolateFixedTempRoots(t, child, parent, f.repo);
	return { ...f, root, parent, child };
}

test("a child reads the parent session scratch with read-only tools and no prompt", async t => {
	const f = childFixture(t);
	const file = join(f.parent, "report.md");
	writeFileSync(file, "fixture");
	for (const [tool, input] of [["read", { path: file }], ["grep", { path: file, pattern: "fixture" }], ["ls", { path: f.parent }], ["find", { path: f.parent, pattern: "*" }]] as const) {
		assert.equal(await f.call(tool, input), undefined, tool);
	}
	assert.deepEqual(f.prompts, []);
});

test("a child still needs confirmation to write or edit the parent session scratch", async t => {
	const f = childFixture(t);
	const file = join(f.parent, "report.md");
	writeFileSync(file, "fixture");
	assert.deepEqual(await f.call("write", { path: file, content: "fixture" }), headless(file));
	assert.deepEqual(await f.call("edit", { path: file, edits: [] }), headless(file));
	assert.deepEqual(f.prompts, []);
});

test("a non-child session gets no parent scratch exemption", async t => {
	const f = childFixture(t, { isChild: false });
	const file = join(f.parent, "report.md");
	writeFileSync(file, "fixture");
	assert.deepEqual(await f.call("read", { path: file }), headless(file));
});

test("a child TMPDIR whose parent is not a session scratch exempts nothing above it", async t => {
	const f = childFixture(t, { parent: "plain" });
	const file = join(f.parent, "report.md");
	writeFileSync(file, "fixture");
	assert.deepEqual(await f.call("read", { path: file }), headless(file));
});

test("a TMPDIR that is not a subagent scratch exempts nothing above it", async t => {
	const f = childFixture(t, { child: "other" });
	const file = join(f.parent, "report.md");
	writeFileSync(file, "fixture");
	assert.deepEqual(await f.call("read", { path: file }), headless(file));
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
	assert.deepEqual(await f.call("read", { path: join(f.parent, "link.md") }), headless(real));
});
