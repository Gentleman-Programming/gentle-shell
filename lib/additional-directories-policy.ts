import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join, parse, resolve } from "node:path";
import { gentlePiConfigHome } from "./agent-home.ts";

// User-level additional directories outside the session worktree. This list is
// read only from the Gentle AI user config home: repository configuration can
// never widen the path fence. Each entry is an existing absolute directory,
// canonicalized (symlinks resolved) and matched for everything under it.
export const ADDITIONAL_DIRECTORIES_FILE = "additional-directories.json";
export const ADDITIONAL_DIRECTORIES_SCHEMA = "gentle-pi.additional-directories/v1";

export interface AdditionalDirectoriesOptions { gentlePiConfigHome?: string }

export type InactiveDirectoryReason = "missing" | "not-directory" | "root" | "changed";

export interface AdditionalDirectoryEntry {
	/** Absolute path exactly as persisted in the user config file. */
	path: string;
	active: boolean;
	reason?: InactiveDirectoryReason;
}

export interface AdditionalDirectoriesResolution {
	/** Canonical active directories the fence honors; empty when malformed or missing. */
	directories: string[];
	/** Every persisted entry, including inactive ones kept for status and explicit removal. */
	entries: AdditionalDirectoryEntry[];
	/** The file exists but failed the strict decode, is unreadable, or the config home is not absolute. */
	malformed: boolean;
	/** SHA-256 of the current policy file bytes; undefined when the file does not exist. */
	revision?: string;
	path: string;
}

interface PolicyLocation { home: string; path: string; absolute: boolean }

function policyLocation(options: AdditionalDirectoriesOptions = {}): PolicyLocation {
	const home = options.gentlePiConfigHome ?? gentlePiConfigHome();
	return { home, path: join(home, ADDITIONAL_DIRECTORIES_FILE), absolute: isAbsolute(home) };
}

export function additionalDirectoriesPolicyPath(options: AdditionalDirectoriesOptions = {}): string {
	return policyLocation(options).path;
}

type DirectoryProblem = InactiveDirectoryReason | "invalid" | "relative";
type DirectoryInspection = { canonical: string } | { problem: DirectoryProblem };

function inspectAdditionalDirectory(input: string, baseCwd?: string): DirectoryInspection {
	if (typeof input !== "string" || input.length === 0 || input.includes("\0")) return { problem: "invalid" };
	const candidate = baseCwd === undefined ? input : resolve(baseCwd, input);
	if (!isAbsolute(candidate)) return { problem: "relative" };
	if (parse(candidate).root === candidate) return { problem: "root" };
	const entryStat = lstatSync(candidate, { throwIfNoEntry: false });
	if (!entryStat) return { problem: "missing" };
	let canonical: string;
	try {
		canonical = realpathSync.native(candidate);
	} catch {
		return { problem: entryStat.isSymbolicLink() ? "changed" : "missing" };
	}
	if (parse(canonical).root === canonical) return { problem: "root" };
	try {
		if (!statSync(canonical).isDirectory()) return { problem: "not-directory" };
	} catch {
		return { problem: "missing" };
	}
	return { canonical };
}

/**
 * Resolve one human-supplied directory to its canonical path. Rejects relative
 * paths without a base, missing paths, non-directories and the filesystem root.
 */
