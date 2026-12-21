import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { tmpdir } from "node:os";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { AGENT_MODE } from "../lib/agents-config.ts";
import { TASK_STATUS, TaskStore } from "../lib/agents-protocol.ts";
import { AgentRunner, type TaskRequest } from "../lib/agents-runner.ts";

// The offline provider uses actual RPC pipes and IPC. Wait for the job ACK
// before settling: messages on separate transports have no ordering guarantee.
const provider = `
const input = require("node:readline").createInterface({ input: process.stdin });
const output = value => console.log(JSON.stringify(value));
const job = running => process.send({ id: running ? "j1" : "j2", kind: "job",
	message: JSON.stringify({ running, pending: running > 0 }) });
input.on("line", line => {
	const command = JSON.parse(line);
	output({ type: "response", id: command.id, success: true });
	if (command.type !== "prompt") return;
	if (process.argv[1] === "overflow") {
		process.stdout.write(" ".repeat(16 * 1024 * 1024 + 1));
		return;
	}
	job(1);
});
process.on("message", message => {
	if (message === "release") return job(0);
	if (message.kind !== "ack" || message.id !== "j1" || !message.accepted) return;
	output({ type: "agent_end", messages: [{ role: "assistant",
		content: [{ type: "text", text: "x".repeat(1024 * 1024) }] }] });
	output({ type: "agent_settled" });
});
`;

function request(): TaskRequest {
	return {
		agent: { name: "offline", description: "test", filePath: "/test.md", scope: "global",
			instructions: "", model: undefined, thinking: undefined, mode: undefined, tools: ["read", "bash_background"] },
		prompt: "offline", label: undefined, context: undefined, mode: AGENT_MODE.BACKGROUND,
		cwd: process.cwd(), parentSessionId: "stress", model: undefined, thinking: undefined,
		sessionDir: tmpdir(), resumeSessionPath: undefined, env: { GENTLE_PI_BACKGROUND_SUBAGENTS: "on" },
	};
}

// The fixture heats Wasm at EOF, not through Undici. Outside Windows x64
// Node 24.18.0 this is only a shutdown smoke test, not evidence for the flag.
test("a settled RPC child exits cleanly on immediate EOF during Wasm tier-up", { timeout: 30_000 }, async t => {
	let child: ChildProcess | undefined;
	let stderr = "";
	const runner = new AgentRunner(new TaskStore(), { maxConcurrency: 1, stallTimeoutMs: 15_000 }, {
		pi: { command: process.execPath, args: ["tests/fixtures/agents-wasm-rpc.mjs"] },
		spawn(command, args, options) {
			child = spawn(command, args, options);
			child.stderr?.on("data", chunk => { stderr = (stderr + chunk).slice(-512); });
			return child;
		},
		now: Date.now,
		schedule: (fn, ms) => { const timer = setTimeout(fn, ms); return () => clearTimeout(timer); },
	}, { askUser: async () => ({ cancelled: true }) });
	t.after(() => {
		if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
	});
	const task = runner.run(request());
	const done = await runner.waitFor(task.id);
	assert.equal(done.status, TASK_STATUS.COMPLETED, done.error ?? stderr);
	assert.equal(done.result, "settled");
	assert.equal(child?.exitCode, 0, stderr);
});

function harness(t: test.TestContext, concurrency: number, overflow = false) {
	const store = new TaskStore();
	const children: ChildProcess[] = [];
	// The runner explicitly disconnects IPC; observe OS exit independently of pipe closure.
	const exits: Promise<unknown>[] = [];
	let peak = 0;
	const exited = (child: ChildProcess) => child.exitCode !== null || child.signalCode !== null;
	const runner = new AgentRunner(store, {
		maxConcurrency: concurrency, stallTimeoutMs: 30_000, drainTimeoutMs: 30_000,
	}, {
		spawn: (_command, _args, options) => {
			const mode = overflow && children.length === 0 ? "overflow" : "normal";
			const child = spawn(process.execPath, ["-e", provider, mode], options);
			children.push(child);
			exits.push(once(child, "exit"));
			peak = Math.max(peak, children.filter(c => !exited(c)).length);
			return child;
		},
		now: Date.now,
		schedule: (fn, ms) => { const timer = setTimeout(fn, ms); return () => clearTimeout(timer); },
		pi: { command: process.execPath, args: [] },
	}, { askUser: async () => ({ cancelled: true }) });
	t.after(async () => {
		for (const child of children) if (!exited(child)) child.kill("SIGKILL");
		await Promise.all(exits);
	});
	async function draining(ids: string[]) {
		const deadline = Date.now() + 20_000;
		while (!ids.every(id => store.get(id)?.lastStep === "draining background jobs")) {
			if (Date.now() > deadline) assert.fail("children did not enter the drain: " + ids.map(id => store.get(id)?.lastStep));
			await delay(10);
		}
	}
	async function verifyClosed(total: number) {
		await Promise.all(exits);
		assert.equal(children.length, total);
		assert.equal(peak, concurrency);
		assert.ok(children.every(child => exited(child) && !child.connected));
	}
	return { runner, children, draining, verifyClosed };
}

test("real RPC overflow fails before the watchdog and releases the queue after exit", { timeout: 45_000 }, async t => {
	const { runner, children, draining, verifyClosed } = harness(t, 1, true);
	const first = runner.run(request());
	const second = runner.run(request());
	const failed = await runner.waitFor(first.id);
	assert.equal(failed.status, TASK_STATUS.FAILED);
	assert.match(failed.error ?? "", /RPC line exceeds/);
	await draining([second.id]);
	children[1].send("release");
	assert.equal((await runner.waitFor(second.id)).status, TASK_STATUS.COMPLETED);
	await verifyClosed(2);
});

for (const count of [1, 3, 5, 10]) {
	test(`real RPC cancellation and job drain with ${count} concurrent children`, { timeout: 60_000 }, async t => {
		const { runner, children, draining, verifyClosed } = harness(t, count);
		const start = performance.now();
		const tasks = Array.from({ length: count }, () => runner.run(request()));
		await draining(tasks.map(task => task.id));
		assert.equal(children.length, count);
		for (const [i, task] of tasks.entries()) {
			if (i % 2 === 0) assert.equal(runner.cancel(task.id), true);
			else children[i].send("release");
		}
		const results = await Promise.all(tasks.map(task => runner.waitFor(task.id)));
		for (const [i, task] of results.entries()) {
			assert.equal(task.status, i % 2 === 0 ? TASK_STATUS.CANCELLED : TASK_STATUS.COMPLETED);
		}
		await verifyClosed(count);
		t.diagnostic(JSON.stringify({ count, ms: Math.round(performance.now() - start), hostPeakKiB: process.resourceUsage().maxRSS }));
	});
}
