import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, truncateSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import test from "node:test";

const helper = new URL("../scripts/prepare-verifier.mjs", import.meta.url);
const env = { ...process.env, GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const win32 = process.platform === "win32";
// S2/S7: what preparation must never change in the source repository (fsmonitor disabled so reading cannot run it).
const sourceState = (dir: string) => {
	const g = (...args: string[]) => execFileSync("git", ["-c", "core.fsmonitor=false", ...args], { cwd: dir, env, encoding: "utf8" });
	return [g("status", "--porcelain=v1"), readFileSync(join(g("rev-parse", "--absolute-git-dir").trim(), "index")).toString("hex"),
		g("for-each-ref"), g("config", "--list"), g("worktree", "list", "--porcelain")];
};
const run = (dir: string, plan: object) => {
	const scratch = mkdtempSync(join(dir, "..", "copy-")), before = sourceState(dir);
	const result = spawnSync(process.execPath, [fileURLToPath(helper), dir, scratch, JSON.stringify(plan)], { env, encoding: "utf8" });
	assert.deepEqual(sourceState(dir), before, "preparation never writes to the source repository");
	return { ...result, scratch, work: join(scratch, "work"), receipt: result.stdout ? JSON.parse(result.stdout) : undefined };
};
// S2: the scratch shares objects through alternates, but its refs, config, stash and index stay its own.
const assertIsolated = (work: string, source: string) => {
	assert.ok(existsSync(join(work, ".git", "objects", "info", "alternates")));
	const before = sourceState(source);
	const w = (...args: string[]) => execFileSync("git", args, { cwd: work, env, encoding: "utf8" });
	writeFileSync(join(work, "app.cjs"), "isolated mutation\n");
	w("branch", "scratch-only");
	w("config", "scratch.only", "true");
	w("-c", "user.name=Scratch", "-c", "user.email=scratch@example.invalid", "stash", "push", "-q");
	assert.match(w("stash", "list"), /stash@\{0\}/);
	assert.deepEqual(sourceState(source), before);
};
function fixture(t: any) {
	const root = mkdtempSync(join(tmpdir(), "gentle-verifier-prep-")), source = join(root, "source");
	t.after(() => rmSync(root, { recursive: true, force: true }));
	mkdirSync(source);
	const git = (...args: string[]) => execFileSync("git", args, { cwd: source, env, encoding: "utf8" }).trim();
	git("init", "-q");
	git("config", "user.name", "Preparation fixture");
	git("config", "user.email", "fixture@example.invalid");
	git("config", "core.autocrlf", "false");
	writeFileSync(join(source, ".gitignore"), ".evidence/\nnode_modules/\n");
	writeFileSync(join(source, "app.cjs"), "module.exports = 1;\n");
	writeFileSync(join(source, "deleted.txt"), "base\n");
	writeFileSync(join(source, "probe.cjs"), "if(require('./app.cjs')!==3 || require('./selected [x].cjs')!==7 || require('local-dep')!==42) process.exit(1);\n");
	git("add", "."); git("commit", "-qm", "base");
	const baseline = git("rev-parse", "HEAD");
	writeFileSync(join(source, "app.cjs"), "module.exports = 2;\n");
	git("add", "app.cjs");
	writeFileSync(join(source, "app.cjs"), "module.exports = 3;\n");
	git("rm", "deleted.txt");
	writeFileSync(join(source, "staged.md"), "public\n"); git("add", "staged.md");
	writeFileSync(join(source, "selected [x].cjs"), "module.exports = 7;\n");
	mkdirSync(join(source, ".evidence"));
	writeFileSync(join(source, ".evidence", "private.md"), "unpublished /home/example/private\n");
	mkdirSync(join(source, "node_modules", "local-dep"), { recursive: true });
	writeFileSync(join(source, "node_modules", "local-dep", "index.js"), "module.exports = 42;\n");
	const snapshot = () => [git("status", "--porcelain=v1"), readFileSync(join(source, ".git", "index")).toString("hex"), readFileSync(join(source, "app.cjs"), "utf8")];
	const prepare = (include: string[], scratch = mkdtempSync(join(root, "copy-")), runtimeArtifacts: string[] = [], requestedBaseline = baseline, extra: object = {}) => {
		const before = sourceState(source);
		const result = spawnSync(process.execPath, [fileURLToPath(helper), source, scratch,
			JSON.stringify({ include, baseline: requestedBaseline, runtimeArtifacts, checks: ["node probe.cjs"], ...extra })], { env, encoding: "utf8" });
		assert.deepEqual(sourceState(source), before, "preparation never writes to the source repository");
		return { ...result, scratch, work: join(scratch, "work"), receipt: result.stdout ? JSON.parse(result.stdout) : undefined };
	};
	return { root, source, git, baseline, snapshot, prepare };
}

test("#3009: actual preparer preserves Git publication, baseline, index and required local inputs", t => {
	const f = fixture(t), before = f.snapshot();
	const result = f.prepare(["selected [x].cjs", "node_modules/local-dep"]);
	assert.equal(result.status, 0, result.stderr);
	assert.equal(result.receipt.status, "ready");
	assert.ok(result.receipt.payloadBytes > 0 && result.receipt.durationMs >= 0);
	const git = (...args: string[]) => execFileSync("git", args, { cwd: result.work, env, encoding: "utf8" }).trim();
	assert.equal(git("rev-parse", "HEAD"), f.baseline);
	assert.equal(git("ls-files"), f.git("ls-files"));
	assert.equal(git("diff", "--cached", "--binary"), f.git("diff", "--cached", "--binary"));
	assert.equal(git("show", "HEAD:app.cjs"), "module.exports = 1;");
	assert.equal(existsSync(join(result.work, ".evidence")), false);
	assert.equal(existsSync(join(result.work, "deleted.txt")), false);
	const probe = spawnSync(process.execPath, ["probe.cjs"], { cwd: result.work, encoding: "utf8" });
	assert.equal(probe.status, 0, probe.stderr);
	assert.deepEqual(f.snapshot(), before);
	assertIsolated(result.work, f.source);
	assert.deepEqual(f.snapshot(), before);
	assert.equal(existsSync(join(f.source, ".git", "worktrees")), false);
});

test("#3009: the documented Bash call creates its own scratch before preparation", { skip: process.platform === "win32" }, t => {
	const f = fixture(t), before = f.snapshot();
	const prompt = readFileSync(new URL("../assets/agents/gentle-ai-verify.md", import.meta.url), "utf8");
	const example = prompt.match(/`(s=\$\(mktemp -d\) && node "\$GENTLE_PI_VERIFIER_PREPARER"[^`]+)`/)?.[1];
	assert.ok(example);
	const plan = JSON.stringify({ include: ["selected [x].cjs", "node_modules/local-dep"], checks: ["node probe.cjs"], baseline: f.baseline });
	const command = example.replace(/'[^']*'$/, `'${plan}'`);
	const childEnv: NodeJS.ProcessEnv = { ...env, GENTLE_PI_VERIFIER_PREPARER: fileURLToPath(helper), TMPDIR: f.root };
	delete childEnv.s;
	const result = spawnSync("bash", ["-c", command], { cwd: f.source, env: childEnv, encoding: "utf8" });
	assert.equal(result.status, 0, result.stderr);
	assert.equal(JSON.parse(result.stdout).status, "ready");
	assert.deepEqual(f.snapshot(), before);
});

test("#3009: omission controls fail the actual check; oversized payload fails preparation", t => {
	const f = fixture(t);
	// Dependencies are linked automatically (S4); the untracked input still has to be named.
	for (const [include, passes] of [[["selected [x].cjs"], true], [[], false], [["node_modules/local-dep"], false]] as const) {
		const result = f.prepare([...include]);
		assert.equal(result.status, 0, result.stderr);
		assert.equal(spawnSync(process.execPath, ["probe.cjs"], { cwd: result.work }).status === 0, passes, include.join(","));
	}
	writeFileSync(join(f.source, "large.bin"), "");
	truncateSync(join(f.source, "large.bin"), 256 * 1024 * 1024 + 1);
	const limited = f.prepare(["large.bin"]);
	assert.notEqual(limited.status, 0);
	assert.match(limited.receipt.reason, /payload exceeds preparation limit/);
	assert.equal(limited.receipt.probesRun, 0);
	assert.equal(existsSync(limited.work), false);
});

test("#3009: missing inputs and unsafe selections fail before probes and preserve source", t => {
	const f = fixture(t), before = f.snapshot();
	for (const input of ["missing-source.cjs", "node_modules/missing-dep", "../source/app.cjs", ".git/config"]) {
		const result = f.prepare([input]);
		assert.notEqual(result.status, 0);
		assert.equal(result.receipt.status, "setup-failed");
		assert.equal(result.receipt.probesRun, 0);
		assert.deepEqual(result.receipt.unrunChecks, ["node probe.cjs"]);
		assert.ok(result.receipt.reason);
		assert.equal(existsSync(result.work), false);
	}
	assert.deepEqual(f.snapshot(), before);
});

test("#3009: include links outside the repository and nonempty scratch fail without writes", t => {
	const f = fixture(t), before = f.snapshot(), outside = join(f.root, "outside-dep");
	mkdirSync(outside); writeFileSync(join(outside, "index.js"), "module.exports = 42;\n");
	symlinkSync(outside, join(f.source, "linked-dep"), win32 ? "junction" : "dir");
	const linked = f.prepare(["linked-dep"]);
	assert.notEqual(linked.status, 0);
	assert.match(linked.receipt.reason, /unsupported linked input outside the repository/);
	assert.equal(linked.receipt.probesRun, 0);
	assert.equal(existsSync(linked.work), false);
	const scratch = mkdtempSync(join(f.root, "occupied-"));
	writeFileSync(join(scratch, "keep"), "keep\n");
	const occupied = f.prepare([], scratch);
	assert.notEqual(occupied.status, 0);
	assert.equal(readFileSync(join(scratch, "keep"), "utf8"), "keep\n");
	assert.equal(existsSync(occupied.work), false);
	assert.equal(readFileSync(join(f.source, "app.cjs"), "utf8"), before[2]);
});

test("#3009: unselected live socket is identified and excluded", { skip: process.platform === "win32" }, async t => {
	const f = fixture(t), socket = join(f.source, "daemon.sock"), server = createServer();
	await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(socket, resolve); });
	t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
	const result = f.prepare(["selected [x].cjs", "node_modules/local-dep"], undefined, ["daemon.sock"]);
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(result.receipt.excludedRuntimeArtifacts, ["daemon.sock"]);
	assert.equal(existsSync(join(result.work, "daemon.sock")), false);
	assert.ok(existsSync(socket));
});

test("#3009: an include link inside the repository is reproduced as that link", { skip: win32 }, t => {
	const f = fixture(t);
	symlinkSync("node_modules/local-dep", join(f.source, "linked-dep"));
	const result = f.prepare(["linked-dep"]);
	assert.equal(result.status, 0, result.receipt?.reason ?? result.stderr);
	assert.equal(readlinkSync(join(result.work, "linked-dep")), "node_modules/local-dep");
	assert.equal(readFileSync(join(result.work, "linked-dep", "index.js"), "utf8"), "module.exports = 42;\n");
});

test("#3009: tracked replacements never expand unselected directories; a replacing link is reproduced", t => {
	for (const replacement of ["directory", "dangling-link"]) {
		const f = fixture(t), path = join(f.source, "app.cjs");
		unlinkSync(path);
		if (replacement === "directory") { mkdirSync(path); writeFileSync(join(path, "private-unselected.txt"), "private\n"); }
		else symlinkSync("missing-target", path);
		const index = readFileSync(join(f.source, ".git", "index"));
		const result = f.prepare([]);
		if (replacement === "directory") {
			assert.notEqual(result.status, 0);
			assert.match(result.receipt.reason, /unsupported/);
			assert.equal(result.receipt.probesRun, 0);
			assert.equal(existsSync(result.work), false);
		} else {
			assert.equal(result.status, 0, result.receipt?.reason ?? result.stderr);
			assert.equal(result.receipt.status, "ready");
			assert.equal(readlinkSync(join(result.work, "app.cjs")), readlinkSync(path));
		}
		assert.deepEqual(readFileSync(join(f.source, ".git", "index")), index);
	}
});

test("#3009: source fsmonitor cannot execute during preparation", t => {
	const f = fixture(t), marker = join(f.root, "monitor-ran"), monitor = join(f.root, "monitor.cjs");
	writeFileSync(monitor, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'unexpected execution');`);
	f.git("config", "core.fsmonitor", `node "${monitor.replaceAll("\\", "/")}"`);
	const result = f.prepare(["selected [x].cjs", "node_modules/local-dep"]);
	assert.equal(result.status, 0, result.stderr);
	assert.equal(existsSync(marker), false, "preparation must not execute source-configured commands");
});

