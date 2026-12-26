import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { resolveCanonicalGitRepositoryIdentity, type GitCommandOptions } from "../lib/review-session-identity.ts";

test("a repository identity is shared by the worktrees of one clone and by no other repository", async (t) => {
	const scratch = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-repository-identity-")));
	t.after(() => rmSync(scratch, { recursive: true, force: true }));
	const [root, sibling, other] = ["root", "sibling", "other"].map((name) => join(scratch, name)) as [string, string, string];
	for (const cwd of [root, other]) execFileSync("git", ["init", "-q", "-b", "main", cwd], { stdio: "ignore" });
	execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "base"], { cwd: root, stdio: "ignore" });
	execFileSync("git", ["worktree", "add", "-q", "--detach", sibling, "HEAD"], { cwd: root, stdio: "ignore" });
	const identity = await resolveCanonicalGitRepositoryIdentity(root);
	assert.match(identity ?? "", /^sha256:[0-9a-f]{64}$/);
	assert.equal(await resolveCanonicalGitRepositoryIdentity(sibling), identity);
	assert.notEqual(await resolveCanonicalGitRepositoryIdentity(other), identity);
	assert.equal(await resolveCanonicalGitRepositoryIdentity(scratch), undefined);
});

test("the identity lookup hides its Windows child process", async () => {
	const calls: Array<{ command: string; options: GitCommandOptions }> = [];
	await resolveCanonicalGitRepositoryIdentity(tmpdir(), async (command, _args, options) => { calls.push({ command, options }); return { stdout: ".\n" }; });
	assert.deepEqual(calls.map(({ command, options }) => [command, options.windowsHide]), [["git", true]]);
});
