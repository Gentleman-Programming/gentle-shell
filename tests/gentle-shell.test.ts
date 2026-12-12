import assert from "node:assert/strict";
import { execFileSync, execFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, afterEach, type TestContext } from "node:test";
import { initTheme, type ExtensionAPI, type ExtensionContext, type SlashCommandInfo, type SourceInfo } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, matchesKey, stripTerminalSequences as stripAnsi, TuiAltScreen, TuiMainScreen, VStack, visibleWidth, type Terminal, type TUI, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { renderLayoutFrame, type LayoutBox } from "@earendil-works/pi-tui/dist/layout.js";
import installGentleShell, { backgroundChangeRefreshesSettled, buildShellBarModel, createFooterStatusMemo, createActiveProfileReader, changesShortcut, devBinaryCard, extractQueuedText, fetchCodexUsage, fetchNanUsage, loadFileDiff, shellGitRunner, openInExternalEditor, usageShortcut, GentlePromptEditor } from "../extensions/gentle-shell.ts";
import { PROFILES_OPEN_EVENT } from "../lib/profiles-open-request.ts";
import { CODEX_USAGE_URL, NAN_QUOTA_URL, USAGE_SOURCE_EVENT, USAGE_SOURCE_SCHEMA } from "../lib/shell-usage.ts";
import { bindSessionProfile, clearSessionProfileBinding, resetSessionProfileBindingsForTesting } from "../lib/session-profile-binding.ts";
import { createVimEditorAdapter, isAuditedPiEditorVersion } from "../lib/vim-editor-adapter.ts";
import { readFrozenInheritedProfile, resetFrozenInheritedProfilesForTesting } from "../lib/session-profile-freeze.ts";

isolateProcessConfigHome();

// Fixture sessions share ids across tests; the inherited-profile freeze is
// process state keyed by session id (gentle-shell#1064 slice 3b-ii).
afterEach(() => resetFrozenInheritedProfilesForTesting());
import { buildCommandPaletteGroups } from "../lib/command-palette-catalog.ts";
import { CHANGE_STATUS, DIFF_MAX_BYTES, DIFF_MAX_LINES, DIFF_TOO_LARGE } from "../lib/shell-changes.ts";
import { isolateProcessConfigHome } from "./isolated-config-home.ts";
import { sidebarPart, sidebarState, type SidebarRail } from "../lib/shell-sidebar.ts";
import { installSidebar } from "../lib/shell-sidebar-layout.ts";
import { renderTodoCard } from "../lib/shell-todo.ts";
import { renderShellBar, type ShellBarTheme } from "../lib/shell-bar.ts";
import { createGentleAiExtension } from "../extensions/gentle-ai.ts";
import { decodeReviewStatusV3 } from "../lib/review-integration-v2.ts";
import { REVIEW_SIDEBAR_EVENT } from "../lib/review-sidebar-state.ts";
import { isJobsSidebarSnapshot } from "../lib/jobs-sidebar-state.ts";
import type { NativeReviewCli } from "../lib/native-review-cli.ts";
import { chromeSurface, setChromeSurface } from "../lib/shell-panel.ts";
import { DEFAULT_VISUAL_SETTINGS, DENSITY, VISUAL_PRESET, VISUAL_SCHEMA, resolveVisualSettings, visualPresetOf, writeVisualSettings } from "../lib/visual-customization-policy.ts";
import { resolveAnimationPolicy } from "../lib/animation-policy.ts";
import { resolveVimPolicy, writeVimPolicy } from "../lib/vim-policy.ts";
import { resolveHistoryCapturePolicy, writeHistoryCapturePolicy } from "../lib/history-capture-policy.ts";
import { resolveTpsSettings } from "../lib/tps-policy.ts";
import { HERDR_TASK_SUMMARY_CHANGED, resolveHerdrTaskSummarySettings, writeHerdrTaskSummarySettings } from "../lib/herdr-task-summary-policy.ts";
import { setBundledInstallForTesting } from "../lib/gentle-shell-bundled.ts";
import { readBannerConfig } from "../extensions/startup-banner.ts";
import { listVisualProfiles, saveVisualProfile } from "../lib/visual-profiles.ts";
import { oddPhaseRegistry } from "../lib/odd-phase.ts";
import { CARD_STYLE, cardStyle, setCardStyle } from "../lib/shell-card.ts";
import { resolveCardStyle, writeCardStyle } from "../lib/card-style-policy.ts";
import { CARD_CONTENT, cardContent, resolveCardContent, setCardContent, writeCardContent } from "../lib/card-content-policy.ts";
import { claimNotificationOwner } from "../lib/notification-service.ts";
import { DEFAULT_NOTIFICATION_SETTINGS } from "../lib/notification-policy.ts";
import { SUPER_YOLO_STATUS_TEXT, yoloBannerContent } from "../lib/yolo-session-policy.ts";
import { statusV9 } from "./support/status-v9.ts";


// Vim fixtures claim the installed pi-tui release, which the adapter gate
// verifies against imported metadata; the open devDependency range is policy.
const INSTALLED_PI = (createRequire(import.meta.url)("@earendil-works/pi-tui/package.json") as { version: string }).version;

// The Gentle Shell extension wires the pure bar renderer into pi's footer
// slot. These tests drive it with a fake ExtensionAPI and context.

initTheme("dark");

const resolveWorktree = (path: string) => ({ root: path.startsWith("/repo") || path === "." ? "/repo" : path, commonDir: "/clone/git" });
// Without GENTLE_PI_CONFIG_HOME the extension reads ~/.pi/gentle-ai, so a
// developer's persisted preferences (for example /gentle:vim on) would leak into
// tests. Each instance gets a fresh empty config home unless the test owns one.
const isolatedConfigHomes: string[] = [];
after(() => { for (const home of isolatedConfigHomes) rmSync(home, { recursive: true, force: true }); });
function isolatedEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	if (env.GENTLE_PI_CONFIG_HOME !== undefined) return env;
	const home = mkdtempSync(join(tmpdir(), "gentle-shell-config-"));
	isolatedConfigHomes.push(home);
	return { ...env, GENTLE_PI_CONFIG_HOME: home };
}
const gentleShell: typeof installGentleShell = (pi, env, deps) => installGentleShell(pi, isolatedEnv(env), { resolveWorktree, gitRunner: (cwd) => async (args) => pi.exec("git", ["-C", cwd, ...args], { timeout: 5000 }), rootExists: () => true, ...deps });

const plainTheme = {
	fg(_color: string, value: string) {
		return value;
	},
	bold(value: string) {
		return value;
	},
	bg(_color: string, value: string) {
		return value;
	},
	getBgAnsi() {
		return "";
	},
} satisfies ShellBarTheme & { bg(color: string, value: string): string; getBgAnsi(): string };

interface FakeUi {
	footerFactory: unknown;
	editorFactory: unknown;
	widgets: Map<string, unknown>;
	widgetSets: number;
	workingVisible: boolean | undefined;
	notices: string[];
	overlay: unknown;
	overlayView: { render(width: number): string[]; handleInput(data: string): void } | undefined;
	closeOverlay: (() => void) | undefined;
	customOptions?: unknown[];
}

interface GitScript {
	numstat: string;
	porcelain: string;
}

interface CommandRegistration {
	description?: string;
	handler: (args: string, ctx: ExtensionContext) => Promise<void>;
}

interface ShortcutRegistration {
	handler: (ctx: ExtensionContext) => Promise<void>;
}

type MessageRenderer = (message: { customType: string; content: unknown }, options: { expanded: boolean }, theme: unknown) => { render(width: number): string[] };
const renderers = new Map<string, MessageRenderer>();

const FAKE_SOURCE_INFO: SourceInfo = { path: "extensions/gentle-shell.ts", source: "gentle-shell", scope: "project", origin: "top-level" };

const DEFAULT_COMMANDS: SlashCommandInfo[] = [
	{ name: "gentle:profiles", description: "Configure models", source: "extension", sourceInfo: FAKE_SOURCE_INFO },
	{ name: "gentle:changes", description: "Browse changes", source: "extension", sourceInfo: FAKE_SOURCE_INFO },
	{ name: "gentle:status", description: "Show Gentle AI status", source: "extension", sourceInfo: FAKE_SOURCE_INFO },
	{ name: "skill-registry:refresh", description: "Regenerate the skill registry", source: "extension", sourceInfo: FAKE_SOURCE_INFO },
	{ name: "gentle:commands", description: "Open the command palette", source: "extension", sourceInfo: FAKE_SOURCE_INFO },
	{ name: "gentle:not-in-catalog", description: "Not a curated command", source: "extension", sourceInfo: FAKE_SOURCE_INFO },
	{ name: "skill:foo", description: "A skill", source: "skill", sourceInfo: FAKE_SOURCE_INFO },
];

function fakePi(script: GitScript[] = [{ numstat: "", porcelain: "" }], commandsList: SlashCommandInfo[] = DEFAULT_COMMANDS) {
	const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
	const commands = new Map<string, CommandRegistration>();
	const shortcuts = new Map<string, ShortcutRegistration>();
	const git: string[][] = [];
	let entries: unknown[] = [];
	const sentMessages: Array<{ content: string; options?: { deliverAs?: "steer" | "followUp"; expandPromptTemplates?: boolean } }> = [];
	const tools = new Map<string, { renderShell?: string; execute(id: string, params: unknown, signal: undefined, update: undefined, ctx: ExtensionContext): Promise<unknown> }>();
	const listeners = new Map<string, (data: unknown) => void>();
	let round = 0;
	const pi = {
		on(event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) {
			handlers.set(event, [...(handlers.get(event) ?? []), (payload, ctx) => {
				entries = ctx.sessionManager.getEntries();
				return handler(payload, ctx);
			}]);
		},
		appendEntry(customType: string, data: unknown) { entries.push({ type: "custom", customType, data }); },
		events: { on(name: string, fn: (data: unknown) => void) { listeners.set(name, fn); return () => listeners.delete(name); }, emit(name: string, data: unknown) { listeners.get(name)?.(data); } },
		registerTool(tool: { name: string }) { tools.set(tool.name, tool as never); },
		registerCommand(name: string, registration: CommandRegistration) {
			commands.set(name, registration);
		},
		registerShortcut(key: string, registration: ShortcutRegistration) {
			shortcuts.set(key, registration);
		},
		registerMessageRenderer(type: string, renderer: MessageRenderer) {
			renderers.set(type, renderer);
		},
		getThinkingLevel() {
			return "medium";
		},
		getCommands() {
			return commandsList;
		},
		sendUserMessage(content: string, options?: { deliverAs?: "steer" | "followUp"; expandPromptTemplates?: boolean }) {
			sentMessages.push({ content, options });
		},
		async exec(_command: string, args: string[]) {
			git.push(args);
			if (args.includes("worktree")) return { stdout: "worktree /repo\0branch refs/heads/main\0\0", stderr: "", code: 0, killed: false };
			// Roots outside the worktree list read as a detached HEAD.
			if (args.includes("symbolic-ref")) return { stdout: "", stderr: "", code: 1, killed: false };
			// The unborn-HEAD ask is cheap metadata, not a scan round: the script
			// models one numstat+porcelain pair per round, exactly like real Git.
			if (args.includes("rev-parse")) return { stdout: "", stderr: "", code: 0, killed: false };
			const isNumstat = args.includes("diff");
			const step = script[Math.min(isNumstat ? round : round++, script.length - 1)];
			return { stdout: isNumstat ? step.numstat : step.porcelain, stderr: "", code: 0, killed: false };
		},
	} as unknown as ExtensionAPI;
	return { pi, handlers, git, commands, shortcuts, tools, sentMessages };
}

async function fire(handlers: Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>, event: string, ctx: ExtensionContext): Promise<void> {
	for (const handler of handlers.get(event) ?? []) await handler({}, ctx);
}

function fakeContext(options: { cwd?: string; theme?: typeof plainTheme & { getBgAnsi?(): string }; hasUI?: boolean; entries?: unknown[]; oauth?: boolean; pending?: boolean; idle?: boolean; editorFactory?: unknown; token?: string; select?: (title: string, options: string[]) => Promise<string | undefined> } = {}): { ctx: ExtensionContext; ui: FakeUi; overlayReady: Promise<void> } {
	const ui: FakeUi = { footerFactory: undefined, editorFactory: options.editorFactory, widgets: new Map(), widgetSets: 0, workingVisible: undefined, notices: [], overlay: undefined, overlayView: undefined, closeOverlay: undefined, customOptions: [] };
	let resolveOverlay: () => void;
	const overlayReady = new Promise<void>((resolve) => { resolveOverlay = resolve; });
	const entries = options.entries ?? [];
	const cwd = options.cwd ?? "/repo";
	const ctx = {
		hasUI: options.hasUI ?? true,
		mode: "tui",
		hasPendingMessages: () => options.pending ?? false,
		isIdle: () => options.idle ?? true,
		cwd,
		model: { id: "gpt-5.5", provider: "openai-codex", reasoning: true, contextWindow: 272_000 },
		sessionManager: {
			getCwd: () => cwd,
			getSessionName: () => "Release notes",
			getEntries: () => entries,
			getSessionId: () => "shell-session",
		},
		modelRegistry: { isUsingOAuth: () => options.oauth ?? true, getApiKeyForProvider: async () => options.token },
		getContextUsage: () => ({ tokens: 122_400, contextWindow: 272_000, percent: 45 }),
		ui: {
			theme: options.theme ?? plainTheme,
			getAllThemes: () => [{ name: "dark", path: undefined }, { name: "light", path: undefined }],
			getTheme: (name: string) => name === "dark" || name === "light" ? { name } : undefined,
			setTheme: (name: string) => ({ success: name === "dark" || name === "light" }),
			// Added only when requested: an absent select keeps the no-menu fallback
			// that every pre-existing test relies on.
			...(options.select ? { select: options.select } : {}),
			setFooter(factory: unknown) {
				ui.footerFactory = factory;
			},
			setEditorComponent(factory: unknown) {
				ui.editorFactory = factory;
			},
			getEditorComponent() {
				return ui.editorFactory;
			},
			setWidget(key: string, content: unknown) {
				ui.widgetSets += 1;
				if (content === undefined) ui.widgets.delete(key);
				else ui.widgets.set(key, content);
			},
			notify(message: string) {
				ui.notices.push(message);
			},
			setWorkingVisible(visible: boolean) {
				ui.workingVisible = visible;
			},
			// Generic over the result type: real callers resolve `custom` with
			// whatever their `done` callback is given (see ExtensionUIContext.custom
			// in pi-coding-agent), not always null. `closeOverlay` stays a
			// null-resolving escape hatch for tests that only need to end the wait.
			custom<T>(factory: (tui: unknown, theme: unknown, keybindings: unknown, done: (value: T) => void) => { render(width: number): string[]; handleInput(data: string): void }, options?: unknown) {
				ui.overlay = factory;
				ui.customOptions?.push(options);
				return new Promise<T | null>((resolve) => {
					ui.closeOverlay = () => resolve(null);
					// An identity bg mock hides focused rows; omit it so overlay navigation
					// remains inspectable through Commands' ▸ fallback.
					ui.overlayView = factory(fakeTui, { ...plainTheme, bg: undefined }, fakeKeybindings, (value: T) => resolve(value));
					resolveOverlay();
				});
			},
		},
	} as unknown as ExtensionContext;
	return { ctx, ui, overlayReady };
}

function assistantEntry(usage: { input: number; output: number; cost: number }) {
	return {
		type: "message",
		message: {
			role: "assistant",
			usage: { input: usage.input, output: usage.output, cacheRead: 0, cacheWrite: 0, cost: { total: usage.cost } },
		},
	};
}

test("buildShellBarModel reads session, model, and footer data", () => {
	const { pi } = fakePi();
	const { ctx } = fakeContext({
		entries: [assistantEntry({ input: 1000, output: 200, cost: 0.5 }), assistantEntry({ input: 500, output: 100, cost: 0.25 }), { type: "message", message: { role: "user" } }],
	});
	const footerData = {
		getGitBranch: () => "main",
		getExtensionStatuses: () => new Map([["mcp", "MCP: 3 servers enabled"]]),
		getAvailableProviderCount: () => 1,
		onBranchChange: () => () => {},
	};
	const built = buildShellBarModel(pi, ctx, footerData, { home: "/home/alan" });
	assert.equal(built.cwd, "/repo");
	assert.equal(built.branch, "main");
	assert.equal(built.sessionName, "Release notes");
	assert.equal(built.modelId, "gpt-5.5");
	assert.equal(built.effort, "medium");
	assert.equal(built.contextPercent, 45);
	assert.equal(built.costTotal, 0.75);
	assert.equal(built.subscription, true);
	assert.deepEqual(built.statuses, ["MCP: 3 servers enabled"]);
});

test("buildShellBarModel shortens the home directory and hides effort for non-reasoning models", () => {
	const { pi } = fakePi();
	const { ctx } = fakeContext();
	(ctx as unknown as { model: { reasoning: boolean } }).model.reasoning = false;
	(ctx.sessionManager as unknown as { getCwd: () => string }).getCwd = () => "/home/alan/work/gentle-pi";
	const footerData = {
		getGitBranch: () => null,
		getExtensionStatuses: () => new Map(),
		getAvailableProviderCount: () => 1,
		onBranchChange: () => () => {},
	};
	const built = buildShellBarModel(pi, ctx, footerData, { home: "/home/alan" });
	assert.equal(built.cwd, "~/work/gentle-pi");
	assert.equal(built.effort, undefined);
	assert.equal(built.branch, null);
});

test("the context gauge uses the active model's reserve, then the ordinary reserve, then Pi's default", () => {
	const { pi } = fakePi();
	const { ctx } = fakeContext();
	const model = ctx.model!;
	ctx.getContextUsage = () => ({ contextWindow: 1_048_576, tokens: 524_288, percent: 50 });
	Object.assign(ctx.sessionManager, { getLeafId: () => "same-leaf" });
	let compaction: ReturnType<ExtensionAPI["getSettings"]>["compaction"] = {
		reserveTokens: 209_715,
		modelOverrides: { [`${model.provider}/${model.id}`]: { reserveTokens: 419_430 } },
	};
	pi.getSettings = () => ({ compaction });
	const memo = createFooterStatusMemo({
		pi, ctx, footerData: { getGitBranch: () => null, getExtensionStatuses: () => new Map(),
			getAvailableProviderCount: () => 1, onBranchChange: () => () => {} },
		usage: () => undefined, profile: () => undefined, jobs: () => undefined, review: () => undefined,
		tracker: () => ({ model: { files: [], added: 0, deleted: 0, digest: "empty" } as never, unbornRoots: [] }),
		visualSettings: () => undefined, cardStyle: () => undefined,
	});
	const context = () => renderShellBar(memo.model(), plainTheme, 160)[0].split(" ⟡ ").find(segment => segment.startsWith("ctx "));
	assert.equal(context(), "ctx ▰▰▰▰▱▱▱▱ 50% (105k to compact)");
	// Same model ID, different provider: the override no longer applies.
	ctx.model = { ...model, provider: "openai" };
	assert.equal(context(), "ctx ▰▰▰▰▱▱▱▱ 50% (315k to compact)");
	compaction = { modelOverrides: { [`${ctx.model.provider}/${ctx.model.id}`]: { keepRecentTokens: 33_000 } } };
	assert.equal(context(), "ctx ▰▰▰▰▱▱▱▱ 50% (508k to compact)");
	compaction = { ...compaction, enabled: false };
	assert.equal(context(), "ctx ▰▰▰▰▱▱▱▱ 50% (compact off)");
});

test("invalid or unreadable compaction settings leave the context gauge usable without guessing a threshold", () => {
	const { pi } = fakePi();
	const { ctx } = fakeContext();
	const footerData = { getGitBranch: () => null, getExtensionStatuses: () => new Map(),
		getAvailableProviderCount: () => 1, onBranchChange: () => () => {} };
	const modelKey = `${ctx.model!.provider}/${ctx.model!.id}`;
	const context = () => renderShellBar(buildShellBarModel(pi, ctx, footerData), plainTheme, 160)[0].split(" ⟡ ").find(segment => segment.startsWith("ctx "));
	for (const compaction of [
		{ reserveTokens: -1, modelOverrides: { [modelKey]: { reserveTokens: 4000 } } },
		{ reserveTokens: 4000, modelOverrides: { [modelKey]: { reserveTokens: 1.5 } } },
		{ reserveTokens: 4000, modelOverrides: { [modelKey]: { keepRecentTokens: "bad" } } },
		{ modelOverrides: { [modelKey]: null } },
		{ enabled: "false" },
	]) {
		pi.getSettings = () => ({ compaction } as ReturnType<ExtensionAPI["getSettings"]>);
		assert.equal(context(), "ctx ▰▰▰▰▱▱▱▱ 45% (? to compact)");
	}
	pi.getSettings = () => { throw new Error("settings unavailable"); };
	assert.equal(context(), "ctx ▰▰▰▰▱▱▱▱ 45% (? to compact)");
});

test("the context gauge clamps headroom to zero at and above Pi's strict compaction boundary", () => {
	const { pi } = fakePi();
	pi.getSettings = () => ({ compaction: { reserveTokens: 419_430 } });
	const { ctx } = fakeContext();
	const footerData = { getGitBranch: () => null, getExtensionStatuses: () => new Map(),
		getAvailableProviderCount: () => 1, onBranchChange: () => () => {} };
	for (const [tokens, remaining] of [[629_145, 1], [629_146, 0], [629_147, 0]]) {
		ctx.getContextUsage = () => ({ contextWindow: 1_048_576, tokens, percent: tokens / 1_048_576 * 100 });
		const context = renderShellBar(buildShellBarModel(pi, ctx, footerData), plainTheme, 160)[0].split(" ⟡ ").find(segment => segment.startsWith("ctx "));
		assert.equal(context, `ctx ▰▰▰▰▰▱▱▱ 60% (${remaining} to compact)`);
	}
	ctx.getContextUsage = () => ({ contextWindow: 1_048_576, tokens: null, percent: null });
	const afterCompaction = renderShellBar(buildShellBarModel(pi, ctx, footerData), plainTheme, 160)[0];
	assert.match(afterCompaction, /ctx ▱▱▱▱▱▱▱▱ \?% \(\? to compact\)/);
});

test("NaN and non-NaN shell bars show selected effort and refresh the memo on changes", () => {
	const { pi } = fakePi();
	const { ctx } = fakeContext();
	const model = ctx.model as unknown as { id: string; provider: string };
	let effort: "medium" | "xhigh" | "off" = "medium";
	pi.getThinkingLevel = () => effort;
	const footerData = {
		getGitBranch: () => null,
		getExtensionStatuses: () => new Map(),
		getAvailableProviderCount: () => 1,
		onBranchChange: () => () => {},
	};
	const memo = createFooterStatusMemo({
		pi, ctx, footerData, usage: () => undefined, profile: () => undefined,
		jobs: () => undefined, review: () => undefined,
		tracker: () => ({ model: { files: [], added: 0, deleted: 0, digest: "empty" } as never, unbornRoots: [] }),
		visualSettings: () => undefined, cardStyle: () => undefined,
	});
	for (const [provider, id] of [
		["nan", "deepseek-v4-flash"], ["nan", "qwen3.8-flash"], ["nan", "mimo-v2.6-flash"],
		["nan", "glm5.3"], ["openai", "deepseek-v4-flash"],
	]) {
		model.provider = provider;
		model.id = id;
		effort = "medium";
		assert.equal(memo.model().effort, "medium");
		assert.ok(renderShellBar(memo.model(), plainTheme, 120).join("\n").includes(`${id} · medium`));
		const before = memo.key();
		effort = "xhigh";
		assert.notEqual(memo.key(), before, `${provider}/${id} must invalidate on effort change`);
		assert.equal(memo.model().effort, "xhigh");
		assert.ok(renderShellBar(memo.model(), plainTheme, 120).join("\n").includes(`${id} · xhigh`));
		effort = "off";
		assert.equal(memo.model().effort, "off");
	}
});

test("NaN startup, model selection and effort changes never announce an automatic depth", async () => {
	const { pi, handlers } = fakePi();
	gentleShell(pi, { GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, { fetch: async () => { assert.fail("unexpected network"); } });
	const { ctx, ui } = fakeContext();
	const emit = async (event: string, payload: unknown) => {
		for (const handler of handlers.get(event) ?? []) await handler(payload, ctx);
	};
	try {
		for (const id of ["deepseek-v4-flash", "qwen3.8-flash", "mimo-v2.6-flash"]) {
			const model = { id, provider: "nan", name: id, reasoning: true };
			(ctx as unknown as { model: unknown }).model = model;
			await emit("session_start", {});
			await emit("model_select", { type: "model_select", model, source: "set" });
			await emit("thinking_level_select", { type: "thinking_level_select", level: "high", previousLevel: "medium" });
		}
		assert.deepEqual(ui.notices.filter((notice) => /automatically|does not change/i.test(notice)), []);
	} finally {
		await emit("session_shutdown", {});
	}
});

test("legacy preview environment variable does not enable demo tabs", async () => {
	for (const value of [undefined, "0", "true", "1"]) {
		const { pi, handlers } = fakePi();
		gentleShell(pi, { GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off", ...(value === undefined ? {} : { GENTLE_SHELL_TABS_PREVIEW: value }) }, { activeProfile: () => undefined });
		const { ctx, ui } = fakeContext();
		(ctx.model as { provider: string }).provider = "test";
		await fire(handlers, "session_start", ctx);
		const root = new VStack([{ component: { render: () => ["TRANSCRIPT"], invalidate() {} }, basis: 0, grow: 1 }]);
		const host = { mode: "fullscreen", terminal: { rows: 24, columns: 160 }, layoutRoot: root, requestRender() {} };
		// Distinguish this identity-background fixture from painted themes in the
		// sidebar's process-wide geometry cache, whose signature uses foregrounds.
		const fixtureTheme = { ...plainTheme, fg: (_role: string, text: string) => `\x1b[35m${text}\x1b[39m` };
		const footer = (ui.footerFactory as (host: unknown, theme: ShellBarTheme, data: unknown) => { dispose(): void })(host, fixtureTheme,
			{ getGitBranch: () => "main", getExtensionStatuses: () => new Map(), getAvailableProviderCount: () => 1, onBranchChange: () => () => {} });
		try {
			const frame = () => renderLayoutFrame(root, 160, 24, () => {});
			const first = frame();
			const text = stripAnsi(first.lines.join("\n"));
			assert.match(text, /TRANSCRIPT/);
			assert.doesNotMatch(text, / MAIN (?= {2})| GIT (?= {2})|GIT PREVIEW|Demo only/);
		} finally {
			footer.dispose();
			await fire(handlers, "session_shutdown", ctx);
		}
	}
});

async function lazySidebarGit(t: TestContext, main: "on" | "off", runner: (cwd: string, args: string[]) => Promise<{ code: number; stdout: string }>, tree: "on" | "off" = "off") {
 const home = scopedDoubleEscCancelConfigHome(t);
 writeFileSync(join(home, "sidebar-tabs.json"), JSON.stringify({ schema: "gentle-pi.sidebar-tabs/v1", policy: "on", main, git: "on", gitHistory: "on", diff: "on", tree }));
 const { pi, handlers, commands } = fakePi();
 const { ctx, ui, overlayReady } = fakeContext();
 Object.assign(ctx.sessionManager, { getCwd: () => "/browse" });
 const resolutions: string[] = [], calls: Array<[string, string[]]> = [];
 let renders = 0, rejectPaint = false, paintErrors = 0;
 gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home }, {
  activeProfile: () => undefined,
  scheduleChangesIdle: () => ({ cancel() {}, unref() {} }),
  resolveWorktree: path => { resolutions.push(path); return main === "on" ? { root: path, commonDir: "/repo/.git" } : undefined; },
  gitRunner: (cwd, limit) => async args => {
   if (limit !== 1024 * 1024) return { code: 128, stdout: "" };
   calls.push([cwd, args]);
   return runner(cwd, args);
  },
  treeReadDirectory: async () => [{ name: "working.ts", isDirectory: () => false, isSymbolicLink: () => false }],
 });
 await fire(handlers, "session_start", ctx);
 const baseline = [...resolutions];
 const root = new VStack([{ component: { render: () => ["TRANSCRIPT"], invalidate() {} }, basis: 0, grow: 1 }]);
 const host = { mode: "fullscreen", terminal: { rows: 24, columns: 160 }, layoutRoot: root, requestRender() {
  renders++;
  if (rejectPaint) { rejectPaint = false; paintErrors++; throw new Error("fixture: settlement repaint"); }
 } };
 const mount = () => (ui.footerFactory as (host: unknown, theme: ShellBarTheme, data: unknown) => { dispose(): void })(host, plainTheme, footerData);
 const footer = mount();
 t.after(async () => { footer.dispose(); await fire(handlers, "session_shutdown", ctx); });
 const frame = () => renderLayoutFrame(root, host.terminal.columns, host.terminal.rows, () => {});
 const boxes = (box: LayoutBox): LayoutBox[] => [box, ...box.children.flatMap(boxes)];
 const click = (label: string) => {
  for (const { component, rect } of boxes(frame().root)) {
   const rows = component.render(rect.width).map(stripAnsi);
   const y = rows.findIndex(row => row.includes(label));
   if (y < 0 || !component.handleMouse) continue;
   const x = rows[y]!.indexOf(label);
   const result = component.handleMouse({ type: "click", button: "left", x, y, screenX: rect.x + x, screenY: rect.y + y, width: rect.width, height: rect.height, shift: false, alt: false, ctrl: false });
   if (result?.handled) return result;
  }
 };
 const customizeTabs = async (visible: "shown" | "hidden") => {
  const pending = commands.get("gentle:customize")!.handler("", ctx);
  await overlayReady;
  await customizeAction(ui, `Tabs: ${visible}`);
  ui.overlayView!.handleInput("\x1b"); await pending;
 };
 return { frame, click, baseline, resolutions, calls, ctx, host, handlers, mount, footer, customizeTabs, renders: () => renders, paintErrors: () => paintErrors, throwOnNextPaint: () => { rejectPaint = true; }, text: () => stripAnsi(frame().lines.join("\n")) };
}

const sidebarTop = ["rev-parse", "--show-toplevel"];
const sidebarList = ["worktree", "list", "--porcelain", "-z"];
const gitReply = (stdout = "", code = 0) => ({ code, stdout });
const lazySidebarReply = (cwd: string, args: string[]) => gitReply(args[1] === "--show-toplevel" ? `${cwd}\n` : args[0] === "worktree" ? `worktree ${cwd}\0\0` : args[0] === "symbolic-ref" ? "main\n" : args[0] === "-c" ? "* \x1eabc\x1f\x1fdiscovered history\x1e\n" : args[0] === "status" ? " M working.ts\0" : args[0] === "diff" ? "1\t0\tworking.ts\n" : "");

test("lazy sidebar Git mount leaves both metadata paths idle until selected", async t => {
 const sidebar = await lazySidebarGit(t, "on", async (cwd, args) => lazySidebarReply(cwd, args), "on");
 assert.deepEqual(sidebar.resolutions, sidebar.baseline, "footer mount must not add synchronous resolver calls");
 assert.deepEqual(sidebar.calls, []);
 for (let i = 0; i < 3; i++) assert.match(sidebar.text(), / MAIN +GIT +TREE /);
 await settle();
 assert.deepEqual(sidebar.calls, [], "repeated inactive frames never start sidebar Git");
 assert.equal(sidebar.click("TREE")?.handled, true);
 sidebar.frame(); await settle();
 assert.deepEqual(sidebar.calls.map(([cwd, args]) => [cwd, args[0]]), [["/browse", "rev-parse"], ["/browse", "worktree"], ["/browse", "status"]], "TREE attaches status even when the resolved and browse roots are equal");
 assert.match(sidebar.text(), /working\.ts/);
 sidebar.frame(); await settle();
 assert.equal(sidebar.calls.length, 3);
});

test("lazy TREE status contains a host repaint exception and still paints the result", async t => {
 let finish!: (result: ReturnType<typeof gitReply>) => void;
 const status = new Promise<ReturnType<typeof gitReply>>(resolve => { finish = resolve; });
 const sidebar = await lazySidebarGit(t, "off", async (cwd, args) => args[0] === "status" ? status : lazySidebarReply(cwd, args), "on");
 assert.match(sidebar.text(), / GIT +TREE /);
 assert.equal(sidebar.click("TREE")?.handled, true);
 sidebar.frame(); await settle();
 assert.deepEqual(sidebar.calls.map(([, args]) => args[0]), ["rev-parse", "worktree", "status"]);
 assert.match(sidebar.frame().lines.join("\n"), /\x1b\[4mMAIN\x1b\[24m/, "metadata discovery and the TREE viewport have already settled");
 assert.doesNotMatch(sidebar.text(), /removed\.ts/);
 await settle();
 sidebar.throwOnNextPaint();
 finish(gitReply(" D removed.ts\0")); await settle();
 assert.equal(sidebar.paintErrors(), 1);
 assert.match(sidebar.text(), /removed\.ts.*D/);
});

test("lazy TREE re-entry refreshes the validated selection through transient metadata failure", async t => {
 let finish!: (result: ReturnType<typeof gitReply>) => void;
 const metadata = new Promise<ReturnType<typeof gitReply>>(resolve => { finish = resolve; });
 let phase: "initial" | "offline" | "replacement" = "initial";
 const sidebar = await lazySidebarGit(t, "on", async (cwd, args) => {
  if (args[1] === "--show-toplevel") return phase === "offline" ? metadata : gitReply(phase === "initial" ? "/browse\n" : "/replacement\n");
  if (args[0] === "worktree") return gitReply(`worktree /main\0\0worktree ${phase === "initial" ? "/browse" : "/replacement"}\0\0`);
  if (args[0] === "status") return gitReply(` D ${cwd === "/replacement" ? "replacement" : phase === "initial" ? "first" : "refreshed"}.ts\0`);
  return gitReply();
 }, "on");
 assert.equal(sidebar.click("TREE")?.handled, true);
 sidebar.frame(); await settle();
 assert.match(sidebar.frame().lines.join("\n"), /\x1b\[4mWORKTREE\x1b\[24m/);
 assert.match(sidebar.text(), /first\.ts.*D/);
 assert.equal(sidebar.click("MAIN")?.handled, true);
 phase = "offline";
 sidebar.calls.length = 0;
 assert.equal(sidebar.click("TREE")?.handled, true);
 sidebar.frame(); await settle();
 assert.match(sidebar.frame().lines.join("\n"), /\x1b\[4mWORKTREE\x1b\[24m/);
 finish(gitReply("", 128)); await settle();
 assert.match(sidebar.frame().lines.join("\n"), /\x1b\[4mWORKTREE\x1b\[24m/, "transient failure retains the validated selector");
 assert.match(sidebar.text(), /refreshed\.ts.*D/);
 assert.doesNotMatch(sidebar.text(), /first\.ts/);
 assert.deepEqual(sidebar.calls.filter(([, args]) => args[0] === "status").map(([cwd]) => cwd), ["/browse"], "the cached selection is queried exactly once");
 assert.equal(sidebar.click("MAIN")?.handled, true);
 phase = "replacement";
 assert.equal(sidebar.click("TREE")?.handled, true);
 sidebar.frame(); await settle();
 assert.match(sidebar.frame().lines.join("\n"), /\x1b\[4mWORKTREE\x1b\[24m/);
 assert.match(sidebar.text(), /replacement\.ts.*D/, "successful rediscovery moves to the new worktree");
 assert.doesNotMatch(sidebar.text(), /refreshed\.ts/);
});

test("lazy sidebar Git only tab waits for metadata and retries in place after git init", async t => {
 let finish!: (result: { code: number; stdout: string }) => void;
 let initialized = false;
 const first = new Promise<{ code: number; stdout: string }>(resolve => { finish = resolve; });
 const sidebar = await lazySidebarGit(t, "off", async (cwd, args) => !initialized && args[1] === "--show-toplevel" ? first : lazySidebarReply(cwd, args));
 sidebar.host.terminal.columns = 139;
 sidebar.frame(); await settle();
 assert.deepEqual(sidebar.calls, []);
 sidebar.host.terminal.columns = 160;
 assert.match(sidebar.text(), /Detecting Git worktree…/);
 for (let i = 0; i < 3; i++) sidebar.frame();
 await settle();
 assert.deepEqual(sidebar.calls, [["/repo", sidebarTop]], "pending discovery cannot scan the guessed cwd");
 finish(gitReply("", 128)); await settle();
 assert.match(sidebar.text(), /Git worktree unavailable\./);
 assert.match(sidebar.text(), /Click to retry after running git init\./);
 assert.deepEqual(sidebar.calls, [["/repo", sidebarTop]], "failed top-level discovery cannot list worktrees or scan cards");
 initialized = true;
 assert.equal(sidebar.click("Click to retry")?.handled, true);
 await settle();
 assert.match(sidebar.text(), /discovered history/);
 assert.match(sidebar.text(), /working\.ts/);
 assert.match(sidebar.text(), /\+1 -0 +│/, "the recovered Changes card has a complete count");
 assert.doesNotMatch(sidebar.text(), /unavailable|Detecting Git worktree/);
 assert.deepEqual(sidebar.calls.slice(0, 3), [["/repo", sidebarTop], ["/repo", sidebarTop], ["/repo", sidebarList]]);
 assert.equal(sidebar.calls.filter(([, args]) => args[0] === "status").length, 1);
});

test("lazy sidebar Git contains a settlement repaint failure without discarding successful metadata", async t => {
 let finish!: (result: { code: number; stdout: string }) => void;
 const list = new Promise<{ code: number; stdout: string }>(resolve => { finish = resolve; });
 const sidebar = await lazySidebarGit(t, "on", async (cwd, args) => args[0] === "worktree" ? list : lazySidebarReply(cwd, args));
 assert.equal(sidebar.click("GIT")?.handled, true);
 sidebar.frame(); await settle();
 assert.deepEqual(sidebar.calls, [["/repo", sidebarTop], ["/repo", sidebarList]]);
 sidebar.throwOnNextPaint();
 finish(gitReply("worktree /main\0\0worktree /repo\0\0"));
 await settle();
 assert.equal(sidebar.paintErrors(), 1);
 assert.match(sidebar.frame().lines.join("\n"), /\x1b\[4mWORKTREE\x1b\[24m/);
 assert.match(sidebar.text(), /discovered history/);
 assert.doesNotMatch(sidebar.text(), /Git worktree unavailable/);
});

test("lazy sidebar Git re-entry retries a failed discovery", async t => {
 let initialized = false;
 const sidebar = await lazySidebarGit(t, "on", async (cwd, args) => initialized ? lazySidebarReply(cwd, args) : gitReply("", 128));
 assert.equal(sidebar.click("GIT")?.handled, true);
 sidebar.frame(); await settle();
 assert.match(sidebar.text(), /Git worktree unavailable\./);
 assert.deepEqual(sidebar.calls, [["/repo", sidebarTop]]);
 assert.equal(sidebar.click("MAIN")?.handled, true);
 initialized = true;
 assert.equal(sidebar.click("GIT")?.handled, true);
 sidebar.frame(); await settle();
 assert.match(sidebar.text(), /discovered history/);
 assert.deepEqual(sidebar.calls.slice(0, 3), [["/repo", sidebarTop], ["/repo", sidebarTop], ["/repo", sidebarList]]);
});

test("lazy sidebar Git stops a pending discovery when Tabs are hidden before the next frame", async t => {
 let finish!: (result: { code: number; stdout: string }) => void;
 const pending = new Promise<{ code: number; stdout: string }>(resolve => { finish = resolve; });
 const sidebar = await lazySidebarGit(t, "on", async () => pending);
 assert.equal(sidebar.click("GIT")?.handled, true);
 sidebar.frame(); await settle();
 assert.deepEqual(sidebar.calls, [["/repo", sidebarTop]]);
 await sidebar.customizeTabs("hidden");
 await settle();
 const renders = sidebar.renders();
 finish(gitReply("/repo\n")); await settle();
 assert.deepEqual(sidebar.calls, [["/repo", sidebarTop]]);
 assert.equal(sidebar.renders(), renders);
 assert.doesNotMatch(sidebar.text(), /Detecting Git worktree| MAIN +GIT /);
});

for (const end of ["leave and re-enter", "replace before mount", "dispose and remount"] as const) {
 test(`lazy sidebar Git drops stale metadata on ${end}`, async t => {
  let finish!: (result: { code: number; stdout: string }) => void, tops = 0;
  const first = new Promise<{ code: number; stdout: string }>(resolve => { finish = resolve; });
  const sidebar = await lazySidebarGit(t, "on", async (cwd, args) => args[1] === "--show-toplevel" && ++tops === 1 ? first : lazySidebarReply(cwd, args));
  assert.equal(sidebar.click("GIT")?.handled, true);
  sidebar.frame(); await settle();
  assert.deepEqual(sidebar.calls, [["/repo", sidebarTop]]);
  if (end === "leave and re-enter") {
   assert.equal(sidebar.click("MAIN")?.handled, true);
   assert.equal(sidebar.click("GIT")?.handled, true);
   await settle();
   assert.match(sidebar.text(), /discovered history/);
  } else if (end === "replace before mount") {
   const replacement = fakeContext();
   assert.equal(replacement.ctx.sessionManager.getSessionId(), sidebar.ctx.sessionManager.getSessionId());
   await fire(sidebar.handlers, "session_start", replacement.ctx);
  } else {
   sidebar.footer.dispose();
   const remount = sidebar.mount(); t.after(() => remount.dispose());
   assert.equal(sidebar.click("GIT")?.handled, true);
   sidebar.frame(); await settle();
   assert.match(sidebar.text(), /discovered history/);
  }
  await settle(); // Drain viewport repaints scheduled by the last frame.
  const calls = [...sidebar.calls], renders = sidebar.renders();
  finish(gitReply("/stale\n")); await settle();
  assert.deepEqual(sidebar.calls, calls, "the stale top-level result cannot request a worktree list");
  assert.equal(sidebar.renders(), renders, "the stale attempt cannot repaint");
 });
}

test("GIT tab loads bounded HEAD history only while selected", async t => {
 const home = scopedDoubleEscCancelConfigHome(t);
 writeFileSync(join(home, "sidebar-tabs.json"), JSON.stringify({ schema: "gentle-pi.sidebar-tabs/v1", policy: "on" }));
 const calls: Array<{ cwd: string; limit: number | undefined; args: string[] }> = [];
 const { pi, handlers } = fakePi();
 gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home, GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, {
  activeProfile: () => undefined,
  gitRunner: (cwd, limit) => async args => {
   calls.push({ cwd, limit, args });
   if (args[0] === "symbolic-ref") return { code: 0, stdout: "feature\n" };
   if (args[0] === "rev-parse") return { code: 0, stdout: args[1] === "--show-toplevel" ? `${cwd}\n` : "abc\n" };
   if (args[0] === "worktree") return { code: 0, stdout: `worktree ${cwd}\0\0` };
   if (args[0] === "-c") return { code: 0, stdout: "* \x1eabc\x1fHEAD -> feature\x1ffeat: real history\x1e\n" };
   return { code: 0, stdout: "" };
  },
 });
 const { ctx, ui } = fakeContext(); await fire(handlers, "session_start", ctx);
 const root = new VStack([{ component: { render: () => ["TRANSCRIPT"], invalidate() {} }, basis: 0, grow: 1 }]);
 const host = { mode: "fullscreen", terminal: { rows: 24, columns: 160 }, layoutRoot: root, requestRender() {} };
 const footer = (ui.footerFactory as (host: unknown, theme: ShellBarTheme, data: unknown) => { dispose(): void })(host, plainTheme, { getGitBranch: () => "feature", getExtensionStatuses: () => new Map(), getAvailableProviderCount: () => 1, onBranchChange: () => () => {} });
 try {
  const frame = () => renderLayoutFrame(root, 160, 24, () => {});
  const boxes = (box: any): any[] => [box, ...box.children.flatMap(boxes)];
  const initial = frame(); assert.match(stripAnsi(initial.lines.join("\n")), / MAIN (?= {2}).*GIT/);
  assert.equal(calls.filter(c => c.args[0] === "-c").length, 0);
  const nav = boxes(initial.root).find(box => stripAnsi(box.component.render(box.rect.width)[0] ?? "").includes(" MAIN   "));
  const tabX = stripAnsi(nav.component.render(nav.rect.width)[0]).indexOf("GIT");
  assert.ok(tabX >= 0, "GIT tab is visible");
  nav.component.handleMouse({ type: "click", button: "left", x: tabX, y: 0, screenX: nav.rect.x + tabX, screenY: 0, width: 50, height: 3, shift: false, alt: false, ctrl: false });
  frame(); await new Promise(resolve => setImmediate(resolve)); await new Promise(resolve => setImmediate(resolve));
  assert.match(stripAnsi(frame().lines.join("\n")), /real history/);
  assert.match(stripAnsi(frame().lines.join("\n")), /▾ CHANGES/);
  let current = frame();
  const scroll = boxes(current.root).find(box => typeof box.component.getContentWidth === "function").component;
  const clickHeader = () => {
   const rows = scroll.render(50).map(stripAnsi);
   const y = rows.findIndex((row: string) => /GIT[^\n]*feature/.test(row));
   assert.ok(y >= 0, "Git heading remains visible");
   assert.equal(scroll.handleMouse({ type: "click", button: "left", x: 8, y, screenX: 118, screenY: y, width: 50, height: 20, shift: false, alt: false, ctrl: false })?.handled, true);
  };
  assert.match(stripAnsi(current.lines.join("\n")), /▾ GIT[^\n]*feature/);
  clickHeader(); current = frame();
  assert.match(stripAnsi(current.lines.join("\n")), /▸ GIT[^\n]*feature/);
  assert.doesNotMatch(stripAnsi(current.lines.join("\n")), /real history/);
  clickHeader(); current = frame();
  assert.match(stripAnsi(current.lines.join("\n")), /▾ GIT[^\n]*feature/);
  assert.match(stripAnsi(current.lines.join("\n")), /real history/);
  const log = calls.find(c => c.args[0] === "-c")!;
  assert.equal(log.cwd, ctx.cwd); assert.equal(log.limit, 1024 * 1024); assert.equal(log.args.at(-1), "HEAD");
 } finally { footer.dispose(); await fire(handlers, "session_shutdown", ctx); }
});

test("Sidebar mounts, queries Git, and handles root switching using session git runner without gitRunner override", async t => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "gentle-sidebar-no-override-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const git = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args]);
	git("init", "-q", "--initial-branch=main");
	git("commit", "-q", "--allow-empty", "-m", "init: real commit");
	writeFileSync(join(root, "file.txt"), "hello\n");
	const wtPath = join(root, "wt");
	git("worktree", "add", "-q", "-b", "feature", wtPath);
	writeFileSync(join(wtPath, "feature.txt"), "feature\n");

	const home = scopedDoubleEscCancelConfigHome(t);
	writeFileSync(join(home, "sidebar-tabs.json"), JSON.stringify({ schema: "gentle-pi.sidebar-tabs/v1", policy: "on", main: "on", git: "on", gitHistory: "on", diff: "on", tree: "on" }));

	const { pi, handlers } = fakePi();
	installGentleShell(pi, isolatedEnv({ GENTLE_PI_CONFIG_HOME: home, GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }), {
		activeProfile: () => undefined,
		resolveWorktree: (p) => ({ root: p.startsWith(wtPath) ? wtPath : root, commonDir: join(root, ".git") }),
		rootExists: (r) => r === root || r === wtPath || existsSync(join(r, ".git")),
	});
	const { ctx, ui } = fakeContext({ cwd: wtPath });
	const layoutRoot = new VStack([{ component: { render: () => ["TRANSCRIPT"], invalidate() {} }, basis: 0, grow: 1 }]);
	const host = { mode: "fullscreen", terminal: { rows: 24, columns: 160 }, layoutRoot, requestRender() {} };
	let footer: { dispose(): void } | undefined;
	try {
		await fire(handlers, "session_start", ctx);
		footer = (ui.footerFactory as any)(host, plainTheme, {
			getGitBranch: () => "feature",
			getExtensionStatuses: () => new Map(),
			getAvailableProviderCount: () => 1,
			onBranchChange: () => () => {},
		});
		const frame = () => renderLayoutFrame(layoutRoot, 160, 24, () => {});
		const boxes = (box: any): any[] => [box, ...(box.children ?? []).flatMap(boxes)];
		const navClick = (label: string) => {
			const nav = boxes(frame().root).find((box: any) => stripAnsi(box.component.render(box.rect.width)[0] ?? "").includes(label) && stripAnsi(box.component.render(box.rect.width)[0] ?? "").includes("MAIN"));
			const row = stripAnsi(nav.component.render(nav.rect.width)[0]);
			return nav.component.handleMouse({ type: "click", button: "left", x: row.indexOf(label), y: 0, screenX: nav.rect.x + row.indexOf(label), screenY: nav.rect.y, width: nav.rect.width, height: nav.rect.height, shift: false, alt: false, ctrl: false });
		};
		// Initial frame
		frame();
		// Switch to GIT tab
		navClick("GIT");
		for (let i = 0; i < 20; i++) {
			await new Promise((resolve) => setTimeout(resolve, 20));
			frame();
			if (stripAnsi(frame().lines.join("\n")).includes("init: real")) break;
		}
		assert.match(stripAnsi(frame().lines.join("\n")), /init: real/);

		// Switch to TREE tab
		navClick("TREE");
		for (let i = 0; i < 20; i++) {
			await new Promise((resolve) => setTimeout(resolve, 20));
			frame();
			if (stripAnsi(frame().lines.join("\n")).includes("feature.txt")) break;
		}
		assert.match(stripAnsi(frame().lines.join("\n")), /feature\.txt/);

		// Wait for discoverSidebarGitRoots to finish and display root selector
		for (let i = 0; i < 20; i++) {
			await new Promise((resolve) => setTimeout(resolve, 20));
			frame();
			if (stripAnsi(frame().lines.join("\n")).includes("WORKTREE")) break;
		}
		const treeWithSelector = stripAnsi(frame().lines.join("\n"));
		assert.match(treeWithSelector, /WORKTREE/);

		// Switch tree root to MAIN via click
		const treeRailBox = boxes(frame().root).find((box: any) => typeof box.component.handleMouse === "function" && stripAnsi(box.component.render(box.rect.width).join("\n")).includes("feature.txt"));
		assert.ok(treeRailBox, "tree selector rail box found");
		const selector = stripAnsi(treeRailBox.component.render(treeRailBox.rect.width)[0]);
		const mainX = selector.indexOf("MAIN");
		assert.ok(mainX >= 0, "MAIN is available in the root selector");
		assert.equal(treeRailBox.component.handleMouse({ type: "click", button: "left", x: mainX, y: 0, screenX: treeRailBox.rect.x + mainX, screenY: treeRailBox.rect.y, width: treeRailBox.rect.width, height: treeRailBox.rect.height, shift: false, alt: false, ctrl: false })?.handled, true);
		for (let i = 0; i < 20; i++) {
			await new Promise((resolve) => setTimeout(resolve, 20));
			frame();
			if (stripAnsi(frame().lines.join("\n")).includes("file.txt")) break;
		}
		assert.match(stripAnsi(frame().lines.join("\n")), /file\.txt/);
	} finally {
		footer?.dispose();
		await fire(handlers, "session_shutdown", ctx);
	}
});

test("PROFILE tab paints read-only cards only when its policy key is on", async t => {
	const home = scopedDoubleEscCancelConfigHome(t);
	writeFileSync(join(home, "sidebar-tabs.json"), JSON.stringify({ schema: "gentle-pi.sidebar-tabs/v1", policy: "on", main: "on", git: "off", gitHistory: "on", diff: "off", tree: "off", profile: "on" }));
	const { pi, handlers } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home, GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, { activeProfile: () => "team (session)" });
	const { ctx, ui } = fakeContext(); await fire(handlers, "session_start", ctx);
	const root = new VStack([{ component: { render: () => ["TRANSCRIPT"], invalidate() {} }, basis: 0, grow: 1 }]);
	const host = { mode: "fullscreen", terminal: { rows: 24, columns: 160 }, layoutRoot: root, requestRender() {} };
	const footer = (ui.footerFactory as (host: unknown, theme: ShellBarTheme, data: unknown) => { dispose(): void })(host, plainTheme, { getGitBranch: () => "main", getExtensionStatuses: () => new Map(), getAvailableProviderCount: () => 1, onBranchChange: () => () => {} });
	try {
		const frame = () => renderLayoutFrame(root, 160, 24, () => {});
		const boxes = (box: any): any[] => [box, ...(box.children ?? []).flatMap(boxes)];
		// The tab renders with its key on; GIT is off in this fixture.
		const tab = stripAnsi(frame().lines.join("\n"));
		assert.match(tab, / MAIN (?= {2}).*PROF/);
		assert.doesNotMatch(tab, / GIT (?= {2})/);
		const nav = boxes(frame().root).find(box => stripAnsi(box.component.render(box.rect.width).join("\n")).includes("PROF"));
		assert.ok(nav, "PROF tab appears with its policy key on");
		const tabX = stripAnsi(nav.component.render(nav.rect.width)[0]).indexOf("PROF");
		assert.ok(tabX >= 0, "PROF tab is visible");
		nav.component.handleMouse({ type: "click", button: "left", x: tabX, y: 0, screenX: nav.rect.x + tabX, screenY: 0, width: 50, height: 3, shift: false, alt: false, ctrl: false });
		frame();
		const cards = stripAnsi(frame().lines.join("\n"));
		assert.match(cards, /╭─[^\n]*PROFILE/);
		assert.match(cards, /╭─[^\n]*MODEL/);
		assert.match(cards, /╭─[^\n]*ROUTING/);
		assert.match(cards, /team \(session\)/);
		assert.match(cards, /openai-codex .*gpt-5\.5/);
		assert.match(cards, /45%/);
		assert.match(cards, /ROUTING/);
		assert.match(cards, /No routing rows/);
		// Tinted surfaces paint the section rows on the shared panel background,
		// the same IDE-like treatment the GIT cards get (layout.402/458).
		const previousSurface = chromeSurface();
		t.after(() => setChromeSurface(previousSurface));
		const bgTheme = { ...plainTheme, bg: (_color: string, value: string) => `\x1b[44m${value}\x1b[49m` };
		setChromeSurface("tinted");
		const tintedFooter = (ui.footerFactory as (host: unknown, theme: ShellBarTheme, data: unknown) => { dispose(): void })(host, bgTheme, { getGitBranch: () => "main", getExtensionStatuses: () => new Map(), getAvailableProviderCount: () => 1, onBranchChange: () => () => {} });
		try {
			frame();
			const tinted = frame().lines.join("\n");
			assert.ok(tinted.includes("\x1b[44m"), "tinted surface paints the PROFILE section rows");
			assert.match(stripAnsi(tinted), /PROF/);
		} finally { tintedFooter.dispose(); }
	} finally { footer.dispose(); await fire(handlers, "session_shutdown", ctx); }
});

test("PROFILE quotas repaint cached providers at identical timestamps without fetching on navigation or interaction", async t => {
	const home = scopedDoubleEscCancelConfigHome(t);
	writeVisualSettings({ ...DEFAULT_VISUAL_SETTINGS, surface: "tinted", density: "compact" }, { gentlePiConfigHome: home });
	writeFileSync(join(home, "sidebar-tabs.json"), JSON.stringify({ schema: "gentle-pi.sidebar-tabs/v1", policy: "on", main: "on", git: "off", gitHistory: "on", diff: "off", tree: "off", profile: "on" }));
	const { pi, handlers } = fakePi();
	let fetches = 0, now = 1_788_600_010_000, renders = 0, quotaPaints = 0;
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home, GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, { now: () => now, fetch: (async () => { fetches++; return { ok: false } as Response; }) as typeof fetch });
	const { ctx, ui } = fakeContext(); await fire(handlers, "session_start", ctx); await settle();
	const root = new VStack([{ component: { render: () => ["TRANSCRIPT"], invalidate() {} }, basis: 0, grow: 1 }]);
	const host = { mode: "fullscreen", terminal: { rows: 60, columns: 160 }, layoutRoot: root, requestRender() { renders++; } };
	const quotaTheme = { ...plainTheme, fg(color: string, value: string) {
		if (color === "text" && value.startsWith("openai-codex · updated ")) quotaPaints++;
		return plainTheme.fg(color, value);
	} };
	const footer = (ui.footerFactory as any)(host, quotaTheme, { getGitBranch: () => "main", getExtensionStatuses: () => new Map(), getAvailableProviderCount: () => 1, onBranchChange: () => () => {} });
	const boxes = (box: any): any[] => [box, ...(box.children ?? []).flatMap(boxes)];
	const frame = () => renderLayoutFrame(root, 160, 60, () => {});
	const scroll = () => boxes(frame().root).find(box => typeof box.component.getContentWidth === "function").component;
	const rows = (): string[] => scroll().render(50);
	const text = () => rows().map(stripAnsi).join("\n");
	const select = (label: "MAIN" | "PROF") => {
		const nav = boxes(frame().root).find(box => / MAIN (?= {2})| PROF (?= {2})/.test(stripAnsi(box.component.render(box.rect.width)[0] ?? "")) && typeof box.component.getContentWidth !== "function");
		const x = stripAnsi(nav.component.render(nav.rect.width)[0]).indexOf(label);
		assert.ok(x >= 0, `${label} tab is visible`);
		nav.component.handleMouse({ type: "click", button: "left", x, y: 0, width: 50, height: 3 });
	};
	const mouse = (type: string) => scroll().handleMouse({ type, button: type === "move" ? "none" : "left", x: 4, y: rows().findIndex(row => stripAnsi(row).includes("QUOTAS")), width: 50, height: 55 });
	const response = async (percent: number) => {
		for (const handler of handlers.get("after_provider_response") ?? []) await handler({ headers: { "x-codex-primary-used-percent": String(percent), "x-codex-primary-window-minutes": "300", "x-codex-primary-reset-at": String((now + 3_602_000) / 1000) } }, ctx);
	};
	try {
		const baseline = fetches;
		select("PROF");
		assert.match(text(), /Run \/gentle:usage to fetch/);
		assert.match(text(), /PROFILE[\s\S]*MODEL[\s\S]*QUOTAS[\s\S]*ROUTING/);
		await response(25);
		assert.match(text(), /openai-codex[\s\S]*codex 5h\s+[▰▱]+\s+25% · 1h 0m/);
		const before = renders;
		await response(75);
		assert.ok(renders > before, "existing response notification requests repaint");
		assert.match(text(), /codex 5h\s+[▰▱]+\s+75%/, "same fetchedAt and row count still invalidates the composed frame");
		const quotaFrame = () => { host.requestRender(); return stripAnsi(frame().lines.join("\n")); };
		assert.match(quotaFrame(), /75% · 1h 0m/);
		const warmPaints = quotaPaints;
		assert.ok(warmPaints > 0, "the theme observes PROFILE provider header paints");
		now += 1_000;
		assert.match(quotaFrame(), /75% · 1h 0m/);
		assert.equal(quotaPaints, warmPaints, "a requested frame with unchanged quota labels does not repaint QUOTAS");
		now += 2_000;
		assert.match(quotaFrame(), /75% · 60m/, "the first frame past the reset-label boundary shows the new label");
		assert.equal(quotaPaints, warmPaints + 1, "the changed label rebuilds QUOTAS once");
		assert.match(quotaFrame(), /75% · 60m/);
		assert.equal(quotaPaints, warmPaints + 1, "another frame reuses the rebuilt card");
		now += 117_000;
		assert.match(text(), /58m/, "cached reset label advances without polling");
		now += 86400000;
		assert.match(text(), /75% · now/, "stale snapshot remains readable");
		assert.match(text(), /updated 1442m ago/);
		now += 59_000;
		assert.match(text(), /updated 1442m ago/, "cache age is measured from the reading, not the wall-clock minute");
		now += 1_000;
		assert.match(text(), /updated 1443m ago/, "expired resets still advance cache age");
		const original = rows();
		mouse("move"); mouse("click");
		assert.doesNotMatch(text(), /codex 5h/);
		assert.match(text(), /No routing rows/, "quotas folds independently");
		select("MAIN"); select("PROF");
		assert.doesNotMatch(text(), /codex 5h/, "collapse survives tab switches");
		mouse("click");
		assert.deepEqual(rows(), original);
		assert.ok(rows().every(row => visibleWidth(row) <= 50));
		await settle();
		assert.equal(fetches, baseline, "PROFILE select/render/hover/fold/tab return never adds a fetch");
		// A registered source uses the existing refresh owner, not PROFILE. Its
		// provider need not be the one that produced the retained Codex snapshot.
		let sourceCalls = 0;
		(ctx.model as { provider: string }).provider = "fixture-cloud";
		pi.events.emit(USAGE_SOURCE_EVENT, { schema: USAGE_SOURCE_SCHEMA, provider: "fixture-cloud", fetch: async () => {
			sourceCalls++;
			return { provider: "fixture-cloud", plan: "Fixture plan", fetchedAt: now, limits: [{ name: "fixture-model", limitReached: false, windows: [{ label: "4h", usedPercent: 20, windowSeconds: 14400, resetAt: null, used: 200, budget: 1000 }] }] };
		} });
		await settle();
		assert.match(text(), /fixture-cloud · Fixture plan[\s\S]*fixture-model 4h\s+[▰▱]+\s+20%/);
		assert.match(text(), /openai-codex[\s\S]*75%/, "all available providers survive a model/provider switch");
		pi.events.emit(USAGE_SOURCE_EVENT, { schema: USAGE_SOURCE_SCHEMA, provider: "fixture-cloud", fetch: async () => { sourceCalls++; return undefined; } });
		await settle();
		assert.match(text(), /fixture-model 4h\s+[▰▱]+\s+20%/, "failed refresh retains the last good cache");
		now += 60000;
		assert.match(text(), /Fixture plan · updated 1m ago/, "null resets still advance cache age");
		const settledCalls = sourceCalls;
		select("MAIN"); select("PROF"); mouse("move"); mouse("click"); mouse("click"); rows();
		await settle();
		assert.equal(sourceCalls, settledCalls, "PROFILE interactions never invoke registered sources either");
		assert.equal(fetches, baseline);
		// Pi recreates the theme-bound footer on theme changes. Keep the usage
		// store, but resolve each new theme's gauge outside PROFILE's hot path.
		for (const [index, filled, empty] of [[1, "#", "."], [2, "+", "-"]] as const) {
			const sourcePath = join(home, `profile-gauge-${index}.json`);
			writeFileSync(sourcePath, JSON.stringify({ colors: {}, vars: { "gauge.filled": filled, "gauge.emptyGlyph": empty } }));
			(ctx.ui.theme as unknown as { sourcePath: string }).sourcePath = sourcePath;
			const themedFooter = (ui.footerFactory as any)(host, plainTheme, { getGitBranch: () => "main", getExtensionStatuses: () => new Map(), getAvailableProviderCount: () => 1, onBranchChange: () => () => {} });
			try {
				select("PROF");
				assert.ok(rows().some(row => stripAnsi(row).includes(filled.repeat(2))), "new footer respects changed gauge glyphs");
				assert.doesNotMatch(text(), /[▰▱]/);
				assert.equal(fetches, baseline);
				assert.equal(sourceCalls, settledCalls);
			} finally { themedFooter.dispose(); }
		}
	} finally { footer.dispose(); await fire(handlers, "session_shutdown", ctx); }
});

test("PROFILE quota hint click fetches the scoped providers and a profile change refreshes the new scope", async t => {
	const home = scopedDoubleEscCancelConfigHome(t);
	writeVisualSettings({ ...DEFAULT_VISUAL_SETTINGS, surface: "tinted", density: "compact" }, { gentlePiConfigHome: home });
	writeFileSync(join(home, "sidebar-tabs.json"), JSON.stringify({ schema: "gentle-pi.sidebar-tabs/v1", policy: "on", main: "on", git: "off", gitHistory: "on", diff: "off", tree: "off", profile: "on" }));
	writeProfilesStore(home, { team: { worker: { model: "nan/glm5" } } }, "team");
	const { pi, handlers } = fakePi();
	let fetches = 0, now = 1_788_600_000_000;
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home, GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, { now: () => now, fetch: (async () => { fetches++; return { ok: false } as Response; }) as typeof fetch });
	const { ctx, ui } = fakeContext({ token: JWT }); await fire(handlers, "session_start", ctx); await settle();
	const root = new VStack([{ component: { render: () => ["TRANSCRIPT"], invalidate() {} }, basis: 0, grow: 1 }]);
	const host = { mode: "fullscreen", terminal: { rows: 60, columns: 160 }, layoutRoot: root, requestRender() {} };
	const footer = (ui.footerFactory as any)(host, plainTheme, { getGitBranch: () => "main", getExtensionStatuses: () => new Map(), getAvailableProviderCount: () => 1, onBranchChange: () => () => {} });
	try {
		const boxes = (box: any): any[] => [box, ...(box.children ?? []).flatMap(boxes)];
		const frame = () => renderLayoutFrame(root, 160, 60, () => {});
		const scroll = () => boxes(frame().root).find(box => typeof box.component.getContentWidth === "function").component;
		const rows = (): string[] => scroll().render(50);
		const text = () => rows().map(stripAnsi).join("\n");
		const select = (label: "MAIN" | "PROF") => {
			const nav = boxes(frame().root).find(box => / MAIN (?= {2})| PROFILE (?= {2})/.test(stripAnsi(box.component.render(box.rect.width)[0] ?? "")) && typeof box.component.getContentWidth !== "function");
			const x = stripAnsi(nav.component.render(nav.rect.width)[0]).indexOf(label);
			assert.ok(x >= 0, `${label} tab is visible`);
			nav.component.handleMouse({ type: "click", button: "left", x, y: 0, width: 50, height: 3 });
		};
		const click = (y: number) => scroll().handleMouse({ type: "click", button: "left", x: 4, y, width: 50, height: 55 });
		select("PROF");
		assert.match(text(), /Run \/gentle:usage to fetch/);
		const baseline = fetches;
		now += 5 * 60_000 + 1_000;
		const hintY = rows().findIndex(row => stripAnsi(row).includes("Run /gentle:usage to fetch"));
		click(hintY);
		await settle();
		assert.ok(fetches > baseline, "hint click dispatches the scoped refresh through the existing owner");
		const afterClick = fetches;
		click(hintY);
		await settle();
		assert.equal(fetches, afterClick, "hint click honors the shared per-provider throttle");
		const afterProfile = fetches;
		now += 5 * 60_000 + 1_000;
		writeProfilesStore(home, { team: { worker: { model: "openai-codex/model-x" } } }, "team");
		await new Promise(resolve => setTimeout(resolve, 2_300));
		assert.ok(fetches > afterProfile, "a changed profile refreshes the new scope through the existing poller");
	} finally { footer.dispose(); await fire(handlers, "session_shutdown", ctx); }
});

test("PROFILE profile-card body clicks request the profiles modal, header clicks do not", async t => {
	const home = scopedDoubleEscCancelConfigHome(t);
	writeVisualSettings({ ...DEFAULT_VISUAL_SETTINGS, surface: "tinted", density: "compact" }, { gentlePiConfigHome: home });
	writeFileSync(join(home, "sidebar-tabs.json"), JSON.stringify({ schema: "gentle-pi.sidebar-tabs/v1", policy: "on", main: "on", git: "off", gitHistory: "on", diff: "off", tree: "off", profile: "on" }));
	writeProfilesStore(home, { team: { worker: { model: "nan/glm5" } } }, "team");
	const { pi, handlers } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home, GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, { fetch: (async () => ({ ok: false }) as Response) as typeof fetch, now: () => 1_788_600_000_000 });
	const { ctx, ui } = fakeContext({ token: JWT }); await fire(handlers, "session_start", ctx); await settle();
	const root = new VStack([{ component: { render: () => ["TRANSCRIPT"], invalidate() {} }, basis: 0, grow: 1 }]);
	const host = { mode: "fullscreen", terminal: { rows: 60, columns: 160 }, layoutRoot: root, requestRender() {} };
	const footer = (ui.footerFactory as any)(host, plainTheme, { getGitBranch: () => "main", getExtensionStatuses: () => new Map(), getAvailableProviderCount: () => 1, onBranchChange: () => () => {} });
	try {
		const boxes = (box: any): any[] => [box, ...(box.children ?? []).flatMap(boxes)];
		const frame = () => renderLayoutFrame(root, 160, 60, () => {});
		const scroll = () => boxes(frame().root).find(box => typeof box.component.getContentWidth === "function").component;
		const rows = (): string[] => scroll().render(50);
		const text = () => rows().map(stripAnsi).join("\n");
		const select = (label: "MAIN" | "PROF") => {
			const nav = boxes(frame().root).find(box => / MAIN (?= {2})| PROFILE (?= {2})/.test(stripAnsi(box.component.render(box.rect.width)[0] ?? "")) && typeof box.component.getContentWidth !== "function");
			const x = stripAnsi(nav.component.render(nav.rect.width)[0]).indexOf(label);
			assert.ok(x >= 0, `${label} tab is visible`);
			nav.component.handleMouse({ type: "click", button: "left", x, y: 0, width: 50, height: 3 });
		};
		const click = (y: number) => scroll().handleMouse({ type: "click", button: "left", x: 4, y, width: 50, height: 55 });
		select("PROF");
		assert.match(text(), /PROFILE/);
		const emitted: string[] = [];
		let lastProfilesPayload: { role?: string } | undefined;
		const originalEmit = pi.events.emit.bind(pi.events);
		(pi.events as { emit(name: string, data?: unknown): void }).emit = (name: string, data?: unknown) => { emitted.push(name); if (name === PROFILES_OPEN_EVENT) lastProfilesPayload = data as { role?: string } | undefined; };
		const headerY = rows().findIndex(row => /PROFILE/.test(stripAnsi(row)) && /[▾▸]/.test(stripAnsi(row)));
		assert.ok(headerY >= 0, "profile card header is rendered");
		click(headerY + 1);
		assert.deepEqual(emitted, [PROFILES_OPEN_EVENT], "a profile-card body row requests the modal");
		click(headerY);
		assert.deepEqual(emitted, [PROFILES_OPEN_EVENT], "the header keeps collapsing without requesting the modal");
		// The model card's first body row focuses the orchestrator; routing rows
		// carry their own agent. Payloads ride the same single channel.
		emitted.length = 0;
		const modelHeaderY = rows().findIndex(row => stripAnsi(row).includes("MODEL") && /[\u25be\u25b8]/.test(stripAnsi(row)));
		assert.ok(modelHeaderY >= 0, "model card header is rendered");
		click(modelHeaderY + 1);
		assert.deepEqual(emitted, [PROFILES_OPEN_EVENT], "the model row requests the modal");
		assert.equal(lastProfilesPayload?.role, "orchestrator", "the model row focuses the orchestrator");
		emitted.length = 0;
		const routingHeaderY = rows().findIndex(row => stripAnsi(row).includes("ROUTING") && /[\u25be\u25b8]/.test(stripAnsi(row)));
		const workerRowY = rows().findIndex(row => stripAnsi(row).includes("worker") && !stripAnsi(row).includes("MODEL"));
		assert.ok(routingHeaderY >= 0 && workerRowY > routingHeaderY, "routing rows are rendered");
		click(workerRowY);
		assert.deepEqual(emitted, [PROFILES_OPEN_EVENT], "a routing row requests the modal");
		assert.equal(lastProfilesPayload?.role, "worker", "the routing row carries its agent");
		(pi.events as { emit(name: string, data?: unknown): void }).emit = originalEmit as never;
	} finally { footer.dispose(); await fire(handlers, "session_shutdown", ctx); }
});

test("a usage reading crossing the quota threshold notifies once per window cycle", async t => {
	const home = scopedDoubleEscCancelConfigHome(t);
	writeVisualSettings({ ...DEFAULT_VISUAL_SETTINGS, surface: "tinted", density: "compact" }, { gentlePiConfigHome: home });
	writeFileSync(join(home, "sidebar-tabs.json"), JSON.stringify({ schema: "gentle-pi.sidebar-tabs/v1", policy: "on", main: "on", git: "off", gitHistory: "on", diff: "off", tree: "off", profile: "on" }));
	const { pi, handlers } = fakePi();
	let fetches = 0, now = 1_788_600_000_000;
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home, GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, { now: () => now, fetch: (async () => { fetches++; return { ok: false } as Response; }) as typeof fetch });
	const { ctx, ui } = fakeContext({ token: JWT }); await fire(handlers, "session_start", ctx); await settle();
	const response = async (percent: number) => {
		for (const handler of handlers.get("after_provider_response") ?? []) await handler({ headers: { "x-codex-primary-used-percent": String(percent), "x-codex-primary-window-minutes": "300", "x-codex-primary-reset-at": String((now + 3600000) / 1000) } }, ctx);
	};
	try {
		const notifications = ui.notices;
		await response(96);
		assert.match(notifications.at(-1) ?? "", /openai-codex codex 5h is at 96%/, "crossing the threshold notifies");
		const afterFirst = notifications.length;
		await response(98);
		assert.equal(notifications.length, afterFirst, "the same window cycle never re-notifies");
		await response(40);
		await response(99);
		assert.match(notifications.at(-1) ?? "", /is at 99%/, "recovered below the threshold, a new crossing notifies again");
	} finally { await fire(handlers, "session_shutdown", ctx); }
});

test("PROFILE long routes fill the useful composed frame width without consuming border padding", async t => {
	const previousSurface = chromeSurface(), previousStyle = cardStyle();
	t.after(() => { setChromeSurface(previousSurface); setCardStyle(previousStyle); });
	for (const surface of ["tinted", "transparent"] as const) for (const style of [CARD_STYLE.NEON, CARD_STYLE.FLOAT]) for (const ansi of [false, true]) {
		await t.test(`${surface}/${style}/${ansi ? "ANSI" : "plain"}`, async t => {
			const home = scopedDoubleEscCancelConfigHome(t);
			writeVisualSettings({ ...DEFAULT_VISUAL_SETTINGS, surface, density: "compact" }, { gentlePiConfigHome: home });
			writeCardStyle(style, { gentlePiConfigHome: home });
			writeFileSync(join(home, "sidebar-tabs.json"), JSON.stringify({ schema: "gentle-pi.sidebar-tabs/v1", policy: "on", main: "on", git: "off", gitHistory: "on", diff: "off", tree: "off", profile: "on" }));
			writeFileSync(join(home, "profiles.json"), JSON.stringify({ kind: "gentle-pi.agent_model_profiles", version: 1, active: "team", profiles: { team: { explore: { model: "provider/" + "m".repeat(100) }, worker: { model: "short" } } } }));
			const { pi, handlers } = fakePi();
			gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home, GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" });
			const { ctx, ui } = fakeContext(); await fire(handlers, "session_start", ctx);
			const root = new VStack([{ component: { render: () => ["TRANSCRIPT"], invalidate() {} }, basis: 0, grow: 1 }]);
			const host = { mode: "fullscreen", terminal: { rows: 60, columns: 160 }, layoutRoot: root, requestRender() {} };
			const painted = { ...plainTheme, ...(ansi ? { fg: (_role: string, value: string) => `\x1b[36m${value}\x1b[39m` } : {}), bg: (_role: string, value: string) => `\x1b[44m${value}\x1b[49m` };
			const footer = (ui.footerFactory as any)(host, painted, { getGitBranch: () => "main", getExtensionStatuses: () => new Map(), getAvailableProviderCount: () => 1, onBranchChange: () => () => {} });
			try {
				const frame = () => renderLayoutFrame(root, 160, 60, () => {});
				const boxes = (box: any): any[] => [box, ...(box.children ?? []).flatMap(boxes)];
				const nav = boxes(frame().root).find(box => / MAIN (?= {2})/.test(stripAnsi(box.component.render(box.rect.width)[0] ?? "")) && typeof box.component.getContentWidth !== "function");
				const tabX = stripAnsi(nav.component.render(nav.rect.width)[0]).indexOf("PROF");
				assert.ok(tabX >= 0, "PROF tab is visible");
				nav.component.handleMouse({ type: "click", button: "left", x: tabX, y: 0, width: 50, height: 3, screenX: nav.rect.x + tabX, screenY: 0, shift: false, alt: false, ctrl: false });
				const scroll = boxes(frame().root).find(box => typeof box.component.getContentWidth === "function").component;
				const rows: string[] = scroll.render(50);
				const route = rows.find(row => stripAnsi(row).includes("explore →"));
				assert.ok(route, rows.map(stripAnsi).join("\n"));
				const float = surface === "transparent" && style === CARD_STYLE.FLOAT;
				// The effort marker column is reserved on every routing row (one gap
				// + one marker char), so the model budget shrinks by 2.
				const useful = (surface === "tinted" ? 46 : float ? 44 : 46) - 2;
				const content = `explore → provider/${"m".repeat(useful - 20)}…  `;
				const expected = surface === "tinted" ? `   ${content} ` : float ? ` ▎ ${content}   ` : `│ ${content} │`;
				assert.equal(stripAnsi(route), expected, "only intentional border/margin padding remains");
				assert.equal(visibleWidth(route), 50);
				assert.ok(rows.some(row => stripAnsi(row).includes("worker → short")), "short route remains unchanged");
				assert.deepEqual(scroll.render(50), rows, "cached frame stays stable");
			} finally { footer.dispose(); await fire(handlers, "session_shutdown", ctx); }
		});
	}
});

test("PROFILE follows MAIN spacing across surfaces, styles and live densities", async t => {
	const previousSurface = chromeSurface(), previousStyle = cardStyle();
	t.after(() => { setChromeSurface(previousSurface); setCardStyle(previousStyle); });
	for (const surface of ["tinted", "transparent"] as const) for (const style of [CARD_STYLE.NEON, CARD_STYLE.FLOAT]) {
		await t.test(`${surface}/${style}`, async t => {
			const home = scopedDoubleEscCancelConfigHome(t);
			writeVisualSettings({ ...DEFAULT_VISUAL_SETTINGS, surface, density: "compact" }, { gentlePiConfigHome: home });
			writeCardStyle(style, { gentlePiConfigHome: home });
			writeFileSync(join(home, "sidebar-tabs.json"), JSON.stringify({ schema: "gentle-pi.sidebar-tabs/v1", policy: "on", main: "on", git: "off", gitHistory: "on", diff: "off", tree: "off", profile: "on" }));
			const { pi, handlers, commands } = fakePi();
			gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home, GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, { activeProfile: () => "team (session)" });
			const { ctx, ui, overlayReady } = fakeContext();
			await fire(handlers, "session_start", ctx);
			const root = new VStack([{ component: { render: () => ["TRANSCRIPT"], invalidate() {} }, basis: 0, grow: 1 }]);
			const host = { mode: "fullscreen", terminal: { rows: 60, columns: 160 }, layoutRoot: root, requestRender() {} };
			const painted = { ...plainTheme, bg: (_role: string, value: string) => `\x1b[44m${value}\x1b[49m` };
			const footer = (ui.footerFactory as (host: unknown, theme: ShellBarTheme, data: unknown) => { dispose(): void })(host, painted, { getGitBranch: () => "main", getExtensionStatuses: () => new Map(), getAvailableProviderCount: () => 1, onBranchChange: () => () => {} });
			try {
				const frame = () => renderLayoutFrame(root, 160, 60, () => {});
				const boxes = (box: any): any[] => [box, ...(box.children ?? []).flatMap(boxes)];
				const scroll = () => boxes(frame().root).find(box => typeof box.component.getContentWidth === "function").component;
				const select = (label: "MAIN" | "PROF") => {
					const nav = boxes(frame().root).find(box => / MAIN (?= {2})| PROF (?= {2})/.test(stripAnsi(box.component.render(box.rect.width)[0] ?? "")) && typeof box.component.getContentWidth !== "function");
					assert.ok(nav);
					const x = stripAnsi(nav.component.render(nav.rect.width)[0]).indexOf(label);
					assert.ok(x >= 0, `${label} tab is visible`);
					nav.component.handleMouse({ type: "click", button: "left", x, y: 0, screenX: nav.rect.x + x, screenY: 0, width: 50, height: 3, shift: false, alt: false, ctrl: false });
				};
				const gapBefore = (rows: string[], title: string) => {
					const end = rows.findIndex(row => new RegExp(`(?:▾|╭|▎).*${title}`).test(stripAnsi(row)));
					assert.ok(end > 0, `${title}: ${rows.map(stripAnsi).join("\n")}`);
					let gap = 0;
					let before = end - 1;
					if (surface === "transparent" && style === CARD_STYLE.FLOAT && stripAnsi(rows[before]).trim() === "▎") before--;
					for (let y = before; y >= 0 && stripAnsi(rows[y]).trim() === ""; y--) gap++;
					return gap;
				};
				const pending = commands.get("gentle:customize")!.handler("", ctx);
				await overlayReady;
				for (const density of ["compact", "comfortable", "minimal", "compact"] as const) {
					await customizeAction(ui, `Density: ${density}`);
					select("MAIN");
					const mainGap = gapBefore(scroll().render(50), "INTEGRATIONS");
					assert.equal(mainGap, surface === "transparent" && style === CARD_STYLE.FLOAT || density === "comfortable" ? 1 : 0, scroll().render(50).map(stripAnsi).join("\n"));
					select("PROF");
					const rows: string[] = scroll().render(50);
					assert.equal(gapBefore(rows, "MODEL"), mainGap, `${surface}/${style}/${density}: PROFILE → MODEL matches MAIN`);
					assert.equal(gapBefore(rows, "QUOTAS"), mainGap, `${surface}/${style}/${density}: MODEL → QUOTAS matches MAIN`);
					assert.equal(gapBefore(rows, "ROUTING"), mainGap, `${surface}/${style}/${density}: QUOTAS → ROUTING matches MAIN`);
					assert.ok(rows.every(row => visibleWidth(row) <= 50), "clipped to rail width");
					assert.match(rows.map(stripAnsi).join("\n"), /team \(session\)[\s\S]*45%[\s\S]*No routing rows/);
					if (surface === "tinted") assert.ok(rows.every(row => row.includes("\x1b[44m")), "content, gaps and fill keep panel paint");
					assert.deepEqual(scroll().render(50), rows, "unchanged cached frame is stable");
				}
				ui.overlayView!.handleInput("\x1b");
				await pending;
			} finally { footer.dispose(); await fire(handlers, "session_shutdown", ctx); }
		});
	}
});

test("PROFILE headings hover and independently collapse through the public scroll view", async t => {
	const previousSurface = chromeSurface(), previousStyle = cardStyle();
	t.after(() => { setChromeSurface(previousSurface); setCardStyle(previousStyle); });
	for (const surface of ["tinted", "transparent"] as const) for (const style of [CARD_STYLE.NEON, CARD_STYLE.FLOAT]) {
		await t.test(`${surface}/${style}`, async t => {
			const home = scopedDoubleEscCancelConfigHome(t);
			writeVisualSettings({ ...DEFAULT_VISUAL_SETTINGS, surface, density: "compact" }, { gentlePiConfigHome: home });
			writeCardStyle(style, { gentlePiConfigHome: home });
			writeFileSync(join(home, "sidebar-tabs.json"), JSON.stringify({ schema: "gentle-pi.sidebar-tabs/v1", policy: "on", main: "on", git: "off", gitHistory: "on", diff: "off", tree: "off", profile: "on" }));
			const { pi, handlers } = fakePi();
			gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home, GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, { activeProfile: () => "team (session)" });
			const { ctx, ui } = fakeContext(); await fire(handlers, "session_start", ctx);
			const root = new VStack([{ component: { render: () => ["TRANSCRIPT"], invalidate() {} }, basis: 0, grow: 1 }]);
			const host = { mode: "fullscreen", terminal: { rows: 60, columns: 160 }, layoutRoot: root, requestRender() {} };
			const colored = { ...plainTheme, fg: (role: string, value: string) => `\x1b[${role === "warning" ? 35 : 37}m${value}\x1b[39m` };
			const footer = (ui.footerFactory as any)(host, colored, { getGitBranch: () => "main", getExtensionStatuses: () => new Map(), getAvailableProviderCount: () => 1, onBranchChange: () => () => {} });
			const boxes = (box: any): any[] => [box, ...(box.children ?? []).flatMap(boxes)];
			const frame = () => renderLayoutFrame(root, host.terminal.columns, host.terminal.rows, () => {});
			const scroll = () => boxes(frame().root).find(box => typeof box.component.getContentWidth === "function").component;
			const rows = (): string[] => scroll().render(50);
			const select = (label: "MAIN" | "PROF") => {
				const nav = boxes(frame().root).find(box => / MAIN (?= {2})| PROF (?= {2})/.test(stripAnsi(box.component.render(box.rect.width)[0] ?? "")) && typeof box.component.getContentWidth !== "function");
				const x = stripAnsi(nav.component.render(nav.rect.width)[0]).indexOf(label);
				assert.ok(x >= 0, `${label} tab is visible`);
				nav.component.handleMouse({ type: "click", button: "left", x, y: 0, width: 50, height: 3, screenX: x, screenY: 0, shift: false, alt: false, ctrl: false });
			};
			const heading = (title: string) => rows().findIndex(row => new RegExp(`(?:▾|▸|╭|▎).*${title}`).test(stripAnsi(row)));
			const mouse = (y: number, type = "click", button = "left", x = 4) => {
				const view = scroll();
				return view.handleMouse({ type, button, x, y: y - view.scrollTop, width: 50, height: 55, screenX: x, screenY: y, shift: false, alt: false, ctrl: false });
			};
			try {
				select("PROF");
				const original = rows();
				mouse(heading("PROFILE"), "move", "none");
				const hovered = rows()[heading("PROFILE")];
				assert.match(hovered, /\x1b\[35m▾/);
				assert.match(hovered, /\x1b\[35mPROFILE/);
				mouse(heading("PROFILE") + 1, "move", "none");
				assert.deepEqual(rows(), original, "body clears hover");
				mouse(heading("PROFILE") + 1);
				mouse(heading("PROFILE"), "click", "right");
				assert.deepEqual(rows(), original, "body and right click leave expanded data intact");
				const modelY = heading("MODEL");
				mouse(heading("PROFILE"));
				assert.doesNotMatch(rows().map(stripAnsi).join("\n"), /team \(session\)/);
				assert.ok(heading("MODEL") < modelY, "following heading reflows upward");
				mouse(heading("MODEL"));
				assert.doesNotMatch(rows().map(stripAnsi).join("\n"), /45%/);
				mouse(heading("ROUTING"));
				assert.doesNotMatch(rows().map(stripAnsi).join("\n"), /No routing rows/);
				select("MAIN"); select("PROF");
				assert.doesNotMatch(rows().map(stripAnsi).join("\n"), /team \(session\)|45%|No routing rows/);
				mouse(heading("QUOTAS"));
				assert.doesNotMatch(rows().map(stripAnsi).join("\n"), /Run \/gentle:usage to fetch/);
				for (const title of ["PROFILE", "MODEL", "QUOTAS", "ROUTING"]) mouse(heading(title));
				assert.deepEqual(rows(), original, "expanding restores the exact frame");
				mouse(heading("MODEL"), "move", "none");
				select("MAIN"); select("PROF");
				assert.deepEqual(rows(), original, "leaving clears hover, not collapse state");
				mouse(heading("MODEL"), "move", "none");
				host.terminal.columns = 170; frame();
				assert.deepEqual(rows(), original, "resize clears hover");
				host.terminal.rows = 8; frame();
				const view = scroll(); view.scrollTo(2);
				assert.ok(view.scrollTop > 0, "fixture actually scrolls");
				mouse(heading("MODEL"));
				assert.doesNotMatch(rows().map(stripAnsi).join("\n"), /45%/, "scrolled coordinates still hit MODEL");
				host.terminal.rows = 60; frame(); view.scrollTo(0);
				mouse(heading("MODEL"), "move", "none");
				mouse(rows().length - 1, "move", "none");
				assert.doesNotMatch(rows()[heading("MODEL")], /\x1b\[35mMODEL/, "blank fill clears hover");
				mouse(heading("MODEL"), "move", "none");
				footer.dispose();
				assert.equal(view.handleMouse({ type: "click", button: "left", x: 4, y: 0, width: 50, height: 55 }), undefined);
			} finally { footer.dispose(); await fire(handlers, "session_shutdown", ctx); }
		});
	}
});

test("turn end during initial Diff load waits and refreshes the selected root", async t => {
 const home = scopedDoubleEscCancelConfigHome(t);
 writeFileSync(join(home, "sidebar-tabs.json"), JSON.stringify({ schema: "gentle-pi.sidebar-tabs/v1", policy: "on", main: "on", git: "on", gitHistory: "off", diff: "on" }));
 const { pi, handlers } = fakePi();
 let release!: () => void, held = false, changed = false;
 gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home, GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, {
  activeProfile: () => undefined, rootExists: () => true,
  gitRunner: () => async args => {
   if (args[0] === "status" && !held) { held = true; await new Promise<void>(resolve => { release = resolve; }); return { code: 0, stdout: " M old.ts\0" }; }
   return { code: 0, stdout: args[0] === "worktree" ? "worktree /repo\0\0" : args[0] === "rev-parse" ? "/repo\n" : args[0] === "status" && changed ? " M new.ts\0" : "" };
  },
 });
 const { ctx, ui } = fakeContext(); await fire(handlers, "session_start", ctx);
 const root = new VStack([{ component: { render: () => ["TRANSCRIPT"], invalidate() {} }, basis: 0, grow: 1 }]);
 const host = { mode: "fullscreen", terminal: { rows: 24, columns: 160 }, layoutRoot: root, requestRender() {} };
 const footer = (ui.footerFactory as any)(host, plainTheme, footerData);
 try {
  const frame = () => renderLayoutFrame(root, 160, 24, () => {});
  const boxes = (box: any): any[] => [box, ...box.children.flatMap(boxes)];
  const nav = boxes(frame().root).find(box => stripAnsi(box.component.render(box.rect.width)[0] ?? "").includes(" MAIN   "));
  const tabX = stripAnsi(nav.component.render(nav.rect.width)[0]).indexOf("GIT");
  assert.ok(tabX >= 0, "GIT tab is visible");
  nav.component.handleMouse({ type: "click", button: "left", x: tabX, y: 0, screenX: nav.rect.x + tabX, screenY: 0, width: 50, height: 3, shift: false, alt: false, ctrl: false });
  frame(); for (let i = 0; i < 100 && !held; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(held); changed = true; await fire(handlers, "agent_end", ctx);
  release(); await changesSettled();
  for (let i = 0; i < 100 && !stripAnsi(frame().lines.join("\n")).includes("new.ts"); i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.match(stripAnsi(frame().lines.join("\n")), /new\.ts/);
 } finally { footer.dispose(); await fire(handlers, "session_shutdown", ctx); }
});

for (const trigger of ["agent_end", "session_worktree_register"] as const) {
 test(trigger === "agent_end" ? "turn end publishes MAIN Changes while Git History is pending" : "worktree registration still refreshes Git History", async t => {
  const home = scopedDoubleEscCancelConfigHome(t);
  writeFileSync(join(home, "sidebar-tabs.json"), JSON.stringify({ schema: "gentle-pi.sidebar-tabs/v1", policy: "on", main: "on", git: "on", gitHistory: "on", diff: "on" }));
  const { pi, handlers, tools } = fakePi();
  let updated = false;
  const historyRoots: string[] = [];
  let releaseHistory!: () => void;
  const historyGate = new Promise<void>(resolve => { releaseHistory = resolve; });
  gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home }, {
   activeProfile: () => undefined,
   scheduleChangesIdle: () => ({ cancel() {}, unref() {} }),
   gitRunner: (root, limit) => async args => {
    switch (args[0]) {
     case "worktree": return { code: 0, stdout: "worktree /repo\0branch refs/heads/main\0\0worktree /linked\0branch refs/heads/linked\0\0" };
     case "symbolic-ref": return { code: 0, stdout: "main\n" };
     case "rev-parse": return { code: 0, stdout: args[1] === "--show-toplevel" ? "/repo\n" : "abc\n" };
     case "-c": {
      historyRoots.push(root);
      const subject = updated ? "updated history" : "initial history";
      if (updated) await historyGate;
      return { code: 0, stdout: `* \x1eabc\x1f\x1f${subject}\x1e\n` };
     }
     case "status": return { code: 0, stdout: updated && !limit && root === "/repo" ? " M changed.ts\0" : "" };
     case "diff": return { code: 0, stdout: updated && !limit && root === "/repo" ? "4\t0\tchanged.ts\n" : "" };
     default: return { code: 0, stdout: "" };
    }
   },
  });
  const { ctx, ui } = fakeContext();
  let publishChanges!: () => void;
  const changesPublished = new Promise<void>(resolve => { publishChanges = resolve; });
  const setWidget = ctx.ui.setWidget.bind(ctx.ui);
  ctx.ui.setWidget = (...args: Parameters<typeof setWidget>) => {
   setWidget(...args);
   if (args[0] === "gentle-shell-changes" && args[1]) publishChanges();
  };
  await fire(handlers, "session_start", ctx);
  const root = new VStack([{ component: { render: () => ["TRANSCRIPT"], invalidate() {} }, basis: 0, grow: 1 }]);
  const host = { mode: "fullscreen", terminal: { rows: 24, columns: 160 }, layoutRoot: root, requestRender() {} };
  const footer = (ui.footerFactory as (tui: unknown, theme: ShellBarTheme, data: unknown) => { dispose(): void })(host, plainTheme, footerData);
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  try {
   const frame = () => renderLayoutFrame(root, 160, 24, () => {});
   const rows = () => stripAnsi(frame().lines.join("\n"));
   const boxes = (box: LayoutBox): LayoutBox[] => [box, ...box.children.flatMap(boxes)];
   const nav = boxes(frame().root).find(box => / MAIN +GIT /.test(stripAnsi(box.component.render(box.rect.width)[0] ?? "")));
   assert.ok(nav);
   const x = stripAnsi(nav.component.render(nav.rect.width)[0]).indexOf("GIT");
   assert.ok(x >= 0);
   assert.equal(nav.component.handleMouse?.({ type: "click", button: "left", x, y: 0, screenX: nav.rect.x + x, screenY: nav.rect.y, width: nav.rect.width, height: nav.rect.height, shift: false, alt: false, ctrl: false })?.handled, true);
   frame(); // Assign the Git rail's viewport before reading its card body.
   await new Promise(resolve => setImmediate(resolve));
   assert.match(rows(), /initial history/);
   assert.deepEqual(historyRoots, ["/repo"]);
   assert.equal(ui.widgets.has("gentle-shell-changes"), false);

   updated = true;
   if (trigger === "agent_end") {
    await Promise.race([fire(handlers, trigger, ctx).then(() => changesPublished), new Promise<never>((_, reject) => {
     watchdog = setTimeout(() => reject(new Error("MAIN Changes did not publish while Git History was held")), 1000);
    })]);
    const widget = ui.widgets.get("gentle-shell-changes") as (tui: unknown, theme: ShellBarTheme) => { render(width: number): string[] };
    assert.match(widget({}, plainTheme).render(140).join("\n"), /1 file · \+4 −0/);
   } else {
    assert.deepEqual(await tools.get(trigger)!.execute("register", { path: "/linked" }, undefined, undefined, ctx), {
     content: [{ type: "text", text: "Registered session worktree: /linked" }], details: { root: "/linked", sessionId: "shell-session" },
    });
    await new Promise(resolve => setImmediate(resolve));
   }
   assert.deepEqual(historyRoots, ["/repo", "/repo"], "the trigger refreshes the selected root exactly once");
   assert.match(rows(), /initial history/);
   assert.doesNotMatch(rows(), /updated history/);
   releaseHistory();
   await changesSettled();
   assert.match(rows(), /updated history/, "the held History response still publishes");
   assert.doesNotMatch(rows(), /initial history/);
  } finally {
   clearTimeout(watchdog);
   releaseHistory();
   await changesSettled();
   footer.dispose();
   await fire(handlers, "session_shutdown", ctx);
  }
 });
}

test("Git history checkbox controls reads and ignores stale results", async t => {
 const home = scopedDoubleEscCancelConfigHome(t);
 writeFileSync(join(home, "sidebar-tabs.json"), JSON.stringify({ schema: "gentle-pi.sidebar-tabs/v1", policy: "on", main: "on", git: "on", gitHistory: "off", diff: "on" }));
 const calls: string[][] = []; let hold = false, release: (() => void) | undefined, renders = 0;
 const { pi, handlers, commands } = fakePi();
 gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home, GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, {
  activeProfile: () => undefined, rootExists: () => true,
  gitRunner: () => async args => { calls.push(args); if (hold && args[0] === "-c") { hold = false; await new Promise<void>(resolve => { release = resolve; }); return { code: 0, stdout: "* \x1eabc\x1f\x1fstale history\x1e\n" }; } return { code: 0, stdout: args[0] === "worktree" ? "worktree /repo\0\0" : args[0] === "symbolic-ref" ? "main" : args[0] === "rev-parse" ? (args[1] === "--show-toplevel" ? "/repo\n" : "abc") : args[0] === "-c" ? "* \x1eabc\x1f\x1ffresh history\x1e\n" : args[0] === "status" ? " M preserved.ts\0" : "" }; },
 });
 const { ctx, ui, overlayReady } = fakeContext(); await fire(handlers, "session_start", ctx);
 const root = new VStack([{ component: { render: () => ["TRANSCRIPT"], invalidate() {} }, basis: 0, grow: 1 }]);
 const host = { mode: "fullscreen", terminal: { rows: 24, columns: 160 }, layoutRoot: root, requestRender() { renders++; } };
 const footer = (ui.footerFactory as any)(host, plainTheme, footerData); let pending: Promise<unknown> | undefined;
 try {
  const frame = () => renderLayoutFrame(root, 160, 24, () => {});
  const boxes = (box: any): any[] => [box, ...box.children.flatMap(boxes)];
  const nav = boxes(frame().root).find(box => stripAnsi(box.component.render(box.rect.width)[0] ?? "").includes(" MAIN   "));
  const tabX = stripAnsi(nav.component.render(nav.rect.width)[0]).indexOf("GIT");
  assert.ok(tabX >= 0, "GIT tab is visible");
  nav.component.handleMouse({ type: "click", button: "left", x: tabX, y: 0, screenX: nav.rect.x + tabX, screenY: 0, width: 50, height: 3, shift: false, alt: false, ctrl: false });
  for (let i = 0; i < 10; i++) { frame(); await new Promise(resolve => setImmediate(resolve)); }
  assert.doesNotMatch(stripAnsi(frame().lines.join("\n")), /fresh history/);
  assert.match(stripAnsi(frame().lines.join("\n")), /preserved\.ts/);
  assert.equal(calls.filter(args => args[0] === "-c" || args[0] === "symbolic-ref").length, 0, "initially disabled history does not load");
  calls.length = 0; for (let i = 0; i < 5; i++) frame(); await new Promise(resolve => setTimeout(resolve, 20)); assert.equal(calls.length, 0, "initially disabled history stays idle");
  pending = commands.get("gentle:customize")!.handler("", ctx); await overlayReady;
  assert.ok(findCustomizeRow(ui, "Configure tabs")); ui.overlayView!.handleInput("\r");
  ui.overlayView!.handleInput("\x1b[B"); ui.overlayView!.handleInput("\x1b[B");
  const toggle = async () => { const before = JSON.parse(readFileSync(join(home, "sidebar-tabs.json"), "utf8")).gitHistory; ui.overlayView!.handleInput(" "); await new Promise(resolve => setImmediate(resolve)); assert.notEqual(JSON.parse(readFileSync(join(home, "sidebar-tabs.json"), "utf8")).gitHistory, before); };
  calls.length = 0; await toggle(); for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve));
  assert.match(stripAnsi(frame().lines.join("\n")), /fresh history/, "enabling initially disabled history loads it");
  assert.equal(calls.filter(args => args[0] === "-c").length, 1);
  calls.length = 0; for (let i = 0; i < 5; i++) frame(); await new Promise(resolve => setTimeout(resolve, 20)); assert.equal(calls.length, 0, "initial load adds no idle or frame queries");
  await toggle();
  assert.equal(calls.length, 0, "disabling loaded history starts no reads");
  assert.doesNotMatch(stripAnsi(frame().lines.join("\n")), /fresh history/);
  assert.match(stripAnsi(frame().lines.join("\n")), /preserved\.ts/);
  await fire(handlers, "agent_end", ctx); await changesSettled();
  assert.equal(calls.filter(args => args[0] === "-c" || args[0] === "symbolic-ref").length, 0, "disabled history does not refresh at turn end");
  calls.length = 0; await toggle(); for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve));
  assert.match(stripAnsi(frame().lines.join("\n")), /fresh history/);
  assert.equal(calls.filter(args => args[0] === "-c").length, 1);
  calls.length = 0; for (let i = 0; i < 5; i++) frame(); await new Promise(resolve => setTimeout(resolve, 20)); assert.equal(calls.length, 0);
  hold = true; await fire(handlers, "agent_end", ctx); for (let i = 0; i < 100 && !release; i++) await new Promise(resolve => setTimeout(resolve, 5)); assert.ok(release);
  calls.length = 0; await toggle(); assert.equal(calls.length, 0, "disabling pending history starts no reads");
  await toggle(); for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.filter(args => args[0] === "-c").length, 1, "re-enable starts exactly one fresh load before stale completion");
  assert.match(stripAnsi(frame().lines.join("\n")), /fresh history/);
  assert.match(stripAnsi(frame().lines.join("\n")), /preserved\.ts/);
  calls.length = 0; const before = renders; release(); for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(renders, before, "stale completion does not publish"); assert.equal(calls.length, 0, "stale completion starts no further reads");
  assert.match(stripAnsi(frame().lines.join("\n")), /fresh history/); assert.doesNotMatch(stripAnsi(frame().lines.join("\n")), /stale history/);
  calls.length = 0; for (let i = 0; i < 5; i++) frame(); await new Promise(resolve => setTimeout(resolve, 20)); assert.equal(calls.length, 0, "overlapping lifecycle adds no idle or frame queries");
 } finally { ui.closeOverlay?.(); if (pending) await pending; footer.dispose(); await fire(handlers, "session_shutdown", ctx); }
});

test("Diff toggle refreshes selected root without frame queries", async t => {
 const home = scopedDoubleEscCancelConfigHome(t);
 writeFileSync(join(home, "sidebar-tabs.json"), JSON.stringify({ schema: "gentle-pi.sidebar-tabs/v1", policy: "on", main: "on", git: "on", gitHistory: "on", diff: "off" }));
 const calls: string[][] = [];
 let hold = false, release: (() => void) | undefined, currentFile = "toggle.ts", renders = 0;
 const { pi, handlers, commands } = fakePi();
 gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home, GENTLE_PI_SHELL_CHANGES_WATCH_MS: "5" }, {
  activeProfile: () => undefined, rootExists: () => true,
  gitRunner: () => async args => { calls.push(args); if (hold && args[0] === "status") { hold = false; await new Promise<void>(resolve => { release = resolve; }); return { code: 0, stdout: " M stale.ts\0" }; } return { code: 0, stdout: args[0] === "worktree" ? "worktree /repo\0\0" : args[0] === "rev-parse" ? "/repo\n" : args[0] === "status" ? ` M ${currentFile}\0` : "" }; },
 });
 const { ctx, ui, overlayReady } = fakeContext(); await fire(handlers, "session_start", ctx);
 const root = new VStack([{ component: { render: () => ["TRANSCRIPT"], invalidate() {} }, basis: 0, grow: 1 }]);
 const host = { mode: "fullscreen", terminal: { rows: 24, columns: 160 }, layoutRoot: root, requestRender() { renders++; } };
 const footer = (ui.footerFactory as any)(host, plainTheme, footerData);
 let pending: Promise<unknown> | undefined;
 try {
  const frame = () => renderLayoutFrame(root, 160, 24, () => {});
  const boxes = (box: any): any[] => [box, ...box.children.flatMap(boxes)];
  const nav = boxes(frame().root).find(box => stripAnsi(box.component.render(box.rect.width)[0] ?? "").includes(" MAIN   "));
  const tabX = stripAnsi(nav.component.render(nav.rect.width)[0]).indexOf("GIT");
  assert.ok(tabX >= 0, "GIT tab is visible");
  nav.component.handleMouse({ type: "click", button: "left", x: tabX, y: 0, screenX: nav.rect.x + tabX, screenY: 0, width: 50, height: 3, shift: false, alt: false, ctrl: false });
  frame(); for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve));
  pending = commands.get("gentle:customize")!.handler("", ctx); await overlayReady;
  assert.ok(findCustomizeRow(ui, "Configure tabs")); ui.overlayView!.handleInput("\r");
  ui.overlayView!.handleInput("\x1b[B"); ui.overlayView!.handleInput("\x1b[B"); ui.overlayView!.handleInput("\x1b[B");
  const toggle = async () => {
   const before = JSON.parse(readFileSync(join(home, "sidebar-tabs.json"), "utf8")).diff;
   ui.overlayView!.handleInput(" "); await new Promise(resolve => setImmediate(resolve));
   assert.notEqual(JSON.parse(readFileSync(join(home, "sidebar-tabs.json"), "utf8")).diff, before, "toggle action applied");
  };
  calls.length = 0; await toggle();
  for (let i = 0; i < 100 && !stripAnsi(frame().lines.join("\n")).includes("toggle.ts"); i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.match(stripAnsi(frame().lines.join("\n")), /toggle\.ts/);
  assert.equal(calls.filter(args => args[0] === "status").length, 1);
  calls.length = 0; for (let i = 0; i < 5; i++) frame(); await new Promise(resolve => setImmediate(resolve)); assert.equal(calls.length, 0);
  await toggle(); assert.equal(calls.length, 0, "disable starts no Git read");
  hold = true; await toggle();
  for (let i = 0; i < 100 && !release; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(release); calls.length = 0; await toggle();
  assert.equal(calls.length, 0, "disable while pending starts no Git read");
  currentFile = "fresh.ts"; await toggle();
  for (let i = 0; i < 100 && !stripAnsi(frame().lines.join("\n")).includes("fresh.ts"); i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.match(stripAnsi(frame().lines.join("\n")), /fresh\.ts/, "new scan completes before the older scan");
  assert.equal(calls.filter(args => args[0] === "status").length, 1, "re-enable starts exactly one scan");
  calls.length = 0; const beforeStale = renders;
  release(); for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(renders, beforeStale, "stale scan does not publish or request a render");
  assert.match(stripAnsi(frame().lines.join("\n")), /fresh\.ts/);
  assert.doesNotMatch(stripAnsi(frame().lines.join("\n")), /stale\.ts/);
  assert.equal(calls.length, 0, "stale scan makes no further Git queries");
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(calls.length, 0, "no background polling after toggle even with a 5ms watch setting");
 } finally { ui.closeOverlay?.(); if (pending) await pending; footer.dispose(); await fire(handlers, "session_shutdown", ctx); }
});

test("Git selector switches history and changes without hidden or frame Git calls", async t => {
 const home = scopedDoubleEscCancelConfigHome(t);
 writeFileSync(join(home, "sidebar-tabs.json"), JSON.stringify({ schema: "gentle-pi.sidebar-tabs/v1", policy: "on" }));
 const calls: Array<{ root: string; args: string[]; limit?: number }> = [];
 let tracked = "worktree.ts";
 let extra = false, deferCount = false, hold = false, releaseLate: (() => void) | undefined, renders = 0, holdRoot = "/repo";
 let initialHeld = false, releaseInitial!: () => void;
 const initialLoad = new Promise<void>(resolve => { releaseInitial = resolve; });
 const { pi, handlers } = fakePi();
 gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home, GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, {
  activeProfile: () => undefined, rootExists: () => true,
  changesLineCache: () => ({
   beginScan: () => async (inventories, known) => {
    for (const { files } of inventories) for (const file of files) {
     if (file.status !== "untracked") continue;
     if (deferCount) file.countsUnavailable = "deferred";
     else { file.added = 3; file.diffRevision = "12:123"; known?.add(file); }
    }
   },
   retainRoots: () => {},
  }),
  gitRunner: (root, limit) => async args => {
   calls.push({ root, args, limit });
   if (!initialHeld && limit && root === "/repo" && args[0] === "status") { initialHeld = true; await initialLoad; }
   const file = root === "/main" ? "main.ts" : tracked;
   const output = args[0] === "worktree" ? "worktree /main\0\0worktree /repo\0\0worktree /sibling\0\0" : args[0] === "rev-parse" ? (args[1] === "--show-toplevel" ? "/repo\n" : "abc\n") : args[0] === "symbolic-ref" ? (root === "/main" ? "main\n" : "feature\n") : args[0] === "-c" ? `* \x1eabc\x1f\x1ffeat: ${root} history\x1e\n` : args[0] === "status" ? `${file ? ` M ${file}\0` : ""}${extra && root === "/repo" ? "?? created.ts\0" : ""}` : args[0] === "diff" && file ? `${root === "/main" ? "7\t3" : "1\t0"}\t${file}\n` : "";
   if (hold && Boolean(limit) === (holdRoot === "/main") && root === holdRoot && args[0] === "status") { hold = false; await new Promise<void>(resolve => { releaseLate = resolve; }); }
   return { code: 0, stdout: output };
  },
 });
 const { ctx, ui } = fakeContext(); await fire(handlers, "session_start", ctx);
 const root = new VStack([{ component: { render: () => ["TRANSCRIPT"], invalidate() {} }, basis: 0, grow: 1 }]);
 const host = { mode: "fullscreen", terminal: { rows: 24, columns: 160 }, layoutRoot: root, requestRender() { renders++; } };
 const footer = (ui.footerFactory as any)(host, plainTheme, footerData);
 try {
  const frame = () => renderLayoutFrame(root, 160, 24, () => {});
  const boxes = (box: any): any[] => [box, ...box.children.flatMap(boxes)];
  const navClick = (label: string) => {
   const nav = boxes(frame().root).find(box => stripAnsi(box.component.render(box.rect.width)[0] ?? "").includes(label) && stripAnsi(box.component.render(box.rect.width)[0] ?? "").includes("GIT"));
   const row = stripAnsi(nav.component.render(nav.rect.width)[0]);
   return nav.component.handleMouse({ type: "click", button: "left", x: row.indexOf(label), y: 0, screenX: nav.rect.x + row.indexOf(label), screenY: nav.rect.y, width: nav.rect.width, height: nav.rect.height, shift: false, alt: false, ctrl: false });
  };
  calls.length = 0; for (let i = 0; i < 4; i++) frame(); await new Promise(resolve => setImmediate(resolve)); assert.equal(calls.length, 0);
  assert.equal(navClick("GIT")?.handled, true); frame(); for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
  assert.match(stripAnsi(frame().lines.join("\n")), / GIT (?= {2})/, "navigation must select Git before checking its contents");
  const scroll = boxes(frame().root).find(box => typeof box.component.getContentWidth === "function").component;
  const rows = () => scroll.render(50).map(stripAnsi);
  const diagnostics = () => JSON.stringify({ rows: rows(), calls }, null, 2);
  // Five event-loop turns do not mean the initial Changes scan has completed.
  // Hold its status response so this remains a deterministic pending-state probe.
  const heldDeadline = Date.now() + 1_000;
  while (!initialHeld && Date.now() < heldDeadline) { await new Promise(resolve => setTimeout(resolve, 5)); frame(); }
  assert.ok(initialHeld, diagnostics());
  assert.match(rows().join("\n"), /Loading changes/, diagnostics());
  assert.doesNotMatch(rows().join("\n"), /worktree\.ts/, diagnostics());
  releaseInitial();
  const readyDeadline = Date.now() + 1_000;
  while (Date.now() < readyDeadline && !(/worktree\.ts/.test(rows().join("\n")) && /\/repo history/.test(rows().join("\n")))) {
   await new Promise(resolve => setTimeout(resolve, 5)); frame();
  }
  assert.match(rows().join("\n"), /WORKTREE/); assert.match(rows().join("\n"), /worktree\.ts/, diagnostics()); assert.match(rows().join("\n"), /\/repo history/, diagnostics());
  assert.match(rows().join("\n"), /\+1 -0 *(?:│|\n|$)/, "worktree totals need no warning when complete");
  tracked = "shared.ts";
  const turnArgs = [
   ["worktree", "list", "--porcelain", "-z"],
   ["rev-parse", "--verify", "-q", "HEAD"],
   ["diff", "--numstat", "HEAD"],
   ["status", "--porcelain=v1", "--untracked-files=all", "-z"],
   ["symbolic-ref", "--quiet", "--short", "HEAD"],
   ["rev-parse", "--verify", "-q", "HEAD"],
   ["-c", "color.ui=false", "log", "--graph", "--no-color", "--max-count=50", "--format=%x1e%h%x1f%D%x1f%s%x1e", "HEAD"],
  ];
  const sharedTurn = async (turnContext = ctx) => {
   calls.length = 0;
   await fire(handlers, "agent_end", turnContext); await changesSettled();
   const byArgv = (a: string[], b: string[]) => JSON.stringify(a).localeCompare(JSON.stringify(b));
   assert.deepEqual(calls.map(call => call.args).sort(byArgv), [...turnArgs].sort(byArgv), "settled same-root turn runs seven Git commands");
   assert.ok(calls.every(call => call.root === "/repo"));
   assert.equal(calls.filter(call => call.limit && ["diff", "status"].includes(call.args[0])).length, 0);
   frame(); // The host consumes the invalidated rail on the next frame.
  };
  await sharedTurn();
  assert.match(rows().join("\n"), /shared\.ts/);
  assert.match(rows().join("\n"), /\+1 -0 *(?:│|\n|$)/);
  assert.match(rows().join("\n"), /\/repo history/);
  assert.doesNotMatch(rows().join("\n"), /worktree\.ts|\/repo\/shared\.ts/);
  const sharedRenders = renders;
  await sharedTurn();
  assert.equal(renders, sharedRenders, "unchanged shared turn does not request a render");
  tracked = "";
  await sharedTurn();
  assert.match(rows().join("\n"), /No changes\./);
  assert.doesNotMatch(rows().join("\n"), /shared\.ts|Counts unavailable/);
  tracked = "worktree.ts";
  extra = true;
  const otherSession = { ...ctx, sessionManager: { ...ctx.sessionManager, getSessionId: () => "other-session" } } as ExtensionContext;
  const beforeOtherSession = calls.length;
  await fire(handlers, "agent_end", otherSession); await changesSettled();
  assert.equal(calls.length, beforeOtherSession, "another session cannot scan the selected root");
  assert.doesNotMatch(rows().join("\n"), /created\.ts/);
  // Pi creates a new context wrapper for each event in the same session.
  await sharedTurn({ ...ctx });
  assert.match(rows().join("\n"), /created\.ts.*\+3 \[diff\]/, "turn end adopts completed untracked counts with a fresh context");
  assert.match(rows().join("\n"), /\+4 -0 *(?:│|\n|$)/, "completed counts stay unqualified on the shared path");
  const beforeUnchanged = renders;
  await sharedTurn();
  assert.equal(renders, beforeUnchanged, "unchanged untracked turn does not request a render");
  deferCount = true;
  calls.length = 0;
  await fire(handlers, "agent_end", ctx); await changesSettled();
  assert.deepEqual(calls.filter(call => call.limit && ["diff", "status"].includes(call.args[0])).map(call => call.args[0]), ["diff", "status"], "deferred untracked counts keep the bounded direct reader");
  frame(); assert.match(rows().join("\n"), /created\.ts/);
  extra = false; tracked = "late.ts";
  hold = true; await fire(handlers, "agent_end", ctx);
  for (let i = 0; i < 100 && !releaseLate; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(releaseLate);
  frame();
  const selector = rows().findIndex((line: string) => line.includes("WORKTREE"));
  assert.doesNotMatch(rows()[selector], /[╭╮▾▸✿]/, "selector is a standalone row, not a card header");
  const selectorRow = rows()[selector];
  assert.match(selectorRow, /^ +MAIN │ WORKTREE *$/, "root choices sit together outside the cards");
  const mainX = rows()[selector].indexOf("MAIN");
  scroll.handleMouse({ type: "click", button: "left", x: mainX, y: selector, screenX: 110 + mainX, screenY: selector, width: 50, height: 20, shift: false, alt: false, ctrl: false });
  frame(); for (let i = 0; i < 100 && !rows().join("\n").includes("main.ts"); i++) { await new Promise(resolve => setTimeout(resolve, 10)); frame(); }
  assert.match(rows().join("\n"), /main\.ts/, JSON.stringify(calls)); assert.match(rows().join("\n"), /\/main history/); assert.doesNotMatch(rows().join("\n"), /worktree\.ts|\/repo history/);
  const mainSelectedRow = rows()[selector];
  assert.equal(mainSelectedRow.indexOf("MAIN"), selectorRow.indexOf("MAIN"), "MAIN remains stationary on selection");
  assert.equal(mainSelectedRow.indexOf("WORKTREE"), selectorRow.indexOf("WORKTREE"), "WORKTREE remains stationary on selection");
  assert.match(rows().join("\n"), /\+7 -3 *(?:│|\n|$)/, "selected main root supplies complete totals");
  const beforeLate = renders; releaseLate!(); await changesSettled();
  assert.equal(renders, beforeLate, "stale root result does not render");
  frame(); assert.doesNotMatch(rows().join("\n"), /created\.ts|worktree\.ts|late\.ts/);
  assert.equal(calls.some(call => call.root === "/sibling"), false);
  calls.length = 0; for (let i = 0; i < 5; i++) frame(); await new Promise(resolve => setImmediate(resolve)); assert.equal(calls.length, 0);
  navClick("MAIN"); frame(); calls.length = 0; for (let i = 0; i < 5; i++) frame(); await new Promise(resolve => setImmediate(resolve)); assert.equal(calls.length, 0);
  await fire(handlers, "agent_end", { ...ctx }); await changesSettled();
  assert.equal(calls.some(call => call.root === "/main"), false, "hidden Git does not query the selected root");
  navClick("GIT"); frame();
  // Re-entry keeps the selected root (MAIN) and its painted cards.
  holdRoot = "/main";
  for (let i = 0; i < 100 && !stripAnsi(frame().lines.join("\n")).includes("main.ts"); i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.match(scroll.render(50).join("\n"), /\x1b\[4mMAIN\x1b\[24m/, "re-entry keeps the painted MAIN root");
  calls.length = 0;
  hold = true; releaseLate = undefined; await fire(handlers, "agent_end", ctx);
  for (let i = 0; i < 100 && !releaseLate; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(releaseLate);
  assert.deepEqual(calls.filter(call => call.root === "/main" && ["diff", "status"].includes(call.args[0])), [
   { root: "/main", args: ["diff", "--numstat", "HEAD"], limit: 1024 * 1024 },
   { root: "/main", args: ["status", "--porcelain=v1", "--untracked-files=all", "-z"], limit: 1024 * 1024 },
  ], "selected but unregistered root keeps the bounded direct reader");
  footer.dispose();
  const afterDispose = renders; releaseLate!(); await changesSettled();
  assert.equal(renders, afterDispose, "disposed sidebar discards late results");
 } finally { releaseInitial(); releaseLate?.(); footer.dispose(); await fire(handlers, "session_shutdown", ctx); }
});

test("GIT tab re-entry reconciles roots without resetting a surviving selection", async t => {
 const home = scopedDoubleEscCancelConfigHome(t);
 writeFileSync(join(home, "sidebar-tabs.json"), JSON.stringify({ schema: "gentle-pi.sidebar-tabs/v1", policy: "on" }));
 const calls: Array<{ root: string; args: string[] }> = [];
 let discoveredMain = "/main", discoveredWt = "/repo";
 let failedMain = false;
 const name = (root: string) => root === "/main" ? "main" : "worktree";
 const { pi, handlers } = fakePi();
 gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home, GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, {
  activeProfile: () => undefined, rootExists: () => true,
  gitRunner: root => async args => {
   calls.push({ root, args });
   if (failedMain && root === "/main") return { code: 128, stdout: "" };
   const output = args[0] === "worktree" ? `worktree ${discoveredMain}\0\0worktree ${discoveredWt}\0\0`
    : args[0] === "rev-parse" ? (args[1] === "--show-toplevel" ? `${discoveredWt}\n` : "abc\n")
    : args[0] === "symbolic-ref" ? `${name(root)}\n`
    : args[0] === "-c" ? `* \x1eabc\x1f\x1ffeat: ${name(root)} history\x1e\n`
    : args[0] === "status" ? ` M ${name(root)}.ts\0`
    : args[0] === "diff" ? `2\t1\t${name(root)}.ts\n` : "";
   return { code: 0, stdout: output };
  },
 });
 const { ctx, ui } = fakeContext(); await fire(handlers, "session_start", ctx);
 const root = new VStack([{ component: { render: () => ["TRANSCRIPT"], invalidate() {} }, basis: 0, grow: 1 }]);
 const host = { mode: "fullscreen", terminal: { rows: 24, columns: 160 }, layoutRoot: root, requestRender() {} };
 const footer = (ui.footerFactory as any)(host, plainTheme, footerData);
 try {
  const frame = () => renderLayoutFrame(root, 160, 24, () => {});
  const boxes = (box: any): any[] => [box, ...box.children.flatMap(boxes)];
  const navClick = (label: string) => {
   const nav = boxes(frame().root).find(box => stripAnsi(box.component.render(box.rect.width)[0] ?? "").includes(label) && stripAnsi(box.component.render(box.rect.width)[0] ?? "").includes("GIT"));
   const row = stripAnsi(nav.component.render(nav.rect.width)[0]);
   return nav.component.handleMouse({ type: "click", button: "left", x: row.indexOf(label), y: 0, screenX: nav.rect.x + row.indexOf(label), screenY: nav.rect.y, width: nav.rect.width, height: nav.rect.height, shift: false, alt: false, ctrl: false });
  };
  const scroll = () => boxes(frame().root).find(box => typeof box.component.getContentWidth === "function")!.component;
  const rows = () => scroll().render(50).map(stripAnsi);
  const waitFor = async (needle: string) => { for (let i = 0; i < 100 && !rows().join("\n").includes(needle); i++) { frame(); await new Promise(resolve => setTimeout(resolve, 5)); } assert.ok(rows().join("\n").includes(needle), needle); };
  const clickSelector = (label: string) => {
   const y = rows().findIndex((row: string) => row.includes("WORKTREE")); assert.ok(y >= 0);
   const x = rows()[y]!.indexOf(label);
   return scroll().handleMouse({ type: "click", button: "left", x, y, screenX: x, screenY: y, width: 50, height: 20, shift: false, alt: false, ctrl: false });
  };
  navClick("GIT");
  await waitFor("worktree.ts");
  assert.equal(clickSelector("MAIN")?.handled, true);
  await waitFor("main.ts");
  const discoveries = calls.filter(call => call.args[0] === "worktree").length;
  navClick("MAIN"); frame();
  navClick("GIT"); frame();
  await waitFor("main.ts");
  // Let any re-entry discovery and reload settle before proving it never ran.
  for (let i = 0; i < 10; i++) { frame(); await new Promise(resolve => setTimeout(resolve, 5)); }
  const text = rows().join("\n");
  assert.match(scroll().render(50).join("\n"), /\x1b\[4mMAIN\x1b\[24m/, "re-entry preserves the selected root");
  assert.match(text, /main history/);
  assert.doesNotMatch(text, /worktree\.ts|worktree history/);
  assert.equal(calls.filter(call => call.args[0] === "worktree").length, discoveries + 1, "re-entry reconciles root metadata");
  // A removed selection falls back to the surviving worktree; the cached frame
  // stays painted until the fallback root answers.
  failedMain = true;
  discoveredMain = "/replacement-main"; discoveredWt = "/replacement";
  navClick("MAIN"); frame(); navClick("GIT"); frame();
  await waitFor("worktree.ts");
  assert.doesNotMatch(rows().join("\n"), /main\.ts|main history/, "removed MAIN selection falls back to the surviving worktree");
  // A surviving selection keeps painting; its real read failures stay visible.
  failedMain = false; discoveredMain = "/main";
  navClick("MAIN"); frame(); navClick("GIT"); frame();
  for (let i = 0; i < 10; i++) { frame(); await new Promise(resolve => setImmediate(resolve)); }
  clickSelector("MAIN"); await waitFor("main.ts");
  failedMain = true;
  navClick("MAIN"); frame(); navClick("GIT"); frame();
  await waitFor("history unavailable");
  await waitFor("Counts unavailable");
  assert.match(scroll().render(50).join("\n"), /\x1b\[4mMAIN\x1b\[24m/);
 } finally { footer.dispose(); await fire(handlers, "session_shutdown", ctx); }
});

test("Git root switch paints the last good cards until the other root answers", async t => {
 const home = scopedDoubleEscCancelConfigHome(t);
 writeFileSync(join(home, "sidebar-tabs.json"), JSON.stringify({ schema: "gentle-pi.sidebar-tabs/v1", policy: "on" }));
 let gate: Promise<void> | undefined, open: (() => void) | undefined, holding = false;
 const fileReads: Array<{ root: string; args: string[] }> = [];
 const name = (root: string) => root === "/main" ? "main" : "worktree";
 const { pi, handlers } = fakePi();
 gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home, GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, {
  activeProfile: () => undefined, rootExists: () => true,
  gitRunner: (root, limit) => async args => {
   fileReads.push({ root, args });
   const pending = gate;
   if (holding && root === "/main" && limit && pending) await pending;
   if (args[0] === "-c") return { code: 0, stdout: Array.from({ length: 30 }, (_, i) => `* \x1eabc\x1f\x1ffeat: ${name(root)} history ${i}\x1e\n`).join("") };
   if (args[0] === "status") return { code: 0, stdout: ` M ${name(root)}.ts\0` + Array.from({ length: 15 }, (_, i) => ` M z${name(root)}${String(i).padStart(2, "0")}.ts\0`).join("") };
   const output = args[0] === "worktree" ? "worktree /main\0\0worktree /repo\0\0"
    : args[0] === "rev-parse" ? (args[1] === "--show-toplevel" ? "/repo\n" : "abc\n")
    : args[0] === "symbolic-ref" ? `${name(root)}\n`
    : args[0] === "-c" ? `* \x1eabc\x1f\x1ffeat: ${name(root)} history\x1e\n`
    : args[0] === "status" ? ` M ${name(root)}.ts\0`
    : args[0] === "diff" ? `2\t1\t${name(root)}.ts\n` : "";
   return { code: 0, stdout: output };
  },
 });
 const { ctx, ui } = fakeContext(); await fire(handlers, "session_start", ctx);
 const root = new VStack([{ component: { render: () => ["TRANSCRIPT"], invalidate() {} }, basis: 0, grow: 1 }]);
 const host = { mode: "fullscreen", terminal: { rows: 24, columns: 160 }, layoutRoot: root, requestRender() {} };
 const footer = (ui.footerFactory as any)(host, plainTheme, footerData);
 try {
  const frame = () => renderLayoutFrame(root, 160, 24, () => {});
  const boxes = (box: any): any[] => [box, ...box.children.flatMap(boxes)];
  const scroll = () => boxes(frame().root).find(box => typeof box.component.getContentWidth === "function")!.component;
  const rows = () => scroll().render(50).map(stripAnsi);
  const waitFor = async (needle: string) => { for (let i = 0; i < 100 && !rows().join("\n").includes(needle); i++) { frame(); await new Promise(resolve => setTimeout(resolve, 5)); } assert.ok(rows().join("\n").includes(needle), needle); };
  const clickSelector = (label: string) => {
   const y = rows().findIndex((row: string) => row.includes("WORKTREE")); assert.ok(y >= 0);
   const x = rows()[y]!.indexOf(label);
   return scroll().handleMouse({ type: "click", button: "left", x, y, screenX: x, screenY: y, width: 50, height: 20, shift: false, alt: false, ctrl: false });
  };
  const nav = boxes(frame().root).find(box => stripAnsi(box.component.render(box.rect.width)[0] ?? "").includes(" MAIN   "));
  assert.ok(nav, "the layout exposes the MAIN tab");
  const tabX = stripAnsi(nav.component.render(nav.rect.width)[0]).indexOf("GIT");
  assert.ok(tabX >= 0, "GIT tab is visible");
  nav.component.handleMouse({ type: "click", button: "left", x: tabX, y: 0, screenX: nav.rect.x + tabX, screenY: 0, width: 50, height: 3, shift: false, alt: false, ctrl: false });
  await waitFor("worktree.ts");
  const wheel = (y: number) => scroll().handleMouse({ type: "wheel", button: "none", wheelDelta: 3, x: 5, y, screenX: 5, screenY: y, width: 50, height: 20, shift: false, alt: false, ctrl: false });
  wheel(rows().findIndex((row: string) => row.includes("worktree history")));
  wheel(rows().findIndex((row: string) => row.includes("worktree.ts")));
  frame();
  const scrolled = rows().join("\n");
  assert.match(scrolled, /worktree history 3/);
  assert.doesNotMatch(scrolled, /M worktree\.ts/);
  gate = new Promise<void>(resolve => { open = resolve; }); holding = true;
  assert.equal(clickSelector("MAIN")?.handled, true);
  const intermediate: string[] = [];
  for (let i = 0; i < 6; i++) { frame(); intermediate.push(rows().join("\n")); await new Promise(resolve => setImmediate(resolve)); }
  for (const text of intermediate) {
   assert.match(text, /MAIN │ WORKTREE/);
   assert.match(scroll().render(50).join("\n"), /\x1b\[4mWORKTREE\x1b\[24m/, "selector names the painted root, not the pending request");
   assert.doesNotMatch(text, /history unavailable|Counts unavailable/, text);
   assert.match(text, /worktree history/, "the last good history frame keeps painting");
   assert.equal(text, scrolled, "selector and both scroll offsets stay with the painted frame");
   assert.doesNotMatch(text, /main\.ts/);
  }
  const fileY = rows().findIndex((row: string) => /zworktree\d+\.ts/.test(row));
  const clickedFile = rows()[fileY]!.match(/zworktree\d+\.ts/)![0];
  const fileX = rows()[fileY]!.indexOf(clickedFile);
  scroll().handleMouse({ type: "click", button: "left", x: fileX, y: fileY, screenX: fileX, screenY: fileY, width: 50, height: 20, shift: false, alt: false, ctrl: false });
  for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve));
  assert.ok(fileReads.some(read => read.root === "/repo" && read.args.includes(clickedFile)), "pending-root file clicks load the painted worktree diff");
  ui.closeOverlay?.();
  holding = false; const resolve = open; gate = undefined; open = undefined; resolve?.();
  await waitFor("main.ts");
  const text = rows().join("\n");
  assert.match(text, /main history/);
  assert.doesNotMatch(text, /worktree history|worktree\.ts|unavailable/);
  // A root already painted swaps at once, without a loading frame.
  gate = new Promise<void>(resolve => { open = resolve; }); holding = true;
  assert.equal(clickSelector("WORKTREE")?.handled, true);
  const cached = rows().join("\n");
  assert.match(cached, /worktree history/);
  assert.doesNotMatch(cached, /history unavailable|Counts unavailable/);
  frame(); assert.match(rows().join("\n"), /worktree history/);
  holding = false; const late = open; gate = undefined; open = undefined; late?.();
  assert.equal(rows().join("\n"), scrolled, "returning to a cached root restores both offsets");
 } finally { footer.dispose(); await fire(handlers, "session_shutdown", ctx); }
});

test("Git root selector stays outside and right-aligned for both card styles, including Changes only", async t => {
 const previousStyle = cardStyle(); const previousSurface = chromeSurface();
 t.after(() => { setCardStyle(previousStyle); setChromeSurface(previousSurface); });
 for (const surface of ["tinted", "transparent"] as const) for (const style of [CARD_STYLE.NEON, CARD_STYLE.FLOAT]) for (const gitHistory of ["on", "off"] as const) {
  const home = scopedDoubleEscCancelConfigHome(t);
  writeCardStyle(style, { gentlePiConfigHome: home });
  writeFileSync(join(home, "sidebar-tabs.json"), JSON.stringify({ schema: "gentle-pi.sidebar-tabs/v1", policy: "on", main: "on", git: "on", gitHistory, diff: "on" }));
  writeVisualSettings({ ...DEFAULT_VISUAL_SETTINGS, surface }, { gentlePiConfigHome: home });
  const { pi, handlers } = fakePi();
  gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home, GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, { activeProfile: () => undefined, rootExists: () => true, gitRunner: () => async args => ({ code: 0, stdout: args[0] === "worktree" ? "worktree /main\0\0worktree /repo\0\0worktree /sibling\0\0" : args[0] === "rev-parse" ? (args[1] === "--show-toplevel" ? "/repo\n" : "abc\n") : args[0] === "symbolic-ref" ? "feature\n" : args[0] === "-c" ? "* \x1eabc\x1f\x1fhistory\x1e\n" : "" }) });
  const { ctx, ui } = fakeContext(); await fire(handlers, "session_start", ctx);
  const root = new VStack([{ component: { render: () => ["TRANSCRIPT"], invalidate() {} }, basis: 0, grow: 1 }]);
  const host = { mode: "fullscreen", terminal: { rows: 24, columns: 140 }, layoutRoot: root, requestRender() {} };
  const painted = { ...plainTheme, fg: (role: string, text: string) => `\x1b[${role === "accent" ? 31 : 37}m${text}\x1b[39m`, bg: (_role: string, text: string) => `\x1b[48;5;22m${text}\x1b[49m` };
  const footer = (ui.footerFactory as any)(host, painted, footerData);
  try {
   const frame = () => renderLayoutFrame(root, host.terminal.columns, 24, () => {});
   const boxes = (box: any): any[] => [box, ...box.children.flatMap(boxes)];
   const nav = boxes(frame().root).find(box => stripAnsi(box.component.render(box.rect.width)[0] ?? "").includes(" MAIN   "));
   const navRow = stripAnsi(nav.component.render(nav.rect.width)[0]);
   nav.component.handleMouse({ type: "click", button: "left", x: navRow.indexOf("GIT"), y: 0, screenX: 0, screenY: 0, width: nav.rect.width, height: nav.rect.height, shift: false, alt: false, ctrl: false });
   for (let i = 0; i < 100 && !stripAnsi(frame().lines.join("\n")).includes("WORKTREE"); i++) await new Promise(resolve => setTimeout(resolve, 5));
   const scroll = boxes(frame().root).find(box => typeof box.component.getContentWidth === "function").component;
   const rows = () => scroll.render(50).map(stripAnsi);
   const y = rows().findIndex((row: string) => row.includes("WORKTREE")); assert.ok(y >= 0, `${surface}/${style}: ${JSON.stringify(rows())}`);
   const click = (x: number) => scroll.handleMouse({ type: "click", button: "left", x, y, screenX: x, screenY: y, width: 50, height: 20, shift: false, alt: false, ctrl: false });
   const first = rows()[y]; const main = first.indexOf("MAIN"), wt = first.indexOf("WORKTREE");
   // Neon exposes both borders; float exposes its right edge via the painted
   // background reset. Tinted panels instead use their full rendered row.
   const heading = gitHistory === "on" ? "GIT" : "CHANGES";
   const rawCard = scroll.render(50).slice(y + 1).find((row: string) => stripAnsi(row).includes(heading));
   assert.ok(rawCard, `${surface}/${style}: adjacent card`);
   const card = stripAnsi(rawCard);
   const left = surface === "transparent" ? Math.max(card.indexOf("╭"), card.indexOf("▎")) : 0;
   const floatEnd = rawCard.lastIndexOf("\x1b[49m");
   const right = surface === "transparent" ? (card.includes("╮") ? card.indexOf("╮") : stripAnsi(rawCard.slice(0, floatEnd)).length - 1) : card.length - 1;
   assert.ok(left >= 0 && right > left, `${surface}/${style}: actual card edges`);
   assert.equal(first.slice(0, right).trim(), "MAIN │ WORKTREE", `${surface}/${style}/${gitHistory} selector above the card`);
   const rightInset = surface === "tinted" ? 1 : style === CARD_STYLE.NEON ? 2 : 3;
   assert.equal(right - (wt + 8), rightInset, `${surface}/${style} selector inset from the adjacent card edge`);
   if (gitHistory === "off") assert.doesNotMatch(rows().join("\n"), /▾ GIT/);
   assert.equal(click(main - 1), undefined); assert.equal(click(wt + 8), undefined);
   for (let x = main + 4; x < wt; x++) assert.equal(click(x), undefined, "separator is not a click target");
   assert.equal(click(main)?.handled, true); frame();
   for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve));
   frame();
   assert.equal(rows()[y], first, "selection does not move either label");
   assert.match(scroll.render(50)[y], /\x1b\[4mMAIN\x1b\[24m/);
   assert.equal(click(wt + 7)?.handled, true); frame();
   assert.match(scroll.render(50)[y], /\x1b\[4mWORKTREE\x1b\[24m/);
   assert.doesNotMatch(scroll.render(50)[y], /\x1b\[4mMAIN\x1b\[24m/);
   host.terminal.columns = 139; assert.doesNotMatch(stripAnsi(frame().lines.join("\n")), /MAIN │ WORKTREE/);
  } finally { footer.dispose(); await fire(handlers, "session_shutdown", ctx); }
 }
});

test("Git heading folds after history scroll on tinted and transparent rails", async t => {
 const previousStyle = cardStyle(); t.after(() => setCardStyle(previousStyle));
 for (const surface of ["tinted", "transparent"] as const) for (const style of [CARD_STYLE.NEON, CARD_STYLE.FLOAT]) {
  const home = scopedDoubleEscCancelConfigHome(t);
  writeCardStyle(style, { gentlePiConfigHome: home });
  writeFileSync(join(home, "sidebar-tabs.json"), JSON.stringify({ schema: "gentle-pi.sidebar-tabs/v1", policy: "on" }));
  writeVisualSettings({ ...DEFAULT_VISUAL_SETTINGS, surface }, { gentlePiConfigHome: home });
  const { pi, handlers } = fakePi();
  gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home, GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, { activeProfile: () => undefined, gitRunner: () => async args => ({ code: 0, stdout: args[0] === "symbolic-ref" ? "feature" : args[0] === "rev-parse" ? (args[1] === "--show-toplevel" ? "/repo\n" : "abc") : args[0] === "worktree" ? "worktree /repo\0\0" : args[0] === "-c" ? Array.from({ length: 50 }, (_, i) => `* \x1eabc\x1f\x1ffeat: history ${i}\x1e`).join("\n") : "" }) });
  const { ctx, ui } = fakeContext(); await fire(handlers, "session_start", ctx);
  const root = new VStack([{ component: { render: () => ["TRANSCRIPT"], invalidate() {} }, basis: 0, grow: 1 }]);
  const host = { mode: "fullscreen", terminal: { rows: 24, columns: 160 }, layoutRoot: root, requestRender() {} };
  const theme = { ...plainTheme, fg: (role: string, text: string) => `\x1b[${role === "warning" ? 33 : 37}m${text}\x1b[39m`, bg: (_role: string, text: string) => `\x1b[48;5;22m${text}\x1b[49m` };
  const footer = (ui.footerFactory as (host: unknown, theme: ShellBarTheme, data: unknown) => { dispose(): void })(host, theme, { getGitBranch: () => "feature", getExtensionStatuses: () => new Map(), getAvailableProviderCount: () => 1, onBranchChange: () => () => {} });
  try {
   const frame = () => renderLayoutFrame(root, 160, 24, () => {});
   const boxes = (box: any): any[] => [box, ...box.children.flatMap(boxes)];
   const nav = boxes(frame().root).find(box => stripAnsi(box.component.render(box.rect.width)[0] ?? "").includes(" MAIN   "));
   const tabX = stripAnsi(nav.component.render(nav.rect.width)[0]).indexOf("GIT");
   assert.ok(tabX >= 0, "GIT tab is visible");
   nav.component.handleMouse({ type: "click", button: "left", x: tabX, y: 0, screenX: nav.rect.x + tabX, screenY: 0, width: 50, height: 3, shift: false, alt: false, ctrl: false });
   frame(); await new Promise(resolve => setImmediate(resolve)); await new Promise(resolve => setImmediate(resolve));
   const scroll = boxes(frame().root).find(box => typeof box.component.getContentWidth === "function").component;
   const heading = () => scroll.render(50).map(stripAnsi).findIndex((row: string) => /GIT[^\n]*feature/.test(row));
   const event = (type: string, y: number, delta = 0) => ({ type, button: type === "click" ? "left" : "none", x: 8, y, screenX: 118, screenY: y, width: 50, height: 20, shift: false, alt: false, ctrl: false, wheelDelta: delta });
   frame(); // Account for both cards' chrome after replacing the discovery frame.
   const geometryRows = scroll.render(50).map(stripAnsi);
   const gitRow = geometryRows.findIndex((line: string) => /▾ GIT/.test(line));
   const diffRow = geometryRows.findIndex((line: string) => /▾ CHANGES/.test(line));
   assert.ok(diffRow >= 0);
   const cardSpan = diffRow - gitRow;
   const available = scroll.viewportHeight;
   // Both cards keep an equal share of the viewport; the separating row between
   // them (painted on tinted, absorbed by the card chrome on transparent) is
   // not part of either card's span.
   const separator = 1;
   assert.ok(Math.abs(cardSpan - separator - (available - cardSpan)) <= 1, `${surface}/${style}: unequal card spans ${cardSpan - separator}/${available - cardSpan}`);
   assert.ok(geometryRows.length <= scroll.viewportHeight, `${surface}/${style}: no viewport overflow`);
   assert.match(stripAnsi(frame().lines.join("\n")), /history 0/, surface);
   assert.doesNotMatch(frame().lines.join("\n"), /\x1b\[33mGIT/, surface);
   assert.equal(scroll.handleMouse(event("move", heading()))?.handled, true);
   assert.match(frame().lines.join("\n"), /\x1b\[33mGIT/, surface);
   assert.equal(scroll.handleMouse(event("move", heading() + 1))?.handled, true);
   assert.doesNotMatch(frame().lines.join("\n"), /\x1b\[33mGIT/, surface);
   assert.equal(scroll.handleMouse(event("move", heading()))?.handled, true);
   assert.match(frame().lines.join("\n"), /\x1b\[33mGIT/, surface);
   root.handleMouse({ ...event("move", 0), type: "move", button: "none" });
   assert.doesNotMatch(frame().lines.join("\n"), /\x1b\[33mGIT/, surface);
   const before = stripAnsi(frame().lines.join("\n"));
   const headerLine = before.split("\n").findIndex(line => /▾ GIT/.test(line));
   const tabsLine = before.split("\n").findIndex(line => / MAIN +GIT /.test(line));
   assert.ok(tabsLine >= 0, "navigation is visible above both cards");
   assert.deepEqual(scroll.handleMouse(event("wheel", heading() + 1, -3)), { handled: true, render: false });
   assert.equal(stripAnsi(frame().lines.join("\n")), before);
   assert.deepEqual(scroll.handleMouse({ ...event("wheel", heading() + 1, 3), x: 0 }), { handled: true, render: true });
   const after = stripAnsi(frame().lines.join("\n"));
   assert.match(after, /history 3/, `${surface}/${style}: border wheel scrolls history`);
   assert.equal(scroll.scrollTop, 0, `${surface}/${style}: outer rail stays fixed`);
   assert.equal(after.split("\n").findIndex(line => /▾ GIT/.test(line)), headerLine);
   assert.equal(after.split("\n").findIndex(line => / MAIN +GIT /.test(line)), tabsLine);
   assert.doesNotMatch(after, /[▐█]/, `${surface}/${style}: no outer scrollbar`);
   assert.equal(scroll.handleMouse({ ...event("wheel", heading() + 1, 999), x: 49 })?.handled, true);
   const last = stripAnsi(frame().lines.join("\n"));
   assert.match(last, /history 49/, `${surface}/${style}: last commit is reachable`);
   assert.deepEqual(scroll.handleMouse(event("wheel", heading() + 1, 3)), { handled: true, render: false });
   assert.equal(stripAnsi(frame().lines.join("\n")), last);
   assert.equal(scroll.scrollTop, 0);
   assert.equal(scroll.handleMouse(event("wheel", heading(), -999))?.handled, true);
   assert.match(stripAnsi(frame().lines.join("\n")), /history 0/);
   assert.equal(scroll.handleMouse(event("wheel", heading(), 3))?.handled, true);
   frame();
   assert.equal(scroll.handleMouse(event("click", heading()))?.handled, true);
   let text = stripAnsi(frame().lines.join("\n"));
   assert.match(text, /▸ GIT[^\n]*feature/, surface); assert.doesNotMatch(text, /history \d/, surface);
   assert.equal(scroll.handleMouse(event("click", heading()))?.handled, true);
   text = stripAnsi(frame().lines.join("\n"));
   assert.match(text, /▾ GIT[^\n]*feature/, surface); assert.match(text, /history 3/, surface);
  } finally { footer.dispose(); await fire(handlers, "session_shutdown", ctx); }
 }
});

test("Changes reports unavailable counts and keeps small viewport fold and file targets aligned", async t => {
 const home = scopedDoubleEscCancelConfigHome(t);
 writeFileSync(join(home, "sidebar-tabs.json"), JSON.stringify({ schema: "gentle-pi.sidebar-tabs/v1", policy: "on", main: "on", git: "on", gitHistory: "off", diff: "on" }));
 let release!: () => void;
 const { pi, handlers } = fakePi();
 gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home, GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, {
  activeProfile: () => undefined, rootExists: () => true,
  gitRunner: () => async args => {
   if (args[0] === "status") { await new Promise<void>(resolve => { release = resolve; }); return { code: 0, stdout: " M binary.dat\0" }; }
   if (args[0] === "diff") return { code: 1, stdout: "" };
   return { code: 0, stdout: args[0] === "worktree" ? "worktree /repo\0\0" : args[1] === "--show-toplevel" ? "/repo\n" : "abc" };
  },
 });
 const { ctx, ui } = fakeContext(); await fire(handlers, "session_start", ctx);
 const root = new VStack([{ component: { render: () => ["TRANSCRIPT"], invalidate() {} }, basis: 0, grow: 1 }]);
 const host = { mode: "fullscreen", terminal: { rows: 12, columns: 160 }, layoutRoot: root, requestRender() {} };
 const footer = (ui.footerFactory as any)(host, plainTheme, footerData);
 try {
  const frame = () => renderLayoutFrame(root, 160, 12, () => {});
  const boxes = (box: any): any[] => [box, ...box.children.flatMap(boxes)];
  const nav = boxes(frame().root).find(box => stripAnsi(box.component.render(box.rect.width)[0] ?? "").includes(" MAIN   "));
  const tabX = stripAnsi(nav.component.render(nav.rect.width)[0]).indexOf("GIT");
  assert.ok(tabX >= 0, "GIT tab is visible");
  nav.component.handleMouse({ type: "click", button: "left", x: tabX, y: 0, screenX: nav.rect.x + tabX, screenY: 0, width: 50, height: 3, shift: false, alt: false, ctrl: false });
  frame(); for (let i = 0; i < 100 && !release; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(release);
  const scroll = boxes(frame().root).find(box => typeof box.component.getContentWidth === "function").component;
  const rows = () => scroll.render(50).map(stripAnsi);
  const click = (y: number) => scroll.handleMouse({ type: "click", button: "left", x: 8, y, screenX: 118, screenY: y, width: 50, height: 8, shift: false, alt: false, ctrl: false });
  assert.match(rows().join("\n"), /Loading changes…/);
  assert.doesNotMatch(rows().join("\n"), /Counts unavailable/);
  release();
  for (let i = 0; i < 100 && !rows().join("\n").includes("binary.dat"); i++) { await new Promise(resolve => setTimeout(resolve, 5)); frame(); }
  assert.match(rows().join("\n"), /Counts unavailable/);
  assert.match(rows().join("\n"), /binary\.dat.*\[diff\]/);
  assert.equal(click(rows().findIndex((line: string) => line.includes("▾ CHANGES")) + 1)?.handled, true);
  assert.equal(ui.overlayView, undefined);
  assert.equal(click(rows().findIndex((line: string) => line.includes("▾ CHANGES")))?.handled, true); frame();
  assert.doesNotMatch(rows().join("\n"), /binary\.dat|Counts unavailable/);
  assert.equal(click(rows().findIndex((line: string) => line.includes("▸ CHANGES")))?.handled, true); frame();
  assert.equal(click(rows().findIndex((line: string) => line.includes("binary.dat")))?.handled, true);
  assert.ok(ui.overlayView); ui.closeOverlay?.();
 } finally { footer.dispose(); await fire(handlers, "session_shutdown", ctx); }
});

test("the two GIT cards sit side by side with a full-width separating row, never nested", async t => {
	const home = scopedDoubleEscCancelConfigHome(t);
	writeVisualSettings({ ...DEFAULT_VISUAL_SETTINGS, surface: "tinted", density: "compact" }, { gentlePiConfigHome: home });
	writeFileSync(join(home, "sidebar-tabs.json"), JSON.stringify({ schema: "gentle-pi.sidebar-tabs/v1", policy: "on", main: "on", git: "on", gitHistory: "on", diff: "on" }));
	// 30 commits and files fill both viewports, so the only full-width row
	// between the two cards is the separating row this test pins.
	const snapshots = [{ numstat: Array.from({ length: 30 }, (_, i) => `2\t1\tdir/f${String(i).padStart(2, "0")}.ts`).join("\n"), porcelain: Array.from({ length: 30 }, (_, i) => `${i === 0 ? "A " : " M"} dir/f${String(i).padStart(2, "0")}.ts\x00`).join("") }];
	const { pi, handlers } = fakePi(snapshots);
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home, GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, { rootExists: () => true, resolveWorktree: () => ({ root: "/repo", commonDir: "/repo/.git" }) as never, gitRunner: () => async args => ({ code: 0, stdout: args[1] === "--show-toplevel" ? "/repo\n" : args[0] === "worktree" ? "worktree /repo\x00branch refs/heads/main\x00\x00worktree /other\x00branch refs/heads/other\x00\x00" : args[0] === "status" ? snapshots[0]!.porcelain : args[0] === "diff" ? snapshots[0]!.numstat : args[0] === "symbolic-ref" ? "main" : `* \x1e8d2f1aa\x1f\x1ffix: commit ${args[0]}\x1e\n${Array.from({ length: 29 }, (_, i) => `* \x1e${(0x8d2f1a0 + i).toString(16)}\x1f\x1ffix: keep the rail ${i}\x1e`).join("\n")}` }) });
	const { ctx, ui } = fakeContext({ entries: [{ type: "custom", customType: "gentle-pi.session-worktree/v1", data: { sessionId: "shell-session", root: "/other", evidence: "test" } }] }); await fire(handlers, "session_start", ctx);
	const root = new VStack([{ component: { render: () => ["TRANSCRIPT"], invalidate() {} }, basis: 0, grow: 1 }]);
	const host = { mode: "fullscreen", terminal: { rows: 24, columns: 160 }, layoutRoot: root, requestRender() {} };
	const painted = { ...plainTheme, bg: (_role: string, value: string) => `\x1b[44m${value}\x1b[49m` };
	const footer = (ui.footerFactory as any)(host, painted, footerData);
	try {
		const frame = () => renderLayoutFrame(root, 160, 24, () => {});
		const boxes = (box: any): any[] => [box, ...box.children.flatMap(boxes)];
		const nav = boxes(frame().root).find(box => stripAnsi(box.component.render(box.rect.width)[0] ?? "").includes(" MAIN   "));
		const tabX = stripAnsi(nav.component.render(nav.rect.width)[0]).indexOf("GIT");
		assert.ok(tabX >= 0, "GIT tab is visible");
		nav.component.handleMouse({ type: "click", button: "left", x: tabX, y: 0, screenX: nav.rect.x + tabX, screenY: 0, width: 50, height: 3, shift: false, alt: false, ctrl: false });
		frame(); await fire(handlers, "agent_end", ctx); await changesSettled();
		for (let i = 0; i < 100 && !stripAnsi(frame().lines.join("\n")).includes("f00.ts"); i++) await new Promise(resolve => setTimeout(resolve, 5));
		const scroll = boxes(frame().root).find(box => typeof box.component.getContentWidth === "function").component;
		const rows = (): string[] => scroll.render(50).map(stripAnsi);
		const gitHeader = rows().findIndex(line => line.includes("▾ GIT"));
		const changesHeader = rows().findIndex(line => line.includes("▾ CHANGES"));
		assert.ok(gitHeader >= 0 && changesHeader > gitHeader + 1, `both cards are painted:\n${rows().join("\n")}`);
		const between = rows().slice(gitHeader + 1, changesHeader);
		assert.ok(between.some(row => row.length === 50 && row.trim() === ""), `a full-width separating row sits between the cards: ${JSON.stringify(between)}`);
	} finally { footer.dispose(); await fire(handlers, "session_shutdown", ctx); }
});

test("Git and Diff share the viewport, route border wheels independently, and fold", async t => {
 const home = scopedDoubleEscCancelConfigHome(t);
 writeFileSync(join(home, "sidebar-tabs.json"), JSON.stringify({ schema: "gentle-pi.sidebar-tabs/v1", policy: "on" }));
 const snapshots = [{ numstat: Array.from({ length: 30 }, (_, i) => `2\t1\tdir/f${String(i).padStart(2, "0")}.ts`).join("\n"), porcelain: Array.from({ length: 30 }, (_, i) => `${i === 0 ? "A " : " M"} dir/f${String(i).padStart(2, "0")}.ts\0`).join("") }];
 const { pi, handlers } = fakePi(snapshots);
 const calls: string[] = [];
 let holdStatus = false, releaseStatus: (() => void) | undefined;
 gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home, GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, { activeProfile: () => undefined, rootExists: () => true, resolveWorktree: () => ({ root: "/repo", commonDir: "/repo/.git" }) as never, gitRunner: root => async args => { calls.push(`${root}:${args[0]}`); const porcelain = snapshots[0]!.porcelain; if (holdStatus && args[0] === "status") { holdStatus = false; await new Promise<void>(resolve => { releaseStatus = resolve; }); } return { code: 0, stdout: args[1] === "--show-toplevel" ? "/repo\n" : args[0] === "worktree" ? "worktree /repo\0branch refs/heads/main\0\0worktree /other\0branch refs/heads/other\0\0" : args[0] === "status" ? porcelain : args[0] === "diff" ? snapshots[0]!.numstat : args[0] === "symbolic-ref" ? "main" : "abc" }; } });
 const { ctx, ui } = fakeContext({ entries: [{ type: "custom", customType: "gentle-pi.session-worktree/v1", data: { sessionId: "shell-session", root: "/other", evidence: "test" } }] }); await fire(handlers, "session_start", ctx);
 const root = new VStack([{ component: { render: () => ["TRANSCRIPT"], invalidate() {} }, basis: 0, grow: 1 }]);
 const host = { mode: "fullscreen", terminal: { rows: 24, columns: 160 }, layoutRoot: root, requestRender() {} };
 const colorTheme = { ...plainTheme, fg: (role: string, text: string) => `\x1b[${({ muted: 34, text: 37, success: 32, error: 31, accent: 35 } as Record<string, number>)[role] ?? 36}m${text}\x1b[39m` };
 const footer = (ui.footerFactory as any)(host, colorTheme, footerData);
 try {
  const frame = () => renderLayoutFrame(root, 160, 24, () => {});
  const boxes = (box: any): any[] => [box, ...box.children.flatMap(boxes)];
  const nav = boxes(frame().root).find(box => stripAnsi(box.component.render(box.rect.width)[0] ?? "").includes(" MAIN   "));
  const tabX = stripAnsi(nav.component.render(nav.rect.width)[0]).indexOf("GIT");
  assert.ok(tabX >= 0, "GIT tab is visible");
  nav.component.handleMouse({ type: "click", button: "left", x: tabX, y: 0, screenX: nav.rect.x + tabX, screenY: 0, width: 50, height: 3, shift: false, alt: false, ctrl: false });
  frame(); await fire(handlers, "agent_end", ctx); await changesSettled();
  for (let i = 0; i < 100 && !stripAnsi(frame().lines.join("\n")).includes("f00.ts"); i++) await new Promise(resolve => setTimeout(resolve, 5));
  const scroll = boxes(frame().root).find(box => typeof box.component.getContentWidth === "function").component;
  const rows = () => scroll.render(50).map(stripAnsi);
  const heading = () => rows().findIndex((line: string) => /▾ CHANGES/.test(line));
  const mouse = (type: string, x: number, y: number, wheelDelta = 0) => ({ type, button: type === "click" ? "left" : "none", x, y, screenX: 110 + x, screenY: y, width: 50, height: 20, shift: false, alt: false, ctrl: false, wheelDelta });
  assert.match(rows().join("\n"), /▾ CHANGES/);
  assert.match(rows().join("\n"), /\+60 -30 *(?:│|\n|$)/);
  const summaryRow = heading() + 1;
  assert.equal(scroll.handleMouse(mouse("click", 8, summaryRow))?.handled, true);
  assert.equal(ui.overlayView, undefined, "summary does not open a file");
  assert.match(rows().join("\n"), /A dir\/f00\.ts +\+2 -1 \[diff\]/);
  const colored = scroll.render(50).join("\n");
  assert.match(colored, /\x1b\[32m\+60\x1b\[39m \x1b\[31m-30\x1b\[39m/);
  assert.match(colored, /\x1b\[34mdir\/\x1b\[39m\x1b\[37mf00\.ts/);
  assert.match(colored, /\x1b\[32m\+2\x1b\[39m \x1b\[31m-1\x1b\[39m \x1b\[35m\[diff\]/);
  const before = heading(); assert.ok(before >= 8 && before <= 11, `Diff starts near the viewport midpoint, got ${before}`);
  assert.equal(scroll.handleMouse(mouse("wheel", 0, before + 1, 999))?.handled, true); frame();
  assert.match(rows().join("\n"), /f29\.ts/); assert.doesNotMatch(rows().join("\n"), /f00\.ts/);
  assert.equal(scroll.scrollTop, 0);
  assert.equal(scroll.handleMouse(mouse("click", 8, heading()))?.handled, true); frame();
  assert.match(rows().join("\n"), /▸ CHANGES/); assert.doesNotMatch(rows().join("\n"), /f29\.ts/);
  const collapsed = rows().findIndex((line: string) => /▸ CHANGES/.test(line));
  assert.equal(scroll.handleMouse(mouse("click", 8, collapsed))?.handled, true); frame();
  const fileRow = rows().findIndex((line: string) => /f29\.ts/.test(line));
  scroll.handleMouse(mouse("click", 0, fileRow));
  assert.equal(ui.overlayView, undefined, "card border cannot open a file");
  assert.equal(scroll.handleMouse(mouse("click", 8, fileRow))?.handled, true);
  assert.ok(ui.overlayView, "a file opens the Changes overlay");
  const overlayText = stripAnsi(ui.overlayView!.render(80).join("\n"));
  assert.match(overlayText, /dir\/f29\.ts/);
  assert.doesNotMatch(overlayText, /other/, "sidebar overlay excludes other registered roots");
  holdStatus = true;
  ui.overlayView!.handleInput("r"); await new Promise(resolve => setImmediate(resolve));
  assert.ok(releaseStatus);
  snapshots[0]!.porcelain += " M newer.ts\0";
  ui.overlayView!.handleInput("r"); await new Promise(resolve => setImmediate(resolve));
  releaseStatus!();
  for (let attempt = 0; attempt < 100 && !stripAnsi(ui.overlayView!.render(80).join("\n")).includes("newer.ts"); attempt++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.match(stripAnsi(ui.overlayView!.render(80).join("\n")), /newer\.ts/, "overlapping refreshes retain the newer result");
  calls.length = 0;
  ui.overlayView!.handleInput("r"); await new Promise(resolve => setImmediate(resolve));
  assert.ok(calls.some(call => call === "/repo:status"));
  assert.equal(calls.some(call => call.startsWith("/other:")), false, "overlay refresh does not scan other roots");
  const closedOverlay = ui.overlayView;
  scroll.handleMouse(mouse("click", 8, fileRow));
  assert.equal(ui.overlayView, closedOverlay, "repeated clicks cannot stack overlays");
  holdStatus = true; releaseStatus = undefined;
  closedOverlay!.handleInput("r");
  for (let attempt = 0; attempt < 100 && !releaseStatus; attempt++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(releaseStatus);
  closedOverlay!.handleInput("r");
  closedOverlay!.handleInput("q");
  await new Promise(resolve => setImmediate(resolve));
  const closedText = stripAnsi(closedOverlay!.render(80).join("\n"));
  calls.length = 0;
  releaseStatus!(); await new Promise(resolve => setTimeout(resolve, 50));
  closedOverlay!.handleInput("r"); await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, [], "ordinary close cancels queued and future refreshes");
  assert.equal(stripAnsi(closedOverlay!.render(80).join("\n")), closedText, "ordinary close discards late results");
  scroll.handleMouse(mouse("click", 8, fileRow));
  const firstOverlay = ui.overlayView;
  assert.notEqual(firstOverlay, closedOverlay, "a closed overlay can be reopened");
  holdStatus = true; releaseStatus = undefined;
  firstOverlay!.handleInput("r");
  for (let attempt = 0; attempt < 100 && !releaseStatus; attempt++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(releaseStatus, "refresh is in flight");
  firstOverlay!.handleInput("r");
  const replacement = fakeContext();
  await fire(handlers, "session_start", replacement.ctx);
  const beforeLate = stripAnsi(firstOverlay!.render(80).join("\n"));
  calls.length = 0;
  releaseStatus!(); await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(stripAnsi(firstOverlay!.render(80).join("\n")), beforeLate, "late refresh cannot update a replaced session");
  assert.deepEqual(calls, [], "session replacement cancels queued refreshes");
  const previousCalls = ui.widgetSets; calls.length = 0;
  firstOverlay!.handleInput("r"); await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, [], "closed session cannot start a refresh");
  assert.equal(ui.widgetSets, previousCalls, "closed session cannot update its widgets from an open overlay");
  ui.closeOverlay?.();
 } finally { footer.dispose(); await fire(handlers, "session_shutdown", ctx); }
});

test("disabled destinations fall back to MAIN without changing saved preferences", async t => {
 const home = scopedDoubleEscCancelConfigHome(t);
 const path = join(home, "sidebar-tabs.json");
 const saved = JSON.stringify({ schema: "gentle-pi.sidebar-tabs/v1", policy: "on", main: "off", git: "off" });
 writeFileSync(path, saved);
 const { pi, handlers } = fakePi();
 gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home, GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, { activeProfile: () => undefined });
 const { ctx, ui } = fakeContext(); await fire(handlers, "session_start", ctx);
 const root = new VStack([{ component: { render: () => ["TRANSCRIPT"], invalidate() {} }, basis: 0, grow: 1 }]);
 const host = { mode: "fullscreen", terminal: { rows: 24, columns: 160 }, layoutRoot: root, requestRender() {} };
 const footer = (ui.footerFactory as (host: unknown, theme: ShellBarTheme, data: unknown) => { dispose(): void })(host, plainTheme, { getGitBranch: () => "main", getExtensionStatuses: () => new Map([["test", "fallback integration"]]), getAvailableProviderCount: () => 1, onBranchChange: () => () => {} });
 try {
  const text = stripAnsi(renderLayoutFrame(root, 160, 24, () => {}).lines.join("\n"));
  assert.match(text, /INTEGRATIONS/);
  assert.doesNotMatch(text, / MAIN (?= {2})| GIT (?= {2})/);
  assert.equal(readFileSync(path, "utf8"), saved);
 } finally { footer.dispose(); await fire(handlers, "session_shutdown", ctx); }
});

test("a worktree resolver that throws at startup does not change GIT eligibility", async (t) => {
	const home = scopedDoubleEscCancelConfigHome(t);
	writeFileSync(join(home, "sidebar-tabs.json"), JSON.stringify({ schema: "gentle-pi.sidebar-tabs/v1", policy: "on" }));
	const frameFor = async (resolveWorktree: () => undefined): Promise<string> => {
		const { pi, handlers } = fakePi();
		gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home, GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, { activeProfile: () => undefined, resolveWorktree });
		const { ctx, ui } = fakeContext();
		await fire(handlers, "session_start", ctx);
		assert.equal(typeof ui.footerFactory, "function", "startup still installs the footer");
		const root = new VStack([{ component: { render: () => ["TRANSCRIPT"], invalidate() {} }, basis: 0, grow: 1 }]);
		const host = { mode: "fullscreen", terminal: { rows: 24, columns: 160 }, layoutRoot: root, requestRender() {} };
		const footer = (ui.footerFactory as (host: unknown, theme: ShellBarTheme, data: unknown) => { dispose(): void })(host, plainTheme, { getGitBranch: () => "main", getExtensionStatuses: () => new Map(), getAvailableProviderCount: () => 1, onBranchChange: () => () => {} });
		try { return stripAnsi(renderLayoutFrame(root, 160, 24, () => {}).lines.join("\n")); }
		finally { footer.dispose(); await fire(handlers, "session_shutdown", ctx); }
	};
	const noGitRoot = await frameFor(() => undefined);
	const throwing = await frameFor(() => { throw new Error("git is not installed"); });
	assert.match(throwing, /CHANGES/);
	assert.match(noGitRoot, / MAIN +GIT /, "GIT eligibility comes from configuration, not the resolver");
	assert.equal(throwing, noGitRoot, "a throwing resolver leaves the same inactive sidebar");
});

test("live Tabs choices preserve production fallback", async (t) => {
	{
		const home = scopedDoubleEscCancelConfigHome(t);
		const { pi, handlers, commands } = fakePi();
		gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home, GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, { activeProfile: () => undefined });
		const { ctx, ui, overlayReady } = fakeContext();
		(ctx.model as { provider: string }).provider = "test";
		await fire(handlers, "session_start", ctx);
		const root = new VStack([{ component: { render: () => ["TRANSCRIPT"], invalidate() {} }, basis: 0, grow: 1 }]);
		let renders = 0;
		const host = { mode: "fullscreen", terminal: { rows: 24, columns: 160 }, layoutRoot: root, requestRender() { renders++; } };
		const fixtureTheme = { ...plainTheme, fg: (_role: string, text: string) => `\x1b[35m${text}\x1b[39m` };
		const footer = (ui.footerFactory as (host: unknown, theme: ShellBarTheme, data: unknown) => { dispose(): void })(host, fixtureTheme, { getGitBranch: () => "main", getExtensionStatuses: () => new Map(), getAvailableProviderCount: () => 1, onBranchChange: () => () => {} });
		try {
			const text = () => stripAnsi(renderLayoutFrame(root, 160, 24, () => {}).lines.join("\n"));
			const check = () => assert.doesNotMatch(text(), / MAIN (?= {2})| GIT (?= {2})|GIT PREVIEW/);
			check();
			const pending = commands.get("gentle:customize")!.handler("", ctx); await overlayReady;
			for (const [choice, policy] of [["shown", "on"], ["hidden", "off"]] as const) {
				const before = renders;
				await customizeAction(ui, `Tabs: ${choice}`);
				assert.equal(JSON.parse(readFileSync(join(home, "sidebar-tabs.json"), "utf8")).policy, policy);
				assert.ok(renders > before, "the installed sidebar requests a live redraw");
				if (policy === "on") assert.match(text(), / MAIN (?= {2}).*GIT/);
				else check();
			}
			ui.overlayView!.handleInput("\x1b"); await pending;
		} finally { footer.dispose(); await fire(handlers, "session_shutdown", ctx); }
	}
});

test("gentleShell installs the footer on session_start when a UI exists", () => {
	const { pi, handlers } = fakePi();
	gentleShell(pi, {});
	const { ctx, ui } = fakeContext();
	for (const handler of handlers.get("session_start") ?? []) handler({}, ctx);
	assert.equal(typeof ui.footerFactory, "function");

	const factory = ui.footerFactory as (tui: unknown, theme: ShellBarTheme, footerData: unknown) => { render(width: number): string[] };
	const component = factory(
		{ requestRender() {} },
		plainTheme,
		{ getGitBranch: () => "main", getExtensionStatuses: () => new Map(), getAvailableProviderCount: () => 1, onBranchChange: () => () => {} },
	);
	const lines = component.render(120);
	assert.equal(lines.length, 1);
	assert.match(lines[0], /main ⟡ gpt-5\.5 · medium/);
});

test("session shutdown detaches the footer before a queued fullscreen render and reload", async (t) => {
	const intervals: Array<{ tick: () => void; delay: number; stopped: boolean }> = [];
	t.mock.method(globalThis, "setInterval", (tick: () => void, delay: number) => {
		const timer = { tick, delay, stopped: false };
		intervals.push(timer);
		return { unref() {}, timer };
	});
	t.mock.method(globalThis, "clearInterval", (handle: { timer: (typeof intervals)[number] }) => { handle.timer.stopped = true; });
	const old = fakePi();
	const first = fakeContext();
	const oldUi = first.ctx.ui;
	const oldSession = first.ctx.sessionManager;
	let oldLive = true;
	let staleReads = 0;
	Object.defineProperty(first.ctx, "ui", { configurable: true, get() {
		if (!oldLive) { staleReads++; throw new Error("old extension context is stale"); }
		return oldUi;
	} });
	Object.defineProperty(first.ctx, "sessionManager", { configurable: true, get() {
		if (!oldLive) { staleReads++; throw new Error("old session is stale"); }
		return oldSession;
	} });
	const state = { appearance: "light" };
	const foreground = "\x1b[38;2;64;66;72m";
	const theme = { ...plainTheme, get appearance() { return state.appearance; }, getFgAnsi: () => foreground, getColorMode: () => "truecolor" };
	(oldUi as unknown as { theme: typeof theme }).theme = theme;
	// The provider is deliberately inert: this lifecycle test makes no network calls.
	(first.ctx as unknown as { model: { provider: string } }).model.provider = "test";
	const deps = { activeProfile: () => undefined };
	gentleShell(old.pi, { GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, deps);
	const frames: string[] = [];
	let mounted: { render(width: number): string[]; dispose(): void } | undefined;
	let mountedWidget: { render(width: number): string[] } | undefined;
	const tui = {
		mode: "fullscreen",
		terminal: { rows: 40, columns: 160 },
		requestRender() {},
		applyLineResets: (lines: string[]) => lines.map((line) => `${line}\x1b[0m`),
		doRender() { frames.push(this.applyLineResets(["hi"])[0]!); mounted?.render(160); mountedWidget?.render(160); },
	};
	let unsubscribed = 0;
	const data = { getGitBranch: () => "main", getExtensionStatuses: () => new Map(), getAvailableProviderCount: () => 1, onBranchChange: () => () => { unsubscribed++; } };
	const installFooter = (ui: FakeUi) => (ui.footerFactory as (host: unknown, theme: ShellBarTheme, data: unknown) => NonNullable<typeof mounted>)(tui, theme, data);
	let oldFooter: NonNullable<typeof mounted> | undefined;
	let fresh: ReturnType<typeof fakePi> | undefined;
	let second: ReturnType<typeof fakeContext> | undefined;
	let freshFooter: NonNullable<typeof mounted> | undefined;
	let freshStopped = false;
	try {
		await fire(old.handlers, "session_start", first.ctx);
		oldFooter = mounted = installFooter(first.ui);
		mountedWidget = (first.ui.widgets.get("gentle-shell-below-input-header") as () => NonNullable<typeof mountedWidget>)();
		const jobsTimer = intervals.find((timer) => timer.delay === 1000);
		const sidebarTimer = intervals.find((timer) => timer.delay === 100);
		assert.ok(jobsTimer);
		assert.ok(sidebarTimer);
		tui.doRender();
		assert.ok(frames.at(-1)!.startsWith("\x1b[48;2;"), "the old fullscreen light theme paints");
		const queuedRender = () => tui.doRender(); // The real scheduled callback resolves the host method when it runs.
		await fire(old.handlers, "session_shutdown", first.ctx);
		oldLive = false;
		assert.doesNotThrow(queuedRender, "the queued frame cannot touch an invalidated context");
		assert.equal(staleReads, 0);
		assert.equal(frames.at(-1), "hi\x1b[0m", "the frame after shutdown is unpainted");
		assert.equal(jobsTimer.stopped, true, "shutdown stops the footer's jobs interval");
		assert.equal(sidebarTimer.stopped, true, "shutdown stops the sidebar attachment interval");
		assert.equal(unsubscribed, 1, "shutdown disposes the native footer subscription once");

		fresh = fakePi();
		second = fakeContext();
		(second.ctx as unknown as { model: { provider: string } }).model.provider = "test";
		(second.ctx.ui as unknown as { theme: typeof theme }).theme = theme;
		gentleShell(fresh.pi, { GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, deps);
		await fire(fresh.handlers, "session_start", second.ctx);
		freshFooter = mounted = installFooter(second.ui);
		mountedWidget = (second.ui.widgets.get("gentle-shell-below-input-header") as () => NonNullable<typeof mountedWidget>)();
		tui.mode = "regular";
		tui.doRender();
		assert.equal(frames.at(-1), "hi\x1b[0m", "regular mode keeps the terminal background");
		tui.mode = "fullscreen";
		tui.doRender();
		assert.ok(frames.at(-1)!.startsWith(`\x1b[48;2;243;242;241m${foreground}`), "the replacement paints its own light theme");
		oldFooter.dispose();
		oldFooter.dispose();
		state.appearance = "dark";
		tui.doRender();
		assert.equal(frames.at(-1), "hi\x1b[0m", "the replacement still follows a dark switch");
		state.appearance = "light";
		tui.doRender();
		assert.ok(frames.at(-1)!.startsWith("\x1b[48;2;"), "late old disposal cannot remove the new paint");
		assert.equal(staleReads, 0);
		assert.equal(unsubscribed, 1);
		await fire(fresh.handlers, "session_shutdown", second.ctx);
		freshStopped = true;
	} finally {
		oldLive = true;
		oldFooter?.dispose();
		if (fresh && second && !freshStopped) await fire(fresh.handlers, "session_shutdown", second.ctx);
		freshFooter?.dispose();
	}
});

async function reviewSidebarHarness() {
	const { pi, handlers, tools } = fakePi();
	gentleShell(pi, { GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, { activeProfile: () => undefined });
	const { ctx, ui } = fakeContext();
	ctx.cwd = process.cwd();
	let sessionId = "shell-session";
	ctx.sessionManager.getSessionId = () => sessionId;
	const raw = statusV9(JSON.parse(readFileSync(new URL("./fixtures/devbinary/status-v5-capture-result-submission.captured.json", import.meta.url), "utf8")));
	raw.action = "stop";
	raw.projection.paths = ["src/fresh.ts"];
	const status = decodeReviewStatusV3(raw);
	// Each hold() parks the next native status call until the returned release runs.
	const held: Array<(release: (result: typeof status) => void) => void> = [];
	const native = { targetStatus: async () => {
		const park = held.shift();
		return park ? new Promise<typeof status>((resolve) => park(resolve)) : status;
	} } as unknown as NativeReviewCli;
	const hold = () => {
		let release!: () => void;
		held.push((resolve) => { release = () => resolve(status); });
		return () => release();
	};
	const published: unknown[] = [];
	const bus = pi.events;
	const observedPi = { ...pi, events: {
		...bus,
		emit(name: string, value: unknown) {
			if (name === REVIEW_SIDEBAR_EVENT) published.push(value);
			bus.emit(name, value);
		},
	} } as ExtensionAPI;
	const producerHooks = new Map<string, Array<(event: unknown, context: ExtensionContext) => unknown>>();
	createGentleAiExtension({ nativeReviewCli: native, candidateViews: null, processEnv: {} })({
		...observedPi,
		on(name: string, handler: (event: unknown, context: ExtensionContext) => unknown) {
			producerHooks.set(name, [...(producerHooks.get(name) ?? []), handler]);
		},
	} as ExtensionAPI);
	const produce = async (name: string, event: unknown = {}) => {
		for (const hook of producerHooks.get(name) ?? []) await hook(event, ctx);
	};
	await fire(handlers, "session_start", ctx);
	await produce("session_start");
	const tui = { terminal: { rows: 40, columns: 160 }, requestRender() {} };
	const factory = ui.footerFactory as (tui: unknown, theme: ShellBarTheme, footerData: unknown) => { dispose(): void };
	const component = factory(tui, plainTheme, { getGitBranch: () => "main", getExtensionStatuses: () => new Map(), getAvailableProviderCount: () => 1, onBranchChange: () => () => {} });
	const rail = sidebarState(tui as unknown as TUI).parts.get("footer") as SidebarRail;
	return {
		pi,
		rail,
		published,
		hold,
		text: () => rail.render(60).join("\n"),
		sessionId: () => sessionId,
		run: () => tools.get("gentle_review")!.execute("reset-test", { operation: "status", lineageId: status.authority!.lineageId }, undefined, undefined, ctx),
		async startSession(next: string) {
			sessionId = next;
			await fire(handlers, "session_start", ctx);
			await produce("session_start");
		},
		async navigateTree() {
			await fire(handlers, "session_tree", ctx);
			await produce("session_tree");
		},
		shutdownShell: () => fire(handlers, "session_shutdown", ctx),
		async dispose() {
			await produce("session_shutdown", { reason: "quit" });
			await fire(handlers, "session_shutdown", ctx);
			component.dispose();
		},
	};
}

test("review sidebar ignores a stale completion after session_start and accepts the new session", async () => {
	const harness = await reviewSidebarHarness();
	try {
		const release = harness.hold();
		const pending = harness.run();
		assert.match(harness.text(), /Updating…/);
		await harness.startSession("next-session");
		assert.doesNotMatch(harness.text(), /RDD/);
		const before = harness.published.length;
		release();
		await pending;
		assert.equal(harness.published.length, before, "producer must not publish the old session completion");
		assert.doesNotMatch(harness.text(), /RDD/, "old completion must not repaint the new session");
		await harness.run();
		assert.match(harness.text(), /fresh\.ts/, "a fresh result in the new session is accepted");
	} finally {
		await harness.dispose();
	}
});

test("review sidebar ignores a stale completion after same-session tree navigation", async () => {
	const harness = await reviewSidebarHarness();
	try {
		await harness.run();
		assert.match(harness.text(), /fresh\.ts/);
		const release = harness.hold();
		const pending = harness.run();
		assert.match(harness.text(), /Updating…/);
		await harness.navigateTree();
		assert.doesNotMatch(harness.text(), /RDD/, "tree navigation clears the visible snapshot");
		const before = harness.published.length;
		release();
		await pending;
		assert.equal(harness.published.length, before, "producer must not publish the old tree completion with the same session ID");
		assert.doesNotMatch(harness.text(), /RDD/);
		await harness.run();
		assert.match(harness.text(), /fresh\.ts/, "a fresh tree-bound result is accepted");
	} finally {
		await harness.dispose();
	}
});

test("review sidebar rejects foreign-session events and unsubscribes on shutdown", async () => {
	const harness = await reviewSidebarHarness();
	try {
		await harness.run();
		assert.match(harness.text(), /fresh\.ts/);
		const previous = harness.rail.digest?.();
		harness.pi.events.emit(REVIEW_SIDEBAR_EVENT, { sessionId: "foreign", snapshot: { state: "closed", scope: "foreign.ts" } });
		assert.equal(harness.rail.digest?.(), previous, "foreign events cannot replace the current snapshot");
		await harness.shutdownShell();
		assert.doesNotMatch(harness.text(), /RDD/);
		harness.pi.events.emit(REVIEW_SIDEBAR_EVENT, { sessionId: harness.sessionId(), snapshot: { state: "closed", scope: "late.ts" } });
		assert.doesNotMatch(harness.text(), /RDD/, "shutdown unsubscribes the consumer");
	} finally {
		await harness.dispose();
	}
});

test("jobs snapshots feed their own rail card, keep one compact fallback, and reject stale sessions", async () => {
	const { pi, handlers } = fakePi();
	gentleShell(pi, { GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" });
	const { ctx, ui } = fakeContext();
	await fire(handlers, "session_start", ctx);
	const statuses = new Map([["gentle-jobs", "⧗ 1 job"], ["mcp", "MCP: 3 servers"]]);
	const data = { getGitBranch: () => "main", getExtensionStatuses: () => statuses, getAvailableProviderCount: () => 1, onBranchChange: () => () => {} };
	const tui = { mode: "fullscreen", terminal: { rows: 40, columns: 160 }, requestRender() {} };
	const factory = ui.footerFactory as (tui: unknown, theme: ShellBarTheme, footerData: unknown) => { render(width: number): string[]; dispose(): void };
	const component = factory(tui, plainTheme, data);
	const state = sidebarState(tui as unknown as TUI);
	const rail = state.parts.get("footer")!;
	const jobs = state.parts.get("jobs")!;
	const header = state.parts.get("header")!;
	// Mobile keeps the running-job count in its status bar: no rail lists jobs there.
	const statusbar = state.parts.get("statusbar")!;
	state.layoutAttached = () => true; // installSidebar sets this on a real fullscreen root
	const publish = (sessionId: string, jobs: unknown) => pi.events.emit("gentle-ai:jobs-sidebar", { sessionId, snapshot: { jobs } });
	try {
		publish("shell-session", [{ id: "job-1", label: "CI for PR 1860", startedAt: 1 }]);
		assert.doesNotMatch(rail.render(46).join("\n"), /Jobs|CI for PR 1860/, "the Status card never prints jobs; the jobs card owns them");
		assert.match(rail.render(46).join("\n"), /MCP: 3 servers/);
		assert.match(jobs.render(46).join("\n"), /▾ JOBS[\s\S]*CI for PR 1860/);
		publish("shell-session", [{ id: "job-1", label: "CI for PR 1860", startedAt: 1 }, { id: "job-0", label: "Build runtime", startedAt: 1, status: "exited", endedAt: Date.now(), exitCode: 0 }]);
		assert.match(jobs.render(60).join("\n"), /1 running · 1 finished/, "finished tails ride the same snapshot");
		assert.match(jobs.render(60).join("\n"), /✓ \S+ Build runtime/);
		// The compact count is running-only: a finished tail still paints the
		// card, but the header's ⧗ N jobs derives from running entries alone.
		publish("shell-session", [{ id: "job-2", label: "Fresh tail", startedAt: 1, status: "exited", endedAt: Date.now(), exitCode: 0 }]);
		tui.terminal.columns = 80;
		assert.match(jobs.render(46).join("\n"), /Fresh tail/, "the finished tail still paints the card");
		assert.doesNotMatch(header.render(80).join("\n"), /⧗ 1 job/, "the compact count is running-only");
		tui.terminal.columns = 160;
		publish("shell-session", [{ id: "job-0", label: "Stale tail", startedAt: 1, status: "exited", endedAt: 5, exitCode: 0 }]);
		assert.doesNotMatch(jobs.render(46).join("\n"), /Stale tail/, "a finished job past the TTL paints nothing");
		assert.doesNotMatch(rail.render(46).join("\n"), /1 job/, "the jobs counter never joins the integration statuses while display data exists");
		state.active = true;
		state.ownsHost = () => true;
		assert.doesNotMatch(header.render(160).join("\n"), /1 job/, "the visible rail owns job details");
		assert.doesNotMatch(statusbar.render(160).join("\n"), /1 job/, "the wide status bar leaves jobs to the rail");
		state.active = false;
		tui.terminal.columns = 80;
		publish("shell-session", [{ id: "job-1", label: "CI for PR 1860", startedAt: 1 }]);
		assert.match(header.render(80).join("\n"), /1 job/, "the mobile top bar preserves the count of a running job");
		assert.deepEqual(statusbar.render(80), [], "mobile top does not duplicate the jobs count below the input");
		const before = jobs.render(46).join("\n");
		publish("foreign", []);
		publish("shell-session", [{ label: "invalid" }]);
		assert.equal(jobs.render(46).join("\n"), before);
		publish("shell-session", []);
		assert.doesNotMatch(jobs.render(46).join("\n"), /Jobs|CI for PR/);
		assert.doesNotMatch(header.render(80).join("\n"), /1 job/);
		publish("shell-session", [{ id: "job-2", label: "Build runtime", startedAt: 2 }]);
		await fire(handlers, "session_start", ctx);
		assert.doesNotMatch(state.parts.get("jobs")!.render(46).join("\n"), /Build runtime/);
		await fire(handlers, "session_shutdown", ctx);
		assert.equal(state.parts.has("jobs"), false, "shutdown removes the footer-owned jobs rail");
		publish("shell-session", [{ id: "job-3", label: "late", startedAt: 3 }]);
		assert.doesNotMatch(jobs.render(46).join("\n"), /late/, "shutdown also unsubscribes the jobs consumer");
	} finally { component.dispose(); }
});

test("the jobs snapshot validator admits the finished-tail statuses", () => {
	assert.ok(isJobsSidebarSnapshot({ jobs: [{ id: "job-1", label: "Spawn failed", startedAt: 1, status: "failed", endedAt: 60_000, exitCode: null }] }));
	assert.ok(isJobsSidebarSnapshot({ jobs: [{ id: "job-2", label: "Stopped", startedAt: 1, status: "stopped", endedAt: 2 }] }));
	assert.equal(isJobsSidebarSnapshot({ jobs: [{ id: "job-3", label: "Bad", startedAt: 1, status: "exploded" }] }), false);
	for (const explicitLabel of [42, null, {}, [], true]) {
		assert.equal(isJobsSidebarSnapshot({ jobs: [{ id: "job-4", label: "Bad", explicitLabel, startedAt: 1 }] }), false);
	}
});

test("hidden Status leaves only a jobs count in regular bottom and fullscreen header chrome", async (t) => {
	const home = scopedDoubleEscCancelConfigHome(t);
	writeVisualSettings({ ...resolveVisualSettings({ gentlePiConfigHome: home }).settings, statusPlacement: "hidden" }, { gentlePiConfigHome: home });
	const { pi, handlers } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home, GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" });
	const { ctx, ui } = fakeContext();
	await fire(handlers, "session_start", ctx);
	const tui = { mode: "regular", terminal: { rows: 40, columns: 160 }, requestRender() {} };
	const data = { getGitBranch: () => "main", getExtensionStatuses: () => new Map(), getAvailableProviderCount: () => 1, onBranchChange: () => () => {} };
	const factory = ui.footerFactory as (tui: unknown, theme: ShellBarTheme, footerData: unknown) => { render(width: number): string[]; dispose(): void };
	const component = factory(tui, plainTheme, data);
	try {
		pi.events.emit("gentle-ai:jobs-sidebar", { sessionId: "shell-session", snapshot: { jobs: [{ id: "job-1", label: "CI for PR 1860", startedAt: 1 }] } });
		assert.equal(component.render(80).join("\n"), "⧗ 1 job");
		assert.doesNotMatch(component.render(80).join("\n"), /CI for PR|gpt-5/);
		pi.events.emit("gentle-ai:jobs-sidebar", { sessionId: "shell-session", snapshot: { jobs: [{ id: "job-1", label: "CI for PR 1860", startedAt: 1, status: "exited", endedAt: Date.now(), exitCode: 0 }] } });
		assert.doesNotMatch(component.render(80).join("\n"), /⧗/, "a finished-only tail never paints a ⧗ 0 jobs row");
		pi.events.emit("gentle-ai:jobs-sidebar", { sessionId: "shell-session", snapshot: { jobs: [{ id: "job-1", label: "CI for PR 1860", startedAt: 1 }] } });
		tui.mode = "fullscreen";
		const header = sidebarState(tui as unknown as TUI).parts.get("header")!;
		assert.match(header.render(160).join("\n"), /⧗ 1 job/);
		assert.doesNotMatch(component.render(160).join("\n"), /1 job/, "the hidden fullscreen footer does not duplicate the topbar count");
		pi.events.emit("gentle-ai:jobs-sidebar", { sessionId: "shell-session", snapshot: { jobs: [] } });
		assert.doesNotMatch(header.render(160).join("\n"), /jobs?/);
	} finally { component.dispose(); await fire(handlers, "session_shutdown", ctx); }
});

test("the fullscreen Status rail and header refresh the effective agent profile together", async () => {
	const { pi, handlers } = fakePi();
	let profile: string | undefined = "team";
	gentleShell(pi, { GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, { activeProfile: () => profile });
	const { ctx, ui } = fakeContext();
	await fire(handlers, "session_start", ctx);

	const statuses = new Map<string, string>();
	const liveFooterData = { getGitBranch: () => "main", getExtensionStatuses: () => statuses, getAvailableProviderCount: () => 1, onBranchChange: () => () => {} };
	const tui = { terminal: { rows: 40, columns: 160 }, requestRender() {} };
	const factory = ui.footerFactory as (tui: unknown, theme: ShellBarTheme, footerData: unknown) => { render(width: number): string[]; dispose(): void };
	const component = factory(tui, plainTheme, liveFooterData);
	try {
		const rail = sidebarState(tui as unknown as TUI).parts.get("footer") as SidebarRail;
		const live = () => rail.digest?.();
		assert.equal(typeof rail.digest, "function", "the Status card paints live state and must declare a digest");
		assert.doesNotMatch(rail.render(46).join("\n"), /gpt-5\.5/, "model now lives in the header, not the Status card");

		// The bar carries the effective agent profile next to the model; Integrations no longer lists it.
		const header = sidebarState(tui as unknown as TUI).parts.get("header") as SidebarRail;
		assert.doesNotMatch(rail.render(46).join("\n"), /Agent profile/);
		assert.match(header.render(160).join("\n"), /team/);
		const beforeProfile = header.digest?.();
		const beforeRailProfile = live();
		profile = "other";
		assert.notEqual(header.digest?.(), beforeProfile, "a profile switch changes the header digest");
		assert.notEqual(live(), beforeRailProfile, "a profile switch changes the Status digest");
		assert.match(header.render(160).join("\n"), /other/);
		profile = undefined;
		assert.doesNotMatch(header.render(160).join("\n"), /team|other/);
		assert.doesNotMatch(rail.render(46).join("\n"), /Agent profile:/);

		const beforeStatus = live();
		statuses.set("mcp", "MCP: 3 servers enabled");
		assert.notEqual(live(), beforeStatus, "extension statuses have no event and must change the digest");
		assert.match(rail.render(46).join("\n"), /MCP: 3 servers enabled/);
		assert.equal(live(), live(), "an unchanged digest still reuses the prepared rail");
	} finally {
		component.dispose();
	}
});

test("the fullscreen header rail carries a live digest so model, context, and cost changes refresh it", async () => {
	const { pi, handlers } = fakePi();
	gentleShell(pi, { GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" });
	const entries: unknown[] = [];
	const { ctx, ui } = fakeContext({ entries });
	await fire(handlers, "session_start", ctx);

	const liveFooterData = { getGitBranch: () => "main", getExtensionStatuses: () => new Map([["mcp", "MCP: 3 servers enabled"]]), getAvailableProviderCount: () => 1, onBranchChange: () => () => {} };
	const tui = { terminal: { rows: 40, columns: 160 }, requestRender() {} };
	const factory = ui.footerFactory as (tui: unknown, theme: ShellBarTheme, footerData: unknown) => { render(width: number): string[]; dispose(): void };
	const component = factory(tui, plainTheme, liveFooterData);
	try {
		const header = sidebarState(tui as unknown as TUI).parts.get("header") as SidebarRail;
		assert.equal(typeof header.digest, "function", "the header paints live state every frame and must declare a digest");
		const live = () => header.digest?.();
		const text = () => header.render(160).join("\n");
		assert.match(text(), /gpt-5\.5/);
		assert.doesNotMatch(text(), /MCP: 3 servers/, "extension statuses never reach the header");
		assert.doesNotMatch(text(), /working/i, "the working state never reaches the header");

		const beforeModel = live();
		(ctx.model as { id: string }).id = "gpt-5.6";
		assert.notEqual(live(), beforeModel, "/model must change the header digest");
		assert.match(text(), /gpt-5\.6/);

		const beforeUsage = live();
		(ctx as unknown as { getContextUsage: () => unknown }).getContextUsage = () => ({ tokens: 200_000, contextWindow: 272_000, percent: 74 });
		assert.notEqual(live(), beforeUsage, "context usage must change the header digest");
		assert.match(text(), /74%/);

		const beforeCost = live();
		entries.push(assistantEntry({ input: 100, output: 20, cost: 0.42 }));
		assert.notEqual(live(), beforeCost, "session cost must change the header digest");
		assert.match(text(), /\$0\.420/);
		assert.equal(live(), live(), "an unchanged digest still reuses the prepared header");
	} finally {
		component.dispose();
	}
});

test("clicking the header's usage segment opens the usage panel; other header clicks are ignored", async () => {
	const { pi, handlers } = fakePi();
	gentleShell(pi, { GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" });
	const { ctx, ui } = fakeContext();
	await fire(handlers, "session_start", ctx);

	const liveFooterData = { getGitBranch: () => "main", getExtensionStatuses: () => new Map(), getAvailableProviderCount: () => 1, onBranchChange: () => () => {} };
	const tui = { terminal: { rows: 40, columns: 160 }, requestRender() {} };
	const factory = ui.footerFactory as (tui: unknown, theme: ShellBarTheme, footerData: unknown) => { render(width: number): string[]; dispose(): void };
	const component = factory(tui, plainTheme, liveFooterData);
	try {
		const header = sidebarState(tui as unknown as TUI).parts.get("header") as SidebarRail;
		const line = header.render(160).join("");
		const usageAt = line.indexOf("usage");
		assert.ok(usageAt >= 0, "the header shows a standing usage segment");

		const click = (x: number) => header.handleMouse?.({ type: "click", button: "left", x, y: 0, screenX: x, screenY: 0, width: 160, height: 1, shift: false, alt: false, ctrl: false } as TuiMouseEvent);
		assert.equal(click(0), undefined, "a click on the brand does not open the panel");
		const hit = click(usageAt + 1);
		assert.equal(hit?.handled, true);
		await new Promise((resolve) => setTimeout(resolve, 0));
		assert.match(ui.overlayView!.render(90).join("\n"), /Subscriptions/);
		ui.closeOverlay?.();
	} finally {
		component.dispose();
	}
});

test("profile reader follows store changes and rejects missing or invalid active markers", (t) => {
	const root = mkdtempSync(join(tmpdir(), "shell-profile-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const path = join(root, "profiles.json");
	const read = createActiveProfileReader({ GENTLE_PI_CONFIG_HOME: root });
	const save = (active: string | undefined) => writeFileSync(path, JSON.stringify({
		kind: "gentle-pi.agent_model_profiles", version: 1, active, profiles: { team: {}, other: {} },
	}));
	assert.equal(read(), undefined);
	save("team");
	assert.equal(read(), "team");
	assert.equal(read(), "team");
	save("other");
	assert.equal(read(), "other");
	const replacement = join(root, "replacement.json");
	writeFileSync(replacement, JSON.stringify({ kind: "gentle-pi.agent_model_profiles", version: 1, active: "team", profiles: { team: {} } }));
	renameSync(replacement, path);
	assert.equal(read(), "team", "atomic replacement refreshes the cached profile");
	const isolated = createActiveProfileReader({ GENTLE_PI_CONFIG_HOME: join(root, "other-home") });
	assert.equal(isolated(), undefined);
	assert.equal(read(), "team", "another shell's config home does not alter this cache");
	save("missing");
	assert.equal(read(), undefined);
	save(undefined);
	assert.equal(read(), undefined);
	writeFileSync(path, "{broken");
	assert.equal(read(), undefined);
	save("team");
	assert.equal(read(), "team");
	rmSync(path);
	assert.equal(read(), undefined);
});

test("profile reader exposes configured name and cached routing without re-reading", (t) => {
	const root = mkdtempSync(join(tmpdir(), "shell-profile-routes-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const read = createActiveProfileReader({ GENTLE_PI_CONFIG_HOME: root });
	assert.equal(read.configured(), undefined);
	assert.deepEqual(read.routes(), []);
	writeFileSync(join(root, "profiles.json"), JSON.stringify({
		kind: "gentle-pi.agent_model_profiles", version: 1, active: "team",
		profiles: { team: { explore: { model: "gemini/flash" }, orchestrator: { model: "anthropic/opus" } }, other: {} },
	}));
	assert.equal(read(), "team");
	assert.equal(read.configured(), "team");
	assert.deepEqual(read.routes(), [{ role: "explore", model: "gemini/flash", effort: undefined }], "the orchestrator is not a role");
	assert.deepEqual(read.routes("other"), []);
	assert.deepEqual(read.routes("missing"), []);
	writeFileSync(join(root, "profiles.json"), JSON.stringify({ kind: "gentle-pi.agent_model_profiles", version: 1, active: "team", profiles: { team: {} } }));
	assert.equal(read(), "team", "cached until the file identity changes");
	assert.deepEqual(read.routes(), [], "routing follows the same cached read");
});

test("bound profile reader follows pin precedence and keeps frames free of resolution", (t) => {
	const home = mkdtempSync(join(tmpdir(), "shell-effective-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const repo = join(home, "repo");
	const commonDir = join(home, "git");
	const local = join(commonDir, "gentle-ai", "profile-pin.json");
	const shared = join(repo, ".pi", "gentle-ai", "profile.json");
	mkdirSync(join(commonDir, "gentle-ai"), { recursive: true });
	mkdirSync(join(repo, ".pi", "gentle-ai"), { recursive: true });
	writeFileSync(join(home, "profiles.json"), JSON.stringify({ kind: "gentle-pi.agent_model_profiles", version: 1, active: "team", profiles: { team: {}, other: {} } }));
	const pin = (path: string, profile: string) => writeFileSync(path, JSON.stringify({ kind: "gentle-pi.agent_model_profile_pin", version: 1, profile }));
	const read = createActiveProfileReader({ GENTLE_PI_CONFIG_HOME: home });
	let resolutions = 0;
	const resolver = () => { resolutions++; return { root: repo, commonDir }; };
	assert.equal(read(), "team");
	read.bind(repo, resolver);
	assert.equal(read(), "team");
	pin(shared, "other");
	assert.equal(read(), "team", "edits wait for a refresh");
	assert.equal(read.refresh(), true);
	assert.equal(read(), "other (repo)");
	pin(local, "other");
	assert.equal(read.refresh(), true, "same name with a different source changes the display");
	assert.equal(read(), "other (local)");
	for (let i = 0; i < 20; i++) assert.equal(read(), "other (local)");
	assert.equal(resolutions, 1, "bound frames and polls reuse the worktree identity");
	pin(local, "stale");
	assert.equal(read.refresh(), true);
	assert.equal(read(), "other (repo)");
	writeFileSync(shared, "invalid");
	assert.equal(read.refresh(), true);
	assert.equal(read(), "team");
	read.reset();
	assert.equal(read(), "team");
	assert.equal(read.refresh(), false);
});

test("profile polling refreshes both fullscreen surfaces only on change and stops across sessions", async (t) => {
	const home = mkdtempSync(join(tmpdir(), "shell-poll-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const repo = join(home, "repo");
	const commonDir = join(home, "git");
	const local = join(commonDir, "gentle-ai", "profile-pin.json");
	mkdirSync(join(commonDir, "gentle-ai"), { recursive: true });
	mkdirSync(repo);
	writeFileSync(join(home, "profiles.json"), JSON.stringify({ kind: "gentle-pi.agent_model_profiles", version: 1, active: "team", profiles: { team: {}, other: {} } }));
	const intervals: Array<{ tick: () => void; delay: number; stopped: boolean }> = [];
	t.mock.method(globalThis, "setInterval", (tick: () => void, delay: number) => {
		const timer = { tick, delay, stopped: false };
		intervals.push(timer);
		return { unref() {}, timer };
	});
	t.mock.method(globalThis, "clearInterval", (handle: { timer: (typeof intervals)[number] }) => { handle.timer.stopped = true; });
	const { pi, handlers } = fakePi();
	let resolutions = 0;
	// follow mode keeps the live p → P → G resolution, so a pin edit reaches the
	// open session through the poll (gentle-shell#1064 slice 3b-ii).
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home, GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off", GENTLE_PI_PROFILE_FOLLOW: "1" }, {
		resolveWorktree: () => { resolutions++; return { root: repo, commonDir }; },
	});
	const first = fakeContext();
	await fire(handlers, "session_start", first.ctx);
	const tui = { terminal: { rows: 40, columns: 160 }, requestRender: t.mock.fn() };
	const footerData = { getGitBranch: () => "main", getExtensionStatuses: () => new Map(), getAvailableProviderCount: () => 1, onBranchChange: () => () => {} };
	const factory = first.ui.footerFactory as (tui: unknown, theme: ShellBarTheme, data: unknown) => { dispose(): void };
	const component = factory(tui, plainTheme, footerData);
	const state = sidebarState(tui as unknown as TUI);
	const status = () => (state.parts.get("footer") as SidebarRail).render(60).join("\n");
	const header = () => (state.parts.get("header") as SidebarRail).render(160).join("\n");
	try {
		const timer = intervals.find((entry) => entry.delay === 2000);
		assert.ok(timer, "UI session installs the 2000ms profile refresh");
		assert.doesNotMatch(status(), /Agent profile/, "Integrations no longer lists the profile; the bar does");
		assert.match(header(), /team/);
		const before = tui.requestRender.mock.callCount();
		timer.tick();
		assert.equal(tui.requestRender.mock.callCount(), before, "unchanged poll does not render");
		writeFileSync(local, JSON.stringify({ kind: "gentle-pi.agent_model_profile_pin", version: 1, profile: "other" }));
		assert.match(header(), /team/, "external edits do not read during render");
		timer.tick();
		assert.equal(tui.requestRender.mock.callCount(), before + 1);
		assert.match(header(), /other \(local\)/);

		timer.tick();
		assert.equal(tui.requestRender.mock.callCount(), before + 1);
		const afterBind = resolutions;
		status(); header(); timer.tick();
		assert.equal(resolutions, afterBind, "poll and render reuse the session Git identity");
		const second = fakeContext();
		await fire(handlers, "session_start", second.ctx);
		assert.equal(timer.stopped, true);
		const replacement = intervals.filter((entry) => entry.delay === 2000).at(-1)!;
		assert.notEqual(replacement, timer);
		writeFileSync(local, "invalid");
		timer.tick();
		assert.equal(tui.requestRender.mock.callCount(), before + 1, "old session cannot repaint");
		await fire(handlers, "session_shutdown", second.ctx);
		assert.equal(replacement.stopped, true);
		const afterShutdown = tui.requestRender.mock.callCount();
		replacement.tick();
		assert.equal(tui.requestRender.mock.callCount(), afterShutdown, "a stopped poll cannot repaint after footer teardown");
	} finally {
		component.dispose();
	}
});

test("gentleShell stays out of the way without a UI or when disabled", () => {
	const disabled = fakePi();
	gentleShell(disabled.pi, { GENTLE_PI_SHELL: "0" });
	assert.equal(disabled.commands.size, 0);
	assert.ok(disabled.handlers.has("tool_call"), "capture remains available to headless children");

	const headless = fakePi();
	gentleShell(headless.pi, {});
	const { ctx, ui } = fakeContext({ hasUI: false });
	for (const handler of headless.handlers.get("session_start") ?? []) handler({}, ctx);
	assert.equal(ui.footerFactory, undefined);
});

const fakeTui = { terminal: { rows: 40, columns: 120 }, requestRender() {} };
const editorTheme = { borderColor: (text: string) => text, selectList: {} };
const fakeKeybindings = { matches: () => false };

// Time-based cadence (fixes the render-count drift that froze or strobed the
// working wave): repaints inside one pulse window must paint one identical
// frame, and elapsed windows must advance the wave without any streaming
// frame arriving.
test("the working wave keeps time-based cadence across silent repaints", () => {
	const roleFg = (role: string, text: string) => `<${role}>${text}</${role}>`;
	let now = 0;
	const editor = new GentlePromptEditor(fakeTui as never, editorTheme as never, fakeKeybindings as never, {
		fg: roleFg, bold: (text: string) => text, requestRender() {}, pending: () => false, now: () => now,
		doubleEscCancelEnabled: () => false, dispatchQueuedText() {}, tuiVersion: () => INSTALLED_PI,
	});
	try {
		editor.setWorking(true);
		now = 400;
		const first = editor.render(80).join("\n");
		const second = editor.render(80).join("\n");
		assert.equal(second, first, "repaints within one pulse window paint one identical frame");
		now = 480;
		assert.notEqual(editor.render(80).join("\n"), first, "the next window advances the wave");
	} finally {
		editor.dispose();
	}
});

test("panel control owns its rendered mouse cells across top rows and Vim modes", () => {
	for (const vim of [false, true]) {
		const tui = fakeTui;
		let opens = 0;
		const fg = (role: string, text: string) => `\x1b[38;5;${role === "warning" ? 208 : role === "accent" ? 30 : 245}m${text}\x1b[39m`;
		const topRows = vim ? ["work", "alert"] : [];
		const editor = new GentlePromptEditor(tui as never, editorTheme as never, fakeKeybindings as never, {
			fg, bold: (text) => text, requestRender() {}, pending: () => false, now: () => 0,
			doubleEscCancelEnabled: () => false, dispatchQueuedText() {}, tuiVersion: () => INSTALLED_PI,
			panelChrome: () => true, topRows: () => topRows, onPanelClick: () => { opens++; },
		});
		try {
			if (vim) editor.setVimPolicy("on");
			editor.setText("draft");
			const before = editor.getCursor();
			const rule = topRows.length;
			const initial = editor.render(80);
			const start = stripAnsi(initial[rule]!).indexOf("[ Panel ]");
			assert.ok(start >= 0, "the no-work prompt always shows a Panel control");
			if (vim) assert.match(stripAnsi(initial[rule]!), /\[ Panel \].*INSERT/);
			const event = (type: TuiMouseEvent["type"], button: TuiMouseEvent["button"], x: number, y = rule): TuiMouseEvent => ({ type, button, x, y, screenX: x + 10, screenY: y + 20, width: 80, height: initial.length, shift: false, alt: false, ctrl: false });
			editor.handleMouse(event("click", "right", start));
			editor.handleMouse(event("click", "left", start - 1));
			editor.handleMouse({ ...event("click", "left", start), width: 79 });
			assert.equal(opens, 0);
			assert.deepEqual(editor.getCursor(), before, "non-button rule clicks never move the editor");
			editor.handleMouse(event("move", "none", start));
			assert.ok(editor.render(80)[rule]!.includes("\x1b[38;5;208m[ Panel ]\x1b[39m"));
			editor.handleMouse(event("move", "none", start - 1));
			assert.ok(editor.render(80)[rule]!.includes("\x1b[38;5;30m[ Panel ]\x1b[39m"));
			editor.handleMouse(event("move", "none", start));
			editor.invalidate();
			assert.ok(editor.render(80)[rule]!.includes("\x1b[38;5;30m[ Panel ]\x1b[39m"), "invalidation clears hover");
			assert.equal(editor.handleMouse(event("press", "left", start))?.handled, true, "the native press owns the click gesture");
			for (const x of [start, start + "[ Panel ]".length - 1]) editor.handleMouse(event("click", "left", x));
			assert.equal(opens, 2, "both rendered bracket cells activate the control");
			assert.deepEqual(editor.getCursor(), before, "button clicks never move the editor");
		} finally { editor.dispose(); }
	}
	const regular = new GentlePromptEditor(fakeTui as never, editorTheme as never, fakeKeybindings as never, {
		fg: (_role, text) => text, bold: (text) => text, requestRender() {}, pending: () => false, now: () => 0,
		doubleEscCancelEnabled: () => false, dispatchQueuedText() {}, panelChrome: () => false, onPanelClick() { throw new Error("regular mode cannot open the button"); },
	});
	try { assert.doesNotMatch(regular.render(80).join("\n"), /\[ Panel \]/); }
	finally { regular.dispose(); }
});

test("editor hover reports rendering on entry but not repeated motion", () => {
	let renders = 0;
	const editor = new GentlePromptEditor(fakeTui as never, editorTheme as never, fakeKeybindings as never, {
		fg: (_role, text) => text, bold: (text) => text, requestRender() { renders++; }, pending: () => false, now: () => 0,
		doubleEscCancelEnabled: () => false, dispatchQueuedText() {}, panelChrome: () => true,
		topRows: () => ["work"], onPanelClick() {},
	});
	try {
		const rows = editor.render(80);
		const event = (x: number, y: number): TuiMouseEvent => ({ type: "move", button: "none", x, y, screenX: x, screenY: y, width: 80, height: rows.length, shift: false, alt: false, ctrl: false });
		assert.deepEqual(editor.handleMouse(event(3, 0)), { handled: true, render: true }, "first work-row hover requests a render");
		const afterWork = renders;
		assert.deepEqual(editor.handleMouse(event(3, 0)), { handled: true });
		assert.equal(renders, afterWork, "repeated work-row motion does not repaint");
		const x = stripAnsi(rows[1]!).indexOf("[ Panel ]");
		assert.deepEqual(editor.handleMouse(event(x, 1)), { handled: true, render: true }, "entering Panel requests a render");
		const afterPanel = renders;
		assert.deepEqual(editor.handleMouse(event(x, 1)), { handled: true });
		assert.equal(renders, afterPanel, "repeated Panel motion does not repaint");
	} finally { editor.dispose(); }
});

test("fullscreen mouse dispatch clears Panel hover after leaving the editor", () => {
	let input: ((data: string) => void) | undefined;
	const terminal: Terminal = {
		start(onInput) { input = onInput; }, stop() {}, async drainInput() {}, write() {}, columns: 80, rows: 24, kittyProtocolActive: false,
		moveBy() {}, hideCursor() {}, showCursor() {}, clearLine() {}, clearFromCursor() {}, clearScreen() {}, setTitle() {}, setProgress() {}, setProgramStatus() {},
	};
	const tui = new TuiAltScreen(terminal, false, undefined, { mouse: true });
	const fg = (role: string, text: string) => `\x1b[38;5;${role === "warning" ? 208 : role === "accent" ? 30 : 245}m${text}\x1b[39m`;
	let opens = 0;
	const editor = new GentlePromptEditor(tui, editorTheme as never, fakeKeybindings as never, {
		fg, bold: (text) => text, requestRender: () => tui.requestRender(), pending: () => false, now: () => 0,
		doubleEscCancelEnabled: () => false, dispatchQueuedText() {}, panelChrome: () => true, onPanelClick() { opens++; },
	});
	const outside = { render: () => ["outside"], invalidate() {} };
	tui.setLayoutRoot(new VStack([editor, outside]));
	const uninstall = installSidebar(tui, plainTheme);
	tui.start();
	try {
		tui.renderNow(true);
		const x = stripAnsi(editor.render(80)[0]!).indexOf("[ Panel ]");
		const cursor = editor.getCursor();
		input?.(`\x1b[<0;${x + 1};1M`);
		input?.(`\x1b[<0;${x + 1};1m`);
		assert.equal(opens, 1, "native primary press and release open the panel");
		assert.deepEqual(editor.getCursor(), cursor);
		input?.(`\x1b[<35;${x + 1};1M`);
		assert.ok(editor.render(80)[0]!.includes("\x1b[38;5;208m[ Panel ]\x1b[39m"), "native motion enters the control");
		input?.("\x1b[<35;1;4M");
		assert.ok(editor.render(80)[0]!.includes("\x1b[38;5;30m[ Panel ]\x1b[39m"), "native motion into a sibling clears hover");
	} finally { uninstall(); editor.dispose(); tui.stop(); }
});

test("installed sidebar clears mobile Panel hover on unhandled native transcript motion", () => {
	let input: ((data: string) => void) | undefined;
	const terminal: Terminal = {
		start(onInput) { input = onInput; }, stop() {}, async drainInput() {}, write() {}, columns: 80, rows: 24, kittyProtocolActive: false,
		moveBy() {}, hideCursor() {}, showCursor() {}, clearLine() {}, clearFromCursor() {}, clearScreen() {}, setTitle() {}, setProgress() {}, setProgramStatus() {},
	};
	const tui = new TuiAltScreen(terminal, false, undefined, { mouse: true });
	const fg = (role: string, text: string) => `\x1b[38;5;${role === "warning" ? 208 : role === "accent" ? 30 : 245}m${text}\x1b[39m`;
	const editor = new GentlePromptEditor(tui, editorTheme as never, fakeKeybindings as never, {
		fg, bold: (text) => text, requestRender: () => tui.requestRender(), pending: () => false, now: () => 0,
		doubleEscCancelEnabled: () => false, dispatchQueuedText() {}, panelChrome: () => true, onPanelClick() {},
	});
	const outside = { render: () => ["transcript"], invalidate() {} };
	tui.setLayoutRoot(new VStack([editor, outside]));
	const uninstall = installSidebar(tui, plainTheme);
	tui.start();
	try {
		tui.renderNow(true);
		const x = stripAnsi(editor.render(80)[0]!).indexOf("[ Panel ]");
		input?.(`\x1b[<35;${x + 1};1M`);
		assert.ok(editor.render(80)[0]!.includes("\x1b[38;5;208m[ Panel ]\x1b[39m"));
		input?.("\x1b[<35;1;4M");
		assert.ok(editor.render(80)[0]!.includes("\x1b[38;5;30m[ Panel ]\x1b[39m"), "unhandled transcript motion clears the hover");
	} finally { uninstall(); editor.dispose(); tui.stop(); }
});

test("installed fullscreen Panel button opens the panel sheet with no live work", async () => {
	const previousStyle = cardStyle();
	const { pi, handlers } = fakePi();
	installGentleShell(pi, { GENTLE_PI_CONFIG_HOME: "/dev/null" }, {
		activeProfile: () => undefined, resolveWorktree: () => undefined, rootExists: () => false,
		gitRunner: () => async () => ({ stdout: "", stderr: "", code: 0 }),
		fetch: async () => { throw new Error("network forbidden in test"); },
	});
	const { ctx, ui } = fakeContext();
	const tui = { ...fakeTui, mode: "fullscreen", terminal: { rows: 24, columns: 80 } };
	try {
		await fire(handlers, "session_start", ctx);
		const state = sidebarState(tui as unknown as TUI);
		state.layoutAttached = () => true;
		const factory = ui.editorFactory as (tui: unknown, theme: unknown, keybindings: unknown) => GentlePromptEditor;
		const editor = factory(tui, editorTheme, fakeKeybindings);
		try {
			const rows = editor.render(80);
			const x = stripAnsi(rows[0]!).indexOf("[ Panel ]");
			assert.ok(x >= 0, "the button is visible without agents or todos");
			editor.handleMouse({ type: "click", button: "left", x, y: 0, screenX: x, screenY: 0, width: 80, height: rows.length, shift: false, alt: false, ctrl: false });
			assert.ok(ui.overlayView, "the click opens the panel sheet");
			assert.match(stripAnsi(ui.overlayView!.render(80).join("\n")), /PANEL/i);
			ui.closeOverlay?.();
			tui.terminal.columns = 160;
			state.active = true;
			state.ownsHost = () => true;
			const wide = editor.render(107);
			assert.doesNotMatch(stripAnsi(wide[0]!), /\[ Panel \]/, "desktop editor must not offer the mobile Panel control");
		} finally { editor.dispose(); }
	} finally {
		await fire(handlers, "session_shutdown", ctx);
		setCardStyle(previousStyle);
	}
});

function installedPrompt(
	ctx: ExtensionContext,
	ui: FakeUi,
	handlers: Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>,
	keybindings: unknown = fakeKeybindings,
): GentlePromptEditor {
	for (const handler of handlers.get("session_start") ?? []) handler({}, ctx);
	const factory = ui.editorFactory as (tui: unknown, theme: unknown, keybindings: unknown) => GentlePromptEditor;
	return factory(fakeTui, editorTheme, keybindings);
}

interface MutablePromptThemeHost {
	theme: ExtensionContext["ui"]["theme"];
}

test("T2 float prompt installed editor reads live toolSuccessBg and preserves Esc/queued hints", () => {
	const previous = cardStyle();
	const { pi, handlers } = fakePi();
	gentleShell(pi, { GENTLE_PI_DOUBLE_ESC_CANCEL: "on" });
	const { ctx, ui } = fakeContext({ pending: true });
	const editor = installedPrompt(ctx, ui, handlers, { matches: (data: string, action: string) => action === "app.interrupt" && data === "\x1b" });
	// The fake context owns this mutable slot; the production UI exposes it readonly.
	const themeHost = ctx.ui as unknown as MutablePromptThemeHost;
	const originalTheme = themeHost.theme;
	try {
		setCardStyle(CARD_STYLE.FLOAT);
		themeHost.theme = { ...plainTheme, bg: (role: string, text: string) => {
			assert.equal(role, "toolSuccessBg");
			return `\x1b[44m${text}\x1b[49m`;
		} } as unknown as typeof ctx.ui.theme;
		editor.focused = true;
		assert.match(editor.render(80)[0], /\x1b\[44m/);
		assert.match(stripAnsi(editor.render(80)[1]), /type, or \/ for commands/);
		themeHost.theme = { ...plainTheme, bg: (_role: string, text: string) => `\x1b[45m${text}\x1b[49m` } as unknown as typeof ctx.ui.theme;
		assert.match(editor.render(80)[0], /\x1b\[45m/);
		editor.setText("draft");
		editor.handleInput("\x1b");
		assert.match(stripAnsi(editor.render(80)[0]), /esc again to clear/);
		for (const handler of handlers.get("agent_start") ?? []) handler({}, ctx);
		assert.match(stripAnsi(editor.render(80)[0]), /queued/);
		editor.handleInput("\x1b");
		assert.match(stripAnsi(editor.render(80)[0]), /esc again to cancel/);
		assert.match(editor.render(80)[0], /\x1b\[45m/);
		assert.match(editor.render(80)[2], /\x1b\[45m/);
		themeHost.theme = plainTheme as unknown as typeof ctx.ui.theme;
		assert.match(stripAnsi(editor.render(80)[0]), /^╭/);
	} finally { themeHost.theme = originalTheme; editor.dispose(); setCardStyle(previous); }
});

// Herdr's native Pi manifest detects activity from Pi's standard loader row
// ("⠋ Working..."); the petal frame alone reads as idle to it.
test("gentleShell keeps Pi's native Working row inside Herdr so native detection sees activity", () => {
	const { pi, handlers } = fakePi();
	gentleShell(pi, { HERDR_ENV: "1" });
	const { ctx, ui } = fakeContext();
	installedPrompt(ctx, ui, handlers);
	assert.notEqual(ui.workingVisible, false, "Herdr needs Pi's standard Working row");
});

test("gentleShell frames the editor with the petal prompt and a hint while empty", () => {
	const { pi, handlers } = fakePi();
	gentleShell(pi, {});
	const { ctx, ui } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers);
	assert.equal(ui.workingVisible, false, "pi's own Working row must be hidden");
	editor.focused = true;
	const lines = editor.render(60).map(stripAnsi);
	assert.match(lines[0], /^╭─ ✿ ─+╮$/);
	assert.doesNotMatch(editor.render(60).join("\n"), /\x1b\[44m/, "prompt must not paint passive backgrounds");
	assert.match(lines[1], /^│.*type, or \/ for commands +│$/);
	assert.match(lines[lines.length - 1], /^╰─+╯$/);
	editor.setText("hola");
	assert.doesNotMatch(editor.render(60).map(stripAnsi)[1], /type, or/);
	editor.dispose();
});

test("an explicit ODD phase reported for the session renders in the working label", () => {
	const { pi, handlers } = fakePi();
	gentleShell(pi, {});
	const { ctx, ui } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers);
	try {
		for (const handler of handlers.get("agent_start") ?? []) handler({}, ctx);
		oddPhaseRegistry.report(ctx.sessionManager.getSessionId(), "exploring");
		assert.match(editor.render(60).map(stripAnsi)[0], /^╭─ .+ exploring… ─+╮$/);
	} finally {
		oddPhaseRegistry.clear(ctx.sessionManager.getSessionId());
		editor.dispose();
	}
});

test("an unknown or unreported phase falls back to the generic working label", () => {
	const { pi, handlers } = fakePi();
	gentleShell(pi, {});
	const { ctx, ui } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers);
	try {
		for (const handler of handlers.get("agent_start") ?? []) handler({}, ctx);
		assert.match(editor.render(60).map(stripAnsi)[0], /^╭─ .+ working… ─+╮$/);
	} finally {
		editor.dispose();
	}
});

test("agent_start clears a previous turn's phase so it never leaks into the next turn", () => {
	const { pi, handlers } = fakePi();
	gentleShell(pi, {});
	const { ctx, ui } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers);
	try {
		for (const handler of handlers.get("agent_start") ?? []) handler({}, ctx);
		oddPhaseRegistry.report(ctx.sessionManager.getSessionId(), "checking");
		for (const handler of handlers.get("agent_start") ?? []) handler({}, ctx);
		assert.match(editor.render(60).map(stripAnsi)[0], /^╭─ .+ working… ─+╮$/, "a new turn must start unlabeled");
	} finally {
		editor.dispose();
	}
});

test("agent_settled going idle clears the reported phase, including after an abort", async () => {
	const { pi, handlers } = fakePi();
	gentleShell(pi, {});
	const { ctx, ui } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers);
	try {
		for (const handler of handlers.get("agent_start") ?? []) handler({}, ctx);
		oddPhaseRegistry.report(ctx.sessionManager.getSessionId(), "implementing");
		await fire(handlers, "agent_settled", ctx);
		assert.equal(oddPhaseRegistry.get(ctx.sessionManager.getSessionId()), undefined);
	} finally {
		editor.dispose();
	}
});

test("session_shutdown clears the reported phase", () => {
	const { pi, handlers } = fakePi();
	gentleShell(pi, {});
	const { ctx, ui } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers);
	oddPhaseRegistry.report(ctx.sessionManager.getSessionId(), "researching");
	for (const handler of handlers.get("session_shutdown") ?? []) handler({}, ctx);
	assert.equal(oddPhaseRegistry.get(ctx.sessionManager.getSessionId()), undefined);
	editor.dispose();
});

test("a phase reported for one session never leaks into another session's prompt", () => {
	const { pi, handlers } = fakePi();
	gentleShell(pi, {});
	const { ctx, ui } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers);
	try {
		for (const handler of handlers.get("agent_start") ?? []) handler({}, ctx);
		oddPhaseRegistry.report("a-background-child-session", "exploring");
		assert.match(editor.render(60).map(stripAnsi)[0], /^╭─ .+ working… ─+╮$/, "a different session's report must not override this prompt");
	} finally {
		oddPhaseRegistry.clear("a-background-child-session");
		editor.dispose();
	}
});

test("a reported phase does not override the queued label", () => {
	const { pi, handlers } = fakePi();
	gentleShell(pi, {});
	const { ctx, ui } = fakeContext({ pending: true });
	const editor = installedPrompt(ctx, ui, handlers);
	try {
		for (const handler of handlers.get("agent_start") ?? []) handler({}, ctx);
		oddPhaseRegistry.report(ctx.sessionManager.getSessionId(), "checking");
		assert.match(editor.render(60).map(stripAnsi)[0], /^╭─ .+ queued ─+╮$/);
	} finally {
		oddPhaseRegistry.clear(ctx.sessionManager.getSessionId());
		editor.dispose();
	}
});

test("reporting an ODD phase requests an immediate redraw even under the potato animation policy, which runs no pulse loop at all", () => {
	const { pi, handlers } = fakePi();
	gentleShell(pi, {});
	const { ctx, ui } = fakeContext();
	for (const handler of handlers.get("session_start") ?? []) handler({}, ctx);
	let renders = 0;
	const localTui = { terminal: { rows: 40, columns: 120 }, requestRender() { renders += 1; } };
	const factory = ui.editorFactory as (tui: unknown, theme: unknown, keybindings: unknown) => GentlePromptEditor;
	const editor = factory(localTui, editorTheme, fakeKeybindings);
	try {
		editor.setAnimationPolicy("potato");
		for (const handler of handlers.get("agent_start") ?? []) handler({}, ctx);
		renders = 0;
		oddPhaseRegistry.report(ctx.sessionManager.getSessionId(), "planning");
		assert.ok(renders > 0, "a phase report must trigger a redraw directly; potato mode schedules no pulse interval to pick it up later");
	} finally {
		oddPhaseRegistry.clear(ctx.sessionManager.getSessionId());
		editor.dispose();
	}
});

test("session_shutdown stops requesting redraws for a since-closed session", () => {
	const { pi, handlers } = fakePi();
	gentleShell(pi, {});
	const { ctx, ui } = fakeContext();
	for (const handler of handlers.get("session_start") ?? []) handler({}, ctx);
	let renders = 0;
	const localTui = { terminal: { rows: 40, columns: 120 }, requestRender() { renders += 1; } };
	const factory = ui.editorFactory as (tui: unknown, theme: unknown, keybindings: unknown) => GentlePromptEditor;
	const editor = factory(localTui, editorTheme, fakeKeybindings);
	for (const handler of handlers.get("session_shutdown") ?? []) handler({}, ctx);
	renders = 0;
	oddPhaseRegistry.report(ctx.sessionManager.getSessionId(), "closing");
	assert.equal(renders, 0, "a session that already shut down must not receive further redraw requests");
	oddPhaseRegistry.clear(ctx.sessionManager.getSessionId());
	editor.dispose();
});

test("dot replays at a new cursor; each repeat and insert session is one undo unit", () => {
  const { pi, handlers } = fakePi(); gentleShell(pi, {});
  const { ctx, ui } = fakeContext(); const editor = installedPrompt(ctx, ui, handlers);
  try {
    editor.setVimPolicy("on"); editor.setText("one two three"); editor.handleInput("\x1b");
    editor.handleInput("0"); editor.handleInput("x");
    assert.equal(editor.getText(), "ne two three");
    editor.handleInput("w"); editor.handleInput(".");
    assert.equal(editor.getText(), "ne wo three");
    editor.handleInput("u"); assert.equal(editor.getText(), "ne two three");
    editor.handleInput("u"); assert.equal(editor.getText(), "one two three");
    editor.handleInput("i");
    for (const key of ["é", " ", "👩‍💻"]) editor.handleInput(key);
    editor.handleInput("\x1b");
    assert.equal(editor.getText(), "é 👩‍💻one two three");
    editor.handleInput("u"); assert.equal(editor.getText(), "one two three");
  } finally { editor.dispose(); }
});

test("completed insert and change replay as semantic Unicode edits with one undo per dot", () => {
  const { pi, handlers } = fakePi(); gentleShell(pi, {});
  const { ctx, ui } = fakeContext(); const editor = installedPrompt(ctx, ui, handlers);
  try {
    editor.setVimPolicy("on"); editor.setText("one two three"); editor.handleInput("\x1b"); editor.handleInput("0");
    editor.handleInput("c"); editor.handleInput("w"); editor.handleInput("👩‍💻"); editor.handleInput("é"); editor.handleInput("\x1b");
    assert.equal(editor.getText(), "👩‍💻étwo three");
    editor.handleInput("w"); editor.handleInput(".");
    assert.equal(editor.getText(), "👩‍💻étwo 👩‍💻é");
    editor.handleInput("u"); assert.equal(editor.getText(), "👩‍💻étwo three");
    editor.handleInput("u"); assert.equal(editor.getText(), "one two three");
    editor.handleInput("i"); editor.handleInput("雪"); editor.handleInput("\x1b");
    editor.handleInput("w"); editor.handleInput("2"); editor.handleInput(".");
    assert.equal((editor.getText().match(/雪/gu) ?? []).length, 3);
    editor.handleInput("u"); assert.equal((editor.getText().match(/雪/gu) ?? []).length, 2);
    editor.handleInput("u"); assert.equal((editor.getText().match(/雪/gu) ?? []).length, 1);
  } finally { editor.dispose(); }
});

test("open-line, substitute and motion shift remain bounded across multiline replay", () => {
  const { pi, handlers } = fakePi(); gentleShell(pi, {});
  const { ctx, ui } = fakeContext(); const editor = installedPrompt(ctx, ui, handlers);
  try {
    editor.setVimPolicy("on"); editor.setText("one\ntwo\nthree"); editor.handleInput("\x1b");
    editor.handleInput("g"); editor.handleInput("g"); editor.handleInput(">"); editor.handleInput("j");
    assert.equal(editor.getText(), "  one\n  two\nthree");
    editor.handleInput("u"); assert.equal(editor.getText(), "one\ntwo\nthree");
    editor.handleInput("g"); editor.handleInput("g"); editor.handleInput("o");
    editor.handleInput("雪"); editor.handleInput("\x1b");
    assert.equal(editor.getText(), "one\n雪\ntwo\nthree");
    editor.handleInput("j"); editor.handleInput(".");
    assert.equal(editor.getText(), "one\n雪\ntwo\n雪\nthree");
    editor.handleInput("u"); assert.equal(editor.getText(), "one\n雪\ntwo\nthree");
    editor.handleInput("u"); assert.equal(editor.getText(), "one\ntwo\nthree");
  } finally { editor.dispose(); }
});

test("O and S replay multiline text with one undo unit and no raw-key playback", () => {
  const { pi, handlers } = fakePi(); gentleShell(pi, {});
  const { ctx, ui } = fakeContext(); const editor = installedPrompt(ctx, ui, handlers);
  try {
    editor.setVimPolicy("on"); editor.setText("a\nb"); editor.handleInput("\x1b");
    editor.handleInput("O"); editor.handleInput("雪"); editor.handleInput("\x1b");
    assert.equal(editor.getText(), "a\n雪\nb");
    editor.handleInput("g"); editor.handleInput("g"); editor.handleInput(".");
    assert.equal(editor.getText(), "雪\na\n雪\nb");
    editor.handleInput("u"); assert.equal(editor.getText(), "a\n雪\nb");
    editor.handleInput("u"); assert.equal(editor.getText(), "a\nb");
    editor.handleInput("S"); editor.handleInput("👩‍💻"); editor.handleInput("\x1b");
    editor.handleInput("g"); editor.handleInput("g"); editor.handleInput(".");
    assert.equal(editor.getText(), "👩‍💻\n👩‍💻");
    editor.handleInput("u"); assert.equal(editor.getText(), "a\n👩‍💻");
  } finally { editor.dispose(); }
});

test("substitute and append replay at the new cursor without changing the register", () => {
  const { pi, handlers } = fakePi(); gentleShell(pi, {});
  const { ctx, ui } = fakeContext(); const editor = installedPrompt(ctx, ui, handlers);
  try {
    editor.setVimPolicy("on"); editor.setText("ab cd"); editor.handleInput("\x1b"); editor.handleInput("0");
    editor.handleInput("s"); editor.handleInput("é"); editor.handleInput("\x1b");
    editor.handleInput("w"); editor.handleInput(".");
    assert.equal(editor.getText(), "éb éd");
    editor.handleInput("u"); assert.equal(editor.getText(), "éb cd");
    editor.handleInput("u"); assert.equal(editor.getText(), "ab cd");
    editor.handleInput("0"); editor.handleInput("a"); editor.handleInput("雪"); editor.handleInput("\x1b");
    editor.handleInput("w"); editor.handleInput(".");
    assert.equal((editor.getText().match(/雪/gu) ?? []).length, 2);
  } finally { editor.dispose(); }
});

test("empty insert and interrupted insert do not replace the last completed repeat", () => {
  const { pi, handlers } = fakePi(); gentleShell(pi, {});
  const { ctx, ui } = fakeContext(); const editor = installedPrompt(ctx, ui, handlers,
    { matches: (data: string, action: string) => action === "app.interrupt" && data === "\x03" });
  try {
    editor.setVimPolicy("on"); editor.setText("abcd"); editor.handleInput("\x1b"); editor.handleInput("0");
    editor.handleInput("x"); editor.handleInput("i"); editor.handleInput("\x1b");
    editor.handleInput("."); assert.equal(editor.getText(), "cd");
    editor.handleInput("i"); editor.handleInput("雪"); editor.handleInput("\x03");
    editor.handleInput("."); assert.equal(editor.getText(), "雪d");
  } finally { editor.dispose(); }
});

test("change plus its insert session undoes as one complete change", () => {
  const { pi, handlers } = fakePi(); gentleShell(pi, {});
  const { ctx, ui } = fakeContext(); const editor = installedPrompt(ctx, ui, handlers);
  try {
    editor.setVimPolicy("on"); editor.setText("one two"); editor.handleInput("\x1b"); editor.handleInput("0");
    editor.handleInput("c"); editor.handleInput("w");
    editor.handleInput("é"); editor.handleInput(" "); editor.handleInput("👩‍💻"); editor.handleInput("\x1b");
    assert.equal(editor.getText(), "é 👩‍💻two");
    editor.handleInput("u"); assert.equal(editor.getText(), "one two");
  } finally { editor.dispose(); }
});

test("counted dot, canceled operator, empty changes and unsupported visual do not corrupt the draft", () => {
  const { pi, handlers } = fakePi(); gentleShell(pi, {});
  const { ctx, ui } = fakeContext(); const editor = installedPrompt(ctx, ui, handlers);
  try {
    editor.setVimPolicy("on"); editor.setText("abcde"); editor.handleInput("\x1b");
    editor.handleInput("0"); editor.handleInput("x");
    editor.handleInput("2"); editor.handleInput(".");
    assert.equal(editor.getText(), "de");
    editor.handleInput("u"); assert.equal(editor.getText(), "cde");
    editor.handleInput("u"); assert.equal(editor.getText(), "bcde");
    editor.handleInput("d"); editor.handleInput("\x1b");
    editor.handleInput("v"); editor.handleInput("y"); editor.handleInput(".");
    assert.equal(editor.getText(), "cde");
  } finally { editor.dispose(); }
});

test("visual char and line selections paint effective inverse in the framed editor and Esc keeps the draft", () => {
  const { pi, handlers } = fakePi();
  gentleShell(pi, {});
  const { ctx, ui } = fakeContext();
  const editor = installedPrompt(ctx, ui, handlers);
  try {
    editor.setVimPolicy("on");
    editor.setText("ab\ncd");
    editor.handleInput("\x1b");
    editor.handleInput("v");
    editor.handleInput("2"); editor.handleInput("h");
    assert.deepEqual(reverseColumns(editor.render(30)[2]!), [1, 2], "selection includes both c and d");
    editor.handleInput("V");
    assert.deepEqual(reverseColumns(editor.render(30)[2]!), [1, 2]);
    editor.handleInput("k");
    assert.deepEqual(reverseColumns(editor.render(30)[1]!), [1, 2]);
    editor.handleInput("\x1b");
    assert.equal(editor.getText(), "ab\ncd");
    assert.match(editor.render(30).join("\n"), /NORMAL/);
  } finally { editor.dispose(); }
});

test("visual line delete, yank/paste, change and shifts use one undo step without leaking NORMAL text", () => {
  const { pi, handlers } = fakePi();
  gentleShell(pi, {});
  const { ctx, ui } = fakeContext();
  const editor = installedPrompt(ctx, ui, handlers);
  try {
    editor.setVimPolicy("on"); editor.setText("one\ntwo\nthree"); editor.handleInput("\x1b");
    editor.handleInput("V"); editor.handleInput("k"); editor.handleInput("y");
    assert.equal(editor.getText(), "one\ntwo\nthree");
    editor.handleInput("p"); assert.equal(editor.getText(), "one\ntwo\ntwo\nthree\nthree");
    editor.handleInput("u"); assert.equal(editor.getText(), "one\ntwo\nthree");
    editor.handleInput("V"); editor.handleInput("k"); editor.handleInput("d");
    assert.equal(editor.getText(), "three");
    editor.handleInput("u"); assert.equal(editor.getText(), "one\ntwo\nthree");
    editor.handleInput("V"); editor.handleInput(">");
    assert.equal(editor.getText(), "  one\ntwo\nthree");
    editor.handleInput("u"); assert.equal(editor.getText(), "one\ntwo\nthree");
    editor.handleInput("G"); editor.handleInput("v"); editor.handleInput("c");
    assert.match(editor.render(30).join("\n"), /INSERT/);
    editor.handleInput("Z"); assert.equal(editor.getText(), "one\ntwo\nZhree");
  } finally { editor.dispose(); }
});

test("visual anchor swap, grapheme delete and registered paste rejection keep selection safe", () => {
  const { pi, handlers } = fakePi(); gentleShell(pi, {});
  const { ctx, ui } = fakeContext(); const editor = installedPrompt(ctx, ui, handlers);
  try {
    editor.setVimPolicy("on"); editor.setText("a👩‍💻b"); editor.handleInput("\x1b");
    editor.handleInput("0"); editor.handleInput("v"); editor.handleInput("l");
    editor.handleInput("o"); assert.deepEqual(editor.getCursor(), { line: 0, col: 0 });
    editor.handleInput("d"); assert.equal(editor.getText(), "b");
    editor.handleInput("u"); assert.equal(editor.getText(), "a👩‍💻b");
    editor.setText(""); editor.handleInput("i");
    editor.handleInput(`\x1b[200~${"z".repeat(1001)}\x1b[201~`);
    const before = editor.getExpandedText();
    editor.handleInput("\x1b"); editor.handleInput("0"); editor.handleInput("v"); editor.handleInput("y");
    assert.equal(editor.getExpandedText(), before);
    assert.match(editor.render(30).join("\n"), /VISUAL/);
    editor.handleInput("\x1b"); assert.match(editor.render(30).join("\n"), /NORMAL/);
  } finally { editor.dispose(); }
});

test("visual text objects select exact range then operate, with failed match retaining selection and register", () => {
  const { pi, handlers } = fakePi(); gentleShell(pi, {});
  const { ctx, ui } = fakeContext(); const editor = installedPrompt(ctx, ui, handlers);
  try {
    editor.setVimPolicy("on"); editor.setText('one two (é 👩‍💻) "hi"'); editor.handleInput("\x1b");
    editor.handleInput("g"); editor.handleInput("g"); editor.handleInput("v");
    for (const key of ["i", "w", "y"]) editor.handleInput(key);
    assert.equal(editor.getText(), 'one two (é 👩‍💻) "hi"');
    editor.handleInput("f"); editor.handleInput("("); editor.handleInput("v");
    for (const key of ["i", "(", "d"]) editor.handleInput(key);
    assert.equal(editor.getText(), 'one two () "hi"');
    editor.handleInput("u");
    editor.handleInput("v"); editor.handleInput("i"); editor.handleInput('"');
    assert.match(editor.render(30).join("\n"), /VISUAL/);
    assert.equal(editor.getText(), 'one two (é 👩‍💻) "hi"');
    editor.handleInput("d"); assert.equal(editor.getText(), 'one two (é ) "hi"');
  } finally { editor.dispose(); }
});

test("visual word, WORD and quoted objects replace only the selected text and allow shortcut handoff", () => {
  const { pi, handlers } = fakePi(); gentleShell(pi, {});
  const { ctx, ui } = fakeContext(); const editor = installedPrompt(ctx, ui, handlers);
  try {
    editor.setVimPolicy("on"); editor.setText('alpha beta "é👩‍💻"'); editor.handleInput("\x1b");
    editor.handleInput("g"); editor.handleInput("g"); editor.handleInput("v");
    for (const key of ["i", "w", "y"]) editor.handleInput(key);
    editor.handleInput("v"); editor.handleInput("a"); editor.handleInput("w"); editor.handleInput("d");
    assert.equal(editor.getText(), 'beta "é👩‍💻"');
    editor.handleInput("u");
    editor.handleInput("f"); editor.handleInput('"'); editor.handleInput("v"); editor.handleInput("a"); editor.handleInput('"');
    editor.handleInput("c");
    assert.equal(editor.getText(), 'alpha beta ');
    assert.match(editor.render(30).join("\n"), /INSERT/);
    editor.handleInput("\x1b"); editor.handleInput("v");
    editor.onExtensionShortcut = (data) => {
      if (data !== "ctrl+k") return false;
      assert.match(editor.render(30).join("\n"), /INSERT/);
      return true;
    };
    editor.handleInput("i"); editor.handleInput("ctrl+k");
    assert.match(editor.render(30).join("\n"), /INSERT/);
  } finally { editor.dispose(); }
});

test("visual object selection refuses registered paste markers without moving or changing text", () => {
  const { pi, handlers } = fakePi(); gentleShell(pi, {});
  const { ctx, ui } = fakeContext(); const editor = installedPrompt(ctx, ui, handlers);
  try {
    editor.setVimPolicy("on"); editor.setText("(abc)"); editor.handleInput("\x1b");
    editor.handleInput("g"); editor.handleInput("g"); editor.handleInput("l"); editor.handleInput("i"); editor.handleInput(`\x1b[200~${"z".repeat(1001)}\x1b[201~`);
    const original = editor.getExpandedText();
    editor.handleInput("\x1b"); editor.handleInput("v");
    const cursor = editor.getCursor();
    editor.handleInput("i"); editor.handleInput("(");
    assert.equal(editor.getExpandedText(), original);
    assert.deepEqual(editor.getCursor(), cursor);
    assert.match(editor.render(30).join("\n"), /VISUAL/);
  } finally { editor.dispose(); }
});

test("visual entry at EOF selects the last grapheme and empty document cannot clobber the register", () => {
  const { pi, handlers } = fakePi(); gentleShell(pi, {});
  const { ctx, ui } = fakeContext(); const editor = installedPrompt(ctx, ui, handlers);
  try {
    editor.setVimPolicy("on"); editor.setText("abc"); editor.handleInput("\x1b");
    editor.handleInput("v");
    assert.deepEqual(editor.getCursor(), { line: 0, col: 2 });
    editor.handleInput("d"); assert.equal(editor.getText(), "ab");
    editor.handleInput("u"); assert.equal(editor.getText(), "abc");
    editor.setText(""); editor.handleInput("v"); editor.handleInput("d");
    assert.equal(editor.getText(), "");
    editor.handleInput("p"); assert.equal(editor.getText(), "c");
  } finally { editor.dispose(); }
});

test("visual entry and yank clear a pending delete before a normal motion", () => {
  const { pi, handlers } = fakePi(); gentleShell(pi, {});
  const { ctx, ui } = fakeContext(); const editor = installedPrompt(ctx, ui, handlers);
  try {
    editor.setVimPolicy("on"); editor.setText("abc def"); editor.handleInput("\x1b");
    editor.handleInput("h");
    assert.deepEqual(editor.getCursor(), { line: 0, col: 6 });
    for (const key of ["d", "v", "y", "0"]) editor.handleInput(key);
    assert.equal(editor.getText(), "abc def");
    assert.deepEqual(editor.getCursor(), { line: 0, col: 0 });
    editor.handleInput("P");
    assert.equal(editor.getText(), "fabc def", "visual yank remains available after clearing the pending operator");
  } finally { editor.dispose(); }
});

test("empty visual-line delete leaves the previous register available", () => {
  const { pi, handlers } = fakePi(); gentleShell(pi, {});
  const { ctx, ui } = fakeContext(); const editor = installedPrompt(ctx, ui, handlers);
  try {
    editor.setVimPolicy("on"); editor.setText("saved"); editor.handleInput("\x1b");
    editor.handleInput("v"); editor.handleInput("y");
    editor.setText("");
    editor.handleInput("V"); editor.handleInput("d");
    assert.equal(editor.getText(), "");
    editor.handleInput("p");
    assert.equal(editor.getText(), "d", "the no-op delete must not replace the saved character with a newline");
  } finally { editor.dispose(); }
});

test("visual p replaces a Unicode selection atomically and yanks overwritten text", () => {
  const { pi, handlers } = fakePi(); gentleShell(pi, {});
  const { ctx, ui } = fakeContext(); const editor = installedPrompt(ctx, ui, handlers);
  try {
    editor.setVimPolicy("on"); editor.setText("👩‍💻é z"); editor.handleInput("\x1b");
    editor.handleInput("0"); editor.handleInput("v"); editor.handleInput("y");
    editor.handleInput("l"); editor.handleInput("v"); editor.handleInput("p");
    assert.equal(editor.getText(), "👩‍💻👩‍💻 z");
    assert.deepEqual(editor.getCursor(), { line: 0, col: 5 });
    assert.match(editor.render(30).join("\n"), /NORMAL/);
    editor.handleInput("u"); assert.equal(editor.getText(), "👩‍💻é z");
    editor.handleInput("P"); assert.equal(editor.getText(), "👩‍💻éé z", "overwritten selection becomes the register");
  } finally { editor.dispose(); }
});

test("visual line p swaps whole lines, one undo restores the selection, and paste marker rejection retains mode", () => {
  const { pi, handlers } = fakePi(); gentleShell(pi, {});
  const { ctx, ui } = fakeContext(); const editor = installedPrompt(ctx, ui, handlers);
  try {
    editor.setVimPolicy("on"); editor.setText("alpha\nbeta\ngamma"); editor.handleInput("\x1b");
    editor.handleInput("V"); editor.handleInput("y");
    editor.handleInput("k"); editor.handleInput("V"); editor.handleInput("p");
    assert.equal(editor.getText(), "alpha\ngamma\ngamma");
    assert.deepEqual(editor.getCursor(), { line: 1, col: 0 });
    editor.handleInput("u"); assert.equal(editor.getText(), "alpha\nbeta\ngamma");
    editor.setText(""); editor.handleInput("i");
    editor.handleInput(`\x1b[200~${"z".repeat(1001)}\x1b[201~`);
    const original = editor.getExpandedText();
    editor.handleInput("\x1b"); editor.handleInput("0"); editor.handleInput("v"); editor.handleInput("p");
    assert.equal(editor.getExpandedText(), original);
    assert.match(editor.render(30).join("\n"), /VISUAL/);
  } finally { editor.dispose(); }
});

test("full-line characterwise VISUAL c/p on ordinary text retain frame and autocomplete", () => {
  for (const command of ["c", "p"] as const) {
    const { pi, handlers } = fakePi(); gentleShell(pi, {});
    const { ctx, ui } = fakeContext(); const editor = installedPrompt(ctx, ui, handlers);
    try {
      editor.setVimPolicy("on"); editor.setText("asdf asdf asd f"); editor.handleInput("\x1b");
      editor.handleInput("0"); editor.handleInput("v"); editor.handleInput("$");
      const before = editor.render(30);
      assert.match(before.join("\n"), /VISUAL(?! LINE)/);
      assert.deepEqual(reverseColumns(before[1]!).filter((col) => col >= 1 && col <= 15).length, 15);
      assert.ok(before.every((row) => visibleWidth(row) === 30));
      const internal = editor as unknown as { autocompleteState: string; autocompleteList: { render(width: number): string[] } };
      if (command === "p") {
        editor.handleInput("y"); editor.handleInput("0"); editor.handleInput("v"); editor.handleInput("$");
      }
      internal.autocompleteState = "force";
      internal.autocompleteList = { render: () => ["completion"] };
      editor.handleInput(command);
      assert.equal(ui.notices.length, 0);
      assert.equal(editor.getText(), command === "c" ? "" : "asdf asdf asd f");
      assert.match(editor.render(30).join("\n"), command === "c" ? /INSERT/ : /NORMAL/);
      assert.equal(editor.isShowingAutocomplete(), false);
      assert.ok(editor.render(30).every((row) => visibleWidth(row) === 30));
    } finally { editor.dispose(); }
  }
});

test("typed INSERT draft can enter VISUAL c after Escape across repeated mode cycles", () => {
  const { pi, handlers } = fakePi(); gentleShell(pi, {});
  const { ctx, ui } = fakeContext(); const editor = installedPrompt(ctx, ui, handlers);
  try {
    editor.setVimPolicy("on");
    // Pi installs a global shortcut probe even when no extension owns the key.
    editor.onExtensionShortcut = () => false;
    for (const key of "asdf asdf") editor.handleInput(key);
    editor.handleInput("\x1b");
    assert.match(editor.render(30).join("\n"), /NORMAL/);
    editor.handleInput("0"); editor.handleInput("v"); editor.handleInput("l"); editor.handleInput("c");
    assert.deepEqual(ui.notices, []);
    assert.equal(editor.getText(), "df asdf");
    assert.match(editor.render(30).join("\n"), /INSERT/);
    editor.handleInput("X"); editor.handleInput("\x1b");
    assert.match(editor.render(30).join("\n"), /NORMAL/);
    editor.handleInput("p");
    assert.equal(editor.getText(), "Xdasf asdf");
    editor.handleInput("u");
    assert.equal(editor.getText(), "Xdf asdf");
    editor.handleInput("u");
    assert.equal(editor.getText(), "asdf asdf");
    editor.handleInput("i"); editor.handleInput("!"); editor.handleInput("\x1b");
    editor.handleInput("0"); editor.handleInput("v"); editor.handleInput("l"); editor.handleInput("c");
    assert.deepEqual(ui.notices, []);
    assert.equal(editor.getText(), "sdf asdf");
    assert.match(editor.render(30).join("\n"), /INSERT/);
  } finally { editor.dispose(); }
});

test("VISUAL c/p report unsafe registered paste selections without changing draft or register", () => {
  const { pi, handlers } = fakePi(); gentleShell(pi, {});
  const { ctx, ui } = fakeContext(); const editor = installedPrompt(ctx, ui, handlers);
  try {
    editor.setVimPolicy("on"); editor.setText("saved"); editor.handleInput("\x1b");
    editor.handleInput("0"); editor.handleInput("v"); editor.handleInput("y");
    editor.setText(""); editor.handleInput("i");
    editor.handleInput(`\x1b[200~${"z".repeat(1001)}\x1b[201~`);
    const draft = editor.getExpandedText();
    editor.handleInput("\x1b"); editor.handleInput("0"); editor.handleInput("v");
    for (const command of ["c", "p"]) {
      const count = ui.notices.length;
      editor.handleInput(command);
      assert.equal(editor.getExpandedText(), draft);
      assert.match(editor.render(30).join("\n"), /VISUAL/);
      assert.equal(ui.notices.length, count + 1);
      assert.match(ui.notices.at(-1)!, /selection.*paste marker.*\[readRange:paste-marker\]/i);
      assert.ok(!ui.notices.at(-1)!.includes("z".repeat(20)));
    }
    editor.handleInput("\x1b"); editor.setText("xx"); editor.handleInput("0"); editor.handleInput("v"); editor.handleInput("p");
    assert.equal(editor.getText(), "sx", "unsafe c/p must not overwrite the Vim register");
  } finally { editor.dispose(); }
});

test("VISUAL replace failure reports a bounded stage without leaking raw host errors", () => {
  const { pi, handlers } = fakePi(); gentleShell(pi, {});
  const { ctx, ui } = fakeContext(); const editor = installedPrompt(ctx, ui, handlers);
  try {
    editor.setVimPolicy("on"); editor.setText("asdf asdf asd f"); editor.handleInput("\x1b");
    editor.handleInput("0"); editor.handleInput("v"); editor.handleInput("$");
    const internal = editor as unknown as { pushUndoSnapshot(): void };
    const originalSnapshot = internal.pushUndoSnapshot;
    internal.pushUndoSnapshot = () => { throw new Error("private /secret/draft asdf asdf asd f"); };
    editor.handleInput("c");
    assert.equal(editor.getText(), "asdf asdf asd f");
    assert.match(editor.render(30).join("\n"), /VISUAL/);
    assert.equal(ui.notices.at(-1), "Vim selection cannot be edited safely; try a different selection. [replace:unexpected]");
    assert.ok(!ui.notices.at(-1)!.includes("/secret/"));
    internal.pushUndoSnapshot = originalSnapshot;
    editor.handleInput("c");
    assert.equal(ui.notices.length, 1, "failed replacement must close its insert session before retry");
    assert.equal(editor.getText(), "");
    assert.match(editor.render(30).join("\n"), /INSERT/);
  } finally { editor.dispose(); }
});

test("visual case, replace, join and shift operators act on selected text without escaping ownership", () => {
  const { pi, handlers } = fakePi(); gentleShell(pi, {});
  const { ctx, ui } = fakeContext(); const editor = installedPrompt(ctx, ui, handlers);
  try {
    editor.setVimPolicy("on"); editor.setText("aB\ncD"); editor.handleInput("\x1b");
    editor.handleInput("g"); editor.handleInput("g"); editor.handleInput("v"); editor.handleInput("l"); editor.handleInput("U");
    assert.equal(editor.getText(), "AB\ncD");
    editor.handleInput("u"); assert.equal(editor.getText(), "aB\ncD");
    editor.onExtensionShortcut = () => false;
    editor.handleInput("g"); editor.handleInput("g"); editor.handleInput("v"); editor.handleInput("r"); editor.handleInput("👩‍💻");
    assert.equal(editor.getText(), "👩‍💻B\ncD");
    editor.handleInput("u"); assert.equal(editor.getText(), "aB\ncD");
    editor.handleInput("G"); editor.handleInput("V"); editor.handleInput("k"); editor.handleInput("J");
    assert.equal(editor.getText(), "aB cD");
    editor.handleInput("u"); assert.equal(editor.getText(), "aB\ncD");
    editor.handleInput("G"); editor.handleInput("V"); editor.handleInput("k"); editor.handleInput("<");
    assert.equal(editor.getText(), "aB\ncD");
    editor.handleInput("G"); editor.handleInput("v"); editor.handleInput("l"); editor.handleInput("u");
    assert.equal(editor.getText(), "aB\ncd");
    editor.handleInput("u"); assert.equal(editor.getText(), "aB\ncD");
    editor.handleInput("G"); editor.handleInput("V"); editor.handleInput("x"); assert.equal(editor.getText(), "aB");
  } finally { editor.dispose(); }
});

test("GentlePromptEditor visual selection uses adapter inside the fixed-width frame", () => {
	const { pi, handlers } = fakePi();
	gentleShell(pi, {});
	const { ctx, ui } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers);
	editor.setVimPolicy("on");
	editor.setText("abcd");
	editor.handleInput("\x1b");
	editor.handleInput("h");
	editor.handleInput("h");
	editor.handleInput("v");
	editor.handleInput("l");
	const lines = editor.render(30);
	assert.deepEqual(reverseColumns(lines[1]!), [3, 4], "c is selected; d alone is Pi's software cursor");
	assert.ok(lines.every((line) => [...stripAnsi(line)].length === 30), "frame retains requested width");
	editor.dispose();
});

test("GentlePromptEditor preserves autocomplete below the bottom border during visual selection", () => {
 const { pi, handlers } = fakePi();
 gentleShell(pi, {});
 const { ctx, ui } = fakeContext();
 const editor = installedPrompt(ctx, ui, handlers);
 editor.setVimPolicy("on");
 editor.setText("abcd");
 editor.handleInput("\x1b");
 editor.handleInput("h");
 editor.handleInput("h");
 editor.handleInput("v");
 editor.handleInput("l");
 const internal = editor as unknown as { autocompleteState: string; autocompleteList: { render(width: number): string[] } };
 internal.autocompleteState = "force";
 internal.autocompleteList = { render: () => ["completion one", "completion two"] };
 try {
  const rows = editor.render(30).map(stripAnsi);
  assert.ok(rows.some((row) => row.includes("completion one")));
  assert.ok(rows.some((row) => row.includes("completion two")));
  assert.match(rows[rows.length - 3]!, /^╰.*╯$/);
  assert.ok(rows.every((row) => [...row].length === 30));
  assert.ok(editor.render(30).some((row) => /\x1b\[7mc/.test(row)));
 } finally { editor.dispose(); }
});

for (const kind of ["char", "line"] as const) {
	for (const autocomplete of [false, true]) {
		test(`VISUAL ${kind} c edits the selection with autocomplete ${autocomplete ? "visible" : "hidden"}`, () => {
			const { pi, handlers } = fakePi(); gentleShell(pi, {});
			const { ctx, ui } = fakeContext(); const editor = installedPrompt(ctx, ui, handlers);
			try {
				editor.setVimPolicy("on"); editor.setText(kind === "char" ? "abcd" : "one\ntwo\nthree");
				editor.handleInput("\x1b");
				if (kind === "char") { editor.handleInput("h"); editor.handleInput("h"); editor.handleInput("v"); editor.handleInput("l"); }
				else { editor.handleInput("g"); editor.handleInput("g"); editor.handleInput("V"); editor.handleInput("j"); }
				const internal = editor as unknown as { autocompleteState: string; autocompleteList: { render(width: number): string[] } };
				if (autocomplete) { internal.autocompleteState = "force"; internal.autocompleteList = { render: () => ["completion"] }; }
				editor.handleInput("c");
				assert.equal(editor.getText(), kind === "char" ? "ab" : "\nthree", "c must not be inserted or discard the unselected draft");
				assert.match(editor.render(30).join("\n"), /INSERT/);
				assert.equal(editor.isShowingAutocomplete(), false);
			} finally { editor.dispose(); }
		});
		test(`VISUAL ${kind} p replaces from register with autocomplete ${autocomplete ? "visible" : "hidden"}`, () => {
			const { pi, handlers } = fakePi(); gentleShell(pi, {});
			const { ctx, ui } = fakeContext(); const editor = installedPrompt(ctx, ui, handlers);
			try {
				editor.setVimPolicy("on"); editor.setText(kind === "char" ? "abc def" : "one\ntwo\nthree");
				editor.handleInput("\x1b"); editor.handleInput("g"); editor.handleInput("g");
				if (kind === "char") {
					editor.handleInput("v"); editor.handleInput("l"); editor.handleInput("y");
					editor.handleInput("w"); editor.handleInput("v"); editor.handleInput("l");
				} else {
					editor.handleInput("V"); editor.handleInput("y");
					editor.handleInput("j"); editor.handleInput("V");
				}
				const internal = editor as unknown as { autocompleteState: string; autocompleteList: { render(width: number): string[] } };
				if (autocomplete) { internal.autocompleteState = "force"; internal.autocompleteList = { render: () => ["completion"] }; }
				editor.handleInput("p");
				assert.equal(editor.getText(), kind === "char" ? "abc abf" : "one\none\nthree", "p must not insert its key or discard surrounding draft");
				assert.match(editor.render(30).join("\n"), /NORMAL/);
				assert.equal(editor.isShowingAutocomplete(), false);
			} finally { editor.dispose(); }
		});
	}
}

test("VISUAL owns h/l and counts despite visible autocomplete; no bytes enter the draft", () => {
	for (const kind of ["v", "V"] as const) {
		const { pi, handlers } = fakePi(); gentleShell(pi, {});
		const { ctx, ui } = fakeContext(); const editor = installedPrompt(ctx, ui, handlers);
		try {
			editor.setVimPolicy("on"); editor.setText(kind === "v" ? "abcdef" : "one\ntwo\nthree\nfour");
			editor.handleInput("\x1b"); editor.handleInput("g"); editor.handleInput("g");
			editor.handleInput(kind);
			const internal = editor as unknown as { autocompleteState: string; autocompleteList: { render(width: number): string[] } };
			internal.autocompleteState = "force";
			internal.autocompleteList = { render: () => ["completion"] };
			const draft = editor.getText();
			editor.handleInput("2"); editor.handleInput(kind === "v" ? "l" : "j");
			assert.equal(editor.getText(), draft);
			assert.deepEqual(editor.getCursor(), kind === "v" ? { line: 0, col: 2 } : { line: 2, col: 0 });
			assert.match(editor.render(30).join("\n"), /VISUAL/);
			assert.equal(editor.isShowingAutocomplete(), false);
			editor.handleInput(kind === "v" ? "h" : "k");
			assert.deepEqual(editor.getCursor(), kind === "v" ? { line: 0, col: 1 } : { line: 1, col: 0 });
			assert.equal(editor.getText(), draft);
		} finally { editor.dispose(); }
	}
});

test("VISUAL Escape dismisses visible autocomplete and selection without clearing the draft", () => {
	const { pi, handlers } = fakePi(); gentleShell(pi, {});
	const { ctx, ui } = fakeContext(); const editor = installedPrompt(ctx, ui, handlers);
	try {
		editor.setVimPolicy("on"); editor.setText("abcd"); editor.handleInput("\x1b"); editor.handleInput("h"); editor.handleInput("v");
		const internal = editor as unknown as { autocompleteState: string; autocompleteList: { render(width: number): string[] } };
		internal.autocompleteState = "force";
		internal.autocompleteList = { render: () => ["completion"] };
		editor.handleInput("\x1b");
		assert.equal(editor.getText(), "abcd");
		assert.match(editor.render(30).join("\n"), /NORMAL/);
		assert.equal(editor.isShowingAutocomplete(), false);
	} finally { editor.dispose(); }
});

test("GentlePromptEditor keeps visual selection when autocomplete offers printable input", () => {
	const { pi, handlers } = fakePi();
	gentleShell(pi, {});
	const { ctx, ui } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers);
	try {
		editor.setVimPolicy("on");
		editor.setText("abcd");
		editor.handleInput("\x1b");
		editor.handleInput("h");
		editor.handleInput("h");
		editor.handleInput("v");
		editor.handleInput("l");
		const internal = editor as unknown as { autocompleteState: string; autocompleteList: { render(width: number): string[] } };
		internal.autocompleteState = "force";
		internal.autocompleteList = { render: () => ["completion"] };
		assert.deepEqual(reverseColumns(editor.render(30)[1]!), [3, 4]);
		editor.handleInput("z");
		assert.equal(editor.getText(), "abcd");
		assert.match(editor.render(30).join("\n"), /VISUAL/);
		assert.equal(editor.isShowingAutocomplete(), false);
		assert.deepEqual(reverseColumns(editor.render(30)[1]!), [3, 4], "the selected range remains anchored");
	} finally { editor.dispose(); }
});

// gentle-shell#1565: in ordinary editing the Gentle Agents alt+a shortcut
// must win over prompt select-all, for empty and non-empty drafts alike.
test("GentlePromptEditor gives extension shortcuts precedence over selection chords", () => {
	const { pi, handlers } = fakePi(); gentleShell(pi, {});
	const { ctx, ui } = fakeContext(); const editor = installedPrompt(ctx, ui, handlers);
	try {
		const seen: string[] = [];
		editor.onExtensionShortcut = (data) => { seen.push(data); return matchesKey(data, "alt+a"); };
		for (const altA of ["\x1ba", "\x1b[97;3u", "\x1b[97;3:1u"]) {
			seen.length = 0;
			editor.setText("");
			editor.handleInput(altA);
			assert.deepEqual(seen, [altA], "empty draft dispatches the shortcut");
			seen.length = 0;
			editor.setText("abc\ndef");
			editor.handleInput(altA);
			assert.deepEqual(seen, [altA], "non-empty draft dispatches the shortcut");
			assert.doesNotMatch(editor.render(40).join("\n"), /\x1b\[7mabc/);
			editor.handleInput("\x7f");
			assert.equal(editor.getText(), "abc\nde", "the draft was not selected");
		}
		// alt+e is the dedicated select-all chord while alt+a belongs to Agents.
		editor.setText("abc\ndef");
		editor.handleInput("\x1be");
		assert.match(editor.render(40).join("\n"), /\x1b\[7mabc/);
		editor.handleInput("\x7f");
		assert.equal(editor.getText(), "");
	} finally { editor.dispose(); }
});

test("GentlePromptEditor keeps alt+a select-all when no extension claims it", () => {
	const { pi, handlers } = fakePi(); gentleShell(pi, {});
	const { ctx, ui } = fakeContext(); const editor = installedPrompt(ctx, ui, handlers);
	try {
		editor.onExtensionShortcut = () => false;
		editor.setText("abc\ndef");
		editor.handleInput("\x1ba");
		assert.match(editor.render(40).join("\n"), /\x1b\[7mabc/);
		editor.handleInput("\x7f");
		assert.equal(editor.getText(), "");
	} finally { editor.dispose(); }
});

test("VISUAL autocomplete leaves app shortcut ownership ahead of c and p", () => {
	const { pi, handlers } = fakePi(); gentleShell(pi, {});
	const { ctx, ui } = fakeContext(); const editor = installedPrompt(ctx, ui, handlers);
	try {
		editor.setVimPolicy("on"); editor.setText("abcd"); editor.handleInput("\x1b");
		editor.handleInput("h"); editor.handleInput("v");
		const internal = editor as unknown as { autocompleteState: string; autocompleteList: { render(width: number): string[] } };
		internal.autocompleteState = "force"; internal.autocompleteList = { render: () => ["completion"] };
		let called = 0;
		editor.onExtensionShortcut = (data) => {
			if (data !== "c") return false;
			called++;
			assert.match(editor.render(30).join("\n"), /INSERT/);
			return true;
		};
		editor.handleInput("c");
		assert.equal(called, 1);
		assert.equal(editor.getText(), "abcd");
		assert.match(editor.render(30).join("\n"), /INSERT/);
	} finally { editor.dispose(); }
});

test("GentlePromptEditor enters INSERT before an app shortcut writes from NORMAL", () => {
	const { pi, handlers } = fakePi();
	gentleShell(pi, {});
	const { ctx, ui } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers);
	try {
		editor.setVimPolicy("on");
		editor.setText("abcd");
		editor.handleInput("\x1b");
		editor.handleInput("h");
		editor.handleInput("h");
		editor.handleInput("v");
		editor.handleInput("l");
		editor.onExtensionShortcut = (data) => {
			if (data !== "ctrl+k") return false;
			assert.match(editor.render(30).join("\n"), /INSERT/, "the shortcut must not write in NORMAL");
			editor.insertTextAtCursor("X");
			return true;
		};
		editor.handleInput("ctrl+k");
		assert.equal(editor.getText(), "abcXd");
		assert.deepEqual(reverseColumns(editor.render(30)[1]!), [5], "the old visual range must be gone");
	} finally { editor.dispose(); }
});

test("throwing shortcut probes restore NORMAL or VISUAL and permit a subsequent insert session", () => {
	for (const visual of [false, true]) {
		const { pi, handlers } = fakePi(); gentleShell(pi, {});
		const { ctx, ui } = fakeContext(); const editor = installedPrompt(ctx, ui, handlers);
		try {
			editor.setVimPolicy("on"); editor.setText("abcd"); editor.handleInput("\x1b");
			editor.handleInput("h"); editor.handleInput("h");
			if (visual) { editor.handleInput("v"); editor.handleInput("l"); }
			const failure = new Error("shortcut failed");
			editor.onExtensionShortcut = () => { throw failure; };
			assert.throws(() => editor.handleInput("ctrl+k"), (error) => error === failure);
			assert.equal(editor.getText(), "abcd");
			assert.match(editor.render(30).join("\n"), visual ? /VISUAL/ : /NORMAL/);
			if (visual) assert.deepEqual(reverseColumns(editor.render(30)[1]!), [3, 4]);
			editor.onExtensionShortcut = () => false;
			editor.handleInput("ctrl+k");
			assert.match(editor.render(30).join("\n"), visual ? /VISUAL/ : /NORMAL/);
			if (visual) assert.deepEqual(reverseColumns(editor.render(30)[1]!), [3, 4]);
			if (visual) editor.handleInput("\x1b");
			editor.handleInput("i"); editor.handleInput("X"); editor.handleInput("\x1b");
			assert.match(editor.getText(), /X/);
		} finally { editor.dispose(); }
	}
});

test("throwing shortcuts that change a draft retain INSERT ownership from NORMAL or VISUAL", () => {
	for (const visual of [false, true]) {
		const { pi, handlers } = fakePi(); gentleShell(pi, {});
		const { ctx, ui } = fakeContext(); const editor = installedPrompt(ctx, ui, handlers);
		try {
			editor.setVimPolicy("on"); editor.setText("abcd"); editor.handleInput("\x1b");
			editor.handleInput("h"); editor.handleInput("h");
			if (visual) { editor.handleInput("v"); editor.handleInput("l"); }
			const failure = new Error("shortcut failed after writing");
			editor.onExtensionShortcut = () => { editor.insertTextAtCursor("X"); throw failure; };
			assert.throws(() => editor.handleInput("ctrl+k"), (error) => error === failure);
			assert.equal(editor.getText(), visual ? "abcXd" : "abXcd");
			assert.match(editor.render(30).join("\n"), /INSERT/);
			assert.equal(reverseColumns(editor.render(30)[1]!).length, 1, "old visual range must be gone");
			editor.onExtensionShortcut = () => false;
			editor.handleInput("Y");
			assert.match(editor.getText(), /Y/);
		} finally { editor.dispose(); }
	}
});

test("unhandled shortcut and blocked printable input leave NORMAL selection unchanged", () => {
	const { pi, handlers } = fakePi();
	gentleShell(pi, {});
	const { ctx, ui } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers);
	try {
		editor.setVimPolicy("on");
		editor.setText("abcd");
		editor.handleInput("\x1b");
		editor.handleInput("h");
		editor.handleInput("h");
		editor.handleInput("v");
		editor.handleInput("l");
		editor.onExtensionShortcut = () => false;
		editor.handleInput("z");
		editor.handleInput("ctrl+k");
		assert.equal(editor.getText(), "abcd");
		assert.match(editor.render(30).join("\n"), /VISUAL/);
		assert.deepEqual(reverseColumns(editor.render(30)[1]!), [3, 4]);
	} finally { editor.dispose(); }
});

function reverseColumns(row: string): number[] {
	let inverse = false;
	let column = 0;
	const selected: number[] = [];
	const host = TuiMainScreen.prototype as unknown as { resolveFakeCursors(rows: string[]): string[] };
	row = host.resolveFakeCursors.call({ showHardwareCursor: false }, [row])[0]!;
	const tokens = row.match(/\x1b\[[0-9;]*m|\x1b_pi:c\x07|[^\x1b]/g) ?? [];
	assert.equal(tokens.join(""), row);
	for (const token of tokens) {
		if (token === CURSOR_MARKER) continue;
		if (token.startsWith("\x1b[")) {
			for (const code of token.slice(2, -1).split(";").map(Number)) {
				if (code === 0 || code === 27) inverse = false;
				if (code === 7) inverse = true;
			}
		} else {
			if (inverse) selected.push(column);
			column++;
		}
	}
	return selected;
}

test("focused framed selection preserves hardware cursor position and software cursor cell", () => {
	const { pi, handlers } = fakePi();
	gentleShell(pi, {});
	const { ctx, ui } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers);
	try {
		editor.setVimPolicy("on");
		editor.setText("abcd");
		editor.focused = true;
		editor.handleInput("\x1b");
		editor.handleInput("h");
		editor.handleInput("h");
		editor.handleInput("v");
		editor.handleInput("l");
		const original = editor.render(30);
		const row = original[1]!;
		assert.ok(row.includes(CURSOR_MARKER));
		assert.equal(visibleWidth(row.split(CURSOR_MARKER)[0]!), 4,
			"frame border adds one column to the native cursor over d");
		assert.deepEqual(reverseColumns(row), [3, 4], "c is selected; d is Pi's software cursor");
		assert.ok(original.every((line) => visibleWidth(line) === 30));
	} finally { editor.dispose(); }
});

test("autocomplete below a focused visual selection retains both cursor and framed row geometry", () => {
	const { pi, handlers } = fakePi();
	gentleShell(pi, {});
	const { ctx, ui } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers);
	try {
		editor.setVimPolicy("on");
		editor.setText("abcd");
		editor.handleInput("\x1b");
		editor.handleInput("h");
		editor.handleInput("h");
		editor.handleInput("v");
		editor.handleInput("l");
		editor.focused = true;
		const internal = editor as unknown as { autocompleteState: string; autocompleteList: { render(width: number): string[] } };
		internal.autocompleteState = "force";
		internal.autocompleteList = { render: () => ["completion one", "completion two"] };
		const rows = editor.render(30);
		assert.deepEqual(reverseColumns(rows[1]!), [3, 4]);
		assert.equal(visibleWidth(rows[1]!.split(CURSOR_MARKER)[0]!), 4);
		assert.match(stripAnsi(rows[2]!), /^╰.*╯$/);
		assert.deepEqual(rows.slice(3).map((row) => stripAnsi(row).slice(1, 15)), ["completion one", "completion two"]);
		assert.ok(rows.every((row) => visibleWidth(row) === 30));
	} finally { editor.dispose(); }
});

test("focused framed empty logical line keeps hardware cursor at column zero inside the border", () => {
	const { pi, handlers } = fakePi();
	gentleShell(pi, {});
	const { ctx, ui } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers);
	try {
		editor.setVimPolicy("on");
		editor.setText("a\n\nb");
		editor.focused = true;
		const adapter = createVimEditorAdapter(editor, INSTALLED_PI);
		adapter.move({ line: 0, col: 0 });
		editor.handleInput("\x1b");
		editor.handleInput("v");
		adapter.move({ line: 1, col: 0 });
		const rows = editor.render(30);
		assert.deepEqual(reverseColumns(rows[1]!), [1]);
		assert.equal(visibleWidth(rows[2]!.split(CURSOR_MARKER)[0]!), 1);
		assert.deepEqual(reverseColumns(rows[2]!), [1], "only native empty-line cursor is inverted");
		assert.ok(rows.every((row) => visibleWidth(row) === 30));
	} finally { editor.dispose(); }
});

test("framed scrolled paste marker paints exactly its split visible cells", () => {
	const { pi, handlers } = fakePi();
	gentleShell(pi, {});
	const { ctx, ui } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers);
	try {
		editor.setVimPolicy("on");
		editor.setText("a".repeat(100));
		editor.handleInput(`\x1b[200~${"z".repeat(1001)}\x1b[201~`);
		const pasteEnd = editor.getText().length;
		editor.insertTextAtCursor("TAIL");
		const adapter = createVimEditorAdapter(editor, INSTALLED_PI);
		adapter.move({ line: 0, col: 100 });
		editor.handleInput("\x1b");
		editor.handleInput("v");
		adapter.move({ line: 0, col: pasteEnd });
		editor.focused = true;
		const rows = editor.render(10);
		const internal = editor as unknown as { scrollOffset: number; layoutText(width: number): Array<{ text: string; hasCursor: boolean; cursorPos?: number }> };
		const layout = internal.layoutText(7);
		let offset = layout.slice(0, internal.scrollOffset).reduce((n, chunk) => n + chunk.text.length, 0);
		assert.ok(internal.scrollOffset > 0);
		const selected = rows.slice(1, -1).map((row, index) => {
			const chunk = layout[internal.scrollOffset + index]!;
			const expected = [...chunk.text].flatMap((_, col) => offset + col >= 100 && offset + col < pasteEnd ? [col + 1] : []);
			if (chunk.hasCursor && chunk.cursorPos !== undefined) expected.push(chunk.cursorPos + 1);
			offset += chunk.text.length;
			assert.deepEqual(reverseColumns(row), expected);
			assert.equal(visibleWidth(row), 10);
			return row;
		});
		assert.ok(selected.some((row) => row.includes("[")));
		assert.ok(selected.some((row) => row.includes("]")));
		assert.ok(rows.every((row) => visibleWidth(row) === 10));
		assert.equal(editor.getExpandedText(), "a".repeat(100) + "z".repeat(1001) + "TAIL");
	} finally { editor.dispose(); }
});

test("owned frame fails closed when the installed TUI version does not match the adapter", () => {
	const notices: string[] = [];
	const editor = new GentlePromptEditor(fakeTui as never, editorTheme as never, fakeKeybindings as never, {
		fg: (_color, text) => text, bold: (text) => text, requestRender() {},
		pending: () => false, now: () => 0, doubleEscCancelEnabled: () => false,
		dispatchQueuedText() {}, tuiVersion: () => "0.85.1", notifyCompatibility: (message: string) => notices.push(message),
	});
	try {
		editor.setVimPolicy("on");
		editor.setText("abcd");
		editor.focused = true;
		editor.handleInput("\x1b");
		editor.handleInput("h");
		editor.handleInput("h");
		editor.handleInput("v");
		editor.handleInput("l");
		assert.equal(notices.length, 1);
		assert.match(notices[0]!, /vim.*unsupported.*ordinary editing/i);
		editor.handleInput("z");
		assert.equal(notices.length, 1);
		const frame = editor.render(30);
		assert.deepEqual(reverseColumns(frame[1]!), [10], "only Pi's own software cursor remains inverse");
		assert.equal(visibleWidth(frame[1]!.split(CURSOR_MARKER)[0]!), 10);
		assert.ok(frame.every((row) => visibleWidth(row) === 30));
		assert.equal(editor.getText(), "abcdhhvlz", "unsupported Vim never enters inert NORMAL: ordinary input still works");
	} finally { editor.dispose(); }
});

test("duplicate registered paste marker disables Vim visibly and keeps ordinary editing", () => {
	const notices: string[] = [];
	const editor = new GentlePromptEditor(fakeTui as never, editorTheme as never, fakeKeybindings as never, {
		fg: (_color, text) => text, bold: (text) => text, requestRender() {},
		pending: () => false, now: () => 0, doubleEscCancelEnabled: () => false,
		dispatchQueuedText() {}, notifyCompatibility: (message: string) => notices.push(message),
	});
	try {
		editor.handleInput(`\x1b[200~${"z".repeat(1001)}\x1b[201~`);
		const markerText = editor.getText();
		editor.insertTextAtCursor(` ${markerText}`);
		const before = editor.getExpandedText();
		editor.setVimPolicy("on");
		assert.equal(notices.length, 1);
		assert.match(notices[0]!, /unsupported.*ordinary editing/i);
		editor.handleInput("x");
		assert.equal(editor.getExpandedText(), before + "x");
	} finally { editor.dispose(); }
});

test("a duplicate marker introduced after Vim enable exits NORMAL with a visible warning", () => {
	const notices: string[] = [];
	const editor = new GentlePromptEditor(fakeTui as never, editorTheme as never, fakeKeybindings as never, {
		fg: (_color, text) => text, bold: (text) => text, requestRender() {},
		pending: () => false, now: () => 0, doubleEscCancelEnabled: () => false,
		dispatchQueuedText() {}, notifyCompatibility: (message: string) => notices.push(message),
	});
	try {
		editor.handleInput(`\x1b[200~${"z".repeat(1001)}\x1b[201~`);
		editor.setVimPolicy("on");
		const markerText = editor.getText();
		editor.insertTextAtCursor(` ${markerText}`);
		editor.handleInput("\x1b");
		assert.equal(notices.length, 1);
		const before = editor.getExpandedText();
		editor.handleInput("x");
		assert.equal(editor.getExpandedText(), before + "x");
	} finally { editor.dispose(); }
});

test("GentlePromptEditor autocomplete respects narrow frame widths", () => {
 const { pi, handlers } = fakePi();
 gentleShell(pi, {});
 const { ctx, ui } = fakeContext();
 const editor = installedPrompt(ctx, ui, handlers);
 const internal = editor as unknown as { autocompleteState: string; autocompleteList: { render(width: number): string[] } };
 internal.autocompleteState = "force";
 internal.autocompleteList = { render: () => ["completion"] };
 try {
  for (const width of [0, 1, 2, 30]) {
   const rows = editor.render(width).map(stripAnsi);
   assert.ok(rows.every((row) => [...row].length <= width), `width ${width}: ${JSON.stringify(rows)}`);
   if (width === 30) assert.ok(rows.some((row) => row.includes("completion")));
  }
 } finally { editor.dispose(); }
});

test("registered prompt stays transparent while idle, working, and queued", () => {
	const { pi, handlers, tools } = fakePi();
	gentleShell(pi, {});
	const { ctx, ui } = fakeContext({ theme: { ...plainTheme, getBgAnsi: () => "\x1b[44m" } });
	const editor = installedPrompt(ctx, ui, handlers);
	try {
		for (const state of ["idle", "working", "queued"]) {
			if (state === "working") for (const handler of handlers.get("agent_start") ?? []) handler({}, ctx);
			(ctx as unknown as { hasPendingMessages(): boolean }).hasPendingMessages = () => state === "queued";
			for (const width of [8, 40, 80]) assert.doesNotMatch(editor.render(width).join("\n"), /\x1b\[44m/, state);
		}
	} finally {
		editor.dispose();
	}
	assert.equal(tools.get("session_worktree_register")?.renderShell, "self");
});

test("gentleShell shows working while the agent runs and queued when messages wait", () => {
	const { pi, handlers } = fakePi();
	gentleShell(pi, {});
	const pending = { value: false };
	const { ctx, ui } = fakeContext();
	(ctx as unknown as { hasPendingMessages: () => boolean }).hasPendingMessages = () => pending.value;
	const editor = installedPrompt(ctx, ui, handlers);

	for (const handler of handlers.get("agent_start") ?? []) handler({}, ctx);
	assert.match(stripAnsi(editor.render(60)[0]), /^╭─ [✿❀❁✾] working… ─+╮$/);
	pending.value = true;
	assert.match(stripAnsi(editor.render(60)[0]), /^╭─ [✿❀❁✾] queued ─+╮$/);
	for (const handler of handlers.get("agent_end") ?? []) handler({}, ctx);
	assert.match(stripAnsi(editor.render(60)[0]), /queued/, "low-level run end is not settled");
	pending.value = false;
	for (const handler of handlers.get("agent_settled") ?? []) handler({}, ctx);
	assert.match(stripAnsi(editor.render(60)[0]), /^╭─ ✿ ─+╮$/);
	editor.dispose();
});

test("visual customization and Vim register once and remain independently discoverable", async (t) => {
	const home = scopedDoubleEscCancelConfigHome(t);
	const { pi, commands } = fakePi();
	const registrations: string[] = [];
	const register = pi.registerCommand.bind(pi);
	pi.registerCommand = ((name, registration) => {
		registrations.push(name);
		register(name, registration);
	}) as typeof pi.registerCommand;
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home });
	for (const name of ["gentle:customize", "gentle:vim"]) {
		assert.equal(registrations.filter((registered) => registered === name).length, 1, `${name} must register once`);
		assert.ok(commands.has(name));
	}
	const groups = buildCommandPaletteGroups([...commands].map(([name, value]) => ({ name, description: value.description })), {});
	const configuration = groups.find((group) => group.title === "Configuration")!;
	assert.deepEqual(configuration.items.filter((item) => ["gentle:customize", "gentle:vim"].includes(item.command)).map((item) => item.command), ["gentle:customize", "gentle:vim"]);
	const { ctx, ui, overlayReady } = fakeContext();
	await commands.get("gentle:vim")!.handler("enable", ctx);
	const pending = commands.get("gentle:customize")!.handler("", ctx);
	await overlayReady;
	assert.ok(ui.overlayView!.render(90).some((row) => /Animations\s+● quality/.test(row)));
	ui.overlayView!.handleInput("\x1b");
	await pending;
	assert.equal(JSON.parse(readFileSync(join(home, "vim.json"), "utf8")).policy, "on");
});

test("/gentle:customize forwards a mouse click through its command overlay", async (t) => {
	const home = scopedDoubleEscCancelConfigHome(t);
	const { pi, commands } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home });
	const { ctx, ui, overlayReady } = fakeContext();
	const pending = commands.get("gentle:customize")!.handler("", ctx);
	await overlayReady;
	const view = ui.overlayView as unknown as { render(width: number): string[]; handleMouse(event: TuiMouseEvent): { handled?: boolean } | undefined; handleInput(data: string): void };
	try {
		const frame = view.render(100);
		const y = frame.findIndex(row => row.includes("performance"));
		assert.ok(y >= 0);
		const x = visibleWidth(frame[y]!.slice(0, frame[y]!.indexOf("performance")));
		assert.equal(resolveAnimationPolicy({ gentlePiConfigHome: home }).policy, "quality");
		assert.equal(view.handleMouse({ type: "click", button: "left", x, y, screenX: x + 10, screenY: y + 5, width: 100, height: frame.length, shift: false, alt: false, ctrl: false })?.handled, true);
		await new Promise<void>(resolve => setImmediate(resolve));
		assert.equal(resolveAnimationPolicy({ gentlePiConfigHome: home }).policy, "performance");
	} finally { view.handleInput("\x1b"); await pending; }
});

test("/gentle:customize has a Keymaps category that saves a key and reloads on request", async () => {
	const home = mkdtempSync(join(tmpdir(), "gentle-shell-keymaps-"));
	isolatedConfigHomes.push(home);
	const { pi, commands } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home });
	const { ctx, ui, overlayReady } = fakeContext();
	let reloads = 0;
	(ctx as unknown as { reload(): Promise<void> }).reload = async () => { reloads += 1; };
	const pending = commands.get("gentle:customize")!.handler("", ctx);
	await overlayReady;
	const view = ui.overlayView as unknown as { render(width: number): string[]; handleInput(data: string): void; focus(label: string): boolean };
	assert.ok(view.focus("Command palette: alt+k"));
	assert.match(view.render(100).join("\n"), /Enter assign · ⌫ disable · r default · Esc close/);
	view.handleInput("\r");
	await new Promise((resolve) => setTimeout(resolve, 0));
	view.handleInput("\x1bj");
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.deepEqual(JSON.parse(readFileSync(join(home, "keymaps.json"), "utf8")).bindings, { commands: "alt+j" });
	assert.equal(ui.notices.at(-1), "Command palette: alt+j. Run /reload to apply it.");
	assert.ok(view.focus("Reload now to apply keymap changes"));
	view.handleInput("\r");
	await pending;
	assert.equal(reloads, 1, "the customize card closes, then Pi reloads");
});

test(`actual Pi ${INSTALLED_PI} enables a live prompt and enters NORMAL without a compatibility fallback`, async () => {
 assert.ok(isAuditedPiEditorVersion(INSTALLED_PI), `actual installed Pi ${INSTALLED_PI} must be audited`);
 const configHome = mkdtempSync(join(tmpdir(), "gentle-vim-shell-"));
 const { pi, handlers, commands } = fakePi();
 gentleShell(pi, { GENTLE_PI_CONFIG_HOME: configHome });
 const { ctx, ui } = fakeContext();
 const editor = installedPrompt(ctx, ui, handlers);
 editor.setText("hello");
 await commands.get("gentle:vim")!.handler("enable", ctx);
 editor.handleInput("\x1b");
 assert.equal(editor.getText(), "hello");
 assert.match(editor.render(60).join("\n"), /NORMAL/);
 assert.match(ui.notices.at(-1)!, /Prompt applies now/);
 assert.ok(ui.notices.every((notice) => !/unsupported|ordinary editing remains active|compatibility/i.test(notice)),
  "actual installed runtime must not report fallback");
 editor.handleInput("i");
 assert.match(editor.render(60).join("\n"), /INSERT/);
 editor.dispose();
});

test("vim command distinguishes persisted preference from rejected live editor and recovers on next start", async () => {
 const configHome = mkdtempSync(join(tmpdir(), "gentle-vim-rejected-"));
 const { pi, handlers, commands } = fakePi();
 gentleShell(pi, { GENTLE_PI_CONFIG_HOME: configHome }, { vimRuntimeVersion: () => "unsupported" });
 const { ctx, ui } = fakeContext();
 const editor = installedPrompt(ctx, ui, handlers);
 try {
  editor.setText("draft");
  await commands.get("gentle:vim")!.handler("enable", ctx);
  assert.equal(JSON.parse(readFileSync(join(configHome, "vim.json"), "utf8")).policy, "on");
  assert.match(ui.notices.at(-1)!, /vim: on.*ordinary editing remains active/i);
  assert.doesNotMatch(ui.notices.at(-1)!, /applies now/i);
  editor.handleInput("h");
  assert.equal(editor.getText(), "drafth");
  // Split bracketed paste must not leak its framing bytes or run modal commands.
  for (const part of ["\x1b[200~", "z", "\x1b[20", "1~"]) editor.handleInput(part);
  assert.equal(editor.getExpandedText(), "drafthz");
  await commands.get("gentle:vim")!.handler("status", ctx);
  assert.match(ui.notices.at(-1)!, /vim: on.*ordinary editing remains active/i);
  editor.dispose();
  const next = installedPrompt(ctx, ui, handlers);
  try {
   assert.doesNotMatch(next.render(40).join("\n"), /NORMAL|INSERT/);
   next.handleInput("h");
   assert.equal(next.getText(), "h");
   await commands.get("gentle:vim")!.handler("disable", ctx);
   assert.match(ui.notices.at(-1)!, /vim: off.*ordinary editing/i);
  } finally { next.dispose(); }
 } finally { editor.dispose(); }
});

test("compatible vim command reports live activation and disable returns ordinary editing", async () => {
 const { pi, handlers, commands } = fakePi();
 gentleShell(pi, { GENTLE_PI_CONFIG_HOME: mkdtempSync(join(tmpdir(), "gentle-vim-compatible-")) }, { vimRuntimeVersion: () => INSTALLED_PI });
 const { ctx, ui } = fakeContext();
 const editor = installedPrompt(ctx, ui, handlers);
 try {
  await commands.get("gentle:vim")!.handler("enable", ctx);
  assert.match(ui.notices.at(-1)!, /Prompt applies now/);
  editor.handleInput("\x1b");
  assert.match(editor.render(40).join("\n"), /NORMAL/);
  await commands.get("gentle:vim")!.handler("disable", ctx);
  assert.doesNotMatch(editor.render(40).join("\n"), /NORMAL|INSERT/);
  editor.handleInput("h");
  assert.equal(editor.getText(), "h");
 } finally { editor.dispose(); }
});

test("vim NORMAL slash uses Pi's command and skill completion without displacing a draft", async () => {
	const theme = { ...editorTheme, selectList: {
		selectedText: (text: string) => text, description: (text: string) => text,
		noMatch: (text: string) => text, scrollInfo: (text: string) => text,
	} };
	const editor = new GentlePromptEditor(fakeTui as never, theme as never, {
		matches: (data: string, action: string) => action === "app.interrupt" && data === "\x1b",
	} as never, {
		fg: (_color, text) => text, bold: (text) => text, requestRender() {}, pending: () => false,
		now: () => 0, doubleEscCancelEnabled: () => false, dispatchQueuedText() {}, tuiVersion: () => INSTALLED_PI,
	});
	const entries = ["gentle:vim", "gentle:profiles", "skill:example"];
	const requests: string[] = [];
	editor.setAutocompleteProvider({
		async getSuggestions(lines: string[], line: number, col: number) {
			const prefix = lines[line]!.slice(0, col);
			requests.push(prefix);
			const items = entries.filter((name) => name.startsWith(prefix.slice(1))).map((name) => ({ value: `/${name}`, label: name }));
			return { prefix, items };
		},
		applyCompletion(lines: string[], line: number, col: number, selected: { value: string }) {
			return { lines: [selected.value + lines[line]!.slice(col)], cursorLine: line, cursorCol: selected.value.length };
		},
	} as never);
	try {
		editor.setVimPolicy("on");
		editor.handleInput("\x1b");
		editor.handleInput("/");
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.equal(editor.getText(), "/");
		assert.ok(editor.isShowingAutocomplete(), "Pi opens the native slash menu");
		assert.deepEqual(requests, ["/"]);
		assert.match(editor.render(40).join("\n"), /INSERT/);
		for (const char of "skill:") editor.handleInput(char);
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.equal(requests.at(-1), "/skill:");
		assert.ok(editor.isShowingAutocomplete(), "Pi filters skill entries");
		editor.handleInput("\x1b");
		assert.equal(editor.getText(), "/skill:");
		assert.equal(editor.isShowingAutocomplete(), false);
		assert.match(editor.render(40).join("\n"), /INSERT/);
		editor.handleInput("\x1b");
		assert.match(editor.render(40).join("\n"), /NORMAL/);
		editor.setText("");
		editor.handleInput("/");
		for (const char of "gentle:") editor.handleInput(char);
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.equal(requests.at(-1), "/gentle:");
		assert.ok(editor.isShowingAutocomplete(), "Pi filters command entries");
		editor.handleInput("\x1b");
		editor.handleInput("\x1b");
		editor.setText("saved draft");
		const before = requests.length;
		editor.handleInput("/");
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.equal(editor.getText(), "saved draft/", "Pi inserts slash at the cursor, without moving the draft");
		assert.equal(requests.length, before, "Pi does not open the slash menu after draft text");
		assert.equal(editor.isShowingAutocomplete(), false);
		assert.match(editor.render(40).join("\n"), /INSERT/);
		editor.handleInput("\x1b");
		assert.match(editor.render(40).join("\n"), /NORMAL/);
		editor.setVimPolicy("off");
		editor.handleInput("z");
		assert.equal(editor.getText(), "saved draft/z");
	} finally { editor.dispose(); }
});

test("vim NORMAL gives extension and app shortcuts precedence over modal letters without writing in NORMAL", () => {
	const editor = new GentlePromptEditor(fakeTui as never, editorTheme as never, {
		matches: (data: string, action: string) => data === "h" && action === "app.model.select",
	} as never, {
		fg: (_color, text) => text, bold: (text) => text, requestRender() {}, pending: () => false,
		now: () => 0, doubleEscCancelEnabled: () => false, dispatchQueuedText() {},
	});
	try {
		editor.setVimPolicy("on");
		editor.setText("abcd");
		editor.handleInput("\x1b");
		const before = editor.getCursor();
		let calls = 0;
		editor.onAction("app.model.select", () => {
			calls++;
			assert.match(editor.render(30).join("\n"), /INSERT/);
		});
		editor.handleInput("h");
		assert.equal(calls, 1);
		assert.deepEqual(editor.getCursor(), before);
		assert.equal(editor.getText(), "abcd");
		editor.handleInput("\x1b");
		editor.onExtensionShortcut = (data) => {
			if (data !== "i") return false;
			calls++;
			assert.match(editor.render(30).join("\n"), /INSERT/);
			return true;
		};
		editor.handleInput("i");
		assert.equal(calls, 2);
		assert.equal(editor.getText(), "abcd");
	} finally { editor.dispose(); }
});

test("vim NORMAL blocks Kitty and emoji text, handles encoded motions and ignores releases", async () => {
 const { pi, handlers, commands } = fakePi();
 gentleShell(pi, { GENTLE_PI_CONFIG_HOME: mkdtempSync(join(tmpdir(), "gentle-vim-keys-")) });
 const { ctx, ui } = fakeContext();
 const editor = installedPrompt(ctx, ui, handlers, { matches: (data: string, binding: string) => binding === "app.interrupt" && data === "\x1b" });
 await commands.get("gentle:vim")!.handler("enable", ctx);
 editor.setText("ab\n雪🙂");
 editor.handleInput("\x1b");
 editor.handleInput("\x1b[120u");
 editor.handleInput("\x1b[27;1;120~");
 editor.handleInput("\x1b[200~pasted\x1b[201~");
 editor.handleInput("🙂");
 editor.handleInput("\x1b[105;1:3u");
 assert.equal(editor.getText(), "ab\n雪🙂");
 assert.match(editor.render(60).join("\n"), /NORMAL/);
 editor.handleInput("\x1b[104u");
 editor.handleInput("\x1b[105u");
 assert.match(editor.render(60).join("\n"), /INSERT/);
 editor.dispose();
});

test("vim bracketed paste frames split across editor events never run NORMAL commands", () => {
	const editor = new GentlePromptEditor(fakeTui as never, editorTheme as never, fakeKeybindings as never, {
		fg: (_color, text) => text, bold: (text) => text, requestRender() {}, pending: () => false,
		now: () => 0, doubleEscCancelEnabled: () => false, dispatchQueuedText() {}, tuiVersion: () => INSTALLED_PI,
	});
	try {
		editor.setVimPolicy("on");
		editor.setText("saved draft");
		editor.handleInput("\x1b");
		for (const chunk of ["\x1b[200~", "a", "z", "\x1b[20", "1~"]) {
			editor.handleInput(chunk);
			assert.equal(editor.getText(), "saved draft", `partial paste ${JSON.stringify(chunk)}`);
			assert.match(editor.render(40).join("\n"), /NORMAL/);
		}
		editor.handleInput("i");
		assert.match(editor.render(40).join("\n"), /INSERT/);
		for (const chunk of ["\x1b[200~", "hello", "\x1b[20", "1~"]) editor.handleInput(chunk);
		assert.equal(editor.getText(), "saved drafthello");
		assert.match(editor.render(40).join("\n"), /INSERT/);
	} finally { editor.dispose(); }
});

test("bracketed paste replaces native selection atomically while Vim VISUAL overflow leaves its range intact", () => {
	const payload = "z".repeat(1024 * 1024 + 1);
	const deps = {
		fg: (_color: string, text: string) => text, bold: (text: string) => text, requestRender() {}, pending: () => false,
		now: () => 0, doubleEscCancelEnabled: () => false, dispatchQueuedText() {}, tuiVersion: () => INSTALLED_PI,
	};
	const editor = new GentlePromptEditor(fakeTui as never, editorTheme as never, fakeKeybindings as never, deps);
	try {
		for (const replacement of ["new", payload]) {
			editor.setText("hello");
			editor.handleInput("\x1b[1;2H");
			editor.handleInput("\x1b[200~");
			editor.handleInput(replacement);
			editor.handleInput("\x1b[201~");
			assert.equal(editor.getExpandedText(), replacement, "paste replaces the selected draft");
			(editor as unknown as { undo(): void }).undo();
			assert.equal(editor.getText(), "hello", "one undo restores the selection's original text");
		}
		editor.setVimPolicy("on");
		editor.setText("hello");
		editor.handleInput("\x1b");
		editor.handleInput("v");
		editor.handleInput("h");
		const before = editor.render(30)[1]!;
		editor.handleInput("\x1b[200~");
		editor.handleInput(payload);
		editor.handleInput("\x1b[201~");
		assert.equal(editor.getText(), "hello", "Vim overflow is discarded, not interpreted as commands");
		assert.deepEqual(reverseColumns(editor.render(30)[1]!), reverseColumns(before), "visual selection remains active");
	} finally { editor.dispose(); }
});

test("incomplete bracketed paste buffered up to exactly the 16 MiB bound still completes with one-step undo", () => {
	const BOUND = 16 * 1024 * 1024;
	const deps = {
		fg: (_color: string, text: string) => text, bold: (text: string) => text, requestRender() {}, pending: () => false,
		now: () => 0, doubleEscCancelEnabled: () => false, dispatchQueuedText() {}, tuiVersion: () => INSTALLED_PI,
	};
	const editor = new GentlePromptEditor(fakeTui as never, editorTheme as never, fakeKeybindings as never, deps);
	try {
		editor.setText("hello");
		editor.handleInput("\x1b[1;2H");
		editor.handleInput("\x1b[200~");
		const payload = "z".repeat(BOUND - "\x1b[200~".length);
		editor.handleInput(payload);
		editor.handleInput("\x1b[201~");
		assert.equal(editor.getExpandedText(), payload, "a frame buffered up to exactly the bound still completes");
		(editor as unknown as { undo(): void }).undo();
		assert.equal(editor.getText(), "hello", "one undo restores the selection's original text");
	} finally { editor.dispose(); }
});

test("a complete bracketed paste larger than the 16 MiB incomplete-frame bound, delivered as one chunk, is never capped", () => {
	const BOUND = 16 * 1024 * 1024;
	const deps = {
		fg: (_color: string, text: string) => text, bold: (text: string) => text, requestRender() {}, pending: () => false,
		now: () => 0, doubleEscCancelEnabled: () => false, dispatchQueuedText() {}, tuiVersion: () => INSTALLED_PI,
	};
	const editor = new GentlePromptEditor(fakeTui as never, editorTheme as never, fakeKeybindings as never, deps);
	try {
		editor.setText("hello");
		editor.handleInput("\x1b[1;2H");
		const payload = "z".repeat(BOUND + 1024);
		editor.handleInput(`\x1b[200~${payload}\x1b[201~`);
		assert.equal(editor.getExpandedText(), payload, "a complete frame larger than the incomplete-frame bound is never capped");
		(editor as unknown as { undo(): void }).undo();
		assert.equal(editor.getText(), "hello");
	} finally { editor.dispose(); }
});

test("an incomplete bracketed paste that crosses the 16 MiB bound without a terminator is abandoned, never forwarded to native", () => {
	const BOUND = 16 * 1024 * 1024;
	const deps = {
		fg: (_color: string, text: string) => text, bold: (text: string) => text, requestRender() {}, pending: () => false,
		now: () => 0, doubleEscCancelEnabled: () => false, dispatchQueuedText() {}, tuiVersion: () => INSTALLED_PI,
	};
	const editor = new GentlePromptEditor(fakeTui as never, editorTheme as never, fakeKeybindings as never, deps);
	try {
		editor.setText("hello");
		editor.handleInput("\x1b[1;2H");
		editor.handleInput("\x1b[200~");
		const payload = "z".repeat(BOUND - "\x1b[200~".length + 1);
		editor.handleInput(payload);
		assert.equal(editor.getText(), "hello", "no partial paste bytes are ever forwarded to the native editor");
		editor.handleInput("x");
		assert.equal(editor.getText(), "x", "input after abandonment behaves like a fresh keystroke over the still-active selection");
	} finally { editor.dispose(); }
});

test("vim paste overflow and policy cancellation discard partial frames without leaking modal commands", () => {
	const editor = new GentlePromptEditor(fakeTui as never, editorTheme as never, fakeKeybindings as never, {
		fg: (_color, text) => text, bold: (text) => text, requestRender() {}, pending: () => false,
		now: () => 0, doubleEscCancelEnabled: () => false, dispatchQueuedText() {}, tuiVersion: () => INSTALLED_PI,
	});
	try {
		editor.setVimPolicy("on");
		editor.handleInput("\x1b[200~");
		editor.handleInput("z".repeat(1024 * 1024 + 1));
		editor.handleInput("\x1b[20");
		editor.handleInput("1~");
		assert.equal(editor.getText(), "", "oversized paste is discarded in INSERT");
		editor.handleInput("\x1b[200~");
		editor.handleInput("a");
		editor.setVimPolicy("off");
		editor.setVimPolicy("on");
		editor.handleInput("\x1b");
		editor.handleInput("z");
		assert.equal(editor.getText(), "", "canceled paste and NORMAL input remain isolated");
		assert.match(editor.render(40).join("\n"), /NORMAL/);
	} finally { editor.dispose(); }
});

test("vim NORMAL rejects encoded insertions and paste without losing Unicode multiline draft", async () => {
	const { pi, handlers, commands } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: mkdtempSync(join(tmpdir(), "gentle-vim-safety-")) });
	const { ctx, ui } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers);
	await commands.get("gentle:vim")!.handler("enable", ctx);
	editor.setText("雪🙂\nhello");
	editor.handleInput("\x1b");
	for (const input of ["\x1b[13u", "\x1b[9u", "\x1b[200~", "pasted", "\x1b[201~", "\x1b[27;5;120~", "\x1b[27;1;120~", "\x1b[105;2u", "\x1b[105;1:2u"]) {
		editor.handleInput(input);
		assert.equal(editor.getText(), "雪🙂\nhello", `NORMAL input ${JSON.stringify(input)}`);
	}
	editor.dispose();
});

test("vim NORMAL hands autocomplete and bash-mode input to Pi only after entering INSERT", () => {
	const editor = new GentlePromptEditor(fakeTui as never, editorTheme as never, fakeKeybindings as never, {
		fg: (_color, text) => text, bold: (text) => text, requestRender() {}, pending: () => false,
		now: () => 0, doubleEscCancelEnabled: () => false, dispatchQueuedText() {},
	});
	try {
		editor.setVimPolicy("on");
		editor.setText("abcd");
		editor.handleInput("\x1b");
		const internal = editor as unknown as { autocompleteState: string; autocompleteList: { render(width: number): string[] } };
		internal.autocompleteState = "force";
		internal.autocompleteList = { render: () => ["completion"] };
		editor.handleInput("z");
		assert.match(editor.render(30).join("\n"), /INSERT/);
		assert.equal(editor.getText(), "abcdz");
		internal.autocompleteState = "none";
		editor.setText("!echo");
		editor.handleInput("\x1b");
		assert.match(editor.render(30).join("\n"), /NORMAL/);
		editor.handleInput("z");
		assert.match(editor.render(30).join("\n"), /INSERT/);
		assert.equal(editor.getText(), "!echoz");
	} finally { editor.dispose(); }
});

test("vim bash draft reaches Pi's Escape handler on second Esc", () => {
	const { pi, handlers } = fakePi();
	gentleShell(pi, {});
	const { ctx, ui } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers, {
		matches: (data: string, binding: string) => binding === "app.interrupt" && data === "\x1b",
	});
	try {
		editor.setVimPolicy("on");
		editor.setText("!echo");
		let escapes = 0;
		editor.onEscape = () => { escapes++; };
		editor.handleInput("\x1b");
		assert.equal(escapes, 0, "INSERT Esc only enters NORMAL");
		assert.equal(editor.getText(), "!echo");
		assert.match(editor.render(40).join("\n"), /NORMAL/);
		editor.handleInput("\x1b");
		assert.equal(escapes, 1, "NORMAL Esc reaches Pi's bash-mode Escape handler");
		assert.equal(editor.getText(), "!echo");
	} finally { editor.dispose(); }
});

test("vim NORMAL motions and insert/open commands use Unicode and multiline cursor positions", () => {
	const { pi, handlers } = fakePi();
	gentleShell(pi, {});
	const { ctx, ui } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers);
	try {
		editor.setVimPolicy("on");
		editor.setText("a👩‍💻z\n  snow");
		editor.handleInput("\x1b");
		createVimEditorAdapter(editor, INSTALLED_PI).move({ line: 0, col: 0 });
		for (const key of ["l", "l", "j", "k", "g", "g", "G", "0", "^", "$"]) editor.handleInput(key);
		assert.deepEqual(editor.getCursor(), { line: 1, col: 6 });
		editor.handleInput("O");
		assert.equal(editor.getText(), "a👩‍💻z\n\n  snow");
		assert.deepEqual(editor.getCursor(), { line: 1, col: 0 });
		assert.match(editor.render(40).join("\n"), /INSERT/);
	} finally { editor.dispose(); }
});

test("unhandled extension shortcut probes preserve pending NORMAL gg and 2j", () => {
	const { pi, handlers } = fakePi();
	gentleShell(pi, {});
	const { ctx, ui } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers);
	try {
		editor.setVimPolicy("on");
		editor.setText("a\nb\nc");
		editor.onExtensionShortcut = () => false;
		editor.handleInput("\x1b");
		editor.handleInput("g");
		editor.handleInput("g");
		assert.deepEqual(editor.getCursor(), { line: 0, col: 0 });
		editor.handleInput("2");
		editor.handleInput("j");
		assert.deepEqual(editor.getCursor(), { line: 2, col: 0 });
		assert.match(editor.render(30).join("\n"), /NORMAL/);
	} finally { editor.dispose(); }
});

test("NORMAL first non-whitespace motion and insert land after a combining grapheme", () => {
	const { pi, handlers } = fakePi();
	gentleShell(pi, {});
	const { ctx, ui } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers);
	try {
		editor.setVimPolicy("on");
		editor.setText(" \u0301a");
		editor.handleInput("\x1b");
		createVimEditorAdapter(editor, INSTALLED_PI).move({ line: 0, col: 0 });
		editor.handleInput("^");
		assert.deepEqual(editor.getCursor(), { line: 0, col: 2 });
		createVimEditorAdapter(editor, INSTALLED_PI).move({ line: 0, col: 0 });
		editor.handleInput("I");
		assert.deepEqual(editor.getCursor(), { line: 0, col: 2 });
		assert.match(editor.render(30).join("\n"), /INSERT/);
	} finally { editor.dispose(); }
});

test("NORMAL h crosses a collapsed paste marker without entering its interior", () => {
	const { pi, handlers } = fakePi();
	gentleShell(pi, {});
	const { ctx, ui } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers);
	try {
		editor.setVimPolicy("on");
		editor.setText("a");
		editor.handleInput(`\x1b[200~${"z".repeat(1001)}\x1b[201~`);
		const before = editor.getText();
		const expanded = editor.getExpandedText();
		editor.handleInput("\x1b");
		editor.handleInput("h");
		assert.deepEqual(editor.getCursor(), { line: 0, col: 1 });
		assert.equal(editor.getText(), before);
		assert.equal(editor.getExpandedText(), expanded);
		editor.handleInput("l");
		assert.deepEqual(editor.getCursor(), { line: 0, col: before.length });
	} finally { editor.dispose(); }
});

test("vim NORMAL counted find and repeats remain Unicode/paste-safe and do not change the draft", () => {
	const { pi, handlers } = fakePi();
	gentleShell(pi, {});
	const { ctx, ui } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers);
	try {
		editor.setVimPolicy("on");
		editor.setText("a👩‍💻x👩‍💻x\nnext");
		editor.handleInput("\x1b");
		createVimEditorAdapter(editor, INSTALLED_PI).move({ line: 0, col: 0 });
		for (const key of ["2", "f", "👩‍💻"]) editor.handleInput(key);
		assert.deepEqual(editor.getCursor(), { line: 0, col: 7 });
		editor.handleInput(",");
		assert.deepEqual(editor.getCursor(), { line: 0, col: 1 });
		editor.handleInput(";");
		assert.deepEqual(editor.getCursor(), { line: 0, col: 7 });
		editor.handleInput("f");
		editor.handleInput("z");
		assert.deepEqual(editor.getCursor(), { line: 0, col: 7 }, "no match never moves onto another line");
		assert.equal(editor.getText(), "a👩‍💻x👩‍💻x\nnext");
		assert.match(editor.render(40).join("\n"), /NORMAL/);
	} finally { editor.dispose(); }
});

test("vim operator session edits, cancels, and restores the draft with Pi undo", () => {
	const { pi, handlers } = fakePi();
	gentleShell(pi, {});
	const { ctx, ui } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers);
	try {
		editor.setVimPolicy("on");
		editor.setText("👩‍💻 hello\nnext");
		editor.handleInput("\x1b");
		createVimEditorAdapter(editor, INSTALLED_PI).move({ line: 0, col: 0 });
		for (const key of ["d", "w"]) editor.handleInput(key);
		assert.equal(editor.getText(), "hello\nnext");
		editor.handleInput("u");
		assert.equal(editor.getText(), "👩‍💻 hello\nnext");
		editor.handleInput("d");
		editor.handleInput("\x1b");
		editor.handleInput("l");
		assert.equal(editor.getText(), "👩‍💻 hello\nnext");
		assert.deepEqual(editor.getCursor(), { line: 0, col: 5 });
	} finally { editor.dispose(); }
});

test("vim join and shift are single undo units and Escape cancels pending shift", () => {
	const editor = new GentlePromptEditor(fakeTui as never, editorTheme as never, fakeKeybindings as never, {
		fg: (_color, text) => text, bold: (text) => text, requestRender() {}, pending: () => false,
		now: () => 0, doubleEscCancelEnabled: () => false, dispatchQueuedText() {},
	});
	try {
		editor.setVimPolicy("on");
		editor.setText("👩‍💻 one\n  two\nthird");
		editor.handleInput("\x1b");
		createVimEditorAdapter(editor, INSTALLED_PI).move({ line: 0, col: 0 });
		editor.handleInput(">");
		editor.handleInput("\x1b");
		editor.handleInput("J");
		assert.equal(editor.getText(), "👩‍💻 one two\nthird");
		editor.handleInput("u");
		assert.equal(editor.getText(), "👩‍💻 one\n  two\nthird");
		for (const key of ["2", ">", ">"]) editor.handleInput(key);
		assert.equal(editor.getText(), "  👩‍💻 one\n    two\nthird");
		editor.handleInput("u");
		assert.equal(editor.getText(), "👩‍💻 one\n  two\nthird");
	} finally { editor.dispose(); }
});

test("vim operator survives an unhandled extension shortcut probe", () => {
	const editor = new GentlePromptEditor(fakeTui as never, editorTheme as never, fakeKeybindings as never, {
		fg: (_color, text) => text, bold: (text) => text, requestRender() {}, pending: () => false,
		now: () => 0, doubleEscCancelEnabled: () => false, dispatchQueuedText() {},
	});
	try {
		editor.setVimPolicy("on");
		editor.setText("abc def");
		editor.onExtensionShortcut = () => false;
		editor.handleInput("\x1b");
		createVimEditorAdapter(editor, INSTALLED_PI).move({ line: 0, col: 0 });
		editor.handleInput("d");
		editor.handleInput("w");
		assert.equal(editor.getText(), "def");
		assert.deepEqual(editor.getCursor(), { line: 0, col: 0 });
	} finally { editor.dispose(); }
});

test("vim final-line yy/P, cc and empty S keep line boundaries and INSERT state", () => {
	const editor = new GentlePromptEditor(fakeTui as never, editorTheme as never, fakeKeybindings as never, {
		fg: (_color, text) => text, bold: (text) => text, requestRender() {}, pending: () => false,
		now: () => 0, doubleEscCancelEnabled: () => false, dispatchQueuedText() {},
	});
	try {
		editor.setVimPolicy("on");
		editor.setText("one\ntwo");
		editor.handleInput("\x1b");
		createVimEditorAdapter(editor, INSTALLED_PI).move({ line: 1, col: 0 });
		for (const key of ["y", "y", "P"]) editor.handleInput(key);
		assert.equal(editor.getText(), "one\ntwo\ntwo");
		assert.deepEqual(editor.getCursor(), { line: 1, col: 0 });
		editor.handleInput("u");
		assert.equal(editor.getText(), "one\ntwo");
		createVimEditorAdapter(editor, INSTALLED_PI).move({ line: 1, col: 0 });
		for (const key of ["c", "c"]) editor.handleInput(key);
		assert.equal(editor.getText(), "one\n");
		assert.deepEqual(editor.getCursor(), { line: 1, col: 0 });
		assert.match(editor.render(40).join("\n"), /INSERT/);
		editor.setText("one");
		editor.handleInput("\x1b");
		createVimEditorAdapter(editor, INSTALLED_PI).move({ line: 0, col: 0 });
		for (const key of ["c", "c"]) editor.handleInput(key);
		assert.equal(editor.getText(), "");
		assert.deepEqual(editor.getCursor(), { line: 0, col: 0 });
		assert.match(editor.render(40).join("\n"), /INSERT/);
		editor.handleInput("\x1b");
		editor.handleInput("S");
		assert.equal(editor.getText(), "");
		assert.match(editor.render(40).join("\n"), /INSERT/);
	} finally { editor.dispose(); }
});

test("vim NORMAL Escape cancels pending find without inserting the next character", () => {
	const { pi, handlers } = fakePi();
	gentleShell(pi, {});
	const { ctx, ui } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers);
	try {
		editor.setVimPolicy("on");
		editor.setText("ax");
		editor.handleInput("\x1b");
		createVimEditorAdapter(editor, INSTALLED_PI).move({ line: 0, col: 0 });
		editor.handleInput("f");
		editor.handleInput("\x1b");
		editor.handleInput("l");
		assert.deepEqual(editor.getCursor(), { line: 0, col: 1 }, "Escape consumes the pending find, not the next motion");
		assert.equal(editor.getText(), "ax");
	} finally { editor.dispose(); }
});

test("vim NORMAL k at the first visual line does not recall history", () => {
	const { pi, handlers } = fakePi();
	gentleShell(pi, {});
	const { ctx, ui } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers, {
		matches: (data: string, binding: string) => binding === "app.interrupt" && data === "\x1b" ||
			binding === "tui.editor.historyPrevious" && data === "\x1b[A",
	});
	try {
		editor.setVimPolicy("on");
		editor.addToHistory("previous prompt");
		editor.setText("draft\nsecond line");
		editor.handleInput("\x1b");
		createVimEditorAdapter(editor, INSTALLED_PI).move({ line: 1, col: 0 });
		editor.handleInput("k");
		assert.deepEqual(editor.getCursor(), { line: 0, col: 0 });
		const before = editor.getText();
		editor.handleInput("k");
		assert.equal(editor.getText(), before, "top-edge k must not replace the draft with history");
		assert.deepEqual(editor.getCursor(), { line: 0, col: 0 });
		assert.match(editor.render(40).join("\n"), /NORMAL/);
		createVimEditorAdapter(editor, INSTALLED_PI).move({ line: 1, col: 0 });
		editor.handleInput("j");
		assert.equal(editor.getText(), before, "bottom-edge j must not browse history");
		assert.deepEqual(editor.getCursor(), { line: 1, col: 0 });
		createVimEditorAdapter(editor, INSTALLED_PI).move({ line: 0, col: 0 });
		editor.handleInput("\x1b[A");
		assert.equal(editor.getText(), "previous prompt", "explicit Pi history binding still works");
		assert.match(editor.render(40).join("\n"), /INSERT/);
	} finally { editor.dispose(); }
});

test("vim status preserves NORMAL and frame remains width-safe in every state", async () => {
 const { pi, handlers, commands } = fakePi();
 gentleShell(pi, { GENTLE_PI_CONFIG_HOME: mkdtempSync(join(tmpdir(), "gentle-vim-frame-")) });
 const { ctx, ui } = fakeContext();
 const editor = installedPrompt(ctx, ui, handlers);
 await commands.get("gentle:vim")!.handler("enable", ctx);
 editor.handleInput("\x1b");
 await commands.get("gentle:vim")!.handler("status", ctx);
 for (const state of ["idle", "working", "queued"]) {
  editor.setWorking(state !== "idle");
  if (state === "queued") ctx.hasPendingMessages = () => true;
  for (const width of [12, 18, 60]) {
   const rendered = editor.render(width).map(stripAnsi);
   for (const line of rendered) assert.ok([...line].length <= width, `${state} width ${width}: ${line}`);
   if (width === 60) assert.match(editor.render(width).join("\n"), /NORMAL/);
  }
 }
 editor.dispose();
});

test("vim NORMAL Escape retains working cancellation and idle draft clearing", async () => {
 const { pi, handlers, commands } = fakePi();
 gentleShell(pi, { GENTLE_PI_CONFIG_HOME: mkdtempSync(join(tmpdir(), "gentle-vim-esc-")) });
 const { ctx, ui } = fakeContext();
 const editor = installedPrompt(ctx, ui, handlers, { matches: (data: string, binding: string) => binding === "app.interrupt" && data === "\x1b" });
 await commands.get("gentle:vim")!.handler("enable", ctx);
 let aborted = 0;
 editor.onEscape = () => { aborted++; };
 editor.setWorking(true);
 editor.handleInput("\x1b");
 assert.equal(aborted, 0);
 editor.handleInput("\x1b");
 assert.equal(aborted, 1);
 editor.setWorking(false);
 editor.setText("draft");
 editor.handleInput("\x1b");
 assert.equal(editor.getText(), "draft");
 editor.handleInput("\x1b");
 assert.equal(editor.getText(), "");
 editor.dispose();
});

test("vim live disable restores ordinary input, re-enable starts INSERT, and invalid persisted preference fails closed", async () => {
	const home = mkdtempSync(join(tmpdir(), "gentle-vim-toggle-"));
	const { pi, handlers, commands } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home });
	const { ctx, ui } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers);
	try {
		await commands.get("gentle:vim")!.handler("enable", ctx);
		editor.setText("draft");
		editor.handleInput("\x1b");
		editor.handleInput("z");
		assert.equal(editor.getText(), "draft");
		await commands.get("gentle:vim")!.handler("disable", ctx);
		editor.handleInput("z");
		assert.equal(editor.getText(), "draftz");
		await commands.get("gentle:vim")!.handler("enable", ctx);
		assert.match(editor.render(40).join("\n"), /INSERT/);
		writeFileSync(join(home, "vim.json"), '{"schema":"gentle-pi.vim/v1","policy":"invalid"}');
		await commands.get("gentle:vim")!.handler("status", ctx);
		assert.match(ui.notices.at(-1)!, /vim: off.*falling back to off/);
		assert.doesNotMatch(editor.render(40).join("\n"), /INSERT|NORMAL/);
	} finally { editor.dispose(); }
});

test("vim selector exposes enable, disable and status; status and cancellation do not write", async (t) => {
 const home = mkdtempSync(join(tmpdir(), "gentle-vim-menu-"));
 t.after(() => rmSync(home, { recursive: true, force: true }));
 const { pi, handlers, commands } = fakePi();
 gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home });
 let selected: string | undefined = "enable";
 const choices: string[][] = [];
 const { ctx, ui } = fakeContext({ select: async (_title, options) => { choices.push(options); return selected; } });
 const editor = installedPrompt(ctx, ui, handlers);
 try {
  const command = commands.get("gentle:vim")!;
  await command.handler("", { ...ctx, hasUI: false });
  assert.match(ui.notices.at(-1)!, /vim: off/);
  assert.equal(existsSync(join(home, "vim.json")), false);
  await command.handler("", ctx);
  assert.deepEqual(choices.at(-1), ["enable", "disable", "status"]);
  assert.equal(JSON.parse(readFileSync(join(home, "vim.json"), "utf8")).policy, "on");
  editor.handleInput("\x1b");
  const saved = readFileSync(join(home, "vim.json"), "utf8");
  selected = "status";
  await command.handler("", ctx);
  assert.equal(readFileSync(join(home, "vim.json"), "utf8"), saved);
  assert.match(editor.render(60).join("\n"), /NORMAL/);
  selected = undefined;
  await command.handler("", ctx);
  assert.equal(readFileSync(join(home, "vim.json"), "utf8"), saved);
  selected = "disable";
  await command.handler("", ctx);
  assert.equal(JSON.parse(readFileSync(join(home, "vim.json"), "utf8")).policy, "off");
  assert.doesNotMatch(editor.render(60).join("\n"), /INSERT|NORMAL/);
 } finally { editor.dispose(); }
});

test("animations command reports without writing and switches the live animation timer", async (t) => {
	const configHome = scopedDoubleEscCancelConfigHome(t);
	const delays: number[] = [];
	let active = 0;
	t.mock.method(globalThis, "setInterval", (_callback: () => void, delay: number) => {
		delays.push(delay); active++; return { unref() {} };
	});
	t.mock.method(globalThis, "clearInterval", () => { active--; });
	const { pi, handlers, commands } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: configHome });
	const { ctx, ui } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers);
	const command = commands.get("gentle:animations");
	assert.ok(command);
	await command.handler("", ctx);
	assert.match(ui.notices.at(-1)!, /animations: quality/);
	assert.equal(existsSync(join(configHome, "animations.json")), false);
	for (const handler of handlers.get("agent_start") ?? []) handler({}, ctx);
	assert.deepEqual(delays, [2000, 80]);
	await command.handler("performance", ctx);
	assert.deepEqual(delays, [2000, 80, 1000]);
	assert.equal(active, 2);
	await command.handler("potato", ctx);
	assert.equal(active, 1);
	assert.match(stripAnsi(editor.render(60)[0]), /working/);
	assert.equal(JSON.parse(readFileSync(join(configHome, "animations.json"), "utf8")).policy, "potato");
	await command.handler("invalid", ctx);
	assert.equal(JSON.parse(readFileSync(join(configHome, "animations.json"), "utf8")).policy, "potato");
	await command.handler("quality", ctx);
	assert.deepEqual(delays, [2000, 80, 1000, 80]);
	for (const handler of handlers.get("agent_settled") ?? []) handler({}, ctx);
	assert.equal(active, 1);
	editor.dispose();
	await fire(handlers, "session_shutdown", ctx);
	assert.equal(active, 0);
});

test("potato repaints start/settle and shows queued state on the host's next render without intervals", async (t) => {
	const configHome = scopedDoubleEscCancelConfigHome(t);
	writeFileSync(join(configHome, "animations.json"), '{"schema":"gentle-pi.animations/v1","policy":"potato"}');
	const intervals = t.mock.method(globalThis, "setInterval", (_callback: () => void, delay: number) => {
		assert.equal(delay, 2000, "potato must not animate");
		return { unref() {} };
	});
	const renders = t.mock.method(fakeTui, "requestRender", () => {});
	const { pi, handlers, commands } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: configHome });
	const { ctx, ui } = fakeContext();
	const pending = { value: false };
	(ctx as unknown as { hasPendingMessages(): boolean }).hasPendingMessages = () => pending.value;
	const editor = installedPrompt(ctx, ui, handlers);
	let before = renders.mock.callCount();
	for (const handler of handlers.get("agent_start") ?? []) handler({}, ctx);
	assert.ok(renders.mock.callCount() > before);
	assert.match(stripAnsi(editor.render(60)[0]), /✿ working/);
	before = renders.mock.callCount();
	pending.value = true;
	assert.equal(renders.mock.callCount(), before, "changing the queue flag is not a Gentle repaint event");
	// Pi owns enqueue and its repaint scheduling; this fake context exposes only
	// hasPendingMessages, not Pi's enqueue path. Simulate the host's render request:
	// this proves next-render visibility, not real Pi enqueue-to-paint latency.
	fakeTui.requestRender();
	assert.equal(renders.mock.callCount(), before + 1);
	assert.match(stripAnsi(editor.render(60)[0]), /✿ queued/);
	before = renders.mock.callCount();
	for (const handler of handlers.get("agent_settled") ?? []) handler({}, ctx);
	assert.ok(renders.mock.callCount() > before);
	assert.doesNotMatch(stripAnsi(editor.render(60)[0]), /working|queued/);
	await commands.get("gentle:animations")!.handler("status", ctx);
	assert.match(ui.notices.at(-1)!, /animations: potato/);
	for (const handler of handlers.get("session_shutdown") ?? []) handler({}, ctx);
	assert.equal(intervals.mock.callCount(), 1);
});

test("animations status attributes malformed files and reports a failed write", async (t) => {
	const configHome = scopedDoubleEscCancelConfigHome(t);
	const path = join(configHome, "animations.json");
	writeFileSync(path, "broken");
	const { pi, commands } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: configHome });
	const { ctx, ui } = fakeContext();
	await commands.get("gentle:animations")!.handler("", ctx);
	assert.match(ui.notices.at(-1)!, /animations: quality.*global file.*malformed/);
	assert.equal(readFileSync(path, "utf8"), "broken");
	rmSync(path);
	mkdirSync(path);
	await commands.get("gentle:animations")!.handler("potato", ctx);
	assert.match(ui.notices.at(-1)!, /EISDIR|ENOTEMPTY|EPERM/);
});

test("animations with no argument opens a selectable menu and applies the chosen policy", async (t) => {
	const configHome = scopedDoubleEscCancelConfigHome(t);
	const path = join(configHome, "animations.json");
	const { pi, commands } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: configHome });
	// No editor/prompt is installed: the handler's `prompt?.setAnimationPolicy`
	// optional chain must tolerate the interactive menu without one.
	const chosen = fakeContext({
		select: async (title, options) => {
			assert.match(title, /Gentle animations/);
			assert.deepEqual(options, ["quality", "performance", "potato", "status"]);
			return "potato";
		},
	});
	await commands.get("gentle:animations")!.handler("", chosen.ctx);
	assert.equal(JSON.parse(readFileSync(path, "utf8")).policy, "potato");
	assert.match(chosen.ui.notices.at(-1)!, /animations: potato/);

	// A dismissed menu (undefined selection) reports nothing and writes nothing.
	const dismissHome = scopedDoubleEscCancelConfigHome(t);
	const { pi: dismissPi, commands: dismissCommands } = fakePi();
	gentleShell(dismissPi, { GENTLE_PI_CONFIG_HOME: dismissHome });
	const dismissed = fakeContext({ select: async () => undefined });
	await dismissCommands.get("gentle:animations")!.handler("", dismissed.ctx);
	assert.equal(dismissed.ui.notices.length, 0);
	assert.equal(existsSync(join(dismissHome, "animations.json")), false);
});

test("prompt installs the working pulse timer unref'd and releases it at settlement", async (t) => {
	const configHome = scopedDoubleEscCancelConfigHome(t);
	writeFileSync(join(configHome, "animations.json"), '{"schema":"gentle-pi.animations/v1","policy":"quality"}');
	const delays: number[] = [];
	let active = 0;
	let unrefs = 0;
	t.mock.method(globalThis, "setInterval", (_callback: () => void, delay: number) => {
		delays.push(delay);
		active++;
		return { unref() { unrefs++; } };
	});
	t.mock.method(globalThis, "clearInterval", () => { active--; });
	const { pi, handlers } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: configHome });
	const { ctx, ui } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers);
	assert.equal(active, 1);
	for (const handler of handlers.get("agent_start") ?? []) handler({}, ctx);
	assert.deepEqual(delays, [2000, 80]);
	assert.equal(unrefs, 2);
	for (const handler of handlers.get("agent_settled") ?? []) handler({}, ctx);
	assert.equal(active, 1);
	editor.dispose();
	await fire(handlers, "session_shutdown", ctx);
	assert.equal(active, 0);
});

// Time-based working animation: the phase derives from elapsed working time
// (workingTick), not render count — a burst of repaints inside one pulse
// window paints one identical frame (#2643), and silent phases advance
// through the policy's pulse timer (quality 80ms, performance 1000ms;
// potato installs no timer and never animates).
interface RecordedInterval { tick: () => void; delay: number; stopped: boolean }

function recordIntervals(t: TestContext): RecordedInterval[] {
	const intervals: RecordedInterval[] = [];
	t.mock.method(globalThis, "setInterval", (tick: () => void, delay: number) => {
		const timer: RecordedInterval = { tick, delay, stopped: false };
		intervals.push(timer);
		return { unref() {}, timer };
	});
	t.mock.method(globalThis, "clearInterval", (handle: { timer: RecordedInterval }) => { handle.timer.stopped = true; });
	return intervals;
}

function petalGlyphOf(editor: GentlePromptEditor): string {
	return stripAnsi(editor.render(60)[0]).match(/[✿❀❁✾]/)?.[0] ?? "";
}

test("streaming render bursts paint one identical working frame while the quality pulse keeps flowing", (t) => {
	const configHome = scopedDoubleEscCancelConfigHome(t);
	writeFileSync(join(configHome, "animations.json"), '{"schema":"gentle-pi.animations/v1","policy":"quality"}');
	const intervals = recordIntervals(t);
	const renders = t.mock.method(fakeTui, "requestRender", () => {});
	const { pi, handlers } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: configHome }, { now: () => 1_000_000 });
	const { ctx, ui } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers);
	for (const handler of handlers.get("agent_start") ?? []) handler({}, ctx);
	const pulse = intervals.find((entry) => entry.delay === 80);
	assert.ok(pulse, "working installs the 80ms quality pulse timer");
	const glyphs = [0, 1, 2, 3].map(() => petalGlyphOf(editor));
	assert.equal(new Set(glyphs).size, 1, `a render burst inside one window must paint one identical frame, got ${glyphs.join("")}`);
	const before = renders.mock.callCount();
	pulse!.tick();
	assert.equal(renders.mock.callCount(), before + 1, "the pulse drives repaints at its cadence regardless of render traffic");
	editor.dispose();
	assert.equal(pulse!.stopped, true);
});

test("silent working phases repaint through the 80ms pulse window", (t) => {
	const configHome = scopedDoubleEscCancelConfigHome(t);
	writeFileSync(join(configHome, "animations.json"), '{"schema":"gentle-pi.animations/v1","policy":"quality"}');
	const intervals = recordIntervals(t);
	const renders = t.mock.method(fakeTui, "requestRender", () => {});
	let clock = 1_000_000;
	const { pi, handlers } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: configHome }, { now: () => clock });
	const { ctx, ui } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers);
	for (const handler of handlers.get("agent_start") ?? []) handler({}, ctx);
	const pulse = intervals.find((entry) => entry.delay === 80);
	assert.ok(pulse, "working installs the 80ms quality pulse timer");
	const baseline = petalGlyphOf(editor);
	const before = renders.mock.callCount();
	pulse!.tick();
	assert.equal(renders.mock.callCount(), before + 1, "the pulse forces repaints while working, even in silence");
	assert.equal(petalGlyphOf(editor), baseline, "inside one window the frame is stable");
	clock += 80;
	assert.notEqual(petalGlyphOf(editor), baseline, "each elapsed window advances the frame one step");
	const stepped = petalGlyphOf(editor);
	assert.equal(petalGlyphOf(editor), stepped, "the phase never drifts with render count");
	editor.dispose();
	assert.equal(pulse!.stopped, true);
});

test("potato installs no working watchdog and the petal never advances", (t) => {
	const configHome = scopedDoubleEscCancelConfigHome(t);
	writeFileSync(join(configHome, "animations.json"), '{"schema":"gentle-pi.animations/v1","policy":"potato"}');
	const intervals = recordIntervals(t);
	const { pi, handlers } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: configHome });
	const { ctx, ui } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers);
	for (const handler of handlers.get("agent_start") ?? []) handler({}, ctx);
	assert.ok(!intervals.some((entry) => entry.delay !== 2000), "potato must not animate: no watchdog interval at all");
	const glyphs = [0, 1, 2].map(() => petalGlyphOf(editor));
	assert.deepEqual(glyphs, ["✿", "✿", "✿"], "potato keeps the petal static");
	editor.dispose();
});

test("the working animation timer is cleared on settlement and on dispose", (t) => {
	const configHome = scopedDoubleEscCancelConfigHome(t);
	writeFileSync(join(configHome, "animations.json"), '{"schema":"gentle-pi.animations/v1","policy":"quality"}');
	const intervals = recordIntervals(t);
	const { pi, handlers } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: configHome });
	const { ctx, ui } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers);
	for (const handler of handlers.get("agent_start") ?? []) handler({}, ctx);
	const pulse = intervals.filter((entry) => entry.delay === 80).at(-1);
	assert.ok(pulse && !pulse.stopped, "working keeps the pulse timer armed");
	for (const handler of handlers.get("agent_settled") ?? []) handler({}, ctx);
	assert.equal(pulse!.stopped, true, "settlement must clear the pulse timer");
	for (const handler of handlers.get("agent_start") ?? []) handler({}, ctx);
	const rearmPulse = intervals.filter((entry) => entry.delay === 80).at(-1);
	assert.ok(rearmPulse && rearmPulse !== pulse && !rearmPulse.stopped, "the next turn re-arms a fresh pulse timer");
	editor.dispose();
	assert.equal(rearmPulse!.stopped, true, "dispose must clear the pulse timer");
});

// ---------------------------------------------------------------------------
// double-esc-cancel (issue #1163): opt-in, off by default. While the prompt
// is working and autocomplete is hidden, the first Esc is swallowed and the
// frame shows a hint; a second Esc within the window falls through to
// CustomEditor's own handleInput so Pi's onEscape performs the abort exactly
// as it always has. Idle double-Esc (tree/fork), bash-mode Esc, and
// autocomplete cancel live entirely in Pi's own onEscape/CustomEditor and are
// untouched by this gate.
// ---------------------------------------------------------------------------

const escapeKeybindings = { matches: (_data: string, keybinding: string) => keybinding === "app.interrupt" };

test("double-esc-cancel default off: a single Esc while working still aborts immediately, exactly as before", (t) => {
	const { pi, handlers } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: scopedDoubleEscCancelConfigHome(t) });
	const { ctx, ui } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers, escapeKeybindings);
	let aborted = 0;
	editor.onEscape = () => { aborted++; };
	for (const handler of handlers.get("agent_start") ?? []) handler({}, ctx);
	editor.handleInput("\x1b");
	assert.equal(aborted, 1);
	assert.doesNotMatch(stripAnsi(editor.render(60).join("\n")), /esc again to cancel/);
	editor.dispose();
});

function scopedDoubleEscCancelConfigHome(t: { after(callback: () => void): void }): string {
	const configHome = mkdtempSync(join(tmpdir(), "gp-esc-cfg-"));
	t.after(() => rmSync(configHome, { recursive: true, force: true }));
	return configHome;
}

function findCustomizeRow(ui: FakeUi, label: string, width = 90): boolean {
	const view = ui.overlayView!;
	// Choices of a setting apply on ←/→, so walking to one would apply it: focus selects without applying.
	const focus = (view as unknown as { focus?(label: string): boolean }).focus;
	if (typeof focus === "function") {
		const found = focus.call(view, label);
		view.render(width);
		return found;
	}
	view.handleInput("\x1b[D");
	for (let category = 0; category < 11; category++) {
		view.handleInput("\x1b[C");
		for (let index = 0; index < 35; index++) {
			if (view.render(width).some((line) => line.includes(`▸ ${label}`))) return true;
			view.handleInput("\x1b[B");
		}
		view.handleInput("\x1b[D");
		view.handleInput("\x1b[B");
	}
	return false;
}

async function customizeAction(ui: FakeUi, label: string): Promise<void> {
	assert.ok(findCustomizeRow(ui, label), `missing ${label}`);
	const notices = ui.notices.length;
	ui.overlayView!.handleInput("\r");
	for (let attempt = 0; attempt < 100 && ui.notices.length === notices; attempt++) await new Promise<void>((resolve) => setTimeout(resolve, 5));
	assert.ok(ui.notices.length > notices, `action did not finish: ${label}`);
}

test("customize Notifications applies audio controls directly in the same overlay, without nested menus or visual writes", async (t) => {
	const home = scopedDoubleEscCancelConfigHome(t);
	const { pi, commands } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home }); // Shell loads BEFORE owner.
	const child = process.env.GENTLE_PI_AGENTS_CHILD;
	process.env.GENTLE_PI_AGENTS_CHILD = "0";
	t.after(() => { if (child === undefined) delete process.env.GENTLE_PI_AGENTS_CHILD; else process.env.GENTLE_PI_AGENTS_CHILD = child; });
	let nested = 0; let writes = 0;
	const { ctx, ui, overlayReady } = fakeContext({ select: async () => { nested++; return undefined; } });
	const uiSpies = ctx.ui as unknown as Record<string, unknown>;
	uiSpies.input = async () => { nested++; return undefined; };
	uiSpies.confirm = async () => { nested++; return false; };
	const owner = claimNotificationOwner(() => {}, { env: {},
		read: () => ({ settings: structuredClone(DEFAULT_NOTIFICATION_SETTINGS), source: "default", globalFile: join(home, "notifications.json"), malformed: false, readError: false }),
		write: () => { writes++; return join(home, "notifications.json"); } });
	owner.attach(ctx); t.after(() => owner.retire());
	let settled = false;
	const pending = commands.get("gentle:customize")!.handler("", ctx).then(() => { settled = true; });
	await overlayReady;
	try {
		assert.ok(findCustomizeRow(ui, "Audio notifications: off"), "global switch is a direct row");
		assert.ok(findCustomizeRow(ui, "Audio: unmuted"), "mute is a direct row");
		assert.equal(findCustomizeRow(ui, "Audio availability: check"), false, "availability row is removed from the card");
		assert.equal(findCustomizeRow(ui, "Audio: restore preset"), false, "restore row is removed from the card");
		assert.ok(findCustomizeRow(ui, "Success:"), "Success group is a direct row");
		assert.ok(findCustomizeRow(ui, "Error:"), "Error group is a direct row");
		assert.ok(findCustomizeRow(ui, "Attention:"), "Attention group is a direct row");
		assert.match(ui.overlayView!.render(90).join("\n"), /Audio notifications/);
		assert.equal(settled, false, "the overlay never closes to open a panel");
		// Per-event exceptions stay folded until Advanced is expanded in the same overlay.
		assert.ok(findCustomizeRow(ui, "Advanced:"), "Advanced toggle is a direct row");
		ui.overlayView!.handleInput("\x1b[C");
		assert.doesNotMatch(ui.overlayView!.render(90).join("\n"), /agent\.failed:/, "per-event rows stay folded by default");
		ui.overlayView!.handleInput("\r");
		// Let the toggle's busy microtask settle before activating a revealed row.
		await new Promise<void>((resolve) => setImmediate(resolve));
		const notices = ui.notices.length;
		assert.ok(findCustomizeRow(ui, "agent.failed:"));
		for (let i = 0; i < 3; i++) ui.overlayView!.handleInput("\x1b[C");
		assert.equal(writes, 0, "navigation never saves a sound");
		ui.overlayView!.handleInput("\r");
		for (let attempt = 0; attempt < 100 && ui.notices.length === notices; attempt++) await new Promise<void>((resolve) => setTimeout(resolve, 5));
		assert.ok(ui.notices.length > notices, "direct Enter action finished");
		assert.equal(writes, 1);
		assert.match(ui.overlayView!.render(90).join("\n"), /agent\.failed: builtin:attention/);
		assert.equal(nested, 0, "no ctx.ui.select/input/confirm anywhere in the flow");
		assert.equal(settled, false, "the notification action never closed the customize overlay");
		assert.equal(existsSync(join(home, "visual.json")), false);
		assert.equal(existsSync(join(home, "notifications.json")), false, "stubbed write left no file");
	} finally { ui.closeOverlay?.(); await pending; }
});

test("production customize never wires the legacy notification panel", () => {
	const source = readFileSync(new URL("../extensions/gentle-shell.ts", import.meta.url), "utf8");
	assert.doesNotMatch(source, /openNotificationPanel|notification-ui\.ts/);
	assert.match(source, /buildNotificationRows/);
});

test("customize Editor rows preview global preference without applying until Enter or Space", async (t) => {
	const home = scopedDoubleEscCancelConfigHome(t);
	const { pi, commands } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home });
	const { ctx, ui, overlayReady } = fakeContext();
	const pending = commands.get("gentle:customize")!.handler("", ctx);
	await overlayReady;
	assert.ok(findCustomizeRow(ui, "Vim: enable"));
	assert.match(ui.overlayView!.render(90).join("\n"), /Preview · Vim[\s\S]*preference: off.*effective: no active prompt/i);
	assert.equal(existsSync(join(home, "vim.json")), false);
	await customizeAction(ui, "Vim: enable");
	await new Promise<void>(resolve => setImmediate(resolve));
	assert.equal(resolveVimPolicy({ gentlePiConfigHome: home }).policy, "on");
	assert.ok(findCustomizeRow(ui, "Vim: disable"));
	assert.match(ui.overlayView!.render(90).join("\n"), /preference: on.*effective:/i);
	ui.overlayView!.handleInput(" ");
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(resolveVimPolicy({ gentlePiConfigHome: home }).policy, "off");
	ui.overlayView!.handleInput("\x1b"); await pending;
});

test("customize Layout persists global Tabs and preserves Task summary", async (t) => {
	const home = scopedDoubleEscCancelConfigHome(t);
	const { pi, commands } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home });
	const { ctx, ui, overlayReady } = fakeContext();
	const pending = commands.get("gentle:customize")!.handler("", ctx);
	await overlayReady;
	assert.ok(findCustomizeRow(ui, "Task summary: on (current)"));
	assert.ok(findCustomizeRow(ui, "Tabs: shown"));
	let frame = ui.overlayView!.render(90).join("\n");
	assert.match(frame, /Layout ·/);
	assert.doesNotMatch(frame, /Configure tabs/);
	assert.equal(existsSync(join(home, "sidebar-tabs.json")), false);
	await customizeAction(ui, "Tabs: shown");
	assert.equal(JSON.parse(readFileSync(join(home, "sidebar-tabs.json"), "utf8")).policy, "on");
	frame = ui.overlayView!.render(90).join("\n");
	assert.match(frame, /Surface[\s\S]*Tabs\s+● shown\s+○ hidden[\s\S]*Configure tabs/);
	assert.ok(findCustomizeRow(ui, "Configure tabs"));
	ui.overlayView!.handleInput("\r");
	frame = ui.overlayView!.render(90).join("\n");
	for (const name of ["MAIN", "GIT", "TREE", "PROFILE", "MEM", "STAT"]) assert.match(frame, new RegExp(name));
	assert.doesNotMatch(frame, /MEMORY · coming soon|STATS · coming soon/);
	assert.match(frame, /MAIN\s+● on\s+○ off/);
	assert.match(frame, /GIT\s+● on\s+○ off/);
	assert.match(frame, /TREE\s+○ on\s+● off[\s\S]*PROFILE\s+○ on\s+● off/);
	assert.match(frame, /\[x\] Git history/);
	assert.match(frame, /\[x\] Diff/);
	assert.match(frame, /MEM\s+○ on\s+● off[\s\S]*STAT\s+○ on\s+● off/);
	ui.overlayView!.handleInput("\x1b[B"); ui.overlayView!.handleInput("\x1b[B"); ui.overlayView!.handleInput(" ");
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(JSON.parse(readFileSync(join(home, "sidebar-tabs.json"), "utf8")).gitHistory, "off");
	assert.match(ui.overlayView!.render(90).join("\n"), /\[ \] Git history/);
	ui.overlayView!.handleInput("\x1b[B"); ui.overlayView!.handleInput(" ");
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(JSON.parse(readFileSync(join(home, "sidebar-tabs.json"), "utf8")).diff, "off");
	ui.overlayView!.handleInput("\x1b[A"); ui.overlayView!.handleInput(" "); await new Promise(resolve => setImmediate(resolve));
	ui.overlayView!.handleInput("\x1b[B"); ui.overlayView!.handleInput(" "); await new Promise(resolve => setImmediate(resolve));
	ui.overlayView!.handleInput("\x1b[A"); ui.overlayView!.handleInput("\x1b[A"); ui.overlayView!.handleInput("\x1b[A");
	ui.overlayView!.handleInput("\x1b[C");
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(JSON.parse(readFileSync(join(home, "sidebar-tabs.json"), "utf8")).main, "off");
	ui.overlayView!.handleInput("\x1b[B"); ui.overlayView!.handleInput("\x1b[C");
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(JSON.parse(readFileSync(join(home, "sidebar-tabs.json"), "utf8")).git, "off");
	assert.doesNotMatch(ui.overlayView!.render(90).join("\n"), /\[x\] Git history|\[x\] Diff/);
	ui.overlayView!.handleInput("\x1b");
	assert.match(ui.overlayView!.render(90).join("\n"), /▸\s+Configure tabs/);
	await customizeAction(ui, "Tabs: hidden");
	assert.equal(JSON.parse(readFileSync(join(home, "sidebar-tabs.json"), "utf8")).policy, "off");
	assert.doesNotMatch(ui.overlayView!.render(90).join("\n"), /Configure tabs/);
	ui.overlayView!.handleInput("\x1b"); await pending;
});

test("customize Layout carries STAT as the last destination and persists its own preference", async (t) => {
	const home = scopedDoubleEscCancelConfigHome(t);
	const { pi, commands } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home });
	const { ctx, ui, overlayReady } = fakeContext();
	const pending = commands.get("gentle:customize")!.handler("", ctx);
	await overlayReady;
	await customizeAction(ui, "Tabs: shown");
	assert.ok(findCustomizeRow(ui, "Configure tabs"));
	ui.overlayView!.handleInput("\r");
	// STAT is off for a preference written before it existed, and it is the last row.
	const frame = ui.overlayView!.render(90).join("\n");
	assert.match(frame, /STAT\s+○ on\s+● off/);
	assert.doesNotMatch(frame, /coming soon/);
	const renderedDestinations = frame.split("\n")
		.map(line => /(?:^|│)\s*(?:▸\s*)?(MAIN|GIT|TREE|PROFILE|MEM|STAT)\s+[●○›]/.exec(stripAnsi(line))?.[1])
		.filter(name => name !== undefined);
	assert.deepEqual(renderedDestinations, ["MAIN", "GIT", "TREE", "PROFILE", "MEM", "STAT"], "STAT closes the destination list");
	assert.ok(findCustomizeRow(ui, "STAT: on"));
	// focus selects the on choice without applying it; Enter applies that choice.
	ui.overlayView!.handleInput("\r");
	await new Promise(resolve => setImmediate(resolve));
	assert.match(ui.overlayView!.render(90).join("\n"), /STAT\s+● on\s+○ off/);
	const saved = JSON.parse(readFileSync(join(home, "sidebar-tabs.json"), "utf8"));
	assert.deepEqual([saved.stats, saved.mem, saved.policy], ["on", "off", "on"]);
	ui.overlayView!.handleInput("\x1b"); // Leave the nested destination settings.
	ui.overlayView!.handleInput("\x1b"); await pending;
});

test("Tabs survive fresh instances and profile changes without exposing empty production navigation", async (t) => {
	const previousStyle = cardStyle();
	const previousSurface = chromeSurface();
	const previousContent = cardContent();
	t.after(() => { setCardStyle(previousStyle); setChromeSurface(previousSurface); setCardContent(previousContent); });
	const home = scopedDoubleEscCancelConfigHome(t);
	let profile = "first";
	for (const policy of ["on", "off"] as const) {
		const setup = fakePi();
		gentleShell(setup.pi, { GENTLE_PI_CONFIG_HOME: home, GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, { activeProfile: () => profile });
		const { ctx, ui, overlayReady } = fakeContext();
		(ctx.model as { provider: string }).provider = "test";
		await fire(setup.handlers, "session_start", ctx);
		const pending = setup.commands.get("gentle:customize")!.handler("", ctx);
		await overlayReady;
		await customizeAction(ui, `Tabs: ${policy === "on" ? "shown" : "hidden"}`);
		ui.overlayView!.handleInput("\x1b"); await pending;
		profile = "second";
		const root = new VStack([{ component: { render: () => ["TRANSCRIPT"], invalidate() {} }, basis: 0, grow: 1 }]);
		const host = { mode: "fullscreen", terminal: { rows: 24, columns: 160 }, layoutRoot: root, requestRender() {} };
		// Use a distinct theme signature so this fixture does not populate the shared
		// geometry cache under the signature of another test's differently painted theme.
		const fixtureTheme = { ...plainTheme, fg: (_role: string, text: string) => `\x1b[36m${text}\x1b[39m` };
		const footer = (ui.footerFactory as (host: unknown, theme: ShellBarTheme, data: unknown) => { dispose(): void })(host, fixtureTheme,
			{ getGitBranch: () => "main", getExtensionStatuses: () => new Map(), getAvailableProviderCount: () => 1, onBranchChange: () => () => {} });
		const text = stripAnsi(renderLayoutFrame(root, 160, 24, () => {}).lines.join("\n"));
		assert.match(text, /TRANSCRIPT/);
		if (policy === "on") assert.match(text, / MAIN (?= {2}).*GIT/);
		else assert.doesNotMatch(text, / MAIN (?= {2})| GIT (?= {2})/);
		assert.doesNotMatch(text, /GIT PREVIEW|Demo only/);
		footer.dispose(); await fire(setup.handlers, "session_shutdown", ctx);
		const fresh = fakePi();
		gentleShell(fresh.pi, { GENTLE_PI_CONFIG_HOME: home }, { activeProfile: () => "third" });
		const next = fakeContext();
		const reopened = fresh.commands.get("gentle:customize")!.handler("", next.ctx);
		await next.overlayReady;
		assert.ok(findCustomizeRow(next.ui, `Tabs: ${policy === "on" ? "shown" : "hidden"}`));
		assert.match(next.ui.overlayView!.render(90).join("\n"), new RegExp(`Tabs\\s+.*● ${policy === "on" ? "shown" : "hidden"}`));
		next.ui.overlayView!.handleInput("\x1b"); await reopened;
	}
});

test("Tabs malformed policy is visible and cannot be overwritten through Customize", async (t) => {
	const home = scopedDoubleEscCancelConfigHome(t);
	const path = join(home, "sidebar-tabs.json");
	writeFileSync(path, "broken");
	const { pi, commands } = fakePi(); gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home });
	const { ctx, ui, overlayReady } = fakeContext();
	const pending = commands.get("gentle:customize")!.handler("", ctx); await overlayReady;
	assert.ok(findCustomizeRow(ui, "Tabs: shown"));
	assert.match(ui.overlayView!.render(90).join("\n"), /malformed or unreadable/i);
	assert.doesNotMatch(ui.overlayView!.render(90).join("\n"), /Configure tabs/);
	await customizeAction(ui, "Tabs: shown");
	assert.match(ui.notices.at(-1)!, /malformed or unreadable/i);
	assert.equal(readFileSync(path, "utf8"), "broken");
	ui.overlayView!.handleInput("\x1b"); await pending;
});

test("Tabs write failure reports an error and preserves the saved preference", async (t) => {
	// chmod does not make a directory unwritable on Windows, so the seam this
	// test needs cannot be built there.
	if (process.platform === "win32") { t.skip("Windows chmod cannot make a directory unwritable"); return; }
	const home = scopedDoubleEscCancelConfigHome(t);
	const path = join(home, "sidebar-tabs.json");
	writeFileSync(path, '{"schema":"gentle-pi.sidebar-tabs/v1","policy":"off"}\n');
	const original = readFileSync(path, "utf8");
	const { pi, commands } = fakePi(); gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home });
	const { ctx, ui, overlayReady } = fakeContext();
	const pending = commands.get("gentle:customize")!.handler("", ctx); await overlayReady;
	chmodSync(home, 0o500);
	try {
		// Root can bypass directory permissions; never claim EACCES in that case.
		if (process.getuid?.() === 0) { t.skip("root bypasses directory write permissions"); return; }
		await customizeAction(ui, "Tabs: shown");
		assert.match(ui.notices.at(-1)!, /EACCES|permission denied/i);
		assert.equal(readFileSync(path, "utf8"), original);
	} finally { chmodSync(home, 0o700); ui.overlayView!.handleInput("\x1b"); await pending; }
});

test("customize History rows persist prompt history capture and keep stored history", async (t) => {
	const home = scopedDoubleEscCancelConfigHome(t);
	const { pi, commands } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home });
	const { ctx, ui, overlayReady } = fakeContext();
	const pending = commands.get("gentle:customize")!.handler("", ctx);
	await overlayReady;
	assert.ok(findCustomizeRow(ui, "Prompt history capture: enable"));
	assert.match(ui.overlayView!.render(90).join("\n"), /History · 1\/1/);
	assert.match(ui.overlayView!.render(90).join("\n"), /Preview · Prompt history capture[\s\S]*preference: off · effective: off/i);
	assert.equal(existsSync(join(home, "history-capture.json")), false, "highlighting never applies");
	await customizeAction(ui, "Prompt history capture: enable");
	await new Promise<void>(resolve => setImmediate(resolve));
	assert.equal(resolveHistoryCapturePolicy({ gentlePiConfigHome: home }).policy, "on");
	assert.match(ui.notices.at(-1)!, /Prompt history capture: on\. Applies from the next prompt/i);
	assert.ok(findCustomizeRow(ui, "Prompt history capture: enable (current)"));
	assert.match(ui.overlayView!.render(90).join("\n"), /preference: on · effective: on/i);
	await customizeAction(ui, "Prompt history capture: disable");
	await new Promise<void>(resolve => setImmediate(resolve));
	assert.equal(resolveHistoryCapturePolicy({ gentlePiConfigHome: home }).policy, "off");
	assert.match(ui.notices.at(-1)!, /stored history is kept/i);
	ui.overlayView!.handleInput("\x1b"); await pending;
});

test("customize Notifications rows persist the TPS usage notification toggle", async (t) => {
	const home = scopedDoubleEscCancelConfigHome(t);
	const { pi, commands } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home });
	const { ctx, ui, overlayReady } = fakeContext();
	const pending = commands.get("gentle:customize")!.handler("", ctx);
	await overlayReady;
	// Missing policy file: enabled is the default, so OFF is offered and nothing is written yet.
	assert.ok(findCustomizeRow(ui, "TPS usage notification: OFF"));
	assert.equal(existsSync(join(home, "tps.json")), false, "highlighting never applies");
	await customizeAction(ui, "TPS usage notification: OFF");
	await new Promise<void>(resolve => setImmediate(resolve));
	assert.equal(resolveTpsSettings({ gentlePiConfigHome: home }).settings.enabled, false);
	assert.match(ui.notices.at(-1)!, /TPS usage notification: off/i);
	assert.ok(findCustomizeRow(ui, "TPS usage notification: OFF (current)"));
	await customizeAction(ui, "TPS usage notification: ON");
	await new Promise<void>(resolve => setImmediate(resolve));
	assert.equal(resolveTpsSettings({ gentlePiConfigHome: home }).settings.enabled, true);
	assert.match(ui.notices.at(-1)!, /TPS usage notification: on/i);
	ui.overlayView!.handleInput("\x1b"); await pending;
});

test("customize Layout offers explicit task summary choices without saving on navigation", async (t) => {
	const home = scopedDoubleEscCancelConfigHome(t);
	const { pi, commands } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home });
	const { ctx, ui, overlayReady } = fakeContext();
	const pending = commands.get("gentle:customize")!.handler("", ctx);
	await overlayReady;
	try {
		assert.ok(findCustomizeRow(ui, "Task summary: on (current)"));
		assert.ok(findCustomizeRow(ui, "Task summary: off"));
		const frame = ui.overlayView!.render(180).join("\n");
		assert.match(frame, /Layout ·/);
		assert.match(frame, /Task summary\s+● on\s+› off/);
		assert.match(frame, /task summary published to terminal tools/i);
		ui.overlayView!.handleInput("\x1b[D");
		ui.overlayView!.handleInput("\x1b[C");
		await new Promise<void>(resolve => setImmediate(resolve));
		assert.equal(existsSync(join(home, "herdr-task-summary.json")), false);
	} finally { ui.closeOverlay?.(); await pending; }
});

test("customize task summary persists only enabled then emits once per choice for the same home", async (t) => {
	const home = scopedDoubleEscCancelConfigHome(t);
	const options = { gentlePiConfigHome: home };
	writeHerdrTaskSummarySettings({ enabled: true, summaryColor: "success", continuationColor: "warning" }, options);
	const { pi, commands } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home });
	const events: unknown[] = [];
	const saved: boolean[] = [];
	pi.events.on(HERDR_TASK_SUMMARY_CHANGED, payload => {
		events.push(payload);
		saved.push(resolveHerdrTaskSummarySettings(options).settings.enabled);
	});
	const { ctx, ui, overlayReady } = fakeContext();
	const pending = commands.get("gentle:customize")!.handler("", ctx);
	await overlayReady;
	try {
		for (const enabled of [false, true]) {
			await customizeAction(ui, `Task summary: ${enabled ? "on" : "off"}`);
			assert.deepEqual(resolveHerdrTaskSummarySettings(options).settings, { enabled, summaryColor: "success", continuationColor: "warning" });
			assert.ok(findCustomizeRow(ui, `Task summary: ${enabled ? "on" : "off"} (current)`));
			assert.match(ui.notices.at(-1)!, /applies now.*active-task summary published to terminal tools/i);
		}
		assert.deepEqual(events, [{ configHome: home }, { configHome: home }]);
		assert.deepEqual(saved, [false, true], "each listener sees the completed write");
		assert.equal(existsSync(join(home, "visual-customization.json")), false);
	} finally { ui.closeOverlay?.(); await pending; }
});

for (const [kind, bytes] of [["malformed", "{"], ["unreadable oversized", " ".repeat(4097)]] as const) {
	test(`customize task summary refuses ${kind} storage without events or overwritten bytes`, async (t) => {
		const home = scopedDoubleEscCancelConfigHome(t);
		const file = join(home, "herdr-task-summary.json");
		const { pi, commands } = fakePi();
		gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home });
		let events = 0;
		pi.events.on(HERDR_TASK_SUMMARY_CHANGED, () => { events++; });
		const { ctx, ui, overlayReady } = fakeContext();
		const notices: Array<{ message: string; type: unknown }> = [];
		const notify = ctx.ui.notify.bind(ctx.ui);
		ctx.ui.notify = (message, type) => { notices.push({ message, type }); notify(message, type); };
		const pending = commands.get("gentle:customize")!.handler("", ctx);
		await overlayReady;
		try {
			// Re-read at activation: a file can become invalid while the card is open.
			writeFileSync(file, bytes);
			await customizeAction(ui, "Task summary: off");
			assert.match(notices.at(-1)!.message, /malformed or unreadable task summary preference/i);
			assert.equal(notices.at(-1)!.type, "error");
			assert.equal(events, 0);
			assert.equal(readFileSync(file, "utf8"), bytes);
		} finally { ui.closeOverlay?.(); await pending; }
	});
}

test("customize task summary leaves the previous Layout controls working independently", async (t) => {
	const home = scopedDoubleEscCancelConfigHome(t);
	const { pi, commands } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home });
	const { ctx, ui, overlayReady } = fakeContext();
	const pending = commands.get("gentle:customize")!.handler("", ctx);
	await overlayReady;
	try {
		assert.ok(findCustomizeRow(ui, "Task summary: off"));
		for (const label of ["Preset: Light", "Status placement: bottom", "Header placement: split", "Density: compact", "Surface: tinted"]) await customizeAction(ui, label);
		const settings = resolveVisualSettings({ gentlePiConfigHome: home }).settings;
		assert.equal(settings.statusPlacement, "bottom");
		assert.equal(settings.headerPlacement, "split");
		assert.equal(settings.density, "compact");
		assert.equal(settings.surface, "tinted");
		assert.equal(existsSync(join(home, "herdr-task-summary.json")), false);
	} finally { ui.closeOverlay?.(); await pending; }
});

test("customize Cards rows persist the card style and switch live conversation cards", async (t) => {
	const home = scopedDoubleEscCancelConfigHome(t);
	const found = cardStyle();
	t.after(() => setCardStyle(found));
	const { pi, commands } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home });
	assert.equal(cardStyle(), CARD_STYLE.FLOAT, "no preference file means float");
	const { ctx, ui, overlayReady } = fakeContext();
	const pending = commands.get("gentle:customize")!.handler("", ctx);
	await overlayReady;
	assert.ok(findCustomizeRow(ui, "Card style: float (current)"));
	assert.match(ui.overlayView!.render(90).join("\n"), /Cards · 1\/2/, "Card style and Card content are one line each");
	assert.match(ui.overlayView!.render(90).join("\n"), /Card style\s+○ neon\s+● float/);
	assert.ok(findCustomizeRow(ui, "Card style: neon"));
	assert.ok(ui.overlayView!.render(90).some((line) => /Card style\s+› neon\s+● float/.test(line)), "the cursor is on neon, but float stays current without a saved preference");
	assert.equal(existsSync(join(home, "card-style.json")), false, "highlighting never applies");
	const requestRender = fakeTui.requestRender;
	let renders = 0;
	fakeTui.requestRender = () => { renders++; };
	try {
		await customizeAction(ui, "Card style: neon");
	} finally {
		fakeTui.requestRender = requestRender;
	}
	assert.equal(resolveCardStyle({ gentlePiConfigHome: home }).style, "neon");
	assert.equal(cardStyle(), CARD_STYLE.NEON, "the live slot follows the choice");
	assert.ok(renders > 0, "conversation cards redraw");
	assert.match(ui.notices.at(-1)!, /Card style: neon/);
	assert.ok(findCustomizeRow(ui, "Card style: neon (current)"));
	assert.ok(findCustomizeRow(ui, "Card style: float"));
	await customizeAction(ui, "Card style: float");
	assert.equal(resolveCardStyle({ gentlePiConfigHome: home }).style, "float");
	assert.equal(cardStyle(), CARD_STYLE.FLOAT);
	ui.overlayView!.handleInput("\x1b"); await pending;
});

test("customize Cards rows persist the card content level and switch the live quiet tools", async (t) => {
	const home = scopedDoubleEscCancelConfigHome(t);
	const previous = cardContent();
	t.after(() => setCardContent(previous));
	const { pi, commands } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home });
	assert.equal(cardContent(), CARD_CONTENT.MINIMAL, "no preference file means minimal, the default");
	const { ctx, ui, overlayReady } = fakeContext();
	const pending = commands.get("gentle:customize")!.handler("", ctx);
	await overlayReady;
	assert.ok(findCustomizeRow(ui, "Card content: minimal (current)"));
	assert.ok(findCustomizeRow(ui, "Card content: default"));
	assert.equal(existsSync(join(home, "card-content.json")), false, "highlighting never applies");
	await customizeAction(ui, "Card content: default");
	await new Promise<void>(resolve => setImmediate(resolve));
	assert.equal(resolveCardContent({ gentlePiConfigHome: home }).content, "default");
	assert.equal(cardContent(), CARD_CONTENT.DEFAULT, "the live slot follows the choice");
	assert.match(ui.notices.at(-1)!, /Card content: default/);
	assert.ok(findCustomizeRow(ui, "Card content: default (current)"));
	assert.ok(findCustomizeRow(ui, "Card content: minimal"));
	await customizeAction(ui, "Card content: minimal");
	assert.equal(resolveCardContent({ gentlePiConfigHome: home }).content, "minimal");
	assert.equal(cardContent(), CARD_CONTENT.MINIMAL);
	ui.overlayView!.handleInput("\x1b"); await pending;
});

test("T3 live style Cards action refreshes cached TODO and Status in both directions while the wide chrome stays", async (t) => {
	const home = scopedDoubleEscCancelConfigHome(t);
	const previous = cardStyle();
	t.after(() => setCardStyle(previous));
	writeCardStyle(CARD_STYLE.NEON, { gentlePiConfigHome: home });
	writeVisualSettings({ ...DEFAULT_VISUAL_SETTINGS, headerPlacement: "split" }, { gentlePiConfigHome: home });
	const { pi, handlers, commands } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home }, { activeProfile: () => "team" });
	const { ctx, ui, overlayReady } = fakeContext();
	await fire(handlers, "session_start", ctx);
	const painted = { ...plainTheme, strikethrough: (text: string) => text, bg: (_role: string, text: string) => `\x1b[44m${text}\x1b[49m` };
	(ctx.ui as unknown as MutablePromptThemeHost).theme = painted as unknown as typeof ctx.ui.theme;
	const node = Symbol.for("@earendil-works/pi-tui/layout-node");
	const root = { render: () => ["transcript"], invalidate() {}, [node]: () => ({ type: "vstack", entries: [] }) };
	let hostRenders = 0;
	let ready = false;
	const tui = { mode: "fullscreen", terminal: { rows: 40, columns: 160 }, layoutRoot: root, requestRender() { hostRenders++; if (ready) paint(); } };
	const factory = ui.footerFactory as (tui: unknown, theme: ShellBarTheme, data: unknown) => { render(width: number): string[]; dispose(): void };
	const footer = factory(tui, painted, { getGitBranch: () => "main", getExtensionStatuses: () => new Map(), getAvailableProviderCount: () => 1, onBranchChange: () => () => {} });
	const editorFactory = ui.editorFactory as (tui: unknown, theme: unknown, keys: unknown) => GentlePromptEditor;
	const editor = editorFactory(tui, editorTheme, fakeKeybindings);
	t.after(() => { ready = false; ui.closeOverlay?.(); editor.dispose(); footer.dispose(); });
	let statusRenders = 0;
	const status = sidebarState(tui as unknown as TUI).parts.get("footer")!;
	const renderStatus = status.render.bind(status);
	status.render = (width) => { statusRenders++; return renderStatus(width); };
	let todoRenders = 0;
	sidebarPart(tui as unknown as TUI, "todo", { render: () => [], invalidate() {} }, {
		render(width) {
			todoRenders++;
			return renderTodoCard({ tasks: [{ id: 1, title: "Cached task", status: "pending" }], nextId: 2, updatedTurn: 0 }, painted, width, { scrollable: true, collapsed: false, staleTurns: 0 });
		}, invalidate() {},
	});
	let frame = { header: "", rail: "", prompt: "" };
	function paint() {
		const layout = root[node]() as unknown as { entries: { component: { render(width: number): string[]; [node](): { entries: { component: { render(width: number): string[] } }[] } } }[] };
		frame = {
			header: layout.entries[0].component.render(160).join("\n"),
			rail: layout.entries[1].component[node]().entries[1].component.render(50).join("\n"),
			prompt: editor.render(100).join("\n"),
		};
	}
	ready = true;
	paint();
	assert.equal(todoRenders, 1);
	assert.match(frame.rail, /Cached task/);
	// The wide chrome: the title row on top and one status bar row as the last layout entry.
	const wide = root[node]() as unknown as { entries: { component: { render(width: number): string[] } }[] };
	assert.equal(wide.entries.length, 3, "title row, transcript with the rail, status bar");
	const [titleAbove, titleRow, titleBelow] = stripAnsi(frame.header).split("\n");
	assert.match(titleRow!, /^ ✿ repo  \/repo .*Release notes $/, "the title row keeps the session; the profile rides the status bar");
	assert.equal(titleAbove!.trim() + titleBelow!.trim(), "", "comfortable centers the title row between two margin rows");
	const [statusMargin, statusRow, statusBelow] = stripAnsi(wide.entries[2]!.component.render(160).join("\n")).split("\n");
	assert.equal(statusMargin!.trim() + statusBelow!.trim(), "", "and the status bar too");
	assert.match(statusRow!, /^ main .*ctx .*usage/);
	const neon = { ...frame };
	paint();
	assert.equal(todoRenders, 1, "unchanged frame uses cached TODO");
	const pending = commands.get("gentle:customize")!.handler("", ctx);
	await overlayReady;
	let overlayRenders = 0;
	t.mock.method(fakeTui, "requestRender", () => { overlayRenders++; });
	for (const style of [CARD_STYLE.FLOAT, CARD_STYLE.NEON]) {
		const before = { ...frame };
		const beforeHost = hostRenders;
		const beforeTodo = todoRenders;
		const beforeStatus = statusRenders;
		const beforeOverlay = overlayRenders;
		await customizeAction(ui, `Card style: ${style}`);
		assert.equal(resolveCardStyle({ gentlePiConfigHome: home }).style, style);
		assert.equal(cardStyle(), style);
		assert.ok(hostRenders > beforeHost, "action requests the main render without another state change");
		assert.ok(overlayRenders > beforeOverlay, "customize redraws too");
		assert.equal(todoRenders, beforeTodo + 1, "revision invalidation refreshes digest-less TODO");
		assert.equal(statusRenders, beforeStatus + 1, "live style digest refreshes cached Status");
		assert.notEqual(frame.rail, before.rail, "rail changes immediately");
		// The wide chrome's title row and panel editor are not cards: no card style changes them.
		assert.equal(frame.header, before.header, "the title row is the same in every card style");
		assert.equal(frame.prompt, before.prompt, "the panel editor is the same in every card style");
		assert.match(ui.notices.at(-1)!, /Conversation cards and shell chrome redraw now/);
		assert.match(ui.overlayView!.render(90).join("\n"), /prompt|shell chrome/i);
		const rendered = { ...frame };
		paint();
		assert.equal(todoRenders, beforeTodo + 1, "next unchanged render reuses TODO");
		assert.equal(statusRenders, beforeStatus + 1, "next unchanged render reuses Status");
		assert.deepEqual(frame, rendered);
	}
	assert.deepEqual(frame, neon, "returning to neon restores approved bytes");
	ui.overlayView!.handleInput("\x1b"); await pending;
});

test("T3 live style failed persistence leaves live style and sidebar revision unchanged", async (t) => {
	const home = scopedDoubleEscCancelConfigHome(t);
	const previous = cardStyle();
	t.after(() => setCardStyle(previous));
	writeCardStyle(CARD_STYLE.NEON, { gentlePiConfigHome: home });
	const { pi, handlers, commands } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home }, { activeProfile: () => "team" });
	const { ctx, ui, overlayReady } = fakeContext();
	await fire(handlers, "session_start", ctx);
	let renders = 0;
	const tui = { terminal: { rows: 40, columns: 160 }, requestRender() { renders++; } };
	const factory = ui.footerFactory as (tui: unknown, theme: ShellBarTheme, data: unknown) => { dispose(): void };
	const footer = factory(tui, plainTheme, { getGitBranch: () => "main", getExtensionStatuses: () => new Map(), getAvailableProviderCount: () => 1, onBranchChange: () => () => {} });
	t.after(() => footer.dispose());
	const pending = commands.get("gentle:customize")!.handler("", ctx);
	await overlayReady;
	writeFileSync(join(home, "card-style.json"), "{");
	const cache = Symbol.for("gentle-pi.experimental-sidebar.cache");
	const revision = () => (tui.terminal as unknown as Record<symbol, { revision: number }>)[cache]?.revision;
	const beforeRevision = revision();
	const beforeRenders = renders;
	await customizeAction(ui, "Card style: float");
	assert.match(ui.notices.at(-1)!, /Cannot update malformed or unreadable card style preference/);
	assert.equal(readFileSync(join(home, "card-style.json"), "utf8"), "{");
	assert.equal(cardStyle(), CARD_STYLE.NEON);
	assert.equal(revision(), beforeRevision, "failed save cannot invalidate the sidebar");
	assert.equal(renders, beforeRenders, "failed save cannot request a main redraw");
	ui.overlayView!.handleInput("\x1b"); await pending;
});

test("the saved card style applies at startup and on every session start", async (t) => {
	const home = scopedDoubleEscCancelConfigHome(t);
	const found = cardStyle();
	t.after(() => setCardStyle(found));
	writeCardStyle("neon", { gentlePiConfigHome: home });
	const { pi, handlers } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home });
	assert.equal(cardStyle(), CARD_STYLE.NEON);
	writeCardStyle("float", { gentlePiConfigHome: home });
	const { ctx } = fakeContext({ hasUI: false });
	for (const handler of handlers.get("session_start") ?? []) await handler({}, ctx);
	assert.equal(cardStyle(), CARD_STYLE.FLOAT);
});

test("the saved card content applies at startup and on every session start", async (t) => {
	const home = scopedDoubleEscCancelConfigHome(t);
	const found = cardContent();
	t.after(() => setCardContent(found));
	writeCardContent("minimal", { gentlePiConfigHome: home });
	const { pi, handlers } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home });
	assert.equal(cardContent(), CARD_CONTENT.MINIMAL);
	writeCardContent("default", { gentlePiConfigHome: home });
	const { ctx } = fakeContext({ hasUI: false });
	for (const handler of handlers.get("session_start") ?? []) await handler({}, ctx);
	assert.equal(cardContent(), CARD_CONTENT.DEFAULT);
});

test("customize Cards rows refuse to overwrite a malformed preference", async (t) => {
	const home = scopedDoubleEscCancelConfigHome(t);
	const found = cardStyle();
	t.after(() => setCardStyle(found));
	writeFileSync(join(home, "card-style.json"), "{");
	const { pi, commands } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home });
	const { ctx, ui, overlayReady } = fakeContext();
	const pending = commands.get("gentle:customize")!.handler("", ctx);
	await overlayReady;
	assert.ok(findCustomizeRow(ui, "Card style: float"));
	assert.match(ui.overlayView!.render(90).join("\n"), /malformed or unreadable file/i);
	ui.overlayView!.handleInput("\r");
	for (let attempt = 0; attempt < 100 && !ui.notices.some(n => /malformed or unreadable card style/i.test(n)); attempt++) await new Promise<void>((resolve) => setTimeout(resolve, 5));
	assert.ok(ui.notices.some(n => /Cannot update malformed or unreadable card style preference/i.test(n)), ui.notices.join("\n"));
	assert.equal(readFileSync(join(home, "card-style.json"), "utf8"), "{");
	assert.equal(cardStyle(), CARD_STYLE.FLOAT);
	ui.overlayView!.handleInput("\x1b"); await pending;
});

test("customize History rows show when GENTLE_PI_HISTORY_CAPTURE overrides the saved preference", async (t) => {
	const home = scopedDoubleEscCancelConfigHome(t);
	writeHistoryCapturePolicy("on", { gentlePiConfigHome: home });
	const { pi, commands } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home, GENTLE_PI_HISTORY_CAPTURE: " Off " });
	const { ctx, ui, overlayReady } = fakeContext();
	const pending = commands.get("gentle:customize")!.handler("", ctx);
	await overlayReady;
	assert.ok(findCustomizeRow(ui, "Prompt history capture: enable (current) · env override"));
	assert.match(ui.overlayView!.render(90).join("\n"), /preference: on · effective: off · GENTLE_PI_HISTORY_CAPTURE overrides/i);
	await customizeAction(ui, "Prompt history capture: disable");
	await new Promise<void>(resolve => setImmediate(resolve));
	// The choice is still saved for when the env stops forcing a value.
	assert.equal(resolveHistoryCapturePolicy({ gentlePiConfigHome: home }).policy, "off");
	await customizeAction(ui, "Prompt history capture: enable");
	await new Promise<void>(resolve => setImmediate(resolve));
	assert.equal(resolveHistoryCapturePolicy({ gentlePiConfigHome: home }).policy, "on");
	assert.match(ui.notices.at(-1)!, /GENTLE_PI_HISTORY_CAPTURE=off overrides it; capture stays off/i);
	ui.overlayView!.handleInput("\x1b"); await pending;
});

test("customize History rows refuse to overwrite a malformed preference and report it", async (t) => {
	const home = scopedDoubleEscCancelConfigHome(t);
	writeFileSync(join(home, "history-capture.json"), "{");
	const { pi, commands } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home });
	const { ctx, ui, overlayReady } = fakeContext();
	const pending = commands.get("gentle:customize")!.handler("", ctx);
	await overlayReady;
	assert.ok(findCustomizeRow(ui, "Prompt history capture: enable"));
	assert.match(ui.overlayView!.render(90).join("\n"), /preference: off · effective: off · malformed or unreadable file/i);
	ui.overlayView!.handleInput("\r");
	for (let attempt = 0; attempt < 100 && !ui.notices.some(n => /malformed or unreadable history capture/i.test(n)); attempt++) await new Promise<void>((resolve) => setTimeout(resolve, 5));
	assert.ok(ui.notices.some(n => /Cannot update malformed or unreadable history capture preference/i.test(n)), ui.notices.join("\n"));
	assert.equal(readFileSync(join(home, "history-capture.json"), "utf8"), "{");
	ui.overlayView!.handleInput("\x1b"); await pending;
});

test("external Vim preference change while customize is open never implies a compatibility failure", async (t) => {
	const home = scopedDoubleEscCancelConfigHome(t);
	const { pi, handlers, commands } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home }, { vimRuntimeVersion: () => INSTALLED_PI });
	const { ctx, ui, overlayReady } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers);
	try {
		const pending = commands.get("gentle:customize")!.handler("", ctx);
		await overlayReady;
		assert.ok(findCustomizeRow(ui, "Vim: enable"));
		writeVimPolicy("on", { gentlePiConfigHome: home }); // Another session changes the global preference.
		assert.equal(editor.effectiveVimPolicy, "off");
		const preview = ui.overlayView!.render(90).join("\n");
		assert.match(preview, /preference: on.*effective: off/i);
		assert.doesNotMatch(preview, /compatibility rejected|unsupported/i);
		await commands.get("gentle:vim")!.handler("status", ctx);
		assert.equal(editor.effectiveVimPolicy, "on");
		assert.doesNotMatch(ui.notices.at(-1)!, /compatibility rejected|unsupported/i);
		ui.overlayView!.handleInput("\x1b"); await pending;
	} finally { editor.dispose(); }
});

test("customize updates live Vim prompt and reports unsupported effective state without attributing its cause", async (t) => {
	for (const version of [INSTALLED_PI, "unsupported"]) {
		const home = scopedDoubleEscCancelConfigHome(t);
		const { pi, handlers, commands } = fakePi();
		gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home }, { vimRuntimeVersion: () => version });
		const { ctx, ui, overlayReady } = fakeContext();
		const editor = installedPrompt(ctx, ui, handlers);
		try {
			const pending = commands.get("gentle:customize")!.handler("", ctx); await overlayReady;
			await customizeAction(ui, "Vim: enable");
			await new Promise<void>(resolve => setImmediate(resolve));
			assert.equal(editor.effectiveVimPolicy, version === "unsupported" ? "off" : "on");
			assert.match(ui.notices.at(-1)!, version === "unsupported" ? /Effective prompt: off; saved preference and prompt differ; ordinary editing remains active/i : /Prompt applies now/i);
			assert.ok(findCustomizeRow(ui, "Vim: enable"));
			assert.match(ui.overlayView!.render(90).join("\n"), version === "unsupported" ? /preference: on.*effective: off.*preference and prompt differ/i : /preference: on.*effective: on/i);
			await customizeAction(ui, "Vim: disable");
			assert.equal(editor.effectiveVimPolicy, "off");
			ui.overlayView!.handleInput("\x1b"); await pending;
		} finally { editor.dispose(); }
	}
});

test("customize Vim reports a persistence error without changing the live prompt", async (t) => {
	const home = scopedDoubleEscCancelConfigHome(t);
	const { pi, handlers, commands } = fakePi(); gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home });
	const { ctx, ui, overlayReady } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers);
	const pending = commands.get("gentle:customize")!.handler("", ctx); await overlayReady;
	chmodSync(home, 0o500);
	try {
		await customizeAction(ui, "Vim: enable");
		assert.match(ui.notices.at(-1)!, /Customization:/);
		assert.equal(editor.effectiveVimPolicy, "off");
		assert.equal(resolveVimPolicy({ gentlePiConfigHome: home }).policy, "off");
	} finally {
		chmodSync(home, 0o700);
		ui.overlayView!.handleInput("\x1b"); await pending;
		editor.dispose();
	}
});

test("customize Vim refuses malformed or unreadable policy without false success", async (t) => {
	const home = scopedDoubleEscCancelConfigHome(t);
	const path = join(home, "vim.json");
	writeFileSync(path, "invalid");
	const { pi, commands } = fakePi(); gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home });
	const { ctx, ui, overlayReady } = fakeContext();
	const pending = commands.get("gentle:customize")!.handler("", ctx); await overlayReady;
	assert.ok(findCustomizeRow(ui, "Vim: enable"));
	assert.match(ui.overlayView!.render(90).join("\n"), /malformed or unreadable/i);
	await customizeAction(ui, "Vim: enable");
	assert.equal(readFileSync(path, "utf8"), "invalid");
	assert.match(ui.notices.at(-1)!, /malformed or unreadable/i);
	rmSync(path); mkdirSync(path);
	assert.ok(findCustomizeRow(ui, "Vim: disable"));
	assert.match(ui.overlayView!.render(90).join("\n"), /malformed or unreadable/i);
	await customizeAction(ui, "Vim: disable");
	assert.match(ui.notices.at(-1)!, /malformed or unreadable/i);
	assert.equal(resolveVimPolicy({ gentlePiConfigHome: home }).malformed, true);
	ui.overlayView!.handleInput("\x1b"); await pending;
});

test("customize command updates displayed settings and applies layout immediately", async (t) => {
	const home = scopedDoubleEscCancelConfigHome(t);
	const { pi, commands } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home });
	const { ctx, ui, overlayReady } = fakeContext();
	const pending = commands.get("gentle:customize")!.handler("", ctx);
	await overlayReady;
	assert.match(ui.overlayView!.render(90).join("\n"), /Animations\s+● quality/);
	await customizeAction(ui, "Animations: performance");
	assert.equal(resolveAnimationPolicy({ gentlePiConfigHome: home }).policy, "performance");
	assert.match(ui.overlayView!.render(90).join("\n"), /Animations\s+○ quality\s+● performance/);
	assert.match(ui.notices.at(-1)!, /Prompt applies now.*banner.*next startup/i);
	await customizeAction(ui, "Banner rose: off");
	assert.equal((await readBannerConfig(home)).showRose, false);
	assert.match(ui.overlayView!.render(90).join("\n"), /Banner rose\s+○ on\s+● off/);
	assert.match(ui.notices.at(-1)!, /next startup/i);
	await customizeAction(ui, "Status placement: hidden");
	assert.equal(resolveVisualSettings({ gentlePiConfigHome: home }).settings.statusPlacement, "hidden");
	assert.match(ui.overlayView!.render(90).join("\n"), /Status\s+○ auto\s+○ right\s+○ bottom\s+● hidden/);
	assert.match(ui.notices.at(-1)!, /saved and applied/);
	ui.overlayView!.handleInput("\x1b");
	await pending;
});

test("below-input header remains a fullscreen widget without the rail and follows live placement", async (t) => {
	const home = scopedDoubleEscCancelConfigHome(t);
	const { pi, handlers, commands } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home });
	const { ctx, ui, overlayReady } = fakeContext();
	await fire(handlers, "session_start", ctx);
	const tui = { mode: "fullscreen", terminal: { rows: 40, columns: 180 }, requestRender() {} };
	const footer = (ui.footerFactory as (tui: unknown, theme: ShellBarTheme, data: unknown) => { dispose(): void })(tui, plainTheme, {
		getGitBranch: () => "main", getExtensionStatuses: () => new Map(), getAvailableProviderCount: () => 1, onBranchChange: () => () => {},
	});
	try {
		const widget = ui.widgets.get("gentle-shell-below-input-header") as (tui: unknown, theme: ShellBarTheme) => { render(width: number): string[] };
		assert.deepEqual(widget(tui, plainTheme).render(180), []);
		const pending = commands.get("gentle:customize")!.handler("", ctx);
		await overlayReady;
		await customizeAction(ui, "Header placement: below-input");
		assert.match(widget(tui, plainTheme).render(180).join("\n"), /Gentle Shell/);
		assert.equal(widget(tui, plainTheme).render(180).length, 2);
		tui.mode = "regular";
		assert.deepEqual(widget(tui, plainTheme).render(180), []);
		ui.overlayView!.handleInput("\x1b");
		await pending;
	} finally { footer.dispose(); }
});

test("narrow fullscreen with a below-input header shows only the bottom bar, carrying the header's data without extension statuses", async (t) => {
	const home = scopedDoubleEscCancelConfigHome(t);
	const { pi, handlers, commands } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home });
	const { ctx, ui, overlayReady } = fakeContext();
	await fire(handlers, "session_start", ctx);
	const tui = { mode: "fullscreen", terminal: { rows: 40, columns: 100 }, requestRender() {} };
	const footer = (ui.footerFactory as (tui: unknown, theme: ShellBarTheme, data: unknown) => { render(width: number): string[]; dispose(): void })(tui, plainTheme, {
		getGitBranch: () => "main", getExtensionStatuses: () => new Map([["mcp", "MCP: 2 servers"]]), getAvailableProviderCount: () => 1, onBranchChange: () => () => {},
	});
	try {
		const widget = ui.widgets.get("gentle-shell-below-input-header") as (tui: unknown, theme: ShellBarTheme) => { render(width: number): string[] };
		const topBottom = footer.render(100);
		assert.equal(topBottom.length, 1, "top placement keeps the compact bar contract");
		assert.match(topBottom[0]!, /gentle shell/);
		const pending = commands.get("gentle:customize")!.handler("", ctx);
		await overlayReady;
		await customizeAction(ui, "Header placement: below-input");
		assert.deepEqual(widget(tui, plainTheme).render(100), [], "no second status row below the input at narrow width");
		const narrow = footer.render(100);
		assert.equal(narrow.length, 1, "integrations live only in the rail");
		assert.match(narrow[0]!, /Gentle Shell/, "bottom-only bar reuses the header row");
		assert.match(narrow[0]!, /ctx .* 45%/);
		assert.match(narrow[0]!, /\$0\.000 sub/);
		assert.match(narrow[0]!, /usage/);
		assert.doesNotMatch(narrow.join("\n"), /MCP: 2 servers/, "no extension statuses in the bottom bar");
		assert.ok(narrow.every((line) => visibleWidth(line) <= 100));
		for (const width of [60, 80]) {
			tui.terminal.columns = width;
			const mobile = footer.render(width);
			assert.match(mobile[0]!, /ctx/, `${width} keeps context before location`);
			assert.ok(mobile.every((line) => visibleWidth(line) <= width));
		}
		tui.terminal.columns = 180;
		assert.equal(widget(tui, plainTheme).render(180).length, 2, "wide keeps the below-input header");
		assert.match(footer.render(180).join("\n"), /gentle shell/, "wide keeps the compact bottom bar");
		tui.terminal.columns = 100;
		await customizeAction(ui, "Status placement: hidden");
		assert.deepEqual(footer.render(100), [], "hidden never paints a bottom bar");
		assert.equal(widget(tui, plainTheme).render(100).length, 3, "with no bottom bar the below-input header stays, centered between its margin rows");
		tui.mode = "regular";
		await customizeAction(ui, "Status placement: bottom");
		assert.equal(footer.render(100).length, 1, "regular mode keeps the compact bar");
		ui.overlayView!.handleInput("\x1b");
		await pending;
	} finally { footer.dispose(); }
});

test("T4d unified float footer uses one live owner and restores legacy Changes on transitions", async (t) => {
	const previous = cardStyle();
	t.after(() => setCardStyle(previous));
	const home = scopedDoubleEscCancelConfigHome(t);
	writeCardStyle("float", { gentlePiConfigHome: home });
	// The painted float group is the tinted surface's.
	writeVisualSettings({ ...resolveVisualSettings({ gentlePiConfigHome: home }).settings, headerPlacement: "below-input", surface: "tinted" }, { gentlePiConfigHome: home });
	const { pi, handlers, commands } = fakePi([{ numstat: "2\t0\tlib/live.ts\n", porcelain: " M lib/live.ts\0" }, { numstat: "3\t0\tlib/live.ts\n", porcelain: " M lib/live.ts\0" }]);
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home });
	const { ctx, ui, overlayReady } = fakeContext();
	await fire(handlers, "session_start", ctx);
	const tui = { mode: "fullscreen", terminal: { rows: 40, columns: 139 }, requestRender() {} };
	const bg = "\x1b[48;5;22m";
	let hasBackground = true;
	const theme = { ...plainTheme, bg: (_role: string, text: string) => hasBackground ? `${bg}${text}\x1b[49m` : text, getBgAnsi: () => hasBackground ? bg : "" };
	const statuses = new Map([["mcp", "MCP ready"]]);
	const footer = (ui.footerFactory as (tui: unknown, theme: ShellBarTheme, data: unknown) => SidebarRail & { dispose(): void })(tui, theme, {
		getGitBranch: () => "main", getExtensionStatuses: () => statuses, getAvailableProviderCount: () => 1, onBranchChange: () => () => {},
	});
	const widget = (key: string) => (ui.widgets.get(key) as (tui: unknown, theme: ShellBarTheme) => SidebarRail)(tui, theme);
	const header = widget("gentle-shell-below-input-header");
	const state = sidebarState(tui as unknown as TUI);
	const click = (x: number, y: number, width: number): TuiMouseEvent => ({ type: "click", button: "left", x, y, screenX: x, screenY: y, width, height: 6, shift: false, alt: false, ctrl: false } as TuiMouseEvent);
	try {
		const withoutChanges = footer.render(139);
		assert.equal(withoutChanges.length, 4, "the edge, padding, header row and padding; statuses stay in the rail");
		assert.deepEqual(header.render(139), []);
		const initialUsageX = stripAnsi(withoutChanges[2]!).indexOf("usage");
		assert.equal(footer.handleMouse?.(click(initialUsageX, 3, 139)), undefined);
		assert.equal(footer.handleMouse?.(click(initialUsageX, 2, 139))?.handled, true);
		ui.closeOverlay?.();
		await fire(handlers, "agent_end", ctx);
		await changesSettled();
		const changes = widget("gentle-shell-changes");
		for (const width of [139, 140, 240]) {
			tui.terminal.columns = width;
			const rows = footer.render(width);
			assert.equal(rows.length, 5, "edge, padding, Changes, header row and padding; statuses stay in the rail");
			assert.match(stripAnsi(rows[2]!), /1 file · \+2 −0/);
			assert.match(stripAnsi(rows[3]!), /Gentle Shell/);
			assert.doesNotMatch(stripAnsi(rows.join("\n")), /MCP ready/);
			assert.ok(rows.slice(1).every((row) => row.startsWith(bg)));
			assert.deepEqual(changes.render(width), []);
			assert.deepEqual(header.render(width), []);
			const usageX = stripAnsi(rows[3]!).indexOf("usage");
			assert.ok(usageX > 0);
			assert.equal(footer.handleMouse?.(click(usageX, 2, width)), undefined);
			assert.equal(footer.handleMouse?.(click(usageX, 3, width))?.handled, true);
			ui.closeOverlay?.();
		}
		const railHeader = state.parts.get("header")!;
		const digest = railHeader.digest!();
		statuses.set("mcp", "MCP updated");
		assert.notEqual(railHeader.digest!(), digest, "live status changes update the grouped digest");
		const statusDigest = railHeader.digest!();
		await fire(handlers, "agent_end", ctx);
		await changesSettled();
		assert.notEqual(railHeader.digest!(), statusDigest, "Git changes update the grouped digest");
		assert.match(stripAnsi(footer.render(240).join("\n")), /\+3 −0/);
		assert.doesNotMatch(stripAnsi(footer.render(240).join("\n")), /MCP updated/, "statuses stay in the rail");
		state.active = true;
		state.ownsHost = () => true;
		assert.deepEqual(footer.render(240), [], "the below-input header follows the prompt, so the suppressed footer adds no exterior row");
		assert.deepEqual(footer.render(9), [], "narrow fallback does not add spacing");
		hasBackground = false;
		assert.deepEqual(footer.render(240), [], "missing background retains the legacy dock");
		hasBackground = true;
		setCardStyle(CARD_STYLE.NEON);
		assert.deepEqual(footer.render(240), [], "neon retains the legacy dock");
		setCardStyle(CARD_STYLE.FLOAT);
		// Beside the rail the below-input bar is the full-width bottom row, like split's
		// status bar: the widget under the input steps aside.
		assert.deepEqual(header.render(240), [], "the widget under the input steps aside");
		assert.equal(header.handleMouse?.(click(2, 0, 240)), undefined);
		const statusbar = state.parts.get("statusbar")!;
		const grouped = statusbar.render(240);
		assert.equal(grouped.length, 3, "rail owns statuses and Changes; the bottom row draws the centered chrome bar");
		assert.doesNotMatch(stripAnsi(grouped.join("\n")), /MCP updated/);
		assert.deepEqual(widget("gentle-shell-changes").render(240), []);
		const usageX = stripAnsi(grouped[1]!).indexOf("usage");
		assert.equal(statusbar.handleMouse?.(click(usageX, 0, 240)), undefined, "the margin row is not a target");
		assert.equal(statusbar.handleMouse?.(click(usageX, 1, 240))?.handled, true);
		ui.closeOverlay?.();
		state.active = false;
		for (const width of [9, 10]) {
			tui.terminal.columns = width;
			assert.equal(widget("gentle-shell-changes").render(width).length, width === 9 ? 1 : 0);
		}
		tui.terminal.columns = 240;
		hasBackground = false;
		assert.equal(widget("gentle-shell-changes").render(240).length, 1, "missing background restores Changes without new evidence");
		assert.equal(header.render(240).length, 2);
		assert.equal(footer.render(240).length, 1);
		hasBackground = true;
		assert.deepEqual(widget("gentle-shell-changes").render(240), []);
		setCardStyle(CARD_STYLE.NEON);
		assert.equal(widget("gentle-shell-changes").render(240).length, 1);
		assert.equal(header.render(240).length, 2);
		setCardStyle(CARD_STYLE.FLOAT);
		tui.mode = "regular";
		assert.equal(widget("gentle-shell-changes").render(240).length, 1);
		assert.equal(footer.render(240).length, 1);
		assert.deepEqual(header.render(240), []);
		tui.mode = "fullscreen";
		const previousView = ui.overlayView;
		const pending = commands.get("gentle:customize")!.handler("", ctx);
		await overlayReady;
		for (let attempt = 0; attempt < 100 && ui.overlayView === previousView; attempt++) await new Promise<void>((resolve) => setTimeout(resolve, 5));
		await customizeAction(ui, "Status placement: hidden");
		assert.deepEqual(footer.render(240), [], "the below-input header still follows the prompt with Status hidden: no exterior row");
		// Status hidden draws the chrome bar too: a margin row, then the status bar row.
		assert.equal(header.render(240).length, 3);
		assert.match(stripAnsi(header.render(240)[1]!), /ctx .*usage/);
		assert.doesNotMatch(stripAnsi(header.render(240).join("\n")), /MCP updated/);
		assert.equal(widget("gentle-shell-changes").render(240).length, 1, "Changes keep their own row beside a chrome bar");
		await customizeAction(ui, "Section changes: hidden");
		assert.equal(header.render(240).length, 3);
		assert.equal(ui.widgets.has("gentle-shell-changes"), false);
		await customizeAction(ui, "Section changes: shown");
		await customizeAction(ui, "Header placement: top");
		assert.deepEqual(header.render(240), []);
		assert.equal(widget("gentle-shell-changes").render(240).length, 1, "top placement restores standalone Changes");
		const above = railHeader.render(240);
		assert.equal(above.length, 3, "the top chrome bar centered between two margin rows");
		assert.match(stripAnsi(above[1]!), /ctx .*usage/);
		ui.overlayView!.handleInput("\x1b");
		await pending;
	} finally {
		footer.dispose();
		await fire(handlers, "session_shutdown", ctx);
	}
});

test("customize previews installed source palette without selecting until Enter", async (t) => {
	const home = scopedDoubleEscCancelConfigHome(t);
	const source = new URL("../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/dark.json", import.meta.url).pathname;
	const { pi, commands } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home });
	const { ctx, ui, overlayReady } = fakeContext();
	const themeApi = ctx.ui as unknown as { getTheme(name: string): { name: string; sourcePath?: string } | undefined; setTheme(name: string): { success: boolean } };
	const original = themeApi.getTheme;
	themeApi.getTheme = (name) => name === "dark" ? { name, sourcePath: source } : original(name);
	const applied: string[] = [];
	themeApi.setTheme = (name) => { applied.push(name); return { success: true }; };
	const pending = commands.get("gentle:customize")!.handler("", ctx);
	await overlayReady;
	assert.ok(findCustomizeRow(ui, "Theme: dark"), "missing Theme: dark");
	const lines = ui.overlayView!.render(90).join("\n");
	assert.match(lines, /dark · source palette/);
	assert.match(lines, /sample text/);
	assert.deepEqual(applied, []);
	ui.overlayView!.handleInput("\r");
	assert.deepEqual(applied, ["dark"]);
	ui.overlayView!.handleInput("\x1b");
	await pending;
});

test("customize preserves invalid visual settings and reports failed theme selection", async (t) => {
	const home = scopedDoubleEscCancelConfigHome(t);
	const path = join(home, "visual-customization.json");
	writeFileSync(path, "invalid");
	const { pi, commands } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home });
	const { ctx, ui, overlayReady } = fakeContext();
	const api = ctx.ui as unknown as { getTheme(name: string): unknown; setTheme(name: string): unknown };
	api.getTheme = () => undefined;
	const pending = commands.get("gentle:customize")!.handler("", ctx);
	await overlayReady;
	await customizeAction(ui, "Status placement: hidden");
	assert.equal(readFileSync(path, "utf8"), "invalid");
	assert.match(ui.notices.at(-1)!, /malformed/);
	await customizeAction(ui, "Theme: light");
	assert.match(ui.notices.at(-1)!, /unavailable/);
	ui.overlayView!.handleInput("\x1b");
	await pending;
});

test("customize never overwrites malformed banner through toggle, color or reset", async (t) => {
	const home = scopedDoubleEscCancelConfigHome(t);
	const bannerPath = join(home, "banner.json");
	writeFileSync(bannerPath, "invalid banner");
	const { pi, commands } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home });
	const { ctx, ui, overlayReady } = fakeContext();
	const pending = commands.get("gentle:customize")!.handler("", ctx);
	await overlayReady;
	for (const action of ["Banner rose", "Banner color: cyan", "Reset visual, banner and animation defaults"]) {
		await customizeAction(ui, action);
		assert.equal(readFileSync(bannerPath, "utf8"), "invalid banner");
		assert.match(ui.notices.at(-1)!, /malformed.*banner/i);
	}
	assert.equal(resolveVisualSettings({ gentlePiConfigHome: home }).source, "default");
	ui.overlayView!.handleInput("\x1b");
	await pending;
});

test("customize refuses an unreadable banner path before modifying visual settings", async (t) => {
	const home = scopedDoubleEscCancelConfigHome(t);
	mkdirSync(join(home, "banner.json"));
	const { pi, commands } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home });
	const { ctx, ui, overlayReady } = fakeContext();
	const pending = commands.get("gentle:customize")!.handler("", ctx);
	await overlayReady;
	await customizeAction(ui, "Banner color: cyan");
	assert.match(ui.notices.at(-1)!, /unreadable banner/i);
	await customizeAction(ui, "Reset visual, banner and animation defaults");
	assert.match(ui.notices.at(-1)!, /unreadable banner/i);
	assert.equal(resolveVisualSettings({ gentlePiConfigHome: home }).source, "default");
	ui.overlayView!.handleInput("\x1b");
	await pending;
});

test("customize reports a partial reset and identifies committed stores on animation write failure", async (t) => {
	const home = scopedDoubleEscCancelConfigHome(t);
	const options = { gentlePiConfigHome: home };
	writeVisualSettings({ ...resolveVisualSettings(options).settings, statusPlacement: "hidden" }, options);
	mkdirSync(join(home, "animations.json"));
	const { pi, commands } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home });
	const { ctx, ui, overlayReady } = fakeContext();
	const pending = commands.get("gentle:customize")!.handler("", ctx);
	await overlayReady;
	await customizeAction(ui, "Reset visual, banner and animation defaults");
	assert.equal(resolveVisualSettings(options).settings.statusPlacement, "auto");
	assert.match(ui.notices.at(-1)!, /Partial reset.*visual.*changed.*banner.*changed.*animation.*unchanged/i);
	ui.overlayView!.handleInput("\x1b");
	await pending;
});

test("named profile applies installed theme, banner, animation and visual settings only after confirmation", async (t) => {
	const home = scopedDoubleEscCancelConfigHome(t);
	const options = { gentlePiConfigHome: home };
	const visual = { ...resolveVisualSettings(options).settings, statusPlacement: "hidden" as const };
	saveVisualProfile("night", { themeName: "light", animationPolicy: "performance", banner: { showRose: false, showTextLogo: true, color: "cyan" }, visual }, options);
	const { pi, commands } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home });
	const { ctx, ui, overlayReady } = fakeContext();
	const applied: string[] = [];
	(ctx.ui as unknown as { setTheme(name: string): { success: boolean } }).setTheme = (name) => { applied.push(name); return { success: true }; };
	const pending = commands.get("gentle:customize")!.handler("", ctx);
	await overlayReady;
	const view = ui.overlayView!;
	view.handleInput("p");
	assert.match(view.render(90).join("\n"), /night.*Theme: light/s);
	assert.deepEqual(applied, [], "preview has no side effects");
	view.handleInput("a");
	assert.match(view.render(90).join("\n"), /Confirm apply night/);
	view.handleInput("y");
	for (let i = 0; i < 100 && !ui.notices.some(notice => /profile night applied/.test(notice)); i++) await new Promise<void>(resolve => setTimeout(resolve, 5));
	assert.deepEqual(applied, ["light"]);
	assert.equal(resolveVisualSettings(options).settings.statusPlacement, "hidden");
	assert.deepEqual(await readBannerConfig(home), { showRose: false, showTextLogo: true, color: "cyan" });
	assert.equal(resolveAnimationPolicy(options).policy, "performance");
	assert.match(ui.notices.at(-1)!, /profile night applied.*banner applies at next startup/i);
	view.handleInput("\x1b");
	view.handleInput("\x1b");
	await pending;
});

test("saving a profile refuses an active theme that is not installed or resolvable", async (t) => {
	const home = scopedDoubleEscCancelConfigHome(t);
	const { pi, commands } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home });
	const { ctx, ui, overlayReady } = fakeContext();
	(ctx.ui as unknown as { theme: { name: string } }).theme = { name: "phantom" };
	const pending = commands.get("gentle:customize")!.handler("", ctx);
	await overlayReady;
	const view = ui.overlayView!;
	view.handleInput("p");
	view.render(90);
	view.handleInput("s");
	for (const char of "ghost") view.handleInput(char);
	view.render(90);
	view.handleInput("\r");
	for (let i = 0; i < 100 && !ui.notices.some(notice => /unavailable|invalid/i.test(notice)); i++) await new Promise<void>(resolve => setTimeout(resolve, 5));
	assert.deepEqual(listVisualProfiles({ gentlePiConfigHome: home }), [], "no profile should be written for an unresolvable theme");
	assert.match(ui.notices.at(-1)!, /theme.*(unavailable|invalid|not installed)/i);
	view.handleInput("\x1b");
	view.handleInput("\x1b");
	await pending;
});

test("saving a profile refuses a malformed or unreadable animation policy store", async (t) => {
	const home = scopedDoubleEscCancelConfigHome(t);
	mkdirSync(join(home, "animations.json"));
	const { pi, commands } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home });
	const { ctx, ui, overlayReady } = fakeContext();
	(ctx.ui as unknown as { theme: { name: string } }).theme = { name: "dark" };
	const pending = commands.get("gentle:customize")!.handler("", ctx);
	await overlayReady;
	const view = ui.overlayView!;
	view.handleInput("p");
	view.render(90);
	view.handleInput("s");
	for (const char of "broken") view.handleInput(char);
	view.render(90);
	view.handleInput("\r");
	for (let i = 0; i < 100 && !ui.notices.some(notice => /animation/i.test(notice)); i++) await new Promise<void>(resolve => setTimeout(resolve, 5));
	assert.deepEqual(listVisualProfiles({ gentlePiConfigHome: home }), [], "no profile should be written while the animation store is unreadable");
	assert.match(ui.notices.at(-1)!, /(animation.*(unreadable|malformed|cannot read))|(cannot read animation)/i);
	view.handleInput("\x1b");
	view.handleInput("\x1b");
	await pending;
});

test("profile save, replace, delete and reset succeed through the modal and persist to the catalog", async (t) => {
	const home = scopedDoubleEscCancelConfigHome(t);
	const { pi, commands } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home });
	const { ctx, ui, overlayReady } = fakeContext();
	(ctx.ui as unknown as { theme: { name: string } }).theme = { name: "dark" };
	const pending = commands.get("gentle:customize")!.handler("", ctx);
	await overlayReady;
	const view = ui.overlayView!;
	view.handleInput("p");
	view.render(90);
	view.handleInput("s");
	for (const char of "work") view.handleInput(char);
	view.render(90);
	let before = ui.notices.length;
	view.handleInput("\r");
	for (let i = 0; i < 100 && ui.notices.length === before; i++) await new Promise<void>(resolve => setTimeout(resolve, 5));
	await new Promise<void>(resolve => setTimeout(resolve, 5));
	assert.match(ui.notices.at(-1)!, /profile work saved/i);
	assert.deepEqual(listVisualProfiles({ gentlePiConfigHome: home }), ["work"]);
	view.render(90);
	view.handleInput("r");
	view.render(90);
	before = ui.notices.length;
	view.handleInput("y");
	for (let i = 0; i < 100 && ui.notices.length === before; i++) await new Promise<void>(resolve => setTimeout(resolve, 5));
	await new Promise<void>(resolve => setTimeout(resolve, 5));
	assert.match(ui.notices.at(-1)!, /profile work saved/i);
	assert.deepEqual(listVisualProfiles({ gentlePiConfigHome: home }), ["work"], "replace keeps the same single entry");
	view.render(90);
	view.handleInput("d");
	view.render(90);
	before = ui.notices.length;
	view.handleInput("y");
	for (let i = 0; i < 100 && ui.notices.length === before; i++) await new Promise<void>(resolve => setTimeout(resolve, 5));
	await new Promise<void>(resolve => setTimeout(resolve, 5));
	assert.match(ui.notices.at(-1)!, /profile work deleted/i);
	assert.deepEqual(listVisualProfiles({ gentlePiConfigHome: home }), []);
	saveVisualProfile("leftover", { themeName: "dark", animationPolicy: "quality", banner: { showRose: true, showTextLogo: false, color: "pink" }, visual: resolveVisualSettings({ gentlePiConfigHome: home }).settings }, { gentlePiConfigHome: home });
	view.render(90);
	view.handleInput("z");
	view.render(90);
	before = ui.notices.length;
	view.handleInput("y");
	for (let i = 0; i < 100 && ui.notices.length === before; i++) await new Promise<void>(resolve => setTimeout(resolve, 5));
	assert.match(ui.notices.at(-1)!, /catalog cleared/i);
	assert.deepEqual(listVisualProfiles({ gentlePiConfigHome: home }), []);
	view.handleInput("\x1b");
	view.handleInput("\x1b");
	await pending;
});

test("named profile reports PARTIAL when animation store fails, and never activates an unavailable theme", async (t) => {
	const home = scopedDoubleEscCancelConfigHome(t);
	const options = { gentlePiConfigHome: home };
	const visual = { ...resolveVisualSettings(options).settings, statusPlacement: "hidden" as const };
	saveVisualProfile("missing", { themeName: "not-installed", animationPolicy: "potato", banner: { showRose: false, showTextLogo: false, color: "green" }, visual }, options);
	mkdirSync(join(home, "animations.json"));
	const { pi, commands } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home });
	const { ctx, ui, overlayReady } = fakeContext();
	const applied: string[] = [];
	(ctx.ui as unknown as { setTheme(name: string): { success: boolean } }).setTheme = (name) => { applied.push(name); return { success: true }; };
	const pending = commands.get("gentle:customize")!.handler("", ctx);
	await overlayReady;
	const view = ui.overlayView!;
	view.handleInput("p");
	view.render(90);
	view.handleInput("a");
	view.render(90);
	view.handleInput("y");
	for (let i = 0; i < 100 && !ui.notices.some(notice => /PARTIAL profile apply/.test(notice)); i++) await new Promise<void>(resolve => setTimeout(resolve, 5));
	assert.deepEqual(applied, [], "unknown theme never reaches setTheme");
	assert.equal(resolveVisualSettings(options).settings.statusPlacement, "hidden");
	assert.equal((await readBannerConfig(home)).color, "green");
	assert.equal(resolveAnimationPolicy(options).policy, "quality");
	assert.match(ui.notices.at(-1)!, /PARTIAL profile apply: visual, banner changed; theme:.*unavailable.*animation:/i);
	assert.doesNotMatch(ui.notices.at(-1)!, /profile missing applied/i);
	assert.doesNotMatch(view.render(90).join("\n"), /Create theme|Edit theme|Import theme|Export theme/);
	view.handleInput("\x1b");
	view.handleInput("\x1b");
	await pending;
});

test("customize degrades unavailable theme APIs and refuses noninteractive UI", async (t) => {
	const home = scopedDoubleEscCancelConfigHome(t);
	const { pi, commands } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home });
	const { ctx, ui, overlayReady } = fakeContext();
	(ctx.ui as unknown as { getAllThemes(): unknown }).getAllThemes = () => { throw new Error("theme lookup failed"); };
	const pending = commands.get("gentle:customize")!.handler("", ctx);
	await overlayReady;
	assert.ok(findCustomizeRow(ui, "Themes unavailable; use Pi /settings"), "missing Themes unavailable message");
	ui.overlayView!.handleInput("\x1b");
	await pending;
	const { ctx: rpc, ui: rpcUi } = fakeContext();
	(rpc as unknown as { mode: string }).mode = "rpc";
	await commands.get("gentle:customize")!.handler("", rpc);
	assert.equal(rpcUi.overlayView, undefined);
	assert.match(rpcUi.notices.at(-1)!, /interactive terminal/);
});

test("double-esc-cancel enabled: the first Esc while working is swallowed and shows the hint instead of aborting", (t) => {
	const configHome = scopedDoubleEscCancelConfigHome(t);
	const { pi, handlers } = fakePi();
	gentleShell(pi, { GENTLE_PI_DOUBLE_ESC_CANCEL: "on", GENTLE_PI_CONFIG_HOME: configHome });
	const { ctx, ui } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers, escapeKeybindings);
	let aborted = 0;
	editor.onEscape = () => { aborted++; };
	for (const handler of handlers.get("agent_start") ?? []) handler({}, ctx);
	editor.handleInput("\x1b");
	assert.equal(aborted, 0, "the first Esc must be swallowed, not aborted");
	assert.match(stripAnsi(editor.render(60).join("\n")), /esc again to cancel/);
	editor.dispose();
});

test("double-esc-cancel enabled: a second Esc within the window falls through and aborts, clearing the hint", (t) => {
	let now = 1_000_000;
	const configHome = scopedDoubleEscCancelConfigHome(t);
	const { pi, handlers } = fakePi();
	gentleShell(pi, { GENTLE_PI_DOUBLE_ESC_CANCEL: "on", GENTLE_PI_CONFIG_HOME: configHome }, { now: () => now });
	const { ctx, ui } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers, escapeKeybindings);
	let aborted = 0;
	editor.onEscape = () => { aborted++; };
	for (const handler of handlers.get("agent_start") ?? []) handler({}, ctx);
	editor.handleInput("\x1b");
	assert.equal(aborted, 0);
	now += 500;
	editor.handleInput("\x1b");
	assert.equal(aborted, 1, "the second Esc within the window must fall through to abort");
	assert.doesNotMatch(stripAnsi(editor.render(60).join("\n")), /esc again to cancel/);
	editor.dispose();
});

test("double-esc-cancel enabled: an Esc after the window expires is a fresh first press, not an abort", (t) => {
	let now = 1_000_000;
	const configHome = scopedDoubleEscCancelConfigHome(t);
	const { pi, handlers } = fakePi();
	gentleShell(pi, { GENTLE_PI_DOUBLE_ESC_CANCEL: "on", GENTLE_PI_CONFIG_HOME: configHome }, { now: () => now });
	const { ctx, ui } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers, escapeKeybindings);
	let aborted = 0;
	editor.onEscape = () => { aborted++; };
	for (const handler of handlers.get("agent_start") ?? []) handler({}, ctx);
	editor.handleInput("\x1b");
	assert.equal(aborted, 0);
	now += 1001;
	editor.handleInput("\x1b");
	assert.equal(aborted, 0, "the window expired, so this must be treated as a new first press");
	assert.match(stripAnsi(editor.render(60).join("\n")), /esc again to cancel/);
	editor.dispose();
});

test("double-esc-cancel enabled: Esc while idle passes straight through, untouched by this gate", (t) => {
	const configHome = scopedDoubleEscCancelConfigHome(t);
	const { pi, handlers } = fakePi();
	gentleShell(pi, { GENTLE_PI_DOUBLE_ESC_CANCEL: "on", GENTLE_PI_CONFIG_HOME: configHome });
	const { ctx, ui } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers, escapeKeybindings);
	let aborted = 0;
	editor.onEscape = () => { aborted++; };
	// agent_start never fired: the prompt stays idle.
	editor.handleInput("\x1b");
	assert.equal(aborted, 1, "idle Esc must be unaffected by the policy");
	editor.dispose();
});

test("double-esc-cancel enabled: Esc while autocomplete is visible bypasses this gate entirely", (t) => {
	const configHome = scopedDoubleEscCancelConfigHome(t);
	const { pi, handlers } = fakePi();
	gentleShell(pi, { GENTLE_PI_DOUBLE_ESC_CANCEL: "on", GENTLE_PI_CONFIG_HOME: configHome });
	const { ctx, ui } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers, escapeKeybindings);
	(editor as unknown as { isShowingAutocomplete(): boolean }).isShowingAutocomplete = () => true;
	for (const handler of handlers.get("agent_start") ?? []) handler({}, ctx);
	editor.handleInput("\x1b");
	assert.doesNotMatch(stripAnsi(editor.render(60).join("\n")), /esc again to cancel/, "autocomplete must bypass the gate, matching CustomEditor's own guard");
	editor.dispose();
});

// ---------------------------------------------------------------------------
// Working-cancel keeps the queue moving (issue #1218). Pi's own onEscape
// restores `[queuedText, currentText].filter(t => t.trim()).join("\n\n")`
// into the editor and aborts. These tests fake that join in `onEscape` (the
// same seam the double-esc-cancel tests above use), then check that the
// user's own draft is all that is left in the editor and that the queued
// text is sent exactly once, after the aborted run settles.
// ---------------------------------------------------------------------------

test("extractQueuedText reverses Pi's queued+draft join", () => {
	assert.equal(extractQueuedText("follow up\n\ndraft reply", "draft reply"), "follow up");
	assert.equal(extractQueuedText("draft reply", "draft reply"), "", "no queue: the join degenerates to the draft alone");
	assert.equal(extractQueuedText("only queued", ""), "only queued", "empty draft: the join degenerates to the queue alone");
	assert.equal(extractQueuedText("", ""), "", "both empty");
	assert.equal(extractQueuedText("unrelated text", "draft reply"), undefined, "a shape that does not match the join is unrecognized, not an empty queue: Pi's own text must win, not be discarded");
});

test("extractQueuedText treats a whitespace-only draft as empty, matching Pi's own trim filter", () => {
	assert.equal(extractQueuedText("only queued", "   "), "only queued", "a whitespace-only draft never survives Pi's filter, so the whole join is the queue");
	assert.equal(extractQueuedText("", "   "), "", "whitespace-only draft with no queue is still no queue, not unrecognized");
});

test("working cancel: an aborted turn with a queued message sends it once settled and keeps the draft", (t) => {
	const { pi, handlers, sentMessages } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: scopedDoubleEscCancelConfigHome(t) });
	const { ctx, ui } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers, escapeKeybindings);
	editor.setText("draft reply");
	editor.onEscape = () => { editor.setText(`follow up\n\n${editor.getText()}`); };
	for (const handler of handlers.get("agent_start") ?? []) handler({}, ctx);
	editor.handleInput("\x1b");
	assert.equal(editor.getText(), "draft reply", "the user's own draft stays in the editor");
	assert.equal(sentMessages.length, 0, "nothing is sent until the aborted run settles");
	for (const handler of handlers.get("agent_settled") ?? []) handler({}, ctx);
	assert.deepEqual(sentMessages.map((m) => m.content), ["follow up"]);
	editor.dispose();
});

test("vim INSERT Esc only enters NORMAL; NORMAL Esc hands off queued text after settlement", async (t) => {
	const { pi, handlers, commands, sentMessages } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: scopedDoubleEscCancelConfigHome(t) });
	const { ctx, ui } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers, escapeKeybindings);
	try {
		await commands.get("gentle:vim")!.handler("enable", ctx);
		editor.setText("draft reply");
		let aborts = 0;
		editor.onEscape = () => { aborts++; editor.setText(`follow up\n\n${editor.getText()}`); };
		await fire(handlers, "agent_start", ctx);
		editor.handleInput("\x1b");
		assert.equal(aborts, 0);
		assert.equal(editor.getText(), "draft reply");
		assert.match(editor.render(60).join("\n"), /NORMAL/);
		editor.handleInput("\x1b");
		assert.equal(aborts, 1);
		assert.equal(editor.getText(), "draft reply");
		assert.equal(sentMessages.length, 0);
		await fire(handlers, "agent_settled", ctx);
		assert.deepEqual(sentMessages.map((message) => message.content), ["follow up"]);
	} finally { editor.dispose(); }
});

test("working cancel: an aborted turn with no queued messages behaves exactly as before, with no redundant setText", (t) => {
	const { pi, handlers, sentMessages } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: scopedDoubleEscCancelConfigHome(t) });
	const { ctx, ui } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers, escapeKeybindings);
	editor.setText("draft reply");
	// Pi's own onEscape restore is the one real setText call on this path
	// (it always writes the combined text, even when that equals the
	// draft); the spy below counts every call, so it must see only that one
	// and none added by abortAndDispatchQueued itself.
	editor.onEscape = () => { editor.setText(editor.getText()); };
	let setTextCalls = 0;
	const originalSetText = editor.setText.bind(editor);
	(editor as unknown as { setText(text: string): void }).setText = (text: string) => { setTextCalls++; originalSetText(text); };
	for (const handler of handlers.get("agent_start") ?? []) handler({}, ctx);
	editor.handleInput("\x1b");
	assert.equal(setTextCalls, 1, "the no-queue path must not add its own write on top of Pi's own restore");
	assert.equal(editor.getText(), "draft reply");
	for (const handler of handlers.get("agent_settled") ?? []) handler({}, ctx);
	assert.equal(sentMessages.length, 0, "an empty queue must never trigger a send");
	editor.dispose();
});

test("working cancel: an unrecognized restore shape leaves Pi's own text untouched and dispatches nothing", (t) => {
	const { pi, handlers, sentMessages } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: scopedDoubleEscCancelConfigHome(t) });
	const { ctx, ui } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers, escapeKeybindings);
	editor.setText("draft reply");
	// Simulates a future Pi restore shape this code does not recognize.
	editor.onEscape = () => { editor.setText("an unrecognized shape"); };
	for (const handler of handlers.get("agent_start") ?? []) handler({}, ctx);
	editor.handleInput("\x1b");
	assert.equal(editor.getText(), "an unrecognized shape", "Pi's own restore wins on a shape mismatch; nothing here overwrites it");
	for (const handler of handlers.get("agent_settled") ?? []) handler({}, ctx);
	assert.equal(sentMessages.length, 0, "an unrecognized shape must never be dispatched as if it were queued text");
	editor.dispose();
});

test("working cancel: an empty draft with a queued message sends the whole queue and leaves the editor empty", (t) => {
	const { pi, handlers, sentMessages } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: scopedDoubleEscCancelConfigHome(t) });
	const { ctx, ui } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers, escapeKeybindings);
	editor.onEscape = () => { editor.setText("only queued"); };
	for (const handler of handlers.get("agent_start") ?? []) handler({}, ctx);
	editor.handleInput("\x1b");
	assert.equal(editor.getText(), "", "an empty draft stays empty");
	for (const handler of handlers.get("agent_settled") ?? []) handler({}, ctx);
	assert.deepEqual(sentMessages.map((m) => m.content), ["only queued"]);
	editor.dispose();
});

test("working cancel: the same dispatch applies to the confirming second Esc when double-esc-cancel is enabled", (t) => {
	let now = 1_000_000;
	const configHome = scopedDoubleEscCancelConfigHome(t);
	const { pi, handlers, sentMessages } = fakePi();
	gentleShell(pi, { GENTLE_PI_DOUBLE_ESC_CANCEL: "on", GENTLE_PI_CONFIG_HOME: configHome }, { now: () => now });
	const { ctx, ui } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers, escapeKeybindings);
	editor.setText("draft reply");
	editor.onEscape = () => { editor.setText(`follow up\n\n${editor.getText()}`); };
	for (const handler of handlers.get("agent_start") ?? []) handler({}, ctx);
	editor.handleInput("\x1b");
	now += 500;
	editor.handleInput("\x1b");
	assert.equal(editor.getText(), "draft reply");
	for (const handler of handlers.get("agent_settled") ?? []) handler({}, ctx);
	assert.deepEqual(sentMessages.map((m) => m.content), ["follow up"]);
	editor.dispose();
});

test("working cancel: queued text is never sent twice even if agent_settled fires again", (t) => {
	const { pi, handlers, sentMessages } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: scopedDoubleEscCancelConfigHome(t) });
	const { ctx, ui } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers, escapeKeybindings);
	editor.setText("draft reply");
	editor.onEscape = () => { editor.setText(`follow up\n\n${editor.getText()}`); };
	for (const handler of handlers.get("agent_start") ?? []) handler({}, ctx);
	editor.handleInput("\x1b");
	for (const handler of handlers.get("agent_settled") ?? []) handler({}, ctx);
	for (const handler of handlers.get("agent_settled") ?? []) handler({}, ctx);
	assert.deepEqual(sentMessages.map((m) => m.content), ["follow up"]);
	editor.dispose();
});

test("working cancel: a new agent_start before the aborted run settles keeps the pending text and sends it once that turn settles", (t) => {
	const { pi, handlers, sentMessages } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: scopedDoubleEscCancelConfigHome(t) });
	const { ctx, ui } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers, escapeKeybindings);
	editor.setText("draft reply");
	editor.onEscape = () => { editor.setText(`follow up\n\n${editor.getText()}`); };
	for (const handler of handlers.get("agent_start") ?? []) handler({}, ctx);
	editor.handleInput("\x1b");
	// The user sent the draft (or another turn started) before the aborted
	// run's own agent_settled fired. Nothing is sent from inside agent_start:
	// Pi is mid-turn there, so the text waits for that turn to settle.
	for (const handler of handlers.get("agent_start") ?? []) handler({}, ctx);
	assert.equal(sentMessages.length, 0, "never send from inside agent_start");
	for (const handler of handlers.get("agent_settled") ?? []) handler({}, ctx);
	assert.deepEqual(sentMessages.map((m) => ({ content: m.content, deliverAs: m.options?.deliverAs })), [{ content: "follow up", deliverAs: undefined }]);
	for (const handler of handlers.get("agent_settled") ?? []) handler({}, ctx);
	assert.equal(sentMessages.length, 1, "the pending text must not be delivered a second time");
	editor.dispose();
});

test("working cancel: a whitespace-only recognized queue is treated as no queue and never dispatched", (t) => {
	const { pi, handlers, sentMessages } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: scopedDoubleEscCancelConfigHome(t) });
	const { ctx, ui } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers, escapeKeybindings);
	editor.setText("draft reply");
	editor.onEscape = () => { editor.setText(`   \n\n${editor.getText()}`); };
	for (const handler of handlers.get("agent_start") ?? []) handler({}, ctx);
	editor.handleInput("\x1b");
	for (const handler of handlers.get("agent_settled") ?? []) handler({}, ctx);
	assert.equal(sentMessages.length, 0, "whitespace is not a message");
	assert.equal(editor.getText(), "draft reply", "the recognized whitespace prefix is stripped and the draft comes back alone");
	editor.dispose();
});

test("working cancel: a failing sendUserMessage on settle is reported, not thrown, and the prompt still leaves the working state", (t) => {
	const { pi, handlers } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: scopedDoubleEscCancelConfigHome(t) });
	const { ctx, ui } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers, escapeKeybindings);
	editor.setText("draft reply");
	editor.onEscape = () => { editor.setText(`follow up\n\n${editor.getText()}`); };
	for (const handler of handlers.get("agent_start") ?? []) handler({}, ctx);
	editor.handleInput("\x1b");
	(pi as unknown as { sendUserMessage: (content: string) => void }).sendUserMessage = () => { throw new Error("session is switching"); };
	for (const handler of handlers.get("agent_settled") ?? []) handler({}, ctx);
	assert.ok(ui.notices.some((notice) => /session is switching/.test(notice)), "the failure surfaces as a notice");
	assert.equal(editor.getText(), "follow up\n\ndraft reply", "the queued text is put back in front of the draft, exactly as Pi's own restore would have left it");
	assert.doesNotMatch(stripAnsi(editor.render(60).join("\n")), /esc again to cancel/, "the prompt is idle again");
	editor.dispose();
});

test("working cancel: a failing send reported through a context without UI still restores the queued text into the editor", (t) => {
	const { pi, handlers } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: scopedDoubleEscCancelConfigHome(t) });
	const { ctx, ui } = fakeContext();
	const headless = fakeContext({ hasUI: false });
	const editor = installedPrompt(ctx, ui, handlers, escapeKeybindings);
	editor.setText("draft reply");
	editor.onEscape = () => { editor.setText(`follow up\n\n${editor.getText()}`); };
	for (const handler of handlers.get("agent_start") ?? []) handler({}, ctx);
	editor.handleInput("\x1b");
	(pi as unknown as { sendUserMessage: (content: string) => void }).sendUserMessage = () => { throw new Error("session is switching"); };
	for (const handler of handlers.get("agent_settled") ?? []) handler({}, headless.ctx);
	assert.equal(headless.ui.notices.length, 0, "no UI, no notice");
	assert.equal(editor.getText(), "follow up\n\ndraft reply", "with or without a UI to tell the user, the text is never dropped");
	editor.dispose();
});

test("working cancel: agent_settled never sends while another turn is still in flight; the text waits for an idle settle", (t) => {
	const { pi, handlers, sentMessages } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: scopedDoubleEscCancelConfigHome(t) });
	const { ctx, ui } = fakeContext();
	const busy = fakeContext({ idle: false }).ctx;
	const editor = installedPrompt(ctx, ui, handlers, escapeKeybindings);
	editor.setText("draft reply");
	editor.onEscape = () => { editor.setText(`follow up\n\n${editor.getText()}`); };
	for (const handler of handlers.get("agent_start") ?? []) handler({}, ctx);
	editor.handleInput("\x1b");
	for (const handler of handlers.get("agent_settled") ?? []) handler({}, busy);
	assert.equal(sentMessages.length, 0, "a settle reported while not idle must not inject the text mid-turn");
	let aborted = 0;
	editor.onEscape = () => { aborted++; };
	editor.handleInput("\x1b");
	assert.equal(aborted, 1, "a run is still in flight, so the prompt stays working and Esc takes the cancel path");
	assert.doesNotMatch(stripAnsi(editor.render(60).join("\n")), /esc again to clear/, "not the idle clear");
	for (const handler of handlers.get("agent_settled") ?? []) handler({}, ctx);
	assert.deepEqual(sentMessages.map((m) => m.content), ["follow up"]);
	editor.dispose();
});

test("working cancel: two aborts before an idle settle deliver both queued texts, in order, as one message", (t) => {
	const { pi, handlers, sentMessages } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: scopedDoubleEscCancelConfigHome(t) });
	const { ctx, ui } = fakeContext();
	const busy = fakeContext({ idle: false }).ctx;
	const editor = installedPrompt(ctx, ui, handlers, escapeKeybindings);
	let aborts = 0;
	editor.onEscape = () => { aborts++; editor.setText(aborts === 1 ? "first" : "second"); };
	for (const handler of handlers.get("agent_start") ?? []) handler({}, ctx);
	editor.handleInput("\x1b");
	for (const handler of handlers.get("agent_settled") ?? []) handler({}, busy);
	for (const handler of handlers.get("agent_start") ?? []) handler({}, ctx);
	editor.handleInput("\x1b");
	for (const handler of handlers.get("agent_settled") ?? []) handler({}, ctx);
	assert.deepEqual(sentMessages.map((m) => m.content), ["first\n\nsecond"], "nothing from the first abort is lost, and order is preserved");
	editor.dispose();
});

test("working cancel: pending queued text never crosses a session boundary", (t) => {
	const { pi, handlers, sentMessages } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: scopedDoubleEscCancelConfigHome(t) });
	const { ctx, ui } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers, escapeKeybindings);
	editor.setText("draft reply");
	editor.onEscape = () => { editor.setText(`follow up\n\n${editor.getText()}`); };
	for (const handler of handlers.get("agent_start") ?? []) handler({}, ctx);
	editor.handleInput("\x1b");
	for (const handler of handlers.get("session_shutdown") ?? []) handler({}, ctx);
	for (const handler of handlers.get("agent_settled") ?? []) handler({}, ctx);
	assert.equal(sentMessages.length, 0, "the old session's queued text must not be sent into the next session");
});

test("working cancel: agent_settled firing first delivers the pending text without a deliverAs override", (t) => {
	const { pi, handlers, sentMessages } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: scopedDoubleEscCancelConfigHome(t) });
	const { ctx, ui } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers, escapeKeybindings);
	editor.setText("draft reply");
	editor.onEscape = () => { editor.setText(`follow up\n\n${editor.getText()}`); };
	for (const handler of handlers.get("agent_start") ?? []) handler({}, ctx);
	editor.handleInput("\x1b");
	for (const handler of handlers.get("agent_settled") ?? []) handler({}, ctx);
	assert.deepEqual(sentMessages.map((m) => ({ content: m.content, deliverAs: m.options?.deliverAs })), [{ content: "follow up", deliverAs: undefined }]);
	// The next turn's own agent_start must not re-deliver the already-sent text.
	for (const handler of handlers.get("agent_start") ?? []) handler({}, ctx);
	assert.equal(sentMessages.length, 1);
	editor.dispose();
});

// ---------------------------------------------------------------------------
// Idle double-Esc clears the draft (issue #1218). With the prompt idle,
// autocomplete hidden, and a non-empty draft, a first Esc shows a hint
// instead of doing nothing; a second Esc within 500ms adds the draft to
// history and clears it. An empty editor, autocomplete, or the working state
// are all untouched: Pi's own idle double-Esc (tree/fork) and the
// working-cancel gate above keep deciding those cases.
// ---------------------------------------------------------------------------

test("idle draft: the first Esc shows the clear hint and keeps the text", (t) => {
	const { pi, handlers } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: scopedDoubleEscCancelConfigHome(t) });
	const { ctx, ui } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers, escapeKeybindings);
	editor.setText("draft reply");
	let aborted = 0;
	editor.onEscape = () => { aborted++; };
	editor.handleInput("\x1b");
	assert.equal(aborted, 0, "the first Esc must be swallowed, not passed to Pi's own idle handler");
	assert.equal(editor.getText(), "draft reply");
	assert.match(stripAnsi(editor.render(60).join("\n")), /esc again to clear/);
	editor.dispose();
});

test("idle draft: a second Esc within the window adds the draft to history and clears it", (t) => {
	let now = 1_000_000;
	const { pi, handlers } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: scopedDoubleEscCancelConfigHome(t) }, { now: () => now });
	const { ctx, ui } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers, escapeKeybindings);
	editor.setText("draft reply");
	const history: string[] = [];
	(editor as unknown as { addToHistory(text: string): void }).addToHistory = (text: string) => history.push(text);
	editor.handleInput("\x1b");
	now += 400;
	editor.handleInput("\x1b");
	assert.deepEqual(history, ["draft reply"]);
	assert.equal(editor.getText(), "");
	assert.doesNotMatch(stripAnsi(editor.render(60).join("\n")), /esc again to clear/);
	editor.dispose();
});

test("idle draft: an Esc after the window expires is a fresh first press, not a clear", (t) => {
	let now = 1_000_000;
	const { pi, handlers } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: scopedDoubleEscCancelConfigHome(t) }, { now: () => now });
	const { ctx, ui } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers, escapeKeybindings);
	editor.setText("draft reply");
	editor.handleInput("\x1b");
	now += 501;
	editor.handleInput("\x1b");
	assert.equal(editor.getText(), "draft reply", "the window expired, so this is a new first press, not a clear");
	assert.match(stripAnsi(editor.render(60).join("\n")), /esc again to clear/);
	editor.dispose();
});

test("idle empty editor: Esc passes straight through to Pi's own tree/fork double-Esc", (t) => {
	const { pi, handlers } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: scopedDoubleEscCancelConfigHome(t) });
	const { ctx, ui } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers, escapeKeybindings);
	let aborted = 0;
	editor.onEscape = () => { aborted++; };
	editor.handleInput("\x1b");
	assert.equal(aborted, 1, "an empty editor must be untouched by the idle-clear gate");
	editor.dispose();
});

test("idle draft: Esc while autocomplete is visible bypasses the idle-clear gate", (t) => {
	const { pi, handlers } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: scopedDoubleEscCancelConfigHome(t) });
	const { ctx, ui } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers, escapeKeybindings);
	editor.setText("draft reply");
	(editor as unknown as { isShowingAutocomplete(): boolean }).isShowingAutocomplete = () => true;
	editor.handleInput("\x1b");
	assert.equal(editor.getText(), "draft reply", "autocomplete cancel must never clear the draft");
	assert.doesNotMatch(stripAnsi(editor.render(60).join("\n")), /esc again to clear/, "autocomplete must bypass the idle-clear gate, matching CustomEditor's own guard");
	editor.dispose();
});

test("working state: a non-empty draft's Esc is decided by the working-cancel gate, never the idle-clear hint", (t) => {
	const { pi, handlers } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: scopedDoubleEscCancelConfigHome(t) });
	const { ctx, ui } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers, escapeKeybindings);
	editor.setText("draft reply");
	for (const handler of handlers.get("agent_start") ?? []) handler({}, ctx);
	editor.onEscape = () => { editor.setText(editor.getText()); };
	editor.handleInput("\x1b");
	assert.doesNotMatch(stripAnsi(editor.render(60).join("\n")), /esc again to clear/, "working must never show the idle-clear hint");
	editor.dispose();
});

test("idle draft: editing the text between two Esc presses starts a fresh clear window instead of clearing the edit away", (t) => {
	let now = 1_000_000;
	const { pi, handlers } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: scopedDoubleEscCancelConfigHome(t) }, { now: () => now });
	const { ctx, ui } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers, escapeKeybindings);
	editor.setText("draft reply");
	editor.handleInput("\x1b");
	editor.setText("draft reply, edited");
	assert.doesNotMatch(stripAnsi(editor.render(60).join("\n")), /esc again to clear/, "the edit invalidates the pending clear, so the hint goes away with it");
	now += 400;
	editor.handleInput("\x1b");
	assert.equal(editor.getText(), "draft reply, edited", "an edit invalidates the earlier snapshot, so this must not clear");
	assert.match(stripAnsi(editor.render(60).join("\n")), /esc again to clear/, "the edit starts a fresh first press, with its own hint");
	now += 400;
	editor.handleInput("\x1b");
	assert.equal(editor.getText(), "", "the fresh window's own second Esc, on the unchanged edited text, does clear");
	editor.dispose();
});

test("idle draft: typing and deleting between two Esc presses still invalidates the pending clear", (t) => {
	let now = 1_000_000;
	const { pi, handlers } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: scopedDoubleEscCancelConfigHome(t) }, { now: () => now });
	const { ctx, ui } = fakeContext();
	// Esc-only matching: ordinary keystrokes must reach the editor as text.
	const preciseEscape = { matches: (data: string, keybinding: string) => keybinding === "app.interrupt" && data === "\x1b" };
	const editor = installedPrompt(ctx, ui, handlers, preciseEscape);
	editor.setText("draft reply");
	editor.handleInput("\x1b");
	editor.handleInput("x");
	editor.handleInput("\x7f");
	assert.equal(editor.getText(), "draft reply", "type then backspace lands on the same text");
	now += 400;
	editor.handleInput("\x1b");
	assert.equal(editor.getText(), "draft reply", "an intervening keystroke invalidates the confirmation even when the text ends up identical");
	editor.dispose();
});

test("idle draft: selection-only input and same-character replacement cancel pending clear", (t) => {
	let now = 1_000_000;
	const { pi, handlers } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: scopedDoubleEscCancelConfigHome(t) }, { now: () => now });
	const { ctx, ui } = fakeContext();
	const preciseEscape = { matches: (data: string, keybinding: string) => keybinding === "app.interrupt" && data === "\x1b" };
	const editor = installedPrompt(ctx, ui, handlers, preciseEscape);
	try {
		for (const inputs of [["\x1b[1;2H"], ["\x1b[1;2H", "x"]]) {
			editor.setText("x");
			editor.handleInput("\x1b");
			for (const input of inputs) editor.handleInput(input);
			assert.equal(editor.getText(), "x", "selection or same-character replacement leaves the draft unchanged");
			assert.doesNotMatch(stripAnsi(editor.render(60).join("\n")), /esc again to clear/);
			now += 400;
			editor.handleInput("\x1b");
			assert.equal(editor.getText(), "x", "intervening input must make this a fresh first Esc");
			assert.match(stripAnsi(editor.render(60).join("\n")), /esc again to clear/);
			now += 501;
		}
	} finally { editor.dispose(); }
});

test("idle draft: a bash-mode draft's Esc bypasses the idle-clear gate entirely", (t) => {
	const { pi, handlers } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: scopedDoubleEscCancelConfigHome(t) });
	const { ctx, ui } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers, escapeKeybindings);
	editor.setText("!ls");
	let aborted = 0;
	editor.onEscape = () => { aborted++; };
	editor.handleInput("\x1b");
	assert.equal(aborted, 1, "a bash-mode draft's first Esc must reach Pi's own bash-mode onEscape, which clears bash mode");
	assert.equal(editor.getText(), "!ls", "this gate never touches bash-mode text; Pi's own onEscape owns it");
	assert.doesNotMatch(stripAnsi(editor.render(60).join("\n")), /esc again to clear/, "bash mode must bypass the idle-clear gate, matching Pi's own bash-mode Esc");
	editor.dispose();
});

test("idle draft: a bash-mode draft with leading whitespace still bypasses the idle-clear gate", (t) => {
	const { pi, handlers } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: scopedDoubleEscCancelConfigHome(t) });
	const { ctx, ui } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers, escapeKeybindings);
	editor.setText("  !ls");
	let aborted = 0;
	editor.onEscape = () => { aborted++; };
	editor.handleInput("\x1b");
	assert.equal(aborted, 1, "Pi detects bash mode from the trimmed start of the text, so this gate must match the same rule");
	editor.dispose();
});

// ---------------------------------------------------------------------------
// /gentle:double-esc-cancel (issue #1163). Unlike /gentle:background-subagents,
// no argument toggles the effective policy rather than merely reporting it.
// ---------------------------------------------------------------------------

test("gentle:double-esc-cancel is registered and declares user-initiated sub-actions with a toggling no-argument form", () => {
	const { pi, commands } = fakePi();
	gentleShell(pi, {});
	const command = commands.get("gentle:double-esc-cancel");
	assert.ok(command, "gentle:double-esc-cancel must be registered");
	assert.match(command!.description ?? "", /status\|enable\|disable/);
	assert.match(command!.description ?? "", /no argument toggles/);
});

test("gentle:double-esc-cancel status reports off by default and writes nothing", async (t) => {
	const configHome = scopedDoubleEscCancelConfigHome(t);
	const { pi, commands } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: configHome });
	const { ctx, ui } = fakeContext();
	await commands.get("gentle:double-esc-cancel")!.handler("status", ctx);
	assert.equal(ui.notices.length, 1);
	assert.match(ui.notices[0]!, /^double-esc-cancel: off \(decided by built-in default\)/);
	assert.equal(existsSync(join(configHome, "double-esc-cancel.json")), false);
});

test("gentle:double-esc-cancel enable writes the global file, reports it, and takes effect immediately", async (t) => {
	const configHome = scopedDoubleEscCancelConfigHome(t);
	const { pi, commands } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: configHome });
	const { ctx, ui } = fakeContext();
	await commands.get("gentle:double-esc-cancel")!.handler("enable", ctx);
	assert.match(ui.notices[0]!, /^double-esc-cancel: on \(decided by global file/);
	assert.match(ui.notices[0]!, /Wrote on to the global file/);
	assert.deepEqual(
		JSON.parse(readFileSync(join(configHome, "double-esc-cancel.json"), "utf8")),
		{ schema: "gentle-pi.double-esc-cancel/v1", policy: "on" },
	);
});

test("gentle:double-esc-cancel disable writes off", async (t) => {
	const configHome = scopedDoubleEscCancelConfigHome(t);
	const { pi, commands } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: configHome });
	const { ctx, ui } = fakeContext();
	await commands.get("gentle:double-esc-cancel")!.handler("enable", ctx);
	await commands.get("gentle:double-esc-cancel")!.handler("disable", ctx);
	assert.match(ui.notices[1]!, /^double-esc-cancel: off \(decided by global file/);
	assert.deepEqual(
		JSON.parse(readFileSync(join(configHome, "double-esc-cancel.json"), "utf8")),
		{ schema: "gentle-pi.double-esc-cancel/v1", policy: "off" },
	);
});

test("gentle:double-esc-cancel with no argument toggles the effective policy each time", async (t) => {
	const configHome = scopedDoubleEscCancelConfigHome(t);
	const { pi, commands } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: configHome });
	const { ctx, ui } = fakeContext();
	await commands.get("gentle:double-esc-cancel")!.handler("", ctx);
	assert.match(ui.notices[0]!, /^double-esc-cancel: on /, "off -> on on the first toggle");
	await commands.get("gentle:double-esc-cancel")!.handler("", ctx);
	assert.match(ui.notices[1]!, /^double-esc-cancel: off /, "on -> off on the second toggle");
});

test("gentle:double-esc-cancel reports a malformed global file as fail-closed, not as an ordinary off", async (t) => {
	const configHome = scopedDoubleEscCancelConfigHome(t);
	mkdirSync(configHome, { recursive: true });
	writeFileSync(join(configHome, "double-esc-cancel.json"), "{malformed");
	const { pi, commands } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: configHome });
	const { ctx, ui } = fakeContext();
	await commands.get("gentle:double-esc-cancel")!.handler("status", ctx);
	assert.match(ui.notices[0]!, /present but malformed/);
});

test("gentle:double-esc-cancel an unknown sub-action warns and changes nothing", async (t) => {
	const configHome = scopedDoubleEscCancelConfigHome(t);
	const { pi, commands } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: configHome });
	const { ctx, ui } = fakeContext();
	await commands.get("gentle:double-esc-cancel")!.handler("toggle", ctx);
	assert.match(ui.notices[0]!, /Unknown \/gentle:double-esc-cancel sub-action "toggle"/);
	assert.equal(existsSync(join(configHome, "double-esc-cancel.json")), false);
});

test("gentle:double-esc-cancel enable updates the in-memory policy so an already-installed prompt picks it up without re-reading the file", async (t) => {
	const configHome = scopedDoubleEscCancelConfigHome(t);
	const { pi, handlers, commands } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: configHome });
	const { ctx, ui } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers, escapeKeybindings);
	let aborted = 0;
	editor.onEscape = () => { aborted++; };
	for (const handler of handlers.get("agent_start") ?? []) handler({}, ctx);
	editor.handleInput("\x1b");
	assert.equal(aborted, 1, "off by default: the first Esc still aborts");
	await commands.get("gentle:double-esc-cancel")!.handler("enable", ctx);
	editor.handleInput("\x1b");
	assert.equal(aborted, 1, "now on: the same prompt instance must swallow the first Esc instead of aborting");
	assert.match(stripAnsi(editor.render(60).join("\n")), /esc again to cancel/);
	editor.dispose();
});

test("gentle:double-esc-cancel re-syncs the keypress gate from the global file so status, toggle direction, and Esc behavior agree", async (t) => {
	const configHome = scopedDoubleEscCancelConfigHome(t);
	const { pi, handlers, commands } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: configHome });
	const { ctx, ui } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers, escapeKeybindings);
	let aborted = 0;
	editor.onEscape = () => { aborted++; };
	for (const handler of handlers.get("agent_start") ?? []) handler({}, ctx);
	// Another session (or a hand edit) turns the preference on underneath this one.
	mkdirSync(configHome, { recursive: true });
	writeFileSync(join(configHome, "double-esc-cancel.json"), JSON.stringify({ schema: "gentle-pi.double-esc-cancel/v1", policy: "on" }));
	await commands.get("gentle:double-esc-cancel")!.handler("status", ctx);
	assert.match(ui.notices[0]!, /^double-esc-cancel: on \(decided by global file/);
	editor.handleInput("\x1b");
	assert.equal(aborted, 0, "status reported on, so the gate must swallow the first Esc rather than abort");
	assert.match(stripAnsi(editor.render(60).join("\n")), /esc again to cancel/);
	// The no-argument toggle flips relative to that same on-disk value: on -> off.
	await commands.get("gentle:double-esc-cancel")!.handler("", ctx);
	assert.match(ui.notices[1]!, /^double-esc-cancel: off /);
	assert.deepEqual(JSON.parse(readFileSync(join(configHome, "double-esc-cancel.json"), "utf8")), { schema: "gentle-pi.double-esc-cancel/v1", policy: "off" });
	editor.dispose();
});

test("gentleShell leaves an editor another extension already installed", () => {
	const { pi, handlers } = fakePi();
	gentleShell(pi, {});
	const theirs = () => ({});
	const { ctx, ui } = fakeContext({ editorFactory: theirs });
	for (const handler of handlers.get("session_start") ?? []) handler({}, ctx);
	assert.equal(ui.editorFactory, theirs);
	assert.notEqual(ui.workingVisible, false, "a custom owner still needs native working feedback");
});

test("Gentle replaces its retained factory on reload so new lifecycle handlers own the prompt", () => {
	const first = fakePi();
	gentleShell(first.pi, {});
	const { ctx, ui } = fakeContext();
	const oldEditor = installedPrompt(ctx, ui, first.handlers);
	const previousFactory = ui.editorFactory;
	const next = fakePi();
	gentleShell(next.pi, {});
	const editor = installedPrompt(ctx, ui, next.handlers);
	try {
		assert.notEqual(ui.editorFactory, previousFactory);
		for (const handler of next.handlers.get("agent_start") ?? []) handler({}, ctx);
		assert.match(stripAnsi(editor.render(60)[0]), /working/);
	} finally {
		oldEditor.dispose();
		editor.dispose();
	}
});

const footerData = { getGitBranch: () => "main", getExtensionStatuses: () => new Map(), getAvailableProviderCount: () => 1, onBranchChange: () => () => {} };

function renderFooter(ui: FakeUi): string {
	const factory = ui.footerFactory as (tui: unknown, theme: ShellBarTheme, footerData: unknown) => { render(width: number): string[] };
	return factory(fakeTui, plainTheme, footerData).render(160)[0];
}

// Changes refreshes from Git off the turn-end path; let the fake scan land.
const changesSettled = () => backgroundChangeRefreshesSettled();

// Changes reads each root's Git state and nothing else: worktree labels,
// status and numstat against HEAD, and a lazy diff of the selected file.
const gitStateOnly = (git: readonly string[][]) => git.length > 0 && git.every((args) => {
 const command = args[0] === "-C" ? args.slice(2) : args;
 return (command[0] === "worktree" && command[1] === "list") || (command[0] === "status" && command.includes("--porcelain=v1"))
  || (command[0] === "diff" && command.includes("HEAD")) || command[0] === "symbolic-ref" || (command[0] === "rev-parse" && command.includes("--verify"));
});

test("Changes lists the session root's Git state at turn end, never at startup", async () => {
 const { pi, handlers, git } = fakePi([{numstat:"2\t0\tlib/b.ts\n",porcelain:" M lib/b.ts\0?? other.ts\0"},{numstat:"3\t0\tlib/b.ts\n",porcelain:" M lib/b.ts\0?? other.ts\0"}]);
 gentleShell(pi,{});
 const {ctx,ui}=fakeContext();
 await fire(handlers,"session_start",ctx);
 assert.equal(git.length,0);
 assert.equal(ui.widgets.has("gentle-shell-changes"),false);
 await fire(handlers,"agent_end",ctx);
 await changesSettled();
 const factory=ui.widgets.get("gentle-shell-changes") as any;
 assert.match(factory(fakeTui,plainTheme).render(140)[0],/2 files · \+2 −0/, "files no agent wrote are listed too: Git decides");
 assert.match(renderFooter(ui),/main ±2/);
 const rail = sidebarState(fakeTui as unknown as TUI).parts.get("footer")!;
 const digest = rail.digest!();
 assert.match(rail.render(46).join("\n"), /2 files\n {2}\+2 −0/);
 await fire(handlers,"agent_end",ctx);
 await changesSettled();
 assert.notEqual(rail.digest!(), digest, "same-count line changes invalidate the unified Status");
 assert.match(rail.render(46).join("\n"), /2 files\n {2}\+3 −0/);
 assert.ok(gitStateOnly(git), JSON.stringify(git));
 assert.ok(git.every((args) => args[1] === "/repo"), "only the session's own root is scanned");
 await fire(handlers,"session_shutdown",ctx);
});

test("committed work leaves the widget and the footer counter at the next turn end", async () => {
 const { handlers, git, pi } = fakePi([{numstat:"1\t0\tlib/b.ts\n",porcelain:" M lib/b.ts\0"},{numstat:"",porcelain:""}]);
 gentleShell(pi,{});
 const {ctx,ui}=fakeContext();
 await fire(handlers,"session_start",ctx);
 assert.equal(git.length,0,"startup never scans");
 await fire(handlers,"agent_end",ctx);
 await changesSettled();
 assert.match(renderFooter(ui),/main ±1/);
 await fire(handlers,"agent_end",ctx);
 await changesSettled();
 assert.doesNotMatch(renderFooter(ui),/±/);
 assert.equal(ui.widgets.has("gentle-shell-changes"),false);
 await fire(handlers,"session_shutdown",ctx);
});

test("a turn end never waits for Git", async () => {
 const { pi, handlers } = fakePi();
 (pi as unknown as { exec: () => Promise<never> }).exec = () => new Promise<never>(() => {});
 gentleShell(pi,{});
 const {ctx}=fakeContext();
 await fire(handlers,"session_start",ctx);
 await Promise.race([fire(handlers,"agent_end",ctx), new Promise((_, reject) => setTimeout(() => reject(new Error("agent_end waited for Git")), 100))]);
 await fire(handlers,"session_shutdown",ctx);
});

test("explicit registration validates the clone, and a clean registered root shows no Changes", async () => {
	const { pi, handlers, commands, tools } = fakePi();
	let bootstrapped = false;
	gentleShell(pi, { GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, {
		resolveWorktree: (path) => bootstrapped ? { root: path === "." ? "/repo" : path, commonDir: path === "/foreign" ? "/foreign/git" : "/repo/.git" } : undefined,
	});
	const { ctx, ui } = fakeContext();
	const manager = ctx.sessionManager;
	await fire(handlers, "session_start", ctx);
	const register = tools.get("session_worktree_register")!;
	await assert.rejects(register.execute("before", { path: "/repo" }, undefined, undefined, ctx), /same Git clone/);
	bootstrapped = true;
	await register.execute("after", { path: "/repo" }, undefined, undefined, ctx);
	await register.execute("dedup", { path: "/repo" }, undefined, undefined, ctx);
	await assert.rejects(register.execute("foreign", { path: "/foreign" }, undefined, undefined, ctx), /same Git clone/);
	await assert.rejects(register.execute("foreign", { path: "/foreign" }, undefined, undefined, ctx), /subagent_run with repository_root/);
	assert.equal(ctx.sessionManager, manager);
	assert.equal(ctx.sessionManager.getEntries().length, 1);
	await commands.get("gentle:changes")!.handler("", ctx);
	assert.match(ui.notices.join("\n"), /No uncommitted changes/);
	assert.equal(ui.overlay, undefined);
	await fire(handlers, "session_shutdown", ctx);
});

test("native Changes preserves overlapping refresh coalescing", async () => {
 const { pi, handlers, commands } = fakePi();
 let hold = false, release: (() => void) | undefined, count = 0;
 gentleShell(pi, { GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, { activeProfile: () => undefined, rootExists: () => true, resolveWorktree: () => ({ root: "/repo", commonDir: "/repo/.git" }) as never, gitRunner: () => async args => {
  if (args[0] === "status") { count++; if (hold) { hold = false; await new Promise<void>(resolve => { release = resolve; }); } return { code: 0, stdout: " M file.ts\0" }; }
  return { code: 0, stdout: args[0] === "worktree" ? "worktree /repo\0branch refs/heads/main\0\0" : args[0] === "diff" ? "" : "main" };
 } });
 const { ctx, ui, overlayReady } = fakeContext();
 await fire(handlers, "session_start", ctx);
 const opened = commands.get("gentle:changes")!.handler("", ctx); await overlayReady;
 try {
  const view = ui.overlayView!; view.handleInput("\r"); await new Promise(resolve => setTimeout(resolve, 20));
  hold = true; view.handleInput("r");
  for (let i = 0; i < 100 && !release; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(release); view.handleInput("r"); const before = count; release!();
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(count, before, "native tracker preserves baseline overlap behavior");
 } finally { ui.closeOverlay?.(); await opened; await fire(handlers, "session_shutdown", ctx); }
});

test("a registered worktree opens Changes as its own group", async () => {
 const {pi,handlers,commands,tools,git}=fakePi([{numstat:"",porcelain:" M file.ts\0?? dirty.ts\0"}]);
 gentleShell(pi,{});
 const {ctx,ui,overlayReady}=fakeContext();
 await fire(handlers,"session_start",ctx);
 await tools.get("session_worktree_register")!.execute("r",{path:"/linked"},undefined,undefined,ctx);
 const opened=commands.get("gentle:changes")!.handler("",ctx);
 await overlayReady;
 try {
  const rendered=ui.overlayView!.render(140).join("\n");
  assert.match(rendered,/main · repo/);
  assert.match(rendered,/detached · linked/, "a root outside the worktree list asks for its own HEAD");
  assert.ok(gitStateOnly(git), JSON.stringify(git));
 } finally { ui.closeOverlay?.(); await opened; await fire(handlers,"session_shutdown",ctx); }
});

// /gentle:changes opens like Gentle Agents: a full-terminal overlay whose
// native fullscreen wrapper still routes mouse events to the changes view.
test("Changes opens full screen and the wrapper keeps mouse hit-testing aligned", async () => {
 const {pi,handlers,commands}=fakePi([{numstat:"",porcelain:" M file.ts\0?? dirty.ts\0"}]);
 gentleShell(pi,{});
 const {ctx,ui,overlayReady}=fakeContext();
 await fire(handlers,"session_start",ctx);
 const opened=commands.get("gentle:changes")!.handler("",ctx);
 await overlayReady;
 const overlay=ui.overlayView as unknown as { render(width: number): string[]; handleInput(data: string): void; handleMouse(event: unknown): unknown };
 const at=(type: string, x: number, y: number) => ({ type, button: type === "move" ? "none" : "left", x, y, screenX: x, screenY: y, width: 140, height: 40, shift: false, alt: false, ctrl: false });
 try {
  assert.deepEqual(ui.customOptions?.at(-1), { overlay: true, overlayOptions: { width: "100%", maxHeight: "100%", margin: 0, anchor: "center" } });
  assert.equal(overlay.render(140).length, 40, "the overlay uses every terminal row");
  overlay.handleInput("\r");
  overlay.render(140);
  const { handled, render } = overlay.handleMouse(at("click", 3, 3)) as { handled?: boolean; render?: boolean };
  assert.deepEqual({ handled, render }, { handled: true, render: true });
  assert.match(overlay.render(140)[3]!, /▸   M file\.ts/, "a click through the wrapper selects the file");
  overlay.handleInput("F");
  assert.match(overlay.render(140)[1]!, /^│ M file\.ts +│$/, "F switches to diff-only inside the fullscreen overlay");
 } finally { ui.closeOverlay?.(); await opened; }
 const reopened=commands.get("gentle:changes")!.handler("",ctx);
 for (let attempt=0; attempt<100 && ui.overlayView===overlay; attempt++) await new Promise((resolve)=>setTimeout(resolve,5));
 try {
  assert.match(ui.overlayView!.render(140)[1]!, /main · repo/, "diff-only mode is not persisted across openings");
 } finally { ui.closeOverlay?.(); await reopened; await fire(handlers,"session_shutdown",ctx); }
});

test("new sessions do not inherit another session's worktrees", async () => {
 const h=fakePi(); gentleShell(h.pi,{});
 const first=fakeContext();
 await fire(h.handlers,"session_start",first.ctx);
 await h.tools.get("session_worktree_register")!.execute("r",{path:"/linked"},undefined,undefined,first.ctx);
 // The registration kicks off its own async scan; settle it so its Git calls
 // cannot land after the next session clears the shared call log.
 await changesSettled();
 await fire(h.handlers,"session_shutdown",first.ctx);
 const next=fakeContext({entries:[...first.ctx.sessionManager.getEntries()]});
 (next.ctx.sessionManager as any).getSessionId=()=>"new-session";
 await fire(h.handlers,"session_start",next.ctx);
 h.git.length=0;
 await fire(h.handlers,"agent_end",next.ctx);
 await changesSettled();
 assert.ok(h.git.length>0);
 assert.ok(h.git.every((args)=>args[1]==="/repo"), JSON.stringify(h.git));
 await fire(h.handlers,"session_shutdown",next.ctx);
});

test("registered canonical root governs real Git discovery, status and diff despite inherited routing", async (t) => {
	const fixture = realpathSync(mkdtempSync(join(tmpdir(), "shell-git-routing-")));
	t.after(() => rmSync(fixture, { recursive: true, force: true }));
	const selected = join(fixture, "selected");
	const foreign = join(fixture, "foreign");
	const empty = join(fixture, "empty");
	mkdirSync(empty);
	writeFileSync(join(empty, "config"), "");
	const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
	Object.assign(cleanEnv, { GIT_CONFIG_GLOBAL: join(empty, "config"), GIT_CONFIG_NOSYSTEM: "1" });
	const git = (cwd: string, args: string[]) => execFileSync("git", ["-C", cwd, "-c", `core.hooksPath=${empty}`, "-c", "commit.gpgsign=false", ...args], { env: cleanEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
	for (const root of [selected, foreign]) {
		git(fixture, ["init", "--initial-branch=main", `--template=${empty}`, root]);
		writeFileSync(join(root, "tracked.txt"), "before\n");
		git(root, ["add", "tracked.txt"]);
		git(root, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "Fixture"]);
	}
	writeFileSync(join(selected, "tracked.txt"), "selected change\n");
	writeFileSync(join(selected, "selected-only.txt"), "selected untracked\n");
	writeFileSync(join(foreign, "tracked.txt"), "foreign change\n");
	writeFileSync(join(foreign, "foreign-only.txt"), "foreign untracked\n");
	const poisoned = { ...cleanEnv, GIT_DIR: join(foreign, ".git"), GIT_WORK_TREE: foreign, GIT_INDEX_FILE: join(foreign, ".git", "index") };
	const h = fakePi();
	// Pi exec has no env option and inherits routing. Model that boundary with
	// a child-only env, without changing this test process's environment.
	h.pi.exec = ((command: string, args: string[], options: { timeout?: number } = {}) => new Promise((resolve) => {
		execFile(command, args, { env: poisoned, encoding: "utf8", timeout: options.timeout, maxBuffer: Infinity }, (error, stdout, stderr) => {
			// Pi 1.5's ExecResult adds `truncated`; an unbounded maxBuffer never truncates. A named object keeps Pi 1.4's narrower type from rejecting it.
			const result = { stdout, stderr, code: error ? typeof error.code === "number" ? error.code : 1 : 0, killed: Boolean(error?.killed), truncated: false };
			resolve(result);
		});
	})) as ExtensionAPI["exec"];
	const { ctx, ui, overlayReady } = fakeContext();
	(ctx as unknown as { cwd: string }).cwd = selected;
	(ctx.sessionManager as unknown as { getCwd(): string }).getCwd = () => selected;
	const run = shellGitRunner(selected, poisoned);
	const discovery = await run(["worktree", "list", "--porcelain", "-z"]);
	assert.match(discovery.stdout, new RegExp(`worktree ${selected}`));
	assert.ok(!discovery.stdout.includes(foreign));
	installGentleShell(h.pi, isolatedEnv({ GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }), { devBinary: () => undefined, gitRunner: (cwd) => shellGitRunner(cwd, poisoned) });
	await fire(h.handlers, "session_start", ctx);
	t.after(() => fire(h.handlers, "session_shutdown", ctx));
	assert.equal(ui.widgets.has("gentle-shell-changes"), false, "startup never scans the repository");
	const diff = await loadFileDiff(run, { path: "tracked.txt", added: 1, deleted: 1, status: CHANGE_STATUS.MODIFIED });
	assert.match(diff, /\+selected change/);
	assert.doesNotMatch(diff, /foreign change/);
	const untracked = await loadFileDiff(run, { path: "selected-only.txt", added: 1, deleted: 0, status: CHANGE_STATUS.UNTRACKED });
	assert.match(untracked, /\+selected untracked/);
	assert.equal((await run(["rev-parse", "--verify", "missing-ref"])).code, 128, "Git failure codes stay intact");
	assert.equal(poisoned.GIT_DIR, join(foreign, ".git"), "caller environment is not mutated");
	assert.equal((await shellGitRunner(selected, { PATH: empty })(["status"])).code, 1, "spawn errors remain failed results rather than uncaught exceptions");
	writeFileSync(join(selected, "tracked.txt"), "selected large line\n".repeat(70_000) + "selected final marker\n");
	const largeDiff = await run(["diff", "HEAD", "--", "tracked.txt"]);
	assert.equal(largeDiff.code, 0);
	assert.ok(largeDiff.stdout.length > 1024 * 1024, "output must not inherit execFile's default one MiB cap");
	assert.match(largeDiff.stdout, /\+selected final marker/);
	const bounded = shellGitRunner(selected, poisoned, execFile, DIFF_MAX_BYTES);
	assert.equal((await bounded(["diff", "HEAD", "--", "tracked.txt"])).truncated, true, "the diff runner stops at its bound instead of buffering everything");
	assert.ok(await loadFileDiff(bounded, { path: "tracked.txt", added: 70_001, deleted: 1, status: CHANGE_STATUS.MODIFIED }) === DIFF_TOO_LARGE);
	const opened = h.commands.get("gentle:changes")!.handler("", ctx);
	await overlayReady;
	const trees = (ui.overlayView as unknown as { children: Array<{ trees: Array<{ root: string; model: { files: Array<{ path: string }> } }> }> }).children[0]!.trees;
	assert.deepEqual(trees.map((tree) => [tree.root, tree.model.files.map((file) => file.path)]), [[selected, ["selected-only.txt", "tracked.txt"]]], "inherited routing never lists the foreign repository");
	ui.closeOverlay?.();
	await opened;
});

test("loadFileDiff asks git for a HEAD diff, or a no-index diff for untracked files", async () => {
	const calls: string[][] = [];
	const git = async (args: string[]) => {
		calls.push(args);
		return { stdout: "@@ -0,0 +1 @@\n+hello", code: args.includes("--no-index") ? 1 : 0 };
	};
	assert.match(await loadFileDiff(git, { path: "lib/a.ts", added: 1, deleted: 0, status: CHANGE_STATUS.MODIFIED }), /\+hello/);
	assert.match(await loadFileDiff(git, { path: "notes.md", added: 0, deleted: 0, status: CHANGE_STATUS.UNTRACKED }), /\+hello/);
	assert.deepEqual(calls, [
		["diff", "HEAD", "--", "lib/a.ts"],
		["diff", "--no-index", "--", "/dev/null", "notes.md"],
	]);
});

test("loadFileDiff discards partial output after the shell Git deadline", async (t) => {
	for (const { status, exitCode, error, expectedArgs } of [
		{ status: CHANGE_STATUS.MODIFIED, exitCode: 0, error: null, expectedArgs: ["diff", "HEAD", "--", "file.txt"] },
		{ status: CHANGE_STATUS.UNTRACKED, exitCode: null, error: Object.assign(new Error("different"), { code: 1 }), expectedArgs: ["diff", "--no-index", "--", "/dev/null", "file.txt"] },
	]) {
		await t.test(status, async (t) => {
			t.mock.timers.enable({ apis: ["setTimeout"] });
			const events: string[] = [];
			const partial = "@@ -0,0 +1 @@\n+partial";
			let calledArgs: readonly string[] = [];
			const fake = ((command: string, args: readonly string[], options: Record<string, unknown>, callback: (error: Error | null, stdout: string, stderr: string) => void) => {
				void command; void options;
				calledArgs = args;
				return {
					pid: 8, exitCode, signalCode: null,
					kill() { events.push("kill"); },
					stdout: { destroy() { events.push("stdout"); callback(error, partial, ""); } },
					stderr: { destroy() { events.push("stderr"); } },
				} as unknown as import("node:child_process").ChildProcess;
			}) as typeof import("node:child_process").execFile;
			const run = shellGitRunner("/repo", {}, fake, Infinity, () => events.push("tree"));
			const diff = loadFileDiff(async (args) => {
				const result = await run(args);
				assert.equal(result.code, 1);
				assert.equal(result.stdout, partial, "diagnostic output remains available to other consumers");
				return result;
			}, { path: "file.txt", added: 1, deleted: 0, status });
			t.mock.timers.tick(5_000);
			t.mock.timers.tick(1_000);
			assert.deepEqual(calledArgs, ["-C", "/repo", ...expectedArgs]);
			assert.deepEqual(events, exitCode === null ? ["tree", "kill", "stdout", "stderr"] : ["stdout", "stderr"]);
			assert.equal(await diff, "", "a timed-out partial diff must not be displayed");
		});
	}
});

test("loadFileDiff discards partial output after execFile's deadline", { skip: process.platform === "win32" }, async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const partial = "@@ -0,0 +1 @@\n+partial";
	const fake = ((command: string, args: readonly string[], options: { timeout?: number }, callback: (error: Error | null, stdout: string, stderr: string) => void) => {
		void command; void args;
		assert.equal(options.timeout, 5_000);
		setTimeout(() => callback(Object.assign(new Error("timed out"), { code: null, killed: true, signal: "SIGTERM" }), partial, ""), options.timeout);
	}) as typeof import("node:child_process").execFile;
	const run = shellGitRunner("/repo", {}, fake);
	const diff = loadFileDiff(async (args) => {
		const result = await run(args);
		assert.equal(result.code, 1);
		assert.equal(result.stdout, partial);
		return result;
	}, { path: "file.txt", added: 1, deleted: 0, status: CHANGE_STATUS.MODIFIED });
	t.mock.timers.tick(5_000);
	assert.equal(await diff, "", "a timed-out partial diff must not be displayed");
});

test("loadFileDiff preserves completed shell Git results and bounded output", async () => {
	for (const { status, error, stdout, expected } of [
		{ status: CHANGE_STATUS.MODIFIED, error: null, stdout: "+tracked\n", expected: "+tracked\n" },
		{ status: CHANGE_STATUS.UNTRACKED, error: Object.assign(new Error("different"), { code: 1 }), stdout: "+new\n", expected: "+new\n" },
		{ status: CHANGE_STATUS.MODIFIED, error: Object.assign(new Error("max buffer"), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" }), stdout: "+partial", expected: DIFF_TOO_LARGE },
	]) {
		const fake = ((command: string, args: readonly string[], options: Record<string, unknown>, callback: (error: Error | null, stdout: string, stderr: string) => void) => {
			void command; void args; void options;
			callback(error, stdout, "");
		}) as typeof import("node:child_process").execFile;
		const run = shellGitRunner("/repo", {}, fake, DIFF_MAX_BYTES, () => assert.fail("completed Git must not be killed"));
		assert.equal(await loadFileDiff(run, { path: "file.txt", added: 1, deleted: 0, status }), expected);
	}
});

test("loadFileDiff replaces one oversized diff with a short open-in-editor line", async () => {
	const answer = (stdout: string, truncated?: boolean) => async () => ({ stdout, code: 0, ...(truncated ? { truncated } : {}) });
	const file = { path: "big.ts", added: 1, deleted: 0, status: CHANGE_STATUS.MODIFIED };
	// assert.ok keeps a failure from printing megabytes of diff.
	assert.ok(await loadFileDiff(answer("+x\n".repeat(DIFF_MAX_LINES + 1)), file) === DIFF_TOO_LARGE, "too many lines");
	assert.ok(await loadFileDiff(answer("+" + "x".repeat(DIFF_MAX_BYTES)), file) === DIFF_TOO_LARGE, "too many bytes");
	assert.ok(await loadFileDiff(answer("+partial", true), file) === DIFF_TOO_LARGE, "a runner that hit its buffer bound");
	assert.match(DIFF_TOO_LARGE, /too large.*o.*editor/i);
	assert.equal(await loadFileDiff(answer("+x\n".repeat(10)), file), "+x\n".repeat(10));
});

test("shell Git runner hides initial and repeated background polling children", async () => {
	const calls: Array<{ command: string; args: readonly string[]; options: Record<string, unknown> }> = [];
	const run = ((command: string, args: readonly string[], options: Record<string, unknown>, callback: (error: Error | null, stdout: string, stderr: string) => void) => {
		calls.push({ command, args, options });
		callback(null, "", "");
	}) as typeof import("node:child_process").execFile;
	const git = shellGitRunner("/repo with spaces & metacharacters", { PATH: process.env.PATH }, run);
	await git(["status", "--porcelain=v1", "-z"]);
	await git(["status", "--porcelain=v1", "-z"]);
	assert.equal(calls.length, 2, "the same safe runner serves startup and repeated polling");
	for (const call of calls) {
		assert.equal(call.command, "git");
		assert.deepEqual(call.args, ["-C", "/repo with spaces & metacharacters", "status", "--porcelain=v1", "-z"]);
		assert.equal(call.options.shell, false);
		assert.equal(call.options.windowsHide, true);
	}
});

// #927: on Windows a status scan that passes the timeout leaves its real work
// running in a git descendant, because Node's own timeout kill reaches only the
// direct child. The shell runner must kill the whole tree itself, so repeated
// timeouts cannot pile up orphaned git.exe processes until RAM is exhausted.
test("a shell Git scan that passes its timeout kills the whole process tree", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const killed: number[] = [];
	const kill = (pid: number) => killed.push(pid);
	const fake = (answer: (callback: (error: Error | null, stdout: string, stderr: string) => void) => void, pid: number) => ((command: string, args: readonly string[], options: Record<string, unknown>, callback: (error: Error | null, stdout: string, stderr: string) => void) => {
		void command; void args; void options;
		answer(callback);
		return { pid, exitCode: null, signalCode: null, kill() {} } as unknown as import("node:child_process").ChildProcess;
	}) as typeof import("node:child_process").execFile;

	// A scan that never answers is tree-killed once the timeout elapses.
	void shellGitRunner("/big-repo", { PATH: process.env.PATH }, fake(() => {}, 4242), Infinity, kill)(["status", "--porcelain=v1", "--untracked-files=all", "-z"]);
	assert.deepEqual(killed, [], "nothing is killed before the timeout");
	t.mock.timers.tick(60_000);
	assert.deepEqual(killed, [4242], "the timed-out scan kills its whole process tree");

	// A scan that answers never arms the killer at all, even long after.
	await shellGitRunner("/big-repo", { PATH: process.env.PATH }, fake((callback) => callback(null, "", ""), 7), Infinity, kill)(["status"]);
	t.mock.timers.tick(60_000);
	assert.deepEqual(killed, [4242], "a completed scan never kills a tree");
});

// A descendant that inherited the pipes can hold a timed-out scan open after the
// direct child exits, so the runner cuts them instead of waiting forever.
test("a timed-out scan whose child never exits has its pipes cut", (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const events: string[] = [];
	const hung = ((command: string, args: readonly string[], options: Record<string, unknown>, callback: (error: Error | null, stdout: string, stderr: string) => void) => {
		void command; void args; void options; void callback;
		return {
			pid: 5,
			exitCode: null,
			signalCode: null,
			kill() { events.push("kill"); },
			stdout: { destroy() { events.push("stdout"); } },
			stderr: { destroy() { events.push("stderr"); } },
		} as unknown as import("node:child_process").ChildProcess;
	}) as typeof import("node:child_process").execFile;

	void shellGitRunner("/big-repo", { PATH: process.env.PATH }, hung, Infinity, () => events.push("tree"))(["status"]);
	t.mock.timers.tick(5_000);
	assert.deepEqual(events, ["tree"], "the tree kill lands when the scan passes its timeout");
	t.mock.timers.tick(5_000);
	assert.deepEqual(events, ["tree", "kill", "stdout", "stderr"], "then the pipes are cut so the scan can settle");
});

// Cutting the pipes makes execFile report the dead child's own exit code, so a
// timed-out scan can arrive as a clean exit with a truncated porcelain. The
// deadline has to win over that: a partial inventory must never read as success.
test("a timed-out scan that ends with exit 0 still reports failure", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	let answer: ((error: Error | null, stdout: string, stderr: string) => void) | undefined;
	const fake = ((command: string, args: readonly string[], options: Record<string, unknown>, callback: (error: Error | null, stdout: string, stderr: string) => void) => {
		void command; void args; void options;
		answer = callback;
		return {
			pid: 8,
			exitCode: null,
			signalCode: null,
			kill() {},
			stdout: { destroy() { answer?.(null, "partial porcelain", ""); } },
			stderr: { destroy() {} },
		} as unknown as import("node:child_process").ChildProcess;
	}) as typeof import("node:child_process").execFile;

	const scan = shellGitRunner("/big-repo", { PATH: process.env.PATH }, fake, Infinity, () => {})(["status", "--porcelain=v1", "-z"]);
	t.mock.timers.tick(5_000);
	t.mock.timers.tick(5_000);
	const result = await scan;
	assert.equal(result.code, 1, "a scan that passed its deadline is a failure, not a partial success");
	assert.equal(result.stdout, "partial porcelain", "the partial output is still available for diagnostics");
});

test("a timed-out scan whose direct child already exited skips the tree kill", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const events: string[] = [];
	let answer: ((error: Error | null, stdout: string, stderr: string) => void) | undefined;
	// execFile answers only once every inherited pipe has closed, so the scan
	// must stay pending until the last one is cut.
	const closed = new Set<string>();
	const cutPipe = (name: "stdout" | "stderr") => {
		events.push(name);
		closed.add(name);
		if (closed.size === 2) answer?.(null, "", "");
	};
	let settled = false;
	// taskkill walks the tree from a live parent, so with the direct child gone
	// the call can only answer "process not found": the pipes are all that is left.
	const exited = ((command: string, args: readonly string[], options: Record<string, unknown>, callback: (error: Error | null, stdout: string, stderr: string) => void) => {
		void command; void args; void options;
		answer = callback;
		return {
			pid: 6,
			exitCode: 0,
			signalCode: null,
			kill() { events.push("kill"); },
			stdout: { destroy() { cutPipe("stdout"); } },
			stderr: { destroy() { cutPipe("stderr"); } },
		} as unknown as import("node:child_process").ChildProcess;
	}) as typeof import("node:child_process").execFile;

	const scan = shellGitRunner("/big-repo", { PATH: process.env.PATH }, exited, Infinity, () => events.push("tree"))(["status"]);
	void scan.then(() => { settled = true; });
	t.mock.timers.tick(5_000);
	assert.deepEqual(events, [], "an exited direct child is not killed again");
	await Promise.resolve();
	assert.equal(settled, false, "the deadline alone does not settle the scan while a pipe is open");
	t.mock.timers.tick(5_000);
	assert.deepEqual(events, ["stdout", "stderr"], "the pipes are still cut so the scan can settle");
	assert.equal((await scan).code, 1, "a timed-out scan stays a failure after the pipes are cut");
});

// The next two edge cases come from #1691 by @dnlrsls: a spawn that fails
// before or after the child exists must settle as a failed scan and never
// leave a deadline armed to tree-kill a process that was never running.
test("a shell Git scan whose spawn throws synchronously resolves as a failure without killing", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const killed: number[] = [];
	const throwing = ((command: string, args: readonly string[], options: Record<string, unknown>, callback: (error: Error | null, stdout: string, stderr: string) => void) => {
		void command; void args; void options; void callback;
		throw new Error("spawn failed");
	}) as unknown as typeof import("node:child_process").execFile;

	for (const killer of [(pid: number) => killed.push(pid), undefined]) {
		const result = await shellGitRunner("/repo", { PATH: process.env.PATH }, throwing, Infinity, killer)(["status"]);
		assert.equal(result.code, 1, "a spawn that throws is a failed scan, not a rejected promise");
		assert.equal(result.stdout, "");
	}
	t.mock.timers.tick(60_000);
	assert.deepEqual(killed, [], "no deadline is left to kill a tree that never started");
});

test("a shell Git scan whose spawn errors asynchronously before the deadline never kills the tree", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const events: string[] = [];
	let answer: ((error: Error | null, stdout: string, stderr: string) => void) | undefined;
	const fake = ((command: string, args: readonly string[], options: Record<string, unknown>, callback: (error: Error | null, stdout: string, stderr: string) => void) => {
		void command; void args; void options;
		answer = callback;
		return {
			pid: 9,
			exitCode: null,
			signalCode: null,
			kill() { events.push("kill"); },
			stdout: { destroy() { events.push("stdout"); } },
			stderr: { destroy() { events.push("stderr"); } },
		} as unknown as import("node:child_process").ChildProcess;
	}) as typeof import("node:child_process").execFile;

	const scan = shellGitRunner("/repo", { PATH: process.env.PATH }, fake, Infinity, () => events.push("tree"))(["status"]);
	t.mock.timers.tick(1_000);
	answer?.(Object.assign(new Error("spawn git ENOENT"), { code: "ENOENT" }), "", "");
	const result = await scan;
	assert.equal(result.code, 1, "an asynchronous spawn error is a failed scan");
	assert.equal(result.timedOut, undefined, "the scan failed before its deadline");
	t.mock.timers.tick(60_000);
	assert.deepEqual(events, [], "the deadline was cleared, so nothing is killed or cut");
});

test("openInExternalEditor stops the TUI around the editor and honors $VISUAL over $EDITOR", () => {
	const events: string[] = [];
	const host = { stop: () => events.push("stop"), start: () => events.push("start"), requestRender: (force?: boolean) => events.push(`render:${force}`) };
	const spawn = ((command: string, args: string[]) => {
		events.push(`spawn:${command} ${args.join(" ")}`);
		return { status: 0 } as ReturnType<typeof import("node:child_process").spawnSync>;
	}) as typeof import("node:child_process").spawnSync;
	assert.equal(openInExternalEditor(host, "lib/a.ts", { VISUAL: "nvim -u none", EDITOR: "vi" }, spawn), true);
	assert.deepEqual(events, ["stop", "spawn:nvim -u none lib/a.ts", "start", "render:true"]);
	assert.equal(openInExternalEditor(host, "lib/a.ts", {}, spawn), false);
});

test("external editor receives the selected worktree as process cwd", () => {
	let cwd: string | undefined;
	const spawn = ((_command: string, _args: string[], options: { cwd?: string }) => {
		cwd = options.cwd;
		return { status: 0 };
	}) as typeof import("node:child_process").spawnSync;
	openInExternalEditor({ stop() {}, start() {}, requestRender() {} }, "same.ts", { EDITOR: "vi" }, spawn, "/linked");
	assert.equal(cwd, "/linked");
});

test("changesShortcut defaults to alt+g and can be overridden or disabled", () => {
	assert.equal(changesShortcut({}), "alt+g");
	assert.equal(changesShortcut({ GENTLE_PI_SHELL_CHANGES_KEY: "ctrl+shift+g" }), "ctrl+shift+g");
	assert.equal(changesShortcut({ GENTLE_PI_SHELL_CHANGES_KEY: "off" }), undefined);
	assert.equal(changesShortcut({ GENTLE_PI_SHELL_CHANGES_KEY: "" }), undefined);
});

test("gentleShell binds the changes shortcut to the same handler as the command", async () => {
	const { pi, handlers, shortcuts } = fakePi();
	gentleShell(pi, {});
	const { ctx, ui } = fakeContext();
	await fire(handlers, "session_start", ctx);
	const shortcut = shortcuts.get("alt+g");
	assert.ok(shortcut, "alt+g not registered");
	await shortcut.handler(ctx);
	assert.match(ui.notices.join("\n"), /No uncommitted changes/);

	const silent = fakePi();
	gentleShell(silent.pi, { GENTLE_PI_SHELL_CHANGES_KEY: "off" });
	assert.equal(silent.shortcuts.has("alt+g"), false, "the changes shortcut must not register when disabled");
});

test("the legacy watch setting does not poll after the idle load; external edits still appear at turn end", async () => {
	const { pi, handlers, git } = fakePi([{ numstat: "", porcelain: "" }, { numstat: "4\t2\texternal.ts\n", porcelain: " M external.ts\0" }]);
	let tick: (() => void) | undefined;
	gentleShell(pi, { GENTLE_PI_SHELL_CHANGES_WATCH_MS: "5" }, {
		scheduleChangesIdle: (callback) => {
			tick = () => { tick = undefined; callback(); };
			return { cancel: () => { tick = undefined; }, unref() {} };
		},
	});
	const { ctx, ui } = fakeContext();
	await fire(handlers, "session_start", ctx);
	assert.doesNotMatch(renderFooter(ui), /±/);
	assert.ok(tick);
	tick();
	await changesSettled();
	assert.equal(ui.widgets.has("gentle-shell-changes"), false);
	assert.equal(tick, undefined);
	const afterIdle = git.length;
	await new Promise(resolve => setTimeout(resolve, 30));
	assert.equal(git.length, afterIdle);
	await fire(handlers, "agent_end", ctx);
	await changesSettled();
	assert.match(renderFooter(ui), /±1/);
	await fire(handlers, "session_shutdown", ctx);
});

test("opening Changes does not wait for the quiet timer and its inventory covers the idle load", async () => {
	const { pi, handlers, commands, git } = fakePi([{ numstat: "4\t2\texternal.ts\n", porcelain: " M external.ts\0" }]);
	let cancelled = false;
	gentleShell(pi, {}, { scheduleChangesIdle: () => ({ cancel: () => { cancelled = true; }, unref() {} }) });
	const { ctx, ui, overlayReady } = fakeContext();
	await fire(handlers, "session_start", ctx);
	renderFooter(ui);
	assert.equal(git.length, 0);
	const opened = commands.get("gentle:changes")!.handler("", ctx);
	await overlayReady;
	try {
		ui.overlayView!.handleInput("\r");
		assert.match(ui.overlayView!.render(140).join("\n"), /external\.ts/);
		assert.equal(git.filter((args) => args.includes("status")).length, 1);
		assert.equal(cancelled, true);
	} finally {
		ui.closeOverlay?.();
		await opened;
		await fire(handlers, "session_shutdown", ctx);
	}
});

const JWT = `h.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-1" } })).toString("base64url")}.s`;
const USAGE_PAYLOAD = { plan_type: "pro", rate_limit: { primary_window: { used_percent: 40, limit_window_seconds: 604_800, reset_at: 1_788_777_491 } } };

function fakeFetch(payload: unknown = USAGE_PAYLOAD, ok = true) {
	const calls: Array<{ url: string; headers: Record<string, string>; init: RequestInit }> = [];
	const fetchFn = (async (url: string | URL, init?: RequestInit) => {
		calls.push({ url: String(url), headers: (init?.headers ?? {}) as Record<string, string>, init: init ?? {} });
		return { ok, json: async () => payload } as Response;
	}) as typeof fetch;
	return { fetchFn, calls };
}

test("fetchCodexUsage sends the token and account id and parses the payload", async () => {
	const { fetchFn, calls } = fakeFetch();
	const usage = await fetchCodexUsage(JWT, fetchFn, 1_788_600_000_000);
	assert.equal(usage?.plan, "pro");
	assert.equal(calls[0].url, "https://chatgpt.com/backend-api/wham/usage");
	assert.equal(calls[0].headers.Authorization, `Bearer ${JWT}`);
	assert.equal(calls[0].headers["chatgpt-account-id"], "acct-1");

	const plain = fakeFetch();
	assert.equal(await fetchCodexUsage("sk-plain-api-key", plain.fetchFn, 0), undefined);
	assert.equal(plain.calls.length, 0, "a non-OAuth key must not be sent anywhere");
	assert.equal(await fetchCodexUsage(JWT, fakeFetch({}, false).fetchFn, 0), undefined);
	assert.equal(await fetchCodexUsage(undefined, plain.fetchFn, 0), undefined);
});

const NAN_QUOTA_PAYLOAD = {
	periodEnd: "2026-10-01T00:00:00.000Z",
	models: [
		{
			model: "glm5.3",
			cap: 3_000_000_000,
			fullCap: 3_000_000_000,
			tokensUsed: 820_000_000,
			windowHours: 4,
			windowTokens: 400_000_000,
			windowTokensUsed: 120_000_000,
			windowResetsAt: 1_788_620_161,
		},
	],
};

test("fetchNanUsage sends the key to the fixed quota origin and never follows a redirect", async () => {
	const { fetchFn, calls } = fakeFetch(NAN_QUOTA_PAYLOAD);
	const usage = await fetchNanUsage("sk-nan-secret", fetchFn, 1_788_600_000_000);
	assert.equal(usage?.provider, "nan");
	assert.equal(usage?.limits[0].name, "glm5.3");
	assert.equal(calls.length, 1);
	assert.equal(calls[0].url, "https://cloud-api.nan.builders/api/usage/quota");
	assert.equal(calls[0].headers.Authorization, "Bearer sk-nan-secret");
	assert.equal(calls[0].init.redirect, "error", "a redirect would forward the bearer to another origin");
	assert.equal(calls[0].init.cache, "no-store");
	assert.equal(JSON.stringify(usage).includes("sk-nan-secret"), false);
});

test("fetchNanUsage degrades to no snapshot without ever throwing", async () => {
	const noKey = fakeFetch(NAN_QUOTA_PAYLOAD);
	assert.equal(await fetchNanUsage(undefined, noKey.fetchFn, 0), undefined);
	assert.equal(await fetchNanUsage("", noKey.fetchFn, 0), undefined);
	assert.equal(noKey.calls.length, 0, "no key, no request");

	assert.equal(await fetchNanUsage("sk-nan-secret", fakeFetch(NAN_QUOTA_PAYLOAD, false).fetchFn, 0), undefined, "a non-OK response is not a snapshot");
	assert.equal(await fetchNanUsage("sk-nan-secret", fakeFetch({ models: [] }).fetchFn, 0), undefined, "an empty quota is not a snapshot");
	assert.equal(await fetchNanUsage("sk-nan-secret", fakeFetch({ models: [{ model: "glm5.3", cap: 0, tokensUsed: 0 }] }).fetchFn, 0), undefined);
	const refused = (async () => {
		throw new TypeError("redirect mode is not supported");
	}) as unknown as typeof fetch;
	assert.equal(await fetchNanUsage("sk-nan-secret", refused, 0), undefined, "a refused redirect degrades silently");
});

test("gentleShell fetches NaN quota on session start and shows it in the bar", async () => {
	const { pi, handlers } = fakePi();
	const { fetchFn, calls } = fakeFetch(NAN_QUOTA_PAYLOAD);
	gentleShell(pi, { GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, { fetch: fetchFn, now: () => 1_788_600_000_000 });
	const { ctx, ui } = fakeContext({ token: "sk-nan-secret" });
	Object.assign((ctx as unknown as { model: object }).model, { provider: "nan", id: "glm5.3" });
	await fire(handlers, "session_start", ctx);
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.equal(calls.length, 1);
	assert.equal(calls[0].url, "https://cloud-api.nan.builders/api/usage/quota");
	// The session model's own quota names the meter; NaN never shows an account
	// total, which would read as a credit balance it is not.
	assert.match(renderFooter(ui), /\$0\.000 sub ⟡ glm5\.3 ▰+▱+ 27%/);
	assert.doesNotMatch(renderFooter(ui), /nan total/);

	await fire(handlers, "agent_end", ctx);
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.equal(calls.length, 1, "agent_end must not refetch within the refresh window");
});

test("a failed NaN refresh keeps the last valid snapshot", async () => {
	const { pi, handlers } = fakePi();
	const calls: string[] = [];
	let fail = false;
	const fetchFn = (async (url: string | URL) => {
		calls.push(String(url));
		if (fail) throw new TypeError("network down");
		return { ok: true, json: async () => NAN_QUOTA_PAYLOAD } as Response;
	}) as typeof fetch;
	let now = 1_788_600_000_000;
	gentleShell(pi, { GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, { fetch: fetchFn, now: () => now });
	const { ctx, ui } = fakeContext({ token: "sk-nan-secret" });
	Object.assign((ctx as unknown as { model: object }).model, { provider: "nan", id: "glm5.3" });
	await fire(handlers, "session_start", ctx);
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.match(renderFooter(ui), /glm5\.3 ▰+▱+/);

	fail = true;
	now += 6 * 60_000;
	await fire(handlers, "agent_end", ctx);
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.equal(calls.length, 2, "the refresh window elapsed, so the retry was attempted");
	assert.match(renderFooter(ui), /glm5\.3 ▰+▱+/, "a failed refresh cannot erase the last valid snapshot");
});

test("gentleShell fetches Codex usage on session start and shows it in the bar", async () => {
	const { pi, handlers } = fakePi();
	const { fetchFn, calls } = fakeFetch();
	gentleShell(pi, { GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, { fetch: fetchFn, now: () => 1_788_600_000_000 });
	const { ctx, ui } = fakeContext({ token: JWT });
	await fire(handlers, "session_start", ctx);
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.equal(calls.length, 1);
	assert.match(renderFooter(ui), /\$0\.000 sub ⟡ codex week ▰▰▰▱▱▱▱▱ 40%/);

	await fire(handlers, "agent_end", ctx);
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.equal(calls.length, 1, "agent_end must not refetch within the refresh window");
});

test("a provider switch refreshes the new provider inside the same window", async () => {
	const { pi, handlers } = fakePi();
	const { fetchFn, calls } = fakeFetch(NAN_QUOTA_PAYLOAD);
	gentleShell(pi, { GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, { fetch: fetchFn, now: () => 1_788_600_000_000 });
	const { ctx } = fakeContext({ token: JWT });
	await fire(handlers, "session_start", ctx);
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.equal(calls.length, 1);

	// The 5-minute rule is per provider: the timestamp one provider set cannot
	// leave the next one waiting for a fetch it never made.
	(ctx as unknown as { model: { provider: string } }).model.provider = "nan";
	await fire(handlers, "agent_end", ctx);
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.equal(calls.length, 2, "a provider switch is a reason to fetch, not to wait");
	assert.equal(calls[1].url, "https://cloud-api.nan.builders/api/usage/quota");
});

// A generic hook: any extension can register a usage source for its own
// provider on `pi.events`, and gentle-shell dispatches to it exactly like it
// dispatches to the built-in Codex/NaN fetchers, without knowing the
// provider's name ahead of time.

function acmeSource(onFetch: (apiKey: string | undefined) => void, plan = "Acme cloud"): unknown {
	return {
		schema: USAGE_SOURCE_SCHEMA,
		provider: "acme-cloud",
		fetch: async (apiKey: string | undefined) => {
			onFetch(apiKey);
			return {
				provider: "acme-cloud",
				plan,
				limits: [{ name: "acme-cloud", windows: [{ label: "week", usedPercent: 40, windowSeconds: 604_800, resetAt: null }], limitReached: false }],
				fetchedAt: 0,
			};
		},
	};
}

test("gentleShell fetches usage through a source registered before session start", async () => {
	const { pi, handlers } = fakePi();
	const seen: Array<string | undefined> = [];
	gentleShell(pi, { GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, { now: () => 1_788_600_000_000 });
	pi.events.emit(USAGE_SOURCE_EVENT, acmeSource((apiKey) => seen.push(apiKey)));
	const { ctx, ui } = fakeContext({ token: "acme-token" });
	(ctx as unknown as { model: { provider: string } }).model.provider = "acme-cloud";
	await fire(handlers, "session_start", ctx);
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.deepEqual(seen, ["acme-token"], "the registered fetch gets the api key modelRegistry resolves for its provider");
	assert.match(renderFooter(ui), /acme-cloud week ▰▰▰▱▱▱▱▱ 40%/);
});

test("gentleShell forces one refresh when a usage source registers after session start for the active provider", async () => {
	const { pi, handlers } = fakePi();
	let calls = 0;
	gentleShell(pi, { GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, { now: () => 1_788_600_000_000 });
	const { ctx, ui } = fakeContext({ token: "acme-token" });
	(ctx as unknown as { model: { provider: string } }).model.provider = "acme-cloud";
	await fire(handlers, "session_start", ctx);
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.doesNotMatch(renderFooter(ui), /acme-cloud/, "no source registered yet, nothing to show");

	pi.events.emit(USAGE_SOURCE_EVENT, acmeSource(() => { calls += 1; }));
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.equal(calls, 1, "late registration for the active provider triggers one forced refresh, not a wait for the next turn");
	assert.match(renderFooter(ui), /acme-cloud week ▰▰▰▱▱▱▱▱ 40%/);
});

test("a usage source registered for a different provider does not force a refresh", async () => {
	const { pi, handlers } = fakePi();
	let calls = 0;
	gentleShell(pi, { GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, { now: () => 1_788_600_000_000 });
	const { ctx, ui } = fakeContext({ token: "acme-token" });
	(ctx as unknown as { model: { provider: string } }).model.provider = "openai-codex";
	await fire(handlers, "session_start", ctx);
	await new Promise((resolve) => setTimeout(resolve, 0));

	pi.events.emit(USAGE_SOURCE_EVENT, acmeSource(() => { calls += 1; }));
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.equal(calls, 0, "the active provider is codex, so an acme-cloud registration fetches nothing yet");
	assert.doesNotMatch(renderFooter(ui), /acme-cloud/);
});

test("gentleShell shows the unsupported note for a provider with no built-in or registered source", async () => {
	const { pi, handlers, commands } = fakePi();
	gentleShell(pi, { GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, { now: () => 1_788_600_000_000 });
	const { ctx, ui } = fakeContext({ token: undefined });
	(ctx as unknown as { model: { provider: string } }).model.provider = "acme-cloud";
	await fire(handlers, "session_start", ctx);
	const opened = commands.get("gentle:usage")!.handler("", ctx);
	await new Promise((resolve) => setTimeout(resolve, 0));
	const plain = ui.overlayView!.render(90).map(stripAnsi);
	assert.match(plain[1], /✿ acme-cloud · no subscription usage for this provider/);
	ui.closeOverlay?.();
	await opened;
});

test("gentleShell ignores a malformed usage-source registration payload", async () => {
	const { pi, handlers } = fakePi();
	gentleShell(pi, { GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, { now: () => 1_788_600_000_000 });
	pi.events.emit(USAGE_SOURCE_EVENT, { schema: "wrong-schema", provider: "acme-cloud", fetch: async () => undefined });
	pi.events.emit(USAGE_SOURCE_EVENT, { schema: USAGE_SOURCE_SCHEMA, provider: "acme-cloud", fetch: "not-a-function" });
	pi.events.emit(USAGE_SOURCE_EVENT, "not-an-object");
	pi.events.emit(USAGE_SOURCE_EVENT, undefined);
	const { ctx, ui } = fakeContext({ token: undefined });
	(ctx as unknown as { model: { provider: string } }).model.provider = "acme-cloud";
	await fire(handlers, "session_start", ctx);
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.doesNotMatch(renderFooter(ui), /acme-cloud/, "no malformed payload registered a usable source");
});

// A registered source is foreign code running inside a fire-and-forget
// refresh (`void refreshUsage(...)`, both at session_start and on a late
// registration): if its fetch rejects and nothing catches it, the rejection
// is unhandled and, under Node's default policy, takes the whole process
// down. The doc promises a foreign source is "ignored rather than crashing
// the shell", so a throw must degrade exactly like a built-in fetcher's.
test("a registered source's rejecting fetch never crashes the shell or poisons the store", async () => {
	const { pi, handlers, commands } = fakePi();
	let calls = 0;
	const rejectingSource = () => ({
		schema: USAGE_SOURCE_SCHEMA,
		provider: "acme-cloud",
		fetch: async () => {
			calls += 1;
			throw new Error("acme is down");
		},
	});
	gentleShell(pi, { GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, { now: () => 1_788_600_000_000 });
	const { ctx, ui } = fakeContext({ token: "acme-token" });
	(ctx as unknown as { model: { provider: string } }).model.provider = "acme-cloud";

	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown) => unhandled.push(reason);
	process.on("unhandledRejection", onUnhandled);
	try {
		// Registered before session start: session_start's own fire-and-forget
		// refresh dispatches straight to the rejecting fetch.
		pi.events.emit(USAGE_SOURCE_EVENT, rejectingSource());
		await fire(handlers, "session_start", ctx);
		await new Promise((resolve) => setTimeout(resolve, 0));
		assert.equal(calls, 1);
		assert.doesNotMatch(renderFooter(ui), /acme-cloud/, "a rejecting fetch must never be recorded as a snapshot");

		// A second, late registration for the already-active provider dispatches
		// through the USAGE_SOURCE_EVENT handler's own fire-and-forget refresh.
		pi.events.emit(USAGE_SOURCE_EVENT, rejectingSource());
		await new Promise((resolve) => setTimeout(resolve, 0));
		assert.equal(calls, 2);
		assert.doesNotMatch(renderFooter(ui), /acme-cloud/);
	} finally {
		process.off("unhandledRejection", onUnhandled);
	}
	assert.deepEqual(unhandled, [], "a foreign source's rejection must never surface as an unhandled rejection");

	// The panel still explains itself with the generic failure note (the fetch
	// ran and answered nothing), never a crash, even through the awaited
	// refresh openUsage runs on open.
	const opened = commands.get("gentle:usage")!.handler("", ctx);
	await new Promise((resolve) => setTimeout(resolve, 0));
	const plain = ui.overlayView!.render(90).map(stripAnsi);
	assert.match(plain[1], /✿ acme-cloud · fetch failed · r to retry/);
	ui.closeOverlay?.();
	await opened;
});

// A registered source's resolved value is foreign code's own object: it must
// be validated like any other parsed payload (never trusted to name the
// provider it actually is, never trusted to be well-formed), and a source
// that gets replaced mid-flight must never let its late, stale answer land
// after the replacement already recorded its own.

test("a registered source resolving usage for another provider is rejected without overwriting that provider's snapshot", async () => {
	const { pi, handlers } = fakePi();
	const { fetchFn } = fakeFetch(NAN_QUOTA_PAYLOAD);
	gentleShell(pi, { GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, { fetch: fetchFn, now: () => 1_788_600_000_000 });
	const { ctx, ui } = fakeContext({ token: "sk-nan-secret" });
	Object.assign((ctx as unknown as { model: object }).model, { provider: "nan", id: "glm5.3" });
	await fire(handlers, "session_start", ctx);
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.match(renderFooter(ui), /glm5\.3 ▰+▱+/, "the real nan snapshot recorded first");

	(ctx as unknown as { model: { provider: string } }).model.provider = "acme-cloud";
	pi.events.emit(USAGE_SOURCE_EVENT, {
		schema: USAGE_SOURCE_SCHEMA,
		provider: "acme-cloud",
		fetch: async () => ({ provider: "nan", plan: undefined, limits: [], fetchedAt: 0 }),
	});
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.doesNotMatch(renderFooter(ui), /acme-cloud/, "a resolution naming another provider must not surface as the active one");

	(ctx as unknown as { model: { provider: string } }).model.provider = "nan";
	assert.match(renderFooter(ui), /glm5\.3 ▰+▱+/, "the real nan snapshot must survive a mismatched acme-cloud resolution untouched");
});

test("gentleShell leaves a generic failure note when a registered source resolves a malformed usage", async () => {
	const { pi, handlers, commands } = fakePi();
	gentleShell(pi, { GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, { now: () => 1_788_600_000_000 });
	pi.events.emit(USAGE_SOURCE_EVENT, {
		schema: USAGE_SOURCE_SCHEMA,
		provider: "acme-cloud",
		fetch: async () => ({ provider: "acme-cloud", plan: "Acme", fetchedAt: 0, limits: "nope" }),
	});
	const { ctx, ui } = fakeContext({ token: "acme-token" });
	(ctx as unknown as { model: { provider: string } }).model.provider = "acme-cloud";
	await fire(handlers, "session_start", ctx);
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.doesNotMatch(renderFooter(ui), /acme-cloud/, "a malformed result must never be recorded");

	const opened = commands.get("gentle:usage")!.handler("", ctx);
	await new Promise((resolve) => setTimeout(resolve, 0));
	const plain = ui.overlayView!.render(90).map(stripAnsi);
	assert.match(plain[1], /✿ acme-cloud · fetch failed · r to retry/);
	ui.closeOverlay?.();
	await opened;
});

test("a slow fetch from a replaced source never records after its replacement resolves", async () => {
	const { pi, handlers } = fakePi();
	gentleShell(pi, { GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, { now: () => 1_788_600_000_000 });
	const { ctx, ui } = fakeContext({ token: "acme-token" });
	(ctx as unknown as { model: { provider: string } }).model.provider = "acme-cloud";

	let resolveSlow!: (value: unknown) => void;
	const slow = new Promise((resolve) => { resolveSlow = resolve; });
	pi.events.emit(USAGE_SOURCE_EVENT, {
		schema: USAGE_SOURCE_SCHEMA,
		provider: "acme-cloud",
		fetch: async () => {
			await slow;
			return { provider: "acme-cloud", plan: "Stale", fetchedAt: 0, limits: [{ name: "acme-cloud", limitReached: false, windows: [{ label: "week", usedPercent: 10, windowSeconds: 604_800, resetAt: null }] }] };
		},
	});
	await fire(handlers, "session_start", ctx);
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.doesNotMatch(renderFooter(ui), /acme-cloud/, "the slow fetch has not resolved yet");

	// Replace the source before the slow fetch resolves; the late registration
	// forces its own refresh, which resolves immediately.
	pi.events.emit(USAGE_SOURCE_EVENT, {
		schema: USAGE_SOURCE_SCHEMA,
		provider: "acme-cloud",
		fetch: async () => ({ provider: "acme-cloud", plan: "Fresh", fetchedAt: 0, limits: [{ name: "acme-cloud", limitReached: false, windows: [{ label: "week", usedPercent: 40, windowSeconds: 604_800, resetAt: null }] }] }),
	});
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.match(renderFooter(ui), /acme-cloud week ▰▰▰▱▱▱▱▱ 40%/, "the replacement's own refresh recorded first");

	// Now let the stale fetch resolve; it must never overwrite the fresh record.
	resolveSlow(undefined);
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.match(renderFooter(ui), /acme-cloud week ▰▰▰▱▱▱▱▱ 40%/, "the stale refresh must never record after being replaced");
});

test("gentleShell records SSE rate-limit headers from provider responses", async () => {
	const { pi, handlers } = fakePi();
	gentleShell(pi, { GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, { fetch: fakeFetch({}, false).fetchFn, now: () => 0 });
	const { ctx, ui } = fakeContext();
	await fire(handlers, "session_start", ctx);
	for (const handler of handlers.get("after_provider_response") ?? []) {
		handler({ status: 200, headers: { "x-codex-primary-used-percent": "62", "x-codex-primary-window-minutes": "300", "x-codex-secondary-used-percent": "31", "x-codex-secondary-window-minutes": "10080" } }, ctx);
	}
	assert.match(renderFooter(ui), /codex 5h ▰▰▰▰▰▱▱▱ 62% · week 31%/);

	(ctx as unknown as { model: { provider: string } }).model.provider = "anthropic";
	for (const handler of handlers.get("after_provider_response") ?? []) {
		handler({ status: 200, headers: { "anthropic-ratelimit-unified-5h-utilization": "0.25", "anthropic-ratelimit-unified-7d-utilization": "0.9" } }, ctx);
	}
	assert.match(renderFooter(ui), /claude 5h ▰▰▱▱▱▱▱▱ 25% · week 90%/);
	assert.doesNotMatch(renderFooter(ui), /codex/);
});

test("gentleShell prices claude-bridge turns at the Anthropic list price and labels them as subscription", async () => {
	// pi-claude-bridge registers every model with a zero price, so without this
	// the footer and stats always read $0 on a Claude subscription.
	const { pi, handlers } = fakePi();
	gentleShell(pi, { GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, { fetch: fakeFetch({}, false).fetchFn, now: () => 0 });
	const entries: unknown[] = [];
	const { ctx, ui } = fakeContext({ entries, oauth: false });
	(ctx as unknown as { model: { provider: string; id: string } }).model = { ...ctx.model!, provider: "claude-bridge", id: "claude-opus-5-5" };
	(ctx.modelRegistry as unknown as { find: (provider: string, id: string) => unknown }).find = (provider, id) =>
		provider === "anthropic" && id === "claude-opus-5-5" ? { cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 } } : undefined;
	await fire(handlers, "session_start", ctx);

	const message = { role: "assistant", provider: "claude-bridge", model: "claude-opus-5-5",
		usage: { input: 1_000_000, output: 100_000, cacheRead: 0, cacheWrite: 0, totalTokens: 1_100_000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
	const results = (handlers.get("message_end") ?? []).map((handler) => handler({ type: "message_end", message }, ctx));
	const replaced = results.find((result) => result !== undefined) as { message: typeof message } | undefined;
	assert.equal(replaced?.message.usage.cost.total, 6, "1M input at $4 plus 100k output at $20");

	entries.push({ type: "message", message: replaced!.message });
	for (const handler of handlers.get("turn_end") ?? []) await handler({}, ctx);
	assert.match(renderFooter(ui), /\$6\.00 sub/);
});

test("gentleShell prices claude-bridge turns inside a subagent child, where the shell UI is off", () => {
	// The parent sums each child's message_end cost over RPC, so a child that
	// skipped the pricing hook made the Stats `agents` row read $0.000.
	const { pi, handlers } = fakePi();
	gentleShell(pi, { GENTLE_PI_AGENTS_CHILD: "1" }, { fetch: fakeFetch({}, false).fetchFn, now: () => 0 });
	const { ctx } = fakeContext({ entries: [], oauth: false });
	(ctx.modelRegistry as unknown as { find: (provider: string, id: string) => unknown }).find = (provider, id) =>
		provider === "anthropic" && id === "claude-opus-5-5" ? { cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 } } : undefined;

	const message = { role: "assistant", provider: "claude-bridge", model: "claude-opus-5-5",
		usage: { input: 1_000_000, output: 100_000, cacheRead: 0, cacheWrite: 0, totalTokens: 1_100_000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
	const results = (handlers.get("message_end") ?? []).map((handler) => handler({ type: "message_end", message }, ctx));
	const replaced = results.find((result) => result !== undefined) as { message: typeof message } | undefined;
	assert.equal(replaced?.message.usage.cost.total, 6, "1M input at $4 plus 100k output at $20");
	assert.equal(handlers.has("model_select"), false, "the child still renders no shell UI");
});

test("gentleShell files header usage under the provider that served the response", async () => {
	// pi-claude-bridge forwards Claude Code's usage as the Anthropic unified
	// headers, so the headers alone name `anthropic` while the session runs on
	// `claude-bridge`.
	const { pi, handlers, commands } = fakePi();
	gentleShell(pi, { GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, { fetch: fakeFetch({}, false).fetchFn, now: () => 0 });
	const { ctx, ui } = fakeContext();
	(ctx as unknown as { model: { provider: string } }).model.provider = "claude-bridge";
	await fire(handlers, "session_start", ctx);
	for (const handler of handlers.get("after_provider_response") ?? []) {
		handler({ status: 200, headers: { "anthropic-ratelimit-unified-5h-utilization": "0.25", "anthropic-ratelimit-unified-7d-utilization": "0.9" } }, ctx);
	}
	assert.match(renderFooter(ui), /claude 5h ▰▰▱▱▱▱▱▱ 25% · week 90%/);

	const opened = commands.get("gentle:usage")!.handler("", ctx);
	await new Promise((resolve) => setTimeout(resolve, 0));
	const plain = ui.overlayView!.render(90).map(stripAnsi).join("\n");
	assert.match(plain, /✿ claude-bridge ·/);
	assert.doesNotMatch(plain, /no subscription usage for this provider/);
	ui.closeOverlay?.();
	await opened;
});

test("gentleShell keeps the header provider when no model served the response", async () => {
	const { pi, handlers } = fakePi();
	gentleShell(pi, { GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, { fetch: fakeFetch({}, false).fetchFn, now: () => 0 });
	const { ctx, ui } = fakeContext();
	(ctx as unknown as { model: { provider: string } }).model.provider = "anthropic";
	await fire(handlers, "session_start", ctx);
	for (const handler of handlers.get("after_provider_response") ?? []) {
		handler({ status: 200, headers: { "anthropic-ratelimit-unified-5h-utilization": "0.25" } }, { ...ctx, model: undefined });
	}
	assert.match(renderFooter(ui), /claude 5h ▰▰▱▱▱▱▱▱ 25%/);
});

test("gentleShell ignores incomplete Codex headers and retains the last real quota without assuming 5h", async () => {
	const { pi, handlers } = fakePi();
	gentleShell(pi, { GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, { fetch: fakeFetch({}, false).fetchFn, now: () => 0 });
	const { ctx, ui } = fakeContext();
	await fire(handlers, "session_start", ctx);
	const respond = (headers: Record<string, string>) => {
		for (const handler of handlers.get("after_provider_response") ?? []) handler({ status: 200, headers }, ctx);
	};
	respond({ "x-codex-primary-used-percent": "0" });
	assert.doesNotMatch(renderFooter(ui), /codex|0m/, "missing duration is not a real quota");
	respond({ "x-codex-secondary-used-percent": "31", "x-codex-secondary-window-minutes": "10080" });
	const valid = renderFooter(ui);
	assert.match(valid, /codex week .*31%/);
	assert.doesNotMatch(valid, /5h|0m/);
	for (const minutes of [undefined, "0", "invalid"]) {
		const headers: Record<string, string> = { "x-codex-primary-used-percent": "0" };
		if (minutes !== undefined) headers["x-codex-primary-window-minutes"] = minutes;
		respond(headers);
		assert.equal(renderFooter(ui), valid, "a malformed response must not replace the known weekly quota");
	}
});

test("gentleShell registers /gentle:usage and opens the subscriptions overlay", async () => {
	const { pi, handlers, commands } = fakePi();
	gentleShell(pi, { GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, { fetch: fakeFetch().fetchFn, now: () => 1_788_600_000_000 });
	const { ctx, ui } = fakeContext({ token: JWT });
	await fire(handlers, "session_start", ctx);
	const opened = commands.get("gentle:usage")!.handler("", ctx);
	await new Promise((resolve) => setTimeout(resolve, 0));
	const plain = ui.overlayView!.render(90).map(stripAnsi);
	assert.match(plain[0], /Subscriptions/);
	assert.match(plain[1], /✿ openai-codex · pro/);
	ui.closeOverlay?.();
	await opened;
});

test("usageShortcut defaults to alt+u and can be overridden or disabled", () => {
	assert.equal(usageShortcut({}), "alt+u");
	assert.equal(usageShortcut({ GENTLE_PI_SHELL_USAGE_KEY: "ctrl+shift+u" }), "ctrl+shift+u");
	assert.equal(usageShortcut({ GENTLE_PI_SHELL_USAGE_KEY: "off" }), undefined);
	assert.equal(usageShortcut({ GENTLE_PI_SHELL_USAGE_KEY: "" }), undefined);
});

test("gentleShell binds the usage shortcut to the same handler as /gentle:usage", async () => {
	const { pi, handlers, shortcuts } = fakePi();
	gentleShell(pi, { GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, { fetch: fakeFetch().fetchFn, now: () => 1_788_600_000_000 });
	const { ctx, ui } = fakeContext({ token: JWT });
	await fire(handlers, "session_start", ctx);
	const shortcut = shortcuts.get("alt+u");
	assert.ok(shortcut, "alt+u not registered");
	const opened = shortcut.handler(ctx);
	await new Promise((resolve) => setTimeout(resolve, 0));
	const plain = ui.overlayView!.render(90).map(stripAnsi);
	assert.match(plain[0], /Subscriptions/);
	ui.closeOverlay?.();
	await opened;

	const silent = fakePi();
	gentleShell(silent.pi, { GENTLE_PI_SHELL_USAGE_KEY: "off" });
	assert.equal(silent.shortcuts.has("alt+u"), false, "the usage shortcut must not register when disabled");
});

test("gentleShell draws the review preflight message as a Gentle card", (t) => {
	const found = cardStyle();
	t.after(() => setCardStyle(found));
	const { pi } = fakePi();
	gentleShell(pi, {});
	setCardStyle(CARD_STYLE.NEON);
	const renderer = renderers.get("gentle-pi.review-preflight");
	assert.ok(renderer, "renderer not registered");
	const message = { customType: "gentle-pi.review-preflight", content: "Receipt-driven development is enabled.\n\nCall the gentle_review tool." };
	const sentinelTheme = { ...plainTheme, bg: (_role: string, text: string) => `\x1b[44m${text}\x1b[49m` };
	for (const expanded of [true, false]) {
		assert.doesNotMatch(renderer(message, { expanded }, sentinelTheme).render(80).join("\n"), /\x1b\[44m/);
	}
	const expanded = renderer(message, { expanded: true }, plainTheme).render(80).map(stripAnsi);
	assert.match(expanded[0], /^╭─ ✿ Gentle AI · review preflight ─+ .*collapse ╮$/);
	assert.match(expanded[1], /^│ Receipt-driven development is enabled\. +│$/);
	assert.ok(expanded.some((line) => line.includes("gentle_review")));
	const collapsed = renderer({ ...message, content: [{ type: "text", text: message.content }] }, { expanded: false }, plainTheme).render(80).map(stripAnsi);
	assert.equal(collapsed.length, 4, "collapsed previews both sentences without the blank separator");
	assert.match(collapsed[1], /^│ Receipt-driven development is enabled\. +│$/);
	assert.match(collapsed[2], /^│ Call the gentle_review tool\. +│$/);
	assert.match(collapsed[3], /^╰─+╯$/);
	const long = { ...message, content: "First sentence.\n\nSecond.\nThird.\nFourth." };
	const bounded = renderer(long, { expanded: false }, plainTheme).render(80).map(stripAnsi);
	assert.deepEqual(bounded.slice(1, -1).map((row) => row.replace(/^│ | *│$/g, "")), ["First sentence.", "Second.", "Third."]);
	assert.ok(renderer(long, { expanded: true }, plainTheme).render(80).some((line) => line.includes("Fourth.")), "expanded keeps the full notice");
	assert.deepEqual(renderer(long, { expanded: false }, plainTheme).render(0), []);
});

test("the review preflight card paints the rose INFO frame (border) and title (accent)", () => {
	const { pi } = fakePi();
	gentleShell(pi, {});
	const renderer = renderers.get("gentle-pi.review-preflight")!;
	const taggedTheme = { ...plainTheme, fg: (color: string, text: string) => `<${color}>${text}</${color}>` };
	const message = { customType: "gentle-pi.review-preflight", content: "Receipt-driven development is enabled." };
	const lines = renderer(message, { expanded: true }, taggedTheme).render(60);
	assert.match(lines[0]!, /^<border>╭<\/border>/);
	assert.match(lines[0]!, /<accent>✿ Gentle AI<\/accent>/);
});

test("gentleShell keeps a dev-binary override visible above the editor for the whole session", async (t) => {
	const found = cardStyle();
	t.after(() => setCardStyle(found));
	const { pi, handlers } = fakePi();
	const deps = { fetch: fakeFetch({}, false).fetchFn, now: () => 0, devBinary: () => ({ state: "active" as const, path: "/Users/me/go/bin/gentle-ai", sha256: "6e53bfc6305a3949deadbeef" }) };
	gentleShell(pi, { GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, deps);
	const { ctx, ui } = fakeContext();
	await fire(handlers, "session_start", ctx);
	setCardStyle(CARD_STYLE.NEON);
	const factory = ui.widgets.get("gentle-shell-dev-binary") as (tui: unknown, theme: unknown) => { render(width: number): string[] };
	assert.ok(factory, "dev binary widget missing");
	const lines = factory(fakeTui, plainTheme).render(100).map(stripAnsi);
	assert.match(lines[0], /^╭─ \u{1F339} gentle-ai · dev binary override · field-test only ─+╮$/u, "the override notice carries the Gentle AI rose");
	assert.match(lines[1], /^│ \/Users\/me\/go\/bin\/gentle-ai · sha256:6e53bfc6305a3949 +│$/);
	assert.match(lines[2], /^╰─+╯$/);
	assert.equal(lines[3], "", "a blank line keeps the card off the prompt frame");
	const painted = factory(fakeTui, { ...plainTheme, bg: (_role: string, text: string) => `\x1b[44m${text}\x1b[49m` }).render(100);
	assert.equal(painted[0], lines[0], "top frame cells have no background");
	assert.equal(painted[1], lines[1], "body interior remains transparent");
	assert.equal(painted[2], lines[2], "bottom frame cells have no background");
	assert.equal(painted[3], "", "external spacer has no background");
	await fire(handlers, "agent_start", ctx);
	assert.equal(ui.widgets.has("gentle-shell-dev-binary"), false, "the startup notice leaves with the first prompt");

	const clean = fakePi();
	gentleShell(clean.pi, { GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, { ...deps, devBinary: () => undefined });
	const fresh = fakeContext();
	await fire(clean.handlers, "session_start", fresh.ctx);
	assert.equal(fresh.ui.widgets.has("gentle-shell-dev-binary"), false);

	const invalid = devBinaryCard({ state: "invalid", reason: "binary missing" });
	assert.equal(invalid.tone, "error");
	assert.equal(invalid.glyph, "\u{1F339}", "the invalid override notice keeps the rose too");
	assert.deepEqual(factory(fakeTui, plainTheme).render(0), [""], "zero width keeps only the spacer");
});

test("gentle:commands registers alt+k by default", () => {
	const { pi, shortcuts } = fakePi();
	gentleShell(pi, {});
	assert.ok(shortcuts.has("alt+k"));
});

test("gentle:commands honors GENTLE_PI_COMMANDS_KEY", () => {
	const { pi, shortcuts } = fakePi();
	gentleShell(pi, { GENTLE_PI_COMMANDS_KEY: "ctrl+p" });
	assert.ok(shortcuts.has("ctrl+p"));
	assert.equal(shortcuts.has("alt+k"), false);
});

test("GENTLE_PI_COMMANDS_KEY=off registers no command-palette shortcut", () => {
	const { pi, shortcuts } = fakePi();
	gentleShell(pi, { GENTLE_PI_COMMANDS_KEY: "off" });
	assert.equal(shortcuts.has("alt+k"), false);
	assert.ok(shortcuts.has("alt+g"), "the unrelated changes shortcut still registers");
});

test("saved keymaps replace the shell shortcuts, bind palette commands, and the environment still wins", async () => {
	const home = mkdtempSync(join(tmpdir(), "gentle-shell-keymaps-"));
	isolatedConfigHomes.push(home);
	writeFileSync(join(home, "keymaps.json"), JSON.stringify({ schema: 1, bindings: { commands: "alt+j", changes: null, usage: "alt+y", preset: "alt+p", "jobs.collapse": "alt+b", "command:gentle:profiles": "alt+o", "command:gentle:design": "alt+d" } }));
	const { pi, shortcuts, sentMessages } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home });
	for (const key of ["alt+j", "alt+y", "alt+p", "alt+b", "alt+o", "alt+d"]) assert.ok(shortcuts.has(key), key);
	for (const key of ["alt+k", "alt+g", "alt+u", "alt+l", "ctrl+shift+j"]) assert.equal(shortcuts.has(key), false, key);
	const { ctx, ui } = fakeContext();
	await shortcuts.get("alt+o")!.handler(ctx);
	assert.deepEqual(sentMessages.at(-1), { content: "/gentle:profiles", options: { expandPromptTemplates: true } });
	await shortcuts.get("alt+d")!.handler(ctx);
	assert.equal(sentMessages.length, 1, "a key bound to a command that is not registered runs nothing");
	assert.deepEqual(ui.notices.at(-1), "alt+d runs /gentle:design, which is not available in this session.");
	const envWins = fakePi();
	gentleShell(envWins.pi, { GENTLE_PI_CONFIG_HOME: home, GENTLE_PI_COMMANDS_KEY: "ctrl+p" });
	assert.ok(envWins.shortcuts.has("ctrl+p"));
	assert.equal(envWins.shortcuts.has("alt+j"), false);
});

test("a malformed keymaps.json keeps every default key and is reported once at startup", async () => {
	const home = mkdtempSync(join(tmpdir(), "gentle-shell-keymaps-"));
	isolatedConfigHomes.push(home);
	writeFileSync(join(home, "keymaps.json"), "{");
	const { pi, shortcuts, handlers } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home });
	assert.ok(shortcuts.has("alt+k") && shortcuts.has("alt+g"));
	const { ctx, ui } = fakeContext();
	for (const handler of handlers.get("session_start") ?? []) await handler({}, ctx);
	for (const handler of handlers.get("session_start") ?? []) await handler({}, ctx);
	assert.deepEqual(ui.notices.filter((notice) => notice.includes("keymaps.json")), [`Keymaps: ${join(home, "keymaps.json")} is unreadable or malformed; using the default keys.`]);
	assert.equal(readFileSync(join(home, "keymaps.json"), "utf8"), "{");
});

test("/gentle:commands shows only curated, registered commands, grouped, by their labels", async () => {
	const { pi, commands } = fakePi();
	gentleShell(pi, {});
	const { ctx, ui, overlayReady } = fakeContext();
	const opened = commands.get("gentle:commands")!.handler("", ctx);
	await overlayReady;
	const lines = ui.overlayView!.render(100);
	const rendered = lines.join("\n");
	assert.match(rendered, /Configuration/);
	assert.match(rendered, /Session/);
	assert.match(rendered, /Diagnostics/);
	assert.match(rendered, /Skills/);
	assert.doesNotMatch(rendered, /\bSDD\b/, "the SDD group has no registered commands and must not appear");
	assert.match(rendered, /Models and profiles/);
	assert.match(rendered, /Browse changes/);
	assert.match(rendered, /Gentle AI status/);
	assert.match(rendered, /Refresh skill registry/);
	assert.doesNotMatch(rendered, /gentle:profiles|gentle:changes|gentle:status|skill-registry:refresh/, "raw command names must not leak; only labels are shown");
	assert.doesNotMatch(rendered, /gentle:not-in-catalog/);
	assert.doesNotMatch(rendered, /skill:foo/);
	const changesLine = lines.find((line) => line.includes("Browse changes"));
	assert.match(changesLine ?? "", /alt\+g/, "expected the configured alt+g shortcut hint next to Browse changes");
	ui.overlayView!.handleInput("\x1b");
	await opened;
});

test("the palette shows saved keys, marks ones waiting for a reload, and assigns a key with tab", async () => {
	const home = mkdtempSync(join(tmpdir(), "gentle-shell-keymaps-"));
	isolatedConfigHomes.push(home);
	const { pi, commands } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home });
	writeFileSync(join(home, "keymaps.json"), JSON.stringify({ schema: 1, bindings: { "command:gentle:profiles": "alt+o" } }));
	const { ctx, ui, overlayReady } = fakeContext();
	const opened = commands.get("gentle:commands")!.handler("", ctx);
	await overlayReady;
	const lines = ui.overlayView!.render(100);
	assert.match(lines.find((line) => line.includes("Models and profiles")) ?? "", /alt\+o \(reload\)/);
	assert.match(lines.find((line) => line.includes("Browse changes")) ?? "", /alt\+g/);
	for (const char of "Gentle AI status") ui.overlayView!.handleInput(char);
	ui.overlayView!.handleInput("\t");
	ui.overlayView!.handleInput("\x1bx");
	await opened;
	assert.deepEqual(JSON.parse(readFileSync(join(home, "keymaps.json"), "utf8")).bindings, { "command:gentle:profiles": "alt+o", "command:gentle:status": "alt+x" });
	assert.equal(ui.notices.at(-1), "/gentle:status: alt+x. Run /reload to apply it.");
});

test("assigning a typing key from the palette is refused and saves nothing", async () => {
	const home = mkdtempSync(join(tmpdir(), "gentle-shell-keymaps-"));
	isolatedConfigHomes.push(home);
	const { pi, commands } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home });
	const { ctx, ui, overlayReady } = fakeContext();
	const opened = commands.get("gentle:commands")!.handler("", ctx);
	await overlayReady;
	ui.overlayView!.handleInput("\t");
	ui.overlayView!.handleInput("a");
	await opened;
	assert.equal(existsSync(join(home, "keymaps.json")), false);
	assert.match(ui.notices.at(-1) ?? "", /a is needed for typing/);
});

test("selecting a command from the palette by its label sends the underlying command as a slash message", async () => {
	const { pi, commands, sentMessages } = fakePi();
	gentleShell(pi, {});
	const { ctx, ui, overlayReady } = fakeContext();
	const opened = commands.get("gentle:commands")!.handler("", ctx);
	await overlayReady;
	// "mod" only matches the "Models and profiles" label (it contains "mod"
	// via "Models"); nothing else in the fixture does.
	for (const ch of "mod") ui.overlayView!.handleInput(ch);
	assert.match(ui.overlayView!.render(100).join("\n"), /Models and profiles/);
	ui.overlayView!.handleInput("\r");
	await opened;
	assert.deepEqual(sentMessages, [{ content: "/gentle:profiles", options: { expandPromptTemplates: true } }]);
});

test("escaping the palette sends no message", async () => {
	const { pi, commands, sentMessages } = fakePi();
	gentleShell(pi, {});
	const { ctx, ui, overlayReady } = fakeContext();
	const opened = commands.get("gentle:commands")!.handler("", ctx);
	await overlayReady;
	ui.overlayView!.handleInput("\x1b");
	await opened;
	assert.deepEqual(sentMessages, []);
});

test("/gentle:commands notifies when nothing in the catalog is registered", async () => {
	const { pi, commands } = fakePi(undefined, [
		{ name: "skill:foo", description: "A skill", source: "skill", sourceInfo: FAKE_SOURCE_INFO },
		{ name: "gentle:not-in-catalog", description: "Not curated", source: "extension", sourceInfo: FAKE_SOURCE_INFO },
	]);
	gentleShell(pi, {});
	const { ctx, ui } = fakeContext();
	await commands.get("gentle:commands")!.handler("", ctx);
	assert.match(ui.notices.join("\n"), /No Gentle commands are registered\./);
	assert.equal(ui.overlay, undefined);
});

test("/gentle:commands does nothing in a headless context", async () => {
	const { pi, commands, sentMessages } = fakePi();
	gentleShell(pi, {});
	const { ctx, ui } = fakeContext({ hasUI: false });
	await commands.get("gentle:commands")!.handler("", ctx);
	assert.equal(ui.overlay, undefined);
	assert.deepEqual(sentMessages, []);
});

test("the alt+k shortcut opens the same command palette as the command", async () => {
	const { pi, shortcuts } = fakePi();
	gentleShell(pi, {});
	const { ctx, ui, overlayReady } = fakeContext();
	const shortcut = shortcuts.get("alt+k");
	assert.ok(shortcut, "alt+k not registered");
	const opened = shortcut.handler(ctx);
	await overlayReady;
	assert.match(ui.overlayView!.render(100).join("\n"), /Models and profiles/);
	ui.overlayView!.handleInput("\x1b");
	await opened;
});

test("resolving the overlay through closeOverlay sends nothing and does not throw", async () => {
	const { pi, commands, sentMessages } = fakePi();
	gentleShell(pi, {});
	const { ctx, ui, overlayReady } = fakeContext();
	const opened = commands.get("gentle:commands")!.handler("", ctx);
	await overlayReady;
	ui.closeOverlay?.();
	await opened;
	assert.deepEqual(sentMessages, []);
});

// Targeted usage scope: the session's own provider plus every provider the
// active profile's subagent routing names, honoring a repository pin over the
// global active profile.

function writeProfilesStore(home: string, profiles: Record<string, unknown>, active?: string): void {
	writeFileSync(join(home, "profiles.json"), JSON.stringify({ kind: "gentle-pi.agent_model_profiles", version: 1, ...(active ? { active } : {}), profiles }));
}

async function settle(): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, 0));
}

test("gentleShell refreshes the active profile's subagent providers alongside the session provider", async (t) => {
	const home = mkdtempSync(join(tmpdir(), "shell-usage-scope-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	writeProfilesStore(home, { team: { reviewer: { model: "nan/glm5.3" } } }, "team");
	const { pi, handlers } = fakePi();
	const { fetchFn, calls } = fakeFetch(NAN_QUOTA_PAYLOAD);
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home, GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, { fetch: fetchFn, now: () => 1_788_600_000_000 });
	const { ctx } = fakeContext({ token: JWT });
	await fire(handlers, "session_start", ctx);
	await settle();
	assert.ok(calls.some((call) => call.url === NAN_QUOTA_URL), "the profile's nan route is fetched");
	assert.ok(calls.some((call) => call.url === CODEX_USAGE_URL), "the session provider is still fetched");

	await fire(handlers, "agent_end", ctx);
	await settle();
	assert.equal(calls.length, 2, "the 5-minute throttle still applies per targeted provider");
});

test("a pinned profile's subagent providers are the refreshed ones, not the global active profile's", async (t) => {
	const home = mkdtempSync(join(tmpdir(), "shell-usage-pin-"));
	const commonDir = mkdtempSync(join(tmpdir(), "shell-usage-pin-git-"));
	t.after(() => {
		rmSync(home, { recursive: true, force: true });
		rmSync(commonDir, { recursive: true, force: true });
	});
	mkdirSync(join(commonDir, "gentle-ai"), { recursive: true });
	writeFileSync(join(commonDir, "gentle-ai", "profile-pin.json"), JSON.stringify({ kind: "gentle-pi.agent_model_profile_pin", version: 1, profile: "pinned" }));
	writeProfilesStore(home, {
		team: { reviewer: { model: "openai-codex/gpt-5.5" } },
		pinned: { reviewer: { model: "nan/glm5.3" } },
	}, "team");
	const { pi, handlers } = fakePi();
	const { fetchFn, calls } = fakeFetch(NAN_QUOTA_PAYLOAD);
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home, GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, { fetch: fetchFn, now: () => 1_788_600_000_000, resolveWorktree: () => ({ root: "/repo", commonDir }) });
	const { ctx } = fakeContext({ token: JWT });
	await fire(handlers, "session_start", ctx);
	await settle();
	assert.ok(calls.some((call) => call.url === NAN_QUOTA_URL), "the pin decides the routing, so the pinned profile's nan route is fetched");
});

test("a bare routing model id resolves through the model registry only when exactly one provider carries it", async (t) => {
	const home = mkdtempSync(join(tmpdir(), "shell-usage-bare-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	writeProfilesStore(home, { team: { reviewer: { model: "glm5.3" } } }, "team");
	const { pi, handlers } = fakePi();
	const { fetchFn, calls } = fakeFetch(NAN_QUOTA_PAYLOAD);
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home, GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, { fetch: fetchFn, now: () => 1_788_600_000_000 });
	const { ctx } = fakeContext({ token: JWT });
	(ctx as unknown as { modelRegistry: { getAll(): Array<{ id: string; provider: string }> } }).modelRegistry.getAll = () => [{ id: "gpt-5.5", provider: "openai-codex" }, { id: "glm5.3", provider: "nan" }];
	await fire(handlers, "session_start", ctx);
	await settle();
	assert.ok(calls.some((call) => call.url === NAN_QUOTA_URL), "a bare id one provider carries is targeted");

	const ambiguous = fakePi();
	const ambiguousFetch = fakeFetch(NAN_QUOTA_PAYLOAD);
	gentleShell(ambiguous.pi, { GENTLE_PI_CONFIG_HOME: home, GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, { fetch: ambiguousFetch.fetchFn, now: () => 1_788_600_000_000 });
	const ambiguousCtx = fakeContext({ token: JWT });
	(ambiguousCtx.ctx as unknown as { modelRegistry: { getAll(): Array<{ id: string; provider: string }> } }).modelRegistry.getAll = () => [{ id: "glm5.3", provider: "nan" }, { id: "glm5.3", provider: "openai-codex" }];
	await fire(ambiguous.handlers, "session_start", ambiguousCtx.ctx);
	await settle();
	assert.equal(ambiguousFetch.calls.some((call) => call.url === NAN_QUOTA_URL), false, "a bare id two providers carry is never guessed");
});

test("a usage source registered after session start refreshes a subagent provider of the active profile", async (t) => {
	const home = mkdtempSync(join(tmpdir(), "shell-usage-source-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	writeProfilesStore(home, { team: { watcher: { model: "acme-cloud/acme" } } }, "team");
	const { pi, handlers } = fakePi();
	const seen: Array<string | undefined> = [];
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home, GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, { now: () => 1_788_600_000_000 });
	const { ctx } = fakeContext({ token: "acme-token" });
	await fire(handlers, "session_start", ctx);
	await settle();

	pi.events.emit(USAGE_SOURCE_EVENT, acmeSource((apiKey) => seen.push(apiKey)));
	await settle();
	assert.deepEqual(seen, ["acme-token"], "a subagent route's provider gets the registered fetch, not just the session's own provider");
});

test("the subscriptions panel shows targeted providers with no data and a generic fetch-failure note", async (t) => {
	const home = mkdtempSync(join(tmpdir(), "shell-usage-fail-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	writeProfilesStore(home, { team: { reviewer: { model: "nan/glm5.3" } } }, "team");
	const { pi, handlers, commands } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home, GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, { fetch: fakeFetch(NAN_QUOTA_PAYLOAD, false).fetchFn, now: () => 1_788_600_000_000 });
	const { ctx, ui } = fakeContext({ token: JWT });
	await fire(handlers, "session_start", ctx);
	const opened = commands.get("gentle:usage")!.handler("", ctx);
	await settle();
	const plain = ui.overlayView!.render(90).map(stripAnsi);
	assert.match(plain.find((line) => line.includes("nan")) ?? "", /nan · fetch failed · r to retry/, "a targeted provider whose fetch answered nothing says so, generically");
	assert.equal(plain.some((line) => /sk-nan-secret|Bearer|acct-1/.test(line)), false, "the failure note stays nonsecret");
	ui.closeOverlay?.();
	await opened;
});

// One stalled provider must not hold the panel hostage: refreshes run
// concurrently per provider and each one is bounded, so the overlay opens
// immediately, the healthy provider still lands its snapshot, the stalled one
// degrades to the generic failure note when its window expires, and a late
// answer can never mutate what the timeout already settled.
test("a stalled provider times out without hanging the overlay, and a late answer cannot mutate", async (t) => {
	const home = mkdtempSync(join(tmpdir(), "shell-usage-stall-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	writeProfilesStore(home, { team: { reviewer: { model: "nan/glm5.3" } } }, "team");
	const { pi, handlers, commands } = fakePi();
	let stalledCalls = 0;
	let releaseStalled: ((usage: unknown) => void) | undefined;
	const acmePayload = {
		provider: "acme-cloud",
		plan: "Acme cloud",
		limits: [{ name: "acme-cloud", windows: [{ label: "week", usedPercent: 40, windowSeconds: 604_800, resetAt: null }], limitReached: false }],
		fetchedAt: 0,
	};
	const { fetchFn } = fakeFetch(NAN_QUOTA_PAYLOAD);
	gentleShell(
		pi,
		{ GENTLE_PI_CONFIG_HOME: home, GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off", GENTLE_PI_SHELL_USAGE_TIMEOUT_MS: "25" },
		{ fetch: fetchFn, now: () => 1_788_600_000_000 },
	);
	pi.events.emit(USAGE_SOURCE_EVENT, {
		schema: USAGE_SOURCE_SCHEMA,
		provider: "acme-cloud",
		fetch: async () => {
			stalledCalls += 1;
			return await new Promise((resolve) => {
				releaseStalled = () => resolve(acmePayload);
			});
		},
	});
	const { ctx, ui } = fakeContext({ token: "sk-nan-secret" });
	(ctx as unknown as { model: { provider: string } }).model.provider = "acme-cloud";
	await fire(handlers, "session_start", ctx);

	// The stalled fetch is still pending, yet the panel opens right away and
	// shows whatever the store already holds.
	const opened = commands.get("gentle:usage")!.handler("", ctx);
	await settle();
	assert.ok(ui.overlayView, "the overlay must open while a provider is still stalled");
	assert.match(ui.overlayView!.render(90).map(stripAnsi).find((line) => /^│ nan · updated just now/.test(line)) ?? "", /nan/, "the healthy provider's snapshot lands while the other provider is stalled");

	// The stalled provider's window expires: its row wears the generic failure
	// note, and it was still fetched — bounding, never skipping.
	await new Promise((resolve) => setTimeout(resolve, 60));
	await settle();
	const plain = ui.overlayView!.render(90).map(stripAnsi);
	assert.match(plain.find((line) => line.includes("acme-cloud")) ?? "", /acme-cloud · fetch failed · r to retry/, "the stalled provider degrades to the generic failure note");
	assert.ok(stalledCalls >= 1, "the stalled provider was still fetched");

	// An answer arriving after the timeout cannot mutate the settled state.
	releaseStalled!(acmePayload);
	await settle();
	const late = ui.overlayView!.render(90).map(stripAnsi);
	assert.match(late.find((line) => line.includes("acme-cloud")) ?? "", /fetch failed · r to retry/, "a late answer must not replace the timeout's failure note");
	assert.doesNotMatch(late.join("\n"), /Acme cloud/, "a late answer must not record a snapshot");
	ui.closeOverlay?.();
	await opened;
});

// The fix for "healthy results record but nothing repaints until the slowest
// timeout": each settled provider — snapshot or failure — notifies the shell
// immediately, so the open overlay repaints per provider instead of waiting
// for the whole refresh (whose slowest member is the bounded window itself).
test("a settled provider repaints the overlay before the stalled provider's window expires", async (t) => {
	const home = mkdtempSync(join(tmpdir(), "shell-usage-repaint-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	writeProfilesStore(home, { team: { reviewer: { model: "nan/glm5.3" } } }, "team");
	const { pi, handlers, commands } = fakePi();
	let releaseNan: (() => void) | undefined;
	const nanFetch = (async () => {
		return await new Promise<Response>((resolve) => {
			releaseNan = () => resolve({ ok: true, json: async () => NAN_QUOTA_PAYLOAD } as Response);
		});
	}) as typeof fetch;
	gentleShell(
		pi,
		{ GENTLE_PI_CONFIG_HOME: home, GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off", GENTLE_PI_SHELL_USAGE_TIMEOUT_MS: "100" },
		{ fetch: nanFetch, now: () => 1_788_600_000_000 },
	);
	pi.events.emit(USAGE_SOURCE_EVENT, {
		schema: USAGE_SOURCE_SCHEMA,
		provider: "acme-cloud",
		fetch: async () => await new Promise(() => {}),
	});
	const { ctx, ui } = fakeContext({ token: "sk-nan-secret" });
	(ctx as unknown as { model: { provider: string } }).model.provider = "acme-cloud";
	await fire(handlers, "session_start", ctx);
	await settle();
	// Arm the shell render host the way a real session does (the footer factory
	// owns renderHost), then count frames from the shared fake TUI.
	renderFooter(ui);
	let frames = 0;
	const originalRequestRender = fakeTui.requestRender;
	fakeTui.requestRender = () => {
		frames += 1;
	};
	try {
		const opened = commands.get("gentle:usage")!.handler("", ctx);
		await settle();
		// Both providers are pending; releasing only the healthy one must repaint
		// the overlay at once, with the refresh still in flight.
		const framesBeforeRelease = frames;
		releaseNan!();
		await settle();
		const lines = ui.overlayView!.render(90).map(stripAnsi);
		assert.ok(frames > framesBeforeRelease, "the settled provider notifies the shell before the stalled window expires");
		assert.match(lines.find((line) => /^│ nan · updated just now/.test(line)) ?? "", /nan/, "the healthy row is painted immediately on its own settle");
		assert.match(lines[0], /refreshing…/, "the repaint is per settled provider — the refresh is still in flight");
		// Only then does the stalled provider's window expire into the failure note.
		await new Promise((resolve) => setTimeout(resolve, 250));
		await settle();
		assert.match(ui.overlayView!.render(90).map(stripAnsi).find((line) => line.includes("acme-cloud")) ?? "", /fetch failed · r to retry/);
		ui.closeOverlay?.();
		await opened;
	} finally {
		fakeTui.requestRender = originalRequestRender;
	}
});

// The window's signal must compose with whatever the caller already carries —
// init.signal, like a source passing its own cancellation — not replace it:
// either side aborting still aborts, exactly like a plain fetch.
test("the refresh timeout composes with a source's own abort signal instead of replacing it", async (t) => {
	const home = mkdtempSync(join(tmpdir(), "shell-usage-signal-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const { pi, handlers } = fakePi();
	let captured: AbortSignal | undefined;
	const spyFetch = (async (_input: string | URL, init?: RequestInit) => {
		captured = (init?.signal ?? undefined) as AbortSignal | undefined;
		return await new Promise<Response>(() => {});
	}) as typeof fetch;
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home, GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off", GENTLE_PI_SHELL_USAGE_TIMEOUT_MS: "100" }, { fetch: spyFetch, now: () => 1_788_600_000_000 });
	const hangingSource = (caller: AbortController): unknown => ({
		schema: USAGE_SOURCE_SCHEMA,
		provider: "acme-cloud",
		fetch: async (_apiKey: string | undefined, fetchFn: typeof fetch) => {
			await fetchFn("https://acme.example/usage", { signal: caller.signal });
			return undefined;
		},
	});
	const { ctx } = fakeContext({ token: "acme-token" });
	(ctx as unknown as { model: { provider: string } }).model.provider = "acme-cloud";
	const callerA = new AbortController();
	pi.events.emit(USAGE_SOURCE_EVENT, hangingSource(callerA));
	await fire(handlers, "session_start", ctx);
	await settle();
	assert.ok(captured, "the source's fetch reached the shell fetch");
	assert.notEqual(captured, callerA.signal, "the window's signal composes with the caller's, it does not replace it");
	callerA.abort();
	assert.ok(captured!.aborted, "the caller's own abort still aborts the composed signal");

	// A fresh, un-aborted caller must still be aborted by the window itself.
	const callerB = new AbortController();
	pi.events.emit(USAGE_SOURCE_EVENT, hangingSource(callerB));
	await settle();
	const capturedB = captured;
	assert.ok(capturedB && !capturedB.aborted, "the second dispatch starts un-aborted");
	await new Promise((resolve) => setTimeout(resolve, 250));
	assert.ok(capturedB!.aborted, "the window's expiry aborts the composed signal too");
});

// A provider whose credential resolution outlives its window must never start
// its fetch at all: the timeout bounds the whole operation, not just the wire.
test("a provider aborted while its credential resolves never starts its fetch", async (t) => {
	const home = mkdtempSync(join(tmpdir(), "shell-usage-credential-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const { pi, handlers } = fakePi();
	let fetchCalls = 0;
	const spyFetch = (async () => {
		fetchCalls += 1;
		return { ok: true, json: async () => ({}) } as Response;
	}) as typeof fetch;
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home, GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off", GENTLE_PI_SHELL_USAGE_TIMEOUT_MS: "25" }, { fetch: spyFetch, now: () => 1_788_600_000_000 });
	pi.events.emit(USAGE_SOURCE_EVENT, {
		schema: USAGE_SOURCE_SCHEMA,
		provider: "acme-cloud",
		fetch: async () => {
			fetchCalls += 1;
			return undefined;
		},
	});
	const { ctx } = fakeContext({ token: "acme-token" });
	let releaseCredential: (() => void) | undefined;
	(ctx as unknown as { modelRegistry: unknown }).modelRegistry = {
		isUsingOAuth: () => true,
		getApiKeyForProvider: () => new Promise<string | undefined>((resolve) => { releaseCredential = () => resolve("acme-token"); }),
	};
	(ctx as unknown as { model: { provider: string } }).model.provider = "acme-cloud";
	await fire(handlers, "session_start", ctx);
	await new Promise((resolve) => setTimeout(resolve, 60));
	releaseCredential!();
	await settle();
	assert.equal(fetchCalls, 0, "the window expired during credential resolution; the source must never be invoked");
});

test("the panel keeps a headers-only subagent provider pending instead of a false failure", async (t) => {
	const home = mkdtempSync(join(tmpdir(), "shell-usage-anthropic-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	writeProfilesStore(home, { team: { reviewer: { model: "anthropic/claude-x" } } }, "team");
	const { pi, handlers, commands } = fakePi();
	const { fetchFn, calls } = fakeFetch(NAN_QUOTA_PAYLOAD);
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home, GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, { fetch: fetchFn, now: () => 1_788_600_000_000 });
	const { ctx, ui } = fakeContext({ token: JWT });
	await fire(handlers, "session_start", ctx);
	await settle();
	assert.deepEqual(calls.map((call) => call.url), [CODEX_USAGE_URL], "anthropic has no usage endpoint to fetch; only the session's own provider is fetched");
	const opened = commands.get("gentle:usage")!.handler("", ctx);
	await settle();
	const plain = ui.overlayView!.render(90).map(stripAnsi);
	assert.match(plain.find((line) => line.includes("anthropic")) ?? "", /anthropic · usage arrives with the first response/);
	assert.equal(plain.some((line) => line.includes("fetch failed")), false, "headers-only providers never wear a fetch-failure note");
	ui.closeOverlay?.();
	await opened;
});

test("after a profile switch the panel stops presenting the old profile's provider", async (t) => {
	const home = mkdtempSync(join(tmpdir(), "shell-usage-switch-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	writeProfilesStore(home, { team: { reviewer: { model: "nan/glm5.3" } }, solo: {} }, "team");
	const { pi, handlers, commands } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home, GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, { fetch: fakeFetch(NAN_QUOTA_PAYLOAD).fetchFn, now: () => 1_788_600_000_000 });
	const { ctx, ui } = fakeContext({ token: JWT });
	await fire(handlers, "session_start", ctx);
	const opened = commands.get("gentle:usage")!.handler("", ctx);
	await settle();
	assert.ok(ui.overlayView!.render(90).map(stripAnsi).some((line) => /^│ nan ·/.test(line)), "the team profile's nan route is current scope");
	ui.closeOverlay?.();
	await opened;

	// An open session changes profile only through its own Enter (gentle-shell#1064
	// slice 3b-ii): a new global default would leave its frozen routing in place.
	bindSessionProfile("shell-session", "solo", {});
	t.after(() => resetSessionProfileBindingsForTesting());
	const reopened = commands.get("gentle:usage")!.handler("", ctx);
	await settle();
	assert.equal(ui.overlayView!.render(90).map(stripAnsi).some((line) => line.includes("nan")), false, "a provider recorded under the previous profile's routing is not current scope");
	ui.closeOverlay?.();
	await reopened;
});

test("an open session keeps its frozen profile in the status and Usage scope when the defaults change", async (t) => {
	const home = mkdtempSync(join(tmpdir(), "shell-frozen-"));
	const commonDir = mkdtempSync(join(tmpdir(), "shell-frozen-git-"));
	t.after(() => {
		rmSync(home, { recursive: true, force: true });
		rmSync(commonDir, { recursive: true, force: true });
	});
	mkdirSync(join(commonDir, "gentle-ai"), { recursive: true });
	writeProfilesStore(home, { team: { reviewer: { model: "nan/glm5.3" } }, solo: { reviewer: { model: "openai-codex/gpt-5.5" } } }, "team");
	const { pi, handlers, commands } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home, GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, { fetch: fakeFetch(NAN_QUOTA_PAYLOAD).fetchFn, now: () => 1_788_600_000_000, resolveWorktree: () => ({ root: "/repo", commonDir }) });
	const { ctx, ui } = fakeContext({ token: JWT });
	await fire(handlers, "session_start", ctx);
	assert.equal(readFrozenInheritedProfile("shell-session")?.profile?.name, "team", "the session froze the global active profile at start");
	writeProfilesStore(home, { team: { reviewer: { model: "nan/glm5.3" } }, solo: { reviewer: { model: "openai-codex/gpt-5.5" } } }, "solo");
	writeFileSync(join(commonDir, "gentle-ai", "profile-pin.json"), JSON.stringify({ kind: "gentle-pi.agent_model_profile_pin", version: 1, profile: "solo" }));
	const opened = commands.get("gentle:usage")!.handler("", ctx);
	await settle();
	assert.ok(openPanelLines(ui).some((line) => /^│ nan ·/.test(line)), "Usage keeps the frozen profile's nan route");
	ui.closeOverlay?.();
	await opened;
	const factory = ui.footerFactory as (tui: unknown, theme: ShellBarTheme, data: unknown) => { dispose(): void };
	const tui = { terminal: { rows: 40, columns: 160 }, requestRender() {} };
	const component = factory(tui, plainTheme, { getGitBranch: () => "main", getExtensionStatuses: () => new Map(), getAvailableProviderCount: () => 1, onBranchChange: () => () => {} });
	try {
		const header = (sidebarState(tui as unknown as TUI).parts.get("header") as SidebarRail).render(160).join("\n");
		assert.match(header, /team/, "the header keeps the bare global name of the frozen profile");
		assert.doesNotMatch(header, /solo/);
	} finally {
		component.dispose();
	}
});

// gentle-shell#1064 A4: the display half of S5. A later process resumes the
// recorded session with no in-memory freeze; the only thing carried over is the
// startup record (origin global, as openAt leaves it). The header must show the
// recorded profile, not the live default that changed after the start.
test("a resumed session shows its startup record's profile in the status header", (t) => {
	const home = mkdtempSync(join(tmpdir(), "shell-resumed-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	writeProfilesStore(home, { team: {}, later: {} }, "team");
	resetSessionProfileBindingsForTesting();
	t.after(() => {
		resetSessionProfileBindingsForTesting();
	});
	// What a resume leaves in the later process: the record's binding with its
	// startup origin, and nothing frozen in memory.
	bindSessionProfile("shell-resumed", "team", {}, { origin: "global" });
	const reader = createActiveProfileReader({ GENTLE_PI_CONFIG_HOME: home });
	reader.bind(home, () => ({ root: home, commonDir: home }), "shell-resumed");
	assert.equal(reader(), "team", "the header shows the recorded profile under its global spelling");
	// The shared default moves after the session started; the label does not.
	writeProfilesStore(home, { team: {}, later: {} }, "later");
	assert.equal(reader.refresh(), false, "the resumed label does not move with the live default");
	assert.equal(reader(), "team");
});

test("active profile reader: a bound session shows its frozen profile, and follow shows the live default", (t) => {
	const root = mkdtempSync(join(tmpdir(), "shell-profile-frozen-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const commonDir = join(root, "git");
	mkdirSync(join(commonDir, "gentle-ai"), { recursive: true });
	writeFileSync(join(root, "profiles.json"), JSON.stringify({ kind: "gentle-pi.agent_model_profiles", version: 1, active: "team", profiles: { team: {}, other: {} } }));
	const pin = (profile: string) => writeFileSync(join(commonDir, "gentle-ai", "profile-pin.json"), JSON.stringify({ kind: "gentle-pi.agent_model_profile_pin", version: 1, profile }));
	pin("other");
	const frozen = createActiveProfileReader({ GENTLE_PI_CONFIG_HOME: root });
	frozen.bind(root, () => ({ root, commonDir }), "session-frozen");
	assert.equal(frozen(), "other (local)");
	const follow = createActiveProfileReader({ GENTLE_PI_CONFIG_HOME: root, GENTLE_PI_PROFILE_FOLLOW: "1" });
	follow.bind(root, () => ({ root, commonDir }), "session-follow");
	assert.equal(follow(), "other (local)");
	rmSync(join(commonDir, "gentle-ai", "profile-pin.json"));
	assert.equal(frozen.refresh(), false, "the frozen label does not move");
	assert.equal(frozen(), "other (local)");
	assert.equal(follow.refresh(), true);
	assert.equal(follow(), "team", "follow falls to the global active profile");
	assert.equal(readFrozenInheritedProfile("session-follow"), undefined);
});

function openPanelLines(ui: FakeUi): string[] {
	return ui.overlayView!.render(90).map(stripAnsi);
}

test("a failed refresh says so beside the retained snapshot and clears on the next success", async (t) => {
	const home = mkdtempSync(join(tmpdir(), "shell-usage-retained-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	writeProfilesStore(home, { team: { reviewer: { model: "nan/glm5.3" } } }, "team");
	let fail = false;
	let now = 1_788_600_000_000;
	const fetchFn = (async () => {
		if (fail) throw new TypeError("network down");
		return { ok: true, json: async () => NAN_QUOTA_PAYLOAD } as Response;
	}) as typeof fetch;
	const { pi, handlers, commands } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home, GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, { fetch: fetchFn, now: () => now });
	const { ctx, ui } = fakeContext({ token: JWT });
	await fire(handlers, "session_start", ctx);
	await settle();
	const opened = commands.get("gentle:usage")!.handler("", ctx);
	await settle();
	assert.ok(openPanelLines(ui).some((line) => /^│ nan · updated just now/.test(line)), "the good snapshot is recorded");
	assert.equal(openPanelLines(ui).some((line) => line.includes("fetch failed")), false, "a successful refresh carries no failure note");
	ui.closeOverlay?.();
	await opened;

	fail = true;
	now += 6 * 60_000;
	await fire(handlers, "agent_end", ctx);
	await settle();
	const reopened = commands.get("gentle:usage")!.handler("", ctx);
	await settle();
	const afterFailure = openPanelLines(ui);
	assert.ok(afterFailure.some((line) => /^│ nan · updated 6m ago/.test(line)), "the retained snapshot still headlines the provider, honestly stale");
	assert.ok(afterFailure.some((line) => line.includes("glm5.3") && line.includes("27%")), "the retained snapshot's rows survive");
	assert.ok(afterFailure.some((line) => line.includes("fetch failed · r to retry")), "the failed refresh is visible beside the retained snapshot");
	ui.closeOverlay?.();
	await reopened;

	fail = false;
	now += 6 * 60_000;
	await fire(handlers, "agent_end", ctx);
	await settle();
	const recovered = commands.get("gentle:usage")!.handler("", ctx);
	await settle();
	assert.ok(openPanelLines(ui).some((line) => /^│ nan · updated just now/.test(line)));
	assert.equal(openPanelLines(ui).some((line) => line.includes("fetch failed")), false, "a successful refresh clears the failure note");
	ui.closeOverlay?.();
	await recovered;
});

test("a replaced source's late failure cannot mark the provider failed after its replacement succeeded", async (t) => {
	const home = mkdtempSync(join(tmpdir(), "shell-usage-stale-fail-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	writeProfilesStore(home, { team: { watcher: { model: "acme-cloud/acme" } } }, "team");
	let now = 1_788_600_000_000;
	const acmePayload = () => ({
		provider: "acme-cloud",
		plan: "Acme",
		limits: [{ name: "acme-cloud", windows: [{ label: "week", usedPercent: 40, windowSeconds: 604_800, resetAt: null }], limitReached: false }],
		fetchedAt: 0,
	});
	let aCalls = 0;
	let releaseStaleFailure!: () => void;
	const staleGate = new Promise<void>((resolve) => { releaseStaleFailure = resolve; });
	const sourceA = {
		schema: USAGE_SOURCE_SCHEMA,
		provider: "acme-cloud",
		fetch: async () => {
			aCalls += 1;
			if (aCalls <= 2) return acmePayload();
			await staleGate;
			return undefined; // the replaced source's late failure
		},
	};
	const sourceB = {
		schema: USAGE_SOURCE_SCHEMA,
		provider: "acme-cloud",
		fetch: async () => {
			if (bCalls === 0) {
				bCalls += 1;
				return acmePayload();
			}
			await new Promise(() => {}); // later refreshes stay in flight, mutating nothing
		},
	};
	let bCalls = 0;
	const { pi, handlers, commands } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home, GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, { fetch: fakeFetch().fetchFn, now: () => now });
	pi.events.emit(USAGE_SOURCE_EVENT, sourceA);
	const { ctx, ui } = fakeContext({ token: JWT });
	await fire(handlers, "session_start", ctx);
	await settle();
	const opened = commands.get("gentle:usage")!.handler("", ctx);
	await settle();
	assert.ok(openPanelLines(ui).some((line) => line.includes("acme-cloud") && line.includes("40%")), "the original source's snapshot is showing");

	now += 6 * 60_000;
	await fire(handlers, "agent_end", ctx);
	await settle();
	pi.events.emit(USAGE_SOURCE_EVENT, sourceB);
	await settle();
	releaseStaleFailure();
	await settle();
	const lines = openPanelLines(ui);
	assert.ok(lines.some((line) => line.includes("acme-cloud") && line.includes("40%")), "the replacement's snapshot stands");
	assert.equal(lines.some((line) => line.includes("fetch failed")), false, "the replaced source's late failure must not mark the provider failed");
	ui.closeOverlay?.();
	await opened;
});

test("a valid response-header snapshot clears a prior refresh failure", async (_t) => {
	const { pi, handlers, commands } = fakePi();
	gentleShell(pi, { GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, { fetch: fakeFetch(USAGE_PAYLOAD, false).fetchFn, now: () => 1_788_600_000_000 });
	const { ctx, ui } = fakeContext({ token: JWT });
	await fire(handlers, "session_start", ctx);
	await settle();
	const opened = commands.get("gentle:usage")!.handler("", ctx);
	await settle();
	assert.ok(openPanelLines(ui).some((line) => line.includes("✿ openai-codex · fetch failed")), "the failed refresh is visible first");

	for (const handler of handlers.get("after_provider_response") ?? []) {
		handler({ status: 200, headers: { "x-codex-primary-used-percent": "10", "x-codex-primary-window-minutes": "300" } }, ctx);
	}
	const lines = openPanelLines(ui);
	assert.ok(lines.some((line) => line.includes("✿ openai-codex · updated just now")), "the header snapshot is recorded");
	assert.ok(lines.some((line) => line.includes("10%")), "the header snapshot's window renders");
	assert.equal(lines.some((line) => line.includes("fetch failed")), false, "a valid header snapshot clears the failure");
	ui.closeOverlay?.();
	await opened;
});

test("the panel's scope is resolved on refresh, not on every render", async (t) => {
	const home = mkdtempSync(join(tmpdir(), "shell-usage-cache-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	writeProfilesStore(home, { team: { reviewer: { model: "nan/glm5.3" } } }, "team");
	let resolutions = 0;
	const { pi, handlers, commands } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home, GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, {
		fetch: fakeFetch(NAN_QUOTA_PAYLOAD).fetchFn,
		now: () => 1_788_600_000_000,
		resolveWorktree: (cwd: string) => {
			resolutions += 1;
			return { root: cwd, commonDir: "/clone/git" };
		},
	});
	const { ctx, ui } = fakeContext({ token: JWT });
	await fire(handlers, "session_start", ctx);
	await settle();
	const opened = commands.get("gentle:usage")!.handler("", ctx);
	await settle();
	assert.ok(openPanelLines(ui).some((line) => line.includes("nan")), "the panel renders the scoped providers");
	const before = resolutions;
	ui.overlayView!.render(90);
	ui.overlayView!.render(90);
	ui.overlayView!.render(90);
	assert.equal(resolutions, before, "renders reuse the cached scope instead of re-resolving Git and the profiles store");
	ui.closeOverlay?.();
	await opened;
});

test("an older overlapping refresh cannot mark a provider failed after a newer one succeeded", async (_t) => {
	const { pi, handlers, commands } = fakePi();
	let now = 1_788_600_000_000;
	let codexCalls = 0;
	let releaseStaleFailure!: () => void;
	const staleGate = new Promise<void>((resolve) => { releaseStaleFailure = resolve; });
	const fetchFn = (async () => {
		codexCalls += 1;
		if (codexCalls === 1) {
			await staleGate;
			return { ok: false } as Response; // the older refresh's late failure
		}
		return { ok: true, json: async () => USAGE_PAYLOAD } as Response; // the newer refresh succeeds
	}) as typeof fetch;
	gentleShell(pi, { GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, { fetch: fetchFn, now: () => now });
	const { ctx, ui } = fakeContext({ token: JWT });
	await fire(handlers, "session_start", ctx);
	await settle();
	const opened = commands.get("gentle:usage")!.handler("", ctx);
	await settle();
	assert.ok(openPanelLines(ui).some((line) => line.includes("✿ openai-codex · pro")), "the newer refresh's snapshot is showing");

	releaseStaleFailure();
	await settle();
	const lines = openPanelLines(ui);
	assert.ok(lines.some((line) => line.includes("✿ openai-codex")), "the newer refresh's snapshot stands");
	assert.equal(lines.some((line) => line.includes("fetch failed")), false, "the older refresh's late failure must not mark the provider failed");
	ui.closeOverlay?.();
	await opened;
});

test("active profile reader prefers a session binding, labels it (session), and falls back when it clears", (t) => {
	const root = mkdtempSync(join(tmpdir(), "shell-profile-session-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const path = join(root, "profiles.json");
	writeFileSync(path, JSON.stringify({ kind: "gentle-pi.agent_model_profiles", version: 1, active: "team", profiles: { team: {}, work: {} } }));
	resetSessionProfileBindingsForTesting();
	bindSessionProfile("session-1", "work", { worker: { model: "zai/glm-4.7" } });
	const read = createActiveProfileReader({ GENTLE_PI_CONFIG_HOME: root });
	assert.equal(read(), "team", "an unbound reader still reads the global active profile");
	read.bind(root, () => undefined, "session-1");
	assert.equal(read(), "work (session)", "a bound session outranks the global active profile");
	assert.equal(read(), "work (session)", "the session label is stable across reads");
	clearSessionProfileBinding("session-1");
	assert.equal(read.refresh(), true, "refresh detects the cleared binding");
	assert.equal(read(), "team", "the read falls back once the binding clears");
	read.reset();
	assert.equal(read(), "team", "reset keeps the global read working");
	resetSessionProfileBindingsForTesting();
});

test("active profile reader keeps the pin label when a different session is bound", (t) => {
	const root = mkdtempSync(join(tmpdir(), "shell-profile-session-pin-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	writeFileSync(join(root, "profiles.json"), JSON.stringify({ kind: "gentle-pi.agent_model_profiles", version: 1, active: "team", profiles: { team: {}, work: {} } }));
	resetSessionProfileBindingsForTesting();
	bindSessionProfile("session-other", "work", { worker: { model: "zai/glm-4.7" } });
	const read = createActiveProfileReader({ GENTLE_PI_CONFIG_HOME: root });
	read.bind(root, () => ({ root, commonDir: root }), "session-1");
	assert.equal(read(), "team", "no pin file and no binding for this session: the global active profile governs");
	clearSessionProfileBinding("session-other");
	resetSessionProfileBindingsForTesting();
});

test("an explicit session binding routes the Usage scope ahead of the pin and the global layers", async (t) => {
	const home = mkdtempSync(join(tmpdir(), "shell-usage-session-"));
	const commonDir = mkdtempSync(join(tmpdir(), "shell-usage-session-git-"));
	t.after(() => {
		rmSync(home, { recursive: true, force: true });
		rmSync(commonDir, { recursive: true, force: true });
	});
	mkdirSync(join(commonDir, "gentle-ai"), { recursive: true });
	// Every shared layer points at openai-codex (the pin wins over the global
	// active profile), while the session binds nan explicitly: the Usage panel
	// must refresh the binding's provider, not the layers underneath it.
	writeProfilesStore(home, {
		team: { reviewer: { model: "openai-codex/gpt-5.5" } },
		solo: { reviewer: { model: "openai-codex/gpt-5.5" } },
		bound: { reviewer: { model: "nan/glm5.3" } },
	}, "team");
	writeFileSync(join(commonDir, "gentle-ai", "profile-pin.json"), JSON.stringify({ kind: "gentle-pi.agent_model_profile_pin", version: 1, profile: "solo" }));
	resetSessionProfileBindingsForTesting();
	bindSessionProfile("shell-session", "bound", { reviewer: { model: "nan/glm5.3" } });
	try {
		const { pi, commands } = fakePi();
		gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home, GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, { fetch: fakeFetch(NAN_QUOTA_PAYLOAD).fetchFn, now: () => 1_788_600_000_000, resolveWorktree: () => ({ root: "/repo", commonDir }) });
		const { ctx, ui } = fakeContext({ token: JWT });
		const opened = commands.get("gentle:usage")!.handler("", ctx);
		await settle();
		const lines = openPanelLines(ui).join("\n");
		assert.ok(lines.split("\n").some((line) => /^│ nan ·/.test(line)), "the Usage panel refreshes the session binding's nan provider");
		assert.ok(!lines.split("\n").some((line) => /^│ openai-codex ·/.test(line)), "the pinned codex route stays out of the bound session's Usage scope");
		ui.closeOverlay?.();
		await opened;
	} finally {
		resetSessionProfileBindingsForTesting();
	}
});

// S9: the config home each of these reads resolves, per case. The OS home is
// a temporary folder in every case, so no case can reach the real one.
// "unset" and "empty" both name ~/.pi/gentle-ai: an empty GENTLE_PI_CONFIG_HOME
// counts as unset (#2201; it used to name the current folder). "bundled" stands
// in for this package running from a bundled install (testing overlay) whose
// prefix the launcher passed; the user's own GENTLE_PI_CONFIG_HOME is then not
// this install's.
type ConfigHomeCase = "unset" | "empty" | "bundled";
function configHomeCase(t: { after: (fn: () => void) => void }, kind: ConfigHomeCase): { env: NodeJS.ProcessEnv; dir: string; userConfig: string } {
	const base = realpathSync(mkdtempSync(join(tmpdir(), `config-home-${kind}-`)));
	const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, GENTLE_PI_CONFIG_HOME: process.env.GENTLE_PI_CONFIG_HOME, GENTLE_SHELL_PREFIX: process.env.GENTLE_SHELL_PREFIX, GENTLE_SHELL_CONFIG_HOME: process.env.GENTLE_SHELL_CONFIG_HOME };
	const cwd = process.cwd();
	process.env.HOME = join(base, "home");
	process.env.USERPROFILE = join(base, "home");
	delete process.env.GENTLE_PI_CONFIG_HOME;
	delete process.env.GENTLE_SHELL_PREFIX;
	delete process.env.GENTLE_SHELL_CONFIG_HOME;
	t.after(() => {
		process.chdir(cwd);
		setBundledInstallForTesting(undefined);
		for (const [name, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		rmSync(base, { recursive: true, force: true });
	});
	const userConfig = join(base, "user-config");
	if (kind === "unset") return { env: {}, dir: join(base, "home", ".pi", "gentle-ai"), userConfig };
	if (kind === "empty") {
		mkdirSync(join(base, "cwd"));
		process.chdir(join(base, "cwd"));
		return { env: { GENTLE_PI_CONFIG_HOME: "" }, dir: join(base, "home", ".pi", "gentle-ai"), userConfig };
	}
	const prefix = join(base, "prefix");
	mkdirSync(prefix);
	setBundledInstallForTesting({ root: prefix });
	return { env: { GENTLE_SHELL_PREFIX: prefix, GENTLE_PI_CONFIG_HOME: userConfig }, dir: join(prefix, "config", "gentle-ai"), userConfig };
}

function profileStore(dir: string, active: string, names: string[]) {
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "profiles.json"), JSON.stringify({ kind: "gentle-pi.agent_model_profiles", version: 1, active, profiles: Object.fromEntries(names.map((name) => [name, {}])) }));
}

for (const kind of ["unset", "empty", "bundled"] as const) {
	test(`the profile reader reads the global store from the ${kind} config home`, (t) => {
		const { env, dir, userConfig } = configHomeCase(t, kind);
		// The user's own store names another profile: only the bundled case must ignore it.
		profileStore(userConfig, "team", ["team"]);
		profileStore(dir, "other", ["team", "other"]);
		assert.equal(createActiveProfileReader(env)(), "other");
	});

	test(`the bound profile reader resolves pins against the ${kind} config home`, (t) => {
		const { env, dir, userConfig } = configHomeCase(t, kind);
		profileStore(userConfig, "team", ["team"]);
		profileStore(dir, "team", ["team", "other"]);
		const repo = join(dir, "..", `repo-${kind}`);
		mkdirSync(join(repo, ".pi", "gentle-ai"), { recursive: true });
		writeFileSync(join(repo, ".pi", "gentle-ai", "profile.json"), JSON.stringify({ kind: "gentle-pi.agent_model_profile_pin", version: 1, profile: "other" }));
		const read = createActiveProfileReader(env);
		read.bind(repo, () => ({ root: repo, commonDir: join(repo, ".git-common") }));
		read.refresh();
		assert.equal(read(), "other (repo)", "the pinned profile exists only in that config home's store");
	});
}

// gentle-shell#2464: a pasted image is an atomic chip in the draft and a real
// image attachment on submit, never a temp-file path the model must `read`.
const CHIP_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00, 0x01]);
const chipKeybindings = { matches: (data: string, action: string) => action === "app.clipboard.pasteImage" && data === "\x1bv" };

async function pastedChipPrompt(model?: ExtensionContext["model"]) {
	const { pi, handlers } = fakePi();
	gentleShell(pi, {}, { readClipboardImage: async () => ({ bytes: CHIP_PNG, mimeType: "image/png" }) });
	const { ctx, ui } = fakeContext();
	if (model) (ctx as { model: unknown }).model = model;
	const editor = installedPrompt(ctx, ui, handlers, chipKeybindings);
	editor.onPasteImage = () => assert.fail("Pi's path-inserting paste must not run when the clipboard holds an image");
	editor.setText("what is this?");
	editor.handleInput("\x1bv");
	await settle();
	const input = (text: string, source = "interactive") => handlers.get("input")?.[0]?.({ type: "input", text, source }, ctx);
	// Pi's real order: the editor empties its draft, then onSubmit hands the
	// text to session.prompt(), which runs the input handlers.
	const submit = () => {
		let sent = "";
		editor.onSubmit = (text) => { sent = text; };
		editor.handleInput("\r");
		return input(sent);
	};
	return { editor, ui, input, submit };
}

test("pasted image chips are submitted as real image attachments (gentle-shell#2464)", async () => {
	const { editor, ui, input, submit } = await pastedChipPrompt();
	assert.equal(editor.getText(), "what is this? [Image#1]");
	const strip = (ui.widgets.get("gentle-shell-image-attachments") as (tui: unknown, theme: unknown) => { render(width: number): string[] })(fakeTui, plainTheme);
	assert.equal(stripAnsi(strip.render(80)[0] ?? ""), "[Image#1] png · 2×1 · 24 B");
	assert.deepEqual(submit(), {
		action: "transform",
		text: "what is this? [Image#1]",
		images: [{ type: "image", data: Buffer.from(CHIP_PNG).toString("base64"), mimeType: "image/png" }],
	});
	// Sent images are released: recalling the same text later is ordinary text.
	assert.equal(editor.getText(), "");
	assert.deepEqual(strip.render(80), []);
	assert.deepEqual(input("what is this? [Image#1]"), { action: "continue" });
});

test("a pasted image chip deleted before submit is never sent (gentle-shell#2464)", async () => {
	const { editor, submit } = await pastedChipPrompt();
	editor.handleInput("\x7f");
	assert.equal(editor.getText(), "what is this? ");
	assert.deepEqual(submit(), { action: "continue" });
});

test("pasted image chips leave non-interactive input and deleted chips untouched (gentle-shell#2464)", async () => {
	const { input } = await pastedChipPrompt();
	assert.deepEqual(input("[Image#1] from an extension", "extension"), { action: "continue" });
	assert.deepEqual(input("the chip was deleted"), { action: "continue" });
});

test("pasted image chips warn instead of sending images a text-only model rejects (gentle-shell#2464)", async () => {
	const { ui, input } = await pastedChipPrompt({ id: "text-only", provider: "acme", input: ["text"] } as unknown as ExtensionContext["model"]);
	assert.deepEqual(input("what is this? [Image#1]"), {
		action: "transform",
		text: "what is this? [Image#1 omitted: the current model does not accept images]",
		images: [],
	});
	assert.ok(ui.notices.some((notice) => /1 pasted image was not sent: the current model does not accept images/.test(notice)));
});

async function mobilePlacementFixture(t: TestContext, headerPlacement: "top" | "split" | "below-input", statusPlacement: "auto" | "bottom" | "hidden", columns: number, density: "comfortable" | "compact" | "minimal" = "compact") {
	const home = scopedDoubleEscCancelConfigHome(t);
	writeVisualSettings({ ...DEFAULT_VISUAL_SETTINGS, headerPlacement, statusPlacement, density }, { gentlePiConfigHome: home });
	const { pi, handlers, commands } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home, GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, { activeProfile: () => undefined });
	const { ctx, ui, overlayReady } = fakeContext();
	(ctx.model as unknown as { provider: string }).provider = "test";
	await fire(handlers, "session_start", ctx);
	const node = Symbol.for("@earendil-works/pi-tui/layout-node");
	const root = { render: () => ["conversation"], invalidate() {}, [node]: () => ({ type: "vstack", entries: [] }) };
	const tui = { mode: "fullscreen", terminal: { rows: 32, columns }, layoutRoot: root, requestRender() {} };
	const statuses = new Map([["gentle:mode", "Permissions: SUPER-YOLO"], ["gentle:yolo", SUPER_YOLO_STATUS_TEXT]]);
	const footer = (ui.footerFactory as (tui: unknown, theme: ShellBarTheme, data: unknown) => { render(width: number): string[]; dispose(): void })(tui, plainTheme, {
		getGitBranch: () => "main", getExtensionStatuses: () => statuses, getAvailableProviderCount: () => 1, onBranchChange: () => () => {},
	});
	const editor = (ui.editorFactory as (tui: unknown, theme: unknown, keybindings: unknown) => GentlePromptEditor)(tui, editorTheme, fakeKeybindings);
	t.after(async () => { editor.dispose(); footer.dispose(); await fire(handlers, "session_shutdown", ctx); });
	root[node]();
	const state = sidebarState(tui as unknown as TUI);
	const widget = (ui.widgets.get("gentle-shell-below-input-header") as () => SidebarRail)();
	const banner = (yoloBannerContent("tui", SUPER_YOLO_STATUS_TEXT) as (tui: TUI) => { render(width: number): readonly string[] })(tui as unknown as TUI);
	const layoutRows = () => {
		const layout = root[node]() as unknown as { entries?: Array<{ component: { render(width: number): string[] } }> };
		return (layout.entries ?? []).map(({ component }) => component.render(columns).map(stripAnsi).join("\n"));
	};
	return { tui, ui, ctx, commands, overlayReady, footer, editor, state, widget, banner, layoutRows };
}

async function checkMobilePanel(f: Awaited<ReturnType<typeof mobilePlacementFixture>>, width: number) {
	const rows = f.editor.render(width).map(stripAnsi);
	assert.match(rows[0]!, /^─ ✿ waiting for input/, "mobile uses the titled-rule editor");
	assert.match(rows[1]!, /^› /, "the input keeps its modern prompt");
	const x = rows[0]!.indexOf("[ Panel ]");
	assert.ok(x >= 0, "the Panel control is visible without live work");
	const click = () => f.editor.handleMouse({ type: "click", button: "left", x, y: 0, screenX: x, screenY: 0, width, height: rows.length, shift: false, alt: false, ctrl: false });
	const before = f.ui.customOptions!.length;
	assert.equal(click()?.handled, true);
	assert.match(stripAnsi(f.ui.overlayView!.render(width)[0]!), /^ ✿ Panel/, "the control opens the existing sheet");
	f.ui.overlayView!.handleInput("\x1b");
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(click()?.handled, true);
	assert.equal(f.ui.customOptions!.length, before + 2, "after closing, Panel opens a fresh sheet");
	f.ui.overlayView!.handleInput("\x1b");
	await new Promise((resolve) => setImmediate(resolve));
}

function checkMobileBar(f: Awaited<ReturnType<typeof mobilePlacementFixture>>, rows: readonly string[], width: number) {
	const text = rows.map(stripAnsi).join("\n");
	assert.match(text, /main/);
	assert.match(text, /💥 SUPER-YOLO/);
	assert.match(text, /ctx/);
	assert.match(text, /\$0\.000 sub/);
	assert.deepEqual(f.banner.render(width), [], "the bar, not a duplicate YOLO banner, owns the permission indicator");
	assert.ok(rows.every((row) => visibleWidth(row) <= width));
	return text;
}

function checkMobileUsageClick(f: Awaited<ReturnType<typeof mobilePlacementFixture>>, part: SidebarRail, width: number) {
	const rows = part.render(width).map(stripAnsi);
	const y = rows.findIndex((row) => row.includes("usage"));
	assert.ok(y >= 0, "usage remains visible at this width");
	const x = visibleWidth(rows[y]!.slice(0, rows[y]!.indexOf("usage")));
	const click = (cx: number, cy: number): TuiMouseEvent => ({ type: "click", button: "left", x: cx, y: cy, screenX: cx, screenY: cy, width, height: rows.length, shift: false, alt: false, ctrl: false });
	assert.equal(part.handleMouse?.(click(width - 1, y)), undefined, "the trailing edge is not a usage target");
	assert.equal(part.handleMouse?.(click(x, y + 1)), undefined, "another row is not a usage target");
	const before = f.ui.customOptions!.length;
	assert.equal(part.handleMouse?.(click(x, y))?.handled, true, "the rendered usage segment opens Usage");
	assert.equal(f.ui.customOptions!.length, before + 1);
	f.ui.closeOverlay?.();
}

test("mobile top is one upper status bar while split retains title and lower status", async (t) => {
	for (const width of [80, 120]) for (const status of ["auto", "bottom", "hidden"] as const) {
		const density = status === "auto" ? "comfortable" : status === "hidden" ? "minimal" : "compact";
		const top = await mobilePlacementFixture(t, "top", status, width, density);
		const topRows = top.state.parts.get("header")!.render(width);
		const topText = checkMobileBar(top, topRows, width);
		assert.equal(topRows.length, density === "comfortable" ? 3 : 1, "density controls only the bar's margins");
		assert.match(topText, /gpt-5\.5 · medium/, "the single bar owns the model when it fits");
		if (width === 120) assert.match(topText, /✿ repo/, "the single bar keeps project identity when it fits");
		assert.deepEqual(top.state.parts.get("statusbar")!.render(width), [], "top has no lower status bar");
		assert.match(top.layoutRows()[0]!, /SUPER-YOLO/, "the mounted top bar is above the conversation");
		assert.equal(top.layoutRows().length, 2, "the mounted layout has no lower bar");
		assert.deepEqual(top.widget.render(width), []);
		assert.deepEqual(top.footer.render(width), []);
		if (width === 120) checkMobileUsageClick(top, top.state.parts.get("header")!, width);
		await checkMobilePanel(top, width);
		const split = await mobilePlacementFixture(t, "split", status, width, density);
		const title = split.state.parts.get("header")!.render(width).map(stripAnsi).join("\n");
		assert.match(title, /✿ repo/);
		assert.match(title, /gpt-5\.5 · medium/);
		const lower = checkMobileBar(split, split.state.parts.get("statusbar")!.render(width), width);
		assert.doesNotMatch(lower, /gpt-5\.5|✿ repo/, "split never repeats title identity or model");
		assert.match(split.layoutRows()[0]!, /✿ repo/);
		assert.match(split.layoutRows().at(-1)!, /SUPER-YOLO/, "split mounts status below the conversation");
		assert.deepEqual(split.widget.render(width), []);
		assert.deepEqual(split.footer.render(width), []);
		await checkMobilePanel(split, width);
	}
});

test("mobile below-input keeps the modern Panel editor and one lower status bar", async (t) => {
	for (const width of [80, 120]) for (const status of ["auto", "bottom", "hidden"] as const) {
		const density = status === "auto" ? "comfortable" : status === "hidden" ? "minimal" : "compact";
		const f = await mobilePlacementFixture(t, "below-input", status, width, density);
		await checkMobilePanel(f, width);
		const lower = [...f.state.parts.get("statusbar")!.render(width), ...f.widget.render(width), ...f.footer.render(width)];
		const text = checkMobileBar(f, lower, width);
		assert.equal(lower.length, density === "comfortable" ? 3 : 1, "density controls only the bar's margins");
		assert.equal((text.match(/SUPER-YOLO/g) ?? []).length, 1, "exactly one lower bar paints the permission mode");
		assert.match(text, /gpt-5\.5 · medium/);
		if (width === 120) {
			assert.match(text, /✿ repo/);
			checkMobileUsageClick(f, f.state.parts.get("statusbar")!, width);
		}
		assert.match(f.layoutRows().at(-1)!, /SUPER-YOLO/, "below-input mounts its bar below the editor dock");
		assert.equal(f.layoutRows().length, 2, "below-input does not mount a top header");
	}
});

test("mobile placement changes move one bar live without losing Panel or duplicating permission", async (t) => {
	const f = await mobilePlacementFixture(t, "top", "auto", 120);
	const pending = f.commands.get("gentle:customize")!.handler("", f.ctx);
	await f.overlayReady;
	try {
		for (const placement of ["split", "below-input", "top"] as const) {
			await customizeAction(f.ui, `Header placement: ${placement}`);
			const mounted = f.layoutRows();
			assert.equal(mounted.length, placement === "split" ? 3 : 2);
			assert.match(placement === "top" ? mounted[0]! : mounted.at(-1)!, /SUPER-YOLO/);
			assert.equal((mounted.join("\n").match(/SUPER-YOLO/g) ?? []).length, 1);
			assert.deepEqual(f.widget.render(120), []);
			assert.deepEqual(f.footer.render(120), []);
			assert.deepEqual(f.banner.render(120), []);
			assert.match(stripAnsi(f.editor.render(120)[0]!), /\[ Panel \]/);
		}
	} finally {
		f.ui.overlayView!.handleInput("\x1b");
		await pending;
	}
});

test("mobile below-input retains Changes when the chrome bar owns the footer", async (t) => {
	const previous = cardStyle();
	t.after(() => setCardStyle(previous));
	const home = scopedDoubleEscCancelConfigHome(t);
	writeCardStyle(CARD_STYLE.FLOAT, { gentlePiConfigHome: home });
	writeVisualSettings({ ...DEFAULT_VISUAL_SETTINGS, headerPlacement: "below-input", surface: "tinted" }, { gentlePiConfigHome: home });
	const { pi, handlers } = fakePi([{ numstat: "2\t0\tlib/live.ts\n", porcelain: " M lib/live.ts\0" }]);
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home, GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, { activeProfile: () => undefined });
	const { ctx, ui } = fakeContext();
	(ctx.model as unknown as { provider: string }).provider = "test";
	await fire(handlers, "session_start", ctx);
	const node = Symbol.for("@earendil-works/pi-tui/layout-node");
	const root = { render: () => [], invalidate() {}, [node]: () => ({ type: "vstack", entries: [] }) };
	const tui = { mode: "fullscreen", terminal: { rows: 32, columns: 120 }, layoutRoot: root, requestRender() {} };
	const theme = { ...plainTheme, bg: (_role: string, text: string) => `\x1b[48;5;22m${text}\x1b[49m`, getBgAnsi: () => "\x1b[48;5;22m" };
	const footer = (ui.footerFactory as (tui: unknown, theme: ShellBarTheme, data: unknown) => SidebarRail & { dispose(): void })(tui, theme, {
		getGitBranch: () => "main", getExtensionStatuses: () => new Map(), getAvailableProviderCount: () => 1, onBranchChange: () => () => {},
	});
	t.after(async () => { footer.dispose(); await fire(handlers, "session_shutdown", ctx); });
	root[node]();
	await fire(handlers, "agent_end", ctx);
	await changesSettled();
	const changes = (ui.widgets.get("gentle-shell-changes") as (tui: unknown, theme: ShellBarTheme) => SidebarRail)(tui, theme);
	const widget = (ui.widgets.get("gentle-shell-below-input-header") as () => SidebarRail)();
	const status = sidebarState(tui as unknown as TUI).parts.get("statusbar")!;
	const visible = [...changes.render(120), ...footer.render(120), ...widget.render(120), ...status.render(120)].map(stripAnsi).join("\n");
	assert.match(visible, /1 file · \+2 −0/, "the uncommitted Changes remain visible");
	assert.equal((visible.match(/1 file/g) ?? []).length, 1, "Changes have only one owner");
	assert.match(visible, /ctx.*\$0\.000 sub/, "the lower chrome still carries the counters");
});

test("the installed editor draws the panel frame in the wide and mobile IDE chrome and the frame in regular mode", () => {
	const previous = cardStyle();
	const { pi, handlers } = fakePi();
	gentleShell(pi, {});
	const { ctx, ui } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers);
	const state = sidebarState(fakeTui as unknown as TUI);
	const owned = { active: state.active, ownsHost: state.ownsHost };
	const host = fakeTui as { mode?: string };
	try {
		setCardStyle(CARD_STYLE.NEON);
		host.mode = "fullscreen";
		state.active = true;
		state.ownsHost = () => true;
		const rows = editor.render(80).map(stripAnsi);
		assert.match(rows[0]!, /^─ ✿ waiting for input ─+─$/, "a titled rule replaces the frame");
		assert.match(rows[1]!, /^› /, "the input sits behind the prompt");
		assert.doesNotMatch(rows.join("\n"), /[╭╮╰╯│]/u);
		for (const row of rows) assert.equal(visibleWidth(row), 80);
		// An agent question sits right above the rule, inside the editor, so no widget can land between.
		const agents = sidebarPart(fakeTui as unknown as TUI, "agents", { render: (_width: number) => [], invalidate() {}, dispose() {} }, { render: () => [], alert: () => [" ? explore asked: Which file?"], invalidate() {} });
		const asked = editor.render(80).map(stripAnsi);
		assert.match(asked[0]!, /explore asked: Which file\?/);
		assert.match(asked[1]!, /^─ ✿ waiting for input/);
		assert.deepEqual(editor.handleMouse?.({ type: "move", button: "none", x: 2, y: 0, screenX: 2, screenY: 0, width: 80, height: asked.length, shift: false, alt: false, ctrl: false }), { handled: true, render: true }, "the shell owns the alert row's pointer events; they never reach Pi's editor");
		agents.dispose();
		state.active = false;
		state.layoutAttached = () => true;
		assert.match(stripAnsi(editor.render(80)[0]!), /^─ ✿ waiting for input/, "a narrow fullscreen terminal (mobile) keeps the panel editor");
		state.layoutAttached = undefined;
		assert.match(stripAnsi(editor.render(80)[0]!), /^╭/, "without the fullscreen layout installed the framed editor stays");
		delete host.mode;
		assert.match(stripAnsi(editor.render(80)[0]!), /^╭/, "regular mode keeps the framed editor");
	} finally {
		delete host.mode;
		state.active = owned.active;
		state.ownsHost = owned.ownsHost;
		setCardStyle(previous);
		editor.dispose();
	}
});

test("mobile folds live work into one row above the editor that opens /gentle:panel as a sheet", async () => {
	const { pi, handlers, commands } = fakePi();
	gentleShell(pi, {});
	const { ctx, ui } = fakeContext();
	await fire(handlers, "session_start", ctx);
	const tui = { mode: "fullscreen", terminal: { rows: 34, columns: 56 }, requestRender() {} };
	const factory = ui.footerFactory as (tui: unknown, theme: ShellBarTheme, data: unknown) => { dispose(): void };
	const footer = factory(tui, plainTheme, { getGitBranch: () => "main", getExtensionStatuses: () => new Map(), getAvailableProviderCount: () => 1, onBranchChange: () => () => {} });
	const state = sidebarState(tui as unknown as TUI);
	state.layoutAttached = () => true; // installSidebar sets this on a real fullscreen root
	const todoCard = sidebarPart(tui as unknown as TUI, "todo", { render: (_width: number) => ["TODO CARD"], invalidate() {}, dispose() {} }, {
		render: (width: number) => ["▾ TODOS".padEnd(width), "  ◐ Run the suite".padEnd(width)],
		summary: () => ({ left: "◐ Run the suite", right: "1/3", rightLabel: "todos" }),
		invalidate() {},
	});
	try {
		assert.equal(state.compactWork?.(), true, "a narrow fullscreen terminal folds live work");
		assert.deepEqual(todoCard.render(56), [], "the Todos card steps aside for the work row");
		// The work row is part of the panel editor, right above its rule.
		assert.equal(ui.widgets.has("gentle-shell-work-row"), false, "no separate widget can land between the row and the editor");
		const editor = (ui.editorFactory as (tui: unknown, theme: unknown, keybindings: unknown) => GentlePromptEditor)(tui, editorTheme, fakeKeybindings);
		const editorRows = editor.render(56).map(stripAnsi);
		assert.match(editorRows[0]!, /^ ▸ ◐ Run the suite +1\/3 $/);
		assert.match(editorRows[1]!, /^─ ✿ waiting for input/, "the editor rule follows the work row directly");
		assert.equal(editor.handleMouse?.({ type: "click", button: "left", x: 3, y: 0, screenX: 3, screenY: 0, width: 56, height: editorRows.length, shift: false, alt: false, ctrl: false })?.handled, true, "a tap on the work row is handled");
		await new Promise((resolve) => setImmediate(resolve));
		assert.match(openPanelLines(ui)[0]!, /^ ✿ Panel/, "the tap opens the panel sheet");
		(ui.overlayView as unknown as { handleInput(data: string): void }).handleInput("\x1b");
		editor.dispose();
		const header = state.parts.get("header")!;
		assert.match(stripAnsi(header.render(56).join("\n")), /main.*ctx/, "the mobile top bar carries the branch and counters");
		assert.deepEqual(state.parts.get("statusbar")!.render(56), [], "top has no separate lower bar");
		void commands.get("gentle:panel")!.handler("", ctx);
		await new Promise((resolve) => setImmediate(resolve));
		const sheet = openPanelLines(ui);
		assert.match(sheet[0]!, /^ ✿ Panel +esc back $/);
		assert.ok(sheet.some((line) => /▾ TODOS/.test(line)) && sheet.some((line) => /Run the suite/.test(line)), "the sheet shows the rail sections");
		(ui.overlayView as unknown as { handleInput(data: string): void }).handleInput("\x1b");
		tui.terminal.columns = 160;
		assert.equal(state.compactWork?.(), false, "a wide terminal keeps the rail and the cards' rules");
	} finally {
		todoCard.dispose();
		footer.dispose();
	}
});

test("a tap on a mobile work row led by an agent opens /gentle:agents instead of the panel sheet", async () => {
	const { pi, handlers } = fakePi();
	gentleShell(pi, {});
	const { ctx, ui } = fakeContext();
	await fire(handlers, "session_start", ctx);
	const tui = { mode: "fullscreen", terminal: { rows: 34, columns: 56 }, requestRender() {} };
	const factory = ui.footerFactory as (tui: unknown, theme: ShellBarTheme, data: unknown) => { dispose(): void };
	const footer = factory(tui, plainTheme, { getGitBranch: () => "main", getExtensionStatuses: () => new Map(), getAvailableProviderCount: () => 1, onBranchChange: () => () => {} });
	const state = sidebarState(tui as unknown as TUI);
	state.layoutAttached = () => true;
	let opened = 0;
	const agentsCard = sidebarPart(tui as unknown as TUI, "agents", { render: (_width: number) => ["AGENTS CARD"], invalidate() {}, dispose() {} }, {
		render: (width: number) => ["▾ AGENTS".padEnd(width), "  ◐ map lib modules".padEnd(width)],
		summary: () => ({ left: "◐ map lib modules", right: "1", rightLabel: "running", priority: 1 }),
		open: () => { opened += 1; },
		invalidate() {},
	});
	try {
		assert.equal(state.compactWork?.(), true, "a narrow fullscreen terminal folds live work");
		const editor = (ui.editorFactory as (tui: unknown, theme: unknown, keybindings: unknown) => GentlePromptEditor)(tui, editorTheme, fakeKeybindings);
		const editorRows = editor.render(56).map(stripAnsi);
		assert.match(editorRows[0]!, /^ ▸ ◐ map lib modules +1 $/);
		assert.equal(editor.handleMouse?.({ type: "click", button: "left", x: 3, y: 0, screenX: 3, screenY: 0, width: 56, height: editorRows.length, shift: false, alt: false, ctrl: false })?.handled, true, "a tap on the work row is handled");
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(opened, 1, "the tap opens the agents view");
		assert.equal(ui.overlayView, undefined, "the tap never opens the panel sheet");
		editor.dispose();
	} finally {
		agentsCard.dispose();
		footer.dispose();
	}
});

test("customize presets set the visibility, mark the current one, and keep the placements and the density", async (t) => {
	const home = scopedDoubleEscCancelConfigHome(t);
	const { pi, commands } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home });
	const { ctx, ui, overlayReady } = fakeContext();
	const pending = commands.get("gentle:customize")!.handler("", ctx);
	await overlayReady;
	await customizeAction(ui, "Header placement: below-input");
	assert.match(ui.overlayView!.render(90).join("\n"), /Preset\s+○ Light\s+● Neutral\s+○ Power user/, "the default density and visibility are the Neutral preset");
	await customizeAction(ui, "Preset: Light");
	const light = resolveVisualSettings({ gentlePiConfigHome: home }).settings;
	assert.equal(light.density, "comfortable", "a preset never changes the density");
	assert.equal(light.visibility.todo, false);
	assert.equal(light.visibility.changes, false);
	assert.equal(light.headerPlacement, "below-input", "the preset keeps the chosen header placement");
	assert.equal(light.statusPlacement, "bottom", "Light is the minimal edition without the rail");
	assert.match(ui.overlayView!.render(90).join("\n"), /Preset\s+● Light/);
	await customizeAction(ui, "Preset: Power user");
	assert.equal(resolveVisualSettings({ gentlePiConfigHome: home }).settings.density, "comfortable", "Power user keeps the density");
	assert.equal(resolveVisualSettings({ gentlePiConfigHome: home }).settings.visibility.stats, true, "and adds Stats");
	assert.match(ui.overlayView!.render(90).join("\n"), /Preset\s+○ Light\s+○ Neutral\s+● Power user/);
	await customizeAction(ui, "Section stats: hidden");
	assert.ok(findCustomizeRow(ui, "Preset: Neutral"));
	assert.match(ui.overlayView!.render(90).join("\n"), /Preset\s+○ Light\s+● Neutral/, "Power user without Stats is Neutral again");
	await customizeAction(ui, "Density: minimal");
	assert.match(ui.overlayView!.render(90).join("\n"), /Preset\s+○ Light\s+● Neutral/, "changing the density keeps the preset selected");
	await customizeAction(ui, "Preset: Power user");
	assert.equal(resolveVisualSettings({ gentlePiConfigHome: home }).settings.density, "minimal", "switching presets keeps the chosen density");
	await customizeAction(ui, "Section todo: hidden");
	assert.equal(visualPresetOf(resolveVisualSettings({ gentlePiConfigHome: home }).settings), undefined, "a hand-tuned visibility mix matches no preset");
	ui.overlayView!.handleInput("\x1b");
	await pending;
});

test("customize presets survive session switches and a fresh extension with the same config home", async (t) => {
	const shared = { ...DEFAULT_VISUAL_SETTINGS, headerPlacement: "below-input" as const };
	const cases = [
		{ name: "Light", actions: ["Preset: Light"], settings: { ...shared, statusPlacement: "bottom" as const, visibility: { ...shared.visibility, changes: false, todo: false } }, marker: /Preset\s+● Light\s+○ Neutral\s+○ Power user/ },
		{ name: "Neutral after Light", actions: ["Preset: Light", "Preset: Neutral"], settings: { ...shared, visibility: { ...shared.visibility } }, marker: /Preset\s+○ Light\s+● Neutral\s+○ Power user/ },
		{ name: "Power user", actions: ["Preset: Power user"], settings: { ...shared, visibility: { ...shared.visibility, stats: true } }, marker: /Preset\s+○ Light\s+○ Neutral\s+● Power user/ },
		{ name: "Power user by arrow with launcher config home", actions: ["Preset: Power user"], settings: { ...shared, visibility: { ...shared.visibility, stats: true } }, marker: /Preset\s+○ Light\s+○ Neutral\s+● Power user/, launcher: true, move: true },
		{ name: "manual override", actions: ["Preset: Power user", "Section todo: hidden"], settings: { ...shared, visibility: { ...shared.visibility, todo: false, stats: true } }, marker: /Preset\s+○ Light\s+○ Neutral\s+○ Power user/ },
	];
	for (const scenario of cases) await t.test(scenario.name, async (t) => {
		const home = scopedDoubleEscCancelConfigHome(t);
		// The helper treats an explicit empty override as isolated, while the
		// production resolver treats it as unset and uses the launcher marker.
		const launcher = "launcher" in scenario && scenario.launcher;
		const env = { GENTLE_PI_CONFIG_HOME: launcher ? "" : home, ...(launcher ? { GENTLE_SHELL_CONFIG_HOME: home } : {}), GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" };
		const session = (id: string) => {
			const result = fakeContext({ entries: [assistantEntry({ input: 1000, output: 200, cost: 0.5 })] });
			result.ctx.sessionManager.getSessionId = () => id;
			return result;
		};
		const checkSaved = () => {
			const resolved = resolveVisualSettings({ gentlePiConfigHome: home });
			assert.equal(resolved.source, "global_file");
			assert.equal(resolved.malformed, false);
			assert.equal(resolved.readError, false);
			assert.deepEqual(resolved.settings, scenario.settings);
			// The default surface is not stored.
			const { surface: _surface, ...stored } = scenario.settings;
			assert.deepEqual(JSON.parse(readFileSync(join(home, "visual-customization.json"), "utf8")), { schema: VISUAL_SCHEMA, ...stored });
		};
		const checkRestored = async (shell: ReturnType<typeof fakePi>, current: ReturnType<typeof fakeContext>) => {
			const { ctx, ui, overlayReady } = current;
			const tui = { mode: "fullscreen", terminal: { rows: 40, columns: 180 }, requestRender() {} };
			const footer = (ui.footerFactory as (tui: unknown, theme: ShellBarTheme, data: unknown) => { dispose(): void })(tui, plainTheme, {
				getGitBranch: () => "main", getExtensionStatuses: () => new Map(), getAvailableProviderCount: () => 1, onBranchChange: () => () => {},
			});
			try {
				const state = sidebarState(tui as unknown as TUI);
				assert.equal(state.visibility?.todo, scenario.settings.visibility.todo, "the restored shell applies Todo visibility");
				const rail = state.parts.get("footer")!.render(46).map(stripAnsi).join("\n");
				assert.equal(/▾ STATS/.test(rail), scenario.settings.visibility.stats, "the restored shell applies Stats visibility");
				const header = ui.widgets.get("gentle-shell-below-input-header") as (tui: unknown, theme: ShellBarTheme) => { render(width: number): string[] };
				assert.match(stripAnsi(header(tui, plainTheme).render(180).join("\n")), /ctx.*45%/, "the restored shell keeps the below-input header");
				const pending = shell.commands.get("gentle:customize")!.handler("", ctx);
				await overlayReady;
				try {
					assert.ok(findCustomizeRow(ui, "Status placement: auto"));
					assert.match(ui.overlayView!.render(90).join("\n"), scenario.marker);
					checkSaved();
				} finally {
					ui.overlayView!.handleInput("\x1b");
					await pending;
				}
			} finally { footer.dispose(); }
		};
		const original = fakePi();
		gentleShell(original.pi, env);
		let active = session("selection");
		try {
			await fire(original.handlers, "session_start", active.ctx);
			const pending = original.commands.get("gentle:customize")!.handler("", active.ctx);
			await active.overlayReady;
			try {
				await customizeAction(active.ui, "Header placement: below-input");
				if ("move" in scenario && scenario.move) {
					assert.ok(findCustomizeRow(active.ui, "Preset: Neutral"));
					const notices = active.ui.notices.length;
					active.ui.overlayView!.handleInput("\x1b[C");
					for (let attempt = 0; attempt < 100 && active.ui.notices.length === notices; attempt++) await new Promise<void>((resolve) => setTimeout(resolve, 5));
					assert.ok(active.ui.notices.length > notices, "moving to Power user finished applying");
				} else {
					for (const action of scenario.actions) await customizeAction(active.ui, action);
				}
			} finally {
				active.ui.overlayView!.handleInput("\x1b");
				await pending;
			}
			checkSaved();
			active = session("switched");
			await fire(original.handlers, "session_start", active.ctx);
			await checkRestored(original, active);
		} finally { await fire(original.handlers, "session_shutdown", active.ctx); }
		const fresh = fakePi();
		gentleShell(fresh.pi, env);
		const restarted = session("restarted");
		try {
			await fire(fresh.handlers, "session_start", restarted.ctx);
			await checkRestored(fresh, restarted);
		} finally { await fire(fresh.handlers, "session_shutdown", restarted.ctx); }
	});
});

// Verification blockers (odd/tasks/shell-ide-rework.md L22).
test("without the top-header IDE chrome the rail keeps the permission mode and the session name", async () => {
	const { pi, handlers } = fakePi();
	gentleShell(pi, {});
	const { ctx, ui } = fakeContext();
	await fire(handlers, "session_start", ctx);
	const statuses = new Map([["gentle:mode", "Permissions: AUTO"], ["mcp", "MCP: 3 servers"]]);
	const tui = { mode: "fullscreen", terminal: { rows: 40, columns: 180 }, requestRender() {} };
	const factory = ui.footerFactory as (tui: unknown, theme: ShellBarTheme, data: unknown) => { dispose(): void };
	const footer = factory(tui, plainTheme, { getGitBranch: () => "main", getExtensionStatuses: () => statuses, getAvailableProviderCount: () => 1, onBranchChange: () => () => {} });
	try {
		// No layout owns the host here, so no title row or status bar draws: the rail must say it all.
		const rail = stripAnsi(sidebarState(tui as unknown as TUI).parts.get("footer")!.render(46).join("\n"));
		assert.match(rail, /Permissions: AUTO/, "the permission mode stays visible when no status bar shows it");
		assert.match(rail, /▾ SESSION[\s\S]*Release notes/, "the session name stays visible when no title row shows it");
		assert.match(rail, /MCP: 3 servers/);
	} finally {
		footer.dispose();
	}
});

test("a hidden Todos section stays hidden in the mobile work row and the panel sheet, and the sheet leaves the editor visible", async () => {
	const { pi, handlers, commands } = fakePi();
	gentleShell(pi, {});
	const { ctx, ui } = fakeContext();
	await fire(handlers, "session_start", ctx);
	const tui = { mode: "fullscreen", terminal: { rows: 34, columns: 56 }, requestRender() {} };
	const factory = ui.footerFactory as (tui: unknown, theme: ShellBarTheme, data: unknown) => { dispose(): void };
	const footer = factory(tui, plainTheme, { getGitBranch: () => "main", getExtensionStatuses: () => new Map(), getAvailableProviderCount: () => 1, onBranchChange: () => () => {} });
	const state = sidebarState(tui as unknown as TUI);
	state.layoutAttached = () => true; // installSidebar sets this on a real fullscreen root
	const todo = sidebarPart(tui as unknown as TUI, "todo", { render: (_width: number) => ["TODO CARD"], invalidate() {}, dispose() {} }, {
		render: (width: number) => ["▾ TODOS".padEnd(width), ...Array.from({ length: 40 }, (_, i) => `  ○ task ${i}`.padEnd(width))],
		summary: () => ({ left: "◐ Secret plan task", right: "1/3", rightLabel: "todos" }),
		invalidate() {},
	});
	const editor = (ui.editorFactory as (tui: unknown, theme: unknown, keybindings: unknown) => GentlePromptEditor)(tui, editorTheme, fakeKeybindings);
	try {
		const workRow = { render: (width: number) => editor.render(width).filter((row) => /▸/.test(stripAnsi(row))) };
		assert.match(stripAnsi(workRow.render(56)[0]!), /Secret plan task/);
		void commands.get("gentle:panel")!.handler("", ctx);
		await new Promise((resolve) => setImmediate(resolve));
		const sheet = ui.overlayView!.render(56);
		const options = ui.customOptions!.at(-1) as { overlayOptions?: { anchor?: string } };
		assert.equal(options.overlayOptions?.anchor, "top-center", "the sheet hangs from the top");
		assert.ok(sheet.length <= 34 - 6, `the editor, the work row and the status bar keep their rows: ${sheet.length}`);
		(ui.overlayView as unknown as { handleInput(data: string): void }).handleInput("\x1b");
		state.visibility = { todo: false };
		assert.deepEqual(workRow.render(56), [], "the work row honors the Todos switch");
		void commands.get("gentle:panel")!.handler("", ctx);
		await new Promise((resolve) => setImmediate(resolve));
		assert.doesNotMatch(stripAnsi(ui.overlayView!.render(56).join("\n")), /TODOS|Secret plan/, "the sheet honors the Todos switch");
		(ui.overlayView as unknown as { handleInput(data: string): void }).handleInput("\x1b");
	} finally {
		state.visibility = undefined;
		todo.dispose();
		footer.dispose();
		editor.dispose();
	}
});

test("Status at the bottom keeps Agents and Todos as cards and the chrome bars on a wide terminal, and the minimal edition below the rail breakpoint", async () => {
	const { pi, handlers } = fakePi();
	const home = mkdtempSync(join(tmpdir(), "shell-light-"));
	try {
		writeVisualSettings({ ...DEFAULT_VISUAL_SETTINGS, statusPlacement: "bottom" }, { gentlePiConfigHome: home });
		gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home });
		const { ctx, ui } = fakeContext();
		await fire(handlers, "session_start", ctx);
		const tui = { mode: "fullscreen", terminal: { rows: 40, columns: 180 }, requestRender() {} };
		const factory = ui.footerFactory as (tui: unknown, theme: ShellBarTheme, data: unknown) => { render(width: number): string[]; dispose(): void };
		const footer = factory(tui, plainTheme, { getGitBranch: () => "main", getExtensionStatuses: () => new Map(), getAvailableProviderCount: () => 1, onBranchChange: () => () => {} });
		const state = sidebarState(tui as unknown as TUI);
		state.layoutAttached = () => true; // installSidebar sets this on a real fullscreen root
		const todo = sidebarPart(tui as unknown as TUI, "todo", { render: (_width: number) => ["TODO CARD"], invalidate() {}, dispose() {} }, {
			render: (width: number) => ["▾ TODOS".padEnd(width)],
			summary: () => ({ left: "◐ Run the suite", right: "1/3", rightLabel: "todos" }),
			invalidate() {},
		});
		const editor = (ui.editorFactory as (tui: unknown, theme: unknown, keybindings: unknown) => GentlePromptEditor)(tui, editorTheme, fakeKeybindings);
		try {
			assert.notEqual(state.compactWork?.(), true, "a wide bottom Status does not fold live work behind [ Panel ]");
			assert.deepEqual(todo.render(180), ["TODO CARD"], "the Todos card stays");
			assert.match(stripAnsi(state.parts.get("header")!.render(180)[1]!), /^ ✿ repo  \S+ │ main .*ctx/, "the centered top bar includes project identity and live values");
			assert.deepEqual(state.parts.get("statusbar")!.render(180), [], "no split status bar");
			assert.deepEqual(footer.render(180), [], "no integration reports anything, so there is no bottom Status row");
			assert.doesNotMatch(stripAnsi(editor.render(180)[0]!), /▸ ◐ Run the suite/, "no work row above the editor");
			tui.terminal.columns = 120;
			assert.equal(state.compactWork?.(), true, "below the rail breakpoint the minimal edition folds live work like a phone");
			assert.deepEqual(todo.render(120), [], "the Todos card folds into the work row");
			assert.match(stripAnsi(state.parts.get("header")!.render(120).join("\n")), /✿ repo .*main .*ctx/, "the single top bar carries identity and status");
			assert.deepEqual(state.parts.get("statusbar")!.render(120), [], "top has no separate lower bar");
			assert.match(stripAnsi(editor.render(120)[0]!), /▸ ◐ Run the suite/, "the work row sits right above the editor");
		} finally {
			editor.dispose();
			todo.dispose();
			footer.dispose();
		}
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("an agent question keeps its row above the framed editor while the rail hides the Agents card with the header below the input", async (t) => {
	const home = scopedDoubleEscCancelConfigHome(t);
	writeVisualSettings({ ...DEFAULT_VISUAL_SETTINGS, headerPlacement: "below-input" }, { gentlePiConfigHome: home });
	const { pi, handlers } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home });
	const { ctx, ui } = fakeContext();
	const editor = installedPrompt(ctx, ui, handlers);
	const state = sidebarState(fakeTui as unknown as TUI);
	const owned = { active: state.active, ownsHost: state.ownsHost };
	const host = fakeTui as { mode?: string };
	const agents = sidebarPart(fakeTui as unknown as TUI, "agents", { render: (_width: number) => [], invalidate() {}, dispose() {} }, { render: () => [], alert: () => [" ? explore asked: Which file?"], invalidate() {} });
	try {
		host.mode = "fullscreen";
		state.active = true;
		state.ownsHost = () => true;
		const attached = state.layoutAttached;
		state.layoutAttached = () => true;
		const rows = editor.render(80).map(stripAnsi);
		assert.match(rows[0]!, /explore asked: Which file\?/, "the question sits right above the editor");
		assert.match(rows[1]!, /^─ ✿ waiting for input/, "beside the rail the below-input bar comes with the titled-rule editor");
		state.layoutAttached = attached;
		state.active = false;
		assert.doesNotMatch(editor.render(80).map(stripAnsi).join("\n"), /explore asked/, "without the rail the Agents card lists the question itself");
	} finally {
		agents.dispose();
		delete host.mode;
		state.active = owned.active;
		state.ownsHost = owned.ownsHost;
		editor.dispose();
	}
});

test("rail Status sections fold on a header click and the Changes row opens /gentle:changes", async () => {
	const { pi, handlers } = fakePi();
	gentleShell(pi, { GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" });
	const { ctx, ui } = fakeContext();
	await fire(handlers, "session_start", ctx);
	const tui = { mode: "fullscreen", terminal: { rows: 40, columns: 180 }, requestRender() {} };
	const factory = ui.footerFactory as (tui: unknown, theme: ShellBarTheme, data: unknown) => { dispose(): void };
	const footer = factory(tui, plainTheme, { getGitBranch: () => "main", getExtensionStatuses: () => new Map([["mcp", "MCP: 3 servers"]]), getAvailableProviderCount: () => 1, onBranchChange: () => () => {} });
	try {
		const rail = sidebarState(tui as unknown as TUI).parts.get("footer")!;
		const rows = () => rail.render(46).map((line) => stripAnsi(line).trimEnd());
		const click = (y: number, type: "click" | "move" = "click") => rail.handleMouse?.({ type, button: type === "click" ? "left" : "none", x: 2, y, screenX: 2, screenY: y, width: 46, height: rows().length, shift: false, alt: false, ctrl: false });
		const header = rows().findIndex((line) => /^▾ INTEGRATIONS/.test(line));
		assert.ok(header >= 0);
		const before = rail.digest?.();
		assert.deepEqual(click(header, "move"), { handled: true, render: true }, "the header is hoverable");
		assert.notEqual(rail.digest?.(), before, "hover repaints the cached section");
		assert.equal(click(header)?.handled, true);
		assert.ok(rows().some((line) => /^▸ INTEGRATIONS/.test(line)) && !rows().some((line) => /MCP: 3 servers/.test(line)), "a click folds the section");
		click(rows().findIndex((line) => /^▸ INTEGRATIONS/.test(line)));
		assert.ok(rows().some((line) => /MCP: 3 servers/.test(line)), "a second click unfolds it");
		const changesRow = rows().findIndex((line) => /\/gentle:changes/.test(line));
		const notices = ui.notices.length;
		assert.equal(click(changesRow)?.handled, true, "the Changes row is clickable");
		for (let i = 0; i < 5 && !ui.overlayView && ui.notices.length === notices; i++) await new Promise((resolve) => setTimeout(resolve, 10));
		assert.ok(ui.overlayView || ui.notices.length > notices, "the click runs /gentle:changes (its view, or its note when nothing changed)");
		(ui.overlayView as unknown as { handleInput?(data: string): void } | undefined)?.handleInput?.("\x1b");
	} finally {
		footer.dispose();
	}
});

test("the work row reacts to hover and the panel sheet closes from a click on esc back and scrolls with the wheel", async () => {
	const { pi, handlers, commands } = fakePi();
	gentleShell(pi, {});
	const { ctx, ui } = fakeContext();
	await fire(handlers, "session_start", ctx);
	const tui = { mode: "fullscreen", terminal: { rows: 20, columns: 56 }, requestRender() {} };
	const footer = (ui.footerFactory as (tui: unknown, theme: ShellBarTheme, data: unknown) => { dispose(): void })(tui, plainTheme, { getGitBranch: () => "main", getExtensionStatuses: () => new Map(), getAvailableProviderCount: () => 1, onBranchChange: () => () => {} });
	const state = sidebarState(tui as unknown as TUI);
	state.layoutAttached = () => true;
	const todo = sidebarPart(tui as unknown as TUI, "todo", { render: (_width: number) => [], invalidate() {}, dispose() {} }, {
		render: (width: number) => ["▾ TODOS".padEnd(width), ...Array.from({ length: 30 }, (_, i) => `  ○ task ${i}`.padEnd(width))],
		summary: () => ({ left: "◐ Run the suite", right: "1/3", rightLabel: "todos" }),
		invalidate() {},
	});
	const editor = (ui.editorFactory as (tui: unknown, theme: unknown, keybindings: unknown) => GentlePromptEditor)(tui, editorTheme, fakeKeybindings);
	const pointer = (type: "move" | "click" | "wheel", x: number, y: number, extra: Record<string, unknown> = {}) => ({ type, button: type === "click" ? "left" : "none", x, y, screenX: x, screenY: y, width: 56, height: 6, shift: false, alt: false, ctrl: false, ...extra }) as never;
	try {
		editor.render(56);
		assert.deepEqual(editor.handleMouse?.(pointer("move", 3, 0)), { handled: true, render: true }, "hovering the work row repaints it as clickable");
		const opened = commands.get("gentle:panel")!.handler("", ctx);
		await new Promise((resolve) => setImmediate(resolve));
		const sheet = ui.overlayView as unknown as { render(width: number): string[]; handleMouse(event: unknown): unknown };
		const first = stripAnsi(sheet.render(56)[1]!);
		assert.deepEqual(sheet.handleMouse(pointer("wheel", 10, 5, { wheelDelta: 1 })), { handled: true, render: true });
		assert.notEqual(stripAnsi(sheet.render(56)[1]!), first, "the wheel scrolls the sheet");
		assert.deepEqual(sheet.handleMouse(pointer("move", 52, 0)), { handled: true, render: true }, "esc back is hoverable");
		assert.equal((sheet.handleMouse(pointer("click", 52, 0)) as { handled?: boolean }).handled, true);
		await opened;
	} finally {
		editor.dispose();
		todo.dispose();
		footer.dispose();
	}
});

test("a render of the Status part at another width never moves the rail's click targets", async (t) => {
	const home = scopedDoubleEscCancelConfigHome(t);
	// Below the input the rail keeps the Session section, whose row wraps at a narrow width.
	writeVisualSettings({ ...DEFAULT_VISUAL_SETTINGS, headerPlacement: "below-input" }, { gentlePiConfigHome: home });
	const { pi, handlers } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home, GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" });
	const { ctx, ui } = fakeContext();
	await fire(handlers, "session_start", ctx);
	const tui = { mode: "fullscreen", terminal: { rows: 40, columns: 180 }, requestRender() {} };
	const footer = (ui.footerFactory as (tui: unknown, theme: ShellBarTheme, data: unknown) => { dispose(): void })(tui, plainTheme, { getGitBranch: () => "main", getExtensionStatuses: () => new Map(), getAvailableProviderCount: () => 1, onBranchChange: () => () => {} });
	try {
		const rail = sidebarState(tui as unknown as TUI).parts.get("footer")!;
		const at = (width: number) => rail.render(width).map((line) => stripAnsi(line).trimEnd());
		const wide = at(46);
		const header = wide.findIndex((line) => /^▾ CHANGES/.test(line));
		assert.ok(header > 0, "the rail shows Session above Changes");
		const narrow = at(12);
		assert.notEqual(narrow.findIndex((line) => /^▾ CHANGES/.test(line)), header, "the narrow render moves the Changes header");
		// The click arrives at the rail's width with no render in between.
		const notices = ui.notices.length;
		const result = rail.handleMouse?.({ type: "click", button: "left", x: 2, y: header, screenX: 2, screenY: header, width: 46, height: wide.length, shift: false, alt: false, ctrl: false });
		assert.equal(result?.handled, true, "the click lands on the rail's own Changes header");
		assert.ok(at(46).some((line) => /^▸ CHANGES/.test(line)), "the click folds Changes");
		assert.equal(ui.notices.length, notices, "the click runs nothing else");
	} finally {
		footer.dispose();
	}
});

test("alt+l cycles the visual presets Light → Neutral → Power user → Light and saves each pick", async (t) => {
	const home = scopedDoubleEscCancelConfigHome(t);
	const { pi, handlers, shortcuts } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home, GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" });
	const { ctx, ui } = fakeContext();
	await fire(handlers, "session_start", ctx);
	const shortcut = shortcuts.get("alt+l");
	assert.ok(shortcut, "alt+l not registered");
	const preset = () => visualPresetOf(resolveVisualSettings({ gentlePiConfigHome: home }).settings);
	assert.equal(preset(), VISUAL_PRESET.NEUTRAL, "a fresh install starts on Neutral");
	const seen: (string | undefined)[] = [];
	for (let i = 0; i < 3; i++) {
		await shortcut.handler(ctx);
		seen.push(preset());
	}
	assert.deepEqual(seen, [VISUAL_PRESET.POWER_USER, VISUAL_PRESET.LIGHT, VISUAL_PRESET.NEUTRAL]);
	assert.match(ui.notices.at(-1) ?? "", /Preset: Neutral/);
	// A hand-tuned visibility mix starts the cycle from Neutral; the density never decides the preset.
	writeVisualSettings({ ...DEFAULT_VISUAL_SETTINGS, visibility: { ...DEFAULT_VISUAL_SETTINGS.visibility, rdd: false } }, { gentlePiConfigHome: home });
	await shortcut.handler(ctx);
	assert.equal(preset(), VISUAL_PRESET.NEUTRAL);

	const silent = fakePi();
	gentleShell(silent.pi, { GENTLE_PI_SHELL_PRESET_KEY: "off" });
	assert.equal(silent.shortcuts.has("alt+l"), false, "GENTLE_PI_SHELL_PRESET_KEY=off drops the shortcut");
	const moved = fakePi();
	gentleShell(moved.pi, { GENTLE_PI_SHELL_PRESET_KEY: "alt+o" });
	assert.ok(moved.shortcuts.has("alt+o"));
});

test("the Stats section (Power user) follows its visibility switch, at any density", async (t) => {
	const home = scopedDoubleEscCancelConfigHome(t);
	const render = async (stats: boolean, density: (typeof DENSITY)[keyof typeof DENSITY] = DENSITY.COMFORTABLE) => {
		writeVisualSettings({ ...DEFAULT_VISUAL_SETTINGS, density, visibility: { ...DEFAULT_VISUAL_SETTINGS.visibility, stats } }, { gentlePiConfigHome: home });
		const { pi, handlers } = fakePi();
		gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home, GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" });
		const { ctx, ui } = fakeContext({ entries: [assistantEntry({ input: 1000, output: 200, cost: 0.5 }), assistantEntry({ input: 500, output: 100, cost: 0.25 })] });
		await fire(handlers, "session_start", ctx);
		const tui = { mode: "fullscreen", terminal: { rows: 40, columns: 180 }, requestRender() {} };
		const footer = (ui.footerFactory as (tui: unknown, theme: ShellBarTheme, data: unknown) => { dispose(): void })(tui, plainTheme, { getGitBranch: () => "main", getExtensionStatuses: () => new Map(), getAvailableProviderCount: () => 1, onBranchChange: () => () => {} });
		try {
			return sidebarState(tui as unknown as TUI).parts.get("footer")!.render(46).map((line) => stripAnsi(line).trimEnd()).join("\n");
		} finally {
			footer.dispose();
		}
	};
	const power = await render(true);
	assert.match(power, /▾ STATS\s+\$0\.750 sub/, "a subscription marks the cost like the status bar");
	assert.match(power, /spent\s+\$0\.750 sub\s+2 turns/);
	assert.doesNotMatch(await render(false), /STATS/, "Neutral leaves it off");
	assert.doesNotMatch(await render(false, DENSITY.COMPACT), /STATS/, "compact density alone no longer adds it");
	assert.match(await render(true, DENSITY.COMPACT), /▾ STATS/);
});

test("Stats reads what subagents spent from the Agents rail section", async (t) => {
	const home = scopedDoubleEscCancelConfigHome(t);
	writeVisualSettings({ ...DEFAULT_VISUAL_SETTINGS, visibility: { ...DEFAULT_VISUAL_SETTINGS.visibility, stats: true } }, { gentlePiConfigHome: home });
	const { pi, handlers } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home, GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" });
	const { ctx, ui } = fakeContext({ entries: [assistantEntry({ input: 1000, output: 200, cost: 0.5 })] });
	await fire(handlers, "session_start", ctx);
	const tui = { mode: "fullscreen", terminal: { rows: 40, columns: 180 }, requestRender() {} };
	const footer = (ui.footerFactory as (tui: unknown, theme: ShellBarTheme, data: unknown) => { dispose(): void })(tui, plainTheme, { getGitBranch: () => "main", getExtensionStatuses: () => new Map(), getAvailableProviderCount: () => 1, onBranchChange: () => () => {} });
	let spend: { runs: number; tokens: number; cost: number } | undefined = { runs: 2, tokens: 4200, cost: 0.3 };
	const agents = sidebarPart(tui as unknown as TUI, "agents", { render: (_width: number) => [], invalidate() {}, dispose() {} }, { surface: "panel", render: () => [], spend: () => spend, invalidate() {} });
	try {
		const rail = sidebarState(tui as unknown as TUI).parts.get("footer")!;
		const text = () => rail.render(46).map((line) => stripAnsi(line).trimEnd()).join("\n");
		const before = rail.digest?.();
		assert.match(text(), /agents\s+2 runs · 4\.2k · \$0\.300 sub/);
		spend = { runs: 3, tokens: 5000, cost: 0.4 };
		assert.notEqual(rail.digest?.(), before, "new subagent spend repaints the cached section");
		assert.match(text(), /agents\s+3 runs/);
	} finally {
		agents.dispose();
		footer.dispose();
	}
});


test("Customize groups every setting like Layout while navigation keeps stores unchanged", async (t) => {
 const home = scopedDoubleEscCancelConfigHome(t);
 const { pi, commands } = fakePi();
 gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home });
 const { ctx, ui, overlayReady } = fakeContext();
 const pending = commands.get("gentle:customize")!.handler("", ctx);
 await overlayReady;
 const snapshot = () => JSON.stringify(readdirSync(home).sort().map(name => [name, readFileSync(join(home, name), "utf8")]));
 const before = snapshot();
 for (const [label, setting] of [["Banner rose:", "Banner rose"], ["Banner text logo:", "Banner text logo"], ["Theme:", "Theme"], ["Vim:", "Vim"], ["YOLO:", "YOLO"], ["Session permissions:", "Session permissions"], ["Default permissions:", "Default permissions"], ["Prompt history capture:", "History capture"], ["Audio notifications:", "Enabled"], ["Success:", "Success"], ["Section changes:", "changes"]]) {
  assert.ok(findCustomizeRow(ui, label), label);
  const lines = ui.overlayView!.render(180);
  assert.equal(lines.filter(line => line.split("│").some(part => part.trimStart().replace(/^▸\s*/, "").startsWith(`${setting} `) && /[●○]/.test(part))).length, 1, `${setting} has one options line`);
 }
 assert.ok(findCustomizeRow(ui, "Prompt history capture: enable"));
 ui.overlayView!.render(120); ui.overlayView!.handleInput("\x1b[C");
 await new Promise<void>(resolve => setImmediate(resolve));
 assert.equal(snapshot(), before, "browsing an off/on option cannot write a preference");
 ui.overlayView!.handleInput("\x1b"); await pending;
});

test("#2890: a wide top header shows the whole header row above the conversation and keeps the YOLO banner", async (t) => {
	const home = scopedDoubleEscCancelConfigHome(t);
	writeVisualSettings({ ...DEFAULT_VISUAL_SETTINGS, headerPlacement: "top" }, { gentlePiConfigHome: home });
	const { pi, handlers } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home }, { activeProfile: () => "team" });
	const { ctx, ui } = fakeContext();
	await fire(handlers, "session_start", ctx);
	const node = Symbol.for("@earendil-works/pi-tui/layout-node");
	const root = { render: () => ["transcript"], invalidate() {}, [node]: () => ({ type: "vstack", entries: [] }) };
	const tui = { mode: "fullscreen", terminal: { rows: 40, columns: 160 }, layoutRoot: root, requestRender() {} };
	const factory = ui.footerFactory as (tui: unknown, theme: ShellBarTheme, data: unknown) => { render(width: number): string[]; dispose(): void };
	const footer = factory(tui, plainTheme as unknown as ShellBarTheme, { getGitBranch: () => "main", getExtensionStatuses: () => new Map(), getAvailableProviderCount: () => 1, onBranchChange: () => () => {} });
	t.after(() => footer.dispose());
	type Node = { type: string; entries: { component: { render(width: number): string[]; [key: symbol]: () => Node } }[] };
	const layout = root[node]() as unknown as Node;
	assert.equal(layout.type, "vstack", "the top bar spans both conversation and rail");
	const columns = layout.entries[1]!.component[node]();
	assert.equal(columns.type, "hstack", "both columns start below the complete header");
	const header = stripAnsi(layout.entries[0]!.component.render(160).join("\n"));
	assert.match(header, /✿ repo  \S+ │ main/, "the full-width top bar includes project identity");
	assert.match(header, /ctx/, "context sits in the top header");
	assert.match(header, /\$/, "cost sits in the top header");
	assert.equal(sidebarState(tui as unknown as TUI).statusBarShowsMode?.(), true, "the bar shows the permission mode with its icon, so the banner steps aside");
	const status = stripAnsi(sidebarState(tui as unknown as TUI).parts.get("footer")!.render(48).join("\n"));
	assert.doesNotMatch(status, /▾ SESSION/, "the bar replaces the session block; the rail keeps its sections");
});

test("customize Layout → Surface switches the chrome between tinted and transparent live and persists it", async (t) => {
	const home = scopedDoubleEscCancelConfigHome(t);
	const previous = chromeSurface();
	t.after(() => setChromeSurface(previous));
	const { pi, commands } = fakePi();
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home });
	const { ctx, ui, overlayReady } = fakeContext();
	const pending = commands.get("gentle:customize")!.handler("", ctx);
	await overlayReady;
	await customizeAction(ui, "Surface: transparent");
	assert.equal(resolveVisualSettings({ gentlePiConfigHome: home }).settings.surface, "transparent");
	assert.equal(chromeSurface(), "transparent", "the live chrome follows the choice");
	assert.match(ui.overlayView!.render(90).join("\n"), /Surface\s+○ tinted\s+● transparent/);
	assert.match(ui.overlayView!.render(90).join("\n"), /Preset\s+○ Light\s+● Neutral/, "the surface is not part of a preset");
	await customizeAction(ui, "Surface: tinted");
	assert.equal(chromeSurface(), "tinted");
	ui.overlayView!.handleInput("\x1b");
	await pending;
});

test("a wide top header is the split title row's panel row with the whole header row, and the float footer adds its exterior row only when the float prompt ends the dock", async (t) => {
	const previous = cardStyle();
	t.after(() => setCardStyle(previous));
	const cases = [
		{ header: "top", status: "auto", exterior: false },
		{ header: "split", status: "auto", exterior: false },
		{ header: "below-input", status: "auto", exterior: false },
		// Every bar placement draws the titled-rule editor, whose own bottom row is the margin.
		{ header: "top", status: "hidden", exterior: false },
		{ header: "below-input", status: "hidden", exterior: false },
		{ header: "split", status: "hidden", exterior: false },
	] as const;
	for (const { header, status, exterior } of cases) {
		const home = scopedDoubleEscCancelConfigHome(t);
		writeCardStyle(CARD_STYLE.FLOAT, { gentlePiConfigHome: home });
		writeVisualSettings({ ...DEFAULT_VISUAL_SETTINGS, headerPlacement: header, statusPlacement: status, surface: "tinted" }, { gentlePiConfigHome: home });
		const { pi, handlers } = fakePi();
		gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home }, { activeProfile: () => "team" });
		const { ctx, ui } = fakeContext();
		await fire(handlers, "session_start", ctx);
		const painted = { ...plainTheme, bg: (role: string, text: string) => `\x1b[48;5;${role === "customMessageBg" ? 171 : 120}m${text}\x1b[49m` };
		(ctx.ui as unknown as MutablePromptThemeHost).theme = painted as unknown as typeof ctx.ui.theme;
		const node = Symbol.for("@earendil-works/pi-tui/layout-node");
		const root = { render: () => ["transcript"], invalidate() {}, [node]: () => ({ type: "vstack", entries: [] }) };
		const tui = { mode: "fullscreen", terminal: { rows: 40, columns: 160 }, layoutRoot: root, requestRender() {} };
		const factory = ui.footerFactory as (tui: unknown, theme: ShellBarTheme, data: unknown) => { render(width: number): string[]; dispose(): void };
		const footer = factory(tui, painted as unknown as ShellBarTheme, { getGitBranch: () => "main", getExtensionStatuses: () => new Map(), getAvailableProviderCount: () => 1, onBranchChange: () => () => {} });
		t.after(() => footer.dispose());
		root[node]();
		const state = sidebarState(tui as unknown as TUI);
		if (status === "auto") {
			assert.equal(state.statusBarShowsMode?.(), true, `${header}: a chrome bar shows the permission mode, so the YOLO banner steps aside`);
		}
		if (header === "top" && status === "auto") {
			const rows = state.parts.get("header")!.render(160);
			assert.equal(rows.length, 3, "the status bar row centered between two margin rows");
			for (const row of rows) assert.match(row, /\x1b\[48;5;171m/, "the rail's panel surface, not the float card");
			assert.match(stripAnsi(rows[1]!), /^ ✿ repo  \S+ │ main .*ctx .*usage/, "the full-width top bar includes identity and live values");
		}
		if (header === "split") {
			const title = state.parts.get("header")!.render(160);
			assert.equal(title.length, 3, "the title row centered between two margin rows");
			const bar = state.parts.get("statusbar")!.render(160);
			assert.equal(bar.length, 3, "the status bar centered between two margin rows");
			assert.match(stripAnsi(bar[1]!), /^ main .*ctx/);
		}
		if (status === "hidden") {
			assert.equal(state.statusBarShowsMode?.(), true, `${header}/hidden: the bar shows the permission mode`);
			if (header === "below-input") {
				const rows = (ui.widgets.get("gentle-shell-below-input-header") as () => { render(width: number): string[] })().render(160);
				assert.equal(rows.length, 3, "hidden below-input: the status bar row centered between two margin rows");
				assert.match(stripAnsi(rows[1]!), /^ ✿ repo  \S+ │ main .*ctx .*usage/);
			} else if (header === "top") {
				const rows = state.parts.get("header")!.render(160);
				assert.equal(rows.length, 3, "hidden top: the status bar row centered between two margin rows");
				assert.match(stripAnsi(rows[1]!), /^ ✿ repo  \S+ │ main .*ctx .*usage/, "hidden top: identity and live values share the bar");
			} else {
				assert.equal(state.parts.get("header")!.render(160).length, 3, "hidden split: the title row centered between two margin rows");
				const bar = state.parts.get("statusbar")!.render(160);
				assert.equal(bar.length, 3, "hidden split: the status bar centered between two margin rows");
				assert.match(stripAnsi(bar[1]!), /^ main .*ctx .*usage/);
			}
		}
		if (header === "below-input" && status === "auto") {
			const widget = (ui.widgets.get("gentle-shell-below-input-header") as () => { render(width: number): string[] })();
			assert.deepEqual(widget.render(110), [], "beside the rail the widget under the input steps aside");
			const rows = state.parts.get("statusbar")!.render(160);
			assert.equal(rows.length, 3, "the full-width bottom row: the status bar row centered between two margin rows");
			assert.match(stripAnsi(rows[1]!), /^ ✿ repo  \S+ │ main .*ctx .*usage/);
		}
		assert.deepEqual(footer.render(160), exterior ? [""] : [], `${header}/${status}: ${exterior ? "the float prompt ends the dock" : "no extra row under the input"}`);
	}
});

test("Status bottom at a wide width keeps the bar design, shows Agents and Todos as cards and [ Panel ], and shows no integrations", async (t) => {
	for (const header of ["top", "below-input", "split"] as const) {
		const home = scopedDoubleEscCancelConfigHome(t);
		writeVisualSettings({ ...DEFAULT_VISUAL_SETTINGS, headerPlacement: header, statusPlacement: "bottom" }, { gentlePiConfigHome: home });
		const { pi, handlers } = fakePi();
		gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home }, { activeProfile: () => "team" });
		const { ctx, ui } = fakeContext();
		await fire(handlers, "session_start", ctx);
		const painted = { ...plainTheme, bg: (role: string, text: string) => `\x1b[48;5;${role === "customMessageBg" ? 171 : 120}m${text}\x1b[49m` };
		(ctx.ui as unknown as MutablePromptThemeHost).theme = painted as unknown as typeof ctx.ui.theme;
		const node = Symbol.for("@earendil-works/pi-tui/layout-node");
		const root = { render: () => ["transcript"], invalidate() {}, [node]: () => ({ type: "vstack", entries: [] }) };
		const tui = { mode: "fullscreen", terminal: { rows: 40, columns: 160 }, layoutRoot: root, requestRender() {} };
		const statuses = new Map([["gentle-pi", "🧠 gentle-pi · ready"]]);
		const factory = ui.footerFactory as (tui: unknown, theme: ShellBarTheme, data: unknown) => { render(width: number): string[]; dispose(): void };
		const footer = factory(tui, painted as unknown as ShellBarTheme, { getGitBranch: () => "main", getExtensionStatuses: () => statuses, getAvailableProviderCount: () => 1, onBranchChange: () => () => {} });
		t.after(() => footer.dispose());
		root[node]();
		const state = sidebarState(tui as unknown as TUI);
		const editor = (ui.editorFactory as (tui: unknown, theme: unknown, keybindings: unknown) => GentlePromptEditor)(tui, editorTheme, fakeKeybindings);
		t.after(() => editor.dispose());
		assert.match(stripAnsi(editor.render(160)[0]!), /^─ ✿ waiting for input/, `${header}: the titled-rule editor, not the float prompt`);
		assert.match(stripAnsi(editor.render(160)[0]!), /\[ Panel \]/, `${header}: without the rail, [ Panel ] opens the Status sections`);
		assert.match(stripAnsi(editor.render(160)[1]!), /^› /);
		assert.notEqual(state.compactWork?.(), true, `${header}: no minimal-edition fold; Agents and Todos keep their cards`);
		assert.equal(state.statusBarShowsMode?.(), true, `${header}: a chrome bar shows the permission mode`);
		const statusRow = (rows: string[]) => rows.map(stripAnsi).find((row) => row.includes("gentle-pi · ready"));
		if (header === "split") assert.match(state.parts.get("statusbar")!.render(160).map(stripAnsi).join("\n"), /ctx .*usage/, "split: the status bar");
		if (header === "top") assert.match(stripAnsi(state.parts.get("header")!.render(160)[1]!), /^ ✿ repo  \S+ │ main .*ctx .*usage/, "top: the chrome bar includes project identity");
		assert.equal(statusRow([...footer.render(160), ...state.parts.get("statusbar")!.render(160)]), undefined, `${header}: no integrations row`);
		assert.deepEqual(footer.render(160), [], `${header}: the previous compact bottom bar steps aside and nothing replaces it`);
	}
});

test("beside the rail no header placement repeats the raw permission-mode statuses in Integrations", async (t) => {
	for (const header of ["top", "below-input", "split"] as const) {
		const home = scopedDoubleEscCancelConfigHome(t);
		writeVisualSettings({ ...DEFAULT_VISUAL_SETTINGS, headerPlacement: header }, { gentlePiConfigHome: home });
		const { pi, handlers } = fakePi();
		gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home }, { activeProfile: () => "team" });
		const { ctx, ui } = fakeContext();
		await fire(handlers, "session_start", ctx);
		const node = Symbol.for("@earendil-works/pi-tui/layout-node");
		const root = { render: () => ["transcript"], invalidate() {}, [node]: () => ({ type: "vstack", entries: [] }) };
		const tui = { mode: "fullscreen", terminal: { rows: 40, columns: 160 }, layoutRoot: root, requestRender() {} };
		const statuses = new Map([["gentle:mode", "Permissions: SUPER-YOLO"], ["gentle:yolo", "💥 SUPER YOLO ON — no permission prompts; private paths stay blocked"], ["gentle-pi", "🧠 gentle-pi · ready"]]);
		const factory = ui.footerFactory as (tui: unknown, theme: ShellBarTheme, data: unknown) => { render(width: number): string[]; dispose(): void };
		const footer = factory(tui, plainTheme as unknown as ShellBarTheme, { getGitBranch: () => "main", getExtensionStatuses: () => statuses, getAvailableProviderCount: () => 1, onBranchChange: () => () => {} });
		t.after(() => footer.dispose());
		root[node]();
		const rail = stripAnsi(sidebarState(tui as unknown as TUI).parts.get("footer")!.render(48).join("\n"));
		assert.doesNotMatch(rail, /Permissions: SUPER-YOLO|SUPER YOLO ON/, `${header}: the bar shows the mode; the rail does not repeat it`);
		assert.match(rail, /gentle-pi · ready/, `${header}: other integrations stay`);
		assert.match(rail, /no permission prompts/, `${header}: the rail still says what the mode means`);
	}
});

test("repeated [ Panel ] or /gentle:panel opens never stack sheets: one stays open until it closes", async () => {
	const { pi, commands } = fakePi();
	gentleShell(pi, {});
	const { ctx, ui } = fakeContext();
	const open = () => commands.get("gentle:panel")!.handler("", ctx);
	const before = ui.customOptions!.length;
	const first = open();
	const again = [open(), open(), open()];
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(ui.customOptions!.length, before + 1, "four clicks open one sheet");
	ui.overlayView!.handleInput("\x1b");
	await Promise.all([first, ...again]);
	const reopened = open();
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(ui.customOptions!.length, before + 2, "after one escape the sheet opens again");
	ui.overlayView!.handleInput("\x1b");
	await reopened;
});

test("on a transparent rail a click on a section card's title folds that section, and the rail has no key hints row", async (t) => {
	const home = scopedDoubleEscCancelConfigHome(t);
	const previous = cardStyle();
	t.after(() => setCardStyle(previous));
	for (const style of [CARD_STYLE.NEON, CARD_STYLE.FLOAT]) {
		writeCardStyle(style, { gentlePiConfigHome: home });
		writeVisualSettings({ ...DEFAULT_VISUAL_SETTINGS, headerPlacement: "split" }, { gentlePiConfigHome: home });
		const { pi, handlers } = fakePi();
		gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home });
		const { ctx, ui } = fakeContext();
		await fire(handlers, "session_start", ctx);
		const painted = { ...plainTheme, bg: (_role: string, text: string) => `\x1b[48;5;22m${text}\x1b[49m` };
		(ctx.ui as unknown as MutablePromptThemeHost).theme = painted as unknown as typeof ctx.ui.theme;
		const node = Symbol.for("@earendil-works/pi-tui/layout-node");
		const root = { render: () => ["transcript"], invalidate() {}, [node]: () => ({ type: "vstack", gap: 0, entries: [] }) };
		const tui = { mode: "fullscreen", terminal: { rows: 40, columns: 160 }, layoutRoot: root, requestRender() {} };
		const statuses = new Map([["gentle-pi", "🧠 gentle-pi · ready"]]);
		const factory = ui.footerFactory as (tui: unknown, theme: ShellBarTheme, data: unknown) => { render(width: number): string[]; dispose(): void };
		const footer = factory(tui, painted as unknown as ShellBarTheme, { getGitBranch: () => "main", getExtensionStatuses: () => statuses, getAvailableProviderCount: () => 1, onBranchChange: () => () => {} });
		t.after(() => footer.dispose());
		type Node = { type?: string; entries?: { component: unknown }[] };
		const findRail = (value: unknown): { render(width: number): string[]; handleMouse(event: unknown): { handled?: boolean } | undefined } | undefined => {
			const component = value as { [key: symbol]: () => Node; handleMouse?: unknown; getContentWidth?: unknown };
			if (typeof component?.getContentWidth === "function") return component as never;
			const layout = typeof component?.[node] === "function" ? component[node]() : undefined;
			for (const entry of layout?.entries ?? []) { const found = findRail(entry.component); if (found) return found; }
			return undefined;
		};
		const rail = findRail(root)!;
		assert.ok(rail, `${style}: the rail is mounted`);
		const text = () => rail.render(50).map(stripAnsi);
		assert.doesNotMatch(text().join("\n"), /alt\+u usage|\/ commands/, `${style}: the rail has no key hints row`);
		const title = text().findIndex((row) => row.includes("INTEGRATIONS"));
		assert.ok(title >= 0 && text().some((row) => row.includes("gentle-pi · ready")), `${style}: Integrations shows its rows`);
		const click = (x: number, y: number) => ({ type: "click", button: "left", x, y, screenX: 110 + x, screenY: y, width: 50, height: 38, shift: false, alt: false, ctrl: false });
		assert.equal(rail.handleMouse(click(6, title))?.handled, true, `${style}: the card title row takes the click`);
		root[node]();
		assert.ok(!text().some((row) => row.includes("gentle-pi · ready")), `${style}: the click folded Integrations`);
		const folded = text().findIndex((row) => row.includes("INTEGRATIONS"));
		assert.equal(rail.handleMouse(click(1, folded))?.handled, true, `${style}: the card's left edge on the title row also folds`);
		root[node]();
		assert.ok(text().some((row) => row.includes("gentle-pi · ready")), `${style}: a second click unfolds it`);
		await fire(handlers, "session_shutdown", ctx);
	}
});

test("on a transparent rail hovering a section card's title paints it in the hover role, like the other rail controls", async (t) => {
	const home = scopedDoubleEscCancelConfigHome(t);
	const previous = cardStyle();
	t.after(() => setCardStyle(previous));
	for (const style of [CARD_STYLE.NEON, CARD_STYLE.FLOAT]) {
		writeCardStyle(style, { gentlePiConfigHome: home });
		writeVisualSettings({ ...DEFAULT_VISUAL_SETTINGS, headerPlacement: "split" }, { gentlePiConfigHome: home });
		const { pi, handlers } = fakePi();
		gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home });
		const { ctx, ui } = fakeContext();
		await fire(handlers, "session_start", ctx);
		// The hover role as real SGR, the way a terminal theme paints it.
		// Every role paints, so a leaked or overridden hover shows up as in a terminal.
		const painted = { ...plainTheme, fg: (role: string, text: string) => `\x1b[${role === "warning" ? 33 : 37}m${text}\x1b[39m`, bg: (_role: string, text: string) => `\x1b[48;5;22m${text}\x1b[49m` };
		(ctx.ui as unknown as MutablePromptThemeHost).theme = painted as unknown as typeof ctx.ui.theme;
		const node = Symbol.for("@earendil-works/pi-tui/layout-node");
		const root = { render: () => ["transcript"], invalidate() {}, [node]: () => ({ type: "vstack", gap: 0, entries: [] }) };
		const tui = { mode: "fullscreen", terminal: { rows: 40, columns: 160 }, layoutRoot: root, requestRender() {} };
		const statuses = new Map([["gentle-pi", "🧠 gentle-pi · ready"]]);
		const factory = ui.footerFactory as (tui: unknown, theme: ShellBarTheme, data: unknown) => { render(width: number): string[]; dispose(): void };
		const footer = factory(tui, painted as unknown as ShellBarTheme, { getGitBranch: () => "main", getExtensionStatuses: () => statuses, getAvailableProviderCount: () => 1, onBranchChange: () => () => {} });
		t.after(() => footer.dispose());
		type Node = { entries?: { component: unknown }[] };
		const findRail = (value: unknown): { render(width: number): string[]; handleMouse(event: unknown): { handled?: boolean } | undefined } | undefined => {
			const component = value as { [key: symbol]: () => Node; getContentWidth?: unknown };
			if (typeof component?.getContentWidth === "function") return component as never;
			const layout = typeof component?.[node] === "function" ? component[node]() : undefined;
			for (const entry of layout?.entries ?? []) { const found = findRail(entry.component); if (found) return found; }
			return undefined;
		};
		const rail = findRail(root)!;
		const plain = (row: string) => stripAnsi(row);
		// The hover role opens right before the title text, with no other color in between.
		const hovered = /\x1b\[33mINTEGRATIONS/;
		const title = rail.render(50).findIndex((row) => plain(row).includes("INTEGRATIONS"));
		assert.doesNotMatch(rail.render(50)[title]!, hovered, `${style}: not hovered yet`);
		const move = (x: number, y: number) => ({ type: "move", button: "none", x, y, screenX: 110 + x, screenY: y, width: 50, height: 38, shift: false, alt: false, ctrl: false });
		assert.ok(rail.handleMouse(move(8, title))?.handled, `${style}: the title row takes the hover`);
		root[node]();
		const row = rail.render(50).find((line) => plain(line).includes("INTEGRATIONS"))!;
		assert.match(row, hovered, `${style}: the hovered card title is painted in the hover role`);
		assert.equal((plain(row).match(/[▾▸✿]/g) ?? []).length, 1, `${style}: one glyph, the section's own`);
		await fire(handlers, "session_shutdown", ctx);
	}
});
test("TREE production panel owns one chrome and preserves logical mouse rows", async t => {
 const previousStyle = cardStyle(), previousSurface = chromeSurface();
 t.after(() => { setCardStyle(previousStyle); setChromeSurface(previousSurface); });
 for (const surface of ["tinted", "transparent"] as const) for (const style of [CARD_STYLE.NEON, CARD_STYLE.FLOAT]) for (const density of ["comfortable", "compact", "minimal"] as const) for (const background of [true, false]) {
  await t.test(`${surface}/${style}/${density}/${background ? "painted" : "fallback"}`, async t => {
   const home = scopedDoubleEscCancelConfigHome(t);
   writeCardStyle(style, { gentlePiConfigHome: home });
   writeVisualSettings({ ...DEFAULT_VISUAL_SETTINGS, surface, density }, { gentlePiConfigHome: home });
   writeFileSync(join(home, "sidebar-tabs.json"), JSON.stringify({ schema: "gentle-pi.sidebar-tabs/v1", policy: "on", main: "on", git: "off", gitHistory: "on", diff: "off", tree: "on", profile: "off" }));
   const entry = (name: string, directory = false) => ({ name, isDirectory: () => directory, isSymbolicLink: () => false });
   const reads: string[] = [], previews: Array<[string, string]> = [];
   const pending: Array<(entries: ReturnType<typeof entry>[]) => void> = [];
   let finishMain: ((entries: ReturnType<typeof entry>[]) => void) | undefined;
   // Shared panel indentation is replaced by chrome on transparent cards.
   // The remaining body width pays four connector columns, two icon columns,
   // one icon/name gap, and (for status rows) a gap plus the badge.
   const useful = surface === "transparent" && style === CARD_STYLE.FLOAT && background ? 44 : 46;
   const fit = "c".repeat(useful - 7), over = "d".repeat(useful - 6);
   const badgeFit = "e".repeat(useful - 9), badgeOver = "f".repeat(useful - 8);
   const { pi, handlers } = fakePi();
   gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home, GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, {
    activeProfile: () => undefined, rootExists: () => true,
    gitRunner: () => async args => ({ code: 0, stdout: args[0] === "worktree" ? "worktree /main\0\0worktree /repo\0\0" : args[0] === "rev-parse" ? "/repo\n" : args[0] === "status" ? ` M ${badgeFit}\0 M ${badgeOver}\0` : "" }),
    treeReadDirectory: async path => {
     reads.push(path);
     if (path === "/main") return new Promise(resolve => { finishMain = resolve; });
     if (path.endsWith("/folder")) return new Promise(resolve => pending.push(resolve));
     return [entry("folder", true), entry("a.ts"), entry("b".repeat(90)), ...[fit, over, badgeFit, badgeOver].map(name => entry(name)), ...Array.from({ length: 40 }, (_, i) => entry(`file-${String(i).padStart(2, "0")}.ts`))];
    },
    treeReadFile: async (root, path) => { previews.push([root, path]); return { kind: "text", text: "preview", language: "typescript" } as never; },
   });
   const { ctx, ui } = fakeContext(); await fire(handlers, "session_start", ctx);
   const root = new VStack([{ component: { render: () => ["TRANSCRIPT"], invalidate() {} }, basis: 0, grow: 1 }]);
   let renders = 0;
   const host = { mode: "fullscreen", terminal: { rows: 24, columns: 160 }, layoutRoot: root, requestRender() { renders++; } };
   const painted = { ...plainTheme, bg: (_role: string, text: string) => background ? `\x1b[44m${text}\x1b[49m` : text };
   const footer = (ui.footerFactory as any)(host, painted, footerData);
   try {
    const boxes = (box: LayoutBox): LayoutBox[] => [box, ...box.children.flatMap(boxes)];
    const frame = () => renderLayoutFrame(root, 160, host.terminal.rows, () => {});
    const nav = boxes(frame().root).find(box => stripAnsi(box.component.render(box.rect.width)[0] ?? "").includes(" MAIN   ") && typeof (box.component as any).getContentWidth !== "function")!;
    const tabX = stripAnsi(nav.component.render(nav.rect.width)[0]).indexOf("TREE");
    assert.ok(tabX >= 0, "TREE tab is visible");
    nav.component.handleMouse?.({ type: "click", button: "left", x: tabX, y: 0, width: 50, height: 2 } as TuiMouseEvent);
    frame(); await settle(); frame(); frame();
    const scrollBox = boxes(frame().root).find(box => typeof (box.component as any).getContentWidth === "function")!;
    const scroll = scrollBox.component as any;
    const rows = (): string[] => { frame(); return scroll.render(50).map(stripAnsi); };
    const mouse = (x: number, y: number, wheelDelta?: number) => scroll.handleMouse({ type: wheelDelta === undefined ? "click" : "wheel", button: wheelDelta === undefined ? "left" : "none", x, y, wheelDelta, width: 50, height: scrollBox.rect.height, screenX: scrollBox.rect.x + x, screenY: scrollBox.rect.y + y, shift: false, alt: false, ctrl: false });
    let shown = rows();
    assert.ok(shown.every(row => visibleWidth(row) <= 50), shown.join("\n"));
    assert.ok(shown.slice(1).every(row => visibleWidth(row) === 50), "panel rows fill the outer rail width");
    assert.equal(visibleWidth(shown[0]!), surface === "tinted" ? 50 : style === CARD_STYLE.FLOAT && background ? 46 : 48, "loose selector uses the shared logical render width");
    assert.equal(shown.filter(row => row.includes("╭")).length, surface === "transparent" && (style === CARD_STYLE.NEON || !background) ? 1 : 0, "only shared chrome owns a frame");
    assert.ok(shown.length <= scrollBox.rect.height, "selector, header and chrome fit the viewport");
    const short = shown.find(row => row.includes("a.ts"))!;
    assert.ok(short); assert.doesNotMatch(short, /…/);
    assert.match(shown.find(row => row.includes("bbbb"))!, /…/, "genuinely long names truncate");
    const boundaryRow = (prefix: string) => shown.find(row => row.includes(prefix.repeat(4)))!;
    assert.ok(boundaryRow("c").includes(fit)); assert.doesNotMatch(boundaryRow("c"), /…/, "exact-fit filename is not shortened");
    assert.ok(boundaryRow("d").includes("d".repeat(over.length - 2) + "…"));
    assert.ok(!boundaryRow("d").includes(over), "one-over filename loses only the overflowing column and ellipsis column");
    assert.ok(boundaryRow("e").includes(badgeFit)); assert.doesNotMatch(boundaryRow("e"), /…/, "exact fit includes badge reservation");
    assert.ok(boundaryRow("f").includes("f".repeat(badgeOver.length - 2) + "…"));
    for (const prefix of ["e", "f"]) {
     const row = boundaryRow(prefix);
     assert.equal(row.indexOf("M"), row.indexOf(prefix.repeat(4)) + (useful - 7) - 1, "badge keeps the final body column");
    }
    const beforeEdges = { reads: [...reads], previews: [...previews], renders };
    const fileY = shown.findIndex(row => row.includes("a.ts"));
    for (const x of [0, 49]) assert.equal(mouse(x, fileY), undefined, "left/right body chrome is inert");
    assert.deepEqual(reads, beforeEdges.reads); assert.deepEqual(previews, beforeEdges.previews);
    assert.equal(renders, beforeEdges.renders); assert.deepEqual(rows(), shown);
    const selectorY = shown.findIndex(row => row.includes("WORKTREE"));
    assert.equal(selectorY, 0, "selector remains outside the group");
    assert.match(shown[0]!, /^ +MAIN │ WORKTREE *$/);
    const mainX = shown[0]!.indexOf("MAIN"), wtX = shown[0]!.indexOf("WORKTREE");
    assert.equal(mouse(mainX - 1, selectorY), undefined);
    for (let x = mainX + 4; x < wtX; x++) assert.equal(mouse(x, selectorY), undefined);
    assert.equal(mouse(wtX + 8, selectorY), undefined);
    const headerY = shown.findIndex(row => row.includes("REPO") && !row.includes("WORKTREE"));
    const beforeHeader = reads.length; mouse(8, headerY); assert.equal(reads.length, beforeHeader);
    assert.deepEqual(rows(), shown, "header stays inert");
    let folderY = shown.findIndex(row => row.includes("folder"));
    assert.equal(mouse(8, folderY)?.handled, true); frame();
    assert.equal(reads.at(-1), "/repo/folder");
    mouse(8, rows().findIndex(row => row.includes("folder"))); frame();
    const beforeLate = renders; pending.shift()!([entry("stale-child")]); await settle();
    assert.equal(renders, beforeLate); assert.doesNotMatch(rows().join("\n"), /stale-child/);
    mouse(8, rows().findIndex(row => row.includes("folder"))); frame();
    const beforeLoad = renders; pending.shift()!([entry("fresh-child")]); await settle();
    assert.ok(renders > beforeLoad); assert.match(rows().join("\n"), /fresh-child/);
    mouse(8, rows().findIndex(row => row.includes("folder"))); frame();
    shown = rows(); mouse(8, shown.findIndex(row => row.includes("a.ts"))); await settle();
    assert.deepEqual(previews, [["/repo", "/repo/a.ts"]]); ui.closeOverlay?.(); await settle();
    mouse(8, selectorY, 5); shown = rows();
    assert.doesNotMatch(shown.join("\n"), /a\.ts/); assert.match(shown.join("\n"), /file-/);
    assert.equal(scroll.scrollTop, 0, "wheel on selector scrolls TREE, not the surrounding rail");
    mouse(8, selectorY, -100); rows();
    assert.equal(mouse(mainX, selectorY)?.handled, true); await settle();
    shown = rows(); assert.match(scroll.render(50)[0], /\x1b\[4mWORKTREE\x1b\[24m/, "pending selection still names the painted root");
    assert.equal(reads.at(-1), "/main"); assert.ok(finishMain);
    mouse(8, shown.findIndex(row => row.includes("a.ts"))); await settle();
    assert.deepEqual(previews.at(-1), ["/repo", "/repo/a.ts"], "pending-root click opens painted path and root");
    ui.closeOverlay?.(); await settle();
    const beforeMain = renders; finishMain!([entry("a.ts")]); await settle();
    assert.ok(renders > beforeMain, "root completion invalidates the prepared layout");
    shown = rows(); assert.match(scroll.render(50)[0], /\x1b\[4mMAIN\x1b\[24m/);
    assert.doesNotMatch(scroll.render(50)[0], /\x1b\[4mWORKTREE/);
    assert.equal(shown[0]!.indexOf("MAIN"), mainX); assert.equal(shown[0]!.indexOf("WORKTREE"), wtX);
    mouse(8, shown.findIndex(row => row.includes("a.ts"))); await settle();
    assert.deepEqual(previews.at(-1), ["/main", "/main/a.ts"]); ui.closeOverlay?.(); await settle();
    shown = rows();
    const lastBody = shown.findIndex(row => row.includes("a.ts"));
    const bottomY = lastBody + 1;
    assert.ok(bottomY < scrollBox.rect.height);
    const beforeBottom = { reads: [...reads], previews: [...previews], renders };
    for (const x of [0, 8, 49]) assert.equal(mouse(x, bottomY), undefined, "bottom card chrome / tinted fill is inert");
    assert.deepEqual(reads, beforeBottom.reads); assert.deepEqual(previews, beforeBottom.previews);
    assert.equal(renders, beforeBottom.renders); assert.deepEqual(rows(), shown);
    // Drive real layout resizing, including the viewport where the selector
    // consumes all logical room and the card group has no header/body rows.
    for (const height of [1, 2, 3, 4, 5, 6]) {
     const bars = density === "comfortable" ? 5 : 3;
     host.terminal.rows = bars + height;
     for (let pass = 0; pass < 6; pass++) frame();
     const tiny = boxes(frame().root).find(box => box.component === scroll)!;
     const tinyRows: string[] = scroll.render(50).map(stripAnsi);
     assert.equal(tiny.rect.height, height, "actual integrated viewport height");
     assert.equal(scroll.scrollTop, 0);
     assert.ok(tinyRows.length <= height, `${height}: ${JSON.stringify(tinyRows)}`);
     assert.match(scroll.render(50)[0], /\x1b\[4mMAIN\x1b\[24m/, "selector spends the first viewport row");
     if (height === 1) {
      assert.equal(tinyRows.length, 1); assert.doesNotMatch(tinyRows.join("\n"), /╭|╰|▎|a\.ts/, "empty group paints no phantom chrome");
     }
    }
   } finally { footer.dispose(); await fire(handlers, "session_shutdown", ctx); }
  });
 }
});

test("Git and TREE selectors share geometry while switching roots independently", async t => {
 const priorStyle = cardStyle(), priorSurface = chromeSurface(); t.after(() => { setCardStyle(priorStyle); setChromeSurface(priorSurface); });
 for (const surface of ["tinted", "transparent"] as const) for (const style of [CARD_STYLE.NEON, CARD_STYLE.FLOAT]) {
  const home = scopedDoubleEscCancelConfigHome(t); writeCardStyle(style, {gentlePiConfigHome:home});
  writeVisualSettings({...DEFAULT_VISUAL_SETTINGS, surface}, {gentlePiConfigHome:home});
  writeFileSync(join(home,"sidebar-tabs.json"), JSON.stringify({schema:"gentle-pi.sidebar-tabs/v1",policy:"on",main:"on",git:"on",gitHistory:"on",diff:"off",tree:"on"}));
  const base = mkdtempSync(join(tmpdir(), "tree-geometry-")); t.after(() => rmSync(base, { recursive: true, force: true }));
  const main = join(base, "main"), wt = join(base, "worktree"); mkdirSync(main); mkdirSync(wt);
  for (const dir of [main, wt]) { writeFileSync(join(dir, `00-${dir === main ? "main" : "worktree"}-only.ts`), "x"); for (let i = 0; i < 40; i++) writeFileSync(join(dir, `file-${String(i).padStart(2, "0")}.ts`), "x"); }
  const {pi, handlers} = fakePi(); gentleShell(pi,{GENTLE_PI_CONFIG_HOME:home,GENTLE_PI_SHELL_CHANGES_WATCH_MS:"off"},{activeProfile:()=>undefined,rootExists:()=>true,resolveWorktree:()=>({root:wt,commonDir:base}),gitRunner:()=>async args=>({code:0,stdout:args[0]==="worktree"?`worktree ${main}\0\0worktree ${wt}\0\0`:args[0]==="rev-parse"?`${wt}\n`:args[0]==="-c"?"* \x1eabc\x1f\x1fhistory\x1e\n":""})});
  const {ctx,ui}=fakeContext(); (ctx.sessionManager as unknown as {getCwd():string}).getCwd=()=>wt; await fire(handlers,"session_start",ctx);
  const layout=new VStack([{component:{render:()=>["TRANSCRIPT"],invalidate(){}},basis:0,grow:1}]);
  const host={mode:"fullscreen",terminal:{rows:24,columns:160},layoutRoot:layout,requestRender(){}};
  const painted={...plainTheme,fg:(_role:string,text:string)=>text,bg:(_role:string,text:string)=>`\x1b[48;5;22m${text}\x1b[49m`}; const footer=(ui.footerFactory as any)(host,painted,footerData);
  try {
   const frame=()=>renderLayoutFrame(layout,160,24,()=>{}); const boxes=(box:any):any[]=>[box,...box.children.flatMap(boxes)];
   const navigate=(label:string)=>{const nav=boxes(frame().root).find(box=>stripAnsi(box.component.render(box.rect.width)[0]??"").includes("TREE")); const row=stripAnsi(nav.component.render(nav.rect.width)[0]); nav.component.handleMouse({type:"click",button:"left",x:row.indexOf(label),y:0,screenX:0,screenY:0,width:nav.rect.width,height:nav.rect.height,shift:false,alt:false,ctrl:false});};
   const geometry=async(label:string)=>{
    navigate(label);
    const ready = label === "TREE" ? "file-00.ts" : "WORKTREE";
    for(let i=0;i<100&&!stripAnsi(frame().lines.join("\n")).includes(ready);i++) await new Promise(resolve=>setTimeout(resolve,5));
    const scroll=boxes(frame().root).find(box=>typeof box.component.getContentWidth==="function").component;
    const rows=()=>scroll.render(50).map(stripAnsi);
    const click=(x:number,y:number)=>scroll.handleMouse({type:"click",button:"left",x,y,screenX:x,screenY:y,width:50,height:scroll.viewportHeight,shift:false,alt:false,ctrl:false});
    const results=[];
    for (const root of ["MAIN", "WORKTREE"]) {
     let y=rows().findIndex((row:string)=>row.includes("WORKTREE")); assert.ok(y>=0);
     let row=rows()[y]; const mainX=row.indexOf("MAIN"), wtX=row.indexOf("WORKTREE");
     assert.equal(click(mainX-1,y),undefined); assert.equal(click(wtX+8,y),undefined);
     assert.equal(click(root === "MAIN" ? mainX : wtX+7,y)?.handled,true);
     const active = () => scroll.render(50)[y].includes(`\x1b[4m${root}\x1b[24m`);
     for(let i=0;i<100;i++){frame(); if(active() && (label !== "TREE" || rows().join("\n").includes(`00-${root.toLowerCase()}-only.ts`))) break; await new Promise(resolve=>setTimeout(resolve,5));}
     assert.ok(active(),`${label}/${root}: ${scroll.render(50)[y]}`);
     if(label === "TREE") assert.ok(rows().join("\n").includes(`00-${root.toLowerCase()}-only.ts`), `${root}: selected root content visible`);
     const rawRows=scroll.render(50); const rawCard=rawRows.slice(y+1).find((value:string)=>/[╭▎]/.test(stripAnsi(value)) || (surface === "tinted" && stripAnsi(value).includes(label === "TREE" ? root : "GIT"))); assert.ok(rawCard,JSON.stringify(rows()));
     const card=stripAnsi(rawCard); const left=surface === "tinted" ? 0 : Math.max(card.indexOf("╭"),card.indexOf("▎")); const right=surface === "tinted" ? card.length-1 : card.includes("╮") ? card.indexOf("╮") : stripAnsi(rawCard.slice(0,rawCard.lastIndexOf("\x1b[49m"))).length-1;
     assert.ok(left>=0 && right>left); results.push({main:mainX,worktree:wtX,cardLeft:left,cardRight:right,cardWidth:right-left+1});
    }
    return results;
   };
   const git=await geometry("GIT"), tree=await geometry("TREE"); assert.deepEqual(tree,git,`${surface}/${style} TREE versus GIT`);
  } finally {footer.dispose(); await fire(handlers,"session_shutdown",ctx);}
 }
});

test("MEM polls only while visible and discards responses from earlier activations", { timeout: 5000 }, async t => {
	const home = scopedDoubleEscCancelConfigHome(t);
	writeFileSync(join(home, "sidebar-tabs.json"), JSON.stringify({ schema: "gentle-pi.sidebar-tabs/v1", policy: "on", main: "on", git: "off", gitHistory: "off", diff: "off", tree: "off", profile: "off", mem: "on", memLocal: "on", memCloud: "off" }));
	const oldBin = process.env.ENGRAM_BIN, oldData = process.env.ENGRAM_DATA_DIR;
	process.env.ENGRAM_BIN = join(home, "absent-engram");
	process.env.ENGRAM_DATA_DIR = home;
	t.after(() => {
		if (oldBin === undefined) delete process.env.ENGRAM_BIN; else process.env.ENGRAM_BIN = oldBin;
		if (oldData === undefined) delete process.env.ENGRAM_DATA_DIR; else process.env.ENGRAM_DATA_DIR = oldData;
	});
	// Remove real filesystem scheduling from the manually stepped poll rounds.
	const fsPromises = createRequire(import.meta.url)("node:fs/promises") as typeof import("node:fs/promises");
	const originalReadFile = fsPromises.readFile;
	const cloudRead = t.mock.method(fsPromises, "readFile", ((path: unknown, ...args: unknown[]) =>
		path === join(home, "cloud.json") ? Promise.resolve("{}") : Reflect.apply(originalReadFile, fsPromises, [path, ...args])) as typeof originalReadFile);
	syncBuiltinESMExports();
	t.after(() => { cloudRead.mock.restore(); syncBuiltinESMExports(); });
	const requests: Array<{ path: string; signal?: AbortSignal | null; finish(body: unknown): void }> = [];
	let requestStarted: (() => void) | undefined;
	const waitForRequests = async (count: number) => {
		while (requests.length < count) await new Promise<void>(resolve => { requestStarted = resolve; });
	};
	t.mock.method(globalThis, "fetch", (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(String(input));
		assert.equal(url.hostname, "127.0.0.1", "only the fake daemon is queried");
		return new Promise<Response>(resolve => {
			requests.push({ path: url.pathname, signal: init?.signal, finish: body => resolve(Response.json(body)) });
			requestStarted?.();
		});
	});
	const { pi, handlers } = fakePi();
	installGentleShell(pi, isolatedEnv({ GENTLE_PI_CONFIG_HOME: home, GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }), { activeProfile: () => undefined });
	const { ctx, ui } = fakeContext({ cwd: home });
	await fire(handlers, "session_start", ctx);
	const root = new VStack([{ component: { render: () => ["TRANSCRIPT"], invalidate() {} }, basis: 0, grow: 1 }]);
	let renders = 0;
	const host = { mode: "fullscreen", terminal: { rows: 60, columns: 160 }, layoutRoot: root, requestRender() { renders++; } };
	const footer = (ui.footerFactory as any)(host, plainTheme, footerData);
	const frame = () => renderLayoutFrame(root, 160, 60, () => {});
	const boxes = (box: LayoutBox): LayoutBox[] => [box, ...box.children.flatMap(boxes)];
	const select = (label: string) => {
		const nav = boxes(frame().root).find(box => {
			const row = stripAnsi(box.component.render(box.rect.width)[0] ?? "");
			return box.children.length === 0 && row.includes("MAIN") && row.includes("MEM");
		});
		assert.ok(nav, "MEM navigation is visible");
		const x = stripAnsi(nav.component.render(nav.rect.width)[0]).indexOf(label);
		assert.ok(nav.component.handleMouse?.({ type: "click", button: "left", x, y: 0, width: nav.rect.width, height: nav.rect.height } as TuiMouseEvent)?.handled);
		frame();
	};
	const realInterval = setInterval;
	let tick: (() => void) | undefined;
	t.mock.method(globalThis, "setInterval", (callback: () => void, delay: number) => {
		if (delay === 2_000) { tick = callback; return realInterval(callback, 60_000); }
		return realInterval(callback, delay);
	});
	try {
		frame();
		assert.equal(requests.length, 0, "MAIN does not poll MEM");
		select("MEM");
		await waitForRequests(1);
		assert.equal(requests[0].path, "/observations");
		assert.ok(tick, "MEM registered an interval");
		const staleTick = tick;
		tick(); tick();
		await settle();
		assert.equal(requests.length, 1, "interval ticks do not start overlapping reads");
		select("MAIN");
		const hiddenRenders = renders;
		assert.equal(requests[0].signal?.aborted, true, "leaving cancels the active fetch");
		staleTick();
		requests[0].finish([]);
		await settle();
		assert.equal(requests.length, 1, "leaving during observations prevents all next-stage reads");
		assert.equal(renders, hiddenRenders, "hidden MEM does not request a repaint");

		select("MEM");
		await waitForRequests(2);
		requests[1].finish([]);
		await waitForRequests(5);
		assert.deepEqual(requests.slice(2, 5).map(request => request.path), ["/health", "/stats", "/sync/status"]);
		select("MAIN");
		select("MEM");
		await waitForRequests(8);
		assert.deepEqual(requests.slice(5, 8).map(request => request.path), ["/health", "/stats", "/sync/status"]);
		const finishBatch = (start: number, observations: number) => {
			requests[start].finish({ status: "ok" });
			requests[start + 1].finish({ total_observations: observations, total_sessions: 1 });
			requests[start + 2].finish({ enabled: false });
		};
		const memoRows = () => stripAnsi(frame().lines.join("\n"));
		finishBatch(5, 42);
		for (let i = 0; i < 20 && !/42 observations/.test(memoRows()); i++) await settle();
		assert.match(memoRows(), /42 observations/);
		const freshRenders = renders;
		finishBatch(2, 99);
		await settle();
		assert.equal(renders, freshRenders, "a previous activation cannot request a repaint");
		assert.match(memoRows(), /42 observations/);
		assert.doesNotMatch(memoRows(), /99 observations/);

		assert.ok(tick);
		const previousClock = Date.now;
		t.mock.method(Date, "now", () => previousClock() + 2_000);
		tick();
		await waitForRequests(11);
		finishBatch(8, 42);
		await settle();
		assert.equal(renders, freshRenders, "identical visible data does not request a repaint on a later tick");
		assert.match(memoRows(), /42 observations/);

		tick();
		await waitForRequests(14);
		finishBatch(11, 43);
		await settle();
		assert.equal(renders, freshRenders + 1, "a new observation count still requests a repaint");
		assert.match(memoRows(), /43 observations/);

		tick();
		await waitForRequests(17);
		footer.dispose();
		const disposedRenders = renders;
		finishBatch(14, 77);
		tick();
		await settle();
		assert.equal(requests.length, 17, "disposed MEM cannot start another probe");
		assert.equal(renders, disposedRenders, "disposal prevents a late repaint");
	} finally {
		footer.dispose();
		await fire(handlers, "session_shutdown", ctx);
	}
});

test("MEM rechecks explicit enrollment if a queued refresh cannot run before leaving", { timeout: 5000 }, async t => {
	const home = scopedDoubleEscCancelConfigHome(t);
	writeFileSync(join(home, "sidebar-tabs.json"), JSON.stringify({ schema: "gentle-pi.sidebar-tabs/v1", policy: "on", main: "on", git: "off", gitHistory: "off", diff: "off", tree: "off", profile: "off", mem: "on", memLocal: "off", memCloud: "on" }));
	writeFileSync(join(home, "cloud.json"), JSON.stringify({ server_url: "https://example.invalid" }));
	const bin = join(home, "engram-fixture");
	for (const [key, value] of Object.entries({ ENGRAM_BIN: bin, ENGRAM_DATA_DIR: home })) {
		const old = process.env[key];
		process.env[key] = value;
		t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
	}
	const childProcess = createRequire(import.meta.url)("node:child_process") as typeof import("node:child_process");
	const original = childProcess.execFile;
	const commands: string[][] = [];
	let enrolled = false;
	let finishEnrollment: (() => void) | undefined;
	const hook = t.mock.method(childProcess, "execFile", ((file: string, args: string[], options: unknown, callback: (error: null, stdout: string, stderr: string) => void) => {
		if (file !== bin) return Reflect.apply(original, undefined, [file, args, options, callback]);
		commands.push(args);
		if (args[1] === "enroll") {
			finishEnrollment = () => { enrolled = true; callback(null, "", ""); };
		} else {
			queueMicrotask(() => callback(null, `Project enrollment: ${enrolled ? "enrolled" : "not enrolled"}`, ""));
		}
	}) as typeof original);
	syncBuiltinESMExports();
	t.after(() => { hook.mock.restore(); syncBuiltinESMExports(); });
	const paths: string[] = [];
	let holdStats = false;
	let finishStats: ((body: Response) => void) | undefined;
	t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
		const url = new URL(String(input));
		assert.equal(url.hostname, "127.0.0.1");
		paths.push(url.pathname);
		if (holdStats && url.pathname === "/stats") {
			holdStats = false;
			return new Promise<Response>(resolve => { finishStats = resolve; });
		}
		return Response.json(url.pathname === "/health" ? { status: "ok" } : url.pathname === "/sync/status" ? { enabled: true, phase: "healthy" } : url.pathname === "/observations" ? [] : {});
	});
	const { pi, handlers } = fakePi();
	installGentleShell(pi, isolatedEnv({ GENTLE_PI_CONFIG_HOME: home, GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }), { activeProfile: () => undefined });
	const { ctx, ui } = fakeContext({ cwd: home });
	let confirmed = false;
	const confirmations: string[][] = [];
	ctx.ui.confirm = async (title, message) => { confirmations.push([title, message]); return confirmed; };
	await fire(handlers, "session_start", ctx);
	const root = new VStack([{ component: { render: () => ["TRANSCRIPT"], invalidate() {} }, basis: 0, grow: 1 }]);
	let renders = 0;
	const host = { mode: "fullscreen", terminal: { rows: 60, columns: 160 }, layoutRoot: root, requestRender() { renders++; } };
	const footer = (ui.footerFactory as any)(host, plainTheme, footerData);
	const frame = () => renderLayoutFrame(root, 160, 60, () => {});
	const boxes = (box: LayoutBox): LayoutBox[] => [box, ...box.children.flatMap(boxes)];
	const click = (label: string) => {
		const card = label === "Enroll this project";
		const box = boxes(frame().root).find(box => {
			if (card) return "getContentWidth" in box.component;
			const row = stripAnsi(box.component.render(box.rect.width)[0] ?? "");
			return box.children.length === 0 && row.includes("MAIN") && row.includes("MEM");
		});
		assert.ok(box, `missing component for ${label}`);
		const rows = box.component.render(box.rect.width).map(stripAnsi);
		const y = rows.findIndex(row => row.includes(label));
		assert.ok(y >= 0, `missing row for ${label}`);
		const x = rows[y].indexOf(label);
		assert.ok(box.component.handleMouse?.({ type: "click", button: "left", x, y, width: box.rect.width, height: box.rect.height } as TuiMouseEvent)?.handled);
	};
	const waitForText = async (label: string) => {
		for (let i = 0; i < 100; i++) {
			if (stripAnsi(frame().lines.join("\n")).includes(label)) return;
			await new Promise(resolve => setTimeout(resolve, 5));
		}
		assert.fail(`never painted ${label}`);
	};
	const realInterval = setInterval;
	let tick: (() => void) | undefined;
	t.mock.method(globalThis, "setInterval", (callback: () => void, delay: number) => {
		if (delay === 2_000) { tick = callback; return realInterval(callback, 60_000); }
		return realInterval(callback, delay);
	});
	try {
		click("MEM");
		await waitForText("Enroll this project");
		assert.equal(commands.length, 1);
		const project = commands[0][3];
		const status = ["cloud", "status", "--project", project];
		assert.deepEqual(commands, [status]);
		click("Enroll this project");
		await settle();
		assert.deepEqual(commands, [status], "declining does not execute enrollment");
		confirmed = true;
		click("Enroll this project");
		await settle();
		const enroll = ["cloud", "enroll", project];
		assert.deepEqual(commands, [status, enroll]);
		assert.deepEqual(confirmations, Array(2).fill(["Engram Cloud", `Enroll project "${project}" for cloud sync?`]));
		holdStats = true;
		assert.ok(tick);
		tick();
		assert.ok(finishStats);
		assert.ok(finishEnrollment);
		finishEnrollment();
		const beforeLeave = paths.length;
		click("MAIN");
		const hiddenRenders = renders;
		finishStats(Response.json({}));
		await settle();
		assert.deepEqual(commands, [status, enroll], "do not refresh enrollment while hidden");
		assert.equal(paths.length, beforeLeave, "hidden MEM starts no new requests");
		assert.equal(renders, hiddenRenders, "hidden MEM does not repaint");
		click("MEM");
		await waitForText("Synced");
		assert.deepEqual(commands, [status, enroll, status], "the next activation rechecks enrollment exactly once");
	} finally {
		footer.dispose();
		await fire(handlers, "session_shutdown", ctx);
	}
});

test("independent STAT public lifecycle: results, cache, subscription, folding and MAIN preservation", async (t) => {
	const home = scopedDoubleEscCancelConfigHome(t);
	writeFileSync(join(home, "sidebar-tabs.json"), JSON.stringify({ schema: "gentle-pi.sidebar-tabs/v1", policy: "on", main: "on", git: "off", gitHistory: "on", diff: "on", tree: "off", profile: "off", mem: "off", memLocal: "on", memCloud: "on", stats: "on" }));
	const { pi, handlers } = fakePi();
	pi.getAllTools = () => [];
	let network = 0;
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home, GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, {
		activeProfile: () => undefined,
		fetch: async () => { network++; assert.fail("no integration must not request health"); },
	});
	const entries = [
		{ type: "message", message: { role: "assistant", model: "provider/model", usage: { input: 100, output: 20, cacheRead: 600, cacheWrite: 300, cost: { total: 1.5 } } } },
		{ type: "message", message: { role: "toolResult", toolName: "bash", isError: true } },
	];
	const { ctx, ui } = fakeContext({ entries });
	let oauth = true;
	let leaf = "a";
	ctx.modelRegistry.isUsingOAuth = () => oauth;
	(ctx.sessionManager as any).getLeafId = () => leaf;
	(ctx.sessionManager as any).getEntryCount = () => entries.length;
	await fire(handlers, "session_start", ctx);
	const root = new VStack([{ component: { render: () => ["TRANSCRIPT"], invalidate() {} }, basis: 0, grow: 1 }]);
	const host = { mode: "fullscreen", terminal: { rows: 60, columns: 160 }, layoutRoot: root, requestRender() {} };
	const footer = (ui.footerFactory as any)(host, plainTheme, {
		getGitBranch: () => "main", getExtensionStatuses: () => new Map(), getAvailableProviderCount: () => 1, onBranchChange: () => () => {},
	});
	const boxes = (box: any): any[] => [box, ...(box.children ?? []).flatMap(boxes)];
	const frame = () => renderLayoutFrame(root, 160, 60, () => {});
	const scroll = () => boxes(frame().root).find(box => typeof box.component.getContentWidth === "function").component;
	const rows = (): string[] => scroll().render(50).map(stripAnsi);
	const text = () => rows().join("\n");
	const select = (label: string) => {
		const box = boxes(frame().root).find(box => box.children.length === 0 && stripAnsi(box.component.render(box.rect.width)[0] ?? "").includes("STAT"));
		assert.ok(box);
		const x = stripAnsi(box.component.render(box.rect.width)[0]).indexOf(label);
		assert.ok(x >= 0);
		box.component.handleMouse({ type: "click", button: "left", x, y: 0, width: 50, height: 3 });
	};
	try {
		const main = text();
		select("STAT"); frame();
		await new Promise(resolve => setImmediate(resolve));
		assert.match(text(), /SESSION[\s\S]*TOOLS[\s\S]*ECOSYSTEM/);
		assert.doesNotMatch(text(), /HISTORY|Scanning/);
		assert.match(text(), /60% hit · 600 read/);
		assert.match(text(), /bash\s+1 call · 1 failed/);
		assert.match(text(), /\$1\.50 sub/);
		assert.match(text(), /Pi\s+\d+\.\d+\.\d+\s+runtime/);
		assert.doesNotMatch(text(), /Engram/);
		oauth = false;
		assert.doesNotMatch(text(), / sub/);
		assert.match(text(), /\$1\.50/);
		// Only identity changes: aggregate tool calls and failures remain equal.
		entries[1].message.toolName = "provider/failure";
		leaf = "b";
		assert.match(text(), /provider\/failure/);
		assert.doesNotMatch(text(), /bash/);
		const y = rows().findIndex(row => /▾ TOOLS/.test(row));
		assert.ok(y >= 0);
		scroll().handleMouse({ type: "move", button: "none", x: 4, y, width: 50, height: 55 });
		scroll().handleMouse({ type: "click", button: "left", x: 4, y, width: 50, height: 55 });
		assert.match(text(), /▸ TOOLS/);
		assert.doesNotMatch(text(), /provider\/failure/);
		select("MAIN");
		oauth = true;
		entries[1].message.toolName = "bash";
		leaf = "c";
		assert.equal(text(), main);
		select("STAT");
		assert.match(text(), /▸ TOOLS/);
		assert.equal(network, 0);
		select("MAIN");
		pi.getAllTools = () => [{ name: "mem_current_project", sourceInfo: { origin: "package", source: "npm:gentle-engram", path: "/fixture/engram/index.ts" } } as ReturnType<typeof pi.getAllTools>[number]];
		const health: string[] = [];
		t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
			const url = new URL(String(input));
			assert.equal(url.hostname, "127.0.0.1");
			health.push(url.pathname);
			return Response.json({ status: "ok", version: "3.7.0" });
		});
		select("STAT");
		await settle();
		assert.deepEqual(health, ["/health"], "STAT reads its own Engram version without activating MEM");
		assert.match(text(), /Engram\s+3\.7\.0\s+running/);
	} finally {
		footer.dispose();
		await fire(handlers, "session_shutdown", ctx);
	}
});