test("#3009: staged non-UTF8 text and configured diff prefixes preserve the exact index", t => {
	for (const prefix of [undefined, "diff.noprefix", "diff.mnemonicPrefix"]) {
		const f = fixture(t), path = join(f.source, "latin.txt");
		writeFileSync(path, Buffer.from("base caf\xe9\n", "latin1"));
		f.git("add", "latin.txt"); f.git("commit", "-qm", "non-UTF8 baseline");
		const staged = Buffer.from("staged caf\xe9\n", "latin1"), working = Buffer.from("working caf\xe9\n", "latin1");
		writeFileSync(path, staged); f.git("add", "latin.txt"); writeFileSync(path, working);
		if (prefix) f.git("config", prefix, "true");
		const before = f.snapshot(), result = f.prepare([]);
		assert.equal(result.status, 0, result.receipt?.reason ?? result.stderr);
		assert.deepEqual(execFileSync("git", ["show", ":latin.txt"], { cwd: result.work, env }), staged);
		assert.deepEqual(readFileSync(join(result.work, "latin.txt")), working);
		assert.deepEqual(f.snapshot(), before);
		assert.deepEqual(readFileSync(path), working);
	}
});

test("#3009: a valid staged patch above 16MiB remains within the preparation payload", t => {
	const f = fixture(t), bytes = Buffer.alloc(17 * 1024 * 1024, 0x61);
	writeFileSync(join(f.source, "large-staged.txt"), bytes); f.git("add", "large-staged.txt");
	const before = f.snapshot(), staged = f.git("rev-parse", ":large-staged.txt"), result = f.prepare([]);
	assert.equal(result.status, 0, result.receipt?.reason ?? result.stderr);
	assert.equal(execFileSync("git", ["rev-parse", ":large-staged.txt"], { cwd: result.work, env, encoding: "utf8" }).trim(), staged);
	assert.deepEqual(readFileSync(join(result.work, "large-staged.txt")), bytes);
	assert.deepEqual(f.snapshot(), before);
});

