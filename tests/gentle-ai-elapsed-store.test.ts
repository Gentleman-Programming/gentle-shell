import assert from "node:assert/strict";
import test from "node:test";
import {
	GENTLE_AI_TIMING_ENTRY,
	GentleAiElapsedTimingLedger,
	parseGentleAiTimingData,
	readGentleAiTimings,
	type GentleAiTimingEntry,
} from "../lib/gentle-ai-elapsed-store.ts";

function entry(data: unknown): GentleAiTimingEntry {
	return { type: "custom", customType: GENTLE_AI_TIMING_ENTRY, data };
}

test("timing entry parsing accepts well-formed records and rejects the rest", () => {
	assert.deepEqual(parseGentleAiTimingData({ toolCallId: "c1", startedAt: 1 }), { toolCallId: "c1", startedAt: 1 });
	assert.deepEqual(parseGentleAiTimingData({ toolCallId: "c1", startedAt: 1, endedAt: 2 }), { toolCallId: "c1", startedAt: 1, endedAt: 2 });
	for (const bad of [undefined, null, "x", 5, [], {}, { startedAt: 1 }, { toolCallId: "" }, { toolCallId: "c1" }, { toolCallId: "c1", startedAt: "x" }, { toolCallId: "c1", startedAt: Number.NaN }, { toolCallId: "c1", startedAt: 1, endedAt: "x" }]) {
		assert.equal(parseGentleAiTimingData(bad), undefined, JSON.stringify(bad) ?? String(bad));
	}
});

test("replay keeps the last timing entry per tool call and ignores foreign entries", () => {
	const entries: GentleAiTimingEntry[] = [
		{ type: "message", customType: undefined, data: null },
		{ type: "custom", customType: "gentle-pi.session-worktree/v1", data: { root: "/x" } },
		entry({ toolCallId: "a", startedAt: 1 }),
		entry({ toolCallId: "a", startedAt: 1, endedAt: 9 }),
		entry({ toolCallId: "b", startedAt: 2 }),
		entry({ toolCallId: "a", startedAt: "corrupt" }),
	];
	const timings = readGentleAiTimings(entries);
	assert.deepEqual(timings.get("a"), { toolCallId: "a", startedAt: 1, endedAt: 9 }, "the corrupt last entry is ignored, not merged");
	assert.deepEqual(timings.get("b"), { toolCallId: "b", startedAt: 2 });
	assert.equal(timings.size, 2);
});

test("the ledger persists start and end once each and skips ends without a durable start", () => {
	const appended: Array<{ type: string; data?: unknown }> = [];
	const host = { appendEntry: (type: string, data?: unknown) => appended.push({ type, data }) };
	let stored: GentleAiTimingEntry[] = [];
	const session = { getEntries: () => stored };
	const ledger = new GentleAiElapsedTimingLedger(session, host);
	ledger.recordEnd("call-1", 500);
	assert.equal(appended.length, 0, "a terminal without a durable start has nothing honest to freeze");
	ledger.recordStart("call-1", 1_000);
	ledger.recordStart("call-1", 2_000);
	assert.equal(appended.length, 1, "a repeated start stage does not append again");
	stored = appended.map((append) => ({ type: "custom", customType: append.type, data: append.data }));
	ledger.recordEnd("call-1", 31_000);
	ledger.recordEnd("call-1", 32_000);
	stored = appended.map((append) => ({ type: "custom", customType: append.type, data: append.data }));
	assert.equal(appended.length, 2, "a repeated end stage does not append again");
	assert.deepEqual(appended.map((append) => append.data), [
		{ toolCallId: "call-1", startedAt: 1_000 },
		{ toolCallId: "call-1", startedAt: 1_000, endedAt: 31_000 },
	]);
	assert.deepEqual(ledger.lookup("call-1"), { toolCallId: "call-1", startedAt: 1_000, endedAt: 31_000 });
});

test("a fresh ledger restores timings recorded by a previous one", () => {
	const appended: Array<{ type: string; data?: unknown }> = [];
	const first = new GentleAiElapsedTimingLedger({ getEntries: () => [] }, { appendEntry: (type, data) => appended.push({ type, data }) });
	first.recordStart("call-1", 1_000);
	const stored: GentleAiTimingEntry[] = appended.map((append) => ({ type: "custom", customType: append.type, data: append.data }));
	const second = new GentleAiElapsedTimingLedger({ getEntries: () => stored });
	assert.deepEqual(second.lookup("call-1"), { toolCallId: "call-1", startedAt: 1_000 });
});

