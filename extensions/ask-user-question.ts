import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DynamicBorder } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { captureQuestionnaireAnswers } from "../lib/auto-permission-answers.ts";
import { publishQuestionnaireAnswerHandle } from "../lib/desktop-feed-answers.ts";
import { createNativeFullscreenInteraction } from "../lib/native-fullscreen-interaction.ts";
import { CUSTOM_ROW_LABEL, type QuestionData, type QuestionParams, QuestionParamsSchema } from "../lib/questionnaire/schema.ts";
import {
	QuestionnaireView,
	type AnswerRow,
	type QuestionnaireResult,
} from "../lib/questionnaire/questionnaire-view.ts";
import { validateQuestionnaire, type QuestionnaireError } from "../lib/questionnaire/validate.ts";
import { isInteractiveRpcHost } from "../lib/rpc-host.ts";

const QUESTION_TOOL_NAME = "ask_user_question";
const ASK_USER_QUESTION_BLOCKED_EVENT = "gentle-pi:ask-user-question:blocked";

/** Maximum characters kept from a renderCall question summary. */
const CALL_SUMMARY_LIMIT = 120;

/** Structured details returned by the tool for UI rendering and callers. */
interface QuestionnaireDetails {
	cancelled?: boolean;
	answers?: AnswerRow[];
	error?: QuestionnaireError;
	errorKind?: string;
}

/** Content plus details returned by `execute`. */
interface QuestionnaireToolResult {
	content: Array<{ type: "text"; text: string }>;
	details: QuestionnaireDetails;
}

/**
 * Invalid-parameter result. `AgentToolResult` has no `isError` field, so this
 * follows the repository convention for rejected tool input: a leading error
 * sentence in `content` plus a machine-readable payload in `details`
 * (`extensions/gentle-todo.ts` returns `Error: ...` with `details.error`).
 */
function invalidQuestionnaireResult(error: QuestionnaireError): QuestionnaireToolResult {
	return {
		content: [{ type: "text", text: `Invalid questionnaire: ${error.message}` }],
		details: { error, errorKind: error.code },
	};
}

/** Non-interactive result; parity with ask_user_choice's TUI-only guard. */
function unavailableResult(): QuestionnaireToolResult {
	return {
		content: [{ type: "text", text: "Error: ask_user_question is unavailable outside the interactive TUI" }],
		details: { errorKind: "unavailable_outside_tui" },
	};
}

/** Same cancellation shape the TUI questionnaire returns for its Escape key. */
function cancelledResult(): QuestionnaireToolResult {
	return {
		content: [{ type: "text", text: "User cancelled the questionnaire" }],
		details: { cancelled: true },
	};
}

/** Label for the trailing "finish this question" entry in a multiSelect round. */
const MULTI_SELECT_DONE_LABEL = "Done";

/** Placeholder of the RPC-dialog free-text input behind the CUSTOM_ROW_LABEL entry. */
const CUSTOM_INPUT_PLACEHOLDER = "Type your answer";

/** One toggle round's select prompt: `[x] label` / `[ ] label` plus Done and the free-text row. */
function multiSelectRoundOptions(question: QuestionData, toggled: readonly boolean[]): string[] {
	return [
		...question.options.map((choiceOption, index) => `${toggled[index] ? "[x]" : "[ ]"} ${choiceOption.label}`),
		MULTI_SELECT_DONE_LABEL,
		CUSTOM_ROW_LABEL,
	];
}

/**
 * RPC-dialog equivalent of the TUI's always-available free-text row. A
 * cancelled or whitespace-only input cancels (the TUI discards it), so no
 * partial answer commits. A multiSelect custom answer keeps its toggles, as
 * in the TUI. Validation reserves CUSTOM_ROW_LABEL, so no option collides.
 */
