import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { connect as netConnect, createServer as createNetServer, type AddressInfo, type Socket } from "node:net";
import { createServer as createTlsServer } from "node:tls";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { startIntercomBridge, type IntercomBridge } from "../lib/intercom-bridge.ts";
import { drainIntercomInboxForPrompt, INTERCOM_INBOX_LABEL } from "../lib/intercom-inbox-read.ts";
import type { IntercomPeer } from "../lib/intercom-peers.ts";
import { sendRemoteIntercomMessage, type RemoteIntercomSendResult } from "../lib/intercom-remote-send.ts";
import { createPassiveIntercomInbox } from "../lib/passive-intercom-inbox.ts";
import { ServeAuth, type ServeScope } from "../lib/serve-auth.ts";
import { certificateFingerprint, createSelfSignedCertificate } from "../lib/serve-tls.ts";

// The outbound path against a real bridge: real `ServeAuth`, a real self-signed
// certificate, and the real passive inbox. Nothing here mocks the transport.

const ACTIVATION = "act-remote-send";
const PEER_NAME = "workbox";

const CERT = createSelfSignedCertificate({ commonName: "intercom.test", dnsNames: ["intercom.test"], ips: ["127.0.0.1"] });
const STRANGER_CERT = createSelfSignedCertificate({ commonName: "intercom.test", dnsNames: ["intercom.test"], ips: ["127.0.0.1"] });
const FINGERPRINT = certificateFingerprint(CERT.der);

const cleanups: Array<() => unknown> = [];
after(async () => { for (const fn of cleanups.reverse()) await fn(); });

interface Fixture {
	bridge: IntercomBridge;
	inbox: ReturnType<typeof createPassiveIntercomInbox>;
	token: (scopes: readonly ServeScope[]) => string;
}

async function fixture(options: { tls?: boolean } = {}): Promise<Fixture> {
	const root = mkdtempSync(join(tmpdir(), "gentle-intercom-remote-send-"));
	cleanups.push(() => rmSync(root, { recursive: true, force: true }));
	const auth = new ServeAuth({ devicesFile: join(root, "devices.json"), adminToken: "admin-token" });
	const inbox = createPassiveIntercomInbox(ACTIVATION);
	cleanups.push(() => inbox.close());
	const bridge = await startIntercomBridge({
		host: "127.0.0.1",
		port: 0,
		auth,
		tls: options.tls === false ? undefined : { certPem: CERT.certPem, keyPem: CERT.keyPem },
		inbox: { admit: (activationId, message) => inbox.admit(activationId, message) },
		list: async () => [{ sessionId: ACTIVATION, alias: "Backend" }],
	});
	cleanups.push(() => bridge.close());
	const token = (scopes: readonly ServeScope[]) => {
		const minted = auth.mintPairingCode(scopes);
		const redeemed = auth.redeem(minted.code, "peer");
		assert.ok("token" in redeemed, `pairing failed: ${JSON.stringify(redeemed)}`);
		return redeemed.token;
	};
	return { bridge, inbox, token };
}

function linkedPeer(bridge: IntercomBridge, token: string, overrides: Partial<IntercomPeer> = {}): IntercomPeer {
	return { name: PEER_NAME, host: "127.0.0.1", port: bridge.port, tlsFingerprint: FINGERPRINT, token, ...overrides };
}

/** Narrows the result to one status, failing the test on any other. */
function expectStatus<S extends RemoteIntercomSendResult["status"]>(result: RemoteIntercomSendResult, status: S): Extract<RemoteIntercomSendResult, { status: S }> {
	assert.equal(result.status, status, `expected ${status}, got ${JSON.stringify(result)}`);
	return result as Extract<RemoteIntercomSendResult, { status: S }>;
}

/** A port this machine listened on once: connecting to it is refused, not answered. */
async function unusedPort(): Promise<number> {
	const server = createNetServer();
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	const port = (server.address() as AddressInfo).port;
	await new Promise<void>((resolve) => server.close(() => resolve()));
	return port;
}

