import { lstatSync, readdirSync, realpathSync, type Dirent } from "node:fs";
import { dirname, join, resolve } from "node:path";

export const MAX_NESTED_REPOSITORIES = 16;
// The changes view refreshes every few seconds; discovery reruns at most this often.
export const NESTED_DISCOVERY_TTL_MS = 5_000;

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
	let entries: Dirent[];
	// One directory read: entry types come with it, so ordinary children cost no
	// extra syscall, and a symlink is never a directory here.
	try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return []; }
	entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	const roots: string[] = [];
	for (const entry of entries) {
		if (roots.length >= maxRepos) break;
		if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name === "node_modules") continue;
		const child = join(dir, entry.name);
		try {
			lstatSync(join(child, ".git"));
			roots.push(realpathSync(child));
		} catch { continue; }
	}
	return roots;
}