async function askCustomAnswer(
	ctx: Pick<ExtensionContext, "ui">,
	question: QuestionData,
	selected: readonly string[] = [],
	isFinished: () => boolean = () => false,
): Promise<AnswerRow | undefined> {
	// Guard (custom answer, before input): a session answer may have won
	// the race while the preceding select was pending; the losing branch
	// must not surface this input at all. Covers single- and multi-select.
	if (isFinished()) return undefined;
	const text = await ctx.ui.input(`${question.header}: ${question.question}`, CUSTOM_INPUT_PLACEHOLDER);
	if (text === undefined || text.trim().length === 0) return undefined;
	return {
		questionIndex: -1, // overwritten by the caller with the question's position
		question: question.question,
		kind: "custom",
		answer: text,
		...(question.multiSelect && selected.length > 0 ? { selected: [...selected] } : {}),
	};
}

/**
 * Floor for the toggle-round safety cap so a misbehaving or chatty host
 * cannot spin this loop forever, and every question -- however few options
 * it has -- still gets room to toggle, untoggle, and retoggle before Done.
 */
const MULTI_SELECT_ROUND_CAP_FLOOR = 32;

/**
 * Hard bound on toggle rounds for one question: every option must be
 * toggleable at least once, plus one round for the explicit Done and one
 * spare round for a single correction (an un-toggle), so the cap scales
 * with the option count (`options.length + 2`), floored at
 * `MULTI_SELECT_ROUND_CAP_FLOOR` for small questions.
 */
function multiSelectRoundCap(optionsLength: number): number {
	return Math.max(MULTI_SELECT_ROUND_CAP_FLOOR, optionsLength + 2);
}

/** Committed multiSelect answer from the current toggle state (explicit Done, or every option toggled on). */
function finishMultiSelect(question: QuestionData, toggled: readonly boolean[]): AnswerRow {
	return {
		questionIndex: -1, // overwritten by the caller with the question's position
		question: question.question,
		kind: "multi",
		answer: null,
		selected: question.options.filter((_choiceOption, index) => toggled[index]).map((choiceOption) => choiceOption.label),
	};
}

/**
 * Resolves one multiSelect question by looping `ctx.ui.select` over toggle
 * rounds, bounded by `multiSelectRoundCap`. Returns `undefined` on
 * cancellation, when the cap is hit without an explicit Done, and when the
 * host returns an answer that matches none of the current round's options:
 * a partial toggle state must never commit silently in either case.
 */
export async function askMultiSelect(
	ctx: Pick<ExtensionContext, "ui">,
	question: QuestionData,
	isFinished: () => boolean = () => false,
): Promise<AnswerRow | undefined> {
	const toggled = question.options.map(() => false);
	const roundCap = multiSelectRoundCap(question.options.length);
	for (let round = 0; round < roundCap; round++) {
		// Guard (multiSelect rounds, before next select): stop opening new
		// toggle rounds once the race finished elsewhere. The custom-input
		// guard in askCustomAnswer covers the free-text row in a round.
		if (isFinished()) return undefined;
		const roundOptions = multiSelectRoundOptions(question, toggled);
		const picked = await ctx.ui.select(`${question.header}: ${question.question}`, roundOptions);
		if (picked === undefined) return undefined;
		const pickedIndex = roundOptions.indexOf(picked);
		if (pickedIndex === question.options.length) return finishMultiSelect(question, toggled); // explicit Done
		if (pickedIndex === question.options.length + 1) {
			return askCustomAnswer(ctx, question, question.options.filter((_choiceOption, index) => toggled[index]).map((choiceOption) => choiceOption.label), isFinished);
		}
		if (pickedIndex === -1) return undefined; // unrecognised answer: never commit a partial state
		toggled[pickedIndex] = !toggled[pickedIndex];
		if (toggled.every(Boolean)) return finishMultiSelect(question, toggled);
	}
	// The safety cap was spent without an explicit Done: refuse to commit a
	// partial selection silently and cancel instead.
	return undefined;
}

