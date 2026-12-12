import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { blockChildDestructiveCommand } from "../extensions/child-safety.ts";
import { __testing } from "../extensions/gentle-ai.ts";
import { recognizeDestructiveCommands } from "../lib/destructive-command-guard.ts";

// gentle-shell#1731 T16 (S5; L33-L34): in the after3 bench (B x4/x5) the first
// verify launch ran no probes because the handoff said only "read-only" and
// named no probe commands or isolated state, so every probe was reported
// unverified and the parent continued the task (~2 min per cell). Read-only now
// means no repository or git-state edits, and probes in a fresh scratch copy run
// on the first launch.
// T17 (S3; L33-L34): B x4 delegated a 1.2 min exploration and then the parent
// re-read the same 10 files; exploration is delegated only for a map the parent
// needs to decide or route.
// These are instruction-delivery contracts, not proof of model adherence.

const read = (relative: string): string => readFileSync(join(import.meta.dirname, "..", relative), "utf8");
const verify = read("assets/agents/gentle-ai-verify.md");
const verification = read("assets/orchestrator-verification.md");
let scratch: string;
let previousConfigHome: string | undefined;
before(() => {
	scratch = mkdtempSync(join(tmpdir(), "gentle-verify-first-"));
	previousConfigHome = process.env.GENTLE_PI_CONFIG_HOME;
	process.env.GENTLE_PI_CONFIG_HOME = join(scratch, "config");
});
after(() => {
	if (previousConfigHome === undefined) delete process.env.GENTLE_PI_CONFIG_HOME;
	else process.env.GENTLE_PI_CONFIG_HOME = previousConfigHome;
	if (scratch) rmSync(scratch, { recursive: true, force: true });
});

function containsAll(text: string, clauses: readonly string[], label: string): void {
	for (const clause of clauses) assert.ok(text.includes(clause), `${label} is missing: ${clause}`);
}

// Issue #1494: these pin prompt policy, not a runtime-enforced limit or model compliance.
test("S1: verifier makes one isolated preparation attempt before checks", () => {
	containsAll(verify, [
		"Make one isolated preparation attempt",
		// Cost-speed P8 B2: the verifier runs its evidence commands and probes, never the writer's reported suite.
		"If preparation succeeds, run your evidence commands and independent spec-derived probes",
	], "preparation bound");
});

test("S2: preparation failure reports a concrete blocker and exact unrun checks", () => {
	containsAll(verify, [
		"At a second failure, or at any missing or unavailable prerequisite of the preparation itself (network, space, permission), stop setup",
		"is not a setup prerequisite: when it is missing in the probe environment, report each check that needs it unverified",
		"Those toolchain locations are the user's own: no probe may install or download into them",
		"report one concrete setup blocker and the exact checks left unrun as unverified, not passed",
		"list every scratch directory you created by exact path",
	], "setup failure");
});

test("S3: setup failures do not trigger repair loops or automatic relaunch", () => {
	containsAll(verify, [
		"When it fails on a deterministic error in a command or environment you constructed (a wrong flag, conflicting config, a typo, a path you chose), make exactly one corrected attempt without asking anyone and report both attempts.",
		"No further setup retries and no repair-helper loops.",
	], "verifier setup");
	assert.ok(!verify.includes("Do not retry setup"), "verifier self-correction replaces the blanket no-retry rule");
	containsAll(verification, [
		"A verifier's self-fix of its own setup error (one correction in the same verification) needs no decision;",
		"If setup still fails or lacks prerequisites, stop verifying: name the blocker and exact unrun checks as unverified",
		"never repair helpers more or auto-relaunch for it",
		"Setup/infrastructure failures aren't code findings.",
		"does not reset the prior attempt or unrelated budgets",
		"Auxiliary verifier tooling defects have a separate correction bound: one fix per failing check, a second only if it still fails after a real fix.",
		"If still failing, report `status: partial` with command and output. Setup failure never resets it.",
	], "parent setup");
});

// gentle-shell#3698: a verifier admitted without the inputs it binds to found the gap mid-setup and was relaunched with
// the same handoff. The parent checks the handoff before launching, the verifier returns missing inputs before any
// setup, and the unasked relaunch needs a corrected command or the missing inputs.
test("#3698: the parent checks the verify handoff before launching", () => {
	containsAll(verification, [
		"the baseline commit, the candidate (its commit, or its isolated worktree when no commit is authorized), and the probe command forms",
		"its exact failing command, error text, tool versions and configuration. Launch when complete.",
	], "verify handoff preflight");
});

