import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createGentleAiExtension } from "../extensions/gentle-ai.ts";
import { preflightVerifierLaunch, rejectUnriskedVerifierLaunch, VERIFIER_PREPARER_PATH, VERIFIER_RISK_REJECTION } from "../lib/verifier-admission.ts";

// odd/tasks/verifier-admission.md S2: a bench gate run launched `gentle-ai-verify` on a small, not high-risk task
// although the prompt's Verification rule reserves the independent verifier for a named high-risk item. The runtime
// now admits a primary-session verifier launch only with a `Risk: item N` line, a feature-document task, or a
// measured context at the backstop.

const quiet = { tokens: 20_000, contextWindow: 400_000 };

function workspace(withDocument: boolean): string {
	const root = mkdtempSync(join(tmpdir(), "verifier-admission-"));
	if (withDocument) {
		mkdirSync(join(root, "odd", "tasks"), { recursive: true });
		writeFileSync(join(root, "odd", "tasks", "ledger.md"), "# Ledger\n");
	}
	return root;
}

// gentle-shell#2478: the rejection must name the accepted declaration placement, so a caller whose risk sentence
// follows a separator like `; ` (the Andiveli report) learns the conforming form instead of guessing.
test("S5: the rejection names the accepted declaration placement", (t) => {
	const root = workspace(false);
	t.after(() => rmSync(root, { recursive: true, force: true }));
	// The reported nonconforming envelope: the declaration follows `; `, which the grammar does not accept.
	const denied = rejectUnriskedVerifierLaunch(
		{ agent: "gentle-ai-verify", task: "Independent verification, read-only repository; Risk: item 2 (authorization tokens). Spec: odd/tasks/example.md, T2, S1-S3." },
		{ root, contextUsage: quiet },
	);
	assert.ok(denied?.block, "the `; `-separated declaration is not recognized");
	assert.match(denied.reason, /A supported `Risk: item N` declaration starts a line/);
	assert.match(denied.reason, /or a sentence \(after `\.`, `!` or `\?` and a space\)/);
	assert.match(denied.reason, /for example `Risk: item 2 \(authorization tokens\)`/);
	assert.match(denied.reason, /after another separator such as `; ` or `,` is not recognized/);
	assert.doesNotMatch(denied.reason, /claude|gpt|openai|anthropic|gemini|sonnet|opus/i, "the message stays generic");
});

test("S3/S4: a verifier launch without a high-risk line is rejected with an inline instruction", (t) => {
	const root = workspace(false);
	t.after(() => rmSync(root, { recursive: true, force: true }));
	for (const task of ["Verify the annual budget change.", "Verify it.\nRisk: none", "Verify it.\nRisk: none (local rename)"]) {
		const denied = rejectUnriskedVerifierLaunch({ agent: "gentle-ai-verify", task }, { root, contextUsage: quiet });
		assert.ok(denied?.block, `${JSON.stringify(task)} must be blocked`);
		assert.match(denied.reason, /independent verifier runs only for a change that declares a named high-risk item/);
		assert.match(denied.reason, /focused test and suite inline/);
		assert.match(denied.reason, /do not retry the launch/);
		assert.match(denied.reason, /never add a Risk line or create a feature document only to get a verifier admitted/);
		assert.doesNotMatch(denied.reason, /claude|gpt|openai|anthropic|gemini|sonnet|opus/i, "the message stays generic");
	}
});

test("S3: a Risk line naming a Task Size high-risk item admits the verifier", (t) => {
	const root = workspace(false);
	t.after(() => rmSync(root, { recursive: true, force: true }));
	for (const line of ["Risk: item 3 (shared parser)", "- Risk: item 2, item 3 (auth and parser)", "Risk: item 6", "  Risk:item 1"]) {
		assert.equal(rejectUnriskedVerifierLaunch({ agent: "gentle-ai-verify", task: `Verify the change.\n${line}\n` }, { root, contextUsage: quiet }), undefined, line);
	}
	const viaContext = { agent: "gentle-ai-verify", task: "Verify the change.", context: "Risk: item 4 (migration)" };
	assert.equal(rejectUnriskedVerifierLaunch(viaContext, { root, contextUsage: quiet }), undefined, "the context carries the line");
});

