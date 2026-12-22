import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { AGENT_MODE, parseAgentDefinition } from "../lib/agents-config.ts";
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

// The standard suite uses an offline namesake. To exercise an installed gentle-engram
// extension instead, set GENTLE_TEST_ENGRAM_EXTENSION to its trusted absolute index.ts.
// Its HTTP endpoint is an isolated loopback fixture, not a real Engram database.
// On Windows with gentle-engram 0.1.8, the child can hit UV_HANDLE_CLOSING at
// shutdown even on the baseline, after the result and ledger checks pass.
// Keep the exit assertion strict: the default CI fixture cannot detect that crash.
const resourceNames = ["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"];
for (const scenario of ["allowed", "removed", "exact only", "exact plus read", "exact plus all resources"]) {
	const resources = scenario.startsWith("exact");
	const granted = scenario === "allowed";
	const explicit = scenario === "exact plus read" ? ["read_mcp_resource"]
		: scenario === "exact plus all resources" ? resourceNames : [];
	const title = resources ? "Pi RPC worker enforces MCP resource grants: " : "Pi RPC worker keeps MCP excluded with direct mem_save ";
	test(title + scenario, { timeout: 45_000 }, async t => {
		const cwd = mkdtempSync(join(tmpdir(), "worker-memory-"));
		const ledger = join(cwd, "observations.jsonl");
		const companion = resources ? undefined : process.env.GENTLE_TEST_ENGRAM_EXTENSION;
		const extensionPaths = [resolve("tests/fixtures/agents-memory-provider.mjs")];
		const env: NodeJS.ProcessEnv = {
			SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, HOME: cwd, USERPROFILE: cwd,
			APPDATA: cwd, LOCALAPPDATA: cwd, TMPDIR: cwd, TEMP: cwd, TMP: cwd,
			PI_CODING_AGENT_DIR: join(cwd, "profile"), PI_OFFLINE: "1", PI_NO_LOCAL_LLM: "1",
			ENGRAM_BIN: join(cwd, "no-engram"), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(cwd, "no-git-config"),
		};
		let child: ChildProcess | undefined;
		let stderr = "";
		let server: Server | undefined;
		t.after(async () => {
			if (child && child.exitCode === null && child.signalCode === null) {
				const exit = once(child, "exit");
				child.kill("SIGKILL");
				await exit;
			}
			server?.close();
			rmSync(cwd, { recursive: true, force: true });
		});
		if (companion) {
			assert.ok(isAbsolute(companion) && existsSync(companion));
			server = createServer(async (req, res) => {
				let body = "";
				for await (const chunk of req) body += chunk;
				const save = req.method === "POST" && req.url === "/observations";
				if (save) appendFileSync(ledger, body + "\n");
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify(save ? { id: 1, status: "offline-receipt" } : { ok: true, project: "fixture", cwd }));
			});
			server.listen(0, "127.0.0.1");
			await once(server, "listening");
			const address = server.address();
			assert.ok(address && typeof address !== "string");
			env.ENGRAM_URL = "http://127.0.0.1:" + address.port;
			env.FIXTURE_COMPANION = "1";
			extensionPaths.unshift(companion);
		}
		const file = resolve("assets/agents/gentle-ai-worker.md");
		const agent = parseAgentDefinition(readFileSync(file, "utf8"), file, "global");
		assert.ok("tools" in agent);
		if (!granted) agent.tools = agent.tools.filter(name => name !== "mem_save");
		if (resources) {
			env.FIXTURE_RESOURCES = "1";
			agent.tools.push("mcp__fixture__mem_save", ...explicit);
		}
		const cli = fileURLToPath(new URL("./cli.js", import.meta.resolve("@earendil-works/pi-coding-agent")));
		const runner = new AgentRunner(new TaskStore(), { maxConcurrency: 1, stallTimeoutMs: 30_000 }, {
			pi: { command: process.execPath, args: [cli] }, now: Date.now,
			schedule: (fn, ms) => { const timer = setTimeout(fn, ms); return () => clearTimeout(timer); },
			spawn(command, args, options) {
				child = spawn(command, args, options);
				child.stderr?.on("data", chunk => { stderr = (stderr + chunk).slice(-512); });
				return child;
			},
		}, { askUser: async () => ({ cancelled: true }) });
		const task = runner.run({
			agent, cwd, env, extensionPaths, noExtensions: true, mcpTools: ["mcp__fixture__mem_save"],
			sessionDir: join(cwd, "sessions"), parentSessionId: "fixture", mode: AGENT_MODE.TASK,
			model: { provider: "offline-memory", id: "fixture" }, prompt: "Execute only the offline memory probe.",
			label: undefined, context: undefined, resumeSessionPath: undefined, thinking: undefined,
		});
		const done = await runner.waitFor(task.id);
		assert.equal(done.status, TASK_STATUS.COMPLETED, done.error ?? stderr);
		if (resources) {
			assert.deepEqual(JSON.parse(done.result!), {
				nested: true, registered: explicit, attempted: resourceNames, succeeded: explicit,
			});
			const writes = existsSync(ledger)
				? readFileSync(ledger, "utf8").trim().split("\n").map(row => JSON.parse(row).name) : [];
			assert.deepEqual(writes.sort(), [...explicit].sort());
		} else {
			assert.deepEqual(JSON.parse(done.result!), { attempted: true, receipt: granted, direct: granted, nested: false, registered: [] });
			if (granted) {
				const rows = readFileSync(ledger, "utf8").trim().split("\n");
				assert.equal(rows.length, 1);
				assert.equal(JSON.parse(rows[0]!).content, "worker-marker");
			} else assert.equal(existsSync(ledger), false);
		}
		// A settled task can otherwise mask a crashing RPC child.
		assert.equal(child?.exitCode, 0, stderr);
	});
}
