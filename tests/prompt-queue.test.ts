import assert from "node:assert/strict";
import test from "node:test";
import { createPromptQueue } from "../lib/prompt-queue.ts";

// odd/tasks/rdd-root-causes.md S6 (#1466, #3679, #3657, #3631): human decisions go through one queue.

const deferred = <T>() => {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>(done => { resolve = done; });
	return { promise, resolve };
};
const tick = () => new Promise(resolve => setImmediate(resolve));

function fakeUi() {
	const shown: string[] = [];
	const answers: Array<(value: string | undefined) => void> = [];
	const ui = {
		select: (title: string, _options: string[]) => { shown.push(title); const d = deferred<string | undefined>(); answers.push(d.resolve); return d.promise; },
		notify: () => {},
	};
	return { ui, shown, answers };
}

test("#1466: parallel decisions are shown one at a time, each in turn, none silently blocked", async () => {
	const events: unknown[] = [];
	const queue = createPromptQueue(event => events.push(event), () => {});
	const { ui, shown, answers } = fakeUi();
	const ctx = { ui, hasUI: true };
	const first = queue.decide("First consent", ctx, c => c.ui.select("first", []));
	const second = queue.decide("Second consent", ctx, c => c.ui.select("second", []));
	await tick();
	assert.deepEqual(shown, ["first"], "the second prompt waits for the first");
	assert.equal(queue.pending, true);
	answers[0]!("Deny");
	assert.equal(await first, "Deny");
	await tick();
	assert.deepEqual(shown, ["first", "second"], "the second prompt is shown after the first is answered");
	answers[1]!("Allow once");
	assert.equal(await second, "Allow once");
	assert.equal(queue.pending, false);
	assert.deepEqual(events, [
		{ active: true, label: "First consent" }, { active: false },
		{ active: true, label: "Second consent" }, { active: false },
	], "#3679: every waiting dialog is one Herdr blocked interval");
});

test("#3679: a decision that opens no dialog emits no Herdr edge, and a failed one still releases the queue", async () => {
	const events: unknown[] = [];
	const queue = createPromptQueue(event => events.push(event), () => {});
	const { ui } = fakeUi();
	assert.equal(await queue.decide("Granted", { ui }, async () => "granted"), "granted");
	assert.deepEqual(events, []);
	await assert.rejects(queue.decide("Fails", { ui }, async () => { throw new Error("denied"); }), /denied/);
	assert.equal(await queue.decide("Next", { ui }, async () => "next"), "next");
	assert.equal(queue.pending, false);
});

test("#3631: automatic work waits for idle and runs once every pending decision settles", async () => {
	let idle = 0;
	const queue = createPromptQueue(() => {}, () => { idle++; });
	const { ui, answers } = fakeUi();
	const pending = queue.decide("Ask", { ui }, c => c.ui.select("ask", []));
	await tick();
	assert.equal(queue.pending, true);
	assert.equal(idle, 0);
	answers[0]!("Yes");
	await pending;
	await tick();
	assert.equal(queue.pending, false);
	assert.equal(idle, 1);
});

test("the wrapped context keeps every other property of the original context", async () => {
	const queue = createPromptQueue(() => {}, () => {});
	let reads = 0;
	const ctx = { ui: fakeUi().ui, get sessionManager() { reads++; return "live"; } };
	assert.equal(await queue.decide("Read", ctx, async c => c.sessionManager), "live");
	assert.equal(reads, 1, "a liveness getter is read through, not snapshotted");
});

test("R3-001: a queued decision whose caller aborts before its turn rejects at once, never asks, emits no edge, and the queue continues", async () => {
	const events: unknown[] = [];
	let idle = 0;
	const queue = createPromptQueue(event => events.push(event), () => { idle++; });
	const { ui, shown, answers } = fakeUi();
	const settledBy = (promise: Promise<unknown>) => Promise.race([promise.then(() => "resolved", (error: unknown) => error), tick().then(() => "still pending")]);
	const first = queue.decide("First", { ui }, c => c.ui.select("first", []));
	let asked = 0;
	const caller = new AbortController();
	const aborted = queue.decide("Aborted", { ui }, c => { asked++; return c.ui.select("aborted", []); }, caller.signal);
	const preAborted = AbortSignal.abort();
	const late = queue.decide("Already aborted", { ui }, c => { asked++; return c.ui.select("late", []); }, preAborted);
	const third = queue.decide("Third", { ui }, c => c.ui.select("third", []));
	assert.equal(await settledBy(late), preAborted.reason, "an already aborted caller is rejected without waiting for its turn");
	await tick();
	caller.abort();
	assert.equal(await settledBy(aborted), caller.signal.reason, "the caller's abort rejects the queued decision before the earlier one is answered");
	assert.deepEqual(shown, ["first"]);
	assert.equal(queue.pending, true, "the shown and the later decision are still pending");
	answers[0]!("Deny");
	assert.equal(await first, "Deny");
	await tick();
	await tick();
	assert.deepEqual(shown, ["first", "third"], "the queue continues past the aborted decisions");
	answers[1]!("Allow once");
	assert.equal(await third, "Allow once");
	assert.equal(asked, 0, "an aborted decision never runs its ask");
	assert.deepEqual(events, [{ active: true, label: "First" }, { active: false }, { active: true, label: "Third" }, { active: false }], "an aborted decision emits no Herdr edge");
	assert.equal(queue.pending, false);
	assert.equal(idle, 1);
});

test("R3-003: a throwing idle listener never changes a decision's result", async () => {
	const queue = createPromptQueue(() => {}, () => { throw new Error("listener failed"); });
	const { ui } = fakeUi();
	assert.equal(await queue.decide("Granted", { ui }, async () => "granted"), "granted");
	await assert.rejects(queue.decide("Denied", { ui }, async () => { throw new Error("denied"); }), /^Error: denied$/);
	assert.equal(queue.pending, false);
});
