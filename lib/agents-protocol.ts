import { createHash, randomUUID } from "node:crypto";
import { sanitizeTerminalText } from "./terminal-theme.ts";

// Gentle Agents protocol. A child pi process streams RPC events; the host
// turns each one into a small typed delta, applies it to an append-only,
// bounded thread, and tells only the listeners of that task. Nothing here
// rebuilds a transcript, re-validates a whole snapshot, or fans out globally.

export const TASK_STATUS = {
	QUEUED: "queued",
	RUNNING: "running",
	WAITING: "waiting",
	COMPLETED: "completed",
	FAILED: "failed",
	CANCELLED: "cancelled",
	TIMED_OUT: "timed_out",
} as const;

export type TaskStatus = (typeof TASK_STATUS)[keyof typeof TASK_STATUS];

export const FINISHED_STATUSES: readonly TaskStatus[] = [TASK_STATUS.COMPLETED, TASK_STATUS.FAILED, TASK_STATUS.CANCELLED, TASK_STATUS.TIMED_OUT];

export const TASK_EVENT = {
	TEXT: "text",
	THINKING: "thinking",
	TOOL_START: "tool_start",
	TOOL_UPDATE: "tool_update",
	TOOL_END: "tool_end",
	TURN_END: "turn_end",
	AGENT_END: "agent_end",
	AGENT_SETTLED: "agent_settled",
	ERROR: "error",
	ASK: "ask",
	NOTE: "note",
	USAGE: "usage",
	RESPONSE_OBSERVATION: "response_observation",
} as const;

export type TaskEventType = (typeof TASK_EVENT)[keyof typeof TASK_EVENT];

export const THREAD_ITEM = {
	TEXT: "text",
	THINKING: "thinking",
	TOOL: "tool",
	NOTE: "note",
} as const;

export type ThreadItemKind = (typeof THREAD_ITEM)[keyof typeof THREAD_ITEM];

export interface AskRequest {
	id: string;
	method: string;
	title: string;
}

export interface TextEvent { type: typeof TASK_EVENT.TEXT; text: string }
export interface ThinkingEvent { type: typeof TASK_EVENT.THINKING; text: string }
export interface ToolStartEvent { type: typeof TASK_EVENT.TOOL_START; callId: string; name: string; args: Record<string, unknown> }
export interface ToolUpdateEvent { type: typeof TASK_EVENT.TOOL_UPDATE; callId: string; output: string }
export interface ToolEndEvent { type: typeof TASK_EVENT.TOOL_END; callId: string; output: string; isError: boolean }
export interface TurnEndEvent { type: typeof TASK_EVENT.TURN_END }
/** Closed terminal-error vocabulary (#2322). A category, never provider text. */
export const TERMINAL_ERROR_CATEGORY = {
	AUTH: "auth",
	RATE_LIMIT: "rate_limit",
	QUOTA: "quota",
	CONTEXT_LENGTH: "context_length",
	TIMEOUT: "timeout",
	NETWORK: "network",
	PROVIDER_UNAVAILABLE: "provider_unavailable",
	INVALID_REQUEST: "invalid_request",
	UNAVAILABLE: "unavailable",
} as const;

export type TerminalErrorCategory = (typeof TERMINAL_ERROR_CATEGORY)[keyof typeof TERMINAL_ERROR_CATEGORY];

export interface AgentEndEvent {
	type: typeof TASK_EVENT.AGENT_END;
	text: string;
	outcome: "success" | "error" | "aborted" | "empty";
	diagnostic?: string;
	/** Present only when outcome is "error". */
	errorCategory?: TerminalErrorCategory;
	/** A local bridge login failure must not cool the model for other sessions. */
	loginOnly?: true;
	/** The provider's error text, sanitized to one bounded line; only with outcome "error" (#3027). */
	detail?: string;
}
export interface AgentSettledEvent { type: typeof TASK_EVENT.AGENT_SETTLED }
export interface ErrorEvent { type: typeof TASK_EVENT.ERROR; message: string }
export interface AskEvent { type: typeof TASK_EVENT.ASK; request: AskRequest }
export interface NoteEvent { type: typeof TASK_EVENT.NOTE; text: string }
export interface UsageEvent { type: typeof TASK_EVENT.USAGE; tokens: number; cost: number }

export type ChildUnavailable = Readonly<{ state: "unavailable" }>;
export type ChildMetadata = Readonly<{ state: "observed"; value: string }> | ChildUnavailable;
export type ChildTokenMeasurement = Readonly<{ state: "reported"; value: number }> | ChildUnavailable;
export interface ChildResponseObservation {
	/** SDK message metadata, not authenticated route or selected-model evidence. */
	readonly provider: ChildMetadata;
	readonly model: ChildMetadata;
	readonly responseModel: ChildMetadata;
	/** Exact provider-native effort when supplied, NOT Pi's selected effort. */
	readonly providerThinkingLevel: ChildMetadata;
	readonly selected: Readonly<{ provider: ChildUnavailable; model: ChildUnavailable; effort: ChildUnavailable }>;
	readonly stopReason: "stop" | "length" | "toolUse" | "error" | "aborted";
	/** Reasoning is a subset of output, not an additional token total. */
	readonly tokens: Readonly<Record<"input" | "output" | "cacheRead" | "cacheWrite" | "totalTokens" | "reasoning", ChildTokenMeasurement>>;
}
export interface ResponseObservationEvent { type: typeof TASK_EVENT.RESPONSE_OBSERVATION; observation: ChildResponseObservation }