/** Resolves one single-select question through `ctx.ui.select`. Returns `undefined` on cancellation. */
async function askSingleSelect(
	ctx: Pick<ExtensionContext, "ui">,
	question: QuestionData,
	isFinished: () => boolean = () => false,
): Promise<AnswerRow | undefined> {
	const labels = question.options.map((choiceOption) => choiceOption.label);
	const picked = await ctx.ui.select(`${question.header}: ${question.question}`, [...labels, CUSTOM_ROW_LABEL]);
	if (picked === undefined) return undefined;
	// After select, the only further UI is the custom input, guarded inside
	// askCustomAnswer via isFinished (checked before ctx.ui.input).
	if (picked === CUSTOM_ROW_LABEL) return askCustomAnswer(ctx, question, [], isFinished);
	const chosen = question.options.find((choiceOption) => choiceOption.label === picked);
	return {
		questionIndex: -1, // overwritten by the caller with the question's position
		question: question.question,
		kind: "option",
		answer: picked,
		...(chosen?.preview !== undefined ? { preview: chosen.preview } : {}),
	};
}

/**
 * Interactive-RPC-host fallback for the TUI questionnaire: one
 * `ctx.ui.select` dialog per question (looped for multiSelect), keeping the
 * exact TUI result shapes. A cancel on any question cancels the whole
 * questionnaire, matching the TUI Escape key. Every question also offers
 * the TUI's always-available free-text row (CUSTOM_ROW_LABEL) through
 * `ctx.ui.input`.
 */
async function askThroughDialogs(
	ctx: Pick<ExtensionContext, "ui">,
	params: QuestionParams,
	isFinished: () => boolean = () => false,
): Promise<QuestionnaireToolResult> {
	const answers: AnswerRow[] = [];
	for (let questionIndex = 0; questionIndex < params.questions.length; questionIndex++) {
		// Guard (question loop, before next select): never open a later
		// question's dialog after the race finished on an earlier step.
		if (isFinished()) return cancelledResult();
		const question = params.questions[questionIndex]!;
		const answer = question.multiSelect
			? await askMultiSelect(ctx, question, isFinished)
			: await askSingleSelect(ctx, question, isFinished);
		if (answer === undefined) return cancelledResult();
		answers.push({ ...answer, questionIndex });
	}
	return { content: [{ type: "text", text: answersText(answers) }], details: { answers } };
}

/**
 * Human-readable body for one answer. A custom answer on a multiSelect
 * question keeps the toggled options, so the text must name them explicitly:
 * the free-text value alone would silently drop the user's selections. Plain
 * custom answers (no selections) stay concise.
 */
function answerBody(answer: AnswerRow): string {
	if (answer.kind === "multi") return `selected: ${(answer.selected ?? []).join(", ")}`;
	if (answer.kind === "custom") {
		const body = `(custom) ${answer.answer ?? ""}`;
		const selected = answer.selected ?? [];
		return selected.length > 0 ? `${body} — selected: ${selected.join(", ")}` : body;
	}
	return answer.answer ?? "";
}

/**
 * Compact LLM-facing transcript of the committed answers. Each row keeps the
 * original one-based question index so a partially answered questionnaire
 * (the last question committed early) still reads in order.
 */
function answersText(answers: AnswerRow[]): string {
	if (answers.length === 0) return "The user answered the questionnaire.";
	const lines: string[] = [];
	for (const answer of answers) {
		const prefix = `${answer.questionIndex + 1}. ${answer.question}`;
		lines.push(`${prefix} — ${answerBody(answer)}`);
		if (answer.preview !== undefined) lines.push(`   selected preview: ${answer.preview}`);
	}
	return lines.join("\n");
}

/** Single-line summary of one question for the collapsed tool call row. */
function callSummary(question: unknown, index: number): string {
	const source = typeof question === "object" && question !== null ? question as { header?: unknown; options?: unknown } : {};
	const header = typeof source.header === "string" ? source.header : "";
	const labels = Array.isArray(source.options)
		? source.options
			.map((option) => (typeof option === "object" && option !== null && typeof (option as { label?: unknown }).label === "string"
				? (option as { label: string }).label
				: ""))
			.filter((label) => label.length > 0)
		: [];
	const labelsPart = labels.length > 0 ? ` (${labels.join(", ")})` : "";
	return `${index + 1}. ${header}${labelsPart}`;
}

