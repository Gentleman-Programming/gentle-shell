import assert from "node:assert/strict";
import test from "node:test";
import { AGENT_MODE, type AgentDefinition } from "../lib/agents-config.ts";
import { TASK_STATUS, TaskStore, type TaskRecord } from "../lib/agents-protocol.ts";
import { AgentRunner, promptText, type RunnerDeps, type TaskRequest } from "../lib/agents-runner.ts";
import { ChildJobNotices } from "../lib/child-job-lifecycle.ts";
import { fakeChild, type FakeChild } from "./agents-fake-child.ts";

// Settlement drain (#2266): a child that reported unfinished background jobs
// gets one bounded window on agent_settled before the ordinary orderly
// shutdown. Every terminal path cancels the window, and a child that never
// reported a job keeps the pre-existing immediate settlement.

const explorer: AgentDefinition = { name: "explore", description: "maps", filePath: "/a/explore.md", scope: "global", instructions: "You map things.", model: undefined, thinking: undefined, mode: undefined, tools: ["read", "bash_background"] };
const request = (overrides: Partial<TaskRequest> = {}): TaskRequest => ({ agent: explorer, prompt: "Map the repo", label: undefined, context: undefined, mode: AGENT_MODE.TASK, cwd: "/repo", parentSessionId: "s1", model: { provider: "openai-codex", id: "gpt-5.6-terra" }, thinking: "high", sessionDir: "/sessions", resumeSessionPath: undefined, env: { GENTLE_PI_BACKGROUND_SUBAGENTS: "on" }, ...overrides });
const tick = () => new Promise((resolve) => setImmediate(resolve));
const job = (id: string, running: number, pending: boolean) => ({ id, kind: "job", message: JSON.stringify({ running, pending }) });

function harness(options: { cleanupTimeoutMs?: number; drainTimeoutMs?: number; toolStallTimeoutMs?: number } = {}) {
	const children: FakeChild[] = [];
	const timers: Array<{ fn: () => void; ms: number; cancelled: boolean }> = [];
	const finishes: TaskRecord[] = [];
	const notifications: string[] = [];
	const deps: RunnerDeps = {
		spawn: () => { const fake = fakeChild({ exitOnKill: false, exitOnStdinEnd: false }); children.push(fake); return fake.child; },
		now: () => Date.now(),
		schedule: (fn, ms) => { const timer = { fn, ms, cancelled: false }; timers.push(timer); return () => { timer.cancelled = true; }; },
		pi: { command: "pi", args: [] },
	};
	const store = new TaskStore();
	const runner = new AgentRunner(store, { maxConcurrency: 2, stallTimeoutMs: 600_000, cleanupTimeoutMs: options.cleanupTimeoutMs ?? 3_000, drainTimeoutMs: options.toolStallTimeoutMs ? undefined : options.drainTimeoutMs ?? 2_000, toolStallTimeoutMs: options.toolStallTimeoutMs }, deps, {
		askUser: async () => ({ cancelled: true }),
		onFinish: (task) => finishes.push(task),
		onNotification: (_task, message) => { notifications.push(message); },
	});
	const pending = (ms: number) => timers.filter((timer) => !timer.cancelled && timer.ms === ms);
	const created = (ms: number) => timers.filter((timer) => timer.ms === ms);
	const fire = (ms: number) => { const timer = pending(ms)[0]; assert.ok(timer, `expected a live ${ms}ms timer`); timer.cancelled = true; timer.fn(); };
	return { store, runner, children, timers, finishes, notifications, pending, created, fire };
}

async function drained(h: ReturnType<typeof harness>) {
	const task = h.runner.run(request());
	await tick();
	const child = h.children[0];
	child.message(job("j1", 1, true));
	child.emit({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "waiting on CI" }] }] });
	child.emit({ type: "agent_settled" });
	await tick();
	return { task, child };
}