export type TaskEvent = ResponseObservationEvent | TextEvent | ThinkingEvent | ToolStartEvent | ToolUpdateEvent | ToolEndEvent | TurnEndEvent | AgentEndEvent | AgentSettledEvent | ErrorEvent | AskEvent | NoteEvent | UsageEvent;

export interface TextItem { kind: typeof THREAD_ITEM.TEXT; text: string }
export interface ThinkingItem { kind: typeof THREAD_ITEM.THINKING; text: string }
export interface ToolItem { kind: typeof THREAD_ITEM.TOOL; callId: string; name: string; args: Record<string, unknown>; output: string; running: boolean; isError: boolean }
export interface NoteItem { kind: typeof THREAD_ITEM.NOTE; text: string }

export type ThreadItem = TextItem | ThinkingItem | ToolItem | NoteItem;

export interface ThreadLimits {
	maxItems: number;
	maxOutputChars: number;
}

export interface TaskThread {
	items: ThreadItem[];
	dropped: number;
	version: number;
	limits: ThreadLimits;
}

/**
 * Per-helper token breakdown accumulated from the final-assistant observations
 * the runner delivers at completion. Absent while a task is in flight: the
 * runner only releases that breakdown once the run settled.
 */
export interface TaskUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	reasoning: number;
}

export interface TaskRecord {
	/** Retained legacy payload, never interpreted or replayed as launch authority. */
	sddRemediation?: unknown;
	/** Exact runtime-generated SDD preflight block retained only for continuation transport. */
	sddPreflightContext?: string;
	id: string;
	agent: string;
	mode: string;
	prompt: string;
	/** One line for the card: what the subagent is doing. */
	label: string;
	/** Explicit, normalized label only; unlike label, never derived from the prompt. */
	explicitLabel?: string;
	cwd: string;
	parentSessionId: string;
	/** A restriction on continuations, never a grant to register a new repository. */
	confirmedWorkspace?: string;
	status: TaskStatus;
	createdAt: number;
	startedAt: number | null;
	endedAt: number | null;
	model: string;
	/** Launch-layer token recorded next to `model` (#2180): which profile layer won.
	 * Host-computed at the launch seam; absent for requests and records that never named one. */
	modelSource?: string;
	/** Set when the run moved to a fallback model: the model it moved away from first. */
	fallbackFrom?: string;
	thinking: string | undefined;
	sessionPath: string | null;
	error: string | null;
	/** Absent: no warning. Empty: output uncollected but job identities unavailable. */
	uncollectedJobs?: string[];
	result: string | null;
	lastStep: string;
	lastActivityAt: number;
	turns: number;
	toolCalls: number;
	tokens: number;
	cost: number;
	/** Final-assistant token breakdown, recorded by the owner at completion. */
	usage?: TaskUsage;
}

export interface TaskSummary {
	running: number;
	queued: number;
	waiting: number;
	finished: number;
}

export type TaskListener = (task: TaskRecord, thread: TaskThread) => void;
export type SummaryListener = (summary: TaskSummary) => void;
export interface TaskStatusChange {
	readonly producerId: string;
	readonly sessionId: string;
	readonly parentSessionId: string;
	readonly taskId: string;
	readonly runId: string;
	readonly status: TaskStatus;
	readonly previousStatus?: TaskStatus;
	readonly sequence: number;
}
export type StatusChangeListener = (change: TaskStatusChange) => void | Promise<void>;

const DEFAULT_LIMITS: ThreadLimits = { maxItems: 400, maxOutputChars: 16_000 };
/** Finished tasks keep their thread weight only for this many most-recent
 * records per parent session, matching the agents view's visible history cap
 * (MAX_FINISHED_PER_SESSION in agents-view.ts, pinned by tests); older
 * terminal tasks (record, thread, run id, listeners) leave the store
 * entirely. Running tasks are never evicted. */
export const TERMINAL_RETENTION = 200;
/** Child UI requests that block on an answer; everything else (notify, setStatus, setWidget) is noise here. */
export const DIALOG_METHODS: ReadonlySet<string> = new Set(["select", "confirm", "input", "editor"]);
/** The one child notify that reaches the task thread: requested --tools the child does not have (#1690). */
export const MISSING_TOOLS_NOTE_PREFIX = "gentle-agents: requested tools missing in child:";
const LABEL_MAX = 72;
const TEXT_CAP = 20_000;
const ELLIPSIS = "…";

function clean(value: unknown): string {
	return typeof value === "string" ? sanitizeTerminalText(value) : "";
}

function contentText(content: unknown): string {
	if (!Array.isArray(content)) return "";
	return content
		.map((part) => (part && typeof part === "object" && (part as { type?: string }).type === "text" ? clean((part as { text?: unknown }).text) : ""))
		.filter((text) => text.length > 0)
		.join("\n");
}

function keepTail(text: string, max: number): string {
	return text.length <= max ? text : `${ELLIPSIS}${text.slice(text.length - max + 1)}`;
}

