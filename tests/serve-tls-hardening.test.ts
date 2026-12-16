// Fixes on top of the code vendored from #3529, from the #3763 review: a pinned
// socket keeps an error listener after the handshake, and a listener caps the
// connections still waiting for their first byte. From the #3766 review: a
// server certificate without raw DER is refused, not a throw in the handler.
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { connect as netConnect, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createServer as createTlsServer, TLSSocket } from "node:tls";
import { connectPinned, createServeListener, loadOrCreateServeTls, peekFingerprint, SNIFF_LIMIT } from "../lib/serve-tls.ts";

const roots: string[] = [];
after(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));
function identity() {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "gentle-serve-tls-hardening-")));
	roots.push(root);
	return loadOrCreateServeTls(join(root, "serve"), { commonName: "gentle-shell serve test", dnsNames: ["localhost"], ips: ["127.0.0.1"] });
}

test("a pinned or peeked socket survives an error after the handshake instead of crashing the process", async (t) => {
	const tls = identity();
	const server = createTlsServer({ key: tls.keyPem, cert: tls.certPem }, () => {});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	t.after(() => server.close());
	const { port } = server.address() as AddressInfo;
	const pinned = await connectPinned({ host: "127.0.0.1", port }, tls.fingerprint);
	t.after(() => pinned.destroy());
	assert.doesNotThrow(() => pinned.emit("error", new Error("late reset")));
	const { socket: peeked } = await peekFingerprint({ host: "127.0.0.1", port });
	t.after(() => peeked.destroy());
	assert.doesNotThrow(() => peeked.emit("error", new Error("late reset")));
	assert.equal(pinned.destroyed, true);
	assert.equal(peeked.destroyed, true);
});

test("a server certificate without raw DER is refused with no_certificate and the socket closed, never a throw in the handshake handler", async (t) => {
	const tls = identity();
	const closed: Promise<void>[] = [];
	const server = createTlsServer({ key: tls.keyPem, cert: tls.certPem }, () => {});
	server.on("connection", (s: Socket) => closed.push(new Promise((r) => s.once("close", () => r()))));
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	t.after(() => server.close());
	const { port } = server.address() as AddressInfo;
	// Node returns `{}` from getPeerCertificate when the peer sent no certificate.
	t.mock.method(TLSSocket.prototype, "getPeerCertificate", () => ({}));
	await assert.rejects(connectPinned({ host: "127.0.0.1", port }, tls.fingerprint), { code: "no_certificate", message: "the server presented no certificate" });
	await assert.rejects(peekFingerprint({ host: "127.0.0.1", port }), { code: "no_certificate", message: "the server presented no certificate" });
	assert.equal(closed.length, 2, "both handshakes reached the server");
	await Promise.all(closed);
});

test("connections still waiting for their first byte are capped; the next one is closed at once", async (t) => {
	let accepted = 0;
	const listener = createServeListener({ tls: identity(), setup: () => {}, onConnection: () => { accepted++; } });
	await new Promise<void>((r) => listener.server.listen(0, "127.0.0.1", r));
	const { port } = listener.server.address() as AddressInfo;
	const idle: Socket[] = [];
	t.after(() => { idle.forEach((s) => s.destroy()); listener.server.close(); listener.closeAllConnections(); });
	for (let i = 0; i < SNIFF_LIMIT; i++) idle.push(netConnect(port, "127.0.0.1"));
	while (accepted < SNIFF_LIMIT) await new Promise((r) => setTimeout(r, 10));
	const extra = netConnect(port, "127.0.0.1");
	idle.push(extra);
	const closed = await Promise.race([new Promise((r) => extra.once("close", () => r(true))), new Promise((r) => setTimeout(() => r(false), 2_000))]);
	assert.equal(closed, true, "the connection over the cap is closed");
	assert.equal(idle.slice(0, SNIFF_LIMIT).every((s) => !s.destroyed), true, "the waiting ones are kept");
	idle[0].destroy();
	await new Promise((r) => setTimeout(r, 50));
	const after = netConnect(port, "127.0.0.1");
	idle.push(after);
	const kept = await Promise.race([new Promise((r) => after.once("close", () => r(false))), new Promise((r) => setTimeout(() => r(true), 300))]);
	assert.equal(kept, true, "a freed slot takes a new connection");
});
