import assert from "node:assert/strict";
import test from "node:test";
import { ModelCooldown } from "../lib/model-fallback-policy.ts";
import { createOrchestratorFallback } from "../lib/orchestrator-fallback.ts";
import type { ThinkingLevel } from "../lib/model-routing-authority.ts";

const failed = (errorMessage: string) => [{ role: "user", content: "hi" }, { role: "assistant", content: [], stopReason: "error", errorMessage }];
const ok = [{ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" }];

function setup(options: { chain?: Array<{ model: string; thinking?: "low" | "high" }>; catalog?: string[]; refuse?: string[]; throwing?: string[] } = {}) {
	let current = "orc/primary";
	const log: string[] = [];
	const fallback = createOrchestratorFallback({
		chain: () => options.chain ?? [{ model: "orc/second", thinking: "high" }, { model: "orc/third" }],
		current: () => current,
		available: (model) => (options.catalog ?? ["orc/primary", "orc/second", "orc/third"]).includes(model),
		setModel: async (model) => {
			if (options.throwing?.includes(model)) throw new Error("OAuth token expired");
			if (options.refuse?.includes(model)) return false;
			current = model;
			log.push(`model ${model}`);
			return true;
		},
		setThinking: (level) => log.push(`thinking ${level}`),
		announce: (change) => log.push(`notice ${change.from}->${change.to} ${change.category}`),
		resume: (message) => log.push(`resume ${/continue/i.test(message)}`),
		thinking: () => "medium",
		cooldown: new ModelCooldown(),
		now: () => 1000,
	});
	return { fallback, log, current: () => current };
}

test("an orchestrator turn that hits its usage limit switches the session model and resumes", async () => {
	const { fallback, log, current } = setup();
	assert.equal(await fallback.onSettled(failed("insufficient_quota: monthly usage limit")), true);
	assert.equal(current(), "orc/second");
	assert.deepEqual(log, ["model orc/second", "thinking high", "notice orc/primary->orc/second quota", "resume true"]);
});

test("the orchestrator never switches on errors another model would repeat, on success or without a chain", async () => {
	const context = setup();
	assert.equal(await context.fallback.onSettled(failed("prompt is too long: maximum context length")), false);
	assert.equal(await context.fallback.onSettled(ok), false);
	assert.equal(await context.fallback.onSettled([{ role: "assistant", content: [], stopReason: "aborted" }]), false);
	assert.deepEqual(context.log, []);
	const none = setup({ chain: [] });
	assert.equal(await none.fallback.onSettled(failed("rate limit exceeded")), false);
});

test("models outside the catalog or refused by Pi are skipped, and a spent chain stops", async () => {
	const skip = setup({ catalog: ["orc/primary", "orc/third"] });
	assert.equal(await skip.fallback.onSettled(failed("overloaded")), true);
	assert.equal(skip.current(), "orc/third", "a model Pi does not know is skipped");
	const refused = setup({ refuse: ["orc/second"] });
	assert.equal(await refused.fallback.onSettled(failed("overloaded")), true);
	assert.equal(refused.current(), "orc/third");
	assert.equal(await refused.fallback.onSettled(failed("overloaded")), false, "every model was tried once");
});

test("a successful turn ends the episode: a later failure may use the chain again", async () => {
	const { fallback, current } = setup({ chain: [{ model: "orc/second" }] });
	assert.equal(await fallback.onSettled(failed("network error")), true);
	assert.equal(await fallback.onSettled(ok), false);
	assert.equal(current(), "orc/second");
	assert.equal(await fallback.onSettled(failed("network error")), false, "orc/primary cools down and orc/second just failed");
});

test("an aborted run never resumes on a fallback, and a model Pi throws on gives way to the next", async () => {
	const aborted = setup();
	assert.equal(await aborted.fallback.onSettled(failed("insufficient_quota"), { aborted: true }), false);
	assert.deepEqual(aborted.log, [], "the user stopped it: no switch, no resume");
	const throwing = setup({ throwing: ["orc/second"] });
	assert.equal(await throwing.fallback.onSettled(failed("insufficient_quota")), true);
	assert.equal(throwing.current(), "orc/third");
});

test("a fallback step without its own effort runs at the session's original effort, not the previous step's", async () => {
	const { fallback, log } = setup({ chain: [{ model: "orc/second", thinking: "high" }, { model: "orc/third" }], refuse: [] });
	await fallback.onSettled(failed("insufficient_quota"));
	await fallback.onSettled(failed("insufficient_quota"));
	assert.deepEqual(log.filter((line) => line.startsWith("thinking")), ["thinking high", "thinking medium"]);
});

// Return to the primary between turns.
function returning(options: { catalog?: string[]; chain?: Array<{ model: string; thinking?: "low" | "high" }> } = {}) {
	let current = "orc/primary";
	let now = 1000;
	let level: ThinkingLevel = "medium";
	const log: string[] = [];
	const cooldown = new ModelCooldown();
	const fallback = createOrchestratorFallback({
		chain: () => options.chain ?? [{ model: "orc/second", thinking: "high" }, { model: "orc/third" }],
		current: () => current,
		available: (model) => (options.catalog ?? ["orc/primary", "orc/second", "orc/third"]).includes(model),
		setModel: async (model) => { current = model; log.push(`model ${model}`); return true; },
		setThinking: (next) => { level = next; log.push(`thinking ${next}`); },
		announce: (change) => log.push(`notice ${change.from}->${change.to}${change.restored ? " restored" : ""}`),
		resume: () => log.push("resume"),
		thinking: () => level,
		cooldown,
		now: () => now,
	});
	return { fallback, log, cooldown, current: () => current, setCurrent: (model: string) => { current = model; }, setNow: (value: number) => { now = value; }, level: () => level };
}
const HOUR = 3_600_000;

test("return: before the quota resets nothing changes; once it resets the next message goes back to the primary", async () => {
	const t = returning();
	await t.fallback.onSettled(failed("quota exhausted; resets in 2h"));
	assert.equal(t.current(), "orc/second");
	await t.fallback.onSettled(ok);
	t.log.length = 0;
	t.setNow(1000 + 2 * HOUR - 1);
	assert.equal(await t.fallback.onUserMessage(), false);
	assert.deepEqual(t.log, []);
	t.setNow(1000 + 2 * HOUR);
	assert.equal(await t.fallback.onUserMessage(), true);
	assert.equal(t.current(), "orc/primary");
	assert.deepEqual(t.log, ["model orc/primary", "thinking medium", "notice orc/second->orc/primary restored"]);
	assert.equal(await t.fallback.onUserMessage(), false, "the episode is over");
});

test("return: a message while a run is in progress never switches", async () => {
	const t = returning();
	await t.fallback.onSettled(failed("insufficient_quota"));
	t.setNow(1000 + 31 * 60_000);
	assert.equal(await t.fallback.onUserMessage({ running: true }), false);
	assert.equal(t.current(), "orc/second");
	assert.equal(await t.fallback.onUserMessage(), true);
});

test("return: a model the user picked by hand ends the episode", async () => {
	const t = returning();
	await t.fallback.onSettled(failed("insufficient_quota"));
	t.setCurrent("orc/third");
	t.setNow(1000 + 31 * 60_000);
	assert.equal(await t.fallback.onUserMessage(), false);
	assert.equal(t.current(), "orc/third");
	t.setCurrent("orc/second");
	assert.equal(await t.fallback.onUserMessage(), false, "even if the user later picks the fallback again, the episode is gone");
});

test("return: the best available earlier model wins, and later or unavailable ones are never chosen", async () => {
	const t = returning({ chain: [{ model: "orc/second", thinking: "high" }, { model: "orc/third" }, { model: "orc/fourth" }], catalog: ["orc/primary", "orc/second", "orc/third", "orc/fourth"] });
	await t.fallback.onSettled(failed("insufficient_quota")); // primary -> second
	await t.fallback.onSettled(failed("insufficient_quota")); // second -> third
	await t.fallback.onSettled(failed("insufficient_quota")); // third -> fourth
	assert.equal(t.current(), "orc/fourth");
	t.log.length = 0;
	t.cooldown.markModelUntil("orc/primary", 10 * HOUR);
	t.setNow(1000 + 31 * 60_000);
	assert.equal(await t.fallback.onUserMessage(), true);
	assert.equal(t.current(), "orc/second", "primary still cooling: the earliest chain step that is back");
	assert.deepEqual(t.log, ["model orc/second", "thinking high", "notice orc/fourth->orc/second restored"]);
	t.setNow(10 * HOUR);
	assert.equal(await t.fallback.onUserMessage(), true, "the episode goes on: the primary is back now");
	assert.equal(t.current(), "orc/primary");
});

test("return: nothing available, or the primary missing from the catalog, does nothing", async () => {
	const t = returning({ catalog: ["orc/second", "orc/third"] });
	await t.fallback.onSettled(failed("insufficient_quota"));
	t.setNow(1000 + 31 * 60_000);
	assert.equal(await t.fallback.onUserMessage(), false);
	assert.equal(t.current(), "orc/second");
	const fresh = returning();
	assert.equal(await fresh.fallback.onUserMessage(), false, "no episode: nothing to return from");
});

test("return: the message that resumes a fallback never returns", async () => {
	const t = returning();
	await t.fallback.onSettled(failed("insufficient_quota"));
	t.setNow(1000 + 31 * 60_000);
	assert.equal(await t.fallback.onUserMessage({ resume: true }), false);
	assert.equal(t.current(), "orc/second");
});

test("retryNow forgets the chain's quota and provider waits, keeps transient ones, and never switches by itself", async () => {
	const t = returning();
	await t.fallback.onSettled(failed("insufficient_quota"));
	await t.fallback.onSettled(ok);
	t.cooldown.markProvider("orc", 1000 + HOUR);
	t.cooldown.mark("orc/third", "provider_unavailable" as never, 1000);
	t.cooldown.mark("other/elsewhere", "quota" as never, 1000);
	t.log.length = 0;
	const cleared = t.fallback.retryNow();
	assert.deepEqual(cleared, { models: ["orc/primary"], providers: ["orc"] });
	assert.deepEqual(t.log, [], "no model switch mid-command");
	assert.equal(t.current(), "orc/second");
	assert.equal(t.cooldown.available("orc/third", 1500), false, "a transient wait stays");
	assert.equal(t.cooldown.available("other/elsewhere", 1500), false, "models outside the chain stay");
	assert.equal(await t.fallback.onUserMessage(), true, "the next message returns to the primary");
	assert.equal(t.current(), "orc/primary");
	assert.deepEqual(t.fallback.retryNow(), { models: [], providers: [] }, "nothing left cooling down");
});

// Correction round: serialization, manual selections, one-shot resume marker.
type Gate = { promise: Promise<boolean>; release(value?: boolean): void; reject(error: Error): void };
const gate = (): Gate => {
	let release!: (value?: boolean) => void;
	let reject!: (error: Error) => void;
	const promise = new Promise<boolean>((resolve, fail) => { release = (value = true) => resolve(value); reject = fail; });
	return { promise, release, reject };
};
const tickAsync = () => new Promise<void>((resolve) => setImmediate(resolve));

/** A session whose model changes only when a test releases the matching setModel gate. */
function gated(options: { chain?: Array<{ model: string; thinking?: "low" | "high" }>; catalog?: string[] } = {}) {
	let current = "orc/primary";
	let now = 1000;
	const log: string[] = [];
	const changes: Array<{ from: string; to: string; category: string; restored?: boolean; unrecorded?: boolean }> = [];
	const gates: Gate[] = [];
	const resumes: string[] = [];
	const cooldown = new ModelCooldown();
	let fallback!: ReturnType<typeof createOrchestratorFallback>;
	const calls: string[] = [];
	const auto = new Set<string>();
	// Models whose setModel pauses after Pi assigned them and emitted model_select.
	const post = new Set<string>();
	const postGates: Gate[] = [];
	fallback = createOrchestratorFallback({
		chain: () => options.chain ?? [{ model: "orc/second" }, { model: "orc/third" }],
		current: () => current,
		available: (model) => (options.catalog ?? ["orc/primary", "orc/second", "orc/third"]).includes(model),
		setModel: async (model) => {
			calls.push(model);
			if (!auto.has(model)) {
				const pending = gate();
				gates.push(pending);
				if (!(await pending.promise)) return false;
			}
			current = model;
			// Pi emits model_select from inside setModel, after assigning the model.
			fallback.onModelSelected(model);
			log.push(`model ${model}`);
			if (post.has(model)) { const pending = gate(); postGates.push(pending); await pending.promise; }
			return true;
		},
		setThinking: () => {},
		announce: (change) => { changes.push(change); log.push(`notice ${change.from}->${change.to}${change.restored ? " restored" : ""}`); },
		resume: (message) => { resumes.push(message); log.push("resume"); },
		thinking: () => "medium",
		cooldown,
		now: () => now,
	});
	return { fallback, log, changes, gates, postGates, post, resumes, cooldown, calls, auto, current: () => current, setCurrent: (model: string) => { current = model; }, setNow: (value: number) => { now = value; } };
}

test("race: a user message during the fallback's model switch waits for it, never resumes into its run, and keeps the origin", async () => {
	const t = gated();
	const settled = t.fallback.onSettled(failed("insufficient_quota"));
	await tickAsync();
	assert.equal(t.gates.length, 1, "the fallback is suspended in setModel");
	let answered: boolean | undefined;
	const message = t.fallback.onUserMessage({ prompt: "next" }).then((value) => { answered = value; return value; });
	await tickAsync();
	assert.equal(answered, undefined, "the user's turn waits for the switch to finish");
	t.gates[0]!.release();
	assert.equal(await settled, true);
	assert.equal(await message, false, "the primary is still cooling down");
	assert.equal(t.current(), "orc/second");
	assert.deepEqual(t.resumes, [], "a resume never enters the run the user started");
	t.setNow(1000 + 31 * 60_000);
	t.auto.add("orc/primary");
	assert.equal(await t.fallback.onUserMessage({ prompt: "later" }), true, "the origin survived the interleaving");
	assert.equal(t.current(), "orc/primary");
});

test("race: a fallback whose turn is overtaken by a user message does not start another switch", async () => {
	const t = gated();
	const settled = t.fallback.onSettled(failed("insufficient_quota"));
	await tickAsync();
	const message = t.fallback.onUserMessage({ prompt: "next" });
	t.gates[0]!.release(false); // Pi refuses the first step
	await settled;
	await message;
	assert.deepEqual(t.calls, ["orc/second"], "no second step is tried after a newer user turn started");
	assert.equal(t.current(), "orc/primary");
});

test("race: a run overtaken by a newer user turn is not switched nor resumed by its late settle", async () => {
	const t = gated();
	t.auto.add("orc/second");
	t.fallback.onRunStart(); // the run that will fail starts
	const message = t.fallback.onUserMessage({ prompt: "next", running: true }); // a newer user turn is admitted before its settle
	const settled = t.fallback.onSettled(failed("insufficient_quota"));
	assert.equal(await message, false);
	assert.equal(await settled, false, "the failed run began before the newer turn: no switch under it");
	assert.equal(t.current(), "orc/primary");
	assert.deepEqual(t.calls, []);
	assert.deepEqual(t.resumes, []);
	assert.equal(t.cooldown.available("orc/primary", 1000), false, "the failure itself still cools the model down");
});

test("race: a run that settles with no newer user turn since it began still falls back", async () => {
	const t = gated();
	t.auto.add("orc/second");
	t.fallback.onRunStart();
	assert.equal(await t.fallback.onSettled(failed("insufficient_quota")), true);
	assert.equal(t.current(), "orc/second");
	t.fallback.onRunStart(); // the next run (its own start) is a new snapshot
	assert.equal(await t.fallback.onSettled(ok), false);
});

test("race: a message that starts before the settled run is handled and before any run began is not undone by it", async () => {
	const t = gated();
	t.auto.add("orc/second");
	const message = t.fallback.onUserMessage({ prompt: "next" });
	const settled = t.fallback.onSettled(failed("insufficient_quota"));
	assert.equal(await message, false);
	assert.equal(await settled, true, "no run start was seen: the settle is judged from when it arrives");
});

test("a selection the fallback did not make ends the episode, even when it lands back on the fallback", async () => {
	const t = gated();
	t.auto.add("orc/second");
	await t.fallback.onSettled(failed("insufficient_quota"));
	await t.fallback.onSettled(ok);
	assert.equal(t.current(), "orc/second");
	t.setCurrent("orc/third");
	t.fallback.onModelSelected("orc/third"); // user picks another model
	t.setCurrent("orc/second");
	t.fallback.onModelSelected("orc/second"); // and comes back to the fallback before the next message
	t.setNow(1000 + 31 * 60_000);
	assert.equal(await t.fallback.onUserMessage({ prompt: "next" }), false);
	assert.equal(t.current(), "orc/second");
});

test("the fallback's own selections never end its episode", async () => {
	const t = gated();
	t.auto.add("orc/second"); t.auto.add("orc/primary");
	await t.fallback.onSettled(failed("insufficient_quota"));
	t.setNow(1000 + 31 * 60_000);
	assert.equal(await t.fallback.onUserMessage({ prompt: "next" }), true);
	assert.equal(t.current(), "orc/primary");
});

test("the resume marker is per fallback and one-shot, and survives a prompt transform", async () => {
	const a = gated(); const b = gated();
	a.auto.add("orc/second"); b.auto.add("orc/second");
	await a.fallback.onSettled(failed("insufficient_quota"));
	a.setNow(1000 + 31 * 60_000);
	assert.equal(await b.fallback.onUserMessage({ prompt: a.resumes[0] }), false, "another session's resume text means nothing to b");
	assert.equal(await a.fallback.onUserMessage({ prompt: `[ctx] ${a.resumes[0]}` }), false, "the transformed resume still counts as the fallback's own");
	assert.equal(a.current(), "orc/second");
	a.auto.add("orc/primary");
	assert.equal(await a.fallback.onUserMessage({ prompt: a.resumes[0] }), true, "the same text a second time is a user message: one-shot");
});

test("an episode that ends clears the resume marker", async () => {
	const t = gated({ chain: [{ model: "orc/second" }, { model: "orc/third" }, { model: "orc/fourth" }], catalog: ["orc/primary", "orc/second", "orc/third", "orc/fourth"] });
	t.auto.add("orc/second"); t.auto.add("orc/fourth");
	await t.fallback.onSettled(failed("insufficient_quota"));
	const text = t.resumes[0]!;
	t.setCurrent("orc/third");
	t.fallback.onModelSelected("orc/third"); // the user's pick ends the episode and its resume marker
	// A run that failed before the user's next message is handled after it.
	const settled = t.fallback.onSettled(failed("insufficient_quota"));
	// The same text now is the user's own message: it starts a turn, so the settle is overtaken and never switches.
	assert.equal(await t.fallback.onUserMessage({ prompt: text }), false);
	assert.equal(await settled, false, "the marker is gone: the text counted as a user turn");
	assert.equal(t.current(), "orc/third");
});

test("return: a refused or throwing earlier candidate gives way to the next earlier one", async () => {
	const t = gated({ chain: [{ model: "orc/second" }, { model: "orc/third" }, { model: "orc/fourth" }], catalog: ["orc/primary", "orc/second", "orc/third", "orc/fourth"] });
	t.auto.add("orc/second"); t.auto.add("orc/third"); t.auto.add("orc/fourth");
	await t.fallback.onSettled(failed("insufficient_quota"));
	await t.fallback.onSettled(failed("insufficient_quota"));
	await t.fallback.onSettled(failed("insufficient_quota"));
	assert.equal(t.current(), "orc/fourth");
	t.calls.length = 0;
	t.setNow(1000 + 31 * 60_000);
	const message = t.fallback.onUserMessage({ prompt: "next" });
	await tickAsync();
	t.gates.at(-1)!.release(false); // primary refused
	await tickAsync();
	t.gates.at(-1)!.release(true); // second accepted
	assert.equal(await message, true);
	assert.deepEqual(t.calls, ["orc/primary", "orc/second"]);
	assert.equal(t.current(), "orc/second");
});

test("return: a setModel that throws gives way to the next earlier candidate", async () => {
	const t = gated({ chain: [{ model: "orc/second" }, { model: "orc/third" }, { model: "orc/fourth" }], catalog: ["orc/primary", "orc/second", "orc/third", "orc/fourth"] });
	t.auto.add("orc/second"); t.auto.add("orc/third"); t.auto.add("orc/fourth");
	await t.fallback.onSettled(failed("insufficient_quota"));
	await t.fallback.onSettled(failed("insufficient_quota"));
	await t.fallback.onSettled(failed("insufficient_quota"));
	t.calls.length = 0;
	t.setNow(1000 + 31 * 60_000);
	const message = t.fallback.onUserMessage({ prompt: "next" });
	await tickAsync();
	t.gates.at(-1)!.reject(new Error("OAuth token expired")); // primary throws
	await tickAsync();
	t.gates.at(-1)!.release(true);
	assert.equal(await message, true);
	assert.deepEqual(t.calls, ["orc/primary", "orc/second"]);
	assert.equal(t.current(), "orc/second");
});

test("return: an available later chain step is never chosen while sitting on an intermediate step", async () => {
	const t = gated({ chain: [{ model: "orc/second" }, { model: "orc/third" }, { model: "orc/fourth" }], catalog: ["orc/primary", "orc/second", "orc/third", "orc/fourth"] });
	t.auto.add("orc/second"); t.auto.add("orc/third");
	await t.fallback.onSettled(failed("insufficient_quota")); // -> second
	await t.fallback.onSettled(failed("insufficient_quota")); // -> third
	t.cooldown.markModelUntil("orc/primary", 100 * HOUR);
	t.cooldown.markModelUntil("orc/second", 100 * HOUR);
	t.calls.length = 0;
	t.setNow(1000 + 31 * 60_000);
	assert.equal(t.cooldown.available("orc/fourth", 1000 + 31 * 60_000), true);
	assert.equal(await t.fallback.onUserMessage({ prompt: "next" }), false);
	assert.deepEqual(t.calls, [], "orc/fourth is later than where the session sits");
	assert.equal(t.current(), "orc/third");
});

test("return notices: the category is that of the model returned to, and an origin that is also a chain step is offered once", async () => {
	const t = gated({ chain: [{ model: "orc/primary" }, { model: "orc/second" }, { model: "orc/third" }] });
	t.auto.add("orc/second"); t.auto.add("orc/third"); t.auto.add("orc/primary");
	await t.fallback.onSettled(failed("insufficient_quota; resets in 5h")); // primary (quota) -> second
	await t.fallback.onSettled(failed("network error")); // second (network) -> third
	t.changes.length = 0; t.calls.length = 0;
	t.setNow(1000 + 3 * 60_000); // second's transient wait ended, primary's quota did not
	assert.equal(await t.fallback.onUserMessage({ prompt: "next" }), true);
	assert.deepEqual(t.calls, ["orc/second"]);
	assert.equal(t.changes[0]!.category, "network", "second did not fail on quota: the notice must not say quota reset");
	assert.equal(t.changes[0]!.restored, true);
	t.setNow(1000 + 6 * HOUR);
	assert.equal(await t.fallback.onUserMessage({ prompt: "next" }), true);
	assert.equal(t.changes[1]!.category, "quota");
	assert.equal(t.changes.length, 2, "the origin listed in the chain is not announced twice");
	assert.equal(await t.fallback.onUserMessage({ prompt: "next" }), false, "the episode does not point at itself");
});

// D1: a manual selection fenced against the fallback's own in-flight switch.
test("fence: a manual selection during the settle's switch ends the episode: no announce, no resume, no away", async () => {
	const t = gated();
	const settled = t.fallback.onSettled(failed("insufficient_quota"));
	await tickAsync();
	assert.equal(t.gates.length, 1, "suspended in setModel");
	t.auto.add("orc/third");
	t.setCurrent("orc/third"); t.fallback.onModelSelected("orc/third"); // the user picks a model by hand meanwhile
	t.gates[0]!.release();
	assert.equal(await settled, false);
	assert.equal(t.current(), "orc/third", "the user's model stands");
	assert.deepEqual(t.changes, [], "no announcement");
	assert.deepEqual(t.resumes, [], "no resume");
	t.setNow(1000 + 31 * 60_000);
	t.auto.add("orc/primary");
	assert.equal(await t.fallback.onUserMessage({ prompt: "next" }), false, "away was not recreated: nothing to return from");
});

test("fence: a manual selection during a return ends the episode: no announce, nothing recreated", async () => {
	const t = gated();
	t.auto.add("orc/second");
	await t.fallback.onSettled(failed("insufficient_quota"));
	t.changes.length = 0;
	t.setNow(1000 + 31 * 60_000);
	const message = t.fallback.onUserMessage({ prompt: "next" });
	await tickAsync();
	assert.equal(t.gates.length, 1, "suspended returning to the primary");
	t.auto.add("orc/third");
	t.setCurrent("orc/third"); t.fallback.onModelSelected("orc/third");
	t.gates[0]!.release();
	assert.equal(await message, false);
	assert.equal(t.current(), "orc/third", "the user's model stands");
	assert.deepEqual(t.changes, [], "the return was not announced");
	t.auto.add("orc/primary");
	t.calls.length = 0;
	assert.equal(await t.fallback.onUserMessage({ prompt: "again" }), false, "the episode is over");
	assert.deepEqual(t.calls, []);
});

test("fence: a manual cycle to the very model the fallback is selecting is still manual", async () => {
	const t = gated();
	const settled = t.fallback.onSettled(failed("insufficient_quota"));
	await tickAsync();
	t.setCurrent("orc/second"); t.fallback.onModelSelected("orc/second", "cycle");
	t.gates[0]!.release();
	assert.equal(await settled, false);
	assert.equal(t.current(), "orc/second", "the user's model stands");
	assert.deepEqual(t.calls, ["orc/second"], "nothing to put back: it is the user's model already");
	assert.deepEqual(t.changes, []);
	assert.deepEqual(t.resumes, []);
});

test("fence: a refused switch overtaken by a manual selection still ends cleanly", async () => {
	const t = gated();
	const settled = t.fallback.onSettled(failed("insufficient_quota"));
	await tickAsync();
	t.setCurrent("orc/third"); t.fallback.onModelSelected("orc/third");
	t.gates[0]!.release(false);
	assert.equal(await settled, false);
	assert.equal(t.current(), "orc/third", "the user's model stands");
	assert.deepEqual(t.calls, ["orc/second"], "no further step is tried over the user's choice");
});

test("fence: a second manual pick during the restore stands: the latest user choice wins", async () => {
	const t = gated();
	const settled = t.fallback.onSettled(failed("insufficient_quota"));
	await tickAsync();
	t.setCurrent("orc/third"); t.fallback.onModelSelected("orc/third"); // first pick: C
	t.gates[0]!.release(); // the fallback's switch to B lands over it
	await tickAsync();
	assert.equal(t.gates.length, 2, "the restore of C goes through setModel");
	t.setCurrent("orc/fourth"); t.fallback.onModelSelected("orc/fourth"); // second pick: D, while C is being restored
	t.gates[1]!.release(); // the restore of C lands over D
	await tickAsync();
	if (t.gates.length > 2) t.gates[2]!.release(); // putting D back goes through setModel too
	assert.equal(await settled, false);
	assert.equal(t.current(), "orc/fourth", "the latest manual pick stands");
	assert.deepEqual(t.calls, ["orc/second", "orc/third", "orc/fourth"]);
	assert.deepEqual(t.changes, []);
	assert.deepEqual(t.resumes, []);
});

test("fence: every manual pick during a restore wins, however many there are", async () => {
	const t = gated();
	const settled = t.fallback.onSettled(failed("insufficient_quota"));
	await tickAsync();
	const picks = ["orc/third", "orc/fourth", "orc/fifth", "orc/sixth", "orc/seventh"];
	t.setCurrent(picks[0]!); t.fallback.onModelSelected(picks[0]!);
	t.gates[0]!.release(); // the fallback's switch lands over the first pick
	for (let i = 1; i < picks.length; i++) {
		await tickAsync();
		assert.equal(t.gates.length, i + 1, `restore ${i} is in flight`);
		t.setCurrent(picks[i]!); t.fallback.onModelSelected(picks[i]!); // a newer pick while it authenticates
		t.gates[i]!.release(); // the restore lands over it
	}
	await tickAsync();
	assert.equal(t.gates.length, picks.length + 1, "the last pick is restored too");
	t.gates[picks.length]!.release();
	assert.equal(await settled, false);
	assert.equal(t.current(), "orc/seventh", "the latest manual pick stands");
	assert.deepEqual(t.calls, ["orc/second", ...picks]);
	assert.deepEqual(t.changes, []);
	assert.deepEqual(t.resumes, []);
});

test("fence: the user's model is put back once, without a loop, when its own setModel is also overtaken", async () => {
	const t = gated();
	const settled = t.fallback.onSettled(failed("insufficient_quota"));
	await tickAsync();
	t.setCurrent("orc/third"); t.fallback.onModelSelected("orc/third");
	t.gates[0]!.release();
	await tickAsync();
	assert.equal(t.gates.length, 2, "the restore goes through setModel");
	t.gates[1]!.release();
	assert.equal(await settled, false);
	assert.equal(t.current(), "orc/third");
	assert.deepEqual(t.calls, ["orc/second", "orc/third"]);
	assert.deepEqual(t.changes, []);
	assert.deepEqual(t.resumes, []);
});

// R2: the origin of a settle is cleared although Pi already assigned the fallback model.
test("retryNow between Pi assigning the fallback model and the episode being recorded clears the cooled origin", async () => {
	const t = gated();
	t.auto.add("orc/second");
	t.post.add("orc/second");
	const settled = t.fallback.onSettled(failed("insufficient_quota"));
	await tickAsync();
	assert.equal(t.current(), "orc/second", "Pi assigned the fallback model");
	assert.equal(t.postGates.length, 1);
	assert.deepEqual(t.fallback.retryNow(), { models: ["orc/primary"], providers: [] });
	assert.equal(t.cooldown.available("orc/primary", 1500), true);
	t.postGates[0]!.release();
	await settled;
});

// D2: retryNow also covers the session's current model.
test("retryNow clears the cooled primary when there is no episode (chain exhausted or subagent-cooled)", () => {
	const t = gated();
	t.cooldown.mark("orc/primary", "quota" as never, 1000);
	assert.deepEqual(t.fallback.retryNow(), { models: ["orc/primary"], providers: [] });
	assert.equal(t.cooldown.available("orc/primary", 1500), true);
});

test("retryNow during an in-flight settle clears the primary the settle just cooled", async () => {
	const t = gated();
	const settled = t.fallback.onSettled(failed("insufficient_quota"));
	await tickAsync();
	assert.equal(t.current(), "orc/primary", "the switch has not landed");
	assert.deepEqual(t.fallback.retryNow(), { models: ["orc/primary"], providers: [] });
	t.gates[0]!.release();
	await settled;
});

// CodeRabbit review of the orchestrator return.
const assistantOn = (provider: string, model: string, errorMessage: string) => [{ role: "assistant", provider, model, content: [], stopReason: "error", errorMessage }];

test("review: a settled failure is bound to the model that failed, not to whatever the user selected before it ran", async () => {
	for (const messages of [failed("insufficient_quota"), assistantOn("orc", "primary", "insufficient_quota")]) {
		const t = gated();
		t.auto.add("orc/second"); t.auto.add("orc/third");
		const settled = t.fallback.onSettled(messages); // queued; the user's pick lands before it runs
		t.setCurrent("orc/third"); t.fallback.onModelSelected("orc/third");
		assert.equal(await settled, false, "the manual choice supersedes the failure");
		assert.equal(t.current(), "orc/third");
		assert.deepEqual(t.calls, [], "nothing replaced the user's model");
		assert.deepEqual(t.changes, [], "and nothing was announced");
		assert.deepEqual(t.resumes, []);
		assert.equal(t.cooldown.available("orc/primary", 1000), false, "the model that failed cools down");
		assert.equal(t.cooldown.available("orc/third", 1000), true, "the user's model carries no failure");
	}
});

test("review: a manual choice ends the attempt history, so a later failure may use a model tried before", async () => {
	const t = gated({ chain: [{ model: "orc/second" }, { model: "orc/third" }] });
	t.auto.add("orc/second"); t.auto.add("orc/third");
	assert.equal(await t.fallback.onSettled(failed("insufficient_quota")), true); // primary -> second
	t.setCurrent("orc/third"); t.fallback.onModelSelected("orc/third"); // the user picks the third before second succeeds
	assert.equal(await t.fallback.onSettled(failed("insufficient_quota")), true, "second was tried in the ended episode only");
	assert.equal(t.current(), "orc/second");
});

test("review: a refused fallback model is selectable again after a retry or on the next user turn", async () => {
	const refuse = async (t: ReturnType<typeof gated>) => {
		const settled = t.fallback.onSettled(failed("insufficient_quota"));
		await tickAsync();
		t.gates.at(-1)!.release(false); // login expired: Pi refuses the only step
		assert.equal(await settled, false);
	};
	for (const clear of ["retry", "user turn"] as const) {
		const t = gated({ chain: [{ model: "orc/second" }] });
		await refuse(t);
		assert.equal(t.current(), "orc/primary");
		if (clear === "retry") t.fallback.retryNow(); else await t.fallback.onUserMessage({ prompt: "next" });
		const again = t.fallback.onSettled(failed("insufficient_quota"));
		await tickAsync();
		assert.equal(t.gates.length, 2, `${clear}: the refused model is tried again`);
		t.gates.at(-1)!.release(true);
		assert.equal(await again, true);
		assert.equal(t.current(), "orc/second");
	}
	const same = gated({ chain: [{ model: "orc/second" }, { model: "orc/third" }] });
	same.auto.add("orc/third");
	const settled = same.fallback.onSettled(failed("insufficient_quota"));
	await tickAsync();
	same.gates[0]!.release(false);
	assert.equal(await settled, true);
	assert.deepEqual(same.calls, ["orc/second", "orc/third"], "within one pass a refusing model is not asked twice");
});

test("review: the return reads the clock for each candidate", async () => {
	const t = gated({ chain: [{ model: "orc/second" }, { model: "orc/third" }] });
	t.auto.add("orc/second"); t.auto.add("orc/third");
	await t.fallback.onSettled(failed("insufficient_quota; resets in 20m")); // primary -> second
	await t.fallback.onSettled(failed("insufficient_quota; resets in 40m")); // second -> third
	t.calls.length = 0;
	t.setNow(1000 + 25 * 60_000); // primary is back, second is not yet
	const message = t.fallback.onUserMessage({ prompt: "next" });
	await tickAsync();
	assert.deepEqual(t.calls, ["orc/primary"], "the primary is asked first; second still cools down");
	t.auto.add("orc/second");
	t.setNow(1000 + 45 * 60_000); // second's wait ends while Pi works on the primary
	t.gates.at(-1)!.release(false); // primary refused
	assert.equal(await message, true, "second is checked against the time it is tried");
	assert.deepEqual(t.calls, ["orc/primary", "orc/second"]);
	assert.equal(t.current(), "orc/second");
});

test("review: a return to a model that only was skipped says no quota failure of its own", async () => {
	const catalog = ["orc/primary", "orc/third"];
	const t = gated({ chain: [{ model: "orc/second" }, { model: "orc/third" }], catalog });
	t.auto.add("orc/third"); t.auto.add("orc/second");
	await t.fallback.onSettled(failed("insufficient_quota")); // second is not in the catalog: primary -> third
	catalog.push("orc/second"); // it shows up later
	t.cooldown.markModelUntil("orc/primary", 100 * HOUR);
	t.changes.length = 0;
	assert.equal(await t.fallback.onUserMessage({ prompt: "next" }), true);
	assert.equal(t.current(), "orc/second");
	assert.equal(t.changes[0]!.restored, true);
	assert.equal(t.changes[0]!.unrecorded, true, "second never failed: the notice must not claim a quota reset");
	const failedOne = gated();
	failedOne.auto.add("orc/second"); failedOne.auto.add("orc/primary");
	await failedOne.fallback.onSettled(failed("insufficient_quota; resets in 5m"));
	failedOne.setNow(1000 + 6 * 60_000);
	await failedOne.fallback.onUserMessage({ prompt: "next" });
	assert.equal(failedOne.changes.at(-1)!.unrecorded, undefined, "a model with a recorded failure is not marked");
});

const namedFailure = (provider: string, model: string, errorMessage: string) => [{ role: "assistant", provider, model, content: [], stopReason: "error", errorMessage }];

test("review V1: a manual pick made during the run, before it settles, is never overwritten by the settle", async () => {
	const t = gated();
	t.auto.add("orc/second");
	t.auto.add("orc/third");
	t.fallback.onRunStart(); // the run on orc/primary starts
	t.setCurrent("orc/third");
	t.fallback.onModelSelected("orc/third"); // the user picks another model while it runs
	assert.equal(await t.fallback.onSettled(namedFailure("orc", "primary", "insufficient_quota")), false);
	assert.deepEqual(t.calls, [], "no switch");
	assert.deepEqual(t.resumes, [], "no resume");
	assert.equal(t.current(), "orc/third", "the user's pick stands");
	assert.equal(t.cooldown.available("orc/primary", 1000), false, "the failed model is still cooled");
});

test("review V1: without onRunStart the settle keeps its own snapshot and still falls back", async () => {
	const t = gated();
	t.auto.add("orc/second");
	assert.equal(await t.fallback.onSettled(failed("insufficient_quota")), true);
	assert.equal(t.current(), "orc/second");
});

test("review V2: a settle overtaken by a newer user turn leaves the attempt history alone", async () => {
	const t = gated({ chain: [{ model: "orc/second" }] }); // the sole fallback
	t.auto.add("orc/second");
	t.fallback.onRunStart();
	const message = t.fallback.onUserMessage({ prompt: "next", running: true }); // a newer user turn is admitted during the run
	assert.equal(await t.fallback.onSettled(failed("insufficient_quota")), false);
	await message;
	assert.deepEqual(t.calls, [], "no switch under the newer turn");
	// The newer run on the primary fails in turn: the sole fallback must still be untried.
	t.fallback.onRunStart();
	assert.equal(await t.fallback.onSettled(failed("overloaded")), true);
	assert.equal(t.current(), "orc/second");
});
