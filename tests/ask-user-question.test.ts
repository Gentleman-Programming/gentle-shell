import assert from "node:assert/strict";
import test from "node:test";
import { validateToolArguments, type Tool, type ToolCall } from "@earendil-works/pi-ai";
import { Container, stripTerminalSequences, Text, TuiAltScreen, visibleWidth, type Component, type Terminal } from "@earendil-works/pi-tui";
import { createChatViewport } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/chat-viewport.js";
import askUserQuestion, { askMultiSelect } from "../extensions/ask-user-question.ts";
import { beginOverlayInput, overlayInputActive, OVERLAY_WAIT_STALL_MS } from "../lib/overlay-input-gate.ts";
import { createGentleAiExtension } from "../extensions/gentle-ai.ts";

/** Plain theme fake: identity styling keeps rendered assertions readable. */
interface Theme {
	fg(color: string, text: string): string;
	bg?(color: string, text: string): string;
	bold?(text: string): string;
}

const theme: Theme = {
	fg: (_color: string, text: string) => text,
	bg: (_color: string, text: string) => text,
	bold: (text: string) => text,
};

interface Renderable {
	render(width: number): string[];
	handleInput?(data: string): void;
}

type CustomFactory = (
	tui: { requestRender(): void },
	theme: Theme,
	keybindings: unknown,
	done: (value: unknown) => void,
) => Renderable;

interface ToolResult {
	content: Array<{ type: string; text: string }>;
	details: Record<string, unknown>;
}

interface RegisteredTool {
	name: string;
	label: string;
	description?: string;
	renderShell?: string;
	promptGuidelines?: string[];
	parameters: {
		additionalProperties?: boolean;
		properties?: {
			questions?: {
				minItems?: number;
				maxItems?: number;
				items?: { additionalProperties?: boolean; properties?: Record<string, unknown> };
			};
		};
	};
	executionMode?: string;
	execute(...args: unknown[]): Promise<ToolResult>;
	renderCall(args: unknown, theme: Theme): Renderable;
	renderResult(result: unknown, options: unknown, theme: Theme): Renderable;
}

interface LifecycleEvent {
	channel: string;
	data: { active: boolean };
}

/** One fake extension slot: Pi keys tools per extension by name (`loader.js:240`). */
interface ExtensionSlot {
	path: string;
	tools: Map<string, RegisteredTool>;
}

const OURS_PATH = "gentle-pi/extensions/ask-user-question.ts";

function registerQuestionTool(slot?: ExtensionSlot, withHerdr = false): { tool: RegisteredTool; slot: ExtensionSlot; emitted: LifecycleEvent[] } {
	const target: ExtensionSlot = slot ?? { path: OURS_PATH, tools: new Map() };
	const emitted: LifecycleEvent[] = [];
	const handlers = new Map<string, (data: unknown) => void>();
	const pi = {
		on() {},
		registerCommand() {},
		registerTool(tool: RegisteredTool) {
			target.tools.set(tool.name, tool);
		},
		events: {
			emit(channel: string, data: { active: boolean }) {
				emitted.push({ channel, data });
				handlers.get(channel)?.(data);
			},
			on(channel: string, handler: (data: unknown) => void) {
				handlers.set(channel, handler);
				return () => handlers.delete(channel);
			},
		},
	};
	if (withHerdr) createGentleAiExtension({ nativeReviewCli: null })(pi as never);
	askUserQuestion(pi as never);
	const tool = target.tools.get("ask_user_question");
	if (!tool) throw new Error("ask_user_question must register");
	return { tool, slot: target, emitted };
}

function tuiContext(inputs: readonly string[], rendered?: { value: string }) {
	return {
		mode: "tui",
		ui: {
			custom: async (factory: CustomFactory) => {
				let result: unknown;
				const component = factory({ requestRender() {} }, theme, {}, (value) => {
					result = value;
				});
				if (rendered) rendered.value = component.render(100).join("\n");
				for (const input of inputs) component.handleInput?.(input);
				return result;
			},
		},
	};
}

function run(tool: RegisteredTool, params: unknown, ctx: unknown): Promise<ToolResult> {
	return tool.execute("call", params, new AbortController().signal, undefined, ctx);
}

const INTERACTIVE_HOST_ENV = "GENTLE_SHELL_INTERACTIVE_HOST";

/** Fake interactive-RPC-host ctx: scripted `select`/`input` answers, one per call. */
function rpcHostContext(selectAnswers: readonly (string | undefined)[], inputAnswers: readonly (string | undefined)[] = []) {
	const selectCalls: Array<{ title: string; options: string[] }> = [];
	const inputCalls: Array<{ title: string; placeholder?: string }> = [];
	let index = 0;
	let inputIndex = 0;
	return {
		ctx: {
			mode: "rpc",
			hasUI: true,
			ui: {
				select: async (title: string, options: string[]) => {
					selectCalls.push({ title, options });
					const answer = selectAnswers[index];
					index += 1;
					return answer;
				},
				input: async (title: string, placeholder?: string) => {
					inputCalls.push({ title, placeholder });
					const answer = inputAnswers[inputIndex];
					inputIndex += 1;
					return answer;
				},
			},
		},
		selectCalls,
		inputCalls,
	};
}

/** The questionnaire's always-available free-text row label (TUI and RPC dialogs). */
const TYPE_SOMETHING = "Type something.";

function withInteractiveHostEnv(t: { after(fn: () => void): void }): void {
	const previous = process.env[INTERACTIVE_HOST_ENV];
	process.env[INTERACTIVE_HOST_ENV] = "1";
	t.after(() => {
		if (previous === undefined) delete process.env[INTERACTIVE_HOST_ENV];
		else process.env[INTERACTIVE_HOST_ENV] = previous;
	});
}

