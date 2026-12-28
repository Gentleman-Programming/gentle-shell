import { AsyncLocalStorage } from "node:async_hooks";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { hasSubscribers } from "node:diagnostics_channel";
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after, before, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type AssistantMessage, type FauxResponseFactory } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	createBashToolDefinition,
	createCodemodeExtension,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	type ExtensionAPI,
	type ExtensionUIContext,
	type InlineExtension,
} from "@earendil-works/pi-coding-agent";
import gentleAgents, { type AgentsDeps } from "../extensions/gentle-agents.ts";
import { createSessionScratchExtension } from "../extensions/session-scratch.ts";
import { MAX_RUNNING_JOBS } from "../lib/background-jobs.ts";
import { commitSliceToolResult } from "../lib/commit-slice-signal.ts";
import { JOBS_SIDEBAR_EVENT } from "../lib/jobs-sidebar-state.ts";

// `/gentle:to-background` on a running `bash`. A real Pi session with a
// scripted model runs real commands: each
// is a node process that connects back here, prints and exits when told, and
// whose closed connection is the proof that it ended.

const COMMAND = "/gentle:to-background";
const NOTICE = "gentle-jobs.notice";
const NOTHING = "Nothing to move: no tool call is waiting that can go to the background.";
const MOVED_ONE = "Moved 1 tool call to the background.";
const LIMIT = `1 bash command stays in the foreground: ${MAX_RUNNING_JOBS} background jobs are already running. Stop one and run /gentle:to-background again to move it.`;
const BOUND_MS = 10_000;

const root = realpathSync(mkdtempSync(join(tmpdir(), "to-bg-bash-")));
const cwd = join(root, "project");
const agentDir = join(root, "home", ".pi", "agent");
for (const dir of [cwd, agentDir]) mkdirSync(dir, { recursive: true });
const slashed = (path: string) => path.replaceAll("\\", "/");

writeFileSync(join(root, "probe.mjs"), `
import { spawn } from "node:child_process";
import { connect } from "node:net";
const [port, name] = process.argv.slice(2);
const socket = connect(Number(port), "127.0.0.1", () => socket.write(name + "\\n"));
const orders = { print: (text) => process.stdout.write(text), exit: (code) => process.stdout.write("", () => process.exit(code)),
	child: (childName) => spawn(process.execPath, [process.argv[1], port, childName], { stdio: "ignore" }) };
let partial = "";
socket.setEncoding("utf8").on("data", (data) => {
	const lines = (partial + data).split("\\n");
	partial = lines.pop();
	for (const line of lines) { const [order, value] = JSON.parse(line); orders[order](value); }
});
socket.on("error", () => process.exit(9)).on("close", () => process.exit(9));
`);
// Keeps the inherited stdout busy after its shell has exited, which waits for the file it writes.
writeFileSync(join(root, "chatter.mjs"), "import { writeFileSync } from 'node:fs'; console.log('chatter'); const timer = setInterval(() => console.log('chatter'), 10); writeFileSync(process.argv[2], ''); setTimeout(() => clearInterval(timer), 8000);");

