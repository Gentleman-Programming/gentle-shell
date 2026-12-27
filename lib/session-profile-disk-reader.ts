// Observable selected-record authority only, not conversation durability.
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import {
	isSessionProfileFamilyEntry,
	readSessionProfileEntry,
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
	readFile?: (path: string) => string;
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
function snapshot(value: unknown): unknown {
	// Same undefined omission/toJSON behavior as Pi's JSONL serialization. Throws
	// on cycles/BigInt; decoded copies cannot retain mutable memory references.
	try {
		return JSON.parse(JSON.stringify(value));
	} catch {
		throw new TypeError("Unserializable source snapshot");
	}
}
/**
 * Entries worth copying or comparing: profile-family records whole, every other
 * entry only as branch structure. Ordinary content has no profile meaning and
 * can hold megabytes of base64 image data (gentle-shell#4096).
 */
export function sessionProfileBranchView(
	entries: readonly unknown[],
): unknown[] {
	return entries.map((entry) => {
		if (!record(entry) || isSessionProfileFamilyEntry(entry)) return entry;
		const view: Record<string, unknown> = {};
		for (const key of ["type", "id", "parentId", "timestamp"])
			if (Object.hasOwn(entry, key)) view[key] = entry[key];
		// A compaction's kept-entry link is branch structure too; forks rewrite it.
		if (entry.type === "compaction" && Object.hasOwn(entry, "firstKeptEntryId"))
			view.firstKeptEntryId = entry.firstKeptEntryId;
		return view;
	});
}
function unavailable(
	reason: DiskProfileIndeterminateReason,
	lineNumber?: number): DiskProfileResult {
	return lineNumber === undefined
		? { status: "indeterminate", reason }
		: { status: "indeterminate", reason, lineNumber };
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
		const branch = snapshot(sessionProfileBranchView(rawBranch)) as unknown[];
		const failed = new Set(options.knownFailedEntryIds);
		let entryIndex = -1;
		for (let index = branch.length - 1; index >= 0; index--) {
			const candidate = branch[index];
			if (
				isSessionProfileFamilyEntry(candidate) &&
				!failed.has((candidate as { id?: unknown }).id as string)
			) {
				entryIndex = index;
				break;
			}
		}
		let text: string;
		try {
			text = (options.readFile ?? ((file) => readFileSync(file, "utf8")))(path);
		} catch {
			return unavailable("unreadable-file");
		}
		if (
			source.getSessionId() !== sessionId ||
			source.getSessionFile() !== path ||
			!isDeepStrictEqual(
				snapshot(sessionProfileBranchView(source.getBranch())),
				branch,
			)
		)
			return unavailable("source-changed");
		const selected = branch[entryIndex] as Record<string, unknown> | undefined;
		// Only the selected record is kept whole; other lines are validated and
		// released one at a time.
		let saved:
			| { value: Record<string, unknown>; lineNumber: number }
			| undefined;
		const diskIds = new Set<string>();
		let foundHeader = false;
		const lines = text.split("\n");
		for (let index = 0; index < lines.length; index++) {
			if (!lines[index].trim()) continue;
			const lineNumber = index + 1;
			let value: unknown;
			try {
				value = JSON.parse(lines[index]);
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
			if (diskIds.has(value.id as string) || value.id === sessionId)
				return unavailable("duplicate-id", lineNumber);
			diskIds.add(value.id as string);
			if (value.id === selected?.id) saved = { value, lineNumber };
		}
		if (!foundHeader) return unavailable("missing-header");
		if (!selected) return { status: "absent" };
		if (!saved) return unavailable("selected-record-missing");
		if (!isDeepStrictEqual(selected, saved.value))
			return unavailable("selected-record-mismatch", saved.lineNumber);
		const semantic = readSessionProfileEntry({
			type: selected.type as string,
			customType: selected.customType as string,
			data: selected.data,
		});
		return { ...semantic, entryIndex, lineNumber: saved.lineNumber };
	} catch {
		// Never expose exception messages or record contents (including getters).
		return unavailable("unserializable-source");
	}
}
