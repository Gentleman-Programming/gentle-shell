import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import test, { after, before } from "node:test";
import { pathToFileURL } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createGentleAiExtension, __testing } from "../extensions/gentle-ai.ts";
import type { NativeReviewCli } from "../lib/native-review-cli.ts";
import { breakReviewContract, REVIEW_CONTRACT_BREAKAGES } from "./support/broken-review-contract.ts";

// gentle-pi#560 / gentle-ai#4056, #4057: since 2026-08-01 Gentle AI stopped
// writing a runtime-specific review execution contract into Pi's generated
// APPEND_SYSTEM composition. This package now injects the entry rule of the
// mirrored provider contract bundle's own `orchestration/pi.md` at session start
// instead, with a pointer to the whole file (gentle-shell#2213).
// These tests exercise the real committed mirror (contracts/review-provider-contract-mirror/)
// rather than a fake one: the mirror IS the package under test.

type BeforeAgentStartResult = undefined;
type BeforeAgentStartHandler = (event: unknown, ctx: ExtensionContext) => Promise<BeforeAgentStartResult>;
type MutableEvent = { agentName?: string; systemPrompt: string; systemPromptOptions: { appendSystemPrompt: string } };

const REPO_ROOT = join(import.meta.dirname, "..");
const MIRROR_LOCK_PATH = join(REPO_ROOT, "contracts", "review-provider-contract-mirror", "provider-contract.lock.json");

let fixtureRoot: string | undefined;
let fixtureCwd: string;
const fixtureEnvironment: NodeJS.ProcessEnv = {};
const previousEnvironment = new Map<string, string | undefined>();
before(() => {
	fixtureRoot = mkdtempSync(join(tmpdir(), "gentle-pi-review-prompt-"));
	fixtureCwd = join(fixtureRoot, "project");
	const home = join(fixtureRoot, "home");
	mkdirSync(fixtureCwd);
	mkdirSync(home);
	Object.assign(fixtureEnvironment, {
		HOME: home, USERPROFILE: home,
		GENTLE_PI_CONFIG_HOME: join(home, "config"),
		GENTLE_PI_AGENT_HOME: join(home, "agents"),
		PI_CODING_AGENT_DIR: join(home, "pi"),
		XDG_CONFIG_HOME: join(home, "xdg"),
	});
	for (const [key, value] of Object.entries(fixtureEnvironment)) {
		previousEnvironment.set(key, process.env[key]);
		process.env[key] = value;
	}
});
after(() => {
	for (const [key, value] of previousEnvironment) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	if (fixtureRoot !== undefined) rmSync(fixtureRoot, { recursive: true, force: true });
});

function mirroredPiOrchestrationText(): string {
	const lock = JSON.parse(readFileSync(MIRROR_LOCK_PATH, "utf8")) as { contract_semver: string };
	return readFileSync(
		join(REPO_ROOT, "contracts", "review-provider-contract-mirror", `v${lock.contract_semver}`, "bundle", "orchestration", "pi.md"),
		"utf8",
	).trim();
}

function harness(nativeReviewCli: NativeReviewCli | null, processEnv?: NodeJS.ProcessEnv, createExtension = createGentleAiExtension): { beforeAgentStart: BeforeAgentStartHandler } {
	const handlers = new Map<string, BeforeAgentStartHandler>();
	const pi = {
		on(name: string, handler: BeforeAgentStartHandler) {
			handlers.set(name, handler);
		},
		events: { emit() {} },
		registerCommand() {},
		registerTool() {},
	} as unknown as ExtensionAPI;
	createExtension({
		nativeReviewCli,
		processEnv: { ...fixtureEnvironment, GENTLE_PI_AGENTS_CHILD: "0", ...processEnv, GENTLE_AI_TELEMETRY: "0" },
		resolveTelemetryTriggerBinary: () => join(fixtureCwd, "never-executed"),
		telemetryTriggerSpawn: () => assert.fail("Review prompt fixtures must not spawn telemetry"),
	})(pi);
	const beforeAgentStart = handlers.get("before_agent_start");
	assert.equal(typeof beforeAgentStart, "function");
	return { beforeAgentStart: beforeAgentStart as BeforeAgentStartHandler };
}

function ctx(overrides: Record<string, unknown> = {}): ExtensionContext {
	return {
		cwd: fixtureCwd,
		hasUI: true,
		ui: { notify() {} },
		sessionManager: { getSessionId: () => "review-contract-prompt-session" },
		...overrides,
	} as unknown as ExtensionContext;
}

function primaryEvent(overrides: Partial<MutableEvent> = {}): MutableEvent {
	return { systemPrompt: "base", systemPromptOptions: { appendSystemPrompt: "" }, ...overrides };
}