// gentle-shell-bench model-economy L9: a DeepSeek verifier launch was refused twice because its valid declaration
// opened a sentence mid-paragraph ("... on top of commit ebf3f35). Risk: item 1 (...)"), not a line.
test("S3: a Risk declaration that opens a sentence admits the verifier", (t) => {
	const root = workspace(false);
	t.after(() => rmSync(root, { recursive: true, force: true }));
	for (const task of [
		"Independently verify an ODD change on top of commit ebf3f35. Risk: item 1 (schema migration of stored data).",
		"Verify the parser change! Risk: item 3 (shared parser)",
		"Is the guard still sound? Risk: item 2",
	]) {
		assert.equal(rejectUnriskedVerifierLaunch({ agent: "gentle-ai-verify", task }, { root, contextUsage: quiet }), undefined, task);
	}
	for (const task of ["Verify it. Risk: none (local rename)", "Verify it. Do not write Risk: item 3 here.", "Verify it.Risk: item 3"]) {
		assert.ok(rejectUnriskedVerifierLaunch({ agent: "gentle-ai-verify", task }, { root, contextUsage: quiet })?.block, task);
	}
});

test("S3: an item outside 1-6, a Risk mention inside prose, or none first is rejected", (t) => {
	const root = workspace(false);
	t.after(() => rmSync(root, { recursive: true, force: true }));
	for (const line of ["Risk: item 7", "Risk: item 0", "Risk: item 12", "Do not write Risk: item 3 here.", "Risk: none; item 3 does not apply", "Risk: items"]) {
		assert.ok(rejectUnriskedVerifierLaunch({ agent: "gentle-ai-verify", task: `Verify it.\n${line}` }, { root, contextUsage: quiet })?.block, line);
	}
});

test("S3: a task of an existing feature document admits the verifier; a missing document does not", (t) => {
	const documented = workspace(true);
	const bare = workspace(false);
	t.after(() => { rmSync(documented, { recursive: true, force: true }); rmSync(bare, { recursive: true, force: true }); });
	const input = { agent: "gentle-ai-verify", task: 'Spec: odd/tasks/ledger.md (read until "## Log"). Verify T2; S3.' };
	assert.equal(rejectUnriskedVerifierLaunch(input, { root: documented, contextUsage: quiet }), undefined);
	assert.ok(rejectUnriskedVerifierLaunch(input, { root: bare, contextUsage: quiet })?.block, "a missing document does not admit");
});

test("S3: the measured context backstop admits the verifier", (t) => {
	const root = workspace(false);
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const input = { agent: "gentle-ai-verify", task: "Verify the change." };
	assert.equal(rejectUnriskedVerifierLaunch(input, { root, contextUsage: { tokens: 150_000, contextWindow: 1_000_000 } }), undefined);
	assert.equal(rejectUnriskedVerifierLaunch(input, { root, contextUsage: { tokens: 19_200, contextWindow: 128_000 } }), undefined, "15% of a small window admits");
	assert.ok(rejectUnriskedVerifierLaunch(input, { root, contextUsage: { tokens: 149_999, contextWindow: 1_000_000 } })?.block);
	assert.ok(rejectUnriskedVerifierLaunch(input, { root, contextUsage: undefined })?.block, "missing context usage does not admit");
});

test("S5: other agents are not gated by the verifier admission", (t) => {
	const root = workspace(false);
	t.after(() => rmSync(root, { recursive: true, force: true }));
	for (const agent of ["gentle-ai-worker", "worker", "gentle-ai-explore", "jd-fix-agent", "jd-judge-a", "jd-judge-b", "review-risk", "verify"]) {
		assert.equal(rejectUnriskedVerifierLaunch({ agent, task: "Check src/budget.ts" }, { root, contextUsage: quiet }), undefined, agent);
	}
	for (const input of [undefined, null, "gentle-ai-verify", ["gentle-ai-verify"], { task: "Verify it." }]) {
		assert.equal(rejectUnriskedVerifierLaunch(input, { root, contextUsage: quiet }), undefined, JSON.stringify(input));
	}
});

