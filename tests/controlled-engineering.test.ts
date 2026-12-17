import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxProvider, getCurrentSystemPrompt, type FauxResponseFactory } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createGentleAiExtension } from "../extensions/gentle-ai.ts";

// ---------------------------------------------------------------------------
// controlled-engineering S2/S3/S6: the approved section reaches the system
// prompt verbatim, once, only for sessions that write or verify code: the
// primary session in organic mode when its profile enables the option, and the
// child sessions the launcher marked (gentle-ai-worker, jd-fix-agent and
// gentle-ai-verify).
// ---------------------------------------------------------------------------

// The S2 texts, copied verbatim from the three blocks of odd/tasks/controlled-engineering.md.
const COMMON = `## Controlled Engineering

Do what the request and the evidence need, complete and correct.
Nothing enters without a reason you can point to.

Work the way the project already works:
- Before you build, test or run anything, find how the project does it
  (AGENTS.md, README, scripts, CI config) and use that command, environment
  and data setup as documented.
- Run a documented project command as written (for example its make
  target). Do not expand it into the commands behind it or change its
  flags.
- Do not create a new environment, container, database, test harness or
  tool path when the project has one. If the documented one fails, report
  the failure with its output; do not build a replacement.

Preserve current contracts:
- If a change could break an existing guarantee, identify the caller,
  documented behavior, domain invariant, reproduced fault or safety
  boundary that establishes it. Reuse the rule that already enforces it.
- Verify the effect where it matters: can the intended recipient use the
  result? A success signal alone is not proof. On rejection, check that
  protected state stayed intact. If you cannot observe the effect, say
  what remains unverified. Do not add an abstraction just to prove it.`;
const WRITER_BLOCK = `Before writing:
- Name the evidence for each thing you will build: the user's words, a
  failing test, an observed failure, or a caller that exists today. A case
  nobody reported and no real producer reaches gets no code.
- Name the smallest change that resolves it (often one line, a message, or
  a deletion). Start there.
- Smallest at the root, not at the symptom: find the callers of what you
  touch and fix the shared cause once.

Each of these needs a requirement that names it; otherwise leave it out:
- a new state, flag, option, config key, command or mode
- a retry, timeout, lock, watchdog, cache or fallback
- an interface, layer, wrapper or generic parameter with a single use
- a second copy or recomputation of something another place already owns
- a schema, contract version or compatibility path for data nothing ships
- variants, extra artifacts or checks without evidence of a current need

Verify in proportion:
- Run the relevant existing tests and test each changed rule. If an at-risk
  contract is not covered, add the smallest regression test that would
  catch its loss. Only that missing regression test overrides the test-first
  rule to "add no other cases". Do not duplicate coverage or test hypothetical uses.
- Anything beyond that (a scratch copy, an isolated environment, an extra
  script, a second pass) needs a reason from the request or a named risk.
  Say what you are about to do and why, in one line, before doing it.
- Where this section and broader verification guidance differ, this section
  decides how you verify, at every risk level. How much you verify, what a
  high-risk change requires, and review consent stay as that guidance says.

Always keep: validation at trust boundaries, handling that prevents data
loss, security checks, everything the user asked for, and the test of each
rule you changed. Size is not the goal: do not compress or split code to
look small.

Before finishing, read your diff and list what it adds beyond the smallest
change. Remove what has no reason. Close with \`Additions: none\` or one line
per addition with its reason.`;
const VERIFIER_BLOCK = `Verify in proportion:
- Run the project's documented commands for what changed, in your copy of
  the repository, plus the checks your task names. For an at-risk contract,
  cite the covering test or report the concrete gap. Do not demand changes
  for hypothetical uses or a preferred design alone.
- Never create a container, database, toolchain or environment of your own.
  If a documented command cannot run from your copy, report that check as
  not verified, with the reason and the output; do not build a replacement.
- Anything else needs a reason from your task or a named risk. Say what you
  are about to do and why, in one line, before doing it.
- Where this section and broader verification guidance differ, this section
  decides how you verify, at every risk level. How much you verify, what a
  high-risk change requires, and review consent stay as that guidance says.`;
const WRITER = `${COMMON}\n\n${WRITER_BLOCK}`;
const VERIFIER = `${COMMON}\n\n${VERIFIER_BLOCK}`;

const CHILD_FLAG = "GENTLE_PI_CONTROLLED_ENGINEERING";
const REMINDER = "Continue the current task under Controlled Engineering. If the next change has no supporting evidence, do not make that change.";

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;

