import { isAbsolute, relative, sep } from "node:path";
import { nativeRootSpelling, type WorktreeResolver } from "./session-worktree-registry.ts";

// Recognize destination directives, not arbitrary file mentions or comparison
// paths. This is a mistake detector, not a parser for every possible prompt.
const rootLabel = /^(?:target\s+)?(?:workspace(?:_root)?|worktree|repo(?:sitory)?(?:_root)?)\s*[:=]\s*/i;
const directoryLabel = /^(?:cwd|working directory)\s*[:=]\s*/i;
const imperative = /^(?:cd|(?:work|run|operate|implement|make changes)\s+(?:only\s+)?(?:in|from|at))\s+/i;
const namedRoot = /^(?:the\s+)?(?:worktree|workspace|repo(?:sitory)?)\s+(?:at\s+)?/i;

// Directives start a line or follow a separator. Commas are soft separators;
// semicolons and sentence ends also terminate ambiguous inline spans.
const hardBoundary = /;|[.!?](?=\s)/;
const clauseBoundary = new RegExp(`,|${hardBoundary.source}`);
const openingMark = /(?<![\p{N}/])(["`]|(?<!\p{L})'|(?<=\br)')(?![.!?;](?:\s|$))/iu;
const clauseToken = new RegExp(`${openingMark.source}|${clauseBoundary.source}`, "giu");

function numericOpener(text: string, start: number, mark: string) {
	return mark === "'" && /^\p{N}/u.test(text.slice(start, start + 2));
}

// A standalone quote token or a word-leading apostrophe can be
// punctuation. Neither can open a literal across a hard boundary.
function literalEnd(text: string, start: number, mark: string, exhausted: Map<string, number>): number | undefined {
	const standalone = mark !== "`" && (start === 1 || /\s/.test(text[start - 2])) && /\s/.test(text[start]);
	const inlineOnly = standalone || mark === "'";
	const windowsPath = /^(?:[A-Za-z]:\\|\\\\)/.test(text.slice(start, start + 3));
	// Remaining length stays comparable when destinations slices off a clause.
	// Keep inline scans separate: other quotes can span a sentence boundary.
	const key = inlineOnly ? "inline" + mark : mark;
	if (!windowsPath && text.length - start > (exhausted.get(key) ?? Infinity)) return;
	for (let i = start; i < text.length; i++) {
		if (inlineOnly && text.slice(i, i + 2).search(hardBoundary) === 0) {
			if (!windowsPath) exhausted.set(key, text.length - i);
			return;
		}
		if (!windowsPath && text[i] === "\\" && (text[i + 1] === mark || text[i + 1] === "\\")) {
			i++;
			continue;
		}
		if (text[i] !== mark) continue;
		const before = text[i - 1];
		const after = text[i + 1];
		// A second numeric opener is not a closing delimiter.
		if (/[\s([{=:]/.test(before) && numericOpener(text, i + 1, mark)) return;
		if (mark === "'" && /\p{L}/u.test(before) && /\p{L}/u.test(after ?? "")) continue;
		// Don't pair a stray mark with the start of another argument.
		// Recognize the argument boundary, not a list of string prefixes.
		let word = i;
		while (word > start && /\w/.test(text[word - 1])) word--;
		const argument = /[\s=:]/.test(before) || /[([{]/.test(text[word - 1]);
		const midToken = /\s/.test(text[start]) && /[\p{L}\p{N}_/]/u.test(after ?? "");
		if ((argument || midToken) && after) {
			const next = text.indexOf(mark, i + 1);
			// A closing mark after padding or punctuation can precede another quotation.
			// A lone later closer instead belongs to a competing argument.
			if (next !== -1 && !(/[\s([{=:]/.test(before) && /[\s,;.!?]/.test(after)
				&& /[\s([{=:]/.test(text[next - 1]) && text.includes(mark, next + 1))) return;
		}
		return i + 1;
	}
	// Windows paths use different backslash rules and must still be checked.
	if (!windowsPath) exhausted.set(key, 0);
}

function nextBoundary(text: string, start: number, exhausted: Map<string, number>) {
	clauseToken.lastIndex = start;
	for (let token; (token = clauseToken.exec(text));) {
		const mark = token[1];
		if (!mark) return token.index;
		// An escaped mark cannot open a literal. In particular, don't rescan
		// the remaining suffix for every escaped mark after an unmatched opener.
		let slash = token.index;
		while (slash > start && text[slash - 1] === "\\") slash--;
		if ((token.index - slash) % 2 !== 0) continue;
		const end = literalEnd(text, clauseToken.lastIndex, mark, exhausted);
		if (end !== undefined) clauseToken.lastIndex = end;
	}
	return -1;
}

function* instructionTargets(instruction: string) {
	for (const line of instruction.split(/\r?\n/)) yield* destinations(line);
}

function* destinations(sentence: string) {
	const exhausted = new Map<string, number>();
	let afterProseComma = false;
	while (sentence) {
		const clause = destination(sentence);
		// A trailing comparison label in ordinary prose was never a destination.
		// Still inspect every following clause for an explicit directive.
		if (clause?.target && !(afterProseComma && clause.target.ambiguous)) yield clause.target;
		// A quoted path can contain a delimiter. Resume scanning after its closing quote.
		const start = clause?.quotedEnd ?? 0;
		const separator = nextBoundary(sentence, start, exhausted);
		if (separator < 0) return;
		afterProseComma = !clause?.target && sentence[separator] === "," && !!sentence.slice(0, separator).trim();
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
		target: isAbsolute(path) ? { path, ambiguous, quoted: !!quoted, root: !!(root || name) } : undefined,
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
			// Without quotes, what follows the parent's own path is prose or shell.
			if (!target.quoted && /^[\\/]?\s/.test(target.path.slice(parent.length)) && !relative(parent, target.path.slice(0, parent.length))) continue;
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