test("#3009: unavailable baseline and shallow history fail without changing source", t => {
	const f = fixture(t), before = f.snapshot();
	const unavailable = f.prepare([], undefined, [], "f".repeat(40));
	assert.equal(unavailable.status, 1);
	assert.equal(unavailable.receipt.status, "setup-failed");
	assert.equal(unavailable.receipt.probesRun, 0);
	assert.deepEqual(unavailable.receipt.unrunChecks, ["node probe.cjs"]);
	assert.deepEqual(f.snapshot(), before);
	writeFileSync(join(f.source, ".git", "shallow"), f.git("rev-parse", "HEAD") + "\n");
	assert.equal(f.git("rev-parse", "--is-shallow-repository"), "true");
	const shallow = f.prepare([]);
	assert.equal(shallow.status, 1);
	assert.match(shallow.receipt.reason, /unsupported shallow/);
	assert.equal(shallow.receipt.probesRun, 0);
	assert.equal(existsSync(shallow.work), false);
	assert.deepEqual(f.snapshot(), before);
});

test("#3009: scratch permits linked ancestors but rejects the final directory link", { skip: process.platform === "win32" }, t => {
	const f = fixture(t), parent = join(f.root, "real-parent"), alias = join(f.root, "alias-parent");
	mkdirSync(parent); symlinkSync(parent, alias, "dir");
	const scratch = join(alias, "copy"); mkdirSync(scratch);
	const before = f.snapshot(), prepared = f.prepare(["selected [x].cjs", "node_modules/local-dep"], scratch);
	assert.equal(prepared.status, 0, prepared.receipt?.reason ?? prepared.stderr);
	assert.equal(prepared.receipt.work, join(realpathSync(parent), "copy", "work"));
	assert.equal(spawnSync(process.execPath, ["probe.cjs"], { cwd: prepared.work }).status, 0);
	const target = join(parent, "empty"), linked = join(f.root, "linked-scratch");
	mkdirSync(target); symlinkSync(target, linked, "dir");
	const nested = join(parent, "nested"), deepAlias = join(f.root, "deep-alias");
	mkdirSync(nested); symlinkSync(nested, deepAlias, "dir");
	symlinkSync(target, join(parent, "indirect-link"), "dir"); mkdirSync(join(f.root, "indirect-link"));
	for (const path of [linked, linked + "/", deepAlias + "/../indirect-link"]) {
		const rejected = f.prepare([], path);
		assert.equal(rejected.status, 1);
		assert.match(rejected.receipt.reason, /scratch must be an empty real directory/);
		assert.equal(rejected.receipt.probesRun, 0);
		assert.equal(existsSync(join(target, "work")), false);
	}
	assert.deepEqual(f.snapshot(), before);
});