let root: string;
let configHome: string;
const fixtureEnvironment: NodeJS.ProcessEnv = {};
const previousEnvironment = new Map<string, string | undefined>();
before(() => {
	root = mkdtempSync(join(tmpdir(), "controlled-engineering-prompt-"));
	configHome = join(root, "config");
	mkdirSync(configHome, { recursive: true });
	mkdirSync(join(root, "project"), { recursive: true });
	Object.assign(fixtureEnvironment, {
		HOME: join(root, "home"), USERPROFILE: join(root, "home"),
		GENTLE_PI_CONFIG_HOME: configHome,
		GENTLE_PI_AGENT_HOME: join(root, "agents"),
		PI_CODING_AGENT_DIR: join(root, "pi"),
		XDG_CONFIG_HOME: join(root, "xdg"),
	});
	for (const [key, value] of Object.entries(fixtureEnvironment)) {
		previousEnvironment.set(key, process.env[key]);
		process.env[key] = value;
	}
});
after(() => {
	for (const [key, value] of previousEnvironment) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	rmSync(root, { recursive: true, force: true });
});

/** The active profile "team", with an optional workflow entry. */
function writeProfiles(workflow?: Record<string, unknown>): void {
	writeFileSync(join(configHome, "profiles.json"), JSON.stringify({
		kind: "gentle-pi.agent_model_profiles",
		version: 1,
		active: "team",
		profiles: { team: { "gentle-ai-worker": { model: "openai/gpt-4o" } } },
		...(workflow === undefined ? {} : { workflow: { team: workflow } }),
	}));
}

function beforeAgentStart(processEnv: NodeJS.ProcessEnv = {}): Handler {
	const handlers = new Map<string, Handler>();
	const pi = {
		on(name: string, handler: Handler) { handlers.set(name, handler); },
		events: { emit() {} },
		registerCommand() {},
		registerTool() {},
	} as unknown as ExtensionAPI;
	createGentleAiExtension({
		nativeReviewCli: null,
		processEnv: { ...fixtureEnvironment, GENTLE_PI_AGENTS_CHILD: "0", ...processEnv, GENTLE_AI_TELEMETRY: "0" },
		resolveTelemetryTriggerBinary: () => join(root, "never-executed"),
		telemetryTriggerSpawn: () => assert.fail("prompt fixtures must not spawn telemetry"),
	})(pi);
	return handlers.get("before_agent_start")!;
}

function ctx(sessionId: string): ExtensionContext {
	return {
		cwd: join(root, "project"),
		hasUI: true,
		ui: { notify() {}, setWidget() {} },
		sessionManager: { getSessionId: () => sessionId, getBranch: () => [] },
	} as unknown as ExtensionContext;
}

/** Runs one prompt build and returns the appended system prompt. */
async function build(options: { appendSystemPrompt: string }, sessionId: string, processEnv: NodeJS.ProcessEnv = {}): Promise<string> {
	await beforeAgentStart(processEnv)({ systemPrompt: "base", systemPromptOptions: options }, ctx(sessionId));
	return options.appendSystemPrompt;
}

function occurrences(text: string, section: string): number {
	return text.split(section).length - 1;
}

test("S2/S6: an organic primary with the option on gets the writer section verbatim, once, naming no tool outside the base install", async () => {
	writeProfiles({ orchestratorMode: "organic", controlledEngineering: true });
	const options = { appendSystemPrompt: "" };
	const prompt = await build(options, "ce-primary-on");
	assert.equal(occurrences(prompt, WRITER), 1);
	assert.equal(occurrences(prompt, VERIFIER), 0);
	// A bridge may hand the same options back on the next turn: still once.
	assert.equal(occurrences(await build(options, "ce-primary-on"), WRITER), 1);
	const section = prompt.slice(prompt.indexOf("## Controlled Engineering"));
	assert.ok(section.startsWith(WRITER));
	assert.doesNotMatch(WRITER, /codegraph/i);
	assert.doesNotMatch(VERIFIER, /codegraph/i);
});