const ERROR_SCAN_MAX = 4096;
const ERROR_IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
// First match wins: specific causes before the generic statuses they share
// (quota and context errors often arrive as 429 or 400).
const ERROR_KEYWORDS: ReadonlyArray<readonly [TerminalErrorCategory, RegExp]> = [
	[TERMINAL_ERROR_CATEGORY.CONTEXT_LENGTH, /context.?length|context.?window|maximum context|prompt is too long|too many tokens/i],
	[TERMINAL_ERROR_CATEGORY.QUOTA, /quota|billing|out of budget|usage.?limit|credit balance|insufficient.?balance|monthly.?cap.?reached|used this period'?s credits/i],
	// Login prose is deliberately not a generic AUTH keyword: main added a
	// bridge-specific exact-match (ANTIGRAVITY_LOGIN_ERROR -> auth + loginOnly,
	// provider/session scoped) that generic login text would preempt, losing
	// loginOnly and structured-diagnostic precedence. The PR's #3868 case is
	// that exact string, so it still classifies AUTH through that path.
	[TERMINAL_ERROR_CATEGORY.AUTH, /unauthori[sz]ed|forbidden|authenticat|api.?key|permission.?denied/i],
	[TERMINAL_ERROR_CATEGORY.RATE_LIMIT, /rate.?limit|too many requests/i],
	[TERMINAL_ERROR_CATEGORY.TIMEOUT, /time.?out|timed out|deadline exceeded/i],
	[TERMINAL_ERROR_CATEGORY.NETWORK, /network|connection|websocket|ECONN(?:RESET|REFUSED|ABORTED)|ENOTFOUND|EAI_AGAIN|fetch failed|socket hang up|other side closed/i],
	[TERMINAL_ERROR_CATEGORY.PROVIDER_UNAVAILABLE, /overloaded|unavailable|server.?error|internal.?error|server_busy|capacity|high demand/i],
	[TERMINAL_ERROR_CATEGORY.INVALID_REQUEST, /invalid.?request|bad request/i],
];
// Only a status in a status position: leading ("429: ...", "429 {...}"),
// parenthesized ("Provider (403): ...") or labeled ("status 503", "HTTP 502").
const HTTP_STATUS = /(?:^\s*|\(|\b(?:status(?:\s+code)?|http)\s*:?\s*)([45]\d\d)(?=[\s):,{]|$)/i;

function statusCategory(status: number): TerminalErrorCategory {
	if (status === 401 || status === 403) return TERMINAL_ERROR_CATEGORY.AUTH;
	if (status === 429) return TERMINAL_ERROR_CATEGORY.RATE_LIMIT;
	if (status === 408 || status === 504) return TERMINAL_ERROR_CATEGORY.TIMEOUT;
	if (status >= 500) return TERMINAL_ERROR_CATEGORY.PROVIDER_UNAVAILABLE;
	return TERMINAL_ERROR_CATEGORY.INVALID_REQUEST;
}

function diagnosticCodes(diagnostics: unknown): string[] {
	if (!Array.isArray(diagnostics)) return [];
	return diagnostics.slice(0, 8).map((entry) => {
		const code = (entry as { error?: { code?: unknown } } | null)?.error?.code;
		return typeof code === "number" ? String(code) : typeof code === "string" && ERROR_IDENTIFIER.test(code) ? code : "";
	});
}

// Older RPC envelopes may omit the provider. Only the bridge's full diagnostic
// is a fallback signal in that case, never arbitrary login-related prose.
const ANTIGRAVITY_LOGIN_ERROR = "Antigravity login missing or expired. Run `agy acp --login` in a terminal, then retry this turn.";
type ErrorSignals = { provider?: unknown; errorMessage?: unknown; rawStopReason?: unknown; diagnostics?: unknown };

type TerminalFailure = { errorCategory: TerminalErrorCategory; loginOnly?: true };

/** Scans bounded structured signals; the scanned text itself is never retained. */
function terminalFailure(message: ErrorSignals): TerminalFailure {
	const signals = [
		typeof message.errorMessage === "string" ? message.errorMessage.slice(0, ERROR_SCAN_MAX) : "",
		typeof message.rawStopReason === "string" && ERROR_IDENTIFIER.test(message.rawStopReason) ? message.rawStopReason : "",
		...diagnosticCodes(message.diagnostics),
	].filter((signal) => signal.length > 0);
	for (const [category, pattern] of ERROR_KEYWORDS) if (signals.some((signal) => pattern.test(signal))) return { errorCategory: category };
	for (const signal of signals) {
		const status = HTTP_STATUS.exec(signal)?.[1];
		if (status) return { errorCategory: statusCategory(Number(status)) };
	}
	if ((message.provider === undefined || message.provider === "antigravity")
		&& message.errorMessage === ANTIGRAVITY_LOGIN_ERROR) return { errorCategory: TERMINAL_ERROR_CATEGORY.AUTH, loginOnly: true };
	return { errorCategory: TERMINAL_ERROR_CATEGORY.UNAVAILABLE };
}

const ERROR_DETAIL_MAX = 300;
const REDACTED = "[redacted]";
const SECRET_KEY = "(?:token|secret|password|passwd|authorization|cookie|private[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|api[ _-]?key|[a-z0-9]+[_-](?:token|secret|key))";
// A secret label followed only by whitespace (`API key <value>`); its value is redacted only when it carries a digit or
// symbol, so prose such as `the token expired` or `Invalid API key provided` stays intact.
const SPACED_SECRET = "(?:[a-z0-9]+[_-])*(?:api[ _-]?key|apikey|secret[_-]access[_-]key|secret|access[_-]?token|password|passwd|token|private[_-]?key)";
// Order matters: whole URLs and labeled credentials go before the shapes they contain.
const DETAIL_REDACTIONS: ReadonlyArray<readonly [RegExp, string]> = [
	[/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "[url]"],
	[new RegExp(`("${SECRET_KEY}"\\s*:\\s*)"(?:\\\\.|[^"\\\\])*"`, "gi"), `$1"${REDACTED}"`],
	[new RegExp(`\\b(${SECRET_KEY})(\\s*:\\s*)(?:(?:Bearer|Basic|Token)\\s+)?[^\\s,;]+`, "gi"), `$1$2${REDACTED}`],
	[new RegExp(`\\b(${SPACED_SECRET})[ \\t]+(?=[^\\s,;]*[\\d_/+=-])[^\\s,;]{6,}`, "gi"), `$1 ${REDACTED}`],
	[/\b(Bearer|Basic)\s+[^\s,;]+/gi, `$1 ${REDACTED}`],
	[/\b([A-Za-z_][\w.-]*)=[^\s&,;]+/g, `$1=${REDACTED}`],
	[/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}|\bgh[pousr]_[A-Za-z0-9_]{8,}|\bgithub_pat_[A-Za-z0-9_]{20,}|\bnpm_[A-Za-z0-9]{36}\b|\bglpat-[A-Za-z0-9_-]{20,}|\bxox[abposr]-[A-Za-z0-9-]{10,}|\bAKIA[A-Z0-9]{16}\b|\bAIza[A-Za-z0-9_-]{20,}|\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, REDACTED],
	[/(?:\/Users|\/home|\b[A-Za-z]:\\Users)[\\/][^\\/\s]+/g, "~"],
];

/** The head of `value` as one line of at most `max` characters, with credentials, URLs and home paths redacted. */
export function redactedLine(value: string, max: number): string {
	let text = value.slice(0, ERROR_SCAN_MAX);
	// A cut token may be a partial secret no pattern recognizes: drop it.
	if (value.length > ERROR_SCAN_MAX) text = text.slice(0, Math.max(0, text.search(/\s\S*$/)));
	text = clean(text);
	for (const [pattern, replacement] of DETAIL_REDACTIONS) text = text.replace(pattern, replacement);
	text = text.replace(/\s+/g, " ").trim();
	return text.length <= max ? text : `${text.slice(0, max - 1)}${ELLIPSIS}`;
}

/** The last `maxLines` non-empty lines of `value`, at most `maxChars` characters, redacted like `redactedLine` (S19). */
export function redactedTail(value: string, maxLines: number, maxChars: number): string {
	let text = value.slice(-ERROR_SCAN_MAX);
	// A cut token may be a partial secret no pattern recognizes: drop it.
	if (value.length > ERROR_SCAN_MAX) { const start = text.search(/\s/); text = start < 0 ? "" : text.slice(start); }
	text = clean(text);
	for (const [pattern, replacement] of DETAIL_REDACTIONS) text = text.replace(pattern, replacement);
	const tail = text.split(/\r?\n/).map((line) => line.replace(/\s+/g, " ").trim()).filter((line) => line.length > 0).slice(-maxLines).join("\n");
	return tail.length <= maxChars ? tail : `${ELLIPSIS}${tail.slice(tail.length - maxChars + 1)}`;
}

/** The provider's own error text as one bounded line with credentials, URLs and home paths redacted (#3027). */
function terminalErrorDetail(errorMessage: unknown): string | undefined {
	if (typeof errorMessage !== "string") return undefined;
	const text = redactedLine(errorMessage, ERROR_DETAIL_MAX);
	return text.length === 0 ? undefined : text;
}

export function assistantFailure(message: (ErrorSignals & { stopReason?: unknown }) | undefined): TerminalFailure | undefined {
	return message && clean(message.stopReason).toLowerCase() === "error" ? terminalFailure(message) : undefined;
}

/** The closed error category of a failed assistant message; undefined unless it stopped with an error. */
export function assistantErrorCategory(message: (ErrorSignals & { stopReason?: unknown }) | undefined): TerminalErrorCategory | undefined {
	return assistantFailure(message)?.errorCategory;
}

function terminalAssistant(messages: unknown): Omit<AgentEndEvent, "type"> {
	if (!Array.isArray(messages)) return { text: "", outcome: "empty", diagnostic: "assistant returned no final report" };
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		const message = messages[index] as ErrorSignals & { role?: string; content?: unknown; stopReason?: unknown };
		if (message?.role !== "assistant") continue;
		const stopReason = clean(message.stopReason).toLowerCase();
		// Never an unbounded provider payload: a closed category plus, when the
		// provider said why, one sanitized bounded line of its text (#3027).
		if (stopReason === "error") {
			const failure = terminalFailure(message);
			const { errorCategory } = failure;
			const detail = terminalErrorDetail(message.errorMessage);
			return detail === undefined
				? { text: "", outcome: "error", diagnostic: `assistant reported an error (${errorCategory})`, ...failure }
				: { text: "", outcome: "error", diagnostic: `assistant reported an error (${errorCategory}): ${detail}`, ...failure, detail };
		}
		if (stopReason === "aborted") return { text: "", outcome: "aborted", diagnostic: "assistant aborted" };
		const text = contentText(message.content);
		return text.length > 0
			? { text, outcome: "success" }
			: { text: "", outcome: "empty", diagnostic: "assistant returned no final report" };
	}
	return { text: "", outcome: "empty", diagnostic: "assistant returned no final report" };
}

