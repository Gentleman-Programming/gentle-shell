import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverNestedRepositoryRoots, isInsideGitRepository } from "../lib/nested-repository-roots.ts";

// An umbrella folder that is not a Git repository lists the repositories one
// level below it. Discovery is filesystem-only and never follows symlinks.

function umbrella(t: { after(fn: () => void): void }) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "gentle-nested-roots-")));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}
const repo = (dir: string, ...path: string[]) => { mkdirSync(join(dir, ...path, ".git"), { recursive: true }); return join(dir, ...path); };

test("finds repositories one level down, sorted by name", (t) => {
	const dir = umbrella(t);
	repo(dir, "frontend"); repo(dir, "backend");
	assert.deepEqual(discoverNestedRepositoryRoots(dir), [join(dir, "backend"), join(dir, "frontend")]);
});

test("a .git file (worktree or submodule form) counts as a repository", (t) => {
	const dir = umbrella(t);
	mkdirSync(join(dir, "linked"));
	writeFileSync(join(dir, "linked", ".git"), "gitdir: /elsewhere\n");
	assert.deepEqual(discoverNestedRepositoryRoots(dir), [join(dir, "linked")]);
});

test("ignores repositories two levels deep and plain folders", (t) => {
	const dir = umbrella(t);
	repo(dir, "group", "deep"); mkdirSync(join(dir, "plain"));
	assert.deepEqual(discoverNestedRepositoryRoots(dir), []);
});

test("skips dot-directories, node_modules and symlinks", (t) => {
	const dir = umbrella(t);
	repo(dir, ".hidden"); repo(dir, "node_modules");
	const outside = umbrella(t);
	repo(outside, "real");
	symlinkSync(join(outside, "real"), join(dir, "linked-repo"));
	mkdirSync(join(dir, "plain")); symlinkSync(join(dir, "plain"), join(dir, "linked-dir"));
	repo(dir, "kept");
	assert.deepEqual(discoverNestedRepositoryRoots(dir), [join(dir, "kept")]);
});

test("caps the result at 16 repositories, keeping the first by name", (t) => {
	const dir = umbrella(t);
	for (let i = 0; i < 20; i++) repo(dir, `r${String(i).padStart(2, "0")}`);
	const found = discoverNestedRepositoryRoots(dir);
	assert.equal(found.length, 16);
	assert.deepEqual(found, Array.from({ length: 16 }, (_, i) => join(dir, `r${String(i).padStart(2, "0")}`)));
	assert.equal(discoverNestedRepositoryRoots(dir, { maxRepos: 2 }).length, 2);
});

// The umbrella check runs on every changes refresh, so it reads the filesystem
// instead of spawning Git (the memoized resolver does not cache a miss).
test("isInsideGitRepository finds a .git in the directory or any ancestor", (t) => {
	const dir = umbrella(t);
	const backend = repo(dir, "backend");
	mkdirSync(join(backend, "src", "deep"), { recursive: true });
	assert.equal(isInsideGitRepository(dir), false, "an umbrella folder is not a repository");
	assert.equal(isInsideGitRepository(backend), true);
	assert.equal(isInsideGitRepository(join(backend, "src", "deep")), true, "a subdirectory of a repository");
	mkdirSync(join(dir, "plain"));
	writeFileSync(join(dir, "plain", ".git"), "gitdir: /elsewhere\n");
	assert.equal(isInsideGitRepository(join(dir, "plain")), true, "a .git file marks a worktree");
});

test("a missing or unreadable directory yields no repositories", (t) => {
	const dir = umbrella(t);
	assert.deepEqual(discoverNestedRepositoryRoots(join(dir, "missing")), []);
	writeFileSync(join(dir, "file"), "x");
	assert.deepEqual(discoverNestedRepositoryRoots(join(dir, "file")), []);
});
