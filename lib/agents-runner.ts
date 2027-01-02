import { pickModel, sharedCooldown, shouldFallBack, type ModelCooldown } from "./model-fallback-policy.ts";
import type { FallbackChain } from "./model-fallback-store.ts";
import { fallbackContinuePrompt } from "./model-fallback-notice.ts";
import { AgentToolCycles } from "./agent-tool-cycles.ts";
import { isSessionChangeEvidence, type SessionChangeEvidence } from "./session-changes.ts";
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { DefaultPackageManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { tmpdir, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, win32 } from "node:path";
import type { Readable, Writable } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { fileURLToPath } from "node:url";
import { withoutInteractiveHost } from "./rpc-host.ts";
import { PATH_CONSENT_TITLE } from "./path-consent-fence.ts";
import { gentlePiConfigHome } from "./agent-home.ts";
import { resolveBackgroundSubagentsPolicy } from "./background-subagents-policy.ts";
import { childPackageExtensionArgs } from "./child-package-injection.ts";
import { isExactMcpId, piTruncationSuffix, AGENT_MODE, formatModelRef, parseModelRef, type AgentDefinition, type AgentMode, type ModelRef } from "./agents-config.ts";
import { CHILD_MESSAGE_MAX_BYTES, CHILD_QUERY_MAX_INFLIGHT, CHILD_QUERY_TIMEOUT_ERROR, CHILD_QUERY_TIMEOUT_MS, parseChildFrame, parseChildJobState, validJobSummaries, validChildMessage, validChildQueryId } from "./agents-messaging.ts";
import { CHILD_JOB_KEY, lossMessage, prepareJobCheckpoint, readJobCheckpoint } from "./child-job-checkpoint.ts";
import { saveJobLaunch } from "./agents-history.ts";
import { ChildJobLifecycle } from "./child-job-lifecycle.ts";
import { isFinished, MISSING_TOOLS_NOTE_PREFIX, normalizeRpcEvent, redactedLine, redactedTail, ToolArgumentProgress, TASK_EVENT, TASK_STATUS, THREAD_ITEM, taskLabel, type AgentEndEvent, type AskRequest, type ChildResponseObservation, type TaskRecord, type TaskStore, type TerminalErrorCategory } from "./agents-protocol.ts";
import { WriterSurfaceRegistry, writerSurfaceConflictMessage } from "./writer-surfaces.ts";
import { holdSubagentScratch, releaseSubagentScratch, SUBAGENT_SCRATCH_PREFIX } from "./session-scratch.ts";

// Gentle Agents runner. Every subagent is its own `pi --mode rpc` process:
// the host never runs subagent work on the TUI thread. It writes JSON
// commands, reads JSON lines, applies deltas to the store, answers dialogs,
// and enforces an inactivity watchdog per task.

export interface ChildLike {
	pid?: number;
	connected?: boolean;
	stdin: Writable | null;
	stdout: Readable | null;
	stderr: Readable | null | undefined;
	stdio?: Array<Readable | Writable | null | undefined>;
	kill(signal?: NodeJS.Signals): boolean;
	send?(message: Record<string, unknown>, callback?: (error: Error | null) => void): boolean;
	disconnect?(): void;
	channel?: { unref?(): void };
	on(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
	on(event: "error", listener: (error: Error) => void): unknown;
	on(event: "spawn" | "message" | "disconnect", listener: (...args: unknown[]) => void): unknown;
}

export interface SpawnOptions {
	cwd: string;
	env: NodeJS.ProcessEnv;
	detached?: boolean;
	windowsHide?: boolean;
	stdio?: Array<"pipe" | "ignore" | "inherit" | "ipc">;
}

export type Spawn = (command: string, args: string[], options: SpawnOptions) => ChildLike;

export interface ProcessControl {
	platform: NodeJS.Platform;
	kill(pid: number, signal: NodeJS.Signals | 0): void;
}

export interface PiCommand {
	command: string;
	args: string[];
}

export interface RunnerDeps {
	spawn: Spawn;
	now(): number;
	monotonicNow?(): number;
	schedule(fn: () => void, ms: number): () => void;
	pi: PiCommand;
	resolvePi?(): PiCommand;
	process?: ProcessControl;
	/** Models that recently ran out; the process-wide registry when absent. */
	cooldown?: ModelCooldown;
}

export interface RunnerLimits {
	maxConcurrency: number;
	stallTimeoutMs: number;
	// Longer ceiling used while an announced tool call is in flight. Optional so
	// callers that only bound silence keep the idle budget as the tool ceiling.
	toolStallTimeoutMs?: number;
	// Total run time of a gentle-ai-verify child before it is asked for its verdict (S18); none when absent.
	verifyBudgetMs?: number;
	// Bounded asynchronous cleanup window allowed after settlement before escalating to SIGTERM/SIGKILL.
	cleanupTimeoutMs?: number;
	// One bounded drain granted when agent_settled arrives while a child background job still runs.
	drainTimeoutMs?: number;
}

export interface AskAnswer {
	value?: string;
	confirmed?: boolean;
	cancelled?: boolean;
}

export interface TaskQuery {
	taskId: string;
	requestId: string;
	message: string;
}

export const MAX_CHILD_RESPONSE_OBSERVATIONS = 128;

/** Local producer snapshot only; never native workflow success or export authority.
 * Scope excludes tools, compaction, hidden provider retries and history replay.
 * Each message_end is retained separately; RPC supplies no stable dedupe key.
 * Unsettled shutdown may lose in-flight responses even when droppedResponses is 0.
 */
export interface ChildObservationSnapshot {
	readonly coverage: "final_assistant_messages_only";
	readonly agentSettled: boolean;
	readonly responses: readonly ChildResponseObservation[];
	readonly droppedResponses: number;
}
interface ChildObservationBuffer {
	agentSettled: boolean;
	responses: ChildResponseObservation[];
	droppedResponses: number;
}

export interface RunnerHooks {
	askUser(taskId: string, request: AskRequest, raw: Record<string, unknown>): Promise<AskAnswer>;
	/** Optional immutable snapshot, delivered once at existing finalization.
	 * Undefined when collection was disabled or no child handle was created.
	 * Parent must check task.status AND agentSettled; observations are not success.
	 */
	onFinish?(task: TaskRecord, observations?: ChildObservationSnapshot): void;
	// Accepts a child notification only while the originating parent session is active.
	onNotification?(task: TaskRecord, message: string): boolean | void;
	onQuery?(task: TaskRecord, requestId: string, message: string): boolean | void;
	onQuerySettled?(taskId: string, requestId: string, outcome: "replied" | "expired"): void;
	// Parent-only observation of a paired successful filesystem tool, not prose.
	onSuccessfulMutation?(task: TaskRecord, tool: { toolName: "write" | "edit"; toolCallId: string; path: string; evidence?: SessionChangeEvidence }): void | Promise<void>;
	/** The child moved to the next model of its fallback chain and keeps going. */
	onFallback?(task: TaskRecord, change: { from: string; to: string; category: TerminalErrorCategory; launch?: boolean }): void;
}

export interface TaskRequest {
	agent: AgentDefinition;
	prompt: string;
	label: string | undefined;
	context: string | undefined;
	mode: AgentMode;
	cwd: string;
	parentSessionId: string;
	confirmedWorkspace?: string;
	model: ModelRef | undefined;
	thinking: string | undefined;
	/** Ordered fallbacks for when `model` runs out or keeps failing; only models the user chose. */
	fallbacks?: FallbackChain;
	sessionDir: string;
	jobHistoryDir?: string;
	resumeSessionPath: string | undefined;
	uncollectedJobs?: string[];
	env: NodeJS.ProcessEnv;
	// Active parent MCP tools for dynamic runtime capability expansion (#1686).
	mcpTools?: readonly string[] | string[];
	mcpNamespaces?: ReadonlyMap<string, string>;
	// Host-provided only: the launcher's package injection signal (#1690) or
	// the curated fallback. Never derived from tool input or agent definitions.
	extensionPaths?: string[];
	// Host-computed launch-layer token for the card (#2180): which profile layer
	// supplied `model` (`binding`, `frozen:*`, `pin:*`, `declaration`, `profile`,
	// `definition`, `default`). Same host-only provenance as `extensionPaths`:
	// never derived from tool input or agent definitions.
	modelSource?: string;
	// Same host-only provenance as extensionPaths (#1690).
	noExtensions?: boolean;
	// Parsed `## Allowed edit surfaces` of a bounded writer. While the task is
	// queued or running it claims them in `cwd`; run() rejects an overlapping
	// claim (gentle-shell#1731). Read-only agents leave this unset.
	writerSurfaces?: readonly string[];
	// Canonical worktree root the claim is keyed to; the parent computes it before
	// run() so admission stays synchronous. Defaults to `cwd`.
	writerRoot?: string;
	// Synchronous admission recheck at dequeue, before any OS spawn. Throws fail
	// only this task; unlike onLaunch, it must never persist Changes evidence.
	beforeSpawn?: () => void;
	// Pure identity check after launch preparation and again before the first
	// RPC command. Never register a newly discovered workspace here.
	checkSpawnWorkspace?: () => void;
	// Captures the originating session; invoked only after successful OS spawn.
	onLaunch?: () => void;
	/** Default off. Parent owns policy before opting into bounded local buffering,
	 * and must recheck policy/catalog privacy before recording or forwarding.
	 * This flag does not authorize telemetry export or perform policy subprocesses.
	 */
	collectResponseObservations?: boolean;
	/** Optional parallel preparation after dequeue; never delays OS spawn.
	 * Unready at the first observation checkpoint permanently drops collection. */
	prepareResponseObservations?: () => Promise<boolean>;
	/** Optional synchronous parent-local grant check; never perform I/O here.
	 * Parent checks environment, known revocation and a monotonic expiry against
	 * its fresh native policy grant. False/throw permanently discards this task's
	 * buffer. Checked once ready, on RPC values, and finish; this is not a watcher.
	 * Omission preserves the explicit opt-in producer API, not policy authority.
	 */
	canCollectResponseObservations?: () => boolean;
}

interface ProcessLike {
	execPath: string;
	argv: string[];
	env: NodeJS.ProcessEnv;
	platform?: NodeJS.Platform;
}

interface Pending {
	resolve(value: Record<string, unknown>): void;
	/** The command that produced this reply, so a startup reply is applied synchronously. */
	command?: string;
}

interface PendingQuery {
	cancel: () => void;
	replying: boolean;
	/** When the query expires; the stall watchdog never fires before it. */
	deadline: number;
}

interface PendingReply {
	resolve(value: boolean): void;
}

/** S19: a tool call the child announced and has not ended; bounded, redacted, never persisted. */
export interface RunningTool {
	name: string;
	startedAt: number;
	/** The command (or the arguments) as one redacted line of at most 200 characters. */
	command: string;
	/** The last lines of its partial output, redacted: at most 5 lines and 600 characters. */
	tail: string;
}

interface LiveTask {
	lastAssistant?: AgentEndEvent;
	child: ChildLike;
	sawRunEvent: boolean;
	/** A gentle-ai-verify child: bounded by the verification budget and asked for a verdict before it is stopped (S18). */
	verifier: boolean;
	/** Urgent messages waiting for the aborted run to go idle (S19); while set, that run's aborted end never ends the task. */
	interrupt?: { messages: string[] };
	/** The verifier was already asked for its verdict; the grace timer then owns the stop. */
	verdictDemanded?: boolean;
	/** Cancels the pending verification budget timer, or the verdict grace once it started. */
	cancelVerdict: () => void;
	/** The category of the last failed final response, for the fallback decision. */
	errorCategory?: TerminalErrorCategory;
	loginOnly?: true;
	/** Models this run already used or tried, so a chain never loops. */
	triedModels?: Set<string>;
	/** True once a usable startup identity landed: a concrete model ref, or the explicit model:null known-default. Failed/model-less replies never set it. */
	startupModelResolved?: boolean;
	/** Unusable startup get_state replies seen; bounded by MAX_STARTUP_STATE_ATTEMPTS. */
	startupStateFailures?: number;
	/** Startup identity attempts exhausted without establishing who the inherited model is. */
	startupIdentityExhausted?: boolean;
	/** A fallback switch deferred until the startup identity arrives; see fallBack. */
	fallbackDeferred?: boolean;
	fallbackDeferredInitial?: boolean;
	observations?: ChildObservationBuffer;
	observationGuard?: () => boolean;
	observationPreparation?: () => boolean;
	pending: Map<string, Pending>;
	queries: Map<string, PendingQuery>;
	replies: Map<string, PendingReply>;
	cancelStall: () => void;
	/** True while the armed stall budget was lengthened to cover a pending query. */
	stallCoversQuery?: boolean;
	cancelGrace: () => void;
	processGroup: number | undefined;
	terminal: { status: TaskRecord["status"]; error: string | null } | undefined;
	childExit: number | null | undefined;
	childExitSignal?: string | null;
	instructionsTransportDir?: string;
	/** The child's own TMPDIR, removed when the child ends unless its exit is unconfirmed. */
	scratchDir?: string;
	/** The identity of scratchDir when it was created, so a replaced directory is never reported as it (#3357). */
	scratchIdentity?: { realPath: string; dev: number; ino: number };
	cleanupDeadlineAt: number | undefined;
	jobs: ChildJobLifecycle;
	jobHistoryDir?: string;
	settlements?: number;
	runFailed?: boolean;
	/** One bounded post-settlement drain while the child's background jobs finish (#2266). */
	drain?: { settled: number; status: TaskRecord["status"]; error: string | null; result: string | null; cancel: () => void };
	quarantined: boolean;
	nextId: number;
	ipcClosed: boolean;
	acknowledgedIpcIds: Set<string>;
	acknowledgedIpcOrder: string[];
	mutationStarts: Map<string, { toolName: "write" | "edit"; toolCallId: string; path: string }>;
	// Tool calls the child announced and has not ended yet. A call in flight is
	// live work, so the watchdog gives it the tool ceiling instead of the idle
	// silence budget. Keyed by call id, in announcement order.
	inFlightTools: Map<string, RunningTool>;
	toolCycles?: AgentToolCycles;
	argumentProgress: ToolArgumentProgress;
	// Bounded ring buffer of the child's raw stderr output, capped to the last
	// STDERR_TAIL_MAX characters. Only surfaced on the stall and pre-settle exit
	// terminal paths, never on completed, cancelled, or other failure reasons.
	stderrTail: string;
}

const STDERR_TAIL_MAX = 512;
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
// UTF-8 bytes, not characters: argv size is what kills the child on macOS.
export const MAX_INLINE_INSTRUCTIONS_BYTES = 1000;
const MAX_TRANSPORT_PREFIX_CHARS = 64;
/** Bounded startup get_state identity attempts (initial send plus retries) before an inherited model is declared unidentifiable. */
const MAX_STARTUP_STATE_ATTEMPTS = 3;
const CHILD_MARKER = "GENTLE_PI_AGENTS_CHILD";
const IPC_MARKER = "GENTLE_PI_AGENTS_OWNED_IPC";
/** Forwarded to the child only when a declared `bash_background` admitted its policy (#2266). */
export const CHILD_JOBS_ENV = "GENTLE_PI_AGENTS_CHILD_JOBS";
const PARENT_NOTIFICATION_TOOL = "subagent_parent_message";
const VERIFIER_AGENT = "gentle-ai-verify";
/** The private job tools a child registers once its `bash_background` is admitted (#2266). */
const CHILD_JOB_TOOLS: ReadonlySet<string> = new Set(["bash_background", "job_stop", "job_list"]);
/** What a verifier is told when its total budget runs out (S18). */
export const VERIFY_BUDGET_MESSAGE = "Verification budget exhausted: stop running probes and return your verdict now: what passed, what failed, and the exact checks left unrun.";
/** How long an interrupted verifier has to return its verdict before it is stopped (S18). */
export const VERDICT_GRACE_MS = 3 * 60_000;
const RUNNING_COMMAND_MAX = 200;
const RUNNING_TAIL_LINES = 5;
const RUNNING_TAIL_MAX = 600;
/** The exact --tools list, so the child can report requested names Pi dropped silently (#1690). */
export const REQUESTED_TOOLS_ENV = "GENTLE_PI_AGENTS_REQUESTED_TOOLS";
/** Set only for the package-owned generic agents: the child drops Pi's skills catalog. */
export const CHILD_SKILLS_CATALOG_ENV = "GENTLE_PI_AGENTS_NO_SKILLS_CATALOG";
const DEFAULT_TOOLS: readonly string[] = [];
const TERMINATION_GRACE_MS = 250;
const GROUP_CONFIRM_MS = 25;
const GROUP_CONFIRM_DEADLINE_MS = 1_000;
const QUARANTINE_PROBE_MS = 1_000;
export const DEFAULT_CLEANUP_TIMEOUT_MS = 5_000;
// Fallback for callers without a configured tool budget.
export const DEFAULT_DRAIN_TIMEOUT_MS = 30 * 60_000;
const QUERY_REJECTION_ERRORS = new Set([
	"invalid child IPC frame",
	"invalid child IPC correlation",
	"unsupported child IPC kind",
	"invalid child IPC message",
	"task is not a live owned recipient",
	"task parent cannot accept queries",
	"task parent is not the active host session",
	"duplicate query request",
	"too many pending parent queries",
	CHILD_QUERY_TIMEOUT_ERROR,
	"parent rejected query",
]);
const QUERY_REJECTION = Symbol("query rejection");
// Queries that settled unanswered (expired or closed) stay answerable once as a
// steering message; bounded per task and across tasks.
const CLOSED_QUERIES_PER_TASK = 16;
const CLOSED_QUERY_TASKS = 64;
// A child waiting on its query is not stalled: the watchdog waits for the
// query's own deadline plus this margin, then the normal budget returns.
export const QUERY_STALL_MARGIN_MS = 5_000;

/** What a late answer to a closed query became; see `AgentRunner.replyLate`. */
export type LateReply = "delivered" | "not running" | "too large";

/** The steering text a late answer reaches the child with. */
export function lateQueryAnswer(requestId: string, message: string): string {
	return `Answer to your earlier question (${requestId}; it expired before the reply arrived): ${message}`;
}

function rejectQuery(error: string): never {
	throw { [QUERY_REJECTION]: error };
}

function queryRejection(error: unknown): string {
	if (error && typeof error === "object" && QUERY_REJECTION in error) {
		const value = (error as { [QUERY_REJECTION]?: unknown })[QUERY_REJECTION];
		if (typeof value === "string" && QUERY_REJECTION_ERRORS.has(value)) return value;
	}
	return "parent rejected query";
}

export function formatChildExit(code: number | null | undefined, signal?: string | null): string {
	if (typeof code === "number") return `code ${code}`;
	if (signal) return `signal ${signal}`;
	return `code ${code ?? "unknown"}`;
}

const hostProcess: ProcessControl = { platform: process.platform, kill: (pid, signal) => process.kill(pid, signal) };

/** A saved ID must remain exact even after it disappears from the snapshot. */
function resolveChildTools(tools: readonly string[], activeMcpTools: readonly string[] = [], namespaces?: ReadonlyMap<string, string>) {
	const expanded = new Set<string>();
	const missing = new Set<string>();
	for (const tool of tools) {
		// The packaged YAML deny-all rule is policy, not a Pi tool selector.
		if (tool === '"*": false') continue;
		if (tool !== "mcp" && !tool.startsWith("mcp__")) {
			expanded.add(tool);
			continue;
		}
		const exactOnly = isExactMcpId(tool)
			|| (tool !== "mcp" && activeMcpTools.includes(tool));
		const matched = activeMcpTools.filter(name => {
			// Never pass a glob or a comma-separated list through as an ID.
			if (!/^mcp__[A-Za-z0-9_-]+$/.test(name)) return false;
			// Pi may truncate a registered ID before the namespace delimiter.
			if (tool === "mcp" || name === tool) return true;
			if (exactOnly) return false;
			// Truncation can hide the real delimiter. Check both the registered
			// owner and the bytes Pi could retain, never just a shared prefix.
			const suffix = piTruncationSuffix(name);
			const owner = namespaces?.get(name);
			if (owner !== undefined) {
				if (owner !== tool || !/^mcp__[A-Za-z0-9_]+$/.test(owner)) return false;
				const prefix = owner + "__";
				if (name.startsWith(prefix) && name.length > prefix.length) return true;
				return suffix !== null && prefix.startsWith(name.slice(0, suffix.index));
			}
			// Without metadata, sanitized separators can make two owners look alike.
			const boundary = name.indexOf("__", "mcp__".length);
			return !suffix && boundary > "mcp__".length && boundary + 2 < name.length
				&& name.slice(0, boundary) === tool && !name.includes("__", boundary + 1);
		});
		if (matched.length === 0) missing.add(tool);
		if (matched.length > 0 || tool === "mcp") {
			expanded.add("codemode");
			expanded.add("tool_search");
			for (const name of matched) expanded.add(name);
		}
	}
	if (tools.length > 0) expanded.add(PARENT_NOTIFICATION_TOOL);
	return { tools: [...expanded], missing: [...missing] };
}

export function expandChildTools(tools: readonly string[], activeMcpTools: readonly string[] = []): string[] {
	return resolveChildTools(tools, activeMcpTools).tools;
}

function requestedTools(request: TaskRequest) {
	return resolveChildTools(request.agent.tools.length ? request.agent.tools : DEFAULT_TOOLS, request.mcpTools, request.mcpNamespaces);
}

// Pi keeps MCP registered for nested calls unless --tools includes an MCP ID.
// Block implicit registrations, not CodeMode itself or explicitly named resources.
const MCP_RESOURCES = ["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"];

const WEB_TOOL_NAMES = ["web_enable", "web_search", "source_check", "fetch_content", "get_search_content"];

/** Resolve one already installed, explicitly requested package. Pi's own loader
 * follows its manifest and supplies SDK aliases; no install or ambient discovery. */
function requestedWebPackagePaths(request: TaskRequest): string[] {
	if (!WEB_TOOL_NAMES.every(name => request.agent.tools.includes(name))) return [];
	try {
		let agentDir = request.env.PI_CODING_AGENT_DIR;
		if (!agentDir || /^~(?:$|[/\\])/.test(agentDir)) {
			const home = (process.platform === "win32" ? request.env.USERPROFILE : request.env.HOME) || userInfo().homedir;
			agentDir = agentDir ? agentDir.replace(/^~/, home) : join(home, ".pi", "agent");
		}
		const manager = new DefaultPackageManager({
			cwd: request.cwd,
			agentDir,
			settingsManager: SettingsManager.inMemory(),
		});
		const installed = manager.getInstalledPath("npm:pi-web-access", "user");
		return installed ? [realpathSync(installed)] : [];
	} catch {
		// Missing/incompatible package remains an observable child capability gap.
		return [];
	}
}

// The package-owned generic agents receive the exact skill paths they need in
// the task and read them with `read`, so their children drop Pi's skills
// catalog (extensions/child-context.ts). Identified by name plus the global
// `agents/` directory the package installs into; a project or `subagents/`
// agent reusing a name keeps the catalog.
const NO_SKILLS_CATALOG_AGENTS = new Set(["gentle-ai-worker", "gentle-ai-explore", "gentle-ai-verify"]);

function installedByPackage(agent: TaskRequest["agent"]): boolean {
	return agent.scope === "global" && basename(dirname(agent.filePath)) === "agents" && basename(agent.filePath) === `${agent.name}.md`;
}

function dropsSkillsCatalog(agent: TaskRequest["agent"]): boolean {
	return NO_SKILLS_CATALOG_AGENTS.has(agent.name) && installedByPackage(agent);
}

export function childArguments(request: TaskRequest, instructionsPath?: string): string[] {
	const args = ["--mode", "rpc", "--session-dir", request.sessionDir];
	const extensionPaths = [...new Set(request.extensionPaths ?? [])];
	for (const packagePath of requestedWebPackagePaths(request)) {
		const injected = extensionPaths.some(path => {
			try { return realpathSync(resolve(request.cwd, path)) === packagePath; }
			catch { return false; }
		});
		if (!injected) extensionPaths.push(packagePath);
	}
	args.push(...childPackageExtensionArgs({ noExtensions: request.noExtensions === true, extensionPaths }));
	if (request.resumeSessionPath) args.push("--session", request.resumeSessionPath);
	if (request.model) args.push("--model", request.thinking ? `${formatModelRef(request.model)}:${request.thinking}` : formatModelRef(request.model));
	else if (request.thinking) args.push("--thinking", request.thinking);
	const { tools, missing } = requestedTools(request);
	if (tools.length) args.push("--tools", tools.join(","));
	if ((missing.length || tools.includes("codemode") || tools.includes("tool_search")) && !tools.some(name => name.startsWith("mcp__"))) {
		args.push("--exclude-tools", ["mcp__*", ...MCP_RESOURCES.filter(name => !tools.includes(name))].join(","));
	}
	if (instructionsPath) {
		args.push("--append-system-prompt", instructionsPath);
	} else if (request.agent.instructions.length > 0) {
		args.push("--append-system-prompt", request.agent.instructions);
	}
	return args;
}

/**
 * Resolves the underlying JavaScript entry point targeted by a Windows .cmd or .bat shim.
 *
 * Scans the shim text for referenced .js/.mjs/.cjs files (such as npm or pnpm cmd-shims)
 * or inspects adjacent package metadata without invoking cmd.exe or a shell.
 */
export function resolvePiScriptFromCmd(
	cmdPath: string,
	exists: (path: string) => boolean = existsSync,
	readFile: (path: string) => string = (p) => readFileSync(p, "utf8"),
): string | undefined {
	const baseDir = win32.dirname(cmdPath);
	let text = "";
	try {
		text = readFile(cmdPath);
	} catch {
		text = "";
	}

	if (text) {
		const targetMatch = /^#\s*cmd-shim-target\s*=\s*([^\r\n]+)$/m.exec(text);
		if (targetMatch) {
			const candidate = targetMatch[1].trim();
			const resolved = win32.isAbsolute(candidate) ? candidate : win32.resolve(baseDir, candidate);
			if (exists(resolved)) return resolved;
		}

		const scriptMatches = text.matchAll(/(?:["'])([^"']+\.[cm]?js)(?:["'])|(?:^|\s)((?:%~?dp0|%dp0%)\\?[^\s"']+\.[cm]?js)(?:\s|$)/gi);
		for (const m of scriptMatches) {
			const raw = (m[1] ?? m[2])?.trim();
			if (!raw) continue;
			const stripped = raw.replace(/^(?:%~?dp0|%dp0%)\\?/i, "");
			const candidate = /^(?:%~?dp0|%dp0%)/i.test(raw) || !win32.isAbsolute(stripped)
				? win32.resolve(baseDir, stripped)
				: stripped;
			if (exists(candidate)) return candidate;
		}
	}

	const standardPaths = [
		win32.join(baseDir, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "cli.js"),
		win32.join(baseDir, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js"),
		win32.join(baseDir, "pi-launcher.js"),
		win32.join(baseDir, "dist", "cli.js"),
		win32.join(baseDir, "dist", "bundle", "cli.js"),
	];
	for (const candidate of standardPaths) {
		if (exists(candidate)) return candidate;
	}

	return undefined;
}

/**
 * Searches the Windows PATH and known locations for an installed pi command,
 * resolving .cmd shims to their direct Node script entry points to avoid cmd.exe shell invocation.
 */
export function findWindowsPiCommand(
	proc: ProcessLike = process,
	exists: (path: string) => boolean = existsSync,
	readFile: (path: string) => string = (p) => readFileSync(p, "utf8"),
): PiCommand | undefined {
	const pathEnv = proc.env.Path ?? proc.env.PATH ?? "";
	for (const entry of pathEnv.split(";")) {
		const dir = entry.length >= 2 && entry.startsWith('"') && entry.endsWith('"')
			? entry.slice(1, -1)
			: entry;
		if (!dir) continue;

		const candidateExe = win32.join(dir, "pi.exe");
		if (exists(candidateExe)) {
			return { command: candidateExe, args: [] };
		}

		for (const ext of [".cmd", ".bat"]) {
			const candidateCmd = win32.join(dir, `pi${ext}`);
			if (exists(candidateCmd)) {
				const script = resolvePiScriptFromCmd(candidateCmd, exists, readFile);
				if (script) {
					return { command: proc.execPath, args: [script] };
				}
			}
		}
	}
	return undefined;
}

/**
 * Resolves the pi invocation command for subagent execution.
 *
 * Reuses the running pi CLI entry point while it exists on disk.
 * When the running entry point disappears (e.g. after a package upgrade on Windows),
 * re-resolves the current installation from PATH and returns Node plus the target script
 * so arguments are never passed through an unescaped shell wrapper.
 */
export function piCommand(
	proc: ProcessLike = process,
	exists: (path: string) => boolean = existsSync,
	readFile: (path: string) => string = (p) => readFileSync(p, "utf8"),
): PiCommand {
	const override = proc.env.GENTLE_PI_AGENTS_PI?.trim();
	if (override) {
		const [command, ...args] = override.split(/\s+/);
		if (/\.(?:cmd|bat)$/i.test(command) && exists(command)) {
			const script = resolvePiScriptFromCmd(command, exists, readFile);
			if (script) return { command: proc.execPath, args: [script, ...args] };
		}
		return { command, args };
	}
	const entry = proc.argv[1];
	if (entry && /(^|[\\/])cli\.js$/.test(entry) && exists(entry)) return { command: proc.execPath, args: [entry] };
	const isWin32 = proc.platform !== undefined
		? proc.platform === "win32"
		: (proc === process ? process.platform === "win32" : /^[a-zA-Z]:\\/i.test(proc.execPath) || /\\/.test(proc.execPath));
	if (isWin32) {
		const resolved = findWindowsPiCommand(proc, exists, readFile);
		if (resolved) return resolved;
	}
	return { command: "pi", args: [] };
}

// Only scan the Node option prefix. These Node 24.18 options can take a
// separate value (e.g. --import setup.js); --name=value is already one token.
const nodeValueOptions = new Set([
	"-C", "-e", "-r", "--conditions", "--eval", "--require", "--import", "--loader", "--experimental-loader",
	"--allow-fs-read", "--allow-fs-write", "--build-snapshot-config", "--cpu-prof-dir", "--cpu-prof-interval", "--cpu-prof-name",
	"--diagnostic-dir", "--disable-proto", "--disable-warning", "--dns-result-order", "--env-file", "--env-file-if-exists",
	"--experimental-config-file", "--experimental-sea-config", "--heap-prof-dir", "--heap-prof-interval", "--heap-prof-name",
	"--heapsnapshot-near-heap-limit", "--heapsnapshot-signal", "--icu-data-dir", "--input-type", "--debug-port", "--inspect-port",
	"--inspect-publish-uid", "--localstorage-file", "--max-http-header-size", "--max-old-space-size-percentage",
	"--network-family-autoselection-attempt-timeout", "--openssl-config", "--redirect-warnings", "--report-directory", "--report-dir",
	"--report-filename", "--report-signal", "--run", "--secure-heap", "--secure-heap-min", "--snapshot-blob", "--test-concurrency",
	"--test-coverage-branches", "--test-coverage-exclude", "--test-coverage-functions", "--test-coverage-include", "--test-coverage-lines",
	"--test-global-setup", "--experimental-test-isolation", "--test-isolation", "--test-name-pattern", "--test-random-seed",
	"--test-reporter", "--test-reporter-destination", "--test-rerun-failures", "--test-shard", "--test-skip-pattern", "--test-timeout",
	"--title", "--tls-cipher-list", "--tls-keylog", "--trace-event-categories", "--trace-event-file-pattern", "--trace-require-module",
	"--unhandled-rejections", "--use-largepages", "--v8-pool-size", "--watch-kill-signal", "--watch-path",
]);

function hasNodeCacheTimeout(args: readonly string[]): boolean {
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--" || arg === "-" || !arg.startsWith("-")) break;
		if (/^--wasm[-_]caching[-_]timeout[-_]ms(?:=|$)/.test(arg)) return true;
		if (nodeValueOptions.has(arg)) i++;
	}
	return false;
}

// On Windows x64 Node 24.18.0, UV_HANDLE_CLOSING at immediate RPC exit
// can coincide with Wasm tier-up. Mitigate it by changing only the child
// cache timer; keep tier-up, stdin EOF and normal exit checks intact.
function rpcNodeArgs(pi: PiCommand): string[] {
	if (process.platform !== "win32" || process.arch !== "x64" || process.versions.node !== "24.18.0"
		|| pi.command !== process.execPath || basename(pi.command).toLowerCase() !== "node.exe"
		|| hasNodeCacheTimeout(pi.args)) return pi.args;
	return ["--wasm-caching-timeout-ms=0", ...pi.args];
}

// Never persist an arbitrary event label supplied by a child.
const RPC_EVENT_TYPES = new Set([
	"response", "message_update", "message_end", "turn_end", "agent_end", "agent_settled",
	"tool_execution_start", "tool_execution_update", "tool_execution_end", "extension_ui_request",
	"auto_retry_start", "extension_error",
]);

// Allow multi-MiB tool results and agent_end snapshots, but bound each
// child's unfinished frame. Count wire bytes before LF (including any CR).
const MAX_RPC_LINE_BYTES = 16 * 1024 * 1024;

class RpcLineTooLongError extends RangeError {
	constructor(reason = "") {
		super("RPC line exceeds " + MAX_RPC_LINE_BYTES + " bytes" + reason);
		this.name = "RpcLineTooLongError";
	}
}

function snapshotCandidate(raw: Record<string, unknown>, previous?: AgentEndEvent): AgentEndEvent | undefined {
	switch (raw.type) {
		case "message_end": {
			const message = raw.message as Record<string, unknown> | undefined;
			if (message?.role !== "assistant" || typeof message.stopReason !== "string"
				|| !["stop", "length", "error", "aborted"].includes(message.stopReason)) return;
			const [end] = normalizeRpcEvent({ type: "agent_end", messages: [message] });
			if (end?.type !== TASK_EVENT.AGENT_END || end.outcome === "empty") return;
			// Detach string slices from the potentially much larger source frame.
			return structuredClone(end);
		}
		case "auto_retry_end":
			// Pi announces retry success after the new assistant message_end.
			return raw.success === true && previous?.outcome === "success" ? previous : undefined;
		case "agent_start": case "turn_start": case "message_start": case "message_update":
		case "auto_retry_start": case "agent_end": case "agent_settled":
			return;
		default:
			return typeof raw.type === "string" ? previous : undefined;
	}
}

// Only Pi's compact aggregate has a redundant terminal message. Match its
// envelope on the wire; never decode a discarded transcript or its images.
const SNAPSHOT_PREFIX = Buffer.from('{"type":"agent_end","messages":[{');
const RETRY_END = Buffer.from(',"willRetry":true}');
const SNAPSHOT_ENDS = [Buffer.from('}'), RETRY_END, Buffer.from(',"willRetry":false}')];
const SNAPSHOT_TAIL = Math.max(...SNAPSHOT_ENDS.map(end => end.length)) + 1; // optional CR

// Scan compact JSON once, without materializing strings or building a tree.
// Only the actual end of messages can introduce the optional retry field.
class SnapshotDrain {
	private readonly closers = ["]", "}"]; // already opened by SNAPSHOT_PREFIX
	private expect: "firstKey" | "key" | "colon" | "firstValue" | "value" | "separator" = "firstKey";
	private quoted = false;
	private escaped = false;
	private unicode = 0;
	private primitive = "";
	private readonly tail = Buffer.alloc(SNAPSHOT_TAIL);
	private used = 0;

	push(bytes: Buffer, start: number, end: number): boolean {
		for (let i = start; i < end; i++) {
			const byte = bytes[i];
			if (!this.closers.length) {
				if (this.used === this.tail.length) return false;
				this.tail[this.used++] = byte;
			} else if (this.quoted) {
				if (this.unicode) {
					if (!/[0-9a-fA-F]/.test(String.fromCharCode(byte))) return false;
					this.unicode--;
				} else if (this.escaped) {
					this.escaped = false;
					if (byte === 117) this.unicode = 4; // \u
					else if (!'"\\/bfnrt'.includes(String.fromCharCode(byte))) return false;
				} else if (byte === 92) this.escaped = true;
				else if (byte === 34) this.quoted = false;
				else if (byte < 32) return false;
			} else if (!this.structure(String.fromCharCode(byte))) return false;
		}
		return true;
	}

	private structure(char: string): boolean {
		const close = this.closers.at(-1);
		if (this.primitive) {
			if (char !== "," && char !== close) return this.appendPrimitive(char);
			if (!/^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)$/.test(this.primitive)) return false;
			this.primitive = "";
		}
		if (char === close && (this.expect === "separator" || this.expect === "firstKey" || this.expect === "firstValue")) {
			this.closers.pop();
			this.expect = "separator";
			return true;
		}
		switch (this.expect) {
			case "separator":
				if (char !== ",") return false;
				this.expect = close === "}" ? "key" : "value";
				return true;
			case "firstKey": case "key":
				if (char !== '"') return false;
				this.quoted = true;
				this.expect = "colon";
				return true;
			case "colon":
				this.expect = "value";
				return char === ":";
			case "firstValue": case "value":
				if (this.closers.length === 1 && char !== "{") return false;
				if (char === "{" || char === "[") {
					if (this.closers.length >= 512) return false;
					this.closers.push(char === "{" ? "}" : "]");
					this.expect = char === "{" ? "firstKey" : "firstValue";
					return true;
				}
				this.expect = "separator";
				if (char !== '"') return this.appendPrimitive(char);
				this.quoted = true;
				return true;
		}
	}

	private appendPrimitive(char: string): boolean {
		// Compact JSON.stringify numbers, booleans and null all fit in 32 bytes.
		if (this.primitive.length >= 32) return false;
		this.primitive += char;
		return true;
	}

	ending(): Buffer | undefined {
		if (this.closers.length) return;
		const tail = this.tail.subarray(0, this.tail[this.used - 1] === 13 ? this.used - 1 : this.used);
		return SNAPSHOT_ENDS.find(end => tail.equals(end));
	}
}

interface SnapshotRecovery {
	invalid(): void;
	omitted(willRetry: boolean): void;
}

// RPC framing is strict JSONL: LF only, optional CR. Lines that do not parse
// are dropped (pi's own parse errors arrive as responses anyway).
export class JsonLines {
	private pending = Buffer.alloc(0);
	private used = 0;
	private failed = false;
	private highSurrogate = "";
	private readonly onValue: (value: unknown) => void;

	private readonly recovery?: SnapshotRecovery;
	private draining?: SnapshotDrain;

	constructor(onValue: (value: unknown) => void, recovery?: SnapshotRecovery) {
		this.recovery = recovery;
		this.onValue = onValue;
	}

	push(chunk: string | Buffer): void {
		if (this.failed) return;
		// String callers can split a surrogate pair; stdout supplies raw bytes.
		if (typeof chunk === "string") {
			const text = this.highSurrogate + chunk;
			const last = text.charCodeAt(text.length - 1);
			this.highSurrogate = last >= 0xd800 && last <= 0xdbff ? String.fromCharCode(last) : "";
			chunk = Buffer.from(this.highSurrogate ? text.slice(0, -1) : text);
		} else if (this.highSurrogate) {
			this.highSurrogate = "";
			this.consume(Buffer.from("\ufffd"));
		}
		this.consume(chunk);
	}

	private consume(chunk: Buffer): void {
		for (let start = 0; start < chunk.length;) {
			const lf = chunk.indexOf(10, start);
			const end = lf < 0 ? chunk.length : lf;
			const size = this.used + end - start;
			if (this.draining || size > MAX_RPC_LINE_BYTES) {
				if (!this.draining) {
					if (!this.recovery) this.fail();
					const prefix = Buffer.concat([this.pending.subarray(0, this.used), chunk.subarray(start, end)], SNAPSHOT_PREFIX.length);
					if (!prefix.equals(SNAPSHOT_PREFIX)) this.fail();
					this.draining = new SnapshotDrain();
					if (!this.draining.push(this.pending, SNAPSHOT_PREFIX.length, this.used)) this.fail(": incomplete agent_end snapshot");
					start += Math.max(0, SNAPSHOT_PREFIX.length - this.used);
					this.pending = Buffer.alloc(0);
					this.used = 0;
				}
				if (!this.draining.push(chunk, start, end)) this.fail(": incomplete agent_end snapshot");
				if (lf < 0) return;
				const ending = this.draining.ending();
				if (!ending) {
					this.fail(": incomplete agent_end snapshot");
				}
				this.draining = undefined;
				this.recovery!.omitted(ending === RETRY_END);
				start = lf + 1;
				continue;
			}

			let line: string;
			if (lf >= 0 && !this.used) {
				line = chunk.toString("utf8", start, end);
			} else {
				this.append(chunk, start, end);
				if (lf < 0) return;
				line = this.pending.toString("utf8", 0, size);
				this.used = 0;
				if (this.pending.length > 64 * 1024) this.pending = Buffer.alloc(0);
			}
			start = lf + 1;
			if (line.endsWith("\r")) line = line.slice(0, -1);
			if (!line) continue;
			let value: unknown;
			try {
				value = JSON.parse(line);
			} catch (error) {
				if (error instanceof SyntaxError) {
					this.recovery?.invalid();
					continue;
				}
				throw error;
			}
			this.onValue(value);
		}
	}

	private fail(reason?: string): never {
		this.failed = true;
		this.pending = Buffer.alloc(0);
		throw new RpcLineTooLongError(reason);
	}

	// Grow geometrically; never retain a view of a larger input chunk.
	private append(chunk: Buffer, start: number, end: number): void {
		const size = this.used + end - start;
		if (size > this.pending.length) {
			const capacity = Math.max(size, this.pending.length * 2, 4096);
			const next = Buffer.allocUnsafe(Math.min(MAX_RPC_LINE_BYTES, capacity));
			this.pending.copy(next, 0, 0, this.used);
			this.pending = next;
		}
		chunk.copy(this.pending, this.used, start, end);
		this.used = size;
	}
}

// An empty list records a settlement loss without identities. Never relax
// the stricter IPC validator or trust malformed summaries from task history.
function continuationJobs(request: TaskRequest): string[] | undefined {
	const jobs = request.uncollectedJobs;
	if (!request.resumeSessionPath || !Array.isArray(jobs)) return undefined;
	return jobs.length === 0 || validJobSummaries(jobs) ? jobs : undefined;
}

export function promptText(request: TaskRequest): string {
	const prompt = request.context ? `${request.prompt}\n\n## Context\n${request.context}` : request.prompt;
	const jobs = continuationJobs(request);
	if (!jobs) return prompt;
	const detail = jobs.length ? `for ${jobs.join(", ")}` : "for background work (job IDs unavailable)";
	return `${prompt}\n\nPrevious session: output not collected ${detail}. These jobs cannot be reattached. The scratch directory is new; do not poll old logs or job IDs. Check for remaining effects before retrying.`;
}

export class AgentRunner {
	private readonly store: TaskStore;
	private readonly limits: RunnerLimits;
	private readonly deps: RunnerDeps;
	private readonly hooks: RunnerHooks;
	private readonly processControl: ProcessControl;
	private readonly queue: Array<{ task: TaskRecord; request: TaskRequest }> = [];
	private readonly live = new Map<string, LiveTask>();
	private readonly warnedImplicitMcp = new Set<string>();
	private readonly waiters = new Map<string, Array<(task: TaskRecord) => void>>();
	private readonly queryWaiters = new Map<string, Array<(query: TaskQuery | undefined) => void>>();
	private readonly firstQueries = new Map<string, TaskQuery>();
	private readonly closedQueries = new Map<string, string[]>();
	private readonly writers = new WriterSurfaceRegistry();
	private counter = 0;

	constructor(store: TaskStore, limits: RunnerLimits, deps: RunnerDeps, hooks: RunnerHooks) {
		this.store = store;
		this.limits = limits;
		this.deps = deps;
		this.hooks = hooks;
		this.processControl = deps.process ?? hostProcess;
	}

	private createTask(request: TaskRequest): TaskRecord {
		const now = this.deps.now();
		this.counter += 1;
		const inherited = continuationJobs(request);
		const task: TaskRecord = {
			id: `${now.toString(36)}-${this.counter.toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
			agent: request.agent.name,
			mode: request.mode,
			prompt: request.prompt,
			label: taskLabel(request.prompt, request.label),
			explicitLabel: taskLabel("", request.label) || undefined,
			cwd: request.cwd,
			parentSessionId: request.parentSessionId,
			...(request.confirmedWorkspace === undefined ? {} : { confirmedWorkspace: request.confirmedWorkspace }),
			status: TASK_STATUS.QUEUED,
			createdAt: now,
			startedAt: null,
			endedAt: null,
			model: formatModelRef(request.model),
			// Copied, never recomputed: the layer token was resolved once at the seam (#2180).
			...(request.modelSource === undefined ? {} : { modelSource: request.modelSource }),
			thinking: request.thinking,
			sessionPath: request.resumeSessionPath ?? null,
			...(inherited && { uncollectedJobs: [...inherited] }),
			error: null,
			result: null,
			lastStep: "queued",
			lastActivityAt: now,
			turns: 0,
			toolCalls: 0,
			tokens: 0,
			cost: 0,
		};
		this.store.add(task);
		return task;
	}

	// Check and claim happen in this one synchronous call, so two launches can
	// never both pass admission for overlapping surfaces; finish() releases.
	run(request: TaskRequest): TaskRecord {
		if (request.writerSurfaces) {
			const conflicts = this.writers.conflicts(request.writerRoot ?? request.cwd, request.writerSurfaces);
			if (conflicts.length) throw new Error(writerSurfaceConflictMessage(conflicts));
		}
		const task = this.createTask(request);
		if (request.writerSurfaces) this.writers.claim(task.id, request.writerRoot ?? request.cwd, request.writerSurfaces);
		this.queue.push({ task, request });
		queueMicrotask(() => this.pump());
		return task;
	}

	/**
	 * The scratch directory assigned to a live task of this runner, never
	 * persisted (#3357). Undefined when the task is not live here; the path only
	 * while it is still the very directory created at launch.
	 */
	liveScratch(id: string): { path: string } | { unavailable: string } | undefined {
		const live = this.live.get(id);
		const task = this.store.get(id);
		if (!live || live.terminal || !task || isFinished(task.status)) return undefined;
		if (!live.scratchDir) return { unavailable: "no scratch directory was allocated for this task" };
		if (!live.scratchIdentity) return { unavailable: "the scratch directory identity was not recorded at launch" };
		let current: { realPath: string; dev: number; ino: number; directory: boolean };
		try {
			const stat = statSync(live.scratchDir);
			current = { realPath: realpathSync(live.scratchDir), dev: stat.dev, ino: stat.ino, directory: stat.isDirectory() };
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return { unavailable: "the scratch directory was removed" };
			return { unavailable: `the scratch directory cannot be checked: ${(error as NodeJS.ErrnoException).code ?? "error"}` };
		}
		const original = live.scratchIdentity;
		if (!current.directory || current.dev !== original.dev || current.ino !== original.ino || current.realPath !== original.realPath) return { unavailable: "the scratch directory was replaced after launch" };
		return { path: live.scratchDir };
	}

	waitFor(id: string): Promise<TaskRecord> {
		const current = this.store.get(id);
		if (!current) return Promise.reject(new Error(`no task ${id}`));
		if (isFinished(current.status)) return Promise.resolve(current);
		return new Promise((resolve) => {
			const list = this.waiters.get(id) ?? [];
			list.push(resolve);
			this.waiters.set(id, list);
		});
	}

	waitForQuery(id: string): Promise<TaskQuery | undefined> {
		const current = this.store.get(id);
		if (!current || isFinished(current.status)) return Promise.resolve(undefined);
		const first = this.firstQueries.get(id);
		if (first) return Promise.resolve(first);
		return new Promise((resolve) => {
			const list = this.queryWaiters.get(id) ?? [];
			list.push(resolve);
			this.queryWaiters.set(id, list);
		});
	}

	async reply(id: string, requestId: string, message: string, parentSessionId: string): Promise<boolean> {
		const task = this.store.get(id);
		const live = this.live.get(id);
		if (!task || !live || live.terminal || task.parentSessionId !== parentSessionId || !validChildMessage(message)) return false;
		const query = live.queries.get(requestId);
		if (!query || query.replying) return false;
		query.replying = true;
		const accepted = await this.sendReply(live, requestId, { id: requestId, kind: "reply", message });
		if (live.queries.get(requestId) === query) {
			query.cancel();
			live.queries.delete(requestId);
			this.hooks.onQuerySettled?.(id, requestId, "replied");
			this.restoreStall(id, live);
		}
		return accepted;
	}

	/** A reply to a query that settled unanswered: delivered once through `steer`
	 * while the task runs; otherwise reported as not running. Undefined when the
	 * request was never a closed query of this owner, or was already answered. */
	replyLate(id: string, requestId: string, message: string, parentSessionId: string): LateReply | undefined {
		const task = this.store.get(id);
		const closed = this.closedQueries.get(id);
		if (!task || task.parentSessionId !== parentSessionId || !closed?.includes(requestId)) return undefined;
		// Too large is reported, not consumed: a shorter answer can still go.
		if (Buffer.byteLength(message, "utf8") > CHILD_MESSAGE_MAX_BYTES) return "too large";
		if (!validChildMessage(message)) return undefined;
		closed.splice(closed.indexOf(requestId), 1);
		const live = this.live.get(id);
		if (!live || live.terminal || isFinished(task.status)) return "not running";
		return this.steer(id, lateQueryAnswer(requestId, message)) ? "delivered" : "not running";
	}

	private recordClosedQuery(taskId: string, requestId: string): void {
		const closed = this.closedQueries.get(taskId) ?? [];
		this.closedQueries.delete(taskId);
		this.closedQueries.set(taskId, [...closed.filter((id) => id !== requestId), requestId].slice(-CLOSED_QUERIES_PER_TASK));
		if (this.closedQueries.size > CLOSED_QUERY_TASKS) this.closedQueries.delete(this.closedQueries.keys().next().value!);
	}

	cancel(id: string, reason = "cancelled"): boolean {
		const queued = this.queue.findIndex((entry) => entry.task.id === id);
		if (queued >= 0) {
			this.queue.splice(queued, 1);
			this.finish(id, TASK_STATUS.CANCELLED, `${reason} before start`);
			return true;
		}
		if (!this.live.has(id)) return false;
		this.requestStop(id, TASK_STATUS.CANCELLED, reason, true);
		return true;
	}

	/** Parent-known revocation clears buffered metadata immediately, including
	 * during an idle provider call. No task/store/status mutation. */
	discardResponseObservations(id: string): void {
		const live = this.live.get(id);
		if (live) { live.observations = undefined; live.observationGuard = undefined; }
	}

	cancelAll(reason = "cancelled"): number {
		const ids = [...this.queue.map((entry) => entry.task.id), ...this.live.keys()];
		return ids.filter((id) => this.cancel(id, reason)).length;
	}

	steer(id: string, message: string): boolean {
		if (!this.live.has(id)) return false;
		void this.send(id, { type: "steer", message });
		this.store.apply(id, { type: TASK_EVENT.NOTE, text: `steered: ${message}` }, this.deps.now());
		return true;
	}

	/**
	 * An urgent message (S19). Pi's `steer` waits for the running tool, so with a
	 * tool in flight the run is aborted (Pi aborts its tools too) and the message
	 * becomes the child's next prompt once it is idle; that abort never ends the
	 * task. Without a tool in flight the message is steered. Undefined when the
	 * task is not running here.
	 */
	interrupt(id: string, message: string): "interrupted" | "steered" | undefined {
		const live = this.live.get(id);
		const task = this.store.get(id);
		if (!live || live.terminal || !task || isFinished(task.status)) return undefined;
		if (live.interrupt) {
			live.interrupt.messages.push(message);
			return "interrupted";
		}
		const tool = live.inFlightTools.values().next().value;
		if (!tool) return this.steer(id, message) ? "steered" : undefined;
		const interrupt = { messages: [message] };
		live.interrupt = interrupt;
		this.store.apply(id, { type: TASK_EVENT.NOTE, text: `interrupted ${tool.name} to deliver an urgent message` }, this.deps.now());
		// Pi answers `abort` only once the run is idle, after its agent_end and agent_settled.
		void this.send(id, { type: "abort" }).then((response) => {
			if (this.live.get(id) !== live || live.terminal || live.interrupt !== interrupt) return;
			live.interrupt = undefined;
			live.lastAssistant = undefined;
			const text = interrupt.messages.join("\n\n");
			if (response.success === false) {
				this.steer(id, text);
				return;
			}
			void this.send(id, { type: "prompt", message: text }).then((prompted) => {
				if (prompted.success === false) this.requestStop(id, TASK_STATUS.FAILED, `could not deliver an urgent message: ${String(prompted.error ?? "prompt rejected")}`);
			});
		});
		return "interrupted";
	}

	/** S19: the oldest tool call still in flight in a live task of this runner. */
	runningTool(id: string): RunningTool | undefined {
		const live = this.live.get(id);
		if (!live || live.terminal) return undefined;
		const tool = live.inFlightTools.values().next().value;
		return tool ? { ...tool } : undefined;
	}

	/**
	 * S18: asks the verifier for its verdict instead of killing it silently, then
	 * stops it after a grace, keeping its last answer text as the result.
	 */
	private demandVerdict(id: string, live: LiveTask, message: string, reason: string): void {
		live.verdictDemanded = true;
		live.cancelVerdict();
		this.interrupt(id, message);
		live.cancelVerdict = this.deps.schedule(() => {
			if (this.live.get(id) !== live || live.terminal) return;
			if (!this.store.get(id)?.result) {
				const answer = this.store.thread(id).items.findLast((item) => item.kind === THREAD_ITEM.TEXT);
				if (answer?.kind === THREAD_ITEM.TEXT) this.store.update(id, { result: answer.text });
			}
			this.requestStop(id, TASK_STATUS.TIMED_OUT, reason);
		}, VERDICT_GRACE_MS);
	}

	private pump(): void {
		while (this.live.size < this.limits.maxConcurrency && this.queue.length > 0) {
			const entry = this.queue.shift();
			if (!entry) continue;
			const { task, request } = entry;
			this.launch(task.id, request);
		}
	}

	// A child that cannot start (missing pi, bad cwd) fails only its task:
	// spawn exceptions and process errors settle without uncaught host errors.
	private launch(id: string, request: TaskRequest): void {
		try { request.beforeSpawn?.(); }
		catch (error) {
			this.store.update(id, { status: TASK_STATUS.RUNNING, startedAt: this.deps.now(), lastStep: "starting" });
			this.finish(id, TASK_STATUS.FAILED, `could not start pi: ${error instanceof Error ? error.message : String(error)}`);
			return;
		}
		const detached = this.processControl.platform !== "win32";
		// Subagent children are always headless: strip the desktop app's
		// interactive-host signal even if it leaked into `request.env`, so a
		// child spawned from an interactive RPC host never mistakes itself for
		// one (`lib/rpc-host.ts`).
		const env = withoutInteractiveHost({
			...request.env,
			[CHILD_MARKER]: "1",
			[IPC_MARKER]: `${this.deps.now()}-${Math.random().toString(36).slice(2)}`,
		});
		// Do not forward stale legacy child selection or authorization.
		delete env.GENTLE_PI_SDD_REMEDIATION_PLAN;
		delete env.GENTLE_PI_RESEARCH_SELECTION;
		if (request.agent.name === VERIFIER_AGENT) {
			env.GENTLE_PI_VERIFIER_PREPARER = fileURLToPath(new URL("../scripts/prepare-verifier.mjs", import.meta.url));
			env.GENTLE_PI_VERIFIER_PROBE_RUNNER = fileURLToPath(new URL("../scripts/run-probe.mjs", import.meta.url));
		} else {
			delete env.GENTLE_PI_VERIFIER_PREPARER;
			delete env.GENTLE_PI_VERIFIER_PROBE_RUNNER;
		}
		delete env[CHILD_JOBS_ENV];
		delete env[CHILD_JOB_KEY];
		if (request.agent.tools.includes("bash_background")) {
			const policy = resolveBackgroundSubagentsPolicy(request.cwd, { env: request.env, gentlePiConfigHome: gentlePiConfigHome(request.env) });
			if (policy.policy === "on") {
				// Admission passed: the child registers its own private job tools and is
				// trusted to report job state for the settlement drain.
				env[CHILD_JOBS_ENV] = "1";
			} else if (request.agent.name === VERIFIER_AGENT && installedByPackage(request.agent) && request.agent.tools.some((tool) => !CHILD_JOB_TOOLS.has(tool))) {
				// The packaged verifier still runs without its job tools: its prompt
				// reports every server-dependent probe unverified with its command.
				// An empty remainder fails below instead: no --tools would give the
				// child Pi's default tools (edit, write), not an allowlist.
				request = { ...request, agent: { ...request.agent, tools: request.agent.tools.filter((tool) => !CHILD_JOB_TOOLS.has(tool)) } };
			} else {
				const file = policy.source === "global_file" ? policy.globalFile : policy.projectFile;
				this.store.update(id, { status: TASK_STATUS.RUNNING, startedAt: this.deps.now(), lastStep: "starting" });
				this.finish(id, TASK_STATUS.FAILED, `could not start pi: explicit tool bash_background requires background-subagents policy on. Set ${file} to {"schema":"gentle-pi.background-subagents/v1","policy":"on"}; inspect or change policy with /gentle:background-subagents enable|disable|status.`);
				return;
			}
		}
		const { tools, missing } = requestedTools(request);
		if (tools.length) env[REQUESTED_TOOLS_ENV] = tools.join(",");
		else delete env[REQUESTED_TOOLS_ENV];
		if (dropsSkillsCatalog(request.agent)) env[CHILD_SKILLS_CATALOG_ENV] = "1";
		else delete env[CHILD_SKILLS_CATALOG_ENV];
		let instructionsTransportDir: string | undefined;
		let instructionsTransportPath: string | undefined;
		if (Buffer.byteLength(request.agent.instructions, "utf8") > MAX_INLINE_INSTRUCTIONS_BYTES) {
			try {
				const prefix = (request.agent.name || "instructions").replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, MAX_TRANSPORT_PREFIX_CHARS);
				instructionsTransportDir = mkdtempSync(join(tmpdir(), `gentle-pi-subagent-${prefix}-`));
				try { chmodSync(instructionsTransportDir, DIR_MODE); } catch { /* best effort */ }
				instructionsTransportPath = join(instructionsTransportDir, "instructions.md");
				writeFileSync(instructionsTransportPath, request.agent.instructions, { mode: FILE_MODE, encoding: "utf8" });
				try { chmodSync(instructionsTransportPath, FILE_MODE); } catch { /* best effort */ }
			} catch (error) {
				if (instructionsTransportDir) {
					try { rmSync(instructionsTransportDir, { recursive: true, force: true }); } catch { /* best effort */ }
				}
				this.store.update(id, { status: TASK_STATUS.RUNNING, startedAt: this.deps.now(), lastStep: "starting" });
				this.finish(id, TASK_STATUS.FAILED, `could not write agent instructions: ${error instanceof Error ? error.message : String(error)}`);
				return;
			}
		}
		// Harness roadmap T3: scratch the child makes with mktemp lands in its own
		// TMPDIR, under the inherited one, so the runtime removes it at the end
		// instead of asking the parent. Best effort: without it the child keeps
		// the inherited TMPDIR.
		let scratchDir: string | undefined;
		let scratchIdentity: LiveTask["scratchIdentity"];
		try {
			const inherited = request.env.TMPDIR?.trim();
			// A relative TMPDIR would resolve against this process, not the child cwd.
			// A short name and no real path: socket paths under TMPDIR are capped near 104 bytes.
			scratchDir = mkdtempSync(join(inherited && isAbsolute(inherited) ? inherited : tmpdir(), SUBAGENT_SCRATCH_PREFIX));
			// Session shutdown keeps it while it is held (extensions/session-scratch.ts).
			holdSubagentScratch(scratchDir);
			try { chmodSync(scratchDir, DIR_MODE); } catch { /* best effort */ }
			env.TMPDIR = scratchDir;
			if (this.processControl.platform === "win32") { env.TMP = scratchDir; env.TEMP = scratchDir; }
			try {
				const created = statSync(scratchDir);
				scratchIdentity = { realPath: realpathSync(scratchDir), dev: created.dev, ino: created.ino };
			} catch { /* Without an identity the assignment is reported unavailable, never guessed. */ }
		} catch { scratchDir = undefined; }
		if (request.agent.name === VERIFIER_AGENT) {
			// A default for local stdio servers, not an override of server env or CLI flags.
			if (scratchDir && scratchIdentity) env.PLAYWRIGHT_MCP_OUTPUT_DIR = join(scratchDir, ".playwright-mcp");
			else delete env.PLAYWRIGHT_MCP_OUTPUT_DIR;
		}
		let child: ChildLike;
		const launch = this.launchRequest(id, request);
		const jobHistoryDir = env[CHILD_JOBS_ENV] ? request.jobHistoryDir : undefined;
		try {
			const pi = this.deps.resolvePi?.() ?? this.deps.pi;
			const args = [...rpcNodeArgs(pi), ...childArguments(launch.request, instructionsTransportPath)];
			request.checkSpawnWorkspace?.();
			if (jobHistoryDir) {
				const task = this.store.get(id)!;
				saveJobLaunch(jobHistoryDir, task, this.store.thread(id));
				env[CHILD_JOB_KEY] = prepareJobCheckpoint(jobHistoryDir, task);
			}
			child = this.deps.spawn(pi.command, args, {
				cwd: request.cwd,
				env,
				detached,
				windowsHide: true,
				stdio: ["pipe", "pipe", "pipe", "ipc"],
			});
		} catch (error) {
			for (const dir of [instructionsTransportDir, scratchDir]) {
				if (dir) try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
			}
			if (scratchDir) releaseSubagentScratch(scratchDir);
			this.store.update(id, { status: TASK_STATUS.RUNNING, startedAt: this.deps.now(), lastStep: "starting" });
			this.finish(id, TASK_STATUS.FAILED, `could not start pi: ${error instanceof Error ? error.message : String(error)}`);
			return;
		}
		launch.announce?.();
		const processGroup = detached && typeof child.pid === "number" && child.pid > 0 ? child.pid : undefined;
		const live: LiveTask = { child, jobHistoryDir, jobs: new ChildJobLifecycle(), sawRunEvent: false, verifier: request.agent.name === VERIFIER_AGENT, cancelVerdict: () => {}, mutationStarts: new Map(), inFlightTools: new Map(), argumentProgress: new ToolArgumentProgress(), pending: new Map(), queries: new Map(), replies: new Map(), cancelStall: () => {}, cancelGrace: () => {}, processGroup, terminal: undefined, childExit: undefined, childExitSignal: undefined, instructionsTransportDir, scratchDir, scratchIdentity, cleanupDeadlineAt: undefined, quarantined: false, nextId: 0, ipcClosed: false, acknowledgedIpcIds: new Set(), acknowledgedIpcOrder: [], stderrTail: "" };
		if (request.mode === AGENT_MODE.BACKGROUND) live.toolCycles = new AgentToolCycles();
		if (request.prepareResponseObservations) {
			let ready = false;
			live.observationPreparation = () => ready;
			void Promise.resolve().then(() => this.live.get(id) === live && !live.terminal
				? request.prepareResponseObservations!() : false).then(allowed => { ready = allowed === true; }).catch(() => {});
		}
		if (request.collectResponseObservations === true || request.prepareResponseObservations) {
			live.observationGuard = request.canCollectResponseObservations;
			live.observations = { agentSettled: false, responses: [], droppedResponses: 0 };
			if (!request.prepareResponseObservations) this.checkObservationGrant(live);
		}
		this.live.set(id, live);
		this.store.update(id, { status: TASK_STATUS.RUNNING, startedAt: this.deps.now(), lastStep: "starting" });
		if (missing.length) {
			this.store.apply(id, { type: TASK_EVENT.NOTE, text: MISSING_TOOLS_NOTE_PREFIX + " " + missing.join(", ") }, this.deps.now());
		}
		const { name, tools: declared } = request.agent;
		if (request.mcpTools?.length && !this.warnedImplicitMcp.has(name)
			&& (declared.includes("codemode") || declared.includes("tool_search"))
			&& !declared.some(tool => tool === "mcp" || tool.startsWith("mcp__"))) {
			this.warnedImplicitMcp.add(name);
			this.store.apply(id, {
				type: TASK_EVENT.NOTE,
				text: `Agent ${JSON.stringify(name)}: codemode and tool_search no longer grant implicit MCP access. Add only the required registered ID (mcp__server__tool) to this agent in .pi/gentle-ai/tools.json (project) or tools.json in the Gentle AI config home (global).`,
			}, this.deps.now());
		}
		child.channel?.unref?.();
		child.on("error", (error) => this.childError(id, error));
		child.on("message", (value) => this.receiveChildMessage(id, value));
		child.on("disconnect", () => this.closeIpc(live));
		let announced = false;
		child.on("spawn", () => {
			if (announced || this.live.get(id) !== live || live.terminal) return;
			announced = true;
			try { request.onLaunch?.(); }
			catch (error) { this.requestStop(id, TASK_STATUS.FAILED, `could not register launched worktree: ${error instanceof Error ? error.message : String(error)}`); }
		});
		child.on("exit", (code, signal) => this.exited(id, code, signal));
		if (!child.stdin || !child.stdout) {
			this.requestStop(id, TASK_STATUS.FAILED, "could not start pi: missing RPC streams");
			return;
		}
		child.stdin.on("error", () => {});
		this.armStall(id, live);
		const budget = this.limits.verifyBudgetMs;
		if (live.verifier && budget) {
			live.cancelVerdict = this.deps.schedule(() => {
				if (this.live.get(id) !== live || live.terminal || live.verdictDemanded) return;
				this.demandVerdict(id, live, VERIFY_BUDGET_MESSAGE, `verification budget of ${Math.round(budget / 60_000)} min exhausted; no verdict ${VERDICT_GRACE_MS / 60_000} min after asking for one`);
			}, budget);
		}
		const rpc = { stage: "frame" };
		let failedEvent = "unknown";
		const receive = (value: unknown, recovered?: AgentEndEvent) => {
			try {
				this.receive(id, request, value, rpc, recovered);
				rpc.stage = "frame";
			} catch (error) {
				const type = (value as { type?: unknown } | null)?.type;
				if (typeof type === "string" && RPC_EVENT_TYPES.has(type)) failedEvent = type;
				throw error;
			}
		};
		const lines = new JsonLines(receive, {
			invalid: () => { live.lastAssistant = undefined; },
			omitted: (willRetry) => {
				if (live.terminal || this.live.get(id) !== live) return;
				if (!live.lastAssistant || (willRetry && live.lastAssistant.outcome === "success")) {
					throw new RpcLineTooLongError(": no usable assistant message_end for agent_end");
				}
				receive({ type: "agent_end" }, live.lastAssistant);
			},
		});
		child.stdout.on("data", (chunk: Buffer) => {
			if (live.terminal || this.live.get(id) !== live) return;
			try {
				lines.push(chunk);
			} catch (error) {
				// Handler errors can contain provider data. Report only the failure stage.
				const message = rpc.stage === "frame" && error instanceof RpcLineTooLongError
					? error.message
					: `[AGENT_RPC_EVENT_FAILED] stage=${rpc.stage} event=${failedEvent}`;
				this.requestStop(id, TASK_STATUS.FAILED, message);
			}
		});
		child.stderr?.setEncoding("utf8");
		child.stderr?.on("data", (chunk: string) => {
			const tail = live.stderrTail + chunk;
			live.stderrTail = tail.length > STDERR_TAIL_MAX ? tail.slice(-STDERR_TAIL_MAX) : tail;
		});
		try { request.checkSpawnWorkspace?.(); }
		catch (error) {
			this.requestStop(id, TASK_STATUS.FAILED, `could not start pi: ${error instanceof Error ? error.message : String(error)}`);
			return;
		}
		void this.send(id, { type: "get_state" }).then((response) => {
			const data = response.data as { sessionFile?: unknown; thinkingLevel?: unknown } | undefined;
			if (response.success !== true || live.terminal || this.live.get(id) !== live || !data) return;
			const switching = !!live.triedModels?.size;
			const resolved: Partial<TaskRecord> = {};
			if (this.canAdvanceLastStep(id, ["starting"])) resolved.lastStep = "pi ready";
			if (typeof data.sessionFile === "string" && data.sessionFile) resolved.sessionPath = data.sessionFile;
			if (resolved.sessionPath && jobHistoryDir) {
				const task = this.store.update(id, { sessionPath: resolved.sessionPath });
				try { if (task) saveJobLaunch(jobHistoryDir, task, this.store.thread(id)); }
				catch { this.requestStop(id, TASK_STATUS.FAILED, "could not persist child session path"); return; }
			}
			if (switching) {
				if (resolved.sessionPath && !jobHistoryDir) this.store.update(id, { sessionPath: resolved.sessionPath });
				return;
			}
			if (typeof data.thinkingLevel === "string" && ["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(data.thinkingLevel)) resolved.thinking = data.thinkingLevel;
			this.store.update(id, resolved);
		});
		void this.send(id, { type: "prompt", message: promptText(request) }).then((response) => {
			if (response.success === false) {
				this.rejectInitialPrompt(id, request, live, response.error);
				return;
			}
			if (!live.terminal && this.live.get(id) === live && this.canAdvanceLastStep(id, ["starting", "pi ready"])) this.store.update(id, { lastStep: "prompt accepted" });
		});
	}

	// The received startup model lands as its reply arrives, before a later event in
	// the same stdout chunk (such as the terminal error that selects a fallback) can
	// read the record; the rest of the launch reply still applies in its microtask.
	// Returns true only when the reply established an identity: a concrete model
	// ref, or the explicit model:null known-default. A failed or model-less reply
	// establishes nothing and returns false, so callers never mistake it for a
	// genuine no-model report.
	private applyStartupModel(id: string, live: LiveTask, response: Record<string, unknown>): boolean {
		const data = response.data as { model?: { provider?: unknown; id?: unknown } | null } | undefined;
		if (response.success !== true || live.terminal || this.live.get(id) !== live || !data) return false;
		// Once a fallback switch has begun, the startup model is stale: the
		// record already names the switched model, and reverting it would
		// reselect the tried primary. Mirrors the switching guard in the
		// asynchronously applied get_state reply below.
		if (live.triedModels?.size) return false;
		let model: string | undefined;
		if (data.model === null) model = "default";
		else if (typeof data.model?.provider === "string" && data.model.provider && typeof data.model.id === "string" && data.model.id) {
			model = formatModelRef({ provider: data.model.provider, id: data.model.id });
		}
		if (model !== undefined) this.store.update(id, { model });
		return model !== undefined;
	}

	// A late get_state/prompt reply must never overwrite a stage that a child
	// event (or the other reply) has already advanced lastStep past.
	private canAdvanceLastStep(id: string, from: readonly string[]): boolean {
		const current = this.store.get(id)?.lastStep;
		return current !== undefined && from.includes(current);
	}

	// Cleaned for display only: raw bytes stay in live.stderrTail so later
	// appends keep working from the unstripped ring buffer.
	private stderrSuffix(live: LiveTask): string {
		const cleaned = stripVTControlCharacters(live.stderrTail).replace(/\s+/g, " ").trim();
		return cleaned ? `; stderr: ${cleaned}` : "";
	}

	// An idle child is bounded by the silence budget; a child whose announced
	// tool call is still running is live work and bounded by the longer tool
	// ceiling. These are renewable silence budgets, not total duration limits.
	// A finished tool call returns the task to idle silence.
	private armStall(id: string, live: LiveTask): void {
		live.cancelStall();
		if (live.drain) return; // The fixed job deadline replaces the idle watchdog.
		const tool = live.inFlightTools.values().next().value?.name;
		const base = tool === undefined ? this.limits.stallTimeoutMs : Math.max(this.limits.toolStallTimeoutMs ?? this.limits.stallTimeoutMs, this.limits.stallTimeoutMs);
		const now = this.deps.now();
		let queryWait = 0;
		for (const query of live.queries.values()) queryWait = Math.max(queryWait, query.deadline - now + QUERY_STALL_MARGIN_MS);
		const budget = Math.max(base, queryWait);
		live.stallCoversQuery = budget > base;
		live.cancelStall = this.deps.schedule(() => {
			const lastStep = this.store.get(id)?.lastStep ?? "starting";
			const minutes = Math.round(budget / 60_000);
			if (tool === undefined) {
				const boundary = lastStep === "prompt accepted" && !live.sawRunEvent ? `; no first run event received for model: ${this.store.get(id)?.model}` : "";
				this.requestStop(id, TASK_STATUS.TIMED_OUT, `stalled for ${minutes} min after: ${lastStep}${boundary}${this.stderrSuffix(live)}`);
			}
			else if (live.verifier && !live.verdictDemanded) {
				// S18: a stuck probe is interrupted and the verifier asked for its verdict, never killed silently.
				this.demandVerdict(id, live, `The probe running in tool "${tool}" made no progress for ${minutes} min and was interrupted: stop running probes and return your verdict now: what passed, what failed, and the exact checks left unrun.`,
					`stalled for ${minutes} min with tool "${tool}" still running after: ${lastStep}; no verdict ${VERDICT_GRACE_MS / 60_000} min after the interrupt${this.stderrSuffix(live)}`);
			}
			else this.requestStop(id, TASK_STATUS.TIMED_OUT, `stalled for ${minutes} min with tool "${tool}" still running after: ${lastStep}${this.stderrSuffix(live)}`);
		}, budget);
	}

	/** The request a child starts with: a primary model that is cooling down gives way to its first usable fallback. */
	private launchRequest(id: string, request: TaskRequest): { request: TaskRequest; announce?: () => void } {
		const chain = request.fallbacks ?? [];
		if (!chain.length || !request.model) return { request };
		const cooldown = this.deps.cooldown ?? sharedCooldown();
		const now = this.deps.now();
		const primary = formatModelRef(request.model);
		const pick = pickModel(primary, chain, { cooldown, now, sessionId: request.parentSessionId });
		const model = pick?.fallback && pick.model ? parseModelRef(pick.model) : undefined;
		if (!model?.provider || !pick?.model) return { request };
		const updated = this.store.update(id, { model: pick.model, fallbackFrom: primary, ...(pick.thinking ? { thinking: pick.thinking } : {}) });
		const category = cooldown.reason(primary, now, request.parentSessionId);
		const to = pick.model;
		// Announced by the caller once the child actually started.
		const announce = () => {
			try { if (updated && category) this.hooks.onFallback?.(this.store.get(id) ?? updated, { from: primary, to, category, launch: true }); }
			catch { /* A notice failure must not stop the launch. */ }
		};
		return { request: { ...request, model, thinking: pick.thinking ?? request.thinking }, announce };
	}

	/**
	 * After a failed final response, moves the live child to the next usable
	 * model of its chain and asks it to continue the same conversation. False
	 * when the error would repeat on any model or nothing is left: the caller
	 * then fails the task as before.
	 */
	private fallBack(id: string, request: TaskRequest, live: LiveTask, initial = false): boolean {
		const chain = request.fallbacks ?? [];
		const category = live.errorCategory;
		if (!chain.length || live.terminal || !shouldFallBack(category)) return false;
		const cooldown = this.deps.cooldown ?? sharedCooldown();
		const now = this.deps.now();
		const task = this.store.get(id);
		const current = task?.model && task.model !== "default" ? task.model : request.model ? formatModelRef(request.model) : undefined;
		if (live.loginOnly && !current?.startsWith("antigravity/")) return false;
		const tried = (live.triedModels ??= new Set());
		// An inherited model whose get_state reply has not arrived yet is
		// unidentified: entering the chain on the placeholder could select the
		// first chain entry, which may be the very model that just failed, and
		// nothing would record that model as tried or cooled down. Defer the
		// switch until the reply lands (receive retries it then; the stall
		// watchdog bounds the wait if the reply never comes).
		if (current === undefined && !live.startupModelResolved) {
			// Identity attempts exhausted without ever establishing the inherited
			// model: settling failed beats guessing a chain entry that may be the
			// very model that just failed.
			if (live.startupIdentityExhausted) return false;
			live.fallbackDeferred = true;
			live.fallbackDeferredInitial = initial;
			return true;
		}
		if (current) {
			tried.add(current);
			if (live.loginOnly) cooldown.markLogin(current, now, request.parentSessionId);
			else cooldown.mark(current, category!, now);
		}
		// The next selectable step: one with a provider, untried and not cooling down.
		const next = () => {
			for (;;) {
				// An unresolved current here is the established known-default (the startup
				// model reported model:null), never an unidentified inherited model: those
				// defer above or exhaust to failure. It must not reach
				// pickModel as "inherit and usable": with an empty tried set that returns a
				// non-fallback pick and settlement would fail the task without trying the
				// chain. The sentinel marks the unknown current as already tried, so
				// pickModel walks the chain for its first untried, available step.
				const pick = pickModel(current, chain, { cooldown, now: this.deps.now(), tried: current === undefined ? new Set([...tried, ""]) : tried, sessionId: request.parentSessionId });
				if (!pick?.fallback || !pick.model) return undefined;
				tried.add(pick.model);
				if (parseModelRef(pick.model)?.provider) return pick;
			}
		};
		let pick = next();
		if (!pick) return false;
		live.errorCategory = undefined;
		live.loginOnly = undefined;
		live.lastAssistant = undefined;
		this.store.update(id, { error: null, result: null, lastStep: `↪ ${pick.model}` });
		const alive = () => this.live.get(id) === live && !live.terminal;
		const fail = (reason: string) => { if (alive()) this.settleOrderly(id, TASK_STATUS.FAILED, reason); };
		void (async () => {
			// Pi may refuse a step (no key, unknown model): the next one gets its turn.
			for (;;) {
				const target = parseModelRef(pick.model!)!;
				const switched = await this.send(id, { type: "set_model", provider: target.provider, modelId: target.id });
				if (!alive()) return;
				if (switched.success !== false) break;
				const refused = `could not switch to ${pick.model}: ${String(switched.error ?? "rejected")}`;
				const following = next();
				if (!following) return fail(refused);
				pick = following;
				this.store.update(id, { lastStep: `↪ ${pick.model}` });
			}
			const to = pick.model!;
			// Pi accepted the model: the record follows at once, even if the run stops next.
			const level = pick.thinking ?? request.thinking;
			this.store.update(id, { model: to, fallbackFrom: this.store.get(id)?.fallbackFrom ?? current ?? "default", ...(level ? { thinking: level } : {}) });
			// A step without its own effort runs at the agent's configured effort, not the previous step's.
			if (level) await this.send(id, { type: "set_thinking_level", level });
			if (!alive()) return;
			const updated = this.store.get(id);
			try { if (updated) this.hooks.onFallback?.(updated, { from: current ?? "default", to, category: category! }); }
			catch { /* A notice failure must not stop the switch. */ }
			const message = initial ? promptText(request) : fallbackContinuePrompt(current, to, category!);
			const resumed = await this.send(id, { type: "prompt", message });
			if (initial && resumed.success === false) return this.rejectInitialPrompt(id, request, live, resumed.error);
			if (resumed.success === false) fail(`could not continue on ${to}: ${String(resumed.error ?? "prompt rejected")}`);
		})().catch((error) => fail(`could not continue: ${error instanceof Error ? error.message : String(error)}`));
		return true;
	}

	// Pi rejects missing credentials during prompt preflight, before it records
	// the task. A continuation would leave the next model without instructions.
	private rejectInitialPrompt(id: string, request: TaskRequest, live: LiveTask, error: unknown): void {
		if (live.terminal || this.live.get(id) !== live) return;
		let reason = String(error ?? "prompt rejected");
		if (!live.sawRunEvent && /^No API key found for /i.test(reason)) {
			live.errorCategory = "auth";
			live.loginOnly = undefined;
			if (this.fallBack(id, request, live, true)) return;
			const model = this.store.get(id)?.model ?? "default";
			reason = `No API key found for ${model}. Check provider login and model_profiles in .pi/subagents.json or your profile's subagents.json. No configured fallback is available.`;
		}
		this.requestStop(id, TASK_STATUS.FAILED, reason);
	}

	private send(id: string, command: Record<string, unknown>): Promise<Record<string, unknown>> {
		const live = this.live.get(id);
		if (!live) return Promise.resolve({ success: false, error: "task is not running" });
		live.nextId += 1;
		const requestId = `r${live.nextId}`;
		return new Promise((resolve) => {
			live.pending.set(requestId, { resolve, command: typeof command.type === "string" ? command.type : undefined });
			this.write(live, { id: requestId, ...command });
		});
	}

	private receiveChildMessage(id: string, value: unknown): void {
		const live = this.live.get(id);
		if (!live || live.ipcClosed) return;
		const parsed = parseChildFrame(value);
		if (!parsed.frame) {
			if (parsed.id && validChildQueryId(parsed.id)) this.sendQueryError(live, parsed.id, parsed.error ?? "invalid child IPC frame");
			else if (parsed.id) this.acknowledge(live, parsed.id, false, parsed.error ?? "invalid child IPC frame");
			return;
		}
		const task = this.store.get(id);
		if (!task || live.terminal || isFinished(task.status) || task.parentSessionId === "") {
			if (parsed.frame.kind === "query") this.sendQueryError(live, parsed.frame.id, "task is not a live owned recipient");
			else this.acknowledge(live, parsed.frame.id, false, "task is not a live owned recipient");
			return;
		}
		if (parsed.frame.kind === "notification") {
			if (live.acknowledgedIpcIds.has(parsed.frame.id)) return;
			try {
				if (this.hooks.onNotification?.(task, parsed.frame.message) === false) this.acknowledge(live, parsed.frame.id, false, "task parent is not the active host session");
				else this.acknowledge(live, parsed.frame.id, true);
			} catch { this.acknowledge(live, parsed.frame.id, false, "parent rejected notification"); }
			return;
		}
		if (parsed.frame.kind === "job") {
			const state = parseChildJobState(parsed.frame.message);
			if (!state) {
				this.acknowledge(live, parsed.frame.id, false, "invalid child job state");
				return;
			}
			// Ack before the report can open a drain that closes IPC.
			this.acknowledge(live, parsed.frame.id, true);
			live.jobs.observe(state);
			// Fallback may keep the child alive without opening a drain. Reconcile
			// a matching clear even then, but only publish an actual drain result.
			const currentDrain = live.drain && live.drain.settled === live.settlements;
			if (currentDrain || (state.settled !== undefined && state.settled === live.settlements)) {
				if (live.jobs.settle(live.settlements ?? 0) && currentDrain) this.beginSettle(id, live);
			}
			return;
		}
		let query: PendingQuery | undefined;
		try {
			if (live.queries.has(parsed.frame.id)) rejectQuery("duplicate query request");
			if (live.queries.size >= CHILD_QUERY_MAX_INFLIGHT) rejectQuery("too many pending parent queries");
			query = { replying: false, deadline: this.deps.now() + CHILD_QUERY_TIMEOUT_MS, cancel: () => {} };
			live.queries.set(parsed.frame.id, query);
			// Lengthen the stall budget first, so the query's own deadline stays the last timer armed.
			this.armStall(id, live);
			const admitted = query;
			admitted.cancel = this.deps.schedule(() => this.expireQuery(id, live, parsed.frame!.id), CHILD_QUERY_TIMEOUT_MS);
			if (!this.hooks.onQuery) rejectQuery("task parent cannot accept queries");
			if (this.hooks.onQuery(task, parsed.frame.id, parsed.frame.message) === false) rejectQuery("task parent is not the active host session");
			if (task.mode === AGENT_MODE.TASK && !this.firstQueries.has(id)) {
				const first = { taskId: id, requestId: parsed.frame.id, message: parsed.frame.message };
				this.firstQueries.set(id, first);
				for (const resolve of this.queryWaiters.get(id) ?? []) resolve(first);
				this.queryWaiters.delete(id);
			}
		} catch (error) {
			if (query && live.queries.get(parsed.frame.id) === query) {
				query.cancel();
				live.queries.delete(parsed.frame.id);
				this.restoreStall(id, live);
			}
			this.sendQueryError(live, parsed.frame.id, queryRejection(error));
		}
	}

	private expireQuery(taskId: string, live: LiveTask, id: string): void {
		const query = live.queries.get(id);
		if (!query) return;
		live.queries.delete(id);
		this.hooks.onQuerySettled?.(taskId, id, "expired");
		if (query.replying) this.settleReply(live, id, false);
		else {
			this.recordClosedQuery(taskId, id);
			this.sendQueryError(live, id, CHILD_QUERY_TIMEOUT_ERROR);
		}
		this.restoreStall(taskId, live);
	}

	/** After a query settles, a stall budget lengthened for it returns to normal. */
	private restoreStall(taskId: string, live: LiveTask): void {
		if (live.stallCoversQuery && !live.terminal && this.live.get(taskId) === live) this.armStall(taskId, live);
	}

	private sendQueryError(live: LiveTask, id: string, error: string): void {
		const safeError = QUERY_REJECTION_ERRORS.has(error) ? error : "parent rejected query";
		try { live.child.send?.({ id, kind: "reply", error: safeError }, () => {}); }
		catch { /* Child-owned IPC callback reports transport failure. */ }
	}

	private acknowledge(live: LiveTask, id: string, accepted: boolean, error?: string): void {
		if (live.ipcClosed || live.acknowledgedIpcIds.has(id) || !live.child.send) return;
		live.acknowledgedIpcIds.add(id);
		live.acknowledgedIpcOrder.push(id);
		if (live.acknowledgedIpcOrder.length > 64) live.acknowledgedIpcIds.delete(live.acknowledgedIpcOrder.shift()!);
		try { live.child.send({ id, kind: "ack", accepted, ...(error ? { error } : {}) }, () => {}); }
		catch { /* Child-owned IPC callback reports transport failure. */ }
	}

	private sendReply(live: LiveTask, id: string, frame: Record<string, unknown>): Promise<boolean> {
		return new Promise((resolve) => {
			live.replies.set(id, { resolve });
			try {
				if (!live.child.send) this.settleReply(live, id, false);
				else live.child.send(frame, (error) => this.settleReply(live, id, !error));
			} catch { this.settleReply(live, id, false); }
		});
	}

	private settleReply(live: LiveTask, id: string, accepted: boolean): void {
		const pending = live.replies.get(id);
		if (!pending) return;
		live.replies.delete(id);
		pending.resolve(accepted);
	}

	private closeIpc(live: LiveTask): void {
		if (live.ipcClosed) return;
		live.ipcClosed = true;
		const taskId = [...this.live].find(([, entry]) => entry === live)?.[0];
		for (const [requestId, query] of live.queries) if (taskId !== undefined && !query.replying) this.recordClosedQuery(taskId, requestId);
		for (const query of live.queries.values()) query.cancel();
		live.queries.clear();
		if (taskId !== undefined) this.restoreStall(taskId, live);
		for (const pending of live.replies.values()) pending.resolve(false);
		live.replies.clear();
		live.child.channel?.unref?.();
		if (live.child.connected !== false) {
			try { live.child.disconnect?.(); }
			catch { /* Channel may already be disconnected. */ }
		}
	}

	private write(live: LiveTask, payload: Record<string, unknown>): void {
		try {
			live.child.stdin?.write(`${JSON.stringify(payload)}\n`);
		} catch {
			// the child is gone; the exit handler settles the task
		}
	}

	private checkObservationGrant(live: LiveTask): void {
		if (live.observationPreparation) {
			if (!live.observationPreparation()) live.observations = undefined;
			live.observationPreparation = undefined; // One chance; late readiness cannot attach.
		}
		if (!live.observations || !live.observationGuard) return;
		try {
			if (live.observationGuard() === true) return;
		} catch { /* Policy bookkeeping must not interrupt child execution. */ }
		live.observations = undefined;
		live.observationGuard = undefined;
	}

	private receive(id: string, request: TaskRequest, value: unknown, rpc: { stage: string }, recovered?: AgentEndEvent): void {
		const live = this.live.get(id);
		if (!live || live.terminal) return;
		if (!value || typeof value !== "object") {
			live.lastAssistant = undefined;
			return;
		}
		const raw = value as Record<string, unknown>;
		if (raw.type === "response") {
			rpc.stage = "response";
			this.armStall(id, live);
			if (!live.observationPreparation) this.checkObservationGrant(live);
			const pending = typeof raw.id === "string" ? live.pending.get(raw.id) : undefined;
			if (pending) {
				live.pending.delete(raw.id as string);
				if (pending.command === "get_state") {
					if (this.applyStartupModel(id, live, raw)) {
						live.startupModelResolved = true;
						if (live.fallbackDeferred) {
							live.fallbackDeferred = false;
							const deferredInitial = live.fallbackDeferredInitial === true;
							live.fallbackDeferredInitial = false;
							if (!this.fallBack(id, request, live, deferredInitial)) {
								const failed = this.store.get(id);
								this.settleOrDrain(id, TASK_STATUS.FAILED, failed?.error ?? "assistant settled without a final report", live);
							}
						}
					} else if (!live.startupModelResolved && !live.startupIdentityExhausted && !request.model) {
						// Inherited model, unusable reply: identity is still unknown, so a
						// deferred recovery must not be released onto the chain. Retry the
						// state read a bounded number of times; on exhaustion settle the
						// deferred recovery failed (fallBack itself refuses exhausted
						// identities, so no chain entry is ever guessed blind).
						live.startupStateFailures = (live.startupStateFailures ?? 0) + 1;
						if (live.startupStateFailures < MAX_STARTUP_STATE_ATTEMPTS) {
							void this.send(id, { type: "get_state" });
						} else {
							live.startupIdentityExhausted = true;
							if (live.fallbackDeferred) {
								live.fallbackDeferred = false;
								live.fallbackDeferredInitial = false;
								const failed = this.store.get(id);
								this.settleOrDrain(id, TASK_STATUS.FAILED, failed?.error ?? "assistant settled without a final report", live);
							}
						}
					}
				}
				pending.resolve(raw);
			}
			return;
		}
		rpc.stage = "observation";
		this.checkObservationGrant(live);
		rpc.stage = "normalize";
		live.lastAssistant = snapshotCandidate(raw, live.lastAssistant);
		const events = recovered
			? [{ type: TASK_EVENT.NOTE, text: "Final snapshot omitted: agent_end exceeded 16 MiB; using assistant message_end." } as const, recovered]
			: normalizeRpcEvent(raw, { observeResponses: live.observations !== undefined });
		// A parsed object is not progress by itself. Only a recognized run event
		// renews the watchdog here, so fire-and-forget UI traffic that normalizes
		// to nothing cannot keep a child that never started its run alive forever
		// (#1034); the pre-existing timer stays armed until real progress arrives.
		rpc.stage = "progress";
		const argumentProgress = live.argumentProgress.observe(raw);
		if (argumentProgress) {
			live.sawRunEvent = true;
			this.store.update(id, { lastStep: "generating tool arguments", lastActivityAt: this.deps.now() });
		}
		const progress = events.length > 0 || argumentProgress;
		for (const event of events) {
			if (event.type === TASK_EVENT.RESPONSE_OBSERVATION) {
				const buffer = live.observations;
				if (buffer) {
					if (buffer.responses.length < MAX_CHILD_RESPONSE_OBSERVATIONS) buffer.responses.push(event.observation);
					else buffer.droppedResponses = Math.min(Number.MAX_SAFE_INTEGER, buffer.droppedResponses + 1);
				}
				continue; // Separate from store persistence, UI totals and notifications.
			}
			// Count even interrupted runs to stay aligned with the child extension.
			if (event.type === TASK_EVENT.AGENT_SETTLED) live.settlements = (live.settlements ?? 0) + 1;
			// The run an urgent message aborted ends without ending the task (S19).
			if (live.interrupt && ((event.type === TASK_EVENT.AGENT_END && event.outcome === "aborted") || event.type === TASK_EVENT.AGENT_SETTLED)) continue;
			live.sawRunEvent = true;
			if (event.type === TASK_EVENT.AGENT_END) {
				live.errorCategory = event.outcome === "error" ? event.errorCategory : undefined;
				live.runFailed = event.outcome === "error" || event.outcome === "aborted";
				live.loginOnly = event.loginOnly;
			}
			rpc.stage = "apply";
			this.store.apply(id, event, this.deps.now());
			rpc.stage = "dispatch";
			if (event.type === TASK_EVENT.TOOL_UPDATE) {
				const running = live.inFlightTools.get(event.callId);
				if (running) running.tail = redactedTail(event.output, RUNNING_TAIL_LINES, RUNNING_TAIL_MAX);
			}
			if (event.type === TASK_EVENT.TOOL_START && event.callId) {
				const shown = typeof event.args.command === "string" ? event.args.command : JSON.stringify(event.args);
				const tool = { name: event.name, startedAt: this.deps.now(), command: redactedLine(shown, RUNNING_COMMAND_MAX), tail: "" };
				live.inFlightTools.set(event.callId, tool);
				live.toolCycles?.start(tool, event.name, event.args);
				live.mutationStarts.delete(event.callId);
				if ((event.name === "write" || event.name === "edit") && typeof event.args.path === "string" && event.args.path.trim()) {
					live.mutationStarts.set(event.callId, { toolName: event.name, toolCallId: event.callId, path: event.args.path });
				}
			}
			if (event.type === TASK_EVENT.TOOL_END) {
				const tool = live.inFlightTools.get(event.callId);
				if (tool?.name === "bash_background" && request.agent.tools.includes(tool.name) && raw.isError === false) live.jobs.start(live.settlements ?? 0);
				const loopError = live.toolCycles?.complete(tool, raw.result, event.isError, this.deps.monotonicNow?.() ?? performance.now());
				live.inFlightTools.delete(event.callId);
				const mutation = live.mutationStarts.get(event.callId);
				live.mutationStarts.delete(event.callId);
				const task = this.store.get(id);
				if (mutation && task && raw.isError === false && !event.isError) {
					try {
						const evidence = (raw.result as { details?: { gentleSessionChange?: unknown } } | undefined)?.details?.gentleSessionChange;
						const observed = isSessionChangeEvidence(evidence) && evidence.id === mutation.toolCallId ? { ...mutation, evidence: structuredClone(evidence) } : mutation;
						void Promise.resolve(this.hooks.onSuccessfulMutation?.(task, observed)).catch(() => {});
					}
					catch { /* Bookkeeping failure must not rewrite a successful tool or stop the child. */ }
				}
				if (loopError) {
					this.requestStop(id, TASK_STATUS.FAILED, loopError, true);
					return;
				}
			}
			if (event.type === TASK_EVENT.ASK) void this.answer(id, request, live, event.request, raw);
			if (event.type === TASK_EVENT.AGENT_SETTLED) {
				if (live.observations) live.observations.agentSettled = true;
				const terminal = this.store.get(id);
				if (terminal?.error && this.fallBack(id, request, live)) {
					live.jobs.settle(live.settlements ?? 0);
				}
				else if (terminal?.error) this.settleOrDrain(id, TASK_STATUS.FAILED, terminal.error, live);
				else if (terminal?.result) this.settleOrDrain(id, TASK_STATUS.COMPLETED, null, live);
				else this.settleOrDrain(id, TASK_STATUS.FAILED, "assistant settled without a final report", live);
			}
		}
		rpc.stage = "watchdog";
		if (!live.terminal && progress) this.armStall(id, live);
	}

	// Task-mode subagents may ask the human through the host; background ones
	// get their dialog cancelled so they never block on nobody. #3612: the
	// outside-path confirmation goes to the host in both modes; a host without
	// a UI cancels it, and a background child waits only while the human answers.
	private async answer(id: string, request: TaskRequest, live: LiveTask, ask: AskRequest, raw: Record<string, unknown>): Promise<void> {
		let answer: AskAnswer = { cancelled: true };
		if (request.mode === "task" || (ask.method === "confirm" && ask.title === PATH_CONSENT_TITLE)) {
			try {
				answer = await this.hooks.askUser(id, ask, raw);
			} catch {
				answer = { cancelled: true };
			}
		}
		if (this.live.get(id) !== live || live.terminal) return;
		this.write(live, { type: "extension_ui_response", id: ask.id, ...answer });
		const current = this.store.get(id);
		if (current?.status === TASK_STATUS.WAITING) this.store.update(id, { status: TASK_STATUS.RUNNING, lastStep: answer.cancelled ? "question dismissed" : "answered" });
	}

	// POSIX children start detached, so their PID is the owned process-group ID.
	// Windows uses ChildProcess.kill only: Node has no equivalent tree guarantee.
	private signal(live: LiveTask, signal: NodeJS.Signals): void {
		if (live.processGroup !== undefined) {
			try {
				this.processControl.kill(-live.processGroup, signal);
				return;
			} catch {
				// The owned group is already gone; the child handle may still observe exit.
			}
		}
		try {
			live.child.kill(signal);
		} catch {
			// already gone
		}
	}

	// A checkpoint can arrive without either tool RPC or the job IPC frame.
	// A clear still has to match the RPC ordinal before results are publishable.
	private restoreJobs(id: string, live: LiveTask): boolean {
		if (!live.jobHistoryDir) return true;
		const task = this.store.get(id);
		const state = task && readJobCheckpoint(live.jobHistoryDir, task);
		if (state === "unknown") return false;
		if (state) live.jobs.observe(state);
		return true;
	}

	private settleOrDrain(id: string, status: TaskRecord["status"], error: string | null, live: LiveTask): void {
		if (live.terminal) return;
		this.restoreJobs(id, live);
		if (live.jobs.settle(live.settlements ?? 0)) {
			this.settleOrderly(id, status, error);
			return;
		}
		if (live.runFailed) {
			this.settleOrderly(id, TASK_STATUS.FAILED, `${error ?? "assistant run failed"}; shutting down remaining background jobs; output not collected`);
			return;
		}
		// Update the provisional outcome without extending the original deadline.
		const budget = this.limits.drainTimeoutMs ?? Math.max(this.limits.stallTimeoutMs, this.limits.toolStallTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS);
		const cancel = live.drain?.cancel ?? this.deps.schedule(() => {
			if (!live.drain || this.live.get(id) !== live) return;
			this.restoreJobs(id, live);
			if (live.drain.settled === live.settlements && live.jobs.settle(live.settlements ?? 0)) {
				this.beginSettle(id, live);
				return;
			}
			this.store.update(id, { result: null });
			this.settleOrderly(id, TASK_STATUS.TIMED_OUT, "background job or its notice turn did not finish before the deadline; output not collected");
		}, budget);
		const task = this.store.get(id);
		live.drain = { settled: live.settlements ?? 0, status, error, cancel, result: task?.result ?? null };
		// The next settlement must supply its own outcome. Keep this one private
		// until a matching IPC clear confirms that it was the final run.
		if (task?.status === TASK_STATUS.RUNNING) this.store.update(id, { lastStep: "draining background jobs", result: null, error: null });
	}

	private beginSettle(id: string, live: LiveTask): void {
		const drain = live.drain;
		if (!drain || this.live.get(id) !== live) return;
		live.drain = undefined;
		drain.cancel();
		this.store.update(id, { result: drain.result });
		this.settleOrderly(id, drain.status, drain.error);
	}

	/**
	 * Requests orderly child shutdown via stdin upon settlement and schedules
	 * bounded signal escalation if the child process does not exit within cleanupTimeoutMs.
	 */
	private settleOrderly(id: string, status: TaskRecord["status"], error: string | null): void {
		const live = this.live.get(id);
		if (!live || live.terminal) return;
		live.drain?.cancel();
		live.drain = undefined;
		live.terminal = { status, error };
		live.mutationStarts.clear();
		live.inFlightTools.clear();
		this.closeIpc(live);
		live.cancelStall();
		const current = this.store.get(id);
		if (current && !isFinished(current.status)) {
			this.store.update(id, { lastStep: "cleaning up" });
		}
		try {
			live.child.stdin.end();
		} catch {
			this.signal(live, "SIGTERM");
		}
		const cleanupTimeoutMs = this.limits.cleanupTimeoutMs ?? DEFAULT_CLEANUP_TIMEOUT_MS;
		live.cancelGrace = this.deps.schedule(() => {
			if (this.live.get(id) !== live) return;
			this.signal(live, "SIGTERM");
			live.cancelGrace = this.deps.schedule(() => {
				if (this.live.get(id) !== live) return;
				live.cleanupDeadlineAt = this.deps.now() + GROUP_CONFIRM_DEADLINE_MS;
				this.signal(live, "SIGKILL");
				this.confirmGroupExit(id, live);
			}, TERMINATION_GRACE_MS);
		}, cleanupTimeoutMs);
	}

	private requestStop(id: string, status: TaskRecord["status"], error: string | null, abort = false): void {
		const live = this.live.get(id);
		if (!live || live.terminal) return;
		live.drain?.cancel();
		live.drain = undefined;
		live.terminal = { status, error };
		live.mutationStarts.clear();
		live.inFlightTools.clear();
		live.cleanupDeadlineAt = this.deps.now() + GROUP_CONFIRM_DEADLINE_MS;
		this.closeIpc(live);
		live.cancelStall();
		if (abort) void this.send(id, { type: "abort" });
		this.signal(live, "SIGTERM");
		live.cancelGrace = this.deps.schedule(() => {
			if (this.live.get(id) !== live) return;
			this.signal(live, "SIGKILL");
			this.confirmGroupExit(id, live);
		}, TERMINATION_GRACE_MS);
	}

	// A false result is ambiguous, so the probe reports which one it is: an ESRCH
	// result proves the group is gone, while an absent process group means the
	// question cannot be asked at all. Only the first justifies treating the exit as
	// complete without an observed exit event.
	private probeGroup(live: LiveTask): "present" | "gone" | "unavailable" {
		if (live.processGroup === undefined) return "unavailable";
		try {
			this.processControl.kill(-live.processGroup, 0);
			return "present";
		} catch (error) {
			return (error as NodeJS.ErrnoException).code === "ESRCH" ? "gone" : "present";
		}
	}

	private groupExists(live: LiveTask): boolean {
		return this.probeGroup(live) === "present";
	}

	private confirmGroupExit(id: string, live: LiveTask): void {
		if (this.live.get(id) !== live) return;
		const group = this.probeGroup(live);
		if (group === "present") {
			if (this.deps.now() >= (live.cleanupDeadlineAt ?? 0)) {
				live.cancelGrace();
				live.quarantined = true;
				this.cleanupLive(live);
				this.finish(id, TASK_STATUS.FAILED, `process cleanup unconfirmed after ${GROUP_CONFIRM_DEADLINE_MS}ms; capacity quarantined`, live);
				return;
			}
			live.cancelGrace = this.deps.schedule(() => this.confirmGroupExit(id, live), GROUP_CONFIRM_MS);
			return;
		}
		if (group === "gone") {
			// No process remains in the group, so the exit is complete whether or not
			// the child's own exit event was ever observed. Completing here also frees
			// the concurrency slot; finishing without it would leave the task recorded
			// while its slot stayed occupied and queued work never pumped.
			this.completeExit(id, live);
			return;
		}
		if (live.childExit !== undefined) {
			this.completeExit(id, live);
			return;
		}
		// With no process group to probe, an observed exit is the only confirmation
		// available. Wait for it within the deadline, then quarantine instead of
		// completing on an assumption, and never return without either.
		if (this.deps.now() >= (live.cleanupDeadlineAt ?? 0)) {
			live.cancelGrace();
			live.quarantined = true;
			this.cleanupLive(live);
			this.finish(id, TASK_STATUS.FAILED, `child exit unconfirmed after ${GROUP_CONFIRM_DEADLINE_MS}ms; capacity quarantined`, live);
			return;
		}
		live.cancelGrace = this.deps.schedule(() => this.confirmGroupExit(id, live), GROUP_CONFIRM_MS);
	}

	/** `exitProven` is true only in completeExit, after the child's exit was observed or its group is gone. */
	private cleanupLive(live: LiveTask, exitProven = false): void {
		this.closeIpc(live);
		live.cancelStall();
		live.cancelVerdict();
		live.cancelGrace();
		live.drain?.cancel();
		live.drain = undefined;
		if (live.instructionsTransportDir) {
			try { rmSync(live.instructionsTransportDir, { recursive: true, force: true }); } catch { /* best effort */ }
			live.instructionsTransportDir = undefined;
		}
		// A quarantined child's exit is unconfirmed: a live descendant may still
		// hold files there, so its scratch stays until the exit is proven.
		if (live.scratchDir && (!live.quarantined || exitProven)) {
			try { rmSync(live.scratchDir, { recursive: true, force: true }); } catch { /* best effort */ }
			releaseSubagentScratch(live.scratchDir);
			live.scratchDir = undefined;
		}
	}

	private childError(id: string, error: Error): void {
		const live = this.live.get(id);
		if (!live) return;
		// Node leaves pid undefined when spawn failed; a live PID must still exit
		// before its slot is released, even if its handle later emits an error.
		if (live.child.pid !== undefined) {
			this.requestStop(id, TASK_STATUS.FAILED, `pi process error: ${error.message}`);
			return;
		}
		this.cleanupLive(live);
		this.live.delete(id);
		this.finish(id, TASK_STATUS.FAILED, `could not start pi: ${error.message}`, live);
	}

	private exited(id: string, code: number | null, signal?: NodeJS.Signals | string | null): void {
		const live = this.live.get(id);
		if (!live) return;
		live.childExit = code;
		live.childExitSignal = signal ?? null;
		const exitDesc = formatChildExit(code, signal);
		if (live.drain) {
			this.store.update(id, { result: null });
			this.settleOrderly(id, TASK_STATUS.FAILED, `pi exited with ${exitDesc} before background job settlement; output not collected${this.stderrSuffix(live)}`);
		}
		if (this.groupExists(live)) {
			if (!live.terminal) this.requestStop(id, TASK_STATUS.FAILED, `pi exited with ${exitDesc} before agent_settled${this.stderrSuffix(live)}`);
			else if (live.quarantined) live.cancelGrace = this.deps.schedule(() => this.awaitQuarantinedGroup(id, live), QUARANTINE_PROBE_MS);
			return;
		}
		this.completeExit(id, live);
	}

	// Quarantine stopped probing, and a descendant outlives the child's observed
	// exit: no later event reports the group's end, so keep probing until it is
	// gone, then release the slot and scratch.
	private awaitQuarantinedGroup(id: string, live: LiveTask): void {
		if (this.live.get(id) !== live) return;
		if (this.groupExists(live)) {
			live.cancelGrace = this.deps.schedule(() => this.awaitQuarantinedGroup(id, live), QUARANTINE_PROBE_MS);
			return;
		}
		this.completeExit(id, live);
	}

	private completeExit(id: string, live: LiveTask): void {
		this.cleanupLive(live, true);
		this.live.delete(id);
		// Quarantine already notified completion, but its retained slot is now free.
		if (live.quarantined) {
			this.writers.release(id);
			queueMicrotask(() => this.pump());
			return;
		}
		const terminal = live.terminal;
		const exitDesc = formatChildExit(live.childExit, live.childExitSignal);
		this.finish(id, terminal ? terminal.status : TASK_STATUS.FAILED, terminal ? terminal.error : `pi exited with ${exitDesc} before agent_settled${this.stderrSuffix(live)}`, live);
	}

	private finish(id: string, status: TaskRecord["status"], error: string | null, live?: LiveTask): void {
		// A quarantined child may still be writing: its claim lives as long as its
		// reserved slot and is released in completeExit on proven exit.
		if (!live?.quarantined) this.writers.release(id);
		const current = this.store.get(id);
		if (!current || isFinished(current.status)) return;
		const unknown = live && !this.restoreJobs(id, live);
		if (unknown) error = (error ?? "interrupted") + "; job state unknown";
		const uncollectedJobs = live?.jobs.terminate() ?? (unknown ? [] : undefined);
		if (uncollectedJobs) {
			if (status === TASK_STATUS.COMPLETED) status = TASK_STATUS.FAILED;
			error = lossMessage(error ?? status, uncollectedJobs);
		}
		// A child handle is not proof of launch: spawn can still fail without a PID.
		const consumed = current.uncollectedJobs && (live?.sawRunEvent || status === TASK_STATUS.COMPLETED);
		const finished = this.store.update(id, {
			status, endedAt: this.deps.now(), error, lastStep: error ?? "done",
			...(uncollectedJobs || consumed ? { uncollectedJobs } : {}),
			...(uncollectedJobs && { result: null }),
		});
		if (finished) {
			if (live) this.checkObservationGrant(live);
			const buffer = live?.observations;
			const snapshot: ChildObservationSnapshot | undefined = buffer ? Object.freeze({
				coverage: "final_assistant_messages_only", agentSettled: buffer.agentSettled,
				responses: Object.freeze(buffer.responses.slice()), droppedResponses: buffer.droppedResponses,
			}) : undefined;
			if (live) {
				live.observations = undefined; // Also release quarantined buffers.
				live.observationGuard = undefined;
			}
			this.hooks.onFinish?.(finished, snapshot);
			for (const resolve of this.waiters.get(id) ?? []) resolve(finished);
			this.waiters.delete(id);
			for (const resolve of this.queryWaiters.get(id) ?? []) resolve(undefined);
			this.queryWaiters.delete(id);
			this.firstQueries.delete(id);
		}
		queueMicrotask(() => this.pump());
	}
}

// Human-readable suffix for an abort signal's reason, so a cancelled tool call is
// distinguishable in the record and the notification rather than reported only as
// "aborted". Returns an empty string when there is no usable reason.
export function abortReasonText(reason: unknown): string {
	if (reason === undefined) return "";
	const message =
		reason instanceof Error && reason.message.length > 0
			? reason.message
			: typeof reason === "string" && reason.length > 0
				? reason
				: "";
	return message.length > 0 ? ` (${message})` : "";
}