type Raw = Record<string, unknown>;

function askRequest(raw: Raw): AskRequest {
	const title = clean(raw.title) || clean(raw.message) || clean(raw.method);
	return { id: String(raw.id ?? ""), method: String(raw.method ?? ""), title };
}

const CHILD_UNAVAILABLE: ChildUnavailable = Object.freeze({ state: "unavailable" });
const CHILD_SELECTION = Object.freeze({ provider: CHILD_UNAVAILABLE, model: CHILD_UNAVAILABLE, effort: CHILD_UNAVAILABLE });

function childMetadata(value: unknown, max: number): ChildMetadata {
	// Retain bounded identifier fields only; do not truncate into another identity.
	return typeof value === "string" && value.length <= max && /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(value)
		? Object.freeze({ state: "observed", value }) : CHILD_UNAVAILABLE;
}

function childTokens(value: unknown): ChildTokenMeasurement {
	// SDK default zeros are not provider-presence evidence (same as primary adapter).
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 1_000_000_000
		? Object.freeze({ state: "reported", value }) : CHILD_UNAVAILABLE;
}

function childResponse(message: Raw): ChildResponseObservation | undefined {
	const reason = message.stopReason;
	if (reason !== "stop" && reason !== "length" && reason !== "toolUse" && reason !== "error" && reason !== "aborted") return undefined;
	const usage = message.usage as Raw | undefined;
	return Object.freeze({
		provider: childMetadata(message.provider, 32), model: childMetadata(message.model, 128),
		responseModel: childMetadata(message.responseModel, 128), providerThinkingLevel: childMetadata(message.providerThinkingLevel, 32),
		// RPC has no per-request selected state; get_state observes launch only.
		selected: CHILD_SELECTION, stopReason: reason,
		tokens: Object.freeze({ input: childTokens(usage?.input), output: childTokens(usage?.output),
			cacheRead: childTokens(usage?.cacheRead), cacheWrite: childTokens(usage?.cacheWrite),
			totalTokens: childTokens(usage?.totalTokens), reasoning: childTokens(usage?.reasoning) }),
	});
}

