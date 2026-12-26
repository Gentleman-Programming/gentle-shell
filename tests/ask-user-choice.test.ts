import assert from "node:assert/strict";
import test from "node:test";
import { validateToolArguments, type Tool, type ToolCall } from "@earendil-works/pi-ai";
import { getKeybindings, KeybindingsManager, setKeybindings, stripTerminalSequences, TUI_KEYBINDINGS } from "@earendil-works/pi-tui";
import askUserChoice from "../extensions/ask-user-choice.ts";
import { beginOverlayInput, overlayInputActive, OVERLAY_WAIT_STALL_MS } from "../lib/overlay-input-gate.ts";

interface ChoiceResult {
	content: Array<{ type: string; text: string }>;
	details: Record<string, unknown>;
}

interface ChoiceOptionSchema {
	additionalProperties?: boolean;
	properties?: Record<string, unknown>;
}

interface ChoiceParameters {
	additionalProperties?: boolean;
	properties?: {
		question?: unknown;
		allowCustomResponse?: unknown;
		options?: {
			minItems?: number;
			maxItems?: number;
			items?: ChoiceOptionSchema;
		};
	};
}

interface ChoiceTool {
	renderShell?: string;
	name: string;
	description?: string;
	promptSnippet?: string;
	promptGuidelines?: string[];
	parameters: ChoiceParameters;
	prepareArguments?: (args: unknown) => Record<string, unknown>;
	execute: (...args: unknown[]) => Promise<ChoiceResult>;
	renderResult?: (result: unknown, options: unknown, theme: ChoiceTheme) => { render(width: number): string[] };
}

interface ChoiceLifecycleEvent {
	channel: string;
	data: { active: boolean };
}

interface NativeChoiceComponent {
	render(width: number): string[];
	handleInput(data: string): void;
	handleMouse?: (event: Record<string, unknown>) => NativeChoiceMouseResult | undefined;
}

interface NativeChoiceMouseResult {
	handled?: boolean;
	focus?: boolean;
	render?: boolean;
}

interface ChoiceTui {
	requestRender(): void;
}

interface ChoiceTheme {
	fg(color: string, text: string): string;
	bg(color: string, text: string): string;
	bold(text: string): string;
}

type ChoiceCustomFactory = (
	tui: ChoiceTui,
	theme: ChoiceTheme,
	keybindings: unknown,
	done: (value: unknown) => void,
) => NativeChoiceComponent;

type BeforeAgentStart = (event: unknown, ctx: { mode: string }) => void | Promise<void>;

function registerChoiceTool(
	initialTools: string[] = [],
	onLifecycleEvent?: (event: ChoiceLifecycleEvent) => void,
) {
	let activeTools = initialTools;
	let runtimeActionsAllowed = false;
	let getActiveToolsCalls = 0;
	let setActiveToolsCalls = 0;
	let tool: ChoiceTool | undefined;
	const hooks: BeforeAgentStart[] = [];
	const registeredToolNames: string[] = [];
	const emittedEvents: ChoiceLifecycleEvent[] = [];
	const pi = {
		getActiveTools: () => {
			getActiveToolsCalls++;
			if (!runtimeActionsAllowed) {
				throw new Error("runtime actions are unavailable while the extension is loading");
			}
			return activeTools;
		},
		setActiveTools: (names: string[]) => {
			setActiveToolsCalls++;
			if (!runtimeActionsAllowed) {
				throw new Error("runtime actions are unavailable while the extension is loading");
			}
			activeTools = names;
		},
		registerTool: (candidate: unknown) => {
			tool = candidate as ChoiceTool;
			registeredToolNames.push(tool.name);
		},
		on: (event: string, handler: BeforeAgentStart) => {
			if (event === "before_agent_start") hooks.push(handler);
		},
		events: {
			emit(channel: string, data: { active: boolean }) {
				const event = { channel, data };
				emittedEvents.push(event);
				onLifecycleEvent?.(event);
			},
		},
	};
	askUserChoice(pi as never);
	assert.ok(tool, "ask_user_choice must register");
	return {
		hooks,
		tool,
		registeredToolNames,
		activeTools: () => [...activeTools],
		emittedEvents: () => [...emittedEvents],
		runtimeActionCalls: () => ({ getActiveTools: getActiveToolsCalls, setActiveTools: setActiveToolsCalls }),
		allowRuntimeActions: () => {
			runtimeActionsAllowed = true;
		},
	};
}

const options = [
	{ label: "Authorize observed hash", description: "Accept the baseline hash observed in this runtime.", value: "authorize_observed_hash" },
	{ label: "Preserve requested hash", description: "Keep the hash from the original request.", value: "preserve_requested_hash" },
];

const INTERACTIVE_HOST_ENV = "GENTLE_SHELL_INTERACTIVE_HOST";

function withInteractiveHostEnv(t: { after(fn: () => void): void }): void {
	const previous = process.env[INTERACTIVE_HOST_ENV];
	process.env[INTERACTIVE_HOST_ENV] = "1";
	t.after(() => {
		if (previous === undefined) delete process.env[INTERACTIVE_HOST_ENV];
		else process.env[INTERACTIVE_HOST_ENV] = previous;
	});
}

