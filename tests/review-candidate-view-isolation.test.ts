// S1 (odd/tasks/rdd-root-causes.md): the candidate view is an isolated shared-object clone,
// never a linked worktree of the contributor repository (#3374, #670, #1619, #3683).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CandidateViewError, CandidateViewRegistry } from "../lib/review-candidate-view.ts";

function git(cwd: string, ...arguments_: string[]): string {
	return execFileSync("git", arguments_, { cwd, encoding: "utf8" }).trim();
}

function commit(cwd: string, message: string): void {
	git(cwd, "-c", "user.name=Candidate Test", "-c", "user.email=candidate@example.invalid", "commit", "-q", "-m", message);
}

function scratch(t: test.TestContext, prefix: string): string {
	const path = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
	t.after(() => {
		if (process.platform !== "win32") execFileSync("chmod", ["-R", "u+rwx", path]);
		rmSync(path, { recursive: true, force: true });
	});
	return path;
}

function repository(t: test.TestContext): string {
	const cwd = scratch(t, "gentle-pi-candidate-isolation-");
	git(cwd, "init", "-q", "-b", "main");
	writeFileSync(join(cwd, "tracked.txt"), "base\n");
	git(cwd, "add", "tracked.txt");
	commit(cwd, "base");
	return cwd;
}

// Everything the contributor repository owns that a candidate view must never change.
function sourceState(cwd: string): Record<string, string> {
	const dotGit = join(cwd, ".git");
	return {
		refs: git(cwd, "for-each-ref", "--format=%(refname) %(objectname)"),
		head: readFileSync(join(dotGit, "HEAD"), "utf8"),
		config: readFileSync(join(dotGit, "config"), "utf8"),
		index: readFileSync(join(dotGit, "index")).toString("base64"),
		worktrees: git(cwd, "worktree", "list", "--porcelain"),
		admin: existsSync(join(dotGit, "worktrees")) ? readdirSync(join(dotGit, "worktrees")).join(",") : "",
	};
}

test("S1: a candidate view is an isolated shared-object clone and leaves source refs, config, index and worktree list unchanged", (t) => {
	const cwd = repository(t);
	writeFileSync(join(cwd, "tracked.txt"), "candidate\n");
	writeFileSync(join(cwd, "added.txt"), "added\n");
	const before = sourceState(cwd);
	const registry = new CandidateViewRegistry();
	const view = registry.create({ contributorRoot: cwd });
	try {
		assert.deepEqual(sourceState(cwd), before, "creating the view changed the contributor repository");
		const metadata = lstatSync(join(view.root, ".git"));
		assert.equal(metadata.isDirectory() && !metadata.isSymbolicLink(), true, "the view owns its Git directory");
		assert.equal(realpathSync(git(view.root, "rev-parse", "--absolute-git-dir")), realpathSync(join(view.root, ".git")));
		assert.equal(realpathSync(readFileSync(join(view.root, ".git", "objects", "info", "alternates"), "utf8").trim()), realpathSync(join(cwd, ".git", "objects")), "objects are read through alternates");
		assert.equal(readFileSync(join(view.root, "tracked.txt"), "utf8"), "candidate\n");
		assert.equal(readFileSync(join(view.root, "added.txt"), "utf8"), "added\n");
		assert.doesNotThrow(() => view.verify());
		// A prune in the contributor repository (Git maintenance, another tool) cannot reach the view.
		git(cwd, "worktree", "prune", "--expire=now");
		assert.doesNotThrow(() => view.verify());
	} finally {
		view.cleanup();
	}
	assert.equal(existsSync(view.root), false);
	assert.equal(existsSync(`${view.root}.owner.json`), false);
	assert.deepEqual(sourceState(cwd), before, "cleaning up the view changed the contributor repository");
});

test("#3374: a view left broken after a reviewer failure is replaced by the next START for the same lineage instead of looping", (t) => {
	const cwd = repository(t);
	writeFileSync(join(cwd, "tracked.txt"), "candidate\n");
	const registry = new CandidateViewRegistry();
	t.after(() => registry.cleanupAll());
	const first = registry.createOrReuse({ contributorRoot: cwd, replayKey: "start-1" });
	registry.bindCurrent({ token: first.token, lineageId: "review-dangling", selectedLenses: ["review-risk"] });
	assert.equal(existsSync(join(cwd, ".git", "worktrees")), false, "nothing is registered in the source .git/worktrees");
	// The reviewer failure leaves the bound view unusable: its Git metadata is gone.
	chmodSync(first.root, 0o755);
	renameSync(join(first.root, ".git"), join(first.root, ".git-lost"));
	assert.throws(() => first.verify(), CandidateViewError);
	// The following inspect/start re-materializes the same frozen candidate for the same lineage.
	const second = registry.createOrReuse({ contributorRoot: cwd, replayKey: "start-2" });
	assert.doesNotThrow(() => registry.bindCurrent({ token: second.token, lineageId: "review-dangling", selectedLenses: ["review-risk"] }));
	const [current] = registry.resolveCurrentForLenses(["review-risk"], cwd);
	assert.equal(current?.root, second.root);
	assert.equal(current?.candidateTree, first.candidateTree);
	assert.equal(existsSync(first.root), false, "the broken view is swept");
	assert.equal(existsSync(`${first.root}.owner.json`), false);
	registry.cleanupTerminal("review-dangling", "approved", cwd);
	assert.equal(existsSync(second.root), false);
});