const ARGUMENT_PROGRESS_MAX = 4096;

/** Per-child liveness evidence, separate from display events and usage.
 * RPC deltas have no sequence number. Reject duplicate fingerprints rather
 * than claiming indistinguishable repeated bytes are fresh progress. Retain
 * only hashes, never arguments; exhaustion fails closed until a new message.
 */
export class ToolArgumentProgress {
	private timestamp = -1;
	private active = false;
	private readonly blocks = new Map<number, boolean>();
	private readonly fingerprints = new Set<string>();

	observe(raw: Record<string, unknown>): boolean {
		if (raw.type === "message_start") {
			const message = raw.message as Raw | undefined;
			if (message?.role === "assistant" && typeof message.timestamp === "number" && Number.isSafeInteger(message.timestamp)
				&& message.timestamp >= 0 && message.timestamp > this.timestamp && !this.active) {
				this.timestamp = message.timestamp;
				this.active = true;
				this.blocks.clear();
				this.fingerprints.clear();
			}
			return false;
		}
		if (raw.type === "message_end" || raw.type === "agent_end" || raw.type === "agent_settled" || raw.type === "turn_end") {
			this.active = false;
			this.blocks.clear();
			this.fingerprints.clear();
			return false;
		}
		if (!this.active || raw.type !== "message_update") return false;
		const inner = raw.assistantMessageEvent as Raw | undefined;
		if (!inner || typeof inner !== "object") return false;
		const index = inner.contentIndex;
		if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0 || index >= ARGUMENT_PROGRESS_MAX) return false;
		if (inner.type === "toolcall_start") {
			// Older Pi RPC forwards SDK partial snapshots; current RPC puts the
			// identity directly on toolcall_start. Neither shape is persisted.
			const partial = inner.partial as Raw | undefined;
			const block = Array.isArray(partial?.content) ? partial.content[index] as Raw | undefined : undefined;
			const id = inner.id ?? (block?.type === "toolCall" ? block.id : undefined);
			const name = inner.toolName ?? (block?.type === "toolCall" ? block.name : undefined);
			if (typeof id === "string" && id.length > 0 && typeof name === "string" && name.length > 0 && !this.blocks.has(index)) this.blocks.set(index, true);
			return false;
		}
		if (inner.type === "toolcall_end") {
			if (this.blocks.has(index)) this.blocks.set(index, false);
			return false;
		}
		if (inner.type !== "toolcall_delta" || this.blocks.get(index) !== true || typeof inner.delta !== "string" || inner.delta.length === 0) return false;
		if (this.fingerprints.size >= ARGUMENT_PROGRESS_MAX) return false;
		const fingerprint = createHash("sha256").update(`${index}:`).update(inner.delta).digest("hex");
		if (this.fingerprints.has(fingerprint)) return false;
		this.fingerprints.add(fingerprint);
		return true;
	}
}

