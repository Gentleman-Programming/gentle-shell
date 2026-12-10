import assert from "node:assert/strict";
import { existsSync, linkSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { INTERCOM_ROUTES } from "../lib/intercom-bridge.ts";
import { intercomDaemonPaths, intercomDaemonSocket, startIntercomDaemon } from "../lib/intercom-daemon.ts";
import { connectIntercomLocal } from "../lib/intercom-local-ipc.ts";
import type { IntercomPeer } from "../lib/intercom-peers.ts";
import { sendRemoteIntercomMessage } from "../lib/intercom-remote-send.ts";
import { ServeAuth } from "../lib/serve-auth.ts";
import { connectPinned } from "../lib/serve-tls.ts";

// The daemon through its public surfaces only: the pinned-TLS bridge a peer
// dials with an intercom-only credential, and the local socket a session uses.

const cleanups: Array<() => unknown> = [];
after(async () => { for (const fn of cleanups.reverse()) await fn(); });

function tempDir(): string {
	const root = mkdtempSync(join(tmpdir(), "gentle-intercom-daemon-"));
	cleanups.push(() => rmSync(root, { recursive: true, force: true }));
	return root;
}

async function fixture(socketPath?: string, agentDir = "agent") {
	const root = tempDir();
	const agentHome = join(root, agentDir), configHome = join(root, "config");
	const socket = socketPath ?? await intercomDaemonSocket(agentHome);
	// The default socket's runtime directory is outside the temp root; it goes once the daemon closed.
	if (!socketPath) cleanups.push(() => rmSync(dirname(socket), { recursive: true, force: true }));
	const daemon = await startIntercomDaemon({ agentHome, configHome, host: "127.0.0.1", port: 0, socketPath });
	cleanups.push(() => daemon.close());
	const redeemed = daemon.auth.redeem(daemon.auth.mintPairingCode(["intercom"]).code, "peer");
	assert.ok("token" in redeemed);
	const peer: IntercomPeer = { name: "workbox", host: "127.0.0.1", port: daemon.port, tlsFingerprint: daemon.fingerprint, token: redeemed.token };
	return { daemon, agentHome, socket, peer, devicesFile: intercomDaemonPaths(configHome).devicesFile, client: await connect(socket) };
}

async function connect(socket: string) {
	const client = await connectIntercomLocal(socket);
	cleanups.push(() => client.close());
	return client;
}

async function list(peer: IntercomPeer): Promise<string[]> {
	const socket = await connectPinned({ host: peer.host, port: peer.port }, peer.tlsFingerprint!);
	const { promise, resolve, reject } = Promise.withResolvers<string[]>();
	const req = httpsRequest({ host: peer.host, port: peer.port, path: INTERCOM_ROUTES.list, headers: { authorization: `Bearer ${peer.token}` }, createConnection: () => socket }, (res) => {
		let body = "";
		res.setEncoding("utf8").on("data", (chunk: string) => (body += chunk));
		res.on("end", () => resolve(JSON.parse(body).activations.map((a: { sessionId: string; alias: string }) => `${a.sessionId}=${a.alias}`)));
	});
	req.on("error", reject).end();
	return promise;
}

const notMine = { ok: false, error: "activationId is not registered on this connection" };
const send = async (peer: IntercomPeer, to: string, text = "hello") => (await sendRemoteIntercomMessage({ peer, to, text })).status;

/** Writes `text` on a raw connection, half-closes it, and returns every answer line the daemon sent. */
function raw(socket: string, text: string): Promise<unknown[]> {
	const { promise, resolve } = Promise.withResolvers<unknown[]>();
	const conn = createConnection(socket);
	let body = "";
	conn.setEncoding("utf8").on("data", (chunk: string) => (body += chunk));
	conn.on("end", () => resolve(body.split("\n").filter(Boolean).map((line) => JSON.parse(line))));
	conn.end(text);
	return promise;
}

describe("intercom daemon", { skip: process.platform === "win32" && "the intercom local socket is unix-only" }, () => {
	test("lists only registered activations and admits a remote send that one local drain reads once", async () => {
		const { peer, client } = await fixture();
		assert.deepEqual(await list(peer), []);
		assert.deepEqual(await client.register("act-1", "Backend"), { ok: true });
		assert.deepEqual(await list(peer), ["act-1=Backend"]);
		assert.equal(await send(peer, "act-1", "hello"), "admitted");
		assert.deepEqual(await client.drain("act-1"), { ok: true, messages: ["hello"] });
		assert.deepEqual(await client.drain("act-1"), { ok: true, messages: [] });
		assert.equal(await send(peer, "act-unregistered"), "inactive");
	});

	test("a capped drain returns the oldest messages within its limits and keeps the rest, in order, for the next drain", async () => {
		const { socket, peer, client } = await fixture();
		assert.deepEqual(await client.register("act-1", "Backend"), { ok: true });
		for (const text of ["one", "two", "three", "four", "five"]) assert.equal(await send(peer, "act-1", text), "admitted");
		assert.deepEqual(await client.drain("act-1", { max: 2, maxBytes: 1024 }), { ok: true, messages: ["one", "two"], remaining: 3 });
		assert.deepEqual(await client.drain("act-1", { max: 8, maxBytes: 9 }), { ok: true, messages: ["three", "four"], remaining: 1 });
		assert.equal(await send(peer, "act-1", "six"), "admitted");
		// A message larger than maxBytes still drains alone, so a drain always makes progress.
		assert.deepEqual(await client.drain("act-1", { max: 8, maxBytes: 1 }), { ok: true, messages: ["five"], remaining: 1 });
		assert.deepEqual(await client.drain("act-1"), { ok: true, messages: ["six"] });
		const bad = { ok: false, error: "max and maxBytes must be positive integers" };
		assert.deepEqual(await raw(socket, '{"op":"drain","activationId":"act-1","max":0,"maxBytes":8}\n{"op":"drain","activationId":"act-1","max":2,"maxBytes":"8"}\n'), [bad, bad]);
	});

	test("a credential paired by another process while the daemon runs is accepted, and its revocation takes effect", async () => {
		const { devicesFile, peer, client } = await fixture();
		assert.deepEqual(await client.register("act-1", "Backend"), { ok: true });
		const cli = new ServeAuth({ devicesFile, adminToken: "cli-throwaway" });
		const paired = cli.redeem(cli.mintPairingCode(["intercom"]).code, "laptop");
		assert.ok("token" in paired);
		const later = { ...peer, token: paired.token };
		assert.equal(await send(later, "act-1", "from the laptop"), "admitted");
		assert.equal(cli.revoke(paired.device.id), true);
		assert.equal(await send(later, "act-1", "after revoke"), "unauthorized");
		assert.deepEqual(await client.drain("act-1"), { ok: true, messages: ["from the laptop"] });
	});

	test("a registration belongs to its connection and ends with it or with unregister", async () => {
		const { socket, peer, client } = await fixture();
		const other = await connect(socket);
		assert.deepEqual(await client.register("act-1", "Backend"), { ok: true });
		assert.deepEqual(await other.register("act-2", "Frontend"), { ok: true });
		assert.deepEqual(await other.drain("act-1"), notMine);
		assert.deepEqual(await other.unregister("act-1"), notMine);
		assert.equal(await send(peer, "act-1", "unread"), "admitted");
		await client.close();
		assert.deepEqual(await list(peer), ["act-2=Frontend"]);
		assert.equal(await send(peer, "act-1"), "inactive");
		assert.deepEqual(await other.unregister("act-2"), { ok: true });
		assert.deepEqual(await list(peer), []);
		assert.equal(await send(peer, "act-2"), "inactive");
	});

	test("duplicates and invalid fields are refused and leave the registrations unchanged", async () => {
		const { socket, peer, client } = await fixture();
		const other = await connect(socket);
		assert.deepEqual(await client.register("act-1", "Backend"), { ok: true });
		assert.deepEqual(await other.register("act-1", "Other"), { ok: false, error: "activationId is already registered" });
		assert.deepEqual(await other.register("act-2", " Backend "), { ok: false, error: "alias is already registered" });
		const badId = { ok: false, error: "activationId must be text of 1 to 128 characters" };
		const badAlias = { ok: false, error: "alias must be non-blank text of at most 64 characters" };
		for (const [id, alias, expected] of [["", "x", badId], ["a".repeat(129), "x", badId], [42, "x", badId], ["act-3", "", badAlias], ["act-3", "   ", badAlias], ["act-3", "x".repeat(65), badAlias], ["act-3", null, badAlias]]) {
			assert.deepEqual(await other.register(id as string, alias as string), expected, `${String(id).slice(0, 8)} / ${String(alias).slice(0, 8)}`);
		}
		const drainLine = '{"op":"drain","activationId":"act-1"}\n';
		// A bad line is answered and the connection keeps serving; an oversized one ends it.
		assert.deepEqual(await raw(socket, `not json\n${drainLine}`), [{ ok: false, error: "a request must be one JSON object per line" }, notMine]);
		assert.deepEqual(await raw(socket, `{"op":"steer","activationId":"act-1"}\n${drainLine}`), [{ ok: false, error: "op must be register, drain or unregister" }, notMine]);
		assert.deepEqual(await raw(socket, `{"op":"register","activationId":"act-4","alias":"${"x".repeat(2000)}"}\n${drainLine}`), [{ ok: false, error: "a request line must be at most 1024 bytes" }]);
		assert.deepEqual(await list(peer), ["act-1=Backend"]);
		assert.deepEqual(await client.register("act-1b", "Backend-2"), { ok: true });
	});

	test("a deep agent home still gets a short default socket, one per agent home", async () => {
		const { agentHome, socket, peer, client } = await fixture(undefined, "d".repeat(90));
		// The old location under the agent home is past the unix socket path limit (about 104-108 bytes).
		assert.ok(Buffer.byteLength(join(agentHome, "gentle-agents", "intercom", "daemon.sock")) > 108);
		assert.ok(Buffer.byteLength(socket) <= 100, socket);
		assert.deepEqual(await client.register("act-1", "Backend"), { ok: true });
		assert.deepEqual(await list(peer), ["act-1=Backend"]);
		assert.notEqual((await fixture()).socket, socket);
	});

	test("the local socket is owner-only", async () => {
		const { socket } = await fixture();
		assert.equal(statSync(socket).mode & 0o777, 0o600);
		assert.equal(statSync(dirname(socket)).mode & 0o777, 0o700);
	});

	test("a second daemon on a live socket fails without stealing it, and a dead socket is reclaimed", async () => {
		const { socket, peer, client } = await fixture();
		await assert.rejects(fixture(socket), new RegExp(`An intercom daemon is already listening on ${socket}`));
		assert.deepEqual(await client.register("act-1", "Backend"), { ok: true });
		assert.deepEqual(await list(peer), ["act-1=Backend"]);
		const stale = join(tempDir(), "dead.sock"), live = join(dirname(stale), "live.sock");
		const server = createServer().listen(live);
		await new Promise((resolve) => server.once("listening", resolve));
		linkSync(live, stale);
		await new Promise((resolve) => server.close(resolve));
		const reclaimed = await fixture(stale);
		assert.deepEqual(await reclaimed.client.register("act-1", "Backend"), { ok: true });
	});

	test("close() frees the bridge port and the local socket", async () => {
		const { daemon, socket } = await fixture();
		await daemon.close();
		assert.equal(existsSync(socket), false);
		const server = createServer();
		await new Promise<void>((resolve, reject) => server.once("error", reject).listen(daemon.port, "127.0.0.1", resolve));
		await new Promise((resolve) => server.close(resolve));
	});
});
