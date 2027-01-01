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
	writeJsonFileAtomicallySync(file(dir, key) + ".open", key);
	return key;
}

export function checkpointJobs(dir: string, key: string, state: ChildJobState): void {
	// Never create a file for an unallocated key or in an unrelated profile.
	const path = file(dir, key);
	lstatSync(path + ".open");
	read(dir, key);
	writeJsonFileAtomicallySync(path, JSON.stringify({ key, state }));
	// If recovery raced the write, refuse execution. Otherwise its final
	// snapshot necessarily follows publication of this reservation.
	lstatSync(path + ".open");
}

export function readJobCheckpoint(dir: string, task: TaskRecord, recovering = false): ChildJobState | undefined {
	const key = jobKey(task);
	if (recovering) rmSync(file(dir, key) + ".open", { force: true });
	try { return read(dir, key); }
	catch (error) {
		// Leave history nonterminal on transient I/O errors so status can retry.
		const code = (error as NodeJS.ErrnoException).code;
		if (recovering && code && code !== "ENOENT") throw error;
		return undefined;
	}
}

export function forgetJobCheckpoint(dir: string, task: TaskRecord): void {
	try {
		const path = file(dir, jobKey(task));
		rmSync(path + ".open", { force: true });
		rmSync(path, { force: true });
	}
	catch { /* The terminal record takes precedence over leftover snapshots. */ }
}

export function lossMessage(reason: string, jobs: string[]): string {
	const message = reason.includes("output not collected") ? reason : `${reason}; output not collected`;
	return jobs.length ? `${message}: ${jobs.join(", ")}` : message;
}