// One RPC line in, zero or more deltas out. Streaming deltas carry only the
// chunk; whole-message payloads that pi repeats on every update are ignored.
export function normalizeRpcEvent(raw: unknown, options: { observeResponses?: boolean } = {}): TaskEvent[] {
	if (!raw || typeof raw !== "object") return [];
	const event = raw as Raw;
	switch (event.type) {
		case "message_update": {
			const inner = event.assistantMessageEvent as Raw | undefined;
			if (!inner) return [];
			if (inner.type === "text_delta") return [{ type: TASK_EVENT.TEXT, text: clean(inner.delta) }];
			if (inner.type === "thinking_delta") return [{ type: TASK_EVENT.THINKING, text: clean(inner.delta) }];
			if (inner.type === "error") {
				const error = inner.error as Raw | undefined;
				return [{ type: TASK_EVENT.ERROR, message: clean(error?.message) || clean(inner.reason) || "unknown error" }];
			}
			return [];
		}
		case "tool_execution_start":
			return [{ type: TASK_EVENT.TOOL_START, callId: String(event.toolCallId ?? ""), name: clean(event.toolName), args: (event.args as Record<string, unknown>) ?? {} }];
		case "tool_execution_update":
			return [{ type: TASK_EVENT.TOOL_UPDATE, callId: String(event.toolCallId ?? ""), output: contentText((event.partialResult as Raw | undefined)?.content) }];
		case "tool_execution_end":
			return [{ type: TASK_EVENT.TOOL_END, callId: String(event.toolCallId ?? ""), output: contentText((event.result as Raw | undefined)?.content), isError: event.isError === true }];
		case "message_end": {
			const message = event.message as Raw | undefined;
			const usage = message?.role === "assistant" ? (message.usage as Raw | undefined) : undefined;
			const events: TaskEvent[] = [];
			if (usage) {
				const cost = usage.cost as Raw | undefined;
				events.push({ type: TASK_EVENT.USAGE, tokens: Number(usage.totalTokens ?? 0) || 0, cost: Number(cost?.total ?? 0) || 0 });
			}
			if (options.observeResponses === true && message?.role === "assistant") {
				const observation = childResponse(message);
				if (observation) events.push({ type: TASK_EVENT.RESPONSE_OBSERVATION, observation });
			}
			return events;
		}
		case "turn_end":
			return [{ type: TASK_EVENT.TURN_END }];
		case "agent_end":
			return [{ type: TASK_EVENT.AGENT_END, ...terminalAssistant(event.messages) }];
		case "agent_settled":
			return [{ type: TASK_EVENT.AGENT_SETTLED }];
		case "extension_ui_request":
			if (event.method === "notify" && typeof event.message === "string" && event.message.startsWith(MISSING_TOOLS_NOTE_PREFIX)) return [{ type: TASK_EVENT.NOTE, text: clean(event.message) }];
			return DIALOG_METHODS.has(String(event.method)) ? [{ type: TASK_EVENT.ASK, request: askRequest(event) }] : [];
		case "auto_retry_start":
			return [{ type: TASK_EVENT.NOTE, text: `retrying (${String(event.attempt ?? "?")}/${String(event.maxAttempts ?? "?")})` }];
		case "extension_error":
			return [{ type: TASK_EVENT.NOTE, text: `extension error: ${clean(event.error)}` }];
		default:
			return [];
	}
}

// The card shows one line per task: an explicit label, or the first sentence
// of the prompt clipped to a readable length.
export function taskLabel(prompt: string, label?: string): string {
	const explicit = clean(label).replace(/\s+/g, " ").trim();
	if (explicit.length > 0) return explicit.length > LABEL_MAX ? `${explicit.slice(0, LABEL_MAX - 1)}…` : explicit;
	const firstLine = clean(prompt).split("\n").map((line) => line.trim()).find((line) => line.length > 0) ?? "";
	const sentence = firstLine.split(/(?<=[.!?])\s/)[0] ?? firstLine;
	const compact = sentence.replace(/\s+/g, " ").replace(/[.:]$/, "");
	return compact.length > LABEL_MAX ? `${compact.slice(0, LABEL_MAX - 1)}…` : compact;
}

export function emptyThread(limits: Partial<ThreadLimits> = {}): TaskThread {
	return { items: [], dropped: 0, version: 0, limits: { ...DEFAULT_LIMITS, ...limits } };
}

function withItems(thread: TaskThread, items: ThreadItem[], dropped = thread.dropped): TaskThread {
	return { ...thread, items, dropped, version: thread.version + 1 };
}

function push(thread: TaskThread, item: ThreadItem): TaskThread {
	const items = [...thread.items, item];
	const overflow = Math.max(0, items.length - thread.limits.maxItems);
	return withItems(thread, overflow > 0 ? items.slice(overflow) : items, thread.dropped + overflow);
}

function appendText(thread: TaskThread, kind: typeof THREAD_ITEM.TEXT | typeof THREAD_ITEM.THINKING, raw: string): TaskThread {
	const text = clean(raw);
	if (text.length === 0) return thread;
	const last = thread.items[thread.items.length - 1];
	if (last && last.kind === kind) {
		const merged = { ...last, text: keepTail(last.text + text, TEXT_CAP) };
		return withItems(thread, [...thread.items.slice(0, -1), merged]);
	}
	return push(thread, { kind, text } as ThreadItem);
}

