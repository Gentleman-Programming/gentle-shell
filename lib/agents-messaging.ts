export const CHILD_MESSAGE_MAX_BYTES = 8 * 1024;
export const CHILD_ACK_ERROR_MAX_BYTES = 256;
export const CHILD_QUERY_ERROR_MAX_BYTES = 256;
export const CHILD_MESSAGE_MAX_INFLIGHT = 8;
export const CHILD_MESSAGE_TIMEOUT_MS = 2_000;
export const CHILD_QUERY_MAX_INFLIGHT = 4;
// A busy parent answers after its current model call and tool batch, which
// routinely takes one to two minutes. The child's query is an in-flight tool
// call meanwhile, so the stall watchdog applies its tool ceiling, not idle silence.
export const CHILD_QUERY_TIMEOUT_MS = 120_000;
// What the child reads when the deadline passes; both the child's own deadline
// and the runner's reply frame use it, so it must fit CHILD_QUERY_ERROR_MAX_BYTES.
export const CHILD_QUERY_TIMEOUT_ERROR = "Parent query timed out: the parent did not answer in time. A late answer may still arrive as a message; continue with work that does not depend on it and state the open question in your report.";

export interface NotificationFrame {
	id: string;
	kind: "notification";
	message: string;
}

export interface QueryFrame {
	id: string;
	kind: "query";
	message: string;
}

// The child's own background-job state report. It carries no model text: the
// runner reads only the bounded JSON state, acks it, and never routes it to the
// parent model.
export interface JobFrame {
	id: string;
	kind: "job";
	message: string;
}

export type ChildFrame = NotificationFrame | QueryFrame | JobFrame;

interface AckFrame {
	id: string;
	accepted: boolean;
	error?: string;
}

type ReplyFrame = { id: string; message: string } | { id: string; error: string };

export interface IpcEndpoint {
	connected?: boolean;
	send(message: unknown, callback?: (error: Error | null) => void): boolean;
	on(event: "message" | "disconnect", listener: (...args: unknown[]) => void): unknown;
}

type Cancel = () => void;
type Schedule = (fn: () => void, ms: number) => Cancel;
type Pending<T> = { resolve: (value: T) => void; reject: (error: Error) => void; cancel: Cancel };

