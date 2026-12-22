import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { INTERCOM_LARGE_MESSAGES, INTERCOM_ROUTES, startIntercomBridge, type IntercomAdmission, type IntercomBridge, type IntercomSender } from "../lib/intercom-bridge.ts";
import type { IntercomPeer } from "../lib/intercom-peers.ts";
import { sendRemoteIntercomMessage } from "../lib/intercom-remote-send.ts";
import { ServeAuth } from "../lib/serve-auth.ts";

// F1 T1 (S2, S7, S8): a message over the 4096-byte send route travels as a manifest
// then numbered parts; the receiving bridge assembles, checks the sha256 and hands the
// text to the same admit path. Real bridge and ServeAuth over loopback plain HTTP.

const PART = INTERCOM_LARGE_MESSAGES.partBytes;
const TO = "act-1";

const cleanups: Array<() => unknown> = [];
after(async () => { for (const fn of cleanups.reverse()) await fn(); });

interface Answer { status: number; body: any }

function call(port: number, path: string, token: string, body: unknown): Promise<Answer> {
	const text = JSON.stringify(body);
	return new Promise((resolve, reject) => {
		const req = request({ host: "127.0.0.1", port, method: "POST", path, headers: { authorization: `Bearer ${token}`, "content-length": Buffer.byteLength(text) } }, (res) => {
			let out = "";
			res.setEncoding("utf8");
			res.on("data", (chunk) => (out += chunk));
			res.on("end", () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(out) }));
		});
		req.on("error", reject);
		req.end(text);
	});
}

async function fixture(largeMessages?: { maxBytes?: number; ttlMs?: number }, admitted: IntercomAdmission = "admitted") {
	const root = mkdtempSync(join(tmpdir(), "gentle-intercom-large-"));
	cleanups.push(() => rmSync(root, { recursive: true, force: true }));
	const auth = new ServeAuth({ devicesFile: join(root, "devices.json"), adminToken: "admin-token" });
	const received: { activationId: string; message: unknown; from: IntercomSender }[] = [];
	const bridge = await startIntercomBridge({
		auth,
		inbox: { admit: (activationId, message, from) => { received.push({ activationId, message, from }); return admitted; } },
		list: async () => [{ sessionId: TO, alias: "Backend" }],
		...(largeMessages ? { largeMessages } : {}),
	});
	cleanups.push(() => bridge.close());
	const pair = (name: string) => {
		const redeemed = auth.redeem(auth.mintPairingCode(["intercom"]).code, name);
		assert.ok("token" in redeemed);
		return { token: redeemed.token, from: { deviceId: redeemed.device.id, name } };
	};
	return { bridge, received, pair };
}