const option = (label: string, description = `${label} description`, preview?: string) =>
	preview === undefined ? { label, description } : { label, description, preview };

const single = () => [
	{ question: "Proceed?", header: "Proceed", options: [option("Alpha"), option("Beta")] },
];

test("ask_user_question opts out of the painted shell and pins the schema limits", () => {
	const { tool } = registerQuestionTool();
	const questions = tool.parameters.properties?.questions;

	assert.equal(tool.renderShell, "self");
	assert.equal(tool.name, "ask_user_question");
	assert.equal(tool.label, "Ask User Question");
	assert.equal(tool.executionMode, "sequential");
	assert.equal(tool.parameters.additionalProperties, false);
	assert.equal(questions?.minItems, 1);
	assert.equal(questions?.maxItems, 4);
	assert.equal(questions?.items?.additionalProperties, false);
	assert.deepEqual(Object.keys(questions?.items?.properties ?? {}).sort(), ["context", "header", "multiSelect", "options", "question"]);
});

test("ask_user_question guides the model toward the supported contract", () => {
	const { tool } = registerQuestionTool();
	const guidelines = (tool.promptGuidelines ?? []).join(" ");

	assert.match(tool.description ?? "", /one to four structured questions/i);
	assert.match(guidelines, /at most 16 characters/);
	assert.match(guidelines, /at most 60 characters/);
	assert.match(guidelines, /preview/);
	assert.match(guidelines, /multiSelect/);
	assert.match(guidelines, /Type something\./);
	assert.match(guidelines, /Consent, maintenance authorizations and exact-token decisions use ask_user_choice, never this tool\./);
	assert.doesNotMatch(guidelines, /must not be delegated to the user/);
});

const CONTEXT = { happening: "The deploy is paused.", done: "Tests pass.", risk: "x".repeat(5000), recommendation: "Deploy now.", ifUnanswered: "It stays paused." };

test("ask_user_question accepts an optional context of optional strings per question, of any length", () => {
	const { tool } = registerQuestionTool();
	const validate = (context: unknown) => {
		const args = { questions: [{ ...single()[0], context }] };
		assert.deepEqual(validateToolArguments(tool as unknown as Tool, { type: "toolCall", id: "call", name: tool.name, arguments: args as ToolCall["arguments"] }), args);
	};
	for (const context of [CONTEXT, { risk: "Data loss." }, {}]) validate(context);
	assert.throws(() => validate({ other: "x" }), /context/);
	assert.match((tool.promptGuidelines ?? []).join(" "), /ask_user_question context.*happening.*done.*risk.*recommendation.*ifUnanswered.*omit.*never guess.*without it.*terminal does not show it/);
});

test("a context changes nothing in the ask_user_question terminal, dialogs, call row or result", async (t) => {
	withInteractiveHostEnv(t);
	const outcome = async (extra: Record<string, unknown>) => {
		const { tool } = registerQuestionTool();
		const params = { questions: [{ ...single()[0], ...extra }] };
		const rendered = { value: "" };
		const tui = await run(tool, params, tuiContext(["\r"], rendered));
		const host = rpcHostContext([TYPE_SOMETHING], ["typed"]);
		const rpc = await run(tool, params, host.ctx);
		return { tui, rendered: rendered.value, rpc, selects: host.selectCalls, inputs: host.inputCalls, call: tool.renderCall(params, theme).render(200) };
	};
	const plain = await outcome({});
	assert.match(plain.rendered, /Proceed\?/);
	assert.deepEqual(await outcome({ context: CONTEXT }), plain);
});

test("ask_user_question rejects invalid parameters before mounting any UI", async () => {
	const { tool, emitted } = registerQuestionTool();
	let customCalls = 0;
	const ctx = {
		mode: "tui",
		ui: {
			custom: async () => {
				customCalls++;
				return undefined;
			},
		},
	};

	const result = await run(tool, { questions: [] }, ctx);

	assert.equal(result.content[0]?.text, "Invalid questionnaire: At least one question is required.");
	assert.equal(result.details.errorKind, "no_questions");
	assert.deepEqual(result.details.error, { code: "no_questions", message: "At least one question is required." });
	assert.equal(customCalls, 0, "invalid input never reaches ctx.ui.custom");
	assert.deepEqual(emitted, [], "invalid input emits no lifecycle event");
});

test("ask_user_question stays unavailable outside the interactive TUI", async () => {
	const { tool, emitted } = registerQuestionTool();
	let customCalls = 0;
	const ctx = {
		mode: "print",
		ui: {
			custom: async () => {
				customCalls++;
				return undefined;
			},
		},
	};

	const result = await run(tool, { questions: single() }, ctx);

	assert.match(result.content[0]?.text ?? "", /unavailable outside the interactive TUI/);
	assert.equal(result.details.errorKind, "unavailable_outside_tui");
	assert.equal(customCalls, 0);
	assert.deepEqual(emitted, []);
});

test("ask_user_question stays unavailable on a plain rpc host without the interactive-host variable", async (t) => {
	const { tool, emitted } = registerQuestionTool();
	let selectCalls = 0;
	const ctx = {
		mode: "rpc",
		hasUI: true,
		ui: { select: async () => { selectCalls++; return undefined; } },
	};
	t.after(() => { delete process.env[INTERACTIVE_HOST_ENV]; });
	delete process.env[INTERACTIVE_HOST_ENV];

	const result = await run(tool, { questions: single() }, ctx);

	assert.match(result.content[0]?.text ?? "", /unavailable outside the interactive TUI/);
	assert.equal(result.details.errorKind, "unavailable_outside_tui");
	assert.equal(selectCalls, 0);
	assert.deepEqual(emitted, []);
});