test("before_agent_start injects the mirrored review execution contract for the primary session through appendSystemPrompt, never a returned systemPrompt", async () => {
	const { beforeAgentStart } = harness({} as NativeReviewCli);
	const event = primaryEvent();
	const result = await beforeAgentStart(event, ctx());
	assert.equal(result, undefined, "the handler must not return a replacement systemPrompt");
	const appended = event.systemPromptOptions.appendSystemPrompt;
	const contract = mirroredPiOrchestrationText();
	const lensSelection = contract.indexOf("\n## Lens selection\n");
	assert.ok(lensSelection > contract.indexOf("\n## Entry rule\n"));
	const resident = contract.slice(0, lensSelection).trim();
	assert.match(appended, /large tasks get ODD tracking and workers/);
	assert.match(appended, /For behavior changes with applicable runnable deterministic tests and a clear expected outcome, use test-first by default: observe RED, GREEN, then refactor with focused checks/);
	assert.match(appended, /Test presence alone does not establish applicability; no chat or TUI toggle activates it/);
	assert.match(appended, /no meaningful RED, explain why and run proportionate ordinary functional or structural verification/);
	assert.match(appended, /Never invent lifecycle evidence or skip checks/);
	assert.doesNotMatch(appended, /If tests exist, use strict TDD/);
	// S11 T3: deduplicated. The core pointer sentence restated the harness; the
	// mandatory ODD entry is injected once, from the harness steps' header.
	assert.match(appended, /Organic Driven Development \(ODD\) is the predefined workflow of this orchestrator\. Every request enters it/);
	assert.doesNotMatch(appended, /ODD \(Default Workflow, harness section above\)/);
	assert.doesNotMatch(appended, /Prefer SDD\/OpenSpec artifacts/);
	const { contract_semver } = JSON.parse(readFileSync(MIRROR_LOCK_PATH, "utf8")) as { contract_semver: string };
	assert.ok(appended.includes(`## Gentle AI review execution contract (mirrored provider bundle ${contract_semver})`), "the heading names the locked mirror version");
	assert.ok(appended.includes(`${resident}\n\n## Read the full review contract first\n`), "title, preamble and entry rule stay verbatim, followed by the pointer");
	for (const heading of contract.slice(lensSelection).match(/^#{2,3} .+$/gm)!) assert.ok(!appended.includes(heading), `${heading} loads on demand`);
	assert.match(resident, /call `gentle_review` with {"operation":"inspect"}/);
	const packagedPath = /`([^`]+[\\/]orchestration[\\/]pi\.md)`/.exec(appended)?.[1];
	assert.ok(packagedPath !== undefined && isAbsolute(packagedPath), "the pointer names one absolute path");
	const packaged = readFileSync(packagedPath, "utf8");
	assert.equal(packaged.trim(), contract, "the pointer reaches the pinned contract");
	const pointer = appended.slice(appended.indexOf("## Read the full review contract first"));
	for (const moment of ["inspect", "start", "`gentle_review_run`", "status", "capture", "acknowledge", "recover", "abandon", "when resuming a review", "again after a compaction", "start no review and ask the user to reinstall gentle-pi"]) {
		assert.ok(pointer.includes(moment), `the pointer covers: ${moment}`);
	}
	assert.match(packaged, /call `gentle_review` with operation `status`, the exact retained `lineageId`, and `workspaceRoot`/);
	assert.match(packaged, /Use `gentle_review_capture` for one current returned slot or `gentle_review_capture_group` for the complete current reviewer group/);
	assert.ok(appended.includes("With RDD on, a due review runs without asking: never ask the user whether to review a candidate, and never start one they left without review."));
	assert.ok(appended.includes("Provider-supported technical reset, recover and abandon need no prompt. Manual authorizations and exact-token decisions still ask."));
	assert.ok(pointer.includes("## START never asks in Gentle Shell\n\nThis rule holds wherever that contract or its file says the START consent envelope goes to the human"), "the package's own rule follows the mirrored contract and says which one holds");
	assert.match(packaged, /An approved capture awaits acknowledgement; it is not burned\. On `approved`, use bound facade STATUS to obtain or replay the exact provider-issued `acknowledge-approved` continuation, then execute it unchanged\. Only its successful returned envelope burns authority; do not issue STATUS after that burn\./);
	let previousLifecycleIndex = packaged.indexOf("## Atomic lifecycle");
	for (const marker of [
		'call `gentle_review` with {"operation":"inspect"}',
		"2. **Freeze once.**",
		"call `gentle_review` with operation `status`",
		"Use `gentle_review_capture` for one current returned slot",
		"5. **Acknowledge exactly.**",
	]) {
		const markerIndex = packaged.indexOf(marker, previousLifecycleIndex + 1);
		assert.ok(markerIndex > previousLifecycleIndex, `${marker} must follow the previous lifecycle step`);
		previousLifecycleIndex = markerIndex;
	}
	assert.doesNotMatch(appended + packaged, /authority is already burned/);
	assert.doesNotMatch(appended + packaged, /gentle-ai review status\b.*--agent pi/);
});

test("before_agent_start does not inject the review execution contract for a named agent session", async () => {
	const { beforeAgentStart } = harness({} as NativeReviewCli);
	const event = primaryEvent({ agentName: "review-readability" });
	await beforeAgentStart(event, ctx());
	assert.doesNotMatch(event.systemPromptOptions.appendSystemPrompt, /Gentle AI review execution contract/);
});

test("before_agent_start does not inject the review execution contract for gentle-ai-worker", async () => {
	const { beforeAgentStart } = harness({} as NativeReviewCli);
	const event = primaryEvent({ agentName: "gentle-ai-worker" });
	await beforeAgentStart(event, ctx());
	assert.equal(event.systemPromptOptions.appendSystemPrompt, "", "a named agent gets nothing appended");
});

test("before_agent_start does not inject the review execution contract for jd-fix-agent", async () => {
	const { beforeAgentStart } = harness({} as NativeReviewCli);
	const event = primaryEvent({ agentName: "jd-fix-agent" });
	await beforeAgentStart(event, ctx());
	assert.equal(event.systemPromptOptions.appendSystemPrompt, "", "a named agent gets nothing appended");
});

test("before_agent_start does not let legacy prompt text bypass primary ODD and review injection", async () => {
	const { beforeAgentStart } = harness({} as NativeReviewCli);
	const event = primaryEvent({ systemPrompt: "SDD apply executor body" });
	await beforeAgentStart(event, ctx());
	const appended = event.systemPromptOptions.appendSystemPrompt;
	assert.match(appended, /large tasks get ODD tracking and workers/);
	assert.match(appended, /Gentle AI review execution contract/);
	assert.doesNotMatch(appended, /### 3\. SDD \(optional\)/);
});

test("before_agent_start does not inject the review execution contract or gentlePrompt for a child session (GENTLE_PI_AGENTS_CHILD=1)", async () => {
	const { beforeAgentStart } = harness({} as NativeReviewCli, { GENTLE_PI_AGENTS_CHILD: "1" });
	const event = primaryEvent({ systemPromptOptions: { appendSystemPrompt: "Worker-specific instructions" } });
	const result = await beforeAgentStart(event, ctx());
	assert.equal(result, undefined, "the handler must not return a replacement systemPrompt");
	assert.equal(event.systemPromptOptions.appendSystemPrompt, "Worker-specific instructions", "child instructions must remain unchanged, without primary harness or review injection");
});

test("before_agent_start injects nothing when nativeReviewCli is null", async () => {
	const { beforeAgentStart } = harness(null);
	const event = primaryEvent();
	await beforeAgentStart(event, ctx());
	assert.doesNotMatch(event.systemPromptOptions.appendSystemPrompt, /Gentle AI review execution contract/);
});

test("before_agent_start is idempotent: running twice on the same systemPromptOptions never duplicates the harness", async () => {
	const { beforeAgentStart } = harness({} as NativeReviewCli);
	const event = primaryEvent();
	await beforeAgentStart(event, ctx());
	const firstLength = event.systemPromptOptions.appendSystemPrompt.length;
	await beforeAgentStart(event, ctx());
	assert.equal(event.systemPromptOptions.appendSystemPrompt.length, firstLength, "a second run on the same options object must not append again");
	const occurrences = event.systemPromptOptions.appendSystemPrompt.split("Gentle AI review execution contract").length - 1;
	assert.equal(occurrences, 1);
});

// gentle-ai R1/R3: a tampered mirrored orchestration/pi.md must never be spliced into the system prompt.
function tempMirror(text: string, entrySha256: string): string {
	const root = mkdtempSync(join(tmpdir(), "gentle-pi-mirror-"));
	const bundleDir = join(root, "v9.9.9", "bundle", "orchestration");
	mkdirSync(bundleDir, { recursive: true });
	writeFileSync(join(bundleDir, "pi.md"), text, "utf8");
	const lock = JSON.stringify({ contract_semver: "9.9.9", entries: { "orchestration/pi.md": entrySha256 } });
	writeFileSync(join(root, "provider-contract.lock.json"), lock, "utf8");
	return root;
}

/** A new module instance, whose fragment cache no other test has filled. */
const freshExtensionUrl = () => `${pathToFileURL(join(REPO_ROOT, "extensions", "gentle-ai.ts")).href}?fresh=${Math.random()}`;

test("the packaged contract has the layout the prompt accepts, so a mirror update cannot ship another one", () => {
	assert.notEqual(__testing.readMirroredReviewContractFragment(), null);
});

for (const how of REVIEW_CONTRACT_BREAKAGES) {
	test(`before_agent_start keeps the rest of the prompt, warns once and adds no pointer when the contract is ${how}`, async (t) => {
		__testing.clearRddStatusMemoForTesting();
		t.after(() => __testing.clearRddStatusMemoForTesting());
		// Its own session: the RDD line is pinned per session.
		const sessionManager = { getSessionId: () => `broken-contract-${how}` };
		const expected = primaryEvent();
		await harness(rddCli("on")).beforeAgentStart(expected, ctx({ sessionManager }));
		const [withoutContract] = expected.systemPromptOptions.appendSystemPrompt.split("\n\n## Gentle AI review execution contract");
		breakReviewContract(t, how);
		const fresh = (await import(freshExtensionUrl())) as { createGentleAiExtension: typeof createGentleAiExtension };
		const { beforeAgentStart } = harness(rddCli("on"), undefined, fresh.createGentleAiExtension);
		const warnings: string[] = [];
		for (let turn = 0; turn < 2; turn++) {
			const event = primaryEvent();
			await beforeAgentStart(event, ctx({ sessionManager, ui: { notify: (message: string) => { warnings.push(message); } } }));
			assert.equal(event.systemPromptOptions.appendSystemPrompt, withoutContract);
		}
		assert.equal(warnings.length, 1);
		assert.match(warnings[0]!, /no review can start\. Reinstall gentle-pi/);
	});
}

test("rejects a tampered mirror, accepts a matching one, and warns once", async () => {
	const tampered = tempMirror("tampered contract text", "0".repeat(64));
	const verifiedMirror = (text: string) => tempMirror(text, createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex"));
	const matchingText = "# Contract\n\nPreamble.\n\n## Entry rule\n\nWhen to review.";
	const matching = verifiedMirror(`${matchingText}\n\n## Lens selection\n\nDetail.\n`);
	try {
		// Cache-bust: isolate this module's fragment cache from the real-mirror tests above.
		type Testing = {
			readMirroredReviewContractFragment: (mirrorRoot?: string) => string | null;
			loadReviewContractPromptFragment: (ctx: ExtensionContext, mirrorRoot?: string) => string | null;
		};
		const fresh = (await import(freshExtensionUrl())) as { __testing: Testing };
		assert.equal(fresh.__testing.readMirroredReviewContractFragment(tampered), null);
		const fragment = fresh.__testing.readMirroredReviewContractFragment(matching);
		assert.ok(fragment?.includes(`${matchingText}\n\n## Read the full review contract first`));
		assert.doesNotMatch(fragment, /Detail\./);
		let notifyCount = 0;
		const spyCtx = { hasUI: true, ui: { notify: () => { notifyCount += 1; } } } as unknown as ExtensionContext;
		fresh.__testing.loadReviewContractPromptFragment(spyCtx, tampered);
		fresh.__testing.loadReviewContractPromptFragment(spyCtx, tampered);
		assert.equal(notifyCount, 1);
		assert.equal(fresh.__testing.loadReviewContractPromptFragment(spyCtx, matching), fragment, "a repaired package brings the pointer back");
	} finally {
		for (const root of [tampered, matching]) rmSync(root, { recursive: true, force: true });
	}
});

