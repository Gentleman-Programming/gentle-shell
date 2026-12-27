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
	// A labeled path may contain spaces even when the author omitted quotes.
	const unquoted = value.split(/[,;]/, 1)[0].trim().replace(/\.$/, "");
	const path = nativeRootSpelling(quoted?.[2] ?? unquoted);
	if (isAbsolute(path)) return { path, root: !!(root || name), quoted: !!quoted };
}

export function requireDelegationSelector(cwd: string, resolveWorktree: WorktreeResolver, ...instructions: (string | undefined)[]): void {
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
			// Without quotes, what follows the parent's own path is prose or shell.
			if (!target.quoted && /^[\\/]?\s/.test(target.path.slice(parent.length)) && !relative(parent, target.path.slice(0, parent.length))) continue;
			// A subdirectory may be local unless explicitly named as another root.
			if (target.root || delta === ".." || delta.startsWith(`..${sep}`) || isAbsolute(delta)) {
				throw new Error("The task names a different workspace. Set workspace_root for a linked worktree or repository_root for an independent repository (interactive consent required).");
			}
		}
	}
}
