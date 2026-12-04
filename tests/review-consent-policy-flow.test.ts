import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { setWindowsAclAuthorityForTesting } from "../lib/review-candidate-view-owner.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createGentleAiExtension } from "../extensions/gentle-ai.ts";
import { CandidateViewRegistry } from "../lib/review-candidate-view.ts";
import { NativeReviewConsentRequiredError, type NativeReviewCli } from "../lib/native-review-cli.ts";
import { decodeReviewConsentV3, type ReviewConsentEnvelope, type ReviewStatusV3 } from "../lib/review-integration-v2.ts";
import { captureReviewSessionIdentity, hasReviewSessionPermission } from "../lib/review-session-standing-permission.ts";
import {
	REVIEW_CONSENT_POLICY_FILE,
	REVIEW_CONSENT_POLICY_SCHEMA,
	resolveReviewConsentPolicy,
	reviewConsentActionForRisk,
	writeReviewConsentPolicy,
} from "../lib/review-consent-policy.ts";

// odd/tasks/3314-review-consent-policy.md T2 (S6, S8, S9, S11): the review
// consent policy only decides *who answers* the existing consent question. It
// replays the same provider envelope and digest through the normal
// answer-consent path, never creates a session grant, and never authorizes
// delivery. These tests drive the real `gentle_review` tool so every guard is
// observed from the outside.

// Coordination tests use fixture authority; real Windows ACL coverage lives
// in review-candidate-view.test.ts, in a separate test process.
let fixtureAclChecks = 0;
before(() => {
	if (process.platform === "win32") {
		setWindowsAclAuthorityForTesting(() => { fixtureAclChecks++; });
	}
});
after(() => setWindowsAclAuthorityForTesting());

const CONSENT_FIXTURE_PATH = join(process.cwd(), "tests", "fixtures", "devbinary", "consent-v3.captured.json");

/** The captured Pi v3 envelope, optionally at another (decodable) risk level. */
function rawConsent(riskLevel: "medium" | "high" = "high"): Record<string, unknown> {
	const raw = JSON.parse(readFileSync(CONSENT_FIXTURE_PATH, "utf8")) as Record<string, unknown>;
	raw.agent = "pi";
	raw.risk_level = riskLevel;
	return raw;
}

function consentAtRisk(riskLevel: "medium" | "high" = "high"): ReviewConsentEnvelope {
	const decoded = decodeReviewConsentV3(rawConsent(riskLevel), "pi");
	return {
		...decoded,
		choices: [
			{ ...decoded.choices[0], invocation: decoded.choices[0].invocation.replace(" --consent ", " --agent pi --consent ") },
			{ ...decoded.choices[1], invocation: decoded.choices[1].invocation.replace(" --consent ", " --agent pi --consent ") },
		] as const,
	};
}

function consentCustom(select: (title: string, options: string[]) => Promise<string | undefined>) {
	return async (factory: (...args: unknown[]) => unknown) => {
		let result: unknown;
		const component = factory(
			{ terminal: { rows: 24 }, requestRender() {} },
			{ fg: (_color: string, text: string) => text, bold: (text: string) => text },
			undefined,
			(value: unknown) => { result = value; },
		) as { getActionOptions(): readonly string[]; render(width: number): string[]; handleInput?(data: string): void };
		component.render(80);
		const options = [...component.getActionOptions()];
		const selected = await select("", options);
		const index = options.indexOf(selected ?? "");
		if (index === -1) component.handleInput?.("\u001b");
		else {
			for (let current = 0; current < index; current += 1) {
				component.handleInput?.("\u001b[B");
				component.render(80);
			}
			component.handleInput?.("\r");
		}
		return result;
	};
}

interface RegisteredTool {
	execute(id: string, parameters: unknown, signal: undefined, onUpdate: undefined, context: ExtensionContext): Promise<{ content: Array<{ type: string; text: string }>; details: Record<string, unknown> }>;
}

interface RegisteredCommand {
	handler(args: string, context: ExtensionContext): Promise<void>;
}

interface RegisteredEvent {
	(event: unknown, context: ExtensionContext): Promise<unknown> | unknown;
}