test("ask_user_question resolves a single-select answer through RPC dialogs on an interactive host", async (t) => {
	withInteractiveHostEnv(t);
	const { tool, emitted } = registerQuestionTool();
	const { ctx, selectCalls } = rpcHostContext(["Alpha"]);

	const result = await run(tool, { questions: single() }, ctx);

	assert.equal(selectCalls.length, 1);
	assert.equal(selectCalls[0]?.title, "Proceed: Proceed?");
	assert.deepEqual(selectCalls[0]?.options, ["Alpha", "Beta", TYPE_SOMETHING]);
	assert.equal(result.content[0]?.text, "1. Proceed? — Alpha");
	assert.deepEqual(result.details.answers, [
		{ questionIndex: 0, question: "Proceed?", kind: "option", answer: "Alpha" },
	]);
	assert.deepEqual(emitted, [
		{ channel: "gentle-pi:ask-user-question:blocked", data: { active: true } },
		{ channel: "gentle-pi:ask-user-question:blocked", data: { active: false } },
	]);
});

test("ask_user_question echoes an option preview through RPC dialogs", async (t) => {
	withInteractiveHostEnv(t);
	const { tool } = registerQuestionTool();
	const questions = [
		{ question: "Proceed?", header: "Proceed", options: [option("Alpha", "First choice", "Preview A"), option("Beta")] },
	];
	const { ctx } = rpcHostContext(["Alpha"]);

	const result = await run(tool, { questions }, ctx);

	assert.equal(result.content[0]?.text, "1. Proceed? — Alpha\n   selected preview: Preview A");
	assert.deepEqual(result.details.answers, [
		{ questionIndex: 0, question: "Proceed?", kind: "option", answer: "Alpha", preview: "Preview A" },
	]);
});

test("ask_user_question loops select with a trailing Done entry for a multiSelect question on an interactive host", async (t) => {
	withInteractiveHostEnv(t);
	const { tool } = registerQuestionTool();
	const questions = [
		{ question: "Pick?", header: "Pick", options: [option("One"), option("Two")], multiSelect: true },
	];
	const { ctx, selectCalls } = rpcHostContext(["[ ] One", "Done"]);

	const result = await run(tool, { questions }, ctx);

	assert.deepEqual(selectCalls[0]?.options, ["[ ] One", "[ ] Two", "Done", TYPE_SOMETHING]);
	assert.deepEqual(selectCalls[1]?.options, ["[x] One", "[ ] Two", "Done", TYPE_SOMETHING]);
	assert.equal(result.content[0]?.text, "1. Pick? — selected: One");
	assert.deepEqual(result.details.answers, [
		{ questionIndex: 0, question: "Pick?", kind: "multi", answer: null, selected: ["One"] },
	]);
});

test("ask_user_question multiSelect finishes once every option is toggled without needing Done", async (t) => {
	withInteractiveHostEnv(t);
	const { tool } = registerQuestionTool();
	const questions = [
		{ question: "Pick?", header: "Pick", options: [option("One"), option("Two")], multiSelect: true },
	];
	const { ctx, selectCalls } = rpcHostContext(["[ ] One", "[ ] Two"]);

	const result = await run(tool, { questions }, ctx);

	assert.equal(selectCalls.length, 2, "bounded by the safety cap, but finished early once fully toggled");
	assert.deepEqual(result.details.answers, [
		{ questionIndex: 0, question: "Pick?", kind: "multi", answer: null, selected: ["One", "Two"] },
	]);
});

test("ask_user_question multiSelect toggle/untoggle/toggle sequence still selects correctly after Done", async (t) => {
	withInteractiveHostEnv(t);
	const { tool } = registerQuestionTool();
	const questions = [
		{ question: "Pick?", header: "Pick", options: [option("One"), option("Two")], multiSelect: true },
	];
	// Toggle One on, then off, then on again, then explicit Done: four rounds,
	// one more than the old options.length + 1 = 3 round bound, so an
	// un-toggle must never count against the loop's budget.
	const { ctx, selectCalls } = rpcHostContext(["[ ] One", "[x] One", "[ ] One", "Done"]);

	const result = await run(tool, { questions }, ctx);

	assert.equal(selectCalls.length, 4);
	assert.deepEqual(result.details.answers, [
		{ questionIndex: 0, question: "Pick?", kind: "multi", answer: null, selected: ["One"] },
	]);
});

test("ask_user_question multiSelect cancels once the safety cap is hit without Done", async (t) => {
	withInteractiveHostEnv(t);
	const { tool } = registerQuestionTool();
	const questions = [
		{ question: "Pick?", header: "Pick", options: [option("One"), option("Two")], multiSelect: true },
	];
	// Toggle only "One" back and forth forever: "Two" never toggles, so the
	// loop never auto-finishes, and Done is never picked. It must hit the
	// hard safety cap and refuse to commit whatever was toggled at that point.
	const selectAnswers = Array.from({ length: 32 }, (_, round) => (round % 2 === 0 ? "[ ] One" : "[x] One"));
	const { ctx, selectCalls } = rpcHostContext(selectAnswers);

	const result = await run(tool, { questions }, ctx);

	assert.equal(selectCalls.length, 32, "every round of the safety cap must be spent before giving up");
	assert.equal(result.content[0]?.text, "User cancelled the questionnaire");
	assert.deepEqual(result.details, { cancelled: true });
});

