import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

// S18 / L11: a probe whose window ends keeps running while it makes progress (output or CPU of its process tree);
// a stuck probe is killed and restarted once, and a second stall or the total budget stops it with exit 124.
const runner = fileURLToPath(new URL("../scripts/run-probe.mjs", import.meta.url));
const win32 = process.platform === "win32";
// Forward slashes and double quotes work for both bash and cmd.exe.
const q = (path: string) => `"${path.replaceAll("\\", "/")}"`;

type Run = { code: number | null; stdout: string; stderr: string; elapsedMs: number; receipt?: Record<string, unknown> };

function start(args: string[], command: string) {
	const began = Date.now();
	const child = spawn(process.execPath, [runner, ...args, "--", command], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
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