function reviewRepository(t: test.TestContext): string {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-policy-consent-")));
	t.after(() => {
		try { execFileSync("chmod", ["-R", "u+w", cwd], { stdio: "ignore" }); } catch { /* best effort */ }
		rmSync(cwd, { recursive: true, force: true });
	});
	execFileSync("git", ["init", "-b", "main"], { cwd, stdio: "ignore" });
	writeFileSync(join(cwd, "app.ts"), "export const value = 1;\n");
	execFileSync("git", ["add", "app.ts"], { cwd, stdio: "ignore" });
	execFileSync("git", ["-c", "user.name=Policy Test", "-c", "user.email=policy@example.invalid", "commit", "-m", "base"], { cwd, stdio: "ignore" });
	writeFileSync(join(cwd, "app.ts"), "export const value = 2;\n");
	return cwd;
}

/** A fresh, empty Gentle AI config home so the host user's real policy never leaks in. */
function isolatedConfigHome(t: test.TestContext): string {
	const previous = process.env.GENTLE_PI_CONFIG_HOME;
	const home = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-policy-home-")));
	process.env.GENTLE_PI_CONFIG_HOME = home;
	t.after(() => {
		if (previous === undefined) delete process.env.GENTLE_PI_CONFIG_HOME;
		else process.env.GENTLE_PI_CONFIG_HOME = previous;
		rmSync(home, { recursive: true, force: true });
	});
	return home;
}

function globalPolicyPath(home: string): string {
	return join(home, REVIEW_CONSENT_POLICY_FILE);
}

function startStatus(cwd: string): ReviewStatusV3 {
	const views = new CandidateViewRegistry();
	const checksBefore = fixtureAclChecks;
	const candidate = views.create({ contributorRoot: cwd });
	if (process.platform === "win32") assert.ok(fixtureAclChecks > checksBefore, "coordination candidates must use the fixture ACL authority");
	try {
		return {
			contract: "gentle-ai.review-integration/v2",
			applicability: "unrelated",
			action: "start",
			replayability: "not_replayable",
			targetIdentity: `sha256:${"a".repeat(64)}`,
			projection: {
				schema: "gentle-ai.review-candidate-projection/v1",
				kind: "current-changes",
				projection: "workspace",
				baseTree: candidate.baseTree,
				initialReviewTree: candidate.candidateTree,
				currentCandidateTree: candidate.candidateTree,
				pathsDigest: `sha256:${"a".repeat(64)}`,
				paths: [...candidate.paths],
				intendedUntracked: [],
				intendedUntrackedProof: `sha256:${"a".repeat(64)}`,
				initialSnapshotIdentity: `sha256:${"a".repeat(64)}`,
				currentSnapshotIdentity: `sha256:${"a".repeat(64)}`,
			},
			candidates: [],
			raw: { schema: "gentle-ai.review-integration.status/v5" },
		} as unknown as ReviewStatusV3;
	} finally {
		views.cleanup(candidate.token);
	}
}

function controllerHarness(cwd: string, options: { consent?: ReviewConsentEnvelope; processEnv?: NodeJS.ProcessEnv } = {}) {
	const tools = new Map<string, RegisteredTool>();
	const commands = new Map<string, RegisteredCommand>();
	const events = new Map<string, RegisteredEvent>();
	const answers: string[] = [];
	const answerRequests: Array<{ cwd: string; consent: { raw: unknown }; answer: "granted" | "declined" }> = [];
	const permissionConsent = options.consent ?? consentAtRisk("high");
	const native = {
		reviewMode: async () => ({ operation: "status", scope: "clone", status: { global: "", cloneLocal: "", effective: "on", source: "default" } }),
		targetStatus: async () => startStatus(cwd),
		start: async () => { throw new NativeReviewConsentRequiredError(permissionConsent); },
		answerConsent: async (request: { cwd: string; consent: { raw: unknown }; answer: "granted" | "declined" }) => {
			answers.push(request.answer);
			answerRequests.push(request);
			if (request.answer === "declined") return {
				kind: "declined",
				targetIdentity: permissionConsent.targetIdentity,
				projection: permissionConsent.projection,
				riskLevel: permissionConsent.riskLevel,
				changedFiles: permissionConsent.changedFiles,
				changedLines: permissionConsent.changedLines,
				consent: "declined_this_candidate",
				raw: { operation: "review/start", action: "declined", consent: "declined_this_candidate" },
			};
			return { kind: "started", start: { lineageId: `lineage-${answers.length}`, state: "approved", riskLevel: "high", selectedLenses: [], changedFiles: 1, changedLines: 2, correctionBudget: 0, action: "closed", lensesRequired: false, riskReasons: [] } };
		},
	} as unknown as NativeReviewCli;
	createGentleAiExtension({ nativeReviewCli: native, candidateViews: new CandidateViewRegistry(), processEnv: options.processEnv ?? {} })({
		on(name: string, handler: RegisteredEvent) { events.set(name, handler); },
		registerCommand(name: string, definition: RegisteredCommand) { commands.set(name, definition); },
		registerTool(definition: RegisteredTool & { name: string }) { tools.set(definition.name, definition); },
		events: { emit() {} },
	} as unknown as ExtensionAPI);
	const controller = tools.get("gentle_review");
	assert.ok(controller);
	return { controller: controller!, answers, answerRequests, consent: permissionConsent, commands, events };
}

