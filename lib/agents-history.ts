import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { emptyThread, isFinished, type TaskRecord, type TaskThread } from "./agents-protocol.ts";

// Gentle Agents history: one JSON file per finished task, written by the
// host after the child is gone and read back lazily when the overlay opens
// or a tool asks for a task from an earlier session. Everything is async so
// the terminal never waits on disk.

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

function parseStored(text: string): StoredTask | undefined {
	try {
		const parsed = JSON.parse(text) as Partial<StoredTask> & { confirmedSessionPath?: unknown };
		if (!isRecord(parsed.task)) return undefined;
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

function enqueue<T>(target: string, operation: () => Promise<T>): Promise<T> {
	const previous = pendingWrites.get(target) ?? Promise.resolve();
	const write = previous.then(operation);
	const settled = write.then(() => {}, () => {});
	pendingWrites.set(target, settled);
	void settled.then(() => { if (pendingWrites.get(target) === settled) pendingWrites.delete(target); });
	return write;
}

export async function saveTask(dir: string, task: TaskRecord, thread: TaskThread): Promise<void> {
	const target = fileFor(dir, task.id);
	return enqueue(target, () => writeTask(dir, target, task, thread));
}

// Check inside the same process-local queue as launch and completion saves.
// A later read outside the queue could still miss an already queued completion.
export async function reconcileInterrupted(dir: string, snapshot: StoredTask, interrupted: TaskRecord, owns: () => boolean): Promise<StoredTask | "pending" | "advanced" | undefined> {
	const target = fileFor(dir, snapshot.task.id);
	return enqueue(target, async () => {
		if (!owns()) return undefined;
		const readCurrent = async () => {
			const record = await readRecoveryTask(dir, snapshot.task.id);
			if (!owns()) return undefined;
			if (record === "unreadable") return "pending" as const;
			return record && record.task.id === snapshot.task.id &&
				record.task.parentSessionId === snapshot.task.parentSessionId && record.task.createdAt === snapshot.task.createdAt
				? record : undefined;
		};
		const current = await readCurrent();
		if (!current || current === "pending") return current;
		if (isFinished(current.task.status)) return current;
		if (!isDeepStrictEqual(current, snapshot)) return "advanced";
		try {
			await writeTask(dir, target, interrupted, snapshot.thread, owns);
		} catch {
			// Never publish a synthetic failure that did not reach disk.
			const latest = await readCurrent();
			if (latest === "pending") return latest;
			if (latest && isFinished(latest.task.status)) return latest;
			if (!latest) return undefined;
			return isDeepStrictEqual(latest, snapshot) ? "pending" : "advanced";
		}
		return owns() ? { task: interrupted, thread: snapshot.thread } : undefined;
	});
}

async function writeTask(dir: string, target: string, task: TaskRecord, thread: TaskThread, owns?: () => boolean): Promise<void> {
	await mkdir(dir, { recursive: true });
	const temp = `${target}.${process.pid}-${Math.random().toString(36).slice(2, 8)}.tmp`;
	// Older readers ignore workspace bindings. Keep their result view usable
	// without exposing a continuation they cannot validate.
	const stored = task.confirmedWorkspace === undefined ? { task, thread }
		: { task: { ...task, sessionPath: null }, thread, confirmedSessionPath: task.sessionPath };
	let published = false;
	try {
		await writeFile(temp, JSON.stringify(stored), "utf8");
		if (owns && !owns()) return;
		await rename(temp, target);
		published = true;
	} finally {
		if (!published) await rm(temp, { force: true }).catch(() => {});
	}
}

// Recovery must distinguish a removed file from a temporary loss of access.
export async function readRecoveryTask(dir: string, id: string): Promise<StoredTask | "unreadable" | undefined> {
	if (!SAFE_ID.test(id)) return undefined;
	try {
		return parseStored(await readFile(fileFor(dir, id), "utf8")) ?? "unreadable";
	} catch (error) {
		return (error as NodeJS.ErrnoException)?.code === "ENOENT" ? undefined : "unreadable";
	}
}

export async function loadStoredTask(dir: string, id: string): Promise<StoredTask | undefined> {
	const record = await readRecoveryTask(dir, id);
	return record === "unreadable" ? undefined : record;
}

async function listFiles(dir: string): Promise<string[]> {
	try {
		return (await readdir(dir)).filter((name) => name.endsWith(FILE_SUFFIX));
	} catch {
		return [];
	}
}

export async function loadHistory(dir: string): Promise<StoredTask[]> {
	const files = await listFiles(dir);
	const stored = await Promise.all(files.map(async (name) => parseStored(await readFile(join(dir, name), "utf8").catch(() => ""))));
	return stored.filter((entry): entry is StoredTask => entry !== undefined).sort((a, b) => b.task.createdAt - a.task.createdAt);
}

// Keep the newest `maxTasks` files; the rest go. Returns how many were removed.
export async function pruneHistory(dir: string, maxTasks: number): Promise<number> {
	const stored = await loadHistory(dir);
	// Preserve historical remediation payloads and any active in-flight tasks.
	const extra = stored.filter(({ task }) => task.sddRemediation === undefined && isFinished(task.status)).slice(Math.max(0, maxTasks));
	await Promise.all(extra.map((entry) => rm(fileFor(dir, entry.task.id), { force: true })));
	return extra.length;
}