// gentle-shell#1494 F2: when receipt-driven development is off, the review
// execution contract is irrelevant to the session, so it is not loaded. On and
// unknown keep it (unknown fails safe toward the reviewed path).
function rddCli(effective: "on" | "off" | "throws"): NativeReviewCli {
	return {
		reviewMode: async () => {
			if (effective === "throws") throw new Error("native review mode is unavailable");
			return { operation: "status", scope: "clone", status: { global: effective, cloneLocal: "", effective, source: "global" } };
		},
	} as unknown as NativeReviewCli;
}

for (const [effective, injected] of [["off", false], ["on", true], ["throws", true]] as const) {
	test(`before_agent_start ${injected ? "injects" : "skips"} the review execution contract when RDD is ${effective === "throws" ? "unknown" : effective}`, async () => {
		__testing.clearRddStatusMemoForTesting();
		try {
			const { beforeAgentStart } = harness(rddCli(effective));
			const event = primaryEvent();
			await beforeAgentStart(event, ctx());
			const appended = event.systemPromptOptions.appendSystemPrompt;
			assert.match(appended, /# el Gentleman Orchestrator/, "the harness itself is always injected");
			if (injected) assert.match(appended, /Gentle AI review execution contract/);
			else assert.doesNotMatch(appended, /Gentle AI review execution contract/);
		} finally {
			__testing.clearRddStatusMemoForTesting();
		}
	});
}