type ToolCallHandler = (event: { toolName: string; input: unknown }, ctx: ExtensionContext) => Promise<{ block?: boolean; reason?: string } | undefined>;

function toolCallThroughHook(toolName: string, input: Record<string, unknown>, cwd: string, tokens: number, processEnv: NodeJS.ProcessEnv = {}) {
	const handlers = new Map<string, ToolCallHandler>();
	const pi = { on(name: string, handler: ToolCallHandler) { handlers.set(name, handler); }, events: { emit() {} }, registerCommand() {}, registerTool() {} } as unknown as ExtensionAPI;
	createGentleAiExtension({ nativeReviewCli: null, processEnv })(pi);
	return handlers.get("tool_call")!({ toolName, input }, {
		cwd, hasUI: false, ui: { confirm: async () => true },
		getContextUsage: () => ({ tokens, contextWindow: 272_000, percent: Math.round((tokens / 272_000) * 100) }),
	} as unknown as ExtensionContext);
}

test("S3/S5: the orchestrator tool_call hook gates only primary verifier launches", async (t) => {
	const bare = workspace(false);
	const documented = workspace(true);
	t.after(() => { rmSync(bare, { recursive: true, force: true }); rmSync(documented, { recursive: true, force: true }); });
	const blocked = await toolCallThroughHook("subagent_run", { agent: "gentle-ai-verify", mode: "task", task: "Verify the budget change." }, bare, 20_000);
	assert.equal(blocked?.block, true);
	assert.match(blocked?.reason ?? "", /focused test and suite inline/);
	const risked = await toolCallThroughHook("subagent_run", { agent: "gentle-ai-verify", mode: "task", task: "Verify the budget change.\nRisk: item 3 (shared parser)" }, bare, 20_000);
	assert.equal(risked?.block, undefined, "a named high-risk item admits");
	const documentedLaunch = await toolCallThroughHook("subagent_run", { agent: "gentle-ai-verify", mode: "task", workspace_root: documented, task: "Spec: odd/tasks/ledger.md, T1. Verify it." }, bare, 20_000);
	assert.equal(documentedLaunch?.block, undefined, "the feature document resolves under the selected workspace root");
	const backstop = await toolCallThroughHook("subagent_run", { agent: "gentle-ai-verify", mode: "task", task: "Verify the budget change." }, bare, 136_000);
	assert.equal(backstop?.block, undefined, "half of the measured window admits");
	const child = await toolCallThroughHook("subagent_run", { agent: "gentle-ai-verify", mode: "task", task: "Verify it." }, bare, 0, { GENTLE_PI_AGENTS_CHILD: "1" });
	assert.equal(child?.block, undefined, "a child session is not gated");
	const continuation = await toolCallThroughHook("subagent_continue", { agent: "gentle-ai-verify", task_id: "t-1", task: "Recheck it." }, bare, 0);
	assert.notEqual(continuation?.reason, blocked?.reason, "a continuation is not gated by the verifier admission");
	for (const agent of ["gentle-ai-explore", "jd-judge-a", "jd-judge-b"]) {
		const other = await toolCallThroughHook("subagent_run", { agent, mode: "task", task: "Map src/budget.ts" }, bare, 0);
		assert.equal(other?.block, undefined, `${agent} is unaffected`);
	}
	// A native review relay keeps its own candidate-view gate, which already rejects a dispatch without a frozen view.
	const relay = await toolCallThroughHook("subagent_run", { agent: "review-risk", mode: "task", task: "Review the candidate." }, bare, 0);
	assert.match(relay?.reason ?? "", /^review subagent dispatch /, "review relays keep their previous gate");
	const writer = await toolCallThroughHook("subagent_run", { agent: "gentle-ai-worker", mode: "background", task: "Implement it.\nRisk: item 3\n\n## Allowed edit surfaces\nsrc/budget.ts\n" }, bare, 0);
	assert.match(writer?.reason ?? "", /write this unit inline yourself/, "writer admission is unchanged and ignores Risk lines");
});