export function canonicalAdditionalDirectory(input: string, baseCwd?: string): string {
	const inspection = inspectAdditionalDirectory(input, baseCwd);
	if ("canonical" in inspection) return inspection.canonical;
	switch (inspection.problem) {
		case "invalid": throw new Error("Additional directory must be a non-empty path.");
		case "relative": throw new Error("Additional directory must be an absolute path.");
		case "root": throw new Error("The filesystem root cannot be an additional directory.");
		case "changed": throw new Error("Additional directory could not be resolved safely.");
		default: throw new Error("Additional directory must be an existing directory.");
	}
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

function inspectStoredEntry(entry: string): AdditionalDirectoryEntry {
	const inspection = inspectAdditionalDirectory(entry);
	if ("canonical" in inspection) {
		// A stored grant must keep resolving to its own path: replacing the
		// directory or an ancestor with a symlink must not move the grant.
		return inspection.canonical === entry
			? { path: entry, active: true }
			: { path: entry, active: false, reason: "changed" };
	}
	switch (inspection.problem) {
		case "root": return { path: entry, active: false, reason: "root" };
		case "not-directory": return { path: entry, active: false, reason: "not-directory" };
		case "changed": return { path: entry, active: false, reason: "changed" };
		default: return { path: entry, active: false, reason: "missing" };
	}
}

/** Load the user-level list. Missing, malformed or non-absolute config grants nothing. */
export function resolveAdditionalDirectories(options: AdditionalDirectoriesOptions = {}): AdditionalDirectoriesResolution {
	const { path, absolute } = policyLocation(options);
	if (!absolute) return { directories: [], entries: [], malformed: true, path };
	let raw: string;
	try {
		raw = readFileSync(path, "utf8");
	} catch (error) {
		const missing = typeof error === "object" && error !== null && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT";
		return { directories: [], entries: [], malformed: !missing, path };
	}
	const revision = createHash("sha256").update(raw).digest("hex");
	const parsed = parseAdditionalDirectoriesPolicyFile(raw);
	if (parsed === undefined) return { directories: [], entries: [], malformed: true, revision, path };
	const entries: AdditionalDirectoryEntry[] = [];
	const directories: string[] = [];
	for (const rawEntry of parsed) {
		if (entries.some(entry => entry.path === rawEntry)) continue;
		const entry = inspectStoredEntry(rawEntry);
		entries.push(entry);
		if (entry.active && !directories.includes(entry.path)) directories.push(entry.path);
	}
	return { directories, entries, malformed: false, revision, path };
}

/**
 * Atomic private replacement of the user-level list. A malformed file or a
 * stale expected revision refuses the write, and an exclusive lock serializes
 * concurrent updates from other Gentle processes.
 */
export function writeAdditionalDirectoriesPolicy(
	directories: readonly string[],
	options: AdditionalDirectoriesOptions = {},
	expectedRevision?: string | null,
): string {
	const { home, path, absolute } = policyLocation(options);
	if (!absolute) throw new Error("Additional directories configuration home must be absolute.");
	mkdirSync(home, { recursive: true });
	const lockPath = `${path}.lock`;
	try {
		mkdirSync(lockPath);
	} catch (error) {
		if (typeof error === "object" && error !== null && "code" in error && (error as NodeJS.ErrnoException).code === "EEXIST") {
			throw new Error(`Another additional directories update is in progress; retry after it finishes (if none is running, remove ${lockPath}).`);
		}
		throw error;
	}
	try {
		const current = resolveAdditionalDirectories(options);
		if (current.malformed) throw new Error("Additional directories configuration is malformed or unreadable; repair it before saving.");
		if (expectedRevision !== undefined && (current.revision ?? null) !== expectedRevision) {
			throw new Error("Additional directories configuration changed during the update; re-read status and retry.");
		}
		const existing = new Set(current.entries.map(entry => entry.path));
		const stored: string[] = [];
		for (const entry of directories) {
			if (typeof entry !== "string" || entry.length === 0 || entry.includes("\0") || !isAbsolute(entry)) {
				throw new Error("Additional directory must be an absolute path.");
			}
			if (stored.includes(entry)) continue;
			if (existing.has(entry)) {
				// Keep inactive entries verbatim; only a new entry is canonicalized.
				stored.push(entry);
				continue;
			}
			const canonical = canonicalAdditionalDirectory(entry);
			if (!stored.includes(canonical)) stored.push(canonical);
		}
		const temporary = `${path}.${randomUUID()}.tmp`;
		try {
			writeFileSync(temporary, `${JSON.stringify({ schema: ADDITIONAL_DIRECTORIES_SCHEMA, directories: stored }, null, "\t")}\n`, { flag: "wx", mode: 0o600 });
			const recheck = resolveAdditionalDirectories(options);
			if (recheck.malformed) throw new Error("Additional directories configuration changed or is unreadable.");
			if (expectedRevision !== undefined && (recheck.revision ?? null) !== expectedRevision) {
				throw new Error("Additional directories configuration changed during the update; re-read status and retry.");
			}
			renameSync(temporary, path);
		} finally {
			try { unlinkSync(temporary); } catch { /* Rename already consumed it. */ }
		}
	} finally {
		try { rmdirSync(lockPath); } catch { /* Lock cleanup is best effort. */ }
	}
	return path;
}
