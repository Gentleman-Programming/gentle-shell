import assert from "node:assert/strict";
import test from "node:test";
import { formatFinishedAt, formatTpsSummary } from "../lib/tps-summary.ts";

test("formats the local date and 24-hour clock of the finish", () => {
	// Built from local calendar parts, so the expected text holds in any time zone.
	const finishedAtMs = new Date(2026, 11, 27, 7, 49, 30).getTime();
	assert.equal(formatFinishedAt(finishedAtMs), "2026-12-27 07:49");
});

test("pads every field to two digits", () => {
	const finishedAtMs = new Date(2026, 0, 5, 3, 4, 59).getTime();
	assert.equal(formatFinishedAt(finishedAtMs), "2026-01-05 03:04");
});

test("reports an afternoon time in 24-hour form", () => {
	const finishedAtMs = new Date(2026, 6, 14, 23, 59, 0).getTime();
	assert.equal(formatFinishedAt(finishedAtMs), "2026-07-14 23:59");
});

test("the summary keeps the token and latency text and ends with the finish", () => {
	const finishedAtMs = new Date(2026, 11, 27, 7, 49, 0).getTime();
	const line = formatTpsSummary({
		tokensPerSecond: 29.46,
		output: 347,
		input: 119,
		cacheRead: 569_280,
		cacheWrite: 0,
		totalTokens: 569_746,
		elapsedSeconds: 11.78,
		finishedAtMs,
	});
	assert.equal(
		line,
		`TPS 29.5 tok/s. out ${(347).toLocaleString()}, in ${(119).toLocaleString()}, cache r/w ${(569_280).toLocaleString()}/${(0).toLocaleString()}, total ${(569_746).toLocaleString()}, 11.8s · 2026-12-27 07:49`,
	);
});