test("askMultiSelect scales its round cap so a 40-option question can toggle every option and still reach Done", async () => {
	// The shipped `ask_user_question` tool schema caps authored options at 4
	// (`lib/questionnaire/schema.ts`'s `MAX_OPTIONS`), so this exercises
	// `askMultiSelect` directly rather than through the schema-validated tool,
	// the same way a future caller with more options would.
	const labels = Array.from({ length: 40 }, (_, index) => `Option ${index + 1}`);
	const question = { question: "Pick?", header: "Pick", options: labels.map((label) => option(label)), multiSelect: true };
	// Toggle the first 39 options on, one per round, then an explicit Done:
	// 40 rounds total, past the old flat 32-round cap but inside the new
	// `Math.max(32, options.length + 2)` = 42 bound.
	const toggleAnswers = labels.slice(0, 39).map((label) => `[ ] ${label}`);
	const { ctx, selectCalls } = rpcHostContext([...toggleAnswers, "Done"]);

	const answer = await askMultiSelect(ctx as never, question as never);

	assert.equal(selectCalls.length, 40, "every toggle plus the explicit Done fits inside the scaled cap");
	assert.deepEqual(answer, { questionIndex: -1, question: "Pick?", kind: "multi", answer: null, selected: labels.slice(0, 39) });
});

test("ask_user_question multiSelect cancels on an unrecognised host answer instead of committing a partial state", async (t) => {
	withInteractiveHostEnv(t);
	const { tool } = registerQuestionTool();
	const questions = [
		{ question: "Pick?", header: "Pick", options: [option("One"), option("Two")], multiSelect: true },
	];
	// "One" gets toggled on first, then the host answers with something that
	// matches none of the current round's options: the loop must cancel the
	// whole questionnaire, never commit the partial "One" toggle.
	const { ctx, selectCalls } = rpcHostContext(["[ ] One", "not a real option"]);

	const result = await run(tool, { questions }, ctx);

	assert.equal(selectCalls.length, 2);
	assert.equal(result.content[0]?.text, "User cancelled the questionnaire");
	assert.deepEqual(result.details, { cancelled: true });
});

test("ask_user_question offers its free-text row through RPC dialogs and returns a custom answer", async (t) => {
	withInteractiveHostEnv(t);
	const { tool } = registerQuestionTool();
	const { ctx, selectCalls, inputCalls } = rpcHostContext([TYPE_SOMETHING], ["  my own answer  "]);

	const result = await run(tool, { questions: single() }, ctx);

	assert.deepEqual(selectCalls[0]?.options, ["Alpha", "Beta", TYPE_SOMETHING]);
	assert.deepEqual(inputCalls, [{ title: "Proceed: Proceed?", placeholder: "Type your answer" }]);
	assert.equal(result.content[0]?.text, "1. Proceed? — (custom)   my own answer  ");
	assert.deepEqual(result.details.answers, [
		{ questionIndex: 0, question: "Proceed?", kind: "custom", answer: "  my own answer  " },
	]);
});

test("ask_user_question RPC multiSelect free text keeps the toggled options", async (t) => {
	withInteractiveHostEnv(t);
	const { tool } = registerQuestionTool();
	const questions = [
		{ question: "Pick?", header: "Pick", options: [option("One"), option("Two")], multiSelect: true },
	];
	const { ctx } = rpcHostContext(["[ ] One", TYPE_SOMETHING], ["free note"]);

	const result = await run(tool, { questions }, ctx);

	assert.equal(result.content[0]?.text, "1. Pick? — (custom) free note — selected: One");
	assert.deepEqual(result.details.answers, [
		{ questionIndex: 0, question: "Pick?", kind: "custom", answer: "free note", selected: ["One"] },
	]);
});

test("ask_user_question RPC free text cancels on a cancelled or empty input and never commits a partial answer", async (t) => {
	withInteractiveHostEnv(t);
	const { tool } = registerQuestionTool();
	for (const typed of [undefined, "   "]) {
		const { ctx } = rpcHostContext([TYPE_SOMETHING], [typed]);
		const result = await run(tool, { questions: single() }, ctx);
		assert.deepEqual(result.details, { cancelled: true }, `input=${JSON.stringify(typed)}`);
		assert.equal(result.content[0]?.text, "User cancelled the questionnaire");
	}
});

test("ask_user_question cancels through RPC dialogs like the TUI path when select returns undefined", async (t) => {
	withInteractiveHostEnv(t);
	const { tool, emitted } = registerQuestionTool();
	const { ctx } = rpcHostContext([undefined]);

	const result = await run(tool, { questions: single() }, ctx);

	assert.equal(result.content[0]?.text, "User cancelled the questionnaire");
	assert.deepEqual(result.details, { cancelled: true });
	assert.deepEqual(emitted, [
		{ channel: "gentle-pi:ask-user-question:blocked", data: { active: true } },
		{ channel: "gentle-pi:ask-user-question:blocked", data: { active: false } },
	]);
});

test("ask_user_question cancels a questionnaire through RPC dialogs on a later question", async (t) => {
	withInteractiveHostEnv(t);
	const { tool } = registerQuestionTool();
	const questions = [
		{ question: "First?", header: "First", options: [option("Alpha"), option("Beta")] },
		{ question: "Second?", header: "Second", options: [option("Gamma"), option("Delta")] },
	];
	const { ctx, selectCalls } = rpcHostContext(["Alpha", undefined]);

	const result = await run(tool, { questions }, ctx);

	assert.equal(selectCalls.length, 2, "the first question is answered before the cancel is observed");
	assert.deepEqual(result.details, { cancelled: true });
});

