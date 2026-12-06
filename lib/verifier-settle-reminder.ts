import { isDevelopmentSurface } from "./bounded-writer-admission.ts";
import { declaredHighRiskItem, isVerifierLaunch } from "./verifier-admission.ts";

// odd/tasks/verifier-settle-reminder.md (#2652): verifier admission only gates a launch that happens, so a run could
// declare `Risk: item N` in its final message and settle without ever attempting the independent verifier. At settle,
// such a primary run gets one visible reminder and one continuation; the declaration uses the admission grammar and
// any `gentle-ai-verify` launch attempt in the same user prompt, admitted or rejected, counts as an attempt.
export const VERIFIER_SETTLE_REMINDER_TYPE = "gentle-pi.verifier-settle-reminder";

export function verifierSettleReminderText(item: number): string {
	return `Verification reminder: your final message declares \`Risk: item ${item}\`, but no independent verifier was launched for this prompt. Now launch \`gentle-ai-verify\` with the \`Risk: item ${item}\` line in its \`task\`. A user's visual or manual approval does not replace technical verification. If verification is unavailable, report the missing proof and do not claim the change complete.`;
}

// gentle-shell#3697: the reminder also triggers on what the run did. A prompt that wrote
// a source file and settles without any `Risk:` line gets one visible reminder asking for it, on its own budget.
export const RISK_LINE_REMINDER_TEXT = "This prompt changed source files, but your final message has no `Risk:` line. Add one line: `Risk: item N (reason)` if a Task Size high-risk item applies, or `Risk: none`.";

// A `Risk:` line of any value (`Risk: item N`, `Risk: none`), tolerating list markers and Markdown emphasis.
const RISK_LINE = /^[ \t]*(?:(?:[-*+]|\d+[.)])[ \t]+)*(?:\*\*|__|\*|_)?Risk(?:\*\*|__|\*|_)?[ \t]*:/im;

export function hasRiskLine(finalText: string): boolean {
	return RISK_LINE.test(finalText);
}

// The text of the last assistant message, or undefined when the run has none.
export function finalAssistantText(messages: readonly unknown[]): string | undefined {
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		const message = messages[index];
		if (!message || typeof message !== "object" || (message as { role?: unknown }).role !== "assistant") continue;
		const content = (message as { content?: unknown }).content;
		if (typeof content === "string") return content;
		if (!Array.isArray(content)) return undefined;
		return content
			.filter((part): part is { type: "text"; text: string } => !!part && typeof part === "object" && part.type === "text" && typeof part.text === "string")
			.map(part => part.text)
			.join("");
	}
	return undefined;
}

interface PromptState {
	verifierAttempted: boolean;
	reminded: boolean;
	sourceWritten: boolean;
	riskLineReminded: boolean;
}

const freshPrompt = (): PromptState => ({ verifierAttempted: false, reminded: false, sourceWritten: false, riskLineReminded: false });

// Per session, the state of the current user prompt. A continuation starts a new agent run within the same prompt, so
// only a new user prompt resets it; that is what keeps the reminder to one per prompt.
export function createVerifierSettleReminders<K>() {
	const prompts = new Map<K, PromptState>();
	const state = (key: K): PromptState => {
		let current = prompts.get(key);
		if (!current) {
			current = freshPrompt();
			prompts.set(key, current);
		}
		return current;
	};
	return {
		userPrompt(key: K): void {
			prompts.set(key, freshPrompt());
		},
		// Record before admission runs, so a rejected launch still counts as attempted.
		toolCall(key: K, toolName: string, input: unknown): void {
			if (toolName === "subagent_run" && isVerifierLaunch(input)) state(key).verifierAttempted = true;
		},
		// Record a successful write by the primary session; `relativePath` is relative to the session cwd.
		recordWrite(key: K, relativePath: string): void {
			if (isDevelopmentSurface(relativePath)) state(key).sourceWritten = true;
		},
		// The reminder to append at this settle, or undefined when none is due. The verifier reminder and the Risk-line
		// reminder have separate once-per-prompt budgets; the verifier reminder is due first.
		beforeSettle(key: K, finalText: string | undefined): string | undefined {
			const current = state(key);
			if (finalText === undefined) return undefined;
			if (!current.reminded && !current.verifierAttempted) {
				const item = declaredHighRiskItem(finalText);
				if (item !== undefined) {
					current.reminded = true;
					return verifierSettleReminderText(item);
				}
			}
			if (current.sourceWritten && !current.riskLineReminded && !hasRiskLine(finalText)) {
				current.riskLineReminded = true;
				return RISK_LINE_REMINDER_TEXT;
			}
			return undefined;
		},
	};
}
