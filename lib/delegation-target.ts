import { isAbsolute, relative, sep } from "node:path";
import { nativeRootSpelling, type WorktreeResolver } from "./session-worktree-registry.ts";

// Recognize destination directives, not arbitrary file mentions or comparison
// paths. This is a mistake detector, not a parser for every possible prompt.
const rootLabel = /^(?:target\s+)?(?:workspace(?:_root)?|worktree|repo(?:sitory)?(?:_root)?)\s*[:=]\s*/i;
const directoryLabel = /^(?:cwd|working directory)\s*[:=]\s*/i;
const imperative = /^(?:cd|(?:work|run|operate|implement|make changes)\s+(?:only\s+)?(?:in|from|at))\s+/i;
const namedRoot = /^(?:the\s+)?(?:worktree|workspace|repo(?:sitory)?)\s+(?:at\s+)?/i;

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
	const unquoted = value.split(/[,;]/, 1)[0].trim().replace(/\.$/, "");
	const ambiguous = !name && !quoted && !!root && /^repo(?:sitory)?\s*:/i.test(root[0]) && /\s/.test(unquoted);
	const path = nativeRootSpelling(quoted?.[2] ?? unquoted);
	if (isAbsolute(path)) return { path, ambiguous, root: !!(root || name) };
}

export function requireDelegationSelector(cwd: string, resolveWorktree: WorktreeResolver, ...instructions: (string | undefined)[]): "confirm-inheritance" | undefined {
	let ambiguous = false;
	let parent: string | undefined;
	for (const instruction of instructions) {
		if (!instruction) continue;
		for (const sentence of instruction.split(/\r?\n|[.!?;]\s+/)) {
			const target = destination(sentence);
			if (!target) continue;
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