test("S6: the Verification rule and the reference docs point at the runtime admission", () => {
	const read = (path: string) => readFileSync(join(import.meta.dirname, "..", path), "utf8");
	assert.ok(read("assets/orchestrator.md").includes("independent `gentle-ai-verify`; else inline; see `orchestrator-verification.md`"), "the core rule points at the verification module that names the runtime check");
	assert.ok(read("assets/orchestrator-verification.md").includes("(runtime admits its launch on a `Risk: item N` line or sentence, a feature-document task line, or past the context backstop)"), "the normative rule names the admitted line");
	const docs = read("docs/readme-reference.md");
	const writer = docs.indexOf("A second admission check stops small-task delegation");
	const verifier = docs.indexOf("A third admission check keeps the independent verifier for high-risk changes");
	assert.ok(writer >= 0 && verifier > writer, "the verifier admission is documented right after the writer admission");
	assert.match(docs.slice(verifier, docs.indexOf("\n\n", verifier)), /`gentle-ai-verify` launch is admitted only when[^]*`Risk: item N`[^]*context backstop/);
});

// gentle-shell#2478: the strict placement grammar is unchanged by the diagnostics wording — a declaration after
// `; ` or `,` blocks, a line-start and a sentence-start declaration admit. Covers S2, S5.
test("S2/S5: placement grammar admits line/sentence starts and blocks other separators", (t) => {
	const root = workspace(false);
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const verdict = (task: string) => rejectUnriskedVerifierLaunch({ agent: "gentle-ai-verify", task }, { root, contextUsage: quiet })?.block === true;
	assert.equal(verdict("Independent verification, read-only repository; Risk: item 2 (authorization tokens)."), true, "`; ` is not a declaration start");
	assert.equal(verdict("Verification of the parser, Risk: item 2 (reason)."), true, "`,` is not a declaration start");
	assert.equal(verdict("Risk: item 2 (authorization tokens)\nVerify."), false, "line start admits");
	assert.equal(verdict("- Risk: item 2\nVerify."), false, "list marker admits");
	assert.equal(verdict("Deployed on top of ebf3f35. Risk: item 1 (migration)"), false, "sentence start admits");
	assert.equal(verdict("Risk: none\nVerify."), true, "`Risk: none` blocks");
	assert.equal(verdict("Spec: odd/tasks/missing.md"), true, "a missing feature document does not admit");
});

// gentle-shell#3696: Markdown emphasis/code-span forms declare `Risk: item N` while keeping the #2478 placement strictness.
test("#3696: Markdown Risk declarations admit the verifier and keep #2478 strictness", (t) => {
	const root = workspace(false);
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const verdict = (task: string) => rejectUnriskedVerifierLaunch({ agent: "gentle-ai-verify", task }, { root, contextUsage: quiet })?.block === true;
	for (const task of [
		"Verify.\n**Risk: item 2** (auth guard)",
		"Verify.\n`Risk: item 2` (auth guard)",
		"Verify.\n**Risk:** item 2 (auth guard)",
		"Verify.\n__Risk: item 2__",
		"Verify.\n*Risk:* item 2",
		"Verify.\n- **Risk: item 2**",
		"Verify.\n* **Risk: item 2**",
		"Verify.\n- Risk: item 2",
		"Done. **Risk: item 2**",
	]) {
		assert.equal(verdict(task), false, `${JSON.stringify(task)} must admit`);
	}
	assert.equal(
		rejectUnriskedVerifierLaunch({ agent: "gentle-ai-verify", task: "Verify it.", context: "**Risk: item 2** (auth guard)" }, { root, contextUsage: quiet }),
		undefined,
		"Markdown form in context admits",
	);
	for (const task of [
		"Do not write **Risk: item 3** here.",
		"Do not write `Risk: item 3` here.",
		"Independent verification; **Risk: item 2** (auth guard).",
		"Verification of the parser, **Risk: item 2** (auth guard).",
		"Verify.\n**Risk: none**",
		"Verify.\n**Risk: item 7**",
		"Verify it.**Risk: item 2**",
	]) {
		assert.equal(verdict(task), true, `${JSON.stringify(task)} must block`);
	}
});

