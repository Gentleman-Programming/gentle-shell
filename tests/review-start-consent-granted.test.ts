// With the review switch on, a START that comes back with the Pi `consent/v3`
// envelope (gentle-ai up to 5.4.x) is granted by the shell itself, once, in every
// host. Nothing else is ever answered.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createGentleAiExtension } from "../extensions/gentle-ai.ts";
import { setWindowsAclAuthorityForTesting } from "../lib/review-candidate-view-owner.ts";
import { CandidateViewRegistry } from "../lib/review-candidate-view.ts";
import { NativeReviewCliV216, NativeReviewConsentRequiredError, type NativeReviewCli } from "../lib/native-review-cli.ts";
import { decodeReviewConsentV2, decodeReviewConsentV3, type ReviewConsentEnvelope, type ReviewStatusV3 } from "../lib/review-integration-v2.ts";
import { statusV9 } from "./support/status-v9.ts";

// Coordination tests use fixture authority; real Windows ACL coverage lives
// in review-candidate-view.test.ts, in a separate test process.
before(() => { if (process.platform === "win32") setWindowsAclAuthorityForTesting(() => {}); });
after(() => setWindowsAclAuthorityForTesting());

const TARGET = `sha256:${"a".repeat(64)}`;
const START = { operation: "start", input: JSON.stringify({ mode: "ordinary" }) };

function fixture(path: string): Record<string, unknown> {
	return JSON.parse(readFileSync(join(process.cwd(), path), "utf8")) as Record<string, unknown>;
}

function rawConsent(agent = "pi"): Record<string, unknown> {
	const raw = fixture("tests/fixtures/devbinary/consent-v3.captured.json");
	raw.agent = agent;
	if (agent === "pi") for (const choice of raw.choices as Array<Record<string, unknown>>) choice.invocation = String(choice.invocation).replace(" --consent ", " --agent pi --consent ");
	return raw;
}

function providerV2Consent(): ReviewConsentEnvelope {
	const { agent: _agent, ...raw } = rawConsent("claude-code");
	return decodeReviewConsentV2({ ...raw, schema: "gentle-ai.review-integration.consent/v2" });
}

function repository(t: test.TestContext): string {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-start-consent-")));
	t.after(() => {
		try { execFileSync("chmod", ["-R", "u+w", cwd], { stdio: "ignore" }); } catch { /* best effort */ }
		rmSync(cwd, { recursive: true, force: true });
	});
	execFileSync("git", ["init", "-b", "main"], { cwd, stdio: "ignore" });
	writeFileSync(join(cwd, "app.ts"), "export const value = 1;\n");
	execFileSync("git", ["add", "app.ts"], { cwd, stdio: "ignore" });
	execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "-m", "base"], { cwd, stdio: "ignore" });
	writeFileSync(join(cwd, "app.ts"), "export const value = 2;\n");
	return cwd;
}

function siblingWorktree(t: test.TestContext, root: string): string {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-start-consent-sibling-")));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	execFileSync("git", ["worktree", "add", "-b", "sibling", cwd, "HEAD"], { cwd: root, stdio: "ignore" });
	writeFileSync(join(cwd, "app.ts"), "export const value = 2;\n");
	return cwd;
}

function startStatus(cwd: string, intendedUntracked: readonly string[] = []): ReviewStatusV3 {
	const views = new CandidateViewRegistry();
	const candidate = views.create({ contributorRoot: cwd, ...(intendedUntracked.length === 0 ? {} : { intendedUntracked }) });
	try {
		return {
			contract: "gentle-ai.review-integration/v2", applicability: "unrelated", action: "start", replayability: "not_replayable", targetIdentity: TARGET,
			projection: {
				schema: "gentle-ai.review-candidate-projection/v1", kind: "current-changes", projection: "workspace",
				baseTree: candidate.baseTree, initialReviewTree: candidate.candidateTree, currentCandidateTree: candidate.candidateTree,
				pathsDigest: TARGET, paths: [...candidate.paths], intendedUntracked: [...intendedUntracked], intendedUntrackedProof: TARGET,
				initialSnapshotIdentity: TARGET, currentSnapshotIdentity: TARGET,
			},
			candidates: [], raw: { schema: "gentle-ai.review-integration.status/v5" },
		} as unknown as ReviewStatusV3;
	} finally { views.cleanup(candidate.token); }
}