const started = (child: FakeChild) => {
	child.emit({ type: "tool_execution_start", toolName: "bash_background", toolCallId: "b1" });
	child.emit({ type: "tool_execution_end", toolName: "bash_background", toolCallId: "b1", isError: false });
};
const clear = { id: "j4", kind: "job", message: '{"running":0,"pending":false,"settled":2}' };

for (const first of ["ipc", "rpc"]) {
	test(`#3947 waits for the notice turn's settlement and reports its result (${first} first)`, async () => {
		const h = harness({ toolStallTimeoutMs: 1_800_000 });
		const task = h.runner.run(request());
		await tick();
		const child = h.children[0];
		started(child);
		if (first === "ipc") child.message(job("j1", 1, true));
		child.emit({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "waiting" }] }] });
		child.emit({ type: "agent_settled" });
		await tick();
		assert.equal(child.child.stdin.writableEnded, false);
		assert.deepEqual(h.timers.filter(t => !t.cancelled).map(t => t.ms), [1_800_000]);
		if (first === "rpc") child.message(job("j1", 1, true));
		child.message(job("j2", 0, true));
		if (first === "ipc") child.message(clear);
		await tick();
		assert.equal(child.child.stdin.writableEnded, false);
		child.emit({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "CI passed" }] }] });
		child.emit({ type: "agent_settled" });
		await tick();
		if (first === "rpc") {
			assert.equal(child.child.stdin.writableEnded, false);
			child.message(clear);
		}
		assert.equal(child.child.stdin.writableEnded, true);
		child.exit(0);
		await tick();
		assert.equal(h.finishes.length, 1);
		assert.equal(h.finishes[0].status, TASK_STATUS.COMPLETED);
		assert.equal(h.finishes[0].result, "CI passed");
		assert.equal(h.store.get(task.id)?.error, null);
	});
}

for (const ordering of ["idle", "early", "late"]) {
	test(`#4120 fallback respects IPC-only job ordering: ${ordering}`, async () => {
		const pending = ordering !== "idle";
		const h = harness();
		const task = h.runner.run(request({ model: { provider: "drain", id: ordering }, fallbacks: [{ model: "backup/second" }] }));
		await tick();
		const child = h.children[0];
		child.emit({ type: "agent_end", messages: [{ role: "assistant", content: [], stopReason: "error", errorMessage: "429 insufficient_quota: monthly usage limit reached" }] });
		child.emit({ type: "agent_settled" });
		await tick();
		assert.equal(h.store.get(task.id)?.model, "backup/second");
		if (ordering === "early") child.message(job("j1", 1, true));
		if (pending) child.message({ id: "j2", kind: "job", message: '{"running":0,"pending":false,"settled":1}' });
		child.emit({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "fallback result" }] }] });
		child.emit({ type: "agent_settled" });
		await tick();
		assert.equal(h.created(2_000).length, pending ? 1 : 0);
		assert.equal(child.child.stdin.writableEnded, !pending);
		if (ordering === "late") child.message(job("j3", 1, true));
		if (pending) child.message(clear);
		assert.equal(child.child.stdin.writableEnded, true);
		child.exit(0);
		await tick();
		assert.equal(h.finishes[0].status, TASK_STATUS.COMPLETED);
		assert.equal(h.finishes[0].result, "fallback result");
	});
}

test("#3947 two notice turns share one deadline and only the final matching clear publishes a result", async () => {
	const h = harness();
	const task = h.runner.run(request());
	await tick();
	const child = h.children[0];
	const settle = async (text: string) => {
		child.emit({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text }] }] });
		child.emit({ type: "agent_settled" });
		await tick();
	};
	child.message(job("j1", 2, true));
	await settle("waiting on two checks");
	const deadline = h.pending(2_000)[0];
	assert.ok(deadline);
	child.message(job("j2", 1, true));
	await settle("first check passed");
	child.message({ id: "j3", kind: "job", message: '{"running":0,"pending":false,"settled":1}' });
	await tick();
	assert.equal(child.child.stdin.writableEnded, false);
	assert.equal(h.store.get(task.id)?.result, null);
	await settle("both checks passed");
	assert.equal(h.created(2_000).length, 1);
	assert.equal(h.pending(2_000)[0], deadline);
	assert.equal(child.child.stdin.writableEnded, false);
	assert.equal(h.store.get(task.id)?.result, null);
	child.message({ id: "j4", kind: "job", message: '{"running":0,"pending":false,"settled":3}' });
	assert.equal(deadline.cancelled, true);
	assert.equal(child.child.stdin.writableEnded, true);
	child.exit(0);
	await tick();
	assert.equal(h.finishes.length, 1);
	assert.equal(h.finishes[0].status, TASK_STATUS.COMPLETED);
	assert.equal(h.finishes[0].result, "both checks passed");
});