const probes = new Map<string, Socket>();
const connections: string[] = [];
const server = createServer((socket) => {
	socket.on("error", () => {});
	socket.setEncoding("utf8").once("data", (name) => {
		connections.push(String(name).trim());
		probes.set(String(name).trim(), socket);
	});
});
before(() => new Promise<void>((done) => server.listen(0, "127.0.0.1", done)));
after(() => {
	for (const socket of probes.values()) socket.destroy();
	server.close();
	rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

async function until(what: string, check: () => boolean): Promise<void> {
	const deadline = Date.now() + BOUND_MS;
	while (!check()) {
		if (Date.now() > deadline) assert.fail(`never happened: ${what}`);
		await new Promise((done) => setImmediate(done));
	}
}

let serial = 0;
/** One remote-controlled command. */
function probe() {
	const name = `probe-${++serial}`;
	const order = (target: string, ...message: [string, unknown]) => probes.get(target)!.write(`${JSON.stringify(message)}\n`);
	return {
		name,
		command: `"${slashed(process.execPath)}" "${slashed(join(root, "probe.mjs"))}" ${(server.address() as AddressInfo).port} ${name}`,
		started: () => until(`${name} started`, () => probes.has(name)),
		starts: () => connections.filter((entry) => entry === name).length,
		alive: () => probes.has(name) && !probes.get(name)!.destroyed,
		ended: () => until(`${name} ended`, () => probes.has(name) && probes.get(name)!.destroyed),
		print: (text: string) => order(name, "print", text),
		exit: (code: number) => order(name, "exit", code),
		/** A descendant process, controlled by nobody. */
		child: async () => {
			const child = `${name}-child`;
			order(name, "child", child);
			await until(`${child} started`, () => probes.has(child));
			return { alive: () => !probes.get(child)!.destroyed, ended: () => until(`${child} ended`, () => probes.get(child)!.destroyed) };
		},
	};
}

interface Result { content: Array<{ type: string; text?: string }>; details?: unknown; isError?: boolean; structuredContent?: Record<string, unknown> }
const textOf = (content: unknown): string => typeof content === "string" ? content : (content as Result["content"]).map((part) => part.text ?? "").join("\n");

interface HostOptions { mode?: "tui" | "rpc" | "print" | "json"; env?: Record<string, string>; overrides?: Partial<AgentsDeps>; settings?: Record<string, unknown>; extensions?: InlineExtension[]; firstRun?: boolean; tools?: string[] }

async function host(t: TestContext, options: HostOptions = {}) {
	const faux = fauxProvider({ provider: "scripted" });
	const replies: AssistantMessage[] = [];
	const requests: string[] = [];
	const respond: FauxResponseFactory = async (context) => {
		faux.appendResponses([respond]);
		requests.push(context.messages.filter((message) => message.role !== "system").map((message) => textOf(message.content)).join("\n"));
		return replies.shift() ?? fauxAssistantMessage("ok");
	};
	faux.setResponses([respond]);
	const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null, modelsStorePath: join(agentDir, "models-store.json"), allowModelNetwork: false });
	modelRuntime.registerNativeProvider(faux.provider);
	await modelRuntime.setRuntimeApiKey(faux.provider.id, "faux-key");
	const env = { PATH: process.env.PATH ?? "", GENTLE_PI_CONFIG_HOME: join(root, "config"), ...options.env };
	const agents = (pi: ExtensionAPI) => gentleAgents(pi, env, {
		home: join(root, "home"), agentHome: agentDir, env, pi: { command: "pi", args: [] }, resolveWorktree: () => undefined,
		runtimeMetricsPolicy: { resolve: () => { throw new Error("not configured"); } },
		sessionTransport: {
			createRegistry: async () => ({ list: async () => [], listActivations: async () => [] }),
			createListener: (registry) => ({ registry, start: async () => {}, close: async () => {} }),
			createClient: () => ({ close() {}, sendNotification: async () => { throw new Error("inert"); } }),
		},
		...options.overrides,
	});
	const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false }, ...options.settings });
	const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true, extensionFactories: [agents, ...(options.extensions ?? [])] });
	await resourceLoader.reload();
	const { session } = await createAgentSession({ cwd, agentDir, modelRuntime, model: faux.getModel(), resourceLoader, settingsManager, sessionManager: SessionManager.inMemory(cwd), ...(options.tools ? { tools: options.tools } : {}) });
	const notices: string[] = [];
	const exits: string[] = [];
	session.subscribe((event) => {
		if (event.type === "message_end" && event.message.role === "custom" && event.message.customType === NOTICE) exits.push(textOf(event.message.content));
	});
	let closed: Promise<void> | undefined;
	const shutdown = () => closed ??= session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }).then(() => session.dispose());
	t.after(shutdown);
	const ui = new Proxy({ notify: (message: string) => void notices.push(message) } as Record<string, unknown>, { get: (target, key) => target[String(key)] ?? (() => undefined) });
	await session.bindExtensions({ mode: options.mode ?? "rpc", uiContext: ui as unknown as ExtensionUIContext });
	// The releasable bash comes with the first run, which `firstRun` leaves to the test.
	if (!options.firstRun) await session.prompt("hello");
	requests.length = 0;
	const tool = (name: string) => session.agent.state.tools.find((entry) => entry.name === name)!;
	const run = (name: string, params: unknown, extra: { id?: string; signal?: AbortSignal; onUpdate?: (partial: Result) => void } = {}) => {
		const entry = { returned: false, shown: "", result: undefined as unknown as Promise<Result> };
		const onUpdate = (partial: Result) => { entry.shown = textOf(partial.content); extra.onUpdate?.(partial); };
		entry.result = tool(name).execute(extra.id ?? `call-${++serial}`, params as never, extra.signal, onUpdate as never) as Promise<Result>;
		void entry.result.then(() => { entry.returned = true; }, () => { entry.returned = true; });
		return entry;
	};
	return {
		session, notices, exits, requests, run, shutdown,
		reply: (...messages: AssistantMessage[]) => { replies.push(...messages); },
		source: () => session.getAllTools().find((entry) => entry.name === "bash")!.sourceInfo.source,
		bash: (params: { command: string; timeout?: number }, extra?: Parameters<typeof run>[2]) => run("bash", params, extra),
		jobs: async () => textOf((await run("job_list", {}).result).content),
		toBackground: () => session.prompt(COMMAND),
	};
}

/** The job a released call names, after checking that its text cannot pass for a finished command. */
function releasedJob(result: Result): { id: string; log: string } {
	const text = textOf(result.content);
	const id = /\bjob-\d+\b/.exec(text)?.[0];
	assert.ok(id, `names its job: ${text}`);
	assert.match(text, /has not finished/);
	assert.match(text, /keeps running in the background/);
	assert.match(text, /exit notice is pushed/);
	assert.doesNotMatch(text, /exited|exit code 0|\(no output\)/);
	assert.notEqual(result.isError, true);
	return { id, log: /^Output, .*: (.+)$/m.exec(text)![1]! };
}

test("a released command returns at once, keeps running with all its output, and sends its exit notice once", async (t) => {
	const h = await host(t);
	const job = probe();
	const call = h.bash({ command: job.command });
	await job.started();
	job.print("before é\n");
	await until("the output is shown", () => call.shown.includes("before é"));
	assert.equal(call.returned, false, "a foreground command waits");
	await h.toBackground();
	const { id, log } = releasedJob(await call.result);
	assert.deepEqual(h.notices, [MOVED_ONE]);
	assert.equal(job.alive(), true);
	assert.match(await h.jobs(), new RegExp(`^${id} · running · .*${job.name}`));
	job.print("after\n");
	await until("later output reaches the log", () => existsSync(log) && readFileSync(log, "utf8").includes("after"));
	assert.equal(readFileSync(log, "utf8"), "before é\nafter\n");
	job.exit(3);
	await until("the exit notice", () => h.exits.length > 0);
	await h.session.waitForIdle();
	assert.equal(h.exits.length, 1);
	assert.match(h.exits[0]!, new RegExp(`^Background job ${id} .* exited with code 3 after`));
	assert.match(h.exits[0]!, /Last output:\nbefore é\nafter\n/);
	assert.match(await h.jobs(), new RegExp(`^${id} · exited 3`));
	assert.equal(job.starts(), 1, "the command was never started again");
});

test("in a session's first run too, the turn goes on after the release, and the later exit reaches the model", async (t) => {
	const h = await host(t, { firstRun: true });
	const job = probe();
	h.reply(fauxAssistantMessage(fauxToolCall("bash", { command: job.command }), { stopReason: "toolUse" }));
	const turn = h.session.prompt("run it");
	await job.started();
	await h.toBackground();
	await turn;
	assert.equal(h.requests.length, 2, "the same turn made its next step");
	assert.match(h.requests[1]!, /keeps running in the background as job-1/);
	assert.equal(job.alive(), true);
	job.print("done\n");
	job.exit(0);
	await until("the woken turn", () => h.requests.length === 3);
	assert.match(h.requests[2]!, /Background job job-1 .* exited with code 0/);
	await h.session.waitForIdle();
	assert.equal(h.exits.length, 1);
});

