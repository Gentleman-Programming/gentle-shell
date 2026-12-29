import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, truncateSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import test from "node:test";

const helper = new URL("../scripts/prepare-verifier.mjs", import.meta.url);
// S9 / #3435: Git for Windows rejects NUL; /dev/null works on every platform.
const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const win32 = process.platform === "win32";
// Native realpath expands Windows 8.3 short names (C:\Users\RUNNER~1) and Git's forward slashes into the long form
// the preparer and Git report; the JS realpathSync keeps the short form.
const nativePath = (path: string) => realpathSync.native(path);
// S2/S7: what preparation must never change in the source repository (fsmonitor disabled so reading cannot run it,
// optional locks off so this status read never refreshes the index it compares).
const sourceState = (dir: string) => {
	const g = (...args: string[]) => execFileSync("git", ["-c", "core.fsmonitor=false", ...args], { cwd: dir, env: { ...env, GIT_OPTIONAL_LOCKS: "0" }, encoding: "utf8" });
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

// gentle-shell#3385: BSD mktemp -d ignores TMPDIR and lands under /tmp (or os.tmpdir()), so any system temp root is accepted.
test("#3385: a scratch under /tmp is accepted while TMPDIR points elsewhere", { skip: win32 }, t => {
	const f = fixture(t), elsewhere = join(f.root, "tmpdir"), scratch = mkdtempSync(join(realpathSync("/tmp"), "gentle-verifier-3385-"));
	t.after(() => rmSync(scratch, { recursive: true, force: true }));
	mkdirSync(elsewhere);
	const result = spawnSync(process.execPath, [fileURLToPath(helper), f.source, scratch, JSON.stringify({ include: ["selected [x].cjs"], checks: ["node probe.cjs"] })],
		{ env: { ...env, TMPDIR: elsewhere }, encoding: "utf8" });
	assert.equal(result.status, 0, result.stdout + result.stderr);
	assert.equal(JSON.parse(result.stdout).status, "ready");
	assert.equal(spawnSync(process.execPath, ["probe.cjs"], { cwd: join(scratch, "work") }).status, 0);
});

// #3385 on macOS: /usr/bin/mktemp -d uses the per-user temp directory even when TMPDIR points elsewhere.
test("#3385: a scratch made by BSD /usr/bin/mktemp -d is accepted while TMPDIR points elsewhere", { skip: process.platform !== "darwin" }, t => {
	const f = fixture(t), elsewhere = join(f.root, "elsewhere"), scratch = execFileSync("/usr/bin/mktemp", ["-d"], { encoding: "utf8" }).trim();
	t.after(() => rmSync(scratch, { recursive: true, force: true }));
	mkdirSync(elsewhere);
	const result = spawnSync(process.execPath, [fileURLToPath(helper), f.source, scratch, JSON.stringify({ include: ["selected [x].cjs"], checks: ["node probe.cjs"] })],
		{ env: { ...env, TMPDIR: elsewhere }, encoding: "utf8" });
	assert.equal(result.status, 0, result.stdout + result.stderr);
	assert.equal(JSON.parse(result.stdout).status, "ready");
});

// S2 (T3, L18): `git diff` refreshed and rewrote the source index for a touched but unchanged tracked file.
test("S2: a touched but unchanged tracked file never rewrites the source index and prepares ready", t => { const f = fixture(t), path = join(f.source, "probe.cjs"), later = new Date(Date.now() + 5000); utimesSync(path, later, later); const index = readFileSync(join(f.source, ".git", "index")); const result = f.prepare([]); assert.equal(result.receipt.status, "ready", result.receipt.reason); assert.deepEqual(readFileSync(join(f.source, ".git", "index")), index); });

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
	assert.deepEqual(Object.keys(result.receipt).sort(), ["baseline", "baselineWork", "dependencyManifestChanges", "durationMs", "excludedRuntimeArtifacts", "fileCount", "head", "linkedDependencies", "payloadBytes", "probesRun", "retargetedEditables", "skippedSensitive", "status", "submodules", "work"]);
	assert.deepEqual(result.receipt.skippedSensitive, []);
	assert.deepEqual(result.receipt.submodules, []);
	assert.deepEqual(result.receipt.retargetedEditables, []);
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
const linkedWorktree = (t: any, at = "linked") => {
	const f = fixture(t), worktree = join(f.root, at);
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
	assert.equal(nativePath(work("rev-parse", "--absolute-git-dir")), join(nativePath(result.work), ".git"));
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

// Directory links in fixtures: a junction with an absolute target on Windows (no privilege needed), a relative symlink elsewhere.
const directoryLink = (to: string, at: string) => win32 ? symlinkSync(join(at, "..", to), at, "junction") : symlinkSync(to, at);

test("S4: pnpm-style links resolve, workspace packages retarget into the scratch, nested installs are mirrored", t => {
	const f = fixture(t), s = f.source;
	addTracked(f, { "packages/pkg/index.js": "module.exports = 'base:' + require('inner');\n" });
	f.git("commit", "-qm", "workspace package", "--", "packages/pkg/index.js");
	writeFileSync(join(s, "packages/pkg/index.js"), "module.exports = 'live:' + require('inner');\n");
	mkdirSync(join(s, "packages/pkg/node_modules/inner"), { recursive: true });
	writeFileSync(join(s, "packages/pkg/node_modules/inner/index.js"), "module.exports = 'inner';\n");
	mkdirSync(join(s, "node_modules/.pnpm/foo@1/node_modules/foo"), { recursive: true });
	writeFileSync(join(s, "node_modules/.pnpm/foo@1/node_modules/foo/index.js"), "module.exports = 'foo';\n");
	directoryLink(".pnpm/foo@1/node_modules/foo", join(s, "node_modules/foo"));
	mkdirSync(join(s, "node_modules/@ws"));
	directoryLink("../../packages/pkg", join(s, "node_modules/@ws/pkg"));
	const result = f.prepare([]);
	assert.equal(result.status, 0, result.receipt?.reason ?? result.stderr);
	assert.deepEqual(result.receipt.linkedDependencies, ["node_modules", "packages/pkg/node_modules"]);
	const work = nativePath(result.work);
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

// S24: a linked worktree under the main worktree (`.worktrees/wt`) without its own node_modules, as Josh's checkout.
// The scratch lives outside the main worktree, so Node cannot reach the main node_modules by walking up.
const nestedWorktree = (t: any) => {
	const l = linkedWorktree(t, join("source", ".worktrees", "wt"));
	const prepare = (include: string[]) => {
		const scratch = mkdtempSync(join(l.f.root, "copy-")), before = [sourceState(l.f.source), sourceState(l.worktree)];
		const result = spawnSync(process.execPath, [fileURLToPath(helper), l.worktree, scratch, JSON.stringify({ include, baseline: l.f.baseline, checks: ["node probe.cjs"] })], { env, encoding: "utf8" });
		assert.deepEqual([sourceState(l.f.source), sourceState(l.worktree)], before, "preparation never writes to either worktree");
		return { ...result, work: join(scratch, "work"), receipt: result.stdout ? JSON.parse(result.stdout) : undefined };
	};
	return { ...l, prepare };
};
const nodeIn = (dir: string, code: string) => spawnSync(process.execPath, ["-e", code], { cwd: dir, encoding: "utf8" });

test("S24: a linked worktree without node_modules links the main worktree's into work and baseline; neither worktree changes", t => {
	const l = nestedWorktree(t), before = l.snapshot();
	assert.equal(existsSync(join(l.worktree, "node_modules")), false);
	const result = l.prepare(["selected [x].cjs"]);
	assert.equal(result.status, 0, result.stdout + result.stderr);
	assert.equal(result.receipt.status, "ready");
	assert.deepEqual(result.receipt.linkedDependencies, ["node_modules"]);
	assert.equal("mainWorktreeFallback" in result.receipt, false, "a resolved main worktree adds no receipt field");
	for (const tree of [result.work, result.receipt.baselineWork]) {
		assert.ok(lstatSync(join(tree, "node_modules")).isDirectory(), tree);
		const probe = nodeIn(tree, "console.log(require('local-dep'))");
		assert.equal(probe.stdout.trim(), "42", probe.stderr);
	}
	const probe = spawnSync(process.execPath, ["probe.cjs"], { cwd: result.work, encoding: "utf8" });
	assert.equal(probe.status, 0, probe.stderr);
	assert.deepEqual(l.snapshot(), before);
});

test("S24: the linked worktree's own node_modules wins over the main worktree's", t => {
	const l = nestedWorktree(t);
	mkdirSync(join(l.worktree, "node_modules", "local-dep"), { recursive: true });
	writeFileSync(join(l.worktree, "node_modules", "local-dep", "index.js"), "module.exports = 99;\n");
	mkdirSync(join(l.f.source, "node_modules", "main-only"));
	writeFileSync(join(l.f.source, "node_modules", "main-only", "index.js"), "module.exports = 1;\n");
	const result = l.prepare([]);
	assert.equal(result.status, 0, result.stdout + result.stderr);
	assert.deepEqual(result.receipt.linkedDependencies, ["node_modules"]);
	assert.equal(nodeIn(result.work, "console.log(require('local-dep'))").stdout.trim(), "99");
	assert.notEqual(nodeIn(result.work, "require('main-only')").status, 0, "the main worktree's entries are not merged in");
});

test("S24: a linked worktree whose node_modules links to the main worktree's install still gets the main install", t => {
	const l = nestedWorktree(t);
	directoryLink("../../node_modules", join(l.worktree, "node_modules"));
	const before = l.snapshot(); // Git lists the link as untracked: `node_modules/` ignores only directories
	assert.equal(nodeIn(l.worktree, "console.log(require('local-dep'))").stdout.trim(), "42", "the candidate resolves through its link");
	const result = l.prepare([]);
	assert.equal(result.status, 0, result.stdout + result.stderr);
	assert.equal(result.receipt.status, "ready");
	assert.deepEqual(result.receipt.linkedDependencies, ["node_modules"]);
	for (const tree of [result.work, result.receipt.baselineWork]) {
		const stat = lstatSync(join(tree, "node_modules"));
		assert.ok(stat.isDirectory() && !stat.isSymbolicLink(), tree);
		const probe = nodeIn(tree, "console.log(require('local-dep'))");
		assert.equal(probe.stdout.trim(), "42", probe.stderr);
	}
	assert.deepEqual(l.snapshot(), before);
});

test("S24: a linked worktree's node_modules link to an unrelated directory is never followed; the main install is used", t => {
	const l = nestedWorktree(t), elsewhere = mkdtempSync(join(l.f.root, "elsewhere-"));
	mkdirSync(join(elsewhere, "local-dep"));
	writeFileSync(join(elsewhere, "local-dep", "index.js"), "module.exports = 666;\n");
	writeFileSync(join(elsewhere, "unrelated-marker"), "outside\n");
	directoryLink(relative(l.worktree, elsewhere), join(l.worktree, "node_modules"));
	assert.equal(nodeIn(l.worktree, "console.log(require('local-dep'))").stdout.trim(), "666");
	const result = l.prepare([]);
	assert.equal(result.status, 0, result.stdout + result.stderr);
	assert.deepEqual(result.receipt.linkedDependencies, ["node_modules"]);
	for (const tree of [result.work, result.receipt.baselineWork]) {
		const stat = lstatSync(join(tree, "node_modules"));
		assert.ok(stat.isDirectory() && !stat.isSymbolicLink(), tree);
		assert.equal(existsSync(join(tree, "node_modules", "unrelated-marker")), false, "the link target's contents never reach the scratch");
		assert.equal(nodeIn(tree, "console.log(require('local-dep'))").stdout.trim(), "42");
	}
});

test("S24: a workspace link in the main worktree's node_modules retargets into the scratch tree", t => {
	const l = nestedWorktree(t), main = l.f.source;
	mkdirSync(join(main, "packages/pkg"), { recursive: true });
	writeFileSync(join(main, "packages/pkg/index.js"), "module.exports = 'main';\n");
	mkdirSync(join(main, "node_modules/@ws"));
	directoryLink("../../packages/pkg", join(main, "node_modules/@ws/pkg"));
	mkdirSync(join(l.worktree, "packages/pkg"), { recursive: true });
	writeFileSync(join(l.worktree, "packages/pkg/index.js"), "module.exports = 'candidate';\n");
	l.wt("add", "packages/pkg/index.js");
	const result = l.prepare([]);
	assert.equal(result.status, 0, result.stdout + result.stderr);
	const work = nativePath(result.work), probe = nodeIn(work, "console.log(JSON.stringify([require('@ws/pkg'), require.resolve('@ws/pkg')]))");
	assert.equal(probe.status, 0, probe.stderr);
	assert.deepEqual(JSON.parse(probe.stdout), ["candidate", join(work, "packages/pkg/index.js")]);
});

test("S24: a sensitive entry inside the main worktree's node_modules is never linked and is reported", t => {
	const l = nestedWorktree(t), sensitive = ["node_modules", ".e" + "nv"];
	mkdirSync(join(l.f.source, ...sensitive));
	writeFileSync(join(l.f.source, ...sensitive, "token"), "DUMMY=1\n");
	const result = l.prepare([]);
	assert.equal(result.status, 0, result.stdout + result.stderr);
	assert.deepEqual(result.receipt.skippedSensitive, [sensitive.join("/")]);
	for (const tree of [result.work, result.receipt.baselineWork]) assert.equal(existsSync(join(tree, ...sensitive)), false);
	assert.ok(existsSync(join(result.work, "node_modules", "local-dep", "index.js")));
});

test("S24 / S17: an editable install in the main worktree's venv is retargeted into the scratch tree", t => {
	const l = nestedWorktree(t), main = nativePath(l.f.source), site = join(".venv", "lib", "python3.12", "site-packages");
	mkdirSync(join(main, ".git", "info"), { recursive: true });
	appendFileSync(join(main, ".git", "info", "exclude"), ".venv/\n");
	mkdirSync(join(main, site), { recursive: true });
	writeFileSync(join(main, ".venv", "pyvenv.cfg"), "home = /usr/bin\n");
	writeFileSync(join(main, site, "proj.pth"), join(main, "src") + "\n");
	const result = l.prepare([]);
	assert.equal(result.status, 0, result.stdout + result.stderr);
	assert.deepEqual(result.receipt.linkedDependencies, [".venv", "node_modules"]);
	assert.deepEqual(result.receipt.retargetedEditables, [".venv/lib/python3.12/site-packages/proj.pth"]);
	assert.equal(readFileSync(join(result.work, site, "proj.pth"), "utf8"), join(nativePath(result.work), "src") + "\n");
});

test("S25: a nested node_modules mirrored from the main worktree resolves into the main worktree's store, not the linked worktree's own", t => {
	const l = nestedWorktree(t), main = l.f.source;
	for (const [tree, version] of [[l.worktree, 1], [main, 2]] as const) {
		mkdirSync(join(tree, `node_modules/.pnpm/foo@${version}/node_modules/foo`), { recursive: true });
		writeFileSync(join(tree, `node_modules/.pnpm/foo@${version}/node_modules/foo/index.js`), `module.exports = ${version};\n`);
		directoryLink(`.pnpm/foo@${version}/node_modules/foo`, join(tree, "node_modules/foo"));
	}
	addTracked(l.f, { "packages/app/package.json": "{}\n" });
	mkdirSync(join(main, "packages/app/node_modules"), { recursive: true });
	directoryLink("../../../node_modules/.pnpm/foo@2/node_modules/foo", join(main, "packages/app/node_modules/foo"));
	const result = l.prepare([]);
	assert.equal(result.status, 0, result.stdout + result.stderr);
	assert.deepEqual(result.receipt.linkedDependencies, ["node_modules", "packages/app/node_modules"]);
	const probe = nodeIn(join(result.work, "packages/app"), "console.log(require('foo'))");
	assert.equal(probe.stdout.trim(), "2", probe.stderr);
	assert.equal(nodeIn(result.work, "console.log(require('foo'))").stdout.trim(), "1", "the linked worktree's own root still wins at the root");
});

test("S26: a linked worktree of a bare clone prepares ready and the receipt says why the main-worktree fallback was unavailable", t => {
	const f = fixture(t), bare = join(f.root, "bare.git"), worktree = join(f.root, "bare-wt");
	execFileSync("git", ["clone", "-q", "--bare", f.source, bare], { env });
	execFileSync("git", ["worktree", "add", "-q", worktree], { cwd: bare, env });
	const result = run(worktree, { include: [], checks: ["node probe.cjs"] });
	assert.equal(result.status, 0, result.stdout + result.stderr);
	assert.equal(result.receipt.status, "ready");
	assert.deepEqual(result.receipt.linkedDependencies, []);
	// Git's own text varies by version and locale; the stable contract is the prefix and a non-empty reason.
	assert.match(result.receipt.mainWorktreeFallback, /^unavailable: \S/);
});

test("S27: an editable install in the main worktree's venv that cannot be retargeted names the file in the main worktree", t => {
	const l = nestedWorktree(t), main = nativePath(l.f.source), site = ".venv/lib/python3.12/site-packages";
	appendFileSync(join(main, ".git", "info", "exclude"), ".venv/\n");
	mkdirSync(join(main, site), { recursive: true });
	writeFileSync(join(main, ".venv", "pyvenv.cfg"), "home = /usr/bin\n");
	writeFileSync(join(main, site, "__editable___proj_finder.py"), finderModule(`r${pyString(join(main, "src", "proj"))}`));
	const result = l.prepare([]);
	assert.equal(result.status, 1);
	assert.equal(result.receipt.status, "setup-failed");
	assert.equal(result.receipt.reason, `editable install cannot be retargeted into the scratch: ${site}/__editable___proj_finder.py in the main worktree ${main} names that worktree outside a path line or plain string literal`);
	assert.equal(result.receipt.probesRun, 0);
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

test("S5/S11: unmerged index entries fail with a concrete reason", t => {
	const f = fixture(t), blob = f.git("rev-parse", "HEAD:app.cjs");
	execFileSync("git", ["update-index", "--index-info"], { cwd: f.source, env, input: `0 ${"0".repeat(blob.length)}\tapp.cjs\n100644 ${blob} 1\tapp.cjs\n100644 ${blob} 2\tapp.cjs\n100644 ${blob} 3\tapp.cjs\n` });
	assert.match(f.git("ls-files", "--unmerged"), /app\.cjs/);
	const before = f.snapshot();
	refused(f.prepare([]), "unsupported index: conflicts");
	assert.deepEqual(f.snapshot(), before);
});

test("S9 / #3435: the preparer sets GIT_CONFIG_GLOBAL to /dev/null on every platform and prepares with it", t => {
	const text = readFileSync(helper, "utf8");
	assert.match(text, /GIT_CONFIG_GLOBAL: "\/dev\/null"/);
	assert.doesNotMatch(text, /"NUL"/);
	const f = fixture(t), scratch = mkdtempSync(join(f.root, "copy-"));
	// The rejected Windows spelling in the parent env is replaced by the preparer's own value, never inherited.
	const result = spawnSync(process.execPath, [fileURLToPath(helper), f.source, scratch, JSON.stringify({ include: ["selected [x].cjs"], checks: ["node probe.cjs"] })],
		{ env: { ...env, GIT_CONFIG_GLOBAL: "NUL" }, encoding: "utf8" });
	assert.equal(result.status, 0, result.stdout + result.stderr);
	assert.equal(JSON.parse(result.stdout).status, "ready");
	assert.equal(spawnSync(process.execPath, ["probe.cjs"], { cwd: join(scratch, "work") }).status, 0);
});

// S22: a source owned by another user (SMB shares) is refused with "detected dubious ownership" unless safe.directory
// trusts it. Git's GIT_TEST_ASSUME_DIFFERENT_OWNER simulates that owner; the preparer strips GIT_* from its own env,
// so a git shim first on PATH sets it only for git commands started inside the source repository.
test("S22: only safe.directory entries from protected scopes let the preparer open a foreign-owned source", { skip: win32 }, t => {
	const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
	const f = fixture(t), source = nativePath(f.source), shims = join(f.root, "shims"), globalConfig = join(f.root, "global.gitconfig");
	mkdirSync(shims);
	writeFileSync(join(shims, "git"), `#!/bin/sh\ncase "$(pwd -P)/" in '${source}/'*) GIT_TEST_ASSUME_DIFFERENT_OWNER=1; export GIT_TEST_ASSUME_DIFFERENT_OWNER;; esac\nexec '${realGit}' "$@"\n`);
	chmodSync(join(shims, "git"), 0o755);
	const prepare = (extra: NodeJS.ProcessEnv) => {
		const scratch = mkdtempSync(join(f.root, "copy-")), before = sourceState(f.source);
		const result = spawnSync(process.execPath, [fileURLToPath(helper), f.source, scratch, JSON.stringify({ include: ["selected [x].cjs"], checks: ["node probe.cjs"] })],
			{ env: { ...env, PATH: `${shims}:${process.env.PATH}`, ...extra }, encoding: "utf8" });
		assert.deepEqual(sourceState(f.source), before, "preparation never writes to the source repository");
		return { ...result, receipt: JSON.parse(result.stdout), work: join(scratch, "work") };
	};
	const ready = (result: ReturnType<typeof prepare>) => {
		assert.equal(result.status, 0, result.stdout + result.stderr);
		assert.equal(result.receipt.status, "ready");
		assert.equal(spawnSync(process.execPath, ["probe.cjs"], { cwd: result.work }).status, 0);
	};
	const refusedOwnership = (result: ReturnType<typeof prepare>) => {
		assert.equal(result.status, 1, result.stdout + result.stderr);
		assert.equal(result.receipt.status, "setup-failed");
		assert.match(result.receipt.reason, /detected dubious ownership/);
		assert.equal(result.receipt.probesRun, 0);
		assert.deepEqual(result.receipt.unrunChecks, ["node probe.cjs"]);
	};
	// Without any trust the shim reproduces the user's failure.
	refusedOwnership(prepare({}));
	// The user's global safe.directory naming the source is honored.
	writeFileSync(globalConfig, `[safe]\n\tdirectory = ${source}\n`);
	ready(prepare({ GIT_CONFIG_GLOBAL: globalConfig }));
	// The wildcard is forwarded verbatim; Git does the matching.
	writeFileSync(globalConfig, "[safe]\n\tdirectory = *\n");
	ready(prepare({ GIT_CONFIG_GLOBAL: globalConfig }));
	// A value only in the repository's own config is never forwarded, even when the caller's GIT_DIR exposes it.
	f.git("config", "safe.directory", source);
	refusedOwnership(prepare({}));
	refusedOwnership(prepare({ GIT_DIR: join(source, ".git") }));
});

// S11 / gentle-shell#3583: gitlinks are cloned at the commit the superproject index records; the source is never written.
function submoduleFixture(t: any) {
	const root = mkdtempSync(join(tmpdir(), "gentle-verifier-sub-")), secret = ".e" + "nv";
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const author = { GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid" };
	const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "core.autocrlf=false", ...args], { cwd, env: { ...env, ...author }, encoding: "utf8" }).trim();
	const nested = join(root, "nested"), sub = join(root, "sub"), repo = join(root, "repo");
	git(root, "init", "-q", "nested");
	writeFileSync(join(nested, "n.txt"), "nested\n");
	git(nested, "add", "n.txt"); git(nested, "commit", "-qm", "n");
	git(root, "init", "-q", "sub");
	git(sub, "commit", "-q", "--allow-empty", "-m", "s");
	writeFileSync(join(sub, "lib.txt"), "lib v1\n");
	writeFileSync(join(sub, ".gitignore"), "node_modules/\n");
	writeFileSync(join(sub, secret), "DUMMY=1\n");
	git(sub, "add", "-f", "lib.txt", ".gitignore", secret);
	git(sub, "-c", "protocol.file.allow=always", "submodule", "add", "-q", "../nested", "deep");
	git(sub, "commit", "-qm", "lib");
	git(root, "init", "-q", "repo");
	writeFileSync(join(repo, "a.txt"), "a\n");
	git(repo, "add", "a.txt");
	git(repo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", "../sub", "external/sub");
	git(repo, "-c", "protocol.file.allow=always", "submodule", "update", "-q", "--init", "--recursive");
	git(repo, "commit", "-qm", "init");
	const source = join(repo, "external", "sub");
	mkdirSync(join(source, "node_modules", "dep"), { recursive: true });
	writeFileSync(join(source, "node_modules", "dep", "index.js"), "module.exports = 'dep';\n");
	const plan = { include: ["a.txt"], checks: ["cat a.txt"] };
	return { root, repo, source, secret, git, plan, subHead: git(source, "rev-parse", "HEAD"), nestedHead: git(join(source, "deep"), "rev-parse", "HEAD") };
}
const head = (dir: string) => execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, env, encoding: "utf8" }).trim();

test("S11 / #3583: an initialized submodule is a shared clone at the recorded commit, nested submodules too", t => {
	const s = submoduleFixture(t), result = run(s.repo, s.plan);
	assert.equal(result.status, 0, result.stdout + result.stderr);
	assert.equal(result.receipt.status, "ready");
	assert.equal(readFileSync(join(result.work, "a.txt"), "utf8"), "a\n");
	const sub = join(result.work, "external", "sub"), deep = join(sub, "deep");
	assert.equal(head(sub), s.subHead);
	assert.equal(nativePath(execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: sub, env, encoding: "utf8" }).trim()), nativePath(sub));
	assert.ok(existsSync(join(sub, ".git", "objects", "info", "alternates")));
	assert.equal(readFileSync(join(sub, "lib.txt"), "utf8"), "lib v1\n");
	assert.equal(head(deep), s.nestedHead);
	assert.equal(readFileSync(join(deep, "n.txt"), "utf8"), "nested\n");
	assert.deepEqual(result.receipt.submodules, [{ path: "external/sub", commit: s.subHead, drift: false }, { path: "external/sub/deep", commit: s.nestedHead, drift: false }]);
	assert.equal(existsSync(join(sub, s.secret)), false);
	assert.deepEqual(result.receipt.skippedSensitive, [`external/sub/${s.secret}`]);
	assert.deepEqual(result.receipt.linkedDependencies, ["external/sub/node_modules"]);
	assert.equal(readFileSync(join(sub, "node_modules", "dep", "index.js"), "utf8"), "module.exports = 'dep';\n");
	assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: result.work, env, encoding: "utf8" }), "");
});