test("#670: committed symlinks are reproduced as links in the candidate view", (t) => {
	const cwd = repository(t);
	try { symlinkSync("tracked.txt", join(cwd, "file-link")); } catch { t.skip("native symlink creation unavailable for fixture"); return; }
	const base = git(cwd, "rev-parse", "HEAD");
	mkdirSync(join(cwd, "skills", "mastra"), { recursive: true });
	writeFileSync(join(cwd, "skills", "mastra", "SKILL.md"), "skill\n");
	mkdirSync(join(cwd, ".claude", "skills"), { recursive: true });
	symlinkSync(process.platform === "win32" ? "..\\..\\skills\\mastra" : "../../skills/mastra", join(cwd, ".claude", "skills", "mastra"), "dir");
	git(cwd, "add", "-A");
	commit(cwd, "committed symlinks");
	const before = sourceState(cwd);
	const view = new CandidateViewRegistry().create({ contributorRoot: cwd, baseRef: base, committedOnly: true });
	try {
		assert.equal(lstatSync(join(view.root, "file-link")).isSymbolicLink(), true);
		assert.equal(readlinkSync(join(view.root, "file-link")), "tracked.txt");
		const directoryLink = join(view.root, ".claude", "skills", "mastra");
		assert.equal(lstatSync(directoryLink).isSymbolicLink(), true);
		assert.equal(readlinkSync(directoryLink).replaceAll("\\", "/"), "../../skills/mastra");
		assert.equal(readFileSync(join(directoryLink, "SKILL.md"), "utf8"), "skill\n");
		assert.equal(view.modes["file-link"], "120000");
		assert.doesNotThrow(() => view.verify());
		assert.deepEqual(sourceState(cwd), before);
	} finally {
		view.cleanup();
	}
	assert.deepEqual(sourceState(cwd), before);
});

test("#1619/#3683: a source checkout filter cannot fail checkout-index; the view holds the frozen blob bytes", (t) => {
	const cwd = repository(t);
	const base = git(cwd, "rev-parse", "HEAD");
	// A required smudge filter that always fails: the source's own checkouts would fail on it.
	git(cwd, "config", "filter.broken.clean", "cat");
	git(cwd, "config", "filter.broken.smudge", "false");
	git(cwd, "config", "filter.broken.required", "true");
	writeFileSync(join(cwd, ".gitattributes"), "*.data filter=broken\n");
	writeFileSync(join(cwd, "payload.data"), "frozen bytes\n");
	git(cwd, "add", ".gitattributes", "payload.data");
	commit(cwd, "filtered payload");
	const before = sourceState(cwd);
	const view = new CandidateViewRegistry().create({ contributorRoot: cwd, baseRef: base, committedOnly: true });
	try {
		assert.equal(readFileSync(join(view.root, "payload.data"), "utf8"), "frozen bytes\n");
		assert.doesNotThrow(() => view.verify());
	} finally {
		view.cleanup();
	}
	assert.deepEqual(sourceState(cwd), before);
});

test("#1619/#3683: a real checkout-index failure reports Git's sanitized stderr", { skip: process.platform === "win32" }, (t) => {
	const cwd = repository(t);
	const base = git(cwd, "rev-parse", "HEAD");
	// A path component past NAME_MAX: Git stores it, the filesystem cannot create it.
	const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd, input: "long\n", encoding: "utf8" }).trim();
	git(cwd, "update-index", "--add", "--cacheinfo", `100644,${blob},${"n".repeat(300)}.txt`);
	commit(cwd, "unmaterializable path");
	let failure: unknown;
	try { new CandidateViewRegistry().create({ contributorRoot: cwd, baseRef: base, committedOnly: true }); } catch (error) { failure = error; }
	assert.ok(failure instanceof CandidateViewError);
	assert.equal(failure.reason, "candidate-view-git-failure");
	assert.equal(failure.message, "candidate-view Git command checkout-index failed; inspect the candidate state before any new START");
	const diagnostics = failure.diagnostics as { git_subcommand?: string; stderr?: string; exit_status?: number; signal?: string };
	assert.equal(diagnostics.git_subcommand, "checkout-index");
	assert.ok(typeof diagnostics.exit_status === "number" && diagnostics.exit_status > 0, "Git's exit status is reported");
	assert.equal(diagnostics.signal, undefined);
	assert.match(diagnostics.stderr ?? "", /(?:File|file) ?name too long/);
	assert.equal((diagnostics.stderr ?? "").includes(cwd), false, "stderr must not expose local paths");
	const parent = join(cwd, ".git", "gentle-ai", "candidate-views");
	assert.deepEqual(readdirSync(parent), [], "the failed view and its marker are removed");
	assert.equal(existsSync(join(cwd, ".git", "worktrees")), false);
});