// gentle-shell#3401: the sensitive-path policy governs what the preparer stages.
const addTracked = (f: ReturnType<typeof fixture>, files: Record<string, string>) => {
	for (const [path, text] of Object.entries(files)) {
		mkdirSync(join(f.source, path, ".."), { recursive: true });
		writeFileSync(join(f.source, path), text);
		f.git("add", "-f", "--", path);
	}
};
const refused = (result: ReturnType<ReturnType<typeof fixture>["prepare"]>, reason: string) => {
	assert.equal(result.status, 1);
	assert.equal(result.receipt.status, "setup-failed");
	assert.equal(result.receipt.reason, reason);
	assert.equal(result.receipt.probesRun, 0);
	assert.deepEqual(readdirSync(result.scratch), [], "refusal happens before any clone or copy");
};

test("#3401 S3: tracked sensitive files prepare ready, are skipped, reported, and leave HEAD and status intact", t => {
	const f = fixture(t);
	addTracked(f, { ".env": "DUMMY=1\n", "auth.json": "{}\n", "keys/id.pem": "dummy\n" });
	f.git("commit", "-qm", "track sensitive");
	const before = f.snapshot(), result = f.prepare([]);
	assert.equal(result.status, 0, result.stderr);
	assert.equal(result.receipt.status, "ready");
	assert.deepEqual(result.receipt.skippedSensitive, [".env", "auth.json", "keys/id.pem"]);
	for (const path of [".env", "auth.json", "keys/id.pem"]) assert.equal(existsSync(join(result.work, path)), false, path);
	assert.equal(result.receipt.head, f.git("rev-parse", "HEAD"));
	assert.equal(result.receipt.baseline, f.baseline);
	const work = (...args: string[]) => execFileSync("git", args, { cwd: result.work, env, encoding: "utf8" });
	assert.equal(work("rev-parse", "HEAD").trim(), result.receipt.head);
	assert.equal(work("status", "--porcelain", "--untracked-files=no"), execFileSync("git", ["status", "--porcelain", "--untracked-files=no"], { cwd: f.source, env, encoding: "utf8" }));
	assert.deepEqual(f.snapshot(), before);
});

