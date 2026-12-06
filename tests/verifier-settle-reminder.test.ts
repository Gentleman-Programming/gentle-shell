import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createGentleAiExtension } from "../extensions/gentle-ai.ts";
import { VERIFIER_RISK_REJECTION, declaredHighRiskItem, rejectUnriskedVerifierLaunch } from "../lib/verifier-admission.ts";
import {
	RISK_LINE_REMINDER_TEXT,
	VERIFIER_SETTLE_REMINDER_TYPE,
	hasRiskLine,
	createVerifierSettleReminders,
	finalAssistantText,
	verifierSettleReminderText,
} from "../lib/verifier-settle-reminder.ts";

// odd/tasks/verifier-settle-reminder.md (#2652): a run that declares `Risk: item N` in its final message and never
// attempted a `gentle-ai-verify` launch gets one visible reminder and one continuation at settle.

const assistant = (text: string) => ({ role: "assistant", content: [{ type: "text", text }] });
const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] });

test("S1: the settle check reuses the admission grammar and names the declared item", () => {
	assert.equal(declaredHighRiskItem("Done.\nRisk: item 3 (shared parser)"), 3);
	assert.equal(declaredHighRiskItem("Done. Risk: item 2, item 3 (auth)"), 2);
	for (const text of ["Done.\nRisk: none", "Do not write Risk: item 3 here.", "Risk: item 7", "Done."]) {
		assert.equal(declaredHighRiskItem(text), undefined, text);
	}
});

test("S1: the final assistant text is the last assistant message's text", () => {
	const messages = [user("Fix it."), assistant("Risk: item 1"), user("And?"), { role: "assistant", content: [{ type: "thinking", thinking: "Risk: item 4" }, { type: "text", text: "Done.\nRisk: item 2" }] }, { role: "toolResult", content: [] }];
	assert.equal(finalAssistantText(messages), "Done.\nRisk: item 2");
	assert.equal(finalAssistantText([user("Risk: item 3")]), undefined);
	assert.equal(finalAssistantText([{ role: "assistant", content: "Risk: item 5" }]), "Risk: item 5");
	// Adjacent text blocks are one rendered text: a split near-miss never becomes a line-start declaration.
	const split = finalAssistantText([{ role: "assistant", content: [{ type: "text", text: "Do not write " }, { type: "text", text: "Risk: item 3 here." }] }]);
	assert.equal(split, "Do not write Risk: item 3 here.");
	assert.equal(declaredHighRiskItem(split!), undefined);
});

