import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import promises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { checkpointJobs, jobKey, prepareJobCheckpoint, readJobCheckpoint } from "../lib/child-job-checkpoint.ts";
import { historyDir, loadHistory, loadStoredTask, pruneHistory, saveTask } from "../lib/agents-history.ts";
import { applyTaskEvent, emptyThread, TASK_EVENT, TASK_STATUS, TaskStore, type TaskRecord } from "../lib/agents-protocol.ts";

// Gentle Agents history: JSON per task, async, lazy, pruned by count.

const root = mkdtempSync(join(tmpdir(), "gentle-agents-history-"));
after(() => rmSync(root, { recursive: true, force: true }));
const dir = join(root, "tasks");

test("confirmed history keeps results readable but withholds continuation from older readers", async () => {
	const folder = join(root, "confirmed");
	const record = { ...task("bound", 1), sessionPath: "/child", confirmedWorkspace: "a".repeat(64) };
	await saveTask(folder, record, emptyThread());
	const file = join(folder, "bound.json");
	const raw = JSON.parse(readFileSync(file, "utf8"));
	assert.equal(raw.task.sessionPath, null);
	assert.equal(raw.task.result, "ok");
	assert.equal((await loadStoredTask(folder, record.id))?.task.sessionPath, "/child");
	assert.equal((await loadHistory(folder))[0].task.confirmedWorkspace, record.confirmedWorkspace);
	assert.equal((await loadHistory(folder))[0].task.sessionPath, "/child");
	for (const invalid of ["", "bad", undefined]) {
		raw.task.confirmedWorkspace = invalid;
		writeFileSync(file, JSON.stringify(raw));
		const restored = await loadStoredTask(folder, record.id);
		assert.equal(restored?.task.sessionPath, null);
		assert.equal(restored?.task.result, "ok");
	}
});

function task(id: string, createdAt: number): TaskRecord {
	return { id, agent: "explore", mode: "task", prompt: "p", label: "p", cwd: "/r", parentSessionId: "s", status: TASK_STATUS.COMPLETED, createdAt, startedAt: createdAt, endedAt: createdAt + 5, model: "m", thinking: undefined, sessionPath: null, error: null, result: "ok", lastStep: "done", lastActivityAt: createdAt, turns: 1, toolCalls: 0, tokens: 10, cost: 0.01 };
}

test("historyDir follows an isolated agent profile while explicit homes retain the default fallback", () => {
	assert.equal(historyDir("/home/x", "/profiles/pi-principal/agent"), join("/profiles/pi-principal/agent", "gentle-agents", "tasks"));
	assert.equal(historyDir("/home/x", "/profiles/pi-lab/agent"), join("/profiles/pi-lab/agent", "gentle-agents", "tasks"));
	assert.equal(historyDir("/home/x"), join("/home/x", ".pi", "agent", "gentle-agents", "tasks"));
});

test("saveTask writes a task with its thread and loadStoredTask reads it back", async () => {
	const thread = applyTaskEvent(emptyThread(), { type: TASK_EVENT.TEXT, text: "hello" });
	await saveTask(dir, task("a1", 1000), thread);
	const stored = await loadStoredTask(dir, "a1");
	assert.equal(stored?.task.result, "ok");
	assert.deepEqual(stored?.thread.items, [{ kind: "text", text: "hello" }]);
	assert.equal(await loadStoredTask(dir, "missing"), undefined);
	assert.equal(await loadStoredTask(dir, "../etc/passwd"), undefined);
	assert.deepEqual(readdirSync(dir), ["a1.json"], "no temp file is left behind");
});

test("loadHistory skips broken files, sorts newest first, and pruneHistory keeps the newest N", async () => {
	await saveTask(dir, task("b2", 3000), emptyThread());
	await saveTask(dir, task("c3", 2000), emptyThread());
	writeFileSync(join(dir, "junk.json"), "{not json");
	writeFileSync(join(dir, "shape.json"), JSON.stringify({ task: { id: 1 } }));
	assert.deepEqual((await loadHistory(dir)).map((entry) => entry.task.id), ["b2", "c3", "a1"]);
	assert.equal(await pruneHistory(dir, 2), 1);
	assert.deepEqual((await loadHistory(dir)).map((entry) => entry.task.id), ["b2", "c3"]);
	assert.deepEqual(await loadHistory(join(root, "nowhere")), []);
});