function interactiveContext(cwd: string, manager: object, select: (title: string, options: string[]) => Promise<string | undefined>, sessionId = "session-a"): ExtensionContext {
	return {
		cwd,
		mode: "tui",
		hasUI: true,
		sessionManager: Object.assign(manager, { getSessionId: () => sessionId }),
		ui: { custom: consentCustom(select), notify() {}, setStatus() {}, theme: { fg: (_color: string, text: string) => text } },
	} as unknown as ExtensionContext;
}

interface UiTrace {
	ctx: ExtensionContext;
	/** Every consent prompt the host opened, as the displayed option labels. */
	prompts: Array<readonly string[]>;
	notices: string[];
}

function tracedContext(
	cwd: string,
	answer: (promptIndex: number, options: readonly string[]) => string | undefined,
	options: { manager?: object; sessionId?: string } = {},
): UiTrace {
	const prompts: Array<readonly string[]> = [];
	const notices: string[] = [];
	const ctx = interactiveContext(cwd, options.manager ?? {}, async (_title, uiOptions) => {
		prompts.push([...uiOptions]);
		return answer(prompts.length - 1, uiOptions);
	}, options.sessionId ?? "session-a");
	ctx.ui.notify = (text: string) => { notices.push(text); };
	return { ctx, prompts, notices };
}

function neverPrompt(cwd: string, options: { manager?: object; sessionId?: string } = {}): UiTrace {
	return tracedContext(cwd, () => { throw new Error("an answered policy must not open the consent UI"); }, options);
}

const START = { operation: "start", input: JSON.stringify({ mode: "ordinary" }) };

function policyFields(details: Record<string, unknown>): Record<string, unknown> | undefined {
	return details.review_consent_policy as Record<string, unknown> | undefined;
}

function assertPolicyFields(details: Record<string, unknown>, expected: { action: string; preset: string; source: string; riskLevel: string }): void {
	const policy = policyFields(details);
	assert.ok(policy, "details.review_consent_policy records the policy decision");
	assert.deepEqual(Object.keys(policy!).sort(), ["action", "preset", "risk_level", "source"]);
	assert.deepEqual(policy, { action: expected.action, preset: expected.preset, source: expected.source, risk_level: expected.riskLevel });
}

function assertSameEnvelope(runtime: ReturnType<typeof controllerHarness>, riskLevel: "medium" | "high" = "high"): void {
	assert.deepEqual(runtime.answerRequests[0]?.consent.raw, rawConsent(riskLevel), "the exact provider envelope is answered unchanged, without host annotation");
	assert.deepEqual(runtime.consent.raw, rawConsent(riskLevel), "the pending envelope is never mutated by the policy");
}

function touchCandidate(cwd: string, value: number): void {
	writeFileSync(join(cwd, "app.ts"), `export const value = ${value};\n`);
}

test("S4/S11: with no configured policy the flow prompts once and records no policy decision", async (t) => {
	const home = isolatedConfigHome(t);
	assert.equal(existsSync(globalPolicyPath(home)), false, "the isolated config home starts without a review consent policy");
	const cwd = reviewRepository(t);
	const runtime = controllerHarness(cwd);
	const ui = tracedContext(cwd, (_prompt, options) => options[0]);

	const result = await runtime.controller.execute("default-config", START, undefined, undefined, ui.ctx);
	const details = result.details;

	assert.equal(ui.prompts.length, 1, "the default policy still asks the human exactly once");
	assert.equal(ui.prompts[0]!.length, 3, "the unchanged host UI exposes its two provider choices plus one host action");
	assert.deepEqual(runtime.answers, ["granted"]);
	assertSameEnvelope(runtime);
	assert.equal(details.operation, "answer-consent");
	assert.equal(Object.hasOwn(details, "review_consent_policy"), false, "an ask decision records no policy field");
	assert.deepEqual(ui.notices, [], "an ask decision adds no policy notice");
	assert.equal(result.content[0]?.text, JSON.stringify(details));
});