// gentle-shell#2478 S2-S4: the docs section states the strict grammar, the assessment≠admission split, and that the
// post-denial disposition is launch-scoped with no gate-level retry. Covers S2, S3, S4.
test("S2/S3/S4: delegated-verification documents placement, assessment≠admission and post-denial disposition", () => {
	const docs = readFileSync(new URL("../docs/delegated-verification.md", import.meta.url), "utf8");
	const section = docs.split("## Verifier launch admission and post-denial disposition")[1]?.split("\n## ")[0] ?? "";
	assert.match(section, /The declaration grammar is strict: `Risk: item N \(reason\)` must start a line/);
	assert.match(section, /after another separator such as `; ` or `,` inside a sentence is not recognized/);
	assert.match(section, /Keep the risk evidence tied to the actual change; never add a Risk line only to gain admission\./);
	assert.match(section, /Assessment and admission are separate gates/);
	assert.match(section, /does not receive the assessment result/);
	assert.match(section, /no gate-level disposition exists for the same launch: do not retry it/);
	assert.match(section, /The rejection is launch-scoped, not feature-scoped/);
	assert.match(section, /requires the user's explicit decision in a new prompt/);
	assert.match(section, /Inline tests, the writer's self-verification, and a user's visual approval never replace the missing independent verification/);
});

// odd/tasks/verifier-shared-preparation.md S21 (zhalker: "El orquestador deberia conocer las limitaciones del verify antes
// y ofrecerle las herramientas necesarias y si no puede, el verify debería comunicarselo"): before launch the runtime
// checks the baseline and candidate commits, the preparer helper, git, node and the probe executables, and returns
// `missing input` naming each item without launching the subagent.
const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

function repository(): { root: string; baseline: string; candidate: string } {
	const root = mkdtempSync(join(tmpdir(), "verifier-preflight-"));
	const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: root, env: gitEnv, encoding: "utf8" }).trim();
	git("init", "-q");
	git("commit", "-q", "--allow-empty", "-m", "baseline");
	const baseline = git("rev-parse", "HEAD");
	git("commit", "-q", "--allow-empty", "-m", "candidate");
	return { root, baseline, candidate: git("rev-parse", "HEAD") };
}

// A PATH holding only the named executables (empty files marked executable).
function fakePath(...names: string[]): string {
	const dir = mkdtempSync(join(tmpdir(), "verifier-preflight-path-"));
	for (const name of names) {
		writeFileSync(join(dir, name), "");
		chmodSync(join(dir, name), 0o755);
	}
	return dir;
}

const verify = (task: string) => ({ agent: "gentle-ai-verify", mode: "task", task });
const realPath = { PATH: process.env.PATH, PATHEXT: process.env.PATHEXT };

test("S21: a handoff whose baseline and candidate resolve and whose tools exist is admitted", (t) => {
	const repo = repository();
	t.after(() => rmSync(repo.root, { recursive: true, force: true }));
	const env = process.env;
	assert.deepEqual(preflightVerifierLaunch(verify(`Risk: item 2\nBaseline: ${repo.baseline}\nCandidate: ${repo.candidate.slice(0, 12)}.`), { cwd: repo.root, env }), []);
	assert.deepEqual(preflightVerifierLaunch(verify(`Risk: item 2\nBaseline commit \`${repo.baseline}\`, candidate worktree ${repo.root}`), { cwd: repo.root, env }), [], "an existing candidate worktree path is a complete candidate");
	assert.deepEqual(preflightVerifierLaunch({ agent: "gentle-ai-verify", task: "Risk: item 2", context: `base: ${repo.baseline}\nProbe commands: \`git status\`, \`node --test tests/a.test.ts\`` }, { cwd: repo.root, env }), [], "the context carries the handoff");
});

