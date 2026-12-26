export const GENTLE_AI_TIMING_ENTRY = "gentle-ai-elapsed-timing/v1";

export interface GentleAiTimingRecord {
	toolCallId: string;
	startedAt: number;
	endedAt?: number;
}

/** What the renderer consumes: a read-only lookup keyed by pi's stable toolCallId. */
export interface GentleAiTimingLookup {
	lookup(toolCallId: string): GentleAiTimingRecord | undefined;
}

export interface GentleAiTimingEntry {
	type: string;
	customType?: string;
	data?: unknown;
}

export interface GentleAiTimingSessionReader {
	getEntries(): readonly GentleAiTimingEntry[];
}

export interface GentleAiTimingAppendHost {
	appendEntry(type: string, data?: unknown): void;
}

export function parseGentleAiTimingData(data: unknown): GentleAiTimingRecord | undefined {
	if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
	const record = data as { toolCallId?: unknown; startedAt?: unknown; endedAt?: unknown };
	if (typeof record.toolCallId !== "string" || record.toolCallId.length === 0) return undefined;
	if (typeof record.startedAt !== "number" || !Number.isFinite(record.startedAt)) return undefined;
	// Local capture + a plain typeof guard: under non-strict null checks a
	// `x === undefined` condition leaves `unknown` unnarrowed, so the finite-
	// number branch must be decided by typeof before the value is used.
	const endedAt = record.endedAt;
	if (endedAt !== undefined) {
		if (typeof endedAt !== "number" || !Number.isFinite(endedAt)) return undefined;
		return { toolCallId: record.toolCallId, startedAt: record.startedAt, endedAt };
	}
	return { toolCallId: record.toolCallId, startedAt: record.startedAt };
}

/** Replay: entries are append-only, so the last timing entry per toolCallId wins. */
export function readGentleAiTimings(entries: readonly GentleAiTimingEntry[]): Map<string, GentleAiTimingRecord> {
	const timings = new Map<string, GentleAiTimingRecord>();
	for (const entry of entries) {
		if (entry.type !== "custom" || entry.customType !== GENTLE_AI_TIMING_ENTRY) continue;
		const record = parseGentleAiTimingData(entry.data);
		if (record) timings.set(record.toolCallId, record);
	}
	return timings;
}

// No global store: the owning extension binds its own Pi API, and reading all
// entries also catches a launch that happened while the shell was absent.
/**
 * The replayed map is reused across render passes, so every caller receives the
 * same record instances. Freezing them keeps a mutating caller from poisoning a
 * later lookup; the cost is one pass over the records the walk already built.
 */
function frozen(
	timings: Map<string, GentleAiTimingRecord>,
): Map<string, GentleAiTimingRecord> {
	for (const record of timings.values()) Object.freeze(record);
	return timings;
}

export class GentleAiElapsedTimingLedger implements GentleAiTimingLookup {
	private readonly recorded = new Set<string>();
	private readonly session: GentleAiTimingSessionReader;
	private readonly host?: GentleAiTimingAppendHost;
	private replayed?: { length: number; last: GentleAiTimingEntry | undefined; timings: Map<string, GentleAiTimingRecord> };

	constructor(session: GentleAiTimingSessionReader, host?: GentleAiTimingAppendHost) {
		this.session = session;
		this.host = host;
	}

	lookup(toolCallId: string): GentleAiTimingRecord | undefined {
		return this.timings().get(toolCallId);
	}

	/** Replaying walks every entry of the session, and a card without a durable
	 * record asks for its timings on every render pass. The walk is reused while
	 * the session keeps the same size and last entry, and repeated whenever it
	 * grows, shrinks or is replaced: timing entries are append-only, so a change
	 * always shows up there and no separate invalidation can drift from it. A
	 * reader that materialises fresh entry objects on every call compares unequal
	 * and simply rebuilds, the cost it already paid before. */
	private timings(): Map<string, GentleAiTimingRecord> {
		const entries = this.session.getEntries();
		const last = entries.length === 0 ? undefined : entries[entries.length - 1];
		if (
			this.replayed === undefined ||
			this.replayed.length !== entries.length ||
			this.replayed.last !== last
		)
			this.replayed = { length: entries.length, last, timings: frozen(readGentleAiTimings(entries)) };
		return this.replayed.timings;
	}

	recordStart(toolCallId: string, startedAt: number): void {
		this.append(`${toolCallId}:start`, { toolCallId, startedAt });
	}

	recordEnd(toolCallId: string, endedAt: number): void {
		const startedAt = this.lookup(toolCallId)?.startedAt;
		// A terminal without a durable start has no honest duration to freeze.
		if (startedAt === undefined) return;
		this.append(`${toolCallId}:end`, { toolCallId, startedAt, endedAt });
	}

	private append(stage: string, data: GentleAiTimingRecord): void {
		if (this.recorded.has(stage)) return;
		this.host?.appendEntry(GENTLE_AI_TIMING_ENTRY, data);
		this.recorded.add(stage);
	}
}