test("#3947 an interrupted notice turn cannot release the previous settlement", async () => {
	const h = harness();
	const { task, child } = await drained(h);
	child.message(job("j2", 0, true));
	child.emit({ type: "tool_execution_start", toolName: "read", toolCallId: "r1" });
	await tick();
	assert.equal(h.runner.interrupt(task.id, "report now"), "interrupted");
	child.emit({ type: "agent_end", messages: [{ role: "assistant", stopReason: "aborted" }] });
	child.emit({ type: "agent_settled" });
	child.message(clear);
	await tick();
	assert.equal(child.child.stdin.writableEnded, false);
	child.emit({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "updated" }] }] });
	child.emit({ type: "agent_settled" });
	child.message({ id: "j5", kind: "job", message: '{"running":0,"pending":false,"settled":3}' });
	await tick();
	assert.equal(child.child.stdin.writableEnded, true);
	child.exit(0);
	await tick();
	assert.equal(h.finishes[0].result, "updated");
});

test("#3947 a notice settlement missing its report cannot reuse a waiting response", async () => {
	const h = harness();
	const { child } = await drained(h);
	child.message(job("j2", 0, true));
	child.message(clear);
	child.emit({ type: "agent_settled" });
	await tick();
	child.exit(0);
	await tick();
	assert.equal(h.finishes[0].status, TASK_STATUS.FAILED);
	assert.match(h.finishes[0].error!, /without a final report/);
	assert.equal(h.finishes[0].result, null);
});

test("#3947 a failed notice turn cannot settle on an earlier success", async () => {
	const h = harness();
	const { child } = await drained(h);
	child.message(job("j2", 0, true));
	child.emit({ type: "agent_end", messages: [{ role: "assistant", stopReason: "error", errorMessage: "notice failed" }] });
	child.emit({ type: "agent_settled" });
	await tick();
	child.message(clear);
	child.exit(0);
	await tick();
	assert.equal(h.finishes[0].status, TASK_STATUS.FAILED);
	assert.match(h.finishes[0].error!, /notice failed/);
	assert.match(h.finishes[0].error!, /remaining background jobs.*output not collected/);
});

test("#3947 a started job that exceeds the single deadline cannot report stale success", async () => {
	const h = harness();
	h.runner.run(request());
	await tick();
	const child = h.children[0];
	started(child);
	child.message(job("j1", 1, true));
	child.emit({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "waiting" }] }] });
	child.emit({ type: "agent_settled" });
	await tick();
	h.fire(2_000);
	child.exit(0);
	await tick();
	assert.equal(h.finishes[0].status, TASK_STATUS.TIMED_OUT);
	assert.match(h.finishes[0].error!, /background job/);
	assert.match(h.finishes[0].error!, /output not collected/);
	assert.equal(h.finishes[0].result, null);
});

