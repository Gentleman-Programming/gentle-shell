import { namesExistingFeatureDocumentTask } from "./bounded-writer-admission.ts";
import { contextBackstopReached, type MeasuredContext } from "./context-backstop.ts";

// odd/tasks/verifier-admission.md: the Verification rule reserves the independent verifier for a change that names a
// Task Size high-risk item, yet a bench run still launched it on a small, not high-risk task. In the primary session a
// verifier launch is admitted only when its task or context declares a named high-risk item, carries a task of an
// existing feature document (the same lines writer admission accepts), or the parent's measured context reaches the
// context backstop. The agent catalog has no generic verifier alias, so only `gentle-ai-verify` is gated.
export const VERIFIER_NAMES = ["gentle-ai-verify"];
// A declaration that starts a line (optionally as a list item) or a sentence (after `.`, `!` or `?` and a space) with
// `Risk:` whose first entry is `item N` with N in 1-6, for example `Risk: item 3 (shared parser)`, `- Risk: item 2,
// item 3 (reason)` or `... on top of ebf3f35. Risk: item 1 (migration)`. `Risk: none` and a mention inside a
// sentence ("Do not write Risk: item 3") do not start one. The capture is the first named item.
const HIGH_RISK_ITEM_LINE = /(?:^[ \t]*(?:[-*+][ \t]+)?|[.!?][ \t]+)Risk:[ \t]*item[ \t]+([1-6])(?!\d)/m;
export const VERIFIER_RISK_REJECTION =
	"An independent verifier runs only for a change that declares a named high-risk item (`Risk: item N` from the Task Size list in the task). A supported `Risk: item N` declaration starts a line (optionally after a list marker like `- `) or a sentence (after `.`, `!` or `?` and a space), for example `Risk: item 2 (authorization tokens)`; a declaration after another separator such as `; ` or `,` is not recognized. No supported `Risk: item N` declaration was recognized in the launch `task` or `context`: run its focused test and suite inline yourself now; do not retry the launch, and never add a Risk line or create a feature document only to get a verifier admitted.";

// gentle-shell#3721: a `Spec:` line that names an existing document but a task it does not contain points the verifier
// at work that cannot be verified; it gets its own rejection instead of the Risk one.
export const VERIFIER_SPEC_TASK_REJECTION =
	"The `Spec:` line names a task that its feature document does not contain, so the verifier would have no spec to check. Name a task the document lists (`Spec: odd/tasks/<feature>.md, T<n>`), or declare the change's high-risk item (`Risk: item N`); do not retry the same launch.";

// The first high-risk item a text declares with the admission grammar, or undefined when it declares none.
export function declaredHighRiskItem(text: string): number | undefined {
	const match = HIGH_RISK_ITEM_LINE.exec(text);
	return match ? Number(match[1]) : undefined;
}

export function isVerifierLaunch(input: unknown): input is Record<string, unknown> {
	if (!input || typeof input !== "object" || Array.isArray(input)) return false;
	const agent = (input as Record<string, unknown>).agent;
	return typeof agent === "string" && VERIFIER_NAMES.includes(agent);
}

export function rejectUnriskedVerifierLaunch(
	input: unknown,
	options: { root: string; contextUsage: MeasuredContext | undefined; env?: Readonly<Record<string, string | undefined>> },
): { block: true; reason: string } | undefined {
	if (!isVerifierLaunch(input)) return undefined;
	const values = [input.task, input.context];
	if (values.some(value => typeof value === "string" && HIGH_RISK_ITEM_LINE.test(value))) return undefined;
	if (namesExistingFeatureDocumentTask(values, options.root, { taskInDocument: true })) return undefined;
	if (contextBackstopReached(options.contextUsage, options.env)) return undefined;
	return { block: true, reason: namesExistingFeatureDocumentTask(values, options.root) ? VERIFIER_SPEC_TASK_REJECTION : VERIFIER_RISK_REJECTION };
}
