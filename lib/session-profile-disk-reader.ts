// Observable selected-record authority only, not conversation durability.
import { closeSync, openSync, readSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import {
	isSessionProfileFamilyEntry,
	readSessionProfileEntry,
	type SessionProfileEntry,
	type SessionProfileReadResult,
} from "./session-profile-persistence.ts";

export interface SessionProfileSource {
	getSessionId(): string;
	getSessionFile(): string | undefined;
	getBranch(): readonly unknown[];
}
export type DiskProfileIndeterminateReason =
	| "missing-source"
	| "invalid-candidate-metadata"
	| "unreadable-file"
	| "source-changed"
	| "invalid-record"
	| "session-header-mismatch"
	| "duplicate-id"
	| "missing-header"
	| "selected-record-missing"
	| "selected-record-mismatch"
	| "unserializable-source";
export type DiskProfileResult =
	| {
			status: "indeterminate";
			reason: DiskProfileIndeterminateReason;
			entryIndex?: never;
			lineNumber?: number;
	  }
	| (SessionProfileReadResult & { entryIndex?: number; lineNumber?: number });

export interface DiskProfileOptions {
	/** The file's text, or its lines one at a time. Defaults to reading line by
	 * line, so a session of any size costs one line of memory. */
	readFile?: (path: string) => string | Iterable<string>;
	/** Trusted caller evidence ONLY: exclude known failed appends, never arbitrary
	 * invalid/future entries. This reader owns no quarantine or append controller.
	 * Failed IDs remain excluded even if they subsequently appear on disk. */
	knownFailedEntryIds?: ReadonlySet<string>;
}

function record(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
/** Own required metadata of a profile-family candidate, before serialization. */
export function hasSessionProfileCandidateMetadata(value: unknown): boolean {
	return (
		record(value) && metadata(value) && Object.hasOwn(value, "customType")
	);
}
function metadata(value: Record<string, unknown>): boolean {
	return (
		["type", "id", "parentId", "timestamp"].every((key) =>
			Object.hasOwn(value, key),
		) &&
		typeString(value.type) &&
		typeString(value.id) &&
		typeString(value.timestamp) &&
		(value.parentId === null || typeString(value.parentId))
	);
}
function typeString(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}
/**
 * What the branch said at one moment: enough to detect a change and to verify a
 * fork, without the conversation. Ordinary entries have no profile meaning and
 * can hold megabytes of base64 image data (gentle-shell#4096), so their content
 * is never read; only the small profile-family records are copied.
 */
export type SessionProfileChain = {
	/** One JSON text per entry: a profile record whole, any other entry as its
	 * type, id, parentId and timestamp (plus a compaction's firstKeptEntryId).
	 * Texts are immutable, so later changes to the live entries cannot reach them. */
	links: string[];
	ids: unknown[];
	/** Detached profile-family records, oldest first, with their branch index. */
	records: { index: number; entry: Record<string, unknown> }[];
};
/** Throws on an unserializable profile record; callers fail closed. */
export function readSessionProfileChain(
	branch: readonly unknown[],
): SessionProfileChain {
	const chain: SessionProfileChain = { links: [], ids: [], records: [] };
	for (const [index, live] of branch.entries()) {
		let link = "null",
			id: unknown;
		if (isSessionProfileFamilyEntry(live)) {
			// Same undefined omission/toJSON behavior as Pi's JSONL serialization.
			link = JSON.stringify(live);
			const entry: unknown = JSON.parse(link);
			if (record(entry)) {
				id = entry.id;
				if (isSessionProfileFamilyEntry(entry))
					chain.records.push({ index, entry });
			}
		} else if (record(live)) {
			const structure: Record<string, unknown> = {};
			for (const key of ["type", "id", "parentId", "timestamp"])
				if (Object.hasOwn(live, key)) structure[key] = live[key];
			// A compaction's kept-entry link is structure too; forks rewrite it.
			if (live.type === "compaction" && Object.hasOwn(live, "firstKeptEntryId"))
				structure.firstKeptEntryId = live.firstKeptEntryId;
			link = JSON.stringify(structure);
			id = structure.id;
		}
		chain.links.push(link);
		chain.ids.push(id);
	}
	return chain;
}
/** Whether `links` starts with every link of `start`, in order. */
export function startsWithLinks(
	links: readonly string[],
	start: readonly string[],
): boolean {
	return (
		links.length >= start.length &&
		start.every((link, index) => link === links[index])
	);
}
export function sameLinks(a: readonly string[], b: readonly string[]): boolean {
	return a.length === b.length && startsWithLinks(a, b);
}

/** Lines of a UTF-8 file, holding only the current one. */
function* readLines(path: string): Generator<string> {
	const fd = openSync(path, "r");
	try {
		const buffer = Buffer.allocUnsafe(64 * 1024);
		// Bytes, not text: a newline byte never occurs inside a UTF-8 character.
		let pending: Buffer[] = [];
		for (;;) {
			const size = readSync(fd, buffer, 0, buffer.length, null);
			if (size === 0) break;
			const chunk = buffer.subarray(0, size);
			let start = 0;
			for (
				let end = chunk.indexOf(10);
				end !== -1;
				end = chunk.indexOf(10, start)
			) {
				pending.push(chunk.subarray(start, end));
				const line = Buffer.concat(pending).toString("utf8");
				pending = [];
				start = end + 1;
				yield line;
			}
			// The buffer is reused, so the unfinished line is copied out of it.
			if (start < size) pending.push(Buffer.from(chunk.subarray(start)));
		}
		yield Buffer.concat(pending).toString("utf8");
	} finally {
		closeSync(fd);
	}
}
/** The lines a `readFile` option supplies, or the file's own. */
export function sessionProfileLines(
	path: string,
	readFile: DiskProfileOptions["readFile"] = readLines,
): Iterable<string> {
	const content = readFile(path);
	return typeof content === "string" ? content.split("\n") : content;
}
function unavailable(
	reason: DiskProfileIndeterminateReason,
	lineNumber?: number): DiskProfileResult {
	return lineNumber === undefined
		? { status: "indeterminate", reason }
		: { status: "indeterminate", reason, lineNumber };
}

/**
 * Compare one captured branch with the session file, line by line, keeping only
 * the ids (for the duplicate check) and the selected record. The caller detects
 * a source that changed meanwhile: nothing here reads the live branch.
 */
export function corroborateSessionProfile(
	sessionId: string,
	path: string | undefined,
	chain: SessionProfileChain,
	options: DiskProfileOptions = {},
): DiskProfileResult {
	if (!typeString(path)) return unavailable("missing-source");
	const selected = chain.records.findLast(
		({ entry }) => !options.knownFailedEntryIds?.has(entry.id as string),
	);
	let saved: { value: Record<string, unknown>; lineNumber: number } | undefined;
	const diskIds = new Set<unknown>();
	let foundHeader = false;
	let lineNumber = 0;
	try {
		for (const line of sessionProfileLines(path, options.readFile)) {
			lineNumber++;
			if (!line.trim()) continue;
			let value: unknown;
			try {
				value = JSON.parse(line);
			} catch {
				// Pi's session parser skips malformed lines, so a file Pi opens must
				// not become permanently indeterminate here.
				continue;
			}
			if (!record(value)) return unavailable("invalid-record", lineNumber);
			if (!foundHeader) {
				if (value.type !== "session" || value.id !== sessionId)
					return unavailable("session-header-mismatch", lineNumber);
				foundHeader = true;
				continue;
			}
			if (!metadata(value) || value.type === "session")
				return unavailable("invalid-record", lineNumber);
			if (diskIds.has(value.id) || value.id === sessionId)
				return unavailable("duplicate-id", lineNumber);
			diskIds.add(value.id);
			if (value.id === selected?.entry.id) saved = { value, lineNumber };
		}
	} catch {
		// Only opening or reading the file can throw above.
		return unavailable("unreadable-file");
	}
	if (!foundHeader) return unavailable("missing-header");
	if (!selected) return { status: "absent" };
	if (!saved) return unavailable("selected-record-missing");
	if (!isDeepStrictEqual(selected.entry, saved.value))
		return unavailable("selected-record-mismatch", saved.lineNumber);
	const semantic = readSessionProfileEntry(
		selected.entry as unknown as SessionProfileEntry,
	);
	return { ...semantic, entryIndex: selected.index, lineNumber: saved.lineNumber };
}

/**
 * Stateless synchronous read of the captured public active branch and file.
 * No writes, SDK imports, UI, fallback policy, cache, ancestry repair or fsync.
 * An orphan selected record can be corroborated: complete disk ancestry is NOT
 * required. No external-writer/TOCTOU guarantee is implied by source checks.
 * Missing disk is conservative and does not decide future memory-only activation.
 */
export function readSessionProfileDisk(
	source: SessionProfileSource,
	options: DiskProfileOptions = {},
): DiskProfileResult {
	try {
		const sessionId = source.getSessionId();
		const path = source.getSessionFile();
		const rawBranch = source.getBranch();
		if (!typeString(sessionId) || !typeString(path) || !Array.isArray(rawBranch))
			return unavailable("missing-source");
		// Validate own required candidate metadata before serialization can hide
		// missing/inherited fields. Ordinary branch entries have no profile meaning.
		for (const raw of rawBranch) {
			if (
				isSessionProfileFamilyEntry(raw) &&
				!hasSessionProfileCandidateMetadata(raw)
			)
				return unavailable("invalid-candidate-metadata");
		}
		const chain = readSessionProfileChain(rawBranch);
		const result = corroborateSessionProfile(sessionId, path, chain, options);
		if (result.status === "indeterminate" && result.reason === "unreadable-file")
			return result;
		if (
			source.getSessionId() !== sessionId ||
			source.getSessionFile() !== path ||
			!sameLinks(readSessionProfileChain(source.getBranch()).links, chain.links)
		)
			return unavailable("source-changed");
		return result;
	} catch {
		// Never expose exception messages or record contents (including getters).
		return unavailable("unserializable-source");
	}
}