test("#3947 timeout identifies lost jobs and a continuation warns against reusing scratch", async () => {
	const h = harness();
	const { child } = await drained(h);
	const jobs = ["job-1 (pnpm)", "job-2 (shell)"];
	child.message({ id: "j2", kind: "job", message: JSON.stringify({ running: 2, pending: true, jobs }) });
	await tick();
	h.fire(2_000);
	child.exit(0);
	await tick();
	const task = h.finishes[0];
	assert.equal(task.status, TASK_STATUS.TIMED_OUT);
	assert.match(task.error!, /output not collected.*job-1 \(pnpm\), job-2 \(shell\)/);
	assert.deepEqual(task.uncollectedJobs, jobs);
	const resumed = promptText(request({ resumeSessionPath: "/session", uncollectedJobs: task.uncollectedJobs }));
	assert.match(resumed, /job-1 .*job-2/);
	assert.match(resumed, /scratch.*logs/);
	assert.equal(promptText(request()), "Map the repo");
});

test("P-B1 one bounded drain is armed, then the ordinary SIGTERM/SIGKILL timeline follows the drain expiry", async () => {
	const h = harness();
	const { task, child } = await drained(h);
	assert.equal(h.created(2_000).length, 1, "exactly one drain window");
	assert.equal(h.store.get(task.id)?.status, TASK_STATUS.RUNNING);
	assert.equal(h.store.get(task.id)?.lastStep, "draining background jobs");
	assert.deepEqual(child.killed, [], "nothing is signalled during the drain");
	assert.equal(child.child.stdin.writableEnded, false);
	assert.deepEqual(child.sent[0], { id: "j1", kind: "ack", accepted: true });

	h.fire(2_000);
	await tick();
	assert.ok(child.child.stdin.writableEnded, "the drain ends by settling");
	assert.equal(h.pending(3_000).length, 1, "cleanup window starts after the drain");
	assert.deepEqual(child.killed, []);
	h.fire(3_000);
	assert.deepEqual(child.killed, ["SIGTERM"]);
	assert.equal(h.pending(250).length, 1, "SIGKILL is exactly TERMINATION_GRACE_MS after SIGTERM");
	h.fire(250);
	assert.deepEqual(child.killed, ["SIGTERM", "SIGKILL"]);
	assert.equal(h.finishes.length, 0, "the slot is held until the exit is confirmed");
	child.exit(0);
	await tick();
	assert.equal(h.finishes.length, 1);
	assert.equal(h.store.get(task.id)?.status, TASK_STATUS.TIMED_OUT);
	assert.match(h.store.get(task.id)?.error!, /background job/);
	assert.equal(h.store.get(task.id)?.result, null);
});

test("P-B2 a report with nothing left ends the drain early, and only one finish follows", async () => {
	const h = harness();
	const { task, child } = await drained(h);
	child.message(job("j2", 0, false));
	await tick();
	assert.ok(h.pending(2_000).length === 0, "the drain timer is cancelled");
	assert.ok(child.child.stdin.writableEnded);
	child.exit(0);
	await tick();
	assert.equal(h.finishes.length, 1);
	assert.equal(h.store.get(task.id)?.status, TASK_STATUS.COMPLETED);
});

test("P-B3 many reports during the drain never accumulate a second window", async () => {
	const h = harness();
	const { child } = await drained(h);
	for (let index = 2; index < 8; index += 1) { child.message(job(`j${index}`, 1, true)); await tick(); }
	assert.equal(h.created(2_000).length, 1, "still one created drain timer");
	assert.equal(h.pending(2_000).length, 1, "still one live drain timer");
	child.emit({ type: "agent_settled" });
	await tick();
	assert.equal(h.created(2_000).length, 1, "a repeated settlement cannot arm another window");
});

test("P-B4 requestStop cancels the drain: a cancel is not delayed by the window", async () => {
	const h = harness();
	const { task, child } = await drained(h);
	assert.ok(h.pending(2_000).length === 1);
	assert.equal(h.runner.cancel(task.id), true);
	await tick();
	assert.equal(h.pending(2_000).length, 0, "the drain timer is cancelled by the stop");
	assert.deepEqual(child.killed, ["SIGTERM"], "the stop signals at once instead of draining");
	// A stop keeps today's semantics: it signals at once and does not end stdin.
	assert.equal(child.child.stdin.writableEnded, false);
	child.exit(0, "SIGTERM");
	await tick();
	assert.equal(h.store.get(task.id)?.status, TASK_STATUS.CANCELLED);
	assert.equal(h.finishes.length, 1);
});

