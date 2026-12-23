import { isAbsolute, relative, sep } from "node:path";
import { nativeRootSpelling, type WorktreeResolver } from "./session-worktree-registry.ts";

// Recognize destination directives, not arbitrary file mentions or comparison
// paths. This is a mistake detector, not a parser for every possible prompt.
const rootLabel = /^(?:target\s+)?(?:workspace(?:_root)?|worktree|repo(?:sitory)?(?:_root)?)\s*[:=]\s*/i;
const directoryLabel = /^(?:cwd|working directory)\s*[:=]\s*/i;
const imperative = /^(?:cd|(?:work|run|operate|implement|make changes)\s+(?:only\s+)?(?:in|from|at))\s+/i;
const namedRoot = /^(?:the\s+)?(?:worktree|workspace|repo(?:sitory)?)\s+(?:at\s+)?/i;

const clauseBoundary = /[,;]|[.!?](?=\s)/;

function nextBoundary(text: string, start: number) {
	// Skip complete quoted examples, but don't let an unmatched quote or a
	// contraction hide the next instruction.
	const tokens = /(["'`])|[,;]|[.!?](?=\s)/g;
	tokens.lastIndex = start;
	for (let token; (token = tokens.exec(text));) {
		const mark = token[1];
		if (!mark) return token.index;
		if (mark === "'" && token.index > 0 && /[\p{L}\p{N}]/u.test(text[token.index - 1]!)) continue;
		const end = text.indexOf(mark, tokens.lastIndex);
		if (end !== -1) tokens.lastIndex = end + 1;
	}
	return -1;
}

function* instructionTargets(instruction: string) {
	for (const line of instruction.split(/\r?\n/)) yield* destinations(line);
}

function* destinations(sentence: string) {
	let afterProseComma = false;
	while (sentence) {
		const clause = destination(sentence);
		// A trailing comparison label in ordinary prose was never a destination.
		// Still inspect every following clause for an explicit directive.
		if (clause?.target && !(afterProseComma && clause.target.ambiguous)) yield clause.target;
		// A quoted path can contain a delimiter. Resume scanning after its closing quote.
		const start = clause?.quotedEnd ?? 0;
		const separator = nextBoundary(sentence, start);
		if (separator < 0) return;
		afterProseComma = !clause && sentence[separator] === "," && !!sentence.slice(0, separator).trim();
		sentence = sentence.slice(separator + 1);
	}
}

function destination(sentence: string) {
	const directive = sentence.trimStart().replace(/^(?:[-*]\s+)?(?:please\s+)?/i, "");
	const root = rootLabel.exec(directive);
	const prefix = root ?? directoryLabel.exec(directive) ?? imperative.exec(directive);
	if (!prefix) return;
	const argument = directive.slice(prefix[0].length);
	const name = namedRoot.exec(argument);
	const value = argument.slice(name?.[0].length ?? 0);
	const quoted = /^(["'`])(.+?)\1/.exec(value);
	// Without quotes, a path with spaces and a reference with trailing prose
	// are indistinguishable. Never probe the candidate to guess which it is.
	const unquoted = quoted ? "" : value.split(clauseBoundary, 1)[0].trim().replace(/\.$/, "");
	const ambiguous = !name && !quoted && !!root && /^repo(?:sitory)?\s*:/i.test(root[0]) && /\s/.test(unquoted);
	const path = nativeRootSpelling(quoted?.[2] ?? unquoted);
	return {
		quotedEnd: quoted ? sentence.length - value.length + quoted[0].length : 0,
		target: isAbsolute(path) ? { path, ambiguous, root: !!(root || name) } : undefined,
	};
}

export function requireDelegationSelector(cwd: string, resolveWorktree: WorktreeResolver, ...instructions: (string | undefined)[]): "confirm-inheritance" | undefined {
	let ambiguous = false;
	let parent: string | undefined;
	for (const instruction of instructions) {
		if (!instruction) continue;
		for (const target of instructionTargets(instruction)) {
			// Never probe an untrusted path (including UNC shares) or use prose as
			// authority to launch. Explicit selectors still go through Git and consent.
			parent ??= resolveWorktree(cwd, cwd)?.root ?? cwd;
			const delta = relative(parent, target.path);
			if (!delta) continue;
			if (target.ambiguous) {
				ambiguous = true;
				continue;
			}
			// A subdirectory may be local unless explicitly named as another root.
			if (target.root || delta === ".." || delta.startsWith(`..${sep}`) || isAbsolute(delta)) {
				throw new Error("The task names a different workspace. Set workspace_root for a linked worktree or repository_root for an independent repository (interactive consent required).");
			}
		}
	}
	return ambiguous ? "confirm-inheritance" : undefined;
}
