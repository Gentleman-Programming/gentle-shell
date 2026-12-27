// Vendored from #3529 (ismaelosuna7824:feat/serve-phase1, tests/serve-tls.test.ts at 2adf97a36):
// only the tests that need serve-tls and serve-auth alone. The ones that start a full
// serve server (serve-server, serve-discovery) stay in #3529; the harness wrapper is node:test.
import assert from "node:assert/strict";
import { randomBytes, X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { connect as netConnect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer as createTlsServer } from "node:tls";
import { ServeAuth } from "../lib/serve-auth.ts";
import { after, test } from "node:test";
import { certificateFingerprint, connectPinned, createSelfSignedCertificate, createServeListener, ipBytes, isLocalPeer, loadOrCreateServeTls, PAIR_PROOF, pairProof, pairProofKey,
	peekFingerprint, serveTlsFiles, verifyPairProof } from "../lib/serve-tls.ts";

const ADMIN = "gsa_tls-test-admin";
const roots: string[] = [];
after(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));
function scratch(): string {
	const r = realpathSync(mkdtempSync(join(tmpdir(), "gentle-serve-tls-")));
	roots.push(r);
	return r;
}

function tlsIdentity(root: string) {
	return loadOrCreateServeTls(join(root, "serve"), { commonName: "gentle-shell serve test", dnsNames: ["localhost"], ips: ["127.0.0.1", "::1"] });
}

test("the certificate: self-signed P-256, ten years, CA false, serverAuth, every name and address", () => {
	const made = createSelfSignedCertificate({ commonName: "gentle-shell serve box", dnsNames: ["localhost", "Box.local", "box"], ips: ["127.0.0.1", "::1", "192.168.1.20", "[fe80::1%en0]", "::ffff:10.0.0.5", "not-an-ip"] });
	const cert = new X509Certificate(made.der);
	assert.equal(cert.subject, "CN=gentle-shell serve box");
	assert.equal(cert.issuer, cert.subject, "self-issued");
	assert.ok(cert.verify(cert.publicKey), "self-signed with its own key");
	assert.equal(cert.publicKey.asymmetricKeyType, "ec");
	assert.equal(cert.publicKey.asymmetricKeyDetails?.namedCurve, "prime256v1");
	assert.equal(cert.ca, false);
	assert.deepEqual(cert.keyUsage, ["1.3.6.1.5.5.7.3.1"]);
	assert.equal(cert.subjectAltName, "DNS:localhost, DNS:box.local, DNS:box, IP Address:127.0.0.1, IP Address:0:0:0:0:0:0:0:1, IP Address:192.168.1.20, IP Address:FE80:0:0:0:0:0:0:1, IP Address:0:0:0:0:0:FFFF:A00:5");
	assert.equal(cert.checkHost("box.local"), "box.local");
	assert.equal(cert.checkIP("192.168.1.20"), "192.168.1.20");
	const years = (Date.parse(cert.validTo) - Date.parse(cert.validFrom)) / (365.25 * 24 * 3600_000);
	assert.ok(years > 9.99 && years < 10.01, String(years));
	assert.ok(Date.parse(cert.validFrom) < Date.now(), "valid from before now (clock skew)");
	assert.ok(!cert.serialNumber.startsWith("0") || cert.serialNumber.length > 1);
	assert.match(made.keyPem, /^-----BEGIN PRIVATE KEY-----\n/);
	assert.equal(new X509Certificate(made.certPem).fingerprint256, cert.fingerprint256, "the PEM is the same certificate");
	// The fingerprint is base64url SHA-256 of the DER: the colon-hex form Node prints, re-encoded.
	assert.equal(certificateFingerprint(made.der), Buffer.from(cert.fingerprint256.replace(/:/g, ""), "hex").toString("base64url"));
	// Validity past 2049 switches to GeneralizedTime.
	const late = new X509Certificate(createSelfSignedCertificate({ commonName: "late", dnsNames: [], ips: [], now: new Date("2045-06-01T00:00:00Z") }).der);
	assert.equal(new Date(late.validTo).getUTCFullYear(), 2055);
});

test("IP literals to SAN bytes", () => {
	assert.deepEqual(ipBytes("10.1.2.3"), Buffer.from([10, 1, 2, 3]));
	assert.equal(ipBytes("::1")?.toString("hex"), "00000000000000000000000000000001");
	assert.equal(ipBytes("2001:db8::8a2e:370:7334")?.toString("hex"), "20010db80000000000008a2e03707334");
	assert.equal(ipBytes("[fe80::1%en0]")?.toString("hex"), "fe800000000000000000000000000001");
	assert.equal(ipBytes("::ffff:192.168.1.1")?.toString("hex"), "00000000000000000000ffffc0a80101");
	assert.equal(ipBytes("box.local"), undefined);
});