test("P-B5 a child that never reports a job settles immediately, exactly as before", async () => {
	const h = harness();
	const task = h.runner.run(request());
	await tick();
	const child = h.children[0];
	child.emit({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "done" }] }] });
	child.emit({ type: "agent_settled" });
	await tick();
	assert.equal(h.created(2_000).length, 0, "no drain window without a child job report");
	assert.ok(child.child.stdin.writableEnded);
	assert.equal(h.pending(3_000).length, 1);
	child.exit(0);
	await tick();
	assert.equal(h.store.get(task.id)?.status, TASK_STATUS.COMPLETED);
	assert.equal(h.finishes.length, 1);
});

test("P-B6 an invalid job report is refused and cannot open or end a drain", async () => {
	for (const message of ["not json", '{"running":-1,"pending":false}', '{"running":1}', '{"running":1,"pending":false,"x":0}', "x".repeat(9_000)]) {
		const h = harness();
		const task = h.runner.run(request());
		await tick();
		const c = h.children[0];
		c.message({ id: "j1", kind: "job", message });
		await tick();
		const ack = c.sent.at(-1) as { accepted?: boolean; error?: string };
		assert.equal(ack.accepted, false, message.slice(0, 24));
		assert.ok(ack.error, message.slice(0, 24));
		c.emit({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "done" }] }] });
		c.emit({ type: "agent_settled" });
		await tick();
		assert.equal(h.created(2_000).length, 0, `no drain for ${message.slice(0, 24)}`);
		assert.ok(c.child.stdin.writableEnded);
		assert.ok(task.id);
	}
});

test("P-B7 a child exit mid-drain fails once without publishing the provisional report", async () => {
	const h = harness();
	const { task, child } = await drained(h);
	assert.ok(h.pending(2_000).length === 1);
	child.child.stderr.emit("data", "child diagnostic");
	child.exit(0);
	await tick();
	assert.equal(h.finishes.length, 1, "exactly one finish");
	assert.equal(h.store.get(task.id)?.status, TASK_STATUS.FAILED);
	assert.match(h.store.get(task.id)?.error!, /background job/);
	assert.equal(h.store.get(task.id)?.error, "pi exited with code 0 before background job settlement; output not collected; stderr: child diagnostic");
	assert.equal(h.store.get(task.id)?.result, null);
	assert.equal(h.pending(2_000).length, 0, "no drain timer is left behind to fire later");
	assert.equal(h.created(2_000).length, 1);
	const after = h.timers.length;
	await tick();
	assert.equal(h.timers.length, after);
});

test("P-B8 job reports are never routed to the parent model", async () => {
	const h = harness();
	const { child } = await drained(h);
	child.message(job("j2", 0, false));
	await tick();
	assert.deepEqual(h.notifications, [], "no parent notification came from a job frame");
});

test("P-B9 a late report after the terminal state cannot reopen a drain or mutate the record", async () => {
	const h = harness();
	const { task, child } = await drained(h);
	child.message(job("j2", 0, false));
	await tick();
	child.exit(0);
	await tick();
	assert.equal(h.store.get(task.id)?.status, TASK_STATUS.COMPLETED);
	child.message(job("j3", 1, true));
	await tick();
	assert.equal(h.created(2_000).length, 1, "no window after the terminal state");
	assert.equal(h.finishes.length, 1);
	assert.equal(h.store.get(task.id)?.status, TASK_STATUS.COMPLETED);
});

test("#3947 premature exit preserves safe identities without provisional success", async () => {
	const h = harness();
	const { child } = await drained(h);
	child.message({ id: "j9", kind: "job", message: JSON.stringify({ running: 1, pending: true, jobs: ["job-7 (gh)"] }) });
	child.exit(0);
	await tick();
	assert.equal(h.finishes.length, 1);
	assert.equal(h.finishes[0].status, TASK_STATUS.FAILED);
	assert.equal(h.finishes[0].result, null);
	assert.deepEqual(h.finishes[0].uncollectedJobs, ["job-7 (gh)"]);
	assert.match(h.finishes[0].error!, /output not collected.*job-7 \(gh\)/);
});

