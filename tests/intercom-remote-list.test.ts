import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo, Socket } from "node:net";
import { createServer as createTlsServer } from "node:tls";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { startIntercomBridge, type IntercomActivation } from "../lib/intercom-bridge.ts";
import type { IntercomPeer } from "../lib/intercom-peers.ts";
import { formatRemoteRecipient, listRemoteIntercomActivations, parseRemoteRecipient } from "../lib/intercom-remote-list.ts";
import { ServeAuth, type ServeScope } from "../lib/serve-auth.ts";
import { certificateFingerprint, createSelfSignedCertificate } from "../lib/serve-tls.ts";

// The list client against a real bridge: real `ServeAuth`, a real self-signed certificate.

const CERT = createSelfSignedCertificate({ commonName: "intercom.test", dnsNames: ["intercom.test"], ips: ["127.0.0.1"] });
const FINGERPRINT = certificateFingerprint(CERT.der);

const cleanups: Array<() => unknown> = [];
after(async () => { for (const fn of cleanups.reverse()) await fn(); });

async function linkedPeer(activations: readonly IntercomActivation[], scopes: readonly ServeScope[] = ["intercom"]): Promise<IntercomPeer> {
	const root = mkdtempSync(join(tmpdir(), "gentle-intercom-remote-list-"));
	cleanups.push(() => rmSync(root, { recursive: true, force: true }));
	const auth = new ServeAuth({ devicesFile: join(root, "devices.json"), adminToken: "admin-token" });
	const bridge = await startIntercomBridge({
		host: "127.0.0.1", port: 0, auth, tls: { certPem: CERT.certPem, keyPem: CERT.keyPem },
		inbox: { admit: () => "inactive" }, list: async () => activations,
	});
	cleanups.push(() => bridge.close());
	const redeemed = auth.redeem(auth.mintPairingCode(scopes).code, "peer");
	assert.ok("token" in redeemed);
	return { name: "workbox", host: "127.0.0.1", port: bridge.port, tlsFingerprint: FINGERPRINT, token: redeemed.token };
}

test("a linked peer lists the activations that opted in, by activation id and alias", async () => {
	const peer = await linkedPeer([{ sessionId: "act-1", alias: "Backend" }, { sessionId: "act-2", alias: "Docs" }]);
	assert.deepEqual(await listRemoteIntercomActivations(peer), {
		status: "ok",
		activations: [{ activationId: "act-1", alias: "Backend" }, { activationId: "act-2", alias: "Docs" }],
	});
});

test("a peer whose certificate is not the pinned one is unreachable and lists nothing", async () => {
	const peer = { ...(await linkedPeer([{ sessionId: "act-1", alias: "Backend" }])), tlsFingerprint: "A".repeat(43) };
	const result = await listRemoteIntercomActivations(peer);
	assert.equal(result.status, "unreachable");
	assert.ok(!("activations" in result));
	assert.match((result as { message: string }).message, /^workbox .*fingerprint/);
	assert.doesNotMatch(JSON.stringify(result), new RegExp(peer.token));
});

test("a credential without the intercom scope is unauthorized and names the peer", async () => {
	const peer = await linkedPeer([{ sessionId: "act-1", alias: "Backend" }], ["sessions:read"]);
	const result = await listRemoteIntercomActivations(peer);
	assert.deepEqual(result, { status: "unauthorized", message: "workbox refused the intercom credential" });
});

test("a peer that completes the handshake but never answers is cut off by the timeout", { timeout: 3000 }, async () => {
	const sockets = new Set<Socket>();
	const server = createTlsServer({ key: CERT.keyPem, cert: CERT.certPem }, (socket) => { sockets.add(socket); });
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	cleanups.push(() => { for (const socket of sockets) socket.destroy(); server.close(); });
	const peer: IntercomPeer = { name: "workbox", host: "127.0.0.1", port: (server.address() as AddressInfo).port, tlsFingerprint: FINGERPRINT, token: "gss_unused" };

	const result = await listRemoteIntercomActivations(peer, { timeoutMs: 200 });
	assert.deepEqual(result, { status: "unreachable", message: "workbox accepted the connection but did not answer in time" });
});

test("a list whose entries break the bridge's limits is rejected as a whole", async () => {
	const malformed: IntercomActivation[][] = [
		[{ sessionId: "act-1", alias: "Backend" }, { sessionId: "act\u00002", alias: "Docs" }],
		[{ sessionId: "act-1", alias: "x".repeat(65) }],
		[{ sessionId: "a".repeat(129), alias: "Backend" }],
		Array.from({ length: 257 }, (_, index) => ({ sessionId: `act-${index}`, alias: `Session ${index}` })),
	];
	for (const activations of malformed) {
		const result = await listRemoteIntercomActivations(await linkedPeer(activations));
		assert.deepEqual(result, { status: "unreachable", message: "workbox answered with an intercom list this client does not accept" });
	}
});

test("a remote recipient is `<peer>/<activationId>`, and an id without a slash is local", () => {
	assert.equal(formatRemoteRecipient("workbox", "act-1"), "workbox/act-1");
	assert.deepEqual(parseRemoteRecipient("workbox/act-1"), { peer: "workbox", activationId: "act-1" });
	assert.equal(parseRemoteRecipient("local-session"), undefined);
});
