import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export const MAX_NESTED_REPOSITORIES = 16;

// Lists the Git repositories exactly one level below `dir`, sorted by name.
// Filesystem only: no Git runs. A `.git` directory or file marks a repository;
// symlinks, dot-directories and node_modules are never entered.
// Whether `dir` or one of its ancestors holds a `.git` directory or file.
// Filesystem only, so it is cheap enough for every changes refresh.
export function isInsideGitRepository(dir: string): boolean {
	for (let current = resolve(dir); ; current = dirname(current)) {
		try { lstatSync(join(current, ".git")); return true; } catch { /* Keep walking up. */ }
		if (dirname(current) === current) return false;
	}
}

export function discoverNestedRepositoryRoots(dir: string, { maxRepos = MAX_NESTED_REPOSITORIES }: { maxRepos?: number } = {}): string[] {
	let names: string[];
	try { names = readdirSync(dir).sort(); } catch { return []; }
	const roots: string[] = [];
	for (const name of names) {
		if (roots.length >= maxRepos) break;
		if (name.startsWith(".") || name === "node_modules") continue;
		const child = join(dir, name);
		try {
			if (!lstatSync(child).isDirectory()) continue;
			lstatSync(join(child, ".git"));
			roots.push(realpathSync(child));
		} catch { continue; }
	}
	return roots;
}