test("#3947 cancellation retains identities and rejects injected summaries", async () => {
	const h = harness();
	const { task, child } = await drained(h);
	child.message({ id: "j9", kind: "job", message: JSON.stringify({ running: 1, pending: true, jobs: ["job-7 (gh)"] }) });
	child.message({ id: "j10", kind: "job", message: JSON.stringify({ running: 1, pending: true, jobs: ["job-7 (gh secret)"] }) });
	h.runner.cancel(task.id);
	child.exit(0);
	await tick();
	assert.deepEqual(h.finishes[0].uncollectedJobs, ["job-7 (gh)"]);
	assert.match(h.finishes[0].error!, /output not collected.*job-7 \(gh\)/);
	assert.doesNotMatch(h.finishes[0].error!, /secret/);
});

test("#3947 successful consumed settlement clears prior identities", async () => {
	const h = harness();
	const { child } = await drained(h);
	child.message({ id: "j9", kind: "job", message: JSON.stringify({ running: 1, pending: true, jobs: ["job-7 (gh)"] }) });
	child.emit({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "done" }] }] });
	child.emit({ type: "agent_settled" });
	child.message(clear);
	child.exit(0);
	await tick();
	assert.equal(h.finishes[0].status, TASK_STATUS.COMPLETED);
	assert.equal(h.finishes[0].error, null);
	assert.equal(h.finishes[0].uncollectedJobs, undefined);
});

test("#3947 continuation preserves context and refuses malformed identities", () => {
	const original = promptText(request({ context: "Keep context" }));
	assert.equal(promptText(request({ context: "Keep context", uncollectedJobs: ["job-1 (gh)"] })), original);
	assert.equal(promptText(request({ context: "Keep context", resumeSessionPath: "/session", uncollectedJobs: ["job-1 (gh secret)"] })), original);
	const prompt = promptText(request({ context: "Keep context", resumeSessionPath: "/session", uncollectedJobs: ["job-1 (gh)"] }));
	assert.ok(prompt.startsWith(original));
	assert.match(prompt, /output not collected for job-1 \(gh\)/);
	assert.match(prompt, /cannot be reattached/);
});

test("#3947 missing IPC on timeout still warns the next child without inventing identities", async () => {
	const h = harness();
	h.runner.run(request({ resumeSessionPath: "/session" }));
	await tick();
	const child = h.children[0];
	started(child);
	child.emit({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "waiting" }] }] });
	child.emit({ type: "agent_settled" });
	await tick();
	h.fire(2_000);
	child.exit(0);
	await tick();
	const lost = h.finishes[0];
	assert.equal(lost.status, TASK_STATUS.TIMED_OUT);
	assert.match(lost.error!, /output not collected/);
	const prompt = promptText(request({ resumeSessionPath: "/session", uncollectedJobs: lost.uncollectedJobs }));
	assert.match(prompt, /output not collected.*job IDs unavailable/);
	assert.match(prompt, /do not poll old logs/);
	assert.doesNotMatch(prompt, /job-\d/);
});

