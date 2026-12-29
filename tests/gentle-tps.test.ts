import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import gentleTps from "../extensions/gentle-tps.ts";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeTpsSettings } from "../lib/tps-policy.ts";

type Usage = { input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number };

function assistant(usage: Partial<Usage>) {
	return { role: "assistant", content: [], usage };
}

const smallUsage = { input: 7, output: 20, cacheRead: 3, cacheWrite: 2, totalTokens: 32 };
const stamp = (finishedAtMs: number) => {
	const at = new Date(finishedAtMs);
	const two = (value: number) => String(value).padStart(2, "0");
	return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}:${two(at.getMinutes())}`;
};
const smallNotification = (finishedAtMs: number) => `TPS 20.0 tok/s. out ${(20).toLocaleString()}, in ${(7).toLocaleString()}, cache r/w ${(3).toLocaleString()}/${(2).toLocaleString()}, total ${(32).toLocaleString()}, 1.0s · ${stamp(finishedAtMs)}`;

function harness(t: TestContext) {
	let now = 0;
	t.mock.method(Date, "now", () => now);
	const handlers = new Map<string, (event: any, ctx: any) => void>();
	const notifications: { message: string; type: string | undefined }[] = [];
	const ctx = {
		hasUI: true,
		ui: { notify: (message: string, type?: string) => notifications.push({ message, type }) },
	};
	gentleTps({ on: (name: string, handler: (event: any, ctx: any) => void) => {
		assert.equal(handlers.has(name), false, `duplicate handler: ${name}`);
		handlers.set(name, handler);
	} } as unknown as ExtensionAPI);

	return {
		ctx,
		handlers,
		notifications,
		start(time: number) {
			now = time;
			assert.ok(handlers.has("agent_start"));
			handlers.get("agent_start")!({ type: "agent_start" }, ctx);
		},
		end(time: number, messages: unknown[]) {
			now = time;
			assert.ok(handlers.has("agent_end"));
			handlers.get("agent_end")!({ type: "agent_end", messages }, ctx);
		},
	};
}

test("reports aggregate assistant usage over the whole agent run", (t) => {
	const h = harness(t);
	assert.deepEqual([...h.handlers.keys()], ["agent_start", "agent_end"]);
	h.start(0);
	h.end(2_500, [
		{ role: "user", usage: { input: 90_000, output: 90_000, cacheRead: 90_000, cacheWrite: 90_000, totalTokens: 90_000 } },
		assistant({ input: 1_500, output: 1_000, cacheRead: 4_000, cacheWrite: 42, totalTokens: 6_542 }),
		{ role: "toolResult", usage: { input: 90_000, output: 90_000, cacheRead: 90_000, cacheWrite: 90_000, totalTokens: 90_000 } },
		assistant({ input: 250, output: 25, cacheRead: 100, cacheWrite: 8, totalTokens: 383 }),
		assistant({}),
	]);
	// Number formatting follows the host locale, just like the existing notification.
	assert.deepEqual(h.notifications, [{
		message: `TPS 410.0 tok/s. out ${(1_025).toLocaleString()}, in ${(1_750).toLocaleString()}, cache r/w ${(4_100).toLocaleString()}/${(50).toLocaleString()}, total ${(6_925).toLocaleString()}, 2.5s · ${stamp(2_500)}`,
		type: "info",
	}]);
});

test("ignores an end without a start and consumes a successful end once", (t) => {
	const h = harness(t);
	h.end(1_000, [assistant(smallUsage)]);
	assert.deepEqual(h.notifications, []);
	h.start(2_000);
	h.end(3_000, [assistant(smallUsage)]);
	assert.deepEqual(h.notifications, [{ message: smallNotification(3_000), type: "info" }]);
	h.end(4_000, [assistant({ ...smallUsage, output: 200 })]);
	assert.deepEqual(h.notifications, [{ message: smallNotification(3_000), type: "info" }]);
	h.start(5_000);
	h.end(7_000, [assistant(smallUsage)]);
	assert.deepEqual(h.notifications, [
		{ message: smallNotification(3_000), type: "info" },
		{ message: `TPS 10.0 tok/s. out ${(20).toLocaleString()}, in ${(7).toLocaleString()}, cache r/w ${(3).toLocaleString()}/${(2).toLocaleString()}, total ${(32).toLocaleString()}, 2.0s · ${stamp(7_000)}`, type: "info" },
	]);
});

test("suppresses headless runs and consumes their ends", (t) => {
	const h = harness(t);
	h.ctx.hasUI = false;
	h.start(1_000);
	h.end(2_000, [assistant(smallUsage)]);
	assert.deepEqual(h.notifications, []);
	h.ctx.hasUI = true;
	h.end(3_000, [assistant(smallUsage)]);
	assert.deepEqual(h.notifications, []);
	h.start(4_000);
	h.end(5_000, [assistant(smallUsage)]);
	assert.deepEqual(h.notifications, [{ message: smallNotification(5_000), type: "info" }]);
});

test("suppresses nonpositive elapsed time and consumes the end", (t) => {
	const h = harness(t);
	for (const endTime of [1_000, 999]) {
		h.start(1_000);
		h.end(endTime, [assistant(smallUsage)]);
		assert.deepEqual(h.notifications, []);
		h.end(2_000, [assistant(smallUsage)]);
		assert.deepEqual(h.notifications, []);
	}
});

test("suppresses nonpositive assistant output and consumes the end", (t) => {
	const h = harness(t);
	for (const output of [0, -1]) {
		h.start(1_000);
		h.end(2_000, [assistant({ ...smallUsage, output }), { role: "toolResult", usage: smallUsage }]);
		assert.deepEqual(h.notifications, []);
		h.end(3_000, [assistant(smallUsage)]);
		assert.deepEqual(h.notifications, []);
	}
});

test("a new start replaces the previous start time", (t) => {
	const h = harness(t);
	h.start(1_000);
	h.start(3_000);
	h.end(4_000, [assistant(smallUsage)]);
	assert.deepEqual(h.notifications, [{ message: smallNotification(4_000), type: "info" }]);
});

function withConfigHome(t: test.TestContext): string {
	const previous = process.env.GENTLE_PI_CONFIG_HOME;
	const home = mkdtempSync(join(tmpdir(), "tps-gate-"));
	process.env.GENTLE_PI_CONFIG_HOME = home;
	t.after(() => {
		if (previous === undefined) delete process.env.GENTLE_PI_CONFIG_HOME;
		else process.env.GENTLE_PI_CONFIG_HOME = previous;
		rmSync(home, { recursive: true, force: true });
	});
	return home;
}

test("a disabled policy suppresses the end-of-run notification", (t) => {
	const home = withConfigHome(t);
	writeTpsSettings({ enabled: false }, { gentlePiConfigHome: home });
	const h = harness(t);
	h.start(0);
	h.end(1_000, [assistant(smallUsage)]);
	assert.deepEqual(h.notifications, []);
});

test("the policy is reread every run: a later flip applies without reload", (t) => {
	const home = withConfigHome(t);
	const h = harness(t);
	h.start(0);
	h.end(1_000, [assistant(smallUsage)]);
	assert.deepEqual(h.notifications, [{ message: smallNotification(1_000), type: "info" }]);
	writeTpsSettings({ enabled: false }, { gentlePiConfigHome: home });
	h.notifications.length = 0;
	h.start(2_000);
	h.end(3_000, [assistant(smallUsage)]);
	assert.deepEqual(h.notifications, []);
	writeTpsSettings({ enabled: true }, { gentlePiConfigHome: home });
	h.start(4_000);
	h.end(5_000, [assistant(smallUsage)]);
	assert.deepEqual(h.notifications, [{ message: smallNotification(5_000), type: "info" }]);
});

test("a missing or malformed policy keeps the notification (fail open)", (t) => {
	const home = withConfigHome(t);
	const h = harness(t);
	// Missing file
	h.start(0);
	h.end(1_000, [assistant(smallUsage)]);
	assert.deepEqual(h.notifications, [{ message: smallNotification(1_000), type: "info" }]);
	h.notifications.length = 0;
	// Malformed file
	writeFileSync(join(home, "tps.json"), "{oops", "utf8");
	h.start(2_000);
	h.end(3_000, [assistant(smallUsage)]);
	assert.deepEqual(h.notifications, [{ message: smallNotification(3_000), type: "info" }]);
});
