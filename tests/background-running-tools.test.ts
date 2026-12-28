import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { getEventListeners } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { after, type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import gentleAgents, { type AgentsDeps } from "../extensions/gentle-agents.ts";
import { historyDir, loadStoredTask, saveTask } from "../lib/agents-history.ts";
import { emptyThread } from "../lib/agents-protocol.ts";
import { AgentRunner } from "../lib/agents-runner.ts";
import { PATH_CONSENT_TITLE } from "../lib/path-consent-fence.ts";
import { extensionCommandWorksOverRpc } from "../lib/desktop-command-rpc.ts";
import { resolveSessionWorktree } from "../lib/session-worktree-registry.ts";
import { fakeChild, type FakeChild } from "./agents-fake-child.ts";

// `/gentle:to-background` on waiting subagent calls: the
// registered tools and command drive fake children, and the assertions read
// what the tool returned, what the parent was sent and what the child was told.

const COMMAND = "gentle:to-background";
const RESULT = "gentle-agents.result";
const QUESTION = "gentle-agents.message";
const NOTHING = "Nothing to move: no tool call is waiting that can go to the background.";

const SLOTS = 4;
const REMOVAL = { recursive: true, force: true, maxRetries: 5, retryDelay: 50 } as const;
const root = realpathSync(mkdtempSync(join(tmpdir(), "to-bg-")));
after(() => rmSync(root, REMOVAL));
const home = join(root, "home");
const cwd = join(root, "project");
const configHome = join(root, "config");
for (const dir of [cwd, configHome]) mkdirSync(dir, { recursive: true });
function fillHome(path: string): string {
	mkdirSync(join(path, ".pi", "agent", "agents"), { recursive: true });
	writeFileSync(join(path, ".pi", "agent", "agents", "explore.md"), "---\ndescription: maps things\ntools: [read]\n---\nYou map things.");
	writeFileSync(join(path, ".pi", "agent", "subagents.json"), JSON.stringify({ max_concurrency: SLOTS }));
	return path;
}
fillHome(home);

interface Result { content: Array<{ text: string }>; details: { gentleAgents?: { taskId: string; requestId?: string } }; terminate?: boolean }
type Tool = { name: string; execute(id: string, params: unknown, signal: AbortSignal | undefined, onUpdate: undefined, ctx: ExtensionContext): Promise<Result> };

const tick = () => new Promise<void>((done) => setImmediate(done));
async function until(check: () => boolean, what: string): Promise<void> {
	for (let turn = 0; turn < 500; turn += 1) {
		if (check()) return;
		await tick();
	}
	assert.fail(`never happened: ${what}`);
}

async function session(t: TestContext, options: { mode?: string; overrides?: Partial<AgentsDeps>; confirm?: (title: string) => Promise<boolean>; cwd?: string } = {}) {
	const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
	const tools = new Map<string, Tool>();
	const commands = new Map<string, (args: string, ctx: ExtensionContext) => Promise<void>>();
	const sent: Array<{ customType: string; content: string }> = [];
	const notices: string[] = [];
	const children: FakeChild[] = [];
	const state = { sessionId: "s1", idle: true, aborts: 0 };
	const pi = {
		events: { emit() {}, on: () => () => {} },
		on: (event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
		sendMessage: (message: { customType: string; content: string }) => { sent.push(message); },
		sendUserMessage() {}, appendEntry() {}, registerMarkdownTransformer() {}, registerMessageRenderer() {}, registerEntryRenderer() {}, registerShortcut() {},
		registerTool: (tool: Tool) => tools.set(tool.name, tool),
		registerCommand: (name: string, command: { handler(args: string, ctx: ExtensionContext): Promise<void> }) => commands.set(name, command.handler),
	} as unknown as ExtensionAPI;
	const directory = options.cwd ?? cwd;
	const ctx = {
		cwd: directory, hasUI: true, mode: options.mode ?? "tui", isIdle: () => state.idle, abort: () => { state.aborts += 1; }, model: undefined,
		sessionManager: { getSessionId: () => state.sessionId, getCwd: () => directory, getEntries: () => [], getBranch: () => [], getSessionFile: () => undefined },
		ui: { notify: (message: string) => notices.push(message), setWidget() {}, confirm: options.confirm ?? (async () => true) },
	} as unknown as ExtensionContext;
	let clock = 1000;
	gentleAgents(pi, { GENTLE_PI_CONFIG_HOME: configHome, GENTLE_PI_BACKGROUND_SUBAGENTS: "off" }, {
		runtimeMetricsPolicy: { resolve: () => { throw new Error("not configured"); } },
		spawn: () => { const child = fakeChild(); children.push(child); return child.child; },
		now: () => (clock += 1), schedule: () => () => {}, pi: { command: "pi", args: [] }, home,
		resolveWorktree: (path, base) => ({ root: resolve(base, path), commonDir: "/fixture/common" }),
		env: { PATH: process.env.PATH, GENTLE_PI_CONFIG_HOME: configHome },
		sessionTransport: {
			createRegistry: async () => ({ list: async () => [], listActivations: async () => [] }),
			createListener: (registry) => ({ registry, start: async () => {}, close: async () => {} }),
			createClient: () => ({ close() {}, sendNotification: async () => { throw new Error("inert"); } }),
		},
		...options.overrides,
	});
	const fire = async (event: string, payload: unknown = {}) => {
		const results: unknown[] = [];
		for (const handler of handlers.get(event) ?? []) results.push(await handler(payload, ctx));
		return results;
	};
	await fire("session_start");
	t.after(() => fire("session_shutdown"));
	// The parent is mid-turn, as it is whenever a tool call waits.
	state.idle = false;
	await fire("agent_start");
	const call = (name: string, params: Record<string, unknown>, signal?: AbortSignal, id = name) => {
		const entry = { returned: false, result: tools.get(`subagent_${name}`)!.execute(id, params, signal, undefined, ctx) };
		void entry.result.then(() => { entry.returned = true; }, () => { entry.returned = true; });
		return entry;
	};
	return {
		sent, notices, children, state, call, fire,
		of: (type: string) => sent.filter((message) => message.customType === type),
		run: (params: Record<string, unknown> = {}, signal?: AbortSignal, id?: string) => call("run", { agent: "explore", task: "Map files", mode: "task", ...params }, signal, id),
		status: async (id: string) => (await call("status", { task_id: id }).result).content[0]!.text.split("\n")[0]!,
		// What the session answers when Pi is about to let the prompt cache expire.
		warming: async () => (await fire("cache_warming_decision", { warmCost: 0.01, missCost: 0.1, continuationProbability: 0.15, action: "stop" }))[0],
		toBackground: async () => { await commands.get(COMMAND)!("", ctx); },
		spawned: (count: number) => until(() => children.length === count && children[count - 1]!.written.some((command) => command.type === "prompt"), `child ${count} started`),
		finish: (child: FakeChild, answer: string) => {
			child.emit({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: answer }], stopReason: "stop" }] });
			child.emit({ type: "agent_settled" });
		},
		// A turn boundary delivers what was held for the busy parent.
		boundary: async () => { for (let turn = 0; turn < 5; turn += 1) await tick(); await fire("turn_end"); await tick(); },
	};
}