test("#3698: a verifier missing a required input returns it before any setup", () => {
	containsAll(verify, [
		"Before any setup, check that the handoff names the baseline and candidate (a commit, or an isolated worktree when no commit is authorized), the spec reference or Risk item, and the probe command forms. If any is missing, return one `missing input` result naming each one: create no scratch, run no probes and make no partial verdicts.",
	], "verifier input check");
	assert.ok(verify.indexOf("Before any setup, check that the handoff") < verify.indexOf("Before isolated setup, establish the required payload"), "the input check comes before setup");
});

// An uncommitted candidate is supported (item 2's isolated worktree, probes that stay uncommitted, a preparer that
// copies HEAD plus the index and working tree), so naming one is a complete handoff, never a missing input.
test("#3698: an uncommitted candidate in its isolated worktree is a complete handoff", () => {
	containsAll(verify, [
		"names the baseline and candidate (a commit, or an isolated worktree when no commit is authorized),",
	], "verifier input check");
	assert.ok(!verification.includes("the candidate commit"), "the parent never requires a committed candidate");
	assert.ok(!verify.includes("candidate commit"), "the verifier never requires a committed candidate");
});

test("#3698: the unasked relaunch needs a corrected command or the missing inputs", () => {
	containsAll(verification, [
		"if it made none, relaunch once with the corrected command or missing inputs, unasked.",
	], "parent relaunch");
});

test("S3: parent setup rule keeps the human-requested relaunch after a repaired prerequisite", () => {
	assert.doesNotMatch(verification, /never[^.]*\brelaunch for (that|the same)[^.]*prerequisite/);
	assert.match(verification, /auto-?(matically )?relaunch/);
});

test("S2-S3: setup recovery references the always-on bounded policy", () => {
	containsAll(verification, [
		"Follow **Authorized work continuity** for setup and worker recovery; scratch: `gentle-ai-verify`.",
		"auto-relaunch for it",
	], "parent setup recovery");
});

test("S3: scratch preparation establishes capacity and a complete payload before copying", () => {
	containsAll(verify, [
		"Before isolated setup, establish the required payload, available dependencies, and scratch capacity, including space and inodes when relevant.",
		"A smaller copy is permitted only when it includes all source, test/build files, baseline material, and dependencies needed for every authorized probe.",
		"If a prerequisite cannot be established, report it as missing instead of blindly copying or omitting required inputs",
		"If setup fails before probes, preserve the failed attempt and report zero tests run",
		"never run `git worktree` or `git stash` yourself or create a link into the workspace (the helper's dependency links are the only ones)",
		"No network, no installs, no writes outside the scratch directory",
		"under the system temp directory, never inside the workspace",
	], "scratch isolation remains required");
});

test("S5: documentation identifies the instruction as policy rather than runtime enforcement", () => {
	const docs = read("docs/delegated-verification.md");
	containsAll(docs, [
		"one isolated preparation attempt",
		"the verifier makes exactly one corrected attempt without asking and reports both",
		"the parent relaunches it once with the corrected command, without asking a human",
		"automatically relaunching for the same prerequisite",
		"prompt policy, not a runtime-enforced limit",
		"unverified, not passed",
	], "delegated verification documentation");
});

test("S4: successful setup retains independent probes, isolation, consent and finding correction", () => {
	containsAll(verify, [
		"independent probes required by the risk tier",
		"never run `git worktree` or `git stash` yourself or create a link into the workspace (the helper's dependency links are the only ones)",
		"No network, no installs, no writes outside the scratch directory",
		"one correction batch and one recheck limited to the reported blockers",
	], "verification safeguards");
	containsAll(verification, [
		"one separate `gentle-ai-verify` run",
		"one correction batch that fixes every reported blocker",
	], "parent safeguards");
	assert.ok(read("docs/delegated-verification.md").includes("human consent for native review"));
});

test("T16: read-only means no repository or git-state edits", () => {
	containsAll(verify, [
		"read-only technical verifier for generic ODD work",
		"Read-only means no edits to the repository or its git state",
	], "verify agent");
});

