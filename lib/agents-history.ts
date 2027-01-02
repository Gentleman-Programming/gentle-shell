import { createHash } from "node:crypto";
import { publishJobFile, syncDirectory } from "./durable-job-file.ts";
import { forgetJobCheckpoint, jobKey } from "./child-job-checkpoint.ts";
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { emptyThread, isFinished, TASK_STATUS, type TaskRecord, type TaskThread } from "./agents-protocol.ts";

// The parent publishes a compatible JSON record and a verified mirror.
// Job launches also have an independent, diagnostic-only ownership binding.

export interface StoredTask {
	task: TaskRecord;
	thread: TaskThread;
}

const FILE_SUFFIX = ".json";
const SAFE_ID = /^[a-z0-9-]+$/i;

export function historyDir(home: string, agentHome = join(home, ".pi", "agent")): string {
	return join(agentHome, "gentle-agents", "tasks");
}

function fileFor(dir: string, id: string): string {
	if (!SAFE_ID.test(id)) throw new Error(`invalid task id: ${id}`);
	return join(dir, `${id}${FILE_SUFFIX}`);
}

function isRecord(value: unknown): value is TaskRecord {
	const task = value as Partial<TaskRecord> | undefined;
	return typeof task?.id === "string" && typeof task.agent === "string" && typeof task.status === "string" && typeof task.createdAt === "number";
}

function digest(record: object): string {
	return createHash("sha256").update(JSON.stringify(record)).digest("hex");
}

function parseStored(text: string, id: string, legacy = false): StoredTask | undefined {
	try {
		const { checksum, ...parsed } = JSON.parse(text) as Partial<StoredTask> & { checksum?: unknown; confirmedSessionPath?: unknown };
		if (!isRecord(parsed.task) || parsed.task.id !== id) return undefined;
		if (legacy && checksum === undefined) {
			if (Object.keys(parsed).some(key => !["task", "thread", "confirmedSessionPath"].includes(key))) return undefined;
		} else if (digest(parsed) !== checksum) return undefined;
		if (parsed.confirmedSessionPath !== undefined) {
			const binding = parsed.task.confirmedWorkspace;
			parsed.task.sessionPath = typeof binding === "string" && /^[a-f0-9]{64}$/.test(binding)
				&& typeof parsed.confirmedSessionPath === "string" ? parsed.confirmedSessionPath : null;
		}
		const thread = parsed.thread && Array.isArray(parsed.thread.items) ? parsed.thread : emptyThread();
		return { task: parsed.task, thread: { ...emptyThread(), ...thread } };
	} catch {
		return undefined;
	}
}

// Writes to one task file run one after another in call order. Each write
// renames a fresh temp file over the target, so unordered writes would let a
// stale launch record land after the terminal one (#1741).
const pendingWrites = new Map<string, Promise<void>>();

export function saveTask(dir: string, task: TaskRecord, thread: TaskThread): Promise<void> {
	let target: string;
	try {
		target = fileFor(dir, task.id);
	} catch (error) {
		return Promise.reject(error);
	}
	const previous = pendingWrites.get(target) ?? Promise.resolve();
	const write = previous.catch(() => {}).then(() => writeTask(dir, target, task, thread));
	const settled = write.catch(() => {});
	pendingWrites.set(target, settled);
	void settled.then(() => { if (pendingWrites.get(target) === settled) pendingWrites.delete(target); });
	return write;
}

async function writeTask(dir: string, target: string, task: TaskRecord, thread: TaskThread): Promise<void> {
	await mkdir(dir, { recursive: true });
	const text = serialize(task, thread);
	await publishHistory(dir, target, text);
	await publishHistory(dir, join(dir, task.id + ".history"), text);
	if (isFinished(task.status)) {
		await rm(join(dir, task.id + ".recovery"), { force: true });
		forgetJobCheckpoint(dir, task);
	}
}

async function publishHistory(dir: string, target: string, text: string): Promise<void> {
	const temp = `${target}.${process.pid}-${Math.random().toString(36).slice(2, 8)}.tmp`;
	try {
		await writeFile(temp, text, { mode: 0o600, flush: true });
		await rename(temp, target);
		syncDirectory(dir);
	} catch (error) {
		await rm(temp, { force: true }).catch(() => {});
		throw error;
	}
}

