import { mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { isAbsolute, join, parse, resolve } from "node:path";
import { gentlePiConfigHome } from "./agent-home.ts";

// User-level additional directories outside the session worktree. This list is
// read only from the Gentle AI user config home: repository configuration can
// never widen the path fence. Each entry is an existing absolute directory,
// canonicalized (symlinks resolved) and matched for everything under it.
export const ADDITIONAL_DIRECTORIES_FILE = "additional-directories.json";
export const ADDITIONAL_DIRECTORIES_SCHEMA = "gentle-pi.additional-directories/v1";

export interface AdditionalDirectoriesOptions { gentlePiConfigHome?: string }

export interface AdditionalDirectoriesResolution {
	/** Canonical existing directories the user authorized; empty when malformed or missing. */
	directories: string[];
	/** The file exists but failed the strict decode; no directory is honored then. */
	malformed: boolean;
	path: string;
}

export function additionalDirectoriesPolicyPath(options: AdditionalDirectoriesOptions = {}): string {
	return join(options.gentlePiConfigHome ?? gentlePiConfigHome(), ADDITIONAL_DIRECTORIES_FILE);
}

/**
 * Resolve one human-supplied directory to its canonical path. Rejects relative
 * paths without a base, missing paths, non-directories and the filesystem root.
 */
export function canonicalAdditionalDirectory(input: string, baseCwd?: string): string {
	if (typeof input !== "string" || input.length === 0 || input.includes("\0")) throw new Error("Additional directory must be a non-empty path.");
	const candidate = baseCwd === undefined ? input : resolve(baseCwd, input);
	if (!isAbsolute(candidate)) throw new Error("Additional directory must be an absolute path.");
	const canonical = realpathSync.native(candidate);
	if (parse(canonical).root === canonical) throw new Error("The filesystem root cannot be an additional directory.");
	if (!statSync(canonical).isDirectory()) throw new Error("Additional directory must be an existing directory.");
	return canonical;
}

/** Strict decode: exact schema and keys, every entry an absolute path string. */
export function parseAdditionalDirectoriesPolicyFile(raw: string): string[] | undefined {
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch {
		return undefined;
	}
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const record = value as Record<string, unknown>;
	const keys = Object.keys(record);
	if (keys.length !== 2 || !keys.includes("schema") || !keys.includes("directories")) return undefined;
	if (record.schema !== ADDITIONAL_DIRECTORIES_SCHEMA || !Array.isArray(record.directories)) return undefined;
	const directories: string[] = [];
	for (const entry of record.directories) {
		if (typeof entry !== "string" || entry.length === 0 || entry.includes("\0") || !isAbsolute(entry)) return undefined;
		directories.push(entry);
	}
	return directories;
}

function existingDirectory(entry: string): string | undefined {
	try {
		return canonicalAdditionalDirectory(entry);
	} catch {
		return undefined;
	}
}

/** Load the user-level list. A missing file grants nothing; a malformed file grants nothing. */
export function resolveAdditionalDirectories(options: AdditionalDirectoriesOptions = {}): AdditionalDirectoriesResolution {
	const path = additionalDirectoriesPolicyPath(options);
	let raw: string;
	try {
		raw = readFileSync(path, "utf8");
	} catch (error) {
		const missing = typeof error === "object" && error !== null && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT";
		return { directories: [], malformed: !missing, path };
	}
	const parsed = parseAdditionalDirectoriesPolicyFile(raw);
	if (parsed === undefined) return { directories: [], malformed: true, path };
	const directories: string[] = [];
	for (const entry of parsed) {
		const canonical = existingDirectory(entry);
		if (canonical !== undefined && !directories.includes(canonical)) directories.push(canonical);
	}
	return { directories, malformed: false, path };
}

/**
 * Atomic private replacement of the user-level list. Malformed or unreadable
 * existing configuration refuses the write: a human repairs it first.
 */
export function writeAdditionalDirectoriesPolicy(directories: readonly string[], options: AdditionalDirectoriesOptions = {}): string {
	const resolution = resolveAdditionalDirectories(options);
	if (resolution.malformed) throw new Error("Additional directories configuration is malformed or unreadable; repair it before saving.");
	const canonical: string[] = [];
	for (const entry of directories) {
		const normalized = canonicalAdditionalDirectory(entry);
		if (!canonical.includes(normalized)) canonical.push(normalized);
	}
	const path = resolution.path;
	const home = options.gentlePiConfigHome ?? gentlePiConfigHome();
	const temporary = `${path}.${randomUUID()}.tmp`;
	mkdirSync(home, { recursive: true });
	try {
		writeFileSync(temporary, `${JSON.stringify({ schema: ADDITIONAL_DIRECTORIES_SCHEMA, directories: canonical }, null, "\t")}\n`, { flag: "wx", mode: 0o600 });
		if (resolveAdditionalDirectories(options).malformed) throw new Error("Additional directories configuration changed or is unreadable.");
		renameSync(temporary, path);
	} finally {
		try { unlinkSync(temporary); } catch { /* Rename already consumed it. */ }
	}
	return path;
}
