import { createHash } from "node:crypto";
import { lstatSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { publishJobFile, syncDirectory } from "./durable-job-file.ts";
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

function checksum(key: string, state: unknown): string {
	return createHash("sha256").update(JSON.stringify({ key, state })).digest("hex");
}

// The parent and other programs are done reading in milliseconds: wait for
// them for less than a second, 20 ms at a time.
const READ_ATTEMPTS = 25;

function publish(path: string, key: string, state: ChildJobState | null): void {
	const text = JSON.stringify({ key, state, checksum: checksum(key, state) });
	// Mirror the current reservation, not the previous (possibly idle) state.
	publishJobFile(path, text, READ_ATTEMPTS);
	publishJobFile(path + ".bak", text, READ_ATTEMPTS);
}

function readCopy(path: string, key: string, legacy: boolean): ChildJobState | undefined {
	const stat = lstatSync(path);
	if (!stat.isFile() || stat.size > 8192) throw new Error("Invalid child job checkpoint");
	const value = JSON.parse(readFileSync(path, "utf8"));
	if (value.key !== key) throw new Error("Mismatched child job checkpoint");
	if (!(legacy && value.checksum === undefined) && value.checksum !== checksum(key, value.state)) {
		throw new Error("Child job checksum mismatch");
	}
	if (value.state === null) return undefined;
	const state = parseChildJobState(JSON.stringify(value.state));
	if (!state) throw new Error("Invalid child job state");
	return state;
}

function missing(error: unknown): boolean {
	return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function present(path: string): boolean {
	try { lstatSync(path); return true; }
	catch (error) {
		if (!missing(error)) throw error;
		return false;
	}
}

function read(dir: string, key: string): ChildJobState | undefined {
	const path = file(dir, key);
	const backup = present(path + ".bak");
	const marker = present(path + ".open") ? path + ".open" : path + ".closed";
	const legacy = !backup && (!present(marker) || lstatSync(marker).size === key.length);
	try { return readCopy(path, key, legacy); }
	catch (error) {
		if (!backup) throw error;
		try { return readCopy(path + ".bak", key, false); }
		catch (backupError) {
			if (missing(backupError)) throw error;
			if ((error as NodeJS.ErrnoException).code && !missing(error)) throw error;
			throw backupError;
		}
	}
}

export function prepareJobCheckpoint(dir: string, task: TaskRecord): string {
	const key = jobKey(task);
	publish(file(dir, key), key, null);
	publishJobFile(file(dir, key) + ".open", "v2:" + key);
	return key;
}

export function checkpointJobs(dir: string, key: string, state: ChildJobState): void {
	// Never create a file for an unallocated key or in an unrelated profile.
	const path = file(dir, key);
	lstatSync(path + ".open");
	read(dir, key);
	publish(path, key, state);
	// If recovery raced the write, refuse execution. Otherwise its final
	// snapshot necessarily follows publication of this reservation.
	lstatSync(path + ".open");
}

export function readJobCheckpoint(dir: string, task: TaskRecord, recovering = false): ChildJobState | "unknown" | undefined {
	const key = jobKey(task);
	const path = file(dir, key);
	if (recovering && present(path + ".open")) {
		// Keep proof of allocation across interrupted recovery attempts.
		try { renameSync(path + ".open", path + ".closed"); }
		catch (error) { if (!missing(error)) throw error; }
		syncDirectory(dir);
	}
	try { return read(dir, key); }
	catch (error) {
		// Leave history nonterminal on transient I/O errors so status can retry.
		const code = (error as NodeJS.ErrnoException).code;
		if (recovering && code && !missing(error)) throw error;
		if (missing(error)) {
			try { if (!present(path + ".open") && !present(path + ".closed")) return undefined; }
			catch (statError) { if (recovering) throw statError; }
		}
		return "unknown";
	}
}

export function forgetJobCheckpoint(dir: string, task: TaskRecord): void {
	try {
		const path = file(dir, jobKey(task));
		rmSync(path + ".open", { force: true });
		rmSync(path + ".closed", { force: true });
		rmSync(path, { force: true });
		rmSync(path + ".bak", { force: true });
	}
	catch { /* The terminal record takes precedence over leftover snapshots. */ }
}

export function lossMessage(reason: string, jobs: string[]): string {
	const message = reason.includes("output not collected") ? reason : `${reason}; output not collected`;
	return jobs.length ? `${message}: ${jobs.join(", ")}` : message;
}