const taskIdOf = (result: Result): string => result.details.gentleAgents!.taskId;

function assertReleased(result: Result): string {
	const id = taskIdOf(result);
	assert.match(result.content[0]!.text, new RegExp(`task ${id} keeps running in the background`));
	assert.match(result.content[0]!.text, /completion is pushed automatically/);
	assert.notEqual(result.terminate, true, "the turn goes on to its next step");
	return id;
}

test("the command returns a waiting subagent_run at once and aborts, cancels or restarts nothing", async (t) => {
	const h = await session(t);
	const turn = new AbortController();
	const waiting = h.run({}, turn.signal);
	await h.spawned(1);
	assert.equal(waiting.returned, false, "task mode waits");
	await h.toBackground();
	assertReleased(await waiting.result);
	assert.deepEqual(h.notices, ["Moved 1 tool call to the background."]);
	assert.equal(turn.signal.aborted, false);
	assert.equal(h.state.aborts, 0);
	assert.deepEqual(h.children[0]!.killed, []);
	assert.equal(h.children.length, 1);
	assert.deepEqual(h.sent, [], "nothing is sent until the task has something to say");
	assert.equal(extensionCommandWorksOverRpc(COMMAND), true, "a desktop client may send it");
});

test("the command returns a waiting subagent_continue at once and its result arrives once", async (t) => {
	const h = await session(t);
	const first = h.run();
	await h.spawned(1);
	h.finish(h.children[0]!, "first answer");
	const continued = h.call("continue", { task_id: taskIdOf(await first.result), prompt: "Go on" });
	await h.spawned(2);
	assert.equal(continued.returned, false);
	await h.toBackground();
	const id = assertReleased(await continued.result);
	assert.deepEqual(h.children[1]!.killed, []);
	h.finish(h.children[1]!, "second answer");
	await h.boundary();
	assert.equal(h.of(RESULT).length, 1);
	assert.match(h.of(RESULT)[0]!.content, new RegExp(`task ${id}[^]*second answer`));
});