function truncate(text: string, limit: number): string {
	return text.length <= limit ? text : `${text.slice(0, Math.max(0, limit - 1))}…`;
}

/**
 * Register the first-party questionnaire tool.
 *
 * Name-collision semantics (live-verified against the installed Pi runtime):
 * - Tool names are exclusive across extensions. Pi has no precedence, override,
 *   or silent shadowing: loading two extensions that register the same tool
 *   name fails the whole load with a hard error
 *   (`Tool "ask_user_question" conflicts with <other extension>`; the runtime
 *   exits non-zero). The name is either free or fatal, full stop.
 * - `registerTool` writes into the calling extension's own tool map keyed by
 *   name, so re-registering inside one extension overwrites that entry
 *   (`loader.js:240`). That same-name write is the only one Pi tolerates.
 * - This first-party tool ships as THE `ask_user_question` provider. A competing
 *   provider such as the third-party `@juicesharp/rpiv-ask-user-question`
 *   package fails the load by design and must be removed from the user's Pi
 *   settings; that deletion is the documented migration path, not a runtime
 *   precedence choice.
 */
export default function askUserQuestion(pi: ExtensionAPI): void {
	pi.registerTool({
		name: QUESTION_TOOL_NAME,
		renderShell: "self",
		label: "Ask User Question",
		description: "Ask one to four structured questions in a single call, each with two to four ordered options, and read the user's answers back in one result.",
		promptSnippet: "Ask one to four structured questions in one call (2-4 ordered options each)",
		promptGuidelines: [
			"Use ask_user_question only when a genuine human decision remains and one to four structured questions represent it exactly; when no genuine human decision remains, execute the authorized work without asking, and a technical decision the agent owns never becomes an ask_user_question call.",
			"When ask_user_question is available for a genuine human decision it represents, use it instead of asking in text.",
			"Batch independent ordinary decisions as separate questions in one ask_user_question call, never one ask per decision.",
			"Ordinary contextual approval of an action the human already understands needs no ask_user_question call and stays valid as text, never as a provider-owned consent answer.",
			"Keep each header a short chip of at most 16 characters and each option label at most 60 characters.",
			"Add a preview to an option when the user needs to compare rich detail side-by-side with the options.",
			"Set multiSelect when the choices are not mutually exclusive.",
			"When you know it, add ask_user_question context to each question, for a person who answers without opening the session: happening (what is going on), done (what was already done), risk (what can go wrong), recommendation (what you would choose and why) and ifUnanswered (what happens without an answer). Write one short plain sentence per field you actually know, omit the rest and never guess; the question and its options must still make sense without it, because the terminal does not show it.",
			"The free-text \"Type something.\" row is always available and is also how the user bails out into a normal conversation; never rely on it as a hidden escape hatch.",
			"Consent, maintenance authorizations and exact-token decisions use ask_user_choice, never this tool.",
		],
		parameters: QuestionParamsSchema,
		executionMode: "sequential",
		async execute(
			_toolCallId: string,
			params: QuestionParams,
			_signal: AbortSignal | undefined,
			_onUpdate: undefined,
			ctx,
		): Promise<QuestionnaireToolResult> {
			const error = validateQuestionnaire(params);
			if (error) return invalidQuestionnaireResult(error);
			const captureAnswers = captureQuestionnaireAnswers(ctx, _toolCallId, params, _signal);
			if (ctx.mode !== "tui") {
				if (!isInteractiveRpcHost(ctx.mode, process.env)) return unavailableResult();
				// Gentle Shell Desktop answers a session outside Herdr app through this handle too:
				// first answer wins, the losing dialog (or session pick) is discarded by the race
				// and `finished` refuses any later pick, so no handle leaks past this call. The
				// handle itself refuses multi-question and multiSelect lists, as in the TUI.
				let finished = false;
				let resolveSessionAnswer!: (result: QuestionnaireResult) => void;
				const sessionAnswer = new Promise<QuestionnaireResult>((resolve) => { resolveSessionAnswer = resolve; });
				const complete = (result: QuestionnaireResult) => {
					if (finished) return;
					finished = true;
					resolveSessionAnswer(result);
				};
				publishQuestionnaireAnswerHandle(_toolCallId, params.questions, complete, () => finished);
				try {
					pi.events.emit(ASK_USER_QUESTION_BLOCKED_EVENT, { active: true });
					const sessionResult = sessionAnswer.then((session): QuestionnaireToolResult => ({
						content: [{ type: "text", text: answersText(session.answers) }],
						details: { answers: session.answers },
					}));
					const result = await Promise.race([askThroughDialogs(ctx, params, () => finished), sessionResult]);
					if (!result.details.cancelled) captureAnswers(result.details.answers);
					return result;
				}
				finally {
					finished = true;
					pi.events.emit(ASK_USER_QUESTION_BLOCKED_EVENT, { active: false });
				}
			}

			let selection: QuestionnaireResult | undefined;
			try {
				pi.events.emit(ASK_USER_QUESTION_BLOCKED_EVENT, { active: true });
				selection = await ctx.ui.custom<QuestionnaireResult>((tui, theme, keybindings, done) => {
					let completed = false;
					const complete = (result: QuestionnaireResult) => { if (!completed) { completed = true; done(result); } };
					const view = new QuestionnaireView({
						questions: params.questions,
						theme,
						keybindings,
						onComplete: complete,
						rows: () => tui?.terminal?.rows ?? 24,
					});
					// Native dock swap, never an overlay: the transcript stays scrollable
					// while the questionnaire owns focus. No `overlay` option is passed.
					const container = createNativeFullscreenInteraction({
						keyboardTarget: view,
						requestRender: () => tui.requestRender(),
						mouseObserver: view.createMouseObserver(() => tui.requestRender()),
					});
					// A desktop client answers through the view's own completion.
					publishQuestionnaireAnswerHandle(_toolCallId, params.questions, complete, () => completed);
					container.addChild(new DynamicBorder((text: string) => theme.fg("accent", text)));
					container.addChild(view);
					container.addChild(new DynamicBorder((text: string) => theme.fg("accent", text)));
					return container;
				}, { blocked: { kind: "question", message: "Questionnaire awaiting input" } });
			}
			finally {
				pi.events.emit(ASK_USER_QUESTION_BLOCKED_EVENT, { active: false });
			}

			if (selection === undefined || selection.cancelled) {
				return {
					content: [{ type: "text", text: "User cancelled the questionnaire" }],
					details: { cancelled: true },
				};
			}
			captureAnswers(selection.answers);
			return {
				content: [{ type: "text", text: answersText(selection.answers) }],
				details: { answers: selection.answers },
			};
		},
		renderCall(args: QuestionParams, theme) {
			const questions = Array.isArray(args.questions) ? args.questions : [];
			const summary = truncate(questions.map((question, index) => callSummary(question, index)).join(" "), CALL_SUMMARY_LIMIT);
			return new Text(
				theme.fg("toolTitle", theme.bold("ask_user_question ")) +
				theme.fg("muted", summary),
				0,
				0,
			);
		},
		renderResult(result, _options, theme) {
			const details = result.details as QuestionnaireDetails | undefined;
			if (details?.cancelled === true) return new Text(theme.fg("warning", "Cancelled"), 0, 0);
			const answers = Array.isArray(details?.answers) ? details.answers : [];
			if (answers.length === 0) return new Text(theme.fg("warning", "No answers"), 0, 0);
			const lines = answers.map((answer) => {
				if (answer.kind === "multi") return theme.fg("success", `✓ ${answer.question} — ${(answer.selected ?? []).join(", ")}`);
				if (answer.kind === "custom") return theme.fg("success", `✓ ${answer.question} — ${answerBody(answer)}`);
				return theme.fg("success", `✓ ${answer.question} — ${answer.answer ?? ""}`);
			});
			return new Text(lines.join("\n"), 0, 0);
		},
	});
}