test("S11 / #3583: unstaged changes inside a source submodule are reported as drift, never copied", t => {
	const s = submoduleFixture(t);
	writeFileSync(join(s.source, "lib.txt"), "lib live\n");
	const result = run(s.repo, s.plan);
	assert.equal(result.status, 0, result.stdout + result.stderr);
	assert.equal(result.receipt.status, "ready");
	assert.deepEqual(result.receipt.submodules, [{ path: "external/sub", commit: s.subHead, drift: true }, { path: "external/sub/deep", commit: s.nestedHead, drift: false }]);
	assert.equal(readFileSync(join(result.work, "external", "sub", "lib.txt"), "utf8"), "lib v1\n");
	assert.equal(readFileSync(join(s.source, "lib.txt"), "utf8"), "lib live\n");
});

test("S11 / #3583: a source submodule HEAD away from the recorded commit is drift", t => {
	const s = submoduleFixture(t);
	s.git(s.source, "commit", "-q", "--allow-empty", "-m", "moved");
	const result = run(s.repo, s.plan);
	assert.equal(result.status, 0, result.stdout + result.stderr);
	assert.deepEqual(result.receipt.submodules[0], { path: "external/sub", commit: s.subHead, drift: true });
	assert.equal(head(join(result.work, "external", "sub")), s.subHead);
});