test("#3401 S3: a repository tracking a fixture key file prepares ready (gentle-pi's own case)", t => {
	const f = fixture(t);
	addTracked(f, { "tests/fixtures/x/proxy.key": "dummy\n" });
	f.git("commit", "-qm", "track fixture key");
	const result = f.prepare([]);
	assert.equal(result.status, 0, result.stderr);
	assert.equal(result.receipt.status, "ready");
	assert.deepEqual(result.receipt.skippedSensitive, ["tests/fixtures/x/proxy.key"]);
	assert.equal(existsSync(join(result.work, "tests/fixtures/x/proxy.key")), false);
});

test("#3401: an ordinary repository's receipt gains only an empty skippedSensitive", t => {
	const result = fixture(t).prepare(["selected [x].cjs"]);
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(Object.keys(result.receipt).sort(), ["baseline", "baselineWork", "dependencyManifestChanges", "durationMs", "excludedRuntimeArtifacts", "fileCount", "head", "linkedDependencies", "payloadBytes", "probesRun", "skippedSensitive", "status", "work"]);
	assert.deepEqual(result.receipt.skippedSensitive, []);
});

test("#3401 S4: a directory in include skips untracked and ignored sensitive files and reports them", t => {
	const f = fixture(t);
	writeFileSync(join(f.source, ".gitignore"), ".evidence/\nnode_modules/\nsub/ignored-cred.txt\nsub/.env\n");
	mkdirSync(join(f.source, "sub", "secrets"), { recursive: true });
	for (const [path, text] of [["sub/ok.txt", "ok\n"], ["sub/auth.json", "{}\n"], ["sub/.env", "DUMMY=1\n"], ["sub/ignored-cred.txt", "dummy\n"], ["sub/secrets/x.txt", "dummy\n"]]) writeFileSync(join(f.source, path), text);
	const before = f.snapshot(), result = f.prepare(["sub"]);
	assert.equal(result.status, 0, result.stderr);
	assert.equal(result.receipt.status, "ready");
	assert.deepEqual(result.receipt.skippedSensitive, ["sub/.env", "sub/auth.json", "sub/secrets"]);
	assert.equal(readFileSync(join(result.work, "sub", "ok.txt"), "utf8"), "ok\n");
	assert.equal(readFileSync(join(result.work, "sub", "ignored-cred.txt"), "utf8"), "dummy\n");
	for (const path of ["sub/.env", "sub/auth.json", "sub/secrets"]) assert.equal(existsSync(join(result.work, path)), false, path);
	assert.deepEqual(f.snapshot(), before);
	assert.deepEqual(f.prepare(["selected [x].cjs"]).receipt.skippedSensitive, []);
});

for (const named of [[".env"], ["sub/.env"], ["sub/secrets"], ["selected [x].cjs", "sub/auth.json"]]) {
	test(`#3401 S5: naming a sensitive path in include is refused: ${named.join(",")}`, t => {
		const f = fixture(t);
		mkdirSync(join(f.source, "sub", "secrets"), { recursive: true });
		for (const path of ["sub/.env", "sub/auth.json", ".env"]) writeFileSync(join(f.source, path), "DUMMY=1\n");
		const bad = named.filter(path => /\.env$|auth\.json$|secrets$/.test(path)), before = f.snapshot();
		refused(f.prepare(named), `include names sensitive paths: ${JSON.stringify(bad)}. Remove them from include and re-run the preparer, or verify that check without the isolated preparer`);
		assert.deepEqual(f.snapshot(), before);
	});
}

test("#3401 S6: a sensitive file present only in Git history is staged as history, not as a file (pinned)", t => {
	// The clone transfers reachable objects so HEAD and the baseline keep their
	// identity; rewriting history would break the receipt's head/baseline contract.
	// Only the working tree and index are governed by the policy.
	const f = fixture(t);
	addTracked(f, { ".env": "DUMMY=1\n" });
	f.git("commit", "-qm", "add env");
	f.git("rm", "-q", "--cached", "--", ".env");
	f.git("commit", "-qm", "remove env");
	const result = f.prepare([]);
	assert.equal(result.status, 0, result.stderr);
	assert.equal(existsSync(join(result.work, ".env")), false);
	assert.equal(execFileSync("git", ["log", "--all", "--name-only", "--format="], { cwd: result.work, env, encoding: "utf8" }).split("\n").includes(".env"), true);
});