test("ask_user_question commits a single-select answer end-to-end", async () => {
	const { tool, emitted } = registerQuestionTool();
	const rendered = { value: "" };

	const result = await run(tool, { questions: single() }, tuiContext(["\r"], rendered));

	assert.match(rendered.value, /\[1\/1\]/);
	assert.match(rendered.value, /▸ Proceed/);
	assert.match(rendered.value, /Alpha/);
	assert.equal(result.content[0]?.text, "1. Proceed? — Alpha");
	assert.deepEqual(result.details.answers, [
		{ questionIndex: 0, question: "Proceed?", kind: "option", answer: "Alpha" },
	]);
	assert.deepEqual(emitted, [
		{ channel: "gentle-pi:ask-user-question:blocked", data: { active: true } },
		{ channel: "gentle-pi:ask-user-question:blocked", data: { active: false } },
	]);
});

test("ask_user_question mounts through ctx.ui.custom without an overlay option", async () => {
	const { tool } = registerQuestionTool();
	let customOptions: Record<string, unknown> | undefined;
	const ctx = {
		mode: "tui",
		ui: {
			custom: async (...args: unknown[]) => {
				customOptions = args[1] as Record<string, unknown> | undefined;
				const factory = args[0] as CustomFactory;
				let result: unknown;
				const component = factory({ requestRender() {} }, theme, {}, (value) => {
					result = value;
				});
				component.handleInput?.("\r");
				return result;
			},
		},
	};

	await run(tool, { questions: single() }, ctx);

	assert.deepEqual(Object.keys(customOptions ?? {}), ["blocked"], "a dock swap passes no overlay option, only the blocked report");
});

test("ask_user_question mounts in the same tick when no overlay owns input", async () => {
	const { tool } = registerQuestionTool();
	let mounted = false;
	const ctx = {
		mode: "tui",
		ui: {
			custom: (factory: CustomFactory) => {
				mounted = true;
				let result: unknown;
				const component = factory({ requestRender() {} }, theme, {}, (value) => {
					result = value;
				});
				component.handleInput?.("\r");
				return result;
			},
		},
	};
	const pending = run(tool, { questions: single() }, ctx);
	assert.equal(mounted, true, "the idle path keeps the previous same-tick mount");
	await pending;
});

test("ask_user_question defers its dock while a capturing overlay owns input", async () => {
	const { tool, emitted } = registerQuestionTool();
	const release = beginOverlayInput();
	try {
		let mounted = false;
		const ctx = {
			mode: "tui",
			ui: {
				custom: async (...args: unknown[]) => {
					mounted = true;
					const factory = args[0] as CustomFactory;
					let result: unknown;
					const component = factory({ requestRender() {} }, theme, {}, (value) => {
						result = value;
					});
					component.handleInput?.("\r");
					return result;
				},
			},
		};
		const pending = run(tool, { questions: single() }, ctx);
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.equal(mounted, false, "the dock must not mount invisibly beneath an open overlay");
		assert.equal(overlayInputActive(), true);
		assert.deepEqual(emitted, [
			{ channel: "gentle-pi:ask-user-question:blocked", data: { active: true } },
		], "the pending question is reported while it waits for the overlay");
		release();
		const result = await pending;
		assert.equal(mounted, true, "the dock mounts once the overlay closes");
		assert.deepEqual(result.details.answers, [
			{ questionIndex: 0, question: "Proceed?", kind: "option", answer: "Alpha" },
		]);
		assert.deepEqual(emitted.at(-1), { channel: "gentle-pi:ask-user-question:blocked", data: { active: false } });
		assert.equal(overlayInputActive(), false);
	} finally {
		release();
	}
});

test("ask_user_question aborts while deferred without ever mounting", async () => {
	const { tool, emitted } = registerQuestionTool();
	const release = beginOverlayInput();
	try {
		let mounted = false;
		const controller = new AbortController();
		const ctx = {
			mode: "tui",
			ui: { custom: async () => { mounted = true; return undefined; } },
		};
		const pending = tool.execute("call", { questions: single() }, controller.signal, undefined, ctx);
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.equal(mounted, false);
		controller.abort();
		await assert.rejects(pending);
		assert.equal(mounted, false, "an aborted question must not dock after the overlay closes");
		assert.deepEqual(emitted.at(-1), { channel: "gentle-pi:ask-user-question:blocked", data: { active: false } });
	} finally {
		release();
	}
});

test("ask_user_question never mounts when an abort lands between the waiter resolving and the dock mount", async () => {
	const { tool } = registerQuestionTool();
	const release = beginOverlayInput();
	try {
		let mounted = false;
		const controller = new AbortController();
		const ctx = {
			mode: "tui",
			ui: { custom: async () => { mounted = true; return undefined; } },
		};
		const pending = tool.execute("call", { questions: single() }, controller.signal, undefined, ctx);
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.equal(mounted, false);
		release();
		controller.abort();
		await assert.rejects(pending);
		assert.equal(mounted, false, "the abort outran the resumed waiter and must still stop the dock");
	} finally {
		release();
	}
});

test("ask_user_question stays deferred when another overlay takes ownership while the waiter resumes", async () => {
	const { tool } = registerQuestionTool();
	const releaseFirst = beginOverlayInput();
	let releaseSecond: (() => void) | undefined;
	try {
		let mounted = false;
		const ctx = {
			mode: "tui",
			ui: {
				custom: async (...args: unknown[]) => {
					mounted = true;
					const factory = args[0] as CustomFactory;
					let result: unknown;
					const component = factory({ requestRender() {} }, theme, {}, (value) => { result = value; });
					component.handleInput?.("\r");
					return result;
				},
			},
		};
		const pending = tool.execute("call", { questions: single() }, new AbortController().signal, undefined, ctx);
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.equal(mounted, false);
		releaseFirst();
		releaseSecond = beginOverlayInput();
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.equal(mounted, false, "a second overlay took input before the resumed waiter mounted, so it must wait again");
		releaseSecond();
		await pending;
		assert.equal(mounted, true, "the dock mounts once the replacement overlay closes");
	} finally {
		releaseFirst();
		releaseSecond?.();
	}
});