function manifestOf(text: string | Buffer, messageId = "msg-0000000001") {
	const bytes = Buffer.isBuffer(text) ? text : Buffer.from(text, "utf8");
	return { to: TO, messageId, totalParts: Math.ceil(bytes.length / PART), totalBytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
}

function partOf(text: string | Buffer, index: number, messageId = "msg-0000000001") {
	const bytes = Buffer.isBuffer(text) ? text : Buffer.from(text, "utf8");
	return { messageId, index, data: bytes.subarray(index * PART, (index + 1) * PART).toString("base64") };
}

const announce = (bridge: IntercomBridge, token: string, manifest: unknown) => call(bridge.port, INTERCOM_ROUTES.manifest, token, manifest);
const sendPart = (bridge: IntercomBridge, token: string, part: unknown) => call(bridge.port, INTERCOM_ROUTES.part, token, part);

/** Two full parts and a short third, with a two-byte character split across each part boundary. */
const LARGE = `${"a".repeat(PART - 1)}é${"b".repeat(PART - 1)}é tail`;

test("a manifest and its numbered parts, in any order, complete into one admission with the sender's identity", async () => {
	const { bridge, received, pair } = await fixture();
	const peer = pair("peer");
	assert.deepEqual(await announce(bridge, peer.token, manifestOf(LARGE)), { status: 202, body: { status: "announced" } });
	assert.deepEqual(await sendPart(bridge, peer.token, partOf(LARGE, 2)), { status: 202, body: { status: "stored" } });
	assert.deepEqual(await sendPart(bridge, peer.token, partOf(LARGE, 0)), { status: 202, body: { status: "stored" } });
	assert.deepEqual(received, [], "nothing is admitted before every part arrived");
	assert.deepEqual(await sendPart(bridge, peer.token, partOf(LARGE, 1)), { status: 202, body: { status: "admitted" } });
	assert.deepEqual(received, [{ activationId: TO, message: LARGE, from: peer.from }]);
	// Completed: nothing is left behind, so a late part names no message.
	assert.equal((await sendPart(bridge, peer.token, partOf(LARGE, 0))).status, 410);
});

test("the sender splits a message over 4096 bytes into a manifest and parts, and the receiver admits it", async () => {
	const { bridge, received, pair } = await fixture();
	const peer = pair("peer");
	const linked: IntercomPeer = { name: "workbox", host: "127.0.0.1", port: bridge.port, token: peer.token };
	assert.deepEqual(await sendRemoteIntercomMessage({ peer: linked, to: TO, text: LARGE }), { status: "admitted" });
	const justOver = "x".repeat(4097);
	assert.deepEqual(await sendRemoteIntercomMessage({ peer: linked, to: TO, text: justOver }), { status: "admitted" });
	assert.deepEqual(received.map((r) => r.message), [LARGE, justOver]);
});

test("the receiver's admission answer is the final part's answer", async () => {
	const { bridge, received, pair } = await fixture(undefined, "inactive");
	const peer = pair("peer");
	const linked: IntercomPeer = { name: "workbox", host: "127.0.0.1", port: bridge.port, token: peer.token };
	assert.deepEqual(await sendRemoteIntercomMessage({ peer: linked, to: TO, text: LARGE }), { status: "inactive" });
	assert.equal(received.length, 1);
});

test("assembled bytes whose sha256 does not match the manifest are refused, never admitted, and dropped", async () => {
	const { bridge, received, pair } = await fixture();
	const peer = pair("peer");
	const wrong = { ...manifestOf(LARGE), sha256: createHash("sha256").update("something else").digest("hex") };
	assert.equal((await announce(bridge, peer.token, wrong)).status, 202);
	for (const index of [0, 1]) assert.equal((await sendPart(bridge, peer.token, partOf(LARGE, index))).status, 202);
	const last = await sendPart(bridge, peer.token, partOf(LARGE, 2));
	assert.equal(last.status, 422);
	assert.equal(last.body.error.code, "checksum_mismatch");
	assert.deepEqual(received, []);
	assert.equal((await sendPart(bridge, peer.token, partOf(LARGE, 0))).status, 410, "a refused message leaves nothing behind");
});

test("assembled bytes that are not UTF-8 text are refused as an invalid message and never admitted", async () => {
	const { bridge, received, pair } = await fixture();
	const peer = pair("peer");
	const bytes = Buffer.alloc(PART + 10, 0xff);
	assert.equal((await announce(bridge, peer.token, manifestOf(bytes))).status, 202);
	assert.equal((await sendPart(bridge, peer.token, partOf(bytes, 0))).status, 202);
	const last = await sendPart(bridge, peer.token, partOf(bytes, 1));
	assert.equal(last.status, 400);
	assert.equal(last.body.error.code, "invalid_message");
	assert.deepEqual(received, []);
});

test("a large message that starts with a byte order mark is admitted with it, the text its sha256 covers", async () => {
	const { bridge, received, pair } = await fixture();
	const peer = pair("peer");
	const marked = `\uFEFF${"a".repeat(PART)}`;
	assert.equal((await announce(bridge, peer.token, manifestOf(marked))).status, 202);
	assert.equal((await sendPart(bridge, peer.token, partOf(marked, 0))).status, 202);
	assert.deepEqual(await sendPart(bridge, peer.token, partOf(marked, 1)), { status: 202, body: { status: "admitted" } });
	assert.deepEqual(received, [{ activationId: TO, message: marked, from: peer.from }]);
});

test("a duplicate part is dropped, as are out-of-range, mismatched and other senders' parts; the message still completes once", async () => {
	const { bridge, received, pair } = await fixture();
	const peer = pair("peer");
	const other = pair("other");
	assert.equal((await announce(bridge, peer.token, manifestOf(LARGE))).status, 202);
	assert.equal((await sendPart(bridge, peer.token, partOf(LARGE, 0))).status, 202);
	assert.deepEqual(await sendPart(bridge, peer.token, partOf("z".repeat(PART), 0)), { status: 200, body: { status: "duplicate" } });
	for (const bad of [
		{ ...partOf(LARGE, 1), index: 3 },
		{ ...partOf(LARGE, 1), index: -1 },
		{ ...partOf(LARGE, 1), index: 1.5 },
		{ ...partOf(LARGE, 1), data: Buffer.from("short").toString("base64") },
		{ ...partOf(LARGE, 2), index: 1 },
		{ ...partOf(LARGE, 1), data: "not base64!" },
		{ ...partOf(LARGE, 1), messageId: "../x" },
	]) {
		const answer = await sendPart(bridge, peer.token, bad);
		assert.equal(answer.status, 400, JSON.stringify(bad).slice(0, 80));
		assert.equal(answer.body.error.code, "invalid_part");
	}
	assert.equal((await sendPart(bridge, other.token, partOf(LARGE, 1))).status, 410, "a message id is the announcing sender's own");
	assert.equal((await sendPart(bridge, peer.token, partOf(LARGE, 1))).status, 202);
	assert.deepEqual(await sendPart(bridge, peer.token, partOf(LARGE, 2)), { status: 202, body: { status: "admitted" } });
	assert.deepEqual(received, [{ activationId: TO, message: LARGE, from: peer.from }], "admitted once, with the first copy of part 0");
});

test("a message missing a part expires after its TTL, admits nothing and releases the sender's budget", async () => {
	const { bridge, received, pair } = await fixture({ ttlMs: 500 });
	const peer = pair("peer");
	const ids = Array.from({ length: INTERCOM_LARGE_MESSAGES.perSender + 1 }, (_, i) => `msg-expiring-${i}`);
	for (const id of ids.slice(0, -1)) {
		assert.equal((await announce(bridge, peer.token, manifestOf(LARGE, id))).status, 202);
		assert.equal((await sendPart(bridge, peer.token, partOf(LARGE, 0, id))).status, 202);
	}
	const busy = await announce(bridge, peer.token, manifestOf(LARGE, ids.at(-1)));
	assert.equal(busy.status, 429);
	assert.equal(busy.body.error.code, "busy");
	await new Promise((resolve) => setTimeout(resolve, 750));
	for (const id of ids.slice(0, -1)) {
		const late = await sendPart(bridge, peer.token, partOf(LARGE, 1, id));
		assert.equal(late.status, 410);
		assert.equal(late.body.error.code, "unknown_message");
	}
	assert.deepEqual(received, []);
	assert.equal((await announce(bridge, peer.token, manifestOf(LARGE, ids.at(-1)))).status, 202, "the expired messages released the budget");
});

test("incomplete messages are bounded per sender and in total", async () => {
	const { bridge, pair } = await fixture();
	const senders = Array.from({ length: Math.ceil(INTERCOM_LARGE_MESSAGES.total / INTERCOM_LARGE_MESSAGES.perSender) + 1 }, (_, i) => pair(`peer-${i}`));
	let announced = 0;
	for (const [s, sender] of senders.entries()) {
		for (let m = 0; m < INTERCOM_LARGE_MESSAGES.perSender; m += 1) {
			const answer = await announce(bridge, sender.token, manifestOf(LARGE, `msg-bound-${s}-${m}`));
			if (announced < INTERCOM_LARGE_MESSAGES.total) {
				assert.equal(answer.status, 202);
				announced += 1;
			} else {
				assert.equal(answer.status, 429);
				assert.equal(answer.body.error.code, "busy");
			}
		}
	}
	assert.equal(announced, INTERCOM_LARGE_MESSAGES.total);
});

test("a manifest over the per-message cap is refused before any part, by default at 1 MiB", async () => {
	assert.equal(INTERCOM_LARGE_MESSAGES.maxBytes, 1024 * 1024);
	const defaults = await fixture();
	const peer = defaults.pair("peer");
	const atCap = Buffer.alloc(1024 * 1024, 0x61);
	assert.equal((await announce(defaults.bridge, peer.token, manifestOf(atCap, "msg-at-the-cap"))).status, 202);
	const over = await announce(defaults.bridge, peer.token, manifestOf(Buffer.alloc(1024 * 1024 + 1, 0x61), "msg-over-the-cap"));
	assert.equal(over.status, 413);
	assert.equal(over.body.error.code, "too_large");
	assert.equal((await sendPart(defaults.bridge, peer.token, partOf(atCap, 0, "msg-over-the-cap"))).status, 410, "a refused manifest holds nothing");

	const configured = await fixture({ maxBytes: 2 * PART });
	const small = configured.pair("peer");
	const capped = await announce(configured.bridge, small.token, manifestOf(LARGE));
	assert.equal(capped.status, 413);
	assert.deepEqual(configured.received, []);
	const linked: IntercomPeer = { name: "workbox", host: "127.0.0.1", port: configured.bridge.port, token: small.token };
	assert.deepEqual(await sendRemoteIntercomMessage({ peer: linked, to: TO, text: LARGE }), { status: "too-large" });
});

test("a malformed manifest is refused and holds nothing", async () => {
	const { bridge, pair } = await fixture();
	const peer = pair("peer");
	const good = manifestOf(LARGE);
	for (const bad of [
		{ ...good, totalParts: 2 },
		{ ...good, totalParts: 4 },
		{ ...good, totalBytes: 0, totalParts: 0 },
		{ ...good, totalBytes: "100" },
		{ ...good, sha256: "ABC" },
		{ ...good, messageId: "short" },
		{ ...good, messageId: undefined },
	]) {
		const answer = await announce(bridge, peer.token, bad);
		assert.equal(answer.status, 400, JSON.stringify(bad));
		assert.equal(answer.body.error.code, "invalid_manifest");
	}
	assert.equal((await announce(bridge, peer.token, { ...good, to: "" })).body.error.code, "invalid_destination");
	assert.equal((await sendPart(bridge, peer.token, partOf(LARGE, 0))).status, 410);
});

test("a manifest announced again is idempotent when identical and a conflict otherwise", async () => {
	const { bridge, pair } = await fixture();
	const peer = pair("peer");
	assert.equal((await announce(bridge, peer.token, manifestOf(LARGE))).status, 202);
	assert.equal((await sendPart(bridge, peer.token, partOf(LARGE, 0))).status, 202);
	assert.equal((await announce(bridge, peer.token, manifestOf(LARGE))).status, 202);
	assert.equal((await sendPart(bridge, peer.token, partOf(LARGE, 0))).status, 200, "the parts already stored stay stored");
	const changed = await announce(bridge, peer.token, manifestOf(`${LARGE}!`));
	assert.equal(changed.status, 409);
	assert.equal(changed.body.error.code, "message_conflict");
});

test("the large-message routes need the intercom scope like the others", async () => {
	const { bridge } = await fixture();
	assert.equal((await announce(bridge, "not-a-token", manifestOf(LARGE))).status, 401);
	assert.equal((await sendPart(bridge, "not-a-token", partOf(LARGE, 0))).status, 401);
});

/** A bridge stand-in that records each request and answers as `respond` says. */
async function recordingPeer(respond: (path: string) => { status: number; body: unknown }) {
	const requests: { method: string; path: string; contentType: string | undefined; body: string }[] = [];
	const server = createServer((req: IncomingMessage, res) => {
		let body = "";
		req.setEncoding("utf8");
		req.on("data", (chunk) => (body += chunk));
		req.on("end", () => {
			requests.push({ method: req.method ?? "", path: req.url ?? "", contentType: req.headers["content-type"], body });
			const answer = respond(req.url ?? "");
			res.writeHead(answer.status, { "content-type": "application/json; charset=utf-8" });
			res.end(JSON.stringify(answer.body));
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
	const peer: IntercomPeer = { name: "oldbox", host: "127.0.0.1", port: (server.address() as AddressInfo).port, token: "tok" };
	return { peer, requests };
}

/** What a bridge before F1 answers: the send route admits, every other authenticated route is a 404 `not_found`. */
const OLD_BRIDGE = (path: string) => path === INTERCOM_ROUTES.send
	? { status: 202, body: { status: "admitted" } }
	: { status: 404, body: { error: { code: "not_found", message: "The intercom bridge serves only its list and send routes" } } };

test("a peer on the old version answers a large message as unsupported, after one manifest and no parts", async () => {
	const { peer, requests } = await recordingPeer(OLD_BRIDGE);
	const result = await sendRemoteIntercomMessage({ peer, to: TO, text: LARGE });
	assert.deepEqual(result, { status: "unsupported", message: "oldbox runs an older intercom that cannot receive messages over 4096 bytes" });
	assert.deepEqual(requests.map((r) => r.path), [INTERCOM_ROUTES.manifest]);
});

test("a message of up to 4096 bytes keeps the single send request, byte for byte", async () => {
	const { peer, requests } = await recordingPeer(OLD_BRIDGE);
	const text = `${"é".repeat(2000)}${"x".repeat(96)}`;
	assert.equal(Buffer.byteLength(text, "utf8"), 4096);
	assert.deepEqual(await sendRemoteIntercomMessage({ peer, to: TO, text }), { status: "admitted" });
	assert.deepEqual(requests, [{ method: "POST", path: INTERCOM_ROUTES.send, contentType: "application/json; charset=utf-8", body: JSON.stringify({ to: TO, text }) }]);
});

test("a message over the sender's 1 MiB cap is refused locally, so the peer never receives it", async () => {
	const { peer, requests } = await recordingPeer(OLD_BRIDGE);
	assert.deepEqual(await sendRemoteIntercomMessage({ peer, to: TO, text: "x".repeat(1024 * 1024 + 1) }), { status: "too-large" });
	assert.deepEqual(requests, []);
});

// F1 T4 (S1): the sending side over a slow link: a deadline that grows with the message, and a bounded retry of a request
// that failed in transit. A pinned TLS stand-in, so a connection dropped before its handshake never reached the peer.
async function flakyTlsPeer(options: { dropConnections?: number[]; dropRequests?: (route: string, index: number | undefined, seen: number) => boolean }) {
	const { createSelfSignedCertificate, certificateFingerprint } = await import("../lib/serve-tls.ts");
	const { createServer: createTlsServer } = await import("node:https");
	const cert = createSelfSignedCertificate({ commonName: "intercom.test", dnsNames: ["intercom.test"], ips: ["127.0.0.1"] });
	const requests: string[] = [];
	const stored = new Set<number>();
	let connections = 0;
	const server = createTlsServer({ key: cert.keyPem, cert: cert.certPem }, (req, res) => {
		let body = "";
		req.setEncoding("utf8").on("data", (chunk: string) => (body += chunk));
		req.on("end", () => {
			const parsed = JSON.parse(body);
			const route = req.url === INTERCOM_ROUTES.manifest ? "manifest" : "part";
			const index = route === "part" ? parsed.index as number : undefined;
			const label = route === "manifest" ? "manifest" : `part ${index}`;
			const seen = requests.filter((r) => r === label).length;
			requests.push(label);
			const last = route === "part" && index === Math.ceil(Buffer.byteLength(LARGE) / PART) - 1;
			// What a bridge does: it stores the part, then the answer is lost on the way back.
			const duplicate = route === "part" && stored.has(index!);
			if (route === "part") stored.add(index!);
			if (options.dropRequests?.(route, index, seen)) return void req.socket.destroy();
			res.writeHead(duplicate ? 200 : 202, { "content-type": "application/json; charset=utf-8" });
			res.end(JSON.stringify({ status: route === "manifest" ? "announced" : duplicate ? "duplicate" : last ? "admitted" : "stored" }));
		});
	});
	server.on("connection", (socket) => {
		connections += 1;
		if (options.dropConnections?.includes(connections)) socket.destroy();
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	cleanups.push(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
	const peer: IntercomPeer = { name: "flakybox", host: "127.0.0.1", port: (server.address() as AddressInfo).port, tlsFingerprint: certificateFingerprint(cert.der), token: "tok" };
	return { peer, requests };
}

test("a part whose answer was lost is sent again and its duplicate answer accepted; a part that never reached the peer, the last one too, is sent again", async () => {
	const lost = await flakyTlsPeer({ dropRequests: (route, index, seen) => route === "part" && index === 1 && seen === 0 });
	assert.deepEqual(await sendRemoteIntercomMessage({ peer: lost.peer, to: TO, text: LARGE }), { status: "admitted" });
	assert.deepEqual(lost.requests, ["manifest", "part 0", "part 1", "part 1", "part 2"]);
	// Connections: 1 manifest, 2 part 0, 3 part 1, 4 part 2 (dropped before its handshake), 5 part 2 again.
	const unreached = await flakyTlsPeer({ dropConnections: [4] });
	assert.deepEqual(await sendRemoteIntercomMessage({ peer: unreached.peer, to: TO, text: LARGE }), { status: "admitted" });
	assert.deepEqual(unreached.requests, ["manifest", "part 0", "part 1", "part 2"]);
	// A manifest whose answer was lost is announced again: a bridge keeps an identical announcement and its parts.
	const manifest = await flakyTlsPeer({ dropRequests: (route, _index, seen) => route === "manifest" && seen === 0 });
	assert.deepEqual(await sendRemoteIntercomMessage({ peer: manifest.peer, to: TO, text: LARGE }), { status: "admitted" });
	assert.deepEqual(manifest.requests, ["manifest", "manifest", "part 0", "part 1", "part 2"]);
});

test("a part is tried at most three times, and a last part that reached the peer is never sent again", async () => {
	const always = await flakyTlsPeer({ dropRequests: (route, index) => route === "part" && index === 1 });
	assert.deepEqual(await sendRemoteIntercomMessage({ peer: always.peer, to: TO, text: LARGE }), { status: "unreachable", message: "flakybox could not be reached" });
	assert.deepEqual(always.requests, ["manifest", "part 0", "part 1", "part 1", "part 1"]);
	// The last part reached the peer: it may have completed the message, so it is not sent again.
	const last = await flakyTlsPeer({ dropRequests: (route, index) => route === "part" && index === 2 });
	assert.deepEqual(await sendRemoteIntercomMessage({ peer: last.peer, to: TO, text: LARGE }), { status: "unreachable", message: "flakybox could not be reached", possiblyQueued: true });
	assert.deepEqual(last.requests, ["manifest", "part 0", "part 1", "part 2"]);
});

test("the whole-send deadline of a large message is 10 s plus 5 s per started 256 KiB, at most 2 minutes; the single send keeps 10 s", async () => {
	const remoteSend: Record<string, unknown> = await import("../lib/intercom-remote-send.ts");
	const deadline = remoteSend.intercomSendDeadlineMs as ((bytes: number) => number) | undefined;
	assert.equal(typeof deadline, "function", "intercomSendDeadlineMs is exported");
	const KIB = 1024;
	assert.deepEqual([4097, 256 * KIB, 256 * KIB + 1, 1024 * KIB, 64 * 1024 * KIB].map((bytes) => deadline!(bytes)), [15_000, 15_000, 20_000, 30_000, 120_000]);
	assert.equal(remoteSend.INTERCOM_SEND_DEADLINE_MS, 10_000);
});

test("a large send reports its progress after each part", async () => {
	const { bridge, pair } = await fixture();
	const linked: IntercomPeer = { name: "workbox", host: "127.0.0.1", port: bridge.port, token: pair("peer").token };
	const progress: [number, number][] = [];
	const input = { peer: linked, to: TO, text: LARGE, onProgress: (sent: number, total: number) => progress.push([sent, total]) };
	assert.deepEqual(await sendRemoteIntercomMessage(input as Parameters<typeof sendRemoteIntercomMessage>[0]), { status: "admitted" });
	const total = Buffer.byteLength(LARGE);
	assert.deepEqual(progress, [[PART, total], [2 * PART, total], [total, total]]);
});
