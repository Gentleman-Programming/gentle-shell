import assert from "node:assert/strict";
import test, { after } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import gentleTodo from "../extensions/gentle-todo.ts";
import { isolatedConfigEnv, removeIsolatedConfigHomes } from "./isolated-config-home.ts";

after(removeIsolatedConfigHomes);

const assistant = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Progress report" }] };
const prior = { type: "custom", customType: "other", data: 1 };
const pending = { action: "add", title: "Check the result" };

function install(env: NodeJS.ProcessEnv = {}) {
	const hooks = new Map<string, Function>();
	const commands = new Map<string, Function>();
	const tools = new Map<string, Function>();
	gentleTodo({
		on: (name: string, handler: Function) => hooks.set(name, handler),
		registerCommand: (name: string, command: { handler: Function }) => commands.set(name, command.handler),
		registerTool: (tool: { name: string; execute: Function }) => tools.set(tool.name, tool.execute),
		registerShortcut() {},
	} as unknown as ExtensionAPI, isolatedConfigEnv(env));
	const abort = new AbortController();
	let sessionId = "one";
	const notices: string[] = [];
	const ctx = {
		sessionManager: { getSessionId: () => sessionId, getBranch: () => [] },
		ui: { notify: (message: string) => notices.push(message) },
		signal: abort.signal, hasPendingMessages: () => false,
	};
	const fire = (name: string, event = {}) => hooks.get(name)?.(event, ctx);
	const command = async (args: string) => {
		await commands.get("gentle:momentum")?.(args, ctx);
		return notices.at(-1);
	};
	const start = (messageType = "user") => {
		fire("before_agent_start", { messageType, systemPromptOptions: { appendSystemPrompt: "" } });
		fire("message_start", { message: { role: messageType } });
	};
	const todo = (params = pending as object) => tools.get("todo")!("id", params, undefined, undefined, ctx);
	const settle = (options = {}, message = assistant as object) => fire("agent_before_settle", {
		outcome: "completed", entries: [prior], continue: false,
		context: { contextMessages: [message], pendingMessages: [], canContinue: false }, ...options,
	});
	return { command, commands, fire, start, todo, settle, abort, switchTo(id: string) { sessionId = id; } };
}

async function active() {
	const run = install();
	assert.equal(await run.command("on"), "Gentle Momentum: on");
	run.start();
	await run.todo();
	return run;
}

test("new sessions default on; controls stay local to primary sessions with Todo enabled", async () => {
	const run = install();
	assert.deepEqual([...run.commands.keys()], ["gentle:momentum"]);
	assert.equal(await run.command("status"), "Gentle Momentum: on");
	assert.equal(await run.command("bad"), "Usage: /gentle:momentum on|off|status");
	assert.equal(await run.command("status"), "Gentle Momentum: on");
	await run.command("off");
	run.switchTo("two");
	assert.equal(await run.command("status"), "Gentle Momentum: on");
	run.switchTo("one");
	assert.equal(await run.command("status"), "Gentle Momentum: off");
	run.fire("session_shutdown");
	assert.equal(await run.command("status"), "Gentle Momentum: on");
	for (const env of [{ GENTLE_PI_AGENTS_CHILD: "1" }, { GENTLE_PI_TODO: "off" }]) {
		assert.equal(install(env).commands.size, 0);
	}
});

test("session start, resume and reload reset a session opt-out", async () => {
	const run = install();
	for (const reason of ["startup", "resume", "reload"]) {
		await run.command("off");
		run.fire("session_start", { reason });
		assert.equal(await run.command("status"), "Gentle Momentum: on", reason);
	}
});

test("one visible reassessment by default preserves earlier entries and does not reset on more writes", async () => {
	const run = install();
	run.fire("session_start", { reason: "startup" });
	run.start();
	assert.match((await run.todo()).content[0].text, /Check the result/);
	run.fire("agent_end");
	const result = run.settle();
	assert.equal(result.continue, true);
	assert.equal(result.entries.length, 2);
	assert.equal(result.entries[0], prior);
	const reminder = result.entries[1];
	assert.equal(reminder.type, "custom_message");
	assert.equal(reminder.customType, "gentle-momentum");
	assert.equal(reminder.display, true);
	assert.match(reminder.content, /^Gentle Momentum: Reassess/);
	assert.match(reminder.content, /no new authority/);
	await run.todo();
	assert.equal(run.settle(), undefined);
	run.start();
	await run.todo({ action: "update", id: 1, status: "in_progress" });
	assert.equal(run.settle().continue, true);
});