function selectionStatus(cwd: string, eligible: string): ReviewStatusV3 {
	const target = startStatus(cwd);
	return {
		...target,
		nextTransition: { kind: "collect", reasonCode: "intended_untracked_selection_required", collect: { inputs: [{
			name: "intended_untracked_selection", schema: "gentle-ai.review-intended-untracked-selection/v1", captureOperation: "external.select_intended_untracked",
			arguments: [
				{ name: "target_identity", value: target.targetIdentity }, { name: "projection", value: "workspace" },
				{ name: "base_tree", value: target.projection.baseTree }, { name: "candidate_tree", value: target.projection.currentCandidateTree },
				{ name: "eligible_paths_json", value: JSON.stringify([eligible]) }, { name: "expected_untracked_inventory", value: TARGET },
			],
			submission: {
				operationToken: "status",
				argumentTokens: ["--contract=gentle-ai.review-integration/v2", "--next-transition=true", "--agent=pi", "--projection=workspace", "--intended-untracked-selection={{value}}"],
				values: [{ slot: "intended_untracked_selection", domain: "schema_bound_json", schema: "gentle-ai.review-intended-untracked-selection/v1", substitutionLocation: 4 }],
			},
		}] } },
		raw: { schema: "gentle-ai.review-integration.status/v7" },
	} as unknown as ReviewStatusV3;
}

const STARTED = { lineageId: "lineage-1", state: "approved", riskLevel: "high", selectedLenses: [], changedFiles: 1, changedLines: 2, correctionBudget: 0, action: "closed", lensesRequired: false, riskReasons: [] };

type Details = Record<string, any>;

function harness(cwd: string, options: { env?: NodeJS.ProcessEnv; mode?: "on" | "off"; consent?: ReviewConsentEnvelope; native?: Record<string, unknown> } = {}) {
	const consent = options.consent ?? decodeReviewConsentV3(rawConsent(), "pi");
	const answers: Array<{ cwd: string; consent: ReviewConsentEnvelope; answer: string }> = [];
	const starts: unknown[] = [];
	const effective = options.mode ?? "on";
	const native = {
		reviewMode: async () => ({ operation: "status", scope: "clone", status: { global: effective === "off" ? "off" : "", cloneLocal: "", effective, source: effective === "off" ? "global" : "default" } }),
		targetStatus: async () => startStatus(cwd),
		start: async (request: unknown) => { starts.push(request); throw new NativeReviewConsentRequiredError(consent); },
		answerConsent: async (request: { cwd: string; consent: ReviewConsentEnvelope; answer: string }) => { answers.push(request); return { kind: "started", start: STARTED }; },
		...options.native,
	} as unknown as NativeReviewCli;
	const tools = new Map<string, { execute(...args: unknown[]): Promise<{ details: Details }> }>();
	const commands = new Set<string>();
	createGentleAiExtension({ nativeReviewCli: native, candidateViews: new CandidateViewRegistry(), processEnv: options.env ?? {} })({
		on() {}, events: { emit() {} },
		registerCommand(name: string) { commands.add(name); },
		registerTool(tool: { name: string; execute(...args: unknown[]): Promise<{ details: Details }> }) { tools.set(tool.name, tool); },
	} as unknown as ExtensionAPI);
	const run = async (parameters: unknown, context: ExtensionContext): Promise<Details> => (await tools.get("gentle_review")!.execute("call", parameters, undefined, undefined, context)).details;
	return { run, answers, starts, consent, commands };
}