// gentle-shell#3231: a linked worktree of an isolated clone prepares like its own single-root checkout.
const linkedWorktree = (t: any) => {
	const f = fixture(t), worktree = join(f.root, "linked");
	f.git("worktree", "add", "-q", "-b", "feature", worktree);
	const wt = (...args: string[]) => execFileSync("git", args, { cwd: worktree, env, encoding: "utf8" }).trim();
	writeFileSync(join(worktree, "app.cjs"), "module.exports = 4;\n"); wt("add", "app.cjs"); wt("commit", "-qm", "feature");
	writeFileSync(join(worktree, "app.cjs"), "module.exports = 5;\n"); wt("add", "app.cjs");
	writeFileSync(join(worktree, "app.cjs"), "module.exports = 3;\n");
	writeFileSync(join(worktree, "selected [x].cjs"), "module.exports = 7;\n");
	const gitDir = wt("rev-parse", "--absolute-git-dir");
	const snapshot = () => [f.snapshot(), wt("status", "--porcelain=v1"), readFileSync(join(gitDir, "index")).toString("hex")];
	const prepare = (include: string[]) => run(worktree, { include, baseline: f.baseline, checks: ["node probe.cjs"] });
	return { f, worktree, wt, gitDir, snapshot, prepare };
};

test("#3231: a linked worktree prepares its own HEAD, index and inputs without sharing the common Git directory", t => {
	const l = linkedWorktree(t), before = l.snapshot();
	const result = l.prepare(["app.cjs", "selected [x].cjs"]);
	assert.equal(result.status, 0, result.stdout + result.stderr);
	assert.equal(result.receipt.status, "ready");
	assert.equal(result.receipt.head, l.wt("rev-parse", "HEAD"));
	assert.notEqual(result.receipt.head, l.f.git("rev-parse", "HEAD"));
	assert.equal(result.receipt.baseline, l.f.baseline);
	const work = (...args: string[]) => execFileSync("git", args, { cwd: result.work, env, encoding: "utf8" }).trim();
	assert.equal(work("ls-files", "--stage"), l.wt("ls-files", "--stage"));
	assert.equal(work("cat-file", "-t", l.f.baseline), "commit");
	assert.equal(readFileSync(join(result.work, "app.cjs"), "utf8"), "module.exports = 3;\n");
	assert.equal(work("rev-parse", "--absolute-git-dir"), join(realpathSync(result.work), ".git"));
	assert.equal(work("rev-parse", "--git-common-dir"), ".git");
	assert.deepEqual(l.snapshot(), before);
	assertIsolated(result.work, l.worktree);
	assert.deepEqual(l.snapshot(), before);
});

test("#3231: a .git file naming a worktree registered to another checkout is refused", t => {
	const l = linkedWorktree(t), forged = join(l.f.root, "forged");
	mkdirSync(forged);
	writeFileSync(join(forged, ".git"), `gitdir: ${l.gitDir}\n`);
	const scratch = mkdtempSync(join(l.f.root, "copy-"));
	const result = spawnSync(process.execPath, [fileURLToPath(helper), forged, scratch,
		JSON.stringify({ include: [], baseline: l.f.baseline, checks: ["node probe.cjs"] })], { env, encoding: "utf8" });
	refused({ ...result, scratch, work: join(scratch, "work"), receipt: JSON.parse(result.stdout) }, "unsupported repository: ordinary Git directory or registered linked worktree required");
});

test("#3231: a sparse checkout configured only for the linked worktree is refused", t => {
	const l = linkedWorktree(t);
	l.f.git("config", "extensions.worktreeConfig", "true");
	l.wt("config", "--worktree", "core.sparseCheckout", "true");
	const result = l.prepare([]);
	refused(result, "unsupported shallow, shared, sparse, partial or replaced Git history");
});

for (const value of ["true", "yes", "on", "1"]) {
	test(`#3231: a linked sparse checkout spelled ${value} is refused`, t => {
		const l = linkedWorktree(t);
		l.f.git("config", "extensions.worktreeConfig", "true");
		l.wt("config", "--worktree", "core.sparseCheckout", value);
		assert.equal(l.wt("config", "--bool", "core.sparseCheckout"), "true");
		const before = l.snapshot();
		refused(l.prepare([]), "unsupported shallow, shared, sparse, partial or replaced Git history");
		assert.deepEqual(l.snapshot(), before);
	});
}

test("#3231: a promisor remote spelled yes is refused", t => {
	const f = fixture(t);
	f.git("config", "remote.origin.promisor", "yes");
	refused(f.prepare([]), "unsupported shallow, shared, sparse, partial or replaced Git history");
});

test("#3231: a common sparse checkout overridden to false for the linked worktree prepares ready", t => {
	const l = linkedWorktree(t);
	l.f.git("config", "extensions.worktreeConfig", "true");
	l.f.git("config", "core.sparseCheckout", "true");
	l.wt("config", "--worktree", "core.sparseCheckout", "false");
	assert.equal(l.wt("config", "--bool", "core.sparseCheckout"), "false");
	const result = l.prepare(["app.cjs", "selected [x].cjs"]);
	assert.equal(result.status, 0, result.stdout + result.stderr);
	assert.equal(result.receipt.status, "ready");
});