test("S21: a labelled commit that does not resolve is a missing input naming it", (t) => {
	const repo = repository();
	t.after(() => rmSync(repo.root, { recursive: true, force: true }));
	const missing = preflightVerifierLaunch(verify(`Risk: item 2\nBaseline: ${repo.baseline}\nCandidate: 0badc0de1234567`), { cwd: repo.root, env: process.env });
	assert.deepEqual(missing, [`candidate commit 0badc0de1234567 does not resolve in ${repo.root} (\`git cat-file -e 0badc0de1234567^{commit}\` failed)`]);
});

test("S21: git and node missing from PATH are missing inputs naming each", (t) => {
	const repo = repository();
	t.after(() => rmSync(repo.root, { recursive: true, force: true }));
	const missing = preflightVerifierLaunch(verify(`Risk: item 2\nBaseline: ${repo.baseline}`), { cwd: repo.root, env: { PATH: "" } });
	assert.deepEqual(missing, ["`git` is not on PATH", "`node` is not on PATH"], "commits are not checked without git, and nothing else is reported");
});

test("S21: a probe executable absent from PATH is a missing input naming it", (t) => {
	const repo = repository();
	const without = fakePath("git", "node");
	const withPnpm = fakePath("git", "node", "pnpm");
	t.after(() => { for (const dir of [repo.root, without, withPnpm]) rmSync(dir, { recursive: true, force: true }); });
	const task = "Risk: item 2\nProbe commands: `pnpm test`, `CI=1 env -i HOME=/tmp pnpm run typecheck`, `cd packages/a && pnpm vitest`, `cd docs`";
	assert.deepEqual(preflightVerifierLaunch(verify(task), { cwd: repo.root, env: { PATH: without } }), ["probe executable `pnpm` (from `pnpm test`) is not on PATH or in the repository"], "each executable is named once");
	assert.deepEqual(preflightVerifierLaunch(verify(task), { cwd: repo.root, env: { PATH: [withPnpm, without].join(delimiter) } }), []);
	const listed = "Risk: item 2\nProbe commands:\n- `pnpm test`\n- `./scripts/check.sh`\n";
	assert.deepEqual(preflightVerifierLaunch(verify(listed), { cwd: repo.root, env: { PATH: without } }), [
		"probe executable `pnpm` (from `pnpm test`) is not on PATH or in the repository",
		"probe executable `./scripts/check.sh` (from `./scripts/check.sh`) is not on PATH or in the repository",
	], "a label ending its line covers the list below it");
	mkdirSync(join(repo.root, "scripts"));
	writeFileSync(join(repo.root, "scripts", "check.sh"), "");
	assert.deepEqual(preflightVerifierLaunch(verify("Probe: `./scripts/check.sh --fast`"), { cwd: repo.root, env: { PATH: without } }), [], "a repository-relative executable resolves");
});

test("S21: the packaged preparer helper missing is a missing input naming it", (t) => {
	const repo = repository();
	t.after(() => rmSync(repo.root, { recursive: true, force: true }));
	assert.match(VERIFIER_PREPARER_PATH, /scripts[\\/]prepare-verifier\.mjs$/);
	const missing = preflightVerifierLaunch(verify("Risk: item 2"), { cwd: repo.root, env: process.env, exists: path => path !== VERIFIER_PREPARER_PATH });
	assert.deepEqual(missing, [`the verifier preparer helper ${VERIFIER_PREPARER_PATH} is missing`]);
});