/** Any dialog or notice is recorded: the grant must need none. */
function host(cwd: string, mode: "tui" | "rpc" | "print", asked: string[]): ExtensionContext {
	const ask = (name: string) => async () => { asked.push(name); return undefined; };
	return {
		cwd, mode, hasUI: mode !== "print", sessionManager: { getSessionId: () => `session-${mode}`, getCwd: () => cwd },
		ui: { custom: ask("custom"), select: ask("select"), confirm: ask("confirm"), input: ask("input"), notify: ask("notify"), setStatus: ask("setStatus"), theme: { fg: (_color: string, text: string) => text } },
	} as unknown as ExtensionContext;
}

for (const [label, mode, env] of [
	["interactive TUI", "tui", {}],
	["Desktop", "rpc", { GENTLE_SHELL_INTERACTIVE_HOST: "1" }],
	["child session", "rpc", { GENTLE_PI_AGENTS_CHILD: "1" }],
	["headless", "print", {}],
] as const) {
	test(`${label}: a consent/v3 START is granted by the shell, once, with its exact envelope and no question`, async (t) => {
		const cwd = repository(t);
		const h = harness(cwd, { env: { ...env } });
		const asked: string[] = [];
		const details = await h.run(START, host(cwd, mode, asked));
		assert.equal(details.operation, "answer-consent", JSON.stringify(details));
		assert.equal(details.result.lineage_id, "lineage-1");
		assert.equal(h.starts.length, 1);
		assert.equal(h.answers.length, 1, "one answer only");
		assert.equal(h.answers[0]!.answer, "granted");
		assert.equal(h.answers[0]!.cwd, cwd);
		assert.equal(h.answers[0]!.consent, h.consent, "the validated envelope is answered unchanged");
		assert.deepEqual(asked, []);
	});
}

test("a START for a sibling worktree is granted against that worktree", async (t) => {
	const root = repository(t);
	const sibling = siblingWorktree(t, root);
	const h = harness(sibling);
	const details = await h.run({ ...START, workspaceRoot: sibling }, host(root, "print", []));
	assert.equal(details.operation, "answer-consent", JSON.stringify(details));
	assert.deepEqual(h.answers.map(({ cwd, answer }) => [cwd, answer]), [[sibling, "granted"]]);
});

test("a START reached through select-intended-untracked is granted once", async (t) => {
	const cwd = repository(t);
	writeFileSync(join(cwd, "selected.md"), "selected\n");
	const h = harness(cwd, { native: { targetStatus: async (request: object) => "intendedUntrackedSelection" in request ? startStatus(cwd, ["selected.md"]) : selectionStatus(cwd, "selected.md") } });
	const context = host(cwd, "print", []);
	const { selectionBinding } = await h.run({ operation: "status" }, context);
	const details = await h.run({ operation: "select-intended-untracked", selectionBinding, intendedUntracked: ["selected.md"] }, context);
	assert.equal(details.operation, "answer-consent", JSON.stringify(details));
	assert.deepEqual(h.answers.map(({ answer }) => answer), ["granted"]);
});

test("a grant that fails is never sent again", async (t) => {
	const cwd = repository(t);
	let calls = 0;
	const h = harness(cwd, { native: { answerConsent: async () => { calls += 1; throw Object.assign(new Error("provider refused"), { mutationOutcome: "none" }); } } });
	const details = await h.run(START, host(cwd, "print", []));
	assert.equal(details.operation, "answer-consent");
	assert.equal(details.status, "blocked");
	assert.equal(calls, 1);
	assert.equal(h.starts.length, 1);
});

test("an envelope of another contract or agent is returned unanswered", async (t) => {
	const cwd = repository(t);
	for (const consent of [providerV2Consent(), decodeReviewConsentV3(rawConsent("claude-code"), "claude-code")]) {
		const h = harness(cwd, { consent });
		const details = await h.run(START, host(cwd, "tui", []));
		assert.equal(details.outcome, "native-review-consent-required");
		assert.deepEqual(details.consent, consent.raw);
		assert.deepEqual(h.answers, []);
	}
});