// Shared-clone preparation: Git materializes tracked files, dependencies are linked, only live bytes are copied.
test("S1: tracked files are materialized by Git and never counted against the copy caps", t => {
	const f = fixture(t), big = join(f.source, "big.bin");
	writeFileSync(big, ""); truncateSync(big, 257 * 1024 * 1024);
	f.git("add", "big.bin"); f.git("commit", "-qm", "large tracked file", "--", "big.bin");
	const result = f.prepare(["selected [x].cjs"]);
	assert.equal(result.status, 0, result.receipt?.reason ?? result.stderr);
	assert.equal(result.receipt.status, "ready");
	assert.equal(statSync(join(result.work, "big.bin")).size, 257 * 1024 * 1024);
	// Only the unstaged app.cjs bytes and the included file are copied from the live workspace.
	assert.equal(result.receipt.fileCount, 2);
	assert.equal(result.receipt.payloadBytes, statSync(join(f.source, "app.cjs")).size + statSync(join(f.source, "selected [x].cjs")).size);
});

test("S1: unstaged deletion, mode change and staged-vs-working differences are reproduced", t => {
	const f = fixture(t);
	addTracked(f, { "gone.txt": "gone\n", "tool.sh": "echo tool\n" });
	f.git("commit", "-qm", "more tracked", "--", "gone.txt", "tool.sh");
	unlinkSync(join(f.source, "gone.txt"));
	if (!win32) chmodSync(join(f.source, "tool.sh"), 0o755);
	const result = f.prepare(["selected [x].cjs"]);
	assert.equal(result.status, 0, result.receipt?.reason ?? result.stderr);
	const work = (...args: string[]) => execFileSync("git", args, { cwd: result.work, env, encoding: "utf8" });
	assert.equal(work("status", "--porcelain=v1", "--untracked-files=no"), execFileSync("git", ["status", "--porcelain=v1", "--untracked-files=no"], { cwd: f.source, env, encoding: "utf8" }));
	assert.equal(existsSync(join(result.work, "gone.txt")), false);
	if (!win32) assert.equal(statSync(join(result.work, "tool.sh")).mode & 0o777, 0o755);
	assert.equal(work("show", ":app.cjs"), "module.exports = 2;\n");
	assert.equal(readFileSync(join(result.work, "app.cjs"), "utf8"), "module.exports = 3;\n");
	assert.equal(spawnSync(process.execPath, ["probe.cjs"], { cwd: result.work }).status, 0);
});

test("S4: pnpm-style links resolve, workspace packages retarget into the scratch, nested installs are mirrored", { skip: win32 }, t => {
	const f = fixture(t), s = f.source;
	addTracked(f, { "packages/pkg/index.js": "module.exports = 'base:' + require('inner');\n" });
	f.git("commit", "-qm", "workspace package", "--", "packages/pkg/index.js");
	writeFileSync(join(s, "packages/pkg/index.js"), "module.exports = 'live:' + require('inner');\n");
	mkdirSync(join(s, "packages/pkg/node_modules/inner"), { recursive: true });
	writeFileSync(join(s, "packages/pkg/node_modules/inner/index.js"), "module.exports = 'inner';\n");
	mkdirSync(join(s, "node_modules/.pnpm/foo@1/node_modules/foo"), { recursive: true });
	writeFileSync(join(s, "node_modules/.pnpm/foo@1/node_modules/foo/index.js"), "module.exports = 'foo';\n");
	symlinkSync(".pnpm/foo@1/node_modules/foo", join(s, "node_modules/foo"));
	mkdirSync(join(s, "node_modules/@ws"));
	symlinkSync("../../packages/pkg", join(s, "node_modules/@ws/pkg"));
	const result = f.prepare([]);
	assert.equal(result.status, 0, result.receipt?.reason ?? result.stderr);
	assert.deepEqual(result.receipt.linkedDependencies, ["node_modules", "packages/pkg/node_modules"]);
	const work = realpathSync(result.work);
	const probe = spawnSync(process.execPath, ["-e", "console.log(JSON.stringify([require('foo'), require('@ws/pkg'), require.resolve('@ws/pkg'), require('local-dep')]))"], { cwd: work, encoding: "utf8" });
	assert.equal(probe.status, 0, probe.stderr);
	assert.deepEqual(JSON.parse(probe.stdout), ["foo", "live:inner", join(work, "packages/pkg/index.js"), 42]);
	for (const dir of ["node_modules", "node_modules/@ws", "packages/pkg/node_modules"]) assert.ok(lstatSync(join(work, dir)).isDirectory(), dir);
	for (const entry of ["node_modules/foo", "node_modules/@ws/pkg", "packages/pkg/node_modules/inner"]) assert.ok(lstatSync(join(work, entry)).isSymbolicLink(), entry);
});