for (const multiSelect of [false, true]) {
	test(`ask_user_question dock clears hover on its border and preserves native ${multiSelect ? "multi" : "single"}-select`, async () => {
		let input: ((data: string) => void) | undefined;
		const terminal: Terminal = {
			start(onInput) { input = onInput; }, stop() {}, async drainInput() {}, write() {},
			get columns() { return 100; }, get rows() { return 30; }, get kittyProtocolActive() { return false; },
			moveBy() {}, hideCursor() {}, showCursor() {}, clearLine() {}, clearFromCursor() {}, clearScreen() {},
			setTitle() {}, setProgress() {}, setProgramStatus() {},
		};
		const tui = new TuiAltScreen(terminal, false, undefined, { mouse: true });
		const editor = new Container();
		const viewport = createChatViewport({
			document: new Text("Visible transcript", 0, 0),
			pendingMessages: new Container(), status: new Container(), editor,
			footer: new Text("Footer", 0, 0), scrollbar: "hidden",
		});
		tui.setLayoutRoot(viewport.root);
		const hoverTheme: Theme = {
			fg: (role, text) => role === "warning" ? `\x1b[33m${text}\x1b[39m` : text,
			bold: (text) => text,
		};
		const label = "Beta: envelope/Ω";
		const questions = [{
			question: "Pick?", header: "Pick", options: [option("Alpha"), option(label)],
			...(multiSelect ? { multiSelect: true } : {}),
		}];
		const { tool, emitted } = registerQuestionTool();
		const completions: unknown[] = [];
		const pending = run(tool, { questions }, {
			mode: "tui",
			ui: { custom: (factory: CustomFactory) => new Promise((resolve) => {
				const component = factory(tui, hoverTheme, {}, (value) => {
					completions.push(value);
					resolve(value);
				}) as unknown as Component;
				editor.addChild(component);
				tui.setFocus(component);
			}) },
		});
		tui.start();
		tui.renderNow(true);
		try {
			assert.ok(input, "the fullscreen terminal receives native SGR input");
			let screen = tui.getScreenLines();
			const targetRow = screen.findIndex((line) => stripTerminalSequences(line).includes(label));
			const tabsRow = screen.findIndex((line) => stripTerminalSequences(line).includes("[1/1]"));
			const borderRow = tabsRow - 1;
			assert.ok(targetRow >= 0 && borderRow >= 0, "both the option and its preceding dock border are rendered");
			assert.match(stripTerminalSequences(screen[borderRow]!).trim(), /^─+$/);
			const targetLine = stripTerminalSequences(screen[targetRow]!);
			const targetX = visibleWidth(targetLine.slice(0, targetLine.indexOf(label))) + 1;
			const expectedInitial = multiSelect ? /❯ \[ \] Alpha/ : /❯ Alpha/;
			assert.match(screen.map(stripTerminalSequences).join("\n"), expectedInitial);

			input(`\x1b[<35;${targetX};${targetRow + 1}M`);
			tui.renderNow();
			screen = tui.getScreenLines();
			assert.ok(screen[targetRow]!.includes(`\x1b[33m${label}\x1b[39m`), "the option uses the warning role");
			assert.match(screen.map(stripTerminalSequences).join("\n"), expectedInitial, "hover leaves keyboard selection unchanged");
			if (multiSelect) assert.match(stripTerminalSequences(screen[targetRow]!), /\[ \] Beta/);
			assert.deepEqual(completions, [], "hover does not answer or toggle");

			input(`\x1b[<35;1;${borderRow + 1}M`);
			tui.renderNow();
			screen = tui.getScreenLines();
			assert.ok(!screen[targetRow]!.includes("\x1b[33m"), "moving onto the non-view dock border clears hover");
			assert.match(screen.map(stripTerminalSequences).join("\n"), expectedInitial);
			if (multiSelect) assert.match(stripTerminalSequences(screen[targetRow]!), /\[ \] Beta/);
			assert.deepEqual(completions, []);

			input(`\x1b[<0;${targetX};${targetRow + 1}M`);
			assert.deepEqual(completions, [], "press alone does not answer");
			input(`\x1b[<0;${targetX};${targetRow + 1}m`);
			if (multiSelect) {
				assert.deepEqual(completions, [], "a multi-select click toggles without answering");
				tui.renderNow();
				screen = tui.getScreenLines();
				assert.match(stripTerminalSequences(screen[targetRow]!), /\[x\] Beta/);
				input("\r");
			}
			const result = await pending;
			const answer = multiSelect
				? { questionIndex: 0, question: "Pick?", kind: "multi", answer: null, selected: [label] }
				: { questionIndex: 0, question: "Pick?", kind: "option", answer: label };
			assert.equal(completions.length, 1);
			assert.deepEqual(result.details.answers, [answer]);
			assert.equal(result.content[0]?.text, multiSelect ? `1. Pick? — selected: ${label}` : `1. Pick? — ${label}`);
			assert.deepEqual(emitted, [
				{ channel: "gentle-pi:ask-user-question:blocked", data: { active: true } },
				{ channel: "gentle-pi:ask-user-question:blocked", data: { active: false } },
			]);
		} finally { tui.stop(); }
	});
}