async function bindWorkRequests(t: TestContext, resumed = false) {
	const cwd = join(root, "project");
	const faux = fauxProvider({ models: [{ id: "first" }, { id: "second" }] });
	const modelRuntime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null, modelsStorePath: join(root, "models.json"), allowModelNetwork: false, refreshOnCreate: false });
	modelRuntime.registerNativeProvider(faux.provider);
	await modelRuntime.setRuntimeApiKey(faux.provider.id, "fixture");
	const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: true, keepRecentTokens: 1 } });
	const resourceLoader = new DefaultResourceLoader({
		cwd, agentDir: root, settingsManager, noExtensions: true, noSkills: true, noContextFiles: true, noPromptTemplates: true, noThemes: true,
		extensionFactories: [createGentleAiExtension({ processEnv: fixtureEnvironment, nativeReviewCli: null, candidateViews: null, resolveTelemetryTriggerBinary: () => { throw new Error("offline fixture"); } })],
	});
	await resourceLoader.reload();
	const sessionManager = SessionManager.inMemory(cwd);
	if (resumed) sessionManager.appendCustomEntry("fixture.previous-session", {});
	const { session } = await createAgentSession({ cwd, agentDir: root, modelRuntime, model: faux.getModel(), resourceLoader, settingsManager, sessionManager, noTools: "all" });
	t.after(() => session.dispose());
	const errors: string[] = [];
	await session.bindExtensions({ mode: "rpc", onError: error => errors.push(error.error) });
	const received: Array<{ rules: boolean; reminders: number }> = [];
	const capture = (reply = fauxAssistantMessage("Done.")): FauxResponseFactory => context => {
		const system = getCurrentSystemPrompt(context.messages);
		received.push({ rules: system.includes(WRITER), reminders: occurrences(JSON.stringify(context.messages), REMINDER) });
		return reply;
	};
	const check = async (label: string, rules: boolean, reminders: number) => {
		faux.setResponses([capture()]);
		await session.prompt(label);
		assert.deepEqual(received.splice(0), [{ rules, reminders }], label);
	};
	return { session, faux, received, capture, check, errors };
}

test("enabling Controlled Engineering after a profile-less resume reminds on the first work request only", async (t) => {
	writeFileSync(join(configHome, "profiles.json"), JSON.stringify({ kind: "gentle-pi.agent_model_profiles", version: 1, profiles: {} }));
	const { check, errors } = await bindWorkRequests(t, true);
	writeProfiles({ orchestratorMode: "organic", controlledEngineering: true });
	await check("first request since enabling", true, 1);
	await check("unchanged enabled policy", true, 0);
	assert.deepEqual(errors, []);
});

test("Controlled Engineering already enabled at startup adds the section without a transition reminder", async (t) => {
	writeProfiles({ orchestratorMode: "organic", controlledEngineering: true });
	const { check, errors } = await bindWorkRequests(t);
	await check("enabled at startup", true, 0);
	assert.deepEqual(errors, []);
});

test("the first work request after a transition carries one reminder, including an overflow continuation", async (t) => {
	writeProfiles();
	const { session, faux, received, capture, check, errors } = await bindWorkRequests(t);
	await check("startup", false, 0);
	writeProfiles({ orchestratorMode: "organic", controlledEngineering: true });
	await check("off to on", true, 1);
	await session.setModel(faux.getModel());
	await check("same model, same enabled policy", true, 0);
	await session.setModel(faux.getModel("second")!);
	await check("different model", true, 1);
	const summary = capture(fauxAssistantMessage("## Summary\nContinue."));
	faux.setResponses([summary, summary]); // Pi may also summarize a split turn's prefix.
	await session.compact();
	assert.ok(received.length > 0);
	for (const request of received.splice(0)) assert.deepEqual(request, { rules: false, reminders: 0 }, "no reminder to the summarizer");
	await session.setModel(faux.getModel());
	await check("compaction plus model switch", true, 1);
	await check("ordinary turn", true, 0);
	faux.setResponses([capture(fauxAssistantMessage("", { stopReason: "error", errorMessage: "maximum context length exceeded" })), summary, summary, capture()]);
	await session.prompt("Recover and continue working.");
	assert.deepEqual(received.splice(0), [{ rules: true, reminders: 0 }, { rules: false, reminders: 0 }, { rules: false, reminders: 0 }, { rules: true, reminders: 1 }], "overflow retry retains the rules and gets the reminder");
	await check("after retry", true, 0);
	writeProfiles();
	await session.setModel(faux.getModel("second")!);
	await check("disabled destination", false, 0);
	assert.deepEqual(errors, []);
});