test("no stale, read-only, unchanged, custom, blocked or closed work", async () => {
	const run = await active();
	run.start();
	await run.todo({ action: "list" });
	await run.todo({ action: "update", id: 1, note: "same task" });
	assert.equal(run.settle(), undefined);
	run.start("custom");
	await run.todo();
	assert.equal(run.settle(), undefined);
	run.start();
	await run.todo();
	await run.todo({ action: "add", title: "Wait", status: "blocked", note: "needs consent" });
	assert.equal(run.settle(), undefined);
	for (const status of ["blocked", "done", "dropped"]) {
		run.start();
		await run.todo({ action: "write", tasks: [{ title: "Test", status, note: "external dependency" }] });
		assert.equal(run.settle(), undefined);
	}
});

test("expire at ten minutes even with fresh progress", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: 100 });
	const run = await active();
	t.mock.timers.tick(600_000);
	await run.todo();
	assert.equal(run.settle(), undefined);
});

test("yield to continuation, queued input, abort, error, length and Codex recovery", async () => {
	for (const options of [{ continue: true }, { outcome: "aborted" }, { outcome: "error" },
		{ context: { contextMessages: [assistant], pendingMessages: [{ role: "user" }] } }]) {
		assert.equal((await active()).settle(options), undefined);
	}
	for (const fields of [{ stopReason: "length" }, { api: "openai-codex-responses", endTurn: false }]) {
		assert.equal((await active()).settle({}, { ...assistant, ...fields }), undefined);
	}
	const run = await active();
	run.abort.abort();
	assert.equal(run.settle(), undefined);
});

test("rejected blocked update preserves the pending task but disarms reassessment", async () => {
	const run = await active();
	const result = await run.todo({ action: "update", id: 1, status: "blocked" });
	const error = "blocked needs a note naming what it waits for";
	assert.equal(result.details.error, error);
	assert.deepEqual(result.content, [{ type: "text", text: `Error: ${error}` }]);
	run.fire("tool_execution_end", { toolName: "todo", result, isError: false });
	assert.equal((await run.todo({ action: "list" })).content[0].text, "[pending] #1 Check the result");
	assert.equal(run.settle(), undefined);
});

test("only hidden Todo snapshots and reminders can trail the assistant stop", async () => {
	const state = { role: "custom", customType: "gentle-todo-state", display: false };
	const reminder = { ...state, customType: "gentle-todo-reminder" };
	const settle = async (...tail: object[]) => (await active()).settle({
		context: { contextMessages: [assistant, ...tail], pendingMessages: [] },
	});
	assert.equal(await settle({ ...state, customType: "other" }, reminder), undefined);
	assert.equal(await settle({ ...reminder, display: true }), undefined);
	assert.equal((await settle(state, reminder))?.continue, true);
});

test("MCP wait tools disarm reassessment without matching unrelated suffixes", async () => {
	for (const toolName of ["other__subagent_run", "mcp__worker__other__subagent_run"]) {
		const run = await active();
		run.fire("tool_execution_end", { toolName });
		assert.equal(run.settle()?.continue, true, toolName);
	}
	const run = await active();
	run.fire("tool_execution_end", { toolName: "mcp__worker__subagent_run" });
	assert.equal(run.settle(), undefined);
});

test("off, decisions, tool failures, waits and delivered steering disarm the run", async () => {
	const run = await active();
	assert.equal(await run.command("off"), "Gentle Momentum: off");
	assert.equal(run.settle(), undefined);
	run.start();
	await run.todo({ action: "update", id: 1, status: "in_progress" });
	assert.equal(run.settle(), undefined);
	assert.equal(await run.command("status"), "Gentle Momentum: off");
	for (const [name, event] of [
		["ui_prompt_start", {}], ["message_start", { message: { role: "user" } }],
		["agent_settled", {}], ["session_tree", {}],
		["tool_execution_end", { toolName: "bash", isError: true }],
		...["ask_user_question", "ask_user_choice", "subagent_run", "subagent_continue", "bash_background", "monitor"].map(toolName => ["tool_execution_end", { toolName }] as const),
	] as const) {
		const guarded = await active();
		guarded.fire(name, event);
		await guarded.todo();
		assert.equal(guarded.settle(), undefined, JSON.stringify(event));
	}
});