test("ask_user_question mounts exactly one active question and switches with Tab", async () => {
	const { tool } = registerQuestionTool();
	const questions = [
		{ question: "First?", header: "First", options: [option("Alpha"), option("Beta")] },
		{ question: "Second?", header: "Second", options: [option("Gamma"), option("Delta")] },
	];
	let component: Renderable | undefined;
	const pending = run(tool, { questions }, {
		mode: "tui",
		ui: {
			custom: (factory: CustomFactory) => new Promise((resolve) => {
				component = factory({ requestRender() {} }, theme, {}, resolve);
			}),
		},
	});

	assert.ok(component, "the tool mounts the questionnaire component");
	const first = component!.render(100).join("\n");
	assert.match(first, /\[1\/2\]/);
	assert.match(first, /▸ First/);
	assert.match(first, /❯ Alpha/);
	assert.doesNotMatch(first, /Gamma/);
	assert.doesNotMatch(first, /Second\?/);

	component!.handleInput?.("\t");
	const second = component!.render(100).join("\n");
	assert.match(second, /\[2\/2\]/);
	assert.match(second, /▸ Second/);
	assert.match(second, /❯ Gamma/);
	assert.doesNotMatch(second, /First\?/);

	component!.handleInput?.("\x1b"); // cancel to settle the tool
	await pending;
});

test("ask_user_question echoes an option preview beside the answer", async () => {
	const { tool } = registerQuestionTool();
	const questions = [
		{ question: "Proceed?", header: "Proceed", options: [option("Alpha", "First choice", "Preview A"), option("Beta")] },
	];

	const result = await run(tool, { questions }, tuiContext(["\r"]));

	assert.equal(result.content[0]?.text, "1. Proceed? — Alpha\n   selected preview: Preview A");
	assert.deepEqual(result.details.answers, [
		{ questionIndex: 0, question: "Proceed?", kind: "option", answer: "Alpha", preview: "Preview A" },
	]);
});

test("ask_user_question commits a multiSelect answer with every toggled option", async () => {
	const { tool } = registerQuestionTool();
	const questions = [
		{ question: "Pick?", header: "Pick", options: [option("One"), option("Two")], multiSelect: true },
	];

	const result = await run(tool, { questions }, tuiContext([" ", "\r"]));

	assert.equal(result.content[0]?.text, "1. Pick? — selected: One");
	assert.deepEqual(result.details.answers, [
		{ questionIndex: 0, question: "Pick?", kind: "multi", answer: null, selected: ["One"] },
	]);
});

test("ask_user_question commits a free-text custom answer", async () => {
	const { tool } = registerQuestionTool();

	const result = await run(
		tool,
		{ questions: single() },
		tuiContext(["\x1b[B", "\x1b[B", "\r", "custom text", "\r"]),
	);

	assert.equal(result.content[0]?.text, "1. Proceed? — (custom) custom text");
	assert.deepEqual(result.details.answers, [
		{ questionIndex: 0, question: "Proceed?", kind: "custom", answer: "custom text" },
	]);
});

test("ask_user_question keeps toggled options in a multiSelect custom answer", async () => {
	const { tool } = registerQuestionTool();
	const questions = [
		{ question: "Pick?", header: "Pick", options: [option("One"), option("Two")], multiSelect: true },
	];

	// Toggle One, move to the custom row, open the editor, type, and submit.
	const result = await run(
		tool,
		{ questions },
		tuiContext([" ", "\x1b[B", "\x1b[B", "\r", "free note", "\r"]),
	);

	assert.equal(result.content[0]?.text, "1. Pick? — (custom) free note — selected: One");
	assert.deepEqual(result.details.answers, [
		{ questionIndex: 0, question: "Pick?", kind: "custom", answer: "free note", selected: ["One"] },
	]);

	const rendered = tool.renderResult(result, { expanded: false }, theme).render(200).join("\n");
	assert.equal(rendered.trimEnd(), "✓ Pick? — (custom) free note — selected: One");
});

test("ask_user_question reports cancellation without answers", async () => {
	const { tool, emitted } = registerQuestionTool();

	const result = await run(tool, { questions: single() }, tuiContext(["\x1b"]));

	assert.equal(result.content[0]?.text, "User cancelled the questionnaire");
	assert.deepEqual(result.details, { cancelled: true });
	assert.deepEqual(emitted, [
		{ channel: "gentle-pi:ask-user-question:blocked", data: { active: true } },
		{ channel: "gentle-pi:ask-user-question:blocked", data: { active: false } },
	]);
});

test("ask_user_question settles its lifecycle after a custom UI error", async () => {
	const { tool, emitted } = registerQuestionTool();
	const failure = new Error("custom UI failed");

	await assert.rejects(
		() => run(tool, { questions: single() }, { mode: "tui", ui: { custom: async () => { throw failure; } } }),
		(error: unknown) => error === failure,
	);

	assert.deepEqual(emitted, [
		{ channel: "gentle-pi:ask-user-question:blocked", data: { active: true } },
		{ channel: "gentle-pi:ask-user-question:blocked", data: { active: false } },
	]);
});

