import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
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
	const temp = `${target}.${process.pid}-${Math.random().toString(36).slice(2, 8)}.tmp`;
	// Older readers ignore workspace bindings. Keep their result view usable
	// without exposing a continuation they cannot validate.
	const stored = task.confirmedWorkspace === undefined ? { task, thread }
		: { task: { ...task, sessionPath: null }, thread, confirmedSessionPath: task.sessionPath };
	await writeFile(temp, JSON.stringify(stored), "utf8");
	await rename(temp, target);
}

export async function loadStoredTask(dir: string, id: string): Promise<StoredTask | undefined> {
	if (!SAFE_ID.test(id)) return undefined;
	try {
		return parseStored(await readFile(fileFor(dir, id), "utf8"));
	} catch {
		return undefined;
	}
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
export async function pruneHistory(dir: string, maxTasks: number, project?: { cwd: string; maxTasks: number }): Promise<number> {
	const stored = await loadHistory(dir);
	// Apply the narrower quota first so discarded local tasks never displace another project's history.
	let local = 0;
	let retained = 0;
	const extra = stored.filter(({ task }) => {
		if (task.sddRemediation !== undefined || !isFinished(task.status)) return false;
		if (project && task.cwd === project.cwd && ++local > project.maxTasks) return true;
		return ++retained > maxTasks;
	});
	await Promise.all(extra.map((entry) => rm(fileFor(dir, entry.task.id), { force: true })));
	return extra.length;
}