test("a released task delivers its result exactly once, through the completion wake", async (t) => {
	const h = await session(t);
	const waiting = h.run();
	await h.spawned(1);
	await h.toBackground();
	const id = assertReleased(await waiting.result);
	h.finish(h.children[0]!, "mapped");
	await h.boundary();
	await h.boundary();
	assert.equal(h.of(RESULT).length, 1);
	assert.match(h.of(RESULT)[0]!.content, new RegExp(`task ${id}[^]*mapped`));
});

test("a question asked after the release reaches the parent as a message and can be answered", async (t) => {
	const h = await session(t);
	const waiting = h.run();
	await h.spawned(1);
	await h.toBackground();
	const id = assertReleased(await waiting.result);
	h.children[0]!.message({ id: "q1", kind: "query", message: "Which directory?" });
	await h.boundary();
	assert.equal(h.of(QUESTION).length, 1);
	assert.match(h.of(QUESTION)[0]!.content, /Which directory\?/);
	assert.equal((await h.call("reply", { task_id: id, request_id: "q1", message: "lib" }).result).content[0]!.text, "Reply accepted for delivery.");
	assert.deepEqual(h.children[0]!.sent.at(-1), { id: "q1", kind: "reply", message: "lib" });
	h.finish(h.children[0]!, "mapped lib");
	await h.boundary();
	assert.equal(h.of(RESULT).length, 1);
	assert.equal(h.of(QUESTION).length, 1);
});

test("cancelling a released task delivers no completion", async (t) => {
	const h = await session(t);
	const waiting = h.run();
	await h.spawned(1);
	await h.toBackground();
	const id = assertReleased(await waiting.result);
	assert.equal((await h.call("cancel", { task_id: id }).result).content[0]!.text, `Cancelled task ${id}.`);
	await until(() => h.children[0]!.killed.length > 0 || h.children[0]!.child.stdin.writableEnded, "the child was stopped");
	await h.boundary();
	assert.deepEqual(h.of(RESULT), []);
});

test("one command releases every waiting call of a parallel batch", async (t) => {
	const h = await session(t);
	const batch = [h.run(), h.run()];
	await h.spawned(2);
	await h.toBackground();
	const ids = (await Promise.all(batch.map((entry) => entry.result))).map(assertReleased);
	assert.equal(new Set(ids).size, 2);
	assert.deepEqual(h.notices, ["Moved 2 tool calls to the background."]);
	assert.deepEqual(h.children.flatMap((child) => child.killed), []);
	h.finish(h.children[0]!, "one");
	h.finish(h.children[1]!, "two");
	await h.boundary();
	assert.equal(h.of(RESULT).length, 2);
});

test("a call in flight but not yet waiting is released as soon as it would wait", async (t) => {
	const h = await session(t);
	const first = h.run();
	const command = h.toBackground();
	assert.equal(h.children.length, 0, "the command ran before the call reached its wait");
	await command;
	assert.deepEqual(h.notices, ["1 tool call is still starting and will move to the background once it would wait."]);
	assertReleased(await first.result);
	await h.spawned(1);
	assert.deepEqual(h.children[0]!.killed, []);
	h.finish(h.children[0]!, "mapped");
	await h.boundary();
	assert.equal(h.of(RESULT).length, 1);

	const later = h.run();
	await h.spawned(2);
	await h.boundary();
	assert.equal(later.returned, false, "a call made after the command waits as usual");
	h.finish(h.children[1]!, "later");
	assert.match((await later.result).content[0]!.text, /later$/);
});