test("S21: a handoff the preflight cannot parse is never blocked", (t) => {
	const repo = repository();
	const path = fakePath("git", "node");
	t.after(() => { rmSync(repo.root, { recursive: true, force: true }); rmSync(path, { recursive: true, force: true }); });
	for (const task of [
		"Verify the parser change; the baseline is the previous release and the candidate is my working tree.",
		"Baseline: main\nCandidate: HEAD~1\nCandidate: origin/feature",
		"Check that `parseConfig` handles empty input and the command `--help` prints usage.",
		"Probe commands: `$(npm bin)/vitest`, `\"pnpm\" test`, `eval pnpm test`",
		"Baseline: defaced (all letters), base64 encoded, database: 1a2b3c4d",
	]) {
		assert.deepEqual(preflightVerifierLaunch(verify(`Risk: item 2\n${task}`), { cwd: repo.root, env: { PATH: path } }), [], task);
	}
	assert.deepEqual(preflightVerifierLaunch(verify("Baseline: 0badc0de1234567\nProbe: `pnpm test`"), { cwd: repo.root, env: {} }), [], "an environment without PATH cannot be judged");
	const outside = mkdtempSync(join(tmpdir(), "verifier-preflight-plain-"));
	t.after(() => rmSync(outside, { recursive: true, force: true }));
	assert.deepEqual(preflightVerifierLaunch(verify("Baseline: 1234567abc"), { cwd: outside, env: process.env }), [], "outside a repository a commit cannot be judged");
});

// T3 (L18): spec ids, single-word script names, plain numbers and another repository's commit were blocked.
for (const task of ["Risk: item 2. Checks: `S1`, `S3` and `S7`.", "Risk: item 2. Commands: run `test:unit` then `lint` via pnpm.", "Risk: item 4. The baseline 1500000 ops/s must hold; candidate is 2000000 ops/s."]) { test(`S21: a valid handoff is admitted: ${task}`, () => { assert.deepEqual(preflightVerifierLaunch({ agent: "gentle-ai-verify", task }, { cwd: process.cwd(), env: process.env }), []); }); }

test("S21: a commit of another repository named by absolute path is not checked in the launch cwd", (t) => {
	const repo = repository(), foreign = repository();
	t.after(() => { for (const dir of [repo.root, foreign.root]) rmSync(dir, { recursive: true, force: true }); });
	// Both fixtures may share identical commits; this one exists only in the foreign repository.
	execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "foreign only"], { cwd: foreign.root, env: gitEnv });
	const foreignOnly = execFileSync("git", ["rev-parse", "HEAD"], { cwd: foreign.root, env: gitEnv, encoding: "utf8" }).trim();
	assert.deepEqual(preflightVerifierLaunch(verify(`Risk: item 2\nRepository: ${foreign.root}\nBaseline: ${foreignOnly}`), { cwd: repo.root, env: process.env }), []);
	const own = preflightVerifierLaunch(verify(`Risk: item 2\nRepository: ${repo.root}\nCandidate: ${foreignOnly}`), { cwd: repo.root, env: process.env });
	assert.equal(own.length, 1, "the launch cwd itself is still checked");
	assert.ok(own[0].startsWith(`candidate commit ${foreignOnly} does not resolve in ${repo.root}`), own[0]);
});

test("S21: other agents are never preflighted", () => {
	for (const agent of ["gentle-ai-worker", "gentle-ai-explore", "jd-judge-a", "verify"]) {
		assert.deepEqual(preflightVerifierLaunch({ agent, task: "Baseline: 0badc0de1234567\nProbe: `pnpm test`" }, { cwd: tmpdir(), env: { PATH: "" } }), [], agent);
	}
});

