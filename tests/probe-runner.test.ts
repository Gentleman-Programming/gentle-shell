import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

// S18 / L11: a probe whose window ends keeps running while it makes progress (output or CPU of its process tree);
// a stuck probe is killed and restarted once, and a second stall or the total budget stops it with exit 124.
const runner = fileURLToPath(new URL("../scripts/run-probe.mjs", import.meta.url));
const win32 = process.platform === "win32";
// Forward slashes and double quotes work for both bash and cmd.exe.
const q = (path: string) => `"${path.replaceAll("\\", "/")}"`;

type Run = { code: number | null; stdout: string; stderr: string; elapsedMs: number; receipt?: Record<string, unknown> };

function start(args: string[], command: string, env: NodeJS.ProcessEnv = process.env, nodeArgs: string[] = []) {
	const began = Date.now();
	const child = spawn(process.execPath, [...nodeArgs, runner, ...args, "--", command], { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
	let stdout = "", stderr = "";
	child.stdout.on("data", chunk => { stdout += chunk; });
	child.stderr.on("data", chunk => { stderr += chunk; });
	const done = new Promise<Run>(resolve => child.on("close", code => {
		const last = stdout.trimEnd().split("\n").at(-1) ?? "";
		let receipt;
		try { receipt = JSON.parse(last); } catch { receipt = undefined; }
		resolve({ code, stdout, stderr, elapsedMs: Date.now() - began, receipt });
	}));
	return { child, done };
}

// Each probe is a small Node script in a fresh temp directory, run through the runner's shell.
function probe(t: test.TestContext, source: string) {
	const dir = mkdtempSync(join(tmpdir(), "gentle-pi-probe-runner-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "probe.mjs");
	writeFileSync(file, source.replaceAll("$DIR", JSON.stringify(dir)));
	return { dir, command: `${q(process.execPath)} ${q(file)}` };
}

const isAlive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function assertGone(pids: number[]) {
	const deadline = Date.now() + 3000;
	while (pids.some(isAlive) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
	assert.deepEqual(pids.filter(isAlive), [], "no process of the probe tree survives");
}
// A silent probe that records its pid and a child's pid (one line per attempt), then waits 30s.
const sleeper = `import { appendFileSync } from "node:fs"; import { spawn } from "node:child_process";
const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
appendFileSync($DIR + "/pids", process.pid + " " + child.pid + "\\n");
setTimeout(() => {}, 30000);`;
const recordedPids = (dir: string) => readFileSync(join(dir, "pids"), "utf8").trim().split(/\s+/).map(Number);

test("a fast command finishes in one attempt with its output passed through unchanged", async t => {
	const { command } = probe(t, `process.stdout.write("ok-output");`);
	const run = await start(["--window", "1", "--budget", "6"], command).done;
	assert.equal(run.code, 0, run.stderr);
	assert.deepEqual(run.receipt, { ...run.receipt, probeRunner: 1, command, exit: 0, finished: true, attempts: 1, restarts: 0, windows: 0, stoppedBy: null });
	assert.equal(run.stdout, `ok-output\n${JSON.stringify(run.receipt)}\n`);
});

test("a failing command returns its own exit code", async t => {
	const { command } = probe(t, `process.exit(3);`);
	const run = await start(["--window", "1", "--budget", "6"], command).done;
	assert.equal(run.code, 3);
	assert.equal(run.receipt?.exit, 3);
	assert.equal(run.receipt?.finished, true);
	assert.equal(run.receipt?.attempts, 1);
	assert.equal(run.receipt?.stoppedBy, null);
});

test("a command that keeps printing past its window stays alive and is not restarted", async t => {
	const { command } = probe(t, `let n = 0; const timer = setInterval(() => { console.log("tick " + ++n); if (n === 10) clearInterval(timer); }, 300);`);
	const run = await start(["--window", "1", "--budget", "6"], command).done;
	assert.equal(run.code, 0, run.stderr);
	assert.equal(run.receipt?.finished, true);
	assert.equal(run.receipt?.attempts, 1);
	assert.equal(run.receipt?.restarts, 0);
	assert.ok((run.receipt?.windows as number) >= 2, `windows: ${run.receipt?.windows}`);
	assert.ok(run.stdout.startsWith(Array.from({ length: 10 }, (_, i) => `tick ${i + 1}\n`).join("")));
	assert.match(run.stderr, /^\[probe-runner\] window 1 .*alive/m);
});

test("a silent CPU-busy command stays alive through CPU progress", async t => {
	const { command } = probe(t, `const end = Date.now() + 2500; while (Date.now() < end);`);
	const run = await start(["--window", "1", "--budget", "6"], command).done;
	if (run.receipt?.cpuSignal === "unavailable") return t.skip("process-tree CPU time is unavailable on this host");
	assert.equal(run.code, 0, run.stderr);
	assert.equal(run.receipt?.cpuSignal, "ok");
	assert.equal(run.receipt?.finished, true);
	assert.equal(run.receipt?.restarts, 0);
	assert.ok((run.receipt?.windows as number) >= 2, `windows: ${run.receipt?.windows}`);
});

test("a silent stuck command is killed, restarted once, then stopped as stuck with no surviving process", async t => {
	const { dir, command } = probe(t, sleeper);
	const run = await start(["--window", "1", "--budget", "20"], command).done;
	assert.equal(run.code, 124, run.stderr);
	assert.equal(run.receipt?.exit, 124);
	assert.equal(run.receipt?.finished, false);
	assert.equal(run.receipt?.stoppedBy, "stuck");
	assert.equal(run.receipt?.attempts, 2);
	assert.equal(run.receipt?.restarts, 1);
	assert.ok(run.elapsedMs < 15000, `elapsed ${run.elapsedMs}ms`);
	assert.match(run.stderr, /stuck/);
	const pids = recordedPids(dir);
	assert.equal(pids.length, 4, "two attempts, each with a probe and a child");
	await assertGone(pids);
});

test("a command that hangs on its first attempt and succeeds on the restart finishes", async t => {
	const { command } = probe(t, `import { existsSync, writeFileSync } from "node:fs";
const marker = $DIR + "/marker";
if (existsSync(marker)) console.log("second attempt"); else { writeFileSync(marker, ""); setTimeout(() => {}, 30000); }`);
	const run = await start(["--window", "1", "--budget", "20"], command).done;
	assert.equal(run.code, 0, run.stderr);
	assert.equal(run.receipt?.finished, true);
	assert.equal(run.receipt?.attempts, 2);
	assert.equal(run.receipt?.restarts, 1);
	assert.equal(run.receipt?.stoppedBy, null);
	assert.match(run.stdout, /^second attempt$/m);
});

test("a command still printing at the total budget is killed and stopped by budget", async t => {
	const { command } = probe(t, `setInterval(() => console.log("still working"), 300);`);
	const run = await start(["--window", "1", "--budget", "3"], command).done;
	assert.equal(run.code, 124, run.stderr);
	assert.equal(run.receipt?.stoppedBy, "budget");
	assert.equal(run.receipt?.finished, false);
	assert.equal(run.receipt?.restarts, 0);
	assert.ok(run.elapsedMs >= 3000 && run.elapsedMs < 10000, `elapsed ${run.elapsedMs}ms`);
});

for (const signal of ["SIGTERM", "SIGKILL"] as const) {
	// Windows has no catchable SIGTERM and Node's kill() terminates only the runner; there the caller's
	// `taskkill /T /F` (the bash tool's abort) walks the parent chain and reaches the probe tree itself.
	test(`${signal} to the runner kills the probe tree`, { skip: win32 && "Windows tree kill is the caller's taskkill /T" }, async t => {
		const { dir, command } = probe(t, sleeper);
		const { child, done } = start(["--window", "5", "--budget", "20"], command);
		const deadline = Date.now() + 5000;
		while (!existsSync(join(dir, "pids")) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
		child.kill(signal);
		await done;
		await assertGone(recordedPids(dir));
	});
}

// S23 (Josh, Windows: first probe start failed with exit 134 and empty system variables): the runner itself
// builds the clean probe environment instead of the model assembling `env -i`.
const WINDOWS_ROOTS = ["SystemRoot", "windir", "ComSpec", "PATHEXT", "SystemDrive", "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "CommonProgramFiles", "CommonProgramFiles(x86)", "CommonProgramW6432", "ProgramData"];
// Variables the shell (bash: PWD, SHLVL, _) or macOS (__CF_USER_TEXT_ENCODING) add on their own.
const SHELL_ADDED = new Set(["PWD", "OLDPWD", "SHLVL", "_", "__CF_USER_TEXT_ENCODING"]);
const parentWithSecret = { ...process.env, SECRET_X: "must-not-leak" };
// S24: the toolchain location variables the runner forwards.
const TOOLCHAIN_LOCATIONS = ["RUSTUP_HOME", "CARGO_HOME", "GOPATH", "GOMODCACHE", "GOROOT", "JAVA_HOME", "GRADLE_USER_HOME", "DENO_DIR", "PUB_CACHE", "GEM_HOME", "GEM_PATH", "RBENV_ROOT", "PYENV_ROOT", "VOLTA_HOME", "ASDF_DATA_DIR", "MISE_DATA_DIR"];
const samePath = (path: string) => (win32 ? resolve(path).toLowerCase() : resolve(path));
function scratchDir(t: test.TestContext) {
	const dir = mkdtempSync(join(tmpdir(), "gentle-pi-probe-scratch-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}
const printEnv = `console.log(JSON.stringify(process.env));`;

test("S23: with --scratch the probe starts with only the runner-built clean environment plus --env pairs", async t => {
	const scratch = scratchDir(t);
	const { command } = probe(t, printEnv);
	// A home without toolchain directories, so only the base variables are expected.
	const home = scratchDir(t), parent = { ...parentWithSecret, HOME: home, USERPROFILE: home };
	for (const name of TOOLCHAIN_LOCATIONS) delete parent[name];
	const run = await start(["--window", "5", "--budget", "20", "--scratch", scratch, "--env", "FOO=bar", "--env", "WITH_EQ=a=b"], command, parent).done;
	assert.equal(run.code, 0, run.stderr);
	assert.equal(run.receipt?.cleanEnv, true);
	assert.equal(run.receipt?.finished, true);
	const env = JSON.parse(run.stdout.split("\n")[0]) as Record<string, string>;
	assert.equal(env.SECRET_X, undefined, "a parent variable leaked into the probe");
	assert.equal(env.FOO, "bar");
	assert.equal(env.WITH_EQ, "a=b");
	assert.equal(env.NO_UPDATE_NOTIFIER, "1");
	assert.equal(samePath(env.HOME), samePath(join(scratch, "home")));
	assert.equal(samePath(env.TMPDIR), samePath(join(scratch, "tmp")));
	assert.equal(samePath(env.NODE_COMPILE_CACHE), samePath(join(scratch, "node-compile-cache")));
	assert.ok(existsSync(env.HOME) && existsSync(env.TMPDIR), "HOME and TMPDIR exist");
	if (win32) {
		// Git Bash adds its own variables and PATH entries, so Windows checks the required ones by name.
		for (const name of ["TMP", "TEMP"]) assert.equal(samePath(env[name]), samePath(join(scratch, "tmp")), name);
		assert.equal(samePath(env.USERPROFILE), samePath(join(scratch, "home")));
		assert.equal(env.APPDATA && samePath(env.APPDATA), samePath(join(scratch, "home", "AppData", "Roaming")));
		assert.equal(env.LOCALAPPDATA && samePath(env.LOCALAPPDATA), samePath(join(scratch, "home", "AppData", "Local")));
		assert.ok(existsSync(env.APPDATA) && existsSync(env.LOCALAPPDATA), "APPDATA and LOCALAPPDATA exist");
		for (const name of WINDOWS_ROOTS) if (process.env[name] !== undefined) assert.equal(env[name], process.env[name], name);
		assert.ok(env.PATH, "PATH");
		return;
	}
	assert.equal(env.PATH, process.env.PATH);
	const allowed = ["FOO", "HOME", "NODE_COMPILE_CACHE", "NO_UPDATE_NOTIFIER", "PATH", "TMPDIR", "WITH_EQ"];
	assert.deepEqual(Object.keys(env).filter(name => !SHELL_ADDED.has(name)).sort(), allowed);
});

test("S23: on win32 --scratch creates APPDATA and LOCALAPPDATA under the scratch home unless --env overrides them", async t => {
	const scratch = scratchDir(t), home = scratchDir(t);
	const { command } = probe(t, printEnv);
	const parent: NodeJS.ProcessEnv = {
		...parentWithSecret,
		HOME: home,
		USERPROFILE: home,
		APPDATA: join(home, "host-roaming"),
		LOCALAPPDATA: join(home, "host-local"),
	};
	for (const name of TOOLCHAIN_LOCATIONS) delete parent[name];
	let nodeArgs: string[] = [];
	if (!win32) {
		const programFiles = scratchDir(t);
		mkdirSync(join(programFiles, "Git", "bin"), { recursive: true });
		symlinkSync("/bin/sh", join(programFiles, "Git", "bin", "bash.exe"));
		parent.ProgramFiles = programFiles;
		parent.SystemRoot = join(programFiles, "Windows");
		nodeArgs = ["--import", `data:text/javascript,${encodeURIComponent('Object.defineProperty(process,"platform",{value:"win32"});')}`];
	}
	const run = await start(["--window", "5", "--budget", "20", "--scratch", scratch], command, parent, nodeArgs).done;
	assert.equal(run.code, 0, run.stderr);
	const env = JSON.parse(run.stdout.split("\n")[0]) as Record<string, string>;
	const roaming = join(scratch, "home", "AppData", "Roaming"), local = join(scratch, "home", "AppData", "Local");
	assert.equal(env.USERPROFILE && samePath(env.USERPROFILE), samePath(join(scratch, "home")));
	assert.equal(env.APPDATA && samePath(env.APPDATA), samePath(roaming));
	assert.equal(env.LOCALAPPDATA && samePath(env.LOCALAPPDATA), samePath(local));
	assert.ok(existsSync(env.APPDATA) && existsSync(env.LOCALAPPDATA), "APPDATA and LOCALAPPDATA directories exist");
	assert.equal(env.SECRET_X, undefined);

	const customRoaming = join(scratch, "custom-roaming"), customLocal = join(scratch, "custom-local");
	const overridden = await start(
		["--window", "5", "--budget", "20", "--scratch", scratch, "--env", `APPDATA=${customRoaming}`, "--env", `LOCALAPPDATA=${customLocal}`],
		command,
		parent,
		nodeArgs,
	).done;
	assert.equal(overridden.code, 0, overridden.stderr);
	const overriddenEnv = JSON.parse(overridden.stdout.split("\n")[0]) as Record<string, string>;
	assert.equal(overriddenEnv.APPDATA && samePath(overriddenEnv.APPDATA), samePath(customRoaming));
	assert.equal(overriddenEnv.LOCALAPPDATA && samePath(overriddenEnv.LOCALAPPDATA), samePath(customLocal));
});

test("S24: toolchain locations under the real home reach the probe; unset ones without a directory stay out", async t => {
	const scratch = scratchDir(t), home = scratchDir(t);
	for (const dir of [".rustup", ".cargo", "go"]) mkdirSync(join(home, dir));
	const { command } = probe(t, printEnv);
	const parent: NodeJS.ProcessEnv = { ...parentWithSecret, HOME: home, USERPROFILE: home };
	for (const name of TOOLCHAIN_LOCATIONS) delete parent[name];
	parent.JAVA_HOME = "/opt/jdk";
	const run = await start(["--window", "5", "--budget", "20", "--scratch", scratch, "--env", "CARGO_HOME=/override"], command, parent).done;
	assert.equal(run.code, 0, run.stderr);
	const env = JSON.parse(run.stdout.split("\n")[0]) as Record<string, string>;
	assert.equal(samePath(env.HOME), samePath(join(scratch, "home")), "HOME stays in the scratch");
	assert.equal(samePath(env.RUSTUP_HOME), samePath(join(home, ".rustup")));
	assert.equal(samePath(env.GOPATH), samePath(join(home, "go")));
	assert.equal(env.JAVA_HOME, "/opt/jdk", "a location the runner has set is forwarded as is");
	assert.equal(env.CARGO_HOME, "/override", "--env still wins");
	assert.equal(env.GRADLE_USER_HOME, undefined, "no directory, nothing forwarded");
	assert.equal(env.PYENV_ROOT, undefined);
	assert.equal(env.SECRET_X, undefined);
});

test("S24: without a home the runner forwards no default toolchain location and still runs the probe", async t => {
	const scratch = scratchDir(t);
	const { command } = probe(t, printEnv);
	const parent: NodeJS.ProcessEnv = { ...parentWithSecret };
	for (const name of [...TOOLCHAIN_LOCATIONS, "HOME", "USERPROFILE"]) delete parent[name];
	const run = await start(["--window", "5", "--budget", "20", "--scratch", scratch], command, parent).done;
	assert.equal(run.code, 0, run.stderr);
	const env = JSON.parse(run.stdout.split("\n")[0]) as Record<string, string>;
	for (const name of TOOLCHAIN_LOCATIONS) assert.equal(env[name], undefined, name);
});

test("S23: an invalid --env name or --scratch is rejected with exit 2 before any probe runs", async t => {
	const scratch = scratchDir(t);
	const { dir, command } = probe(t, `import { writeFileSync } from "node:fs"; writeFileSync($DIR + "/ran", "");`);
	const cases: [string[], RegExp][] = [
		[["--scratch", scratch, "--env", "1BAD=x"], /invalid --env "1BAD=x": expected NAME=value with NAME matching/],
		[["--scratch", scratch, "--env", "NOVALUE"], /invalid --env "NOVALUE"/],
		[["--scratch", scratch, "--env", "BAD-NAME=x"], /invalid --env "BAD-NAME=x"/],
		[["--scratch", "relative/dir"], /--scratch must be an existing absolute directory: relative\/dir/],
		[["--scratch", join(scratch, "missing")], /--scratch must be an existing absolute directory/],
		[["--env", "FOO=bar"], /--env requires --scratch/],
	];
	for (const [args, message] of cases) {
		const run = await start(args, command).done;
		assert.equal(run.code, 2, args.join(" "));
		assert.match(run.stderr, message);
		assert.equal(run.stdout, "", args.join(" "));
	}
	assert.equal(existsSync(join(dir, "ran")), false, "no probe ran");
});

test("without --scratch the probe still inherits the runner's environment and the receipt has no cleanEnv", async t => {
	const { command } = probe(t, printEnv);
	const run = await start(["--window", "5", "--budget", "20"], command, parentWithSecret).done;
	assert.equal(run.code, 0, run.stderr);
	assert.equal(JSON.parse(run.stdout.split("\n")[0]).SECRET_X, "must-not-leak");
	assert.equal(run.receipt?.cleanEnv, undefined);
});
