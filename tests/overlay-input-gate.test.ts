import assert from "node:assert/strict";
import test from "node:test";
import {
	beginOverlayInput,
	overlayInputActive,
	showGatedOverlay,
	waitForOverlayInputIdle,
} from "../lib/overlay-input-gate.ts";

/** Lets pending promise reactions (the gate's waiter flush) run before asserting. */
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

test("overlay input gate is idle by default and an idle wait resolves immediately", async () => {
	assert.equal(overlayInputActive(), false);
	await waitForOverlayInputIdle();
	assert.equal(overlayInputActive(), false);
});

test("overlay input gate waits until the last capturing overlay releases", async () => {
	const releaseA = beginOverlayInput();
	const releaseB = beginOverlayInput();
	assert.equal(overlayInputActive(), true);
	let resolved = false;
	const waiting = waitForOverlayInputIdle().then(() => { resolved = true; });
	await tick();
	assert.equal(resolved, false, "one open overlay keeps the wait pending");
	releaseA();
	await tick();
	assert.equal(resolved, false, "the second overlay still owns input");
	releaseB();
	await waiting;
	assert.equal(resolved, true);
	assert.equal(overlayInputActive(), false);
});

test("overlay input gate release is idempotent", async () => {
	const release = beginOverlayInput();
	release();
	release();
	assert.equal(overlayInputActive(), false);
	const releaseOther = beginOverlayInput();
	assert.equal(overlayInputActive(), true, "a double release must not cancel another overlay's registration");
	releaseOther();
	await waitForOverlayInputIdle();
});

test("overlay input gate wait rejects on an already-aborted signal", async () => {
	const release = beginOverlayInput();
	try {
		const controller = new AbortController();
		controller.abort();
		await assert.rejects(waitForOverlayInputIdle(controller.signal));
		assert.equal(overlayInputActive(), true, "an aborted wait must not release the overlay");
	} finally {
		release();
	}
});

test("overlay input gate wait rejects when aborted mid-wait and leaves no waiter behind", async () => {
	const release = beginOverlayInput();
	try {
		const controller = new AbortController();
		const waiting = waitForOverlayInputIdle(controller.signal);
		const rejected = assert.rejects(waiting);
		controller.abort();
		await rejected;
		release();
		assert.equal(overlayInputActive(), false);
		await waitForOverlayInputIdle();
	} finally {
		release();
	}
});

/** Fake ui.custom: records the options it received and resolves when the test says so. */
function gatedCustomHarness() {
	const calls: Array<{ options: unknown }> = [];
	let finish: ((value: unknown) => void) | undefined;
	let fail: ((error: Error) => void) | undefined;
	const ui = {
		custom: (_factory: unknown, options?: unknown) => {
			calls.push({ options });
			return new Promise((resolve, reject) => { finish = resolve; fail = reject; });
		},
	};
	return {
		ui,
		calls,
		resolve: (value: unknown) => finish?.(value),
		reject: (error: Error) => fail?.(error),
	};
}

const factory = (() => ({})) as never;

test("showGatedOverlay registers a capturing overlay for the lifetime of the custom call", async () => {
	const harness = gatedCustomHarness();
	const options = { overlay: true, overlayOptions: { anchor: "center" as const } };
	const pending = showGatedOverlay(harness.ui as never, factory, options);
	await tick();
	assert.equal(overlayInputActive(), true, "the open overlay owns input");
	assert.equal(harness.calls.length, 1);
	assert.equal(harness.calls[0]?.options, options, "options pass through unchanged");
	harness.resolve("done");
	assert.equal(await pending, "done");
	assert.equal(overlayInputActive(), false, "closing the overlay releases the gate");
});

test("showGatedOverlay releases the gate when the custom call rejects", async () => {
	const harness = gatedCustomHarness();
	const pending = showGatedOverlay(harness.ui as never, factory, { overlay: true });
	await tick();
	assert.equal(overlayInputActive(), true);
	harness.reject(new Error("overlay failed"));
	await assert.rejects(pending, /overlay failed/);
	assert.equal(overlayInputActive(), false);
});

test("showGatedOverlay releases the gate when ui.custom throws synchronously", () => {
	const failure = new Error("custom threw before returning a promise");
	const ui = { custom: () => { throw failure; } };
	assert.throws(() => showGatedOverlay(ui as never, factory, { overlay: true }), (error: unknown) => error === failure);
	assert.equal(overlayInputActive(), false, "a synchronous throw must not leave the gate stuck");
});