// Job-capable launches must be recoverable before the child can run a command.
export function saveJobLaunch(dir: string, task: TaskRecord, thread: TaskThread): void {
	const primary = fileFor(dir, task.id);
	const text = serialize(task, thread);
	publishJobFile(primary, text);
	publishJobFile(join(dir, task.id + ".history"), text);
	const { id, createdAt, parentSessionId } = task;
	publishJobFile(join(dir, id + ".recovery"), JSON.stringify({ id, createdAt, parentSessionId, key: jobKey(task) }));
}

function serialize(task: TaskRecord, thread: TaskThread): string {
	// Older readers ignore workspace bindings. Keep their result view usable
	// without exposing a continuation they cannot validate.
	const stored = task.confirmedWorkspace === undefined ? { task, thread }
		: { task: { ...task, sessionPath: null }, thread, confirmedSessionPath: task.sessionPath };
	return JSON.stringify({ ...stored, checksum: digest(stored) });
}

// Never infer an owner or a continuation grant from a child-controlled report.
async function orphan(dir: string, id: string): Promise<StoredTask | undefined> {
	const path = join(dir, id + ".recovery");
	const stat = await lstat(path);
	if (!stat.isFile() || stat.size > 4096) return undefined;
	const data = JSON.parse(await readFile(path, "utf8"));
	const { createdAt, parentSessionId } = data;
	if (data.id !== id || !Number.isSafeInteger(createdAt) || typeof parentSessionId !== "string" || !parentSessionId) return undefined;
	const task: TaskRecord = {
		id, createdAt, parentSessionId, diagnosticOnly: true, status: TASK_STATUS.RUNNING,
		agent: "unknown", mode: "task", prompt: "", label: "Recovered job", cwd: "",
		startedAt: null, endedAt: null, model: "", thinking: undefined, sessionPath: null,
		error: "interrupted: task history unavailable", result: null, lastStep: "interrupted",
		lastActivityAt: createdAt, turns: 0, toolCalls: 0, tokens: 0, cost: 0,
	};
	return data.key === jobKey(task) ? { task, thread: emptyThread() } : undefined;
}

async function readOptional(path: string): Promise<string | undefined> {
	try { return await readFile(path, "utf8"); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		return undefined;
	}
}

export async function loadStoredTask(dir: string, id: string): Promise<StoredTask | undefined> {
	if (!SAFE_ID.test(id)) return undefined;
	try {
		const primary = await readOptional(fileFor(dir, id));
		const stored = primary && parseStored(primary, id);
		if (stored) return stored;
		const mirror = await readOptional(join(dir, id + ".history"));
		if (mirror !== undefined) {
			const backup = parseStored(mirror, id);
			if (backup) return backup;
		}
		// Even a damaged ownership binding proves this is not legacy history.
		// Only its absence permits an unchecked pre-mirror record.
		try { await lstat(join(dir, id + ".recovery")); }
		catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT" && mirror === undefined && primary) {
				return parseStored(primary, id, true);
			}
			return undefined;
		}
		return await orphan(dir, id);
	} catch {
		// Never reconcile over a temporarily unreadable history file.
		return undefined;
	}
}

export async function loadHistory(dir: string): Promise<StoredTask[]> {
	let files: string[];
	try { files = await readdir(dir); }
	catch { return []; }
	const ids = new Set<string>();
	for (const file of files) {
		const match = /^([a-zA-Z0-9-]+)\.(?:json|history|recovery)$/.exec(file);
		if (match) ids.add(match[1]);
	}
	const stored = await Promise.all([...ids].map(id => loadStoredTask(dir, id)));
	return stored.filter((entry): entry is StoredTask => entry !== undefined).sort((a, b) => b.task.createdAt - a.task.createdAt);
}

// Keep the newest `maxTasks` files; the rest go. Returns how many were removed.
export async function pruneHistory(dir: string, maxTasks: number): Promise<number> {
	const stored = await loadHistory(dir);
	// Preserve historical remediation payloads and any active in-flight tasks.
	const extra = stored.filter(({ task }) => task.sddRemediation === undefined && isFinished(task.status)).slice(Math.max(0, maxTasks));
	await Promise.all(extra.map(async ({ task }) => {
		await rm(join(dir, task.id + ".recovery"), { force: true });
		await rm(join(dir, task.id + ".history"), { force: true });
		await rm(fileFor(dir, task.id), { force: true });
		forgetJobCheckpoint(dir, task);
	}));
	return extra.length;
}
