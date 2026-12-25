import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { createAgentSession, DefaultResourceLoader, initTheme, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { validateToolArguments } from "@earendil-works/pi-ai";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	Theme,
	ToolCallEventResult,
} from "@earendil-works/pi-coding-agent";
import { __testing, applyModelConfig, applyModelConfigAsync, createGentleAiExtension } from "../extensions/gentle-ai.ts";
import { PROFILES_KIND, PROFILES_VERSION, bootstrapProfilesFile, profileDefinitionDigest, profileExportPath, readProfilesFileResult, readProfileWorkflow, serializeProfileExport, type AgentProfilesFile } from "../lib/agent-profiles.ts";
import { bindSessionProfile, readSessionProfileBinding, resetSessionProfileBindingsForTesting } from "../lib/session-profile-binding.ts";
import { freezeSessionProfileAtOwnStart, freezeSessionProfileAtStartup, resetFrozenInheritedProfilesForTesting } from "../lib/session-profile-freeze.ts";
import { createSessionProfileBind, createSessionProfileClear, createSessionProfileSnapshotBind, createSessionProfileStartupBind, SESSION_PROFILE_CUSTOM_TYPE } from "../lib/session-profile-persistence.ts";
import { createSessionProfileIntegration, runCurrentSessionProfileSelection } from "../lib/session-profile-integration.ts";
import { readSessionProfileAuthority } from "../lib/session-profile-authority.ts";
import type { AgentModelConfig, AgentRoutingEntry, ThinkingLevel } from "../lib/model-routing-authority.ts";
type LiveSession = Pick<ExtensionAPI, "setModel" | "setThinkingLevel" | "getThinkingLevel">;
import { PROFILE_PIN_KIND, PROFILE_PIN_VERSION, setProfilePinWorktreeResolverForTesting, writeProfilePinSync } from "../lib/agent-profile-pin.ts";
import { NATIVE_REVIEW_ERROR_CODE, NativeReviewCliError, type NativeReviewCli } from "../lib/native-review-cli.ts";
import { CandidateViewError, type CandidateViewRegistry } from "../lib/review-candidate-view.ts";
import { installPackageAssets } from "../lib/agent-assets.ts";
import type { ReviewCollectInputV3, ReviewStatusV3 } from "../lib/review-integration-v2.ts";
import { stripAnsi } from "../lib/terminal-theme.ts";
import { cardBody, cardTitle, cardTone } from "./gentle-card-text.ts";
import { readDelegationDetail } from "./support/orchestrator-modules.ts";
import { beginDesktopProfileApply, endDesktopProfileApply } from "../lib/desktop-rpc-profiles.ts";

initTheme("dark");

// Observe the actual UI boundary, not a guessed number of identity-read microtasks.
function confirmationObserver() {
	let count = 0;
	const listeners = new Set<() => void>();
	return {
		observe() { count++; for (const listener of listeners) listener(); },
		waitFor(expected: number): Promise<void> {
			if (count >= expected) return Promise.resolve();
			return new Promise((resolve, reject) => {
				const deadline = setTimeout(() => {
					listeners.delete(check);
					reject(new Error(`Confirmation deadline: expected ${expected}, observed ${count}`));
				}, 1000);
				const check = () => {
					if (count < expected) return;
					clearTimeout(deadline);
					listeners.delete(check);
					resolve();
				};
				listeners.add(check);
			});
		},
	};
}

function writeMarkdown(path: string, content: string): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content);
}

const lifecycleTheme = {
	bold(value: string): string {
		return value;
	},
	fg(color: string, value: string): string {
		return `<${color}>${value}</${color}>`;
	},
};

function renderComponent(component: { render(width: number): string[] }): string {
	return component.render(120).map((line) => line.replace(/[ \t]+$/g, "")).join("\n");
}

function registeredGentleTools(processEnv?: NodeJS.ProcessEnv): Map<string, any> {
	const tools = new Map<string, any>();
	const pi = {
		on() {},
		registerCommand() {},
		registerTool(tool: { name: string }) {
			tools.set(tool.name, tool);
		},
	} as unknown as ExtensionAPI;
	createGentleAiExtension({ nativeReviewCli: null, ...(processEnv === undefined ? {} : { processEnv }) })(pi);
	return tools;
}

function lifecycleContext(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		executionStarted: false,
		isPartial: true,
		isError: false,
		lastComponent: undefined,
		...overrides,
	};
}

// gentle-pi#874: the provider's fresh_target_ready offer. The argument order
// mirrors the live selectorless STATUS a clean, fully committed worktree
// receives: it names the merge-base it wants so a plain START can adopt it.
function offeredCommittedRangeStatus(baseRef: string, baseTree: string, candidateTree: string, paths: readonly string[] = ["app.ts"]): ReviewStatusV3 {
	const targetIdentity = `sha256:${"a".repeat(64)}`;
	return {
		contract: "gentle-ai.review-integration/v2",
		applicability: "unrelated",
		action: "start",
		replayability: "not_replayable",
		targetIdentity,
		projection: {
			schema: "gentle-ai.review-candidate-projection/v1",
			kind: "base-diff",
			projection: "workspace",
			baseTree,
			initialReviewTree: candidateTree,
			currentCandidateTree: candidateTree,
			pathsDigest: `sha256:${"b".repeat(64)}`,
			paths: [...paths],
			intendedUntracked: [],
			intendedUntrackedProof: `sha256:${"c".repeat(64)}`,
			initialSnapshotIdentity: `sha256:${"d".repeat(64)}`,
			currentSnapshotIdentity: `sha256:${"d".repeat(64)}`,
		},
		candidates: [],
		nextTransition: {
			kind: "execute",
			reasonCode: "fresh_target_ready",
			execute: {
				operation: "review.start",
				arguments: [
					{ name: "target", value: targetIdentity, token: `--target=${targetIdentity}` },
					{ name: "target-evidence", value: `v1:base-diff:workspace:${baseTree}:${candidateTree}:sha256:${"e".repeat(64)}`, token: `--target-evidence=v1:base-diff:workspace:${baseTree}:${candidateTree}:sha256:${"e".repeat(64)}` },
					{ name: "projection", value: "workspace", token: "--projection=workspace" },
					{ name: "base-ref", value: baseRef, token: `--base-ref=${baseRef}` },
					{ name: "committed-only", value: "true", token: "--committed-only=true" },
					{ name: "lineage", value: "review-offered", token: "--lineage=review-offered" },
					{ name: "agent", value: "pi", token: "--agent=pi" },
					{ name: "consent", value: "relay", token: "--consent=relay" },
				],
				preconditions: [],
				binding: { targetIdentity },
			},
		},
		raw: { schema: "gentle-ai.review-integration.status/v5" },
	} as unknown as ReviewStatusV3;
}

// The clean, fully committed worktree STATUS with no committed-range offer:
// the current-changes candidate view a plain START builds today.
function cleanWorkspaceStatus(headTree: string, nextTransition?: ReviewStatusV3["nextTransition"]): ReviewStatusV3 {
	const targetIdentity = `sha256:${"a".repeat(64)}`;
	return {
		contract: "gentle-ai.review-integration/v2",
		applicability: "unrelated",
		action: "start",
		replayability: "not_replayable",
		targetIdentity,
		projection: {
			schema: "gentle-ai.review-candidate-projection/v1",
			kind: "current-changes",
			projection: "workspace",
			baseTree: headTree,
			initialReviewTree: headTree,
			currentCandidateTree: headTree,
			pathsDigest: `sha256:${"b".repeat(64)}`,
			paths: [],
			intendedUntracked: [],
			intendedUntrackedProof: `sha256:${"c".repeat(64)}`,
			initialSnapshotIdentity: `sha256:${"d".repeat(64)}`,
			currentSnapshotIdentity: `sha256:${"d".repeat(64)}`,
		},
		candidates: [],
		...(nextTransition === undefined ? {} : { nextTransition }),
		raw: { schema: "gentle-ai.review-integration.status/v5" },
	} as unknown as ReviewStatusV3;
}

function startedReviewResult(): Record<string, unknown> {
	return { lineageId: "adopted-range", state: "reviewing", riskLevel: "low", selectedLenses: [], changedFiles: 1, changedLines: 1, correctionBudget: 1, action: "created", lensesRequired: false, riskReasons: [], raw: {} };
}

interface ReviewStartRepository {
	cwd: string;
	baseCommit: string;
	baseTree: string;
	headTree: string;
}

// A hermetic two-commit repository whose candidate range is a real committed
// change, so both the adopted and explicit base-ref paths resolve through the
// real candidate-view guard.
function reviewRepository(t: test.TestContext): ReviewStartRepository {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-review-start-")));
	t.after(() => {
		try { execFileSync("chmod", ["-R", "u+w", cwd], { stdio: "ignore" }); } catch { /* best effort */ }
		rmSync(cwd, { recursive: true, force: true });
	});
	execFileSync("git", ["init", "-b", "main"], { cwd, stdio: "ignore" });
	writeFileSync(join(cwd, "app.ts"), "export const value = 1;\n");
	execFileSync("git", ["add", "app.ts"], { cwd, stdio: "ignore" });
	execFileSync("git", ["-c", "user.name=Review Test", "-c", "user.email=review@example.invalid", "commit", "-m", "base"], { cwd, stdio: "ignore" });
	const baseCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).trim();
	writeFileSync(join(cwd, "app.ts"), "export const value = 2;\n");
	execFileSync("git", ["add", "app.ts"], { cwd, stdio: "ignore" });
	execFileSync("git", ["-c", "user.name=Review Test", "-c", "user.email=review@example.invalid", "commit", "-m", "candidate"], { cwd, stdio: "ignore" });
	return {
		cwd,
		baseCommit,
		baseTree: execFileSync("git", ["rev-parse", `${baseCommit}^{tree}`], { cwd, encoding: "utf8" }).trim(),
		headTree: execFileSync("git", ["rev-parse", "HEAD^{tree}"], { cwd, encoding: "utf8" }).trim(),
	};
}

test("missing package-local binaries give a direct recovery without attributing the cause to lifecycle scripts", async () => {
	const result = await __testing.executeReviewControllerOperation(
		{ operation: "inspect" },
		process.cwd(),
		{
			targetStatus: async () => {
				throw new NativeReviewCliError(
					NATIVE_REVIEW_ERROR_CODE.PACKAGE_BINARY_MISSING,
					"review/status",
					false,
					false,
					"package binary missing",
				);
			},
		} as unknown as NativeReviewCli,
	);

	assert.equal(result.outcome, "native-status-package-binary-missing");
	assert.equal(result.recovery_command, "node scripts/install-gentle-ai.mjs");
	assert.match(String(result.next_action), /installed gentle-pi package directory/);
	assert.match(String(result.next_action), /GENTLE_PI_SKIP_GENTLE_AI_INSTALL/);
	assert.match(String(result.next_action), /remove or unset it before/);
	assert.match(String(result.reason), /does not prove install lifecycle scripts were disabled/);
});

test("registered Gentle Review tools render reusable rose lifecycle call rows", () => {
	// An explicit empty environment, so an inherited child or opt-out variable
	// cannot drop gentle_review_run from the registered family this test lists.
	const tools = registeredGentleTools({});
	const cases = [
		["gentle_review", { operation: "status" }, "status"],
		["gentle_review", { operation: "future-operation", secret: "/private" }, ""],
		["gentle_review_scope", {}, "scope"],
		["gentle_review_capture_group", {}, "capture group"],
		["gentle_review_run", { lineageId: "lineage-id" }, "run"],
		[
			"gentle_review_capture",
			{
				lineageId: "lineage-id",
				collectBinding: "binding-id",
				sha256: "sha256:hash-value",
				secret: "secret-value",
				arbitrary: "arbitrary-value",
			},
			"capture",
		],
	] as const;

	// This exhaustiveness check is scoped to the gentle_review* lifecycle
	// family this test names, not every gentle_-prefixed tool: gentle_odd_phase
	// is a plain status-report tool with no pending/running/failed rose
	// lifecycle card of its own (see extensions/gentle-ai.ts).
	assert.deepEqual(
		[...new Set(cases.map(([name]) => name))].sort(),
		[...tools.keys()].filter((name) => name.startsWith("gentle_review")).sort(),
	);

	for (const [name, args, operation] of cases) {
		const tool = tools.get(name);
		const title = (status: string) => ["🌹 rdd", [status, operation].filter(Boolean).join(" · ")].filter(Boolean).join(" ");
		assert.ok(tool, `missing ${name}`);
		const initial = tool.renderCall(args, lifecycleTheme, lifecycleContext());
		const initialText = renderComponent(initial);
		const running = tool.renderCall(
			args,
			lifecycleTheme,
			lifecycleContext({ executionStarted: true, lastComponent: initial }),
		);
		const runningText = renderComponent(running);
		const completed = tool.renderCall(
			args,
			lifecycleTheme,
			lifecycleContext({ executionStarted: true, isPartial: false, lastComponent: running }),
		);
		const completedText = renderComponent(completed);
		const failed = tool.renderCall(
			args,
			lifecycleTheme,
			lifecycleContext({ executionStarted: true, isPartial: false, isError: true, lastComponent: completed }),
		);
		const failedText = renderComponent(failed);

		assert.strictEqual(initial, running);
		assert.strictEqual(running, completed);
		assert.strictEqual(completed, failed);
		assert.equal(cardTitle(initialText), title("running")); assert.equal(cardTone(initialText), "warning");
		assert.equal(cardTitle(runningText), title("running")); assert.equal(cardTone(runningText), "warning");
		assert.equal(cardTitle(completedText), title("")); assert.equal(cardTone(completedText), "success");
		assert.doesNotMatch(cardTitle(completedText), /completed/);
		assert.match(completedText, /to expand/);
		assert.equal((initialText.match(/╰/g) ?? []).length, 1, "running call owns the closing frame");
		assert.equal((completedText.match(/╰/g) ?? []).length, 0, "final result owns the closing frame");
		assert.equal(cardTitle(failedText), title("failed")); assert.equal(cardTone(failedText), "error");
		assert.doesNotMatch(renderComponent(failed), /future-operation|secret|private/);
		for (const forbiddenValue of ["lineage-id", "binding-id", "sha256:hash-value", "secret-value", "arbitrary-value"]) {
			assert.doesNotMatch(failedText, new RegExp(forbiddenValue));
		}
	}
});

test("registered Gentle Review tools preserve result envelopes and preview useful collapsed results", async () => {
	const tools = registeredGentleTools();
	const scope = tools.get("gentle_review_scope");
	const manifest = { version: 1, scopeByMode: { "100644": ["src/file.ts"] }, gitlinks: {} };
	const bytes = Buffer.from(JSON.stringify(manifest), "utf8");
	const encoded = gzipSync(bytes).toString("base64url");
	const sha256 = createHash("sha256").update(bytes).digest("hex");

	const result = await scope.execute(
		"scope-call",
		{ manifest: encoded, sha256, cursor: 0 },
		undefined,
		undefined,
		{ cwd: process.cwd() } as unknown as ExtensionContext,
	);
	const visibleEnvelope = JSON.parse(result.content[0].text);
	assert.deepEqual(visibleEnvelope, {
		version: 1,
		sha256,
		cursor: 0,
		totalPaths: 1,
		entries: [{ path: "src/file.ts", mode: "100644" }],
	});
	assert.deepEqual(result.details, visibleEnvelope);

	const resultText = "safe result\x1b[31m\nlineage=secret body=private\nthird useful detail\nfourth expanded detail";
	for (const name of ["gentle_review", "gentle_review_scope", "gentle_review_capture"]) {
		const tool = tools.get(name);
		assert.equal(typeof tool?.renderResult, "function", `${name} must define result rendering`);
		for (const options of [
			{ expanded: false, isPartial: true, isError: false },
			{ expanded: false, isPartial: false, isError: false },
			{ expanded: false, isPartial: false, isError: true },
		]) {
			const collapsed = renderComponent(tool.renderResult({ content: [{ type: "text", text: resultText }] }, options, lifecycleTheme, {}));
			const collapsedBody = cardBody(collapsed);
			assert.match(collapsedBody, /safe result[\s\S]*lineage=secret body=private[\s\S]*third useful detail/, `${name} previews actual result content, not redaction`);
			assert.doesNotMatch(collapsedBody, /\d+ lines?\b|fourth expanded detail|to expand|\x1b\[/);
			assert.equal(collapsedBody.split("\n").length, 3, `${name} has three useful collapsed rows`);
			assert.match(collapsed, new RegExp(`<${options.isError ? "error" : options.isPartial ? "warning" : "success"}>│`), "host outcome preserves the semantic frame tone");
			assert.equal((collapsed.match(/╰/g) ?? []).length, options.isPartial ? 0 : 1, "only final results close the frame");
		}
		const expanded = renderComponent(tool.renderResult({ content: [{ type: "text", text: resultText }] }, { expanded: true, isPartial: false, isError: true }, lifecycleTheme, {}));
		assert.equal(cardBody(expanded).split("\n")[0], "<error>safe result</error>");
		assert.match(expanded, /safe result/);
		assert.match(expanded, /lineage=secret body=private[\s\S]*third useful detail[\s\S]*fourth expanded detail/);
		assert.equal((expanded.match(/╰/g) ?? []).length, 1, "expanded final result closes exactly one frame");
		assert.doesNotMatch(expanded, /to expand/);
		assert.doesNotMatch(cardBody(expanded), /\x1b\[/);
		const nonText = renderComponent(tool.renderResult({ content: [{ type: "image", data: "opaque", mimeType: "image/png" }] }, { expanded: true, isPartial: false }, lifecycleTheme, {}));
		assert.equal(cardBody(nonText), "");
		const empty = renderComponent(tool.renderResult({ content: [{ type: "text", text: "" }] }, { expanded: false, isPartial: false }, lifecycleTheme, {}));
		assert.equal(cardBody(empty), "");
	}
});

interface RoutingConsumerPanel {
	render(width: number): string[];
	handleInput(data: string): void;
	handleMouse?(event: {
		type: "move" | "click" | "press" | "wheel";
		x: number;
		y: number;
		button?: string;
		wheelDelta?: number;
		screenX?: number;
		screenY?: number;
		width?: number;
		height?: number;
	}): { handled?: boolean; render?: boolean } | undefined;
}

function routingConsumerFixture(t: test.TestContext, agents = ["worker"]) {
	const root = mkdtempSync(join(tmpdir(), "gentle-pi-routing-consumers-"));
	const configHome = join(root, "global");
	const agentHome = join(root, "agent-home");
	const projectPath = join(root, ".pi", "gentle-ai", "models.json");
	const globalPath = join(configHome, "models.json");
	const exportPath = join(configHome, "models.export.json");
	for (const dir of [dirname(projectPath), join(root, "agents"), join(agentHome, "agents"), join(agentHome, "subagents")]) {
		mkdirSync(dir, { recursive: true });
	}
	for (const name of agents) {
		writeMarkdown(join(root, ".pi", "agents", `${name}.md`), `---\nname: ${name}\ndescription: Worker\n---\nbody\n`);
	}
	const previousConfigHome = process.env.GENTLE_PI_CONFIG_HOME;
	const previousAgentHome = process.env.GENTLE_PI_AGENT_HOME;
	const previousHome = process.env.HOME;
	const previousUserProfile = process.env.USERPROFILE;
	const isolatedHome = join(root, "home");
	mkdirSync(isolatedHome, { recursive: true });
	// Isolate homedir-based discovery on POSIX and Windows.
	// Package-sibling legacy agents remain subject to discovery assertions.
	process.env.HOME = isolatedHome;
	process.env.USERPROFILE = isolatedHome;
	process.env.GENTLE_PI_CONFIG_HOME = configHome;
	process.env.GENTLE_PI_AGENT_HOME = agentHome;
	// Keep simulated profile freezes local to the test.
	resetFrozenInheritedProfilesForTesting();
	t.after(() => {
		resetFrozenInheritedProfilesForTesting();
		if (previousConfigHome === undefined) delete process.env.GENTLE_PI_CONFIG_HOME;
		else process.env.GENTLE_PI_CONFIG_HOME = previousConfigHome;
		if (previousAgentHome === undefined) delete process.env.GENTLE_PI_AGENT_HOME;
		else process.env.GENTLE_PI_AGENT_HOME = previousAgentHome;
		if (previousHome === undefined) delete process.env.HOME;
		else process.env.HOME = previousHome;
		if (previousUserProfile === undefined) delete process.env.USERPROFILE;
		else process.env.USERPROFILE = previousUserProfile;
		rmSync(root, { recursive: true, force: true });
	});
	const commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
	// The live session seam a profile apply drives: Pi's own setModel and
	// setThinkingLevel on the ExtensionAPI move the session the user is in.
	const liveSwitches: Array<{ kind: "model"; provider: string; id: string } | { kind: "thinking"; level: string }> = [];
	let setModelResult = true;
	let thinkingRejects = false;
	let liveThinking = "medium";
	createGentleAiExtension({ nativeReviewCli: null })({
		on() {},
		registerTool() {},
		registerCommand(name, command) { commands.set(name, command); },
		setModel: async (model: { provider: string; id: string }) => { liveSwitches.push({ kind: "model", provider: model.provider, id: model.id }); return setModelResult; },
		getThinkingLevel: () => liveThinking,
		setThinkingLevel: (level: string) => {
			if (thinkingRejects) throw new Error(`thinking level ${level} is not supported by this model`);
			liveSwitches.push({ kind: "thinking", level });
		},
	} as unknown as ExtensionAPI);
	const notifications: Array<{ message: string; severity: string }> = [];
	// The profiles panel reads the terminal rows to size its full-screen frame, so
	// the fake UI hands every factory a TUI-shaped stand-in with a mutable height.
	const fixtureTui = { terminal: { rows: 24 }, requestRender() {} };
	let panelVisits = 0;
	const panels: string[] = [];
	let onPanel = () => ({ type: "cancel", config: {} });
	let onInput: ((panel: RoutingConsumerPanel) => void) | undefined;
	// Scripted answers for ctx.ui.input, consumed in order. The Pi host ignores the
	// placeholder and starts the field empty, so an empty answer is what Enter on an
	// untouched field returns, and undefined is Esc.
	const inputAnswers: Array<string | undefined> = [];
	const inputPrompts: Array<{ title: string; placeholder: string | undefined }> = [];
	// The models screen's in-process state is isolated by session id.
	const sessionId = root;
	// The orchestrator model is looked up in the registry before switching.
	const registryModels = [
		{ provider: "openai", id: "alpha" },
		{ provider: "openai", id: "beta" },
		{ provider: "nan", id: "glm5.3" },
	];
	let onConfirm: (title: string, message: string) => Promise<boolean> = async () => true;
	const confirmCalls: Array<[string, string]> = [];
	const selectCalls: Array<[string, string[]]> = [];
	const selectAnswers: string[] = [];
	// Runs as a select or input dialog opens, before it answers: another session's write while the user decides.
	let beforeDialog: ((title: string) => void) | undefined;
	const ctx = {
		cwd: root,
		hasUI: true,
		// A real Pi session always has an id; the profiles panel resolves the
		// session binding through it, so the fixture models one stable session.
		sessionManager: { getSessionId: () => sessionId },
		modelRegistry: {
			getAvailable: async () => registryModels.filter((model) => model.provider === "openai"),
			find: (provider: string, id: string) => registryModels.find((model) => model.provider === provider && model.id === id),
		},
		ui: {
			confirm: async (title: string, message: string) => {
				confirmCalls.push([title, message]);
				return onConfirm(title, message);
			},
			select: async (title: string, options: string[]) => {
				selectCalls.push([title, options]);
				beforeDialog?.(title);
				const answer = selectAnswers.shift();
				assert.ok(answer && options.includes(answer), `unexpected select prompt: ${title}`);
				return answer;
			},
			notify(message: string, severity: string) { notifications.push({ message, severity }); },
			input: async (title: string, placeholder?: string) => {
				inputPrompts.push({ title, placeholder });
				beforeDialog?.(title);
				assert.ok(inputAnswers.length > 0, `unexpected input prompt: ${title}`);
				return inputAnswers.shift();
			},
			custom: async (factory: (tui: unknown, theme: Theme, keybindings: unknown, done: (result: unknown) => void) => RoutingConsumerPanel) => {
				let result: unknown;
				const panel = factory(fixtureTui, { fg: (_color: string, text: string) => text } as unknown as Theme, undefined, (value) => { result = value; });
				panels.push(stripAnsi(renderComponent(panel)));
				panelVisits += 1;
				if (onInput) {
					onInput(panel);
					assert.notEqual(result, undefined, "panel input must finish the interaction");
					return result;
				}
				return onPanel();
			},
		},
	} as unknown as Parameters<Parameters<ExtensionAPI["registerCommand"]>[1]["handler"]>[1];
	return {
		root, sessionId, agentHome, configHome, projectPath, globalPath, exportPath, notifications, panels,
		tui: fixtureTui as { terminal: { rows: number } },
		panelVisits: () => panelVisits,
		liveSwitches,
		setLiveModel(provider: string, id: string, thinking: string) {
			(ctx as { model?: { provider: string; id: string } }).model = { provider, id };
			liveThinking = thinking;
		},
		refuseSetModel() { setModelResult = false; },
		// Enter persists the session profile record, so a test that presses it
		// swaps in a real session manager it can append to and corroborate.
		useSessionManager(manager: unknown) { (ctx as { sessionManager: unknown }).sessionManager = manager; },
		rejectThinkingLevel() { thinkingRejects = true; },
		confirmCalls, selectCalls,
		onConfirm(handler: (title: string, message: string) => Promise<boolean>) { onConfirm = handler; },
		answerSelect(answer: string) { selectAnswers.push(answer); },
		beforeDialog(handler: (title: string) => void) { beforeDialog = handler; },
		onPanel(action: typeof onPanel) { onPanel = action; },
		onInput(action: (panel: RoutingConsumerPanel) => void) { onInput = action; },
		answerInputs(...answers: Array<string | undefined>) { inputAnswers.push(...answers); },
		inputPrompts,
		run: (name: string, args = "", hasUI = true) => commands.get(name)!.handler(args, hasUI ? ctx : { ...ctx, hasUI }),
	};
}

for (const hasUI of [true, false]) {
	test(`asset warning reaches ${hasUI ? "UI" : "stderr"} without reporting success`, async t => {
		const fixture = routingConsumerFixture(t);
		const manifest = join(fixture.agentHome, "gentle-ai", "managed-assets.json");
		mkdirSync(dirname(manifest), { recursive: true });
		writeFileSync(manifest, "{");
		let stderr = "";
		t.mock.method(process.stderr, "write", (chunk: string) => { stderr += chunk; return true; });
		await fixture.run("gentle:install-delegation", "--force", hasUI);
		assert.equal(fixture.notifications.length, hasUI ? 1 : 0);
		if (hasUI) {
			assert.equal(stderr, "");
			assert.equal(fixture.notifications[0].severity, "warning");
		}
		const warning = hasUI ? fixture.notifications[0].message : stderr;
		assert.match(warning, /managed-assets.json.*repair/i);
		assert.match(warning, /retry the installation/i);
		assert.doesNotMatch(warning, /model configuration was not applied|restart the session/i);
		assert.equal(readFileSync(manifest, "utf8"), "{");
	});
}

const RIGHT_KEY = "\x1b[C";

function typeInto(panel: { handleInput(data: string): void }, text: string): void {
	for (const character of text) panel.handleInput(character);
}

test("models screen saves and clears provider review roles into the profile store without local artifacts", async (t) => {
	const fixture = routingConsumerFixture(t, []);
	const roles = ["review-refuter", "review-validator"];
	assert.deepEqual(
		__testing.listDiscoverableAgents(fixture.root).map((agent) => agent.name),
		[],
		"requires zero discovered agents; check package-sibling legacy agent directories",
	);

	const storePath = join(fixture.configHome, "profiles.json");
	const assertNoLocalArtifacts = () => {
		for (const base of [join(fixture.root, ".pi"), fixture.agentHome]) {
			assert.equal(existsSync(join(base, "subagents.json")), false);
			for (const dir of ["agents", "subagents"]) {
				for (const role of roles) {
					assert.equal(existsSync(join(base, dir, `${role}.md`)), false);
				}
			}
		}
		assert.equal(existsSync(fixture.globalPath), false, "routing edits stay in the profile store until an explicit apply");
	};

	let visits = 0;
	fixture.onInput((panel) => {
		visits += 1;
		if (visits === 1) {
			// Rows: orchestrator, set-every-agent header, then the two roles.
			panel.handleInput("j");
			panel.handleInput("j");
			for (const [index, model] of ["alpha", "beta"].entries()) {
				if (index > 0) panel.handleInput("j");
				panel.handleInput("\r"); // model card for the role
				assert.match(renderComponent(panel), /Pi persisted default model/);
				assert.doesNotMatch(renderComponent(panel), /Inherit active\/default model/);
				typeInto(panel, model);
				panel.handleInput("\r");
				panel.handleInput("e"); // effort strip for the same role
				assert.match(renderComponent(panel), /Pi persisted default effort/);
				for (let step = 0; step <= index; step++) panel.handleInput(RIGHT_KEY);
				panel.handleInput("\r");
			}
			panel.handleInput("\x13"); // save the draft into the profile
			return;
		}
		panel.handleInput("\x1b");
	});
	await fixture.run("gentle:profiles");
	assert.equal(visits, 2);
	assert.deepEqual(JSON.parse(readFileSync(storePath, "utf8")).profiles.current, {
		"review-refuter": { model: "openai/alpha", thinking: "off" },
		"review-validator": { model: "openai/beta", thinking: "minimal" },
	});
	assertNoLocalArtifacts();

	// Clearing entries stays in the store, too.
	visits = 0;
	fixture.onInput((panel) => {
		visits += 1;
		if (visits === 1) {
			panel.handleInput("j");
			panel.handleInput("j");
			for (const role of roles) {
				if (role !== "review-refuter") panel.handleInput("j");
				panel.handleInput("\r"); // model card; the cursor starts on the current value
				for (let step = 0; step < 10; step++) panel.handleInput("\x1b[A"); // up to the inherit label, first in the list
				assert.match(renderComponent(panel), /▸ Pi persisted default model/);
				panel.handleInput("\r");
				panel.handleInput("e");
				for (let step = 0; step < 10; step++) panel.handleInput("\x1b[D"); // back to inherit, first in the row
				panel.handleInput("\r");
			}
			panel.handleInput("\x13");
		} else panel.handleInput("\x1b");
	});
	await fixture.run("gentle:profiles");
	assert.deepEqual(JSON.parse(readFileSync(storePath, "utf8")).profiles.current, {
		"review-refuter": {},
		"review-validator": {},
	});
	assertNoLocalArtifacts();
});

test("provider review roles skip migration and both projection paths even when discoverable", async (t) => {
	const roles = ["review-refuter", "review-validator"];
	const fixture = routingConsumerFixture(t, [...roles, "worker"]);
	assert.deepEqual(
		__testing.listDiscoverableAgents(fixture.root).map((agent) => agent.name).sort(),
		[...roles, "worker"].sort(),
		"requires only seeded agents; check package-sibling legacy agent directories",
	);

	const rolePaths = roles.map((role) => join(fixture.root, ".pi", "agents", `${role}.md`));
	const originals = rolePaths.map((path) => readFileSync(path, "utf8"));
	const profilePaths = [
		join(fixture.root, ".pi", "subagents.json"),
		join(fixture.agentHome, "subagents.json"),
	];
	const profile = `${JSON.stringify({ model_profiles: {
		"review-refuter": "existing-refuter",
		"review-validator": "existing-validator",
	} }, null, 2)}\n`;
	for (const path of profilePaths) writeMarkdown(path, profile);
	const assignments = {
		"review-refuter": { model: "openai/alpha", thinking: "off" as const },
		"review-validator": { model: "openai/beta", thinking: "minimal" as const },
	};
	writeMarkdown(join(fixture.root, ".pi", "settings.json"), JSON.stringify({
		subagents: { agentOverrides: assignments },
	}));
	const assertReservedUnchanged = () => {
		rolePaths.forEach((path, index) => assert.equal(readFileSync(path, "utf8"), originals[index]));
		for (const path of profilePaths) assert.equal(readFileSync(path, "utf8"), profile);
	};
	let visits = 0;
	fixture.onInput((panel) => {
		visits += 1;
		if (visits === 1) {
			// Rows: orchestrator, set-every-agent header, then the roles and worker.
			const table = renderComponent(panel);
			for (const role of roles) assert.equal(table.split(role).length - 1, 1);
			assert.match(table, /worker\s+inherit/, "a discoverable agent with no profile entry reads as inherit");
			panel.handleInput("\x1b");
			return;
		}
		panel.handleInput("\x1b");
	});
	await fixture.run("gentle:profiles");
	assert.equal(visits, 1);
	assertReservedUnchanged();
	for (const apply of [applyModelConfig, applyModelConfigAsync]) {
		await apply(fixture.root, assignments);
		assertReservedUnchanged();
		await apply(fixture.root, { "review-refuter": {}, "review-validator": {} });
		assertReservedUnchanged();
	}
	await applyModelConfigAsync(fixture.root, { worker: { model: "openai/alpha" } });
	assert.match(readFileSync(join(fixture.root, ".pi", "agents", "worker.md"), "utf8"), /model: openai\/alpha/);
	assert.ok(JSON.parse(readFileSync(profilePaths[0], "utf8")).model_profiles.worker);
});

for (const apply of [applyModelConfig, applyModelConfigAsync]) {
	test(`invalid ownership blocks packaged routing via ${apply.name}`, async t => {
		const { root, agentHome } = routingConsumerFixture(t);
		installPackageAssets(root, false, ["delegation"]);
		const manifest = join(agentHome, "gentle-ai", "managed-assets.json");
		const agent = join(agentHome, "agents", "gentle-ai-worker.md");
		const profile = join(agentHome, "subagents.json");
		const data = JSON.parse(readFileSync(manifest, "utf8"));
		data.assets["agents/unrelated.md"] = "invalid";
		writeFileSync(manifest, JSON.stringify(data));
		writeFileSync(profile, "{}");
		const snapshot = () => [agent, manifest, profile].map(file => readFileSync(file, "utf8"));
		const before = snapshot();
		await assert.rejects(async () => apply(root, { "gentle-ai-worker": { model: "openai/test" } }), /managed-assets.json.*repair/i);
		assert.deepEqual(snapshot(), before);
	});
}

test("invalid ownership does not report verified freshness or intentional overrides", async t => {
	const f = routingConsumerFixture(t);
	installPackageAssets(f.root, false, ["delegation", "review"]);
	writeFileSync(join(f.agentHome, "gentle-ai", "managed-assets.json"), "{");
	await f.run("gentle:status");
	const report = f.notifications.at(-1)!;
	assert.match(report.message, /freshness.*unverified.*managed-assets.json.*repair/i);
	assert.doesNotMatch(report.message, /pass: Global .* assets stale|Global .* user overrides/);
	assert.equal(report.severity, "warning");
});

test("an invalid saved routing file does not block the models screen", async (t) => {
	const fixture = routingConsumerFixture(t);
	writeFileSync(fixture.projectPath, "[]");
	fixture.onInput((panel) => panel.handleInput("\x1b"));
	await fixture.run("gentle:profiles");
	assert.equal(fixture.panelVisits(), 1, "Make default discloses the unreadable routing instead");
});

test("models export re-reads saved routing and rejects invalid project before creating its destination parent", async (t) => {
	const fixture = routingConsumerFixture(t);
	writeFileSync(fixture.projectPath, "[]");
	await fixture.run("gentle:profiles", "export-routing");
	assert.equal(fixture.panelVisits(), 0, "export is a subcommand: no screen opens");
	const exportWarning = fixture.notifications.find((entry) => entry.severity === "warning");
	assert.equal(exportWarning?.severity, "warning");
	assert.ok(exportWarning?.message.includes(`Invalid model config: ${fixture.projectPath}`));
	assert.equal(existsSync(fixture.exportPath), false);
});

test("status reports invalid saved routing path instead of default agent routing", async (t) => {
	const fixture = routingConsumerFixture(t);
	writeFileSync(fixture.projectPath, "[]");
	await fixture.run("gentle:status");
	const report = fixture.notifications.at(-1)!;
	assert.match(report.message, /Saved model routing: invalid/);
	assert.ok(report.message.includes(fixture.projectPath));
	assert.equal(report.severity, "warning");
	assert.doesNotMatch(report.message, /worker: model=/);
});

test("models exports missing, normalized project, and global-precedence saved routing", async (t) => {
	for (const source of ["missing", "project", "global"] as const) {
		await t.test(source, async (t) => {
			const fixture = routingConsumerFixture(t);
			if (source !== "missing") writeFileSync(fixture.projectPath, '{"worker":" openai/gpt-5 ","ignored":null}');
			if (source === "global") writeMarkdown(fixture.globalPath, '{"worker":{"model":" anthropic/opus ","thinking":"high"}}');
			await fixture.run("gentle:profiles", "export-routing");
			const agents = source === "missing" ? {} : source === "project"
				? { worker: { model: "openai/gpt-5" } }
				: { worker: { model: "anthropic/opus", thinking: "high" } };
			assert.deepEqual(JSON.parse(readFileSync(fixture.exportPath, "utf8")).agents, agents);
			const exported = fixture.notifications.find((entry) => /exported/.test(entry.message));
			assert.equal(exported?.severity, "info");
			assert.equal(fixture.panelVisits(), 0);
			await fixture.run("gentle:status");
			const report = fixture.notifications.at(-1)!.message;
			assert.ok(report.includes(`Saved model routing: ${source === "missing" ? "missing" : "valid"}`));
			assert.ok(report.includes(`Global model config: ${source === "global" ? "present" : "missing"}`));
			const expectedRouting = source === "missing" ? "inherit, effort=inherit"
				: source === "project" ? "openai/gpt-5, effort=inherit" : "anthropic/opus, effort=high";
			assert.ok(report.includes(`worker: model=${expectedRouting}`), report);
		});
	}
});

test("invalid global routing overrides valid project in models, status, and export re-read", async (t) => {
	for (const atExport of [false, true]) {
		await t.test(atExport ? "export" : "screen", async (t) => {
			const fixture = routingConsumerFixture(t);
			writeFileSync(fixture.projectPath, '{"worker":"openai/gpt-5"}');
			writeMarkdown(fixture.globalPath, "[]");
			fixture.onInput((panel) => panel.handleInput("\x1b"));
			await fixture.run("gentle:profiles", atExport ? "export-routing" : "");
			if (atExport) {
				const routingWarning = fixture.notifications.find((entry) => entry.severity === "warning");
				assert.equal(routingWarning?.severity, "warning");
				assert.ok(routingWarning?.message.includes(fixture.globalPath));
				assert.match(routingWarning!.message, /export failed/);
			}
			assert.equal(fixture.panelVisits(), atExport ? 0 : 1, "export opens no screen; the screen opens and Make default discloses the unreadable routing");
			assert.equal(existsSync(fixture.exportPath), false);
			await fixture.run("gentle:status");
			const report = fixture.notifications.at(-1)!;
			assert.match(report.message, /Global model config: present\nSaved model routing: invalid/);
			assert.ok(report.message.includes(fixture.globalPath));
			assert.doesNotMatch(report.message, /worker: model=/);
			assert.equal(report.severity, "warning");
		});
	}
});

test("session startup reports invalid project routing without mutating the profile", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "gentle-pi-model-routing-startup-"));
	const configHome = join(root, "global");
	const projectConfigDir = join(root, ".pi", "gentle-ai");
	const projectAgentsDir = join(root, ".pi", "agents");
	const projectProfileDir = join(root, ".pi");
	const rootAgentsDir = join(root, "agents");
	const agentHome = join(root, "agent-home");
	const agentHomeAgentsDir = join(agentHome, "agents");
	const agentHomeSubagentsDir = join(agentHome, "subagents");
	mkdirSync(configHome, { recursive: true });
	mkdirSync(projectConfigDir, { recursive: true });
	mkdirSync(projectAgentsDir, { recursive: true });
	mkdirSync(projectProfileDir, { recursive: true });
	mkdirSync(rootAgentsDir, { recursive: true });
	mkdirSync(agentHomeAgentsDir, { recursive: true });
	mkdirSync(agentHomeSubagentsDir, { recursive: true });
	t.after(() => rmSync(root, { recursive: true, force: true }));

	const previousConfigHome = process.env.GENTLE_PI_CONFIG_HOME;
	const previousAgentHome = process.env.GENTLE_PI_AGENT_HOME;
	process.env.GENTLE_PI_CONFIG_HOME = configHome;
	process.env.GENTLE_PI_AGENT_HOME = agentHome;
	t.after(() => {
		if (previousConfigHome === undefined) delete process.env.GENTLE_PI_CONFIG_HOME;
		else process.env.GENTLE_PI_CONFIG_HOME = previousConfigHome;
		if (previousAgentHome === undefined) delete process.env.GENTLE_PI_AGENT_HOME;
		else process.env.GENTLE_PI_AGENT_HOME = previousAgentHome;
	});

	writeFileSync(join(projectConfigDir, "models.json"), "[]");
	writeMarkdown(join(projectAgentsDir, "worker.md"), "---\nname: worker\ndescription: Worker\n---\nbody\n");
	const profilePath = join(projectProfileDir, "subagents.json");
	const profileBytes = `${JSON.stringify({ unrelated: { keep: true } }, null, 2)}\n`;
	writeFileSync(profilePath, profileBytes);
	const before = readFileSync(profilePath, "utf8");

	const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => Promise<void>>();
	const pi = {
		on(name: string, handler: (event: unknown, ctx: ExtensionContext) => Promise<void>) {
			handlers.set(name, handler);
		},
		registerCommand() {},
		registerTool() {},
	} as unknown as ExtensionAPI;
	createGentleAiExtension({ nativeReviewCli: null, processEnv: { GENTLE_PI_AGENTS_CHILD: "0" } })(pi);
	const sessionStart = handlers.get("session_start");
	assert.equal(typeof sessionStart, "function");
	const notifications: Array<{ message: string; severity: string }> = [];
	await sessionStart!({}, {
		cwd: root,
		hasUI: true,
		ui: {
			notify(message: string, severity: string) {
				notifications.push({ message, severity });
			},
		},
	} as unknown as ExtensionContext);

	const warning = notifications.find((entry) => entry.message.includes(join(projectConfigDir, "models.json")));
	assert.ok(warning, JSON.stringify(notifications));
	assert.equal(warning!.severity, "warning");
	assert.match(warning!.message, /skipped model config/);
	assert.equal(readFileSync(profilePath, "utf8"), before);

	writeFileSync(join(projectConfigDir, "models.json"), '{"worker":"openai/gpt-5"}');
	const globalPath = join(configHome, "models.json");
	writeFileSync(globalPath, "[]");
	notifications.length = 0;
	await sessionStart!({}, {
		cwd: root,
		hasUI: true,
		ui: { notify(message: string, severity: string) { notifications.push({ message, severity }); } },
	} as unknown as ExtensionContext);
	const globalWarning = notifications.find((entry) => entry.message.includes(globalPath));
	assert.ok(globalWarning, JSON.stringify(notifications));
	assert.equal(globalWarning.severity, "warning");
	assert.match(globalWarning.message, /skipped model config/);
	assert.equal(readFileSync(profilePath, "utf8"), before);
});

test("agent discovery skips skills directories", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "gentle-pi-agents-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const dotAgents = join(root, ".agents");
	writeMarkdown(join(dotAgents, "review-risk.md"), "name: review-risk\n");
	writeMarkdown(join(dotAgents, "team", "worker.md"), "name: worker\n");
	writeMarkdown(join(dotAgents, "skills", "ai-sdk", "SKILL.md"), "name: ai-sdk\n");
	writeMarkdown(
		join(dotAgents, "skills", "ai-sdk", "references", "evaluation.md"),
		"name: Prompt Evaluation\n",
	);

	const syncAgents = __testing.listAgentsFromDir(dotAgents, "user");
	const asyncAgents = await __testing.listAgentsFromDirAsync(dotAgents, "user");

	assert.deepEqual(
		syncAgents.map((agent) => agent.name),
		["review-risk", "worker"],
	);
	assert.deepEqual(
		asyncAgents.map((agent) => agent.name),
		["review-risk", "worker"],
	);
});

test("managed routing timeout leaves its profile, agent, and manifest unchanged", (t) => {
	const root = mkdtempSync(join(tmpdir(), "gentle-pi-managed-routing-timeout-"));
	const agentHome = join(root, "agent-home");
	const previousAgentHome = process.env.GENTLE_PI_AGENT_HOME;
	t.after(() => {
		if (previousAgentHome === undefined) delete process.env.GENTLE_PI_AGENT_HOME;
		else process.env.GENTLE_PI_AGENT_HOME = previousAgentHome;
		rmSync(root, { recursive: true, force: true });
	});

	process.env.GENTLE_PI_AGENT_HOME = agentHome;
	installPackageAssets(root, false, ["delegation"]);
	const agentPath = join(agentHome, "agents", "gentle-ai-worker.md");
	const manifestPath = join(agentHome, "gentle-ai", "managed-assets.json");
	const profilePath = join(agentHome, "subagents.json");
	const profileBefore = "{\n  \"unrelated\": true\n}\n";
	writeFileSync(profilePath, profileBefore);
	const agentBefore = readFileSync(agentPath, "utf8");
	const manifestBefore = readFileSync(manifestPath, "utf8");
	writeFileSync(
		join(agentHome, "gentle-ai", "managed-assets.lock"),
		JSON.stringify({ schemaVersion: 1, token: "foreign", pid: process.pid, createdAtMs: Date.now() }),
	);

	assert.throws(
		() => applyModelConfig(root, { "gentle-ai-worker": { model: "test/managed", thinking: "high" } }),
		/Timed out acquiring managed-assets lock file/i,
	);
	assert.equal(readFileSync(profilePath, "utf8"), profileBefore);
	assert.equal(readFileSync(agentPath, "utf8"), agentBefore);
	assert.equal(readFileSync(manifestPath, "utf8"), manifestBefore);
});

test("a later alias keeps managed-root precedence and manifest ownership", (t) => {
	const root = mkdtempSync(join(tmpdir(), "gentle-pi-agent-root-alias-"));
	const agentHome = join(root, "agent-home");
	const home = join(root, "home");
	const cwd = join(root, "project");
	const managed = join(agentHome, "agents");
	const intervening = join(agentHome, "subagents");
	const alias = join(home, ".agents");
	const previousAgentHome = process.env.GENTLE_PI_AGENT_HOME;
	const previousHome = process.env.HOME;
	const previousUserProfile = process.env.USERPROFILE;
	t.after(() => {
		if (previousAgentHome === undefined) delete process.env.GENTLE_PI_AGENT_HOME;
		else process.env.GENTLE_PI_AGENT_HOME = previousAgentHome;
		if (previousHome === undefined) delete process.env.HOME;
		else process.env.HOME = previousHome;
		if (previousUserProfile === undefined) delete process.env.USERPROFILE;
		else process.env.USERPROFILE = previousUserProfile;
		rmSync(root, { recursive: true, force: true });
	});

	process.env.GENTLE_PI_AGENT_HOME = agentHome;
	process.env.HOME = home;
	process.env.USERPROFILE = home;
	installPackageAssets(cwd, false, ["delegation"]);
	writeMarkdown(join(intervening, "gentle-ai-worker.md"), "---\nname: gentle-ai-worker\n---\nintervening override\n");
	mkdirSync(home, { recursive: true });
	try {
		symlinkSync(managed, alias, process.platform === "win32" ? "junction" : "dir");
	} catch (error) {
		t.skip(`directory aliases unavailable: ${error instanceof Error ? error.message : String(error)}`);
		return;
	}

	const selected = __testing.listDiscoverableAgents(cwd).find((agent) => agent.name === "gentle-ai-worker");
	assert.equal(selected?.filePath, join(managed, "gentle-ai-worker.md"));
	applyModelConfig(cwd, { "gentle-ai-worker": { model: "test/managed", thinking: "high" } });
	const manifest = JSON.parse(readFileSync(join(agentHome, "gentle-ai", "managed-assets.json"), "utf8")) as { assets: Record<string, string> };
	const routed = readFileSync(join(managed, "gentle-ai-worker.md"), "utf8");
	assert.match(routed, /^model: test\/managed$/m);
	assert.equal(manifest.assets["agents/gentle-ai-worker.md"], createHash("sha256").update(routed).digest("hex"));
});

test("runtime guidance keeps review policy out of the static orchestrator and technical reference", () => {
	const staticReferences = ["docs/readme-reference.md", "skills/gentle-ai/SKILL.md"];
	assert.match(readFileSync("README.md", "utf8"), /\]\(docs\/readme-reference\.md(?:#[^)]+)?\)/);
	const forbiddenGenericRoutes = [
		/fresh-context `reviewer`/,
		/fresh reviewer audits/,
		/reviewer fresh audits/,
		/run a fresh-context `reviewer`/,
	];

	for (const file of staticReferences) {
		const content = readFileSync(file, "utf8");
		assert.match(content, /Review Lens Selection|review lens/);
		assert.match(content, /review-risk/);
		assert.match(content, /review-reliability/);
		assert.match(content, /review-resilience/);
		assert.match(content, /review-readability/);
		for (const forbidden of forbiddenGenericRoutes) {
			assert.doesNotMatch(content, forbidden, `${file} must not route to generic reviewer`);
		}
	}

	const orchestrator = readFileSync("assets/orchestrator.md", "utf8")
		+ readDelegationDetail();
	assert.match(orchestrator, /injects the mirrored provider-bundle review execution contract/);
	assert.match(orchestrator, /this package invents no lifecycle instructions/);
	for (const lifecycleMarker of ["review-risk", "review-reliability", "review-resilience", "review-readability", "Authority-First Terminal Procedure", "reconcile-terminal-mirrors"]) {
		assert.doesNotMatch(orchestrator, new RegExp(lifecycleMarker), `static orchestrator must not mirror ${lifecycleMarker}`);
	}
});

test("ordinary native capture exposes a registered schema and STATUS binding copied unchanged to one slot", async (t) => {
	const tools = new Map<string, { name: string; parameters: { required?: readonly string[] } }>();
	const pi = {
		on() {},
		registerCommand() {},
		registerTool(tool: { name: string; parameters: { required?: readonly string[] } }) {
			tools.set(tool.name, tool);
		},
	} as unknown as ExtensionAPI;
	createGentleAiExtension({ nativeReviewCli: null })(pi);

	assert.ok(tools.has("gentle_review_capture"));
	assert.deepEqual(tools.get("gentle_review_capture")?.parameters.required, ["lineageId", "collectBinding"]);
	assert.deepEqual(tools.get("gentle_review")?.parameters.required, ["operation"]);

	const sha = `sha256:${"a".repeat(64)}`;
	const lineageId = "ordinary-capture";
	const collectInput: ReviewCollectInputV3 = {
		name: "reviewer_result",
		schema: "https://gentle-ai.dev/schema/review/reviewer/v1",
		captureOperation: "review.capture-result",
		arguments: [
			{ name: "lineage", value: lineageId, token: `--lineage=${lineageId}` },
			{ name: "target", value: sha, token: `--target=${sha}` },
			{ name: "agent", value: "pi", token: "--agent=pi" },
			{ name: "materialize", value: "true", token: "--materialize=true" },
		],
		submission: {
			operationToken: "capture-result",
			argumentTokens: ["--lineage=ordinary-capture", `--target=${sha}`, "--agent=pi", "--materialize=true", "--input={{value}}"],
			values: [{ slot: "reviewer_result", domain: "artifact_path_or_stdin", substitutionLocation: 4 }],
		},
	};
	const currentStatus = {
		contract: "gentle-ai.review-integration/v2",
		applicability: "current_target",
		authority: { version: "compact-v2", lineageId, state: "reviewing", generation: 1, revision: sha },
		action: "stop",
		replayability: "not_replayable",
		targetIdentity: sha,
		projection: {
			schema: "gentle-ai.review-candidate-projection/v1",
			kind: "current-changes",
			projection: "workspace",
			baseTree: "b".repeat(40),
			initialReviewTree: "b".repeat(40),
			currentCandidateTree: "b".repeat(40),
			pathsDigest: sha,
			paths: ["app.ts"],
			intendedUntracked: [],
			intendedUntrackedProof: sha,
			initialSnapshotIdentity: sha,
			currentSnapshotIdentity: sha,
		},
		candidates: [],
		nextTransition: { kind: "collect", reasonCode: "capture_required", collect: { inputs: [collectInput] } },
		raw: { schema: "gentle-ai.review-integration.status/v5" },
	} as unknown as ReviewStatusV3;
	const native = { targetStatus: async () => currentStatus } as unknown as NativeReviewCli;

	const publicStatus = await __testing.executeReviewControllerOperation({ operation: "status" }, process.cwd(), native);
	const bindings = publicStatus.collectBindings as readonly { collectBinding: unknown }[];
	assert.equal(bindings.length, 1);
	assert.equal(typeof bindings[0]?.collectBinding, "string");

	let launches = 0;
	t.after(() => __testing.setReviewHostRelayRunnerForTesting());
	__testing.setReviewHostRelayRunnerForTesting(async () => {
		launches += 1;
		return { promptByteLength: 1, resultByteLength: 1, submission: "{}" };
	});
	const captured = await __testing.executeReviewCaptureOperation({
		lineageId,
		collectBinding: bindings[0]!.collectBinding,
		reviewerRunAcknowledged: true,
	}, process.cwd(), native);
	assert.equal(captured.status, "captured");
	assert.equal(launches, 1);
});

test("ordinary START adopts the committed-range selectors the provider just offered", async (t) => {
	const { cwd, baseCommit, baseTree, headTree: candidateTree } = reviewRepository(t);
	const starts: Array<Record<string, unknown>> = [];
	const native = {
		targetStatus: async () => offeredCommittedRangeStatus(baseCommit, baseTree, candidateTree),
		start: async (request: Record<string, unknown>) => { starts.push(request); return startedReviewResult(); },
	} as unknown as NativeReviewCli;
	const parameters = validateToolArguments(registeredGentleTools().get("gentle_review"), {
		type: "toolCall", id: "object-start", name: "gentle_review", arguments: { operation: "start", input: { mode: "ordinary" } },
	});
	const result = await __testing.executeReviewControllerOperation(parameters, cwd, native);
	assert.equal(result.operation, "start");
	assert.equal(starts.length, 1);
	assert.equal(starts[0]?.baseRef, baseCommit);
	assert.equal(starts[0]?.committedOnly, true);
});

test("ordinary START keeps an explicit caller baseRef and ignores the offered selector", async (t) => {
	const { cwd, baseCommit, baseTree, headTree: candidateTree } = reviewRepository(t);
	const starts: Array<Record<string, unknown>> = [];
	const native = {
		// A shape-valid but never-invoked offer: the explicit caller value must win
		// before this is ever considered.
		targetStatus: async () => offeredCommittedRangeStatus("f".repeat(40), baseTree, candidateTree),
		start: async (request: Record<string, unknown>) => { starts.push(request); return startedReviewResult(); },
	} as unknown as NativeReviewCli;
	const result = await __testing.executeReviewControllerOperation({ operation: "start", input: JSON.stringify({ mode: "ordinary", baseRef: baseCommit, committedOnly: true }) }, cwd, native);
	assert.equal(result.operation, "start");
	assert.equal(starts.length, 1);
	assert.equal(starts[0]?.baseRef, baseCommit);
	assert.equal(starts[0]?.committedOnly, true);
});

test("ordinary START keeps today's invocation when STATUS offers no committed-range selector", async (t) => {
	const { cwd, headTree } = reviewRepository(t);
	const offeredWithoutBaseRef = cleanWorkspaceStatus(headTree, {
		kind: "execute",
		reasonCode: "fresh_target_ready",
		execute: { operation: "review.start", arguments: [{ name: "projection", value: "workspace", token: "--projection=workspace" }], preconditions: [], binding: { targetIdentity: `sha256:${"a".repeat(64)}` } },
	});
	for (const [label, target] of [["no execute transition", cleanWorkspaceStatus(headTree)], ["no base-ref", offeredWithoutBaseRef]] as const) {
		const starts: Array<Record<string, unknown>> = [];
		const native = {
			targetStatus: async () => target,
			start: async (request: Record<string, unknown>) => { starts.push(request); return startedReviewResult(); },
		} as unknown as NativeReviewCli;
		const result = await __testing.executeReviewControllerOperation({ operation: "start", input: JSON.stringify({ mode: "ordinary" }) }, cwd, native);
		assert.equal(result.operation, "start", label);
		assert.equal(starts.length, 1, label);
		assert.equal(starts[0]?.baseRef, undefined, label);
		assert.equal("committedOnly" in starts[0]!, false, label);
	}
});

test("ordinary START reports candidate-owner preparation failure as pre-native no mutation", async () => {
	let nativeStarts = 0;
	const target = {
		contract: "gentle-ai.review-integration/v2",
		applicability: "unrelated",
		action: "start",
		replayability: "not_replayable",
		targetIdentity: "a".repeat(64),
		projection: {
			schema: "gentle-ai.review-candidate-projection/v1",
			kind: "current-changes",
			projection: "workspace",
			baseTree: "b".repeat(40),
			initialReviewTree: "b".repeat(40),
			currentCandidateTree: "b".repeat(40),
			pathsDigest: "a".repeat(64),
			paths: [],
			intendedUntracked: [],
			intendedUntrackedProof: "a".repeat(64),
			initialSnapshotIdentity: "a".repeat(64),
			currentSnapshotIdentity: "a".repeat(64),
		},
		candidates: [],
		raw: { schema: "gentle-ai.review-integration.status/v5" },
	} as unknown as ReviewStatusV3;
	const native = {
		targetStatus: async () => target,
		start: async () => { nativeStarts += 1; throw new Error("native START must not run"); },
	} as unknown as NativeReviewCli;
	const candidateViews = {
		createOrReuse: () => { throw new CandidateViewError("candidate view owner preparation failed (EACCES)", "candidate-owner-preparation-failed"); },
	} as unknown as CandidateViewRegistry;
	const result = await __testing.executeReviewControllerOperation(
		{ operation: "start", input: JSON.stringify({ mode: "ordinary" }) },
		process.cwd(),
		native,
		undefined,
		candidateViews,
	);
	assert.equal(nativeStarts, 0);
	assert.equal(result.outcome, "native-operation-failed");
	assert.equal(result.mutation_outcome, "none");
	assert.deepEqual(result.diagnostics, {
		code: "candidate-owner-preparation-failed",
		message: "candidate view owner preparation failed (EACCES)",
	});

	let materializationStatusCalls = 0;
	const rawMaterializationFailure = await __testing.executeReviewControllerOperation(
		{ operation: "start", input: JSON.stringify({ mode: "ordinary" }) },
		process.cwd(),
		{
			targetStatus: async () => { materializationStatusCalls += 1; return target; },
			start: async () => { nativeStarts += 1; throw new Error("native START must not run"); },
		} as unknown as NativeReviewCli,
		undefined,
		{ createOrReuse: () => { throw new Error("candidate materialization failed"); } } as unknown as CandidateViewRegistry,
	);
	assert.equal(nativeStarts, 0);
	assert.equal(materializationStatusCalls, 1, "a pre-START materialization failure never triggers reconciliation STATUS");
	assert.equal(rawMaterializationFailure.outcome, "native-operation-failed");
	assert.equal(rawMaterializationFailure.mutation_outcome, "none");
	assert.equal(rawMaterializationFailure.next_action, "resolve-native-operation-failure");

	let statusCalls = 0;
	const afterNative = await __testing.executeReviewControllerOperation(
		{ operation: "start", input: JSON.stringify({ mode: "ordinary" }) },
		process.cwd(),
		{
			targetStatus: async () => { statusCalls += 1; return target; },
			start: async () => {
				nativeStarts += 1;
				throw new CandidateViewError("post-native candidate verification failed", "candidate-view-timeout", {
					phase: "candidate-view",
					category: "timeout",
					git_subcommand: "worktree",
					timeout_ms: 10_000,
					max_buffer_bytes: 64 * 1024 * 1024,
					message: "candidate-view Git command worktree timed out after 10000ms; inspect the candidate state before any new START",
				});
			},
		} as unknown as NativeReviewCli,
		undefined,
		null,
	);
	assert.equal(nativeStarts, 1);
	assert.equal(statusCalls, 2, "a post-native diagnostic must reconcile STATUS");
	assert.equal(afterNative.mutation_outcome, "unknown");
	assert.deepEqual(afterNative.diagnostics, {
		code: "candidate-view-timeout",
		message: "post-native candidate verification failed",
	});
});

test("retired SDD startup flag is not registered or imported", () => {
	const flags: string[] = [];
	const pi = {
		on() {},
		registerCommand() {},
		registerTool() {},
		registerFlag(name: string) { flags.push(name); },
	} as unknown as ExtensionAPI;
	createGentleAiExtension({ nativeReviewCli: null })(pi);
	assert.ok(!flags.includes("gentle-sdd-change"));
	const source = readFileSync(new URL("../extensions/gentle-ai.ts", import.meta.url), "utf8");
	assert.doesNotMatch(source, /from ["']\.\.\/lib\/sdd-preflight\.ts["']/);
});

test("agent model discovery prioritizes Judgment Day agents", (t) => {
	const root = mkdtempSync(join(tmpdir(), "gentle-pi-model-agents-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	writeMarkdown(join(root, "zeta.md"), "name: zeta\n");
	writeMarkdown(join(root, "jd-fix-agent.md"), "name: jd-fix-agent\n");
	writeMarkdown(join(root, "sdd-apply.md"), "name: sdd-apply\n");
	writeMarkdown(join(root, "alpha.md"), "name: alpha\n");
	writeMarkdown(join(root, "jd-judge-b.md"), "name: jd-judge-b\n");
	writeMarkdown(join(root, "sdd-init.md"), "name: sdd-init\n");
	writeMarkdown(join(root, "jd-judge-a.md"), "name: jd-judge-a\n");

	const discovered = __testing.listAgentsFromDir(root, "user");
	const ordered = __testing.orderDiscoverableAgents(discovered);

	assert.deepEqual(
		ordered.map((agent) => agent.name),
		[
			"jd-judge-a",
			"jd-judge-b",
			"jd-fix-agent",
			"alpha",
			"sdd-apply",
			"sdd-init",
			"zeta",
		],
	);
});

test("discoverable model agents include installed Judgment Day agents", (t) => {
	const root = mkdtempSync(join(tmpdir(), "gentle-pi-installed-agents-"));
	const previousHome = process.env.GENTLE_PI_AGENT_HOME;
	process.env.GENTLE_PI_AGENT_HOME = root;
	t.after(() => {
		if (previousHome === undefined) delete process.env.GENTLE_PI_AGENT_HOME;
		else process.env.GENTLE_PI_AGENT_HOME = previousHome;
		rmSync(root, { recursive: true, force: true });
	});
	writeMarkdown(join(root, "agents", "jd-judge-a.md"), "name: jd-judge-a\n");
	writeMarkdown(join(root, "agents", "jd-judge-b.md"), "name: jd-judge-b\n");
	writeMarkdown(join(root, "agents", "jd-fix-agent.md"), "name: jd-fix-agent\n");

	const discovered = __testing.listDiscoverableAgents(root).map((agent) => agent.name);

	assert.deepEqual(
		discovered.filter((name) => name.startsWith("jd-")),
		["jd-judge-a", "jd-judge-b", "jd-fix-agent"],
	);
});

test("per-JD-agent model assignment keeps judge-a and judge-b profiles divergent", (t) => {
	const root = mkdtempSync(join(tmpdir(), "gentle-pi-jd-diversity-"));
	const previousHome = process.env.GENTLE_PI_AGENT_HOME;
	process.env.GENTLE_PI_AGENT_HOME = root;
	t.after(() => {
		if (previousHome === undefined) delete process.env.GENTLE_PI_AGENT_HOME;
		else process.env.GENTLE_PI_AGENT_HOME = previousHome;
		rmSync(root, { recursive: true, force: true });
	});
	writeMarkdown(
		join(root, "agents", "jd-judge-a.md"),
		"---\nname: jd-judge-a\ndescription: Judgment Day judge A\n---\n\nYou are Judgment Day judge A.\n",
	);
	writeMarkdown(
		join(root, "agents", "jd-judge-b.md"),
		"---\nname: jd-judge-b\ndescription: Judgment Day judge B\n---\n\nYou are Judgment Day judge B.\n",
	);
	writeMarkdown(join(root, "agents", "jd-fix-agent.md"), "name: jd-fix-agent\n");

	applyModelConfig(root, {
		"jd-judge-a": { model: "anthropic/claude-3-7-sonnet", thinking: "high" },
		"jd-judge-b": { model: "openai/gpt-4o", thinking: "low" },
	});

	const judgeA = readFileSync(join(root, "agents", "jd-judge-a.md"), "utf8");
	assert.match(judgeA, /^model: anthropic\/claude-3-7-sonnet$/m);
	assert.match(judgeA, /^thinking: high$/m);

	const judgeB = readFileSync(join(root, "agents", "jd-judge-b.md"), "utf8");
	assert.match(judgeB, /^model: openai\/gpt-4o$/m);
	assert.match(judgeB, /^thinking: low$/m);

	const profiles = JSON.parse(
		readFileSync(join(root, "subagents.json"), "utf8"),
	);
	assert.equal(
		profiles.model_profiles["jd-judge-a"].model,
		"anthropic/claude-3-7-sonnet",
	);
	assert.equal(profiles.model_profiles["jd-judge-a"].effort, "high");
	assert.equal(
		profiles.model_profiles["jd-judge-b"].model,
		"openai/gpt-4o",
	);
	assert.equal(profiles.model_profiles["jd-judge-b"].effort, "low");
	assert.notEqual(
		profiles.model_profiles["jd-judge-a"].model,
		profiles.model_profiles["jd-judge-b"].model,
		"judge-a and judge-b must be able to run with different models in one JD run",
	);
});

// ---------------------------------------------------------------------------
// Models screen (/gentle:profiles): one table, profiles as tabs.
// ---------------------------------------------------------------------------

const SCREEN_AGENTS = ["gentle-ai-explore", "gentle-ai-verify", "gentle-ai-worker"];
const SCREEN_MODELS = ["nan/deepseek-v4-flash", "nan/glm5.3", "openai/gpt-5.5"];

function screenConfig(): AgentModelConfig {
	const config: AgentModelConfig = { orchestrator: { model: "openai-codex/gpt-6.1-sol", thinking: "max" } };
	for (const agent of SCREEN_AGENTS) config[agent] = { model: "nan/deepseek-v4-flash", thinking: "high" };
	return config;
}

function screenFile(): AgentProfilesFile {
	const file = bootstrapProfilesFile(screenConfig());
	return { ...file, profiles: { ...file.profiles, nan: { orchestrator: { model: "nan/glm5.3", thinking: "high" } } }, active: "current" };
}

type ScreenEvent = { type: "move" | "click" | "wheel"; x: number; y: number; wheelDelta?: number };

function renderScreen(
	inputs: string[] = [],
	mouse: ScreenEvent[] = [],
	results: unknown[] = [],
	options: { width?: number; rows?: number; theme?: Theme; thinkingSupport?: Record<string, ThinkingLevel[]>; notices?: string[] } = {},
): string[] {
	return __testing.routingTablePanel(
		screenConfig(),
		SCREEN_MODELS,
		SCREEN_AGENTS,
		options.width ?? 100,
		options.theme,
		options.rows ?? 24,
		inputs,
		mouse,
		results as never[],
		{ file: screenFile(), sessionBoundName: "current", thinkingSupport: options.thinkingSupport, notices: options.notices },
	);
}

/** Where a piece of text is on a rendered screen, as pointer coordinates. */
function screenAt(lines: string[], needle: string): { x: number; y: number } {
	const plain = lines.map(stripAnsi);
	const y = plain.findIndex((line) => line.includes(needle));
	assert.ok(y >= 0, `not on screen: ${needle}`);
	return { x: plain[y].indexOf(needle) + 1, y };
}

test("models screen render does not auto-apply the Gentle theme and sanitizes agent labels", () => {
	const lines = __testing.routingTablePanel({}, ["openai/gpt-5.5"], ["safe-agent\x1b[31m"], 72);
	const rendered = lines.join("\n");
	const plain = stripAnsi(rendered);
	assert.doesNotMatch(cardBody(rendered), /\x1b\[38;2;71;85;105m/);
	assert.doesNotMatch(cardBody(rendered), /\x1b\[38;2;125;211;252m/);
	assert.match(plain, /current/);
	assert.match(plain, /safe-agent\s+inherit\s+inherit/);
	assert.doesNotMatch(plain, /\[31m/);
});

test("unconfigured review lenses show a missing model rather than inherited routing", () => {
	const plain = __testing.routingTablePanel({}, ["openai/gpt-5.5"], ["review-risk", "review-refuter", "worker"], 100, undefined, 40).map(stripAnsi).join("\n");
	assert.match(plain, /review-risk\s+not configured\s+off/);
	assert.match(plain, /worker\s+inherit\s+inherit/);
	assert.match(plain, /review-refuter\s+Pi default/);
});

test("models screen fills the terminal height and keeps every line inside the frame", () => {
	const lines = renderScreen([], [], [], { width: 72, rows: 40 });
	assert.equal(lines.length, 40);
	const plain = lines.map(stripAnsi);
	assert.match(plain[0] ?? "", /^╭─+╮$/);
	assert.match(plain[39] ?? "", /^╰─+╯$/);
	for (const line of plain) assert.equal(visibleWidth(line), 72);
});

test("models screen shows profiles as tabs with their scope, the orchestrator first, and three buttons", () => {
	const plain = renderScreen().map(stripAnsi);
	assert.match(plain[1] ?? "", /current ◉★ ▾\s+nan\s+\+ New/, "tabs carry ◉ session and ★ default; ▾ opens the profile menu");
	assert.match(plain[3] ?? "", /current\s+Used in this session\. Default for new sessions\./);
	assert.match(plain[5] ?? "", /▸ Orchestrator\s+openai-codex\/gpt-6\.1-sol\s+max/);
	assert.match(plain.join("\n"), /Agent\s+Model ▾\s+Effort ▾\s+set every agent/);
	assert.match(plain.join("\n"), /\[ u · Use in this session \]  \[ d · Make default \]  \[ s · Save \]\s+Saved/);
	// The profile tabs and buttons remain available when lower-priority hints yield.
	assert.match(plain.join("\n"), /←→ profile {2}↑↓ agent {2}enter model {2}e effort {2}f fallbacks {2}t tier {2}s save {2}u use(?: {2}d default)? {2}esc close/);
	assert.doesNotMatch(plain.join("\n"), /⋯/, "no ellipsis-like glyph: it reads as cut text");
});

test("models screen agent rows grow with the terminal height", () => {
	const agents = Array.from({ length: 40 }, (_, i) => `agent-${String(i).padStart(2, "0")}`);
	const models = Array.from({ length: 60 }, (_, i) => `provider/model-${String(i).padStart(2, "0")}`);
	const table = __testing.routingTablePanel({}, models, agents, 100, undefined, 40).map(stripAnsi);
	assert.equal(table.length, 40);
	// 40 rows minus the frame, 12 fixed body rows, and two scroll indicators.
	assert.equal(table.filter((line) => /agent-\d\d\s/.test(line)).length, 24);
	assert.ok(table.some((line) => /↓ \d+ more/.test(line)));
	const card = __testing.routingTablePanel({}, models, agents, 100, undefined, 40, ["\r"]).map(stripAnsi);
	// The model card windows its options to the terminal height minus its chrome.
	assert.equal(card.filter((line) => /provider\/model-\d\d/.test(line)).length, 28);
});

test("models screen uses the Pi-provided theme when supplied", () => {
	const theme = { fg: (_color: string, text: string) => `\x1b[35m${text}\x1b[39m`, bg: (_color: string, text: string) => text } as unknown as Theme;
	assert.match(renderScreen([], [], [], { theme }).join("\n"), /\x1b\[35m/);
});

test("models screen pointer: hover uses selectedBg, and one click runs exactly one action", () => {
	const base = renderScreen();
	const hoverTheme = { fg: (_color: string, text: string) => text, bg: (color: string, text: string) => `<${color}>${text}</${color}>` } as unknown as Theme;
	const worker = screenAt(base, "gentle-ai-worker");
	const hovered = renderScreen([], [{ type: "move", ...worker }], [], { theme: hoverTheme }).join("\n");
	assert.match(hovered, /<selectedBg>\s*gentle-ai-worker/, "row hover fills with the selection background");
	assert.doesNotMatch(hovered, /toolPendingBg/, "the pending background is a shade off the terminal background");

	const model = screenAt(base, "nan/deepseek-v4-flash");
	const card = renderScreen([], [{ type: "click", x: model.x, y: worker.y }]).map(stripAnsi);
	assert.ok(card.some((line) => line.includes("Model for gentle-ai-worker")), "a click on a model opens that agent's card");
	assert.match(card[1] ?? "", /current ◉★ ▾\s+nan/, "the screen stays behind the card");
	const option = screenAt(card, "openai/gpt-5.5");
	const picked = renderScreen([], [{ type: "click", x: model.x, y: worker.y }, { type: "click", ...option }]).map(stripAnsi);
	assert.ok(picked.some((line) => /gentle-ai-worker\s+openai\/gpt-5\.5/.test(line)));
	assert.ok(picked.some((line) => /gentle-ai-explore\s+nan\/deepseek-v4-flash/.test(line)), "other agents are untouched");
	assert.ok(picked.some((line) => line.includes("● 1 unsaved")), "press and click of one click change one value once");

	const effort = screenAt(base, "high");
	const strip = renderScreen([], [{ type: "click", x: effort.x, y: worker.y }]);
	const chip = screenAt(strip, " low ");
	const efforted = renderScreen([], [{ type: "click", x: effort.x, y: worker.y }, { type: "click", ...chip }]).map(stripAnsi);
	assert.ok(efforted.some((line) => /gentle-ai-worker\s+nan\/deepseek-v4-flash\s+low/.test(line)));

	const header = screenAt(base, "Model ▾");
	const all = renderScreen([], [{ type: "click", ...header }]);
	const glm = screenAt(all, "nan/glm5.3");
	const allSet = renderScreen([], [{ type: "click", ...header }, { type: "click", ...glm }]).map(stripAnsi);
	assert.equal(allSet.filter((line) => /gentle-ai-\w+\s+nan\/glm5\.3\s/.test(line)).length, 3, "Model ▾ sets every agent");
	assert.ok(allSet.some((line) => /Orchestrator\s+openai-codex/.test(line)), "and never the orchestrator");

	const outside = renderScreen([], [{ type: "click", x: model.x, y: worker.y }, { type: "click", x: 3, y: 21 }]).map(stripAnsi);
	assert.ok(!outside.some((line) => line.includes("Model for")), "a click outside a card closes it");

	const results: Array<{ type: string; name?: string; saveFirst?: AgentModelConfig }> = [];
	renderScreen([], [{ type: "click", ...screenAt(base, "[ u · Use in this session ]") }], results);
	renderScreen([], [{ type: "click", ...screenAt(base, "[ d · Make default ]") }], results);
	renderScreen([], [{ type: "click", ...screenAt(base, " nan ") }], results);
	assert.deepEqual(results.map((result) => result.type), ["use-session", "apply-global", "load"]);

	const menu = renderScreen([], [{ type: "click", ...screenAt(base, "▾") }]);
	const renamed: Array<{ type: string }> = [];
	renderScreen([], [{ type: "click", ...screenAt(base, "▾") }, { type: "click", ...screenAt(menu, "Rename") }], renamed);
	assert.equal(renamed[0]?.type, "rename");

	const newMenu = renderScreen([], [{ type: "click", ...screenAt(base, "+ New") }]);
	const created: Array<{ type: string }> = [];
	renderScreen([], [{ type: "click", ...screenAt(base, "+ New") }, { type: "click", ...screenAt(newMenu, "From what's running now") }], created);
	assert.deepEqual(created.map((result) => result.type), ["create-live"]);
});

test("models screen still asks before creating a profile with unsaved changes", () => {
	const base = renderScreen();
	const worker = screenAt(base, "gentle-ai-worker");
	const model = screenAt(base, "nan/deepseek-v4-flash");
	const card = renderScreen([], [{ type: "click", x: model.x, y: worker.y }]);
	const option = screenAt(card, "openai/gpt-5.5");
	const edit = [{ type: "click" as const, x: model.x, y: worker.y }, { type: "click" as const, ...option }];
	const newMenu = renderScreen(["n"]);
	const create = [...edit, { type: "click" as const, ...screenAt(base, "+ New") }, { type: "click" as const, ...screenAt(newMenu, "From what's running now") }];
	const confirm = renderScreen([], create);
	assert.ok(confirm.map(stripAnsi).some((line) => line.includes("current has 1 unsaved change.")));
	for (const [button, expected, saved] of [
		["[ Save and switch ]", "create-live", "openai/gpt-5.5"],
		["[ Discard ]", "create-live", undefined],
		["[ Stay ]", undefined, undefined],
	] as const) {
		const results: Array<{ type: string; saveFirst?: AgentModelConfig }> = [];
		renderScreen([], [...create, { type: "click", ...screenAt(confirm, button) }], results);
		assert.equal(results[0]?.type, expected);
		assert.equal(results[0]?.saveFirst?.["gentle-ai-worker"]?.model, saved);
	}
});

test("models screen keys: esc closes on the first press with unsaved edits, and each key means one thing", () => {
	const closed: Array<{ type: string }> = [];
	renderScreen(["j", "j", "j", "\r", "g", "l", "m", "\r", "\x1b"], [], closed);
	assert.deepEqual(closed.map((result) => result.type), ["close"]);

	const saved: Array<{ type: string }> = [];
	renderScreen(["s"], [], saved);
	assert.deepEqual(saved, [], "s with nothing to save is a no-op");
	assert.match(profilesPanelFooter(renderScreen(["s"]).map(stripAnsi).join("\n")), /Nothing to save\./);
	const keyed: Array<{ type: string }> = [];
	for (const key of ["u", "d", "\x1b[C"]) renderScreen([key], [], keyed);
	assert.deepEqual(keyed.map((result) => result.type), ["use-session", "apply-global", "load"]);

	// Terminals using the kitty keyboard protocol send letters as escape
	// sequences: "e" arrives as \x1b[101u and must still open the effort row.
	assert.ok(renderScreen(["\x1b[101u"]).map(stripAnsi).some((line) => line.includes("Effort for the orchestrator")));
	const kittyKeyed: Array<{ type: string }> = [];
	renderScreen(["\x1b[117u"], [], kittyKeyed); // u
	assert.deepEqual(kittyKeyed.map((result) => result.type), ["use-session"]);
});

test("models screen fits narrow terminals without cutting text", () => {
	for (const width of [60, 70, 80, 90]) {
		for (const keys of [[], ["e"], ["\r"], ["m"], ["n"]]) {
			const plain = renderScreen(keys, [], [], { width, rows: 24 }).map(stripAnsi);
			assert.equal(plain.filter((line) => visibleWidth(line) !== width).length, 0, `${width} ${keys}`);
			const cut = plain.filter((line) => line.replace("Custom model id…", "").includes("…") && !/openai-codex|deepseek|glm/.test(line));
			assert.deepEqual(cut, [], `${width} ${keys}`);
		}
	}
	const narrow = renderScreen([], [], [], { width: 60 }).map(stripAnsi).join("\n");
	assert.match(narrow, /\[ u · Use here \]  \[ d · Default \]  \[ s · Save \]/, "short labels when the full ones do not fit");
});

test("models screen offers only the effort levels each model supports and shows where Pi lands the rest", async () => {
	const thinkingSupport = {
		"nan/deepseek-v4-flash": ["off", "minimal", "low", "medium", "high"],
		"openai-codex/gpt-6.1-sol": ["off", "minimal", "low", "medium", "high", "xhigh"],
	} satisfies Record<string, ThinkingLevel[]>;
	const table = renderScreen([], [], [], { thinkingSupport }).map(stripAnsi);
	assert.ok(table.some((line) => /Orchestrator\s+openai-codex\/gpt-6\.1-sol\s+max → xhigh/.test(line)));
	const card = renderScreen(["j", "j", "e"], [], [], { thinkingSupport }).map(stripAnsi);
	assert.ok(card.some((line) => line.includes("Levels nan/deepseek-v4-flash supports.")));
	const chips = card.find((line) => line.includes("inherit") && line.includes("off")) ?? "";
	assert.match(chips, /\[high\]/);
	assert.doesNotMatch(chips, /xhigh|max/);

	const ctx = { modelRegistry: { getAvailable: async () => [
		{ provider: "openai", id: "alpha" },
		{ provider: "nan", id: "chat", reasoning: false },
		{ provider: "nan", id: "think", reasoning: true },
		{ provider: "openai", id: "deep", reasoning: true, thinkingLevelMap: { xhigh: "xhigh", max: null } },
	] } } as unknown as ExtensionContext;
	const support = await __testing.piThinkingSupport(ctx);
	assert.equal(support["openai/alpha"], undefined, "no reasoning flag: unknown, every level offered");
	assert.deepEqual(support["nan/chat"], ["off"]);
	assert.deepEqual(support["nan/think"], ["off", "minimal", "low", "medium", "high"]);
	assert.deepEqual(support["openai/deep"], ["off", "minimal", "low", "medium", "high", "xhigh"]);
});

test("models screen lists configuration problems under the profile name without cutting them", () => {
	const notices = [
		"The local pin file /home/user/project/.git/gentle-ai/profile-pin.json is not a valid pin and is ignored. Fix or remove it.",
		'Profile key "sdd-design" matches no agent configured in gentle-shell, so it is ignored at launch.',
	];
	const plain = renderScreen([], [], [], { width: 80, notices }).map(stripAnsi);
	assert.ok(plain.some((line) => line.includes('⚠ Profile key "sdd-design"')));
	assert.ok(!plain.some((line) => line.includes("…")));
});

test("guarded command confirmation emits a generic correlated permission lifecycle", async () => {
	type ToolCallHandler = (
		event: { toolName: string; input: unknown },
		ctx: ExtensionContext,
	) => Promise<ToolCallEventResult | undefined>;
	type PermissionEvent = {
		channel: string;
		data: {
			requestId: string;
			state: "waiting" | "approved" | "denied";
			source: "tool_call";
			message: string;
			toolName: "bash";
		};
	};
	type HerdrBlockedEvent = {
		channel: "herdr:blocked";
		data: { active: boolean; label?: string };
	};
	type EmittedEvent = PermissionEvent | HerdrBlockedEvent;
	const handlers = new Map<string, ToolCallHandler>();
	const emitted: EmittedEvent[] = [];
	const sequence: string[] = [];
	const confirmation = confirmationObserver();
	let confirm!: () => Promise<boolean>;
	const pi = {
		on(name: string, handler: ToolCallHandler) {
			handlers.set(name, handler);
		},
		events: {
			emit(channel: string, data: EmittedEvent["data"]) {
				sequence.push(
					channel === "herdr:blocked"
						? `herdr:${"active" in data && data.active ? "active" : "inactive"}`
						: `event:${"state" in data ? data.state : "unknown"}`,
				);
				emitted.push({ channel, data } as EmittedEvent);
			},
		},
		registerCommand() {},
		registerTool() {},
	} as unknown as ExtensionAPI;
	createGentleAiExtension({ processEnv: { GENTLE_PI_AGENTS_CHILD: "0" }, nativeReviewCli: null })(pi);
	const toolCall = handlers.get("tool_call");
	assert.equal(typeof toolCall, "function");
	const cwd = mkdtempSync(join(tmpdir(), "gentle-pi-permission-request-"));
	try {
		const ctx = {
			cwd,
			hasUI: true,
			ui: {
				confirm: async () => {
					sequence.push("confirm");
					confirmation.observe();
					return confirm();
				},
			},
		} as unknown as ExtensionContext;
		let resolveConfirmation!: (approved: boolean) => void;
		confirm = () => new Promise<boolean>((resolve) => { resolveConfirmation = resolve; });
		const denied = toolCall!({
			toolName: "bash",
			input: { command: "git rebase main --secret-command-content" },
		}, ctx);

		await confirmation.waitFor(1);
		assert.equal(emitted[0].channel, "pi-permission-system:permission-request");
		assert.equal(emitted[0].data.state, "waiting");
		assert.deepEqual(emitted[1], {
			channel: "herdr:blocked",
			data: { active: true, label: "Guarded command confirmation" },
		});
		assert.deepEqual(sequence, ["event:waiting", "herdr:active", "confirm"]);
		const deniedRequestId = emitted[0].data.requestId;
		assert.match(deniedRequestId, /^[0-9a-f-]{36}$/);
		assert.deepEqual(emitted[0].data, {
			requestId: deniedRequestId,
			state: "waiting",
			source: "tool_call",
			message: "Gentle AI safety policy requires confirmation for this tool call.",
			toolName: "bash",
		});
		assert.equal(Object.keys(emitted[0].data).includes("command"), false);
		assert.equal(Object.keys(emitted[0].data).includes("preview"), false);
		assert.doesNotMatch(JSON.stringify(emitted), /secret-command-content|git rebase/);

		resolveConfirmation(false);
		assert.deepEqual(await denied, {
			block: true,
			reason: "Gentle AI safety policy blocked the command because it was not confirmed.",
		});
		assert.deepEqual(emitted[2], {
			channel: "pi-permission-system:permission-request",
			data: {
				requestId: deniedRequestId,
				state: "denied",
				source: "tool_call",
				message: "Gentle AI safety policy requires confirmation for this tool call.",
				toolName: "bash",
			},
		});
		assert.deepEqual(emitted[3], {
			channel: "herdr:blocked",
			data: { active: false },
		});
		assert.deepEqual(sequence, ["event:waiting", "herdr:active", "confirm", "event:denied", "herdr:inactive"]);

		emitted.length = 0;
		sequence.length = 0;
		confirm = async () => true;
		assert.equal(await toolCall!({ toolName: "bash", input: { command: "git rebase main" } }, ctx), undefined);
		assert.equal(emitted.length, 4);
		assert.equal(emitted[0].data.state, "waiting");
		assert.deepEqual(emitted[1], {
			channel: "herdr:blocked",
			data: { active: true, label: "Guarded command confirmation" },
		});
		assert.equal(emitted[2].data.state, "approved");
		assert.equal(emitted[0].data.requestId, emitted[2].data.requestId);
		assert.notEqual(emitted[0].data.requestId, deniedRequestId);
		assert.deepEqual(emitted[3], {
			channel: "herdr:blocked",
			data: { active: false },
		});
		assert.deepEqual(sequence, ["event:waiting", "herdr:active", "confirm", "event:approved", "herdr:inactive"]);

		emitted.length = 0;
		sequence.length = 0;
		const confirmationError = new Error("confirmation unavailable");
		confirm = async () => { throw confirmationError; };
		await assert.rejects(
			toolCall!({ toolName: "bash", input: { command: "git rebase main" } }, ctx),
			(error) => error === confirmationError,
		);
		assert.equal(emitted.length, 4);
		assert.equal(emitted[0].data.state, "waiting");
		assert.deepEqual(emitted[1], {
			channel: "herdr:blocked",
			data: { active: true, label: "Guarded command confirmation" },
		});
		assert.equal(emitted[2].data.state, "denied");
		assert.equal(emitted[0].data.requestId, emitted[2].data.requestId);
		assert.deepEqual(emitted[3], {
			channel: "herdr:blocked",
			data: { active: false },
		});
		assert.deepEqual(sequence, ["event:waiting", "herdr:active", "confirm", "event:denied", "herdr:inactive"]);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("concurrent guarded confirmations coalesce the Herdr lifecycle per extension instance", async () => {
	type ToolCallHandler = (
		event: { toolName: string; input: unknown },
		ctx: ExtensionContext,
	) => Promise<ToolCallEventResult | undefined>;
	type EmittedEvent = {
		channel: string;
		data: {
			requestId?: string;
			state?: "waiting" | "approved" | "denied";
			active?: boolean;
			label?: string;
		};
	};
	const createHarness = () => {
		const handlers = new Map<string, ToolCallHandler>();
		const emitted: EmittedEvent[] = [];
		const confirmation = confirmationObserver();
		const confirmations: Array<(approved: boolean) => void> = [];
		const pi = {
			on(name: string, handler: ToolCallHandler) {
				handlers.set(name, handler);
			},
			events: { emit(channel: string, data: EmittedEvent["data"]) { emitted.push({ channel, data }); } },
			registerCommand() {},
			registerTool() {},
		} as unknown as ExtensionAPI;
		createGentleAiExtension({ processEnv: { GENTLE_PI_AGENTS_CHILD: "0" }, nativeReviewCli: null })(pi);
		return { handlers, emitted, confirmations, confirmation };
	};
	const first = createHarness();
	const second = createHarness();
	const cwd = mkdtempSync(join(tmpdir(), "gentle-pi-permission-concurrent-"));
	try {
		const context = (confirmations: Array<(approved: boolean) => void>) => ({
			cwd,
			hasUI: true,
			ui: {
				confirm: async () => new Promise<boolean>((resolve) => {
					confirmations.push(resolve);
					(confirmations === first.confirmations ? first : second).confirmation.observe();
				}),
			},
		} as unknown as ExtensionContext);
		const firstRequest = first.handlers.get("tool_call")!({ toolName: "bash", input: { command: "git rebase main" } }, context(first.confirmations));
		const secondRequest = first.handlers.get("tool_call")!({ toolName: "bash", input: { command: "git rebase main --another-command" } }, context(first.confirmations));
		await first.confirmation.waitFor(2);
		assert.deepEqual(first.emitted.map(({ channel, data }) => ({ channel, state: data.state, active: data.active })), [
			{ channel: "pi-permission-system:permission-request", state: "waiting", active: undefined },
			{ channel: "herdr:blocked", state: undefined, active: true },
			{ channel: "pi-permission-system:permission-request", state: "waiting", active: undefined },
		]);
		assert.equal(first.confirmations.length, 2);
		const waitingEvents = first.emitted.filter(({ channel, data }) => channel === "pi-permission-system:permission-request" && data.state === "waiting");
		assert.notEqual(waitingEvents[0]?.data.requestId, waitingEvents[1]?.data.requestId);

		first.confirmations[0]!(false);
		assert.deepEqual(await firstRequest, {
			block: true,
			reason: "Gentle AI safety policy blocked the command because it was not confirmed.",
		});
		assert.deepEqual(first.emitted.map(({ channel, data }) => ({ channel, state: data.state, active: data.active })), [
			{ channel: "pi-permission-system:permission-request", state: "waiting", active: undefined },
			{ channel: "herdr:blocked", state: undefined, active: true },
			{ channel: "pi-permission-system:permission-request", state: "waiting", active: undefined },
			{ channel: "pi-permission-system:permission-request", state: "denied", active: undefined },
		]);

		const independentRequest = second.handlers.get("tool_call")!({ toolName: "bash", input: { command: "git rebase main --independent-command" } }, context(second.confirmations));
		await second.confirmation.waitFor(1);
		assert.equal(second.emitted.filter(({ channel }) => channel === "herdr:blocked").length, 1);
		assert.equal(second.emitted.find(({ channel }) => channel === "herdr:blocked")?.data.active, true);
		assert.equal(second.confirmations.length, 1);

		first.confirmations[1]!(true);
		assert.equal(await secondRequest, undefined);
		assert.equal(first.emitted.filter(({ channel, data }) => channel === "herdr:blocked" && data.active === false).length, 1);
		second.confirmations[0]!(true);
		assert.equal(await independentRequest, undefined);
		assert.deepEqual(second.emitted.map(({ channel, data }) => ({ channel, state: data.state, active: data.active })), [
			{ channel: "pi-permission-system:permission-request", state: "waiting", active: undefined },
			{ channel: "herdr:blocked", state: undefined, active: true },
			{ channel: "pi-permission-system:permission-request", state: "approved", active: undefined },
			{ channel: "herdr:blocked", state: undefined, active: false },
		]);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});


for (const channel of ["rpiv:ask-user:blocked", "gentle-pi:ask-user-question:blocked"]) {
test(`${channel} emits only a private, balanced Herdr projection`, () => {
	type HerdrBlockedEvent = { active: boolean; label?: string };
	const eventHandlers = new Map<string, (data: unknown) => void>();
	const published: Array<{ channel: string; data: unknown }> = [];
	const herdrEvents: HerdrBlockedEvent[] = [];
	const pi = {
		on() {},
		events: {
			emit(channel: string, data: unknown) {
				published.push({ channel, data });
				if (channel === "herdr:blocked") herdrEvents.push(data as HerdrBlockedEvent);
				const handler = eventHandlers.get(channel);
				if (handler) handler(data);
			},
			on(channel: string, handler: (data: unknown) => void) {
				eventHandlers.set(channel, handler);
				return () => eventHandlers.delete(channel);
			},
		},
		registerCommand() {},
		registerTool() {},
	} as unknown as ExtensionAPI;
	createGentleAiExtension({ nativeReviewCli: null })(pi);
	const privateHostDiscovery = new Set(["gentle:yolo:host-ui", "gentle:rdd:host-ui", "gentle:desktop:profiles-service", "gentle:desktop:review-service", "gentle:desktop:status-service", "gentle:desktop:background-subagents-service"]);
	for (const channel of privateHostDiscovery) assert.equal(eventHandlers.has(channel), true);
	assert.deepEqual([...eventHandlers.keys()].filter(name => !privateHostDiscovery.has(name)).sort(), [
		"gentle-pi:ask-user-choice:blocked", "gentle-pi:ask-user-question:blocked", "rpiv:ask-user:blocked",
	], "only the original three blocked channels remain besides the known private host adapters");
	assert.deepEqual(published, [], "registering host discovery emits no public event or private payload");
	assert.equal(eventHandlers.has("gentle-pi:ask-user-choice:blocked"), true);
	assert.equal(eventHandlers.has("rpiv:ask-user:blocked"), true);
	assert.equal(eventHandlers.has("gentle-pi:ask-user-question:blocked"), true);

	const source = {
		active: true,
		question: "private questionnaire text",
		answer: "private questionnaire answer",
		path: "/private/questionnaire-path",
		command: "private questionnaire command",
		arbitrary: { nested: "private questionnaire field" },
	};
	for (const discoveryChannel of privateHostDiscovery) {
		eventHandlers.get(discoveryChannel)!(source);
	}
	assert.deepEqual(published, [], "private discovery ignores questionnaire data instead of relaying it");
	assert.deepEqual(herdrEvents, []);
	pi.events.emit(channel, source);
	assert.strictEqual(published[0]?.data, source, "the questionnaire event remains the source event");
	assert.deepEqual(herdrEvents, [{ active: true, label: "Questionnaire awaiting input" }]);
	assert.doesNotMatch(JSON.stringify(herdrEvents), /private questionnaire|questionnaire-path/i);
	assert.deepEqual(published.filter(event => event.channel !== channel), [
		{ channel: "herdr:blocked", data: { active: true, label: "Questionnaire awaiting input" } },
	], "host discovery adds no new public projection or sensitive-content leakage");

	pi.events.emit(channel, { active: true, duplicate: true });
	pi.events.emit(channel, { active: "true" });
	pi.events.emit(channel, { active: null });
	pi.events.emit(channel, []);
	pi.events.emit(channel, null);
	pi.events.emit("rpiv:ask-user:other", { active: false });
	assert.deepEqual(herdrEvents, [{ active: true, label: "Questionnaire awaiting input" }]);

	pi.events.emit(channel, { active: false });
	pi.events.emit(channel, { active: false, duplicate: true });
	pi.events.emit(channel, { active: true });
	pi.events.emit(channel, { active: false });
	assert.deepEqual(herdrEvents, [
		{ active: true, label: "Questionnaire awaiting input" },
		{ active: false },
		{ active: true, label: "Questionnaire awaiting input" },
		{ active: false },
	]);
});

}

test("Herdr preserves the initial label and balanced edges across overlapping sources", async () => {
	type ToolCallHandler = (
		event: { toolName: string; input: unknown },
		ctx: ExtensionContext,
	) => Promise<ToolCallEventResult | undefined>;
	type HerdrBlockedEvent = { active: boolean; label?: string };
	const createHarness = () => {
		const handlers = new Map<string, ToolCallHandler>();
		const eventHandlers = new Map<string, (data: unknown) => void>();
		const herdrEvents: HerdrBlockedEvent[] = [];
		const confirmation = confirmationObserver();
		const confirmations: Array<(approved: boolean) => void> = [];
		const pi = {
			on(name: string, handler: ToolCallHandler) {
				handlers.set(name, handler);
			},
			events: {
				emit(channel: string, data: unknown) {
					if (channel === "herdr:blocked") herdrEvents.push(data as HerdrBlockedEvent);
					const handler = eventHandlers.get(channel);
					if (handler) handler(data);
				},
				on(channel: string, handler: (data: unknown) => void) {
					eventHandlers.set(channel, handler);
					return () => eventHandlers.delete(channel);
				},
			},
			registerCommand() {},
			registerTool() {},
		} as unknown as ExtensionAPI;
		createGentleAiExtension({ processEnv: { GENTLE_PI_AGENTS_CHILD: "0" }, nativeReviewCli: null })(pi);
		const context = {
			cwd: process.cwd(),
			hasUI: true,
			ui: {
				confirm: async () => new Promise<boolean>((resolve) => { confirmations.push(resolve); confirmation.observe(); }),
			},
		} as unknown as ExtensionContext;
		return { confirmations, confirmation, context, herdrEvents, pi, toolCall: handlers.get("tool_call")! };
	};

	const guardedFirst = createHarness();
	const guardedRequest = guardedFirst.toolCall(
		{ toolName: "bash", input: { command: "git rebase main" } },
		guardedFirst.context,
	);
	await guardedFirst.confirmation.waitFor(1);
	guardedFirst.pi.events.emit("rpiv:ask-user:blocked", { active: true });
	guardedFirst.confirmations[0]!(true);
	assert.equal(await guardedRequest, undefined);
	assert.deepEqual(guardedFirst.herdrEvents, [
		{ active: true, label: "Guarded command confirmation" },
	]);
	guardedFirst.pi.events.emit("rpiv:ask-user:blocked", { active: false });
	assert.deepEqual(guardedFirst.herdrEvents, [
		{ active: true, label: "Guarded command confirmation" },
		{ active: false },
	]);

	// Each event channel is independent, even when native and legacy producers overlap.
	const channels = ["gentle-pi:ask-user-question:blocked", "rpiv:ask-user:blocked", "gentle-pi:ask-user-choice:blocked"];
	for (const lastChannel of channels) {
		const overlap = createHarness();
		for (const channel of channels) overlap.pi.events.emit(channel, { active: true });
		const request = overlap.toolCall(
			{ toolName: "bash", input: { command: "git rebase main" } }, overlap.context,
		);
		await overlap.confirmation.waitFor(1);
		for (const channel of channels.filter((channel) => channel !== lastChannel)) {
			overlap.pi.events.emit(channel, { active: false });
			overlap.pi.events.emit(channel, { active: false });
		}
		overlap.confirmations[0]!(false);
		await request;
		assert.deepEqual(overlap.herdrEvents, [{ active: true, label: "Questionnaire awaiting input" }]);
		overlap.pi.events.emit(lastChannel, { active: false });
		assert.deepEqual(overlap.herdrEvents, [
			{ active: true, label: "Questionnaire awaiting input" }, { active: false },
		]);
	}

	const questionnaireFirst = createHarness();
	questionnaireFirst.pi.events.emit("rpiv:ask-user:blocked", { active: true });
	const questionnaireRequest = questionnaireFirst.toolCall(
		{ toolName: "bash", input: { command: "git rebase main" } },
		questionnaireFirst.context,
	);
	await questionnaireFirst.confirmation.waitFor(1);
	questionnaireFirst.pi.events.emit("rpiv:ask-user:blocked", { active: false });
	questionnaireFirst.confirmations[0]!(false);
	await questionnaireRequest;
	assert.deepEqual(questionnaireFirst.herdrEvents, [
		{ active: true, label: "Questionnaire awaiting input" },
		{ active: false },
	]);
});

test("closed choice blockers retain the visible choice label through guarded-confirmation overlap", async () => {
	type ToolCallHandler = (
		event: { toolName: string; input: unknown },
		ctx: ExtensionContext,
	) => Promise<ToolCallEventResult | undefined>;
	type HerdrBlockedEvent = { active: boolean; label?: string };
	const handlers = new Map<string, ToolCallHandler>();
	const eventHandlers = new Map<string, (data: unknown) => void>();
	const herdrEvents: HerdrBlockedEvent[] = [];
	const choiceEvents: Array<{ active: boolean }> = [];
	const confirmation = confirmationObserver();
	const confirmations: Array<(approved: boolean) => void> = [];
	const pi = {
		on(name: string, handler: ToolCallHandler) {
			handlers.set(name, handler);
		},
		events: {
			emit(channel: string, data: unknown) {
				if (channel === "herdr:blocked") herdrEvents.push(data as HerdrBlockedEvent);
				if (channel === "gentle-pi:ask-user-choice:blocked") choiceEvents.push(data as { active: boolean });
				eventHandlers.get(channel)?.(data);
			},
			on(channel: string, handler: (data: unknown) => void) {
				eventHandlers.set(channel, handler);
				return () => eventHandlers.delete(channel);
			},
		},
		registerCommand() {},
		registerTool() {},
	} as unknown as ExtensionAPI;
	createGentleAiExtension({ processEnv: { GENTLE_PI_AGENTS_CHILD: "0" }, nativeReviewCli: null })(pi);
	assert.equal(eventHandlers.has("gentle-pi:ask-user-choice:blocked"), true);

	for (const malformed of [null, [], {}, { active: "true" }]) {
		pi.events.emit("gentle-pi:ask-user-choice:blocked", malformed);
	}
	assert.deepEqual(herdrEvents, []);
	choiceEvents.length = 0;
	pi.events.emit("gentle-pi:ask-user-choice:blocked", { active: true });
	assert.deepEqual(choiceEvents, [{ active: true }]);
	assert.deepEqual(herdrEvents, [{ active: true, label: "Choice awaiting input" }]);

	const guardedRequest = handlers.get("tool_call")!(
		{ toolName: "bash", input: { command: "git rebase main" } },
		{
			cwd: process.cwd(),
			hasUI: true,
			ui: {
				confirm: async () => new Promise<boolean>((resolve) => { confirmations.push(resolve); confirmation.observe(); }),
			},
		} as unknown as ExtensionContext,
	);
	await confirmation.waitFor(1);
	assert.equal(confirmations.length, 1);
	assert.deepEqual(herdrEvents, [{ active: true, label: "Choice awaiting input" }]);

	pi.events.emit("gentle-pi:ask-user-choice:blocked", { active: false });
	assert.deepEqual(choiceEvents, [{ active: true }, { active: false }]);
	assert.deepEqual(herdrEvents, [
		{ active: true, label: "Choice awaiting input" },
	]);
	assert.equal(herdrEvents.some((event) => event.active === false), false);

	confirmations[0]!(true);
	assert.equal(await guardedRequest, undefined);
	assert.deepEqual(herdrEvents, [
		{ active: true, label: "Choice awaiting input" },
		{ active: false },
	]);
});

test("permission lifecycle is inactive for unguarded and headless commands", async () => {
	type ToolCallHandler = (
		event: { toolName: string; input: unknown },
		ctx: ExtensionContext,
	) => Promise<ToolCallEventResult | undefined>;
	const handlers = new Map<string, ToolCallHandler>();
	const emitted: unknown[] = [];
	let confirmations = 0;
	const pi = {
		on(name: string, handler: ToolCallHandler) {
			handlers.set(name, handler);
		},
		events: { emit(_channel: string, data: unknown) { emitted.push(data); } },
		registerCommand() {},
		registerTool() {},
	} as unknown as ExtensionAPI;
	createGentleAiExtension({ processEnv: { GENTLE_PI_AGENTS_CHILD: "0" }, nativeReviewCli: null })(pi);
	const toolCall = handlers.get("tool_call");
	assert.equal(typeof toolCall, "function");
	const cwd = mkdtempSync(join(tmpdir(), "gentle-pi-permission-headless-"));
	try {
		const confirm = async () => {
			confirmations += 1;
			return true;
		};
		assert.equal(await toolCall!({ toolName: "bash", input: { command: "echo safe --secret-command-content" } }, {
			cwd,
			hasUI: false,
			ui: { confirm },
		} as unknown as ExtensionContext), undefined);
		assert.deepEqual(await toolCall!({ toolName: "bash", input: { command: "git rebase main" } }, {
			cwd,
			hasUI: false,
			ui: { confirm },
		} as unknown as ExtensionContext), {
			block: true,
			reason: "Gentle AI safety policy requires interactive confirmation before this command.",
		});
		assert.equal(confirmations, 0);
		assert.deepEqual(emitted, []);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});
test("registered Gentle Review capture tools name the lens they run", () => {
	const tools = registeredGentleTools();
	const binding = (lens: string) => JSON.stringify({ name: "reviewer_result", captureOperation: "review.capture-result", arguments: [], artifactSubject: { lens } });
	const single = tools.get("gentle_review_capture")!.renderCall({ lineageId: "l", collectBinding: binding("review-risk") }, lifecycleTheme, lifecycleContext({ executionStarted: true }));
	assert.equal(cardTitle(renderComponent(single)), "🌹 rdd running · capture · risk");
	const bare = tools.get("gentle_review_capture")!.renderCall({ lineageId: "l", collectBinding: "{not json" }, lifecycleTheme, lifecycleContext({ executionStarted: true }));
	assert.equal(cardTitle(renderComponent(bare)), "🌹 rdd running · capture");
	const group = tools.get("gentle_review_capture_group")!.renderCall(
		{ lineageId: "l", collectBindings: [binding("review-risk"), binding("review-resilience"), binding("review-readability"), binding("review-reliability")] },
		lifecycleTheme,
		lifecycleContext({ executionStarted: true }),
	);
	assert.equal(cardTitle(renderComponent(group)), "🌹 rdd running · capture group · risk · resilience · readability · reliability");
});

test("bash tool_call confirms a late guarded npm publish and denies on non-approval", async () => {
	type ToolCallHandler = (
		event: { toolName: string; input: unknown },
		ctx: ExtensionContext,
	) => Promise<ToolCallEventResult | undefined>;

	const confirmArgs: Array<[string, string]> = [];
	const handlers = new Map<string, ToolCallHandler>();
	const pi = {
		on(name: string, handler: ToolCallHandler) {
			handlers.set(name, handler);
		},
		events: { emit() {} },
		registerCommand() {},
		registerTool() {},
	} as unknown as ExtensionAPI;
	createGentleAiExtension({ nativeReviewCli: null })(pi);
	const toolCall = handlers.get("tool_call");
	assert.equal(typeof toolCall, "function");

	const configHome = mkdtempSync(join(tmpdir(), "gentle-pi-guard-confirm-"));
	const ctx = {
		cwd: process.cwd(),
		hasUI: true,
		ui: {
			confirm: async (title: string, message: string) => {
				confirmArgs.push([title, message]);
				return false;
			},
		},
	} as unknown as ExtensionContext;

	const prefix = "noise ".repeat(80);
	const command = `${prefix}npm publish --tag beta`;
	const previousConfigHome = process.env.GENTLE_PI_CONFIG_HOME;
	process.env.GENTLE_PI_CONFIG_HOME = configHome;
	try {
		const result = await toolCall!({ toolName: "bash", input: { command } }, ctx);
		assert.deepEqual(result, {
			block: true,
			reason:
				"Gentle AI safety policy blocked the command because it was not confirmed.",
		});
	} finally {
		if (previousConfigHome === undefined) delete process.env.GENTLE_PI_CONFIG_HOME;
		else process.env.GENTLE_PI_CONFIG_HOME = previousConfigHome;
		rmSync(configHome, { recursive: true, force: true });
	}

	assert.equal(confirmArgs.length, 1, "guard asks exactly one confirmation before denying");
	const [title, preview] = confirmArgs[0];
	assert.equal(title, "Allow guarded npm publish?");
	assert.match(preview, /npm publish --tag beta/);
	assert.ok(preview.startsWith("…"), "preview elides leading context near a late match");
});

test("bash tool_call confirms every compound action and centers a long git -C push", async () => {
	type ToolCallHandler = (
		event: { toolName: string; input: unknown },
		ctx: ExtensionContext,
	) => Promise<ToolCallEventResult | undefined>;
	const confirmArgs: Array<[string, string]> = [];
	const handlers = new Map<string, ToolCallHandler>();
	const pi = {
		on(name: string, handler: ToolCallHandler) { handlers.set(name, handler); },
		events: { emit() {} },
		registerCommand() {},
		registerTool() {},
	} as unknown as ExtensionAPI;
	createGentleAiExtension({ nativeReviewCli: null })(pi);
	const toolCall = handlers.get("tool_call");
	assert.equal(typeof toolCall, "function");

	const configHome = mkdtempSync(join(tmpdir(), "gentle-pi-guard-compound-"));
	const previousConfigHome = process.env.GENTLE_PI_CONFIG_HOME;
	process.env.GENTLE_PI_CONFIG_HOME = configHome;
	try {
		const command = `git -C /${"very-long-path/".repeat(30)} push origin main && npm publish --tag beta`;
		const result = await toolCall!({ toolName: "bash", input: { command } }, {
			cwd: process.cwd(),
			hasUI: true,
			ui: { confirm: async (title: string, message: string) => (confirmArgs.push([title, message]), false) },
		} as unknown as ExtensionContext);
		assert.deepEqual(result, {
			block: true,
			reason: "Gentle AI safety policy blocked the command because it was not confirmed.",
		});
	} finally {
		if (previousConfigHome === undefined) delete process.env.GENTLE_PI_CONFIG_HOME;
		else process.env.GENTLE_PI_CONFIG_HOME = previousConfigHome;
		rmSync(configHome, { recursive: true, force: true });
	}

	assert.equal(confirmArgs.length, 1);
	const [title, preview] = confirmArgs[0];
	assert.equal(title, "Allow guarded actions: git push; npm publish?");
	assert.match(preview, /push origin main && npm publish --tag beta/);
	assert.ok(preview.startsWith("…"));
});
// /gentle:profiles reopens its panel after actions that finish the interaction,
// so a test that applies once must confirm on the first visit and close on the
// next, or the panel and the action loop feed each other forever.
type ScreenPanel = { handleInput(data: string): void; render(width: number): string[] };

/** The profile the models screen shows, read from the line under the tabs. */
function shownProfile(panel: ScreenPanel): string {
	const line = stripAnsi(renderComponent(panel)).split("\n")[3] ?? "";
	return line.replace(/^│\s*/, "").split(/\s{3}|\s*│/)[0]?.trim() ?? "";
}

/** The profile names on the tab line, in order. */
function tabNames(panel: ScreenPanel): string[] {
	const line = stripAnsi(renderComponent(panel)).split("\n")[1] ?? "";
	return line
		.replace(/^│/, "")
		.replace(/│\s*$/, "")
		.split(/\s{2,}/)
		.map((token) => token.trim())
		.filter((token) => token !== "" && token !== "+ New" && token !== "‹" && token !== "›")
		.map((token) => token.split(" ")[0] ?? "");
}

/**
 * Drives the models screen to a profile (a clean tab switch redraws the open
 * screen in place), presses `key` on it, and closes the screen on every later
 * visit. Without a name it acts on the first tab, the profile the old list
 * opened on.
 */
function actOnProfile(
	fixture: { onInput(action: (panel: ScreenPanel) => void): void },
	key: string | readonly string[],
	name?: string,
): void {
	let acted = false;
	fixture.onInput((panel) => {
		if (acted) {
			panel.handleInput("\x1b");
			return;
		}
		const tabs = tabNames(panel);
		const target = name ?? tabs[0];
		for (let step = 0; step < tabs.length && shownProfile(panel) !== target; step++) {
			panel.handleInput(tabs.indexOf(target) < tabs.indexOf(shownProfile(panel)) ? "\x1b[D" : "\x1b[C");
		}
		assert.equal(shownProfile(panel), target);
		acted = true;
		for (const data of typeof key === "string" ? [key] : key) panel.handleInput(data);
	});
}

/** The guarded global apply: Make default (`d`) on a profile, then close. */
function applyOnce(fixture: { onInput(action: (panel: ScreenPanel) => void): void }, name?: string): void {
	actOnProfile(fixture, "d", name);
}

function profilesStoreFixture(t: test.TestContext) {
	const fixture = routingConsumerFixture(t, ["worker"]);
	const storePath = join(fixture.configHome, "profiles.json");
	const settingsPath = join(fixture.agentHome, "settings.json");
	// The panel resolves the per-repository profile pin through a Git seam, so
	// point it at a sandbox identity: a pin test can then write the two layers the
	// production resolver reads without depending on where the test runner's
	// directory happens to sit.
	const pinRoot = join(fixture.root, "worktree");
	const pinCommonDir = join(fixture.root, "git-common");
	for (const dir of [pinRoot, pinCommonDir]) mkdirSync(dir, { recursive: true });
	setProfilePinWorktreeResolverForTesting(() => ({ root: pinRoot, commonDir: pinCommonDir }));
	t.after(() => setProfilePinWorktreeResolverForTesting());
	// Fixture-level teardown ensures binding resets only run for profiles-panel tests,
	// rather than suite-level hooks running across 100+ unrelated tests in this file (#1768).
	resetSessionProfileBindingsForTesting();
	t.after(() => resetSessionProfileBindingsForTesting());
	const writePin = (path: string, profile: string) => {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, `${JSON.stringify({ kind: PROFILE_PIN_KIND, version: PROFILE_PIN_VERSION, profile }, null, 2)}\n`);
	};
	const writeStore = (profiles: Record<string, unknown>, active?: string) => {
		mkdirSync(fixture.configHome, { recursive: true });
		const store: Record<string, unknown> = { kind: PROFILES_KIND, version: PROFILES_VERSION, profiles };
		if (active !== undefined) store.active = active;
		writeFileSync(storePath, `${JSON.stringify(store, null, 2)}\n`);
	};
	const writeSettings = (extra: Record<string, unknown> = {}) => {
		const settings = {
			packages: ["npm:pi-mcp-adapter"],
			theme: "Gentleman-Cute",
			defaultProvider: "nan",
			defaultModel: "deepseek-v4-flash",
			defaultThinkingLevel: "high",
			...extra,
		};
		writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
		return settings;
	};
	return {
		fixture,
		storePath,
		settingsPath,
		writeStore,
		writeSettings,
		localPinPath: join(pinCommonDir, "gentle-ai", "profile-pin.json"),
		repoPinPath: join(pinRoot, ".pi", "gentle-ai", "profile.json"),
		writePin,
	};
}

test("applying a profile persists its orchestrator and never leaks the key into agent routing", async (t) => {
	const { fixture, settingsPath, writeStore, writeSettings } = profilesStoreFixture(t);
	const before = writeSettings();
	writeStore({
		team: {
			orchestrator: { model: "nan/glm5.3", thinking: "max" },
			worker: { model: "openai/alpha" },
		},
	});
	// Every global apply now confirms, so this populated apply approves the
	// dialog explicitly before running.
	fixture.onConfirm(async () => true);
	applyOnce(fixture);
	await fixture.run("gentle:profiles");

	const after = JSON.parse(readFileSync(settingsPath, "utf8"));
	assert.equal(after.defaultProvider, "nan");
	assert.equal(after.defaultModel, "glm5.3");
	assert.equal(after.defaultThinkingLevel, "max");
	assert.deepEqual(after.packages, before.packages, "unrelated settings keys survive");
	assert.equal(after.theme, before.theme, "unrelated settings keys survive");

	// The reserved key is routing, not an agent: it must never reach the
	// subagent profile store or the agent frontmatter.
	const projectProfiles = JSON.parse(readFileSync(join(fixture.root, ".pi", "subagents.json"), "utf8"));
	assert.equal("orchestrator" in projectProfiles.model_profiles, false);
	assert.equal(readFileSync(join(fixture.root, ".pi", "agents", "worker.md"), "utf8"), readFileSync(join(fixture.root, ".pi", "agents", "worker.md"), "utf8"));
	assert.match(readFileSync(join(fixture.root, ".pi", "agents", "worker.md"), "utf8"), /model: openai\/alpha/);
	const applied = fixture.notifications.at(-1)?.message ?? "";
	assert.match(applied, /Orchestrator set to nan\/glm5\.3 · max/);
	// Persisting the default is not enough: the session the user is sitting in
	// must switch too, or the profile looks applied while the orchestrator keeps
	// answering with the old model.
	assert.deepEqual(fixture.liveSwitches, [
		{ kind: "model", provider: "nan", id: "glm5.3" },
		{ kind: "thinking", level: "max" },
	], "the live session switches to the profile's orchestrator");
	assert.equal(fixture.confirmCalls.length, 1, "every global apply asks for confirmation");
	assert.match(fixture.confirmCalls[0]?.[0] ?? "", /Apply profile/);
});

test("applying a profile whose orchestrator model is unknown to the registry persists the default and says the session did not switch", async (t) => {
	const { fixture, settingsPath, writeStore, writeSettings } = profilesStoreFixture(t);
	writeSettings();
	writeStore({ team: { orchestrator: { model: "nan/not-in-catalog", thinking: "high" }, worker: { model: "openai/alpha" } } });
	applyOnce(fixture);
	await fixture.run("gentle:profiles");
	const after = JSON.parse(readFileSync(settingsPath, "utf8"));
	assert.equal(after.defaultModel, "not-in-catalog", "the default for new sessions is still recorded");
	assert.deepEqual(fixture.liveSwitches, [], "nothing is switched live without a registry model");
	const applied = fixture.notifications.at(-1)?.message ?? "";
	assert.match(applied, /nan\/not-in-catalog is not in the model catalog; this session keeps its current model/);
});

test("a thinking level the switched model rejects keeps the model switch and reports the level", async (t) => {
	const { fixture, settingsPath, writeStore, writeSettings } = profilesStoreFixture(t);
	writeSettings();
	writeStore({ team: { orchestrator: { model: "nan/glm5.3", thinking: "max" }, worker: { model: "openai/alpha" } } });
	fixture.rejectThinkingLevel();
	applyOnce(fixture);
	await fixture.run("gentle:profiles");
	assert.equal(JSON.parse(readFileSync(settingsPath, "utf8")).defaultThinkingLevel, "max", "the persisted default is untouched by the live refusal");
	assert.deepEqual(fixture.liveSwitches, [{ kind: "model", provider: "nan", id: "glm5.3" }], "the model switch stands");
	const applied = fixture.notifications.at(-1)?.message ?? "";
	assert.match(applied, /This session now runs on nan\/glm5\.3, but its thinking level could not be set to max: thinking level max is not supported by this model/);
});

test("applying a profile whose orchestrator provider has no auth persists the default and reports the refused switch", async (t) => {
	const { fixture, writeStore, writeSettings } = profilesStoreFixture(t);
	writeSettings();
	writeStore({ team: { orchestrator: { model: "nan/glm5.3" }, worker: { model: "openai/alpha" } } });
	fixture.refuseSetModel();
	applyOnce(fixture);
	await fixture.run("gentle:profiles");
	assert.deepEqual(fixture.liveSwitches, [{ kind: "model", provider: "nan", id: "glm5.3" }], "the switch was attempted, no thinking level without one in the profile");
	const applied = fixture.notifications.at(-1)?.message ?? "";
	assert.match(applied, /no authentication is configured for nan; this session keeps its current model/);
});

test("applying a profile without an orchestrator entry leaves settings.json untouched", async (t) => {
	const { fixture, settingsPath, writeStore, writeSettings } = profilesStoreFixture(t);
	writeSettings();
	writeStore({ team: { worker: { model: "openai/alpha" } } });
	applyOnce(fixture);
	await fixture.run("gentle:profiles");

	const after = JSON.parse(readFileSync(settingsPath, "utf8"));
	assert.equal(after.defaultProvider, "nan");
	assert.equal(after.defaultModel, "deepseek-v4-flash");
	assert.equal(after.defaultThinkingLevel, "high");
	const applied = fixture.notifications.at(-1)?.message ?? "";
	assert.doesNotMatch(applied, /Orchestrator set to/);
});

test("a profile store entry with only the orchestrator key counts zero roles", async (t) => {
	const { fixture, writeStore } = profilesStoreFixture(t);
	writeStore({ team: { orchestrator: { model: "nan/glm5.3", thinking: "high" } } }, "team");
	applyOnce(fixture);
	await fixture.run("gentle:profiles");
	const applied = fixture.notifications.at(-1)?.message ?? "";
	assert.match(applied, /0 agents updated/);
	assert.match(applied, /Orchestrator set to nan\/glm5\.3 · high/);
});

test("applying an empty profile asks for confirmation and aborts when declined", async (t) => {
	const { fixture, storePath, writeStore, writeSettings, settingsPath } = profilesStoreFixture(t);
	writeSettings();
	mkdirSync(fixture.configHome, { recursive: true });
	writeFileSync(fixture.globalPath, `${JSON.stringify({ worker: { model: "openai/alpha" } }, null, 2)}\n`);
	const subagentsPath = join(fixture.root, ".pi", "subagents.json");
	writeFileSync(subagentsPath, `${JSON.stringify({ model_profiles: { worker: { model: "openai/beta", effort: "high" } } }, null, 2)}\n`);
	writeStore({
		empty: {},
		team: { worker: { model: "openai/alpha" } },
	}, "team");
	const before = {
		models: readFileSync(fixture.globalPath, "utf8"),
		subagents: readFileSync(subagentsPath, "utf8"),
		store: readFileSync(storePath, "utf8"),
		settings: readFileSync(settingsPath, "utf8"),
	};

	fixture.onConfirm(async () => false);

	applyOnce(fixture);
	await fixture.run("gentle:profiles");

	assert.equal(fixture.confirmCalls.length, 1, "confirm dialog must be displayed when applying an empty profile");
	const [title, message] = fixture.confirmCalls[0];
	assert.equal(title, "Apply empty profile?");
	assert.match(message, /has no routing entries/);
	assert.match(message, /replace global routing/);
	assert.match(message, /empty configuration/);

	assert.equal(readFileSync(fixture.globalPath, "utf8"), before.models, "declined apply must preserve models.json byte-identically");
	assert.equal(readFileSync(subagentsPath, "utf8"), before.subagents, "declined apply must preserve subagents.json byte-identically");
	assert.equal(readFileSync(storePath, "utf8"), before.store, "declined apply must preserve the profiles store byte-identically");
	assert.equal(readFileSync(settingsPath, "utf8"), before.settings, "declined apply must preserve settings.json byte-identically");
	assert.deepEqual(fixture.liveSwitches, [], "declined apply must not switch the live session");
	const models = JSON.parse(before.models);
	assert.deepEqual(models, { worker: { model: "openai/alpha" } }, "global routing must NOT be wiped when declined");

	const store = JSON.parse(before.store);
	assert.equal(store.active, "team", "active profile must not change when declined");
});

test("applying an empty profile with explicit confirmation replaces global routing with empty config", async (t) => {
	const { fixture, storePath, writeStore, writeSettings } = profilesStoreFixture(t);
	writeSettings();
	mkdirSync(fixture.configHome, { recursive: true });
	writeFileSync(fixture.globalPath, `${JSON.stringify({ worker: { model: "openai/alpha" } }, null, 2)}\n`);
	const subagentsPath = join(fixture.root, ".pi", "subagents.json");
	writeFileSync(subagentsPath, `${JSON.stringify({ model_profiles: { worker: { model: "openai/beta", effort: "high" } } }, null, 2)}\n`);
	writeStore({
		empty: {},
		team: { worker: { model: "openai/alpha" } },
	}, "team");

	fixture.onConfirm(async () => true);

	applyOnce(fixture);
	await fixture.run("gentle:profiles");

	assert.equal(fixture.confirmCalls.length, 1, "confirm dialog must be displayed when applying an empty profile");
	const models = JSON.parse(readFileSync(fixture.globalPath, "utf8"));
	assert.deepEqual(models, {}, "global routing must be replaced with empty config when confirmed");

	const store = JSON.parse(readFileSync(storePath, "utf8"));
	assert.equal(store.active, "empty", "active profile must be set to empty when confirmed");

	const subagents = JSON.parse(readFileSync(subagentsPath, "utf8"));
	assert.deepEqual(subagents, {}, "confirmed empty apply clears the seeded omitted worker route (shared clearing semantics drop the empty key)");
});

test("applying an orchestrator-only profile asks for confirmation and aborts when declined", async (t) => {
	const { fixture, storePath, writeStore, writeSettings, settingsPath } = profilesStoreFixture(t);
	writeSettings();
	mkdirSync(fixture.configHome, { recursive: true });
	writeFileSync(fixture.globalPath, `${JSON.stringify({ worker: { model: "openai/alpha" } }, null, 2)}\n`);
	const subagentsPath = join(fixture.root, ".pi", "subagents.json");
	writeFileSync(subagentsPath, `${JSON.stringify({ model_profiles: { worker: { model: "openai/beta", effort: "high" } } }, null, 2)}\n`);
	writeStore({
		orchOnly: { orchestrator: { model: "nan/glm5.3", thinking: "high" } },
		team: { worker: { model: "openai/alpha" } },
	}, "team");
	const before = {
		models: readFileSync(fixture.globalPath, "utf8"),
		subagents: readFileSync(subagentsPath, "utf8"),
		store: readFileSync(storePath, "utf8"),
		settings: readFileSync(settingsPath, "utf8"),
	};

	fixture.onConfirm(async () => false);

	applyOnce(fixture);
	await fixture.run("gentle:profiles");

	assert.equal(fixture.confirmCalls.length, 1, "confirm dialog must be displayed when applying an orchestrator-only profile");
	const [title, message] = fixture.confirmCalls[0];
	assert.equal(title, "Apply orchestrator-only profile?");
	assert.match(message, /has an orchestrator entry but no agent routing entries/);
	assert.match(message, /clear every materialized agent route/);
	assert.match(message, /inherit/);
	assert.match(message, /orchestrator entry/);
	assert.match(message, /settings\.json/);
	assert.match(message, /attempt to switch this session/, "the dialog must not promise an unconditional live switch; registry/auth refusal can keep the session model");
	assert.doesNotMatch(message, /empty configuration/, "orchestrator-only must not promise an entirely empty config");

	assert.equal(readFileSync(fixture.globalPath, "utf8"), before.models, "declined apply must preserve models.json byte-identically");
	assert.equal(readFileSync(subagentsPath, "utf8"), before.subagents, "declined apply must preserve subagents.json byte-identically");
	assert.equal(readFileSync(storePath, "utf8"), before.store, "declined apply must preserve the profiles store byte-identically");
	assert.equal(readFileSync(settingsPath, "utf8"), before.settings, "declined apply must preserve settings.json byte-identically");
	assert.deepEqual(fixture.liveSwitches, [], "declined apply must not switch the live session");

	const store = JSON.parse(before.store);
	assert.equal(store.active, "team", "active profile must not change when declined");
});

test("applying an orchestrator-only profile with explicit confirmation updates orchestrator and active profile", async (t) => {
	const { fixture, storePath, writeStore, writeSettings, settingsPath } = profilesStoreFixture(t);
	writeSettings();
	mkdirSync(fixture.configHome, { recursive: true });
	writeFileSync(fixture.globalPath, `${JSON.stringify({ worker: { model: "openai/alpha" } }, null, 2)}\n`);
	const subagentsPath = join(fixture.root, ".pi", "subagents.json");
	writeFileSync(subagentsPath, `${JSON.stringify({ model_profiles: { worker: { model: "openai/beta", effort: "high" } } }, null, 2)}\n`);
	writeStore({
		orchOnly: { orchestrator: { model: "nan/glm5.3", thinking: "high" } },
		team: { worker: { model: "openai/alpha" } },
	}, "team");

	fixture.onConfirm(async () => true);

	applyOnce(fixture);
	await fixture.run("gentle:profiles");

	assert.equal(fixture.confirmCalls.length, 1, "confirm dialog must be displayed when applying an orchestrator-only profile");
	const models = JSON.parse(readFileSync(fixture.globalPath, "utf8"));
	assert.deepEqual(models, { orchestrator: { model: "nan/glm5.3", thinking: "high" } }, "global routing must hold only orchestrator");

	const store = JSON.parse(readFileSync(storePath, "utf8"));
	assert.equal(store.active, "orchOnly", "active profile must be set to orchOnly when confirmed");

	const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
	assert.equal(settings.defaultProvider, "nan");
	assert.equal(settings.defaultModel, "glm5.3");
	assert.equal(settings.defaultThinkingLevel, "high");

	const subagents = JSON.parse(readFileSync(subagentsPath, "utf8"));
	assert.deepEqual(subagents, {}, "confirmed orchestrator-only apply clears the seeded omitted worker route (shared clearing semantics drop the empty key)");
	assert.equal("orchestrator" in subagents, false, "the orchestrator key never materializes as an agent route");
	assert.deepEqual(fixture.liveSwitches, [
		{ kind: "model", provider: "nan", id: "glm5.3" },
		{ kind: "thinking", level: "high" },
	], "the live session switches to the profile's orchestrator");
});

test("applying a populated profile asks for confirmation naming the diff and aborts when declined", async (t) => {
	const { fixture, storePath, writeStore, writeSettings, settingsPath } = profilesStoreFixture(t);
	writeSettings();
	mkdirSync(fixture.configHome, { recursive: true });
	// Current global routing: "worker" will be replaced, "helper" will be
	// cleared back to inherit, and "tracer" only exists in the profile.
	writeFileSync(fixture.globalPath, `${JSON.stringify({ worker: { model: "openai/alpha", thinking: "high" }, helper: { model: "openai/beta" } }, null, 2)}\n`);
	const subagentsPath = join(fixture.root, ".pi", "subagents.json");
	writeFileSync(subagentsPath, `${JSON.stringify({ model_profiles: { worker: { model: "openai/alpha", effort: "high" }, helper: { model: "openai/beta" } } }, null, 2)}\n`);
	const helperPath = join(fixture.root, ".pi", "agents", "helper.md");
	writeMarkdown(helperPath, "---\nname: helper\ndescription: Helper\nmodel: openai/beta\n---\nbody\n");
	writeStore({
		team: {
			orchestrator: { model: "nan/glm5.3", thinking: "max" },
			worker: { model: "openai/beta", thinking: "max" },
			tracer: { model: "openai/alpha" },
		},
	});
	const before = {
		models: readFileSync(fixture.globalPath, "utf8"),
		subagents: readFileSync(subagentsPath, "utf8"),
		store: readFileSync(storePath, "utf8"),
		settings: readFileSync(settingsPath, "utf8"),
	};

	fixture.onConfirm(async () => false);

	applyOnce(fixture);
	await fixture.run("gentle:profiles");

	assert.equal(fixture.confirmCalls.length, 1, "a populated global apply must ask for confirmation");
	const [title, message] = fixture.confirmCalls[0];
	assert.equal(title, 'Apply profile "team"?');
	assert.match(message, /replace global routing/, "the dialog must name the file whose routing is replaced");
	assert.match(message, /models\.json/);
	assert.match(message, /worker: openai\/alpha · high → openai\/beta · max/, "the replaced route must name both the old and the new route");
	assert.match(message, /helper: openai\/beta → inherit/, "the cleared agent must be named with its return to inherit");
	assert.match(message, /tracer: openai\/alpha \(added\)/, "the added agent must be named");

	assert.equal(readFileSync(fixture.globalPath, "utf8"), before.models, "declined apply must preserve models.json byte-identically");
	assert.equal(readFileSync(subagentsPath, "utf8"), before.subagents, "declined apply must preserve subagents.json byte-identically");
	assert.equal(readFileSync(storePath, "utf8"), before.store, "declined apply must preserve the profiles store byte-identically");
	assert.equal(readFileSync(settingsPath, "utf8"), before.settings, "declined apply must preserve settings.json byte-identically");
	assert.deepEqual(fixture.liveSwitches, [], "declined apply must not switch the live session");
});

test("applying a populated profile whose routes already match skips the confirmation and applies", async (t) => {
	const { fixture, storePath, writeStore, writeSettings, settingsPath } = profilesStoreFixture(t);
	writeSettings();
	mkdirSync(fixture.configHome, { recursive: true });
	// The profile's agent routes are identical to the effective current routing
	// and the profile carries no orchestrator entry, so applying changes nothing:
	// the dialog is pure friction and the apply must proceed without it.
	writeFileSync(fixture.globalPath, `${JSON.stringify({ worker: { model: "openai/alpha" } }, null, 2)}\n`);
	writeStore({ team: { worker: { model: "openai/alpha" } } });
	const settingsBefore = readFileSync(settingsPath, "utf8");

	applyOnce(fixture);
	await fixture.run("gentle:profiles");

	assert.deepEqual(fixture.selectCalls, [], "a clean profile does not ask which version to use");
	assert.equal(fixture.confirmCalls.length, 0, "a no-op populated apply must not ask for confirmation");
	assert.ok(
		fixture.notifications.some((entry) => entry.severity === "info" && /already matches the current global routing/.test(entry.message)),
		`the no-op apply is disclosed with an informational notice: ${JSON.stringify(fixture.notifications)}`,
	);
	const store = JSON.parse(readFileSync(storePath, "utf8"));
	assert.equal(store.active, "team", "the apply still claims the profile as active");
	assert.deepEqual(JSON.parse(readFileSync(fixture.globalPath, "utf8")), { worker: { model: "openai/alpha" } }, "the routing is unchanged");
	assert.equal(readFileSync(settingsPath, "utf8"), settingsBefore, "settings.json is untouched");
});

test("applying an already-matching active profile ignores legacy project routes in the confirmation diff", async (t) => {
	const { fixture, storePath, writeStore, writeSettings, settingsPath } = profilesStoreFixture(t);
	writeSettings();
	mkdirSync(fixture.configHome, { recursive: true });
	writeFileSync(fixture.globalPath, `${JSON.stringify({ worker: { model: "openai/gpt-5" } }, null, 2)}\n`);
	writeFileSync(fixture.projectPath, `${JSON.stringify({ "review-risk": { model: "openai/legacy" } }, null, 2)}\n`);
	const workerPath = join(fixture.root, ".pi", "agents", "worker.md");
	const reviewerPath = join(fixture.root, ".pi", "agents", "review-risk.md");
	writeMarkdown(reviewerPath, "---\nname: review-risk\ndescription: Reviewer\n---\nbody\n");
	writeStore({ team: { worker: { model: "openai/gpt-5" } } }, "team");
	const paths = [fixture.globalPath, fixture.projectPath, storePath, settingsPath, reviewerPath];
	const before = paths.map((path) => readFileSync(path, "utf8"));

	applyOnce(fixture);
	await fixture.run("gentle:profiles");

	assert.equal(fixture.confirmCalls.length, 0, "legacy routes outside the active profile must not produce a false clearing diff");
	assert.ok(fixture.notifications.some((entry) => entry.severity === "info" && /already matches the current global routing/.test(entry.message)));
	assert.deepEqual(paths.map((path) => readFileSync(path, "utf8")), before, "global, legacy, profile, settings, and the omitted agent stay byte-identical");
	assert.match(readFileSync(workerPath, "utf8"), /model: openai\/gpt-5/, "the apply still materializes the profile's own route");
	assert.doesNotMatch(readFileSync(reviewerPath, "utf8"), /openai\/legacy/, "the omitted legacy route is never materialized");
});

test("applying a populated profile whose routes match and whose orchestrator is already set skips the confirmation", async (t) => {
	const { fixture, storePath, writeStore, writeSettings } = profilesStoreFixture(t);
	// writeSettings defaults to nan/deepseek-v4-flash · high; the profile's
	// orchestrator entry says the same, and the live session still runs on it,
	// so nothing changes anywhere.
	writeSettings();
	fixture.setLiveModel("nan", "deepseek-v4-flash", "high");
	mkdirSync(fixture.configHome, { recursive: true });
	writeFileSync(fixture.globalPath, `${JSON.stringify({ worker: { model: "openai/alpha" } }, null, 2)}\n`);
	writeStore({ team: { orchestrator: { model: "nan/deepseek-v4-flash", thinking: "high" }, worker: { model: "openai/alpha" } } });

	applyOnce(fixture);
	await fixture.run("gentle:profiles");

	assert.equal(fixture.confirmCalls.length, 0, "an already-active profile must not ask for confirmation");
	assert.deepEqual(fixture.liveSwitches, [], "the no-op apply performs no live switch: the orchestrator is already there");
	assert.equal(JSON.parse(readFileSync(storePath, "utf8")).active, "team");
});

test("applying a populated profile keeps the confirmation when the live session runs a different model", async (t) => {
	const { fixture, storePath, writeStore, writeSettings } = profilesStoreFixture(t);
	// settings.json and the profile agree on openai/alpha · high, but the live
	// session was switched to openai/beta mid-session: applying would move the
	// live session, so the no-op skip must not fire and the dialog must stay.
	writeSettings({ defaultProvider: "openai", defaultModel: "alpha", defaultThinkingLevel: "high" });
	fixture.setLiveModel("openai", "beta", "high");
	mkdirSync(fixture.configHome, { recursive: true });
	writeFileSync(fixture.globalPath, `${JSON.stringify({ worker: { model: "openai/alpha" } }, null, 2)}\n`);
	writeStore({ team: { orchestrator: { model: "openai/alpha", thinking: "high" }, worker: { model: "openai/alpha" } } });

	fixture.onConfirm(async () => false);

	applyOnce(fixture);
	await fixture.run("gentle:profiles");

	assert.equal(fixture.confirmCalls.length, 1, "a live-session orchestrator move is a real change and must confirm");
	assert.deepEqual(fixture.liveSwitches, [], "declining must not switch the live session");
	assert.notEqual(JSON.parse(readFileSync(storePath, "utf8")).active, "team");
});

test("applying a populated profile keeps the confirmation when settings.json holds an invalid thinking level", async (t) => {
	const { fixture, storePath, writeStore, writeSettings, settingsPath } = profilesStoreFixture(t);
	// The stored defaultThinkingLevel is not a valid level: readOrchestratorSettings
	// drops it from the entry, but applyOrchestratorSettings would delete the key
	// and rewrite the file, so "unchanged" cannot be proven and the dialog stays.
	writeSettings({ defaultThinkingLevel: "banana" });
	mkdirSync(fixture.configHome, { recursive: true });
	writeFileSync(fixture.globalPath, `${JSON.stringify({ worker: { model: "openai/alpha" } }, null, 2)}\n`);
	writeStore({ team: { orchestrator: { model: "nan/deepseek-v4-flash" }, worker: { model: "openai/alpha" } } });
	const settingsBefore = readFileSync(settingsPath, "utf8");

	fixture.onConfirm(async () => false);

	applyOnce(fixture);
	await fixture.run("gentle:profiles");

	assert.equal(fixture.confirmCalls.length, 1, "an invalid stored thinking level cannot prove a no-op");
	assert.equal(readFileSync(settingsPath, "utf8"), settingsBefore, "declining preserves the invalid key byte-identically");
	assert.notEqual(JSON.parse(readFileSync(storePath, "utf8")).active, "team");
});

test("applying a populated profile keeps the confirmation when settings.json is unreadable and the profile has an orchestrator", async (t) => {
	const { fixture, storePath, writeStore, settingsPath } = profilesStoreFixture(t);
	writeFileSync(settingsPath, "{ not json\n");
	mkdirSync(fixture.configHome, { recursive: true });
	writeFileSync(fixture.globalPath, `${JSON.stringify({ worker: { model: "openai/alpha" } }, null, 2)}\n`);
	writeStore({ team: { orchestrator: { model: "nan/glm5.3" }, worker: { model: "openai/alpha" } } });

	fixture.onConfirm(async () => false);

	applyOnce(fixture);
	await fixture.run("gentle:profiles");

	assert.equal(fixture.confirmCalls.length, 1, "an unreadable settings.json cannot prove an orchestrator no-op");
	assert.notEqual(JSON.parse(readFileSync(storePath, "utf8")).active, "team");
});

test("applying a populated profile with a thinking-only orchestrator entry skips the confirmation", async (t) => {
	const { fixture, storePath, writeStore, writeSettings, settingsPath } = profilesStoreFixture(t);
	writeSettings();
	mkdirSync(fixture.configHome, { recursive: true });
	// An orchestrator entry without a model is a no-op for the orchestrator:
	// applyOrchestratorSettings treats a missing model as "leave settings.json
	// alone", so the apply moves nothing and must not confirm (issue #1683).
	writeFileSync(fixture.globalPath, `${JSON.stringify({ worker: { model: "openai/alpha" } }, null, 2)}\n`);
	writeStore({ team: { orchestrator: { thinking: "max" }, worker: { model: "openai/alpha" } } });
	const settingsBefore = readFileSync(settingsPath, "utf8");

	applyOnce(fixture);
	await fixture.run("gentle:profiles");

	assert.equal(fixture.confirmCalls.length, 0, "a thinking-only orchestrator entry changes nothing and must not confirm");
	assert.ok(
		fixture.notifications.some((entry) => entry.severity === "info" && /already matches the current global routing/.test(entry.message)),
		`the no-op apply is disclosed with an informational notice: ${JSON.stringify(fixture.notifications)}`,
	);
	assert.equal(readFileSync(settingsPath, "utf8"), settingsBefore, "settings.json is untouched");
	assert.deepEqual(fixture.liveSwitches, [], "a thinking-only orchestrator entry never switches the live session");
	assert.equal(JSON.parse(readFileSync(storePath, "utf8")).active, "team");
});

test("applying a populated profile with matching routes but a different orchestrator still confirms", async (t) => {
	const { fixture, storePath, writeStore, writeSettings, settingsPath } = profilesStoreFixture(t);
	writeSettings();
	mkdirSync(fixture.configHome, { recursive: true });
	writeFileSync(fixture.globalPath, `${JSON.stringify({ worker: { model: "openai/alpha" } }, null, 2)}\n`);
	writeStore({ team: { orchestrator: { model: "nan/glm5.3", thinking: "max" }, worker: { model: "openai/alpha" } } });

	fixture.onConfirm(async () => false);

	applyOnce(fixture);
	await fixture.run("gentle:profiles");

	assert.equal(fixture.confirmCalls.length, 1, "an orchestrator change is a real change and must confirm");
	assert.match(fixture.confirmCalls[0]?.[0] ?? "", /Apply profile/);
	assert.notEqual(JSON.parse(readFileSync(storePath, "utf8")).active, "team", "declining leaves the store untouched");
});

test("profile replacement with 23 routes changes files only after confirmation", async (t) => {
	for (const approved of [false, true]) {
		await t.test(approved ? "confirmed replacement" : "declined replacement", async (t) => {
			const { fixture, storePath, writeStore, writeSettings, settingsPath } = profilesStoreFixture(t);
			writeSettings();
			writeStore({ team: { worker: { model: "openai/alpha" } } });
			const names = ["worker", "review-refuter", ...Array.from({ length: 21 }, (_, i) => `helper-${i + 1}`)];
			const profiles = Object.fromEntries(names.map((name) => [name, { model: "openai/beta", effort: "high" }]));
			const subagentsPath = join(fixture.root, ".pi", "subagents.json");
			writeFileSync(subagentsPath, `${JSON.stringify({ max_concurrency: 3, user_setting: { keep: true }, model_profiles: profiles })}\n`);
			writeFileSync(fixture.globalPath, `${JSON.stringify({ worker: { model: "openai/beta", thinking: "high" } })}\n`);
			const markdown = names.map((name) => join(fixture.root, ".pi", "agents", `${name}.md`));
			for (const [i, path] of markdown.entries()) writeMarkdown(path, `---\nname: ${names[i]}\ndescription: User agent\nmodel: openai/beta\nthinking: high\n---\nUser instruction for ${names[i]}.\n`);
			const files = [fixture.globalPath, subagentsPath, storePath, settingsPath, ...markdown];
			const before = files.map((path) => readFileSync(path, "utf8"));
			fixture.onConfirm(async () => approved);
			applyOnce(fixture);
			await fixture.run("gentle:profiles");
			assert.equal(fixture.confirmCalls.length, 1);
			assert.equal(fixture.confirmCalls[0][0], 'Apply profile "team"?');
			for (const name of names.slice(2)) assert.ok(fixture.confirmCalls[0][1].includes(`${name}: openai/beta · high → inherit`), `confirmation names ${name}`);
			assert.deepEqual(fixture.liveSwitches, [], "no orchestrator changes were requested");
			assert.equal(readFileSync(settingsPath, "utf8"), before[3]);
			if (!approved) {
				assert.deepEqual(files.map((path) => readFileSync(path, "utf8")), before, "declining preserves all 23 routes and Markdown, stores and settings byte-identically");
				return;
			}
			assert.deepEqual(JSON.parse(readFileSync(subagentsPath, "utf8")), { max_concurrency: 3, user_setting: { keep: true }, model_profiles: { worker: { model: "openai/alpha" }, "review-refuter": profiles["review-refuter"] } });
			assert.deepEqual(JSON.parse(readFileSync(fixture.globalPath, "utf8")), { worker: { model: "openai/alpha" } });
			assert.equal(JSON.parse(readFileSync(storePath, "utf8")).active, "team");
			for (const [i, path] of markdown.entries()) {
				const stored = readFileSync(path, "utf8");
				assert.ok(stored.endsWith(`User instruction for ${names[i]}.\n`));
				if (i === 0) { assert.match(stored, /^model: openai\/alpha$/m); assert.doesNotMatch(stored, /^thinking:/m); }
				else if (i === 1) assert.equal(stored, before[4 + i], "provider review role is not cleared");
				else { assert.doesNotMatch(stored, /^model:/m); assert.doesNotMatch(stored, /^thinking:/m); }
			}
		});
	}
});

test("applying a populated profile names materialized-only routes it would clear before asking", async (t) => {
	const { fixture, storePath, writeStore, writeSettings, settingsPath } = profilesStoreFixture(t);
	writeSettings();
	mkdirSync(fixture.configHome, { recursive: true });
	// The saved global routing matches the profile exactly: "helper" is routed
	// only where the runtime actually resolves it (agent frontmatter and
	// subagents.json model profiles), and the apply clears it because the profile
	// omits it. models.json alone never speaks for "helper".
	writeFileSync(fixture.globalPath, `${JSON.stringify({ worker: { model: "openai/alpha" } }, null, 2)}\n`);
	const subagentsPath = join(fixture.root, ".pi", "subagents.json");
	writeFileSync(subagentsPath, `${JSON.stringify({ model_profiles: { helper: { model: "openai/beta", effort: "high" } } }, null, 2)}\n`);
	const helperPath = join(fixture.root, ".pi", "agents", "helper.md");
	writeMarkdown(helperPath, "---\nname: helper\ndescription: Helper\nmodel: openai/beta\n---\nbody\n");
	writeStore({
		team: { worker: { model: "openai/alpha" } },
	});
	const before = {
		models: readFileSync(fixture.globalPath, "utf8"),
		subagents: readFileSync(subagentsPath, "utf8"),
		store: readFileSync(storePath, "utf8"),
		settings: readFileSync(settingsPath, "utf8"),
	};

	fixture.onConfirm(async () => false);

	applyOnce(fixture);
	await fixture.run("gentle:profiles");

	assert.equal(fixture.confirmCalls.length, 1, "a populated global apply must ask for confirmation");
	const [title, message] = fixture.confirmCalls[0];
	assert.equal(title, 'Apply profile "team"?');
	assert.match(message, /helper: openai\/beta · high → inherit/, "the materialized-only route the apply clears must be named");
	assert.doesNotMatch(message, /already match/, "routes matching the saved routing must not hide a cleared materialized-only route");

	assert.equal(readFileSync(fixture.globalPath, "utf8"), before.models, "declined apply must preserve models.json byte-identically");
	assert.equal(readFileSync(subagentsPath, "utf8"), before.subagents, "declined apply must preserve subagents.json byte-identically");
	assert.equal(readFileSync(storePath, "utf8"), before.store, "declined apply must preserve the profiles store byte-identically");
	assert.equal(readFileSync(settingsPath, "utf8"), before.settings, "declined apply must preserve settings.json byte-identically");
	assert.deepEqual(fixture.liveSwitches, [], "declined apply must not switch the live session");
});

test("applying a populated profile clears the materialized-only route it named when confirmed", async (t) => {
	const { fixture, writeStore, writeSettings } = profilesStoreFixture(t);
	writeSettings();
	mkdirSync(fixture.configHome, { recursive: true });
	writeFileSync(fixture.globalPath, `${JSON.stringify({ worker: { model: "openai/alpha" } }, null, 2)}\n`);
	const subagentsPath = join(fixture.root, ".pi", "subagents.json");
	writeFileSync(subagentsPath, `${JSON.stringify({ model_profiles: { helper: { model: "openai/beta", effort: "high" } } }, null, 2)}\n`);
	const helperPath = join(fixture.root, ".pi", "agents", "helper.md");
	writeMarkdown(helperPath, "---\nname: helper\ndescription: Helper\nmodel: openai/beta\n---\nbody\n");
	writeStore({
		team: { worker: { model: "openai/alpha" } },
	});

	fixture.onConfirm(async () => true);

	applyOnce(fixture);
	await fixture.run("gentle:profiles");

	assert.equal(fixture.confirmCalls.length, 1, "a populated global apply must ask for confirmation");
	const [, message] = fixture.confirmCalls[0];
	assert.match(message, /helper: openai\/beta · high → inherit/, "the dialog must name the materialized-only route before it is cleared");
	const subagents = JSON.parse(readFileSync(subagentsPath, "utf8"));
	assert.equal("helper" in subagents.model_profiles, false, "confirming the apply clears the materialized-only route the dialog named");
	assert.doesNotMatch(readFileSync(helperPath, "utf8"), /^model:/m, "the materialized-only frontmatter route is dropped");
});

test("applying a populated profile with an orchestrator entry discloses the settings and live-session effects", async (t) => {
	const { fixture, writeStore, writeSettings } = profilesStoreFixture(t);
	writeSettings();
	mkdirSync(fixture.configHome, { recursive: true });
	writeFileSync(fixture.globalPath, `${JSON.stringify({ worker: { model: "openai/alpha" } }, null, 2)}\n`);
	writeStore({
		team: {
			orchestrator: { model: "nan/glm5.3", thinking: "max" },
			worker: { model: "openai/beta" },
		},
	});

	fixture.onConfirm(async () => false);

	applyOnce(fixture);
	await fixture.run("gentle:profiles");

	assert.equal(fixture.confirmCalls.length, 1, "a populated global apply must ask for confirmation");
	const [, message] = fixture.confirmCalls[0];
	assert.match(message, /replace global routing/, "the readable variant must keep naming the routing diff");
	assert.match(message, /settings\.json/, "the dialog must disclose that the orchestrator entry is set in settings.json");
	assert.match(message, /attempt to switch this session/, "the dialog must disclose the attempted live-session switch");
	assert.doesNotMatch(message, /will switch this session/, "the dialog must not promise an unconditional live switch");
	assert.deepEqual(fixture.liveSwitches, [], "declined apply must not switch the live session");
});

test("applying a populated profile with an orchestrator entry discloses the effects when the routing is unreadable", async (t) => {
	const { fixture, writeStore, writeSettings } = profilesStoreFixture(t);
	writeSettings();
	mkdirSync(fixture.configHome, { recursive: true });
	// Malformed models.json keeps the unreadable-authority disclosure branch in
	// charge: the orchestrator effects must be added there, not swap it out.
	writeFileSync(fixture.globalPath, "{ not json\n");
	writeStore({
		team: {
			orchestrator: { model: "nan/glm5.3", thinking: "max" },
			worker: { model: "openai/alpha" },
		},
	});

	fixture.onConfirm(async () => false);

	applyOnce(fixture);
	await fixture.run("gentle:profiles");

	assert.equal(fixture.confirmCalls.length, 1, "a populated global apply must ask for confirmation");
	const [, message] = fixture.confirmCalls[0];
	assert.match(message, /could not be read/, "the unreadable-authority disclosure must stay authoritative");
	assert.match(message, /settings\.json/, "the dialog must disclose that the orchestrator entry is set in settings.json");
	assert.match(message, /attempt to switch this session/, "the dialog must disclose the attempted live-session switch");
	assert.doesNotMatch(message, /will switch this session/, "the dialog must not promise an unconditional live switch");
	assert.deepEqual(fixture.liveSwitches, [], "declined apply must not switch the live session");
});

test("applying a populated profile with an unreadable routing authority discloses the replace effect instead of added labels", async (t) => {
	const { fixture, storePath, writeStore, writeSettings, settingsPath } = profilesStoreFixture(t);
	writeSettings();
	mkdirSync(fixture.configHome, { recursive: true });
	// Malformed JSON makes readModelRoutingAuthorityAsync report the global
	// models.json as invalid: real routes exist on disk but cannot be diffed.
	writeFileSync(fixture.globalPath, "{ not json\n");
	const subagentsPath = join(fixture.root, ".pi", "subagents.json");
	writeFileSync(subagentsPath, `${JSON.stringify({ model_profiles: { worker: { model: "openai/alpha", effort: "high" } } }, null, 2)}\n`);
	writeStore({
		team: {
			orchestrator: { model: "nan/glm5.3", thinking: "max" },
			worker: { model: "openai/alpha" },
		},
	});
	const before = {
		models: readFileSync(fixture.globalPath, "utf8"),
		subagents: readFileSync(subagentsPath, "utf8"),
		store: readFileSync(storePath, "utf8"),
		settings: readFileSync(settingsPath, "utf8"),
	};

	fixture.onConfirm(async () => false);

	applyOnce(fixture);
	await fixture.run("gentle:profiles");

	assert.equal(fixture.confirmCalls.length, 1, "a populated global apply must ask for confirmation");
	const [title, message] = fixture.confirmCalls[0];
	assert.equal(title, 'Apply profile "team"?');
	assert.match(message, /could not be read/, "the dialog must disclose that the current global routing is unreadable");
	assert.match(message, /replace global routing/, "the dialog must name the global replacement");
	assert.match(message, /inherit/, "the dialog must disclose the clear-back-to-inherit effect");
	assert.doesNotMatch(message, /\(added\)/, "unread current routes must not be presented as merely added");

	assert.equal(readFileSync(fixture.globalPath, "utf8"), before.models, "declined apply must preserve models.json byte-identically");
	assert.equal(readFileSync(subagentsPath, "utf8"), before.subagents, "declined apply must preserve subagents.json byte-identically");
	assert.equal(readFileSync(storePath, "utf8"), before.store, "declined apply must preserve the profiles store byte-identically");
	assert.equal(readFileSync(settingsPath, "utf8"), before.settings, "declined apply must preserve settings.json byte-identically");
	assert.deepEqual(fixture.liveSwitches, [], "declined apply must not switch the live session");
});

test("applying a populated profile with no models.json says there is no global routing yet, not that it could not be read (#4034 S2)", async (t) => {
	const { fixture, writeStore, writeSettings } = profilesStoreFixture(t);
	writeSettings();
	writeStore({ team: { worker: { model: "openai/alpha" } } });
	assert.equal(existsSync(fixture.globalPath), false);

	fixture.onConfirm(async () => false);

	applyOnce(fixture);
	await fixture.run("gentle:profiles");

	assert.deepEqual(fixture.confirmCalls, [[
		'Apply profile "team"?',
		`Profile "team" has agent routing entries, but there is no global routing in ${fixture.globalPath} yet, so existing routes are not listed. Applying it will replace global routing in ${fixture.globalPath} with this profile's routes, so every existing agent route may be replaced or cleared back to inherit. Continue?`,
	]]);
	assert.equal(existsSync(fixture.globalPath), false, "declined apply writes no models.json");
});

test("applying a populated profile with an unreadable routing authority still applies when confirmed", async (t) => {
	const { fixture, storePath, writeStore, writeSettings } = profilesStoreFixture(t);
	writeSettings();
	mkdirSync(fixture.configHome, { recursive: true });
	writeFileSync(fixture.globalPath, "{ not json\n");
	writeStore({
		team: {
			orchestrator: { model: "nan/glm5.3", thinking: "max" },
			worker: { model: "openai/alpha" },
		},
	});

	fixture.onConfirm(async () => true);

	applyOnce(fixture);
	await fixture.run("gentle:profiles");

	assert.equal(fixture.confirmCalls.length, 1, "a populated global apply must ask for confirmation");
	const [, message] = fixture.confirmCalls[0];
	assert.match(message, /could not be read/, "the dialog must disclose that the current global routing is unreadable");
	const models = JSON.parse(readFileSync(fixture.globalPath, "utf8"));
	assert.deepEqual(models, {
		orchestrator: { model: "nan/glm5.3", thinking: "max" },
		worker: { model: "openai/alpha" },
	}, "confirmed apply proceeds as before despite the unreadable authority");
	const store = JSON.parse(readFileSync(storePath, "utf8"));
	assert.equal(store.active, "team", "active profile must be set to team when confirmed");
});

test("applying a populated profile with explicit confirmation applies the routing diff", async (t) => {
	const { fixture, storePath, writeStore, writeSettings } = profilesStoreFixture(t);
	writeSettings();
	mkdirSync(fixture.configHome, { recursive: true });
	writeFileSync(fixture.globalPath, `${JSON.stringify({ worker: { model: "openai/alpha", thinking: "high" }, helper: { model: "openai/beta" } }, null, 2)}\n`);
	const subagentsPath = join(fixture.root, ".pi", "subagents.json");
	writeFileSync(subagentsPath, `${JSON.stringify({ model_profiles: { worker: { model: "openai/alpha", effort: "high" }, helper: { model: "openai/beta" } } }, null, 2)}\n`);
	const helperPath = join(fixture.root, ".pi", "agents", "helper.md");
	writeMarkdown(helperPath, "---\nname: helper\ndescription: Helper\nmodel: openai/beta\n---\nbody\n");
	const tracerPath = join(fixture.root, ".pi", "agents", "tracer.md");
	writeMarkdown(tracerPath, "---\nname: tracer\ndescription: Tracer\n---\nbody\n");
	writeStore({
		team: {
			orchestrator: { model: "nan/glm5.3", thinking: "max" },
			worker: { model: "openai/beta", thinking: "max" },
			tracer: { model: "openai/alpha" },
		},
	});

	fixture.onConfirm(async () => true);

	applyOnce(fixture);
	await fixture.run("gentle:profiles");

	assert.equal(fixture.confirmCalls.length, 1, "a populated global apply must ask for confirmation");
	const models = JSON.parse(readFileSync(fixture.globalPath, "utf8"));
	assert.deepEqual(models, {
		orchestrator: { model: "nan/glm5.3", thinking: "max" },
		worker: { model: "openai/beta", thinking: "max" },
		tracer: { model: "openai/alpha" },
	}, "confirmed apply replaces global routing with the profile");
	const subagents = JSON.parse(readFileSync(subagentsPath, "utf8"));
	assert.equal("helper" in subagents.model_profiles, false, "the cleared agent loses its materialized route");
	assert.equal(subagents.model_profiles.worker?.model, "openai/beta", "the replaced route is materialized");
	assert.equal(subagents.model_profiles.tracer?.model, "openai/alpha", "the added agent is materialized");
	assert.doesNotMatch(readFileSync(helperPath, "utf8"), /^model:/m, "the cleared agent's frontmatter route is dropped");
	const store = JSON.parse(readFileSync(storePath, "utf8"));
	assert.equal(store.active, "team", "active profile must be set to team when confirmed");
	assert.deepEqual(fixture.liveSwitches, [
		{ kind: "model", provider: "nan", id: "glm5.3" },
		{ kind: "thinking", level: "max" },
	], "the live session switches to the profile's orchestrator");
});

test("applying a profile replaces materialized routing for agents the profile omits", async (t) => {
	const { fixture, writeStore, writeSettings } = profilesStoreFixture(t);
	writeSettings();
	// Routing materialized earlier (a previous profile, the models screen, or a
	// migration) for an agent the new profile does not mention.
	const helperPath = join(fixture.root, ".pi", "agents", "helper.md");
	writeMarkdown(helperPath, "---\nname: helper\ndescription: Helper\nmodel: openai/beta\nthinking: high\n---\nbody\n");
	const subagentsPath = join(fixture.root, ".pi", "subagents.json");
	writeFileSync(subagentsPath, `${JSON.stringify({ model_profiles: { helper: { model: "openai/beta", effort: "high" } } }, null, 2)}\n`);
	writeStore({ team: { worker: { model: "openai/alpha" } } });
	applyOnce(fixture);
	await fixture.run("gentle:profiles");

	const profiles = JSON.parse(readFileSync(subagentsPath, "utf8"));
	assert.deepEqual(profiles.model_profiles, { worker: { model: "openai/alpha" } }, "omitted agents lose their materialized route");
	const helper = readFileSync(helperPath, "utf8");
	assert.doesNotMatch(helper, /^model:/m);
	assert.doesNotMatch(helper, /^thinking:/m);
	assert.match(readFileSync(join(fixture.root, ".pi", "agents", "worker.md"), "utf8"), /model: openai\/alpha/);
	// models.json stays the profile itself, not a padded copy.
	assert.deepEqual(JSON.parse(readFileSync(fixture.globalPath, "utf8")), { worker: { model: "openai/alpha" } });
	const applied = fixture.notifications.at(-1)?.message ?? "";
	assert.match(applied, /applied profile "team"/);
});

// CodeRabbit on PR #3967 (finding 2): a confirmed replacement is a complete
// snapshot, so a phase row materialized by an earlier apply must be cleared
// when the new profile omits it, not only omitted discovered agents.
test("applying a profile that omits a materialized phase row clears it", async (t) => {
	const { fixture, writeStore, writeSettings } = profilesStoreFixture(t);
	writeSettings();
	writeStore({
		team: { worker: { model: "openai/alpha" }, authorizing: { model: "openai/phase", thinking: "high" } },
		other: { worker: { model: "openai/beta" } },
	});
	const userSubagentsPath = join(fixture.agentHome, "subagents.json");

	applyOnce(fixture, "team");
	await fixture.run("gentle:profiles");
	const afterTeam = JSON.parse(readFileSync(userSubagentsPath, "utf8"));
	assert.deepEqual(afterTeam.model_profiles?.authorizing, { model: "openai/phase", effort: "high" }, "the first apply materializes the phase row");

	applyOnce(fixture, "other");
	await fixture.run("gentle:profiles");
	const afterOther = JSON.parse(readFileSync(userSubagentsPath, "utf8"));
	assert.equal("authorizing" in (afterOther.model_profiles ?? {}), false, "the replacement clears the omitted phase row");
	assert.deepEqual(JSON.parse(readFileSync(fixture.globalPath, "utf8")), { worker: { model: "openai/beta" } }, "models.json is the replacing profile");
	assert.match(readFileSync(join(fixture.root, ".pi", "agents", "worker.md"), "utf8"), /model: openai\/beta/, "the replacing route is materialized");
});

// Finding 2, rollback half: when an apply fails after materializing routes,
// restoring the previous profile must clear phase rows the failed profile
// added but the previous one omits.
test("a failed apply's rollback clears phase rows the previous profile omits", async (t) => {
	const { fixture, storePath, settingsPath, writeStore } = profilesStoreFixture(t);
	// An unreadable settings.json makes the orchestrator write fail after the
	// routing was already materialized, which triggers the rollback path.
	writeFileSync(settingsPath, "{ not json\n");
	mkdirSync(fixture.configHome, { recursive: true });
	writeFileSync(fixture.globalPath, `${JSON.stringify({ worker: { model: "openai/beta" } }, null, 2)}\n`);
	// "team" is listed first, so applying it acts on the failed profile while
	// "old" stays the active one whose routing the rollback restores.
	writeStore({
		team: { orchestrator: { model: "nan/glm5.3" }, worker: { model: "openai/alpha" }, authorizing: { model: "openai/phase" } },
		old: { worker: { model: "openai/beta" } },
	}, "old");
	applyOnce(fixture);
	await fixture.run("gentle:profiles");

	const warning = fixture.notifications.find((entry) => /could not apply profile "team"/.test(entry.message));
	assert.ok(warning, "the failed apply is reported");
	assert.deepEqual(JSON.parse(readFileSync(fixture.globalPath, "utf8")), { worker: { model: "openai/beta" } }, "models.json is restored to the previous profile");
	const userSubagents = JSON.parse(readFileSync(join(fixture.agentHome, "subagents.json"), "utf8"));
	assert.equal("authorizing" in (userSubagents.model_profiles ?? {}), false, "the rollback clears the failed profile's phase row");
	const store = JSON.parse(readFileSync(storePath, "utf8"));
	assert.equal(store.active, "old");
});

// CodeRabbit on PR #3967 (store-location follow-up): omitted-route cleanup
// must carry the store location. A phase row materialized only in the
// project store is cleared from that store by a replacement that omits it,
// not merely from the user store.
test("replacement clears a phase row that exists only in the project store", async (t) => {
	const { fixture, writeStore, writeSettings } = profilesStoreFixture(t);
	writeSettings();
	const projectSubagentsPath = join(fixture.root, ".pi", "subagents.json");
	writeFileSync(projectSubagentsPath, `${JSON.stringify({ max_concurrency: 4, model_profiles: { authorizing: { model: "openai/phase", effort: "high" }, "review-refuter": { model: "openai/kept" } } }, null, 2)}\n`);
	writeStore({ team: { worker: { model: "openai/alpha" } } });
	applyOnce(fixture);
	await fixture.run("gentle:profiles");

	const projectStore = JSON.parse(readFileSync(projectSubagentsPath, "utf8"));
	assert.equal(projectStore.max_concurrency, 4, "unrelated store keys survive");
	assert.equal("authorizing" in (projectStore.model_profiles ?? {}), false, "the project-store phase row is cleared where it exists");
	assert.deepEqual(projectStore.model_profiles?.["review-refuter"], { model: "openai/kept" }, "provider-review exclusions still survive replacement cleanup");
	assert.deepEqual(JSON.parse(readFileSync(fixture.globalPath, "utf8")), { worker: { model: "openai/alpha" } });
});

// Store-location follow-up, reverse direction: a phase row applied to the
// user store, later claimed by a project agent of the same name. A profile
// that omits the name must clear the user-store row too, not only the
// project agent's own store and frontmatter.
test("replacement clears a user-store phase row later claimed by a project agent", async (t) => {
	const { fixture, writeStore, writeSettings } = profilesStoreFixture(t);
	writeSettings();
	writeStore({
		team: { worker: { model: "openai/alpha" }, authorizing: { model: "openai/phase", thinking: "high" } },
		other: { worker: { model: "openai/beta" } },
	});
	const userSubagentsPath = join(fixture.agentHome, "subagents.json");
	applyOnce(fixture, "team");
	await fixture.run("gentle:profiles");
	assert.deepEqual(JSON.parse(readFileSync(userSubagentsPath, "utf8")).model_profiles?.authorizing, { model: "openai/phase", effort: "high" }, "the first apply materializes the phase row in the user store");

	const phaseAgentPath = join(fixture.root, ".pi", "agents", "authorizing.md");
	writeMarkdown(phaseAgentPath, "---\nname: authorizing\ndescription: Phase agent\n---\nbody\n");
	applyOnce(fixture, "other");
	await fixture.run("gentle:profiles");

	const userStore = JSON.parse(readFileSync(userSubagentsPath, "utf8"));
	assert.equal("authorizing" in (userStore.model_profiles ?? {}), false, "the user-store row is cleared where it exists");
	assert.doesNotMatch(readFileSync(phaseAgentPath, "utf8"), /^model:/m, "the project agent's frontmatter route is dropped per existing semantics");
	assert.deepEqual(JSON.parse(readFileSync(fixture.globalPath, "utf8")), { worker: { model: "openai/beta" } });
});

// CodeRabbit on PR #3967 (rollback snapshot follow-up): replacement cleanup
// now removes omitted rows that exist only in a runtime store. If a later
// step fails, rollback must restore those rows (value and store location),
// not only replay a previous snapshot that never contained them.
test("a failed apply restores omitted runtime-store rows the rollback snapshot never contained", async (t) => {
	const { fixture, storePath, settingsPath, writeStore } = profilesStoreFixture(t);
	writeFileSync(settingsPath, "{ not json\n");
	const projectSubagentsPath = join(fixture.root, ".pi", "subagents.json");
	writeFileSync(projectSubagentsPath, `${JSON.stringify({ max_concurrency: 4, model_profiles: { authorizing: { model: "openai/phase", effort: "high" } } }, null, 2)}\n`);
	mkdirSync(fixture.configHome, { recursive: true });
	writeFileSync(fixture.globalPath, `${JSON.stringify({ worker: { model: "openai/beta" } }, null, 2)}\n`);
	writeStore({
		team: { orchestrator: { model: "nan/glm5.3" }, worker: { model: "openai/alpha" } },
		old: { worker: { model: "openai/beta" } },
	}, "old");
	applyOnce(fixture);
	await fixture.run("gentle:profiles");

	const warning = fixture.notifications.find((entry) => /could not apply profile "team"/.test(entry.message));
	assert.ok(warning, "the failed apply is reported");
	assert.deepEqual(JSON.parse(readFileSync(fixture.globalPath, "utf8")), { worker: { model: "openai/beta" } }, "models.json is restored to the previous profile");
	const projectStore = JSON.parse(readFileSync(projectSubagentsPath, "utf8"));
	assert.equal(projectStore.max_concurrency, 4, "unrelated store keys survive");
	assert.deepEqual(projectStore.model_profiles?.authorizing, { model: "openai/phase", effort: "high" }, "the omitted project-store row is restored where it lived");
	const store = JSON.parse(readFileSync(join(fixture.configHome, "profiles.json"), "utf8"));
	assert.equal(store.active, "old");
});

// CodeRabbit on PR #3967 (finding 1): an undiscovered phase row that
// exists only in a runtime store is part of the current routing, so a
// profile whose models.json routes already match must still confirm
// before the replacement clears that row.
test("apply confirmation diff includes an undiscovered runtime-store phase row", async (t) => {
	const { fixture, writeStore, writeSettings } = profilesStoreFixture(t);
	writeSettings();
	mkdirSync(fixture.configHome, { recursive: true });
	writeFileSync(fixture.globalPath, `${JSON.stringify({ worker: { model: "openai/alpha" } }, null, 2)}\n`);
	const userSubagentsPath = join(fixture.agentHome, "subagents.json");
	writeFileSync(userSubagentsPath, `${JSON.stringify({ model_profiles: { authorizing: { model: "openai/phase", effort: "high" } } }, null, 2)}\n`);
	writeStore({ team: { worker: { model: "openai/alpha" } } });
	fixture.onConfirm(async () => false);
	applyOnce(fixture);
	await fixture.run("gentle:profiles");
	assert.equal(fixture.confirmCalls.length, 1, "a runtime-only phase row the apply will clear must trigger confirmation");
	assert.match(fixture.confirmCalls[0]?.[1] ?? "", /authorizing: openai\/phase · high → inherit/, "the confirmation names the runtime-only row being cleared");
	assert.deepEqual(JSON.parse(readFileSync(userSubagentsPath, "utf8")).model_profiles?.authorizing, { model: "openai/phase", effort: "high" }, "declining leaves the runtime row in place");
});

// CodeRabbit on PR #3967 (finding 2): the rollback snapshot must also
// capture a runtime row the new profile overwrites, or rolling back to a
// previous profile that omits the row deletes the new value and loses the
// original.
test("a failed apply restores a runtime row the new profile overwrote", async (t) => {
	const { fixture, settingsPath, writeStore } = profilesStoreFixture(t);
	writeFileSync(settingsPath, "{ not json\n");
	const userSubagentsPath = join(fixture.agentHome, "subagents.json");
	writeFileSync(userSubagentsPath, `${JSON.stringify({ model_profiles: { authorizing: { model: "openai/before", effort: "high" } } }, null, 2)}\n`);
	mkdirSync(fixture.configHome, { recursive: true });
	writeFileSync(fixture.globalPath, `${JSON.stringify({}, null, 2)}\n`);
	writeStore({
		team: { orchestrator: { model: "nan/glm5.3" }, worker: { model: "openai/alpha" }, authorizing: { model: "openai/after", thinking: "low" } },
		old: {},
	}, "old");
	applyOnce(fixture);
	await fixture.run("gentle:profiles");
	assert.ok(fixture.notifications.some((entry) => /could not apply profile "team"/.test(entry.message)), "the failed apply is reported");
	assert.deepEqual(JSON.parse(readFileSync(userSubagentsPath, "utf8")).model_profiles?.authorizing, { model: "openai/before", effort: "high" }, "the overwritten runtime row's original value is restored where it lived");
});

// CodeRabbit on PR #3967 (finding 3): a snapshot row is only covered by the
// previous routing when replay restored that same store location. Replay
// of an undiscovered previous row writes the user store only, so a
// captured project-store row of the same name must still be restored.
test("a failed apply restores the project-store row replay does not rewrite", async (t) => {
	const { fixture, settingsPath, writeStore } = profilesStoreFixture(t);
	writeFileSync(settingsPath, "{ not json\n");
	const projectSubagentsPath = join(fixture.root, ".pi", "subagents.json");
	writeFileSync(projectSubagentsPath, `${JSON.stringify({ model_profiles: { authorizing: { model: "openai/project-phase", effort: "high" } } }, null, 2)}\n`);
	const userSubagentsPath = join(fixture.agentHome, "subagents.json");
	writeFileSync(userSubagentsPath, `${JSON.stringify({ model_profiles: { authorizing: { model: "openai/user-phase", effort: "low" } } }, null, 2)}\n`);
	mkdirSync(fixture.configHome, { recursive: true });
	writeFileSync(fixture.globalPath, `${JSON.stringify({ worker: { model: "openai/beta" }, authorizing: { model: "openai/prev-phase", thinking: "high" } }, null, 2)}\n`);
	writeStore({
		team: { orchestrator: { model: "nan/glm5.3" }, worker: { model: "openai/alpha" } },
		old: { worker: { model: "openai/beta" }, authorizing: { model: "openai/prev-phase", thinking: "high" } },
	}, "old");
	applyOnce(fixture);
	await fixture.run("gentle:profiles");
	assert.ok(fixture.notifications.some((entry) => /could not apply profile "team"/.test(entry.message)), "the failed apply is reported");
	assert.deepEqual(JSON.parse(readFileSync(projectSubagentsPath, "utf8")).model_profiles?.authorizing, { model: "openai/project-phase", effort: "high" }, "the project-store row replay never rewrites is restored");
	assert.deepEqual(JSON.parse(readFileSync(userSubagentsPath, "utf8")).model_profiles?.authorizing, { model: "openai/prev-phase", effort: "high" }, "the user-store row is the previous profile's replayed value, not the stale snapshot");
});

// CodeRabbit on PR #3967 (finding 6): captured rows are restored outside
// the routing replay, so a rollback whose materialization rethrows (here
// a deferred corrupt project-store clear) still restores a valid
// user-store row it deleted.
test("a failed apply restores captured rows when rollback materialization throws", async (t) => {
	const { fixture, writeStore, writeSettings } = profilesStoreFixture(t);
	writeSettings();
	rmSync(join(fixture.root, ".pi", "agents", "worker.md"), { force: true });
	writeMarkdown(join(fixture.agentHome, "agents", "worker.md"), "---\nname: worker\ndescription: Worker\n---\nbody\n");
	const projectSubagentsPath = join(fixture.root, ".pi", "subagents.json");
	const corruptProject = "{ not json\n";
	writeFileSync(projectSubagentsPath, corruptProject);
	const userSubagentsPath = join(fixture.agentHome, "subagents.json");
	writeFileSync(userSubagentsPath, `${JSON.stringify({ model_profiles: { authorizing: { model: "openai/before", effort: "high" } } }, null, 2)}\n`);
	mkdirSync(fixture.configHome, { recursive: true });
	writeFileSync(fixture.globalPath, `${JSON.stringify({}, null, 2)}\n`);
	writeStore({
		team: { orchestrator: { model: "nan/glm5.3" }, worker: { model: "openai/alpha" } },
		old: {},
	}, "old");
	applyOnce(fixture);
	await fixture.run("gentle:profiles");
	assert.ok(fixture.notifications.some((entry) => /could not apply profile "team"/.test(entry.message)), "the failed apply is reported");
	assert.deepEqual(JSON.parse(readFileSync(userSubagentsPath, "utf8")).model_profiles?.authorizing, { model: "openai/before", effort: "high" }, "the captured user-store row is restored even though rollback materialization rethrew");
	assert.equal(readFileSync(projectSubagentsPath, "utf8"), corruptProject, "the corrupt project store is unchanged");
});

// CodeRabbit on PR #3967 (finding 6): the same restore runs when no
// previously active profile was recorded, so there is no routing replay
// at all.
test("a failed apply restores captured rows when no previous profile was recorded", async (t) => {
	const { fixture, settingsPath, writeStore } = profilesStoreFixture(t);
	writeFileSync(settingsPath, "{ not json\n");
	const userSubagentsPath = join(fixture.agentHome, "subagents.json");
	writeFileSync(userSubagentsPath, `${JSON.stringify({ model_profiles: { authorizing: { model: "openai/before", effort: "high" } } }, null, 2)}\n`);
	mkdirSync(fixture.configHome, { recursive: true });
	writeFileSync(fixture.globalPath, `${JSON.stringify({}, null, 2)}\n`);
	writeStore({
		team: { orchestrator: { model: "nan/glm5.3" }, worker: { model: "openai/alpha" } },
		old: {},
	});
	applyOnce(fixture);
	await fixture.run("gentle:profiles");
	assert.ok(fixture.notifications.some((entry) => /could not apply profile "team"/.test(entry.message)), "the failed apply is reported");
	assert.deepEqual(JSON.parse(readFileSync(userSubagentsPath, "utf8")).model_profiles?.authorizing, { model: "openai/before", effort: "high" }, "the captured row is restored without a previous routing replay");
});

// CodeRabbit on PR #3967 (finding 5): an undiscovered non-clear route the
// rollback cannot replay must stay in the pending set so the diagnostic
// names it and tells the user to review and reapply.
test("rollback diagnostic names an undiscovered non-clear route that failed to replay", async (t) => {
	const { fixture, writeStore, writeSettings } = profilesStoreFixture(t);
	writeSettings();
	const userSubagentsPath = join(fixture.agentHome, "subagents.json");
	const corruptUser = "{ not json\n";
	writeFileSync(userSubagentsPath, corruptUser);
	mkdirSync(fixture.configHome, { recursive: true });
	writeFileSync(fixture.globalPath, `${JSON.stringify({ worker: { model: "openai/beta" }, authorizing: { model: "openai/prev-phase", thinking: "high" } }, null, 2)}\n`);
	writeStore({
		team: { orchestrator: { model: "nan/glm5.3" }, worker: { model: "openai/alpha" }, authorizing: { model: "openai/after", thinking: "low" } },
		old: { worker: { model: "openai/beta" }, authorizing: { model: "openai/prev-phase", thinking: "high" } },
	}, "old");
	applyOnce(fixture);
	await fixture.run("gentle:profiles");
	const warning = fixture.notifications.find((entry) => /could not apply profile "team"/.test(entry.message));
	assert.ok(warning, "the failed apply is reported");
	assert.match(warning.message, /Pending rollback routes: authorizing/, "the pending diagnostic names the undiscovered non-clear route");
	assert.match(warning.message, /Review the saved routing and reapply/, "the review instruction is present");
	assert.equal(readFileSync(userSubagentsPath, "utf8"), corruptUser, "the corrupt store is unchanged");
});

// CodeRabbit on PR #3967 (thread 5025375431): a snapshot row may only
// be skipped when rollback replay actually wrote that store location.
// A discovered project worker with a corrupt project store makes the
// rollback's non-clear worker write throw before the undiscovered
// authorizing route is ever replayed, so the captured user-store row
// must be restored instead of leaving the failed apply's value behind.
test("a failed apply restores the user-store row whose replay never ran", async (t) => {
	const { fixture, settingsPath, writeStore } = profilesStoreFixture(t);
	writeFileSync(settingsPath, "{ not json\n");
	const projectSubagentsPath = join(fixture.root, ".pi", "subagents.json");
	const corruptProject = "{ not json\n";
	writeFileSync(projectSubagentsPath, corruptProject);
	const userSubagentsPath = join(fixture.agentHome, "subagents.json");
	writeFileSync(userSubagentsPath, `${JSON.stringify({ model_profiles: { authorizing: { model: "openai/before", effort: "high" } } }, null, 2)}\n`);
	mkdirSync(fixture.configHome, { recursive: true });
	writeFileSync(fixture.globalPath, `${JSON.stringify({ worker: { model: "openai/beta" }, authorizing: { model: "openai/replayed", thinking: "high" } }, null, 2)}\n`);
	writeStore({
		team: { orchestrator: { model: "nan/glm5.3" }, worker: {}, authorizing: { model: "openai/after", thinking: "low" } },
		old: { worker: { model: "openai/beta" }, authorizing: { model: "openai/replayed", thinking: "high" } },
	}, "old");
	applyOnce(fixture);
	await fixture.run("gentle:profiles");
	assert.ok(fixture.notifications.some((entry) => /could not apply profile "team"/.test(entry.message)), "the failed apply is reported");
	assert.deepEqual(JSON.parse(readFileSync(userSubagentsPath, "utf8")).model_profiles?.authorizing, { model: "openai/before", effort: "high" }, "the captured user-store row is restored because its replay never ran");
	assert.equal(readFileSync(projectSubagentsPath, "utf8"), corruptProject, "the corrupt project store is unchanged");
});

// CodeRabbit on PR #3967 (thread 5025375438): a failed clear write is
// not a successful no-op. Importing `authorizing: {}` while the user
// store is corrupt defers the failure, and the route must stay in the
// pending set so the restore-routing diagnostic names it.
test("restore-routing names a clear route whose user-store write failed in Pending routes", async (t) => {
	const { fixture } = profilesStoreFixture(t);
	const userSubagentsPath = join(fixture.agentHome, "subagents.json");
	const corruptUser = "{ not json\n";
	writeFileSync(userSubagentsPath, corruptUser);
	writeMarkdown(fixture.exportPath, `${JSON.stringify({ kind: "gentle-pi.agent_model_routing", version: 1, agents: { authorizing: {} } }, null, 2)}\n`);
	fixture.onConfirm(async () => true);
	await fixture.run("gentle:profiles", "restore-routing");
	const warning = fixture.notifications.find((entry) => /applying it to agents failed/.test(entry.message));
	assert.ok(warning, "the failed restore-routing apply is reported");
	assert.match(warning.message, /Pending routes: authorizing/, "the pending diagnostic names the route whose clear failed");
	assert.equal(readFileSync(userSubagentsPath, "utf8"), corruptUser, "the corrupt user store is unchanged");
});

// CodeRabbit on PR #3967 (thread 5025375438): the same rule on the
// rollback path for a discovered agent — a deferred primary-clear
// failure during rollback replay keeps the agent in the pending set
// so the rollback diagnostic names it.
test("rollback diagnostic names a discovered agent whose primary clear failed to replay", async (t) => {
	const { fixture, settingsPath, writeStore } = profilesStoreFixture(t);
	writeFileSync(settingsPath, "{ not json\n");
	const projectSubagentsPath = join(fixture.root, ".pi", "subagents.json");
	const corruptProject = "{ not json\n";
	writeFileSync(projectSubagentsPath, corruptProject);
	mkdirSync(fixture.configHome, { recursive: true });
	writeFileSync(fixture.globalPath, `${JSON.stringify({ worker: { model: "openai/beta" } }, null, 2)}\n`);
	writeStore({
		team: { orchestrator: { model: "nan/glm5.3" }, worker: { model: "openai/alpha" } },
		old: { worker: {} },
	}, "old");
	applyOnce(fixture);
	await fixture.run("gentle:profiles");
	const warning = fixture.notifications.find((entry) => /could not apply profile "team"/.test(entry.message));
	assert.ok(warning, "the failed apply is reported");
	assert.match(warning.message, /Pending rollback routes: worker/, "the pending diagnostic names the discovered agent whose clear failed");
	assert.equal(readFileSync(projectSubagentsPath, "utf8"), corruptProject, "the corrupt project store is unchanged");
});

// CodeRabbit on PR #3967 (thread 5025375438): a counterpart-clear
// failure counts the same as a primary failure — the discovered user
// agent's primary clear succeeds but its project counterpart store is
// corrupt, so the agent stays pending in the rollback diagnostic.
test("rollback diagnostic names a discovered agent whose counterpart clear failed to replay", async (t) => {
	const { fixture, settingsPath, writeStore } = profilesStoreFixture(t);
	writeFileSync(settingsPath, "{ not json\n");
	rmSync(join(fixture.root, ".pi", "agents", "worker.md"), { force: true });
	writeMarkdown(join(fixture.agentHome, "agents", "worker.md"), "---\nname: worker\ndescription: Worker\n---\nbody\n");
	const projectSubagentsPath = join(fixture.root, ".pi", "subagents.json");
	const corruptProject = "{ not json\n";
	writeFileSync(projectSubagentsPath, corruptProject);
	const userSubagentsPath = join(fixture.agentHome, "subagents.json");
	writeFileSync(userSubagentsPath, `${JSON.stringify({ model_profiles: {} }, null, 2)}\n`);
	mkdirSync(fixture.configHome, { recursive: true });
	writeFileSync(fixture.globalPath, `${JSON.stringify({ worker: { model: "openai/beta" } }, null, 2)}\n`);
	writeStore({
		team: { orchestrator: { model: "nan/glm5.3" }, worker: { model: "openai/alpha" } },
		old: { worker: {} },
	}, "old");
	applyOnce(fixture);
	await fixture.run("gentle:profiles");
	const warning = fixture.notifications.find((entry) => /could not apply profile "team"/.test(entry.message));
	assert.ok(warning, "the failed apply is reported");
	assert.match(warning.message, /Pending rollback routes: worker/, "the pending diagnostic names the discovered agent whose counterpart clear failed");
	assert.equal(readFileSync(projectSubagentsPath, "utf8"), corruptProject, "the corrupt project store is unchanged");
});

test("a failed apply restores the previous profile's routing with the same replacement semantics", async (t) => {
	const { fixture, settingsPath, writeStore } = profilesStoreFixture(t);
	// An unreadable settings.json makes the orchestrator write fail after the
	// routing was already materialized, which triggers the rollback path.
	writeFileSync(settingsPath, "{ not json\n");
	const helperPath = join(fixture.root, ".pi", "agents", "helper.md");
	writeMarkdown(helperPath, "---\nname: helper\ndescription: Helper\nmodel: openai/beta\n---\nbody\n");
	const subagentsPath = join(fixture.root, ".pi", "subagents.json");
	writeFileSync(subagentsPath, `${JSON.stringify({ model_profiles: { helper: { model: "openai/beta" } } }, null, 2)}\n`);
	mkdirSync(fixture.configHome, { recursive: true });
	writeFileSync(fixture.globalPath, `${JSON.stringify({ helper: { model: "openai/beta" } }, null, 2)}\n`);
	// "team" is listed first, so Enter applies it while "old" stays the active one.
	writeStore({
		team: { orchestrator: { model: "nan/glm5.3" }, worker: { model: "openai/alpha" } },
		old: { helper: { model: "openai/beta" } },
	}, "old");
	applyOnce(fixture);
	await fixture.run("gentle:profiles");

	const warning = fixture.notifications.find((entry) => /could not apply profile "team"/.test(entry.message));
	assert.ok(warning, "the failed apply is reported");
	assert.deepEqual(JSON.parse(readFileSync(fixture.globalPath, "utf8")), { helper: { model: "openai/beta" } });
	const profiles = JSON.parse(readFileSync(subagentsPath, "utf8"));
	assert.deepEqual(profiles.model_profiles, { helper: { model: "openai/beta" } }, "the previous routing is materialized again and the failed profile's routes are cleared");
	assert.match(readFileSync(helperPath, "utf8"), /model: openai\/beta/);
	assert.doesNotMatch(readFileSync(join(fixture.root, ".pi", "agents", "worker.md"), "utf8"), /^model:/m);
	const store = JSON.parse(readFileSync(join(fixture.configHome, "profiles.json"), "utf8"));
	assert.equal(store.active, "old");
});

test("From what's running now creates a profile from the routing in effect without applying it", async (t) => {
	const { fixture, settingsPath, writeStore, writeSettings } = profilesStoreFixture(t);
	writeSettings();
	mkdirSync(fixture.configHome, { recursive: true });
	writeFileSync(fixture.globalPath, `${JSON.stringify({ worker: { model: "openai/alpha", thinking: "minimal" } }, null, 2)}\n`);
	const subagentsPath = join(fixture.root, ".pi", "subagents.json");
	writeFileSync(subagentsPath, `${JSON.stringify({ model_profiles: { worker: { model: "openai/beta", effort: "high" } } }, null, 2)}\n`);
	const workerPath = join(fixture.root, ".pi", "agents", "worker.md");
	const before = {
		models: readFileSync(fixture.globalPath, "utf8"),
		subagents: readFileSync(subagentsPath, "utf8"),
		worker: readFileSync(workerPath, "utf8"),
		settings: readFileSync(settingsPath, "utf8"),
	};
	// No default profile: the session resolves none, so launches use the global routing.
	writeStore({ "a-target": {}, "z-active": { worker: { model: "openai/beta" } } }, undefined);
	const reopened = await runProfilesNameAction(fixture, SCREEN_KEYS.newFromLive, "captured");

	const store = JSON.parse(readFileSync(join(fixture.configHome, "profiles.json"), "utf8"));
	assert.deepEqual(store.profiles.captured, {
		worker: { model: "openai/alpha", thinking: "minimal" },
		orchestrator: { model: "nan/deepseek-v4-flash", thinking: "high" },
	});
	assert.deepEqual(store.profiles["a-target"], {}, "no existing profile is overwritten");
	assert.deepEqual(store.profiles["z-active"], { worker: { model: "openai/beta" } });
	assert.equal(store.active, undefined);
	assert.equal(readFileSync(fixture.globalPath, "utf8"), before.models);
	assert.equal(readFileSync(subagentsPath, "utf8"), before.subagents);
	assert.equal(readFileSync(workerPath, "utf8"), before.worker);
	assert.equal(readFileSync(settingsPath, "utf8"), before.settings);
	assert.equal(selectedProfileTitle(reopened), "captured", "the screen shows the new profile");
	assert.match(profilesPanelFooter(reopened), /Created "captured" from what's running now\./);
});

test("From what's running now captures the live session's orchestrator over the settings defaults", async (t) => {
	const { fixture, settingsPath, writeStore, writeSettings } = profilesStoreFixture(t);
	writeSettings();
	writeStore({ "z-active": { worker: { model: "openai/beta" } } }, "z-active");
	// The session runs live on openai/omega at low effort while settings.json still
	// defaults to nan/deepseek-v4-flash at high: the capture must be the session the
	// user is actually in, not the default new sessions would get.
	fixture.setLiveModel("openai", "omega", "low");
	const settingsBefore = readFileSync(settingsPath, "utf8");
	await runProfilesNameAction(fixture, SCREEN_KEYS.newFromLive, "captured");
	const store = JSON.parse(readFileSync(join(fixture.configHome, "profiles.json"), "utf8"));
	assert.deepEqual(store.profiles.captured.orchestrator, { model: "openai/omega", thinking: "low" });
	assert.equal(readFileSync(settingsPath, "utf8"), settingsBefore, "settings are untouched");
});

/** Moves the cursor to the orchestrator row, the first row of the table. */
function chooseOrchestrator(panel: RoutingConsumerPanel): void {
	for (let step = 0; step < 4; step++) panel.handleInput("\x1b[A");
	assert.match(renderComponent(panel), /▸ Orchestrator/);
}

/** Opens the model card on the cursor row, types a search, and picks the first match. */
function chooseModel(panel: RoutingConsumerPanel, query: string): void {
	panel.handleInput("\r");
	for (const character of query) panel.handleInput(character);
	panel.handleInput("\r");
}

/** Opens the effort row on the cursor row and picks a level by moving the bracket to it. */
function chooseEffort(panel: RoutingConsumerPanel, effort: string): void {
	panel.handleInput("e");
	for (let step = 0; step < 10; step++) panel.handleInput("\x1b[D");
	for (let step = 0; step < 10 && !renderComponent(panel).includes(`[${effort}]`); step++) panel.handleInput("\x1b[C");
	assert.ok(renderComponent(panel).includes(`[${effort}]`), `effort ${effort} is offered`);
	panel.handleInput("\r");
}

/** Moves the cursor to an agent row by name. */
function chooseAgent(panel: RoutingConsumerPanel, agent: string): void {
	for (let step = 0; step < 20 && !new RegExp(`▸ ${agent}\\s`).test(renderComponent(panel)); step++) panel.handleInput("j");
	assert.match(renderComponent(panel), new RegExp(`▸ ${agent}\\s`));
}

test("models screen saves the explicit orchestrator choice into the profile", async (t) => {
	const { fixture, storePath, settingsPath, writeStore, writeSettings } = profilesStoreFixture(t);
	// Use in this session binds the fixture session in a process-wide store.
	writeSettings();
	const settingsBefore = readFileSync(settingsPath, "utf8");
	fixture.setLiveModel("openai", "alpha", "high");
	// Not the default: Save on the default also applies globally (#3484).
	writeStore({ team: { orchestrator: { model: "nan/glm5.3", thinking: "max" } } }, undefined);
	let visits = 0;
	fixture.onInput((panel) => {
		visits += 1;
		if (visits === 1) {
			assert.match(renderComponent(panel), /Orchestrator\s+nan\/glm5\.3\s+max/);
			chooseOrchestrator(panel);
			chooseModel(panel, "beta");
			chooseEffort(panel, "low");
			chooseAgent(panel, "worker");
			chooseModel(panel, "alpha");
			chooseEffort(panel, "high");
			assert.match(renderComponent(panel), /Orchestrator\s+openai\/beta\s+low/);
			panel.handleInput("\x13");
			return;
		}
		panel.handleInput("\x1b");
	});
	await fixture.run("gentle:profiles");
	const snapshot = JSON.parse(readFileSync(storePath, "utf8")).profiles.team;
	assert.deepEqual(snapshot.orchestrator, { model: "openai/beta", thinking: "low" });
	assert.deepEqual(snapshot.worker, { model: "openai/alpha", thinking: "high" });
	assert.equal(existsSync(fixture.globalPath), false, "Save never writes global routing");
	assert.equal(existsSync(join(fixture.root, ".pi", "subagents.json")), false, "Save never materializes agent routing");
	assert.equal(readFileSync(settingsPath, "utf8"), settingsBefore);
	assert.deepEqual(fixture.liveSwitches, [], "saving never switches the live model or effort");
	assert.equal(fixture.notifications.some((entry) => entry.severity === "warning"), false);

	// Use in this session still drives the live session.
	fixture.useSessionManager(profileActionManager(fixture.root));
	actOnProfile(fixture, "u");
	await fixture.run("gentle:profiles");
	assert.deepEqual(fixture.liveSwitches, [
		{ kind: "model", provider: "openai", id: "beta" },
		{ kind: "thinking", level: "low" },
	]);
	assert.equal(readFileSync(settingsPath, "utf8"), settingsBefore);
});

test("models screen leave untouched removes a stale profile orchestrator and keeps the live model on use", async (t) => {
	const { fixture, storePath, settingsPath, writeStore, writeSettings } = profilesStoreFixture(t);
	writeSettings();
	const settingsBefore = readFileSync(settingsPath, "utf8");
	fixture.setLiveModel("openai", "alpha", "low");
	// Not the default: Save on the default also applies globally (#3484).
	writeStore({ team: { orchestrator: { model: "openai/beta", thinking: "high" } } }, undefined);
	writeFileSync(fixture.globalPath, JSON.stringify({ orchestrator: { model: "openai/beta", thinking: "high" }, worker: { model: "openai/alpha" } }));
	const globalBefore = readFileSync(fixture.globalPath, "utf8");
	let visits = 0;
	fixture.onInput((panel) => {
		visits += 1;
		if (visits === 1) {
			chooseOrchestrator(panel);
			chooseModel(panel, "leave untouched");
			assert.match(renderComponent(panel), /Orchestrator\s+leave untouched/);
			panel.handleInput("\x13");
			return;
		}
		panel.handleInput("\x1b");
	});
	await fixture.run("gentle:profiles");
	assert.equal(Object.hasOwn(JSON.parse(readFileSync(storePath, "utf8")).profiles.team, "orchestrator"), false);
	assert.equal(readFileSync(fixture.globalPath, "utf8"), globalBefore, "Save never writes global routing");
	assert.equal(readFileSync(settingsPath, "utf8"), settingsBefore);
	assert.deepEqual(fixture.liveSwitches, []);
	actOnProfile(fixture, "u");
	await fixture.run("gentle:profiles");
	assert.deepEqual(fixture.liveSwitches, [], "a profile without an orchestrator keeps the live model and effort");
	assert.equal(readFileSync(settingsPath, "utf8"), settingsBefore);
});

for (const [name, keys] of [["ctrl+s", ["\x13"]], ["esc", ["\x1b"]]] as const) {
	test(`models screen ${name} ${name === "ctrl+s" ? "persists the profile without touching global state" : "persists nothing"}`, async (t) => {
		const { fixture, storePath, settingsPath, writeStore, writeSettings } = profilesStoreFixture(t);
		writeSettings();
		fixture.setLiveModel("openai", "alpha", "high");
		// Not the default: Save on the default also applies globally (#3484).
		writeStore({ team: { orchestrator: { model: "openai/alpha", thinking: "high" } } }, undefined);
		const storeBefore = readFileSync(storePath, "utf8");
		const settingsBefore = readFileSync(settingsPath, "utf8");
		let visits = 0;
		fixture.onInput((panel) => {
			visits += 1;
			if (visits === 1) {
				chooseOrchestrator(panel);
				chooseModel(panel, "beta");
				chooseEffort(panel, "low");
				for (const key of keys) panel.handleInput(key);
				return;
			}
			panel.handleInput("\x1b");
		});
		await fixture.run("gentle:profiles");
		assert.deepEqual(fixture.liveSwitches, []);
		assert.equal(readFileSync(settingsPath, "utf8"), settingsBefore);
		if (name === "ctrl+s") {
			assert.deepEqual(JSON.parse(readFileSync(storePath, "utf8")).profiles.team.orchestrator, { model: "openai/beta", thinking: "low" });
			assert.equal(existsSync(fixture.globalPath), false);
		} else {
			assert.equal(readFileSync(storePath, "utf8"), storeBefore);
			assert.equal(visits, 1, "the second esc closes the screen");
		}
	});
}

test("models screen Model ▾ and Effort ▾ set every agent to inherit and leave the orchestrator alone", async (t) => {
	const { fixture, storePath, writeStore } = profilesStoreFixture(t);
	writeStore({ team: { orchestrator: { model: "openai/alpha", thinking: "high" }, worker: { model: "openai/beta", thinking: "low" } } }, "team");
	let visits = 0;
	fixture.onInput((panel) => {
		visits += 1;
		if (visits === 1) {
			chooseOrchestrator(panel);
			panel.handleInput("j"); // the header row: every agent
			assert.match(renderComponent(panel), /▸ Agent\s+Model ▾/);
			chooseModel(panel, "inherit");
			panel.handleInput("e");
			for (let step = 0; step < 10; step++) panel.handleInput("\x1b[D");
			panel.handleInput("\r");
			panel.handleInput("\x13");
			return;
		}
		panel.handleInput("\x1b");
	});
	await fixture.run("gentle:profiles");
	const profile = JSON.parse(readFileSync(storePath, "utf8")).profiles.team;
	assert.deepEqual(profile.worker, {});
	assert.deepEqual(profile.orchestrator, { model: "openai/alpha", thinking: "high" });
});

test("models screen custom model id: a valid id lands in the draft, an invalid one changes nothing", async (t) => {
	for (const [answer, expected] of [["openai/custom-1", "openai/custom-1"], ["bad\nmodel: injected", "openai/beta"]] as const) {
		await t.test(answer.includes("\n") ? "invalid" : "valid", async (t) => {
			const { fixture, storePath, writeStore } = profilesStoreFixture(t);
			writeStore({ team: { worker: { model: "openai/beta" } } }, "team");
			fixture.answerInputs(answer);
			let visits = 0;
			fixture.onInput((panel) => {
				visits += 1;
				if (visits === 1) {
					chooseAgent(panel, "worker");
					panel.handleInput("\r");
					for (const character of "zzz") panel.handleInput(character); // no catalog match: only Custom model id… is left
					assert.match(renderComponent(panel), /▸ Custom model id…/);
					panel.handleInput("\r");
					return;
				}
				if (visits === 2) {
					assert.match(renderComponent(panel), new RegExp(`worker\\s+${expected.replace("/", "\\/")}`));
					// A rejected id leaves nothing to save, so the screen just closes.
					panel.handleInput(expected === "openai/beta" ? "\x1b" : "\x13");
					return;
				}
				panel.handleInput("\x1b");
			});
			await fixture.run("gentle:profiles");
			assert.match(fixture.inputPrompts[0]?.title ?? "", /Custom model id for worker/);
			assert.equal(JSON.parse(readFileSync(storePath, "utf8")).profiles.team.worker.model, expected);
			if (expected === "openai/beta") assert.match(fixture.panels[1] ?? "", /Custom model id must be one provider\/model line/);
		});
	}
});

test("models screen Save preserves an absent orchestrator and sibling profiles, and refreshes the default's global routing (#3484)", async (t) => {
	const { fixture, storePath, settingsPath, writeStore, writeSettings } = profilesStoreFixture(t);
	writeSettings();
	const settingsBefore = readFileSync(settingsPath, "utf8");
	fixture.setLiveModel("openai", "alpha", "low");
	writeStore({
		team: { worker: { model: "openai/beta" } },
		other: { worker: { model: "openai/beta", thinking: "high" } },
	}, "team");
	let visits = 0;
	fixture.onInput((panel) => {
		visits += 1;
		if (visits === 1) {
			assert.match(renderComponent(panel), /Orchestrator\s+leave untouched/);
			chooseAgent(panel, "worker");
			chooseModel(panel, "alpha");
			panel.handleInput("\x13");
			return;
		}
		panel.handleInput("\x1b");
	});
	await fixture.run("gentle:profiles");
	// Saving the current default runs the Make default apply (#3484): new sessions read the edit.
	assert.equal(JSON.parse(readFileSync(fixture.globalPath, "utf8")).worker?.model, "openai/alpha", "Save on the default refreshes global routing");
	const store = JSON.parse(readFileSync(storePath, "utf8"));
	assert.deepEqual(store.profiles.team, { worker: { model: "openai/alpha" } });
	assert.deepEqual(fixture.liveSwitches, []);
	assert.equal(readFileSync(settingsPath, "utf8"), settingsBefore, "global defaults remain unchanged");
	assert.deepEqual(store.profiles.other, { worker: { model: "openai/beta", thinking: "high" } });
	assert.equal(store.active, "team");
	assert.equal(visits, 2);
});

test("gentle:profiles opens on the pinned profile and Save preserves its stored orchestrator", async (t) => {
	const { fixture, storePath, settingsPath, writeStore, writeSettings, writePin, localPinPath } = profilesStoreFixture(t);
	writeSettings();
	const settingsBefore = readFileSync(settingsPath, "utf8");
	fixture.setLiveModel("openai", "alpha", "low");
	writeStore({
		team: { worker: { model: "openai/beta" } },
		other: { worker: { model: "openai/beta", thinking: "high" }, orchestrator: { model: "openai/beta", thinking: "high" } },
	}, "team");
	writePin(localPinPath, "other");
	let visits = 0;
	fixture.onInput((panel) => {
		visits += 1;
		if (visits === 1) {
			assert.equal(shownProfile(panel), "other", "the pin preselects its profile");
			assert.match(renderComponent(panel), /Orchestrator\s+openai\/beta\s+high/);
			chooseAgent(panel, "worker");
			chooseModel(panel, "alpha");
			panel.handleInput("\x13");
			return;
		}
		panel.handleInput("\x1b");
	});
	await fixture.run("gentle:profiles");
	const store = JSON.parse(readFileSync(storePath, "utf8"));
	assert.deepEqual(store.profiles.other, {
		worker: { model: "openai/alpha", thinking: "high" },
		orchestrator: { model: "openai/beta", thinking: "high" },
	});
	assert.deepEqual(fixture.liveSwitches, []);
	assert.equal(readFileSync(settingsPath, "utf8"), settingsBefore);
	assert.deepEqual(store.profiles.team, { worker: { model: "openai/beta" } });
	assert.equal(store.active, "team");
	assert.equal(visits, 2);
});

test("gentle:profiles seeds the profiles store when it is missing", async (t) => {
	const { fixture, storePath, writeSettings } = profilesStoreFixture(t);
	writeSettings();
	assert.equal(existsSync(storePath), false);
	let visits = 0;
	fixture.onInput((panel) => {
		visits += 1;
		if (visits === 1) {
			assert.equal(shownProfile(panel), "current");
			assert.match(renderComponent(panel), /Orchestrator\s+leave untouched/, "the seed captures agent routing only");
		}
		panel.handleInput("\x1b");
	});
	await fixture.run("gentle:profiles");
	const store = JSON.parse(readFileSync(storePath, "utf8"));
	assert.equal(store.kind, PROFILES_KIND);
	assert.deepEqual(store.profiles.current, {});
	assert.equal(store.active, undefined);
	assert.ok(
		fixture.notifications.some((entry) => entry.severity === "info" && /seeded the "current" profile/.test(entry.message)),
		`seeding is reported: ${JSON.stringify(fixture.notifications)}`,
	);
	assert.equal(visits, 1);
});

test("the profiles command seeds and shows the routing the runtime uses when models.json is sparse", async (t) => {
	const { fixture } = profilesStoreFixture(t);
	// No models.json at all, but routing is materialized where the runtime
	// reads it: subagents.json for worker, frontmatter only for helper.
	writeMarkdown(join(fixture.root, ".pi", "agents", "helper.md"), "---\nname: helper\ndescription: Helper\nmodel: openai/beta\n---\nbody\n");
	writeFileSync(join(fixture.root, ".pi", "subagents.json"), `${JSON.stringify({ model_profiles: { worker: { model: "openai/alpha", effort: "high" } } }, null, 2)}\n`);
	let rendered: string | undefined;
	fixture.onInput((panel) => {
		rendered = stripAnsi(renderComponent(panel));
		panel.handleInput("\x1b");
	});
	await fixture.run("gentle:profiles");

	const store = JSON.parse(readFileSync(join(fixture.configHome, "profiles.json"), "utf8"));
	assert.equal(store.active, "current", "materialized routing counts as existing routing");
	assert.deepEqual(store.profiles.current, {
		worker: { model: "openai/alpha", thinking: "high" },
		helper: { model: "openai/beta" },
	});
	assert.ok(rendered);
	assert.match(rendered, /worker\s+openai\/alpha\s+high/, "the seeded profile shows the routing in effect");
	assert.match(rendered, /helper\s+openai\/beta/);
});

for (const reader of ["readEffectiveModelConfig", "readEffectiveModelConfigAsync"] as const) {
	test(`${reader} retains frontmatter model with a profile-only effort override`, async (t) => {
		const fixture = routingConsumerFixture(t, ["worker"]);
		writeMarkdown(join(fixture.root, ".pi", "agents", "worker.md"), "---\nname: worker\ndescription: Worker\nmodel: openai-codex/gpt-5.6-terra\nthinking: high\n---\nbody\n");
		writeFileSync(join(fixture.root, ".pi", "subagents.json"), `${JSON.stringify({
			model_profiles: { worker: { effort: "low" } },
		})}\n`);

		const effective = await __testing[reader](fixture.root);
		assert.deepEqual(JSON.parse(JSON.stringify(effective.worker)), {
			model: "openai-codex/gpt-5.6-terra",
			thinking: "low",
		});
	});
}

test("effective routing prefers models.json over the materialized stores", (t) => {
	const fixture = routingConsumerFixture(t, ["worker", "helper"]);
	mkdirSync(fixture.configHome, { recursive: true });
	writeFileSync(fixture.globalPath, `${JSON.stringify({ worker: { model: "openai/alpha" } }, null, 2)}\n`);
	writeFileSync(join(fixture.root, ".pi", "subagents.json"), `${JSON.stringify({
		model_profiles: { worker: { model: "openai/beta", effort: "high" }, helper: { model: "openai/beta" } },
	}, null, 2)}\n`);
	const effective = JSON.parse(JSON.stringify(__testing.readEffectiveModelConfig(fixture.root)));
	assert.deepEqual(effective, {
		worker: { model: "openai/alpha" },
		helper: { model: "openai/beta" },
	});
	assert.equal(existsSync(join(fixture.root, ".pi", "gentle-ai", "models.json")), false, "reading never writes");
});

// Issue #2196: a profile key that names no discovered agent was silently
// ignored at launch. gentle-pi#2271: provider review roles are routed by key
// and never have an agent file, so they are never flagged.
test("the models screen flags profile keys no agent matches and never flags provider review roles", async (t) => {
	const { fixture, writeStore } = profilesStoreFixture(t);
	writeStore({
		team: {
			orchestrator: { model: "nan/glm5.3", thinking: "high" },
			worker: { model: "openai/alpha", thinking: "high" },
			"sdd-design": { model: "nan/glm5.3", thinking: "high" },
			"review-refuter": { model: "nan/glm5.3", thinking: "high" },
		},
	}, "team");
	let rendered = "";
	fixture.onInput((visited) => {
		rendered = stripAnsi(renderComponent(visited));
		visited.handleInput("\x1b");
	});
	await fixture.run("gentle:profiles");
	const flat = (rendered: string) => rendered.replace(/\s*│\s*/g, " ").replace(/\s+/g, " ");
	assert.equal(rendered.split("\n").length, 24, "the frame spans the terminal height");
	assert.match(flat(rendered), /⚠ Profile key "sdd-design" matches no agent configured in gentle-shell, so it is ignored at launch\./);
	assert.doesNotMatch(flat(rendered), /review-refuter"/, "provider review roles are never flagged");
	assert.match(rendered, /Orchestrator\s+nan\/glm5\.3\s+high/);
	assert.match(rendered, /worker\s+openai\/alpha\s+high/);
	assert.match(rendered, /review-refuter\s+nan\/glm5\.3\s+high/);
});

test("at 60 columns the unmatched-key notice wraps instead of being cut", async (t) => {
	const { fixture, writeStore } = profilesStoreFixture(t);
	writeStore({
		team: {
			worker: { model: "openai/alpha", thinking: "high" },
			"sdd-design": { model: "nan/glm5.3", thinking: "high" },
		},
	}, "team");
	let panel: { render(width: number): string[] } | undefined;
	fixture.onInput((visited) => {
		panel = visited;
		visited.handleInput("\x1b");
	});
	await fixture.run("gentle:profiles");
	assert.ok(panel);
	const narrow = stripAnsi(panel.render(60).join("\n"));
	const flat = (rendered: string) => rendered.replace(/\s*│\s*/g, " ").replace(/\s+/g, " ");
	assert.match(flat(narrow), /⚠ Profile key "sdd-design" matches no agent configured in gentle-shell, so it is ignored at launch\./);
	assert.ok(!narrow.split("\n").some((line) => line.includes("…")), "nothing is cut");
});

// Issue #2400: a subagents.json model_profiles key that matches no discovered
// agent and suggests none is ignored at launch; the screen names it. A key with
// a suggestion is left to the launch warning.
test("the models screen names subagents.json keys that match no agent and suggest none", async (t) => {
	const { fixture, writeStore } = profilesStoreFixture(t);
	// No default profile, so the session resolves none and subagents.json routes its launches.
	writeStore({ team: { worker: { model: "openai/alpha", thinking: "high" } } }, undefined);
	writeFileSync(join(fixture.root, ".pi", "subagents.json"), `${JSON.stringify({
		model_profiles: {
			worker: { model: "openai/alpha" },
			explor: { model: "openai/beta" },
			"sdd-orchestratr-x": { model: "openai/beta" },
			"gentle-ai-worker": { model: "openai/beta" },
		},
	}, null, 2)}\n`);
	let panel: { render(width: number): string[] } | undefined;
	fixture.onInput((visited) => {
		panel = visited;
		visited.handleInput("\x1b");
	});
	fixture.tui.terminal.rows = 40;
	await fixture.run("gentle:profiles");
	assert.ok(panel);
	const flat = (rendered: string) => rendered.replace(/\s*│\s*/g, " ").replace(/\s+/g, " ");
	for (const width of [120, 60]) {
		const text = stripAnsi(panel.render(width).join("\n"));
		assert.match(flat(text), /⚠ subagents\.json routes "explor", "sdd-orchestratr-x", which no agent matches, so they are ignored\./);
		assert.doesNotMatch(text, /gentle-ai-worker/, "a key with a suggestion is not listed");
		assert.ok(!text.split("\n").some((line) => line.includes("…")), `nothing is cut at ${width}`);
	}
});

// Issue #2400: when a pin wins, launches route from the pinned snapshot, so the
// subagents.json keys are not the routing in effect and are not listed.
test("the subagents.json notice stays off the screen while a pin wins", async (t) => {
	const { fixture, writeStore, writePin, localPinPath } = profilesStoreFixture(t);
	writeStore({ team: { worker: { model: "openai/alpha", thinking: "high" } } }, "team");
	writePin(localPinPath, "team");
	writeFileSync(join(fixture.root, ".pi", "subagents.json"), `${JSON.stringify({ model_profiles: { explor: { model: "openai/beta" } } }, null, 2)}\n`);
	let text = "";
	fixture.onInput((visited) => {
		text = stripAnsi(renderComponent(visited));
		visited.handleInput("\x1b");
	});
	await fixture.run("gentle:profiles");
	assert.match(text, /Used in this repo\./);
	assert.doesNotMatch(text, /subagents\.json routes/);
});

// The name prompt behind c, d, and r: the Pi host starts the field empty and
// ignores the placeholder, and every outcome must show in the reopened panel,
// because the fullscreen overlay hides notifications until it closes.
/** The keys that reach each profile action on the models screen. */
const SCREEN_KEYS = {
	rename: ["m", "\r"],
	duplicate: ["m", "j", "\r"],
	useInRepo: ["m", "j", "j", "\r"],
	delete: ["m", "j", "j", "j", "\r"],
	newCopy: ["n", "\r"],
	newFromLive: ["n", "j", "\r"],
	newEmpty: ["n", "j", "j", "\r"],
} as const;

/**
 * Runs one screen action on a profile (the shown one by default) with scripted
 * name-prompt answers, then returns the screen the loop reopened with.
 */
async function runProfilesNameAction(
	fixture: ReturnType<typeof routingConsumerFixture>,
	keys: readonly string[],
	...answers: Array<string | undefined>
): Promise<string> {
	return runProfilesNameActionOn(fixture, undefined, keys, ...answers);
}

async function runProfilesNameActionOn(
	fixture: ReturnType<typeof routingConsumerFixture>,
	name: string | undefined,
	keys: readonly string[],
	...answers: Array<string | undefined>
): Promise<string> {
	fixture.answerInputs(...answers);
	let acted = false;
	fixture.onInput((panel) => {
		if (acted) return panel.handleInput("\x1b");
		const tabs = tabNames(panel);
		for (let step = 0; name !== undefined && step < tabs.length && shownProfile(panel) !== name; step++) {
			panel.handleInput(tabs.indexOf(name) < tabs.indexOf(shownProfile(panel)) ? "\x1b[D" : "\x1b[C");
		}
		if (name !== undefined) assert.equal(shownProfile(panel), name);
		acted = true;
		for (const key of keys) panel.handleInput(key);
	});
	await fixture.run("gentle:profiles");
	return fixture.panels.at(-1) ?? "";
}

/** The profile a rendered screen shows. */
function selectedProfileTitle(rendered: string): string {
	return (rendered.split("\n")[3] ?? "").replace(/^│\s*/, "").split(/\s{3}|\s*│/)[0]?.trim() ?? "";
}

/** The feedback lines under the key hints of a rendered screen. */
function profilesPanelFooter(rendered: string): string {
	const lines = rendered.split("\n");
	const hints = lines.findIndex((line) => line.includes("enter model"));
	return lines.slice(hints + 1, hints + 3).map((line) => line.replace(/^│\s*/, "").replace(/\s*│$/, "")).join(" ").trim();
}

test("c creates the named profile, selects it, and reports it in the reopened panel", async (t) => {
	const { fixture, storePath, writeStore } = profilesStoreFixture(t);
	writeStore({ team: { worker: { model: "openai/alpha" } } }, "team");
	const reopened = await runProfilesNameAction(fixture, SCREEN_KEYS.newEmpty, " deep-work ");

	const store = JSON.parse(readFileSync(storePath, "utf8"));
	assert.deepEqual(Object.keys(store.profiles), ["team", "deep-work"]);
	assert.equal(selectedProfileTitle(reopened), "deep-work");
	assert.match(profilesPanelFooter(reopened), /Profile "deep-work" created\./);
});

test("c with an empty name creates nothing and says so in the reopened panel", async (t) => {
	const { fixture, storePath, writeStore } = profilesStoreFixture(t);
	writeStore({ team: { worker: { model: "openai/alpha" } } }, "team");
	const before = readFileSync(storePath, "utf8");
	const reopened = await runProfilesNameAction(fixture, SCREEN_KEYS.newEmpty, "  ");

	assert.equal(readFileSync(storePath, "utf8"), before, "nothing is written");
	assert.equal(selectedProfileTitle(reopened), "team");
	assert.match(profilesPanelFooter(reopened), /No profile created: no name entered\./);
});

test("d with an empty name duplicates to the suggested <name>-copy and selects it", async (t) => {
	const { fixture, storePath, writeStore } = profilesStoreFixture(t);
	writeStore({ team: { worker: { model: "openai/alpha" } } }, "team");
	const reopened = await runProfilesNameAction(fixture, SCREEN_KEYS.duplicate, "");

	// The host never shows the placeholder, so the suggestion lives in the title.
	assert.match(fixture.inputPrompts[0]?.title ?? "", /Duplicate profile "team" as \(empty = team-copy\)/);
	const store = JSON.parse(readFileSync(storePath, "utf8"));
	assert.deepEqual(store.profiles["team-copy"], { worker: { model: "openai/alpha" } });
	assert.equal(selectedProfileTitle(reopened), "team-copy");
	assert.match(profilesPanelFooter(reopened), /Profile "team" duplicated as "team-copy"\./);
});

test("d onto an existing name writes nothing and shows the conflict in the reopened panel", async (t) => {
	const { fixture, storePath, writeStore } = profilesStoreFixture(t);
	writeStore({ team: { worker: { model: "openai/alpha" } }, other: {} }, "team");
	const before = readFileSync(storePath, "utf8");
	const reopened = await runProfilesNameAction(fixture, SCREEN_KEYS.duplicate, "other");

	assert.equal(readFileSync(storePath, "utf8"), before, "nothing is written");
	assert.equal(selectedProfileTitle(reopened), "team");
	assert.match(profilesPanelFooter(reopened), /Profile not duplicated: Profile already exists: other\./);
});

test("r with an empty name leaves the profile unchanged and says so in the reopened panel", async (t) => {
	const { fixture, storePath, writeStore } = profilesStoreFixture(t);
	writeStore({ team: { worker: { model: "openai/alpha" } } }, "team");
	const before = readFileSync(storePath, "utf8");
	const reopened = await runProfilesNameAction(fixture, SCREEN_KEYS.rename, "");

	assert.match(fixture.inputPrompts[0]?.title ?? "", /Rename profile "team" to \(empty = keep team\)/);
	assert.equal(readFileSync(storePath, "utf8"), before, "nothing is written");
	assert.equal(selectedProfileTitle(reopened), "team");
	assert.match(profilesPanelFooter(reopened), /Profile "team" unchanged: no new name entered\./);
});

test("r renames the profile, keeps it selected under the new name, and reports it", async (t) => {
	const { fixture, storePath, writeStore } = profilesStoreFixture(t);
	writeStore({ team: { worker: { model: "openai/alpha" } }, other: {} }, "team");
	// Rename the second tab, so the reopened screen cannot land on it by default.
	const reopened = await runProfilesNameActionOn(fixture, "other", SCREEN_KEYS.rename, "focus");

	const store = JSON.parse(readFileSync(storePath, "utf8"));
	assert.deepEqual(Object.keys(store.profiles), ["team", "focus"]);
	assert.equal(store.active, "team");
	assert.equal(selectedProfileTitle(reopened), "focus");
	assert.match(profilesPanelFooter(reopened), /Profile "other" renamed to "focus"\./);
});

test("escape on the name prompt cancels without writing and says so in the reopened panel", async (t) => {
	const { fixture, storePath, writeStore } = profilesStoreFixture(t);
	writeStore({ team: { worker: { model: "openai/alpha" } } }, "team");
	const before = readFileSync(storePath, "utf8");
	const reopened = await runProfilesNameAction(fixture, SCREEN_KEYS.duplicate, undefined);

	assert.equal(readFileSync(storePath, "utf8"), before, "nothing is written");
	assert.match(profilesPanelFooter(reopened), /Duplicate cancelled\./);
});

// The pin is the per-repository layer of the profiles command: Use in this repo
// (profile menu) writes the clone-scoped pin inside the Git common directory,
// `/gentle:profiles publish <name>` writes the committable per-worktree
// declaration. Neither writes routing.
test("Use in this repo pins the shown profile for the clone without touching the global routing", async (t) => {
	const { fixture, storePath, localPinPath, repoPinPath, writeStore } = profilesStoreFixture(t);
	writeStore({ team: { worker: { model: "openai/alpha" } } }, "team");
	const storeBefore = readFileSync(storePath, "utf8");
	let firstPanel: RoutingConsumerPanel | undefined;
	let reopenedPanel: RoutingConsumerPanel | undefined;
	fixture.onInput((panel) => {
		if (firstPanel === undefined) {
			firstPanel = panel;
			for (const key of SCREEN_KEYS.useInRepo) panel.handleInput(key);
		} else {
			reopenedPanel = panel;
			panel.handleInput("\x1b");
		}
	});
	await fixture.run("gentle:profiles");

	assert.equal(
		readFileSync(localPinPath, "utf8"),
		`${JSON.stringify({ kind: PROFILE_PIN_KIND, version: PROFILE_PIN_VERSION, profile: "team" }, null, 2)}\n`,
	);
	assert.equal(existsSync(repoPinPath), false, "Use in this repo writes the clone-scoped layer only");
	assert.equal(readFileSync(storePath, "utf8"), storeBefore, "a pin stores a name, never routing");
	assert.match(fixture.notifications.at(-1)?.message ?? "", /pinned profile "team" for this clone in /);
	assert.ok(firstPanel);
	// The reopened screen marks the profile used in this repo (⌂) and says so;
	// ◉ stays on it because the session froze it as the default at startup.
	assert.ok(reopenedPanel);
	assert.match(stripAnsi(renderComponent(reopenedPanel)), /team ◉★⌂/);
	assert.match(stripAnsi(renderComponent(reopenedPanel)), /Used in this repo\./);
	// Rendering an existing screen must not resolve Git or read the pin again.
	setProfilePinWorktreeResolverForTesting(() => { throw new Error("unexpected pin read during render"); });
	assert.doesNotMatch(stripAnsi(renderComponent(firstPanel!)), /Used in this repo\./);
	assert.match(stripAnsi(renderComponent(reopenedPanel)), /Used in this repo\./);
});

test("the profile pin scope note sanitizes its worktree-derived path", (t) => {
	const { fixture, localPinPath: safeLocalPath, writeStore } = profilesStoreFixture(t);
	writeStore({ team: { worker: { model: "openai/alpha" } } }, "team");
	const commonDir = join(fixture.root, "git-\x1b]52;c;payload\x07-common");
	const localPath = join(commonDir, "gentle-ai", "profile-pin.json");
	writeProfilePinSync(safeLocalPath, "team");
	setProfilePinWorktreeResolverForTesting(() => ({ root: fixture.root, commonDir }));

	// Windows cannot create this hostile filename. Redirect only its disk reads;
	// the real resolver still passes the unsanitized path to production rendering.
	const originalExistsSync = fs.existsSync;
	const originalReadFileSync = fs.readFileSync;
	let hostileExistsCalls = 0;
	let hostileReadCalls = 0;
	try {
		t.mock.method(fs, "existsSync", (path: Parameters<typeof existsSync>[0]) => {
			if (path === localPath) {
				hostileExistsCalls++;
				return originalExistsSync(safeLocalPath);
			}
			return originalExistsSync(path);
		});
		t.mock.method(fs, "readFileSync", (...args: Parameters<typeof readFileSync>) => {
			if (args[0] === localPath) {
				hostileReadCalls++;
				args[0] = safeLocalPath;
			}
			return originalReadFileSync(...args);
		});
		syncBuiltinESMExports();

		const note = __testing.profilePinScopeNote(fixture.root);
		assert.ok(note);
		assert.doesNotMatch(note, /[\x00-\x1f\x7f-\x9f]/);
		assert.doesNotMatch(note, /payload/);
		assert.match(note, /profile-pin\.json/);
		assert.equal(hostileExistsCalls, 1);
		assert.equal(hostileReadCalls, 1);
	} finally {
		try {
			t.mock.restoreAll();
		} finally {
			syncBuiltinESMExports();
		}
	}
	assert.equal(fs.existsSync, originalExistsSync);
	assert.equal(fs.readFileSync, originalReadFileSync);
	assert.equal(existsSync, originalExistsSync);
	assert.equal(readFileSync, originalReadFileSync);
});

test("publish declares the profile in the worktree so the routing can be committed", async (t) => {
	const { fixture, localPinPath, repoPinPath, writeStore } = profilesStoreFixture(t);
	writeStore({ team: { worker: { model: "openai/alpha" } } }, "team");
	await fixture.run("gentle:profiles", "publish team");
	assert.equal(fixture.panelVisits(), 0, "publish is a subcommand: no screen opens");

	assert.equal(
		readFileSync(repoPinPath, "utf8"),
		`${JSON.stringify({ kind: PROFILE_PIN_KIND, version: PROFILE_PIN_VERSION, profile: "team" }, null, 2)}\n`,
	);
	assert.equal(existsSync(localPinPath), false, "publish writes the worktree declaration only");
	assert.match(fixture.notifications.at(-1)?.message ?? "", /declared profile "team" for this worktree in /);
});

test("a stale pin is named as missing instead of silently changing nothing", async (t) => {
	const { fixture, localPinPath, writeStore, writePin } = profilesStoreFixture(t);
	writeStore({ team: { worker: { model: "openai/alpha" } } }, "team");
	writePin(localPinPath, "deleted-profile");
	let rendered: string | undefined;
	fixture.onInput((panel) => {
		if (rendered === undefined) rendered = stripAnsi(renderComponent(panel));
		panel.handleInput("\x1b");
	});
	await fixture.run("gentle:profiles");
	assert.match(rendered ?? "", /⚠ The local pin names "deleted-profile", which no profile defines, so it is\s+(│\s+)?ignored/);
});

test("pinning outside a Git worktree warns and writes nothing", async (t) => {
	const { fixture, localPinPath, repoPinPath, writeStore } = profilesStoreFixture(t);
	writeStore({ team: { worker: { model: "openai/alpha" } } }, "team");
	// The fixture installs a sandbox identity; this session has no worktree at all.
	setProfilePinWorktreeResolverForTesting(() => undefined);
	let visits = 0;
	fixture.onInput((panel) => {
		assert.ok(++visits <= 2, "outside-worktree fixture repeatedly reopens and pins the panel");
		// A completed panel ignores Escape; close the next visit instead.
		if (visits === 1) for (const key of SCREEN_KEYS.useInRepo) panel.handleInput(key);
		else panel.handleInput("\x1b");
	});
	await fixture.run("gentle:profiles");
	assert.equal(existsSync(localPinPath), false);
	assert.equal(existsSync(repoPinPath), false);
	assert.match(fixture.notifications.at(-1)?.message ?? "", /not inside a Git worktree/);
	assert.match(profilesPanelFooter(fixture.panels.at(-1) ?? ""), /not inside a Git worktree, so nothing was pinned/);
});

test("Stop using in this repo removes the clone pin", async (t) => {
	const { fixture, localPinPath, writeStore, writePin } = profilesStoreFixture(t);
	writeStore({ team: { worker: { model: "openai/alpha" } } }, "team");
	writePin(localPinPath, "team");
	let firstPanel: RoutingConsumerPanel | undefined;
	fixture.onInput((panel) => {
		if (firstPanel === undefined) {
			firstPanel = panel;
			panel.handleInput("m");
			assert.match(stripAnsi(renderComponent(panel)), /Stop using in this repo/, "the menu names the toggle by its effect");
			for (const key of SCREEN_KEYS.useInRepo.slice(1)) panel.handleInput(key);
		} else {
			panel.handleInput("\x1b");
		}
	});
	await fixture.run("gentle:profiles");
	assert.equal(existsSync(localPinPath), false, "using it again removes the layer instead of rewriting it");
	assert.match(fixture.notifications.at(-1)?.message ?? "", /removed the local pin for this clone/);
});

test("the tab of the pinned profile carries ⌂ and the screen opens on it", async (t) => {
	const { fixture, localPinPath, writeStore, writePin } = profilesStoreFixture(t);
	writeStore({
		team: { worker: { model: "openai/alpha" } },
		other: { worker: { model: "openai/beta" } },
	}, "team");
	writePin(localPinPath, "other");
	let rendered: string | undefined;
	fixture.onInput((panel) => {
		if (rendered === undefined) rendered = stripAnsi(renderComponent(panel));
		panel.handleInput("\x1b");
	});
	await fixture.run("gentle:profiles");
	const tabLine = (rendered ?? "").split("\n")[1] ?? "";
	assert.match(tabLine, /other ◉⌂/, "the pin present at startup is also the session's profile");
	assert.doesNotMatch(tabLine, /team ★⌂/);
	assert.equal(selectedProfileTitle(rendered ?? ""), "other", "a winning pin is the profile the screen opens on");
});

test("an invalid pin file is surfaced by the panel instead of reading as no pin", async (t) => {
	const { fixture, localPinPath, writeStore } = profilesStoreFixture(t);
	writeStore({ team: { worker: { model: "openai/alpha" } } }, "team");
	mkdirSync(dirname(localPinPath), { recursive: true });
	writeFileSync(localPinPath, "{ not json\n");
	let rendered: string | undefined;
	fixture.onInput((panel) => {
		if (rendered === undefined) rendered = stripAnsi(renderComponent(panel));
		panel.handleInput("\x1b");
	});
	await fixture.run("gentle:profiles");
	// The notice wraps between words; the frame's border columns sit between the lines.
	assert.match((rendered ?? "").replace(/\s*│\s*/g, " ").replace(/\s+/g, " "), /⚠ The local pin file .* is not a valid pin and is ignored\./);
	assert.doesNotMatch(rendered ?? "", /which no profile defines/);
	assert.equal(readFileSync(localPinPath, "utf8"), "{ not json\n", "reading never rewrites a broken pin");
});

test("applying a profile in a pinned repository re-pins the clone and writes no global routing", async (t) => {
	const { fixture, settingsPath, localPinPath, repoPinPath, writeStore, writeSettings, writePin } = profilesStoreFixture(t);
	writeSettings();
	const settingsBefore = readFileSync(settingsPath, "utf8");
	mkdirSync(fixture.configHome, { recursive: true });
	writeFileSync(fixture.globalPath, `${JSON.stringify({ worker: { model: "openai/sentinel" } }, null, 2)}\n`);
	const modelsBefore = readFileSync(fixture.globalPath, "utf8");
	// "team" is listed first and is selected, so Enter applies it while "pinned" is the
	// profile this repository currently resolves.
	writeStore({
		team: { worker: { model: "openai/alpha" } },
		pinned: { worker: { model: "openai/beta" } },
	}, "pinned");
	writePin(localPinPath, "pinned");
	applyOnce(fixture);
	await fixture.run("gentle:profiles");

	assert.equal(
		readFileSync(localPinPath, "utf8"),
		`${JSON.stringify({ kind: PROFILE_PIN_KIND, version: PROFILE_PIN_VERSION, profile: "team" }, null, 2)}\n`,
		"the clone is re-pinned to the applied profile",
	);
	assert.equal(existsSync(repoPinPath), false, "a committed declaration is never written by an apply");
	assert.equal(readFileSync(fixture.globalPath, "utf8"), modelsBefore, "no global routing was written");
	assert.equal(readFileSync(settingsPath, "utf8"), settingsBefore, "no orchestrator was written");
	assert.equal(existsSync(join(fixture.root, ".pi", "subagents.json")), false, "no materialized routing was written");
	assert.equal(fixture.confirmCalls.length, 0, "a repo-pinned apply never asks for confirmation");
	assert.match(fixture.notifications.at(-1)?.message ?? "", /repo-scoped/);
});

test("deleting a profile is refused when a non-winning pin layer names it", async (t) => {
	const { fixture, localPinPath, repoPinPath, writeStore, writePin } = profilesStoreFixture(t);
	writeStore({
		team: { worker: { model: "openai/alpha" } },
		other: { worker: { model: "openai/beta" } },
	}, "team");
	// The local pin wins with "other"; the declaration names "team", a lower layer that
	// does not win but still names a live profile for this repository.
	writePin(localPinPath, "other");
	writePin(repoPinPath, "team");
	// The screen opens on "other" (the winning pin); go to "team" and delete it.
	actOnProfile(fixture, SCREEN_KEYS.delete, "team");
	await fixture.run("gentle:profiles");
	assert.equal(existsSync(repoPinPath), true, "the declaration survives the refused delete");
	assert.match(fixture.notifications.at(-1)?.message ?? "", /is pinned for this repository/);
	const store = JSON.parse(readFileSync(join(fixture.configHome, "profiles.json"), "utf8"));
	assert.ok(store.profiles.team, "the profile is not deleted");
	assert.ok(store.profiles.other, "the other profile is untouched");
});

test("a rename follows the clone pin and leaves the committed declaration naming the old profile", () => {
	const base = mkdtempSync(join(tmpdir(), "gentle-pi-pin-rename-"));
	try {
		const renameRoot = join(base, "worktree");
		const commonDir = join(base, "git-common");
		mkdirSync(renameRoot, { recursive: true });
		setProfilePinWorktreeResolverForTesting(() => ({ root: renameRoot, commonDir }));
		const localPath = join(commonDir, "gentle-ai", "profile-pin.json");
		const repoPath = join(renameRoot, ".pi", "gentle-ai", "profile.json");
		writeProfilePinSync(localPath, "old");
		writeProfilePinSync(repoPath, "old");
		const follow = __testing.followRenamedPin(renameRoot, "old", "new");
		assert.deepEqual(follow.followed, [localPath]);
		assert.deepEqual(follow.stillDeclared, [repoPath]);
		assert.equal(JSON.parse(readFileSync(localPath, "utf8")).profile, "new");
		assert.equal(JSON.parse(readFileSync(repoPath, "utf8")).profile, "old", "the tracked declaration is never rewritten");
	} finally {
		setProfilePinWorktreeResolverForTesting();
		rmSync(base, { recursive: true, force: true });
	}
});

// getPiModelOptions guard branches (gentle-pi regression coverage)

function makeContext(registry?: ExtensionContext["modelRegistry"]): ExtensionContext {
	return {
		cwd: process.cwd(),
		hasUI: true,
		modelRegistry: registry,
		ui: { notify() {} },
	} as unknown as ExtensionContext;
}

test("getPiModelOptions returns MODEL_CONTROL_OPTIONS when modelRegistry is absent", async () => {
	const options = await __testing.getPiModelOptions(makeContext());
	assert.deepEqual(options, ["Keep current", "Inherit active/default model", "Custom model id"]);
});

test("getPiModelOptions returns MODEL_CONTROL_OPTIONS when getAvailable throws", async () => {
	const registry = {
		getAvailable: async () => { throw new Error("registry unavailable"); },
	} as unknown as ExtensionContext["modelRegistry"];
	const options = await __testing.getPiModelOptions(makeContext(registry));
	assert.deepEqual(options, ["Keep current", "Inherit active/default model", "Custom model id"]);
});

test("getPiModelOptions returns MODEL_CONTROL_OPTIONS when getAvailable returns non-array", async () => {
	const registry = {
		getAvailable: async () => ({ provider: "openai", id: "gpt-5" }),
	} as unknown as ExtensionContext["modelRegistry"];
	const options = await __testing.getPiModelOptions(makeContext(registry));
	assert.deepEqual(options, ["Keep current", "Inherit active/default model", "Custom model id"]);
});

test("getPiModelOptions merges MODEL_CONTROL_OPTIONS with normalized sorted model list", async () => {
	const registry = {
		getAvailable: async () => [
			{ provider: "openai", id: "gpt-5.5" },
			{ provider: "anthropic", id: "opus-4" },
			{ provider: "openai", id: "gpt-5" },
		],
	} as unknown as ExtensionContext["modelRegistry"];
	const options = await __testing.getPiModelOptions(makeContext(registry));

	assert.equal(options[0], "Keep current");
	assert.equal(options[1], "Inherit active/default model");
	assert.equal(options[2], "Custom model id");

	const modelPart = options.slice(3);
	assert.deepEqual(
		modelPart,
		[
			"anthropic/opus-4",
			"openai/gpt-5",
			"openai/gpt-5.5",
		],
	);
});

test("getPiModelOptions drops models that normalize to undefined", async () => {
	const registry = {
		getAvailable: async () => [
			{ provider: "openai", id: "gpt-5" },
			{ provider: "anthropic", id: "claude 4" }, // space fails SAFE_MODEL_ID_PATTERN
			{ provider: "o|penai", id: "gpt-5" },       // pipe fails SAFE_MODEL_ID_PATTERN
		],
	} as unknown as ExtensionContext["modelRegistry"];
	const options = await __testing.getPiModelOptions(makeContext(registry));

	const modelPart = options.slice(3);
	assert.deepEqual(
		modelPart,
		[
			"openai/gpt-5",
		],
	);
});

// switchLiveOrchestrator regression coverage (gentle-pi)

test("switchLiveOrchestrator returns fallback note when modelRegistry is absent", async () => {
	const live = {
		setModel: async () => true,
		setThinkingLevel: () => {},
	} as unknown as LiveSession;
	const ctx = {
		cwd: process.cwd(),
		hasUI: true,
		ui: { notify() {} },
	} as unknown as ExtensionContext;
	const entry: AgentRoutingEntry = {
		model: "openai/gpt-5",
	};
	const result = await __testing.switchLiveOrchestrator(ctx, live, entry);
	assert.equal(
		result,
		"\nModel registry unavailable; this session keeps its current model.",
	);
});

test("switchLiveOrchestrator returns fallback note when model not found in catalog", async () => {
	const registry = {
		find: () => undefined,
	} as unknown as ExtensionContext["modelRegistry"];
	const live = {
		setModel: async () => true,
		setThinkingLevel: () => {},
	} as unknown as LiveSession;
	const ctx = {
		cwd: process.cwd(),
		hasUI: true,
		modelRegistry: registry,
		ui: { notify() {} },
	} as unknown as ExtensionContext;
	const entry: AgentRoutingEntry = {
		model: "openai/gpt-99",
	};
	const result = await __testing.switchLiveOrchestrator(ctx, live, entry);
	assert.equal(
		result,
		"\nopenai/gpt-99 is not in the model catalog; this session keeps its current model.",
	);
});

test("switchLiveOrchestrator returns note when setModel fails", async () => {
	const registry = {
		find: () => ({ provider: "openai", id: "gpt-5" }),
	} as unknown as ExtensionContext["modelRegistry"];
	const live = {
		setModel: async () => false,
		setThinkingLevel: () => {},
	} as unknown as LiveSession;
	const ctx = {
		cwd: process.cwd(),
		hasUI: true,
		modelRegistry: registry,
		ui: { notify() {} },
	} as unknown as ExtensionContext;
	const entry: AgentRoutingEntry = {
		model: "openai/gpt-5",
	};
	const result = await __testing.switchLiveOrchestrator(ctx, live, entry);
	assert.equal(result, "\nno authentication is configured for openai; this session keeps its current model.");
});

/** Reads the fixture's profiles store or fails the test: every panel-action fixture writes a valid store before acting. */
function readValidProfilesStore(path: string) {
	const result = readProfilesFileResult(path);
	if (result.status !== "valid") throw new Error(`profiles store at ${path} is ${result.status}, expected valid`);
	return result.file;
}

/** A real persisted session started under the profile integration, so Enter can bind and persist. */
function profileActionManager(root: string): SessionManager {
	const manager = SessionManager.create(root, join(root, "session-fixture"));
	manager.appendMessage({ role: "user", content: "isolated profile action", timestamp: 1 });
	createSessionProfileIntegration().start(manager, (type, data) => { manager.appendCustomEntry(type, data); }, { reason: "startup" });
	return manager;
}

test("Enter switches the live orchestrator, binds the profile, and writes nothing", async (t) => {
	const { fixture, storePath, settingsPath, writeStore, writeSettings } = profilesStoreFixture(t);
	writeSettings();
	writeStore({ team: { orchestrator: { model: "openai/beta", thinking: "high" }, worker: { model: "openai/alpha" } }, old: {} }, "old");
	const before = {
		store: readFileSync(storePath, "utf8"),
		settings: readFileSync(settingsPath, "utf8"),
	};
	const notifications: Array<{ message: string; severity: string }> = [];
	const manager = profileActionManager(fixture.root);
	const ctx = {
		cwd: fixture.root,
		hasUI: true,
		ui: { notify(message: string, severity: string) { notifications.push({ message, severity }); } },
		sessionManager: manager,
		modelRegistry: { find: () => ({ provider: "openai", id: "beta" }) },
	} as unknown as ExtensionContext;
	const models: unknown[] = [];
	const thinking: ThinkingLevel[] = [];
	const live = {
		setModel: async (model: unknown) => { models.push(model); return true; },
		setThinkingLevel(level: ThinkingLevel) { thinking.push(level); },
		getThinkingLevel(): ThinkingLevel { return "medium"; },
	};
	const file = readValidProfilesStore(storePath);
	await __testing.runProfilesPanelAction(ctx, live, storePath, file, { type: "use-session", name: "team" }, {});
	assert.deepEqual(models, [{ provider: "openai", id: "beta" }]);
	assert.deepEqual(thinking, ["high"]);
	const binding = readSessionProfileBinding(manager.getSessionId());
	assert.equal(binding?.name, "team");
	assert.equal(binding?.modelProfiles.worker?.model, "openai/alpha");
	assert.equal(readFileSync(storePath, "utf8"), before.store, "the profiles store is untouched");
	assert.equal(readFileSync(settingsPath, "utf8"), before.settings, "Pi settings are untouched");
	assert.equal(existsSync(fixture.globalPath), false, "no global models.json is written");
	assert.equal(existsSync(join(fixture.root, ".pi", "subagents.json")), false, "no materialized store is written");
	assert.equal(manager.getBranch().filter((entry) => entry.type === "custom" && entry.customType === "gentle-pi.session-profile/v1").length, 1, "only the session profile record is written");
	const applied = notifications.at(-1)?.message ?? "";
	assert.match(applied, /bound profile "team" to this session/);
	assert.match(applied, /its tab shows ◉/);
	assert.match(applied, /persisted in this session/);
	assert.match(applied, /This session now runs on openai\/beta · high/);
	assert.match(applied, /Subagents and reviewers use this session's routing snapshot/);
	assert.match(applied, /global routing, pins, and materialized stores are untouched/);
	assert.doesNotMatch(applied, /launch routing is unchanged/);
});

test("Enter switches only the selecting session's orchestrator and leaves shared defaults untouched", async (t) => {
	const { fixture, storePath, settingsPath, writeStore, writeSettings } = profilesStoreFixture(t);
	writeSettings();
	writeStore({ team: { orchestrator: { model: "openai/alpha", thinking: "high" }, worker: { model: "openai/beta" } }, old: {} }, "old");
	const beforeStore = readFileSync(storePath, "utf8");
	const beforeSettings = readFileSync(settingsPath, "utf8");
	bindSessionProfile("other-session", "old", { worker: { model: "openai/old" } });
	const switches: string[] = [];
	const thinking: ThinkingLevel[] = [];
	const manager = profileActionManager(fixture.root);
	const ctx = {
		cwd: fixture.root, hasUI: true,
		ui: { notify() {} },
		sessionManager: manager,
		modelRegistry: { find: (provider: string, id: string) => ({ provider, id }) },
	} as unknown as ExtensionContext;
	const live = {
		setModel: async (model: { provider: string; id: string }) => { switches.push(`${model.provider}/${model.id}`); return true; },
		setThinkingLevel: (level: ThinkingLevel) => { thinking.push(level); },
		getThinkingLevel: (): ThinkingLevel => "medium",
	} as unknown as LiveSession;
	await __testing.runProfilesPanelAction(ctx, live, storePath, readValidProfilesStore(storePath), { type: "use-session", name: "team" });
	assert.deepEqual(switches, ["openai/alpha"]);
	assert.deepEqual(thinking, ["high"]);
	assert.equal(readSessionProfileBinding(manager.getSessionId())?.name, "team");
	assert.equal(readSessionProfileBinding("other-session")?.modelProfiles.worker?.model, "openai/old");
	assert.equal(readSessionProfileBinding("unbound-session"), undefined);
	assert.equal(readFileSync(storePath, "utf8"), beforeStore);
	assert.equal(readFileSync(settingsPath, "utf8"), beforeSettings);
	assert.equal(existsSync(fixture.globalPath), false);
	assert.equal(existsSync(join(fixture.root, ".pi", "subagents.json")), false);
});

test("reviewer routing uses the selecting session snapshot without leaking to other sessions", (t) => {
	const { fixture, writeStore } = profilesStoreFixture(t);
	// No active profile: an unbound session inherits none, so it reads the global routing.
	writeStore({ team: {} });
	mkdirSync(fixture.configHome, { recursive: true });
	writeFileSync(fixture.globalPath, JSON.stringify({ "review-risk": { model: "openai/global" }, "review-reliability": { model: "openai/global" } }));
	resetFrozenInheritedProfilesForTesting();
	t.after(() => { resetSessionProfileBindingsForTesting(); resetFrozenInheritedProfilesForTesting(); });
	bindSessionProfile("selecting-session", "team", { "review-risk": { model: "openai/session", thinking: "high" } });
	const selected = __testing.readReviewerModelConfig(fixture.root, "selecting-session");
	assert.equal(selected["review-risk"]?.model, "openai/session");
	assert.equal(selected["review-reliability"], undefined, "a complete session snapshot never falls back per role");
	assert.equal(__testing.readReviewerModelConfig(fixture.root, "other-session")["review-risk"]?.model, "openai/global");
	assert.equal(__testing.readReviewerModelConfig(fixture.root, undefined)["review-risk"]?.model, "openai/global");
});

test("reviewer routing follows the profile the session froze at startup, not later global routing", (t) => {
	const { fixture, writeStore } = profilesStoreFixture(t);
	resetFrozenInheritedProfilesForTesting();
	t.after(() => resetFrozenInheritedProfilesForTesting());
	writeStore({ sol: { "review-risk": { model: "openai/sol" } } }, "sol");
	writeFileSync(fixture.globalPath, JSON.stringify({ "review-risk": { model: "nan/flash" } }));
	freezeSessionProfileAtStartup({ sessionId: "frozen-session", cwd: fixture.root, configHome: fixture.configHome });
	assert.equal(__testing.reviewHostRelaySelection("risk", __testing.readReviewerModelConfig(fixture.root, "frozen-session")).selection, "openai/sol");
	assert.equal(__testing.reviewHostRelaySelection("risk", __testing.readReviewerModelConfig(fixture.root, undefined)).selection, "nan/flash");
});

test("A3 provider review roles keep the explicit session binding ahead of the frozen orchestrator", (t) => {
	const { fixture, writeStore, writeSettings } = profilesStoreFixture(t);
	resetFrozenInheritedProfilesForTesting();
	t.after(() => resetFrozenInheritedProfilesForTesting());
	writeStore({ sol: { orchestrator: { model: "openai/frozen" } } }, "sol");
	writeSettings({ defaultProvider: "nan", defaultModel: "flash" });
	freezeSessionProfileAtOwnStart({ sessionId: "bound-session", cwd: fixture.root, configHome: fixture.configHome });
	bindSessionProfile("bound-session", "sol", { orchestrator: { model: "openai/sol", thinking: "high" }, "review-validator": { model: "openai/validator" } });
	const routing = __testing.readReviewerModelConfig(fixture.root, "bound-session");
	assert.deepEqual(__testing.reviewHostRelaySelection("review-refuter", routing), { selection: "openai/sol", thinking: "high", routingKey: "review-refuter" });
	assert.equal(__testing.reviewHostRelaySelection("review-validator", routing).selection, "openai/validator");
	assert.deepEqual(__testing.reviewHostRelaySelection("risk", routing), { routingKey: "review-risk" }, "lens roles stay fail-closed");
	assert.equal(__testing.reviewHostRelaySelection("review-refuter", {}).selection, "nan/flash", "without a session orchestrator the persisted default still applies");
	// A role that fell back names where its effort really came from, not the lens routing it lacked.
	assert.equal(__testing.reviewHostRelaySelection("review-refuter", routing, "session profile binding").routingSource, "session profile binding (orchestrator entry)");
	assert.equal(__testing.reviewHostRelaySelection("review-refuter", {}, "session profile binding").routingSource, "Pi persisted default (settings.json)");
	assert.equal(__testing.reviewHostRelaySelection("review-validator", routing, "session profile binding").routingSource, "session profile binding");
	// A role with its own effort but no model borrows only the model: the effort's source stays its own routing.
	const ownEffort = __testing.reviewHostRelaySelection("review-refuter", { ...routing, "review-refuter": { thinking: "low" } }, "session profile binding");
	assert.deepEqual([ownEffort.selection, ownEffort.thinking, ownEffort.routingSource], ["openai/sol", "low", "session profile binding"]);
	bindSessionProfile("bound-session", "sol", {});
	const withoutOrchestrator = __testing.readReviewerModelConfig(fixture.root, "bound-session");
	for (const role of ["review-refuter", "review-validator"]) {
		assert.equal(__testing.reviewHostRelaySelection(role, withoutOrchestrator).selection, "nan/flash", "an explicit binding never borrows the old frozen orchestrator");
	}
});

test("A3 S5: a resumed session reads its startup record's orchestrator for the provider review roles", (t) => {
	const { fixture, storePath, settingsPath, writeStore, writeSettings } = profilesStoreFixture(t);
	resetFrozenInheritedProfilesForTesting();
	t.after(() => resetFrozenInheritedProfilesForTesting());
	// #2863: a later process opening the session has no in-memory freeze; the
	// startup record is what gives reviewers the profile's orchestrator instead
	// of the persisted default. The authority publishes exactly this binding:
	// the record's origin and its full definition, orchestrator included.
	const orchestrator = { model: "openai/sol", thinking: "medium" as const };
	const team = { orchestrator, "review-risk": { model: "openai/sol-risk" } };
	writeStore({ sol: team }, "sol");
	writeSettings({ defaultProvider: "nan", defaultModel: "flash" });
	const before = [readFileSync(storePath, "utf8"), readFileSync(settingsPath, "utf8")];
	bindSessionProfile("recorded-session", "sol", team, { origin: "global" });
	assert.equal(readSessionProfileBinding("recorded-session")?.origin, "global", "the record is the session's startup state, not an explicit choice");
	const routing = __testing.readReviewerModelConfig(fixture.root, "recorded-session");
	for (const role of ["review-refuter", "review-validator"]) {
		assert.deepEqual(__testing.reviewHostRelaySelection(role, routing), { selection: "openai/sol", thinking: "medium", routingKey: role });
	}
	assert.equal(__testing.reviewHostRelaySelection("risk", routing).selection, "openai/sol-risk");
	assert.deepEqual([readFileSync(storePath, "utf8"), readFileSync(settingsPath, "utf8")], before, "reading the record never writes shared state");
});

// S3: sessions from before A2 never recorded a startup state, so they keep
// today's behavior; only these sessions still miss the orchestrator on resume.
test("A3 S3: a pre-A2 session without a startup record keeps the persisted-default reviewer fallback", (t) => {
	const { fixture, writeStore, writeSettings } = profilesStoreFixture(t);
	resetFrozenInheritedProfilesForTesting();
	t.after(() => resetFrozenInheritedProfilesForTesting());
	writeStore({ sol: { orchestrator: { model: "openai/sol" }, "review-risk": { model: "openai/sol-risk" } } }, "sol");
	writeSettings({ defaultProvider: "nan", defaultModel: "flash" });
	freezeSessionProfileAtStartup({ sessionId: "inherited-session", cwd: fixture.root, configHome: fixture.configHome });
	const routing = __testing.readReviewerModelConfig(fixture.root, "inherited-session");
	assert.equal(__testing.reviewHostRelaySelection("risk", routing).selection, "openai/sol-risk");
	assert.equal(__testing.reviewHostRelaySelection("review-refuter", routing).selection, "nan/flash");
});

// #2863: A3 closes the own-start in-memory half and the resume half through the record.
for (const role of ["review-refuter", "review-validator"]) {
	test(`A3 ${role} uses the orchestrator frozen at the session's own start`, (t) => {
		const { fixture, storePath, settingsPath, writeStore, writeSettings } = profilesStoreFixture(t);
		resetFrozenInheritedProfilesForTesting();
		t.after(() => resetFrozenInheritedProfilesForTesting());
		const orchestrator = { model: "openai/sol", thinking: "medium", tier: "fast" };
		writeStore({ sol: { orchestrator, "review-risk": { model: "openai/sol-risk" } } }, "sol");
		writeSettings({ defaultProvider: "nan", defaultModel: "flash" });
		freezeSessionProfileAtOwnStart({ sessionId: "own-start-session", cwd: fixture.root, configHome: fixture.configHome });
		writeStore({ sol: { orchestrator: { model: "openai/later" } } }, "sol");
		const beforeStore = readFileSync(storePath, "utf8");
		const beforeSettings = readFileSync(settingsPath, "utf8");
		const routing = __testing.readReviewerModelConfig(fixture.root, "own-start-session");
		assert.deepEqual(__testing.reviewHostRelaySelection(role, routing), { selection: "openai/sol", thinking: "medium", routingKey: role });
		assert.deepEqual(routing.orchestrator, orchestrator, "the full frozen entry survives later profile edits");
		assert.equal(__testing.reviewHostRelaySelection("risk", routing).selection, "openai/sol-risk");
		assert.equal(readFileSync(storePath, "utf8"), beforeStore);
		assert.equal(readFileSync(settingsPath, "utf8"), beforeSettings);
	});
}

test("A3 a frozen profile without an orchestrator keeps the settings.json reviewer fallback", (t) => {
	const { fixture, writeStore, writeSettings } = profilesStoreFixture(t);
	resetFrozenInheritedProfilesForTesting();
	t.after(() => resetFrozenInheritedProfilesForTesting());
	writeStore({ sol: { "review-risk": { model: "openai/sol-risk" } } }, "sol");
	writeSettings({ defaultProvider: "nan", defaultModel: "flash", defaultThinkingLevel: "low" });
	freezeSessionProfileAtOwnStart({ sessionId: "no-orchestrator-session", cwd: fixture.root, configHome: fixture.configHome });
	const routing = __testing.readReviewerModelConfig(fixture.root, "no-orchestrator-session");
	for (const role of ["review-refuter", "review-validator"]) {
		assert.deepEqual(__testing.reviewHostRelaySelection(role, routing), { selection: "nan/flash", thinking: "low", routingKey: role });
	}
});

test("A3 a profile without an orchestrator clears a stale materialized reviewer fallback at own start", (t) => {
	const { fixture, settingsPath, writeStore, writeSettings } = profilesStoreFixture(t);
	writeStore({ sol: { "review-risk": { model: "openai/sol-risk" } } }, "sol");
	writeSettings({ defaultProvider: "openai", defaultModel: "current", defaultThinkingLevel: "low" });
	writeFileSync(fixture.globalPath, JSON.stringify({ orchestrator: { model: "openai/stale", tier: "fast" } }));
	const beforeModels = readFileSync(fixture.globalPath, "utf8");
	const beforeSettings = readFileSync(settingsPath, "utf8");

	freezeSessionProfileAtOwnStart({ sessionId: "stale-orchestrator-session", cwd: fixture.root, configHome: fixture.configHome });
	const routing = __testing.readReviewerModelConfig(fixture.root, "stale-orchestrator-session");
	const roles = ["review-refuter", "review-validator"];
	const selections = roles.map((role) => __testing.reviewHostRelaySelection(role, routing));
	assert.equal(readFileSync(fixture.globalPath, "utf8"), beforeModels);
	assert.equal(readFileSync(settingsPath, "utf8"), beforeSettings);
	assert.deepEqual(selections, roles.map((role) => ({ selection: "openai/current", thinking: "low", routingKey: role })));
});

test("A3 frozen orchestrator never fills an unconfigured lens model", (t) => {
	const { fixture, writeStore, writeSettings } = profilesStoreFixture(t);
	resetFrozenInheritedProfilesForTesting();
	t.after(() => resetFrozenInheritedProfilesForTesting());
	writeStore({ sol: { orchestrator: { model: "openai/sol" }, "review-risk": { thinking: "high" } } }, "sol");
	writeSettings({ defaultProvider: "nan", defaultModel: "flash" });
	freezeSessionProfileAtOwnStart({ sessionId: "lens-session", cwd: fixture.root, configHome: fixture.configHome });
	const routing = __testing.readReviewerModelConfig(fixture.root, "lens-session");
	assert.deepEqual(__testing.reviewHostRelaySelection("risk", routing), { thinking: "high", routingKey: "review-risk" });
	assert.deepEqual(__testing.reviewHostRelaySelection("reliability", routing), { routingKey: "review-reliability" });
});

test("A3 provider review roles still skip the orchestrator fallback for a repository pin", (t) => {
	const { fixture, writeStore, writeSettings, localPinPath, writePin } = profilesStoreFixture(t);
	resetFrozenInheritedProfilesForTesting();
	t.after(() => resetFrozenInheritedProfilesForTesting());
	// Pinned routing drops the orchestrator key, so the pin's own orchestrator never feeds the fallback.
	writeStore({ pinned: { orchestrator: { model: "openai/pinned" }, "review-risk": { model: "openai/pinned-risk" } } });
	writePin(localPinPath, "pinned");
	writeSettings({ defaultProvider: "nan", defaultModel: "flash" });
	const routing = __testing.readReviewerModelConfig(fixture.root, undefined);
	assert.equal(__testing.reviewHostRelaySelection("risk", routing).selection, "openai/pinned-risk");
	assert.equal(__testing.reviewHostRelaySelection("review-refuter", routing).selection, "nan/flash");
	assert.equal(__testing.reviewHostRelaySelection("review-validator", routing).selection, "nan/flash");
});

test("reviewer routing keeps a frozen pin snapshot after the pin changes", (t) => {
	const { fixture, writeStore, writeSettings, localPinPath, writePin } = profilesStoreFixture(t);
	resetFrozenInheritedProfilesForTesting();
	t.after(() => resetFrozenInheritedProfilesForTesting());
	writeStore({
		pinned: { orchestrator: { model: "openai/pinned" }, "review-risk": { model: "openai/pinned-risk" } },
		later: { "review-risk": { model: "openai/later-risk" }, "review-refuter": { model: "openai/later-refuter" } },
	});
	writePin(localPinPath, "pinned");
	writeSettings({ defaultProvider: "nan", defaultModel: "flash" });
	freezeSessionProfileAtStartup({ sessionId: "pinned-session", cwd: fixture.root, configHome: fixture.configHome });
	writePin(localPinPath, "later");
	const routing = __testing.readReviewerModelConfig(fixture.root, "pinned-session");
	assert.equal(__testing.reviewHostRelaySelection("risk", routing).selection, "openai/pinned-risk");
	assert.equal(__testing.reviewHostRelaySelection("review-refuter", routing).selection, "nan/flash");
	assert.equal(__testing.reviewHostRelaySelection("review-validator", routing).selection, "nan/flash");
});

test("reviewer routing of a session frozen without a profile ignores a pin added later", (t) => {
	const { fixture, writeStore, localPinPath, writePin } = profilesStoreFixture(t);
	resetFrozenInheritedProfilesForTesting();
	t.after(() => resetFrozenInheritedProfilesForTesting());
	writeStore({ later: { "review-risk": { model: "openai/later-risk" } } });
	mkdirSync(fixture.configHome, { recursive: true });
	writeFileSync(fixture.globalPath, JSON.stringify({ "review-risk": { model: "openai/global" } }));
	freezeSessionProfileAtStartup({ sessionId: "unpinned-session", cwd: fixture.root, configHome: fixture.configHome });
	writePin(localPinPath, "later");
	assert.equal(__testing.reviewHostRelaySelection("risk", __testing.readReviewerModelConfig(fixture.root, "unpinned-session")).selection, "openai/global");
});

test("reviewer routing in follow mode reads the profile the target resolves now", (t) => {
	const { fixture, writeStore, localPinPath, writePin } = profilesStoreFixture(t);
	resetFrozenInheritedProfilesForTesting();
	const previous = process.env.GENTLE_PI_PROFILE_FOLLOW;
	process.env.GENTLE_PI_PROFILE_FOLLOW = "1";
	t.after(() => {
		if (previous === undefined) delete process.env.GENTLE_PI_PROFILE_FOLLOW;
		else process.env.GENTLE_PI_PROFILE_FOLLOW = previous;
		resetFrozenInheritedProfilesForTesting();
	});
	writeStore({ sol: { "review-risk": { model: "openai/sol" } } }, "sol");
	mkdirSync(fixture.configHome, { recursive: true });
	writeFileSync(fixture.globalPath, JSON.stringify({ "review-risk": { model: "openai/global" } }));
	assert.equal(__testing.reviewHostRelaySelection("risk", __testing.readReviewerModelConfig(fixture.root, "follow-session")).selection, "openai/sol");
	writeStore({ sol: { "review-risk": { model: "openai/sol" } }, moon: { "review-risk": { model: "openai/moon" } } }, "moon");
	assert.equal(__testing.reviewHostRelaySelection("risk", __testing.readReviewerModelConfig(fixture.root, "follow-session")).selection, "openai/moon");
});

test("provider review roles ignore an orchestrator saved in global routing", (t) => {
	const { fixture, writeStore, writeSettings } = profilesStoreFixture(t);
	resetFrozenInheritedProfilesForTesting();
	writeStore({ team: {} });
	writeSettings({ defaultProvider: "nan", defaultModel: "flash" });
	mkdirSync(fixture.configHome, { recursive: true });
	writeFileSync(fixture.globalPath, JSON.stringify({ orchestrator: { model: "openai/stale" } }));
	const routing = __testing.readReviewerModelConfig(fixture.root, undefined);
	assert.equal(__testing.reviewHostRelaySelection("review-refuter", routing).selection, "nan/flash");
	assert.equal(__testing.reviewHostRelaySelection("review-validator", routing).selection, "nan/flash");
});

test("reviewer routing of a session frozen without a profile uses a foreign repository's own pin", (t) => {
	const { fixture, writeStore } = profilesStoreFixture(t);
	resetFrozenInheritedProfilesForTesting();
	t.after(() => resetFrozenInheritedProfilesForTesting());
	const foreignRoot = join(fixture.root, "foreign");
	const identity = (path: string) => path.startsWith(foreignRoot)
		? { root: foreignRoot, commonDir: join(foreignRoot, ".git") }
		: { root: join(fixture.root, "worktree"), commonDir: join(fixture.root, "git-common") };
	setProfilePinWorktreeResolverForTesting(identity);
	writeStore({ theirs: { "review-risk": { model: "openai/theirs" } } });
	mkdirSync(fixture.configHome, { recursive: true });
	writeFileSync(fixture.globalPath, JSON.stringify({ "review-risk": { model: "openai/global" } }));
	freezeSessionProfileAtStartup({ sessionId: "home-session", cwd: fixture.root, configHome: fixture.configHome });
	const foreignPin = join(foreignRoot, ".git", "gentle-ai", "profile-pin.json");
	mkdirSync(dirname(foreignPin), { recursive: true });
	writeFileSync(foreignPin, `${JSON.stringify({ kind: PROFILE_PIN_KIND, version: PROFILE_PIN_VERSION, profile: "theirs" }, null, 2)}\n`);
	assert.equal(__testing.reviewHostRelaySelection("risk", __testing.readReviewerModelConfig(foreignRoot, "home-session", fixture.root)).selection, "openai/theirs");
	assert.equal(__testing.reviewHostRelaySelection("risk", __testing.readReviewerModelConfig(fixture.root, "home-session", fixture.root)).selection, "openai/global", "the session's own repository still ignores pins");
});

test("reviewer routing of a session started outside Git uses the target repository's pin", (t) => {
	const { fixture, writeStore } = profilesStoreFixture(t);
	resetFrozenInheritedProfilesForTesting();
	t.after(() => resetFrozenInheritedProfilesForTesting());
	const repoRoot = join(fixture.root, "repo");
	const outside = join(fixture.root, "outside");
	mkdirSync(outside, { recursive: true });
	setProfilePinWorktreeResolverForTesting((path: string) => path.startsWith(repoRoot) ? { root: repoRoot, commonDir: join(repoRoot, ".git") } : undefined);
	writeStore({ theirs: { "review-risk": { model: "openai/theirs" } } });
	mkdirSync(fixture.configHome, { recursive: true });
	writeFileSync(fixture.globalPath, JSON.stringify({ "review-risk": { model: "openai/global" } }));
	freezeSessionProfileAtStartup({ sessionId: "outside-session", cwd: outside, configHome: fixture.configHome });
	const pin = join(repoRoot, ".git", "gentle-ai", "profile-pin.json");
	mkdirSync(dirname(pin), { recursive: true });
	writeFileSync(pin, `${JSON.stringify({ kind: PROFILE_PIN_KIND, version: PROFILE_PIN_VERSION, profile: "theirs" }, null, 2)}\n`);
	assert.equal(__testing.reviewHostRelaySelection("risk", __testing.readReviewerModelConfig(repoRoot, "outside-session", outside)).selection, "openai/theirs");
});

test("Enter preserves session-only routing when the orchestrator is absent or cannot switch", async (t) => {
	for (const rejected of [false, true]) {
		const { fixture, storePath, settingsPath, writeStore, writeSettings } = profilesStoreFixture(t);
		writeSettings();
		writeStore({ team: {
			worker: { model: "openai/alpha" },
			...(rejected ? { orchestrator: { model: "openai/beta", thinking: "high" as const } } : {}),
		} }, undefined);
		const storeBefore = readFileSync(storePath, "utf8");
		const settingsBefore = readFileSync(settingsPath, "utf8");
		const notifications: string[] = [];
		let modelCalls = 0;
		let thinkingCalls = 0;
		const manager = profileActionManager(fixture.root);
		const ctx = {
			cwd: fixture.root,
			hasUI: true,
			ui: { notify(message: string) { notifications.push(message); } },
			sessionManager: manager,
			modelRegistry: { find: () => ({ provider: "openai", id: "beta" }) },
		} as unknown as ExtensionContext;
		const live = {
			setModel: async () => { modelCalls++; return false; },
			setThinkingLevel() { thinkingCalls++; },
			getThinkingLevel(): ThinkingLevel { return "medium"; },
		};
		await __testing.runProfilesPanelAction(ctx, live, storePath, readValidProfilesStore(storePath), { type: "use-session", name: "team" }, {});
		assert.equal(modelCalls, rejected ? 1 : 0);
		assert.equal(thinkingCalls, 0);
		assert.equal(readSessionProfileBinding(manager.getSessionId())?.modelProfiles.worker?.model, "openai/alpha");
		assert.equal(readFileSync(storePath, "utf8"), storeBefore);
		assert.equal(readFileSync(settingsPath, "utf8"), settingsBefore);
		assert.equal(existsSync(fixture.globalPath), false);
		assert.equal(existsSync(join(fixture.root, ".pi", "subagents.json")), false);
		if (rejected) assert.match(notifications.at(-1) ?? "", /no authentication is configured for openai; this session keeps its current model/);
		else assert.doesNotMatch(notifications.at(-1) ?? "", /This session now runs/);
	}
});

// B1 private snapshot identity (gentle-shell#3840): Use in this session with
// unsaved edits binds the edited copy as a private snapshot; the store keeps
// the saved definition and every other session keeps reading it.
test("Enter with unsaved edits binds a private snapshot and writes nothing to the store (#3840)", async (t) => {
	const { fixture, storePath, settingsPath, writeStore, writeSettings } = profilesStoreFixture(t);
	writeSettings();
	writeStore({ team: { worker: { model: "openai/alpha" } } }, undefined);
	const storeBefore = readFileSync(storePath, "utf8");
	const settingsBefore = readFileSync(settingsPath, "utf8");
	const manager = profileActionManager(fixture.root);
	const notifications: string[] = [];
	const ctx = {
		cwd: fixture.root,
		hasUI: true,
		ui: { notify(message: string) { notifications.push(message); } },
		sessionManager: manager,
	} as unknown as ExtensionContext;
	const live = { setModel: async () => true, setThinkingLevel() {}, getThinkingLevel(): ThinkingLevel { return "medium"; } };
	const edited = { worker: { model: "openai/edited" } };
	await __testing.runProfilesPanelAction(ctx, live, storePath, readValidProfilesStore(storePath), { type: "use-session", name: "team", config: edited }, {});
	const binding = readSessionProfileBinding(manager.getSessionId());
	assert.equal(binding?.snapshot, true, "the edited copy binds as a private snapshot");
	assert.deepEqual(binding?.modelProfiles, edited);
	assert.equal(typeof binding?.sourceDigest, "string");
	assert.ok((binding?.sourceDigest ?? "").length > 0);
	assert.equal(readFileSync(storePath, "utf8"), storeBefore, "profiles.json is byte-identical");
	assert.equal(readFileSync(settingsPath, "utf8"), settingsBefore);
	const records = manager.getBranch().filter((entry) => (entry as { customType?: string }).customType === SESSION_PROFILE_CUSTOM_TYPE);
	const data = (records.at(-1) as { data?: { snapshot?: unknown; origin?: unknown; name?: unknown } })?.data;
	assert.equal(data?.snapshot, true, "the record Pi stores carries the marker");
	assert.equal(data?.origin, "user");
	assert.equal(data?.name, "team");
});

test("Enter with the saved routes in another key order is not an edit (#3840)", async (t) => {
	const { fixture, storePath, writeStore, writeSettings } = profilesStoreFixture(t);
	writeSettings();
	writeStore({ team: { worker: { model: "openai/alpha" }, reviewer: { model: "openai/beta" } } }, undefined);
	const manager = profileActionManager(fixture.root);
	const ctx = { cwd: fixture.root, hasUI: true, ui: { notify() {} }, sessionManager: manager } as unknown as ExtensionContext;
	const live = { setModel: async () => true, setThinkingLevel() {}, getThinkingLevel(): ThinkingLevel { return "medium"; } };
	const reordered = { reviewer: { model: "openai/beta" }, worker: { model: "openai/alpha" } };
	await __testing.runProfilesPanelAction(ctx, live, storePath, readValidProfilesStore(storePath), { type: "use-session", name: "team", config: reordered }, {});
	const binding = readSessionProfileBinding(manager.getSessionId());
	assert.equal(binding?.name, "team");
	assert.equal(binding?.snapshot, undefined, "key order alone is not an edit");
});

test("Enter with a config equal to the saved definition binds without the snapshot marker (#3840)", async (t) => {
	const { fixture, storePath, writeStore, writeSettings } = profilesStoreFixture(t);
	writeSettings();
	writeStore({ team: { worker: { model: "openai/alpha" } } }, undefined);
	const storeBefore = readFileSync(storePath, "utf8");
	const manager = profileActionManager(fixture.root);
	const ctx = {
		cwd: fixture.root,
		hasUI: true,
		ui: { notify() {} },
		sessionManager: manager,
	} as unknown as ExtensionContext;
	const live = { setModel: async () => true, setThinkingLevel() {}, getThinkingLevel(): ThinkingLevel { return "medium"; } };
	await __testing.runProfilesPanelAction(ctx, live, storePath, readValidProfilesStore(storePath), { type: "use-session", name: "team", config: { worker: { model: "openai/alpha" } } }, {});
	const binding = readSessionProfileBinding(manager.getSessionId());
	assert.equal(binding?.name, "team");
	assert.equal(binding?.snapshot, undefined, "an unedited selection is not a snapshot");
	assert.equal(binding?.sourceDigest, undefined);
	assert.equal(readFileSync(storePath, "utf8"), storeBefore);
});

test("the panel Enter path binds unsaved edits as a snapshot instead of saving them (#3840)", async (t) => {
	const { fixture, storePath, writeStore, writeSettings } = profilesStoreFixture(t);
	writeSettings();
	writeStore({ team: { worker: { model: "openai/alpha" } } }, undefined);
	const storeBefore = readFileSync(storePath, "utf8");
	const manager = profileActionManager(fixture.root);
	const notifications: string[] = [];
	const edited = { worker: { model: "openai/edited" } };
	let screens = 0;
	const ui = {
		notify(message: string) { notifications.push(message); },
		custom: async () => {
			screens += 1;
			return screens === 1 ? { type: "use-session", name: "team", config: edited } : { type: "close" };
		},
		input: async () => undefined,
	};
	const ctx = { cwd: fixture.root, hasUI: true, ui, sessionManager: manager } as unknown as ExtensionContext;
	const live = { setModel: async () => true, setThinkingLevel() {}, getThinkingLevel(): ThinkingLevel { return "medium"; } };
	await __testing.openProfilesPanelLoop(ctx, live, "team");
	assert.equal(readFileSync(storePath, "utf8"), storeBefore, "Enter never saves the routing draft");
	assert.equal(readSessionProfileBinding(manager.getSessionId())?.snapshot, true);
	assert.deepEqual(readSessionProfileBinding(manager.getSessionId())?.modelProfiles, edited);
	assert.ok(!notifications.some((message) => message.includes('Saved "team"')), "no save notice for a snapshot bind");
});

// B1 maintainer review (gentle-shell#3840): the panel and use-session share one
// canonical "edited" check, so key order alone neither binds a snapshot nor
// carries a routing draft into the next visit.
test("the panel Enter path with the saved routes in another key order keeps no draft and binds no snapshot (#3840)", async (t) => {
	const { fixture, storePath, writeStore, writeSettings } = profilesStoreFixture(t);
	writeSettings();
	writeStore({ team: { worker: { model: "openai/alpha" }, reviewer: { model: "openai/beta" } } }, undefined);
	const storeBefore = readFileSync(storePath, "utf8");
	const manager = profileActionManager(fixture.root);
	const reordered = { reviewer: { model: "openai/beta" }, worker: { model: "openai/alpha" } };
	const tui = { terminal: { rows: 24 }, requestRender() {} };
	const theme = { fg: (_color: string, text: string) => text } as unknown as Theme;
	let screens = 0;
	let reopened: { config?: AgentModelConfig } | undefined;
	const ui = {
		notify() {},
		custom: async (factory: (tui: unknown, theme: Theme, keybindings: unknown, done: (result: unknown) => void) => RoutingConsumerPanel) => {
			screens += 1;
			if (screens === 1) return { type: "use-session", name: "team", config: reordered };
			// The next visit shows what it was given: press u to read its routing back.
			const panel = factory(tui, theme, undefined, (value) => { reopened = value as { config?: AgentModelConfig }; });
			panel.handleInput("u");
			return { type: "close" };
		},
		input: async () => undefined,
	};
	const ctx = { cwd: fixture.root, hasUI: true, ui, sessionManager: manager } as unknown as ExtensionContext;
	const live = { setModel: async () => true, setThinkingLevel() {}, getThinkingLevel(): ThinkingLevel { return "medium"; } };
	await __testing.openProfilesPanelLoop(ctx, live, "team");
	const binding = readSessionProfileBinding(manager.getSessionId());
	assert.equal(binding?.name, "team");
	assert.equal(binding?.snapshot, undefined, "key order alone is not an edit");
	assert.equal(binding?.sourceDigest, undefined);
	assert.equal(readFileSync(storePath, "utf8"), storeBefore);
	assert.deepEqual(Object.keys(reopened?.config ?? {}), ["worker", "reviewer"], "the next visit shows the saved profile, not a carried draft");
});

const defaultChoices = ["Save and make default", "Make the saved version default", "Cancel"] as const;
const [saveAndDefault, savedVersionDefault, cancelDefault] = defaultChoices;

for (const [choice, edits] of [
	[saveAndDefault, "routing"],
	[saveAndDefault, "workflow"],
	[savedVersionDefault, "routing"],
	[cancelDefault, "routing"],
	[undefined, undefined],
] as const) {
	test(`Make default (#3845): ${choice ?? "no choice"}, ${edits ?? "no"} edits`, async (t) => {
		const { fixture, storePath, settingsPath, writeStore, writeSettings } = profilesStoreFixture(t);
		const team = { worker: { model: "openai/alpha" } };
		const edited = { worker: { model: "openai/beta" } };
		const old = { worker: { model: "openai/gamma" } };
		const json = (value: unknown) => JSON.stringify(value, null, 2) + "\n";
		writeStore({ team, old }, "old");
		writeSettings();
		writeFileSync(fixture.globalPath, json(old));
		const manager = profileActionManager(fixture.root);
		fixture.useSessionManager(manager);
		const paths = [storePath, fixture.globalPath, settingsPath, manager.getSessionFile()!];
		const bytes = () => paths.map((path) => readFileSync(path, "utf8"));
		const before = bytes();
		if (choice) fixture.answerSelect(choice);
		const expectedRouting = choice === saveAndDefault && edits === "routing" ? edited : team;
		fixture.onConfirm(async (title, message) => {
			assert.deepEqual(fixture.selectCalls, choice ? [['Make default for "team"?', defaultChoices]] : []);
			assert.deepEqual(bytes(), before, "selecting a version does not write before confirmation");
			assert.equal(title, 'Apply profile "team"?');
			assert.ok(message.includes(`openai/gamma → ${expectedRouting.worker.model}`), message);
			return true;
		});
		let acted = false;
		fixture.onInput((panel) => {
			if (acted) return panel.handleInput("\x1b");
			acted = true;
			if (shownProfile(panel) !== "team") panel.handleInput("\x1b[D");
			assert.equal(shownProfile(panel), "team");
			if (edits === "routing") {
				chooseAgent(panel, "worker");
				chooseModel(panel, "beta");
			} else if (edits === "workflow") {
				panel.handleInput("w");
				panel.handleInput("c");
			}
			panel.handleInput("d");
		});
		await fixture.run("gentle:profiles");
		assert.deepEqual(fixture.selectCalls, choice ? [['Make default for "team"?', defaultChoices]] : []);
		const footer = profilesPanelFooter(fixture.panels.at(-1)!);
		if (choice === cancelDefault) {
			assert.deepEqual(fixture.confirmCalls, []);
			assert.deepEqual(bytes(), before, "Cancel keeps both shared files, settings and the session record byte-identical");
			assert.equal(footer, '"team" was not made the default.');
		} else {
			assert.equal(fixture.confirmCalls.length, 1);
			const expectedWorkflow = edits === "workflow" ? { workflow: { team: { orchestratorMode: "full-delegation", controlledEngineering: true } } } : {};
			assert.deepEqual(bytes(), [json({ kind: PROFILES_KIND, version: PROFILES_VERSION, profiles: { team: expectedRouting, old }, active: "team", ...expectedWorkflow }), json(expectedRouting), before[2], before[3]]);
			assert.equal(footer, (choice === saveAndDefault ? 'Saved "team". ' : '') + '"team" is the default for new sessions.');
		}
		const retainsDraft = choice === savedVersionDefault || choice === cancelDefault;
		let reopened = "";
		fixture.onInput((panel) => {
			if (shownProfile(panel) !== "team") panel.handleInput("\x1b[D");
			reopened = stripAnsi(renderComponent(panel));
			panel.handleInput("\x1b");
		});
		await fixture.run("gentle:profiles");
		if (retainsDraft) assert.match(reopened, /● 1 unsaved/);
		else assert.doesNotMatch(reopened, /unsaved/);
		assert.ok(screenWorkerRow(reopened).includes((retainsDraft ? edited : expectedRouting).worker.model));
	});
}

for (const [edit, approved] of [["workflow", false], ["workflow", true], ["routing", true]] as const) {
	test(`Make default confirms ${edit} saves when global routing already matches (#3845): ${approved ? "Yes" : "No"}`, async (t) => {
		const { fixture, storePath, settingsPath, writeStore, writeSettings } = profilesStoreFixture(t);
		const saved = { worker: { model: "openai/alpha" } };
		const global = edit === "workflow" ? saved : { worker: { model: "openai/beta" } };
		const json = (value: unknown) => JSON.stringify(value, null, 2) + "\n";
		writeStore({ team: saved }, "team");
		writeSettings();
		writeFileSync(fixture.globalPath, json(global));
		// Seed matching materialized routing so there is no routing effect to approve.
		const workerPath = join(fixture.root, ".pi", "agents", "worker.md");
		const subagentsPath = join(fixture.root, ".pi", "subagents.json");
		writeMarkdown(workerPath, `---\nname: worker\ndescription: Worker\nmodel: ${global.worker.model}\n---\nbody\n`);
		writeFileSync(subagentsPath, json({ model_profiles: { worker: global.worker } }));
		const manager = profileActionManager(fixture.root);
		fixture.useSessionManager(manager);
		const paths = [storePath, fixture.globalPath, settingsPath, manager.getSessionFile()!, workerPath, subagentsPath, join(fixture.agentHome, "subagents.json")];
		const bytes = () => paths.map((path) => existsSync(path) ? readFileSync(path, "utf8") : undefined);
		const before = bytes();
		fixture.answerSelect(saveAndDefault);
		fixture.onConfirm(async (title, message) => {
			assert.deepEqual(fixture.selectCalls, [['Make default for "team"?', defaultChoices]]);
			assert.deepEqual(bytes(), before, "the first question alone must not save anything");
			assert.equal(title, 'Apply profile "team"?');
			assert.match(message, /already matches the current global routing/);
			assert.match(message, /profiles\.json/);
			if (edit === "workflow") {
				assert.match(message, /Orchestrator mode: organic → full-delegation/);
				assert.match(message, /Controlled Engineering: off → on/);
			} else assert.match(message, /worker: openai\/alpha → openai\/beta/);
			return approved;
		});
		let acted = false;
		fixture.onInput((panel) => {
			if (acted) return panel.handleInput("\x1b");
			acted = true;
			if (edit === "workflow") {
				panel.handleInput("w");
				panel.handleInput("c");
			} else {
				chooseAgent(panel, "worker");
				chooseModel(panel, "beta");
			}
			panel.handleInput("d");
		});
		await fixture.run("gentle:profiles");
		assert.equal(fixture.confirmCalls.length, 1, "saving a dirty profile must still confirm when routing matches");
		assert.deepEqual(fixture.liveSwitches, []);
		const footer = profilesPanelFooter(fixture.panels.at(-1)!);
		if (approved) {
			const workflow = edit === "workflow" ? { workflow: { team: { orchestratorMode: "full-delegation", controlledEngineering: true } } } : {};
			assert.equal(readFileSync(storePath, "utf8"), json({ kind: PROFILES_KIND, version: PROFILES_VERSION, profiles: { team: global }, active: "team", ...workflow }));
			assert.deepEqual(bytes().slice(1, 4), before.slice(1, 4), "global routing, settings and the session record stay byte-identical");
			assert.equal(footer, 'Saved "team". "team" is the default for new sessions.');
		} else {
			assert.deepEqual(bytes(), before, "No leaves every file byte-identical");
			assert.doesNotMatch(footer, /Saved/);
		}
		const reopened = await openedScreen(fixture);
		if (approved) assert.doesNotMatch(reopened, /unsaved/);
		else assert.match(reopened, /● 2 unsaved/, "both workflow edits are still drafts after reopening");
	});
}

test("Make default refuses the saved version when its revision changes at confirmation (#3845, #3852)", async (t) => {
	const { fixture, storePath, settingsPath, writeStore, writeSettings } = profilesStoreFixture(t);
	const team = { worker: { model: "openai/alpha" } };
	const old = { worker: { model: "openai/gamma" } };
	writeStore({ team, old }, "old");
	writeSettings();
	writeFileSync(fixture.globalPath, '{"worker":{"model":"openai/gamma"}}\n');
	const bytes = () => [storePath, fixture.globalPath, settingsPath].map((path) => readFileSync(path, "utf8"));
	const before = bytes();
	let otherWrite: string | undefined;
	fixture.answerSelect(savedVersionDefault);
	fixture.onConfirm(async (_title, message) => {
		assert.deepEqual(fixture.selectCalls, [['Make default for "team"?', defaultChoices]]);
		assert.match(message, /openai\/gamma → openai\/alpha/);
		assert.deepEqual(bytes(), before);
		writeStore({ team: { worker: { model: "openai/alpha", thinking: "high" } }, old }, "old");
		otherWrite = readFileSync(storePath, "utf8");
		return true;
	});
	let acted = false;
	fixture.onInput((panel) => {
		if (acted) return panel.handleInput("\x1b");
		acted = true;
		if (shownProfile(panel) !== "team") panel.handleInput("\x1b[D");
		chooseAgent(panel, "worker");
		chooseModel(panel, "beta");
		panel.handleInput("d");
	});
	await fixture.run("gentle:profiles");
	assert.equal(fixture.confirmCalls.length, 1);
	assert.deepEqual(bytes(), [otherWrite, before[1], before[2]]);
	const reopened = fixture.panels.at(-1)!;
	assert.equal(profilesPanelFooter(reopened), '"team" was changed in another session. Reopened it with the saved values; your edits are still on screen.');
	assert.match(reopened, /● 1 unsaved/);
	assert.match(screenWorkerRow(reopened), /openai\/beta\s+high/);
});

// B2 follow-ups S1/S3: Make default with edits where the clone pin wins stays repo-scoped.
const pinnedDefaultTitle = 'Make default for "team"? This repo pins its profile, so the choice applies only to this repository\'s pin.';
function pinnedMakeDefault(t: test.TestContext, choice: string, stale = false) {
	const { fixture, storePath, settingsPath, localPinPath, writeStore, writeSettings, writePin } = profilesStoreFixture(t);
	const team = { worker: { model: "openai/alpha" } };
	const other = { worker: { model: "openai/gamma" } };
	writeStore({ team, other }, "other");
	writeSettings();
	writeFileSync(fixture.globalPath, '{"worker":{"model":"openai/gamma"}}\n');
	writePin(localPinPath, "other");
	const manager = profileActionManager(fixture.root);
	fixture.useSessionManager(manager);
	const paths = [storePath, fixture.globalPath, settingsPath, localPinPath, manager.getSessionFile()!];
	const bytes = () => paths.map((path) => readFileSync(path, "utf8"));
	const before = bytes();
	let otherWrite: string | undefined;
	if (stale) fixture.beforeDialog(() => {
		writeStore({ team: { worker: { model: "openai/alpha", thinking: "high" } }, other }, "other");
		otherWrite = readFileSync(storePath, "utf8");
	});
	fixture.answerSelect(choice);
	let acted = false;
	fixture.onInput((panel) => {
		if (acted) return panel.handleInput("\x1b");
		acted = true;
		showTab(panel, "team");
		chooseAgent(panel, "worker");
		chooseModel(panel, "beta");
		panel.handleInput("d");
	});
	const pin = (profile: string) => `${JSON.stringify({ kind: PROFILE_PIN_KIND, version: PROFILE_PIN_VERSION, profile }, null, 2)}\n`;
	return { fixture, team, other, bytes, before, pin, otherWrite: () => otherWrite };
}

for (const choice of [saveAndDefault, savedVersionDefault] as const) {
	test(`Make default with edits in a pinned repo stays repo-scoped: ${choice} (B2 R3-pin-saved-only)`, async (t) => {
		const s = pinnedMakeDefault(t, choice);
		await s.fixture.run("gentle:profiles");
		assert.deepEqual(s.fixture.selectCalls.map(([, options]) => options), [defaultChoices]);
		assert.deepEqual(s.fixture.confirmCalls, [], "a repo-pinned apply has no global confirmation");
		const store = choice === saveAndDefault
			? `${JSON.stringify({ kind: PROFILES_KIND, version: PROFILES_VERSION, profiles: { team: { worker: { model: "openai/beta" } }, other: s.other }, active: "other" }, null, 2)}\n`
			: s.before[0];
		assert.deepEqual(s.bytes(), [store, s.before[1], s.before[2], s.pin("team"), s.before[4]], "only the pin (and a saved draft) change: no global routing, settings or active marker");
		assert.deepEqual(s.fixture.liveSwitches, []);
		const reopened = s.fixture.panels.at(-1)!;
		assert.equal(profilesPanelFooter(reopened), `${choice === saveAndDefault ? 'Saved "team". ' : ""}This repo pins its profile, so "team" now applies to this repo only.`);
		if (choice === savedVersionDefault) assert.match(reopened, /● 1 unsaved/, "the saved version leaves the draft");
	});

	test(`Make default with edits in a pinned repo refuses a stale revision and writes nothing: ${choice} (B2 R3-pin-saved-only)`, async (t) => {
		const s = pinnedMakeDefault(t, choice, true);
		await s.fixture.run("gentle:profiles");
		assert.deepEqual(s.fixture.confirmCalls, []);
		assert.deepEqual(s.bytes(), [s.otherWrite(), ...s.before.slice(1)], "the other session's change stands; pin, routing, settings and the session record keep their bytes");
		const reopened = s.fixture.panels.at(-1)!;
		assert.equal(profilesPanelFooter(reopened), '"team" was changed in another session. Reopened it with the saved values; your edits are still on screen.');
		assert.match(reopened, /● 1 unsaved/);
	});
}

test("in a pinned repo the Make default version question says it applies only to the pin, and Cancel writes nothing (B2 S3)", async (t) => {
	const s = pinnedMakeDefault(t, cancelDefault);
	await s.fixture.run("gentle:profiles");
	assert.deepEqual(s.fixture.selectCalls, [[pinnedDefaultTitle, defaultChoices]]);
	assert.deepEqual(s.bytes(), s.before);
	assert.equal(profilesPanelFooter(s.fixture.panels.at(-1)!), '"team" was not made the default.');
});

// #3739: a profiles screen keeps the store it loaded at open. Every write must
// re-read the store and apply only this screen's change, so another session's
// saved change survives. `other` runs once the screen is open, standing in for
// a second session saving to the same profiles.json. A string action is a key
// pressed on that visit's screen, so the screen itself answers (its own Save).
async function staleProfilesScreen(
	t: test.TestContext,
	options: {
		profiles: Record<string, unknown>;
		active?: string;
		shown: string;
		other: (writeStore: (profiles: Record<string, unknown>, active?: string) => void, storePath: string) => void;
		actions: unknown[];
		confirm?: boolean;
		defaultChoice?: typeof saveAndDefault | typeof savedVersionDefault;
		input?: string;
		/** Corre después de abrir la pantalla y antes de la acción: simula otra sesión o una falla. */
		beforeAction?: (fixture: { agentHome: string }) => void;
	},
): Promise<{ storePath: string; afterOther: string; confirms: number; screens: string[]; reopened: Array<{ config?: AgentModelConfig } | undefined> }> {
	const { fixture, storePath, writeStore, writeSettings } = profilesStoreFixture(t);
	writeSettings();
	writeStore(options.profiles, options.active);
	const manager = profileActionManager(fixture.root);
	const tui = { terminal: { rows: 40 }, requestRender() {} };
	const theme = { fg: (_color: string, text: string) => text } as unknown as Theme;
	let afterOther = "";
	let confirms = 0;
	const screens: string[] = [];
	const reopened: Array<{ config?: AgentModelConfig } | undefined> = [];
	const ui = {
		notify() {},
		confirm: async () => { confirms += 1; return options.confirm ?? true; },
		select: async (_title: string, choices: string[]) => {
			assert.ok(options.defaultChoice && choices.includes(options.defaultChoice), "unexpected Make default choice");
			return options.defaultChoice;
		},
		custom: async (factory: (tui: unknown, theme: Theme, keybindings: unknown, done: (result: unknown) => void) => RoutingConsumerPanel) => {
			if (screens.length === 0) {
				options.other(writeStore, storePath);
				afterOther = readFileSync(storePath, "utf8");
			}
			const panel = factory(tui, theme, undefined, () => {});
			screens.push(flatScreen(stripAnsi(panel.render(400).join("\n"))));
			// Press u to read back the routing this visit shows.
			let shown: { config?: AgentModelConfig } | undefined;
			factory(tui, theme, undefined, (value) => { shown = value as { config?: AgentModelConfig }; }).handleInput("u");
			reopened.push(shown);
			options.beforeAction?.(fixture);
			const action = options.actions[screens.length - 1];
			if (typeof action === "string") {
				let pressed: unknown;
				factory(tui, theme, undefined, (value) => { pressed = value; }).handleInput(action);
				return pressed ?? { type: "close" };
			}
			return action ?? { type: "close" };
		},
		input: async () => options.input,
	};
	const ctx = { cwd: fixture.root, hasUI: true, ui, sessionManager: manager } as unknown as ExtensionContext;
	const live = { setModel: async () => true, setThinkingLevel() {}, getThinkingLevel(): ThinkingLevel { return "medium"; } };
	await __testing.openProfilesPanelLoop(ctx, live, options.shown);
	return { storePath, afterOther, confirms, screens, reopened };
}

/** A profile as the store reads it back, without the undefined keys normalization adds. */
const storedProfile = (value: unknown) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

const staleTeamBefore = { worker: { model: "openai/alpha" } };
const staleTeamAfter = { orchestrator: { model: "openai/omega", thinking: "high" }, worker: { model: "openai/alpha" } };

test("Save keeps another session's change to a profile this screen did not touch (#3739 R1a)", async (t) => {
	const { storePath } = await staleProfilesScreen(t, {
		profiles: { team: { orchestrator: { model: "openai/beta", thinking: "low" }, worker: { model: "openai/alpha" } }, fast: { worker: { model: "openai/beta" } } },
		shown: "fast",
		other: (writeStore) => writeStore({ team: staleTeamAfter, fast: { worker: { model: "openai/beta" } } }),
		actions: [{ type: "save", name: "fast", config: { worker: { model: "openai/gamma" } } }],
	});
	const store = readValidProfilesStore(storePath);
	assert.deepEqual(storedProfile(store.profiles.team), staleTeamAfter, "the other session's team change survives");
	assert.deepEqual(storedProfile(store.profiles.fast), { worker: { model: "openai/gamma" } }, "this screen's save lands");
});

test("Save keeps an orchestrator another session added to a profile this screen did not touch (#3739 R1d)", async (t) => {
	const { storePath } = await staleProfilesScreen(t, {
		profiles: { team: staleTeamBefore, fast: { worker: { model: "openai/beta" } } },
		shown: "fast",
		other: (writeStore) => writeStore({ team: staleTeamAfter, fast: { worker: { model: "openai/beta" } } }),
		actions: [{ type: "save", name: "fast", config: { worker: { model: "openai/gamma" } } }],
	});
	assert.deepEqual(storedProfile(readValidProfilesStore(storePath).profiles.team?.orchestrator), { model: "openai/omega", thinking: "high" });
});

test("Make default answered Yes keeps another session's change to another profile (#3739 R1c)", async (t) => {
	for (const config of [{ worker: { model: "openai/gamma" } }, { worker: { model: "openai/beta" } }]) {
		const { storePath, confirms } = await staleProfilesScreen(t, {
			profiles: { team: staleTeamBefore, fast: { worker: { model: "openai/beta" } } },
			active: "team",
			shown: "fast",
			other: (writeStore) => writeStore({ team: staleTeamAfter, fast: { worker: { model: "openai/beta" } } }, "team"),
			actions: [{ type: "apply-global", name: "fast", config }],
			defaultChoice: config.worker.model === "openai/gamma" ? saveAndDefault : undefined,
			confirm: true,
		});
		const store = readValidProfilesStore(storePath);
		assert.equal(confirms, 1);
		assert.deepEqual(storedProfile(store.profiles.team), staleTeamAfter, "the other session's team change survives");
		assert.deepEqual(storedProfile(store.profiles.fast), config, "Make default saves what you see");
		assert.equal(store.active, "fast");
	}
});

test("Make default answered No leaves profiles.json byte-identical, even with unsaved edits (#3739 R1c, S3)", async (t) => {
	const { storePath, afterOther, confirms } = await staleProfilesScreen(t, {
		profiles: { team: staleTeamBefore, fast: { worker: { model: "openai/beta" } } },
		active: "team",
		shown: "fast",
		other: (writeStore) => writeStore({ team: staleTeamAfter, fast: { worker: { model: "openai/beta" } } }, "team"),
		actions: [{ type: "apply-global", name: "fast", config: { worker: { model: "openai/gamma" } } }],
		defaultChoice: saveAndDefault,
		confirm: false,
	});
	assert.equal(confirms, 1, "the confirmation was asked");
	assert.equal(readFileSync(storePath, "utf8"), afterOther, "No writes nothing");
});

test("Save refuses a profile another session changed since this screen showed it, keeping the draft (#3739 S4)", async (t) => {
	const edited = { worker: { model: "openai/edited" } };
	const { storePath, screens, reopened } = await staleProfilesScreen(t, {
		profiles: { team: staleTeamBefore },
		shown: "team",
		other: (writeStore) => writeStore({ team: staleTeamAfter }),
		actions: [{ type: "save", name: "team", config: edited }],
	});
	assert.deepEqual(storedProfile(readValidProfilesStore(storePath).profiles.team), staleTeamAfter, "the other session's change is not silently lost");
	assert.ok(
		(screens[1] ?? "").includes('"team" was changed in another session. Reopened it with the saved values; your edits are still on screen.'),
		screens[1],
	);
	assert.deepEqual(storedProfile(reopened[1]?.config), { ...staleTeamAfter, ...edited }, "the saved values with the edit on top");
});

test("Make default refuses to save a profile another session changed, writing nothing (#3739 S4)", async (t) => {
	const edited = { worker: { model: "openai/edited" } };
	const { storePath, afterOther, screens, reopened } = await staleProfilesScreen(t, {
		profiles: { team: staleTeamBefore, old: {} },
		active: "old",
		shown: "team",
		other: (writeStore) => writeStore({ team: staleTeamAfter, old: {} }, "old"),
		actions: [{ type: "apply-global", name: "team", config: edited }],
		defaultChoice: saveAndDefault,
		confirm: true,
	});
	assert.equal(readFileSync(storePath, "utf8"), afterOther, "neither the save nor the claim was written");
	assert.ok(
		(screens[1] ?? "").includes('"team" was changed in another session. Reopened it with the saved values; your edits are still on screen.'),
		screens[1],
	);
	assert.deepEqual(storedProfile(reopened[1]?.config), { ...staleTeamAfter, ...edited }, "the saved values with the edit on top");
});

for (const { version, defaultChoice, config } of [
	{ version: "Save and make default", defaultChoice: saveAndDefault, config: { worker: { model: "openai/edited" } } },
	{ version: "Make the saved version default", defaultChoice: savedVersionDefault, config: { worker: { model: "openai/edited" } } },
	{ version: "Make default with no edits", defaultChoice: undefined, config: structuredClone(staleTeamBefore) },
]) {
	test(`${version} refuses a profile another session already changed before asking to confirm (#4036)`, async (t) => {
		const { storePath, afterOther, screens, confirms } = await staleProfilesScreen(t, {
			profiles: { team: staleTeamBefore, old: {} },
			active: "old",
			shown: "team",
			other: (writeStore) => writeStore({ team: staleTeamAfter, old: {} }, "old"),
			actions: [{ type: "apply-global", name: "team", config }],
			...(defaultChoice === undefined ? {} : { defaultChoice }),
			confirm: true,
		});
		assert.equal(confirms, 0, "no diff of the replaced version is shown for approval");
		assert.equal(readFileSync(storePath, "utf8"), afterOther, "nothing was written");
		assert.ok((screens[1] ?? "").includes('"team" was changed in another session. Reopened it with the saved values'), screens[1]);
	});
}

test("Save after a refused conflict writes the edits over the refreshed saved values (#3739 S4)", async (t) => {
	const edited = { worker: { model: "openai/edited" } };
	const { storePath } = await staleProfilesScreen(t, {
		profiles: { team: staleTeamBefore },
		shown: "team",
		other: (writeStore) => writeStore({ team: staleTeamAfter }),
		actions: [{ type: "save", name: "team", config: edited }, "s"],
	});
	assert.deepEqual(storedProfile(readValidProfilesStore(storePath).profiles.team), { ...staleTeamAfter, ...edited }, "the orchestrator the other session added survives");
});

// The real two-session reproduction: A saves team's orchestrator while B, on
// the same tab, edits only review-refuter. B's refused draft must not carry
// the orchestrator B never touched back over A's.
const rebaseTeamBefore = { orchestrator: { model: "openai/alpha-large", thinking: "high" }, "review-refuter": { model: "openai/alpha" } };
const rebaseTeamAfter = { orchestrator: { model: "openai/gamma-edit", thinking: "low" }, "review-refuter": { model: "openai/alpha" } };

test("a refused Save reopens the other session's saved values with only this screen's edits (#3739 S1, S4)", async (t) => {
	const draft = { orchestrator: { model: "openai/alpha-large", thinking: "high" }, "review-refuter": { model: "openai/alpha-small" } };
	const { storePath, screens, reopened } = await staleProfilesScreen(t, {
		profiles: { team: rebaseTeamBefore },
		shown: "team",
		other: (writeStore) => writeStore({ team: rebaseTeamAfter }),
		actions: [{ type: "save", name: "team", config: draft }, "s"],
	});
	const merged = { orchestrator: { model: "openai/gamma-edit", thinking: "low" }, "review-refuter": { model: "openai/alpha-small" } };
	assert.ok((screens[1] ?? "").includes('"team" was changed in another session. Reopened it with the saved values; your edits are still on screen.'), screens[1]);
	assert.deepEqual(storedProfile(reopened[1]?.config), merged, "the other session's orchestrator and this screen's review-refuter edit");
	assert.match(screens[1] ?? "", /Orchestrator openai\/gamma-edit low/);
	assert.ok(!(screens[1] ?? "").includes("openai/alpha-large"), screens[1]);
	assert.ok((screens[1] ?? "").includes("● 1 unsaved"), "only this screen's own edit is unsaved");
	assert.deepEqual(storedProfile(readValidProfilesStore(storePath).profiles.team), merged, "the second Save keeps the other session's orchestrator");
	assert.ok((screens[2] ?? "").includes('Saved "team".'), screens[2]);
});

test("a refused Save keeps this screen's value only for the fields it edited, workflow included (#3739 S4)", async (t) => {
	// B edits the orchestrator model (A changed it too) and the orchestrator mode;
	// A also changed the orchestrator effort, review-refuter and Controlled Engineering.
	const draft = { orchestrator: { model: "openai/beta-mine", thinking: "high" }, "review-refuter": { model: "openai/alpha" } };
	const { storePath, screens, reopened } = await staleProfilesScreen(t, {
		profiles: { team: rebaseTeamBefore },
		shown: "team",
		other: (_writeStore, path) => writeFileSync(path, `${JSON.stringify({
			kind: PROFILES_KIND,
			version: PROFILES_VERSION,
			profiles: { team: { orchestrator: { model: "openai/gamma-edit", thinking: "low" }, "review-refuter": { model: "openai/delta" } } },
			workflow: { team: { orchestratorMode: "organic", controlledEngineering: true } },
		}, null, 2)}\n`),
		actions: [{ type: "save", name: "team", config: draft, orchestratorMode: "full-delegation", controlledEngineering: false }, "s"],
	});
	const merged = { orchestrator: { model: "openai/beta-mine", thinking: "low" }, "review-refuter": { model: "openai/delta" } };
	const shown = reopened[1] as { config?: AgentModelConfig; orchestratorMode?: string; controlledEngineering?: boolean } | undefined;
	assert.deepEqual(storedProfile(shown?.config), merged);
	assert.equal(shown?.orchestratorMode, "full-delegation", "this screen's mode edit stays");
	assert.equal(shown?.controlledEngineering, true, "the other session's Controlled Engineering shows");
	assert.ok((screens[1] ?? "").includes("● 2 unsaved"), "the model and the mode are this screen's edits");
	const store = readValidProfilesStore(storePath);
	assert.deepEqual(storedProfile(store.profiles.team), merged, "this screen's model wins; the other fields keep the saved values");
	assert.deepEqual(readProfileWorkflow(store, "team"), { orchestratorMode: "full-delegation", controlledEngineering: true });
});

test("Save checks the original baseline across closing and tab switches, and a refused draft survives closing", async (t) => {
	const { fixture, storePath, writeStore } = profilesStoreFixture(t);
	writeStore({ team: { orchestrator: { model: "openai/alpha", thinking: "high" }, worker: { model: "openai/alpha" } }, other: {} }, "team");
	fixture.onInput((panel) => {
		chooseAgent(panel, "worker");
		chooseModel(panel, "beta");
		panel.handleInput("\x1b");
	});
	await fixture.run("gentle:profiles");
	writeStore({ team: { orchestrator: { model: "openai/beta", thinking: "low" }, worker: { model: "openai/alpha" } }, other: {} }, "team");
	const beforeRefusal = readFileSync(storePath, "utf8");
	let visits = 0;
	fixture.onInput((panel) => {
		if (visits++ === 0) {
			panel.handleInput(RIGHT_KEY);
			panel.handleInput("\x1b[D");
			assert.equal(shownProfile(panel), "team");
			assert.match(stripAnsi(renderComponent(panel)), /worker\s+openai\/beta/);
			panel.handleInput("s");
			return;
		}
		const frame = flatScreen(stripAnsi(renderComponent(panel)));
		assert.match(frame, /"team" was changed in another session\. Reopened it with the saved values; your edits are still on screen\./);
		assert.match(frame, /Orchestrator openai\/beta low/);
		assert.match(frame, /worker openai\/beta/);
		assert.match(frame, /● 1 unsaved/);
		panel.handleInput("\x03");
	});
	await fixture.run("gentle:profiles");
	assert.equal(visits, 2);
	assert.equal(readFileSync(storePath, "utf8"), beforeRefusal);
	fixture.onInput((panel) => {
		const frame = flatScreen(stripAnsi(renderComponent(panel)));
		assert.match(frame, /Orchestrator openai\/beta low/);
		assert.match(frame, /worker openai\/beta/);
		if (visits++ === 2) {
			assert.match(frame, /● 1 unsaved/);
			panel.handleInput("s");
		} else {
			assert.doesNotMatch(frame, /\bunsaved\b/);
			panel.handleInput("\x1b");
		}
	});
	await fixture.run("gentle:profiles");
	assert.equal(visits, 4);
	assert.deepEqual(storedProfile(readValidProfilesStore(storePath).profiles.team), { orchestrator: { model: "openai/beta", thinking: "low" }, worker: { model: "openai/beta" } });
});

test("declining Make default keeps a carried draft even if another session saves the same values meanwhile", async (t) => {
	const { fixture, storePath, writeStore } = profilesStoreFixture(t);
	writeStore({ team: { worker: { model: "openai/alpha" } } }, "team");
	fixture.onInput((panel) => {
		chooseAgent(panel, "worker");
		chooseModel(panel, "beta");
		panel.handleInput("\x1b");
	});
	await fixture.run("gentle:profiles");
	let before = "";
	fixture.answerSelect(saveAndDefault);
	fixture.onConfirm(async () => {
		writeStore({ team: { worker: { model: "openai/beta" } } }, "team");
		before = readFileSync(storePath, "utf8");
		return false;
	});
	let visits = 0;
	fixture.onInput((panel) => {
		assert.match(stripAnsi(renderComponent(panel)), /● 1 unsaved/);
		panel.handleInput(visits++ === 0 ? "d" : "\x1b");
	});
	await fixture.run("gentle:profiles");
	assert.equal(visits, 2);
	assert.equal(fixture.confirmCalls.length, 1);
	assert.equal(readFileSync(storePath, "utf8"), before);
	assert.equal(existsSync(fixture.globalPath), false);
});

const staleTeamDeleted = '"team" was deleted in another session. Your edits are still on screen; save to create it again.';

test("Make default refuses a stale reopened table after undoing its last edit", async (t) => {
	const { fixture, storePath, settingsPath, writeStore, writeSettings } = profilesStoreFixture(t);
	const team = { orchestrator: { model: "openai/alpha" }, worker: { model: "openai/alpha" } };
	writeSettings();
	writeStore({ team, other: {} }, "team");
	fixture.onInput((panel) => {
		chooseAgent(panel, "worker");
		chooseModel(panel, "beta");
		panel.handleInput("\x1b");
	});
	await fixture.run("gentle:profiles");
	writeStore({ team: { ...team, orchestrator: { model: "openai/beta" } }, other: {} }, "other");
	const before = [readFileSync(storePath, "utf8"), readFileSync(settingsPath, "utf8")];
	let shown = false;
	fixture.onInput((panel) => {
		if (shown) return panel.handleInput("\x1b");
		shown = true;
		panel.handleInput("\x1b[D");
		assert.equal(shownProfile(panel), "team");
		assert.match(stripAnsi(renderComponent(panel)), /worker\s+openai\/beta/);
		chooseAgent(panel, "worker");
		chooseModel(panel, "alpha");
		assert.doesNotMatch(stripAnsi(renderComponent(panel)), /\bunsaved\b/);
		panel.handleInput("d");
	});
	await fixture.run("gentle:profiles");
	assert.equal(fixture.confirmCalls.length, 0, "refused before the confirmation (#4036)");
	assert.deepEqual([readFileSync(storePath, "utf8"), readFileSync(settingsPath, "utf8")], before);
	assert.equal(existsSync(fixture.globalPath), false);
	assert.deepEqual(fixture.liveSwitches, []);
	const frame = fixture.panels.at(-1)!;
	assert.equal(profilesPanelFooter(frame), '"team" was changed in another session. Reopened it with the saved values.');
	assert.match(frame, /Orchestrator\s+openai\/beta/);
	assert.doesNotMatch(frame, /\bunsaved\b/);
});

test("a refused Save and switch retains an empty draft whose workflow was edited to default", async (t) => {
	const { fixture, storePath, writeStore } = profilesStoreFixture(t);
	writeStore({ team: {}, other: {} }, "team");
	writeFileSync(storePath, JSON.stringify({ ...JSON.parse(readFileSync(storePath, "utf8")), workflow: { team: { orchestratorMode: "full-delegation" } } }));
	let shown = false;
	let afterDelete = "";
	fixture.onInput((panel) => {
		if (shown) return panel.handleInput("\x1b");
		shown = true;
		panel.handleInput("w");
		for (const key of SCREEN_KEYS.newEmpty) panel.handleInput(key);
		assert.match(stripAnsi(renderComponent(panel)), /team has 1 unsaved change/);
		writeStore({ other: {} }, "other");
		afterDelete = readFileSync(storePath, "utf8");
		panel.handleInput("s");
	});
	await fixture.run("gentle:profiles");
	assert.equal(readFileSync(storePath, "utf8"), afterDelete);
	assert.deepEqual(fixture.inputPrompts, []);
	const refused = fixture.panels.at(-1)!;
	assert.equal(profilesPanelFooter(refused), staleTeamDeleted);
	assert.equal(selectedProfileTitle(refused), "team");
	actOnProfile(fixture, "s", "team");
	await fixture.run("gentle:profiles");
	const saved = readValidProfilesStore(storePath);
	assert.deepEqual(saved.profiles, { other: {}, team: {} });
	assert.equal(saved.active, "other");
	assert.equal(readProfileWorkflow(saved, "team").orchestratorMode, "organic");
	assert.equal(profilesPanelFooter(fixture.panels.at(-1)!), 'Saved "team".');
});

test("rename refuses a name held by another tab's draft after its saved profile was deleted", async (t) => {
	const { fixture, storePath, writeStore } = profilesStoreFixture(t);
	const team = { worker: { model: "openai/alpha" } };
	writeStore({ team, other: { worker: { model: "openai/beta" } } }, "team");
	fixture.onInput((panel) => {
		chooseAgent(panel, "worker");
		chooseModel(panel, "beta");
		panel.handleInput(RIGHT_KEY);
		chooseAgent(panel, "worker");
		chooseModel(panel, "alpha");
		panel.handleInput("\x1b");
	});
	await fixture.run("gentle:profiles");
	writeStore({ team }, "team");
	const before = readFileSync(storePath, "utf8");
	const refused = await runProfilesNameAction(fixture, SCREEN_KEYS.rename, "other");
	assert.equal(readFileSync(storePath, "utf8"), before);
	assert.equal(profilesPanelFooter(refused), 'Profile not renamed: "other" has an unsaved draft in this session.');
	assert.equal(selectedProfileTitle(refused), "team");
	assert.match(refused, /worker\s+openai\/beta/);
	assert.match(refused, /● 1 unsaved/);
	fixture.onInput((panel) => {
		panel.handleInput(RIGHT_KEY);
		assert.equal(shownProfile(panel), "other");
		assert.match(stripAnsi(renderComponent(panel)), /worker\s+openai\/alpha/);
		assert.match(stripAnsi(renderComponent(panel)), /● 1 unsaved/);
		panel.handleInput("\x1b");
	});
	await fixture.run("gentle:profiles");
	assert.equal(readFileSync(storePath, "utf8"), before);
});

test("Save refuses a profile another session deleted, keeping the draft on its tab (#3739 S4)", async (t) => {
	const edited = { worker: { model: "openai/edited" } };
	const { storePath, afterOther, screens, reopened } = await staleProfilesScreen(t, {
		profiles: { team: staleTeamBefore, fast: { worker: { model: "openai/beta" } } },
		shown: "team",
		other: (writeStore) => writeStore({ fast: { worker: { model: "openai/beta" } } }),
		actions: [{ type: "save", name: "team", config: edited }],
	});
	assert.equal(readFileSync(storePath, "utf8"), afterOther, "nothing is written, so team stays deleted");
	assert.ok((screens[1] ?? "").includes(staleTeamDeleted), screens[1]);
	assert.equal((reopened[1] as { name?: string } | undefined)?.name, "team", "the team tab stays on screen");
	assert.deepEqual(reopened[1]?.config, edited, "the draft stays on screen");
	assert.ok((screens[1] ?? "").includes("openai/edited"), screens[1]);
});

test("Save after a refused deletion creates the profile again from the draft (#3739 S4)", async (t) => {
	const edited = { worker: { model: "openai/edited" } };
	const { storePath, screens } = await staleProfilesScreen(t, {
		profiles: { team: staleTeamBefore, fast: { worker: { model: "openai/beta" } } },
		shown: "team",
		other: (writeStore) => writeStore({ fast: { worker: { model: "openai/beta" } } }),
		actions: [{ type: "save", name: "team", config: edited }, { type: "save", name: "team", config: edited }],
	});
	const store = readValidProfilesStore(storePath);
	assert.deepEqual(storedProfile(store.profiles.team), edited, "team is created again from the draft");
	assert.deepEqual(storedProfile(store.profiles.fast), { worker: { model: "openai/beta" } }, "the other profile is unchanged");
	assert.deepEqual(Object.keys(store.profiles).sort(), ["fast", "team"]);
	assert.ok((screens[2] ?? "").includes('Saved "team".'), screens[2]);
});

test("Make default refuses a profile another session deleted, writing nothing (#3739 S4)", async (t) => {
	const edited = { worker: { model: "openai/edited" } };
	const { storePath, afterOther, screens, reopened } = await staleProfilesScreen(t, {
		profiles: { team: staleTeamBefore, old: {} },
		active: "old",
		shown: "team",
		other: (writeStore) => writeStore({ old: {} }, "old"),
		actions: [{ type: "apply-global", name: "team", config: edited }],
		defaultChoice: saveAndDefault,
		confirm: true,
	});
	assert.equal(readFileSync(storePath, "utf8"), afterOther, "neither the save nor the claim was written");
	assert.ok((screens[1] ?? "").includes(staleTeamDeleted), screens[1]);
	assert.equal((reopened[1] as { name?: string } | undefined)?.name, "team", "the team tab stays on screen");
	assert.deepEqual(reopened[1]?.config, edited, "the draft stays on screen");
});

test("Make default with no edits refuses a profile another session changed, writing nothing (#3739 S1, S4)", async (t) => {
	const { storePath, afterOther, screens } = await staleProfilesScreen(t, {
		profiles: { team: staleTeamBefore, old: {} },
		active: "old",
		shown: "team",
		other: (writeStore) => writeStore({ team: staleTeamAfter, old: {} }, "old"),
		actions: [{ type: "apply-global", name: "team", config: structuredClone(staleTeamBefore) }],
		confirm: true,
	});
	assert.equal(readFileSync(storePath, "utf8"), afterOther, "neither the claim nor a save was written");
	assert.ok((screens[1] ?? "").includes('"team" was changed in another session. Reopened it with the saved values.'), screens[1]);
});

test("Make default with no edits still claims an unchanged profile (#3739 S3)", async (t) => {
	const { storePath } = await staleProfilesScreen(t, {
		profiles: { team: staleTeamBefore, old: {} },
		active: "old",
		shown: "team",
		other: (writeStore) => writeStore({ team: staleTeamBefore, old: {} }, "old"),
		actions: [{ type: "apply-global", name: "team", config: structuredClone(staleTeamBefore) }],
		confirm: true,
	});
	const store = readValidProfilesStore(storePath);
	assert.equal(store.active, "team");
	assert.deepEqual(storedProfile(store.profiles.team), staleTeamBefore);
});

test("Make default with no edits refuses a profile another session deleted, writing nothing (#3739 S4)", async (t) => {
	const { storePath, afterOther, screens } = await staleProfilesScreen(t, {
		profiles: { team: staleTeamBefore, old: {} },
		active: "old",
		shown: "team",
		other: (writeStore) => writeStore({ old: {} }, "old"),
		actions: [{ type: "apply-global", name: "team", config: structuredClone(staleTeamBefore) }],
		confirm: true,
	});
	assert.equal(readFileSync(storePath, "utf8"), afterOther, "neither the claim nor a save was written");
	assert.ok((screens[1] ?? "").includes('"team" was deleted in another session. It is no longer on screen.'), screens[1]);
});

test("a failed Make default with no previous default clears the claim it made (#3739 review)", async (t) => {
	const { storePath, screens } = await staleProfilesScreen(t, {
		profiles: { team: { worker: { model: "openai/alpha" } }, old: {} },
		shown: "team",
		beforeAction: ({ agentHome }) => writeFileSync(join(agentHome, "settings.json"), "{ not json\n"),
		other: (writeStore) => writeStore({ team: { worker: { model: "openai/alpha" } }, old: {} }),
		actions: [{ type: "apply-global", name: "team", config: { worker: { model: "openai/alpha" }, orchestrator: { model: "openai/alpha", thinking: "high" } } }],
		defaultChoice: saveAndDefault,
		confirm: true,
	});
	assert.equal(readValidProfilesStore(storePath).active, undefined, "a profile whose apply failed is not left as the default");
	assert.ok(!(screens[1] ?? "").includes("Restored: active marker"), screens[1]);
});

// A failed apply still restores the default it replaced. The race the fix guards
// (another session claiming between this claim and the rollback) has no public
// seam to drive, so it is not pinned here.
test("a rolled-back Make default restores the previous default it replaced (#3739 review, F2)", async (t) => {
	const { storePath, screens } = await staleProfilesScreen(t, {
		profiles: { team: { orchestrator: { model: "openai/alpha", thinking: "high" }, worker: { model: "openai/alpha" } }, old: {} },
		active: "old",
		shown: "team",
		// An unreadable settings.json makes the orchestrator write fail after the claim.
		beforeAction: ({ agentHome }) => writeFileSync(join(agentHome, "settings.json"), "{ not json\n"),
		other: (writeStore) => writeStore({ team: { orchestrator: { model: "openai/alpha", thinking: "high" }, worker: { model: "openai/alpha" } }, old: {} }, "old"),
		actions: [{ type: "apply-global", name: "team", config: { orchestrator: { model: "openai/alpha", thinking: "high" }, worker: { model: "openai/alpha" } } }],
		confirm: true,
	});
	assert.equal(readValidProfilesStore(storePath).active, "old", "the previous default is restored");
	assert.ok(!(screens[1] ?? "").includes("Restored: active marker"), screens[1]);
	assert.match(screens[1] ?? "", /was not made the default/);
});

test("Make default with no edits does not report a save (#3739 S5)", async (t) => {
	const { screens } = await staleProfilesScreen(t, {
		profiles: { team: staleTeamBefore, old: {} },
		active: "old",
		shown: "team",
		other: () => {},
		actions: [{ type: "apply-global", name: "team", config: structuredClone(staleTeamBefore) }],
		confirm: true,
	});
	assert.ok(!(screens[1] ?? "").includes('Saved "team"'), screens[1]);
	assert.ok((screens[1] ?? "").includes('"team" is the default for new sessions.'), screens[1]);
});

test("a screen with no edits refused on a deleted profile has nothing to save (#3739 S4)", async (t) => {
	const { storePath, afterOther, screens } = await staleProfilesScreen(t, {
		profiles: { team: staleTeamBefore, old: {} },
		active: "old",
		shown: "team",
		other: (writeStore) => writeStore({ old: {} }, "old"),
		actions: [{ type: "apply-global", name: "team", config: structuredClone(staleTeamBefore) }, "s"],
		confirm: true,
	});
	assert.equal(readFileSync(storePath, "utf8"), afterOther, "a no-edit screen never re-creates the deleted profile");
	assert.ok((screens[1] ?? "").includes('"team" was deleted in another session.'), screens[1]);
	// With nothing to keep, the screen moves off the deleted tab instead of offering to re-create it.
	assert.ok(!(screens[1] ?? "").includes("● 1 unsaved"), screens[1]);
	assert.ok(!(screens[2] ?? "").includes('Saved "team".'), screens[2]);
});

test("a Save refused on a deleted profile keeps the workflow edits for the retry (#3739 S4)", async (t) => {
	const edited = { worker: { model: "openai/edited" } };
	const { storePath, reopened } = await staleProfilesScreen(t, {
		profiles: { team: staleTeamBefore },
		shown: "team",
		other: (writeStore) => writeStore({}),
		actions: [{ type: "save", name: "team", config: edited, orchestratorMode: "full-delegation", controlledEngineering: false }, "s"],
	});
	const shown = reopened[1] as { orchestratorMode?: string; controlledEngineering?: boolean } | undefined;
	assert.equal(shown?.orchestratorMode, "full-delegation", "the mode edit stays on screen");
	assert.equal(shown?.controlledEngineering, false, "the Controlled Engineering edit stays on screen");
	const store = readValidProfilesStore(storePath);
	assert.deepEqual(storedProfile(store.profiles.team), edited, "the second Save recreates the profile");
	assert.equal(readProfileWorkflow(store, "team").orchestratorMode, "full-delegation", "with the mode");
	assert.equal(readProfileWorkflow(store, "team").controlledEngineering, false, "and the option");
});

test("rename, delete, duplicate, create and import keep another session's change to another profile (#3739 S2)", async (t) => {
	const cases: Array<{ action: unknown; input?: string; expect: (store: AgentProfilesFile) => void }> = [
		{ action: { type: "rename", name: "fast" }, input: "quick", expect: (store) => assert.deepEqual(Object.keys(store.profiles).sort(), ["quick", "team"]) },
		{ action: { type: "delete", name: "fast" }, expect: (store) => assert.deepEqual(Object.keys(store.profiles), ["team"]) },
		{ action: { type: "duplicate", name: "fast" }, input: "fast2", expect: (store) => assert.deepEqual(Object.keys(store.profiles).sort(), ["fast", "fast2", "team"]) },
		{ action: { type: "create" }, input: "fresh", expect: (store) => assert.deepEqual(Object.keys(store.profiles).sort(), ["fast", "fresh", "team"]) },
		{ action: { type: "import-profile" }, expect: (store) => assert.deepEqual(storedProfile(store.profiles.imported), { worker: { model: "openai/delta" } }) },
	];
	for (const { action, input, expect } of cases) await t.test((action as { type: string }).type, async (st) => {
		const { storePath } = await staleProfilesScreen(st, {
			profiles: { team: staleTeamBefore, fast: { worker: { model: "openai/beta" } } },
			shown: "fast",
			other: (writeStore, path) => {
				writeStore({ team: staleTeamAfter, fast: { worker: { model: "openai/beta" } } });
				writeFileSync(profileExportPath(dirname(path)), serializeProfileExport("imported", { worker: { model: "openai/delta" } }));
			},
			actions: [action],
			confirm: true,
			input,
		});
		const store = readValidProfilesStore(storePath);
		assert.deepEqual(storedProfile(store.profiles.team), staleTeamAfter, "the other session's team change survives");
		expect(store);
	});
});

// gentle-shell#3484: Save on the current default reuses the Make default path,
// so new sessions read the edited routing instead of a stale models.json copy.
async function saveFromPanel(t: test.TestContext, options: {
	active: string;
	saved: string;
	confirm?: boolean;
	bindFirst?: string;
	pin?: string;
	brokenSettings?: boolean;
	readOnlySettingsDir?: boolean;
	/** Another session's default change, made once the screen is open (#3739). */
	defaultElsewhere?: string;
	/** Another session's write while the apply dialog is open: a new default, or an edit to the saved profile. */
	duringConfirm?: { active?: string; team?: Record<string, unknown> };
	/** A first Save whose apply dialog is declined, so the saved profile runs ahead of the installed routing. */
	declinedSaveFirst?: boolean;
	/** models.json as installed before the panel opens. */
	installed?: Record<string, unknown>;
}) {
	const { fixture, storePath, settingsPath, writeStore, writeSettings, writePin, localPinPath } = profilesStoreFixture(t);
	writeSettings();
	if (options.brokenSettings) writeFileSync(settingsPath, "[]\n");
	// A read-only settings directory makes the settings.json write throw; it is
	// restored right after the panel so fixture cleanup can remove it.
	if (options.readOnlySettingsDir) fs.chmodSync(dirname(settingsPath), 0o555);
	writeStore({ team: { worker: { model: "openai/alpha" } }, other: { worker: { model: "openai/other" } } }, options.active);
	if (options.pin !== undefined) writePin(localPinPath, options.pin);
	const manager = profileActionManager(fixture.root);
	const modelsPath = join(fixture.configHome, "models.json");
	if (options.installed !== undefined) writeFileSync(modelsPath, `${JSON.stringify(options.installed, null, 2)}\n`);
	const edited = { orchestrator: { model: "openai/beta", thinking: "high" as const }, worker: { model: "openai/edited" } };
	const notifications: string[] = [];
	const confirms: string[] = [];
	const confirmMessages: string[] = [];
	const liveModels: unknown[] = [];
	const screens: string[] = [];
	const tui = { terminal: { rows: 40 }, requestRender() {} };
	const theme = { fg: (_color: string, text: string) => text } as unknown as Theme;
	const steps: unknown[] = [
		...(options.bindFirst === undefined ? [] : [{ type: "use-session", name: options.bindFirst }, { type: "load", name: options.saved }]),
		...(options.declinedSaveFirst ? [{ type: "save", name: options.saved, config: { worker: { model: "openai/declined" } } }] : []),
		{ type: "save", name: options.saved, config: edited },
	];
	const ui = {
		notify(message: string) { notifications.push(message); },
		confirm: async (title: string, message: string) => {
			confirms.push(title);
			confirmMessages.push(message);
			if (options.duringConfirm !== undefined) {
				const current = readValidProfilesStore(storePath);
				const profiles = { ...current.profiles, ...(options.duringConfirm.team === undefined ? {} : { team: options.duringConfirm.team }) };
				writeStore(profiles as Record<string, unknown>, options.duringConfirm.active ?? current.active);
			}
			if (options.declinedSaveFirst && confirms.length === 1) return false;
			return options.confirm ?? true;
		},
		custom: async (factory: (tui: unknown, theme: Theme, keybindings: unknown, done: (result: unknown) => void) => RoutingConsumerPanel) => {
			screens.push(flatScreen(stripAnsi(factory(tui, theme, undefined, () => {}).render(400).join("\n"))));
			if (screens.length === 1 && options.defaultElsewhere !== undefined) {
				writeStore(readValidProfilesStore(storePath).profiles as Record<string, unknown>, options.defaultElsewhere);
			}
			return steps.shift() ?? { type: "close" };
		},
		input: async () => undefined,
	};
	const ctx = {
		cwd: fixture.root,
		hasUI: true,
		ui,
		sessionManager: manager,
		modelRegistry: { find: (provider: string, id: string) => ({ provider, id }) },
	} as unknown as ExtensionContext;
	const live = {
		setModel: async (model: unknown) => { liveModels.push(model); return true; },
		setThinkingLevel() {},
		getThinkingLevel(): ThinkingLevel { return "medium"; },
	};
	const modelsBefore = existsSync(modelsPath) ? readFileSync(modelsPath, "utf8") : undefined;
	try {
		await __testing.openProfilesPanelLoop(ctx, live, options.bindFirst ?? options.saved);
	} finally {
		if (options.readOnlySettingsDir) fs.chmodSync(dirname(settingsPath), 0o755);
	}
	const modelsAfter = existsSync(modelsPath) ? readFileSync(modelsPath, "utf8") : undefined;
	return {
		store: readValidProfilesStore(storePath),
		modelsBefore,
		models: modelsAfter === undefined ? undefined : JSON.parse(modelsAfter) as Record<string, { model?: string }>,
		modelsAfter,
		confirms,
		confirmMessages,
		settings: readFileSync(settingsPath, "utf8"),
		notifications,
		liveModels,
		lastScreen: screens.at(-1) ?? "",
		binding: readSessionProfileBinding(manager.getSessionId()),
		pin: existsSync(localPinPath) ? JSON.parse(readFileSync(localPinPath, "utf8")).profile as string : undefined,
	};
}

test("Save on the current default profile also updates the global routing new sessions read (#3484)", async (t) => {
	const result = await saveFromPanel(t, { active: "team", saved: "team" });
	assert.equal(result.store.profiles.team?.worker?.model, "openai/edited", "the profile is saved");
	assert.equal(result.store.active, "team", "the default stays the same profile");
	assert.equal(result.models?.worker?.model, "openai/edited", "models.json follows the saved default");
	assert.equal(result.confirms.length, 1, "the same guarded apply as Make default confirms the diff");
	assert.match(result.lastScreen, /Saved "team"\. New sessions use the updated default\./);
});

test("Save on a profile that is not the default leaves the global routing untouched (#3484)", async (t) => {
	const result = await saveFromPanel(t, { active: "other", saved: "team" });
	assert.equal(result.store.profiles.team?.worker?.model, "openai/edited");
	assert.equal(result.store.active, "other");
	assert.equal(result.modelsAfter, result.modelsBefore, "models.json is not written");
	assert.deepEqual(result.confirms, [], "no apply dialog");
	assert.match(result.lastScreen, /Saved "team"\./);
	assert.doesNotMatch(result.lastScreen, /New sessions/);
});

test("declining the apply dialog after saving the default keeps the save and says the default was not updated (#3484)", async (t) => {
	const result = await saveFromPanel(t, { active: "team", saved: "team", confirm: false });
	assert.equal(result.store.profiles.team?.worker?.model, "openai/edited", "the save stands");
	assert.equal(result.modelsAfter, result.modelsBefore, "models.json is not written");
	assert.match(result.lastScreen, /Saved "team"\. The global routing was not refreshed; Make default refreshes it\./);
});

test("saving the default in a repository whose pin wins refreshes global routing without re-pinning or moving the live model (#3484)", async (t) => {
	const result = await saveFromPanel(t, { active: "team", saved: "team", pin: "other" });
	assert.equal(result.models?.worker?.model, "openai/edited", "new sessions elsewhere get the edited default");
	assert.equal(result.pin, "other", "the pin is never rewritten by a Save");
	assert.deepEqual(result.liveModels, [], "this repository runs its pinned profile, so the live orchestrator stays");
});

test("a failed apply after saving the default leaves missing global routing absent, and keeps the save (#3484, #3851)", async (t) => {
	const result = await saveFromPanel(t, { active: "team", saved: "team", brokenSettings: true });
	assert.equal(result.store.profiles.team?.worker?.model, "openai/edited", "the save stands");
	assert.equal(result.modelsAfter, undefined, "rollback does not create models.json");
	assert.ok(result.notifications.some((message) => /could not apply profile "team"\. Restored: routing/.test(message)));
	assert.match(result.lastScreen, /Saved "team"\. The global routing was not refreshed; Make default refreshes it\./);
});

test("a settings.json write that throws after saving the default rolls back instead of escaping the panel (#3484)", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async (t) => {
	const result = await saveFromPanel(t, { active: "team", saved: "team", readOnlySettingsDir: true });
	assert.equal(result.store.profiles.team?.worker?.model, "openai/edited", "the save stands");
	assert.equal(result.modelsAfter, undefined, "rollback does not create models.json");
	assert.ok(result.notifications.some((message) => /could not write .*settings\.json/.test(message)), "the original write error is reported");
	assert.ok(result.notifications.some((message) => /could not apply profile "team"\. Restored: routing/.test(message)));
	assert.match(result.lastScreen, /Saved "team"\. The global routing was not refreshed; Make default refreshes it\./);
});

test("Save applies globally when another session made the profile the default after this screen opened (#3484, #3739)", async (t) => {
	const result = await saveFromPanel(t, { active: "other", saved: "team", defaultElsewhere: "team" });
	assert.equal(result.store.active, "team", "the other session's default stands");
	assert.equal(result.models?.worker?.model, "openai/edited", "the save refreshes the default it re-read");
	assert.equal(result.confirms.length, 1);
	assert.match(result.lastScreen, /Saved "team"\. New sessions use the updated default\./);
});

test("Save does not apply globally when another session moved the default away after this screen opened (#3484, #3739)", async (t) => {
	const result = await saveFromPanel(t, { active: "team", saved: "team", defaultElsewhere: "other" });
	assert.equal(result.store.profiles.team?.worker?.model, "openai/edited", "the save lands");
	assert.equal(result.store.active, "other", "the other session's default is never taken back");
	assert.equal(result.modelsAfter, result.modelsBefore, "models.json is not written");
	assert.deepEqual(result.confirms, [], "no apply dialog");
	assert.doesNotMatch(result.lastScreen, /New sessions/);
});

test("a failed apply after saving a default made elsewhere preserves absence of global routing (#3484, #3739, #3851)", async (t) => {
	const result = await saveFromPanel(t, { active: "other", saved: "team", defaultElsewhere: "team", brokenSettings: true });
	assert.equal(result.store.profiles.team?.worker?.model, "openai/edited", "the save stands");
	assert.equal(result.modelsAfter, undefined, "rollback does not create models.json");
	assert.match(result.lastScreen, /Saved "team"\. The global routing was not refreshed; Make default refreshes it\./);
});

test("a failed apply after an earlier declined one restores the installed routing, not the declined save (#3484)", async (t) => {
	const result = await saveFromPanel(t, { active: "team", saved: "team", installed: { worker: { model: "openai/alpha" } }, declinedSaveFirst: true, brokenSettings: true });
	assert.equal(result.confirms.length, 2, "both saves asked to apply");
	assert.equal(result.store.profiles.team?.worker?.model, "openai/edited", "the last save stands");
	assert.equal(result.models?.worker?.model, "openai/alpha", "rollback reinstalls what was installed, never the declined routing");
});

test("a default moved by another session while the apply dialog is open is never taken back (#3484, #3739)", async (t) => {
	const result = await saveFromPanel(t, { active: "team", saved: "team", duringConfirm: { active: "other" } });
	assert.equal(result.store.profiles.team?.worker?.model, "openai/edited", "the save stands");
	assert.equal(result.store.active, "other", "the other session's default stands");
	assert.equal(result.modelsAfter, result.modelsBefore, "models.json is not written");
	assert.match(result.lastScreen, /Saved "team"\. Another session changed the default or this profile meanwhile, so the global routing was not refreshed; Make default refreshes it\./);
});

test("a saved default edited by another session while the apply dialog is open is not applied with stale routing (#3484, #3739)", async (t) => {
	const result = await saveFromPanel(t, { active: "team", saved: "team", duringConfirm: { team: { worker: { model: "openai/theirs" } } } });
	assert.equal(result.store.profiles.team?.worker?.model, "openai/theirs", "the other session's edit stands");
	assert.equal(result.store.active, "team");
	assert.equal(result.modelsAfter, result.modelsBefore, "models.json is not written with the stale routing");
	assert.match(result.lastScreen, /Another session changed the default or this profile meanwhile/);
});

test("saving the default keeps a session bound through Enter on its own profile and live model (#3484)", async (t) => {
	const result = await saveFromPanel(t, { active: "team", saved: "team", bindFirst: "other" });
	assert.equal(result.models?.worker?.model, "openai/edited", "new sessions still get the edited default");
	assert.equal(result.binding?.name, "other", "the Enter binding is untouched");
	assert.deepEqual(result.binding?.modelProfiles, { worker: { model: "openai/other" } });
	assert.deepEqual(result.liveModels, [], "the bound session's live orchestrator is not switched");
});

// B2 follow-up S2: the refresh dialog never promises a live switch the apply skips.
for (const session of ["unbound", "bound", "pinned"] as const) {
	test(`the dialog after saving the default says what happens to a ${session} session's model (B2 S2)`, async (t) => {
		const result = await saveFromPanel(t, { active: "team", saved: "team", ...(session === "bound" ? { bindFirst: "other" } : session === "pinned" ? { pin: "other" } : {}) });
		const keeps = session !== "unbound";
		assert.equal(result.confirmMessages.length, 1);
		const message = result.confirmMessages[0]!;
		assert.ok(message.includes(keeps
			? "set the configured orchestrator entry in settings.json; this session keeps its current model. Continue?"
			: "set the configured orchestrator entry in settings.json, and attempt to switch this session to that orchestrator model. Continue?"), message);
		if (keeps) assert.doesNotMatch(message, /attempt to switch this session/);
		assert.deepEqual(result.liveModels, keeps ? [] : [{ provider: "openai", id: "beta" }], "the wording matches what the apply does to the live model");
		assert.equal(result.models?.worker?.model, "openai/edited", "behavior unchanged: global routing is refreshed");
		assert.match(result.settings, /"defaultModel": "beta"/, "behavior unchanged: settings.json gets the orchestrator");
		assert.equal(result.pin, session === "pinned" ? "other" : undefined, "the pin is never rewritten");
		assert.deepEqual(result.binding?.name, session === "bound" ? "other" : undefined, "the session record keeps its binding");
		assert.match(result.lastScreen, /Saved "team"\. New sessions use the updated default\./);
	});
}

for (const installed of ["missing", "empty", "during confirmation"] as const) {
	test(`Save and switch preserves ${installed} models.json on a settings failure (#3851)`, async (t) => {
		const { fixture, storePath, settingsPath, writeStore } = profilesStoreFixture(t);
		writeStore({ team: staleTeamBefore, other: {} }, "team");
		writeFileSync(settingsPath, "[]\n");
		const otherRouting = '{"worker":{"model":"openai/theirs"}}\n';
		if (installed === "empty") writeFileSync(fixture.globalPath, "{}\n");
		fixture.onConfirm(async () => {
			if (installed === "during confirmation") writeFileSync(fixture.globalPath, otherRouting);
			return true;
		});
		fixture.answerInputs("new-profile");
		fixture.onInput((panel) => {
			if (fixture.panelVisits() > 1) return panel.handleInput("\x1b");
			chooseOrchestrator(panel);
			chooseModel(panel, "beta");
			chooseAgent(panel, "worker");
			chooseModel(panel, "beta");
			for (const key of SCREEN_KEYS.newEmpty) panel.handleInput(key);
			panel.handleInput("s");
		});
		await fixture.run("gentle:profiles");

		assert.deepEqual(fixture.confirmCalls.map(([title]) => title), ['Apply profile "team"?']);
		const store = readValidProfilesStore(storePath);
		assert.equal(store.active, "team");
		assert.deepEqual(storedProfile(store.profiles.team), {
			orchestrator: { model: "openai/beta" }, worker: { model: "openai/beta" },
		});
		assert.equal(readFileSync(settingsPath, "utf8"), "[]\n");
		assert.deepEqual(fixture.liveSwitches, []);
		assert.ok(fixture.notifications.some(({ message }) => /could not set the orchestrator from profile "team"/.test(message)));
		const reopened = fixture.panels.at(-1)!;
		assert.equal(selectedProfileTitle(reopened), "new-profile");
		assert.match(profilesPanelFooter(reopened), /Saved "team"\. The global routing was not refreshed/);
		if (installed === "missing") assert.equal(existsSync(fixture.globalPath), false);
		// Existing routing restores with 89576b437 semantics: content, not formatting.
		else if (installed === "during confirmation") assert.deepEqual(JSON.parse(readFileSync(fixture.globalPath, "utf8")), JSON.parse(otherRouting));
		else assert.equal(readFileSync(fixture.globalPath, "utf8"), "{}\n");
		const agent = readFileSync(join(fixture.root, ".pi", "agents", "worker.md"), "utf8");
		if (installed === "empty") assert.doesNotMatch(agent, /^model:/m);
		else assert.match(agent, new RegExp(`^model: openai/${installed === "missing" ? "alpha" : "theirs"}$`, "m"));
	});
}

test("Save and switch leaves missing models.json absent after a partial routing write (#3851)", async (t) => {
	const { fixture, storePath, settingsPath, writeStore, writeSettings } = profilesStoreFixture(t);
	writeStore({ team: staleTeamBefore, other: {} }, "team");
	writeSettings();
	const settingsBefore = readFileSync(settingsPath, "utf8");
	const configFilesBefore = fs.readdirSync(fixture.configHome).sort();
	fixture.answerInputs("new-profile");
	fixture.onInput((panel) => {
		if (fixture.panelVisits() > 1) return panel.handleInput("\x1b");
		chooseOrchestrator(panel);
		chooseModel(panel, "beta");
		chooseAgent(panel, "worker");
		chooseModel(panel, "beta");
		for (const key of SCREEN_KEYS.newEmpty) panel.handleInput(key);
		panel.handleInput("s");
	});
	let injected = false;
	const write = fs.promises.writeFile;
	try {
		t.mock.method(fs.promises, "writeFile", async (...args: Parameters<typeof write>) => {
			const data = args[1];
			if (typeof data !== "string" || !data.includes('"orchestrator":') || !data.includes('"worker":')) return write(...args);
			await write(args[0], "{", args[2]);
			injected = true;
			throw Object.assign(new Error("ENOSPC: injected partial routing write"), { code: "ENOSPC" });
		});
		syncBuiltinESMExports();
		await fixture.run("gentle:profiles");
	} finally {
		t.mock.restoreAll();
		syncBuiltinESMExports();
	}

	assert.equal(injected, true);
	assert.deepEqual(fixture.confirmCalls.map(([title]) => title), ['Apply profile "team"?']);
	const store = readValidProfilesStore(storePath);
	assert.equal(store.active, "team");
	assert.deepEqual(storedProfile(store.profiles.team), { orchestrator: { model: "openai/beta" }, worker: { model: "openai/beta" } });
	assert.equal(existsSync(fixture.globalPath), false);
	assert.equal(readFileSync(settingsPath, "utf8"), settingsBefore);
	assert.deepEqual(fs.readdirSync(fixture.configHome).sort(), configFilesBefore, "no staging file remains");
	assert.match(readFileSync(join(fixture.root, ".pi", "agents", "worker.md"), "utf8"), /^model: openai\/alpha$/m);
	assert.deepEqual(fixture.liveSwitches, []);
	assert.ok(fixture.notifications.some(({ message, severity }) => severity === "warning" && message.includes(fixture.globalPath) && /ENOSPC/.test(message)));
	assert.ok(fixture.notifications.some(({ message }) => /could not apply profile "team"\. Restored: routing and settings\./.test(message)));
	const reopened = fixture.panels.at(-1)!;
	assert.equal(selectedProfileTitle(reopened), "new-profile");
	assert.match(profilesPanelFooter(reopened), /Saved "team"\. The global routing was not refreshed/);
});

test("Save and switch keeps a models.json another session created before the deferred write (#3851)", async (t) => {
	const { fixture, storePath, settingsPath, writeStore, writeSettings } = profilesStoreFixture(t);
	writeStore({ team: staleTeamBefore, other: {} }, "team");
	writeSettings();
	const settingsBefore = readFileSync(settingsPath, "utf8");
	const theirs = '{"worker":{"model":"openai/theirs"}}\n';
	fixture.answerInputs("new-profile");
	fixture.onInput((panel) => {
		if (fixture.panelVisits() > 1) return panel.handleInput("\x1b");
		chooseOrchestrator(panel);
		chooseModel(panel, "beta");
		chooseAgent(panel, "worker");
		chooseModel(panel, "beta");
		for (const key of SCREEN_KEYS.newEmpty) panel.handleInput(key);
		panel.handleInput("s");
	});
	let injected = false;
	const write = fs.promises.writeFile;
	try {
		t.mock.method(fs.promises, "writeFile", async (...args: Parameters<typeof write>) => {
			const data = args[1];
			if (!injected && typeof data === "string" && data.includes('"orchestrator":') && data.includes('"worker":')) {
				writeFileSync(fixture.globalPath, theirs);
				injected = true;
			}
			return write(...args);
		});
		syncBuiltinESMExports();
		await fixture.run("gentle:profiles");
	} finally {
		t.mock.restoreAll();
		syncBuiltinESMExports();
	}

	assert.equal(injected, true);
	assert.equal(readFileSync(fixture.globalPath, "utf8"), theirs);
	assert.deepEqual(fs.readdirSync(fixture.configHome).filter((name) => name.endsWith(".tmp")), []);
	assert.deepEqual(storedProfile(readValidProfilesStore(storePath).profiles.team), { orchestrator: { model: "openai/beta" }, worker: { model: "openai/beta" } });
	assert.equal(readFileSync(settingsPath, "utf8"), settingsBefore);
	assert.ok(fixture.notifications.some(({ message, severity }) => severity === "warning" && message.includes(fixture.globalPath) && /EEXIST/.test(message)));
	assert.match(profilesPanelFooter(fixture.panels.at(-1)!), /Saved "team"\. The global routing was not refreshed/);
});

test("Save and switch refreshes an existing symlinked models.json through the link (#3851)", { skip: process.platform === "win32" }, async (t) => {
	const { fixture, writeStore, writeSettings } = profilesStoreFixture(t);
	writeStore({ team: staleTeamBefore, other: {} }, "team");
	writeSettings();
	const target = join(fixture.root, "managed-models.json");
	writeFileSync(target, '{"worker":{"model":"openai/alpha"}}\n');
	symlinkSync(target, fixture.globalPath);
	fixture.answerInputs("new-profile");
	fixture.onInput((panel) => {
		if (fixture.panelVisits() > 1) return panel.handleInput("\x1b");
		chooseAgent(panel, "worker");
		chooseModel(panel, "beta");
		for (const key of SCREEN_KEYS.newEmpty) panel.handleInput(key);
		panel.handleInput("s");
	});
	await fixture.run("gentle:profiles");
	assert.equal(fs.readlinkSync(fixture.globalPath), target);
	assert.equal(JSON.parse(readFileSync(target, "utf8")).worker.model, "openai/beta");
});

// A dangling link (dotfile managers) keeps the 89576b437 path: write through it, do not defer.
test("Save and switch writes through a dangling models.json symlink like the existing path (#3851)", { skip: process.platform === "win32" }, async (t) => {
	const { fixture, writeStore, writeSettings } = profilesStoreFixture(t);
	writeStore({ team: staleTeamBefore, other: {} }, "team");
	writeSettings();
	const target = join(fixture.root, "managed-models.json");
	symlinkSync(target, fixture.globalPath);
	fixture.answerInputs("new-profile");
	fixture.onInput((panel) => {
		if (fixture.panelVisits() > 1) return panel.handleInput("\x1b");
		chooseAgent(panel, "worker");
		chooseModel(panel, "beta");
		for (const key of SCREEN_KEYS.newEmpty) panel.handleInput(key);
		panel.handleInput("s");
	});
	await fixture.run("gentle:profiles");
	assert.equal(fs.readlinkSync(fixture.globalPath), target);
	assert.equal(JSON.parse(readFileSync(target, "utf8")).worker.model, "openai/beta");
	assert.ok(!fixture.notifications.some(({ severity }) => severity === "warning"));
});

for (const { action, keys, target, approve, duplicate } of [
	{ action: "new empty (Yes)", keys: SCREEN_KEYS.newEmpty, target: "new-profile", approve: true },
	{ action: "new empty (No)", keys: SCREEN_KEYS.newEmpty, target: "new-profile", approve: false },
	{ action: "new from live", keys: SCREEN_KEYS.newFromLive, target: "new-profile", approve: true },
	{ action: "duplicate", keys: SCREEN_KEYS.duplicate, target: "new-profile", approve: true, duplicate: true },
]) {
	test(`Save and switch refreshes the saved default through the apply prompt before ${action} (#3851)`, async (t) => {
		const { fixture, storePath, settingsPath, writeStore, writeSettings } = profilesStoreFixture(t);
		writeStore({ team: staleTeamBefore, other: {} }, "team");
		writeSettings();
		const settingsBefore = readFileSync(settingsPath, "utf8");
		const routingBefore = '{"worker":{"model":"openai/alpha"}}\n';
		writeFileSync(fixture.globalPath, routingBefore);
		fixture.useSessionManager(profileActionManager(fixture.root));
		fixture.answerInputs(target);
		let saveKeyReturned = false;
		fixture.onInput((panel) => {
			if (fixture.panelVisits() > 1) return panel.handleInput("\x1b");
			assert.equal(shownProfile(panel), "team");
			chooseAgent(panel, "worker");
			chooseModel(panel, "beta");
			for (const key of keys) panel.handleInput(key);
			assert.match(stripAnsi(renderComponent(panel)), /\[ Save and switch \]/);
			panel.handleInput("s");
			saveKeyReturned = true;
		});
		fixture.onConfirm(async () => {
			assert.equal(saveKeyReturned, true, "the async confirmation follows the panel key handler");
			assert.deepEqual(fixture.inputPrompts, [], "creation or duplication has not started");
			assert.equal(readValidProfilesStore(storePath).profiles.team?.worker?.model, "openai/beta", "the edit is already saved");
			assert.equal(readFileSync(fixture.globalPath, "utf8"), routingBefore, "routing waits for approval");
			return approve;
		});
		await fixture.run("gentle:profiles");

		assert.deepEqual(fixture.confirmCalls.map(([title]) => title), ['Apply profile "team"?']);
		assert.match(fixture.confirmCalls[0]![1], /worker: openai\/alpha → openai\/beta/);
		const store = readValidProfilesStore(storePath);
		assert.equal(store.active, "team");
		assert.deepEqual(storedProfile(store.profiles.team), { worker: { model: "openai/beta" } });
		if (duplicate) assert.deepEqual(store.profiles[target], store.profiles.team);
		if (approve) assert.equal(JSON.parse(readFileSync(fixture.globalPath, "utf8")).worker.model, "openai/beta");
		else assert.equal(readFileSync(fixture.globalPath, "utf8"), routingBefore);
		assert.equal(readFileSync(settingsPath, "utf8"), settingsBefore);
		assert.deepEqual(fixture.liveSwitches, []);
		const reopened = fixture.panels.at(-1)!;
		assert.equal(selectedProfileTitle(reopened), target);
		const outcome = approve ? "New sessions use the updated default." : "The global routing was not refreshed; Make default refreshes it.";
		assert.ok(profilesPanelFooter(reopened).startsWith(`Saved "team". ${outcome} `));
	});
}

// B2 (#3845): a tab switch keeps the draft on its tab, so it neither saves nor refreshes the default.
for (const stale of [false, true]) {
	test(`a tab switch keeps ${stale ? "a stale default's" : "a non-default's"} draft in place without Save and switch (#3851, #3845)`, async (t) => {
		const { fixture, storePath, writeStore } = profilesStoreFixture(t);
		const active = stale ? "team" : "other";
		writeStore({ team: staleTeamBefore, other: {} }, active);
		let storeBytes: string | undefined;
		fixture.onInput((panel) => {
			assert.equal(fixture.panelVisits(), 1, "no panel reopen");
			if (!stale) panel.handleInput("\x1b[D");
			assert.equal(shownProfile(panel), "team");
			chooseAgent(panel, "worker");
			chooseModel(panel, "beta");
			if (stale) writeStore({ team: staleTeamAfter, other: {} }, active);
			storeBytes = readFileSync(storePath, "utf8");
			panel.handleInput(RIGHT_KEY);
			assert.equal(shownProfile(panel), "other");
			const screen = stripAnsi(renderComponent(panel));
			assert.doesNotMatch(screen, /\[ Save and switch \]/);
			assert.equal(profilesPanelFooter(screen), 'Showing "other".');
			panel.handleInput("\x1b[D");
			assert.equal(shownProfile(panel), "team");
			assert.match(stripAnsi(renderComponent(panel)), /● 1 unsaved/);
			panel.handleInput("\x1b");
		});
		await fixture.run("gentle:profiles");
		assert.deepEqual(fixture.confirmCalls, []);
		assert.equal(existsSync(fixture.globalPath), false);
		assert.equal(readFileSync(storePath, "utf8"), storeBytes);
	});
}

for (const outcome of ["declined", "stale", "busy", "failed"] as const) {
	test(`Save in a pinned repo gives global recovery guidance when refresh is ${outcome} (#3851)`, async (t) => {
		const { fixture, storePath, settingsPath, writeStore, writeSettings, localPinPath, writePin } = profilesStoreFixture(t);
		writeStore({ team: staleTeamBefore, other: {} }, "team");
		writeSettings();
		if (outcome === "failed") writeFileSync(settingsPath, "[]\n");
		const settingsBefore = readFileSync(settingsPath, "utf8");
		writePin(localPinPath, "other");
		const pinBefore = readFileSync(localPinPath, "utf8");
		const routingBefore = JSON.stringify(staleTeamBefore, null, 2) + "\n";
		writeFileSync(fixture.globalPath, routingBefore);
		fixture.onConfirm(async () => {
			if (outcome === "stale") writeStore(readValidProfilesStore(storePath).profiles, "other");
			return outcome !== "declined";
		});
		let narrow = "";
		fixture.onInput((panel) => {
			if (fixture.panelVisits() > 1) {
				narrow = profilesPanelFooter(stripAnsi(panel.render(80).join("\n")));
				return panel.handleInput("\x1b");
			}
			panel.handleInput("\x1b[D");
			assert.equal(shownProfile(panel), "team");
			chooseOrchestrator(panel);
			chooseModel(panel, "beta");
			panel.handleInput("s");
		});
		if (outcome === "busy") {
			assert.equal(beginDesktopProfileApply(), true);
			t.after(() => endDesktopProfileApply());
		}
		await fixture.run("gentle:profiles");

		assert.deepEqual(fixture.confirmCalls.map(([title]) => title), outcome === "busy" ? [] : ['Apply profile "team"?']);
		const store = readValidProfilesStore(storePath);
		assert.equal(store.profiles.team?.orchestrator?.model, "openai/beta");
		assert.equal(store.active, outcome === "stale" ? "other" : "team");
		assert.equal(readFileSync(localPinPath, "utf8"), pinBefore);
		assert.deepEqual(JSON.parse(readFileSync(fixture.globalPath, "utf8")), staleTeamBefore);
		assert.equal(readFileSync(settingsPath, "utf8"), settingsBefore);
		assert.deepEqual(fixture.liveSwitches, []);
		if (outcome === "failed") assert.ok(fixture.notifications.some(({ message }) => /could not apply profile "team"\. Restored: routing/.test(message)));
		if (outcome === "stale") assert.ok(fixture.notifications.some(({ message }) => /another session changed the default or "team".*nothing was applied/.test(message)));
		assert.match(narrow, /unpinned repo/i);
		if (outcome === "busy") assert.equal(beginDesktopProfileApply(), false, "the panel did not release Desktop's gate");
		const footer = profilesPanelFooter(fixture.panels.at(-1)!);
		assert.match(footer, /^Saved "team"\..*global routing was not refreshed\. In an unpinned repo, use Make default on the current default\.$/);
	});
}

test("a workflow toggle persists without saving the routing draft it rides with (#3840)", async (t) => {
	const { fixture, storePath, writeStore, writeSettings } = profilesStoreFixture(t);
	writeSettings();
	writeStore({ team: { worker: { model: "openai/alpha" } } }, undefined);
	const routingBefore = readValidProfilesStore(storePath).profiles.team;
	const manager = profileActionManager(fixture.root);
	const edited = { worker: { model: "openai/edited" } };
	let screens = 0;
	const ui = {
		notify() {},
		custom: async () => {
			screens += 1;
			return screens === 1
				? { type: "use-session", name: "team", config: edited, orchestratorMode: "full-delegation" }
				: { type: "close" };
		},
		input: async () => undefined,
	};
	const ctx = { cwd: fixture.root, hasUI: true, ui, sessionManager: manager } as unknown as ExtensionContext;
	const live = { setModel: async () => true, setThinkingLevel() {}, getThinkingLevel(): ThinkingLevel { return "medium"; } };
	await __testing.openProfilesPanelLoop(ctx, live, "team");
	const store = readValidProfilesStore(storePath);
	assert.deepEqual(store.profiles.team, routingBefore, "the routing draft is not saved");
	assert.equal(readProfileWorkflow(store, "team").orchestratorMode, "full-delegation", "the workflow toggle persists");
	const binding = readSessionProfileBinding(manager.getSessionId());
	assert.equal(binding?.snapshot, true);
	assert.deepEqual(binding?.modelProfiles, edited);
});

// B1 real-session follow-up (gentle-shell#3840): saving the snapshot's own
// edits leaves nothing unsaved, so the next screen presents a plain binding.
test("Save after an Enter-with-edits snapshot shows the next screen as a plain session binding (#3840)", async (t) => {
	const { fixture, writeStore, writeSettings } = profilesStoreFixture(t);
	writeSettings();
	writeStore({ team: { worker: { model: "openai/alpha" } } }, undefined);
	const manager = profileActionManager(fixture.root);
	const edited = { worker: { model: "openai/edited" } };
	const tui = { terminal: { rows: 40 }, requestRender() {} };
	const theme = { fg: (_color: string, text: string) => text } as unknown as Theme;
	const screens: string[] = [];
	const ui = {
		notify() {},
		custom: async (factory: (tui: unknown, theme: Theme, keybindings: unknown, done: (result: unknown) => void) => RoutingConsumerPanel) => {
			screens.push(flatScreen(stripAnsi(factory(tui, theme, undefined, () => {}).render(160).join("\n"))));
			if (screens.length === 1) return { type: "use-session", name: "team", config: edited };
			if (screens.length === 2) return { type: "save", name: "team", config: edited };
			return { type: "close" };
		},
		input: async () => undefined,
	};
	const ctx = { cwd: fixture.root, hasUI: true, ui, sessionManager: manager } as unknown as ExtensionContext;
	const live = { setModel: async () => true, setThinkingLevel() {}, getThinkingLevel(): ThinkingLevel { return "medium"; } };
	await __testing.openProfilesPanelLoop(ctx, live, "team");
	assert.match(screens[1] ?? "", /Used in this session as an edited snapshot \(not saved\)\./, "before Save the copy differs from the saved profile");
	const saved = screens[2] ?? "";
	assert.match(saved, /Used in this session\./);
	assert.doesNotMatch(saved, /edited snapshot/, "neither the row sentence nor the snapshot notice");
	assert.equal(readSessionProfileBinding(manager.getSessionId())?.snapshot, true, "the binding keeps its snapshot marker");
});

// B1 real-session follow-up (gentle-shell#3840): a workflow toggle riding with
// a routing edit IS saved, so the snapshot status names only the routing.
async function snapshotUseFeedback(t: test.TestContext, toggle: Record<string, unknown>): Promise<{ notifications: string[]; footer: string }> {
	const { fixture, writeStore, writeSettings } = profilesStoreFixture(t);
	writeSettings();
	writeStore({ team: { worker: { model: "openai/alpha" } } }, undefined);
	const manager = profileActionManager(fixture.root);
	const notifications: string[] = [];
	const tui = { terminal: { rows: 40 }, requestRender() {} };
	const theme = { fg: (_color: string, text: string) => text } as unknown as Theme;
	let footer = "";
	let screens = 0;
	const ui = {
		notify(message: string) { notifications.push(message); },
		custom: async (factory: (tui: unknown, theme: Theme, keybindings: unknown, done: (result: unknown) => void) => RoutingConsumerPanel) => {
			screens += 1;
			if (screens === 1) return { type: "use-session", name: "team", config: { worker: { model: "openai/edited" } }, ...toggle };
			footer = flatScreen(stripAnsi(factory(tui, theme, undefined, () => {}).render(400).join("\n")));
			return { type: "close" };
		},
		input: async () => undefined,
	};
	const ctx = { cwd: fixture.root, hasUI: true, ui, sessionManager: manager } as unknown as ExtensionContext;
	const live = { setModel: async () => true, setThinkingLevel() {}, getThinkingLevel(): ThinkingLevel { return "medium"; } };
	await __testing.openProfilesPanelLoop(ctx, live, "team");
	return { notifications, footer };
}

test("a snapshot Enter with a workflow toggle says only the routing was not saved (#3840)", async (t) => {
	for (const toggle of [{ orchestratorMode: "full-delegation" }, { controlledEngineering: true }]) {
		const { notifications, footer } = await snapshotUseFeedback(t, toggle);
		assert.ok(footer.includes("The saved routing was not changed."), footer);
		assert.ok(!footer.includes("The saved profile was not changed."), footer);
		assert.ok(notifications.some((message) => message.includes("The saved routing and shared defaults were not written")), notifications.join("\n"));
		assert.ok(!notifications.some((message) => message.includes("The saved profile and shared defaults were not written")), notifications.join("\n"));
	}
	const { footer } = await snapshotUseFeedback(t, { orchestratorMode: "full-delegation" });
	assert.ok(footer.includes('"team" now keeps its orchestrator in full-delegation mode.'), footer);
});

test("a snapshot Enter without a workflow toggle still says the saved profile was not changed (#3840)", async (t) => {
	const { notifications, footer } = await snapshotUseFeedback(t, {});
	assert.ok(footer.includes("The saved profile was not changed."), footer);
	assert.ok(notifications.some((message) => message.includes("The saved profile and shared defaults were not written")), notifications.join("\n"));
});

test("the routing screen names a snapshot binding as an edited copy, not a saved choice (#3840)", () => {
	const file: AgentProfilesFile = { kind: PROFILES_KIND, version: PROFILES_VERSION, profiles: { team: { worker: { model: "openai/alpha" } } } };
	const render = (sessionBoundSnapshot?: boolean) => __testing.routingTablePanel(
		{ worker: { model: "openai/alpha" } },
		["openai/alpha"],
		["worker"],
		100,
		undefined,
		30,
		[],
		[],
		[] as unknown as Parameters<typeof __testing.routingTablePanel>[8],
		{ file, profileName: "team", sessionBoundName: "team", ...(sessionBoundSnapshot === undefined ? {} : { sessionBoundSnapshot }) },
	).join("\n").replace(/\x1b\[[0-9;]*m/g, "");
	assert.match(render(), /Used in this session\./);
	assert.doesNotMatch(render(), /edited snapshot/);
	assert.match(render(true), /Used in this session as an edited snapshot \(not saved\)\./);
	assert.match(render(true), /◉/);
});

test("u keeps the session binding when a subagent launch requires session profile authority (#2623)", async (t) => {
	const { fixture, storePath, writeStore, writeSettings } = profilesStoreFixture(t);
	writeSettings();
	writeStore({ team: { worker: { model: "openai/alpha" } } }, "team");
	const manager = profileActionManager(fixture.root);
	const notifications: Array<{ message: string; severity: string }> = [];
	const ctx = {
		cwd: fixture.root,
		hasUI: true,
		ui: { notify(message: string, severity: string) { notifications.push({ message, severity }); } },
		sessionManager: manager,
	} as unknown as ExtensionContext;
	const live = {
		setModel: async () => true,
		setThinkingLevel() {},
		getThinkingLevel(): ThinkingLevel { return "medium"; },
	};
	await __testing.runProfilesPanelAction(ctx, live, storePath, readValidProfilesStore(storePath), { type: "use-session", name: "team" }, {});
	assert.equal(readSessionProfileBinding(manager.getSessionId())?.name, "team", "u binds the profile to the session");
	// Every subagent launch asks for session profile authority first; the u
	// binding must survive that check, not be dropped for missing disk state.
	const { requireSessionProfileAuthority } = await import("../lib/session-profile-authority.ts");
	const authority = requireSessionProfileAuthority(manager);
	assert.equal(authority.available, true);
	assert.equal(
		readSessionProfileBinding(manager.getSessionId())?.name,
		"team",
		"the session binding was dropped by the first subagent launch",
	);
	assert.equal(authority.binding?.name, "team", "authority does not publish the bound profile");
});

test("a reload landing while a models screen step is in flight closes the loop without touching the stale ctx", async (t) => {
	const { fixture, storePath, writeStore } = profilesStoreFixture(t);
	writeStore({ team: { worker: { model: "openai/alpha" } } }, undefined);
	const storeBefore = readFileSync(storePath, "utf8");
	let stale = false;
	let staleReads = 0;
	let screens = 0;
	const notifications: string[] = [];
	const ui = {
		notify(message: string) { notifications.push(message); },
		// The runner invalidates the ctx while this step is still pending.
		custom: async () => {
			screens += 1;
			await Promise.resolve();
			stale = true;
			return { type: "create-live" };
		},
		input: async () => "snapshot",
	};
	const guard = <T>(value: T): T => {
		if (stale) {
			staleReads += 1;
			throw new Error("stale ctx");
		}
		return value;
	};
	const ctx = {
		get cwd() { return guard(fixture.root); },
		hasUI: true,
		get ui() { return guard(ui); },
		get sessionManager() { return guard(profileActionManager(fixture.root)); },
	} as unknown as ExtensionContext;
	const live = { setModel: async () => true, setThinkingLevel() {}, getThinkingLevel: (): ThinkingLevel => "medium" };
	await __testing.openProfilesPanelLoop(ctx, live, "team");
	assert.equal(screens, 1, "the screen is not reopened on a stale ctx");
	assert.equal(staleReads, 1, "only the liveness probe touches the stale ctx");
	assert.deepEqual(notifications, []);
	assert.equal(readFileSync(storePath, "utf8"), storeBefore, "no profile is created from a stale ctx");
});

test("Enter skipped by a session replacement while queued never touches the stale ctx", async (t) => {
	const { fixture, storePath, writeStore } = profilesStoreFixture(t);
	writeStore({ team: { worker: { model: "openai/alpha" } } }, undefined);
	const manager = profileActionManager(fixture.root);
	let stale = false;
	const notifications: string[] = [];
	const ui = { notify(message: string) { notifications.push(message); } };
	const ctx = {
		cwd: fixture.root,
		hasUI: true,
		get ui() { if (stale) throw new Error("stale ctx"); return ui; },
		get sessionManager() { if (stale) throw new Error("stale ctx"); return manager; },
	} as unknown as ExtensionContext;
	let release!: () => void;
	const holder = runCurrentSessionProfileSelection(manager, () => new Promise<void>((resolve) => { release = resolve; }));
	const live = { setModel: async () => true, setThinkingLevel() {}, getThinkingLevel: (): ThinkingLevel => "medium" };
	const enter = __testing.runProfilesPanelAction(ctx, live, storePath, readValidProfilesStore(storePath), { type: "use-session", name: "team" }, {});
	await new Promise((resolve) => setImmediate(resolve));
	const file = manager.getSessionFile();
	manager.getSessionFile = () => `${file}.replaced`;
	stale = true;
	release();
	await holder;
	await enter;
	assert.deepEqual(notifications, [], "no notice is sent through the stale ctx");
	assert.equal(readSessionProfileBinding(manager.getSessionId()), undefined);
});

/** Runs `/gentle:profiles <args>` through the registered command on a real persisted session. */
function profilesCommandHarness(t: test.TestContext, profiles: Record<string, unknown> = { team: { orchestrator: { model: "openai/beta", thinking: "high" }, worker: { model: "openai/alpha" } } }) {
	const { fixture, storePath, settingsPath, writeStore, writeSettings } = profilesStoreFixture(t);
	writeSettings();
	writeStore(profiles, undefined);
	resetSessionProfileBindingsForTesting();
	t.after(() => resetSessionProfileBindingsForTesting());
	const commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
	const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => Promise<void>>();
	const liveCalls: string[] = [];
	// Like Pi, `appendEntry` writes to the session the last start ran on.
	let started: SessionManager | undefined;
	createGentleAiExtension({ nativeReviewCli: null })({
		on(name: string, handler: (event: unknown, ctx: ExtensionContext) => Promise<void>) { handlers.set(name, handler); },
		appendEntry(type: string, data: unknown) { started!.appendCustomEntry(type, data); },
		registerTool() {},
		registerCommand(name, command) { commands.set(name, command); },
		setModel: async () => { liveCalls.push("model"); return true; },
		setThinkingLevel: () => { liveCalls.push("thinking"); },
		getThinkingLevel: () => "medium",
	} as unknown as ExtensionAPI);
	const notifications: Array<{ message: string; severity: string }> = [];
	const manager = profileActionManager(fixture.root);
	const ctx = {
		cwd: fixture.root,
		hasUI: true,
		ui: { notify(message: string, severity: string) { notifications.push({ message, severity }); } },
		sessionManager: manager,
		modelRegistry: { find: (provider: string, id: string) => ({ provider, id }) },
	} as unknown as ExtensionCommandContext;
	const family = () => manager.getBranch().filter((entry) => entry.type === "custom" && typeof entry.customType === "string" && entry.customType.startsWith("gentle-pi.session-profile/"));
	const before = { store: readFileSync(storePath, "utf8"), settings: readFileSync(settingsPath, "utf8") };
	const assertSharedUntouched = () => {
		assert.equal(readFileSync(storePath, "utf8"), before.store, "the profiles store is untouched");
		assert.equal(readFileSync(settingsPath, "utf8"), before.settings, "Pi settings are untouched");
		assert.equal(existsSync(fixture.globalPath), false, "no global models.json is written");
		assert.equal(existsSync(join(fixture.root, ".pi", "subagents.json")), false, "no materialized store is written");
	};
	return {
		manager, ctx, notifications, liveCalls, family, assertSharedUntouched, storePath,
		run: (args: string, runCtx: ExtensionCommandContext = ctx) => commands.get("gentle:profiles")!.handler(args, runCtx),
		start: (event: unknown, startCtx: ExtensionContext = ctx) => {
			started = startCtx.sessionManager as SessionManager;
			return handlers.get("session_start")!(event, startCtx);
		},
		last: () => notifications.at(-1) ?? { message: "", severity: "" },
	};
}

test("/gentle:profiles clear removes the session binding and records an explicit clear", async (t) => {
	const h = profilesCommandHarness(t);
	const live = { setModel: async () => true, setThinkingLevel() {}, getThinkingLevel: (): ThinkingLevel => "medium" };
	await __testing.runProfilesPanelAction(h.ctx, live, h.storePath, readValidProfilesStore(h.storePath), { type: "use-session", name: "team" }, {});
	assert.equal(readSessionProfileBinding(h.manager.getSessionId())?.name, "team");
	h.liveCalls.length = 0;
	await h.run("clear");
	assert.equal(readSessionProfileBinding(h.manager.getSessionId()), undefined);
	assert.equal(h.family().length, 2, "one clear record follows the bind record");
	assert.deepEqual((h.family().at(-1) as { data?: unknown }).data, { kind: "clear" });
	assert.equal(h.last().severity, "info");
	assert.match(h.last().message, /cleared session profile "team"/);
	assert.match(h.last().message, /persisted in this session/);
	assert.match(h.last().message, /New launches use the routing without a session profile/);
	assert.match(h.last().message, /live orchestrator is unchanged/);
	assert.deepEqual(h.liveCalls, [], "clear never touches the live model or thinking");
	h.assertSharedUntouched();
});

test("/gentle:profiles clear skipped by a session replacement while queued never touches the stale ctx", async (t) => {
	const h = profilesCommandHarness(t);
	let stale = false;
	const staleNotifications: string[] = [];
	const staleCtx = {
		cwd: h.ctx.cwd,
		hasUI: true,
		get ui() { if (stale) throw new Error("stale ctx"); return { notify(message: string) { staleNotifications.push(message); } }; },
		get sessionManager() { if (stale) throw new Error("stale ctx"); return h.manager; },
	} as unknown as ExtensionCommandContext;
	let release!: () => void;
	const holder = runCurrentSessionProfileSelection(h.manager, () => new Promise<void>((resolve) => { release = resolve; }));
	const clear = h.run("clear", staleCtx);
	await new Promise((resolve) => setImmediate(resolve));
	const file = h.manager.getSessionFile();
	h.manager.getSessionFile = () => `${file}.replaced`;
	stale = true;
	release();
	await holder;
	await clear;
	assert.deepEqual(staleNotifications, [], "no notice is sent through the stale ctx");
	assert.equal(h.family().length, 0, "nothing is written");
});

test("/gentle:profiles clear with extra arguments shows the usage warning and writes nothing", async (t) => {
	const h = profilesCommandHarness(t);
	const live = { setModel: async () => true, setThinkingLevel() {}, getThinkingLevel: (): ThinkingLevel => "medium" };
	await __testing.runProfilesPanelAction(h.ctx, live, h.storePath, readValidProfilesStore(h.storePath), { type: "use-session", name: "team" }, {});
	const recordsBefore = h.family().length;
	await h.run("clear extra");
	assert.equal(h.last().severity, "warning");
	assert.match(h.last().message, /^Usage: \/gentle:profiles \[.*clear\]/);
	assert.equal(h.family().length, recordsBefore, "no clear record is appended");
	assert.equal(readSessionProfileBinding(h.manager.getSessionId())?.name, "team");
	await h.run("  clear  ");
	assert.equal(readSessionProfileBinding(h.manager.getSessionId()), undefined, "surrounding whitespace still clears");
});

test("/gentle:profiles clear on a never-bound session writes nothing and says so", async (t) => {
	const h = profilesCommandHarness(t);
	await h.run("clear");
	assert.equal(h.family().length, 0);
	assert.equal(readSessionProfileBinding(h.manager.getSessionId()), undefined);
	assert.equal(h.last().severity, "info");
	assert.match(h.last().message, /no session profile was ever selected in this session; nothing to clear/);
	h.assertSharedUntouched();
});

for (const kind of ["in-memory", "unsaved"] as const)
	test(`/gentle:profiles clear on a never-bound ${kind} session writes nothing and keeps launches available`, async (t) => {
		const h = profilesCommandHarness(t);
		const manager = kind === "in-memory" ? SessionManager.inMemory(h.ctx.cwd) : SessionManager.create(h.ctx.cwd, join(h.ctx.cwd, "unsaved-sessions"));
		if (kind === "in-memory") manager.appendMessage({ role: "user", content: "unsaved conversation", timestamp: 1 });
		createSessionProfileIntegration().start(manager, (type, data) => { manager.appendCustomEntry(type, data); }, { reason: "startup" });
		(h.ctx as unknown as { sessionManager: unknown }).sessionManager = manager;
		await h.run("clear");
		assert.equal(manager.getBranch().filter((entry) => entry.type === "custom").length, 0, "no clear record is written");
		assert.equal(h.last().severity, "info");
		assert.match(h.last().message, /no session profile was ever selected in this session; nothing to clear/);
		const authority = readSessionProfileAuthority(manager);
		assert.equal(authority.available, true, "subagent launches stay available");
		assert.equal(authority.available && authority.binding, undefined);
	});

test("/gentle:profiles clear on an already-cleared session writes nothing and says so", async (t) => {
	const h = profilesCommandHarness(t);
	const live = { setModel: async () => true, setThinkingLevel() {}, getThinkingLevel: (): ThinkingLevel => "medium" };
	await __testing.runProfilesPanelAction(h.ctx, live, h.storePath, readValidProfilesStore(h.storePath), { type: "use-session", name: "team" }, {});
	await h.run("clear");
	await h.run("clear");
	assert.equal(h.family().length, 2, "the second clear appends nothing");
	assert.equal(h.last().severity, "info");
	assert.match(h.last().message, /session profile is already cleared; nothing to clear/);
});

// gentle-shell#2742, section 3: the newest record carries the startup state.
const TEAM_DEFINITION = { orchestrator: { model: "openai/beta", thinking: "high" as const }, worker: { model: "openai/alpha" } };
const withFast = { team: TEAM_DEFINITION, fast: { worker: { model: "openai/gamma" } } };
const useInSession = (h: ReturnType<typeof profilesCommandHarness>, name: string) =>
	__testing.runProfilesPanelAction(h.ctx, { setModel: async () => true, setThinkingLevel() {}, getThinkingLevel: (): ThinkingLevel => "medium" }, h.storePath, readValidProfilesStore(h.storePath), { type: "use-session", name }, {});
const newest = (h: ReturnType<typeof profilesCommandHarness>) => (h.family().at(-1) as { data?: unknown }).data;

test("Use in this session carries a recorded startup profile and clear goes back to it", async (t) => {
	const h = profilesCommandHarness(t, withFast);
	const startup = createSessionProfileStartupBind("local", "team", TEAM_DEFINITION);
	h.manager.appendCustomEntry(SESSION_PROFILE_CUSTOM_TYPE, startup);
	await useInSession(h, "fast");
	assert.deepEqual(newest(h), createSessionProfileBind("fast", withFast.fast, { origin: "local", name: "team", modelProfiles: TEAM_DEFINITION }));
	await h.run("clear");
	assert.equal(h.family().length, 3);
	assert.deepEqual(newest(h), startup, "the startup bind is written again, orchestrator included");
	assert.equal(readSessionProfileBinding(h.manager.getSessionId())?.origin, "local");
	assert.equal(h.last().severity, "info");
	assert.equal(h.last().message, 'el Gentleman cleared session profile "fast" (persisted in this session). New launches go back to the profile this session started with, "team (local)", and use it. The live orchestrator is unchanged.');
	await h.run("clear");
	assert.equal(h.family().length, 3, "a startup record is already there: nothing is written");
	assert.equal(h.last().message, 'el Gentleman: this session is already on the profile it started with, "team (local)"; nothing to clear.');
	h.assertSharedUntouched();
});

test("clear goes back to no profile when the newest record says the session started without one", async (t) => {
	const h = profilesCommandHarness(t, withFast);
	h.manager.appendCustomEntry(SESSION_PROFILE_CUSTOM_TYPE, createSessionProfileClear("none"));
	await h.run("clear");
	assert.equal(h.family().length, 1, "a startup-none record is already there: nothing is written");
	assert.equal(h.last().message, "el Gentleman: this session is already on no profile, as it started; nothing to clear.");
	await useInSession(h, "fast");
	assert.deepEqual(newest(h), createSessionProfileBind("fast", withFast.fast, "none"));
	await h.run("clear");
	assert.deepEqual(newest(h), { kind: "clear", startup: "none" });
	assert.equal(readSessionProfileBinding(h.manager.getSessionId()), undefined);
	assert.equal(h.last().message, 'el Gentleman cleared session profile "fast" (persisted in this session). New launches go back to no profile, as this session started. The live orchestrator is unchanged.');
});

test("clear in follow mode writes a legacy clear even when the newest record carries the startup state", async (t) => {
	const h = profilesCommandHarness(t, withFast);
	h.manager.appendCustomEntry(SESSION_PROFILE_CUSTOM_TYPE, createSessionProfileBind("fast", withFast.fast, "none"));
	process.env.GENTLE_PI_PROFILE_FOLLOW = "1";
	t.after(() => { delete process.env.GENTLE_PI_PROFILE_FOLLOW; });
	await h.run("clear");
	assert.deepEqual(newest(h), { kind: "clear" });
	assert.match(h.last().message, /New launches use the routing without a session profile/);
});

// gentle-shell#2742, section 6: follow mode has no startup state, so a startup
// record on the newest entry is cleared like any bind, back to the current defaults.
// The separator after the cleared subject is matched with `.`.
for (const [record, subject] of [
	["startup bind", 'session profile "team"'],
	["clear with startup none", "the recorded startup state"],
] as const)
	test(`clear in follow mode appends a legacy clear when the newest record is a ${record}`, async (t) => {
		const h = profilesCommandHarness(t, withFast);
		h.manager.appendCustomEntry(SESSION_PROFILE_CUSTOM_TYPE, record === "startup bind" ? createSessionProfileStartupBind("local", "team", TEAM_DEFINITION) : createSessionProfileClear("none"));
		process.env.GENTLE_PI_PROFILE_FOLLOW = "1";
		t.after(() => { delete process.env.GENTLE_PI_PROFILE_FOLLOW; });
		await h.run("clear");
		assert.equal(h.family().length, 2, "one legacy clear follows the startup record");
		assert.deepEqual(newest(h), { kind: "clear" });
		assert.equal(h.last().severity, "info");
		assert.match(h.last().message, new RegExp(`^el Gentleman cleared ${subject} . persisted in this session\\. New launches use the routing without a session profile \\(pins, repository declaration, global\\)\\. The live orchestrator is unchanged\\.$`));
		h.assertSharedUntouched();
	});

// gentle-shell#2742, section 3: a resume is not the session's own start, even
// with no conversation on its branch, so the defaults current at resume time are
// not its startup state and a legacy user bind still clears to a legacy clear.
test("clear after a resume with no conversation writes a legacy clear, not the resume-time defaults", async (t) => {
	const h = profilesCommandHarness(t, withFast);
	resetFrozenInheritedProfilesForTesting();
	t.after(() => resetFrozenInheritedProfilesForTesting());
	writeFileSync(h.storePath, `${JSON.stringify({ kind: PROFILES_KIND, version: PROFILES_VERSION, profiles: withFast, active: "team" }, null, 2)}\n`);
	const sessions = join(h.ctx.cwd, "resumed-sessions");
	const source = SessionManager.create(h.ctx.cwd, sessions);
	source.appendCustomEntry(SESSION_PROFILE_CUSTOM_TYPE, createSessionProfileBind("fast", withFast.fast));
	source.appendMessage({ role: "user", content: "flush the resumed fixture", timestamp: 1 });
	const file = source.getSessionFile()!;
	writeFileSync(file, `${readFileSync(file, "utf8").trim().split("\n").filter((line) => JSON.parse(line).type !== "message").join("\n")}\n`);
	const manager = SessionManager.open(file, sessions);
	assert.equal(manager.getBranch().some((entry) => entry.type === "message"), false, "the resumed branch has no conversation");
	const ctx = { ...h.ctx, sessionManager: manager } as unknown as ExtensionCommandContext;
	await h.start({ type: "session_start", reason: "resume" }, ctx);
	const family = () => manager.getBranch().filter((entry) => entry.type === "custom" && entry.customType === SESSION_PROFILE_CUSTOM_TYPE);
	assert.equal(family().length, 1, "the resume writes no record");
	await h.run("clear", ctx);
	assert.equal(family().length, 2, "one record follows the legacy bind");
	assert.deepEqual((family().at(-1) as { data?: unknown }).data, { kind: "clear" }, "an unknown startup state writes a legacy clear");
	assert.equal(readSessionProfileBinding(manager.getSessionId()), undefined);
	assert.equal(h.last().severity, "info");
	assert.match(h.last().message, /^el Gentleman cleared session profile "fast" . persisted in this session\. New launches use the routing without a session profile \(pins, repository declaration, global\)\. The live orchestrator is unchanged\.$/);
});

// gentle-shell#2742, section 8: the startup record carries the orchestrator for
// the reviewers, but an inherited profile still does not switch the live one.
test("a resume on a startup record with an orchestrator leaves the live orchestrator alone; Use in this session switches it", async (t) => {
	const h = profilesCommandHarness(t, withFast);
	resetFrozenInheritedProfilesForTesting();
	t.after(() => resetFrozenInheritedProfilesForTesting());
	const sessions = join(h.ctx.cwd, "resumed-startup-sessions");
	const source = SessionManager.create(h.ctx.cwd, sessions);
	source.appendCustomEntry(SESSION_PROFILE_CUSTOM_TYPE, createSessionProfileStartupBind("local", "team", TEAM_DEFINITION));
	source.appendMessage({ role: "user", content: "flush the resumed fixture", timestamp: 1 });
	const manager = SessionManager.open(source.getSessionFile()!, sessions);
	const ctx = { ...h.ctx, sessionManager: manager } as unknown as ExtensionCommandContext;
	await h.start({ type: "session_start", reason: "resume" }, ctx);
	assert.deepEqual(readSessionProfileBinding(manager.getSessionId())?.modelProfiles.orchestrator, TEAM_DEFINITION.orchestrator, "the resumed record carries the orchestrator");
	assert.deepEqual(h.liveCalls, [], "the inherited profile does not switch the live orchestrator");
	const live = { setModel: async () => { h.liveCalls.push("model"); return true; }, setThinkingLevel() { h.liveCalls.push("thinking"); }, getThinkingLevel: (): ThinkingLevel => "medium" };
	await __testing.runProfilesPanelAction(ctx, live, h.storePath, readValidProfilesStore(h.storePath), { type: "use-session", name: "team" }, {});
	assert.ok(h.liveCalls.includes("model"), "Use in this session does switch it");
});

for (const thinking of [undefined, "high"] as const) {
	test(`profiles clear restores only the live startup reviewer chain after disk edits (thinking: ${thinking ?? "omitted"})`, async (t) => {
		const { emptyFallbacksFile, fallbacksFilePath, writeFallbacksFile } = await import("../lib/model-fallback-store.ts");
		const role = "review-risk";
		const profiles = { team: { [role]: { model: "openai/alpha" } }, fast: { [role]: { model: "openai/gamma" } } };
		const h = profilesCommandHarness(t, profiles);
		resetFrozenInheritedProfilesForTesting();
		t.after(() => resetFrozenInheritedProfilesForTesting());
		const save = (primary: string, backup: string) => {
			writeFileSync(h.storePath, JSON.stringify({ kind: PROFILES_KIND, version: PROFILES_VERSION, active: "team",
				profiles: { ...profiles, team: { [role]: { model: primary, thinking } } } }));
			writeFallbacksFile(fallbacksFilePath(dirname(h.storePath)), { ...emptyFallbacksFile(), profiles: {
				team: { [role]: [{ model: backup }] }, fast: { [role]: [{ model: "backup/fast" }] },
			} });
		};
		save("openai/alpha", "backup/original");
		const manager = SessionManager.create(h.ctx.cwd, join(h.ctx.cwd, "review-start-sessions"));
		const ctx = { ...h.ctx, sessionManager: manager } as unknown as ExtensionCommandContext;
		const check = (primary: string, backup?: string) => {
			const routing = __testing.readReviewerRouting(ctx.cwd, manager.getSessionId());
			assert.equal(routing.config[role]?.model, primary);
			assert.deepEqual(routing.fallbacks?.[role], backup ? [{ model: backup }] : undefined);
		};
		await h.start({ type: "session_start", reason: "startup" }, ctx);
		manager.appendMessage({ role: "user", content: "flush startup", timestamp: 1 });
		check("openai/alpha", "backup/original");
		await useInSession({ ...h, ctx }, "fast");
		check("openai/gamma", "backup/fast");
		save("openai/beta", "backup/replacement");
		await h.run("clear", ctx);
		check("openai/alpha", "backup/original");

		// Reattaching the same session restores routing, not in-memory privileges.
		await h.start({ type: "session_start", reason: "resume" }, ctx);
		await useInSession({ ...h, ctx }, "fast");
		await h.run("clear", ctx);
		check("openai/alpha");
	});
}

test("clear after a session's own start goes back to the defaults it started with", async (t) => {
	const h = profilesCommandHarness(t, withFast);
	resetFrozenInheritedProfilesForTesting();
	t.after(() => resetFrozenInheritedProfilesForTesting());
	writeFileSync(h.storePath, `${JSON.stringify({ kind: PROFILES_KIND, version: PROFILES_VERSION, profiles: withFast, active: "team" }, null, 2)}\n`);
	const manager = SessionManager.create(h.ctx.cwd, join(h.ctx.cwd, "own-start-sessions"));
	const ctx = { ...h.ctx, sessionManager: manager } as unknown as ExtensionCommandContext;
	await h.start({ type: "session_start", reason: "startup" }, ctx);
	manager.appendMessage({ role: "user", content: "flush the own-start fixture", timestamp: 1 });
	await __testing.runProfilesPanelAction(ctx, { setModel: async () => true, setThinkingLevel() {}, getThinkingLevel: (): ThinkingLevel => "medium" }, h.storePath, readValidProfilesStore(h.storePath), { type: "use-session", name: "fast" }, {});
	await h.run("clear", ctx);
	const family = manager.getBranch().filter((entry) => entry.type === "custom" && entry.customType === SESSION_PROFILE_CUSTOM_TYPE);
	assert.equal(family.length, 3, "the own-start record, the Use bind, then the clear");
	assert.deepEqual((family[0] as { data?: unknown }).data, createSessionProfileStartupBind("global", "team", TEAM_DEFINITION), "the own start records the profile it began with");
	assert.deepEqual((family.at(-1) as { data?: unknown }).data, createSessionProfileStartupBind("global", "team", TEAM_DEFINITION));
	assert.match(h.last().message, /New launches go back to the profile this session started with, "team/);
});

// Pi records a new session's model and thinking level before any extension sees
// session_start, and records them again when it opens an existing session with no
// conversation, so an own start is a session holding at most that one pair.
test("Pi records the model and thinking level of a new session before session_start", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "own-start-sdk-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const agentDir = join(root, "agent");
	mkdirSync(agentDir);
	const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
	const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "offline-auth.json"), modelsPath: null, refreshOnCreate: false });
	modelRuntime.registerProvider("offline-own-start", {
		api: "offline-own-start-test", apiKey: "offline-dummy", baseUrl: "http://offline.invalid",
		models: [{ id: "fixture", name: "Own start fixture", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }],
		streamSimple() { throw new Error("no request is expected"); },
	});
	const seen: { reason: string; types: string[] }[] = [];
	const loader = new DefaultResourceLoader({
		cwd: root, agentDir, settingsManager,
		noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
		extensionFactories: [(pi) => { pi.on("session_start", (event, ctx) => { seen.push({ reason: event.reason, types: ctx.sessionManager.getEntries().map((entry) => entry.type) }); }); }],
	});
	await loader.reload();
	const { session } = await createAgentSession({ cwd: root, agentDir, modelRuntime, model: modelRuntime.getModel("offline-own-start", "fixture")!, resourceLoader: loader, settingsManager, sessionManager: SessionManager.inMemory(root), tools: [] });
	try {
		await session.bindExtensions({});
	} finally {
		session.dispose();
	}
	assert.deepEqual(seen, [{ reason: "startup", types: ["model_change", "thinking_level_change"] }]);
});

/** Use in this session, then clear; returns the record the clear appended. */
async function useInSessionThenClear(h: ReturnType<typeof profilesCommandHarness>, ctx: ExtensionCommandContext, manager: SessionManager): Promise<unknown> {
	await __testing.runProfilesPanelAction(ctx, { setModel: async () => true, setThinkingLevel() {}, getThinkingLevel: (): ThinkingLevel => "medium" }, h.storePath, readValidProfilesStore(h.storePath), { type: "use-session", name: "fast" }, {});
	await h.run("clear", ctx);
	const family = manager.getBranch().filter((entry) => entry.type === "custom" && entry.customType === SESSION_PROFILE_CUSTOM_TYPE);
	return (family.at(-1) as { data?: unknown }).data;
}

/** A saved session holding a legacy explicit bind and no conversation, reopened. */
function reopenedLegacyBindSession(h: ReturnType<typeof profilesCommandHarness>, dir: string): SessionManager {
	const sessions = join(h.ctx.cwd, dir);
	const source = SessionManager.create(h.ctx.cwd, sessions);
	source.appendCustomEntry(SESSION_PROFILE_CUSTOM_TYPE, createSessionProfileBind("fast", withFast.fast));
	source.appendMessage({ role: "user", content: "flush the reopened fixture", timestamp: 1 });
	const file = source.getSessionFile()!;
	writeFileSync(file, `${readFileSync(file, "utf8").trim().split("\n").filter((line) => JSON.parse(line).type !== "message").join("\n")}\n`);
	const manager = SessionManager.open(file, sessions);
	assert.equal(manager.getEntries().some((entry) => entry.type === "message"), false, "the reopened session has no conversation");
	return manager;
}

// gentle-shell#2742, section 3: a reload restarts this process's extensions, not
// the session, so it never makes the defaults current at resume its startup state.
test("clear after a resume and a reload writes a legacy clear, not the resume-time defaults", async (t) => {
	const h = profilesCommandHarness(t, withFast);
	resetFrozenInheritedProfilesForTesting();
	t.after(() => resetFrozenInheritedProfilesForTesting());
	writeFileSync(h.storePath, `${JSON.stringify({ kind: PROFILES_KIND, version: PROFILES_VERSION, profiles: withFast, active: "team" }, null, 2)}\n`);
	const manager = reopenedLegacyBindSession(h, "reload-sessions");
	const ctx = { ...h.ctx, sessionManager: manager } as unknown as ExtensionCommandContext;
	await h.start({ type: "session_start", reason: "resume" }, ctx);
	await h.start({ type: "session_start", reason: "reload" }, ctx);
	assert.deepEqual(await useInSessionThenClear(h, ctx, manager), { kind: "clear" }, "an unknown startup state writes a legacy clear");
});

// The CLI reports "startup" when it opens an existing session file, and Pi then
// records the model and thinking level again, so a profile record or an earlier
// such pair means the session started before this process.
for (const [subject, prepare] of [
	["a legacy explicit bind", (manager: SessionManager) => { manager.appendModelChange("openai", "alpha"); manager.appendThinkingLevelChange("medium"); }],
	["an earlier start", (manager: SessionManager) => { for (const _ of [1, 2]) { manager.appendModelChange("openai", "alpha"); manager.appendThinkingLevelChange("medium"); } }],
] as const) {
	test(`clear after a startup on a saved session with ${subject} and no conversation writes a legacy clear`, async (t) => {
		const h = profilesCommandHarness(t, withFast);
		resetFrozenInheritedProfilesForTesting();
		t.after(() => resetFrozenInheritedProfilesForTesting());
		writeFileSync(h.storePath, `${JSON.stringify({ kind: PROFILES_KIND, version: PROFILES_VERSION, profiles: withFast, active: "team" }, null, 2)}\n`);
		const manager = subject === "a legacy explicit bind" ? reopenedLegacyBindSession(h, "reopened-sessions") : SessionManager.create(h.ctx.cwd, join(h.ctx.cwd, "reopened-sessions"));
		prepare(manager);
		const ctx = { ...h.ctx, sessionManager: manager } as unknown as ExtensionCommandContext;
		await h.start({ type: "session_start", reason: "startup" }, ctx);
		assert.deepEqual(await useInSessionThenClear(h, ctx, manager), { kind: "clear" }, "an unknown startup state writes a legacy clear");
	});
}

for (const reason of ["startup", "new"] as const) {
	test(`clear after a new session's ${reason} start, as Pi records it, goes back to the defaults it started with`, async (t) => {
		const h = profilesCommandHarness(t, withFast);
		resetFrozenInheritedProfilesForTesting();
		t.after(() => resetFrozenInheritedProfilesForTesting());
		writeFileSync(h.storePath, `${JSON.stringify({ kind: PROFILES_KIND, version: PROFILES_VERSION, profiles: withFast, active: "team" }, null, 2)}\n`);
		const manager = SessionManager.create(h.ctx.cwd, join(h.ctx.cwd, "new-sessions"));
		manager.appendModelChange("openai", "alpha");
		manager.appendThinkingLevelChange("medium");
		const ctx = { ...h.ctx, sessionManager: manager } as unknown as ExtensionCommandContext;
		await h.start(reason === "new" ? { type: "session_start", reason, previousSessionFile: join(h.ctx.cwd, "previous.jsonl") } : { type: "session_start", reason }, ctx);
		manager.appendMessage({ role: "user", content: "flush the new-session fixture", timestamp: 1 });
		assert.deepEqual(await useInSessionThenClear(h, ctx, manager), createSessionProfileStartupBind("global", "team", TEAM_DEFINITION));
		assert.match(h.last().message, /New launches go back to the profile this session started with, "team/);
	});
}

// gentle-shell#2742, section 3: a session still on the startup state its own
// start froze is already where a clear would go, even with no profile record.
for (const [subject, active, notice] of [
	["a startup profile", "team", 'el Gentleman: this session is already on the profile it started with, "team"; nothing to clear.'],
	["no startup profile", undefined, "el Gentleman: this session is already on no profile, as it started; nothing to clear."],
] as const) {
	test(`clear right after a session's own start with ${subject} says it is already there and writes nothing`, async (t) => {
		const h = profilesCommandHarness(t, withFast);
		resetFrozenInheritedProfilesForTesting();
		t.after(() => resetFrozenInheritedProfilesForTesting());
		writeFileSync(h.storePath, `${JSON.stringify({ kind: PROFILES_KIND, version: PROFILES_VERSION, profiles: withFast, ...(active ? { active } : {}) }, null, 2)}\n`);
		const manager = SessionManager.create(h.ctx.cwd, join(h.ctx.cwd, "own-start-noop-sessions"));
		const ctx = { ...h.ctx, sessionManager: manager } as unknown as ExtensionCommandContext;
		await h.start({ type: "session_start", reason: "startup" }, ctx);
		const entries = manager.getEntries().length;
		await h.run("clear", ctx);
		assert.equal(manager.getEntries().length, entries, "the transcript gains no entry");
		assert.equal(h.last().severity, "info");
		assert.equal(h.last().message, notice);
	});
}

test("clear on a never-bound session whose startup state is unknown keeps the never-selected notice", async (t) => {
	const h = profilesCommandHarness(t, withFast);
	resetFrozenInheritedProfilesForTesting();
	t.after(() => resetFrozenInheritedProfilesForTesting());
	writeFileSync(h.storePath, `${JSON.stringify({ kind: PROFILES_KIND, version: PROFILES_VERSION, profiles: withFast, active: "team" }, null, 2)}\n`);
	const manager = SessionManager.create(h.ctx.cwd, join(h.ctx.cwd, "resumed-noop-sessions"));
	const ctx = { ...h.ctx, sessionManager: manager } as unknown as ExtensionCommandContext;
	await h.start({ type: "session_start", reason: "resume" }, ctx);
	const entries = manager.getEntries().length;
	await h.run("clear", ctx);
	assert.equal(manager.getEntries().length, entries, "the transcript gains no entry");
	assert.equal(h.last().severity, "info");
	assert.equal(h.last().message, "el Gentleman: no session profile was ever selected in this session; nothing to clear.");
});

test("/gentle:profiles clear without a parent session id fails loud and writes nothing", async (t) => {
	const h = profilesCommandHarness(t);
	(h.ctx as unknown as { sessionManager: unknown }).sessionManager = { getSessionId: () => "" };
	await h.run("clear");
	assert.equal(h.family().length, 0);
	assert.equal(h.last().severity, "warning");
	assert.match(h.last().message, /cannot clear the session profile: no parent session id is available here/);
	h.assertSharedUntouched();
});

for (const [customType, kind] of [["gentle-pi.session-profile/v1", "invalid"], ["gentle-pi.session-profile/v99", "from a newer version"]] as const)
	test(`an unreadable session profile record (${customType}) warns with its location and clear recovers`, async (t) => {
		const h = profilesCommandHarness(t);
		h.manager.appendCustomEntry(customType, { invalid: true });
		const entryIndex = h.manager.getBranch().length - 1;
		__testing.notifySessionProfileProblem(h.ctx);
		assert.equal(h.last().severity, "warning");
		assert.ok(h.last().message.includes(h.manager.getSessionFile()!), "names the session file");
		assert.match(h.last().message, new RegExp(`entry ${entryIndex}\\b`));
		assert.match(h.last().message, new RegExp(`is ${kind}`));
		assert.match(h.last().message, /Subagent launches are blocked/);
		assert.match(h.last().message, /Select a profile with Enter or run \/gentle:profiles clear/);
		await h.run("clear");
		assert.equal(h.last().severity, "info");
		assert.match(h.last().message, /cleared the unreadable session profile record/);
		assert.deepEqual((h.family().at(-1) as { data?: unknown }).data, { kind: "clear" }, "an unknown startup state writes a legacy clear");
		const count = h.notifications.length;
		__testing.notifySessionProfileProblem(h.ctx);
		assert.equal(h.notifications.length, count, "a recovered session raises no warning");
	});

test("a readable or absent session profile raises no warning", async (t) => {
	const h = profilesCommandHarness(t);
	__testing.notifySessionProfileProblem(h.ctx);
	assert.equal(h.notifications.length, 0);
});

test("a keeps the legacy global apply semantics", async (t) => {
	const { fixture, storePath, writeStore } = profilesStoreFixture(t);
	writeStore({ team: { worker: { model: "openai/alpha" } }, old: {} }, "old");
	const ctx = {
		cwd: fixture.root,
		hasUI: true,
		ui: { notify() {}, confirm: async () => true },
		sessionManager: { getSessionId: () => "session-panel" },
	} as unknown as ExtensionContext;
	const live = { setModel: async () => true, setThinkingLevel() {}, getThinkingLevel(): ThinkingLevel { return "medium"; } };
	const file = readValidProfilesStore(storePath);
	await __testing.runProfilesPanelAction(ctx, live, storePath, file, { type: "apply-global", name: "team", config: file.profiles["team"] }, {});
	assert.equal(JSON.parse(readFileSync(storePath, "utf8")).active, "team", "the global store claims the profile");
	assert.ok(existsSync(fixture.globalPath), "the global routing is materialized");
});

function desktopApplyHarness(t: test.TestContext) {
	const store = profilesStoreFixture(t);
	const ctx = {
		cwd: store.fixture.root,
		hasUI: true,
		ui: { notify() { throw new Error("the screen UI is never used by a Desktop apply"); }, confirm: async () => { throw new Error("the screen UI is never used by a Desktop apply"); } },
		sessionManager: { getSessionId: () => "session-desktop" },
	} as unknown as ExtensionContext;
	const live = { setModel: async () => true, setThinkingLevel() {}, getThinkingLevel(): ThinkingLevel { return "medium"; } };
	return { ...store, ctx, live };
}

test("Desktop apply_profile default asks the screen's own confirmation and writes nothing without its token", async (t) => {
	const h = desktopApplyHarness(t);
	h.writeStore({ team: { worker: { model: "openai/alpha" } }, old: {} }, "old");
	// A readable, empty global routing makes the screen list the concrete diff.
	writeFileSync(h.fixture.globalPath, "{}\n");
	const storeBefore = readFileSync(h.storePath, "utf8");
	const asked = await __testing.applyDesktopProfile(h.ctx, h.live, { profile: "team", mode: "default" });
	assert.equal(asked.status, "confirmation_required");
	assert.ok(asked.status === "confirmation_required");
	assert.equal(asked.title, 'Apply profile "team"?');
	assert.match(asked.message, /worker: openai\/alpha \(added\)/);
	assert.match(asked.confirmation, /^[0-9a-f]{64}$/);
	assert.equal(readFileSync(h.storePath, "utf8"), storeBefore, "asking writes nothing");
	assert.equal(readFileSync(h.fixture.globalPath, "utf8"), "{}\n", "asking writes no routing");

	const wrong = await __testing.applyDesktopProfile(h.ctx, h.live, { profile: "team", mode: "default", confirmation: "0".repeat(64) });
	assert.deepEqual(wrong, asked, "a wrong token asks again with the same text");
	assert.equal(readFileSync(h.storePath, "utf8"), storeBefore);
	assert.equal(readFileSync(h.fixture.globalPath, "utf8"), "{}\n");

	const applied = await __testing.applyDesktopProfile(h.ctx, h.live, { profile: "team", mode: "default", confirmation: asked.confirmation });
	assert.equal(applied.status, "applied");
	assert.ok(applied.status === "applied");
	assert.match(applied.notes.at(-1)?.text ?? "", /applied profile "team"/);
	assert.equal(applied.notes.at(-1)?.level, "info");
	assert.equal(JSON.parse(readFileSync(h.storePath, "utf8")).active, "team", "the store claims the profile");
	assert.match(readFileSync(h.fixture.globalPath, "utf8"), /openai\/alpha/, "the global routing is materialized");
});

test("Desktop apply_profile refuses a token for a diff that changed since it was shown", async (t) => {
	const h = desktopApplyHarness(t);
	h.writeStore({ team: { worker: { model: "openai/alpha" } }, old: {} }, "old");
	const asked = await __testing.applyDesktopProfile(h.ctx, h.live, { profile: "team", mode: "default" });
	assert.ok(asked.status === "confirmation_required");
	h.writeStore({ team: { worker: { model: "openai/beta" } }, old: {} }, "old");
	const storeBefore = readFileSync(h.storePath, "utf8");
	const stale = await __testing.applyDesktopProfile(h.ctx, h.live, { profile: "team", mode: "default", confirmation: asked.confirmation });
	assert.ok(stale.status === "confirmation_required", "the changed diff is shown again");
	// Without a readable routing the screen's text does not list routes, so the
	// token must also bind the profile itself for an edit to ask again.
	assert.notEqual(stale.confirmation, asked.confirmation);
	assert.equal(readFileSync(h.storePath, "utf8"), storeBefore, "a stale token writes nothing");
	assert.equal(existsSync(h.fixture.globalPath), false);
});

test("Desktop apply_profile names an unknown profile and writes nothing", async (t) => {
	const h = desktopApplyHarness(t);
	h.writeStore({ team: { worker: { model: "openai/alpha" } } }, undefined);
	const storeBefore = readFileSync(h.storePath, "utf8");
	assert.deepEqual(await __testing.applyDesktopProfile(h.ctx, h.live, { profile: "missing", mode: "default" }), { status: "unknown_profile" });
	assert.deepEqual(await __testing.applyDesktopProfile(h.ctx, h.live, { profile: "missing", mode: "session" }), { status: "unknown_profile" });
	assert.equal(readFileSync(h.storePath, "utf8"), storeBefore);
	assert.equal(existsSync(h.fixture.globalPath), false);
});

test("Desktop apply_profile session binds through the screen's path and writes nothing shared", async (t) => {
	const h = desktopApplyHarness(t);
	h.writeStore({ team: { worker: { model: "openai/alpha" } }, old: {} }, "old");
	const storeBefore = readFileSync(h.storePath, "utf8");
	const manager = profileActionManager(h.fixture.root);
	const ctx = { cwd: h.fixture.root, hasUI: true, ui: {}, sessionManager: manager } as unknown as ExtensionContext;
	const bound = await __testing.applyDesktopProfile(ctx, h.live, { profile: "team", mode: "session" });
	assert.equal(bound.status, "applied");
	assert.equal(readSessionProfileBinding(manager.getSessionId())?.name, "team");
	assert.equal(readFileSync(h.storePath, "utf8"), storeBefore, "the store is untouched");
	assert.equal(existsSync(h.fixture.globalPath), false, "no global routing is written");
});

test("the screen's Make default waits for a running Desktop apply instead of racing it", async (t) => {
	const { fixture, storePath, writeStore } = profilesStoreFixture(t);
	writeStore({ team: { worker: { model: "openai/alpha" } }, old: {} }, "old");
	const storeBefore = readFileSync(storePath, "utf8");
	assert.equal(beginDesktopProfileApply(), true);
	t.after(() => endDesktopProfileApply());
	let asked = false;
	fixture.onConfirm(async () => { asked = true; return true; });
	applyOnce(fixture, "team");
	await fixture.run("gentle:profiles");
	assert.equal(asked, false, "nothing is asked while another apply runs");
	assert.equal(readFileSync(storePath, "utf8"), storeBefore, "the store is untouched");
	assert.equal(existsSync(fixture.globalPath), false, "no routing is written");
	assert.equal(beginDesktopProfileApply(), false, "the screen never releases a gate it did not take");
});

test("Desktop apply_profile runs one apply at a time", async (t) => {
	const h = desktopApplyHarness(t);
	h.writeStore({ team: { worker: { model: "openai/alpha" } }, old: {} }, "old");
	const first = __testing.applyDesktopProfile(h.ctx, h.live, { profile: "team", mode: "default" });
	const second = __testing.applyDesktopProfile(h.ctx, h.live, { profile: "team", mode: "default" });
	assert.deepEqual(await second, { status: "busy" });
	assert.equal((await first).status, "confirmation_required");
	assert.equal((await __testing.applyDesktopProfile(h.ctx, h.live, { profile: "team", mode: "default" })).status, "confirmation_required", "the gate reopens");
});

test("Enter with a winning pin binds the session and never touches the pin layers", async (t) => {
	const { fixture, storePath, writeStore, writePin, localPinPath } = profilesStoreFixture(t);
	writeStore({ team: { worker: { model: "openai/alpha" } }, old: {} }, undefined);
	writePin(localPinPath, "old");
	const pinBefore = readFileSync(localPinPath, "utf8");
	const storeBefore = readFileSync(storePath, "utf8");
	const manager = profileActionManager(fixture.root);
	const ctx = {
		cwd: fixture.root,
		hasUI: true,
		ui: { notify() {} },
		sessionManager: manager,
	} as unknown as ExtensionContext;
	const live = { setModel: async () => true, setThinkingLevel() {}, getThinkingLevel(): ThinkingLevel { return "medium"; } };
	const file = readValidProfilesStore(storePath);
	await __testing.runProfilesPanelAction(ctx, live, storePath, file, { type: "use-session", name: "team" }, {});
	assert.equal(readSessionProfileBinding(manager.getSessionId())?.name, "team");
	assert.equal(readFileSync(localPinPath, "utf8"), pinBefore, "the clone pin is untouched");
	assert.equal(readFileSync(storePath, "utf8"), storeBefore, "the store is untouched");
	assert.equal(existsSync(fixture.globalPath), false);
});

test("a session-bound profile carries ◉ and says it is used in this session", async (t) => {
	const { fixture, writeStore } = profilesStoreFixture(t);
	writeStore({ team: { worker: { model: "openai/beta" } }, other: {} }, "team");
	bindSessionProfile(fixture.sessionId, "team", { worker: { model: "openai/gamma" } });
	let rendered = "";
	fixture.onInput((panel) => {
		rendered = stripAnsi(renderComponent(panel));
		panel.handleInput("\x1b");
	});
	await fixture.run("gentle:profiles");
	const tabLine = rendered.split("\n")[1] ?? "";
	assert.match(tabLine, /team ◉★/);
	assert.doesNotMatch(tabLine, /other ◉/);
	assert.match(rendered, /Used in this session\. Default for new sessions\./);
	assert.doesNotMatch(rendered, /launch routing is unchanged/, "no stale slice-1 claim survives on the screen");
});

test("Enter without a parent session id fails loud and writes nothing", async (t) => {
	const { fixture, storePath, writeStore } = profilesStoreFixture(t);
	writeStore({ team: { worker: { model: "openai/alpha" } } }, undefined);
	const before = readFileSync(storePath, "utf8");
	const notifications: Array<{ message: string; severity: string }> = [];
	const ctx = {
		cwd: fixture.root,
		hasUI: true,
		ui: { notify(message: string, severity: string) { notifications.push({ message, severity }); } },
	} as unknown as ExtensionContext;
	const live = { setModel: async () => true, setThinkingLevel() {}, getThinkingLevel(): ThinkingLevel { return "medium"; } };
	const file = readValidProfilesStore(storePath);
	await __testing.runProfilesPanelAction(ctx, live, storePath, file, { type: "use-session", name: "team" }, {});
	assert.equal(readSessionProfileBinding(undefined), undefined);
	assert.equal(readFileSync(storePath, "utf8"), before);
	assert.equal(existsSync(fixture.globalPath), false);
	assert.equal(notifications.at(-1)?.severity, "warning");
});

// gentle-shell#1064 slice 3c: the routing screen shows the profile this session launches with.
function freezeScreenSession(fixture: ReturnType<typeof routingConsumerFixture>): void {
	freezeSessionProfileAtStartup({ sessionId: fixture.sessionId, cwd: fixture.root, configHome: fixture.configHome });
}

/** The first screen bare `/gentle:profiles` opens, as text, closed right after. */
async function openedScreen(fixture: ReturnType<typeof routingConsumerFixture>, width = 120): Promise<string> {
	let rendered: string | undefined;
	fixture.onInput((panel) => {
		rendered ??= stripAnsi(panel.render(width).join("\n"));
		panel.handleInput("\x1b");
	});
	await fixture.run("gentle:profiles");
	return rendered ?? "";
}

const screenTabLine = (rendered: string) => rendered.split("\n")[1] ?? "";
const screenWorkerRow = (rendered: string) => rendered.split("\n").find((line) => /│\s*worker\s/.test(line)) ?? "";
const flatScreen = (rendered: string) => rendered.replace(/\s*│\s*/g, " ").replace(/\s+/g, " ");
const savedRoutingNotice = (rendered: string, name: string) =>
	flatScreen(rendered).includes(`Saved "${name}" differs from this session's launches; Use in this session adopts it.`);
const authorityNotice = "Session profile authority is unavailable; affected launches are blocked. Use in this session selects one.";

/** A real session frozen on "team"; `unreadable` appends a session profile record it cannot read. */
function frozenRealSession(fixture: ReturnType<typeof routingConsumerFixture>, unreadable: boolean): void {
	const manager = profileActionManager(fixture.root);
	freezeSessionProfileAtStartup({ sessionId: manager.getSessionId(), cwd: fixture.root, configHome: fixture.configHome });
	if (unreadable) manager.appendCustomEntry("gentle-pi.session-profile/v99", { invalid: true });
	fixture.useSessionManager(manager);
}

test("a frozen profile is not marked as used while session profile authority is unavailable", async (t) => {
	const { fixture, writeStore } = profilesStoreFixture(t);
	writeStore({ team: { worker: { model: "openai/alpha" } }, other: {} }, "team");
	frozenRealSession(fixture, false);
	const available = await openedScreen(fixture);
	assert.match(screenTabLine(available), /team ◉/);
	assert.doesNotMatch(flatScreen(available), /authority is unavailable/);

	frozenRealSession(fixture, true);
	const rendered = await openedScreen(fixture, 40);
	assert.doesNotMatch(rendered, /◉|Used in this session\./);
	assert.ok(flatScreen(rendered).includes(authorityNotice), "the whole notice fits at 40 columns");

	actOnProfile(fixture, "u", "team");
	await fixture.run("gentle:profiles");
	const recovered = fixture.panels.at(-1) ?? "";
	assert.match(screenTabLine(recovered), /team ◉/, "Use in this session recovers");
	assert.doesNotMatch(flatScreen(recovered), /authority is unavailable/);
});

test("From what's running now refuses while session profile authority is unavailable", async (t) => {
	const { fixture, storePath, writeStore } = profilesStoreFixture(t);
	writeStore({ team: { worker: { model: "openai/alpha" } } }, "team");
	frozenRealSession(fixture, true);
	const before = readFileSync(storePath, "utf8");
	const reopened = await runProfilesNameAction(fixture, SCREEN_KEYS.newFromLive);
	assert.equal(fixture.inputPrompts.length, 0, "no name is asked for");
	assert.match(profilesPanelFooter(reopened), /Session profile authority is unavailable; affected launches are blocked\. No profile created\./);
	assert.equal(readFileSync(storePath, "utf8"), before);
});

test("a profile frozen at startup carries ◉ and opens first after the default changes", async (t) => {
	const { fixture, storePath, writeStore } = profilesStoreFixture(t);
	const profiles = { team: { worker: { model: "openai/alpha" } }, other: { worker: { model: "openai/beta" } } };
	writeStore(profiles, "team");
	freezeScreenSession(fixture);
	writeStore(profiles, "other");
	const before = readFileSync(storePath, "utf8");
	const rendered = await openedScreen(fixture);
	assert.match(screenTabLine(rendered), /team ◉(\s|$)/);
	assert.match(screenTabLine(rendered), /other ★(\s|$)/);
	assert.equal(selectedProfileTitle(rendered), "team");
	assert.match(screenWorkerRow(rendered), /openai\/alpha/);
	assert.match(rendered, /Used in this session\./);
	assert.equal(savedRoutingNotice(rendered, "team"), false, "the saved routing matches the launch routing");
	assert.doesNotMatch(flatScreen(rendered), /authority is unavailable/);
	assert.equal(readFileSync(storePath, "utf8"), before);
});

test("a session profile edited in profiles.json after the freeze or the binding says its launches keep the older routing", async (t) => {
	const { fixture, writeStore } = profilesStoreFixture(t);
	writeStore({ team: { worker: { model: "openai/alpha" } } }, "team");
	freezeScreenSession(fixture);
	writeStore({ team: { worker: { model: "openai/beta" } } }, "team");
	const frozen = await openedScreen(fixture);
	assert.match(screenWorkerRow(frozen), /openai\/beta/);
	assert.equal(savedRoutingNotice(frozen, "team"), true);
	assert.equal(savedRoutingNotice(await openedScreen(fixture, 40), "team"), true, "the whole notice fits at 40 columns");

	resetFrozenInheritedProfilesForTesting();
	bindSessionProfile(fixture.sessionId, "team", { worker: { model: "openai/alpha" } });
	assert.equal(savedRoutingNotice(await openedScreen(fixture), "team"), true);
});

test("only the ◉ tab loads the snapshot, with the existing Use button and notices (#3845)", async (t) => {
	const { fixture, storePath, writeStore } = profilesStoreFixture(t);
	writeStore({ team: { worker: { model: "openai/alpha" } }, other: { worker: { model: "openai/gamma" } } }, "other");
	const before = readFileSync(storePath, "utf8");
	const snapshotNotice = 'This session runs an edited snapshot of "team", not the saved profile. Use in this session adopts the saved "team" once no unsaved edits are on screen.';
	const copy = { worker: { model: "openai/beta" } };
	bindSessionProfile(fixture.sessionId, "team", copy, { snapshot: true });
	const screens: string[] = [];
	fixture.onInput((panel) => {
		screens.push(stripAnsi(panel.render(120).join("\n")));
		for (const key of [RIGHT_KEY, "\x1b[D"]) {
			panel.handleInput(key);
			screens.push(stripAnsi(panel.render(120).join("\n")));
		}
		panel.handleInput("\x1b");
	});
	await fixture.run("gentle:profiles");
	assert.deepEqual(screens.map(selectedProfileTitle), ["team", "other", "team"]);
	for (const snapshot of [screens[0]!, screens[2]!]) {
		assert.match(screenTabLine(snapshot), /team ◉/);
		assert.match(screenWorkerRow(snapshot), /openai\/beta/);
		assert.match(snapshot, /Used in this session as an edited snapshot \(not saved\)\./);
		assert.match(snapshot, /\[ u · Use in this session \]/);
		assert.ok(flatScreen(snapshot).includes(snapshotNotice), snapshot);
		assert.equal(savedRoutingNotice(snapshot, "team"), false);
	}
	assert.match(screenWorkerRow(screens[1]!), /openai\/gamma/);
	assert.doesNotMatch(screens[1]!, /edited snapshot/);
	assert.deepEqual(readSessionProfileBinding(fixture.sessionId)?.modelProfiles, copy);
	assert.equal(readFileSync(storePath, "utf8"), before);
	assert.equal(existsSync(fixture.globalPath), false);

	bindSessionProfile(fixture.sessionId, "team", copy);
	const plain = await openedScreen(fixture);
	assert.match(screenWorkerRow(plain), /openai\/alpha/, "viewing the copy did not turn it into a retained draft");
	assert.equal(savedRoutingNotice(plain, "team"), true, "a plain binding keeps the existing notice");
	assert.doesNotMatch(plain, /edited snapshot|unsaved/);
});

test("r discards only the current tab's retained draft (#3845)", async (t) => {
	const { fixture, storePath, writeStore } = profilesStoreFixture(t);
	writeStore({
		team: { orchestrator: { model: "openai/alpha", thinking: "high" } },
		other: { orchestrator: { model: "openai/beta", thinking: "medium" } },
	}, "team");
	const manager = profileActionManager(fixture.root);
	fixture.useSessionManager(manager);
	const sessionPath = manager.getSessionFile()!;
	const bytes = () => [readFileSync(storePath, "utf8"), readFileSync(sessionPath, "utf8")];
	const before = bytes();
	const binding = readSessionProfileBinding(manager.getSessionId());
	const left = "\x1b[D";
	fixture.onInput((panel) => {
		for (const key of ["e", left, "\r", "c", RIGHT_KEY, "e", left, "\r", "\x1b"]) {
			panel.handleInput(key);
		}
	});
	await fixture.run("gentle:profiles");

	let edited = "", reverted = "", other = "";
	fixture.onInput((panel) => {
		const frame = () => stripAnsi(panel.render(120).join("\n"));
		edited = frame();
		panel.handleInput("r");
		reverted = frame();
		panel.handleInput(RIGHT_KEY);
		other = frame();
		panel.handleInput("\x1b");
	});
	await fixture.run("gentle:profiles");
	const reopened = await openedScreen(fixture);
	assert.deepEqual(bytes(), before);
	assert.deepEqual(readSessionProfileBinding(manager.getSessionId()), binding);
	assert.equal(existsSync(fixture.globalPath), false);
	assert.match(edited, /Orchestrator\s+openai\/alpha\s+medium/);
	assert.match(edited, /● 2 unsaved/);
	assert.match(reverted, /Orchestrator\s+openai\/alpha\s+high/);
	assert.match(edited, /r revert/);
	assert.doesNotMatch(reverted, /unsaved|r revert/);
	assert.match(other, /Orchestrator\s+openai\/beta\s+low/);
	assert.match(other, /● 1 unsaved/);
	assert.match(other, /r revert/);
	assert.match(reopened, /Orchestrator\s+openai\/alpha\s+high/);
	assert.doesNotMatch(reopened, /unsaved|r revert/);
});

for (const unavailable of ["missing store", "invalid store", "deleted profile"]) {
	test(`r keeps the draft when it cannot read a saved definition (${unavailable}, #3845)`, async (t) => {
		const { fixture, storePath, writeStore } = profilesStoreFixture(t);
		writeStore({ team: { orchestrator: { model: "openai/alpha", thinking: "high" } }, other: {} }, "team");
		const stored = readFileSync(storePath, "utf8");
		const bytes = () => existsSync(storePath) ? readFileSync(storePath, "utf8") : undefined;
		fixture.onInput((panel) => {
			for (const key of ["e", "\x1b[D", "\r"]) panel.handleInput(key);
			if (unavailable === "missing store") fs.renameSync(storePath, `${storePath}.moved`);
			else if (unavailable === "invalid store") writeFileSync(storePath, "{invalid");
			else writeStore({ other: {} }, "other");
			const before = bytes();
			panel.handleInput("r");
			assert.equal(bytes(), before);
			const frame = stripAnsi(panel.render(120).join("\n"));
			assert.match(frame, /Orchestrator\s+openai\/alpha\s+medium/);
			assert.match(frame, /● 1 unsaved/);
			assert.equal(profilesPanelFooter(frame), '"team" was not reverted: no saved definition is available.');
			panel.handleInput("\x1b");
			assert.equal(bytes(), before);
		});
		await fixture.run("gentle:profiles");
		writeFileSync(storePath, stored);
		const reopened = await openedScreen(fixture);
		assert.match(reopened, /Orchestrator\s+openai\/alpha\s+medium/);
		assert.match(reopened, /● 1 unsaved/);
	});
}

test("r does not reset another tab's original Save baseline (#3845)", async (t) => {
	const { fixture, storePath, writeStore } = profilesStoreFixture(t);
	writeStore({
		team: { orchestrator: { model: "openai/alpha", thinking: "high" } },
		other: { orchestrator: { model: "openai/beta", thinking: "medium" } },
	}, "team");
	let before: string | undefined;
	fixture.onInput((panel) => {
		if (before !== undefined) {
			const frame = flatScreen(stripAnsi(panel.render(120).join("\n")));
			assert.match(frame, /"other" was changed in another session\. Reopened it with the saved values; your edits are still on screen\./);
			assert.match(frame, /Orchestrator openai\/alpha low/);
			assert.match(frame, /● 1 unsaved/);
			panel.handleInput("\x1b");
			return;
		}
		const left = "\x1b[D";
		for (const key of [RIGHT_KEY, "e", left, "\r", left, "e", left, "\r"]) panel.handleInput(key);
		writeStore({
			team: { orchestrator: { model: "openai/alpha", thinking: "low" } },
			other: { orchestrator: { model: "openai/alpha", thinking: "medium" } },
		}, "team");
		before = readFileSync(storePath, "utf8");
		for (const key of ["r", RIGHT_KEY, "s"]) panel.handleInput(key);
	});
	await fixture.run("gentle:profiles");
	assert.equal(readFileSync(storePath, "utf8"), before);
});

test("r is a no-op on saved routing and types in the model picker (#3845)", async (t) => {
	const { fixture, storePath, writeStore } = profilesStoreFixture(t);
	writeStore({ team: { orchestrator: { model: "openai/alpha", thinking: "high" } } }, "team");
	const before = readFileSync(storePath, "utf8");
	fixture.onInput((panel) => {
		const frame = () => stripAnsi(panel.render(120).join("\n"));
		const clean = frame();
		assert.doesNotMatch(clean, /r revert/);
		panel.handleInput("r");
		assert.equal(frame(), clean);
		for (const key of ["e", "\x1b[D", "\r"]) panel.handleInput(key);
		const edited = frame();
		assert.match(edited, /● 1 unsaved/);
		panel.handleInput("\r");
		panel.handleInput("r");
		assert.match(frame(), /⌕ r\s/);
		panel.handleInput("\x1b");
		assert.equal(frame(), edited, "typing into the picker did not revert the edited table");
		panel.handleInput("\x1b");
	});
	await fixture.run("gentle:profiles");
	assert.equal(readFileSync(storePath, "utf8"), before);
	assert.equal(existsSync(fixture.globalPath), false);
});

test("declining Make default does not leave a draft on the former snapshot tab (#3845)", async (t) => {
	const { fixture, storePath, writeStore } = profilesStoreFixture(t);
	const team = { worker: { model: "openai/alpha" } };
	const other = { worker: { model: "openai/gamma" } };
	writeStore({ team, other }, "other");
	writeFileSync(fixture.globalPath, JSON.stringify(other));
	const manager = profileActionManager(fixture.root);
	// A current record names its source version; a legacy one would ask about it first (#3929).
	manager.appendCustomEntry(SESSION_PROFILE_CUSTOM_TYPE, createSessionProfileSnapshotBind("team", { worker: { model: "openai/beta" } }, profileDefinitionDigest(team)));
	fixture.useSessionManager(manager);
	const sessionPath = manager.getSessionFile()!;
	const sharedBytes = () => [readFileSync(storePath, "utf8"), readFileSync(fixture.globalPath, "utf8")];
	const sharedBefore = sharedBytes();
	const recordBefore = readFileSync(sessionPath, "utf8");
	fixture.answerSelect(saveAndDefault);
	fixture.onConfirm(async () => false);
	applyOnce(fixture, "team");
	await fixture.run("gentle:profiles");
	assert.equal(fixture.confirmCalls.length, 1);
	const declined = fixture.panels.at(-1)!;
	assert.equal(profilesPanelFooter(declined), '"team" was not made the default.');
	assert.match(screenTabLine(declined), /team ◉/);
	assert.match(screenWorkerRow(declined), /openai\/beta/);
	assert.deepEqual([readFileSync(sessionPath, "utf8"), ...sharedBytes()], [recordBefore, ...sharedBefore]);

	actOnProfile(fixture, "u", "other");
	await fixture.run("gentle:profiles");
	const last = manager.getBranch().at(-1);
	assert.deepEqual(last?.type === "custom" ? last.data : undefined, createSessionProfileBind("other", other));
	const recordAfterUse = readFileSync(sessionPath, "utf8");
	let returned = "";
	fixture.onInput((panel) => {
		panel.handleInput("\x1b[D");
		returned = stripAnsi(panel.render(120).join("\n"));
		panel.handleInput("\x1b");
	});
	await fixture.run("gentle:profiles");
	assert.equal(selectedProfileTitle(returned), "team");
	assert.match(screenTabLine(returned), /other ◉/);
	assert.doesNotMatch(screenTabLine(returned), /team ◉/);
	assert.deepEqual([readFileSync(sessionPath, "utf8"), ...sharedBytes()], [recordAfterUse, ...sharedBefore]);
	assert.match(screenWorkerRow(returned), /openai\/alpha/);
	assert.doesNotMatch(returned, /unsaved/);
});

test("Make default from the snapshot tab still refuses a stale saved revision (#3852)", async (t) => {
	const { fixture, storePath, writeStore } = profilesStoreFixture(t);
	const copy = { worker: { model: "openai/beta" } };
	writeStore({ team: { worker: { model: "openai/alpha" } }, other: {} }, "other");
	const globalBefore = '{"worker":{"model":"openai/alpha"}}\n';
	writeFileSync(fixture.globalPath, globalBefore);
	// A current record names its source version; a legacy one would ask about it first (#3929).
	bindSessionProfile(fixture.sessionId, "team", copy, { snapshot: true, sourceDigest: profileDefinitionDigest({ worker: { model: "openai/alpha" } }) });
	let otherWrite: string | undefined;
	fixture.answerSelect(saveAndDefault);
	fixture.onConfirm(async () => {
		writeStore({ team: { worker: { model: "openai/alpha", thinking: "high" } }, other: {} }, "other");
		otherWrite = readFileSync(storePath, "utf8");
		return true;
	});
	applyOnce(fixture, "team");
	await fixture.run("gentle:profiles");
	assert.equal(fixture.confirmCalls.length, 1, "the existing guarded confirmation still follows the choice");
	assert.match(fixture.confirmCalls[0]![1], /openai\/beta/);
	assert.equal(readFileSync(storePath, "utf8"), otherWrite);
	assert.equal(readFileSync(fixture.globalPath, "utf8"), globalBefore);
	assert.deepEqual(readSessionProfileBinding(fixture.sessionId)?.modelProfiles, copy);
	const reopened = fixture.panels.at(-1)!;
	assert.match(flatScreen(reopened), /"team" was changed in another session\. Reopened it with the saved values; your edits are still on screen\./);
	assert.match(screenWorkerRow(reopened), /openai\/beta\s+high/, "the refused draft takes precedence over the copy");
});

// B3 (gentle-shell#3929): Save and Save as… on a session resumed on a snapshot
// of "team" taken before another session changed or deleted it. The record is
// the one Use in this session with edits writes; a legacy record has no digest.
const overwriteTeam = 'Overwrite "team"';
const recreateTeam = 'Recreate "team"';
const saveAsChoice = "Save as…";
const staleSnapshotTitles = {
	changed: '"team" changed in profiles.json after this session\'s snapshot. Saving replaces it: worker: openai/gamma → openai/beta.',
	deleted: '"team" is no longer in profiles.json. Saving creates it again: worker: not set → openai/beta.',
	legacy: 'This session\'s snapshot of "team" does not record which saved version it came from, so it cannot tell whether "team" changed since. Saving replaces it: worker: openai/gamma → openai/beta.',
} as const;

function staleSnapshotSession(t: test.TestContext, source: keyof typeof staleSnapshotTitles, pin = true) {
	const { fixture, storePath, settingsPath, writeStore, writeSettings, writePin, localPinPath } = profilesStoreFixture(t);
	const team = { worker: { model: "openai/alpha" } };
	const copy = { worker: { model: "openai/beta" } };
	const changed = { worker: { model: "openai/gamma" } };
	const other = { worker: { model: "openai/alpha", thinking: "high" } };
	const json = (value: unknown) => JSON.stringify(value, null, 2) + "\n";
	writeStore({ team, other }, "other");
	writeSettings();
	writeFileSync(fixture.globalPath, json(other));
	if (pin) writePin(localPinPath, "other");
	const manager = profileActionManager(fixture.root);
	manager.appendCustomEntry(SESSION_PROFILE_CUSTOM_TYPE, createSessionProfileSnapshotBind("team", copy, source === "legacy" ? undefined : profileDefinitionDigest(team)));
	fixture.useSessionManager(manager);
	// Session B edits or deletes the source while this one is closed.
	writeStore(source === "deleted" ? { other } : { team: changed, other }, "other");
	const paths = [storePath, fixture.globalPath, settingsPath, ...(pin ? [localPinPath] : []), manager.getSessionFile()!];
	return {
		fixture, storePath, writeStore, json, copy, changed, other,
		bytes: () => paths.map((path) => readFileSync(path, "utf8")),
		store: (profiles: Record<string, unknown>, active = "other") => json({ kind: PROFILES_KIND, version: PROFILES_VERSION, profiles, active }),
		binding: () => readSessionProfileBinding(manager.getSessionId()),
	};
}

for (const source of ["changed", "deleted", "legacy"] as const) {
	for (const choice of ["write", saveAsChoice, "Cancel"] as const) {
		const write = source === "deleted" ? recreateTeam : overwriteTeam;
		test(`Save on a snapshot whose source is ${source} asks first: ${choice === "write" ? write : choice} (#3929)`, async (t) => {
			const s = staleSnapshotSession(t, source);
			const before = s.bytes();
			s.fixture.answerSelect(choice === "write" ? write : choice);
			if (choice === saveAsChoice) s.fixture.answerInputs("team-b");
			actOnProfile(s.fixture, "s", "team");
			await s.fixture.run("gentle:profiles");
			assert.deepEqual(s.fixture.selectCalls, [[staleSnapshotTitles[source], [write, saveAsChoice, "Cancel"]]]);
			assert.doesNotMatch(staleSnapshotTitles[source], /unchanged|verified/i, "an unknown revision is never called verified");
			const saved = source === "deleted" ? { other: s.other } : { team: s.changed, other: s.other };
			const store = choice === "write" ? s.store(source === "deleted" ? { other: s.other, team: s.copy } : { team: s.copy, other: s.other })
				: choice === saveAsChoice ? s.store({ ...saved, "team-b": s.copy })
					: before[0];
			assert.deepEqual(s.bytes(), [store, ...before.slice(1)], "only profiles.json may change: models.json, settings.json, the pin and the session record keep their bytes");
			assert.deepEqual(s.binding()?.modelProfiles, s.copy);
			assert.equal(s.binding()?.snapshot, true);
			const reopened = s.fixture.panels.at(-1)!;
			assert.equal(profilesPanelFooter(reopened), choice === "write" ? 'Saved "team".' : choice === saveAsChoice ? 'Saved as "team-b". "team" was not changed.' : '"team" was not saved.');
			assert.equal(selectedProfileTitle(reopened), choice === saveAsChoice ? "team-b" : "team");
			assert.match(screenTabLine(reopened), /team ◉/, "the copy keeps its tab");
			assert.deepEqual(s.fixture.inputPrompts.map((prompt) => prompt.title), choice === saveAsChoice ? ['Save "team" as (empty = team-copy)'] : []);
			if (choice === "Cancel") assert.match(screenWorkerRow(reopened), /openai\/beta/);
		});
	}
}

test("a change while the snapshot question is open refuses the write, keeps the edits and asks again (#3929)", async (t) => {
	const s = staleSnapshotSession(t, "changed");
	const before = s.bytes();
	const meanwhile = { worker: { model: "openai/alpha", thinking: "low" } };
	let during: string | undefined;
	s.fixture.beforeDialog(() => {
		if (during !== undefined) return;
		s.writeStore({ team: meanwhile, other: s.other }, "other");
		during = readFileSync(s.storePath, "utf8");
	});
	s.fixture.answerSelect(overwriteTeam);
	actOnProfile(s.fixture, "s", "team");
	await s.fixture.run("gentle:profiles");
	assert.deepEqual(s.bytes(), [during, ...before.slice(1)], "the other session's change is not overwritten");
	const refused = s.fixture.panels.at(-1)!;
	assert.ok(flatScreen(refused).includes('"team" was changed in another session. Reopened it with the saved values; your edits are still on screen.'), refused);
	assert.match(screenWorkerRow(refused), /openai\/beta\s+low/, "the edit stays on top of the new saved version");
	assert.match(refused, /● 1 unsaved/);

	s.fixture.answerSelect(overwriteTeam);
	actOnProfile(s.fixture, "s", "team");
	await s.fixture.run("gentle:profiles");
	assert.equal(s.fixture.selectCalls.length, 2, "a fresh decision for the new version");
	assert.equal(s.fixture.selectCalls[1]![0], '"team" changed in profiles.json after this session\'s snapshot. Saving replaces it: worker: openai/alpha · low → openai/beta · low.');
	assert.deepEqual(s.bytes(), [s.store({ team: { worker: { model: "openai/beta", thinking: "low" } }, other: s.other }), ...before.slice(1)]);
	assert.deepEqual(s.binding()?.modelProfiles, s.copy);
});

test("after Overwrite, editing and saving again asks nothing and keeps check 2 (#3929)", async (t) => {
	const s = staleSnapshotSession(t, "changed");
	const before = s.bytes();
	s.fixture.answerSelect(overwriteTeam);
	actOnProfile(s.fixture, "s", "team");
	await s.fixture.run("gentle:profiles");
	assert.equal(s.fixture.selectCalls.length, 1);
	const editAndSave = (meanwhile?: Record<string, unknown>) => {
		let acted = false;
		s.fixture.onInput((panel) => {
			if (acted) return panel.handleInput("\x1b");
			acted = true;
			assert.equal(shownProfile(panel), "team");
			chooseAgent(panel, "worker");
			chooseEffort(panel, meanwhile ? "low" : "high");
			if (meanwhile) s.writeStore({ team: meanwhile, other: s.other }, "other");
			panel.handleInput("s");
		});
		return s.fixture.run("gentle:profiles");
	};
	await editAndSave();
	assert.equal(s.fixture.selectCalls.length, 1, "the saved source already holds this session's copy: nothing to ask");
	assert.deepEqual(s.bytes(), [s.store({ team: { worker: { model: "openai/beta", thinking: "high" } }, other: s.other }), ...before.slice(1)]);
	assert.equal(profilesPanelFooter(s.fixture.panels.at(-1)!), 'Saved "team".');

	await editAndSave({ worker: { model: "openai/gamma" } });
	const during = readFileSync(s.storePath, "utf8");
	assert.equal(s.fixture.selectCalls.length, 1);
	assert.equal(JSON.parse(during).profiles.team.worker.model, "openai/gamma", "check 2 still refuses a change made meanwhile");
	assert.ok(flatScreen(s.fixture.panels.at(-1)!).includes('"team" was changed in another session. Reopened it with the saved values; your edits are still on screen.'));
});

test("a legacy snapshot whose saved source equals the copy saves without a question (#3929)", async (t) => {
	const s = staleSnapshotSession(t, "legacy");
	s.writeStore({ team: s.copy, other: s.other }, "other");
	const before = s.bytes();
	let acted = false;
	s.fixture.onInput((panel) => {
		if (acted) return panel.handleInput("\x1b");
		acted = true;
		chooseAgent(panel, "worker");
		chooseEffort(panel, "high");
		panel.handleInput("s");
	});
	await s.fixture.run("gentle:profiles");
	assert.deepEqual(s.fixture.selectCalls, []);
	assert.deepEqual(s.bytes(), [s.store({ team: { worker: { model: "openai/beta", thinking: "high" } }, other: s.other }), ...before.slice(1)]);
});

for (const source of ["changed", "legacy"] as const) {
	test(`a draft from the snapshot saves without a question once the saved source equals the copy (${source}, #3929)`, async (t) => {
		const s = staleSnapshotSession(t, source);
		const before = s.bytes();
		s.fixture.onInput((panel) => {
			assert.equal(shownProfile(panel), "team");
			chooseAgent(panel, "worker");
			chooseEffort(panel, "high");
			panel.handleInput("\x1b");
		});
		await s.fixture.run("gentle:profiles");
		// Another session saves exactly this session's copy.
		s.writeStore({ team: s.copy, other: s.other }, "other");
		const copySaved = readFileSync(s.storePath, "utf8");
		actOnProfile(s.fixture, "s", "team");
		await s.fixture.run("gentle:profiles");
		assert.equal(readFileSync(s.storePath, "utf8"), copySaved, "check 2 refuses first");
		actOnProfile(s.fixture, "s", "team");
		await s.fixture.run("gentle:profiles");
		assert.deepEqual(s.fixture.selectCalls, [], "nothing would be lost, so nothing is asked");
		assert.deepEqual(s.bytes(), [s.store({ team: { worker: { model: "openai/beta", thinking: "high" } }, other: s.other }), ...before.slice(1)]);
		assert.equal(profilesPanelFooter(s.fixture.panels.at(-1)!), 'Saved "team".');
	});
}

// Review R3-001/R3-002 (#3929): real edits on the stale ◉ tab survive every way of not saving them over the source.
// The cursor may sit on the worker row (`▸ worker`), which screenWorkerRow does not match.
const editedCopyRow = /worker\s+openai\/beta\s+high/;
function showTab(panel: ScreenPanel, name: string): void {
	const tabs = tabNames(panel);
	for (let step = 0; step < tabs.length && shownProfile(panel) !== name; step++) {
		panel.handleInput(tabs.indexOf(name) < tabs.indexOf(shownProfile(panel)) ? "\x1b[D" : RIGHT_KEY);
	}
	assert.equal(shownProfile(panel), name);
}
function editSnapshotTab(panel: ScreenPanel): void {
	showTab(panel, "team");
	chooseAgent(panel, "worker");
	chooseEffort(panel, "high");
}
function assertDraftOnTeam(frame: string): void {
	assert.equal(selectedProfileTitle(frame), "team");
	assert.match(frame, /● 2 unsaved/);
	assert.match(frame, editedCopyRow);
}

for (const source of ["changed", "deleted"] as const) {
	test(`a reopened draft on a ${source} snapshot source still asks before Save, and Cancel keeps it (#3929 R3-001)`, async (t) => {
		const s = staleSnapshotSession(t, source);
		const before = s.bytes();
		s.fixture.onInput((panel) => {
			editSnapshotTab(panel);
			panel.handleInput("\x1b");
		});
		await s.fixture.run("gentle:profiles");
		assert.deepEqual(s.bytes(), before);
		s.fixture.answerSelect("Cancel");
		const frames: string[] = [];
		s.fixture.onInput((panel) => {
			if (frames.length === 0) showTab(panel, "team");
			frames.push(stripAnsi(renderComponent(panel)));
			panel.handleInput(frames.length === 1 ? "s" : "\x1b");
		});
		await s.fixture.run("gentle:profiles");
		assertDraftOnTeam(frames[0]!);
		const write = source === "deleted" ? recreateTeam : overwriteTeam;
		const title = source === "deleted"
			? '"team" is no longer in profiles.json. Saving creates it again: worker: not set → openai/beta · high.'
			: '"team" changed in profiles.json after this session\'s snapshot. Saving replaces it: worker: openai/gamma → openai/beta · high.';
		assert.deepEqual(s.fixture.selectCalls, [[title, [write, saveAsChoice, "Cancel"]]]);
		assert.deepEqual(s.bytes(), before);
		assertDraftOnTeam(frames[1]!);
		assert.equal(profilesPanelFooter(frames[1]!), '"team" was not saved.');
	});
}

for (const path of ["Cancel", saveAsChoice, "Make default, then Cancel"] as const) {
	test(`real edits on a stale snapshot tab stay on it after ${path} (#3929 R3-002)`, async (t) => {
		const s = staleSnapshotSession(t, "changed", path !== "Make default, then Cancel");
		const before = s.bytes();
		const teamBefore = JSON.stringify(JSON.parse(before[0]!).profiles.team);
		if (path === "Make default, then Cancel") s.fixture.answerSelect(saveAndDefault);
		s.fixture.answerSelect(path === saveAsChoice ? saveAsChoice : "Cancel");
		if (path === saveAsChoice) s.fixture.answerInputs("fresh");
		const frames: string[] = [];
		s.fixture.onInput((panel) => {
			if (frames.length === 0) {
				editSnapshotTab(panel);
				frames.push(stripAnsi(renderComponent(panel)));
				panel.handleInput(path === "Make default, then Cancel" ? "d" : "s");
				return;
			}
			if (path === saveAsChoice) {
				frames.push(stripAnsi(renderComponent(panel)));
				showTab(panel, "team");
			}
			frames.push(stripAnsi(renderComponent(panel)));
			panel.handleInput("\x1b");
		});
		await s.fixture.run("gentle:profiles");
		assertDraftOnTeam(frames[0]!);
		assertDraftOnTeam(frames.at(-1)!);
		assert.equal(s.fixture.selectCalls.at(-1)![0], '"team" changed in profiles.json after this session\'s snapshot. Saving replaces it: worker: openai/gamma → openai/beta · high.');
		assert.deepEqual(s.fixture.confirmCalls, [], "no global apply was confirmed");
		if (path === saveAsChoice) {
			assert.equal(profilesPanelFooter(frames[1]!), 'Saved as "fresh". "team" was not changed.');
			const store = JSON.parse(s.bytes()[0]!);
			assert.deepEqual(store.profiles.fresh, { worker: { model: "openai/beta", thinking: "high" } });
			assert.equal(JSON.stringify(store.profiles.team), teamBefore, "the original definition is unchanged");
			assert.deepEqual(s.bytes().slice(1), before.slice(1));
		} else {
			assert.deepEqual(s.bytes(), before);
			assert.equal(profilesPanelFooter(frames.at(-1)!), path === "Cancel" ? '"team" was not saved.' : '"team" was not made the default.');
		}
		assert.deepEqual(s.binding()?.modelProfiles, s.copy);
	});
}

// Live defect on #3989: an edit kept as a draft before `u` bound it as the snapshot,
// then the source changed or was deleted elsewhere, all in one process (#3929).
for (const source of ["changed", "deleted"] as const) {
	test(`a draft kept before Use in this session still asks before Save once its source is ${source} (#3929)`, async (t) => {
		const { fixture, storePath, writeStore } = profilesStoreFixture(t);
		const team = { worker: { model: "openai/alpha" } };
		const other = { worker: { model: "openai/gamma" } };
		writeStore({ team, other }, "other");
		const manager = profileActionManager(fixture.root);
		fixture.useSessionManager(manager);
		let used = false;
		fixture.onInput((panel) => {
			if (used) return panel.handleInput("\x1b");
			used = true;
			editSnapshotTab(panel);
			panel.handleInput("u");
		});
		await fixture.run("gentle:profiles");
		assert.equal(readSessionProfileBinding(manager.getSessionId())?.snapshot, true, "the edit is bound as this session's snapshot");
		writeStore(source === "deleted" ? { other } : { team: { worker: { model: "openai/beta" } }, other }, "other");
		const stale = readFileSync(storePath, "utf8");
		fixture.answerSelect("Cancel");
		let saves = 0;
		fixture.onInput((panel) => {
			if (saves < 2 && fixture.selectCalls.length === 0) {
				saves += 1;
				showTab(panel, "team");
				panel.handleInput("s");
				return;
			}
			panel.handleInput("\x1b");
		});
		await fixture.run("gentle:profiles");
		assert.equal(fixture.selectCalls.length, 1, "the save asks before replacing the other session's change");
		assert.ok(fixture.selectCalls[0]![0].startsWith(source === "deleted"
			? '"team" is no longer in profiles.json.'
			: '"team" changed in profiles.json after this session\'s snapshot.'), fixture.selectCalls[0]![0]);
		assert.equal(readFileSync(storePath, "utf8"), stale);
		assert.equal(profilesPanelFooter(fixture.panels.at(-1)!), '"team" was not saved.');
	});
}

// B3 review R3-bind-tag-guard-untested: the same flow on a legacy binding without a source digest.
// Use cannot rebind here (no session attachment), so the draft takes the legacy record's tag.
test("a draft kept before Use on a legacy snapshot binding asks with the cannot-tell wording, and Cancel writes nothing (#3929)", async (t) => {
	const { fixture, storePath, writeStore } = profilesStoreFixture(t);
	const team = { worker: { model: "openai/alpha" } };
	const copy = { worker: { model: "openai/beta" } };
	const other = { worker: { model: "openai/gamma" } };
	writeStore({ team, other }, "other");
	bindSessionProfile(fixture.sessionId, "team", copy, { snapshot: true });
	let used = false;
	fixture.onInput((panel) => {
		if (used) return panel.handleInput("\x1b");
		used = true;
		assert.equal(shownProfile(panel), "team");
		// Show the saved definition, so the draft is not edited from the snapshot.
		panel.handleInput("r");
		assert.match(screenWorkerRow(stripAnsi(renderComponent(panel))), /openai\/alpha/);
		chooseAgent(panel, "worker");
		chooseEffort(panel, "high");
		panel.handleInput("u");
	});
	await fixture.run("gentle:profiles");
	assert.equal(profilesPanelFooter(fixture.panels.at(-1)!), '"team" was not bound: this session\'s attachment is unavailable.');
	const legacy = readSessionProfileBinding(fixture.sessionId);
	assert.equal(legacy?.snapshot, true);
	assert.equal(legacy?.sourceDigest, undefined, "the binding is still the legacy record");
	writeStore({ team: { worker: { model: "openai/delta" } }, other }, "other");
	const stale = readFileSync(storePath, "utf8");
	fixture.answerSelect("Cancel");
	let saves = 0;
	fixture.onInput((panel) => {
		if (saves < 2 && fixture.selectCalls.length === 0) {
			saves += 1;
			showTab(panel, "team");
			panel.handleInput("s");
			return;
		}
		panel.handleInput("\x1b");
	});
	await fixture.run("gentle:profiles");
	assert.equal(saves, 2, "check 2 refuses the first save of the old baseline");
	assert.deepEqual(fixture.selectCalls, [[
		'This session\'s snapshot of "team" does not record which saved version it came from, so it cannot tell whether "team" changed since. Saving replaces it: worker: openai/delta → openai/delta · high.',
		[overwriteTeam, saveAsChoice, "Cancel"],
	]]);
	assert.doesNotMatch(fixture.selectCalls[0]![0], /unchanged|verified/i, "an unknown revision is never called verified");
	assert.equal(readFileSync(storePath, "utf8"), stale, "Cancel leaves profiles.json byte-identical");
	assert.equal(existsSync(fixture.globalPath), false, "no global routing is written");
	assert.deepEqual(readSessionProfileBinding(fixture.sessionId), legacy, "the session binding is unchanged");
	assert.equal(profilesPanelFooter(fixture.panels.at(-1)!), '"team" was not saved.');
});

test("Save as refuses the name of a tab that is not a saved profile (#3929)", async (t) => {
	const s = staleSnapshotSession(t, "deleted");
	const before = s.bytes();
	s.fixture.answerInputs("team");
	actOnProfile(s.fixture, "S", "team");
	await s.fixture.run("gentle:profiles");
	assert.ok(flatScreen(s.fixture.panels.at(-1)!).includes('Not saved as "team": "team" is open on screen but is not a saved profile.'));
	assert.deepEqual(s.bytes(), before);
});

for (const outcome of ["applied", "cancelled", "changed meanwhile"] as const) {
	test(`Save and make default on a stale snapshot asks first: ${outcome} (#3929)`, async (t) => {
		const s = staleSnapshotSession(t, "changed", false);
		const before = s.bytes();
		let during: string | undefined;
		if (outcome === "changed meanwhile") {
			s.fixture.beforeDialog((title) => {
				if (title !== staleSnapshotTitles.changed) return;
				s.writeStore({ team: { worker: { model: "openai/alpha", thinking: "low" } }, other: s.other }, "other");
				during = readFileSync(s.storePath, "utf8");
			});
		}
		s.fixture.answerSelect(saveAndDefault);
		s.fixture.answerSelect(outcome === "cancelled" ? "Cancel" : overwriteTeam);
		s.fixture.onConfirm(async () => true);
		applyOnce(s.fixture, "team");
		await s.fixture.run("gentle:profiles");
		assert.deepEqual(s.fixture.selectCalls, [['Make default for "team"?', defaultChoices], [staleSnapshotTitles.changed, [overwriteTeam, saveAsChoice, "Cancel"]]]);
		const footer = flatScreen(s.fixture.panels.at(-1)!);
		if (outcome === "applied") {
			assert.equal(s.fixture.confirmCalls.length, 1, "the global diff confirmation still applies");
			assert.deepEqual(s.bytes(), [s.store({ team: s.copy, other: s.other }, "team"), s.json(s.copy), ...before.slice(2)]);
			assert.ok(footer.includes('Saved "team". "team" is the default for new sessions.'), footer);
		} else if (outcome === "cancelled") {
			assert.deepEqual(s.fixture.confirmCalls, []);
			assert.deepEqual(s.bytes(), before);
			assert.ok(footer.includes('"team" was not made the default.'), footer);
		} else {
			assert.deepEqual(s.bytes(), [during, ...before.slice(1)], "neither the other session's change nor models.json is overwritten");
			assert.ok(footer.includes('"team" was changed in another session. Reopened it with the saved values; your edits are still on screen.'), footer);
		}
		assert.deepEqual(s.binding()?.modelProfiles, s.copy);
	});
}

test("Make the saved version default on a stale snapshot never writes the copy (#3929)", async (t) => {
	const s = staleSnapshotSession(t, "changed", false);
	const before = s.bytes();
	s.fixture.answerSelect(savedVersionDefault);
	s.fixture.onConfirm(async () => true);
	applyOnce(s.fixture, "team");
	await s.fixture.run("gentle:profiles");
	assert.deepEqual(s.fixture.selectCalls, [['Make default for "team"?', defaultChoices]], "choosing the saved version asks nothing about the copy");
	assert.deepEqual(s.bytes(), [s.store({ team: s.changed, other: s.other }, "team"), s.json(s.changed), ...before.slice(2)]);
	assert.deepEqual(s.binding()?.modelProfiles, s.copy);
});

test("Save and switch on a stale snapshot asks first, and Cancel neither saves nor switches (#3929)", async (t) => {
	const s = staleSnapshotSession(t, "changed");
	const before = s.bytes();
	s.fixture.answerSelect("Cancel");
	actOnProfile(s.fixture, [...SCREEN_KEYS.newEmpty, "s"], "team");
	await s.fixture.run("gentle:profiles");
	assert.deepEqual(s.fixture.selectCalls, [[staleSnapshotTitles.changed, [overwriteTeam, saveAsChoice, "Cancel"]]]);
	assert.deepEqual(s.fixture.inputPrompts, [], "no new profile is started");
	assert.deepEqual(s.bytes(), before);
	assert.equal(profilesPanelFooter(s.fixture.panels.at(-1)!), '"team" was not saved.');
});

test("a store that cannot be read is not a deleted source: Save recreates nothing (#3929)", async (t) => {
	const s = staleSnapshotSession(t, "deleted");
	const before = s.bytes();
	let acted = false;
	s.fixture.onInput((panel) => {
		if (acted) return panel.handleInput("\x1b");
		acted = true;
		while (shownProfile(panel) !== "team" && tabNames(panel).includes("team")) panel.handleInput(RIGHT_KEY);
		assert.equal(shownProfile(panel), "team");
		writeFileSync(s.storePath, "{invalid");
		panel.handleInput("s");
	});
	await s.fixture.run("gentle:profiles");
	assert.deepEqual(s.fixture.selectCalls, []);
	assert.deepEqual(s.bytes(), ["{invalid", ...before.slice(1)]);
	assert.ok(flatScreen(s.fixture.panels.at(-1)!).includes(`"team" was not saved: ${s.storePath} is invalid JSON or not a profiles file; it was left unchanged.`));
});

test("S saves the table as a new profile and leaves the original, the binding, the default and the pin alone (#3929)", async (t) => {
	const s = staleSnapshotSession(t, "changed");
	const before = s.bytes();
	s.fixture.answerInputs("");
	actOnProfile(s.fixture, "S", "team");
	await s.fixture.run("gentle:profiles");
	assert.deepEqual(s.fixture.inputPrompts.map((prompt) => prompt.title), ['Save "team" as (empty = team-copy)']);
	assert.deepEqual(s.fixture.selectCalls, [], "Save as never replaces a definition, so there is nothing to confirm");
	assert.deepEqual(s.bytes(), [s.store({ team: s.changed, other: s.other, "team-copy": s.copy }), ...before.slice(1)]);
	const reopened = s.fixture.panels.at(-1)!;
	assert.equal(profilesPanelFooter(reopened), 'Saved as "team-copy". "team" was not changed.');
	assert.equal(selectedProfileTitle(reopened), "team-copy");
	assert.deepEqual(s.binding()?.modelProfiles, s.copy);
	assert.equal(s.binding()?.snapshot, true);
});

test("Save as refuses an existing, draft-only, invalid or concurrently created name and writes nothing (#3929)", async (t) => {
	const { fixture, storePath, writeStore } = profilesStoreFixture(t);
	const team = { worker: { model: "openai/alpha" } };
	writeStore({ team, spare: { worker: { model: "openai/gamma" } } }, "team");
	// A draft on "spare", then another session deletes it: only the draft names it.
	fixture.onInput((panel) => {
		panel.handleInput(RIGHT_KEY);
		chooseAgent(panel, "worker");
		chooseModel(panel, "beta");
		panel.handleInput("\x1b");
	});
	await fixture.run("gentle:profiles");
	writeStore({ team }, "team");
	const before = readFileSync(storePath, "utf8");
	for (const [answer, footer] of [
		["spare", 'Not saved as "spare": "spare" has an unsaved draft in this session.'],
		["team", 'Not saved as "team": Profile already exists: team.'],
		["bad name", 'Not saved as "bad name": Invalid profile name: "bad name". Use 1-64 characters (letters, numbers, \'.\', \'_\', \'-\') starting with a letter or number.'],
		[undefined, "Save as cancelled."],
	] as const) {
		const reopened = await runProfilesNameActionOn(fixture, "team", ["S"], answer);
		assert.ok(flatScreen(reopened).includes(footer), reopened);
		assert.equal(readFileSync(storePath, "utf8"), before, String(answer));
	}
	let during: string | undefined;
	fixture.beforeDialog(() => {
		if (during !== undefined) return;
		writeStore({ team, fresh: { worker: { model: "openai/gamma" } } }, "team");
		during = readFileSync(storePath, "utf8");
	});
	const raced = await runProfilesNameActionOn(fixture, "team", ["S"], "fresh");
	assert.ok(flatScreen(raced).includes('Not saved as "fresh": Profile already exists: fresh.'), raced);
	assert.equal(readFileSync(storePath, "utf8"), during, "a profile created meanwhile is not overwritten");
	fixture.beforeDialog(() => {});

	fixture.answerInputs("team-b");
	let acted = false;
	fixture.onInput((panel) => {
		if (acted) return panel.handleInput("\x1b");
		acted = true;
		assert.equal(shownProfile(panel), "team");
		chooseAgent(panel, "worker");
		chooseModel(panel, "beta");
		panel.handleInput("S");
	});
	await fixture.run("gentle:profiles");
	const edited = fixture.panels.at(-1)!;
	assert.ok(flatScreen(edited).includes('Saved as "team-b". "team" was not changed.'), edited);
	const saved = JSON.parse(readFileSync(storePath, "utf8"));
	assert.deepEqual(saved.profiles.team, team);
	assert.equal(saved.active, "team");
	assert.deepEqual(Object.keys(saved.profiles), ["team", "fresh", "team-b"]);
	assert.equal(saved.profiles["team-b"].worker.model, "openai/beta");
});

test("models screen advertises S save as without displacing navigation (#3929)", () => {
	const wide = renderScreen([], [], [], { width: 120 }).map(stripAnsi).join("\n");
	assert.match(wide, /s save {2}S save as/);
	const narrow = renderScreen([], [], [], { width: 72 }).map(stripAnsi).join("\n");
	assert.match(narrow, /←→ profile {2}↑↓ agent/);
});

// B3 PR2 (#3929): Compare (`v`) shows the table on screen against the latest saved
// definition of the same name. It writes nothing, keeps the draft and never moves
// the write guard's baseline (#3852).
const compareTitle = (name: string, ...changes: string[]) => [`Compare "${name}": saved → displayed`, ...changes].join("\n");

/** Shows `name`, runs `edit`, presses `v`, and returns the screen before Compare and the one the loop reopened with. */
async function compareOn(s: ReturnType<typeof staleSnapshotSession>, name: string, edit: (panel: ScreenPanel) => void = () => {}) {
	const frames: string[] = [];
	s.fixture.onInput((panel) => {
		if (frames.length > 0) {
			frames.push(stripAnsi(renderComponent(panel)));
			return panel.handleInput("\x1b");
		}
		showTab(panel, name);
		edit(panel);
		frames.push(stripAnsi(renderComponent(panel)));
		panel.handleInput("v");
	});
	await s.fixture.run("gentle:profiles");
	return { shown: frames[0]!, after: frames[1]! };
}

test("v on a clean table says it matches its saved definition and writes nothing (#3929)", async (t) => {
	const s = staleSnapshotSession(t, "changed");
	const before = s.bytes();
	const { after } = await compareOn(s, "other");
	assert.deepEqual(s.fixture.selectCalls, [], "no differences: no dialog");
	assert.equal(profilesPanelFooter(after), '"other" matches its saved definition.');
	assert.equal(selectedProfileTitle(after), "other");
	assert.doesNotMatch(after, /unsaved/);
	assert.deepEqual(s.bytes(), before, "profiles.json, models.json, settings.json, the pin and the session record keep their bytes");
	assert.deepEqual(s.binding()?.modelProfiles, s.copy, "the session still runs its snapshot");
	assert.equal(s.binding()?.snapshot, true);
});

test("v on a tab with no saved definition says so, writes nothing and keeps the draft (#3929)", async (t) => {
	const s = staleSnapshotSession(t, "deleted");
	const before = s.bytes();
	const { shown, after } = await compareOn(s, "team", editSnapshotTab);
	assertDraftOnTeam(shown);
	assert.deepEqual(s.fixture.selectCalls, []);
	assert.equal(profilesPanelFooter(after), '"team" has no saved definition to compare with.');
	assertDraftOnTeam(after);
	assert.match(screenTabLine(after), /team ◉/);
	assert.deepEqual(s.bytes(), before);
	assert.deepEqual(s.binding()?.modelProfiles, s.copy, "the session still runs its snapshot");
	assert.equal(s.binding()?.snapshot, true);
});

test("v on an edited snapshot shows saved → displayed and keeps the draft (#3929)", async (t) => {
	const s = staleSnapshotSession(t, "changed");
	const before = s.bytes();
	s.fixture.answerSelect("Close");
	const { after } = await compareOn(s, "team", editSnapshotTab);
	assert.deepEqual(s.fixture.selectCalls, [[compareTitle("team", "worker: openai/gamma → openai/beta · high"), ["Close"]]]);
	assert.equal(profilesPanelFooter(after), "");
	assertDraftOnTeam(after);
	assert.deepEqual(s.bytes(), before);
	assert.deepEqual(s.binding()?.modelProfiles, s.copy, "the session still runs its snapshot");
	assert.equal(s.binding()?.snapshot, true);
});

test("v on a workflow-only draft shows the orchestrator mode and Controlled Engineering changes (#3929)", async (t) => {
	const s = staleSnapshotSession(t, "changed");
	const before = s.bytes();
	s.fixture.answerSelect("Close");
	const { shown, after } = await compareOn(s, "other", (panel) => {
		panel.handleInput("w");
		panel.handleInput("c");
	});
	assert.deepEqual(s.fixture.selectCalls, [[compareTitle("other", "Orchestrator mode: organic → full-delegation", "Controlled Engineering: off → on"), ["Close"]]]);
	assert.match(shown, /● 2 unsaved/);
	assert.match(after, /● 2 unsaved/);
	assert.equal(selectedProfileTitle(after), "other");
	assert.deepEqual(s.bytes(), before);
});

test("v on a draft with added and removed routes lists both, saved → displayed (#3929)", async (t) => {
	const s = staleSnapshotSession(t, "changed");
	s.writeStore({ team: s.changed, other: { orchestrator: { model: "openai/alpha" } } }, "other");
	const before = s.bytes();
	s.fixture.answerSelect("Close");
	const { after } = await compareOn(s, "other", (panel) => {
		chooseOrchestrator(panel);
		chooseModel(panel, "leave untouched");
		chooseAgent(panel, "worker");
		chooseModel(panel, "beta");
	});
	assert.deepEqual(s.fixture.selectCalls, [[compareTitle("other", "orchestrator: openai/alpha → not set", "worker: not set → openai/beta"), ["Close"]]]);
	assert.match(after, /● 2 unsaved/);
	// Compare keeps the cursor on the worker row (#4034 S3), which screenWorkerRow does not match.
	assert.match(after, /worker\s+openai\/beta/);
	assert.deepEqual(s.bytes(), before);
});

test("v reports a profiles.json that cannot be read, never as a missing definition (#3929)", async (t) => {
	const s = staleSnapshotSession(t, "changed");
	const before = s.bytes();
	const { after } = await compareOn(s, "team", (panel) => {
		editSnapshotTab(panel);
		writeFileSync(s.storePath, "{invalid");
	});
	assert.deepEqual(s.fixture.selectCalls, []);
	assert.ok(flatScreen(after).includes(`"team" was not compared: ${s.storePath} is invalid JSON or not a profiles file; it was left unchanged.`), after);
	assertDraftOnTeam(after);
	assert.deepEqual(s.bytes(), ["{invalid", ...before.slice(1)]);
});

test("Compare does not move the write guard: a change made before it still refuses the next Save (#3852, #3929)", async (t) => {
	const s = staleSnapshotSession(t, "changed");
	const before = s.bytes();
	const meanwhile = { worker: { model: "openai/alpha", thinking: "low" } };
	let during: string | undefined;
	let visits = 0;
	s.fixture.answerSelect("Close");
	s.fixture.onInput((panel) => {
		visits += 1;
		if (visits === 1) {
			showTab(panel, "team");
			// Another session saves "team" while this screen shows the snapshot.
			s.writeStore({ team: meanwhile, other: s.other }, "other");
			during = readFileSync(s.storePath, "utf8");
			return panel.handleInput("v");
		}
		if (visits === 2) return panel.handleInput("s");
		panel.handleInput("\x1b");
	});
	await s.fixture.run("gentle:profiles");
	assert.deepEqual(s.fixture.selectCalls, [[compareTitle("team", "worker: openai/alpha · low → openai/beta"), ["Close"]]], "Compare shows the latest saved version; Save asks nothing because its baseline is still the shown one");
	assert.deepEqual(s.bytes(), [during, ...before.slice(1)], "the other session's change is not overwritten");
	assert.ok(flatScreen(s.fixture.panels.at(-1)!).includes('"team" was changed in another session. Reopened it with the saved values; your edits are still on screen.'));
	assert.deepEqual(s.binding()?.modelProfiles, s.copy);
});

// #4034 S1: an inherit pick on an unset row adds a route without field changes; the count includes it and Save writes it.
test("an inherit pick on an unset row counts as one unsaved change and Save writes it (#4034 S1)", async (t) => {
	const { fixture, storePath, writeStore } = profilesStoreFixture(t);
	const other = { worker: { model: "openai/beta" } };
	writeStore({ team: { orchestrator: { model: "openai/alpha" } }, other }, "other");
	const frames: string[] = [];
	fixture.onInput((panel) => {
		if (frames.length > 0) {
			frames.push(stripAnsi(renderComponent(panel)));
			return panel.handleInput("\x1b");
		}
		showTab(panel, "team");
		chooseAgent(panel, "worker");
		chooseModel(panel, "inherit");
		frames.push(stripAnsi(renderComponent(panel)));
		panel.handleInput("s");
	});
	await fixture.run("gentle:profiles");
	assert.match(frames[0]!, /● 1 unsaved/, "the added route is one unsaved change");
	assert.equal(profilesPanelFooter(frames[1]!), 'Saved "team".', "Save writes it instead of reporting Nothing to save");
	assert.doesNotMatch(frames[1]!, /\bunsaved\b/);
	const store = JSON.parse(readFileSync(storePath, "utf8"));
	assert.deepEqual(store.profiles, { team: { orchestrator: { model: "openai/alpha" }, worker: {} }, other });
	assert.equal(store.active, "other");
	assert.deepEqual(fixture.selectCalls, []);
	assert.deepEqual(fixture.confirmCalls, []);
});

// #4034 S3: closing Compare, from its dialog or with its footer message, reopens the screen on the same row.
for (const kind of ["dialog", "footer"] as const) {
	test(`Compare keeps the selected row when the screen reopens after its ${kind} (#4034 S3)`, async (t) => {
		const s = staleSnapshotSession(t, "changed");
		if (kind === "dialog") s.fixture.answerSelect("Close");
		const { shown, after } = await compareOn(s, kind === "dialog" ? "team" : "other", kind === "dialog" ? editSnapshotTab : (panel) => chooseAgent(panel, "worker"));
		assert.equal(s.fixture.selectCalls.length, kind === "dialog" ? 1 : 0);
		if (kind === "footer") assert.equal(profilesPanelFooter(after), '"other" matches its saved definition.');
		assert.match(shown, /▸ worker\s/);
		assert.match(after, /▸ worker\s/, "the cursor stays on the worker row");
		assert.doesNotMatch(after, /▸ Orchestrator/);
	});
}

test("models screen advertises v compare without displacing navigation (#3929)", () => {
	const wide = renderScreen([], [], [], { width: 160 }).map(stripAnsi).join("\n");
	assert.match(wide, /S save as {2}v compare/);
	const narrow = renderScreen([], [], [], { width: 72 }).map(stripAnsi).join("\n");
	assert.match(narrow, /←→ profile {2}↑↓ agent/);
	assert.doesNotMatch(narrow, /v compare/);
});

test("an Enter binding opens on its profile while another is the default (#2451)", async (t) => {
	const { fixture, writeStore } = profilesStoreFixture(t);
	writeStore({ team: { worker: { model: "openai/alpha" } }, other: { worker: { model: "openai/beta" } } }, "other");
	bindSessionProfile(fixture.sessionId, "team", { worker: { model: "openai/alpha" } });
	const rendered = await openedScreen(fixture);
	assert.match(screenTabLine(rendered), /team ◉(\s|$)/);
	assert.match(screenTabLine(rendered), /other ★(\s|$)/);
	assert.equal(selectedProfileTitle(rendered), "team");
	assert.match(screenWorkerRow(rendered), /openai\/alpha/);
	assert.doesNotMatch(screenWorkerRow(rendered), /openai\/beta/);
});

test("a pin present at startup is the session profile: ◉ and ⌂ on it, rows show its models (#2276)", async (t) => {
	const { fixture, writeStore, writePin, localPinPath } = profilesStoreFixture(t);
	writeStore({ team: { worker: { model: "openai/alpha" } }, other: { worker: { model: "openai/beta" } } }, "team");
	writePin(localPinPath, "other");
	freezeScreenSession(fixture);
	const rendered = await openedScreen(fixture);
	assert.match(screenTabLine(rendered), /other ◉⌂/);
	assert.match(screenTabLine(rendered), /team ★(\s|$)/);
	assert.equal(selectedProfileTitle(rendered), "other");
	assert.match(screenWorkerRow(rendered), /openai\/beta/);
});

test("a session without a profile marks no tab with ◉", async (t) => {
	const { fixture, writeStore } = profilesStoreFixture(t);
	writeStore({ team: { worker: { model: "openai/alpha" } }, other: {} }, undefined);
	freezeScreenSession(fixture);
	const rendered = await openedScreen(fixture);
	assert.doesNotMatch(rendered, /◉|Used in this session/);
	assert.equal(selectedProfileTitle(rendered), "team");
});

test("a frozen profile deleted from profiles.json is named, and no tab carries ◉", async (t) => {
	const { fixture, writeStore } = profilesStoreFixture(t);
	writeStore({ team: { worker: { model: "openai/alpha" } }, other: {} }, "team");
	freezeScreenSession(fixture);
	writeStore({ other: {} }, undefined);
	const rendered = await openedScreen(fixture);
	assert.doesNotMatch(rendered, /◉/);
	assert.match(
		rendered.replace(/\s*│\s*/g, " ").replace(/\s+/g, " "),
		/This session launches with "team", which is no longer in profiles\.json; its launches keep that routing\./,
	);
});

test("From what's running now in a frozen session saves the frozen routing, not the global one or a later pin", async (t) => {
	const { fixture, storePath, settingsPath, writeStore, writeSettings, writePin, localPinPath } = profilesStoreFixture(t);
	writeSettings();
	mkdirSync(fixture.configHome, { recursive: true });
	writeFileSync(fixture.globalPath, `${JSON.stringify({ worker: { model: "openai/gamma" } }, null, 2)}\n`);
	writeStore({ team: { worker: { model: "openai/alpha", thinking: "high" } }, other: { worker: { model: "openai/beta" } } }, "team");
	freezeScreenSession(fixture);
	writePin(localPinPath, "other");
	const before = { models: readFileSync(fixture.globalPath, "utf8"), pin: readFileSync(localPinPath, "utf8"), settings: readFileSync(settingsPath, "utf8") };
	await runProfilesNameAction(fixture, SCREEN_KEYS.newFromLive, "captured");
	const store = JSON.parse(readFileSync(storePath, "utf8"));
	assert.deepEqual(store.profiles, {
		team: { worker: { model: "openai/alpha", thinking: "high" } },
		other: { worker: { model: "openai/beta" } },
		captured: { worker: { model: "openai/alpha", thinking: "high" }, orchestrator: { model: "nan/deepseek-v4-flash", thinking: "high" } },
	});
	assert.equal(store.active, "team");
	assert.deepEqual({ models: readFileSync(fixture.globalPath, "utf8"), pin: readFileSync(localPinPath, "utf8"), settings: readFileSync(settingsPath, "utf8") }, before);
});

test("the subagents.json notice follows whether the session resolves a profile, not the pin", async (t) => {
	const { fixture, writeStore, writePin, localPinPath } = profilesStoreFixture(t);
	writeFileSync(join(fixture.root, ".pi", "subagents.json"), `${JSON.stringify({ model_profiles: { explor: { model: "openai/beta" } } }, null, 2)}\n`);
	writeStore({ team: { worker: { model: "openai/alpha" } } }, "team");
	freezeScreenSession(fixture);
	const frozen = await openedScreen(fixture);
	assert.match(frozen, /Used in this session\./);
	assert.doesNotMatch(frozen, /subagents\.json routes/, "the frozen profile replaces those keys");

	resetFrozenInheritedProfilesForTesting();
	writeStore({ team: { worker: { model: "openai/alpha" } } }, undefined);
	freezeScreenSession(fixture);
	writePin(localPinPath, "team");
	const unfrozen = await openedScreen(fixture);
	assert.match(unfrozen, /Used in this repo\./);
	assert.match(unfrozen, /subagents\.json routes "explor", which no agent matches, so it is ignored\./, "a pin written after the freeze does not replace them");
});

for (const operation of ["restore-routing", "make-default"] as const) {
	test(`${operation} rejects invalid ownership before committing profile state`, async t => {
		const { fixture, storePath, writeStore } = profilesStoreFixture(t);
		const { root, agentHome, globalPath, exportPath } = fixture;
		installPackageAssets(root, false, ["delegation"]);
		const name = "gentle-ai-worker";
		const agent = join(agentHome, "agents", name + ".md");
		const manifest = join(agentHome, "gentle-ai", "managed-assets.json");
		applyModelConfig(root, { [name]: { model: "openai/alpha" } });
		const data = JSON.parse(readFileSync(manifest, "utf8"));
		data.assets["agents/unrelated.md"] = "broken";
		writeFileSync(manifest, JSON.stringify(data));
		const routes = { worker: { model: "openai/beta" } };
		writeStore({ team: routes }); // Make default must clear the omitted packaged worker.
		writeMarkdown(globalPath, JSON.stringify({ [name]: { model: "openai/alpha" } }));
		writeMarkdown(exportPath, JSON.stringify({ kind: "gentle-pi.agent_model_routing", version: 1, agents: { ...routes, [name]: { model: "openai/beta" } } }));
		const snapshot = () => [globalPath, storePath, agent, manifest, join(agentHome, "subagents.json"),
			join(root, ".pi", "agents", "worker.md"), join(root, ".pi", "subagents.json")]
			.map(path => existsSync(path) ? readFileSync(path, "utf8") : undefined);
		const before = snapshot();
		fixture.onConfirm(async () => true);
		if (operation === "make-default") applyOnce(fixture);
		await fixture.run("gentle:profiles", operation === "restore-routing" ? operation : "");
		assert.deepEqual(snapshot(), before);
		assert.match(fixture.notifications.map(n => n.message).join("\n"), /managed-assets.json.*repair/i);
	});
}

test("restore-routing identifies unapplied routes after concurrent refresh without overwriting quarantine", async t => {
	const { fixture } = profilesStoreFixture(t);
	const { root, agentHome, exportPath } = fixture;
	installPackageAssets(root, false, ["delegation"]);
	const path = join(agentHome, "agents", "gentle-ai-worker.md");
	const stale = readFileSync(join(import.meta.dirname, "fixtures/agent-assets/gentle-ai-worker.strict-tdd-era.md"), "utf8");
	writeFileSync(path, stale.replace("  - read", "  - read\n  - mcp"));
	const agents = { "gentle-ai-worker": { model: "openai/beta" }, "absent-clear": {} };
	writeMarkdown(exportPath, JSON.stringify({ kind: "gentle-pi.agent_model_routing", version: 1, agents }));
	fixture.onConfirm(async () => true);
	const read = fs.promises.readFile;
	let reads = 0;
	try {
		t.mock.method(fs.promises, "readFile", async (...args: Parameters<typeof read>) => {
			const result = await read(...args);
			// The first read discovers the name; the second prepares the routing write.
			if (args[0] === path && ++reads === 2) installPackageAssets(root, true, ["delegation"]);
			return result;
		});
		syncBuiltinESMExports();
		await fixture.run("gentle:profiles", "restore-routing");
	} finally {
		t.mock.restoreAll();
		syncBuiltinESMExports();
	}
	assert.match(readFileSync(path, "utf8"), /Quarantined MCP selectors: mcp/);
	const report = fixture.notifications.at(-1)!;
	assert.equal(report.severity, "warning");
	assert.match(report.message, /pending.*gentle-ai-worker/i);
	assert.match(report.message, /pending.*absent-clear/i);
	assert.match(report.message, /restore-routing/);
	await fixture.run("gentle:profiles", "restore-routing");
	assert.match(readFileSync(path, "utf8"), /model: openai\/beta/);
	assert.match(readFileSync(path, "utf8"), /Quarantined MCP selectors: mcp/);
});

test("a concurrent refresh during rollback reports pending routes and preserves quarantine", async t => {
	const { fixture, writeStore, settingsPath, storePath } = profilesStoreFixture(t);
	const { root, agentHome, globalPath } = fixture;
	installPackageAssets(root, false, ["delegation"]);
	const path = join(agentHome, "agents", "gentle-ai-worker.md");
	const stale = readFileSync(join(import.meta.dirname, "fixtures/agent-assets/gentle-ai-worker.strict-tdd-era.md"), "utf8");
	writeFileSync(path, stale.replace("  - read", "  - read\n  - mcp"));
	writeFileSync(settingsPath, "{");
	const old = { "gentle-ai-worker": { model: "openai/alpha" } };
	writeStore({ team: { orchestrator: { model: "nan/glm5.3" }, worker: { model: "openai/beta" } }, old }, "old");
	const later = join(root, ".pi", "agents", "worker.md");
	const read = fs.promises.readFile;
	let reads = 0;
	try {
		t.mock.method(fs.promises, "readFile", async (...args: Parameters<typeof read>) => {
			const result = await read(...args);
			// Rollback discovers the omitted routes, enumerates agents, then reads the routing snapshot.
			if (args[0] === path && existsSync(globalPath) && readFileSync(globalPath, "utf8").includes("openai/alpha")
				&& ++reads === 3) installPackageAssets(root, true, ["delegation"]);
			return result;
		});
		syncBuiltinESMExports();
		fixture.onConfirm(async () => true);
		applyOnce(fixture);
		await fixture.run("gentle:profiles");
	} finally {
		t.mock.restoreAll();
		syncBuiltinESMExports();
	}
	assert.match(readFileSync(path, "utf8"), /Quarantined MCP selectors: mcp/);
	assert.equal(readValidProfilesStore(storePath).active, "old");
	assert.match(readFileSync(later, "utf8"), /model: openai\/beta/);
	const warning = fixture.notifications.find(n => n.message.includes("Restored:"))!;
	assert.equal(warning.severity, "warning");
	assert.match(warning.message, /pending.*gentle-ai-worker.*\bworker\b/i);
	assert.match(warning.message, /reapply.*gentle:profiles/i);
	applyOnce(fixture, "old");
	await fixture.run("gentle:profiles");
	assert.match(readFileSync(path, "utf8"), /model: openai\/alpha/);
	assert.match(readFileSync(path, "utf8"), /Quarantined MCP selectors: mcp/);
	assert.doesNotMatch(readFileSync(later, "utf8"), /model: openai\/beta/);
});

test("make-default refuses an unverifiable rollback before publishing any routes", async t => {
	const { fixture, writeStore, settingsPath, storePath } = profilesStoreFixture(t);
	const { root, agentHome, globalPath } = fixture;
	installPackageAssets(root, false, ["delegation"]);
	const manifest = join(agentHome, "gentle-ai", "managed-assets.json");
	const data = JSON.parse(readFileSync(manifest, "utf8"));
	data.assets["agents/unrelated.md"] = "broken";
	writeFileSync(manifest, JSON.stringify(data));
	writeFileSync(settingsPath, "{");
	const old = { "gentle-ai-worker": { model: "openai/alpha" } };
	writeStore({ team: { orchestrator: { model: "nan/glm5.3" }, worker: { model: "openai/beta" } }, old }, "old");
	writeMarkdown(globalPath, JSON.stringify(old));
	const files = [storePath, globalPath, join(root, ".pi", "agents", "worker.md"), join(root, ".pi", "subagents.json")];
	const snapshot = () => files.map(path => existsSync(path) ? readFileSync(path, "utf8") : undefined);
	const before = snapshot();
	fixture.onConfirm(async () => true);
	applyOnce(fixture);
	await fixture.run("gentle:profiles");
	assert.deepEqual(snapshot(), before);
	assert.match(fixture.notifications.map(n => n.message).join("\n"), /managed-assets.json.*repair/i);
});

test("restore-routing still applies unrelated project routes with invalid package ownership", async t => {
	const { fixture } = profilesStoreFixture(t);
	installPackageAssets(fixture.root, false, ["delegation"]);
	writeFileSync(join(fixture.agentHome, "gentle-ai", "managed-assets.json"), "{");
	const agents = { worker: { model: "openai/beta" } };
	writeMarkdown(fixture.exportPath, JSON.stringify({ kind: "gentle-pi.agent_model_routing", version: 1, agents }));
	fixture.onConfirm(async () => true);
	await fixture.run("gentle:profiles", "restore-routing");
	assert.deepEqual(JSON.parse(readFileSync(fixture.globalPath, "utf8")), agents);
	assert.match(readFileSync(join(fixture.root, ".pi", "agents", "worker.md"), "utf8"), /model: openai\/beta/);
});

test("file operations are subcommands: profiles restore-routing, export and import, and usage for anything else", async (t) => {
	const { fixture, storePath, writeStore } = profilesStoreFixture(t);
	writeStore({ team: { worker: { model: "openai/alpha", thinking: "high" } } }, "team");

	// /gentle:profiles restore-routing: confirm, then write models.json and materialize it.
	writeMarkdown(fixture.exportPath, `${JSON.stringify({ kind: "gentle-pi.agent_model_routing", version: 1, agents: { worker: { model: "openai/beta", thinking: "low" } } }, null, 2)}\n`);
	fixture.onConfirm(async () => false);
	await fixture.run("gentle:profiles", "restore-routing");
	assert.equal(existsSync(fixture.globalPath), false, "a declined restore writes nothing");
	fixture.onConfirm(async () => true);
	await fixture.run("gentle:profiles", "restore-routing");
	assert.deepEqual(JSON.parse(readFileSync(fixture.globalPath, "utf8")).worker, { model: "openai/beta", thinking: "low" });
	assert.match(fixture.notifications.at(-1)?.message ?? "", /restored global model config/);
	assert.match(readFileSync(join(fixture.root, ".pi", "agents", "worker.md"), "utf8"), /model: openai\/beta/);

	// /gentle:profiles export-routing writes the saved routing, not a profile.
	await fixture.run("gentle:profiles", "export-routing");
	assert.deepEqual(JSON.parse(readFileSync(fixture.exportPath, "utf8")).agents, { worker: { model: "openai/beta", thinking: "low" } });
	assert.match(fixture.notifications.at(-1)?.message ?? "", /exported 1 saved model routing entry/);

	// /gentle:profiles export <name> then import it back over a changed store.
	await fixture.run("gentle:profiles", "export team");
	const exportFile = join(fixture.configHome, "profiles.export.json");
	assert.ok(existsSync(exportFile));
	assert.match(fixture.notifications.at(-1)?.message ?? "", /exported profile "team"/);
	writeStore({ team: { worker: { model: "openai/gamma" } } }, "team");
	await fixture.run("gentle:profiles", "import");
	assert.deepEqual(JSON.parse(readFileSync(storePath, "utf8")).profiles.team, { worker: { model: "openai/alpha", thinking: "high" } }, "import replaces after confirmation");

	for (const args of ["export", "export ghost", "publish", "frobnicate", "restore", "export-routing extra"]) {
		await fixture.run("gentle:profiles", args);
		assert.match(fixture.notifications.at(-1)?.message ?? "", /Usage: \/gentle:profiles \[export <name> \| import \| publish <name> \| export-routing \| restore-routing \| clear\]/, args);
	}
	assert.equal(fixture.panelVisits(), 0, "no subcommand opens the screen");
});

test("gentle:models is gone: gentle:profiles is the only models and profiles command", () => {
	const commands = new Map<string, { description?: string }>();
	createGentleAiExtension({ nativeReviewCli: null })({
		on() {},
		registerTool() {},
		registerCommand(name: string, command: { description?: string }) { commands.set(name, command); },
	} as unknown as ExtensionAPI);
	assert.equal(commands.has("gentle:models"), false);
	assert.match(commands.get("gentle:profiles")?.description ?? "", /export-routing, restore-routing/);
	for (const [name, command] of commands) {
		assert.doesNotMatch(command.description ?? "", /gentle:models/, name);
	}
});

test("gentle:profiles still opens the screen and keeps export <name>, import, and publish <name>", async (t) => {
	const { fixture, storePath, repoPinPath, writeStore } = profilesStoreFixture(t);
	writeStore({ team: { worker: { model: "openai/alpha" } } }, "team");
	fixture.onInput((panel) => {
		assert.equal(shownProfile(panel), "team");
		panel.handleInput("\x1b");
	});
	await fixture.run("gentle:profiles");
	assert.equal(fixture.panelVisits(), 1);
	await fixture.run("gentle:profiles", "export team");
	assert.match(fixture.notifications.at(-1)?.message ?? "", /exported profile "team"/);
	writeStore({ team: { worker: { model: "openai/gamma" } } }, "team");
	await fixture.run("gentle:profiles", "import");
	assert.deepEqual(JSON.parse(readFileSync(storePath, "utf8")).profiles.team, { worker: { model: "openai/alpha" } });
	await fixture.run("gentle:profiles", "publish team");
	assert.equal(JSON.parse(readFileSync(repoPinPath, "utf8")).profile, "team");
	assert.equal(fixture.panelVisits(), 1, "subcommands open no screen");
});

test("switching profile tabs redraws in place: the overlay never closes and reopens", async (t) => {
	const { fixture, storePath, writeStore } = profilesStoreFixture(t);
	writeStore({
		team: { worker: { model: "openai/alpha" } },
		other: { worker: { model: "openai/beta", thinking: "high" } },
	}, "team");
	const original = readFileSync(storePath, "utf8");
	fixture.onInput((panel) => {
		panel.handleInput(RIGHT_KEY);
		assert.equal(shownProfile(panel), "other");
		assert.match(stripAnsi(renderComponent(panel)), /worker\s+openai\/beta\s+high/);
		chooseAgent(panel, "worker");
		chooseModel(panel, "alpha");
		panel.handleInput("\x1b[D");
		assert.equal(shownProfile(panel), "team");
		assert.doesNotMatch(stripAnsi(renderComponent(panel)), /unsaved/);
		panel.handleInput(RIGHT_KEY);
		const frame = stripAnsi(renderComponent(panel));
		assert.match(frame, /worker\s+openai\/alpha\s+high/);
		assert.match(frame, /● 1 unsaved/);
		panel.handleInput("\x1b");
	});
	await fixture.run("gentle:profiles");
	assert.equal(fixture.panelVisits(), 1, "a tab switch keeps the one overlay on screen");
	assert.equal(readFileSync(storePath, "utf8"), original);
});

test("models screen edits each agent's fallback chain: f opens it, f adds, e sets effort, shift+↑ moves, x removes", () => {
	const saved = new Map<string, Array<{ model: string; thinking?: string }>>();
	const writes: string[] = [];
	const fallbacks = {
		chain: (profile: string, key: string) => saved.get(`${profile}:${key}`) ?? [],
		save: (profile: string, key: string, chain: ReadonlyArray<{ model: string; thinking?: string }>) => {
			saved.set(`${profile}:${key}`, chain.map((step) => ({ ...step })));
			writes.push(`${key}=${chain.map((step) => step.model + (step.thinking ? `:${step.thinking}` : "")).join(",")}`);
			return undefined;
		},
	};
	const down = "\x1b[B";
	const right = "\x1b[C";
	const shiftUp = "\x1b[1;2A";
	const lines = __testing.routingTablePanel(screenConfig(), SCREEN_MODELS, SCREEN_AGENTS, 100, undefined, 30,
		[down, down, "f", "f", "\r", "f", "\r", "e", right, right, right, "\r", shiftUp, "x", "\x1b"], [], [],
		{ file: screenFile(), sessionBoundName: "current", fallbacks } as never);
	assert.deepEqual(writes, [
		"gentle-ai-explore=nan/glm5.3",
		"gentle-ai-explore=nan/glm5.3,openai/gpt-5.5",
		"gentle-ai-explore=nan/glm5.3,openai/gpt-5.5:low",
		"gentle-ai-explore=openai/gpt-5.5:low,nan/glm5.3",
		"gentle-ai-explore=nan/glm5.3",
	], "the agent's own model and models already in the chain are not offered");
	const plain = lines.map(stripAnsi).join("\n");
	assert.match(plain, /gentle-ai-explore\s+nan\/deepseek-v4-flash\s+high\s+↪ nan\/glm5\.3/, "the row shows its chain");
	assert.match(plain, /f fallbacks/, "the key is advertised");
});

test("models screen fallback card explains itself and the * chain belongs to the every-agent row", () => {
	const saved = new Map<string, Array<{ model: string }>>([["current:*", [{ model: "openai/gpt-5.5" }]]]);
	const fallbacks = { chain: (profile: string, key: string) => saved.get(`${profile}:${key}`) ?? [], save: () => undefined };
	const card = __testing.routingTablePanel(screenConfig(), SCREEN_MODELS, SCREEN_AGENTS, 100, undefined, 30, ["\x1b[B", "f"], [], [], { file: screenFile(), sessionBoundName: "current", fallbacks } as never).map(stripAnsi).join("\n");
	assert.match(card, /Fallbacks for every agent/);
	assert.match(card, /1\. openai\/gpt-5\.5/);
	assert.match(card, /used in order when the model runs out or keeps failing/i);
	assert.match(card, /f add · e effort · shift\+↑↓ move · x remove · esc back/);
	const failing = { chain: () => [], save: () => "profile-fallbacks.json is malformed; fix or remove it first." };
	const refused = __testing.routingTablePanel(screenConfig(), SCREEN_MODELS, SCREEN_AGENTS, 100, undefined, 30, ["\x1b[B", "\x1b[B", "f", "f", "\r"], [], [], { file: screenFile(), sessionBoundName: "current", fallbacks: failing } as never).map(stripAnsi).join("\n");
	assert.match(refused, /malformed; fix or remove it first/, "a refused write is reported, not hidden");
});

test("models screen keeps ↑↓ agent at 72 columns; the fallbacks key yields first", () => {
	const plain = renderScreen([], [], [], { width: 72 }).map(stripAnsi).join("\n");
	assert.match(plain, /↑↓ agent/);
});

test("a rejected reorder keeps the fallback cursor inside the reloaded list", () => {
	const steps = [{ model: "one/a" }, { model: "two/b" }];
	let saves = 0;
	const fallbacks = {
		chain: () => steps,
		save: () => {
			saves++;
			steps.pop();
			return "Fallback chain changed on disk.";
		},
	};
	const down = "\x1b[B", shiftUp = "\x1b[1;2A";
	const lines = __testing.routingTablePanel(screenConfig(), SCREEN_MODELS, SCREEN_AGENTS, 100, undefined, 30,
		[down, down, "f", down, shiftUp, shiftUp], [], [],
		{ file: screenFile(), sessionBoundName: "current", fallbacks } as never);
	assert.equal(saves, 1);
	assert.deepEqual(steps, [{ model: "one/a" }]);
	assert.match(lines.map(stripAnsi).join("\n"), /Fallback chain changed on disk/);
});

test("a stale panel cannot restore a removed reviewer fallback by reordering the chain", () => {
	const home = mkdtempSync(join(tmpdir(), "fallbacks-stale-"));
	try {
		writeFileSync(join(home, "profiles.json"), JSON.stringify({ kind: "gentle-pi.agent_model_profiles", version: 1, active: "home", profiles: { home: {} } }));
		const role = "review-risk";
		const first = __testing.fileRoutingFallbacks(home);
		const a = { model: "one/a" }, b = { model: "two/b" };
		assert.equal(first.save("home", role, [a, b]), undefined);
		const second = __testing.fileRoutingFallbacks(home);
		const reordered = [...second.chain("home", role)].reverse();
		assert.equal(first.save("home", role, [b]), undefined);
		assert.match(second.save("home", role, reordered) ?? "", /changed.*reload/i);
		assert.deepEqual(second.chain("home", role), [b]);
		assert.deepEqual(__testing.fileRoutingFallbacks(home).chain("home", role), [b]);
		assert.equal(first.save("home", "*", [a]), undefined);
		assert.equal(second.save("home", role, [b, a]), undefined);
		assert.deepEqual(__testing.fileRoutingFallbacks(home).chain("home", role), [b, a]);
		assert.deepEqual(__testing.fileRoutingFallbacks(home).chain("home", "*"), [a]);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("fallback chains are saved only for profiles that exist on disk", () => {
	const home = mkdtempSync(join(tmpdir(), "fallbacks-saved-only-"));
	try {
		writeFileSync(join(home, "profiles.json"), JSON.stringify({ kind: "gentle-pi.agent_model_profiles", version: 1, active: "home", profiles: { home: {} } }));
		const fallbacks = __testing.fileRoutingFallbacks(home);
		assert.match(fallbacks.save("draft", "*", [{ model: "openai/gpt-5.5" }]) ?? "", /Save the profile first/);
		assert.equal(existsSync(join(home, "profile-fallbacks.json")), false, "nothing is written for an unsaved profile");
		assert.equal(fallbacks.save("home", "*", [{ model: "openai/gpt-5.5" }]), undefined);
		assert.deepEqual(fallbacks.chain("home", "*"), [{ model: "openai/gpt-5.5" }]);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("Make default refuses a profile another session deleted before asking to confirm, keeping the edits (#4036)", async (t) => {
	const edited = { worker: { model: "openai/edited" } };
	const { storePath, afterOther, screens, confirms, reopened } = await staleProfilesScreen(t, {
		profiles: { team: staleTeamBefore, old: {} },
		active: "old",
		shown: "team",
		other: (writeStore) => writeStore({ old: {} }, "old"),
		actions: [{ type: "apply-global", name: "team", config: edited }],
		defaultChoice: saveAndDefault,
	});
	assert.equal(confirms, 0);
	assert.equal(readFileSync(storePath, "utf8"), afterOther);
	assert.ok((screens[1] ?? "").includes(staleTeamDeleted), screens[1]);
	assert.deepEqual(storedProfile(reopened[1]?.config), edited);
});