test("T16: verify probes on its first launch inside a fresh mktemp scratch copy without waiting for authorization", () => {
	containsAll(verify, [
		"Probe on your first launch; never wait for further authorization",
		"fresh `mktemp -d` scratch copy of the workspace",
		"the project's own test, CLI, and typecheck commands",
		"No network, no installs, no writes outside the scratch directory",
		"report that probe as unverified with its exact command instead of running it",
	], "first-launch probe rule");
	assert.ok(
		!verify.includes("Run every probe only through command forms the parent authorized and only on isolated state the parent named"),
		"the old rule makes every probe unverified when the handoff names no commands",
	);
});

test("T16/W1: the scratch copy method cannot write outside the scratch directory", () => {
	containsAll(verify, [
		"copy the workspace files without `.git`",
		"never run `git worktree` or `git stash` yourself or create a link into the workspace (the helper's dependency links are the only ones)",
		// S23: the probe runner sets them there.
		"`HOME`, `TMPDIR` and `NODE_COMPILE_CACHE` inside `$s`",
	], "scratch copy method");
});

// Verifier shared-clone preparation (odd/tasks/verifier-shared-preparation.md S8): the helper prepares every Git
// workspace through a shared clone with linked dependencies; the tar copy is only for a non-Git workspace, and
// the old copy limits (512MiB staged-patch buffer, 60-second budget, links rejected) are gone.
test("S8: the helper prepares every Git workspace with linked dependencies; tar only outside Git", () => {
	containsAll(verify, [
		"For every Git workspace, prepare with the packaged helper exposed by `GENTLE_PI_VERIFIER_PREPARER`.",
		`'{"checks":["exact authorized command"],"baseline":"full-commit-object-id"}'`,
		"`$s/work` is a `git clone --shared` holding HEAD, the index, staged and unstaged tracked bytes and tracked symlinks, with its own refs, config, index and stash",
		"with `baseline`, `$s/baseline` holds that commit: run baseline commands there",
		"Optional `include` names only required untracked source.",
		"are linked, not copied, and listed in the receipt's `linkedDependencies`",
		"Linked dependencies are shared with the workspace: no probe may install into, generate code into, or delete from them (package installs, `prisma generate`); report such a probe unverified with its exact command, and point tool caches (`XDG_CACHE_HOME` and the like) inside the scratch.",
		"The clones have no remote; never push or fetch toward the workspace.",
		"A Python virtual environment (`pyvenv.cfg`) is mirrored down to its interpreter directory and `site-packages`, where each editable install naming the workspace is rewritten to name the same path in the scratch tree (listed in the receipt's `retargetedEditables`; one that cannot be rewritten is a setup blocker): run Python as the scratch tree's `.venv/bin/python` (`.venv\\Scripts\\python.exe` on Windows), with `-m` for tools, never through activation scripts or console-script launchers, which name the workspace interpreter.",
		"When the receipt's `dependencyManifestChanges` is non-empty, baseline and candidate share dependencies installed for the candidate: report every baseline-vs-candidate difference that depends on them unverified.",
		"Each initialized submodule is a `git clone --shared` at the commit the index records (an uninitialized one stays an empty directory), listed in the receipt's `submodules`; its uncommitted changes are not copied, so for a submodule with `drift` true report every check that depends on it unverified.",
		"Unmerged entries, unsupported history or inputs outside the repository are setup blockers.",
		"Limits are 20000 files and 256MiB, counting only bytes copied from the live workspace (unstaged tracked changes and `include`), within a 300-second budget.",
		"The runtime deletes the scratch, clones included, when you end.",
		"missing helper never permits a metadata-free fallback in a Git workspace",
		"Only for a workspace that is not a Git repository, build it: copy the workspace files without `.git`",
	], "verifier shared-clone preparation");
	const copyRule = verify.split("\n").find((line) => SCRATCH_COPY.test(line)) ?? "";
	assert.ok(copyRule.indexOf("Only for a workspace that is not a Git repository") >= 0 && copyRule.indexOf("Only for a workspace that is not a Git repository") < copyRule.search(SCRATCH_COPY), "the tar copy is scoped to a non-Git workspace");
	for (const removed of ["512MiB staged-patch buffer", "60-second", "links, submodules", "submodules, unmerged entries", "For checks independent of Git metadata", "For checks requiring Git publication/index semantics", "Include required untracked source and ignored dependencies explicitly"]) {
		assert.ok(!verify.includes(removed), `verify still carries the retired copy wording: ${removed}`);
	}
	const docs = read("docs/delegated-verification.md");
	containsAll(docs, [
		"For every Git workspace, the verifier prepares with the packaged `scripts/prepare-verifier.mjs`",
		"optional `include` (only required untracked source: tracked files, including staged and unstaged changes, come automatically)",
		"`$s/work` is a `git clone --shared` of the workspace: it reads Git objects through alternates, while its refs, config, index and stash stay independent",
		"With `baseline`, `$s/baseline` holds that commit and the verifier runs baseline commands there.",
		"are linked, not copied",
		"Linked dependencies are shared with the workspace, so no probe may install into, generate code into, or delete from them (package installs, `prisma generate`)",
		"has no remote, so no probe can push or fetch toward the workspace",
		"each editable install whose `.pth` path line or `__editable__` finder string literal names the workspace is rewritten to name the same path in the scratch tree, listed in the receipt's `retargetedEditables`; an editable install that names the workspace any other way is a setup blocker naming the file.",
		"Probes run Python through that interpreter path (`-m` for tools), never through activation scripts or console-script launchers, which name the workspace interpreter.",
		"when it is non-empty, baseline-vs-candidate differences that depend on those dependencies are unverified",
		"Limits are 20000 files and 256MiB, counting only bytes copied from the live workspace (unstaged tracked changes and `include`), never tracked files Git materializes, and a 300-second checked preparation budget.",
		"the runtime deletes the verifier's scratch, clones included, when the verifier ends",
		"The Bash `pipefail` tar copy is retained only for a workspace that is not a Git repository.",
		"Each initialized submodule (nested ones too) is a `git clone --shared` of the source submodule at the commit the index records, and an uninitialized one is an empty directory",
		"Unmerged entries, shallow/shared/sparse/partial/replaced history and inputs outside the root are setup blockers",
	], "delegated verification preparation docs");
	for (const removed of ["512MiB staged-patch buffer", "60-second", "It rejects links, submodules", "submodules, unmerged entries", "for probes independent of Git metadata"]) {
		assert.ok(!docs.includes(removed), `docs still carry the retired copy wording: ${removed}`);
	}
});