test("a command that arrives as the task finishes delivers the result exactly once", async (t) => {
	// Finished first: the answer is already on its way inline.
	const inline = await session(t);
	const waitForQuery = AgentRunner.prototype.waitForQuery;
	const late = t.mock.method(AgentRunner.prototype, "waitForQuery", function (this: AgentRunner, id: string) {
		return waitForQuery.call(this, id).then(async (query) => { await inline.toBackground(); return query; });
	});
	const waiting = inline.run();
	await inline.spawned(1);
	inline.finish(inline.children[0]!, "mapped");
	assert.match((await waiting.result).content[0]!.text, /mapped$/);
	await inline.boundary();
	assert.deepEqual(inline.of(RESULT), []);
	assert.deepEqual(inline.notices, [NOTHING]);
	const kept = taskIdOf(await waiting.result);
	assert.ok((await inline.status(kept)).startsWith(`${kept} · explore · completed · task · `));
	late.mock.restore();

	// Released first: the task finishes before the call has returned.
	const wake = await session(t);
	const released = wake.run();
	await wake.spawned(1);
	const command = wake.toBackground();
	wake.finish(wake.children[0]!, "mapped");
	await command;
	const moved = assertReleased(await released.result);
	await wake.boundary();
	assert.equal(wake.of(RESULT).length, 1);
	assert.ok((await wake.status(moved)).startsWith(`${moved} · explore · completed · background · `));
	assert.equal(await wake.warming(), undefined);
});

// Waits for the task file, which is written in the background. On Windows a file
// being read cannot be replaced and the write is lost, so this pauses before each
// read, and its callers use a home of their own that no earlier test still reads.
async function storedAs(home: string, id: string, check: (task: { mode: string; status: string }) => boolean, what: string): Promise<void> {
	for (let turn = 0; turn < 40; turn += 1) {
		await new Promise((done) => setTimeout(done, 50));
		const stored = await loadStoredTask(historyDir(home), id);
		if (stored && check(stored.task)) return;
	}
	assert.fail(`never stored: ${what}`);
}

for (const queued of [false, true]) {
	const status = queued ? "queued" : "running";
	test(`a task moved while ${status} is recorded as a background one and keeps the prompt cache warm until it finishes`, async (t) => {
		const own = fillHome(mkdtempSync(join(root, "home-")));
		const h = await session(t, { overrides: { home: own } });
		const busy = queued ? SLOTS : 0;
		// Calls made from a script fill the slots: they stay in task mode, so they never warm the cache.
		for (let slot = 0; slot < busy; slot += 1) h.run({}, undefined, `script/${slot}`);
		if (queued) await h.spawned(busy);
		const waiting = h.run();
		if (queued) await h.boundary();
		else await h.spawned(1);
		assert.equal(await h.warming(), undefined, "a waiting call is not background work");
		await h.toBackground();
		const result = await waiting.result;
		const id = assertReleased(result);
		assert.deepEqual(await h.warming(), { action: "warm" });
		assert.equal((result.details.gentleAgents as { mode?: string }).mode, "background");
		const line = `${id} · explore · ${status} · background · `;
		assert.ok((await h.status(id)).startsWith(line));
		assert.ok((await h.call("list_tasks", {}).result).content[0]!.text.includes(line));
		await storedAs(own, id, (task) => task.mode === "background" && task.status === status, "the move, before the task finishes");
		if (queued) h.finish(h.children[0]!, "slot free");
		await h.spawned(busy + 1);
		assert.ok((await h.status(id)).startsWith(`${id} · explore · running · background · `));
		assert.deepEqual(await h.warming(), { action: "warm" });
		h.finish(h.children[busy]!, "mapped");
		await h.boundary();
		assert.equal(await h.warming(), undefined);
		assert.equal(h.of(RESULT).length, 1);
	});
}

test("without the command task mode waits for the answer, aborting cancels, and background returns at once", async (t) => {
	const h = await session(t);
	const waiting = h.run();
	await h.spawned(1);
	await h.boundary();
	assert.equal(waiting.returned, false);
	h.finish(h.children[0]!, "mapped");
	assert.match((await waiting.result).content[0]!.text, /finished\.\n\nmapped$/);

	const turn = new AbortController();
	const aborted = h.run({}, turn.signal);
	await h.spawned(2);
	turn.abort("interrupted");
	assert.match((await aborted.result).content[0]!.text, /cancelled: the tool call was aborted \(interrupted\)/);
	assert.ok(h.children[1]!.killed.length > 0);
	await h.boundary();
	assert.deepEqual(h.of(RESULT), []);

	const background = await h.run({ mode: "background" }).result;
	assert.match(background.content[0]!.text, /^Started explore in the background as task /);
	await h.spawned(3);
	h.notices.length = 0;
	await h.toBackground();
	assert.deepEqual(h.notices, [NOTHING], "a background task is not a waiting call");
});

