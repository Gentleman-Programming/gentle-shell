import test from "node:test";
import assert from "node:assert/strict";
import { createPromptQueue } from "../lib/prompt-queue.ts";

// odd/tasks/rdd-root-causes.md S6 (T6 verifier probe): thrown, rejected and dialog-less decisions keep the Herdr
// blocked edges balanced, show one dialog at a time and release the queue in order.
test("S6: thrown, rejected and dialog-less decisions keep Herdr edges balanced and release the queue in order", async () => {
	const events: { active: boolean }[] = []; let idle = 0; let open = 0, maxOpen = 0;
	const q = createPromptQueue((e: { active: boolean }) => events.push(e), () => idle++);
	const pending: Array<{ res: (v: unknown) => void; rej: (e: Error) => void }> = [];
	const ui = { confirm: () => { open++; maxOpen = Math.max(maxOpen, open); return new Promise((res, rej) => pending.push({ res: v => { open--; res(v); }, rej: e => { open--; rej(e); } })); }, notify: () => "n" };
	const ctx = { ui };
	const a = q.decide("A", ctx as never, (c: typeof ctx) => c.ui.confirm());
	const b = q.decide("B", ctx as never, (c: typeof ctx) => c.ui.confirm()).catch((e: Error) => e.message);
	const c = q.decide("C", ctx as never, async (x: typeof ctx) => x.ui.notify());
	const d = q.decide("D", ctx as never, () => { throw new Error("sync"); }).catch((e: Error) => e.message);
	await new Promise(r => setImmediate(r)); assert.equal(pending.length, 1);
	pending.shift()!.res(true); await new Promise(r => setImmediate(r)); await new Promise(r => setImmediate(r));
	pending.shift()!.rej(new Error("crash"));
	assert.deepEqual(await Promise.all([a, b, c, d]), [true, "crash", "n", "sync"]);
	assert.equal(maxOpen, 1); assert.equal(q.pending, false); assert.equal(idle, 1);
	assert.equal(events.filter(e => e.active).length, events.filter(e => !e.active).length);
});