test("TaskStore.restore adds a stored task without clobbering a live one", () => {
	const store = new TaskStore();
	const thread = applyTaskEvent(emptyThread(), { type: TASK_EVENT.NOTE, text: "restored" });
	assert.equal(store.restore(task("r1", 1000), thread), true);
	assert.equal(store.thread("r1").items.length, 1);
	assert.equal(store.restore({ ...task("r1", 1000), result: "other" }, emptyThread()), false);
	assert.equal(store.get("r1")?.result, "ok");
});

test("retired remediation payloads remain readable and are never automatically pruned or replayed", async () => {
	const legacyDir = join(root, "legacy-remediation");
	const legacy = { ...task("legacy", 1), sddRemediation: { acquire: { requestId: "old" }, token: "historical", settlement: { state: "complete" } } };
	await saveTask(legacyDir, legacy, emptyThread());
	const before = readFileSync(join(legacyDir, "legacy.json"), "utf8");
	assert.equal(await pruneHistory(legacyDir, 0), 0);
	assert.deepEqual((await loadStoredTask(legacyDir, "legacy"))?.task, JSON.parse(before).task);
	assert.equal(readFileSync(join(legacyDir, "legacy.json"), "utf8"), before);
});

test("pruneHistory preserves in-flight unfinished tasks regardless of history cap", async () => {
	const inFlightDir = join(root, "inflight-tasks");
	const inFlightTask: TaskRecord = { ...task("inflight", 500), status: TASK_STATUS.RUNNING, endedAt: null };
	const completedTask1 = task("c1", 1000);
	const completedTask2 = task("c2", 2000);
	await saveTask(inFlightDir, inFlightTask, emptyThread());
	await saveTask(inFlightDir, completedTask1, emptyThread());
	await saveTask(inFlightDir, completedTask2, emptyThread());

	// Prune with maxTasks = 1 (should prune the older completed task c1, but keep inFlightTask)
	await pruneHistory(inFlightDir, 1);
	const remaining = await loadHistory(inFlightDir);
	assert.ok(remaining.some((entry) => entry.task.id === "inflight"), "in-flight task is preserved");
	assert.ok(remaining.some((entry) => entry.task.id === "c2"), "newest completed task is preserved");
	assert.ok(!remaining.some((entry) => entry.task.id === "c1"), "older completed task is pruned");
});

test("concurrent saves of one task land on disk in call order, so a later terminal write always wins", async () => {
	const orderedDir = join(root, "ordered-tasks");
	const running: TaskRecord = { ...task("ordered", 3000), status: TASK_STATUS.RUNNING, endedAt: null, result: null };
	// A large launch payload makes the stale write slower than the terminal one.
	const slowThread = applyTaskEvent(emptyThread(), { type: TASK_EVENT.TEXT, text: "x".repeat(32 * 1024 * 1024) });
	const launch = saveTask(orderedDir, running, slowThread);
	const terminal = saveTask(orderedDir, task("ordered", 3000), emptyThread());
	await Promise.all([launch, terminal]);
	const stored = await loadStoredTask(orderedDir, "ordered");
	assert.equal(stored?.task.status, TASK_STATUS.COMPLETED);
	assert.deepEqual(stored?.thread.items, []);
	assert.deepEqual(readdirSync(orderedDir).filter((name) => name.endsWith(".tmp")), []);
});

// Windows refuses to rename over a file somebody is reading, which left the
// launch record on disk and lost the result.
test("a finished task is saved although somebody is reading its launch record", async () => {
	const folder = join(root, "read-while-saved");
	await saveTask(folder, { ...task("t", 1), status: TASK_STATUS.RUNNING, result: null }, emptyThread());
	const reader = await promises.open(join(folder, "t.json"), "r");
	const saved = saveTask(folder, task("t", 1), emptyThread());
	saved.catch(() => {});
	await new Promise((resolve) => setTimeout(resolve, 200));
	await reader.close();
	await saved;
	const stored = await loadStoredTask(folder, "t");
	assert.equal(stored?.task.status, TASK_STATUS.COMPLETED);
	assert.equal(stored?.task.result, "ok");
	assert.deepEqual(readdirSync(folder), ["t.json"]);
});