test("aborting the turn after a release does not cancel the released task", async (t) => {
	const h = await session(t);
	const turn = new AbortController();
	const waiting = h.run({}, turn.signal);
	await h.spawned(1);
	// The abort lands before the released call has even returned.
	const command = h.toBackground();
	turn.abort("interrupted");
	await command;
	assertReleased(await waiting.result);
	await h.boundary();
	assert.deepEqual(h.children[0]!.killed, []);
	h.finish(h.children[0]!, "mapped");
	await h.boundary();
	assert.equal(h.of(RESULT).length, 1);
	assert.match(h.of(RESULT)[0]!.content, /mapped/);
});

test("a command that arrives after the turn was aborted does not claim the cancelled task keeps running", async (t) => {
	const h = await session(t);
	const turn = new AbortController();
	const waiting = h.run({}, turn.signal);
	await h.spawned(1);
	turn.abort("interrupted");
	// The child has not exited yet, so its task is not finished either.
	await h.toBackground();
	assert.deepEqual(h.notices.filter((notice) => /^(Moved|Nothing)/.test(notice)), [NOTHING]);
	h.children[0]!.exit(null);
	assert.doesNotMatch((await waiting.result).content[0]!.text, /keeps running/);
	await h.boundary();
	assert.equal(h.of(RESULT).length, 0);
});

test("a command that arrives after the task was cancelled does not claim it keeps running", async (t) => {
	const h = await session(t);
	const waiting = h.run();
	await h.spawned(1);
	// It takes its time to exit, so its task is not finished when the command arrives.
	h.children[0]!.child.kill = () => true;
	const [id] = /task-\S+|\S+-\d+-\S+/.exec((await h.call("list_tasks", {}).result).content[0]!.text)!;
	assert.equal((await h.call("cancel", { task_id: id }).result).content[0]!.text, `Cancelled task ${id}.`);
	await h.toBackground();
	assert.deepEqual(h.notices.filter((notice) => /^(Moved|Nothing)/.test(notice)), [NOTHING]);
	h.children[0]!.exit(null);
	assert.match((await waiting.result).content[0]!.text, /cancelled/);
	await h.boundary();
	assert.deepEqual(h.of(RESULT), []);
});

test("a second command on a call still being prepared says again that it will move", async (t) => {
	const h = await session(t);
	const waiting = h.run();
	await Promise.all([h.toBackground(), h.toBackground()]);
	const later = "1 tool call is still starting and will move to the background once it would wait.";
	assert.deepEqual(h.notices, [later, later]);
	assertReleased(await waiting.result);
});

test("a call made from a codemode script keeps waiting, so the script never takes the notice for a report", async (t) => {
	const h = await session(t);
	const nested = h.run({}, undefined, "script/1");
	await h.spawned(1);
	await h.toBackground();
	assert.deepEqual(h.notices, [NOTHING]);
	assert.equal(nested.returned, false);
	h.finish(h.children[0]!, "the report");
	assert.match((await nested.result).content[0]!.text, /the report$/);
	await h.boundary();
	assert.deepEqual(h.of(RESULT), []);
});

test("a released child's ordinary questions are dismissed like a background one's, so it never waits for nobody", async (t) => {
	let asked = 0;
	const h = await session(t, { confirm: async () => { asked += 1; return true; } });
	const waiting = h.run();
	await h.spawned(1);
	const ask = async (id: string, title = "Delete?") => {
		h.children[0]!.emit({ type: "extension_ui_request", id, method: "confirm", title });
		const answered = () => h.children[0]!.written.find((command) => command.type === "extension_ui_response" && command.id === id);
		await until(() => answered() !== undefined, `question ${id} was answered`);
		return answered()!;
	};
	assert.equal((await ask("before")).confirmed, true, "a waiting call's child asks the human");
	assert.equal(asked, 1);
	await h.toBackground();
	assertReleased(await waiting.result);
	assert.equal((await ask("after")).cancelled, true);
	assert.equal(asked, 1, "the human was not asked again");
	assert.equal((await ask("path", PATH_CONSENT_TITLE)).confirmed, true, "an outside path is still the human's to allow");
	assert.equal(asked, 2);
});