test("S1/S2: turning the option off removes either section and leaves the prompt of a profile that never had it", async () => {
	writeProfiles();
	const today = await build({ appendSystemPrompt: "" }, "ce-primary-toggle");
	assert.equal(occurrences(today, WRITER), 0);
	assert.equal(occurrences(today, VERIFIER), 0);
	writeProfiles({ orchestratorMode: "organic", controlledEngineering: true });
	const options = { appendSystemPrompt: "" };
	assert.equal(occurrences(await build(options, "ce-primary-toggle"), WRITER), 1);
	// Read live on the next build: no restart between the two.
	writeProfiles({ orchestratorMode: "organic", controlledEngineering: false });
	const off = await build(options, "ce-primary-toggle");
	assert.equal(occurrences(off, WRITER), 0);
	assert.equal(occurrences(off, VERIFIER), 0);
	assert.equal(off, today);
	// The same on reused options for a verify child: on, then off.
	const childEnv = { GENTLE_PI_AGENTS_CHILD: "1" };
	const base = await build({ appendSystemPrompt: "" }, "ce-child-toggle", childEnv);
	const reused = { appendSystemPrompt: "" };
	assert.equal(occurrences(await build(reused, "ce-child-toggle", { ...childEnv, [CHILD_FLAG]: "verify" }), VERIFIER), 1);
	assert.equal(await build(reused, "ce-child-toggle", childEnv), base);
});

test("S3: a full-delegation primary never gets a section, even with the option on", async () => {
	writeProfiles({ orchestratorMode: "full-delegation", controlledEngineering: true });
	const prompt = await build({ appendSystemPrompt: "" }, "ce-primary-full");
	assert.match(prompt, /COORDINATOR in full delegation mode/);
	assert.equal(occurrences(prompt, WRITER), 0);
	assert.equal(occurrences(prompt, VERIFIER), 0);
});

test("S3: the primary gate follows the effective mode, so the GENTLE_PI_ORCHESTRATOR_MODE override decides it", async () => {
	// The option comes from the profile; the mode is the session's effective one.
	writeProfiles({ orchestratorMode: "organic", controlledEngineering: true });
	const overriddenFull = await build({ appendSystemPrompt: "" }, "ce-primary-env-full", { GENTLE_PI_ORCHESTRATOR_MODE: "full-delegation" });
	assert.match(overriddenFull, /COORDINATOR in full delegation mode/);
	assert.equal(occurrences(overriddenFull, WRITER), 0);
	assert.equal(occurrences(overriddenFull, VERIFIER), 0);
	writeProfiles({ orchestratorMode: "full-delegation", controlledEngineering: true });
	const overriddenOrganic = await build({ appendSystemPrompt: "" }, "ce-primary-env-organic", { GENTLE_PI_ORCHESTRATOR_MODE: "organic" });
	assert.doesNotMatch(overriddenOrganic, /COORDINATOR in full delegation mode/);
	assert.equal(occurrences(overriddenOrganic, WRITER), 1);
	assert.equal(occurrences(overriddenOrganic, VERIFIER), 0);
});

test("S2/S3: a writer child gets the writer section; a verify child gets the verifier section without the writer-only parts", async () => {
	// The child's own profile is irrelevant: only the launcher's mark decides.
	writeProfiles();
	const child = { GENTLE_PI_AGENTS_CHILD: "1" };
	const writer = await build({ appendSystemPrompt: "" }, "ce-child-writer", { ...child, [CHILD_FLAG]: "writer" });
	assert.equal(occurrences(writer, WRITER), 1);
	assert.equal(occurrences(writer, VERIFIER), 0);
	const verify = await build({ appendSystemPrompt: "" }, "ce-child-verify", { ...child, [CHILD_FLAG]: "verify" });
	assert.equal(occurrences(verify, VERIFIER), 1);
	assert.equal(occurrences(verify, WRITER), 0);
	assert.doesNotMatch(verify, /Before writing:/);
	assert.doesNotMatch(verify, /Additions:/);
	assert.match(verify, /Verify in proportion:/);
});