/** A transparent TCP hop in front of the bridge that counts how many connections the client opened. */
async function countingHop(targetPort: number): Promise<{ port: number; connections: () => number; close: () => Promise<void> }> {
	let connections = 0;
	// Both ends of every splice, so closing the hop cannot leave an open socket behind.
	const sockets = new Set<Socket>();
	const track = (socket: Socket) => {
		sockets.add(socket);
		socket.once("close", () => sockets.delete(socket));
	};
	const server = createNetServer((socket) => {
		connections += 1;
		track(socket);
		const upstream = netConnect(targetPort, "127.0.0.1");
		track(upstream);
		socket.pipe(upstream).pipe(socket);
		socket.on("error", () => upstream.destroy());
		upstream.on("error", () => socket.destroy());
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	return {
		port: (server.address() as AddressInfo).port,
		connections: () => connections,
		close: () => new Promise<void>((resolve) => {
			server.close(() => resolve());
			for (const socket of sockets) socket.destroy();
		}),
	};
}

test("a send to a linked peer is admitted to its passive inbox and reads back once as one labelled batch", async () => {
	const { bridge, inbox, token } = await fixture();
	const text = "  Please rebase #3664\n";
	const result = await sendRemoteIntercomMessage({ peer: linkedPeer(bridge, token(["intercom"])), to: ACTIVATION, text });

	// The acknowledgement is a queue status, never the remote session's reply.
	assert.match(String(expectStatus(result, "admitted").messageId), /^[0-9a-f-]{36}$/, "the id the peer gave the message");

	await sendRemoteIntercomMessage({ peer: linkedPeer(bridge, token(["intercom"])), to: ACTIVATION, text: "second" });
	const batch = drainIntercomInboxForPrompt(inbox);
	assert.ok(batch, "a non-empty inbox yields one prompt-visible batch");
	assert.equal(batch.customType, "intercom-untrusted", "origin travels as runtime metadata, not only as text");
	assert.match(batch.body, /untrusted/i);
	assert.equal(batch.body, `${INTERCOM_INBOX_LABEL}\n${JSON.stringify([text, "second"])}`);
	assert.equal(drainIntercomInboxForPrompt(inbox), undefined, "the read empties the inbox, so a caller never sees a message twice");
});

test("a peer whose certificate does not match its pinned fingerprint is refused and delivers nothing", async () => {
	const { bridge, inbox, token } = await fixture();
	const peer = linkedPeer(bridge, token(["intercom"]), { tlsFingerprint: certificateFingerprint(STRANGER_CERT.der) });

	const result = await sendRemoteIntercomMessage({ peer, to: ACTIVATION, text: "should never arrive" });
	const refused = expectStatus(result, "unreachable");
	assert.match(refused.message, /workbox/);
	assert.match(refused.message, /fingerprint/);
	assert.deepEqual(inbox.drainLocal(), []);
});

test("a credential without the intercom scope surfaces an authorization error naming the peer", async () => {
	const { bridge, inbox, token } = await fixture();

	const missingScope = await sendRemoteIntercomMessage({ peer: linkedPeer(bridge, token(["sessions:read"])), to: ACTIVATION, text: "hello" });
	const forbidden = expectStatus(missingScope, "unauthorized");
	assert.match(forbidden.message, /workbox/);
	assert.match(forbidden.message, /credential/);

	const unknownToken = await sendRemoteIntercomMessage({ peer: linkedPeer(bridge, "gss_not-a-real-token"), to: ACTIVATION, text: "hello" });
	assert.match(expectStatus(unknownToken, "unauthorized").message, /workbox/);
	assert.deepEqual(inbox.drainLocal(), []);
});

test("an unreachable peer is reported as unreachable with its name and no raw error", async () => {
	const { token } = await fixture();
	const port = await unusedPort();
	const peer: IntercomPeer = { name: PEER_NAME, host: "127.0.0.1", port, tlsFingerprint: FINGERPRINT, token: token(["intercom"]) };

	const result = await sendRemoteIntercomMessage({ peer, to: ACTIVATION, text: "hello" });
	const unreachable = expectStatus(result, "unreachable");
	assert.match(unreachable.message, /workbox/);
	assert.deepEqual(Object.keys(unreachable).sort(), ["message", "status"], "the failure carries no error object");
	assert.doesNotMatch(unreachable.message, /ECONNREFUSED|Error:/);
});

test("a failed send opens one connection and never retries", async () => {
	const { bridge, inbox, token } = await fixture();
	const hop = await countingHop(bridge.port);
	cleanups.push(() => hop.close());
	const peer = linkedPeer(bridge, token(["sessions:read"]), { port: hop.port });

	const result = await sendRemoteIntercomMessage({ peer, to: ACTIVATION, text: "no scope" });
	expectStatus(result, "unauthorized");
	await new Promise((resolve) => setTimeout(resolve, 150));
	assert.equal(hop.connections(), 1, "one attempt, no retry");
	assert.deepEqual(inbox.drainLocal(), []);
});

test("a loopback peer without a pinned fingerprint is reached over plain HTTP", async () => {
	const { bridge, inbox, token } = await fixture({ tls: false });
	const peer: IntercomPeer = { name: PEER_NAME, host: "127.0.0.1", port: bridge.port, token: token(["intercom"]) };

	expectStatus(await sendRemoteIntercomMessage({ peer, to: ACTIVATION, text: "plain local" }), "admitted");
	assert.deepEqual(inbox.drainLocal(), ["plain local"]);
});

test("a peer off this machine without a pinned fingerprint is refused before any request", async () => {
	const result = await sendRemoteIntercomMessage({
		peer: { name: PEER_NAME, host: "192.0.2.11", port: 47_821, token: "gss_unused" },
		to: ACTIVATION,
		text: "never sent",
	});
	const refused = expectStatus(result, "unreachable");
	assert.match(refused.message, /workbox/);
	assert.match(refused.message, /loopback/);
});

test("a hostname that only starts with 127. is not loopback, so it is refused without a fingerprint", async () => {
	const result = await sendRemoteIntercomMessage({ peer: { name: PEER_NAME, host: "127.evil.example", port: 47_821, token: "gss_unused" }, to: ACTIVATION, text: "never sent" });
	assert.deepEqual(result, { status: "unreachable", message: "workbox has no pinned certificate fingerprint and is not a loopback peer, so the intercom will not send over plain HTTP" });
});

test("an abort cancels the send in flight, and an aborted signal opens no connection", { timeout: 3000 }, async () => {
	const silent = await silentServer(true, { certPem: CERT.certPem, keyPem: CERT.keyPem });
	cleanups.push(() => silent.close());
	const peer: IntercomPeer = { name: PEER_NAME, host: "127.0.0.1", port: silent.port, tlsFingerprint: FINGERPRINT, token: "gss_unused" };
	const controller = new AbortController();
	setTimeout(() => controller.abort(), 100);
	const started = Date.now();
	const cancelled = expectStatus(await sendRemoteIntercomMessage({ peer, to: ACTIVATION, text: "hello", signal: controller.signal }), "unreachable");
	assert.ok(Date.now() - started < 1500, "the abort, not the 5 s timeout, ends the send");
	assert.equal(cancelled.message, "workbox request was cancelled");

	const hop = await countingHop(silent.port);
	cleanups.push(() => hop.close());
	const before = expectStatus(await sendRemoteIntercomMessage({ peer: { ...peer, port: hop.port }, to: ACTIVATION, text: "hello", signal: AbortSignal.abort() }), "unreachable");
	assert.equal(before.message, "workbox request was cancelled");
	await new Promise((resolve) => setTimeout(resolve, 100));
	assert.equal(hop.connections(), 0);
});

test("the bridge's answers map to their own statuses instead of a reply", async () => {
	const { bridge, inbox, token } = await fixture();
	const peer = linkedPeer(bridge, token(["intercom"]));

	assert.equal(expectStatus(await sendRemoteIntercomMessage({ peer, to: "act-missing", text: "hello" }), "inactive").status, "inactive");
	assert.equal(expectStatus(await sendRemoteIntercomMessage({ peer, to: ACTIVATION, text: "   " }), "invalid-message").status, "invalid-message");
	assert.deepEqual(inbox.drainLocal(), []);

	const queued = Array.from({ length: 32 }, (_, index) => `queued ${index}`);
	for (const text of queued) expectStatus(await sendRemoteIntercomMessage({ peer, to: ACTIVATION, text }), "admitted");
	assert.equal(expectStatus(await sendRemoteIntercomMessage({ peer, to: ACTIVATION, text: "overflow" }), "full").status, "full");
	assert.deepEqual(inbox.drainLocal(), queued, "a refused send leaves the queue untouched");
});

test("an oversized message is refused locally, so the peer never receives it", async () => {
	const { bridge, inbox, token } = await fixture();
	const peer = linkedPeer(bridge, token(["intercom"]));

	const result = await sendRemoteIntercomMessage({ peer, to: ACTIVATION, text: "x".repeat(16 * 1024) });
	assert.equal(expectStatus(result, "too-large").status, "too-large");
	assert.deepEqual(inbox.drainLocal(), []);
});

test("a destination outside 1-128 characters is refused locally before any connection, and 128 still reaches the bridge", async () => {
	const { bridge, inbox, token } = await fixture();
	const hop = await countingHop(bridge.port);
	cleanups.push(() => hop.close());
	const peer = linkedPeer(bridge, token(["intercom"]), { port: hop.port });

	// The bridge answers an invalid destination with 400, which maps to `invalid-message`: the local refusal is the same status.
	for (const to of ["", "a".repeat(129)]) {
		assert.deepEqual(await sendRemoteIntercomMessage({ peer, to, text: "hello" }), { status: "invalid-message" }, `to of ${to.length} characters`);
	}
	assert.equal(hop.connections(), 0, "no connection is attempted for an invalid destination");
	assert.deepEqual(inbox.drainLocal(), []);

	// 128 characters passes the local check and reaches the bridge, which reports the unknown activation.
	assert.deepEqual(await sendRemoteIntercomMessage({ peer, to: "a".repeat(128), text: "hello" }), { status: "inactive" });
	assert.equal(hop.connections(), 1);
});

/** A TCP server that accepts connections and then stays silent: the worst a peer can do without closing. */
async function silentServer(tls: false): Promise<{ port: number; close: () => void }>;
async function silentServer(tls: true, cert: { certPem: string; keyPem: string }): Promise<{ port: number; close: () => void }>;
async function silentServer(tls: boolean, cert?: { certPem: string; keyPem: string }): Promise<{ port: number; close: () => void }> {
	const sockets = new Set<Socket>();
	const track = (socket: Socket) => {
		sockets.add(socket);
		socket.once("close", () => sockets.delete(socket));
	};
	const server = tls
		? createTlsServer({ key: cert!.keyPem, cert: cert!.certPem }, track)
		: createNetServer(track);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	return {
		port: (server.address() as AddressInfo).port,
		close: () => {
			for (const socket of sockets) socket.destroy();
			server.close();
		},
	};
}

test("a peer that accepts the connection but never completes the handshake is cut off by the timeout", { timeout: 3000 }, async () => {
	const { token } = await fixture();
	const silent = await silentServer(false);
	cleanups.push(() => silent.close());
	const peer: IntercomPeer = { name: PEER_NAME, host: "127.0.0.1", port: silent.port, tlsFingerprint: FINGERPRINT, token: token(["intercom"]) };

	const result = await sendRemoteIntercomMessage({ peer, to: ACTIVATION, text: "hello", timeoutMs: 200 });
	const refused = expectStatus(result, "unreachable");
	assert.match(refused.message, /workbox/);
	assert.match(refused.message, /in time/, "the failure names the timeout, not a generic refusal");
});

test("a peer that completes the handshake but never answers the send is cut off by the timeout", { timeout: 3000 }, async () => {
	const { token } = await fixture();
	const silent = await silentServer(true, { certPem: CERT.certPem, keyPem: CERT.keyPem });
	cleanups.push(() => silent.close());
	const peer: IntercomPeer = { name: PEER_NAME, host: "127.0.0.1", port: silent.port, tlsFingerprint: FINGERPRINT, token: token(["intercom"]) };

	const result = await sendRemoteIntercomMessage({ peer, to: ACTIVATION, text: "hello", timeoutMs: 200 });
	const refused = expectStatus(result, "unreachable");
	assert.match(refused.message, /workbox/);
	assert.match(refused.message, /in time/);
});

test("a timeout after the request was written says the message may have been queued; one before it does not", { timeout: 3000 }, async () => {
	const handshake = await silentServer(false);
	const answer = await silentServer(true, { certPem: CERT.certPem, keyPem: CERT.keyPem });
	cleanups.push(() => handshake.close(), () => answer.close());
	const peer = (port: number): IntercomPeer => ({ name: PEER_NAME, host: "127.0.0.1", port, tlsFingerprint: FINGERPRINT, token: "gss_unused" });

	const beforeWrite = expectStatus(await sendRemoteIntercomMessage({ peer: peer(handshake.port), to: ACTIVATION, text: "hello", timeoutMs: 200 }), "unreachable");
	assert.equal("possiblyQueued" in beforeWrite, false);
	const afterWrite = expectStatus(await sendRemoteIntercomMessage({ peer: peer(answer.port), to: ACTIVATION, text: "hello", timeoutMs: 200 }), "unreachable");
	assert.equal(afterWrite.possiblyQueued, true);
});

test("a peer that keeps trickling an answer is cut off by the total deadline", { timeout: 3000 }, async () => {
	const sockets = new Set<Socket>();
	const server = createTlsServer({ key: CERT.keyPem, cert: CERT.certPem }, (socket) => {
		sockets.add(socket);
		socket.once("data", () => {
			socket.write("HTTP/1.1 202 Accepted\r\ncontent-length: 1000\r\n\r\n");
			const drip = setInterval(() => socket.write("x"), 50);
			socket.once("close", () => clearInterval(drip));
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	cleanups.push(() => { for (const socket of sockets) socket.destroy(); server.close(); });
	const peer: IntercomPeer = { name: PEER_NAME, host: "127.0.0.1", port: (server.address() as AddressInfo).port, tlsFingerprint: FINGERPRINT, token: "gss_unused" };

	const started = Date.now();
	const result = expectStatus(await sendRemoteIntercomMessage({ peer, to: ACTIVATION, text: "hello", timeoutMs: 200, deadlineMs: 400 }), "unreachable");
	assert.ok(Date.now() - started < 1500, "the inactivity timeout alone never fires while bytes keep arriving");
	assert.match(result.message, /in time/);
	assert.equal(result.possiblyQueued, true);
});

test("a peer that returns no message id, or one that is not an id, still admits: the id is null", async (t) => {
	for (const [body, messageId] of [['{"status":"admitted"}', null], ["", null], ["[]", null], ["null", null], ['{"messageId":7}', null], ['{"messageId":"has spaces\\n"}', null], [`{"messageId":"${"x".repeat(65)}"}`, null], ['{"messageId":"id-1"}', "id-1"]] as const) {
		const server = createHttpServer((_req, res) => { res.statusCode = 202; res.end(body); });
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
		t.after(() => server.close());
		const peer = { name: PEER_NAME, host: "127.0.0.1", port: (server.address() as AddressInfo).port, token: "gss_fixture" };
		assert.deepEqual(await sendRemoteIntercomMessage({ peer, to: ACTIVATION, text: "x" }), { status: "admitted", messageId }, body);
	}
});
