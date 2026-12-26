import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DynamicBorder } from "@earendil-works/pi-coding-agent";
import { Container, Input, isKeyRelease, matchesKey, Text, type KeybindingsManager, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { type Static, Type } from "typebox";
import { captureChoiceAnswer } from "../lib/auto-permission-answers.ts";
import { allowsCustomResponse, publishChoiceAnswerHandle } from "../lib/desktop-feed-answers.ts";
import { NativeChoiceList } from "../lib/native-choice-list.ts";
import { createNativeFullscreenInteraction } from "../lib/native-fullscreen-interaction.ts";
import { overlayInputActive, waitForOverlayInputIdle } from "../lib/overlay-input-gate.ts";
import { QuestionContextSchema } from "../lib/questionnaire/schema.ts";
import { isInteractiveMode, isInteractiveRpcHost } from "../lib/rpc-host.ts";

const CHOICE_TOOL_NAME = "ask_user_choice";
const ASK_USER_CHOICE_BLOCKED_EVENT = "gentle-pi:ask-user-choice:blocked";
const ASK_USER_CHOICE_STALLED_EVENT = "gentle-pi:ask-user-choice:deferred-stalled";

const ChoiceOptionSchema = Type.Object(
	{
		label: Type.String({ description: "User-facing option label" }),
		description: Type.String({ description: "User-facing option description" }),
		value: Type.String({ description: "Opaque envelope-owned answer token returned only after selection" }),
	},
	{ additionalProperties: false },
);

const ChoiceParamsSchema = Type.Object(
	{
		question: Type.String({ description: "The one question to display" }),
		options: Type.Array(ChoiceOptionSchema, {
			minItems: 2,
			maxItems: 4,
			description: "Two to four ordered options",
		}),
		allowCustomResponse: Type.Optional(Type.Boolean({
			description: "Defaults to true: shows a \"Type your answer\" free-text entry. Set false for provider-owned consent prompts, maintenance authorizations, or any exact opaque-token decision.",
		})),
		context: Type.Optional(QuestionContextSchema),
	},
	{ additionalProperties: false },
);

type ChoiceOption = Static<typeof ChoiceOptionSchema>;
type ChoiceParams = Static<typeof ChoiceParamsSchema>;

interface ChoiceSelection {
	value: string;
	label: string;
	index: number;
}

interface ChoiceDetails {
	question: string;
	options: ChoiceOption[];
	selection?: ChoiceSelection;
	customResponse?: string;
	cancelled?: true;
}

type ChoiceResult = ChoiceSelection | { customResponse: string };

/** Visible label of the free-text entry, shared by the TUI list and the RPC dialog. */
const CUSTOM_RESPONSE_LABEL = "Type your answer";
const CUSTOM_RESPONSE_PLACEHOLDER = "Type your answer";

class CustomResponseEditor extends Container {
	private readonly input = new Input({ prompt: "> ", placeholder: CUSTOM_RESPONSE_PLACEHOLDER });
	private readonly validationText = new Text("", 1, 0);
	private readonly keybindings: KeybindingsManager | undefined;
	private readonly onSubmit: (value: string) => void;
	private readonly onCancel: () => void;

	constructor(
		keybindings: KeybindingsManager | undefined,
		onSubmit: (value: string) => void,
		onCancel: () => void,
	) {
		super();
		this.keybindings = keybindings;
		this.onSubmit = onSubmit;
		this.onCancel = onCancel;
		this.input.focused = true;
		this.addChild(new Text("Custom response", 1, 0));
		this.addChild(this.input);
		this.addChild(this.validationText);
		this.addChild(new Text("Submit to continue • Cancel to return to choices", 1, 0));
	}

	handleInput(data: string): void {
		if (isKeyRelease(data)) return;
		if (this.matches(data, "tui.select.cancel")) {
			this.onCancel();
			return;
		}
		if (this.matches(data, "tui.input.submit")) {
			const value = this.input.getValue();
			if (value.trim().length > 0) this.onSubmit(value);
			else this.validationText.setText("Response cannot be empty.");
			this.invalidate();
			return;
		}
		if (this.matches(data, "tui.editor.deleteCharBackward")) {
			this.input.handleInput(data);
			this.validationText.setText("");
			this.invalidate();
			return;
		}
		this.input.handleInput(data);
		this.validationText.setText("");
		this.invalidate();
	}

	private matches(
		data: string,
		binding: "tui.select.cancel" | "tui.input.submit" | "tui.editor.deleteCharBackward",
	): boolean {
		if (this.keybindings?.matches) return this.keybindings.matches(data, binding);
		const key = binding === "tui.select.cancel" ? "escape"
			: binding === "tui.input.submit" ? "enter" : "backspace";
		return matchesKey(data, key);
	}
}

class ChoiceModeView extends Container {
	private editing = false;
	private readonly list: NativeChoiceList<{ id: string; label: string; description: string }>;
	private readonly editor: CustomResponseEditor;

	constructor(
		list: NativeChoiceList<{ id: string; label: string; description: string }>,
		editor: CustomResponseEditor,
	) {
		super();
		this.list = list;
		this.editor = editor;
	}

	showEditor(): void {
		this.editing = true;
		this.invalidate();
	}

	showList(): void {
		this.editing = false;
		this.invalidate();
	}

	handleInput(data: string): void {
		if (this.editing) this.editor.handleInput(data);
		else this.list.handleInput(data);
	}

	override handleMouse(event: TuiMouseEvent) {
		return this.editing ? undefined : this.list.handleMouse(event);
	}

	override render(width: number): readonly string[] {
		return (this.editing ? this.editor : this.list).render(width);
	}
}

function reconcileToolAvailability(pi: ExtensionAPI, interactive: boolean): void {
	const active = pi.getActiveTools();
	const isActive = active.includes(CHOICE_TOOL_NAME);
	if (interactive === isActive) return;
	const next = interactive
		? [...new Set([...active, CHOICE_TOOL_NAME])]
		: active.filter((name) => name !== CHOICE_TOOL_NAME);
	pi.setActiveTools(next);
}

function resultDetails(params: ChoiceParams): ChoiceDetails {
	return { question: params.question, options: params.options };
}

interface ChoiceToolResult {
	content: Array<{ type: "text"; text: string }>;
	details: ChoiceDetails;
}

/** Same result shapes for both the TUI and the RPC-dialog fallback. */
function choiceToolResult(params: ChoiceParams, selection: ChoiceResult | undefined): ChoiceToolResult {
	if (selection === undefined) {
		return {
			content: [{ type: "text", text: "User cancelled the choice" }],
			details: { ...resultDetails(params), cancelled: true },
		};
	}
	if ("customResponse" in selection) {
		return {
			content: [{ type: "text", text: `User responded: ${selection.customResponse}` }],
			details: { ...resultDetails(params), customResponse: selection.customResponse },
		};
	}
	return {
		content: [{ type: "text", text: `User selected: ${selection.index}. ${selection.label} (value: ${selection.value})` }],
		details: { ...resultDetails(params), selection },
	};
}

/**
 * Interactive-RPC-host fallback: one `ctx.ui.select` over the option labels
 * (plus "Type your answer" unless `allowCustomResponse` is false), then
 * `ctx.ui.input` for the free-text response. The dialog returns labels only,
 * so the free-text entry is omitted when a declared option already uses its
 * label. Keeps the exact TUI result shapes; a cancel at either step cancels
 * the choice, matching the TUI Escape key. Typed text is never mapped to an
 * option value.
 */
async function askThroughDialogs(
	ctx: Pick<ExtensionContext, "ui">,
	params: ChoiceParams,
): Promise<ChoiceResult | undefined> {
	const labels = params.options.map((choiceOption) => choiceOption.label);
	const offerCustom = allowsCustomResponse(params.allowCustomResponse) && !labels.includes(CUSTOM_RESPONSE_LABEL);
	const dialogOptions = offerCustom ? [...labels, CUSTOM_RESPONSE_LABEL] : labels;
	const picked = await ctx.ui.select(params.question, dialogOptions);
	if (picked === undefined) return undefined;
	if (offerCustom && picked === CUSTOM_RESPONSE_LABEL) {
		const customResponse = await ctx.ui.input(params.question, CUSTOM_RESPONSE_PLACEHOLDER);
		return customResponse === undefined || customResponse.trim() === "" ? undefined : { customResponse };
	}
	const index = params.options.findIndex((choiceOption) => choiceOption.label === picked);
	const option = params.options[index];
	return option === undefined ? undefined : { value: option.value, label: option.label, index: index + 1 };
}

export default function askUserChoice(pi: ExtensionAPI): void {
	pi.registerTool({
		name: CHOICE_TOOL_NAME,
		renderShell: "self",
		label: "Ask User Choice",
		description: "Ask one single-select question with two to four ordered options. A \"Type your answer\" free-text entry is shown unless allowCustomResponse is false.",
		promptSnippet: "Ask one single-select question with 2-4 options plus a default Type your answer entry",
		promptGuidelines: [
			"Use ask_user_choice only when a genuine human decision remains and one single-select question with two to four ordered options represents it exactly; when no genuine human decision remains, execute the authorized work without asking, and a technical decision the agent owns never becomes an ask_user_choice call.",
			"When ask_user_choice is available for a genuine human decision it represents, use it instead of asking in text.",
			"ask_user_choice is never a text fallback: text is the route only for a genuinely open clarification or no usable compatible interface.",
			"Ordinary contextual approval of an action the human already understands needs no ask_user_choice call and stays valid as text, never as a provider-owned consent answer.",
			"ask_user_choice shows a \"Type your answer\" free-text entry by default, so keep two to four concrete options and never add an Other option.",
			"Pass allowCustomResponse: false to ask_user_choice for provider-owned consent prompts, maintenance authorizations, or any decision that requires an exact opaque token.",
			"When you know it, add ask_user_choice context, for a person who answers without opening the session: happening (what is going on), done (what was already done), risk (what can go wrong), recommendation (what you would choose and why) and ifUnanswered (what happens without an answer). Write one short plain sentence per field you actually know, omit the rest and never guess; the question and its options must still make sense without it, because the terminal does not show it.",
		],
		parameters: ChoiceParamsSchema,
		executionMode: "sequential",
		prepareArguments(args) {
			const params = args as ChoiceParams;
			// Only ordinary choices may omit every value. Never invent a closed or partial token set.
			if (params?.allowCustomResponse !== undefined && params.allowCustomResponse !== true) return params;
			if (!Array.isArray(params?.options) || !params.options.every(option =>
				option && typeof option === "object" && !Object.hasOwn(option, "value") &&
				typeof option.label === "string" && option.label.trim() && typeof option.description === "string"
			)) return params;
			if (new Set(params.options.map(option => option.label)).size !== params.options.length) return params;
			return { ...params, options: params.options.map((option, i) => ({ ...option, value: `choice-${i + 1}` })) };
		},
		async execute(_toolCallId, params: ChoiceParams, _signal, _onUpdate, ctx) {
			const captureAnswer = captureChoiceAnswer(ctx, _toolCallId, params, _signal);
			if (ctx.mode !== "tui") {
				if (!isInteractiveRpcHost(ctx.mode, process.env)) {
					throw new Error("ask_user_choice is unavailable outside the interactive TUI");
				}
				let rpcSelection: ChoiceResult | undefined;
				try {
					pi.events.emit(ASK_USER_CHOICE_BLOCKED_EVENT, { active: true });
					rpcSelection = await askThroughDialogs(ctx, params);
				}
				finally {
					pi.events.emit(ASK_USER_CHOICE_BLOCKED_EVENT, { active: false });
				}
				captureAnswer(rpcSelection);
				return choiceToolResult(params, rpcSelection);
			}

			const items = params.options.map((option, index) => ({
				id: `choice-${index}`,
				label: option.label,
				description: option.description,
			}));
			const customItemId = "choice-custom-response";
			if (allowsCustomResponse(params.allowCustomResponse)) {
				items.push({ id: customItemId, label: CUSTOM_RESPONSE_LABEL, description: "Answer in your own words" });
			}
			let selection: ChoiceResult | undefined;
			try {
				pi.events.emit(ASK_USER_CHOICE_BLOCKED_EVENT, { active: true });
				// gentle-shell#2995: a docked choice mounted under an open overlay menu
				// takes focus invisibly and the first Escape silently cancels it. Wait
				// until no capturing overlay owns input before docking. The idle path
				// stays synchronous so an ordinary ask mounts in the same tick as before.
				// Ownership is rechecked after every wake: an overlay that grabs input
				// before the resumed waiter mounts defers again, and an abort that lands
				// after the waiter resolved still throws here, before ctx.ui.custom runs.
				while (overlayInputActive()) {
					await waitForOverlayInputIdle(_signal, {
						// gentle-shell#2995: a silently stuck deferral is diagnosable, reported once.
						onStall: (stall) => pi.events.emit(ASK_USER_CHOICE_STALLED_EVENT, stall),
					});
					_signal?.throwIfAborted();
				}
				selection = await ctx.ui.custom<ChoiceResult | undefined>((tui, theme, keybindings, done) => {
					const list = new NativeChoiceList(items, {
						selectedPrefix: (text) => theme.fg("accent", text),
						selectedText: (text) => theme.fg("accent", text),
						description: (text) => theme.fg("muted", text),
						fg: (_role, text) => theme.fg("warning", text),
						hoverBackground: (text) => theme.bg("toolPendingBg", text),
					}, keybindings);
					let completed = false;
					const finish = (result: ChoiceResult | undefined) => {
						if (completed) return;
						completed = true;
						list.setDisabled(true);
						done(result);
					};
					let view: ChoiceModeView;
					const editor = new CustomResponseEditor(
						keybindings,
						(value) => finish({ customResponse: value }),
						() => view.showList(),
					);
					view = new ChoiceModeView(list, editor);
					const container = createNativeFullscreenInteraction({
						keyboardTarget: view,
						requestRender: () => tui.requestRender(),
						mouseObserver: list.createMouseObserver(() => tui.requestRender()),
					});
					list.onSelect = (item) => {
						if (item.id === customItemId) {
							view.showEditor();
							tui.requestRender();
						}
						else {
							const index = items.indexOf(item);
							const option = params.options[index];
							if (option) finish({ value: option.value, label: option.label, index: index + 1 });
						}
					};
					list.onCancel = () => finish(undefined);
					// Gentle Shell Desktop answers a session outside Herdr app through this list's own finish.
					publishChoiceAnswerHandle(_toolCallId, params, finish, () => completed);
					container.addChild(new DynamicBorder((text: string) => theme.fg("accent", text)));
					container.addChild(new Text(theme.fg("accent", theme.bold(params.question)), 1, 0));
					container.addChild(view);
					container.addChild(new Text(theme.fg("dim", "↑↓ navigate • Enter select • Esc cancel"), 1, 0));
					container.addChild(new DynamicBorder((text: string) => theme.fg("accent", text)));
					return container;
				}, { blocked: { kind: "question", message: "Choice awaiting input" } });
			} finally {
				pi.events.emit(ASK_USER_CHOICE_BLOCKED_EVENT, { active: false });
			}

			captureAnswer(selection);
			return choiceToolResult(params, selection);
		},
		renderCall(args, theme) {
			const options = Array.isArray(args.options) ? args.options : [];
			const labels = options
				.map((option) => (typeof option === "object" && option !== null && "label" in option && typeof option.label === "string" ? option.label : ""))
				.filter((label) => label.length > 0);
			return new Text(
				theme.fg("toolTitle", theme.bold("ask_user_choice ")) +
				theme.fg("muted", typeof args.question === "string" ? args.question : "") +
				(labels.length > 0 ? theme.fg("dim", ` (${labels.join(", ")})`) : ""),
				0,
				0,
			);
		},
		renderResult(result, _options, theme) {
			const details = result.details as ChoiceDetails | undefined;
			if (details?.selection) {
				return new Text(theme.fg("success", `✓ ${details.selection.index}. ${details.selection.label}`), 0, 0);
			}
			if (details?.customResponse !== undefined) {
				const text = details.customResponse.trim();
				return new Text(theme.fg("success", text ? `✓ Custom response — ${details.customResponse}` : "✓ Custom response"), 0, 0);
			}
			return new Text(theme.fg("warning", "Cancelled"), 0, 0);
		},
	});

	pi.on("before_agent_start", (_event, ctx) => {
		reconcileToolAvailability(pi, isInteractiveMode(ctx.mode, process.env));
	});
}