function updateTool(thread: TaskThread, callId: string, patch: Partial<ToolItem>): TaskThread {
	const index = thread.items.findIndex((item) => item.kind === THREAD_ITEM.TOOL && item.callId === callId);
	if (index < 0) return thread;
	const current = thread.items[index] as ToolItem;
	const next: ToolItem = { ...current, ...patch, output: keepTail(patch.output === undefined ? current.output : clean(patch.output), thread.limits.maxOutputChars) };
	const items = [...thread.items];
	items[index] = next;
	return withItems(thread, items);
}

export function askNote(request: AskRequest): string {
	return `asked: ${request.title}`;
}

export function applyTaskEvent(thread: TaskThread, event: TaskEvent): TaskThread {
	switch (event.type) {
		case TASK_EVENT.TEXT:
			return appendText(thread, THREAD_ITEM.TEXT, event.text);
		case TASK_EVENT.THINKING:
			return appendText(thread, THREAD_ITEM.THINKING, event.text);
		case TASK_EVENT.TOOL_START:
			return push(thread, { kind: THREAD_ITEM.TOOL, callId: event.callId, name: event.name, args: event.args, output: "", running: true, isError: false });
		case TASK_EVENT.TOOL_UPDATE:
			return updateTool(thread, event.callId, { output: event.output });
		case TASK_EVENT.TOOL_END:
			return updateTool(thread, event.callId, { output: event.output, running: false, isError: event.isError });
		case TASK_EVENT.ERROR:
			return push(thread, { kind: THREAD_ITEM.NOTE, text: `error: ${event.message}` });
		case TASK_EVENT.ASK:
			return push(thread, { kind: THREAD_ITEM.NOTE, text: askNote(event.request) });
		case TASK_EVENT.NOTE:
			return push(thread, { kind: THREAD_ITEM.NOTE, text: clean(event.text) });
		default:
			return thread;
	}
}

export function isFinished(status: TaskStatus): boolean {
	return FINISHED_STATUSES.includes(status);
}

// What a task event means for the record itself: the step label the widget
// shows, the counters, and the waiting/running flip around user questions.
function recordPatch(task: TaskRecord, event: TaskEvent): Partial<TaskRecord> {
	const resumed = task.status === TASK_STATUS.WAITING && event.type !== TASK_EVENT.ASK ? { status: TASK_STATUS.RUNNING } : {};
	switch (event.type) {
		case TASK_EVENT.TOOL_START:
			return { ...resumed, lastStep: event.name, toolCalls: task.toolCalls + 1 };
		case TASK_EVENT.TURN_END:
			return { ...resumed, turns: task.turns + 1 };
		case TASK_EVENT.AGENT_END:
			return event.outcome === "success"
				? { ...resumed, result: event.text, error: null, lastStep: "responded" }
				: { ...resumed, result: null, error: event.diagnostic ?? "assistant did not produce a final report", lastStep: event.diagnostic ?? "assistant failed" };
		case TASK_EVENT.ERROR:
			return { ...resumed, lastStep: `error: ${event.message}` };
		case TASK_EVENT.ASK:
			return { status: TASK_STATUS.WAITING, lastStep: askNote(event.request) };
		case TASK_EVENT.TEXT:
			return { ...resumed, lastStep: task.lastStep === "queued" || task.lastStep === "starting" ? "writing" : task.lastStep };
		case TASK_EVENT.USAGE:
			return { ...resumed, tokens: task.tokens + event.tokens, cost: task.cost + event.cost };
		default:
			return resumed;
	}
}

export function summarize(tasks: Iterable<TaskRecord>): TaskSummary {
	const summary: TaskSummary = { running: 0, queued: 0, waiting: 0, finished: 0 };
	for (const task of tasks) {
		if (task.status === TASK_STATUS.RUNNING) summary.running += 1;
		else if (task.status === TASK_STATUS.QUEUED) summary.queued += 1;
		else if (task.status === TASK_STATUS.WAITING) summary.waiting += 1;
		else summary.finished += 1;
	}
	return summary;
}

export class TaskStore {
	private readonly tasks = new Map<string, TaskRecord>();
	private readonly threads = new Map<string, TaskThread>();
	private readonly listeners = new Map<string, Set<TaskListener>>();
	private readonly summaryListeners = new Set<SummaryListener>();
	private readonly limits: Partial<ThreadLimits>;
	private readonly producerId = randomUUID();
	private sequence = 0;
	private readonly runIds = new Map<string, string>();
	private readonly statusListeners = new Set<StatusChangeListener>();
	// Insertion-ordered recency of finished tasks, oldest first (Set keeps
	// insertion order); prune evicts from the front.
	private readonly terminalOrder = new Set<string>();

	constructor(limits: Partial<ThreadLimits> = {}) {
		this.limits = limits;
	}

	add(task: TaskRecord): void {
		const previous = this.tasks.get(task.id)?.status;
		if (!this.tasks.has(task.id)) this.runIds.set(task.id, randomUUID());
		this.tasks.set(task.id, task);
		this.threads.set(task.id, emptyThread(this.limits));
		this.notifyStatus(task, previous);
		if (isFinished(task.status)) {
			this.markTerminal(task.id);
			this.listeners.delete(task.id);
			this.pruneTerminal();
		}
		this.notifySummary();
	}