test("S2/S3/S6: unattended approves a high-risk envelope without prompting, through the same digest", async (t) => {
	const home = isolatedConfigHome(t);
	const cwd = reviewRepository(t);
	writeReviewConsentPolicy("global", cwd, "unattended");
	assert.equal(existsSync(globalPolicyPath(home)), true);
	const runtime = controllerHarness(cwd, { consent: consentAtRisk("high") });
	const ui = neverPrompt(cwd);

	const details = (await runtime.controller.execute("unattended-high", START, undefined, undefined, ui.ctx)).details;

	assert.equal(ui.prompts.length, 0, "an explicit unattended policy never opens the consent UI");
	assert.deepEqual(runtime.answers, ["granted"], "the automatic answer replays the normal answer path");
	assertSameEnvelope(runtime, "high");
	assert.equal(details.operation, "answer-consent");
	assertPolicyFields(details, { action: "approve", preset: "unattended", source: "global", riskLevel: "high" });
	assert.match(ui.notices.join("\n"), /approved for this candidate by policy \(unattended, global\)/);
});

test("S3/#3624: risk-based approves medium and still asks for high", async (t) => {
	const home = isolatedConfigHome(t);
	assert.equal(existsSync(globalPolicyPath(home)), false);
	const mediumRepo = reviewRepository(t);
	const highRepo = reviewRepository(t);
	writeReviewConsentPolicy("global", mediumRepo, "risk-based");

	const mediumRuntime = controllerHarness(mediumRepo, { consent: consentAtRisk("medium") });
	const mediumUi = neverPrompt(mediumRepo);
	const medium = (await mediumRuntime.controller.execute("risk-based-medium", START, undefined, undefined, mediumUi.ctx)).details;
	assert.equal(mediumUi.prompts.length, 0, "a medium-risk envelope is approved by the risk-based preset");
	assert.deepEqual(mediumRuntime.answers, ["granted"]);
	assertSameEnvelope(mediumRuntime, "medium");
	assertPolicyFields(medium, { action: "approve", preset: "risk-based", source: "global", riskLevel: "medium" });

	const highRuntime = controllerHarness(highRepo, { consent: consentAtRisk("high") });
	const highUi = tracedContext(highRepo, (_prompt, options) => options[0]);
	const high = (await highRuntime.controller.execute("risk-based-high", START, undefined, undefined, highUi.ctx)).details;
	assert.equal(highUi.prompts.length, 1, "a high-risk envelope still asks under the risk-based preset");
	assert.deepEqual(highRuntime.answers, ["granted"]);
	assertSameEnvelope(highRuntime, "high");
	assert.equal(Object.hasOwn(high, "review_consent_policy"), false, "an ask decision records no policy field");
});

test("S2/S6: a custom policy file that declines answers the same envelope without a prompt", async (t) => {
	const home = isolatedConfigHome(t);
	const cwd = reviewRepository(t);
	writeFileSync(
		globalPolicyPath(home),
		`${JSON.stringify({ schema: REVIEW_CONSENT_POLICY_SCHEMA, preset: "custom", levels: { medium: "decline", high: "decline" } })}\n`,
	);
	const runtime = controllerHarness(cwd, { consent: consentAtRisk("high") });
	const ui = neverPrompt(cwd);

	const details = (await runtime.controller.execute("custom-decline", START, undefined, undefined, ui.ctx)).details;

	assert.equal(ui.prompts.length, 0, "a declining policy never opens the consent UI");
	assert.deepEqual(runtime.answers, ["declined"]);
	assert.equal(runtime.answerRequests[0]?.answer, "declined");
	assertSameEnvelope(runtime, "high");
	assert.equal(details.outcome, "consent-declined-this-candidate");
	assert.equal(details.status, "skipped");
	assertPolicyFields(details, { action: "decline", preset: "custom", source: "global", riskLevel: "high" });
	assert.match(ui.notices.join("\n"), /declined for this candidate by policy \(custom, global\)/);
});