// S10 / #3304: the clean probe env dropped Windows system roots (`ProgramFiles` and the like), so
// `docker compose` (a CLI plugin under %ProgramFiles%), `cmd` and other system tools broke.
const WINDOWS_ROOTS = ["SystemRoot", "windir", "ComSpec", "PATHEXT", "SystemDrive", "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "CommonProgramFiles", "CommonProgramFiles(x86)", "CommonProgramW6432", "ProgramData"];
// S23 (Josh, Windows: first probe start exit 134 with empty system variables): the runner, not the model,
// builds that environment, so the prompt names the runner's clean env and never asks for `env -i`.
test("S10 / S23: the probe runner builds the clean env, keeping Windows system roots; the model never assembles env -i", () => {
	const runnerLine = verify.split("\n").find((line) => line.includes("$GENTLE_PI_VERIFIER_PROBE_RUNNER")) ?? "";
	containsAll(runnerLine, [
		"It starts every probe from a clean environment so parent-session variables do not leak (only `PATH`; `HOME`, `TMPDIR` and `NODE_COMPILE_CACHE` inside `$s`; the real locations of installed toolchains and package caches such as `RUSTUP_HOME`, `CARGO_HOME` and `GOPATH`; Windows system roots; `NO_UPDATE_NOTIFIER=1` for every probe); never wrap it in `env -i`.",
		"adding `--env NAME=value` only for variables the handoff authorizes",
	], "verify runner-built clean env");
	assert.ok(!verify.includes("`env -i` with an explicit"), "the prompt no longer asks the model to assemble env -i");
	const docs = read("docs/delegated-verification.md");
	containsAll(docs, [
		"The probe runner builds the clean probe environment itself; the verifier passes `--scratch \"$s\"` and never assembles `env -i`.",
		"nothing else from the parent environment reaches the probe",
		"On Windows it also passes the parent's",
		...WINDOWS_ROOTS.map((name) => `\`${name}\``),
	], "docs runner clean env and Windows system roots");
	assert.ok(!docs.includes("clean probe environment (`env -i`)"), "docs no longer describe a model-built env -i");
});

// S18 (Discord, L11): probes ran without any bound, so a hung command left the verifier
// with no verdict; a stuck command is now restarted once and then reported unverified.
test("S18: every probe runs through the packaged probe runner and a budget stop returns a verdict", () => {
	containsAll(verify, [
		"Run every probe command (tests, builds, CLI runs and spec examples) through the packaged probe runner: `node \"$GENTLE_PI_VERIFIER_PROBE_RUNNER\" --scratch \"$s\" --window 300 -- '<exact command>'`",
		"kills and restarts a stuck one once",
		"exit 124 with `stoppedBy` `stuck` or `budget` leaves that check unverified with its exact command, never passed",
		"Never add your own timeout loop or further retries.",
		"When told \"Verification budget exhausted\", stop probing and return your verdict now: what passed, what failed, and the exact checks left unrun.",
	], "verify probe runner");
	containsAll(read("docs/delegated-verification.md"), ["`GENTLE_PI_VERIFIER_PROBE_RUNNER`", "a stuck one is killed and restarted once"], "docs probe runner");
});

// gentle-shell#2818: the prompt asked for a copy without `.git` but named only
// `cp -a --reflink=auto`, which cannot exclude anything. Verifiers then ran
// `rm -rf "$s/work/.git"` (blocked by child safety) or `cp --exclude` (no such
// option), so no probe ran. The prompt names one exact guard-compatible form.
const SCRATCH_COPY = /`((?:set -o pipefail && )?mkdir -p "\$s\/work" && tar --exclude=\.\/\.git [^`]+)`/;

test("#2818: the scratch copy names one exact command the child guard allows", () => {
	const command = verify.match(SCRATCH_COPY)?.[1];
	assert.ok(command, "verify must name the exact tar scratch copy command");
	assert.deepEqual(recognizeDestructiveCommands(command), []);
	assert.equal(blockChildDestructiveCommand(command), undefined);
	assert.ok(!verify.includes("for example `cp -a --reflink=auto`"), "the cp example cannot exclude `.git`");
	containsAll(verify, [
		"never copy `.git` and delete it afterwards",
		"`cp` has no `--exclude` option",
	], "scratch copy method");
});

test("#2818: the named scratch copy omits top-level .git and keeps dotfiles, dependencies and symlinks", (t) => {
	const command = verify.match(SCRATCH_COPY)?.[1];
	assert.ok(command);
	const workspace = join(scratch, "workspace");
	mkdirSync(join(workspace, ".git", "objects"), { recursive: true });
	writeFileSync(join(workspace, ".git", "HEAD"), "ref: refs/heads/main\n");
	writeFileSync(join(workspace, ".env.example"), "KEY=\n");
	mkdirSync(join(workspace, "node_modules", "dep"), { recursive: true });
	writeFileSync(join(workspace, "node_modules", "dep", "index.js"), "module.exports = 1;\n");
	mkdirSync(join(workspace, "app"));
	mkdirSync(join(workspace, "shared"));
	writeFileSync(join(workspace, "shared", "value.cjs"), "module.exports = 2;\n");
	writeFileSync(join(workspace, "app", "intended-untracked.cjs"), 'if (require("dep") + require("../shared/value.cjs") !== 3) process.exit(1);\n');
	mkdirSync(join(workspace, "node_modules", ".bin"));
	symlinkSync("../dep/index.js", join(workspace, "node_modules", ".bin", "dep"));
	const s = mkdtempSync(join(scratch, "probe-"));
	const started = performance.now();
	const result = spawnSync("bash", ["-c", command], { cwd: workspace, env: { ...process.env, s }, encoding: "utf8" });
	const elapsedMs = performance.now() - started;
	assert.equal(result.status, 0, result.stderr);
	const work = join(s, "work");
	assert.equal(existsSync(join(work, ".git")), false);
	assert.equal(readFileSync(join(work, ".env.example"), "utf8"), "KEY=\n");
	assert.equal(readFileSync(join(work, "node_modules", "dep", "index.js"), "utf8"), "module.exports = 1;\n");
	assert.equal(readlinkSync(join(work, "node_modules", ".bin", "dep")), "../dep/index.js");
	const probe = spawnSync(process.execPath, [join(work, "app", "intended-untracked.cjs")], { cwd: work, encoding: "utf8" });
	assert.equal(probe.status, 0, probe.stderr);
	assert.equal(existsSync(join(workspace, ".git", "HEAD")), true);
	const payloadBytes = [".env.example", "node_modules/dep/index.js", "shared/value.cjs", "app/intended-untracked.cjs"]
		.reduce((bytes, path) => bytes + readFileSync(join(workspace, path)).byteLength, 0);
	t.diagnostic(`fixture copy: ${elapsedMs.toFixed(1)} ms, ${payloadBytes} regular-file bytes plus one symlink; no production throughput claim`);
});

// #3009: a producer read failure can still leave a valid partial tar stream.
// Without pipefail, a successful extractor hides that failure and admits probes
// against missing candidate inputs. Reproduced on Windows with a locked file;
// a missing required input gives the same deterministic producer failure here.
test("#3009: a failed archive producer cannot run probes against its partial payload", () => {
	const command = verify.match(SCRATCH_COPY)?.[1];
	assert.ok(command);
	const workspace = mkdtempSync(join(scratch, "producer-source-"));
	writeFileSync(join(workspace, "intended-untracked.txt"), "candidate\n");
	const s = mkdtempSync(join(scratch, "producer-copy-"));
	const producerFailure = 'tar() { if [[ "$*" == *"-cf -"* ]]; then command tar "$@" missing-required-input; else command tar "$@"; fi; }';
	const result = spawnSync("bash", ["-c", `${producerFailure}\n${command} && printf probe-ran > "$s/probe-ran"`], {
		cwd: workspace, env: { ...process.env, s }, encoding: "utf8",
	});
	assert.notEqual(result.status, 0, "a successful extractor must not mask its failed producer");
	assert.match(result.stderr, /missing-required-input/);
	assert.equal(readFileSync(join(s, "work", "intended-untracked.txt"), "utf8"), "candidate\n", "the failure produced a readable but incomplete copy");
	assert.equal(existsSync(join(s, "probe-ran")), false, "no verification runs after setup failure");
});

test("#3009: a failed extractor cannot run probes", () => {
	const command = verify.match(SCRATCH_COPY)?.[1];
	assert.ok(command);
	const workspace = mkdtempSync(join(scratch, "extractor-source-"));
	writeFileSync(join(workspace, "candidate.txt"), "candidate\n");
	const s = mkdtempSync(join(scratch, "extractor-copy-"));
	const extractorFailure = 'tar() { if [[ "$*" == *"-xf -"* ]]; then cat > /dev/null; return 2; else command tar "$@"; fi; }';
	const result = spawnSync("bash", ["-c", `${extractorFailure}\n${command} && printf probe-ran > "$s/probe-ran"`], {
		cwd: workspace, env: { ...process.env, s }, encoding: "utf8",
	});
	assert.notEqual(result.status, 0);
	assert.equal(existsSync(join(s, "probe-ran")), false);
});

test("#3009: the prescribed tar copy skips a live Unix socket and keeps candidate input", { skip: process.platform === "win32" }, async (t) => {
	const command = verify.match(SCRATCH_COPY)?.[1];
	assert.ok(command);
	// Keep the socket under the OS pathname limit even with a nested TMPDIR.
	const workspace = mkdtempSync(join(tmpdir(), "sock-"));
	const server = createServer();
	t.after(async () => {
		try {
			if (server.listening) {
				await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
			}
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});
	mkdirSync(join(workspace, ".cache"));
	writeFileSync(join(workspace, "intended-untracked.txt"), "candidate\n");
	const socket = join(workspace, ".cache", "socket");
	await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(socket, resolve); });
	const s = mkdtempSync(join(scratch, "socket-copy-"));
	const result = spawnSync("bash", ["-c", command], { cwd: workspace, env: { ...process.env, s }, encoding: "utf8" });
	assert.equal(result.status, 0, result.stderr);
	assert.equal(existsSync(join(s, "work", ".cache", "socket")), false);
	assert.equal(readFileSync(join(s, "work", "intended-untracked.txt"), "utf8"), "candidate\n");
	assert.equal(existsSync(socket), true, "the live source socket is untouched");
});

// T21 (L44): in after4, verify reported a behavior already present at the
// baseline (B x5, unchecked import amounts the request kept "as they do today")
// and a value far outside the realistic domain (B x4, sums near 9e15) as
// blockers; each forced a correction round. Blockers need provenance and
// realistic inputs; the rest are reported as advisories.
test("T21: verify grades severity by provenance and realistic inputs", () => {
	containsAll(verify, [
		"## Severity",
		"A blocker is a defect the change caused or a spec item the change leaves unmet",
		"Before calling a finding a blocker, reproduce it at the baseline",
		"already present at the baseline and not asked to change is a pre-existing advisory",
		"only with inputs outside the realistic domain",
		"is an advisory",
		"Any file, flag, or value a user can feed through the program's own commands is realistic input, hand-edited files included",
		"a rule the request sets for one entry path holds for every path that creates the same data",
		"Silently ignoring an option or value the user passed explicitly, with a success exit, is always a blocker",
		"An unrequested change to the output, error text, or line numbering of a command that existed at the baseline is change-caused and a blocker, even when it looks like an improvement",
	], "verify severity rule");
});

// T22 (L45): R-xh x4 ran about six verify/fix/recheck rounds on one delivery
// (each recheck found something new) and hit the 60 min timeout; the only rule
// was "resolve every unmet item before closing". Corrections are bounded.
test("T22: verify blockers get one correction batch and one scoped recheck", () => {
	containsAll(verification, [
		"5. **One correction**",
		"one correction batch that fixes every reported blocker",
		"one re-verify limited to those blockers",
		"never a new full sweep",
		"Blockers still open after that leave the unit `status: partial`, naming any genuine human decision; independent authorized work continues",
		"Advisories never start a correction",
		"A second correction runs automatically only when the recheck shows the same blocker still failing",
		"a new finding never earns one",
	], "verification correction bound");
	containsAll(verify, [
		"Keep the scratch path in your commands; never write it, or anything else, to a file outside the scratch",
		"NO_UPDATE_NOTIFIER=1",
		"Create the scratch directory with `mktemp -d` under the system temp directory, never inside the workspace",
		"`NODE_COMPILE_CACHE`",
		"leave no new file in the workspace",
	], "verify scratch hygiene");
});

test("T16: verify keeps its repository and tool boundaries", () => {
	containsAll(verify, [
		"Do not edit, write, or fix findings.",
		"install dependencies, or mutate repository state",
		"Treat every unexpected mutation as a blocker",
	], "verify boundaries");
	const tools = verify.split("---")[1] ?? "";
	assert.ok(!/\n {2}- (edit|write)\n/.test(tools), "verify must not gain edit or write tools");
});

test("T16: the verify handoff names probe command forms and the scratch location, never just read-only", () => {
	const item = verification.split("\n").find((line) => line.startsWith("4. **Verify handoff**"));
	assert.ok(item, "verify handoff item is missing");
	containsAll(item, [
		"the probe command forms (tests, CLI, typecheck)",
		"probes on isolated state",
		"fresh `mktemp -d` scratch copy",
		"never just \"read-only\"",
	], "verify handoff");
});

// T17b (L42): preparation for an understood inline write stays inline, but
// discovery cannot evade the evidence budget merely because a write is planned.
test("T17b: inline-write preparation is distinct from discovery", () => {
	const core = read("assets/orchestrator.md");
	const rule = core.split("\n").find((line) => line.includes("**Evidence-budget rule**"));
	assert.ok(rule, "Evidence-budget rule is missing");
	assert.match(rule, /Exempt only preparation for an understood inline write, not discovery/);
	assert.match(rule, /cumulative discovery each batch, never reset/);
	assert.match(core, /No explore, worker, or verifier unless a trigger fires/);
});

test("T17: the always-on Explore step delegates exploration only for a map the parent needs", () => {
	for (const persona of ["gentleman", "neutral"] as const) {
		const prompt = __testing.buildGentlePrompt(persona, scratch, ["read"]);
		const step = prompt.split("\n").find((line) => line.startsWith("2. **Explore.**"));
		assert.ok(step, "ODD step 2 Explore is missing");
		containsAll(step, [
			"Do not delegate exploration of files you will read anyway to work inline",
			"explore only for a map you need to decide or route",
		], "ODD Explore step");
	}
});
