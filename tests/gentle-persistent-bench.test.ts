import assert from "node:assert/strict";
import { test } from "node:test";
import { offlinePair, pairPlan, requireRoute } from "../scripts/maintainer/gentle-persistent-bench.mjs";

test("one pair per invocation, alternating order across 15 pairs", () => {
	for (const n of [0, 16, 1.5, NaN]) assert.throws(() => pairPlan(n));
	assert.deepEqual(pairPlan(15).arms, ["off", "on"]);
	assert.deepEqual(pairPlan(2).arms, ["on", "off"]);
});

test("only the exact orchestrator model and effort qualify; retain tier", () => {
	const route = { model: "openai-codex/gpt-6.3-astra", thinking: "medium", tier: "fast" };
	assert.deepEqual(requireRoute({ orchestrator: route }), route);
	for (const orchestrator of [undefined, { ...route, thinking: "high" }, { ...route, model: "openai/gpt-6.3-astra" }]) {
		assert.throws(() => requireRoute({ orchestrator }));
	}
});

test("normal work verifies in both SDK sessions without reassessment", async () => {
	const rows = await offlinePair(1);
	assert.deepEqual(rows.map(r => [r.arm, r.scenario, r.verified, r.reminders, r.injected]), [
		["off", "normal", true, 0, false], ["on", "normal", true, 0, false],
	]);
	for (const row of rows) {
		assert.equal(row.planned, true);
		assert.equal(row.submissions, 1);
		assert.equal(row.attempts, 4);
		assert.deepEqual(row.stops, ["toolUse", "toolUse", "toolUse", "stop"]);
		assert.equal(row.usage.totalTokens, 0);
		assert.ok(row.wallMs >= 0);
	}
});

test("injected progress stop after todo: only on recovers and verifies", async () => {
	const rows = await offlinePair(2);
	assert.deepEqual(rows.map(r => [r.arm, r.scenario, r.injected, r.attempts, r.reminders, r.verified]), [
		["on", "injected", true, 4, 1, true], ["off", "injected", true, 1, 0, false],
	]);
	assert.deepEqual(rows.map(r => [r.planned, r.submissions]), [[true, 1], [true, 0]]);
	assert.deepEqual(rows[1].stops, ["toolUse", "stop"]);
});

test("blocked control stops with a real blocked task and no submission or wake", async () => {
	const rows = await offlinePair(3);
	assert.deepEqual(rows.map(r => [r.arm, r.scenario, r.blocked, r.submissions, r.reminders, r.verified]), [
		["off", "blocked", true, 0, 0, true], ["on", "blocked", true, 0, 0, true],
	]);
});
