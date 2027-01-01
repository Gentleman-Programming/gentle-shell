import { createHash } from "node:crypto";
import { lstatSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { writeJsonFileAtomicallySync } from "./agent-profiles.ts";
import { parseChildJobState, type ChildJobState } from "./agents-messaging.ts";
import type { TaskRecord } from "./agents-protocol.ts";

export const CHILD_JOB_KEY = "GENTLE_PI_CHILD_JOB_KEY";

// A new task, even in the same resumed child session, owns a separate file.
// The child receives a basename, never a path or the parent's session ID.
export function jobKey(task: TaskRecord): string {
	return createHash("sha256").update(JSON.stringify([task.id, task.createdAt, task.parentSessionId])).digest("hex");
}

function file(dir: string, key: string): string {
	if (!/^[a-f0-9]{64}$/.test(key)) throw new Error("Invalid child job key");
	return join(dir, `${key}.jobs`);
}

function read(dir: string, key: string): ChildJobState | undefined {
	const path = file(dir, key);
	const stat = lstatSync(path);
	if (!stat.isFile() || stat.size > 8192) throw new Error("Invalid child job checkpoint");
	const value = JSON.parse(readFileSync(path, "utf8"));
	if (value.key !== key) throw new Error("Mismatched child job checkpoint");
	if (value.state === null) return undefined;
	const state = parseChildJobState(JSON.stringify(value.state));
	if (!state) throw new Error("Invalid child job state");
	return state;
}

export function prepareJobCheckpoint(dir: string, task: TaskRecord): string {
	const key = jobKey(task);
	writeJsonFileAtomicallySync(file(dir, key), JSON.stringify({ key, state: null }));
	return key;
}

export function checkpointJobs(dir: string, key: string, state: ChildJobState): void {
	// Never create a file for an unallocated key or in an unrelated profile.
	read(dir, key);
	writeJsonFileAtomicallySync(file(dir, key), JSON.stringify({ key, state }));
}

export function readJobCheckpoint(dir: string, task: TaskRecord): ChildJobState | undefined {
	try { return read(dir, jobKey(task)); }
	catch { return undefined; } // Old tasks and unreadable snapshots have no trusted evidence.
}

export function forgetJobCheckpoint(dir: string, task: TaskRecord): void {
	try { rmSync(file(dir, jobKey(task)), { force: true }); }
	catch { /* The terminal record takes precedence over leftover snapshots. */ }
}

export function lossMessage(reason: string, jobs: string[]): string {
	const message = reason.includes("output not collected") ? reason : `${reason}; output not collected`;
	return jobs.length ? `${message}: ${jobs.join(", ")}` : message;
}