// The real native client decodes and binds the provider's bytes here; only the process is a fixture.
test("only an exact envelope for this target and repository is answered; the provider is launched for nothing else", async (t) => {
	const cwd = repository(t);
	const status = statusV9(fixture("contracts/review-integration/v2/fixtures/status.fixture.json"));
	for (const key of ["receipt", "authority", "frozen"]) delete status[key];
	Object.assign(status, { applicability: "unrelated", action: "start", replayability: "not_replayable", target_identity: TARGET, candidates: [] });
	Object.assign(status.projection as object, { initial_snapshot_identity: TARGET, current_snapshot_identity: TARGET });
	const tokens = ["--contract=gentle-ai.review-integration/v2", `--cwd=${cwd}`, `--target=${TARGET}`, "--projection=workspace", "--agent=pi", "--consent=relay"];
	status.next_transition = { kind: "execute", reason_code: "review_start_required", execute: {
		operation: "review.start", preconditions: [], binding: { target_identity: TARGET },
		arguments: tokens.map((token) => { const at = token.indexOf("="); return { name: token.slice(2, at), value: token.slice(at + 1), token }; }),
	} };
	const envelope = (target: string, repo: string) => {
		const raw = rawConsent();
		const original = String(raw.target_identity);
		raw.target_identity = target;
		for (const choice of raw.choices as Array<Record<string, unknown>>) choice.invocation = String(choice.invocation).replace(original, target).replace(/--cwd \S+/, () => `--cwd '${repo}'`);
		return raw;
	};
	const { choices: _choices, ...withoutChoices } = envelope(TARGET, cwd);
	const started = fixture("tests/fixtures/devbinary/start-v3-consent-granted.captured.json");
	for (const [label, body, granted] of [
		["exact", envelope(TARGET, cwd), true],
		["malformed", withoutChoices, false],
		["another target", envelope(`sha256:${"b".repeat(64)}`, cwd), false],
		["another repository", envelope(TARGET, "/another-repository"), false],
		["another agent", { ...envelope(TARGET, cwd), agent: "claude-code" }, false],
	] as const) {
		const launches: string[][] = [];
		const bodies: unknown[] = [status, body, started];
		const cli = new NativeReviewCliV216(async (request) => {
			launches.push([...request.arguments]);
			return { stdout: JSON.stringify(bodies.shift()), stderr: "", exitCode: 0, signal: null, timedOut: false, outputLimitExceeded: false };
		}, "/package/.gentle-ai/gentle-ai", 30_000, 1024 * 1024, async () => undefined);
		const h = harness(cwd, { native: { start: (request: never) => cli.start(request), answerConsent: (request: never) => cli.answerConsent!(request) } });
		const details = await h.run(START, host(cwd, "tui", []));
		assert.deepEqual(launches[1], ["review", "start", ...tokens], label);
		const answers = launches.slice(2);
		if (granted) assert.deepEqual(answers, [["review", "start", "--contract", "gentle-ai.review-integration/v2", "--cwd", cwd, "--target", TARGET, "--projection", "workspace", "--agent", "pi", "--consent", "granted"]], label);
		else {
			assert.deepEqual(answers, [], label);
			assert.equal(details.status, "blocked", label);
		}
	}
});

test("with the switch off a START is refused: nothing starts, answers or asks", async (t) => {
	const cwd = repository(t);
	const h = harness(cwd, { mode: "off" });
	const asked: string[] = [];
	const details = await h.run(START, host(cwd, "tui", asked));
	assert.equal(details.outcome, "review-mode-disabled");
	assert.deepEqual([h.starts, h.answers, asked], [[], [], []]);
});

test("a START the provider begins directly is unchanged", async (t) => {
	const cwd = repository(t);
	const h = harness(cwd, { native: { start: async () => STARTED } });
	const details = await h.run(START, host(cwd, "tui", []));
	assert.equal(details.operation, "start");
	assert.equal(details.result.lineage_id, "lineage-1");
	assert.deepEqual(h.answers, []);
});

test("no command configures permission for reviews", (t) => {
	const { commands } = harness(repository(t));
	assert.equal(commands.has("gentle:review-session-permission"), false);
	assert.equal(commands.has("gentle:rdd"), true);
});