test("showGatedOverlay skips non-capturing overlays (static and dynamic options)", async () => {
	for (const overlayOptions of [
		{ nonCapturing: true },
		() => ({ nonCapturing: true }),
	]) {
		const harness = gatedCustomHarness();
		const pending = showGatedOverlay(harness.ui as never, factory, { overlay: true, overlayOptions } as never);
		await tick();
		assert.equal(overlayInputActive(), false, "a non-capturing overlay never steals focus, so it must not gate asks");
		harness.resolve(undefined);
		await pending;
	}
});

test("showGatedOverlay treats a capturing dynamic overlay as owning input", async () => {
	const harness = gatedCustomHarness();
	const pending = showGatedOverlay(harness.ui as never, factory, {
		overlay: true,
		overlayOptions: () => ({ anchor: "center" as const, nonCapturing: false }),
	} as never);
	await tick();
	assert.equal(overlayInputActive(), true);
	harness.resolve(undefined);
	await pending;
	assert.equal(overlayInputActive(), false);
});

test("showGatedOverlay passes non-overlay customs through without gating", async () => {
	const harness = gatedCustomHarness();
	const options = { blocked: { kind: "question", message: "waiting" } };
	const pending = showGatedOverlay(harness.ui as never, factory, options as never);
	await tick();
	assert.equal(overlayInputActive(), false);
	assert.equal(harness.calls[0]?.options, options);
	harness.resolve("ok");
	assert.equal(await pending, "ok");
});

test("showGatedOverlay evaluates a function-form overlayOptions once and hands pi the resolved object", async () => {
	let evaluations = 0;
	const harness = gatedCustomHarness();
	// pi evaluates a function-form getter when it mounts the overlay.
	const ui = {
		custom: (customFactory: unknown, options?: unknown) => {
			const getter = (options as { overlayOptions?: unknown } | undefined)?.overlayOptions;
			if (typeof getter === "function") { evaluations += 1; getter(); }
			return harness.ui.custom(customFactory, options);
		},
	};
	const pending = showGatedOverlay(ui as never, factory, {
		overlay: true,
		overlayOptions: () => { evaluations += 1; return { anchor: "center" as const }; },
	} as never);
	await tick();
	assert.equal(evaluations, 1, "the gate must not evaluate the getter a second time when pi mounts the overlay");
	assert.deepEqual((harness.calls[0]?.options as { overlayOptions?: unknown }).overlayOptions, { anchor: "center" });
	assert.equal(overlayInputActive(), true);
	harness.resolve("done");
	assert.equal(await pending, "done");
	assert.equal(overlayInputActive(), false);
});

test("an unbounded deferral reports one stall once it outlives the threshold", async () => {
	const release = beginOverlayInput();
	const stalls: Array<{ waitedMs: number; overlays: number }> = [];
	try {
		const waiting = waitForOverlayInputIdle(undefined, { stallAfterMs: 25, onStall: (stall) => stalls.push(stall) });
		await new Promise<void>((resolve) => setTimeout(resolve, 80));
		assert.equal(stalls.length, 1, "the stall is reported once, not on every tick");
		assert.equal(stalls[0]?.overlays, 1, "the report names how many overlays still own input");
		assert.ok((stalls[0]?.waitedMs ?? 0) >= 25, "the report carries the waited time");
		release();
		await waiting;
		await new Promise<void>((resolve) => setTimeout(resolve, 60));
		assert.equal(stalls.length, 1, "releasing clears the stall timer");
	} finally {
		release();
	}
});

test("a deferral that settles or aborts before the threshold reports no stall", async () => {
	const stalls: unknown[] = [];
	const first = beginOverlayInput();
	const waiting = waitForOverlayInputIdle(undefined, { stallAfterMs: 40, onStall: (stall) => stalls.push(stall) });
	first();
	await waiting;
	const second = beginOverlayInput();
	try {
		const controller = new AbortController();
		const aborted = waitForOverlayInputIdle(controller.signal, { stallAfterMs: 40, onStall: (stall) => stalls.push(stall) });
		controller.abort();
		await assert.rejects(aborted);
		await new Promise<void>((resolve) => setTimeout(resolve, 70));
		assert.equal(stalls.length, 0, "neither a settled nor an aborted wait keeps a stall timer alive");
	} finally {
		second();
	}
});