test("S21: the hook blocks a risked launch with missing inputs, after an unchanged risk rejection", async (t) => {
	const repo = repository();
	t.after(() => rmSync(repo.root, { recursive: true, force: true }));
	const task = "Verify it.\nBaseline: 0badc0de1234567";
	const unrisked = await toolCallThroughHook("subagent_run", verify(task), repo.root, 20_000, { PATH: "" });
	assert.deepEqual(unrisked, { block: true, reason: VERIFIER_RISK_REJECTION }, "the risk rejection comes first and is unchanged");
	const missing = await toolCallThroughHook("subagent_run", { ...verify(`${task}\nRisk: item 3 (shared parser)`), workspace_root: repo.root }, tmpdir(), 20_000, realPath);
	assert.equal(missing?.block, true);
	assert.equal(missing?.reason, [
		"missing input:",
		`- baseline commit 0badc0de1234567 does not resolve in ${repo.root} (\`git cat-file -e 0badc0de1234567^{commit}\` failed)`,
		"The verifier was not launched. Fix each item (name an existing commit or worktree, make the tool available on PATH, or correct the probe command) and relaunch, or ask the human for it.",
	].join("\n"));
	const noTools = await toolCallThroughHook("subagent_run", verify("Verify it.\nRisk: item 3"), repo.root, 20_000, { PATH: "" });
	assert.match(noTools?.reason ?? "", /^missing input:\n- `git` is not on PATH\n- `node` is not on PATH\n/);
	const admitted = await toolCallThroughHook("subagent_run", verify(`Verify it.\nRisk: item 3\nBaseline: ${repo.baseline}\nCandidate: ${repo.candidate}`), repo.root, 20_000, realPath);
	assert.equal(admitted?.block, undefined, "a complete handoff launches");
	const explore = await toolCallThroughHook("subagent_run", { agent: "gentle-ai-explore", mode: "task", task: "Baseline: 0badc0de1234567" }, repo.root, 0, { PATH: "" });
	assert.equal(explore?.block, undefined, "another agent is never preflighted");
});

// T3 recheck: naming any existing directory outside cwd (a scratch hint like /tmp) must not switch off commit checks.
test("S21: a missing baseline is still blocked when the handoff names an unrelated directory outside cwd", (t) => {
	const repo = repository();
	t.after(() => rmSync(repo.root, { recursive: true, force: true }));
	const missing = preflightVerifierLaunch(verify(`Risk: item 2\nBaseline: deadbeef1234567890abcdef1234567890abcdef\nCandidate: ${repo.candidate}\nCreate the scratch under ${tmpdir()}.`), { cwd: repo.root, env: process.env });
	assert.equal(missing.length, 1, missing.join("\n"));
	assert.ok(missing[0].startsWith("baseline commit deadbeef1234567890abcdef1234567890abcdef does not resolve"), missing[0]);
});
// Native review R3-001: generic "Checks:"/"Commands:" labels, single identifiers and project-local tools were read as
// probe executables and blocked ordinary risked handoffs.
test("S21: only probe labels name executables; single identifiers and project-local tools are admitted", (t) => {
	const repo = repository();
	t.after(() => rmSync(repo.root, { recursive: true, force: true }));
	const without = fakePath("git", "node");
	mkdirSync(join(repo.root, "node_modules", ".bin"), { recursive: true });
	writeFileSync(join(repo.root, "node_modules", ".bin", "tsc"), "");
	chmodSync(join(repo.root, "node_modules", ".bin", "tsc"), 0o755);
	const env = { PATH: without };
	for (const task of [
		"Risk: item 3\nChecks: `parseConfig` rejects empty input",
		"Risk: item 3\nChecks:\n- `parseConfig` rejects empty input\n- `GET /health` answers 200",
		"Risk: item 3\nSpot-checks: `vitest run` on the parser",
		"Risk: item 3\nProbe commands: `tsc --noEmit`",
	]) assert.deepEqual(preflightVerifierLaunch(verify(task), { cwd: repo.root, env }), [], task);
	assert.deepEqual(preflightVerifierLaunch(verify("Risk: item 3\nProbe commands: `vitest run`"), { cwd: repo.root, env }),
		["probe executable `vitest` (from `vitest run`) is not on PATH or in the repository"], "a probe label still checks a missing tool");
});

// Native review R3-002 (1): "Candidate tree: <tree id>" names a tree, not a commit, so it is never checked as one.
test("S21: a labelled candidate tree id is not checked as a commit", (t) => {
	const repo = repository();
	t.after(() => rmSync(repo.root, { recursive: true, force: true }));
	const tree = execFileSync("git", ["rev-parse", `${repo.candidate}^{tree}`], { cwd: repo.root, env: gitEnv, encoding: "utf8" }).trim();
	assert.deepEqual(preflightVerifierLaunch(verify(`Risk: item 2\nBaseline: ${repo.baseline}\nCandidate tree: ${tree}`), { cwd: repo.root, env: process.env }), []);
});