test("a question still in line behind another when its child is released is never shown", async (t) => {
	const shown: string[] = [];
	const first = Promise.withResolvers<boolean>();
	const h = await session(t, { confirm: async (title) => { shown.push(title); return first.promise; } });
	const batch = [h.run(), h.run()];
	await h.spawned(2);
	h.children.forEach((child, index) => child.emit({ type: "extension_ui_request", id: `q${index}`, method: "confirm", title: `Delete ${index}?` }));
	await until(() => shown.length === 1, "the first question was shown");
	await h.toBackground();
	(await Promise.all(batch.map((entry) => entry.result))).forEach(assertReleased);
	const answerOf = (index: number) => h.children[index]!.written.find((command) => command.type === "extension_ui_response");
	await until(() => answerOf(1) !== undefined, "the one in line was dismissed without waiting for the first");
	assert.equal(answerOf(0), undefined);
	first.resolve(true);
	await until(() => answerOf(0) !== undefined, "the first was answered");
	assert.equal(answerOf(0)!.confirmed, true, "the one on screen stays the human's to answer");
	assert.equal(answerOf(1)!.cancelled, true);
	assert.equal(shown.length, 1);
});

test("an outside-path confirmation in line behind another when its child is released is still shown", async (t) => {
	const shown: string[] = [];
	const first = Promise.withResolvers<boolean>();
	const h = await session(t, { confirm: async (title) => { shown.push(title); return shown.length === 1 ? first.promise : true; } });
	const batch = [h.run(), h.run()];
	await h.spawned(2);
	["Delete?", PATH_CONSENT_TITLE].forEach((title, index) => h.children[index]!.emit({ type: "extension_ui_request", id: `q${index}`, method: "confirm", title }));
	await until(() => shown.length === 1, "the first question was shown");
	await h.boundary();
	await h.toBackground();
	(await Promise.all(batch.map((entry) => entry.result))).forEach(assertReleased);
	const answer = () => h.children[1]!.written.find((command) => command.type === "extension_ui_response");
	await h.boundary();
	assert.equal(answer(), undefined, "it keeps its place in line");
	first.resolve(true);
	await until(() => answer() !== undefined, "the human answered it");
	assert.equal(answer()!.confirmed, true);
	assert.equal(shown.length, 2);
});

test("a call that ends without starting its task leaves nothing listening to the turn", async (t) => {
	const h = await session(t);
	const turn = new AbortController();
	const listening = () => getEventListeners(turn.signal, "abort").length;
	assert.match((await h.run({ agent: "nobody" }, turn.signal).result).content[0]!.text, /nobody/);
	assert.equal(listening(), 0);
	assert.match((await h.call("continue", { task_id: "gone", prompt: "go on" }, turn.signal).result).content[0]!.text, /gone/);
	assert.equal(listening(), 0);
});

test("a call released during its consent still starts after the turn is aborted while it is queued", async (t) => {
	const parent = join(root, "parent"), foreign = join(root, "foreign"), template = join(root, "template");
	mkdirSync(template);
	for (const path of [parent, foreign]) execFileSync("git", ["init", "--quiet", `--template=${template}`, path]);
	const asked = Promise.withResolvers<void>(), consent = Promise.withResolvers<boolean>();
	const h = await session(t, { cwd: parent, overrides: { resolveWorktree: resolveSessionWorktree }, confirm: () => { asked.resolve(); return consent.promise; } });
	// Fill every slot, so the released child waits in the queue.
	for (let slot = 0; slot < SLOTS; slot += 1) await h.run({ mode: "background" }).result;
	await h.spawned(SLOTS);
	const turn = new AbortController();
	const waiting = h.run({ repository_root: foreign }, turn.signal);
	await asked.promise;
	await h.toBackground();
	assert.equal(waiting.returned, false, "the consent still belongs to the user");
	consent.resolve(true);
	const id = assertReleased(await waiting.result);
	turn.abort("interrupted");
	assert.equal(h.children.length, SLOTS, "still queued when the turn is aborted");
	h.finish(h.children[0]!, "slot free");
	await h.spawned(SLOTS + 1);
	h.finish(h.children[SLOTS]!, "mapped foreign");
	await h.boundary();
	assert.match(h.of(RESULT).filter((message) => message.content.includes(id)).map((message) => message.content).join("|"), /^[^|]*mapped foreign$/);
});

// The same call with the same result, faster than any useful poll.
const loop = (child: FakeChild, times: number) => {
	for (let index = 0; index < times; index += 1) {
		child.emit({ type: "tool_execution_start", toolCallId: `poll-${index}`, toolName: "read", args: { path: "status" } });
		child.emit({ type: "tool_execution_end", toolCallId: `poll-${index}`, isError: false, result: { content: [{ type: "text", text: "pending" }] } });
	}
};