test("S4: an explicit ignored dependency directory is linked", t => {
	const f = fixture(t);
	mkdirSync(join(f.source, ".git", "info"), { recursive: true });
	appendFileSync(join(f.source, ".git", "info", "exclude"), "deps-cache/\n");
	mkdirSync(join(f.source, "deps-cache"));
	writeFileSync(join(f.source, "deps-cache", "lib.js"), "module.exports = 'cache';\n");
	const result = f.prepare([], undefined, [], f.baseline, { dependencies: ["deps-cache"] });
	assert.equal(result.status, 0, result.receipt?.reason ?? result.stderr);
	assert.deepEqual(result.receipt.linkedDependencies, ["deps-cache", "node_modules"]);
	assert.ok(lstatSync(join(result.work, "deps-cache")).isDirectory());
	if (!win32) assert.ok(lstatSync(join(result.work, "deps-cache", "lib.js")).isSymbolicLink());
	assert.equal(readFileSync(join(result.work, "deps-cache", "lib.js"), "utf8"), "module.exports = 'cache';\n");
});

test("S4: an explicit dependency that is tracked or missing fails before probes", t => {
	const f = fixture(t);
	addTracked(f, { "lib/x.js": "module.exports = 1;\n" });
	for (const dependency of ["lib", "missing-cache"]) {
		const result = f.prepare([], undefined, [], f.baseline, { dependencies: [dependency] });
		assert.equal(result.status, 1);
		assert.match(result.receipt.reason, /dependency must be an existing ignored directory/);
		assert.equal(result.receipt.probesRun, 0);
		assert.equal(existsSync(result.work), false);
	}
});

test("S4: a sensitive entry inside a dependency directory is never linked and is reported", t => {
	const f = fixture(t), sensitive = ["node_modules", ".e" + "nv"];
	mkdirSync(join(f.source, ...sensitive));
	writeFileSync(join(f.source, ...sensitive, "token"), "DUMMY=1\n");
	const result = f.prepare([]);
	assert.equal(result.status, 0, result.receipt?.reason ?? result.stderr);
	assert.deepEqual(result.receipt.skippedSensitive, [sensitive.join("/")]);
	assert.equal(existsSync(join(result.work, ...sensitive)), false);
	assert.ok(existsSync(join(result.work, "node_modules", "local-dep", "index.js")));
});

test("S5: a tracked symlink is present in the scratch as that symlink", { skip: win32 }, t => {
	const f = fixture(t);
	symlinkSync("app.cjs", join(f.source, "link.cjs"));
	f.git("add", "link.cjs");
	const result = f.prepare([]);
	assert.equal(result.status, 0, result.receipt?.reason ?? result.stderr);
	assert.ok(lstatSync(join(result.work, "link.cjs")).isSymbolicLink());
	assert.equal(readlinkSync(join(result.work, "link.cjs")), "app.cjs");
	assert.equal(readFileSync(join(result.work, "link.cjs"), "utf8"), "module.exports = 3;\n");
});

test("S5: a submodule gitlink entry fails with a concrete reason", t => {
	const f = fixture(t);
	f.git("update-index", "--add", "--cacheinfo", `160000,${f.baseline},sub`);
	refused(f.prepare([]), "unsupported index: submodules or conflicts");
});

test("S6: the baseline tree holds the baseline commit, skips sensitive files and names changed manifests", t => {
	const f = fixture(t), secret = ".e" + "nv";
	addTracked(f, { [secret]: "DUMMY=1\n", "package.json": "{\"version\":1}\n" });
	f.git("commit", "-qm", "manifest", "--", secret, "package.json");
	const baseline = f.git("rev-parse", "HEAD");
	writeFileSync(join(f.source, "package.json"), "{\"version\":2}\n");
	f.git("commit", "-qm", "bump", "--", "package.json");
	const result = f.prepare(["selected [x].cjs"], undefined, [], baseline);
	assert.equal(result.status, 0, result.receipt?.reason ?? result.stderr);
	const baselineWork = result.receipt.baselineWork;
	assert.equal(baselineWork, join(realpathSync(result.scratch), "baseline"));
	assert.equal(result.receipt.baseline, baseline);
	assert.equal(result.receipt.head, f.git("rev-parse", "HEAD"));
	assert.equal(execFileSync("git", ["rev-parse", "HEAD"], { cwd: baselineWork, env, encoding: "utf8" }).trim(), baseline);
	assert.equal(readFileSync(join(baselineWork, "app.cjs"), "utf8"), "module.exports = 1;\n");
	assert.equal(readFileSync(join(baselineWork, "package.json"), "utf8"), "{\"version\":1}\n");
	assert.equal(readFileSync(join(result.work, "app.cjs"), "utf8"), "module.exports = 3;\n");
	assert.equal(existsSync(join(baselineWork, secret)), false);
	assert.deepEqual(result.receipt.skippedSensitive, [secret]);
	assert.ok(existsSync(join(baselineWork, "node_modules", "local-dep", "index.js")));
	assert.deepEqual(result.receipt.dependencyManifestChanges, ["package.json"]);
});