test("#1619: a Git process killed by a signal reports the signal, and unsafe exit facts are dropped", (t) => {
	const cwd = repository(t);
	let failure: unknown;
	try {
		new CandidateViewRegistry((file, arguments_, options) => {
			if (arguments_[0] === "checkout-index") throw Object.assign(new Error("Command failed"), { status: null, signal: "SIGSEGV", stderr: Buffer.from("") });
			return execFileSync(file, arguments_, options);
		}).create({ contributorRoot: cwd });
	} catch (error) { failure = error; }
	assert.ok(failure instanceof CandidateViewError);
	const diagnostics = failure.diagnostics as { exit_status?: number; signal?: string; stderr?: string };
	assert.equal(diagnostics.signal, "SIGSEGV");
	assert.equal(diagnostics.exit_status, undefined);
	assert.equal(diagnostics.stderr, undefined);
	const base = failure.diagnostics as unknown as Record<string, unknown>;
	const forged = new CandidateViewError("forged", "candidate-view-git-failure", { ...base, exit_status: -1, signal: "SIGSEGV; rm -rf /" } as never);
	assert.equal((forged.diagnostics as unknown as Record<string, unknown>).exit_status, undefined);
	assert.equal((forged.diagnostics as unknown as Record<string, unknown>).signal, undefined);
	const timeout = new CandidateViewError("forged", "candidate-view-timeout", { ...base, category: "timeout", message: `candidate-view Git command checkout-index timed out after ${base.timeout_ms}ms; inspect the candidate state before any new START`, exit_status: 1, signal: "SIGTERM" } as never);
	assert.equal((timeout.diagnostics as unknown as Record<string, unknown>).category, "timeout");
	assert.equal((timeout.diagnostics as unknown as Record<string, unknown>).exit_status, undefined, "exit facts belong to git-failure only");
	assert.equal((timeout.diagnostics as unknown as Record<string, unknown>).signal, undefined);
});

test("S1: one-time cleanup prunes leftover candidate-view worktrees from older versions and never other worktrees", { skip: process.platform === "win32" }, (t) => {
	// The host provenance of this machine, taken from a marker the current version writes in
	// another repository, so the one-time cleanup of the fixture repository has not run yet.
	const probe = new CandidateViewRegistry().create({ contributorRoot: repository(t) });
	const host = JSON.parse(readFileSync(`${probe.root}.owner.json`, "utf8")).host as string | null;
	probe.cleanup();
	if (host === null) { t.skip("no local boot provenance; dead owners cannot be proven"); return; }
	const cwd = repository(t);
	const commonDir = realpathSync(join(cwd, ".git"));
	const parent = join(commonDir, "gentle-ai", "candidate-views");
	mkdirSync(parent, { recursive: true, mode: 0o700 });
	chmodSync(join(commonDir, "gentle-ai"), 0o700);
	const legacy = (pid: number): string => {
		const uuid = randomUUID(), root = join(parent, uuid);
		git(cwd, "worktree", "add", "-q", "--detach", "--no-checkout", root, "HEAD");
		writeFileSync(`${root}.owner.json`, JSON.stringify({ version: 1, uuid, token: randomUUID(), pid, host, root, commonDir }), { mode: 0o600 });
		return root;
	};
	const deadPid = 2147483000;
	const registeredDead = legacy(deadPid);
	const missingDirectory = legacy(deadPid);
	const away = scratch(t, "gentle-pi-candidate-moved-");
	renameSync(missingDirectory, join(away, "moved"));
	const dangling = legacy(deadPid);
	rmSync(join(commonDir, "worktrees", dangling.split("/").at(-1)!), { recursive: true, force: true });
	const live = legacy(process.pid);
	const userWorktree = join(scratch(t, "gentle-pi-user-worktree-"), "wt");
	git(cwd, "worktree", "add", "-q", "--detach", userWorktree, "HEAD");
	const userStale = join(scratch(t, "gentle-pi-user-stale-"), "wt");
	git(cwd, "worktree", "add", "-q", "--detach", userStale, "HEAD");
	renameSync(userStale, `${userStale}-moved`);
	t.mock.method(process, "kill", (pid: number) => {
		if (pid === deadPid) throw Object.assign(new Error("fixture probe"), { code: "ESRCH" });
		return true;
	});
	new CandidateViewRegistry().sweepOrphans(cwd);
	const listed = git(cwd, "worktree", "list", "--porcelain");
	for (const root of [registeredDead, missingDirectory, dangling]) assert.equal(listed.includes(root), false, `${root} is still registered`);
	assert.equal(existsSync(registeredDead), false);
	assert.equal(existsSync(dangling), false, "a dangling legacy view of a dead owner is swept");
	assert.equal(existsSync(`${registeredDead}.owner.json`), false);
	assert.equal(existsSync(`${dangling}.owner.json`), false);
	assert.equal(listed.includes(live), true, "a live owner's legacy view is preserved");
	assert.equal(existsSync(live), true);
	assert.equal(listed.includes(realpathSync(userWorktree)), true, "a user worktree is never touched");
	assert.equal(listed.includes(userStale), true, "a user's stale worktree is never pruned");
	git(cwd, "worktree", "remove", "--force", live);
});