for (const queued of [false, true]) {
	test(`a task released while ${queued ? "queued" : "running"} is stopped when it loops, like a background one`, async (t) => {
		const h = await session(t);
		const busy = queued ? SLOTS : 0;
		for (let slot = 0; slot < busy; slot += 1) await h.run({ mode: "background" }).result;
		if (queued) await h.spawned(busy);
		const waiting = h.run();
		if (queued) await h.boundary();
		else await h.spawned(1);
		assert.equal(h.children.length, queued ? SLOTS : 1);
		await h.toBackground();
		const id = assertReleased(await waiting.result);
		if (queued) h.finish(h.children[0]!, "slot free");
		await h.spawned(busy + 1);
		loop(h.children[busy]!, 8);
		await until(() => h.children[busy]!.killed.length > 0, "the looping child was stopped");
		await h.boundary();
		const results = h.of(RESULT).map((message) => message.content).filter((content) => content.includes(id));
		assert.equal(results.length, 1);
		assert.match(results[0]!, /failed[^]*Stopped a rapid tool-call loop/);
	});
}

test("a task nobody released may repeat a tool call, with or without a queue before it", async (t) => {
	const h = await session(t);
	const waiting = Array.from({ length: SLOTS + 1 }, () => h.run());
	await h.spawned(SLOTS);
	h.finish(h.children[0]!, "slot free");
	await h.spawned(SLOTS + 1);
	for (const index of [1, SLOTS]) {
		loop(h.children[index]!, 40);
		h.finish(h.children[index]!, "mapped");
		assert.match((await waiting[index]!.result).content[0]!.text, /finished\.\n\nmapped$/);
	}
});

for (const restored of [false, true]) {
	const where = restored ? "read back from disk" : "of this session";
	const finishedTask = async (t: TestContext, mode: "task" | "background") => {
		const h = await session(t);
		if (restored) {
			const id = `earlier-${mode}`;
			await saveTask(historyDir(home), {
				id, agent: "explore", mode, prompt: "Map files", label: "Map files", cwd, parentSessionId: "s1", status: "completed", createdAt: 1, startedAt: 1, endedAt: 2,
				model: "", thinking: undefined, sessionPath: "/sessions/child.jsonl", error: null, result: "first answer", lastStep: "completed", lastActivityAt: 2, turns: 1, toolCalls: 0, tokens: 0, cost: 0,
			}, emptyThread());
			return { h, id, started: 0 };
		}
		const run = h.run({ mode });
		await h.spawned(1);
		h.finish(h.children[0]!, "first answer");
		const id = taskIdOf(await run.result);
		await h.boundary();
		return { h, id, started: 1 };
	};

	test(`continuing a background task ${where} without a mode is never announced as moving`, async (t) => {
		const { h, id, started } = await finishedTask(t, "background");
		const continued = h.call("continue", { task_id: id, prompt: "Go on" });
		await h.toBackground();
		assert.deepEqual(h.notices, [NOTHING]);
		assert.match((await continued.result).content[0]!.text, /^Started explore in the background as task /);
		await h.spawned(started + 1);
		assert.deepEqual(h.children[started]!.killed, []);
	});

	test(`continuing a waiting task ${where} without a mode is released as soon as it would wait`, async (t) => {
		const { h, id, started } = await finishedTask(t, "task");
		const continued = h.call("continue", { task_id: id, prompt: "Go on" });
		const command = h.toBackground();
		assert.equal(h.children.length, started, "the command ran before the call reached its wait");
		await command;
		assert.deepEqual(h.notices, ["1 tool call is still starting and will move to the background once it would wait."]);
		assertReleased(await continued.result);
		await h.spawned(started + 1);
		h.finish(h.children[started]!, "second answer");
		await h.boundary();
		assert.equal(h.of(RESULT).filter((message) => message.content.includes("second answer")).length, 1);
	});
}