test("S5/S8/S11: a clone policy never crosses repositories and beats the global policy", async (t) => {
	const home = isolatedConfigHome(t);
	assert.equal(existsSync(globalPolicyPath(home)), false);
	const repoA = reviewRepository(t);
	const repoB = reviewRepository(t);
	writeReviewConsentPolicy("clone", repoA, "unattended");
	writeReviewConsentPolicy("global", repoB, "manual");

	const runtimeA = controllerHarness(repoA, { consent: consentAtRisk("high") });
	const uiA = neverPrompt(repoA);
	const a = (await runtimeA.controller.execute("clone-a", START, undefined, undefined, uiA.ctx)).details;
	assert.equal(uiA.prompts.length, 0, "the clone policy of repo A approves in repo A");
	assert.deepEqual(runtimeA.answers, ["granted"]);
	assertPolicyFields(a, { action: "approve", preset: "unattended", source: "clone", riskLevel: "high" });

	const runtimeB = controllerHarness(repoB, { consent: consentAtRisk("high") });
	const uiB = tracedContext(repoB, (_prompt, options) => options[0]);
	const b = (await runtimeB.controller.execute("unrelated-b", START, undefined, undefined, uiB.ctx)).details;
	assert.equal(uiB.prompts.length, 1, "repo A's clone policy never applies in the unrelated repo B");
	assert.deepEqual(runtimeB.answers, ["granted"]);
	assert.equal(Object.hasOwn(b, "review_consent_policy"), false, "B answers through the human under its own global manual policy");

	// A clone setting wins over a more permissive global one, in both directions.
	writeReviewConsentPolicy("global", repoB, "unattended");
	writeReviewConsentPolicy("clone", repoB, "manual");
	touchCandidate(repoB, 3);
	const runtimeBCloneManual = controllerHarness(repoB, { consent: consentAtRisk("high") });
	const uiBCloneManual = tracedContext(repoB, (_prompt, options) => options[0]);
	const bCloneManual = (await runtimeBCloneManual.controller.execute("clone-over-global", START, undefined, undefined, uiBCloneManual.ctx)).details;
	assert.equal(uiBCloneManual.prompts.length, 1, "repo B's clone manual policy overrides the global unattended policy");
	assert.deepEqual(runtimeBCloneManual.answers, ["granted"]);
	assert.equal(Object.hasOwn(bCloneManual, "review_consent_policy"), false);

	const resolutionA = resolveReviewConsentPolicy(repoA);
	assert.deepEqual({ preset: resolutionA.preset, source: resolutionA.source }, { preset: "unattended", source: "clone" });
	const resolutionB = resolveReviewConsentPolicy(repoB);
	assert.deepEqual({ preset: resolutionB.preset, source: resolutionB.source }, { preset: "manual", source: "clone" });
	assert.equal(existsSync(globalPolicyPath(home)), true, "the global store stayed in the isolated config home");
});

test("S6/S9: an automatic approval never creates standing session permission, so manual asks again", async (t) => {
	const home = isolatedConfigHome(t);
	assert.equal(existsSync(globalPolicyPath(home)), false);
	const cwd = reviewRepository(t);
	writeReviewConsentPolicy("global", cwd, "unattended");
	const runtime = controllerHarness(cwd, { consent: consentAtRisk("high") });
	const manager = {};
	const ui = neverPrompt(cwd, { manager });

	const first = (await runtime.controller.execute("auto-approve", START, undefined, undefined, ui.ctx)).details;
	assert.equal(ui.prompts.length, 0);
	assertPolicyFields(first, { action: "approve", preset: "unattended", source: "global", riskLevel: "high" });
	const identity = await captureReviewSessionIdentity(ui.ctx, {});
	assert.ok(identity, "the unmodified interactive context resolves a session identity");
	assert.equal(hasReviewSessionPermission(identity), false, "an automatic policy approval is candidate-only and stores no session grant");

	writeReviewConsentPolicy("global", cwd, "manual");
	touchCandidate(cwd, 3);
	const manualUi = tracedContext(cwd, (_prompt, options) => options[0], { manager });
	const second = (await runtime.controller.execute("manual-again", START, undefined, undefined, manualUi.ctx)).details;
	assert.equal(manualUi.prompts.length, 1, "a later candidate under the manual preset asks again");
	assert.deepEqual(runtime.answers, ["granted", "granted"]);
	assert.equal(Object.hasOwn(second, "review_consent_policy"), false);
});

