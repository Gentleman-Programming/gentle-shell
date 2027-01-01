import { heldByReader, publishJobFile, syncDirectory } from "./durable-job-file.ts";
import { forgetJobCheckpoint } from "./child-job-checkpoint.ts";
import { existsSync } from "node:fs";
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

// Windows refuses to rename over a file while anybody has it open, and every
// session of the profile reads these files. A reader is gone in milliseconds,
// so wait for it, for two seconds or so: giving up loses the task's result.
async function replaceFile(temp: string, target: string): Promise<void> {
	for (let attempt = 1; ; attempt += 1) {
		try {
			return await rename(temp, target);
		} catch (error) {
			if (attempt === 40 || !heldByReader(error)) throw error;
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
	}
}

async function writeTask(dir: string, target: string, task: TaskRecord, thread: TaskThread): Promise<void> {
	await mkdir(dir, { recursive: true });
	const temp = `${target}.${process.pid}-${Math.random().toString(36).slice(2, 8)}.tmp`;
	try {
		await writeFile(temp, serialize(task, thread), { mode: 0o600, flush: true });
		await replaceFile(temp, target);
		syncDirectory(dir);
	} catch (error) {
		await rm(temp, { force: true }).catch(() => {});
		throw error;
	}
	if (isFinished(task.status)) forgetJobCheckpoint(dir, task);
}

// Job-capable launches must be recoverable before the child can run a command.
export function saveJobLaunch(dir: string, task: TaskRecord, thread: TaskThread): void {
	publishJobFile(fileFor(dir, task.id), serialize(task, thread));
}

// The host records a task when it admits it. Writing that record again before
// the launch adds nothing, and fails on Windows while somebody is reading it.
export function ensureJobLaunch(dir: string, task: TaskRecord, thread: TaskThread): void {
	if (!existsSync(fileFor(dir, task.id))) saveJobLaunch(dir, task, thread);
}

function serialize(task: TaskRecord, thread: TaskThread): string {
	// Older readers ignore workspace bindings. Keep their result view usable
	// without exposing a continuation they cannot validate.
	const stored = task.confirmedWorkspace === undefined ? { task, thread }
		: { task: { ...task, sessionPath: null }, thread, confirmedSessionPath: task.sessionPath };
	return JSON.stringify(stored);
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
export async function pruneHistory(dir: string, maxTasks: number): Promise<number> {
	const stored = await loadHistory(dir);
	// Preserve historical remediation payloads and any active in-flight tasks.
	const extra = stored.filter(({ task }) => task.sddRemediation === undefined && isFinished(task.status)).slice(Math.max(0, maxTasks));
	await Promise.all(extra.map(async ({ task }) => {
		await rm(fileFor(dir, task.id), { force: true });
		forgetJobCheckpoint(dir, task);
	}));
	return extra.length;
}