test("S2: a touched but unchanged file in a source submodule rewrites neither index and is no drift", t => {
	const s = submoduleFixture(t), later = new Date(Date.now() + 5000);
	for (const path of [join(s.repo, "a.txt"), join(s.source, "lib.txt")]) utimesSync(path, later, later);
	const indexes = [s.repo, s.source].map(dir => join(s.git(dir, "rev-parse", "--absolute-git-dir"), "index"));
	const before = indexes.map(path => readFileSync(path));
	const result = run(s.repo, s.plan);
	assert.equal(result.receipt.status, "ready", result.receipt.reason);
	assert.deepEqual(result.receipt.submodules[0], { path: "external/sub", commit: s.subHead, drift: false });
	assert.deepEqual(indexes.map(path => readFileSync(path)), before);
});

// S2 (T3, L18): a clone whose origin is the source would let `git push origin` from the scratch write source refs.
test("S2: every clone has no remote, so a probe cannot push or fetch toward the source", t => {
	const s = submoduleFixture(t), baseline = s.git(s.repo, "rev-parse", "HEAD"), refs = [s.repo, s.source].map(dir => s.git(dir, "for-each-ref"));
	const result = run(s.repo, { ...s.plan, baseline });
	assert.equal(result.receipt.status, "ready", result.receipt.reason);
	const clones = [result.work, join(result.work, "external", "sub"), join(result.work, "external", "sub", "deep"), result.receipt.baselineWork, join(result.receipt.baselineWork, "external", "sub")];
	for (const clone of clones) {
		assert.equal(execFileSync("git", ["remote"], { cwd: clone, env, encoding: "utf8" }), "", clone);
		assert.notEqual(spawnSync("git", ["push", "origin", "HEAD:refs/heads/x"], { cwd: clone, env, encoding: "utf8" }).status, 0, clone);
		assert.notEqual(spawnSync("git", ["fetch", "origin"], { cwd: clone, env, encoding: "utf8" }).status, 0, clone);
		assert.ok(existsSync(join(clone, ".git", "objects", "info", "alternates")), clone);
	}
	assert.deepEqual([s.repo, s.source].map(dir => s.git(dir, "for-each-ref")), refs);
});