for (const restored of [false, true]) {
	test(`continuing a moved task ${restored ? "read back from disk" : "of this session"} without a mode follows it to the background`, async (t) => {
		const own = fillHome(mkdtempSync(join(root, "home-")));
		const first = await session(t, { overrides: { home: own } });
		const waiting = first.run();
		await first.spawned(1);
		await first.toBackground();
		const id = assertReleased(await waiting.result);
		first.finish(first.children[0]!, "first answer");
		await first.boundary();
		await storedAs(own, id, (task) => task.status === "completed", "the finished task");
		const h = restored ? await session(t, { overrides: { home: own } }) : first;
		const started = h.children.length;
		h.notices.length = 0;
		const continued = h.call("continue", { task_id: id, prompt: "Go on" });
		await h.toBackground();
		assert.deepEqual(h.notices, [NOTHING]);
		assert.match((await continued.result).content[0]!.text, /^Started explore in the background as task /);
		await h.spawned(started + 1);

		const asked = h.call("continue", { task_id: id, prompt: "Go on", mode: "task" });
		await h.spawned(started + 2);
		await h.boundary();
		assert.equal(asked.returned, false, "an explicit task mode still waits");
		h.finish(h.children[started + 1]!, "second answer");
		assert.match((await asked.result).content[0]!.text, /second answer$/);
	});
}

for (const mode of [undefined, "task"]) {
	const how = mode ? "in explicit task mode" : "without a mode";
	test(`a continuation ${how} that cannot start is never announced as moving`, async (t) => {
		const h = await session(t);
		const running = h.run({}, undefined, "script/1");
		await h.spawned(1);
		const id = (await h.call("list_tasks", {}).result).content[0]!.text.split(" ")[0]!;
		const lost = `no-session-${mode ?? "default"}`;
		await saveTask(historyDir(home), {
			id: lost, agent: "explore", mode: "task", prompt: "Map files", label: "Map files", cwd, parentSessionId: "s1", status: "failed", createdAt: 1, startedAt: 1, endedAt: 2,
			model: "", thinking: undefined, sessionPath: null, error: "stopped", result: null, lastStep: "failed", lastActivityAt: 2, turns: 0, toolCalls: 0, tokens: 0, cost: 0,
		}, emptyThread());
		for (const [task_id, error] of [["gone", /no task gone/], [id, /cannot be continued yet \(running\)/], [lost, /cannot be continued yet \(failed\)/]] as const) {
			h.notices.length = 0;
			const continued = h.call("continue", { task_id, prompt: "Go on", ...(mode && { mode }) });
			await h.toBackground();
			assert.deepEqual(h.notices, [NOTHING], task_id);
			assert.match((await continued.result).content[0]!.text, error);
		}
		assert.equal(running.returned, false);
		assert.equal(h.children.length, 1);
	});
}

test("continuing a background task in explicit task mode is announced and released as soon as it would wait", async (t) => {
	const h = await session(t);
	const run = h.run({ mode: "background" });
	await h.spawned(1);
	h.finish(h.children[0]!, "first answer");
	await h.boundary();
	const continued = h.call("continue", { task_id: taskIdOf(await run.result), prompt: "Go on", mode: "task" });
	await h.toBackground();
	assert.deepEqual(h.notices, ["1 tool call is still starting and will move to the background once it would wait."]);
	assertReleased(await continued.result);
});

test("the command works in RPC mode", async (t) => {
	const h = await session(t, { mode: "rpc" });
	const waiting = h.run();
	await h.spawned(1);
	await h.toBackground();
	assert.deepEqual(h.notices, ["Moved 1 tool call to the background."]);
	assertReleased(await waiting.result);
});

test("with nothing to release the command says so in one notice", async (t) => {
	const h = await session(t);
	await h.toBackground();
	assert.deepEqual(h.notices, [NOTHING]);
	assert.deepEqual(h.sent, []);
	assert.equal(h.state.aborts, 0);
});

test("a call of another session is not released", async (t) => {
	const h = await session(t);
	const waiting = h.run();
	await h.spawned(1);
	h.state.sessionId = "s2";
	await h.toBackground();
	assert.deepEqual(h.notices, [NOTHING]);
	h.state.sessionId = "s1";
	await h.boundary();
	assert.equal(waiting.returned, false);
	h.finish(h.children[0]!, "mapped");
	assert.match((await waiting.result).content[0]!.text, /mapped$/);
});

for (const mode of ["print", "json"]) {
	test(`${mode} mode refuses and the call keeps waiting`, async (t) => {
		const h = await session(t, { mode });
		const waiting = h.run();
		await h.spawned(1);
		await h.toBackground();
		assert.deepEqual(h.notices, ["Tool calls cannot move to the background in print or JSON mode: the session ends before it could receive the result."]);
		await h.boundary();
		assert.equal(waiting.returned, false);
		h.finish(h.children[0]!, "mapped");
		assert.match((await waiting.result).content[0]!.text, /mapped$/);
		await h.boundary();
		assert.deepEqual(h.of(RESULT), []);
	});
}