/** Fake interactive-RPC-host ctx: scripted `select`/`input` answers, one per call. */
function rpcHostContext(selectAnswers: readonly (string | undefined)[], inputAnswers: readonly (string | undefined)[] = []) {
	const selectCalls: Array<{ title: string; options: string[] }> = [];
	const inputCalls: Array<{ title: string; placeholder?: string }> = [];
	let selectIndex = 0;
	let inputIndex = 0;
	return {
		ctx: {
			mode: "rpc",
			hasUI: true,
			ui: {
				select: async (title: string, opts: string[]) => {
					selectCalls.push({ title, options: opts });
					const answer = selectAnswers[selectIndex];
					selectIndex += 1;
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

function tuiContext(inputs: readonly string[], rendered: { value: string }) {
	return {
		mode: "tui",
		ui: {
			custom: async (factory: ChoiceCustomFactory) => {
				let result: unknown;
				const component = factory(
					{ requestRender() {} },
					{ fg: (_color, text) => text, bg: (_color, text) => text, bold: (text) => text },
					{},
					(value) => {
						result = value;
					},
				);
				rendered.value = component.render(100).join("\n");
				for (const input of inputs) component.handleInput(input);
				return result;
			},
		},
	};
}

function validateChoice(tool: ChoiceTool, args: Record<string, unknown>) {
	return validateToolArguments(tool as Tool, {
		type: "toolCall", id: "call", name: tool.name,
		arguments: (tool.prepareArguments?.(args) ?? args) as ToolCall["arguments"],
	});
}

test("closed and partially valued choices still require exact values", () => {
	const { tool } = registerChoiceTool();
	const pairs = options.map(({ label, description }) => ({ label, description }));
	const closed = { question: "Proceed?", options, allowCustomResponse: false };
	assert.deepEqual(validateChoice(tool, closed), closed);
	assert.throws(() => validateChoice(tool, { ...closed, options: pairs }), /value/);
	assert.throws(() => validateChoice(tool, { question: closed.question, options: [options[0], pairs[1]] }), /value/);
});

test("ask_user_choice transcript opts out of Pi's painted tool shell", () => {
	assert.equal(registerChoiceTool().tool.renderShell, "self");
});

test("ask_user_choice registers without runtime actions or overriding the open questionnaire", () => {
	const registration = registerChoiceTool(["read", "ask_user_question"]);

	assert.deepEqual(registration.registeredToolNames, ["ask_user_choice"]);
	assert.deepEqual(registration.runtimeActionCalls(), { getActiveTools: 0, setActiveTools: 0 });
	assert.deepEqual(registration.activeTools(), ["read", "ask_user_question"]);
});

const TYPE_YOUR_ANSWER = "Type your answer";

test("ask_user_choice offers a Type your answer entry by default and closes it only on allowCustomResponse false", () => {
	const { tool } = registerChoiceTool();
	const optionsSchema = tool.parameters.properties?.options;
	const optionSchema = optionsSchema?.items;

	assert.equal(tool.name, "ask_user_choice");
	assert.equal(tool.parameters.additionalProperties, false);
	assert.deepEqual(Object.keys(tool.parameters.properties ?? {}).sort(), ["allowCustomResponse", "context", "options", "question"]);
	assert.equal(tool.parameters.properties?.allowCustomResponse !== undefined, true);
	assert.match(tool.description ?? "", /"Type your answer" free-text entry is shown unless allowCustomResponse is false/);
	assert.doesNotMatch(tool.description ?? "", /only when allowCustomResponse is explicitly enabled/);
	assert.doesNotMatch(tool.promptSnippet ?? "", /closed|exact opaque/);
	assert.match(tool.promptSnippet ?? "", /Type your answer/);
	const guidelines = (tool.promptGuidelines ?? []).join(" ");
	assert.match(guidelines, /Pass allowCustomResponse: false to ask_user_choice for provider-owned consent prompts, maintenance authorizations, or any decision that requires an exact opaque token\./);
	assert.match(guidelines, /keep two to four concrete options/);
	assert.doesNotMatch(guidelines, /Enable allowCustomResponse only when/);
	assert.equal(optionsSchema?.minItems, 2);
	assert.equal(optionsSchema?.maxItems, 4);
	assert.equal(optionSchema?.additionalProperties, false);
	assert.deepEqual(Object.keys(optionSchema?.properties ?? {}).sort(), ["description", "label", "value"]);
});

const CONTEXT = { happening: "The deploy is paused.", done: "Tests pass.", risk: "x".repeat(5000), recommendation: "Deploy now.", ifUnanswered: "It stays paused." };

test("ask_user_choice accepts an optional context of optional strings, of any length", () => {
	const { tool } = registerChoiceTool();
	const choice = { question: "Proceed?", options };
	for (const context of [CONTEXT, { risk: "Data loss." }, {}]) {
		assert.deepEqual(validateChoice(tool, { ...choice, context }), { ...choice, context });
	}
	const valueless = { question: "Proceed?", options: options.map(({ label, description }) => ({ label, description })), context: CONTEXT };
	assert.deepEqual((validateChoice(tool, valueless) as { context?: unknown }).context, CONTEXT, "filling the option values keeps the context");
	assert.throws(() => validateChoice(tool, { ...choice, context: { other: "x" } }), /context/);
	assert.match((tool.promptGuidelines ?? []).join(" "), /ask_user_choice context.*happening.*done.*risk.*recommendation.*ifUnanswered.*omit.*never guess.*without it.*terminal does not show it/);
});

test("a context changes nothing in the ask_user_choice terminal, dialogs, call row or result", async (t) => {
	withInteractiveHostEnv(t);
	const outcome = async (extra: Record<string, unknown>) => {
		const { tool } = registerChoiceTool();
		const params = { question: "Proceed?", options, ...extra };
		const rendered = { value: "" };
		const signal = new AbortController().signal;
		const tui = await tool.execute("call", params, signal, undefined, tuiContext(["\r"], rendered));
		const host = rpcHostContext([TYPE_YOUR_ANSWER], ["typed"]);
		const rpc = await tool.execute("call", params, signal, undefined, host.ctx);
		const { renderCall } = tool as unknown as { renderCall(args: unknown, theme: ChoiceTheme): { render(width: number): string[] } };
		const call = renderCall(params, { fg: (_c, text) => text, bg: (_c, text) => text, bold: (text) => text }).render(200);
		return { tui, rendered: rendered.value, rpc, selects: host.selectCalls, inputs: host.inputCalls, call };
	};
	const plain = await outcome({});
	assert.match(plain.rendered, /Proceed\?/);
	assert.deepEqual(await outcome({ context: CONTEXT }), plain);
});

test("ask_user_choice hover preserves the keyboard-selected opaque value", async () => {
	const { tool } = registerChoiceTool();
	let completionCalls = 0;
	const result = await tool.execute("call", { question: "Proceed?", options }, new AbortController().signal, undefined, {
		mode: "tui",
		ui: { custom: async (factory: ChoiceCustomFactory) => {
			let completed: unknown;
			const component = factory({ requestRender() {} }, {
				fg: (color, text) => color === "warning" ? `\u001b[33m${text}\u001b[39m` : `\u001b[38;5;39m${text}\u001b[39m`,
				bg: (_color, text) => `\u001b[48;5;236m${text}\u001b[49m`, bold: (text) => text,
			}, {}, (value) => { completionCalls++; completed = value; });
			const lines = component.render(80);
			const first = lines.findIndex((line) => stripTerminalSequences(line).includes(options[0]!.label));
			const second = lines.findIndex((line) => stripTerminalSequences(line).includes(options[1]!.label));
			assert.ok(first >= 0 && second >= 0);
			const hover = {
				type: "move", button: "none", x: 0, y: second,
				screenX: 0, screenY: second, width: 80, height: lines.length,
				shift: false, alt: false, ctrl: false,
			};
			assert.equal(component.handleMouse?.(hover)?.render, true);
			assert.equal(completed, undefined, "hover never submits");
			const hovered = component.render(80);
			assert.ok(hovered[second]?.includes("\u001b[33m"), "the second option uses the shared warning foreground");
			assert.ok(!hovered[second]?.includes("\u001b[48;5;236m"), "hover does not use toolPendingBg");
			assert.ok(
				hovered[first]?.includes("\u001b[38;5;39m") && !hovered[first]?.includes("\u001b[33m"),
				"hover does not change keyboard selection",
			);
			component.handleInput("\r");
			component.handleInput("\r");
			return completed;
		} },
	});
	assert.deepEqual(result.details.selection, { value: options[0]!.value, label: options[0]!.label, index: 1 });
	assert.equal(completionCalls, 1);
});

test("ask_user_choice retains native rendered hit testing for mouse selection", async () => {
	const longOptions = [
		{
			label: "Authorize the observed baseline hash after independent verification",
			description: "Accept the observed baseline after a long description that verifies layout offsets.",
			value: "authorize_observed_hash",
		},
		{
			label: "Preserve the originally requested hash without changing the envelope",
			description: "Keep the original opaque answer token after the user confirms the requested value.",
			value: "preserve_requested_hash",
		},
	];
	const { tool } = registerChoiceTool();
	let completionCalls = 0;
	const result = await tool.execute(
		"call",
		{
			question: "A deliberately long question verifies that the rendered header does not shift native option hit bounds.",
			options: longOptions,
		},
		new AbortController().signal,
		undefined,
		{
			mode: "tui",
			ui: {
				custom: async (factory: ChoiceCustomFactory) => {
					let completed: unknown;
					const component = factory(
						{ requestRender() {} },
						{ fg: (_color, text) => text, bg: (_color, text) => text, bold: (text) => text },
						{},
						(value) => {
							completionCalls++;
							completed = value;
						},
					) as NativeChoiceComponent;
					const narrow = component.render(24);
					assert.ok(narrow.length > 0, "the real component renders before a narrow-to-wide resize");
					const wide = component.render(100);
					const secondRow = wide.findIndex((line) => line.includes(longOptions[1]!.label.slice(0, 24)));
					assert.ok(secondRow >= 0, "the test locates the actual rendered option row");
					const event = (type: string, button: string, y: number, wheelDelta?: number) => ({
						type,
						button,
						x: 1,
						y,
						screenX: 1,
						screenY: y,
						width: 100,
						height: wide.length,
						shift: false,
						alt: false,
						ctrl: false,
						wheelDelta,
					});
					assert.equal(typeof component.handleMouse, "function", "native mouse dispatch must survive the custom UI adapter");
					const wheel = component.handleMouse?.(event("wheel", "none", secondRow, 1));
					assert.equal(wheel?.handled, true);
					assert.equal(wheel?.render, true);
					assert.equal(completed, undefined, "wheel changes focus without answering");
					assert.equal(component.handleMouse?.(event("release", "left", secondRow)), undefined);
					assert.equal(component.handleMouse?.(event("click", "right", secondRow)), undefined);
					assert.equal(component.handleMouse?.(event("click", "left", wide.length)), undefined);
					assert.equal(component.handleMouse?.({ type: "click" }), undefined);
					const press = component.handleMouse?.(event("press", "left", secondRow));
					assert.equal(press?.handled, true);
					assert.equal(press?.focus, true);
					assert.equal(completed, undefined, "press focuses and selects but never answers");
					component.handleMouse?.(event("click", "left", secondRow));
					component.handleMouse?.(event("click", "left", secondRow));
					component.handleInput("\r");
					return completed;
				},
			},
		},
	);
	assert.deepEqual(result.details.selection, {
		value: "preserve_requested_hash",
		label: longOptions[1]!.label,
		index: 2,
	});
	assert.equal(completionCalls, 1, "late keyboard input cannot complete the choice twice");
});

test("ask_user_choice offers Type your answer by default and returns the typed customResponse from keyboard navigation", async () => {
	const { tool } = registerChoiceTool();
	const rendered: string[] = [];
	const response = "  exactly as typed  ";
	const result = await tool.execute("call", { question: "Explain?", options }, new AbortController().signal, undefined, {
		mode: "tui",
		ui: {
			custom: async (factory: ChoiceCustomFactory) => {
				let completed: unknown;
				const component = factory(
					{ requestRender() {} },
					{ fg: (_color, text) => text, bg: (_color, text) => text, bold: (text) => text },
					{},
					(value) => { completed = value; },
				);
				rendered.push(component.render(80).join("\n"));
				component.handleInput("\x1b[B");
				component.handleInput("\x1b[B");
				component.handleInput("\r");
				rendered.push(component.render(80).join("\n"));
				component.handleInput(response);
				component.handleInput("\r");
				return completed;
			},
		},
	});
	assert.match(rendered[0] ?? "", /Type your answer/);
	assert.match(rendered[1] ?? "", /Custom response/);
	assert.deepEqual(result.details, { question: "Explain?", options, customResponse: response });
	assert.equal(result.content[0]?.text, `User responded: ${response}`);
});

test("ask_user_choice uses native input decoding and supplied custom editor keybindings", async () => {
	const { tool } = registerChoiceTool();
	const configured = new KeybindingsManager(TUI_KEYBINDINGS, {
		"tui.select.down": "ctrl+n",
		"tui.select.confirm": "ctrl+o",
		"tui.select.cancel": "ctrl+x",
		"tui.input.submit": "ctrl+s",
		"tui.editor.deleteCharBackward": "ctrl+h",
	});
	const previous = getKeybindings();
	setKeybindings(configured);
	try {
		const result = await tool.execute("call", { question: "Explain?", options, allowCustomResponse: true }, new AbortController().signal, undefined, {
			mode: "tui",
			ui: { custom: async (factory: ChoiceCustomFactory) => {
				let completed: unknown;
				const component = factory(
					{ requestRender() {} },
					{ fg: (_color, text) => text, bg: (_color, text) => text, bold: (text) => text },
					configured, (value) => { completed = value; },
				);
				component.handleInput("\x0e");
				component.handleInput("\x0e");
				component.handleInput("\x0f");
				component.handleInput("\x1b[97u");
				component.handleInput("\x1b[98u");
				component.handleInput("\x08");
				component.handleInput("\x18");
				assert.match(component.render(80).join("\n"), /Type your answer/);
				component.handleInput("\x0f");
				component.handleInput("\x13");
				return completed;
			} },
		});
		assert.deepEqual(result.details, { question: "Explain?", options, customResponse: "a" });
	} finally {
		setKeybindings(previous);
	}
});

test("ask_user_choice activates an opt-in custom response from the Other row pointer target", async () => {
	const { tool } = registerChoiceTool();
	const result = await tool.execute("call", { question: "Explain?", options, allowCustomResponse: true }, new AbortController().signal, undefined, {
		mode: "tui",
		ui: {
			custom: async (factory: ChoiceCustomFactory) => {
				let completed: unknown;
				const component = factory(
					{ requestRender() {} },
					{ fg: (_color, text) => text, bg: (_color, text) => text, bold: (text) => text },
					{},
					(value) => { completed = value; },
				);
				const lines = component.render(80);
				const otherRow = lines.findIndex((line) => stripTerminalSequences(line).includes(TYPE_YOUR_ANSWER));
				assert.ok(otherRow >= 0);
				const event = (type: string) => ({
					type, button: "left", x: 0, y: otherRow, screenX: 0, screenY: otherRow,
					width: 80, height: lines.length, shift: false, alt: false, ctrl: false,
				});
				assert.equal(component.handleMouse?.(event("press"))?.focus, true);
				component.handleMouse?.(event("click"));
				component.handleInput("pointer response");
				component.handleInput("\r");
				return completed;
			},
		},
	});
	assert.deepEqual(result.details, { question: "Explain?", options, customResponse: "pointer response" });
});

test("ask_user_choice rejects empty custom responses and escapes back to list cancellation", async () => {
	const { tool } = registerChoiceTool();
	const result = await tool.execute("call", { question: "Explain?", options, allowCustomResponse: true }, new AbortController().signal, undefined, {
		mode: "tui",
		ui: {
			custom: async (factory: ChoiceCustomFactory) => {
				let completed: unknown;
				const choice = factory(
					{ requestRender() {} },
					{ fg: (_color, text) => text, bg: (_color, text) => text, bold: (text) => text },
					{},
					(value) => { completed = value; },
				);
				choice.handleInput("\x1b[B");
				choice.handleInput("\x1b[B");
				choice.handleInput("\r");
				assert.match(choice.render(80).join("\n"), /Custom response/);
				choice.handleInput("   ");
				choice.handleInput("\r");
				assert.equal(completed, undefined, "whitespace-only submission stays in the editor");
				assert.match(choice.render(80).join("\n"), /Custom response/);
				choice.handleInput("\x1b");
				assert.match(choice.render(80).join("\n"), /Type your answer/);
				choice.handleInput("\x1b");
				return completed;
			},
		},
	});
	assert.deepEqual(result.details, { question: "Explain?", options, cancelled: true });
});

test("ask_user_choice renders Type your answer unless allowCustomResponse is explicitly false", async () => {
	const { tool } = registerChoiceTool();
	for (const allowCustomResponse of [undefined, false, true]) {
		let rendered = "";
		await tool.execute("call", { question: "Proceed?", options, ...(allowCustomResponse === undefined ? {} : { allowCustomResponse }) }, new AbortController().signal, undefined, {
			mode: "tui",
			ui: { custom: async (factory: ChoiceCustomFactory) => {
				const component = factory(
					{ requestRender() {} },
					{ fg: (_color, text) => text, bg: (_color, text) => text, bold: (text) => text },
					{}, () => {},
				);
				rendered = component.render(80).join("\n");
				component.handleInput("\x1b");
				return undefined;
			} },
		});
		assert.equal(rendered.includes(TYPE_YOUR_ANSWER), allowCustomResponse !== false, `allowCustomResponse=${String(allowCustomResponse)}`);
		assert.equal(rendered.includes("Other…"), false, "the retired Other… label is gone");
	}
});

test("ask_user_choice handles a closed Kilo hash decision with an opaque envelope value", async () => {
	const { tool } = registerChoiceTool(["read"]);
	const rendered = { value: "" };
	const result = await tool.execute("call", { question: "Proceed?", options, allowCustomResponse: false }, new AbortController().signal, undefined, tuiContext(["\x1b[B", "\r"], rendered));
	assert.match(rendered.value, /Proceed\?|Authorize observed hash|Accept the baseline hash|Preserve requested hash|Keep the hash/);
	assert.doesNotMatch(rendered.value, /Type something|Type your answer|authorize_observed_hash|preserve_requested_hash/);
	assert.deepEqual(result.details.selection, { value: "preserve_requested_hash", label: "Preserve requested hash", index: 2 });
	assert.equal(result.content[0]?.text, "User selected: 2. Preserve requested hash (value: preserve_requested_hash)");
});

test("ask_user_choice cancels without a value and remains unavailable outside the TUI", async () => {
	const { tool } = registerChoiceTool();
	const rendered = { value: "" };
	const cancelled = await tool.execute("call", { question: "Proceed?", options }, new AbortController().signal, undefined, tuiContext(["\x1b"], rendered));
	assert.equal(cancelled.details.selection, undefined);
	assert.equal(cancelled.details.cancelled, true);
	await assert.rejects(
		() => tool.execute("call", { question: "Proceed?", options }, new AbortController().signal, undefined, { mode: "print" }),
		/unavailable outside the interactive TUI/,
	);
});

test("ask_user_choice stays unavailable on a plain rpc host without the interactive-host variable", async (t) => {
	const { tool } = registerChoiceTool();
	t.after(() => { delete process.env[INTERACTIVE_HOST_ENV]; });
	delete process.env[INTERACTIVE_HOST_ENV];

	await assert.rejects(
		() => tool.execute("call", { question: "Proceed?", options }, new AbortController().signal, undefined, { mode: "rpc", hasUI: true, ui: { select: async () => undefined } }),
		/unavailable outside the interactive TUI/,
	);
});

/** Expected `gentle-pi:ask-user-choice:blocked` sequence around one RPC-dialog turn. */
const RPC_BLOCKED_SEQUENCE = [
	{ channel: "gentle-pi:ask-user-choice:blocked", data: { active: true } },
	{ channel: "gentle-pi:ask-user-choice:blocked", data: { active: false } },
];

test("ordinary choices without values reach the RPC dialog on the first call", async (t) => {
  withInteractiveHostEnv(t);
  const { tool } = registerChoiceTool();
  const { ctx, selectCalls } = rpcHostContext([options[1]!.label]);
  const args = { question: "Proceed?", options: options.map(({ label, description }) => ({ label, description })) };
  const params = validateChoice(tool, args);
  const result = await tool.execute("call", params, new AbortController().signal, undefined, ctx);
  assert.equal(selectCalls.length, 1);
  assert.deepEqual(result.details.selection, { value: "choice-2", label: options[1]!.label, index: 2 });
});

test("ask_user_choice resolves a selection through RPC dialogs on an interactive host", async (t) => {
	withInteractiveHostEnv(t);
	const registration = registerChoiceTool();
	const { tool } = registration;
	const { ctx, selectCalls } = rpcHostContext([options[1]!.label]);

	const result = await tool.execute("call", { question: "Proceed?", options }, new AbortController().signal, undefined, ctx);

	assert.equal(selectCalls.length, 1);
	assert.equal(selectCalls[0]?.title, "Proceed?");
	assert.deepEqual(selectCalls[0]?.options, [options[0]!.label, options[1]!.label, TYPE_YOUR_ANSWER]);
	assert.deepEqual(result.details.selection, { value: options[1]!.value, label: options[1]!.label, index: 2 });
	assert.equal(result.content[0]?.text, `User selected: 2. ${options[1]!.label} (value: ${options[1]!.value})`);
	assert.deepEqual(registration.emittedEvents(), RPC_BLOCKED_SEQUENCE);
});

test("ask_user_choice resolves a default Type your answer response through ctx.ui.input on an interactive host", async (t) => {
	withInteractiveHostEnv(t);
	const registration = registerChoiceTool();
	const { tool } = registration;
	const { ctx, selectCalls, inputCalls } = rpcHostContext([TYPE_YOUR_ANSWER], ["a free-form reply"]);

	const result = await tool.execute("call", { question: "Explain?", options }, new AbortController().signal, undefined, ctx);

	assert.deepEqual(selectCalls[0]?.options, [options[0]!.label, options[1]!.label, TYPE_YOUR_ANSWER]);
	assert.equal(inputCalls.length, 1);
	assert.equal(inputCalls[0]?.title, "Explain?");
	assert.deepEqual(result.details, { question: "Explain?", options, customResponse: "a free-form reply" });
	assert.equal(result.content[0]?.text, "User responded: a free-form reply");
	assert.deepEqual(registration.emittedEvents(), RPC_BLOCKED_SEQUENCE);
});

test("ask_user_choice cancels through RPC dialogs like the TUI path when select returns undefined", async (t) => {
	withInteractiveHostEnv(t);
	const registration = registerChoiceTool();
	const { tool } = registration;
	const { ctx } = rpcHostContext([undefined]);

	const result = await tool.execute("call", { question: "Proceed?", options }, new AbortController().signal, undefined, ctx);

	assert.deepEqual(result.details, { question: "Proceed?", options, cancelled: true });
	assert.equal(result.content[0]?.text, "User cancelled the choice");
	assert.deepEqual(registration.emittedEvents(), RPC_BLOCKED_SEQUENCE, "the blocked lifecycle must still balance on a cancel");
});

test("ask_user_choice cancels through RPC dialogs when the Type your answer input is cancelled", async (t) => {
	withInteractiveHostEnv(t);
	const registration = registerChoiceTool();
	const { tool } = registration;
	const { ctx } = rpcHostContext([TYPE_YOUR_ANSWER], [undefined]);

	const result = await tool.execute("call", { question: "Explain?", options }, new AbortController().signal, undefined, ctx);

	assert.deepEqual(result.details, { question: "Explain?", options, cancelled: true });
	assert.deepEqual(registration.emittedEvents(), RPC_BLOCKED_SEQUENCE, "the blocked lifecycle must still balance on a cancel");
});

test("ask_user_choice keeps a consent-shaped RPC choice closed when allowCustomResponse is false", async (t) => {
	withInteractiveHostEnv(t);
	const { tool } = registerChoiceTool();
	const { ctx, selectCalls, inputCalls } = rpcHostContext([TYPE_YOUR_ANSWER]);

	const result = await tool.execute("call", { question: "Authorize?", options, allowCustomResponse: false }, new AbortController().signal, undefined, ctx);

	assert.deepEqual(selectCalls[0]?.options, [options[0]!.label, options[1]!.label], "closed mode offers no free-text entry");
	assert.equal(inputCalls.length, 0, "closed mode never opens a free-text input");
	assert.deepEqual(result.details, { question: "Authorize?", options, cancelled: true }, "a forged free-text pick is not an answer in closed mode");
});

test("ask_user_choice never maps typed text to an option value, even when it equals a label or opaque token", async (t) => {
	withInteractiveHostEnv(t);
	const { tool } = registerChoiceTool();
	for (const typed of [options[0]!.value, options[1]!.label, "1"]) {
		const { ctx } = rpcHostContext([TYPE_YOUR_ANSWER], [typed]);
		const result = await tool.execute("call", { question: "Explain?", options }, new AbortController().signal, undefined, ctx);
		assert.deepEqual(result.details, { question: "Explain?", options, customResponse: typed });
		assert.ok(!("selection" in (result.details as object)), "custom text is never an opaque-token answer");
		assert.equal(result.content[0]?.text, `User responded: ${typed}`);
	}
});

test("ask_user_choice omits the RPC free-text entry when a declared option already uses its label", async (t) => {
	withInteractiveHostEnv(t);
	const { tool } = registerChoiceTool();
	const colliding = [options[0]!, { label: TYPE_YOUR_ANSWER, description: "A declared option.", value: "declared_token" }];
	const { ctx, selectCalls, inputCalls } = rpcHostContext([TYPE_YOUR_ANSWER]);

	const result = await tool.execute("call", { question: "Pick?", options: colliding }, new AbortController().signal, undefined, ctx);

	assert.deepEqual(selectCalls[0]?.options, [options[0]!.label, TYPE_YOUR_ANSWER]);
	assert.equal(inputCalls.length, 0);
	assert.deepEqual(result.details.selection, { value: "declared_token", label: TYPE_YOUR_ANSWER, index: 2 });
});

test("ask_user_choice emits a private balanced lifecycle around selection and cancellation", async () => {
	const sequence: string[] = [];
	const selectedRegistration = registerChoiceTool([], ({ data }) => {
		sequence.push(data.active ? "active" : "inactive");
	});
	const selected = await selectedRegistration.tool.execute(
		"call",
		{ question: "private choice question", options },
		new AbortController().signal,
		undefined,
		{
			mode: "tui",
			ui: {
				custom: async () => {
					sequence.push("custom");
					return { value: "preserve_requested_hash", label: "Preserve requested hash", index: 2 };
				},
			},
		},
	);
	const selection = selected.details.selection;
	assert.ok(selection !== null && typeof selection === "object" && "value" in selection);
	assert.equal(selection.value, "preserve_requested_hash");
	assert.deepEqual(sequence, ["active", "custom", "inactive"]);
	assert.deepEqual(selectedRegistration.emittedEvents(), [
		{ channel: "gentle-pi:ask-user-choice:blocked", data: { active: true } },
		{ channel: "gentle-pi:ask-user-choice:blocked", data: { active: false } },
	]);
	assert.doesNotMatch(
		JSON.stringify(selectedRegistration.emittedEvents()),
		/private choice question|Authorize observed hash|Accept the baseline hash|preserve_requested_hash/,
	);

	const cancelledRegistration = registerChoiceTool();
	const cancelled = await cancelledRegistration.tool.execute(
		"call",
		{ question: "Proceed?", options },
		new AbortController().signal,
		undefined,
		{ mode: "tui", ui: { custom: async () => undefined } },
	);
	assert.equal(cancelled.details.cancelled, true);
	assert.deepEqual(cancelledRegistration.emittedEvents(), [
		{ channel: "gentle-pi:ask-user-choice:blocked", data: { active: true } },
		{ channel: "gentle-pi:ask-user-choice:blocked", data: { active: false } },
	]);
});

test("ask_user_choice settles its lifecycle after a custom UI error and emits nothing outside the TUI", async () => {
	const failedRegistration = registerChoiceTool();
	const customError = new Error("custom UI failed");
	await assert.rejects(
		failedRegistration.tool.execute(
			"call",
			{ question: "Proceed?", options },
			new AbortController().signal,
			undefined,
			{ mode: "tui", ui: { custom: async () => { throw customError; } } },
		),
		(error) => error === customError,
	);
	assert.deepEqual(failedRegistration.emittedEvents(), [
		{ channel: "gentle-pi:ask-user-choice:blocked", data: { active: true } },
		{ channel: "gentle-pi:ask-user-choice:blocked", data: { active: false } },
	]);

	const nonTuiRegistration = registerChoiceTool();
	let customCalled = false;
	await assert.rejects(
		nonTuiRegistration.tool.execute(
			"call",
			{ question: "Proceed?", options },
			new AbortController().signal,
			undefined,
			{
				mode: "print",
				ui: {
					custom: async () => {
						customCalled = true;
						return undefined;
					},
				},
			},
		),
		/unavailable outside the interactive TUI/,
	);
	assert.equal(customCalled, false);
	assert.deepEqual(nonTuiRegistration.emittedEvents(), []);
});

test("ask_user_choice is offered only for interactive TUI turns and preserves the open questionnaire", async () => {
	const registration = registerChoiceTool(["read", "ask_user_question"]);
	registration.allowRuntimeActions();

	for (const hook of registration.hooks) await hook({}, { mode: "tui" });
	assert.deepEqual(registration.activeTools(), ["read", "ask_user_question", "ask_user_choice"]);
	for (const hook of registration.hooks) await hook({}, { mode: "print" });
	assert.deepEqual(registration.activeTools(), ["read", "ask_user_question"]);
});

test("ask_user_choice is offered on an interactive rpc host and withdrawn once the variable is gone", async (t) => {
	const registration = registerChoiceTool(["read"]);
	registration.allowRuntimeActions();
	t.after(() => { delete process.env[INTERACTIVE_HOST_ENV]; });

	process.env[INTERACTIVE_HOST_ENV] = "1";
	for (const hook of registration.hooks) await hook({}, { mode: "rpc" });
	assert.deepEqual(registration.activeTools(), ["read", "ask_user_choice"]);

	delete process.env[INTERACTIVE_HOST_ENV];
	for (const hook of registration.hooks) await hook({}, { mode: "rpc" });
	assert.deepEqual(registration.activeTools(), ["read"]);
});

test("ask_user_choice renderResult renders selected, custom response with text, and cancelled states (#1692)", () => {
	const registration = registerChoiceTool();
	const theme: ChoiceTheme = { fg: (_color, text) => text, bg: (_color, text) => text, bold: (text) => text };

	// 1. Selected option
	const selected = registration.tool.renderResult!(
		{ details: { selection: { index: 1, label: "Deploy to production" } } },
		{},
		theme,
	).render(80).join("\n");
	assert.match(selected, /✓ 1\. Deploy to production/);

	// 2. Custom response with submitted text (#1692)
	const custom = registration.tool.renderResult!(
		{ details: { customResponse: "use the staging bucket" } },
		{},
		theme,
	).render(80).join("\n");
	assert.match(custom, /✓ Custom response — use the staging bucket/);

	// 3. Cancelled
	const cancelled = registration.tool.renderResult!(
		{ details: { cancelled: true } },
		{},
		theme,
	).render(80).join("\n");
	assert.match(cancelled, /Cancelled/);
});

test("ask_user_choice reports Pi blocked (kind=question) while the choice is on screen", async () => {
	const { tool } = registerChoiceTool(["read"]);
	let customOptions: { blocked?: { kind?: string; message?: string } } | undefined;
	const ctx = {
		mode: "tui",
		ui: {
			custom: async (_factory: ChoiceCustomFactory, options?: typeof customOptions) => {
				customOptions = options;
				return undefined;
			},
		},
	};

	await tool.execute("call", { question: "Proceed?", options }, new AbortController().signal, undefined, ctx);

	assert.equal(customOptions?.blocked?.kind, "question");
	assert.match(customOptions?.blocked?.message ?? "", /\S/);
});

test("ask_user_choice mounts in the same tick when no overlay owns input", async () => {
	const { tool } = registerChoiceTool();
	let mounted = false;
	const ctx = {
		mode: "tui",
		ui: {
			custom: () => {
				mounted = true;
				return { value: options[0].value, label: options[0].label, index: 1 };
			},
		},
	};
	const pending = tool.execute("call", { question: "Proceed?", options }, new AbortController().signal, undefined, ctx);
	assert.equal(mounted, true, "the idle path keeps the previous same-tick mount");
	await pending;
});

test("ask_user_choice defers its dock while a capturing overlay owns input", async () => {
	const { tool, emittedEvents } = registerChoiceTool();
	const release = beginOverlayInput();
	try {
		let mounted = false;
		const ctx = {
			mode: "tui",
			ui: {
				custom: async () => {
					mounted = true;
					return { value: options[0].value, label: options[0].label, index: 1 };
				},
			},
		};
		const pending = tool.execute("call", { question: "Proceed?", options }, new AbortController().signal, undefined, ctx);
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.equal(mounted, false, "the dock must not mount invisibly beneath an open overlay");
		assert.equal(overlayInputActive(), true);
		assert.deepEqual(emittedEvents(), [
			{ channel: "gentle-pi:ask-user-choice:blocked", data: { active: true } },
		], "the pending choice is reported while it waits for the overlay");
		release();
		const result = await pending;
		assert.equal(mounted, true, "the dock mounts once the overlay closes");
		assert.equal(result.details.cancelled, undefined);
		assert.deepEqual(emittedEvents().at(-1), { channel: "gentle-pi:ask-user-choice:blocked", data: { active: false } });
		assert.equal(overlayInputActive(), false);
	} finally {
		release();
	}
});

test("ask_user_choice aborts while deferred without ever mounting", async () => {
	const { tool, emittedEvents } = registerChoiceTool();
	const release = beginOverlayInput();
	try {
		let mounted = false;
		const controller = new AbortController();
		const ctx = {
			mode: "tui",
			ui: { custom: async () => { mounted = true; return undefined; } },
		};
		const pending = tool.execute("call", { question: "Proceed?", options }, controller.signal, undefined, ctx);
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.equal(mounted, false);
		controller.abort();
		await assert.rejects(pending);
		assert.equal(mounted, false, "an aborted choice must not dock after the overlay closes");
		assert.deepEqual(emittedEvents().at(-1), { channel: "gentle-pi:ask-user-choice:blocked", data: { active: false } });
	} finally {
		release();
	}
});

test("ask_user_choice never mounts when an abort lands between the waiter resolving and the dock mount", async () => {
	const { tool } = registerChoiceTool();
	const release = beginOverlayInput();
	try {
		let mounted = false;
		const controller = new AbortController();
		const ctx = {
			mode: "tui",
			ui: { custom: async () => { mounted = true; return undefined; } },
		};
		const pending = tool.execute("call", { question: "Proceed?", options }, controller.signal, undefined, ctx);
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

test("ask_user_choice stays deferred when another overlay takes ownership while the waiter resumes", async () => {
	const { tool } = registerChoiceTool();
	const releaseFirst = beginOverlayInput();
	let releaseSecond: (() => void) | undefined;
	try {
		let mounted = false;
		const ctx = {
			mode: "tui",
			ui: { custom: async () => { mounted = true; return { value: options[0].value, label: options[0].label, index: 0 }; } },
		};
		const pending = tool.execute("call", { question: "Proceed?", options }, new AbortController().signal, undefined, ctx);
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.equal(mounted, false);
		releaseFirst();
		releaseSecond = beginOverlayInput();
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.equal(mounted, false, "a second overlay took input before the resumed waiter mounted, so it must wait again");
		releaseSecond();
		const result = await pending;
		assert.equal(mounted, true, "the dock mounts once the replacement overlay closes");
		assert.equal(result.details.cancelled, undefined);
	} finally {
		releaseFirst();
		releaseSecond?.();
	}
});

test("ask_user_choice RPC blank Type your answer input cancels like the TUI", async (t) => {
	withInteractiveHostEnv(t);
	const { tool } = registerChoiceTool();
	for (const typed of ["", "   "]) {
		const { ctx } = rpcHostContext([TYPE_YOUR_ANSWER], [typed]);
		const result = await tool.execute("call", { question: "Explain?", options }, new AbortController().signal, undefined, ctx);
		assert.deepEqual(result.details, { question: "Explain?", options, cancelled: true });
	}
});

test("ask_user_choice reports a stalled deferral once the wait outlives the stall threshold", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const { tool, emittedEvents } = registerChoiceTool();
	const release = beginOverlayInput();
	try {
		const ctx = {
			mode: "tui",
			ui: { custom: async () => ({ value: options[0].value, label: options[0].label, index: 0 }) },
		};
		const pending = tool.execute("call", { question: "Proceed?", options }, new AbortController().signal, undefined, ctx);
		await new Promise<void>((resolve) => setImmediate(resolve));
		const stalled = () => emittedEvents().filter((event) => event.channel === "gentle-pi:ask-user-choice:deferred-stalled");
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