test("a repeated lookup reuses the replayed timings until the session changes", () => {
	// A card without a durable record asks for its timings on every render pass,
	// and replaying walks every entry of the session. Count the walk directly.
	let walked = 0;
	const counting = (data: unknown): GentleAiTimingEntry => {
		const record = entry(data);
		return {
			get type() {
				walked++;
				return record.type;
			},
			customType: record.customType,
			data: record.data,
		};
	};
	let stored: GentleAiTimingEntry[] = [counting({ toolCallId: "call-1", startedAt: 1_000, endedAt: 2_000 })];
	const ledger = new GentleAiElapsedTimingLedger({ getEntries: () => stored });
	assert.deepEqual(ledger.lookup("call-1"), { toolCallId: "call-1", startedAt: 1_000, endedAt: 2_000 });
	const afterFirst = walked;
	assert.deepEqual(ledger.lookup("call-1"), { toolCallId: "call-1", startedAt: 1_000, endedAt: 2_000 });
	assert.equal(walked, afterFirst, "a repeated render pass must not walk the session again");
	// A later record reaches the ledger without any explicit invalidation.
	stored = [...stored, counting({ toolCallId: "call-2", startedAt: 3_000, endedAt: 4_000 })];
	assert.deepEqual(ledger.lookup("call-2"), { toolCallId: "call-2", startedAt: 3_000, endedAt: 4_000 });
	assert.ok(walked > afterFirst, "the walk runs again once the session grows");
	// A replaced array with the same entries keeps the replayed map valid.
	const grown = walked;
	stored = stored.slice();
	assert.deepEqual(ledger.lookup("call-1"), { toolCallId: "call-1", startedAt: 1_000, endedAt: 2_000 });
	assert.equal(walked, grown, "copying the array is not a change");
});

test("the replayed timings are rebuilt when the length changes under the same last entry", () => {
	// The last entry keeps its identity here, so only the length comparison can
	// notice that the session changed: this pins the cache key, not just the
	// identity check that any append would already break.
	const last = entry({ toolCallId: "call-2", startedAt: 3_000, endedAt: 4_000 });
	let stored: GentleAiTimingEntry[] = [last];
	const ledger = new GentleAiElapsedTimingLedger({ getEntries: () => stored });
	assert.equal(ledger.lookup("call-1"), undefined);
	stored = [entry({ toolCallId: "call-1", startedAt: 1_000, endedAt: 2_000 }), last];
	assert.deepEqual(ledger.lookup("call-1"), { toolCallId: "call-1", startedAt: 1_000, endedAt: 2_000 });
	stored = stored.slice(1);
	assert.equal(ledger.lookup("call-1"), undefined, "a shrunk session must not serve a stale record");
});

test("a reader that materialises fresh entry objects rebuilds instead of serving stale timings", () => {
	let data: unknown[] = [{ toolCallId: "call-1", startedAt: 1_000, endedAt: 2_000 }];
	// Same content on every call, new objects each time: the identity check fails
	// and the walk simply repeats, which is the cost it paid before the cache.
	const ledger = new GentleAiElapsedTimingLedger({
		getEntries: () => data.map((value) => ({ ...entry(value) })),
	});
	assert.deepEqual(ledger.lookup("call-1"), { toolCallId: "call-1", startedAt: 1_000, endedAt: 2_000 });
	data = [{ toolCallId: "call-1", startedAt: 1_000, endedAt: 9_000 }];
	assert.deepEqual(ledger.lookup("call-1"), { toolCallId: "call-1", startedAt: 1_000, endedAt: 9_000 });
});

test("a lookup hands out a frozen record so a caller cannot poison the next pass", () => {
	const stored = [entry({ toolCallId: "call-1", startedAt: 1_000, endedAt: 2_000 })];
	const ledger = new GentleAiElapsedTimingLedger({ getEntries: () => stored });
	const record = ledger.lookup("call-1");
	assert.ok(record !== undefined && Object.isFrozen(record));
	assert.throws(() => {
		(record as { endedAt?: number }).endedAt = 1;
	}, TypeError);
	assert.deepEqual(ledger.lookup("call-1"), { toolCallId: "call-1", startedAt: 1_000, endedAt: 2_000 });
});

test("extension events persist the coordinator outer call timing and ignore foreign tools", async () => {
 const { createGentleAiExtension } = await import("../extensions/gentle-ai.ts");
 const entries: Array<{ type: string; customType: string; data: unknown }> = [];
 const handlers = new Map<string, Array<(event: any, ctx: any) => unknown>>();
 const pi = { registerCommand() {}, registerTool() {}, appendEntry: (customType: string, data: unknown) => entries.push({ type: "custom", customType, data }),
  on(name: string, handler: (event: any, ctx: any) => unknown) { handlers.set(name, [...(handlers.get(name) ?? []), handler]); } };
 const manager = { getSessionId: () => "coordinator-timing-fixture", getCwd: () => process.cwd(), getEntries: () => entries, getBranch: () => [], getSessionFile: () => undefined };
 const ctx = { cwd: process.cwd(), hasUI: false, sessionManager: manager, ui: { notify() {}, setStatus() {}, setWidget() {} } };
 createGentleAiExtension({ nativeReviewCli: null, candidateViews: null, processEnv: { GENTLE_PI_AGENTS_CHILD: "1", GENTLE_AI_TELEMETRY: "0" } })(pi as never);
 for (const handler of handlers.get("session_start") ?? []) await handler({ reason: "new" }, ctx);
 for (const [stage, name, id] of [["tool_execution_start", "gentle_review_run", "outer"], ["tool_execution_end", "gentle_review_run", "outer"], ["tool_execution_start", "foreign", "foreign"], ["tool_execution_end", "foreign", "foreign"]]) {
  for (const handler of handlers.get(stage) ?? []) await handler({ toolName: name, toolCallId: id }, ctx);
 }
 const timing = readGentleAiTimings(entries).get("outer");
 assert.ok(timing); assert.ok(typeof timing.endedAt === "number" && timing.endedAt >= timing.startedAt);
 assert.equal(readGentleAiTimings(entries).has("foreign"), false);
 for (const handler of handlers.get("session_shutdown") ?? []) await handler({}, ctx);
});
