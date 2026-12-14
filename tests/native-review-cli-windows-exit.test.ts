import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { PassThrough } from "node:stream";
import test, { type TestContext } from "node:test";
import { createNodeExecFileAdapter } from "../lib/native-review-cli.ts";
import { createNodeExecFileAdapter as createRuntimeAdapter } from "../runtime/native-review-cli.mjs";

// Model exit and close separately: inherited pipes can keep the execFile
// callback pending even after Node has observed the child's exit.
function pendingCall(t: TestContext, createAdapter: typeof createNodeExecFileAdapter) {
	const child = { pid: 123, exitCode: null as number | null, signalCode: null as NodeJS.Signals | null,
		stdout: new PassThrough(), stderr: new PassThrough() };
	let close!: (error: null, stdout: string, stderr: string) => void;
	const exec = t.mock.method(childProcess, "execFile", (_file: string, _args: string[], _options: object, callback: typeof close) => {
		close = callback;
		return child;
	});
	syncBuiltinESMExports();
	t.after(() => { exec.mock.restore(); syncBuiltinESMExports(); });
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const killed: number[] = [];
	const abort = new AbortController();
	const adapter = createAdapter({ platform: "win32", killProcessTree: (pid) => { killed.push(pid); } });
	const result = adapter({ file: "unused", arguments: [], cwd: process.cwd(), maxBufferBytes: 1024, timeoutMs: 100, signal: abort.signal });
	return { child, killed, abort, result, close: () => close(null, "out", "err") };
}

function adapterTest(name: string, check: (t: TestContext, call: ReturnType<typeof pendingCall>) => Promise<void>) {
	for (const [label, createAdapter] of [["source", createNodeExecFileAdapter], ["runtime", createRuntimeAdapter]] as const) {
		test(`${label}: ${name}`, (t) => check(t, pendingCall(t, createAdapter)));
	}
}

for (const trigger of ["deadline", "abort"] as const) {
	adapterTest(`Windows ${trigger} cuts held pipes without killing an already-exited PID`, async (t, { child, killed, abort, result, close }) => {
		if (trigger === "deadline") child.exitCode = 0;
		else child.signalCode = "SIGTERM";
		if (trigger === "deadline") t.mock.timers.tick(100);
		else abort.abort();
		assert.deepEqual({ killed, stdoutCut: child.stdout.destroyed, stderrCut: child.stderr.destroyed },
			{ killed: [], stdoutCut: true, stderrCut: true });
		close();
		if (trigger === "abort") await assert.rejects(result, { name: "AbortError" });
		else assert.deepEqual(await result, { stdout: "out", stderr: "err", exitCode: 0, signal: null, timedOut: true, outputLimitExceeded: false });
	});
}

adapterTest("Windows deadline kills the live child's original PID once", async (t, { child, killed, result, close }) => {
	t.mock.timers.tick(100);
	assert.deepEqual(killed, [child.pid]);
	assert.equal(child.stdout.destroyed || child.stderr.destroyed, false);
	close();
	await result;
});

adapterTest("Windows normal close clears the deadline without killing the tree", async (t, { child, killed, result, close }) => {
	child.exitCode = 0;
	close();
	assert.deepEqual(await result, { stdout: "out", stderr: "err", exitCode: 0, signal: null, timedOut: false, outputLimitExceeded: false });
	t.mock.timers.tick(100);
	assert.deepEqual(killed, []);
	assert.equal(child.stdout.destroyed || child.stderr.destroyed, false);
});