test("S9/S11: an approved review never authorizes delivery or findings", async (t) => {
	const home = isolatedConfigHome(t);
	const cwd = reviewRepository(t);
	writeReviewConsentPolicy("global", cwd, "unattended");
	const runtime = controllerHarness(cwd, { consent: consentAtRisk("high") });
	const ui = neverPrompt(cwd);

	const result = await runtime.controller.execute("approved-not-delivery", START, undefined, undefined, ui.ctx);
	const details = result.details;

	assertPolicyFields(details, { action: "approve", preset: "unattended", source: "global", riskLevel: "high" });
	const serialized = JSON.stringify(details);
	assert.doesNotMatch(serialized, /delivery_authorized|authorizes_delivery/);
	assert.doesNotMatch(serialized, /"(delivery|push|pull_request|pr)_(authorized|granted|allowed)"/);
	for (const key of Object.keys(details)) {
		assert.doesNotMatch(key, /^(delivery|push|pull_request|pr|findings_(authorized|approved))$/, `details must not carry a ${key} grant`);
	}
	assert.equal(result.content[0]?.text, serialized, "the tool result is the same details surface");
	assert.doesNotMatch(result.content[0]!.text, /delivery_authorized|authorizes_delivery/);
	assert.match(ui.notices.join("\n"), /delivery still needs its own approval/);
});

test("S7: an unknown risk level always asks even under unattended", async (t) => {
	const home = isolatedConfigHome(t);
	const cwd = reviewRepository(t);
	writeReviewConsentPolicy("global", cwd, "unattended");
	// The provider schema only decodes medium|high, so the mutated copy is the
	// only way to drive a non-assessable risk through the real flow.
	const unknownRisk = { ...consentAtRisk("high"), riskLevel: "unassessable" } as unknown as ReviewConsentEnvelope;
	const runtime = controllerHarness(cwd, { consent: unknownRisk });
	const ui = tracedContext(cwd, (_prompt, options) => options[0]);

	const details = (await runtime.controller.execute("unknown-risk", START, undefined, undefined, ui.ctx)).details;

	assert.equal(ui.prompts.length, 1, "an unassessable risk level asks the human");
	assert.deepEqual(runtime.answers, ["granted"]);
	assert.equal(Object.hasOwn(details, "review_consent_policy"), false, "an unknown risk records no policy decision");
	assert.deepEqual(runtime.answerRequests[0]?.consent.raw, rawConsent("high"));

	const resolution = resolveReviewConsentPolicy(cwd);
	assert.deepEqual({ preset: resolution.preset, source: resolution.source }, { preset: "unattended", source: "global" });
	for (const riskLevel of ["unassessable", "unknown", "critical", "", undefined, null]) {
		assert.equal(reviewConsentActionForRisk(resolution, riskLevel), "ask", `unknown risk ${String(riskLevel)} must ask`);
	}
	assert.equal(reviewConsentActionForRisk(resolution, "high"), "approve");
	assert.equal(reviewConsentActionForRisk(resolution, "medium"), "approve");
	assert.equal(existsSync(globalPolicyPath(home)), true);
});

test("S8: headless and child sessions never receive an automatic answer, even under unattended", async (t) => {
	isolatedConfigHome(t);
	const cwd = reviewRepository(t);
	writeReviewConsentPolicy("global", cwd, "unattended");
	const headless = controllerHarness(cwd);
	const ui = neverPrompt(cwd);
	const headlessDetails = (await headless.controller.execute("headless", START, undefined, undefined, { ...ui.ctx, mode: "print", hasUI: false } as ExtensionContext)).details;
	assert.equal(headlessDetails.outcome, "native-review-consent-required");
	assert.deepEqual(headless.answers, []);
	assert.equal(policyFields(headlessDetails), undefined);

	const child = controllerHarness(cwd, { processEnv: { GENTLE_PI_AGENTS_CHILD: "1" } });
	const childDetails = (await child.controller.execute("child", START, undefined, undefined, neverPrompt(cwd).ctx)).details;
	assert.deepEqual(child.answers, []);
	assert.equal(policyFields(childDetails), undefined);
});