test("S2: the reminder names the item, the launch, the approval rule, and the missing-proof report", () => {
	const text = verifierSettleReminderText(4);
	assert.match(text, /`Risk: item 4`/);
	assert.match(text, /launch `gentle-ai-verify` with the `Risk: item 4` line in its `task`/);
	assert.match(text, /a user's visual or manual approval does not replace technical verification/i);
	assert.match(text, /If verification is unavailable, report the missing proof and do not claim the change complete/);
});

test("S1/S3: one reminder per user prompt, none for Risk: none or after a verifier attempt", () => {
	const reminders = createVerifierSettleReminders<string>();
	reminders.userPrompt("s");
	assert.equal(reminders.beforeSettle("s", "Done.\nRisk: none"), undefined, "Risk: none earns no reminder");
	assert.equal(reminders.beforeSettle("s", "Done."), undefined, "no declaration earns no reminder");
	assert.equal(reminders.beforeSettle("s", undefined), undefined, "no final text earns no reminder");
	assert.equal(reminders.beforeSettle("s", "Done.\nRisk: item 3"), verifierSettleReminderText(3), "the first declared settle reminds");
	assert.equal(reminders.beforeSettle("s", "Still done.\nRisk: item 3"), undefined, "the continuation of the same prompt is not reminded again");
	reminders.userPrompt("s");
	assert.equal(reminders.beforeSettle("s", "Risk: item 1"), verifierSettleReminderText(1), "a new user prompt resets the reminder");
	reminders.userPrompt("s");
	reminders.toolCall("s", "subagent_run", { agent: "gentle-ai-verify", task: "Verify it." });
	assert.equal(reminders.beforeSettle("s", "Risk: item 1"), undefined, "an attempted verifier launch, even one rejected, earns no reminder");
	reminders.userPrompt("s");
	reminders.toolCall("s", "subagent_run", { agent: "gentle-ai-worker", task: "Risk: item 1" });
	reminders.toolCall("s", "subagent_continue", { agent: "gentle-ai-verify", task_id: "t-1" });
	assert.equal(reminders.beforeSettle("s", "Risk: item 1"), verifierSettleReminderText(1), "other agents and continuations are not verifier attempts");
	assert.equal(reminders.beforeSettle("other", "Risk: item 2"), verifierSettleReminderText(2), "sessions are independent");
});

test("S4: the admission rejection says no supported declaration was recognized", (t) => {
	assert.doesNotMatch(VERIFIER_RISK_REJECTION, /This change declares none/);
	assert.match(VERIFIER_RISK_REJECTION, /No supported `Risk: item N` declaration was recognized in the launch `task` or `context`/);
	assert.match(VERIFIER_RISK_REJECTION, /run its focused test and suite inline yourself now/);
	assert.match(VERIFIER_RISK_REJECTION, /never add a Risk line or create a feature document only to get a verifier admitted/);
	const root = mkdtempSync(join(tmpdir(), "verifier-settle-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const denied = rejectUnriskedVerifierLaunch({ agent: "gentle-ai-verify", task: "Verify it." }, { root, contextUsage: { tokens: 0, contextWindow: 400_000 } });
	assert.equal(denied?.reason, VERIFIER_RISK_REJECTION);
});

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;
interface SettleResult { entries?: Array<{ type: string; customType?: string; content?: unknown; display?: boolean }>; continue?: boolean }

// Process-wide per-session maps key on the session id, so each hooked session gets its own.
let hookedSessions = 0;

function hookedExtension(processEnv: NodeJS.ProcessEnv = {}, cwd = tmpdir()) {
	const handlers = new Map<string, Handler[]>();
	const sent: unknown[] = [];
	const pi = {
		on(name: string, handler: Handler) { handlers.set(name, [...(handlers.get(name) ?? []), handler]); },
		events: { emit() {}, on() { return () => {}; } },
		registerCommand() {}, registerTool() {}, registerShortcut() {}, registerFlag() {}, registerMessageRenderer() {},
		sendMessage(message: unknown) { sent.push(message); },
		appendEntry() {},
	} as unknown as ExtensionAPI;
	createGentleAiExtension({ nativeReviewCli: null, processEnv })(pi);
	const sessionId = `session-${++hookedSessions}`;
	const ctx = {
		cwd, hasUI: false, ui: { confirm: async () => true, notify() {}, setStatus() {} },
		getContextUsage: () => ({ tokens: 0, contextWindow: 272_000, percent: 0 }),
		sessionManager: { getSessionId: () => sessionId, getCwd: () => cwd, getEntries: () => [], getBranch: () => [] },
	} as unknown as ExtensionContext;
	const emit = async (name: string, event: unknown) => {
		let last: unknown;
		for (const handler of handlers.get(name) ?? []) last = await handler(event, ctx);
		return last;
	};
	return {
		input: (text = "Do it.") => emit("input", { type: "input", text, source: "interactive" }),
		toolResult: (toolName: string, input: Record<string, unknown>, isError = false) => emit("tool_result", { type: "tool_result", toolName, toolCallId: "r-1", input, content: [], details: undefined, isError }),
		toolCall: (toolName: string, input: Record<string, unknown>) => emit("tool_call", { type: "tool_call", toolName, toolCallId: "c-1", input }),
		settle: async (finalText: string, entries: unknown[] = []) => (await emit("agent_before_settle", {
			type: "agent_before_settle", entries, continue: false, outcome: "completed",
			context: { contextEntries: [], contextMessages: [user("Do it."), assistant(finalText)], llmMessages: [], pendingMessages: [], canContinue: false },
		})) as SettleResult | undefined,
		agentStart: (event: Record<string, unknown> = {}) => emit("before_agent_start", { type: "before_agent_start", prompt: "Do it.", systemPrompt: "", ...event }),
		agentEnd: () => emit("agent_end", { type: "agent_end", messages: [] }),
		settled: () => emit("agent_settled", { type: "agent_settled" }),
		sent,
	};
}

test("S1/S2: the settle hook appends one visible reminder and requests one continuation", async () => {
	const session = hookedExtension();
	await session.input();
	const prior = { type: "custom", customType: "other.extension" };
	const result = await session.settle("Implemented.\nRisk: item 3 (shared parser)", [prior]);
	assert.equal(result?.continue, true);
	assert.equal(result?.entries?.length, 2, "earlier proposed entries are kept");
	assert.deepEqual(result?.entries?.[0], prior);
	const reminder = result?.entries?.[1];
	assert.equal(reminder?.type, "custom_message");
	assert.equal(reminder?.customType, VERIFIER_SETTLE_REMINDER_TYPE);
	assert.equal(reminder?.display, true, "the reminder is visible");
	assert.equal(reminder?.content, verifierSettleReminderText(3));
	assert.equal(await session.settle("Ran the verifier? No.\nRisk: item 3"), undefined, "the continuation of the same prompt is not reminded again");
	await session.input("Next task.");
	assert.equal((await session.settle("Risk: item 2"))?.continue, true, "a new user prompt resets the reminder");
});

test("S3: no settle reminder for Risk: none, no item, or a rejected verifier attempt", async () => {
	const session = hookedExtension();
	await session.input();
	assert.equal(await session.settle("Done.\nRisk: none"), undefined);
	assert.equal(await session.settle("Done."), undefined);
	const rejected = await session.toolCall("subagent_run", { agent: "gentle-ai-verify", mode: "task", task: "Verify the change." }) as { block?: boolean } | undefined;
	assert.equal(rejected?.block, true, "the admission still rejects the unrisked launch");
	assert.equal(await session.settle("Done.\nRisk: item 3"), undefined, "a rejected verifier attempt counts as attempted");
	await session.input("Again.");
	const admitted = await session.toolCall("subagent_run", { agent: "gentle-ai-verify", mode: "task", task: "Verify it.\nRisk: item 3" }) as { block?: boolean } | undefined;
	assert.equal(admitted?.block, undefined);
	assert.equal(await session.settle("Done.\nRisk: item 3"), undefined, "an admitted verifier attempt counts as attempted");
});

test("S1: a child session never gets the settle reminder", async () => {
	const child = hookedExtension({ GENTLE_PI_AGENTS_CHILD: "1" });
	await child.input();
	assert.equal(await child.settle("Done.\nRisk: item 3"), undefined);
});

test("S1: the existing agent_end review preflight stays inert without a native review CLI", async () => {
	const session = hookedExtension();
	await session.input();
	await session.agentEnd();
	assert.deepEqual(session.sent, [], "agent_end sends no preflight nudge and the settle reminder never uses sendMessage");
	await session.settle("Risk: item 1");
	assert.deepEqual(session.sent, []);
});

test("S5: the gentle_review input description documents the ASSESS escalate shape", () => {
	const source = readFileSync(join(import.meta.dirname, "..", "extensions", "gentle-ai.ts"), "utf8");
	const description = source.split("\n").find(line => line.includes("ASSESS accepts an optional object with baseRef"));
	assert.ok(description, "the gentle_review input description exists");
	assert.match(description, /writerEffort, nativeReviewOutcome, and escalate/);
	assert.match(description, /escalate is \{\\"item\\":N,\\"reason\\":\\"\.\.\.\\"\} with item an integer from 1 to 6 and a non-empty reason of at most 500 UTF-8 bytes; any other shape is rejected, and omitting it means no escalation/);
});

test("S6: the reference docs describe the settle reminder", () => {
	const docs = readFileSync(join(import.meta.dirname, "..", "docs", "readme-reference.md"), "utf8");
	const start = docs.indexOf("A third admission check keeps the independent verifier for high-risk changes");
	assert.ok(start >= 0);
	const paragraph = docs.slice(start, docs.indexOf("\n\n", docs.indexOf("\n\n", start) + 2));
	assert.match(paragraph, /no supported `Risk: item N` declaration was recognized/);
	assert.match(paragraph, /`agent_before_settle`[^]*one visible reminder[^]*one continuation/);
	assert.match(paragraph, /once per user prompt/);
});

// #2652 regression: a real Pi session hands `agent_before_settle` a completed run with `canContinue: false` (the last
// message is the assistant's). The reminder must still be appended and continue exactly once.
test("a real Pi session appends one settle reminder and continues once after a declared high risk", async () => {
	const sdk = await import("@earendil-works/pi-coding-agent");
	const ai = await import("@earendil-works/pi-ai");
	const root = mkdtempSync(join(tmpdir(), "vsr-"));
	const profile = join(root, "profile");
	const bindings: Record<string, string> = { PI_CODING_AGENT_DIR: profile, PI_CODING_AGENT_SESSION_DIR: join(root, "sessions"), GENTLE_PI_AGENT_HOME: profile, GENTLE_PI_CONFIG_HOME: join(root, "config") };
	const previous = Object.fromEntries(Object.keys(bindings).map(key => [key, process.env[key]]));
	Object.assign(process.env, bindings);
	const replies = ["Implemented.\nRisk: item 6 (no regression test)"];
	let calls = 0;
	const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
	const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	const model = { id: "driver", name: "driver", provider: "fx", api: "fx", baseUrl: "http://invalid.local", reasoning: false, input: ["text"], contextWindow: 1_000_000, maxTokens: 1024, cost } as any;
	try {
		const { mkdirSync } = await import("node:fs");
		mkdirSync(profile);
		const manager = sdk.SessionManager.inMemory(root);
		const settings = sdk.SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off", packages: [] } as any);
		const runtime = await sdk.ModelRuntime.create({ credentials: new ai.InMemoryCredentialStore(), modelsPath: null, modelsStorePath: join(root, "models.json"), refreshOnCreate: false, allowModelNetwork: false } as any);
		const loader = new sdk.DefaultResourceLoader({
			cwd: root, agentDir: profile, settingsManager: settings, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true, systemPrompt: "fixture",
			extensionFactories: [(pi: ExtensionAPI) => {
				createGentleAiExtension({ nativeReviewCli: null, candidateViews: null, processEnv: bindings, resolveTelemetryTriggerBinary: () => { throw new Error("fixture"); } } as any)(pi);
				pi.registerProvider("fx", {
					api: "fx", apiKey: "x", baseUrl: "http://invalid.local",
					models: [{ id: model.id, name: model.name, reasoning: false, input: ["text"], cost, contextWindow: model.contextWindow, maxTokens: model.maxTokens }],
					streamSimple() {
						const stream = ai.createAssistantMessageEventStream();
						calls++;
						const message = { role: "assistant", api: "fx", provider: "fx", model: "driver", content: [{ type: "text", text: replies.shift() ?? "Needs your decision: independent verification is pending." }], stopReason: "stop", timestamp: Date.now(), usage } as any;
						queueMicrotask(() => { stream.push({ type: "start", partial: message }); stream.push({ type: "done", reason: "stop", message }); stream.end(); });
						return stream;
					},
				} as any);
			}],
		} as any);
		await loader.reload();
		const { session } = await sdk.createAgentSession({ cwd: root, agentDir: profile, modelRuntime: runtime, model, thinkingLevel: "off", resourceLoader: loader, tools: [], sessionManager: manager, settingsManager: settings } as any);
		const errors: unknown[] = [];
		await session.bindExtensions({ mode: "json", onError: (error: any) => errors.push(error.error) } as any);
		await session.prompt("Do the change.", { source: "interactive" } as any);
		const reminders = manager.getEntries().filter((entry: any) => entry.type === "custom_message" && entry.customType === "gentle-pi.verifier-settle-reminder");
		await session.abort();
		session.dispose();
		assert.deepEqual(errors, []);
		assert.equal(reminders.length, 1);
		assert.equal(calls, 2);
	} finally {
		for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
		rmSync(root, { recursive: true, force: true });
	}
});

// #2653 follow-up: an in-process named-agent run never records verifier attempts (its tool calls are not primary), so its
// settle must never remind, whatever its final text declares. The next primary run still is reminded.
test("S1: a named-agent run is never reminded at settle, and the next primary run still is", async () => {
	const session = hookedExtension();
	await session.input();
	await session.agentStart({ agentName: "gentle-ai-worker" });
	await session.agentEnd();
	assert.equal(await session.settle("Worker done.\nRisk: item 3 (shared parser)"), undefined);
	await session.settled();
	await session.agentStart();
	const result = await session.settle("Implemented.\nRisk: item 3 (shared parser)");
	assert.equal(result?.continue, true);
	assert.equal(result?.entries?.[0]?.content, verifierSettleReminderText(3));
});

// A named agent nested inside a primary run settles before it. Its settle is paired off without touching the primary
// run's classification, and without relying on `agent_end` (which, without native review, never pairs the depth off).
test("S1: a named-agent run nested in a primary run does not suppress the primary run's reminder", async () => {
	const session = hookedExtension();
	await session.input();
	await session.agentStart();
	await session.agentStart({ agentName: "review-readability" });
	await session.agentEnd();
	assert.equal(await session.settle("Review done.\nRisk: item 2 (auth)"), undefined, "the nested named run is not reminded");
	await session.settled();
	await session.agentEnd();
	const result = await session.settle("Implemented.\nRisk: item 3 (shared parser)");
	assert.equal(result?.continue, true, "the primary run is still reminded");
	assert.equal(result?.entries?.[0]?.content, verifierSettleReminderText(3));
});

// Pi can check settlement again after a continuation without a new `before_agent_start`, so a named run stays named until
// `agent_settled`, and only then does the next settle count as the primary run's.
test("S1: a named-agent run stays unreminded across continuation settles until it has settled", async () => {
	const session = hookedExtension();
	await session.input();
	await session.agentStart();
	await session.agentStart({ agentName: "review-readability" });
	assert.equal(await session.settle("Review done.\nRisk: item 2 (auth)"), undefined);
	assert.equal(await session.settle("Review still done.\nRisk: item 2 (auth)"), undefined, "a continuation settle of the named run is not reminded");
	await session.settled();
	const result = await session.settle("Implemented.\nRisk: item 3 (shared parser)");
	assert.equal(result?.continue, true, "the primary run is reminded once the named run settled");
});

// #3697: the settle reminder also triggers on what the run did: a source write and no `Risk:` line.
test("#3697: hasRiskLine accepts any Risk line, with list markers and Markdown emphasis", () => {
	for (const text of ["Risk: item 3", "Done.\nRisk: none", "- Risk: none", "**Risk:** none", "- **Risk**: none", "1. Risk: item 2 (x)", "  *Risk*: none"]) assert.equal(hasRiskLine(text), true, text);
	for (const text of ["Done.", "No risk here.", "Do not write Risk: none inline.", "Risky: yes"]) assert.equal(hasRiskLine(text), false, text);
});

test("#3697: a source write with no Risk line earns one Risk-line reminder per prompt", () => {
	const reminders = createVerifierSettleReminders<string>();
	reminders.userPrompt("s");
	assert.equal(reminders.beforeSettle("s", "Done."), undefined, "no write earns no reminder");
	reminders.recordWrite("s", "src/app.ts");
	assert.equal(reminders.beforeSettle("s", "Done.\nRisk: none"), undefined, "Risk: none earns none");
	assert.equal(reminders.beforeSettle("s", "Done."), RISK_LINE_REMINDER_TEXT);
	assert.equal(reminders.beforeSettle("s", "Done."), undefined, "never two Risk-line reminders in one prompt");
	reminders.userPrompt("s");
	assert.equal(reminders.beforeSettle("s", "Done."), undefined, "a new prompt resets the write");
	reminders.recordWrite("s", "lib/x.ts");
	assert.equal(reminders.beforeSettle("s", "Done."), RISK_LINE_REMINDER_TEXT, "and the reminder budget");
	assert.equal(reminders.beforeSettle("other", "Done."), undefined, "sessions are independent");
});

test("#3697: Markdown, docs, and odd writes do not trigger the Risk-line reminder", () => {
	const reminders = createVerifierSettleReminders<string>();
	reminders.userPrompt("s");
	for (const path of ["README.md", "docs/x.md", "odd/tasks/x.md", "docs/script.ts"]) reminders.recordWrite("s", path);
	assert.equal(reminders.beforeSettle("s", "Done."), undefined);
});

test("#3697: the verifier reminder keeps its own budget after the Risk-line reminder", () => {
	const reminders = createVerifierSettleReminders<string>();
	reminders.userPrompt("s");
	reminders.recordWrite("s", "src/app.ts");
	assert.equal(reminders.beforeSettle("s", "Done."), RISK_LINE_REMINDER_TEXT);
	assert.equal(reminders.beforeSettle("s", "Done.\nRisk: item 3"), verifierSettleReminderText(3));
	assert.equal(reminders.beforeSettle("s", "Done.\nRisk: item 3"), undefined);
	reminders.userPrompt("s");
	reminders.recordWrite("s", "src/app.ts");
	assert.equal(reminders.beforeSettle("s", "Done.\nRisk: item 3"), verifierSettleReminderText(3), "a declared item gets the verifier reminder first");
	assert.equal(reminders.beforeSettle("s", "Done."), RISK_LINE_REMINDER_TEXT);
});

test("#3697: the settle hook reminds after a successful primary source write", async () => {
	const session = hookedExtension();
	await session.input();
	await session.toolResult("write", { path: "src/app.ts", content: "x" });
	const result = await session.settle("Done.");
	assert.equal(result?.continue, true);
	const reminder = result?.entries?.at(-1);
	assert.equal(reminder?.type, "custom_message");
	assert.equal(reminder?.customType, VERIFIER_SETTLE_REMINDER_TYPE);
	assert.equal(reminder?.display, true);
	assert.equal(reminder?.content, RISK_LINE_REMINDER_TEXT);
	assert.equal(await session.settle("Done."), undefined, "one Risk-line reminder per prompt");
});

// A named continuation can write after `agent_end` paired off its subagent depth; until `agent_settled` its
// writes are still the named run's, never the primary prompt's.
test("#3697: a named run's write after agent_end does not arm the primary Risk-line reminder", async () => {
	const session = hookedExtension();
	await session.input();
	await session.agentStart({ agentName: "gentle-ai-worker" });
	await session.agentEnd();
	await session.toolResult("write", { path: "src/worker.ts", content: "x" });
	assert.equal(await session.settle("Worker done."), undefined);
	await session.settled();
	await session.agentStart();
	assert.equal(await session.settle("Done."), undefined, "the named run's write is not the primary prompt's");
	await session.toolResult("write", { path: "src/app.ts", content: "x" });
	assert.equal((await session.settle("Done."))?.entries?.at(-1)?.content, RISK_LINE_REMINDER_TEXT, "a primary write is still eligible");
});

// The classification reads the path relative to the owning worktree root, not the session cwd: from a subdirectory,
// `example.ts` under docs/ is documentation and `../src/a.ts` is source.
test("#3697: paths are classified relative to the worktree root when the session runs in a subdirectory", async (t) => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "settle-worktree-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	execFileSync("git", ["init", "-q", root]);
	for (const dir of ["docs", "src"]) mkdirSync(join(root, dir));
	const docs = hookedExtension({}, join(root, "docs"));
	await docs.input();
	await docs.toolResult("write", { path: "example.ts", content: "x" });
	assert.equal(await docs.settle("Done."), undefined, "docs/example.ts is documentation");
	await docs.input("Again.");
	await docs.toolResult("write", { path: "../src/a.ts", content: "x" });
	assert.equal((await docs.settle("Done."))?.entries?.at(-1)?.content, RISK_LINE_REMINDER_TEXT, "src/a.ts written from docs/ is source");
	const src = hookedExtension({}, join(root, "src"));
	await src.input();
	await src.toolResult("write", { path: "b.ts", content: "x" });
	assert.equal((await src.settle("Done."))?.entries?.at(-1)?.content, RISK_LINE_REMINDER_TEXT, "src/b.ts written inside src/ is source");
});

test("#3697: the settle hook does not remind for a child session, a failed write, a docs write, or a Risk line", async () => {
	const child = hookedExtension({ GENTLE_PI_AGENTS_CHILD: "1" });
	await child.input();
	await child.toolResult("edit", { path: "src/app.ts" });
	assert.equal(await child.settle("Done."), undefined);
	const failed = hookedExtension();
	await failed.input();
	await failed.toolResult("write", { path: "src/app.ts" }, true);
	assert.equal(await failed.settle("Done."), undefined);
	const docs = hookedExtension();
	await docs.input();
	await docs.toolResult("write", { path: "docs/guide.md" });
	assert.equal(await docs.settle("Done."), undefined);
	const risked = hookedExtension();
	await risked.input();
	await risked.toolResult("edit", { path: "src/app.ts" });
	assert.equal(await risked.settle("Done.\nRisk: none"), undefined);
});