test("S11 / #3583: an uninitialized submodule is the empty directory Git leaves", t => {
	const s = submoduleFixture(t), clone = join(s.root, "clone");
	s.git(s.root, "clone", "-q", s.repo, clone);
	assert.deepEqual(readdirSync(join(clone, "external", "sub")), []);
	const result = run(clone, s.plan);
	assert.equal(result.status, 0, result.stdout + result.stderr);
	assert.equal(result.receipt.status, "ready");
	assert.deepEqual(readdirSync(join(result.work, "external", "sub")), []);
	assert.deepEqual(result.receipt.submodules, [{ path: "external/sub", commit: s.subHead, drift: false }]);
	assert.equal(readFileSync(join(result.work, "a.txt"), "utf8"), "a\n");
});

test("S11 / #3583: a recorded commit missing from the source submodule fails with a concrete reason", t => {
	const s = submoduleFixture(t), missing = "1".repeat(s.subHead.length);
	s.git(s.repo, "update-index", "--cacheinfo", `160000,${missing},external/sub`);
	const result = run(s.repo, s.plan);
	assert.equal(result.status, 1);
	assert.equal(result.receipt.status, "setup-failed");
	assert.equal(result.receipt.reason, `submodule external/sub: recorded commit ${missing} is not in the source submodule`);
	assert.equal(result.receipt.probesRun, 0);
	assert.deepEqual(result.receipt.unrunChecks, ["cat a.txt"]);
});

