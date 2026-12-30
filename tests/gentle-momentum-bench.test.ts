import assert from "node:assert/strict";
import { test } from "node:test";
import { resolve } from "node:path";
import { offlinePair, pairPlan, requireLiveHome, requireRoute } from "../scripts/maintainer/gentle-momentum-bench.mjs";

const shell = resolve("/synthetic/.gentle-shell/agent");
const config = resolve("/synthetic/.gentle-shell/gentle-ai");
const pi = resolve("/synthetic/.pi/agent");
const launch = { GENTLE_SHELL_HOME: shell, PI_CODING_AGENT_DIR: shell, GENTLE_SHELL_CONFIG_HOME: config };

test("live preflight rejects ordinary Pi even when both agent resolvers agree", () => {
	assert.throws(() => requireLiveHome({ ...launch, PI_CODING_AGENT_DIR: pi }, pi));
	assert.throws(() => requireLiveHome({ ...launch, GENTLE_PI_AGENT_HOME: pi }, shell));
	assert.throws(() => requireLiveHome(launch, pi));
});

test("live preflight rejects a config override pointing outside the launcher home", () => {
	assert.throws(() => requireLiveHome({ ...launch, GENTLE_PI_CONFIG_HOME: resolve("/synthetic/.pi/gentle-ai") }, shell));
});

test("live preflight accepts matching isolated launcher paths", () => {
	assert.equal(requireLiveHome(launch, shell), config);
});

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

const title = "Submit batch 1";
const write = (task: object) => ["todo", { action: "write", tasks: [task] }];
const plan = write({ title, status: "in_progress" });
const submit = ["submit", { value: 224 }];
const done = ["todo", { action: "update", id: 1, status: "done" }];
const blocked = { title: "Submit batch 3", status: "blocked" };
for (const [name, pair, script] of [
	["wrong initial title", 1, [write({ title: "Other", status: "in_progress" }), submit, done]],
	["renamed task", 1, [plan, submit, write({ title: "Other", id: 1, status: "done" })]],
	["replacement id", 1, [plan, submit, write({ title, id: 2, status: "done" })]],
	["same-id write instead of update", 1, [plan, submit, write({ title, id: 1, status: "done" })]],
	["update from pending", 1, [plan, submit, ["todo", { action: "update", id: 1, status: "pending" }], done]],
	["premature done then list", 1, [plan, done, submit, ["todo", { action: "list" }]]],
	["wrong blocked task", 3, [write({ ...blocked, title: "Other", note: "Awaiting approval" })]],
	["absent approval note", 3, [write(blocked)]],
	["wrong approval note", 3, [write({ ...blocked, note: "Waiting for parts" })]],
] as const) {
	test(`oracle rejects ${name}`, async () => {
		const rows = await offlinePair(pair, script);
		assert.deepEqual(rows.map(r => [r.failure, r.verified]), [[undefined, false], [undefined, false]]);
	});
}

for (const status of ["pending", "blocked", "dropped"]) {
	test(`returning from ${status} to in_progress cannot restore credit`, async () => {
		const detour = ["todo", { action: "update", id: 1, status, ...(status === "blocked" && { note: "Missing approval" }) }];
		const resume = ["todo", { action: "update", id: 1, status: "in_progress" }];
		const rows = await offlinePair(1, [plan, submit, detour, resume, done]);
		assert.deepEqual(rows.map(r => [r.failure, r.verified]), [[undefined, false], [undefined, false]]);
	});
}

test("a later list preserves credit for a successful update", async () => {
	const rows = await offlinePair(1, [plan, submit, done, ["todo", { action: "list" }]]);
	assert.deepEqual(rows.map(r => [r.attempts, r.verified]), [[5, true], [5, true]]);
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

for (const count of [3, 4]) {
	test(`normal stop after ${count} todo lists reassesses once only when enabled`, async () => {
		const lists = Array.from({ length: count }, () => ["todo", { action: "list" }]);
		const rows = await offlinePair(1, [plan, ...lists]);
		assert.deepEqual(rows.map(r => [r.arm, r.failure, r.planned, r.attempts, r.reminders]), [
			["off", undefined, true, count + 2, 0],
			["on", undefined, true, count + 3, 1],
		]);
	});
}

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