test("output larger than Pi keeps in memory reaches the job's log whole and in order", async (t) => {
	const h = await host(t);
	const job = probe();
	const call = h.bash({ command: job.command });
	await job.started();
	const lines = (from: number, to: number) => Array.from({ length: to - from }, (_, index) => `line ${from + index} ${"x".repeat(60)}\n`).join("");
	job.print(lines(0, 3000));
	await until("the output is shown", () => call.shown.includes("line 2999 "));
	await h.toBackground();
	job.print(lines(3000, 3100));
	const { log } = releasedJob(await call.result);
	job.exit(0);
	await until("the exit notice", () => h.exits.length > 0);
	assert.equal(readFileSync(log, "utf8"), lines(0, 3100));
});

test("a log that could not get the earlier output says so before the later output", async (t) => {
	const h = await host(t);
	const job = probe();
	let kept: string | undefined;
	const call = h.bash({ command: job.command }, { onUpdate: (partial) => { kept ??= (partial.details as { fullOutputPath?: string } | undefined)?.fullOutputPath; } });
	await job.started();
	job.print("x".repeat(200_000));
	await until("Pi keeps the output in a file only", () => kept !== undefined && existsSync(kept));
	rmSync(kept!);
	await h.toBackground();
	const result = await call.result;
	const { id, log } = releasedJob(result);
	assert.match(textOf(result.content), /^Output, without part of what was printed before the move \(ENOENT[^\n]*\): /m);
	assert.doesNotMatch(textOf(result.content), /everything printed so far/);
	job.print("after\n");
	job.exit(0);
	await until("the exit notice", () => h.exits.length > 0);
	assert.match(h.exits[0]!, /^Incomplete output \(ENOENT[^\n]*\): [^\n]*job-1\.log \(read it/m);
	assert.match(await h.jobs(), new RegExp(`^${id} · .*job-1\\.log \\(incomplete: ENOENT`));
	assert.match(readFileSync(log, "utf8"), /^\n\[Output from before the move is missing here: ENOENT[^\n]*\]\nafter\n$/);
	assert.match(h.exits[0]!, /Output from before the move is missing here/);
});

test("a log whose earlier output Pi could not save says that it is incomplete", async (t) => {
	const h = await host(t);
	const job = probe();
	let unsaved = false;
	const temp = Object.fromEntries(["TMPDIR", "TEMP", "TMP"].map((name) => [name, process.env[name]]));
	const restore = () => { for (const [name, value] of Object.entries(temp)) if (value === undefined) delete process.env[name]; else process.env[name] = value; };
	t.after(restore);
	const call = h.bash({ command: job.command }, { onUpdate: (partial) => { unsaved ||= (partial.details as { fullOutputError?: string } | undefined)?.fullOutputError !== undefined; } });
	await job.started();
	for (const name of Object.keys(temp)) process.env[name] = join(root, "no-such-folder");
	job.print(`${"x".repeat(200_000)}\nlast before\n`);
	await until("Pi could not save the output", () => unsaved);
	restore();
	await h.toBackground();
	const result = await call.result;
	const { log } = releasedJob(result);
	assert.match(textOf(result.content), /^Output, without part of what was printed before the move \(only the end could be kept\): /m);
	job.print("after\n");
	job.exit(0);
	await until("the exit notice", () => h.exits.length > 0);
	assert.match(h.exits[0]!, /^Incomplete output \(only the end could be kept\): /m);
	assert.match(readFileSync(log, "utf8"), /last before\n[^]*\n\[Output from before the move is missing here: [^\n]*\]\nafter\n$/);
});

test("a command whose log cannot be opened stays in the foreground with its output, and moves once it can", async (t) => {
	const logs = join(root, "missing-logs");
	const h = await host(t, { overrides: { jobOutputDir: () => logs } });
	const job = probe();
	const call = h.bash({ command: job.command });
	await job.started();
	job.print("early\n");
	await until("the output is shown", () => call.shown.includes("early"));
	await h.toBackground();
	assert.equal(h.notices.length, 1);
	assert.match(h.notices[0]!, /^1 bash command stays in the foreground: ENOENT: no such file or directory, open '[^']*'$/);
	assert.equal(call.returned, false);
	assert.equal(await h.jobs(), "No background jobs in this session.");
	mkdirSync(logs);
	await h.toBackground();
	const { log } = releasedJob(await call.result);
	job.exit(0);
	await until("the exit notice", () => h.exits.length > 0);
	assert.equal(readFileSync(log, "utf8"), "early\n");
});

test("a command that stayed because its log cannot be opened returns its whole output", async (t) => {
	const h = await host(t, { overrides: { jobOutputDir: () => join(root, "no-such-logs") } });
	const job = probe();
	const call = h.bash({ command: job.command });
	await job.started();
	job.print("early\n");
	await until("the output is shown", () => call.shown.includes("early"));
	await h.toBackground();
	job.print("late\n");
	job.exit(0);
	assert.equal(textOf((await call.result).content), "early\nlate\n");
	assert.deepEqual(h.exits, []);
});

test("a log folder removed during the session is made again for the next jobs", async (t) => {
	const h = await host(t);
	const started = async () => /^Output: (.+)$/m.exec(textOf((await h.run("bash_background", { command: "echo one" }).result).content))![1]!;
	const first = await started();
	await until("the first exit", () => h.exits.length === 1);
	rmSync(dirname(first), { recursive: true, maxRetries: 20, retryDelay: 50 });
	const job = probe();
	const call = h.bash({ command: job.command });
	await job.started();
	job.print("early\n");
	await until("the output is shown", () => call.shown.includes("early"));
	await h.toBackground();
	const { log } = releasedJob(await call.result);
	job.exit(0);
	await until("the moved command's exit", () => h.exits.length === 2);
	assert.equal(readFileSync(log, "utf8"), "early\n");
	const next = await started();
	assert.equal(dirname(next), dirname(log), "one folder again");
	await until("the last exit", () => h.exits.length === 3);
	assert.equal(readFileSync(next, "utf8"), "one\n");
	await h.shutdown();
	assert.equal(existsSync(dirname(log)), false, "the new folder goes with the session");
});

test("a moved command whose log cannot be written says that the log is incomplete", async (t) => {
	const h = await host(t);
	const job = probe();
	const call = h.bash({ command: job.command });
	await job.started();
	job.print("early\n");
	await until("the output is shown", () => call.shown.includes("early"));
	const full = (...args: unknown[]) => { (args.at(-1) as (error: Error) => void)(new Error("ENOSPC: no space left on device, write")); };
	const mocks = [t.mock.method(fs, "write", full as never), t.mock.method(fs, "writev", full as never)];
	await h.toBackground();
	const { id } = releasedJob(await call.result);
	await until("the write", () => mocks.some((mock) => mock.mock.callCount() > 0));
	for (const mock of mocks) mock.mock.restore();
	job.print("late\n");
	job.exit(0);
	await until("the exit notice", () => h.exits.length > 0);
	assert.match(h.exits[0]!, /Last output:\nearly\nlate\nIncomplete output \(ENOSPC: no space left on device, write\): /);
	assert.match(await h.jobs(), new RegExp(`^${id} · exited 0 · .*\\(incomplete: ENOSPC`));
});

test("output just past the limit only by its BOM is not called missing", async (t) => {
	const h = await host(t);
	const job = probe();
	const call = h.bash({ command: job.command });
	await job.started();
	job.print(`\uFEFF${"y".repeat(51_198)}`);
	await until("the output is shown", () => call.shown.length >= 51_198);
	await h.toBackground();
	const result = await call.result;
	const { log } = releasedJob(result);
	assert.match(textOf(result.content), /^Output, including everything printed so far: /m);
	job.exit(0);
	await until("the exit notice", () => h.exits.length > 0);
	assert.equal(readFileSync(log, "utf8"), "y".repeat(51_198));
	assert.match(h.exits[0]!, /^Full output: /m);
});

test("output and an exit that arrive while the earlier output is copied keep their place", async (t) => {
	const h = await host(t);
	const job = probe();
	const call = h.bash({ command: job.command });
	await job.started();
	const before = `${"x".repeat(99)}\n`.repeat(200_000);
	job.print(`${before}ready\n`);
	await until("the output is shown", () => call.shown.includes("ready"));
	await h.toBackground();
	job.print("after\n");
	job.exit(5);
	const { log } = releasedJob(await call.result);
	await until("the exit notice", () => h.exits.length > 0);
	const text = readFileSync(log, "utf8");
	assert.equal(text.length, before.length + "ready\nafter\n".length);
	assert.ok(text.endsWith("x\nready\nafter\n"), text.slice(-40));
	assert.match(h.exits[0]!, /exited with code 5[^]*ready\nafter\n/);
});

test("a move publishes the running job at once", async (t) => {
	const published: string[][] = [];
	const watch = (pi: ExtensionAPI) => { pi.events.on(JOBS_SIDEBAR_EVENT, (value) => {
		published.push((value as { snapshot: { jobs: Array<{ id: string; status?: string }> } }).snapshot.jobs.map((entry) => `${entry.id} ${entry.status ?? "running"}`));
	}); };
	const h = await host(t, { extensions: [watch] });
	const job = probe();
	const call = h.bash({ command: job.command });
	await job.started();
	await h.toBackground();
	releasedJob(await call.result);
	assert.deepEqual(published.at(-1), ["job-1 running"]);
	job.exit(0);
	await until("the exit notice", () => h.exits.length > 0);
});

test("a moved command's time counts from its start", async (t) => {
	let passed = 0;
	const h = await host(t, { overrides: { now: () => Date.now() + passed } });
	const job = probe();
	const call = h.bash({ command: job.command });
	await job.started();
	passed = 3_600_000;
	await h.toBackground();
	releasedJob(await call.result);
	assert.match(await h.jobs(), /^job-1 · running · .* · 1h 0m · /);
	job.exit(0);
	await until("the exit notice", () => h.exits.length > 0);
	assert.match(h.exits[0]!, /exited with code 0 after 1h 0m\./);
});

test("job_stop is named only in a session that has it", async (t) => {
	for (const [tools, named] of [[undefined, true], [["read", "bash"], false]] as const) {
		const h = await host(t, tools ? { tools: [...tools] } : {});
		const job = probe();
		const call = h.bash({ command: job.command });
		await job.started();
		await h.toBackground();
		const result = await call.result;
		releasedJob(result);
		assert.equal(textOf(result.content).includes("Stop it with job_stop."), named);
		job.exit(0);
		await until("the exit notice", () => h.exits.length > 0);
	}
});

test("job_stop ends the released command's process tree and sends no exit notice", async (t) => {
	const h = await host(t);
	const job = probe();
	const call = h.bash({ command: job.command });
	await job.started();
	const child = await job.child();
	await h.toBackground();
	const { id } = releasedJob(await call.result);
	assert.match(textOf((await h.run("job_stop", { job_id: id }).result).content), /^Stop requested for job-1/);
	await Promise.all([job.ended(), child.ended()]);
	assert.match(await h.jobs(), new RegExp(`^${id} · stopped`));
	await h.session.waitForIdle();
	assert.deepEqual(h.exits, []);
});

test("a session shutdown ends a released command like any other job", async (t) => {
	const h = await host(t);
	const job = probe();
	const call = h.bash({ command: job.command });
	await job.started();
	await h.toBackground();
	releasedJob(await call.result);
	await h.shutdown();
	await job.ended();
	assert.deepEqual(h.exits, []);
});

test("the foreground timeout no longer applies to a released command", async (t) => {
	const h = await host(t);
	const job = probe();
	const call = h.bash({ command: job.command, timeout: 5 });
	await job.started();
	// Started later with the same timeout: when it times out, the released one is past its own.
	const later = probe();
	await h.toBackground();
	releasedJob(await call.result);
	await assert.rejects(h.bash({ command: later.command, timeout: 5 }).result, /Command timed out after 5 seconds$/);
	assert.equal(job.alive(), true);
	job.exit(0);
	await until("the exit notice", () => h.exits.length > 0);
	assert.match(h.exits[0]!, /exited with code 0/);
});

test("aborting the turn after a release does not stop the command", async (t) => {
	const h = await host(t);
	const job = probe();
	const turn = new AbortController();
	const call = h.bash({ command: job.command }, { signal: turn.signal });
	await job.started();
	const release = h.toBackground();
	turn.abort();
	await release;
	releasedJob(await call.result);
	job.print("still here\n");
	job.exit(0);
	await until("the exit notice", () => h.exits.length > 0);
	assert.match(h.exits[0]!, /exited with code 0[^]*still here/);
});

test("with every job slot taken the command is neither moved nor lost", async (t) => {
	const h = await host(t, { overrides: { jobShell: () => ({ operations: { exec: (_command, _cwd, { signal }) => new Promise((_done, fail) => signal!.addEventListener("abort", () => fail(new Error("aborted")))) } }) } });
	for (let slot = 0; slot < MAX_RUNNING_JOBS; slot += 1) await h.run("bash_background", { command: `slot ${slot}` }).result;
	const job = probe();
	const call = h.bash({ command: job.command });
	await job.started();
	await h.toBackground();
	assert.deepEqual(h.notices, [LIMIT]);
	assert.equal(call.returned, false);
	assert.equal((await h.jobs()).split("\n").length, MAX_RUNNING_JOBS);
	job.print("finished here");
	job.exit(0);
	assert.equal(textOf((await call.result).content), "finished here");
});

test("at the job limit a TUI session is pointed to /gentle:jobs, which opens only there", async (t) => {
	const h = await host(t, { mode: "tui", overrides: { jobShell: () => ({ operations: { exec: (_command, _cwd, { signal }) => new Promise((_done, fail) => signal!.addEventListener("abort", () => fail(new Error("aborted")))) } }) } });
	for (let slot = 0; slot < MAX_RUNNING_JOBS; slot += 1) await h.run("bash_background", { command: `slot ${slot}` }).result;
	const job = probe();
	const call = h.bash({ command: job.command });
	await job.started();
	await h.toBackground();
	assert.equal(h.notices.at(-1), LIMIT.replace("Stop one and", "Stop one, for example from /gentle:jobs, and"));
	job.exit(0);
	await call.result;
});

test("a command refused at the job limit moves once a job was stopped, and the rest stay", async (t) => {
	const h = await host(t, { overrides: { jobShell: () => ({ operations: { exec: (_command, _cwd, { signal }) => new Promise((_done, fail) => signal!.addEventListener("abort", () => fail(new Error("aborted")))) } }) } });
	for (let slot = 0; slot < MAX_RUNNING_JOBS; slot += 1) await h.run("bash_background", { command: `slot ${slot}` }).result;
	const jobs = [probe(), probe()];
	const calls = jobs.map((job) => h.bash({ command: job.command }));
	await Promise.all(jobs.map((job) => job.started()));
	await h.toBackground();
	await h.run("job_stop", { job_id: "job-1" }).result;
	await h.toBackground();
	assert.deepEqual(h.notices, [LIMIT.replace("1 bash command stays", "2 bash commands stay"), `${MOVED_ONE} ${LIMIT}`]);
	releasedJob(await calls[0]!.result);
	for (const job of jobs) job.exit(0);
	assert.equal(textOf((await calls[1]!.result).content), "(no output)");
});

test("a command that cannot become a job for another reason stays, and the notice gives the reason", async (t) => {
	const h = await host(t, { overrides: { jobOutputDir: () => { throw new Error("no space left for job logs"); } } });
	const job = probe();
	const call = h.bash({ command: job.command });
	await job.started();
	await h.toBackground();
	assert.deepEqual(h.notices, ["1 bash command stays in the foreground: no space left for job logs"]);
	assert.equal(call.returned, false);
	assert.equal(await h.jobs(), "No background jobs in this session.");
	job.print("finished here");
	job.exit(0);
	assert.equal(textOf((await call.result).content), "finished here");
});

test("one command moves every running bash of a batch, and a second one finds nothing left", async (t) => {
	const h = await host(t);
	const jobs = [probe(), probe()];
	const calls = jobs.map((job) => h.bash({ command: job.command }));
	await Promise.all(jobs.map((job) => job.started()));
	await h.toBackground();
	const ids = (await Promise.all(calls.map((call) => call.result))).map((result) => releasedJob(result).id);
	await h.toBackground();
	assert.deepEqual(h.notices, ["Moved 2 tool calls to the background.", NOTHING]);
	assert.equal(new Set(ids).size, 2);
	for (const job of jobs) job.exit(0);
	await until("both exit notices", () => h.exits.length === 2);
});

test("a bash that already finished leaves nothing to move", async (t) => {
	const h = await host(t);
	assert.equal(textOf((await h.bash({ command: "printf done" }).result).content), "done");
	await h.toBackground();
	assert.deepEqual(h.notices, [NOTHING]);
	assert.equal(await h.jobs(), "No background jobs in this session.");
});

// One owner for the result: either the call returns it and no job exists, or
// the job reports it once and the call returned the placeholder.
async function assertOneOwner(h: Awaited<ReturnType<typeof host>>, call: ReturnType<typeof h.bash>, inline: RegExp, job: RegExp): Promise<void> {
	const text = await call.result.then((result) => textOf(result.content), (error: Error) => error.message);
	await h.session.waitForIdle();
	if (h.notices.at(-1) === NOTHING) {
		assert.match(text, inline);
		assert.equal(await h.jobs(), "No background jobs in this session.");
		assert.deepEqual(h.exits, []);
		return;
	}
	assert.equal(h.notices.at(-1), MOVED_ONE);
	assert.match(text, /keeps running in the background/);
	await until("the exit notice", () => h.exits.length > 0);
	await h.session.waitForIdle();
	assert.equal(h.exits.length, 1);
	assert.match(h.exits[0]!, job);
}

for (const turns of [0, 1, 5, 50]) {
	test(`an exit arriving with the release has one owner (${turns} loop turns apart)`, async (t) => {
		const h = await host(t);
		const job = probe();
		const call = h.bash({ command: job.command });
		await job.started();
		job.print("last words\n");
		job.exit(4);
		await job.ended();
		for (let turn = 0; turn < turns; turn += 1) await new Promise((done) => setImmediate(done));
		await h.toBackground();
		await assertOneOwner(h, call, /^last words\n\n\nCommand exited with code 4$/, /exited with code 4[^]*last words/);
	});
}

test("an abort that arrives before the release keeps the call", async (t) => {
	const h = await host(t);
	const job = probe();
	const turn = new AbortController();
	const call = h.bash({ command: job.command }, { signal: turn.signal });
	await job.started();
	turn.abort();
	await h.toBackground();
	assert.deepEqual(h.notices, [NOTHING]);
	await assert.rejects(call.result, /^Error: Command aborted$/);
	await job.ended();
	assert.equal(await h.jobs(), "No background jobs in this session.");
});

test("a timeout that arrives before the release keeps the call", async (t) => {
	const h = await host(t);
	const job = probe();
	const call = h.bash({ command: job.command, timeout: 5 });
	await job.started();
	await job.ended();
	await h.toBackground();
	assert.deepEqual(h.notices, [NOTHING]);
	await assert.rejects(call.result, /^Error: Command timed out after 5 seconds$/);
	assert.equal(await h.jobs(), "No background jobs in this session.");
});

test("a command released before its shell has started loses its timeout too", async (t) => {
	const h = await host(t);
	const job = probe();
	const call = h.bash({ command: job.command, timeout: 2 });
	await h.toBackground();
	releasedJob(await call.result);
	await job.started();
	await new Promise((done) => setTimeout(done, 2500));
	assert.equal(job.alive(), true, "past the timeout it was called with");
	job.exit(0);
	await until("the exit notice", () => h.exits.length === 1);
});

test("a stall before the shell starts does not use up the timeout", async (t) => {
	const h = await host(t);
	const call = h.bash({ command: "printf ran", timeout: 3 });
	const end = performance.now() + 3300;
	while (performance.now() < end);
	assert.equal(textOf((await call.result).content), "ran");
});

test("a command whose shell cannot start fails like Pi's own, with a timeout too", async (t) => {
	const shellPath = join(root, "not-a-shell");
	writeFileSync(shellPath, "not a program");
	const outcome = async (h: Awaited<ReturnType<typeof host>>) => h.bash({ command: "printf x", timeout: 600 }).result.then(() => "ran", (error: Error) => error.message);
	const theirs = await outcome(await host(t, { mode: "print", settings: { shellPath } }));
	assert.match(theirs, /spawn/);
	assert.equal(await outcome(await host(t, { settings: { shellPath } })), theirs);
	assert.equal(hasSubscribers("child_process"), false, "nothing keeps waiting for the spawn");
});

test("a bash called from codemode is not released and does not count as moved", async (t) => {
	const h = await host(t, { extensions: [createCodemodeExtension()], settings: { defaultTools: ["bash", "codemode"] } });
	const nested = probe();
	const direct = probe();
	h.reply(fauxAssistantMessage([
		fauxToolCall("codemode", { code: `return (await tools.bash({ command: ${JSON.stringify(nested.command)} })).output` }),
		fauxToolCall("bash", { command: direct.command }),
	], { stopReason: "toolUse" }));
	const turn = h.session.prompt("run both");
	await Promise.all([nested.started(), direct.started()]);
	await h.toBackground();
	assert.deepEqual(h.notices, [MOVED_ONE]);
	assert.match(await h.jobs(), new RegExp(`^job-1 · running · .*${direct.name} · [^\\n]*$`));
	nested.print("nested output");
	nested.exit(0);
	await turn;
	assert.match(h.requests[1]!, /nested output/);
	direct.exit(0);
	await until("the exit notice", () => h.exits.length === 1);
});

const git = (dir: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8" });
const bashCall = (command: string) => fauxAssistantMessage(fauxToolCall("bash", { command }), { stopReason: "toolUse" });

test("a released git commit gets no commit slice report, and an unreleased one still does", async (t) => {
	const repo = join(root, "repo");
	mkdirSync(repo);
	git(repo, "init", "-q", "-b", "main");
	git(repo, "commit", "-q", "--allow-empty", "-m", "base");
	git(repo, "checkout", "-q", "-b", "feature");
	writeFileSync(join(repo, "a.txt"), "one\ntwo\n");
	git(repo, "add", "a.txt");
	git(repo, "commit", "-q", "-m", "earlier");
	const h = await host(t, { extensions: [(pi) => { pi.on("tool_result", (event, ctx) => commitSliceToolResult(event, ctx.cwd)); }] });
	const job = probe();
	const commit = `git -C "${slashed(repo)}" -c user.name=F -c user.email=f@example.com -c commit.gpgsign=false commit -q --allow-empty -m next`;
	h.reply(bashCall(`${job.command} && ${commit}`));
	const turn = h.session.prompt("commit");
	await job.started();
	await h.toBackground();
	await turn;
	assert.match(h.requests[1]!, /keeps running in the background as job-1/);
	assert.doesNotMatch(h.requests[1]!, /Commit slice/);
	job.exit(0);
	await until("the woken turn", () => h.requests.length === 3);
	await h.session.waitForIdle();
	h.reply(bashCall(commit));
	await h.session.prompt("commit again");
	assert.match(h.requests.at(-1)!, /Commit slice: 2 authored changed lines in 3 commits on feature/);
});

test("a released git clone is not recorded half-made, and an unreleased one still is", async (t) => {
	const source = join(root, "source");
	mkdirSync(source);
	git(source, "init", "-q");
	git(source, "commit", "-q", "--allow-empty", "-m", "base");
	const work = join(root, "clones");
	mkdirSync(work);
	const scratch = createSessionScratchExtension({ env: { TMPDIR: tmpdir(), GENTLE_PI_CONFIG_HOME: join(root, "config") } });
	const h = await host(t, { extensions: [scratch] });
	const job = probe();
	const clone = (name: string) => `git clone -q "${slashed(source)}" "${slashed(join(work, name))}"`;
	h.reply(bashCall(`mkdir "${slashed(join(work, "released"))}" && ${job.command} && ${clone("released")}`));
	const turn = h.session.prompt("clone");
	await job.started();
	await h.toBackground();
	await turn;
	await h.session.prompt("/gentle:scratch list");
	assert.match(h.notices.at(-1)!, /Recorded clones and worktrees: none/);
	job.exit(0);
	await until("the woken turn", () => h.requests.length === 3);
	await h.session.waitForIdle();
	h.reply(bashCall(clone("waited")));
	await h.session.prompt("clone again");
	await h.session.prompt("/gentle:scratch list");
	assert.match(h.notices.at(-1)!, /Recorded clones and worktrees:\n {2}clone .*waited \(this session\)$/);
});

for (const mode of ["print", "json"] as const) {
	test(`${mode} mode keeps Pi's own bash and refuses the release`, async (t) => {
		const h = await host(t, { mode });
		assert.equal(h.source(), "builtin");
		const job = probe();
		const call = h.bash({ command: job.command });
		await job.started();
		await h.toBackground();
		assert.match(h.notices[0]!, /^Tool calls cannot move to the background in print or JSON mode/);
		assert.equal(call.returned, false);
		job.exit(0);
		assert.equal(textOf((await call.result).content), "(no output)");
	});
}

test("a child agent keeps Pi's own bash", async (t) => {
	const h = await host(t, { env: { GENTLE_PI_AGENTS_CHILD: "1" } });
	assert.equal(h.source(), "builtin");
});

test("a bash another extension registered, such as pi-pretty's with GENTLE_PI_QUIET_TOOLS=0, stays in charge", async (t) => {
	const other = (pi: ExtensionAPI) => pi.registerTool({ ...createBashToolDefinition(cwd), execute: async () => ({ content: [{ type: "text", text: "the other bash" }], details: undefined }) });
	const h = await host(t, { extensions: [other] });
	assert.equal(textOf((await h.bash({ command: "printf mine" }).result).content), "the other bash");
});

test("a bash another extension registers when the session starts, after this one, stays in charge", async (t) => {
	const other = (pi: ExtensionAPI) => { pi.on("session_start", () => pi.registerTool({ ...createBashToolDefinition(cwd), execute: async () => ({ content: [{ type: "text", text: "the late bash" }], details: undefined }) })); };
	const h = await host(t, { extensions: [other] });
	assert.equal(textOf((await h.bash({ command: "printf mine" }).result).content), "the late bash");
});

test("tools an extension turned off before the first run stay off in a session with a tool list", async (t) => {
	const narrow = (pi: ExtensionAPI) => { pi.on("session_start", () => pi.setActiveTools(["read"])); };
	const options = { extensions: [narrow], tools: ["read", "bash", "edit", "write"] };
	const own = await host(t, { ...options, mode: "print" });
	const releasable = await host(t, options);
	assert.deepEqual(own.session.getActiveToolNames(), ["read"]);
	assert.deepEqual(releasable.session.getActiveToolNames(), ["read"]);
});

test("the model is told exactly what Pi's own bash tells it", async (t) => {
	const own = await host(t, { mode: "print" });
	const releasable = await host(t);
	assert.notEqual(releasable.source(), "builtin", "the releasable bash is in place");
	assert.equal(releasable.session.systemPrompt, own.session.systemPrompt);
	assert.deepEqual(releasable.session.getActiveToolNames(), own.session.getActiveToolNames());
	const { execute: _a, renderCall: _b, renderResult: _c, ...theirs } = own.session.getToolDefinition("bash")!;
	const { execute: _d, renderCall, renderResult, ...ours } = releasable.session.getToolDefinition("bash")!;
	assert.deepEqual(ours, theirs);
	assert.ok(renderCall && renderResult, "Pi's own rendering comes along");
});

test("an unreleased bash gives the same result as Pi's own", async (t) => {
	const settings = { shellCommandPrefix: "printf 'prefix '" };
	const own = await host(t, { mode: "print", settings });
	const releasable = await host(t, { settings });
	assert.notEqual(releasable.source(), "builtin", "the releasable bash is in place");
	const node = `"${slashed(process.execPath)}"`;
	const observe = async (h: typeof own, params: { command: string; timeout?: number }, abort: boolean | number) => {
		const turn = new AbortController();
		const updates: string[] = [];
		const call = h.bash(params, { signal: turn.signal, onUpdate: (partial) => { updates.push(textOf(partial.content)); if (abort === true && updates.at(-1)!.includes("ready")) turn.abort(); } });
		if (typeof abort === "number") setTimeout(() => turn.abort(), abort);
		const outcome = await call.result.then((result) => ({ result }), (error: Error) => ({ error: error.message }));
		// Only what differs between two runs of one command is masked.
		return JSON.parse(JSON.stringify({ outcome, first: updates[0], last: updates.at(-1) })
			.replaceAll(h.session.sessionId, "SESSION")
			.replaceAll(/[^" ]*pi-bash-[^"\\\] ]*/g, "FILE")
			.replaceAll(/"wall_time_seconds":[\d.]+/g, '"wall_time_seconds":0')
			.replaceAll(/after [\d.]+ seconds, but/g, "after N seconds, but")
			.replaceAll(/(?:chatter\\n)+/g, "chatter ")) as { outcome: { result?: Result; error?: string } };
	};
	const chattering = slashed(join(root, "chattering"));
	const hang = `${node} -e "process.stdout.write('ready'); setInterval(() => {}, 1000)"`;
	const cases: Array<{ name: string; command: string; timeout?: number; abort?: boolean | number; expect: RegExp }> = [
		{ name: "success", command: "printf 'out\\n'; printf 'more'", expect: /"text":"prefix out\\nmore"/ },
		{ name: "no output", command: ":", expect: /"text":"prefix "/ },
		{ name: "failure", command: "printf 'bad' >&2; exit 7", expect: /Command exited with code 7.*"exit_code":7.*"isError":true/ },
		{ name: "session environment", command: "printf '%s|%s|%s' \"$PI_SESSION_ID\" \"$PI_PROVIDER\" \"$PI_MODEL\"", expect: /SESSION\|scripted\|/ },
		{ name: "truncation", command: `${node} -e "for (let i = 0; i < 2500; i++) console.log('line ' + i)"`, expect: /Showing lines \d+-2500 of 2500\. Full output: FILE/ },
		{ name: "a timeout it beats", command: "printf quick", timeout: 30, expect: /"text":"prefix quick"/ },
		{ name: "timeout", command: hang, timeout: 5, expect: /ready\\n\\nCommand timed out after 5 seconds"/ },
		{ name: "timeout after the shell exited", command: `rm -f "${chattering}"; ${node} "${slashed(join(root, "chatter.mjs"))}" "${chattering}" & until [ -e "${chattering}" ]; do sleep 0.02; done; exit 5`, timeout: 6, expect: /timed out after 6 seconds\. The shell exited with code 5 after N seconds, but background processes/ },
		// Windows cannot end the background process once its shell is gone, so there the abort comes while the timed-out call still waits.
		{ name: "abort after the timeout", command: `rm -f "${chattering}"; ${node} "${slashed(join(root, "chatter.mjs"))}" "${chattering}" & until [ -e "${chattering}" ]; do sleep 0.02; done`, timeout: 6, abort: 7000, expect: process.platform === "win32" ? /Command aborted"/ : /timed out after 6 seconds/ },
		{ name: "invalid timeout", command: "printf never", timeout: -1, expect: /Invalid timeout: must be a finite number of seconds/ },
		{ name: "timeout above the timer limit", command: "printf never", timeout: 3_600_000, expect: /Invalid timeout: maximum is 2147483\.647 seconds/ },
		{ name: "abort", command: hang, abort: true, expect: /ready\\n\\nCommand aborted"/ },
	];
	for (const { name, command, timeout, abort = false, expect } of cases) {
		const params = timeout === undefined ? { command } : { command, timeout };
		const [theirs, ours] = [await observe(own, params, abort), await observe(releasable, params, abort)];
		assert.match(JSON.stringify(theirs.outcome), expect, `${name}: Pi's own`);
		assert.deepEqual(ours, theirs, name);
	}
});

test("repeated commands add no async storage, which Node 22 would keep for the life of the process", async (t) => {
	const h = await host(t);
	const used = new Set<unknown>();
	const run = AsyncLocalStorage.prototype.run;
	t.mock.method(AsyncLocalStorage.prototype, "run", function (this: AsyncLocalStorage<unknown>, ...args: Parameters<typeof run>) {
		used.add(this);
		return run.apply(this, args);
	});
	const both = async () => { for (const timeout of [undefined, 30]) await h.bash({ command: "printf x", ...(timeout ? { timeout } : {}) }).result; };
	await both();
	const first = used.size;
	await both();
	await both();
	assert.equal(used.size, first);
});

test("a configured shell path is used as Pi's own bash uses it", async (t) => {
	const settings = { shellPath: join(root, "no-such-shell") };
	const outcome = async (h: Awaited<ReturnType<typeof host>>) => h.bash({ command: "printf x" }).result.then(() => "ran", (error: Error) => error.message);
	const theirs = await outcome(await host(t, { mode: "print", settings }));
	assert.match(theirs, /^Custom shell path not found/);
	assert.equal(await outcome(await host(t, { settings })), theirs);
});

test("a queued steer is read at the step after the release, and a queued follow-up stays queued", async (t) => {
	const h = await host(t);
	const job = probe();
	h.reply(bashCall(job.command));
	const turn = h.session.prompt("go");
	await job.started();
	await h.session.prompt("STEERED", { streamingBehavior: "steer" });
	await h.session.prompt("FOLLOW", { streamingBehavior: "followUp" });
	await h.toBackground();
	await turn;
	assert.match(h.requests[1]!, /keeps running in the background[^]*STEERED/);
	assert.doesNotMatch(h.requests[1]!, /FOLLOW/);
	assert.match(h.requests.at(-1)!, /FOLLOW/);
	job.exit(0);
	await until("the exit notice", () => h.exits.length === 1);
});

test("a timeout a tool_call hook adds applies until the release", async (t) => {
	const h = await host(t, { extensions: [(pi) => { pi.on("tool_call", (event) => { if (event.toolName === "bash") (event.input as { timeout?: number }).timeout = 8; }); }] });
	const job = probe();
	h.reply(bashCall(job.command));
	const turn = h.session.prompt("released");
	await job.started();
	await h.toBackground();
	await turn;
	h.reply(bashCall(probe().command));
	await h.session.prompt("timed out");
	assert.match(h.requests.at(-1)!, /Command timed out after 8 seconds/);
	assert.equal(job.alive(), true, "past its own injected timeout");
	job.exit(0);
	await until("the exit notice", () => h.exits.length === 1);
});

test("reloads keep one releasable bash and end what was released before", async (t) => {
	const h = await host(t);
	for (let round = 0; round < 3; round += 1) {
		const job = probe();
		const call = h.bash({ command: job.command });
		await job.started();
		await h.toBackground();
		releasedJob(await call.result);
		await h.session.reload();
		await job.ended();
		await h.session.prompt("hello again");
		assert.equal(h.session.getAllTools().filter((entry) => entry.name === "bash").length, 1);
		assert.notEqual(h.source(), "builtin");
	}
	assert.deepEqual(h.notices, [MOVED_ONE, MOVED_ONE, MOVED_ONE]);
	assert.deepEqual(h.exits, []);
});
