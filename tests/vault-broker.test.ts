import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { setFlagsFromString, writeHeapSnapshot } from "node:v8";
import { runInNewContext } from "node:vm";
import { unlockVaultBroker, type VaultLauncher } from "../lib/vault-broker.ts";

// Stdio protocol version 2 (Engram docs/VAULT.md, "Driving the broker from a
// harness"): passphrase line, channel key line, then `<mac> <json>` lines.

const FAKE = fileURLToPath(new URL("./fixtures/fake-engram.mjs", import.meta.url));
const PASSPHRASE = "correct horse battery staple";

function fakeVault(t: test.TestContext, overrides: Record<string, unknown> = {}) {
	const dir = mkdtempSync(join(tmpdir(), "gentle-vault-broker-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const log = join(dir, "log.jsonl");
	writeFileSync(log, "");
	const config = { log, passphrase: PASSPHRASE, socket: join(dir, "vault", "broker.sock"), dir: join(dir, "vault"), entries: [{ name: "prod", kind: "ssh-target", metadata: { host: "example.org", port: 22, user: "deploy" }, has_secret: false }], ...overrides };
	const configPath = join(dir, "config.json");
	writeFileSync(configPath, JSON.stringify(config));
	const launcher: VaultLauncher = { command: process.execPath, args: [FAKE, configPath] };
	const records = () => readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
	const stdin = () => records().filter((record) => record.kind === "stdin").map((record) => String(record.line));
	const requests = () => records().filter((record) => record.kind === "request").map((record) => ({ verified: record.verified as boolean, body: JSON.parse(String(record.json)) as Record<string, unknown> }));
	return { launcher, records, stdin, requests, config };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 200));

test("unlock writes the passphrase and a fresh channel key, verifies the ready line, and exposes the socket and vault directory", async (t) => {
	const fake = fakeVault(t);
	const broker = await unlockVaultBroker(PASSPHRASE, { launcher: fake.launcher });
	t.after(() => broker.stop());
	assert.equal(broker.locked, false);
	assert.equal(broker.socket, fake.config.socket);
	assert.equal(broker.dir, fake.config.dir);
	const { pid: _pid, ...serve } = fake.records()[0]!;
	assert.deepEqual(serve, { kind: "serve", argv: ["vault", "serve", "--stdio"], sshAuthSock: process.env.SSH_AUTH_SOCK ?? null, sessionEnv: null });
	const [first, second] = fake.stdin();
	assert.equal(first, PASSPHRASE, "the passphrase is the first line");
	assert.match(second!, /^[0-9a-f]{64}$/, "the channel key is the second line");
	const other = fakeVault(t);
	const again = await unlockVaultBroker(PASSPHRASE, { launcher: other.launcher });
	await again.stop();
	assert.notEqual(other.stdin()[1], second, "every broker start gets its own key");
});

test("a wrong passphrase rejects with the broker's signed error line and never echoes the passphrase or the key", async (t) => {
	const fake = fakeVault(t);
	await assert.rejects(unlockVaultBroker("not the passphrase", { launcher: fake.launcher }), (error: Error) => {
		assert.match(error.message, /wrong passphrase/);
		assert.doesNotMatch(error.message, /not the passphrase/);
		assert.ok(!error.message.includes(fake.stdin()[1]!), "the key is in no error");
		return true;
	});
});

for (const tamper of ["badmac", "reqlabel"] as const) {
	test(`a ready line with ${tamper === "badmac" ? "a wrong mac" : "a mac made with the request label"} fails the start`, async (t) => {
		const fake = fakeVault(t, { tamperReady: tamper });
		await assert.rejects(unlockVaultBroker(PASSPHRASE, { launcher: fake.launcher }), /failed authentication/);
	});
}

test("a bare line before the key was read is a failed start", async (t) => {
	const fake = fakeVault(t, { tamperReady: "nomac" });
	await assert.rejects(unlockVaultBroker(PASSPHRASE, { launcher: fake.launcher }), /Vault unlock failed/);
});

test("a broker that exits before it is ready rejects with a clear error", async () => {
	const launcher = { command: process.execPath, args: ["-e", "process.exit(4)"] };
	await assert.rejects(unlockVaultBroker(PASSPHRASE, { launcher }), /exited before it was ready/);
});

test("a missing engram program is reported as not found", async () => {
	await assert.rejects(unlockVaultBroker(PASSPHRASE, { launcher: { command: "engram-does-not-exist-4242", args: [] } }), /not found/);
});

test("a broker that never answers the ready line fails after the bounded wait", async (t) => {
	const fake = fakeVault(t, { silentReady: true });
	await assert.rejects(unlockVaultBroker(PASSPHRASE, { launcher: fake.launcher, readyTimeoutMs: 200 }), /did not answer/);
});

test("the passphrase is written exactly once as the first stdin line", async (t) => {
	const fake = fakeVault(t);
	const broker = await unlockVaultBroker(PASSPHRASE, { launcher: fake.launcher });
	await broker.session("gs-one");
	await broker.stop();
	const lines = fake.stdin();
	assert.equal(lines[0], PASSPHRASE);
	assert.equal(lines.filter((line) => line.includes(PASSPHRASE)).length, 1);
	assert.ok(!Object.values(broker).some((value) => value === PASSPHRASE), "no field keeps the passphrase");
});

test("every request line carries a valid mac and ids strictly increase from 1", async (t) => {
	const fake = fakeVault(t);
	const broker = await unlockVaultBroker(PASSPHRASE, { launcher: fake.launcher });
	t.after(() => broker.stop());
	await broker.session("gs-mac");
	await broker.grant("gs-mac", "prod");
	await broker.grants();
	await broker.entries();
	const key = Buffer.from(fake.stdin()[1]!, "hex");
	for (const line of fake.stdin().slice(2)) {
		assert.equal(line[64], " ");
		assert.equal(line.slice(0, 64), createHmac("sha256", key).update("engram-vault-stdio req\n").update(line.slice(65)).digest("hex"), line);
	}
	const requests = fake.requests();
	assert.ok(requests.every((request) => request.verified));
	assert.deepEqual(requests.map((request) => request.body.id), [1, 2, 3, 4]);
});

test("the session request carries the token hash; the token is in nothing written to the broker", async (t) => {
	const fake = fakeVault(t);
	const broker = await unlockVaultBroker(PASSPHRASE, { launcher: fake.launcher });
	t.after(() => broker.stop());
	const token = await broker.session("gs-hash");
	assert.match(token, /^[0-9a-f]{64}$/);
	const session = fake.requests().find((request) => request.body.op === "session")!.body;
	assert.deepEqual(session, { id: 1, op: "session", name: "gs-hash", token_sha256: createHash("sha256").update(token).digest("hex") });
	assert.ok(fake.stdin().every((line) => !line.includes(token)));
	assert.notEqual(await broker.session("gs-hash-2"), token, "every session gets its own random token");
});

test("session, grant, revoke, grants and entries speak the line protocol", async (t) => {
	const fake = fakeVault(t);
	const broker = await unlockVaultBroker(PASSPHRASE, { launcher: fake.launcher });
	t.after(() => broker.stop());
	await broker.session("gs-a");
	await broker.grant("gs-a", "prod");
	assert.deepEqual(await broker.grants(), [{ name: "gs-a", entries: ["prod"] }]);
	await broker.revoke("gs-a", "prod");
	assert.deepEqual(await broker.grants(), [{ name: "gs-a", entries: [] }]);
	assert.deepEqual(await broker.entries(), fake.config.entries);
	await assert.rejects(broker.grant("gs-unknown", "prod"), /unknown session/);
	assert.equal(broker.locked, false, "a refused request is an ordinary error");
	const requests = fake.requests().map((request) => request.body);
	assert.deepEqual(requests.map((request) => request.op), ["session", "grant", "grants", "revoke", "grants", "entries", "grant"]);
	assert.deepEqual(requests[1], { id: 2, op: "grant", session: "gs-a", entry: "prod" });
});

test("answers are matched by id, not by arrival order", async (t) => {
	const fake = fakeVault(t, { reverseFirstPair: true });
	const broker = await unlockVaultBroker(PASSPHRASE, { launcher: fake.launcher });
	t.after(() => broker.stop());
	const [token, entries] = await Promise.all([broker.session("gs-b"), broker.entries()]);
	assert.match(token, /^[0-9a-f]{64}$/);
	assert.deepEqual(entries, fake.config.entries);
});

for (const tamper of ["nomac", "badmac", "reqlabel"] as const) {
	test(`an answer with ${tamper === "nomac" ? "no mac" : tamper === "badmac" ? "a wrong mac" : "a mac made with the request label"} is not acted on and locks the vault`, async (t) => {
		const fake = fakeVault(t, { tamper: { grants: tamper } });
		const broker = await unlockVaultBroker(PASSPHRASE, { launcher: fake.launcher });
		let lockedEvents = 0;
		broker.onLocked(() => { lockedEvents += 1; });
		await broker.session("gs-t");
		await broker.grant("gs-t", "prod");
		await assert.rejects(broker.grants(), (error: Error) => {
			assert.match(error.message, /failed authentication; the vault was locked/);
			assert.ok(!error.message.includes(fake.stdin()[1]!), "the key is in no error");
			return true;
		});
		assert.equal(broker.locked, true);
		assert.equal(lockedEvents, 1);
		await assert.rejects(broker.entries(), /locked/);
		await settle();
		assert.deepEqual(fake.requests().map((request) => request.body.op), ["session", "grant", "grants"], "nothing more is sent");
	});
}

test("a broker that exits mid-request fails pending and later requests and reports locked", async (t) => {
	const fake = fakeVault(t, { exitOnOp: "grants" });
	const broker = await unlockVaultBroker(PASSPHRASE, { launcher: fake.launcher });
	const token = await broker.session("gs-c");
	await assert.rejects(broker.grants(), (error: Error) => {
		assert.match(error.message, /vault broker stopped/i);
		assert.doesNotMatch(error.message, new RegExp(token));
		return true;
	});
	assert.equal(broker.locked, true);
	await assert.rejects(broker.entries(), /locked/i);
});

test("a request without an answer fails after the bounded wait and locks the broker", async (t) => {
	const fake = fakeVault(t, { silentOp: "entries" });
	const broker = await unlockVaultBroker(PASSPHRASE, { launcher: fake.launcher, requestTimeoutMs: 200 });
	await assert.rejects(broker.entries(), /did not answer/);
	assert.equal(broker.locked, true);
});

test("stop closes standard input so the broker exits on its own", async (t) => {
	const fake = fakeVault(t);
	const broker = await unlockVaultBroker(PASSPHRASE, { launcher: fake.launcher });
	let lockedEvents = 0;
	broker.onLocked(() => { lockedEvents += 1; });
	await broker.stop();
	assert.equal(broker.locked, true);
	assert.equal(lockedEvents, 1);
	assert.ok(fake.records().some((record) => record.kind === "eof"), "the broker saw end of file");
	await assert.rejects(broker.session("gs-d"), /locked/i);
});

const alive = (pid: number) => {
	try { process.kill(pid, 0); return true; } catch { return false; }
};

test("a verified line that answers no pending request locks the vault and kills the broker", async (t) => {
	// ignoreEof: closing stdin alone would not stop this broker, only the kill does.
	const fake = fakeVault(t, { unsolicitedAfter: "grants", ignoreEof: true });
	const broker = await unlockVaultBroker(PASSPHRASE, { launcher: fake.launcher });
	const pid = fake.records().find((record) => record.kind === "serve")!.pid as number;
	t.after(() => { if (alive(pid)) process.kill(pid); });
	let lockedEvents = 0;
	broker.onLocked(() => { lockedEvents += 1; });
	await broker.session("gs-u");
	await broker.grants();
	await settle();
	assert.equal(broker.locked, true);
	assert.equal(lockedEvents, 1);
	await assert.rejects(broker.entries(), /failed authentication; the vault was locked/);
	assert.equal(alive(pid), false, "the broker process was killed");
});

test("stop is bounded: a broker that ignores end of file is killed and stop returns once it exited", async (t) => {
	const fake = fakeVault(t, { ignoreEof: true });
	const broker = await unlockVaultBroker(PASSPHRASE, { launcher: fake.launcher });
	const pid = fake.records().find((record) => record.kind === "serve")!.pid as number;
	t.after(() => { if (alive(pid)) process.kill(pid); });
	await broker.stop();
	assert.equal(broker.locked, true);
	assert.equal(alive(pid), false);
});

test("after the unlock no closure or field of this process keeps the passphrase", async (t) => {
	setFlagsFromString("--expose-gc");
	const gc = runInNewContext("gc") as () => void;
	const fake = fakeVault(t, { anyPassphrase: true });
	const prefix = "zz-vault-heap-probe-";
	// Built inside a call that ends, so this test holds only the prefix. Flat
	// (not a concatenation) so the heap snapshot records it as one string.
	const unlock = () => unlockVaultBroker(Buffer.from(`${prefix}${randomBytes(12).toString("hex")}`).toString(), { launcher: fake.launcher });
	const broker = await unlock();
	t.after(() => broker.stop());
	await broker.session("gs-heap");
	await settle();
	gc();
	gc();
	const dir = mkdtempSync(join(tmpdir(), "gentle-vault-heap-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const snapshot = readFileSync(writeHeapSnapshot(join(dir, "heap.heapsnapshot")), "utf8");
	assert.equal(broker.locked, false);
	assert.doesNotMatch(snapshot, new RegExp(`${prefix}[0-9a-f]{24}`), "the passphrase is unreachable once the broker is ready");
});
