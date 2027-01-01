import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

// Windows does not support opening a directory for fsync with Node's fs API.
// Never suppress media errors on filesystems that do support directory sync.
export function syncDirectory(dir: string): void {
	if (process.platform === "win32") return;
	const fd = openSync(dir, "r");
	try { fsyncSync(fd); }
	catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code !== "EINVAL" && code !== "ENOTSUP") throw error;
	} finally { closeSync(fd); }
}

// Windows refuses to rename over a file while anybody has it open.
export function heldByReader(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException).code;
	return process.platform === "win32" && (code === "EPERM" || code === "EACCES" || code === "EBUSY");
}

function replaceFileSync(temp: string, target: string, attempts: number): void {
	for (let attempt = 1; ; attempt += 1) {
		try {
			return renameSync(temp, target);
		} catch (error) {
			if (attempt >= attempts || !heldByReader(error)) throw error;
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
		}
	}
}

// The child must not enter the executor until the reservation is published.
// More attempts block this process while another one reads the file. A read of
// this same process cannot end meanwhile, so they do not help with that.
export function publishJobFile(path: string, text: string, attempts = 1): void {
	const dir = resolve(dirname(path));
	const first = mkdirSync(dir, { recursive: true });
	if (first && process.platform !== "win32") {
		for (let current = dir; current !== dirname(first) && current !== dirname(current); current = dirname(current)) {
			syncDirectory(dirname(current));
		}
	}
	const temp = path + "." + randomUUID() + ".tmp";
	const fd = openSync(temp, "wx", 0o600);
	try {
		try {
			writeFileSync(fd, text);
			fsyncSync(fd);
		} finally { closeSync(fd); }
		replaceFileSync(temp, path, attempts);
		syncDirectory(dir);
	} catch (error) {
		try { rmSync(temp, { force: true }); } catch { /* Preserve the publication error. */ }
		throw error;
	}
}