test("native questionnaires release the Herdr projection on answer, cancellation, and UI error", async () => {
	const failure = new Error("custom UI failed");
	for (const outcome of ["answer", "cancel", "error"] as const) {
		const { tool, emitted } = registerQuestionTool(undefined, true);
		let component!: Renderable;
		let fail!: (reason: Error) => void;
		const request = run(tool, { questions: single() }, {
			mode: "tui",
			ui: { custom: async (factory: CustomFactory) => new Promise((resolve, reject) => {
				fail = reject;
				component = factory({ requestRender() {} }, theme, {}, resolve);
			}) },
		});
		const projection = () => emitted.filter(({ channel }) => channel === "herdr:blocked");
		assert.deepEqual(projection(), [
			{ channel: "herdr:blocked", data: { active: true, label: "Questionnaire awaiting input" } },
		]);
		if (outcome === "error") {
			fail(failure);
			await assert.rejects(request, (error: unknown) => error === failure);
		} else {
			component.handleInput?.(outcome === "cancel" ? "\x1b" : "\r");
			const result = await request;
			if (outcome === "cancel") assert.deepEqual(result.details, { cancelled: true });
			else assert.equal(result.content[0]!.text, "1. Proceed? — Alpha");
		}
		assert.deepEqual(projection(), [
			{ channel: "herdr:blocked", data: { active: true, label: "Questionnaire awaiting input" } },
			{ channel: "herdr:blocked", data: { active: false } },
		]);
	}
});

test("ask_user_question owns an exclusive tool name across extensions", () => {
	// Live-verified against the installed Pi runtime: tool names are exclusive
	// across extensions. Loading two extensions that register
	// `ask_user_question` aborts the whole load with a hard error
	// (`Tool "ask_user_question" conflicts with <other extension>`; the runtime
	// exits non-zero) -- there is no precedence, override, or silent shadowing.
	// This fake registry is a per-extension Map and cannot reproduce Pi's
	// cross-extension load error, so it pins the part it can: our single
	// registration owns the name within its own extension, and the runtime, not
	// resource order, enforces exclusivity outside it. The competing
	// `@juicesharp/rpiv-ask-user-question` package must be removed from the
	// user's settings before this extension can load.
	const ours: ExtensionSlot = { path: OURS_PATH, tools: new Map() };
	const registration = registerQuestionTool(ours);

	assert.equal(ours.tools.get("ask_user_question"), registration.tool, "the first-party extension owns its name");
	assert.equal(registration.tool.name, "ask_user_question");
	assert.equal(registration.tool.label, "Ask User Question");
});

test("re-registering inside one extension overwrites its own tool entry", () => {
	const slot: ExtensionSlot = { path: OURS_PATH, tools: new Map() };
	registerQuestionTool(slot);
	const first = slot.tools.get("ask_user_question");
	registerQuestionTool(slot);
	const second = slot.tools.get("ask_user_question");

	assert.equal(slot.tools.size, 1, "the extension map is keyed by tool name");
	assert.notEqual(first, second, "a later registration replaces the same-name entry");
});

test("ask_user_question renderCall summarizes the questions and option labels", () => {
	const { tool } = registerQuestionTool();
	const rendered = tool.renderCall({ questions: single() }, theme).render(100).join("\n");

	assert.match(rendered, /ask_user_question/);
	assert.match(rendered, /1\. Proceed \(Alpha, Beta\)/);
});

test("ask_user_question renderCall truncates an oversized summary", () => {
	const { tool } = registerQuestionTool();
	const labels = [option("a".repeat(60)), option("b".repeat(60)), option("c".repeat(60))];
	const rendered = tool.renderCall(
		{ questions: [{ question: "Long?", header: "Long", options: labels }] },
		theme,
	).render(200).join("\n");

	assert.match(rendered, /…\s*$/);
});

test("ask_user_question renderResult renders answered and cancelled rows", () => {
	const { tool } = registerQuestionTool();
	const answered = tool.renderResult(
		{
			content: [],
			details: {
				answers: [
					{ questionIndex: 0, question: "Proceed?", kind: "option", answer: "Beta" },
					{ questionIndex: 1, question: "Pick?", kind: "multi", answer: null, selected: ["One", "Two"] },
					{ questionIndex: 2, question: "Explain?", kind: "custom", answer: "because" },
				],
			},
		},
		{ expanded: false },
		theme,
	).render(200).join("\n");
	assert.match(answered, /✓ Proceed\? — Beta/);
	assert.match(answered, /✓ Pick\? — One, Two/);
	assert.match(answered, /✓ Explain\? — \(custom\) because/);

	const cancelled = tool.renderResult(
		{ content: [], details: { cancelled: true } },
		{ expanded: false },
		theme,
	).render(200).join("\n");
	assert.match(cancelled, /Cancelled/);
});

test("ask_user_question reports Pi blocked (kind=question) while the questionnaire is on screen", async () => {
	const { tool } = registerQuestionTool();
	let customOptions: { blocked?: { kind?: string; message?: string } } | undefined;
	const ctx = {
		mode: "tui",
		ui: {
			custom: async (_factory: CustomFactory, options?: typeof customOptions) => {
				customOptions = options;
				return undefined;
			},
		},
	};

	await run(tool, { questions: single() }, ctx);

	assert.equal(customOptions?.blocked?.kind, "question");
	assert.match(customOptions?.blocked?.message ?? "", /\S/);
});

test("ask_user_question reports a stalled deferral once the wait outlives the stall threshold", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const { tool, emitted } = registerQuestionTool();
	const release = beginOverlayInput();
	try {
		const ctx = {
			mode: "tui",
			ui: { custom: async () => undefined },
		};
		const pending = run(tool, { questions: single() }, ctx);
		await new Promise<void>((resolve) => setImmediate(resolve));
		const stalled = () => emitted.filter((event) => event.channel === "gentle-pi:ask-user-question:deferred-stalled");
		assert.equal(stalled().length, 0, "no stall report before the threshold");
		t.mock.timers.tick(OVERLAY_WAIT_STALL_MS);
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.equal(stalled().length, 1, "a deferral that outlives the threshold is reported once");
		assert.equal((stalled()[0]?.data as { overlays?: number }).overlays, 1);
		release();
		await pending;
	} finally {
		release();
		t.mock.timers.reset();
	}
});