for (const jobs of [["job-7 (gh)"], []]) {
	test(`#3947 queued cancellation preserves the undelivered warning (${jobs.length ? "known" : "unknown"} IDs)`, async () => {
		const h = harness();
		const inherited = [...jobs];
		const queued = h.runner.run(request({ resumeSessionPath: "/session", uncollectedJobs: inherited }));
		inherited.push("job-8 (git)");
		assert.equal(h.runner.cancel(queued.id), true);
		const cancelled = h.finishes[0];
		assert.equal(cancelled.status, TASK_STATUS.CANCELLED);
		assert.equal(cancelled.startedAt, null);
		assert.equal(cancelled.sessionPath, "/session");
		assert.deepEqual(cancelled.uncollectedJobs, jobs);

		const retry = request({ resumeSessionPath: cancelled.sessionPath!, uncollectedJobs: cancelled.uncollectedJobs });
		const second = h.runner.run(retry);
		assert.equal(h.runner.cancel(second.id), true);
		assert.deepEqual(h.finishes[1].uncollectedJobs, jobs);
		h.runner.run(request({ ...retry, uncollectedJobs: h.finishes[1].uncollectedJobs }));
		await tick();
		assert.equal(h.children.length, 1);
		const child = h.children[0];
		const prompt = child.written.find(command => command.type === "prompt");
		assert.match(String(prompt?.message), jobs.length ? /job-7 \(gh\)/ : /job IDs unavailable/);
		child.emit({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "done" }] }] });
		child.emit({ type: "agent_settled" });
		await tick();
		child.exit(0);
		await tick();
		assert.equal(h.finishes[2].status, TASK_STATUS.COMPLETED);
		assert.equal(h.finishes[2].uncollectedJobs, undefined);
	});
}

test("#3947 a PID-less spawn error preserves the undelivered warning", async () => {
	for (const jobs of [["job-7 (gh)"], []]) {
		const h = harness();
		h.runner.run(request({ resumeSessionPath: "/session", uncollectedJobs: jobs }));
		await tick();
		h.children[0].fail("spawn ENOENT");
		await tick();
		assert.equal(h.finishes[0].status, TASK_STATUS.FAILED);
		assert.deepEqual(h.finishes[0].uncollectedJobs, jobs);
	}
});

test("#3947 cancellation during an active turn alone does not imply lost output", async () => {
	const h = harness();
	const task = h.runner.run(request());
	await tick();
	const child = h.children[0];
	started(child);
	child.message(job("j1", 0, true));
	h.runner.cancel(task.id);
	child.exit(0);
	await tick();
	assert.equal(h.finishes[0].status, TASK_STATUS.CANCELLED);
	assert.equal(h.finishes[0].uncollectedJobs, undefined);
});

for (const interruption of ["cancel without IPC", "cancel with count", "exit before settlement", "exit while draining"]) {
	test(`#3947 preserves confirmed work on ${interruption}`, async () => {
		const h = harness();
		const task = h.runner.run(request({ resumeSessionPath: "/session" }));
		await tick();
		const child = h.children[0];
		if (interruption === "cancel with count") child.message(job("j1", 1, true));
		else started(child);
		if (interruption !== "exit before settlement") {
			child.emit({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "waiting" }] }] });
			child.emit({ type: "agent_settled" });
			await tick();
			assert.equal(h.pending(2_000).length, 1);
		}
		const cancelled = interruption.startsWith("cancel");
		if (cancelled) h.runner.cancel(task.id);
		child.exit(1);
		await tick();
		assert.equal(h.finishes.length, 1);
		const lost = h.finishes[0];
		assert.equal(lost.status, cancelled ? TASK_STATUS.CANCELLED : TASK_STATUS.FAILED);
		assert.equal(lost.result, null);
		assert.deepEqual(lost.uncollectedJobs, []);
		assert.match(lost.error!, /output not collected/);
		h.runner.run(request({ resumeSessionPath: lost.sessionPath!, uncollectedJobs: lost.uncollectedJobs }));
		await tick();
		const prompt = h.children[1].written.find(command => command.type === "prompt");
		assert.match(String(prompt?.message), /job IDs unavailable.*do not poll old logs/);
	});
}

test("#3947 rejected background start is not evidence of a lost job", async () => {
	const h = harness();
	const task = h.runner.run(request());
	await tick();
	const child = h.children[0];
	child.emit({ type: "tool_execution_start", toolName: "bash_background", toolCallId: "b1" });
	child.emit({ type: "tool_execution_end", toolName: "bash_background", toolCallId: "b1", isError: true });
	child.emit({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "rejected" }] }] });
	child.emit({ type: "agent_settled" });
	await tick();
	assert.equal(h.pending(2_000).length, 0);
	child.exit(0);
	await tick();
	assert.equal(h.store.get(task.id)?.uncollectedJobs, undefined);
	assert.equal(h.finishes[0].status, TASK_STATUS.COMPLETED);
});