test("S11 / #3583: the baseline tree clones each submodule at the baseline's recorded commit", t => {
	const s = submoduleFixture(t), baseline = s.git(s.repo, "rev-parse", "HEAD");
	writeFileSync(join(s.source, "lib.txt"), "lib v2\n");
	s.git(s.source, "commit", "-qam", "v2");
	const bumped = s.git(s.source, "rev-parse", "HEAD");
	s.git(s.repo, "add", "external/sub"); s.git(s.repo, "commit", "-qm", "bump");
	const result = run(s.repo, { ...s.plan, baseline });
	assert.equal(result.status, 0, result.stdout + result.stderr);
	const baselineSub = join(result.receipt.baselineWork, "external", "sub"), workSub = join(result.work, "external", "sub");
	assert.equal(head(baselineSub), s.subHead);
	assert.equal(readFileSync(join(baselineSub, "lib.txt"), "utf8"), "lib v1\n");
	assert.equal(readFileSync(join(baselineSub, "deep", "n.txt"), "utf8"), "nested\n");
	assert.equal(readFileSync(join(baselineSub, "node_modules", "dep", "index.js"), "utf8"), "module.exports = 'dep';\n");
	assert.equal(head(workSub), bumped);
	assert.equal(readFileSync(join(workSub, "lib.txt"), "utf8"), "lib v2\n");
	assert.deepEqual(result.receipt.submodules, [{ path: "external/sub", commit: bumped, drift: false }, { path: "external/sub/deep", commit: s.nestedHead, drift: false }]);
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
	assert.equal(baselineWork, join(nativePath(result.scratch), "baseline"));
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

// S17 / #3438: a Python virtual environment imports the project from the scratch tree, never from the workspace.
const pythonCommand = (win32 ? ["python", "python3"] : ["python3", "python"]).find(command => spawnSync(command, ["-c", "import sys; assert sys.version_info >= (3, 8)"], { encoding: "utf8" }).status === 0);
const venvPython = (dir: string) => join(dir, ".venv", ...(win32 ? ["Scripts", "python.exe"] : ["bin", "python"]));
const pyString = (value: string) => `'${value.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;
const finderModule = (mapping: string) => `import sys
from importlib.util import spec_from_file_location
from pathlib import Path

MAPPING = {'proj': ${mapping}}
NAMESPACES = {}
PATH_PLACEHOLDER = '__editable__.proj-0.0.0.finder' + ".__path_hook__"


class _EditableFinder:
    @classmethod
    def find_spec(cls, fullname, path=None, target=None):
        if fullname in MAPPING:
            pkg = Path(MAPPING[fullname])
            return spec_from_file_location(fullname, pkg / "__init__.py", submodule_search_locations=[str(pkg)])
        return None


def install():
    if not any(finder == _EditableFinder for finder in sys.meta_path):
        sys.meta_path.append(_EditableFinder)
`;
// A src-layout project with a no-network venv and an editable install in the given style: a .pth path line
// (hatchling/uv_build) or setuptools' __editable__ finder pair. The candidate's value is unstaged.
function editableFixture(t: any, style: "path" | "finder" | "unparseable") {
	const f = fixture(t);
	appendFileSync(join(f.source, ".git", "info", "exclude"), ".venv/\n__pycache__/\n");
	addTracked(f, { "src/proj/__init__.py": "VALUE = 'baseline'\n" });
	f.git("commit", "-qm", "python project", "--", "src/proj/__init__.py");
	const baseline = f.git("rev-parse", "HEAD");
	writeFileSync(join(f.source, "src", "proj", "__init__.py"), "VALUE = 'candidate'\n");
	const venv = spawnSync(pythonCommand!, ["-m", "venv", "--without-pip", ".venv"], { cwd: f.source, encoding: "utf8" });
	assert.equal(venv.status, 0, venv.stderr);
	const purelib = execFileSync(venvPython(f.source), ["-I", "-c", "import sysconfig; print(sysconfig.get_path('purelib'))"], { encoding: "utf8" }).trim();
	const sitePackages = relative(nativePath(join(f.source, ".venv")), nativePath(purelib)).split(sep).join("/");
	const sourceSrc = join(f.source, "src"), files: Record<string, string> = {};
	if (style === "path") files["_proj.pth"] = `${sourceSrc}\n`;
	else {
		files["__editable__.proj.pth"] = "import __editable___proj_finder; __editable___proj_finder.install()\n";
		files["__editable___proj_finder.py"] = finderModule(style === "finder" ? pyString(join(sourceSrc, "proj")) : `r${pyString(join(sourceSrc, "proj"))}`);
	}
	for (const [name, text] of Object.entries(files)) writeFileSync(join(purelib, name), text);
	const editable = Object.keys(files).filter(name => style === "path" || name.endsWith(".py")).map(name => `.venv/${sitePackages}/${name}`);
	const probe = (dir: string) => {
		const result = spawnSync(venvPython(dir), ["-I", "-c", "import proj, sys; print(proj.VALUE); print(proj.__file__); print(sys.prefix)"], { cwd: dir, encoding: "utf8" });
		assert.equal(result.status, 0, result.stderr);
		const [value, file, prefix] = result.stdout.trim().split(/\r?\n/);
		return { value, file: nativePath(file), prefix: nativePath(prefix) };
	};
	return { f, baseline, purelib, sitePackages, files, editable, probe };
}

for (const style of ["path", "finder"] as const) {
	test(`S17 / #3438: an editable install (${style}) imports the candidate from the scratch venv and the baseline from the baseline venv`, { skip: !pythonCommand && "python unavailable" }, t => {
		const p = editableFixture(t, style), before = p.f.snapshot();
		assert.equal(p.probe(p.f.source).value, "candidate", "the fixture's editable install imports the workspace source");
		const sourceFiles = Object.fromEntries(Object.keys(p.files).map(name => [name, readFileSync(join(p.purelib, name), "utf8")]));
		const result = p.f.prepare([], undefined, [], p.baseline);
		assert.equal(result.status, 0, result.receipt?.reason ?? result.stderr);
		assert.equal(result.receipt.status, "ready");
		assert.deepEqual(result.receipt.retargetedEditables, p.editable);
		assert.ok(result.receipt.linkedDependencies.includes(".venv"));
		for (const [dir, value] of [[result.work, "candidate"], [result.receipt.baselineWork, "baseline"]]) {
			const tree = nativePath(dir), imported = p.probe(dir);
			assert.equal(imported.value, value);
			assert.equal(imported.file, join(tree, "src", "proj", "__init__.py"));
			assert.equal(imported.prefix, join(tree, ".venv"));
			const sitePackages = join(tree, ".venv", ...p.sitePackages.split("/"));
			assert.ok(lstatSync(sitePackages).isDirectory() && !lstatSync(sitePackages).isSymbolicLink(), "site-packages is a real directory");
			for (const path of p.editable) assert.ok(!readFileSync(join(tree, path), "utf8").includes(p.f.source), path);
		}
		assert.deepEqual(Object.fromEntries(Object.keys(p.files).map(name => [name, readFileSync(join(p.purelib, name), "utf8")])), sourceFiles);
		assert.deepEqual(p.f.snapshot(), before);
	});
}

test("S17 / #3438: an editable finder naming the workspace outside a plain string literal fails with the file named", { skip: !pythonCommand && "python unavailable" }, t => {
	const p = editableFixture(t, "unparseable"), before = p.f.snapshot();
	const result = p.f.prepare([]);
	assert.equal(result.status, 1);
	assert.equal(result.receipt.status, "setup-failed");
	assert.equal(result.receipt.reason, `editable install cannot be retargeted into the scratch: ${p.editable[0]} names the source repository outside a path line or plain string literal`);
	assert.equal(result.receipt.probesRun, 0);
	assert.deepEqual(result.receipt.unrunChecks, ["node probe.cjs"]);
	assert.deepEqual(p.f.snapshot(), before);
});