function record(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function exact(value: Record<string, unknown>, keys: readonly string[]): boolean {
	return Object.keys(value).every((key) => keys.includes(key));
}

function wellFormedUnicode(value: string): boolean {
	for (let index = 0; index < value.length; index += 1) {
		const code = value.charCodeAt(index);
		if (code >= 0xD800 && code <= 0xDBFF) {
			const next = value.charCodeAt(index + 1);
			if (index + 1 >= value.length || next < 0xDC00 || next > 0xDFFF) return false;
			index += 1;
		} else if (code >= 0xDC00 && code <= 0xDFFF) return false;
	}
	return true;
}

function boundedText(value: unknown, maxBytes: number): value is string {
	return typeof value === "string" && wellFormedUnicode(value) && Buffer.byteLength(value, "utf8") <= maxBytes;
}

function validCorrelation(value: unknown, prefix: "n" | "q" | "j"): value is string {
	if (typeof value !== "string" || !new RegExp(`^${prefix}[1-9]\\d{0,15}$`).test(value)) return false;
	const counter = Number(value.slice(1));
	return Number.isSafeInteger(counter) && counter > 0;
}

export function validChildId(value: unknown): value is string {
	return validCorrelation(value, "n");
}

export function validChildQueryId(value: unknown): value is string {
	return validCorrelation(value, "q");
}

// Job reports use their own correlation space, so a job frame can never be
// mistaken for a notification admission or collide with its acknowledgement.
export function validChildJobId(value: unknown): value is string {
	return validCorrelation(value, "j");
}

export function validChildMessage(value: unknown): value is string {
	return boundedText(value, CHILD_MESSAGE_MAX_BYTES);
}

/** Upper bound on the running count a child job frame may report; the child's
 * own registry caps running jobs at 25, so this only rejects nonsense. */
export const CHILD_JOB_MAX_RUNNING = 1_000_000;

// Labels default to arbitrary shell text. Report only known executable families.
const jobCommands = new Set(["bash", "sh", "gh", "git", "go", "cargo", "npm", "pnpm", "yarn", "bun", "node", "python", "python3", "pytest", "make", "docker", "sleep", "shell"]);
export const CHILD_JOB_REPORT_LIMIT = 100;

export function childJobSummary(id: string, command: string): string {
	const name = command.trimStart().split(/\s/, 1)[0];
	return `${id} (${jobCommands.has(name) ? name : "shell"})`;
}

export function validJobSummaries(value: unknown): value is string[] {
	return Array.isArray(value) && value.length > 0 && value.length <= CHILD_JOB_REPORT_LIMIT && value.every(item => {
		const match = typeof item === "string" && /^(job-[1-9]\d{0,15}) \(([a-z0-9]+)\)$/.exec(item);
		return match && jobCommands.has(match[2]);
	});
}

/** The bounded state a child reports about its own background jobs. */
export interface ChildJobState {
	/** Child-local sequence shared by IPC and disk, independent of RPC settlement. */
	generation?: number;
	jobs?: string[];
	running: number;
	/* True while the child still considers itself pending, even with no running job. */
	pending: boolean;
	/** RPC agent_settled ordinal for a clear report, since IPC can overtake stdout. */
	settled?: number;
}

/** Encodes the child-side job report; see `parseChildJobState`. */
export function formatChildJobState(state: ChildJobState): string {
	return JSON.stringify({ running: state.running, pending: state.pending, settled: state.settled, jobs: state.jobs, generation: state.generation });
}

/** Decodes a job frame message; undefined for anything that is not the exact shape. */
export function parseChildJobState(message: string): ChildJobState | undefined {
	let value: unknown;
	try { value = JSON.parse(message); } catch { return undefined; }
	if (!record(value) || !exact(value, ["running", "pending", "settled", "jobs", "generation"])) return undefined;
	const { running, pending, settled, jobs, generation } = value;
	if (generation !== undefined && (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 1)) return undefined;
	const version = typeof generation === "number" ? { generation } : {};
	if (typeof running !== "number" || !Number.isSafeInteger(running) || running < 0 || running > CHILD_JOB_MAX_RUNNING) return undefined;
	if (typeof pending !== "boolean") return undefined;
	if (jobs !== undefined) {
		if (!pending || settled !== undefined || !validJobSummaries(jobs)) return undefined;
		return { running, pending, jobs, ...version };
	}
	if (settled !== undefined) {
		if (running !== 0 || pending || typeof settled !== "number" || !Number.isSafeInteger(settled) || settled < 1) return undefined;
		return { running, pending, settled, ...version };
	}
	return { running, pending, ...version };
}

export function parseChildFrame(value: unknown): { frame?: ChildFrame; id?: string; error?: string } {
	if (!record(value)) return { error: "invalid child IPC frame" };
	const id = validChildQueryId(value.id) || validChildId(value.id) || validChildJobId(value.id) ? value.id : undefined;
	if (!exact(value, ["id", "kind", "message"])) return { ...(id === undefined ? {} : { id }), error: "invalid child IPC frame" };
	if (id === undefined) return { error: "invalid child IPC correlation" };
	if (value.kind !== "notification" && value.kind !== "query" && value.kind !== "job") return { id, error: "unsupported child IPC kind" };
	if (value.kind === "notification" && !validChildId(id) || value.kind === "query" && !validChildQueryId(id) || value.kind === "job" && !validChildJobId(id)) return { id, error: "invalid child IPC correlation" };
	if (!validChildMessage(value.message)) return { id, error: "invalid child IPC message" };
	return { frame: { id, kind: value.kind, message: value.message } } as { frame: ChildFrame };
}

function parseAck(value: unknown): AckFrame | undefined {
	if (!record(value) || !exact(value, ["id", "kind", "accepted", "error"]) || !validChildId(value.id) || value.kind !== "ack" || typeof value.accepted !== "boolean") return undefined;
	if (value.accepted && value.error !== undefined) return undefined;
	if (value.error !== undefined && !boundedText(value.error, CHILD_ACK_ERROR_MAX_BYTES)) return undefined;
	return { id: value.id, accepted: value.accepted, ...(typeof value.error === "string" ? { error: value.error } : {}) };
}

function parseReply(value: unknown): ReplyFrame | undefined {
	if (!record(value) || !validChildQueryId(value.id) || value.kind !== "reply") return undefined;
	if (exact(value, ["id", "kind", "message"]) && validChildMessage(value.message)) return { id: value.id, message: value.message };
	if (exact(value, ["id", "kind", "error"]) && boundedText(value.error, CHILD_QUERY_ERROR_MAX_BYTES)) return { id: value.id, error: value.error };
	return undefined;
}

// Child-side admissions make acceptance explicit, but do not imply the parent
// model read the message or that any later delivery is guaranteed.
export class ChildMessenger {
	private readonly pending = new Map<string, Pending<void>>();
	private readonly queries = new Map<string, Pending<string>>();
	private readonly endpoint: IpcEndpoint;
	private readonly schedule: Schedule;
	private nextId = 0;
	private nextQueryId = 0;
	private closed = false;

	constructor(endpoint: IpcEndpoint, schedule: Schedule = (fn, ms) => {
		const timer = setTimeout(fn, ms);
		timer.unref?.();
		return () => clearTimeout(timer);
	}) {
		this.endpoint = endpoint;
		this.schedule = schedule;
		endpoint.on("message", (value) => this.receive(value));
		endpoint.on("disconnect", () => this.close("parent notification channel closed"));
	}

	notify(message: string): Promise<void> {
		if (!this.available()) return Promise.reject(new Error("parent notification channel closed"));
		if (!validChildMessage(message)) return Promise.reject(new Error("message is not well-formed UTF-16 or exceeds 8KiB"));
		if (this.pending.size >= CHILD_MESSAGE_MAX_INFLIGHT) return Promise.reject(new Error("too many pending parent-message admissions"));
		if (this.nextId >= Number.MAX_SAFE_INTEGER) return Promise.reject(new Error("parent-message correlation exhausted"));
		return this.send(this.pending, `n${++this.nextId}`, "notification", message, CHILD_MESSAGE_TIMEOUT_MS, "parent-message admission timed out");
	}

	query(message: string): Promise<string> {
		if (!this.available()) return Promise.reject(new Error("parent notification channel closed"));
		if (!validChildMessage(message)) return Promise.reject(new Error("query is not well-formed UTF-16 or exceeds 8KiB"));
		if (this.queries.size >= CHILD_QUERY_MAX_INFLIGHT) return Promise.reject(new Error("too many pending parent queries"));
		if (this.nextQueryId >= Number.MAX_SAFE_INTEGER) return Promise.reject(new Error("parent query correlation exhausted"));
		return this.send(this.queries, `q${++this.nextQueryId}`, "query", message, CHILD_QUERY_TIMEOUT_MS, CHILD_QUERY_TIMEOUT_ERROR);
	}

	close(reason = "parent notification channel closed"): void {
		if (this.closed) return;
		this.closed = true;
		for (const id of [...this.pending.keys()]) this.settle(this.pending, id, new Error(reason));
		for (const id of [...this.queries.keys()]) this.settle(this.queries, id, new Error(reason));
	}

	private available(): boolean {
		if (!this.closed && this.endpoint.connected !== false) return true;
		this.close("parent notification channel closed");
		return false;
	}

	private send<T>(pending: Map<string, Pending<T>>, id: string, kind: "notification" | "query", message: string, timeout: number, timeoutMessage: string): Promise<T> {
		return new Promise((resolve, reject) => {
			const settle = (error?: Error, reply?: T) => this.settle(pending, id, error, reply);
			const cancel = this.schedule(() => settle(new Error(timeoutMessage)), timeout);
			pending.set(id, { resolve, reject, cancel });
			try { this.endpoint.send({ id, kind, message }, (error) => { if (error) settle(error); }); }
			catch (error) { settle(error instanceof Error ? error : new Error(String(error))); }
		});
	}

	private receive(value: unknown): void {
		const ack = parseAck(value);
		if (ack) {
			this.settle(this.pending, ack.id, ack.accepted ? undefined : new Error(ack.error || "parent rejected notification"));
			return;
		}
		const reply = parseReply(value);
		if (reply) this.settle(this.queries, reply.id, "error" in reply ? new Error(reply.error || "parent rejected query") : undefined, "message" in reply ? reply.message : undefined);
	}

	private settle<T>(pending: Map<string, Pending<T>>, id: string, error?: Error, value?: T): void {
		const entry = pending.get(id);
		if (!entry) return;
		pending.delete(id);
		entry.cancel();
		if (error) entry.reject(error);
		else entry.resolve(value as T);
	}
}