test("S3: a child with any other mark value, the old 1 included, or no mark gets nothing", async () => {
	writeProfiles({ orchestratorMode: "organic", controlledEngineering: true });
	for (const value of [undefined, "1", "true", "both", ""]) {
		const prompt = await build({ appendSystemPrompt: "" }, "ce-child-other", { GENTLE_PI_AGENTS_CHILD: "1", ...(value === undefined ? {} : { [CHILD_FLAG]: value }) });
		assert.equal(occurrences(prompt, WRITER), 0, `value=${String(value)}`);
		assert.equal(occurrences(prompt, VERIFIER), 0, `value=${String(value)}`);
		assert.doesNotMatch(prompt, /## Controlled Engineering/, `value=${String(value)}`);
	}
});

// ---------------------------------------------------------------------------
// The English reminder must not flip the reply language: whenever it is injected, the
// reply-language anchor is the last message of the request.
// ---------------------------------------------------------------------------

const ANCHOR_TYPE = "gentle-pi.reply-language";
const REMINDER_TYPE = "gentle-pi.controlled-engineering-reminder";
const HUMAN_TEXT = "Che, revisá por qué el writer no arranca";

/** Real handlers; a model change on the second request triggers the reminder. */
async function reminderRequest(sessionId: string, processEnv: NodeJS.ProcessEnv, messages: unknown[], recorded: string | undefined = HUMAN_TEXT, changeModel = true): Promise<Array<{ role?: string; customType?: string; content?: unknown }>> {
	const handlers = new Map<string, Handler>();
	const contextHandlers: Handler[] = [];
	const pi = {
		on(name: string, handler: Handler) { if (name === "context_with_system") contextHandlers.push(handler); else handlers.set(name, handler); },
		events: { on() {}, emit() {} }, registerCommand() {}, registerTool() {}, getActiveTools: () => [], getFlag: () => undefined, sendMessage() {},
	} as unknown as ExtensionAPI;
	createGentleAiExtension({
		nativeReviewCli: null,
		processEnv: { ...fixtureEnvironment, GENTLE_PI_AGENTS_CHILD: "0", ...processEnv, GENTLE_AI_TELEMETRY: "0" },
		resolveTelemetryTriggerBinary: () => join(root, "never-executed"),
		telemetryTriggerSpawn: () => assert.fail("prompt fixtures must not spawn telemetry"),
	})(pi);
	const base = ctx(sessionId) as unknown as Record<string, unknown>;
	const withModel = (id: string) => ({ ...base, model: { provider: "p", id } }) as unknown as ExtensionContext;
	if (recorded !== undefined) await handlers.get("input")!({ type: "input", text: recorded, source: "interactive" }, withModel("a"));
	await handlers.get("before_agent_start")!({ systemPrompt: "base", systemPromptOptions: { appendSystemPrompt: "" } }, withModel("a"));
	const run = async (id: string, list: unknown[]) => {
		let current = list;
		for (const handler of contextHandlers) {
			const next = await handler({ type: "context_with_system", messages: current }, withModel(id)) as { messages: unknown[] } | undefined;
			if (next) current = next.messages;
		}
		return current;
	};
	await run("a", []);
	return await run(changeModel ? "b" : "a", messages) as never;
}
const humanMessage = { role: "user", content: [{ type: "text", text: HUMAN_TEXT }], timestamp: 1 };
const anchorMessage = { role: "custom", customType: ANCHOR_TYPE, content: `anchor «${HUMAN_TEXT}»`, display: false, timestamp: 2 };
const summarize = (messages: Array<{ role?: string; customType?: string }>) => messages.map(message => message.customType ?? message.role);

test("reminder with the human message at the tail: the request ends with [reminder, anchor] naming the human", async () => {
	writeProfiles({ orchestratorMode: "organic", controlledEngineering: true });
	const result = await reminderRequest("ce-anchor-tail", {}, [humanMessage]);
	assert.deepEqual(summarize(result), ["user", REMINDER_TYPE, ANCHOR_TYPE]);
	assert.ok(String(result.at(-1)!.content).includes(`«${HUMAN_TEXT}»`));
});

test("reminder with an anchor already at the tail: the reminder sits before it and there is one anchor", async () => {
	writeProfiles({ orchestratorMode: "organic", controlledEngineering: true });
	const result = await reminderRequest("ce-anchor-present", {}, [humanMessage, { role: "custom", customType: "gentle-agents.result", content: "done", display: true, timestamp: 1 }]);
	assert.deepEqual(summarize(result), ["user", "gentle-agents.result", REMINDER_TYPE, ANCHOR_TYPE]);
	assert.equal(summarize(result).filter(type => type === ANCHOR_TYPE).length, 1);
});

test("reminder in a delegated child: the reminder only, no anchor", async () => {
	const result = await reminderRequest("ce-anchor-child", { GENTLE_PI_AGENTS_CHILD: "1", GENTLE_PI_CONTROLLED_ENGINEERING: "writer" }, [humanMessage], undefined);
	assert.deepEqual(summarize(result), ["user", REMINDER_TYPE]);
});

test("no reminder: the request is unchanged", async () => {
	writeProfiles({ orchestratorMode: "organic", controlledEngineering: true });
	const result = await reminderRequest("ce-anchor-none", {}, [humanMessage], HUMAN_TEXT, false);
	assert.deepEqual(summarize(result), ["user"]);
});