test("made once in <home>/serve/tls, owner-only, and kept across runs; an unusable one is replaced", () => {
	const root = scratch();
	const first = tlsIdentity(root);
	assert.equal(first.created, true);
	const files = serveTlsFiles(join(root, "serve"));
	if (process.platform !== "win32") {
		assert.equal(statSync(files.dir).mode & 0o777, 0o700);
		assert.equal(statSync(files.key).mode & 0o777, 0o600);
		assert.equal(statSync(files.cert).mode & 0o777, 0o600);
	}
	const second = tlsIdentity(root);
	assert.equal(second.created, false);
	assert.equal(second.fingerprint, first.fingerprint, "the same certificate: paired devices keep their pin");
	// A key that does not match the certificate is not used.
	writeFileSync(files.key, createSelfSignedCertificate({ commonName: "other", dnsNames: [], ips: [] }).keyPem);
	const third = tlsIdentity(root);
	assert.equal(third.created, true);
	assert.notEqual(third.fingerprint, first.fingerprint);
	assert.equal(readFileSync(files.key, "utf8"), third.keyPem);
	// One near its end is replaced at start.
	assert.equal(loadOrCreateServeTls(join(root, "serve"), { commonName: "x", dnsNames: [], ips: [] }, () => Date.now() + 10 * 365.25 * 24 * 3600_000).created, true);
});

test("which peers may use plain HTTP: this machine only", () => {
	assert.equal(isLocalPeer({ remoteAddress: "127.0.0.1", localAddress: "127.0.0.1" }), true);
	assert.equal(isLocalPeer({ remoteAddress: "::ffff:127.0.0.1", localAddress: "::ffff:127.0.0.1" }), true);
	assert.equal(isLocalPeer({ remoteAddress: "::1", localAddress: "::1" }), true);
	assert.equal(isLocalPeer({ remoteAddress: "192.168.1.20", localAddress: "192.168.1.20" }), true, "this machine through its own LAN address");
	assert.equal(isLocalPeer({ remoteAddress: "::ffff:192.168.1.30", localAddress: "::ffff:192.168.1.20" }), false);
	assert.equal(isLocalPeer({ remoteAddress: undefined, localAddress: "192.168.1.20" }), false);
});

test("the pairing proof: scrypt key, HMAC over fingerprint and nonce, exact numbers", async () => {
	const fp = randomBytes(32);
	const nonce = randomBytes(16);
	// Normalization: case, separators and O/I/L are the same code.
	const key = await pairProofKey("abcd-efgh", fp);
	assert.deepEqual(key, await pairProofKey("ABCDEFGH", fp));
	assert.deepEqual(await pairProofKey("0111-2222", fp), await pairProofKey("oIl1-2222", fp));
	const proof = pairProof(key, fp, nonce).toString("base64url");
	assert.equal(await verifyPairProof({ code: "ABCD-EFGH", fingerprint: fp.toString("base64url"), nonce, proofs: ["junk", proof] }), true);
	assert.equal(await verifyPairProof({ code: "ABCD-EFGX", fingerprint: fp.toString("base64url"), nonce, proofs: [proof] }), false, "another code");
	assert.equal(await verifyPairProof({ code: "ABCD-EFGH", fingerprint: randomBytes(32).toString("base64url"), nonce, proofs: [proof] }), false, "another certificate");
	assert.equal(await verifyPairProof({ code: "ABCD-EFGH", fingerprint: fp.toString("base64url"), nonce: randomBytes(16), proofs: [proof] }), false, "another nonce");
	// A known-answer vector a client in another language can check itself against.
	const vectorFp = Buffer.alloc(32, 0x11);
	const vectorKey = await pairProofKey("7PH3-DM9V", vectorFp);
	assert.equal(vectorKey.length, PAIR_PROOF.keyBytes);
	assert.deepEqual(PAIR_PROOF, { salt: "gentle-shell/pair-proof/v1", N: 32768, r: 8, p: 1, keyBytes: 32, nonceMinBytes: 16, nonceMaxBytes: 64, perWindow: 20, windowMs: 60_000 });
	const vector = pairProof(vectorKey, vectorFp, Buffer.alloc(16, 0x22)).toString("base64url");
	assert.equal(vector, VECTOR_PROOF, `key ${vectorKey.toString("hex")}`);
});

/** key = scrypt("7PH3DM9V", "gentle-shell/pair-proof/v1" || 32×0x11) = 59ff303c…1c5255; proof = HMAC(key, 32×0x11 || 16×0x22); also in docs/serve.md. */
const VECTOR_PROOF = "fVUUvh7KIXU0NWi6IYymHsCbVNxnxvrPSpB9O0h_XKs";

test("a network peer that speaks plain HTTP is told to use HTTPS", async (t) => {
	const root = scratch();
	const tls = tlsIdentity(root);
	const listener = createServeListener({ tls, setup: (http) => http.on("request", (_req, res) => res.end("ok")) });
	await new Promise<void>((resolve) => listener.server.listen(0, "127.0.0.1", resolve));
	t.after(() => { listener.server.close(); listener.closeAllConnections(); });
	// Forge the peer address a remote client would have.
	const socketFromElsewhere = netConnect({ host: "127.0.0.1", port: (listener.server.address() as { port: number }).port });
	listener.server.prependOnceListener("connection", (socket: Socket) => {
		Object.defineProperty(socket, "remoteAddress", { value: "192.168.1.30" });
	});
	const answer = await new Promise<string>((resolve) => {
		let text = "";
		socketFromElsewhere.on("data", (c) => { text += c.toString(); });
		socketFromElsewhere.on("close", () => resolve(text));
		socketFromElsewhere.write("GET / HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
	});
	assert.match(answer, /^HTTP\/1\.1 400 Bad Request\r\n/);
	assert.match(answer, /"code":"tls_required"/);
});