test("durable job: recovery fences surviving children and retries transient reads", t => {
	const folder = join(root, "retry");
	const record = task("retry", 1);
	const key = prepareJobCheckpoint(folder, record);
	const state = { running: 1, pending: true, jobs: ["job-1 (gh)"] };
	checkpointJobs(folder, key, state);
	const fault = t.mock.method(fs, "readFileSync", () => { throw Object.assign(new Error("busy"), { code: "EBUSY" }); });
	syncBuiltinESMExports();
	try { assert.throws(() => readJobCheckpoint(folder, record, true), /busy/); }
	finally { fault.mock.restore(); syncBuiltinESMExports(); }
	assert.deepEqual(readJobCheckpoint(folder, record, true), state);
	assert.throws(() => checkpointJobs(folder, key, { running: 2, pending: true }));
	assert.deepEqual(readJobCheckpoint(folder, record, true), state);
});

test("durable job: a reservation waits for another process that is reading it", async () => {
	const folder = join(root, "read-while-reserved");
	const record = task("read", 1);
	const key = prepareJobCheckpoint(folder, record);
	const hold = 'const fs = require("node:fs"); const fd = fs.openSync(process.argv[1], "r"); setTimeout(() => fs.closeSync(fd), 50); fs.writeSync(1, "open");';
	const reader = spawn(process.execPath, ["-e", hold, join(folder, `${key}.jobs`)], { stdio: ["ignore", "pipe", "inherit"] });
	const exited = once(reader, "exit");
	await once(reader.stdout, "data");
	const state = { running: 1, pending: true, jobs: ["job-1 (gh)"] };
	checkpointJobs(folder, key, state);
	await exited;
	assert.deepEqual(readJobCheckpoint(folder, record), state);
	assert.ok(!readdirSync(folder).some(name => name.endsWith(".tmp")));
});

test("durable job: reject foreign or invalid evidence and remove it after terminal persistence", async () => {
	const folder = join(root, "durable");
	const record = { ...task("owner", 1), status: TASK_STATUS.RUNNING };
	const key = prepareJobCheckpoint(folder, record);
	const file = join(folder, `${key}.jobs`);
	const state = { running: 1, pending: true, jobs: ["job-1 (gh)"] };
	checkpointJobs(folder, key, state);
	await saveTask(folder, record, emptyThread());
	assert.deepEqual(readJobCheckpoint(folder, record), state);
	assert.equal(readJobCheckpoint(folder, { ...record, parentSessionId: "other" }), undefined);
	for (const text of [
		"{", " ".repeat(9000), JSON.stringify({ key: jobKey(task("other", 1)), state }),
		JSON.stringify({ key, state: { ...state, jobs: ["job-1 (gh secret)"] } }),
	]) {
		writeFileSync(file, text);
		assert.deepEqual(readJobCheckpoint(folder, record), state, "use the independently verified backup");
	}
	await saveTask(folder, { ...record, status: TASK_STATUS.FAILED }, emptyThread());
	assert.deepEqual(readdirSync(folder), ["owner.json"]);
});

for (const operation of ["writeFileSync", "fsyncSync", "renameSync"] as const) {
	test(`durable job: ${operation} failure preserves the last reservation and removes temporary files`, t => {
		const folder = join(root, operation);
		const record = task("fault", 1);
		const key = prepareJobCheckpoint(folder, record);
		const state = { running: 1, pending: true, jobs: ["job-1 (gh)"] };
		checkpointJobs(folder, key, state);
		const fault = t.mock.method(fs, operation, () => { throw new Error("injected"); });
		syncBuiltinESMExports();
		try { assert.throws(() => checkpointJobs(folder, key, { running: 0, pending: false }), /injected/); }
		finally { fault.mock.restore(); syncBuiltinESMExports(); }
		assert.deepEqual(readJobCheckpoint(folder, record), state);
		assert.ok(!readdirSync(folder).some(name => name.endsWith(".tmp")));
	});
}

test("durable job: reject a valid-looking clear with a broken checksum, then fail closed", () => {
	const folder = join(root, "checksum");
	const record = task("checksum", 1);
	const key = prepareJobCheckpoint(folder, record);
	const file = join(folder, `${key}.jobs`);
	const state = { running: 1, pending: true, jobs: ["job-1 (gh)"] };
	checkpointJobs(folder, key, state);
	const damaged = JSON.parse(readFileSync(file, "utf8"));
	damaged.state = { running: 0, pending: false };
	writeFileSync(file, JSON.stringify(damaged));
	assert.deepEqual(readJobCheckpoint(folder, record), state);
	writeFileSync(file + ".bak", "{");
	assert.equal(readJobCheckpoint(folder, record, true), "unknown");
});