test("#3947 only the job whose exit notice was delivered is consumed at settlement", () => {
	const jobs = new ChildJobNotices();
	jobs.start("job-1", "gh run watch 12");
	jobs.start("job-2", "pnpm test");
	jobs.start("job-3", "private-command");
	jobs.deliver("job-2"); // No exit yet.
	jobs.exit("job-1");
	jobs.exit("job-2");
	jobs.deliver("job-1");
	jobs.stop("job-3");
	assert.deepEqual(jobs.summaries(), ["job-1 (gh)", "job-2 (pnpm)"]);
	jobs.settle();
	assert.deepEqual(jobs.summaries(), ["job-2 (pnpm)"]);
	jobs.deliver("job-2");
	jobs.settle();
	assert.equal(jobs.pending, false);
});

test("#3947 an early IPC clear cannot discard evidence until the matching RPC settlement", async () => {
	const h = harness();
	const { task, child } = await drained(h);
	child.message({ id: "j2", kind: "job", message: JSON.stringify({ running: 0, pending: true, jobs: ["job-1 (gh)"] }) });
	child.message(clear);
	h.runner.cancel(task.id);
	child.exit(1);
	await tick();
	assert.deepEqual(h.finishes[0].uncollectedJobs, ["job-1 (gh)"]);
});

test("#3947 waiting for a turn-only IPC clear does not establish lost work", async () => {
	const h = harness();
	const task = h.runner.run(request());
	await tick();
	const child = h.children[0];
	child.message(job("j1", 0, true));
	child.emit({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "done" }] }] });
	child.emit({ type: "agent_settled" });
	await tick();
	assert.equal(h.pending(2_000).length, 1);
	h.runner.cancel(task.id);
	child.exit(1);
	await tick();
	assert.equal(h.finishes[0].status, TASK_STATUS.CANCELLED);
	assert.equal(h.finishes[0].uncollectedJobs, undefined);
	assert.doesNotMatch(h.finishes[0].error!, /output not collected/);
});

for (const ordering of ["ipc", "rpc"]) {
	test(`#3947 fallback consumes a matching clear without publishing the failed turn (${ordering} first)`, async () => {
		const h = harness();
		const task = h.runner.run(request({ model: { provider: "fallback", id: ordering }, fallbacks: [{ model: "backup/next" }] }));
		await tick();
		const child = h.children[0];
		started(child);
		child.message({ id: "j1", kind: "job", message: JSON.stringify({ running: 1, pending: true, jobs: ["job-1 (gh)"] }) });
		const consumed = { id: "j2", kind: "job", message: '{"running":0,"pending":false,"settled":1}' };
		if (ordering === "ipc") child.message(consumed);
		child.emit({ type: "agent_end", messages: [{ role: "assistant", content: [], stopReason: "error", errorMessage: "429 insufficient_quota: monthly usage limit reached" }] });
		child.emit({ type: "agent_settled" });
		await tick();
		assert.equal(h.store.get(task.id)?.model, "backup/next");
		if (ordering === "rpc") child.message(consumed);
		assert.equal(h.finishes.length, 0);
		h.runner.cancel(task.id);
		child.exit(1);
		await tick();
		assert.equal(h.finishes[0].uncollectedJobs, undefined);
		assert.doesNotMatch(h.finishes[0].error!, /output not collected/);
	});
}

test("#3947 stopping the last job while draining leaves only an active turn", async () => {
	const h = harness();
	const { child, task } = await drained(h);
	child.message(job("j2", 0, true));
	h.runner.cancel(task.id);
	child.exit(1);
	await tick();
	assert.equal(h.finishes[0].uncollectedJobs, undefined);
	assert.doesNotMatch(h.finishes[0].error!, /output not collected/);
});