	// Bring a task back from disk with its thread; a live task is never
	// overwritten by a stored copy.
	restore(task: TaskRecord, thread: TaskThread): boolean {
		if (this.tasks.has(task.id)) return false;
		this.tasks.set(task.id, task);
		this.runIds.set(task.id, randomUUID());
		this.threads.set(task.id, { ...thread, limits: { ...DEFAULT_LIMITS, ...this.limits } });
		if (isFinished(task.status)) {
			this.markTerminal(task.id);
			this.listeners.delete(task.id);
			this.pruneTerminal();
		}
		this.notifySummary();
		return true;
	}

	get(id: string): TaskRecord | undefined {
		return this.tasks.get(id);
	}

	thread(id: string): TaskThread {
		return this.threads.get(id) ?? emptyThread(this.limits);
	}

	list(parentSessionId?: string): TaskRecord[] {
		return [...this.tasks.values()]
			.filter((task) => parentSessionId === undefined || task.parentSessionId === parentSessionId)
			.sort((a, b) => b.lastActivityAt - a.lastActivityAt || b.createdAt - a.createdAt);
	}

	summary(parentSessionId?: string): TaskSummary {
		return summarize(this.list(parentSessionId));
	}

	// A status change is the only thing the summary cares about; everything
	// that happens inside a task stays with that task's listeners.
	update(id: string, patch: Partial<TaskRecord>): TaskRecord | undefined {
		const current = this.tasks.get(id);
		if (!current) return undefined;
		const next = { ...current, ...patch };
		this.tasks.set(id, next);
		this.notifyStatus(next, current.status);
		this.notifyTask(next);
		if (next.status !== current.status) {
			// The terminal transition itself is the final notification; after it
			// the task never changes, so its listeners stop costing anything.
			if (isFinished(next.status)) {
				this.listeners.delete(next.id);
				this.markTerminal(next.id);
			}
			this.pruneTerminal();
			this.notifySummary();
		}
		return next;
	}

	apply(id: string, event: TaskEvent, at: number): TaskRecord | undefined {
		const current = this.tasks.get(id);
		if (!current) return undefined;
		this.threads.set(id, applyTaskEvent(this.thread(id), event));
		return this.update(id, { ...recordPatch(current, event), lastActivityAt: at });
	}

	subscribe(id: string, listener: TaskListener): () => void {
		const set = this.listeners.get(id) ?? new Set<TaskListener>();
		set.add(listener);
		this.listeners.set(id, set);
		return () => {
			set.delete(listener);
			if (set.size === 0) this.listeners.delete(id);
		};
	}

	subscribeSummary(listener: SummaryListener): () => void {
		this.summaryListeners.add(listener);
		return () => this.summaryListeners.delete(listener);
	}

	/** Optional, content-free observer. Restores and unchanged snapshots are silent. */
	subscribeStatusChanges(listener: StatusChangeListener): () => void {
		this.statusListeners.add(listener);
		return () => { this.statusListeners.delete(listener); };
	}

	private markTerminal(id: string): void {
		if (!this.terminalOrder.has(id)) this.terminalOrder.add(id);
	}

	/** Evict the oldest finished tasks beyond TERMINAL_RETENTION per parent
	 * session, with their threads, run ids and listeners. Running tasks are
	 * never evicted; a task that left the terminal state is skipped as stale. */
	private pruneTerminal(): void {
		const finished = new Map<string, number>();
		for (const task of this.tasks.values()) {
			if (!isFinished(task.status)) continue;
			finished.set(task.parentSessionId, (finished.get(task.parentSessionId) ?? 0) + 1);
		}
		if (finished.size === 0) return;
		for (const id of this.terminalOrder) {
			const task = this.tasks.get(id);
			if (!task || !isFinished(task.status)) { this.terminalOrder.delete(id); continue; }
			const count = finished.get(task.parentSessionId) ?? 0;
			if (count <= TERMINAL_RETENTION) continue;
			this.tasks.delete(id);
			this.threads.delete(id);
			this.listeners.delete(id);
			this.runIds.delete(id);
			this.terminalOrder.delete(id);
			finished.set(task.parentSessionId, count - 1);
		}
	}

	private notifyStatus(task: TaskRecord, previousStatus?: TaskStatus): void {
		if (task.status === previousStatus) return;
		const change: TaskStatusChange = Object.freeze({ producerId: this.producerId,
			sessionId: task.parentSessionId, parentSessionId: task.parentSessionId, taskId: task.id,
			runId: this.runIds.get(task.id)!, status: task.status, previousStatus, sequence: ++this.sequence });
		for (const listener of [...this.statusListeners]) {
			try { void Promise.resolve(listener(change)).catch(() => {}); } catch { /* Observability cannot fail a mutation. */ }
		}
	}

	private notifyTask(task: TaskRecord): void {
		const set = this.listeners.get(task.id);
		if (!set) return;
		const thread = this.thread(task.id);
		for (const listener of set) listener(task, thread);
	}

	private notifySummary(): void {
		if (this.summaryListeners.size === 0) return;
		const summary = this.summary();
		for (const listener of this.summaryListeners) listener(summary);
	}
}