test("durable job: read legacy checkpoints without a checksum", () => {
	const record = task("legacy", 1);
	const key = jobKey(record);
	const state = { running: 1, pending: true, jobs: ["job-1 (gh)"] };
	writeFileSync(join(root, `${key}.jobs`), JSON.stringify({ key, state }));
	assert.deepEqual(readJobCheckpoint(root, record, true), state);
});

test("durable job: missing copies remain unknown across repeated recovery", () => {
	const folder = join(root, "missing");
	const record = task("missing", 1);
	const key = prepareJobCheckpoint(folder, record);
	const path = join(folder, `${key}.jobs`);
	rmSync(path);
	rmSync(path + ".bak");
	assert.equal(readJobCheckpoint(folder, record), "unknown");
	assert.equal(readJobCheckpoint(folder, record, true), "unknown");
	assert.equal(readJobCheckpoint(folder, record, true), "unknown");
});

test("durable job: directory sync failure aborts publication after rename", { skip: process.platform === "win32" }, t => {
	const folder = join(root, "sync-dir");
	const record = task("sync", 1);
	const key = prepareJobCheckpoint(folder, record);
	const sync = fs.fsyncSync;
	const fault = t.mock.method(fs, "fsyncSync", (fd: number) => {
		if (fs.fstatSync(fd).isDirectory()) throw Object.assign(new Error("media error"), { code: "EIO" });
		sync(fd);
	});
	syncBuiltinESMExports();
	try { assert.throws(() => checkpointJobs(folder, key, { running: 1, pending: true }), /media error/); }
	finally { fault.mock.restore(); syncBuiltinESMExports(); }
	assert.ok(!readdirSync(folder).some(name => name.endsWith(".tmp")));
});

test("durable job: both file syncs precede rename, unsupported directory sync is tolerated", t => {
	const folder = join(root, "order");
	const key = prepareJobCheckpoint(folder, task("order", 1));
	const events: string[] = [];
	const sync = fs.fsyncSync;
	const rename = fs.renameSync;
	const syncMock = t.mock.method(fs, "fsyncSync", (fd: number) => {
		if (fs.fstatSync(fd).isDirectory()) {
			events.push("directory");
			throw Object.assign(new Error("unsupported"), { code: "EINVAL" });
		}
		events.push("file");
		sync(fd);
	});
	const renameMock = t.mock.method(fs, "renameSync", (...args: Parameters<typeof rename>) => {
		events.push("rename");
		rename(...args);
	});
	syncBuiltinESMExports();
	try { checkpointJobs(folder, key, { running: 1, pending: true }); }
	finally { syncMock.mock.restore(); renameMock.mock.restore(); syncBuiltinESMExports(); }
	const publication = process.platform === "win32" ? ["file", "rename"] : ["file", "rename", "directory"];
	assert.deepEqual(events, [...publication, ...publication]);
});

for (const stage of ["file", "directory"]) {
	test(`durable job: failed terminal ${stage} sync retains both copies until retry`, {
		skip: stage === "directory" && process.platform === "win32",
	}, async t => {
		const folder = join(root, "terminal-" + stage);
		const record = task("terminal", 1);
		const key = prepareJobCheckpoint(folder, record);
		const state = { running: 1, pending: true, jobs: ["job-1 (gh)"] };
		checkpointJobs(folder, key, state);
		const primary = join(folder, `${key}.jobs`);
		const before = readFileSync(primary, "utf8");
		const fault = stage === "file"
			? t.mock.method(promises, "writeFile", async (_path: string, _data: string, options: { flush?: boolean }) => {
				assert.equal(options.flush, true);
				throw new Error("terminal flush failed");
			})
			: t.mock.method(fs, "fsyncSync", (fd: number) => {
				assert.ok(fs.fstatSync(fd).isDirectory());
				assert.ok(fs.existsSync(join(folder, "terminal.json")));
				throw Object.assign(new Error("terminal flush failed"), { code: "EIO" });
			});
		syncBuiltinESMExports();
		try { await assert.rejects(saveTask(folder, record, emptyThread()), /terminal flush failed/); }
		finally { fault.mock.restore(); syncBuiltinESMExports(); }
		for (const path of [primary, primary + ".bak"]) assert.equal(readFileSync(path, "utf8"), before);
		assert.ok(!readdirSync(folder).some(name => name.endsWith(".tmp")));
		await saveTask(folder, record, emptyThread());
		assert.deepEqual(readdirSync(folder), ["terminal.json"]);
		assert.equal((await loadStoredTask(folder, record.id))?.task.status, TASK_STATUS.COMPLETED);
	});
}
