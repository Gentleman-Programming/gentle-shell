import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request, type IncomingHttpHeaders, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createIntercomRateLimit, INTERCOM_LARGE_MESSAGES, INTERCOM_RATE_LIMIT, INTERCOM_ROUTES, startIntercomBridge } from "../lib/intercom-bridge.ts";
import { connectIntercomLocal, startIntercomLocalIpc } from "../lib/intercom-local-ipc.ts";
import type { IntercomPeer } from "../lib/intercom-peers.ts";
import { sendRemoteIntercomMessage } from "../lib/intercom-remote-send.ts";
import { ServeAuth } from "../lib/serve-auth.ts";

// F1 T2 (S6): one sender cannot starve the others. A byte token bucket per credential on
// the bridge (burst, then refill, `429` with `retry-after`) and a per-sender quota in each
// inbox. Real bridge and ServeAuth over loopback plain HTTP; the clock is injected.

const TO = "act-1";
const MIB = 1024 * 1024;

const cleanups: Array<() => unknown> = [];
after(async () => { for (const fn of cleanups.reverse()) await fn(); });

interface Answer { status: number; headers: IncomingHttpHeaders; body: any }

function call(port: number, path: string, token: string, body: unknown): Promise<Answer> {
	const text = JSON.stringify(body);
	return new Promise((resolve, reject) => {
		const req = request({ host: "127.0.0.1", port, method: "POST", path, headers: { authorization: `Bearer ${token}`, "content-length": Buffer.byteLength(text) } }, (res) => {
			let out = "";
			res.setEncoding("utf8");
			res.on("data", (chunk) => (out += chunk));
			res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: JSON.parse(out) }));
		});
		req.on("error", reject);
		req.end(text);
	});
}

async function fixture() {
	const root = mkdtempSync(join(tmpdir(), "gentle-intercom-rate-"));
	cleanups.push(() => rmSync(root, { recursive: true, force: true }));
	const auth = new ServeAuth({ devicesFile: join(root, "devices.json"), adminToken: "admin-token" });
	const clock = { now: 1_000_000 };
	const received: unknown[] = [];
	const bridge = await startIntercomBridge({
		auth,
		inbox: { admit: (_activationId, message) => { received.push(message); return "admitted"; } },
		list: async () => [{ sessionId: TO, alias: "Backend" }],
		now: () => clock.now,
	});
	cleanups.push(() => bridge.close());
	const pair = (name: string) => {
		const redeemed = auth.redeem(auth.mintPairingCode(["intercom"]).code, name);
		assert.ok("token" in redeemed);
		return redeemed.token;
	};
	const send = (token: string, text: string) => call(bridge.port, INTERCOM_ROUTES.send, token, { to: TO, text });
	return { bridge, clock, received, pair, send };
}

function manifestOf(bytes: Buffer, messageId: string) {
	return { to: TO, messageId, totalParts: Math.ceil(bytes.length / INTERCOM_LARGE_MESSAGES.partBytes), totalBytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
}

const SMALL = "x".repeat(4096);

test("the defaults let a full 1 MiB message through in a burst, then refuse with 429 and retry-after", async () => {
	assert.ok(INTERCOM_RATE_LIMIT.burstBytes >= INTERCOM_LARGE_MESSAGES.maxBytes, "a burst holds at least one full message");
	const { bridge, pair, send } = await fixture();
	const token = pair("peer");
	const linked: IntercomPeer = { name: "workbox", host: "127.0.0.1", port: bridge.port, token };
	assert.deepEqual(await sendRemoteIntercomMessage({ peer: linked, to: TO, text: "a".repeat(MIB) }), { status: "admitted" });
	const full = Buffer.alloc(MIB, 0x62);
	assert.equal((await call(bridge.port, INTERCOM_ROUTES.manifest, token, manifestOf(full, "msg-second-mib"))).status, 202, "the burst holds a second full message");

	const over = await call(bridge.port, INTERCOM_ROUTES.manifest, token, manifestOf(full, "msg-third-mib"));
	assert.equal(over.status, 429);
	assert.equal(over.body.error.code, "rate_limited");
	assert.equal(over.headers["retry-after"], String(MIB / INTERCOM_RATE_LIMIT.refillBytesPerSecond));
	const small = await send(token, SMALL);
	assert.equal(small.status, 429);
	assert.equal(small.headers["retry-after"], "1");
	assert.match(small.body.error.message, /retry in 1 s/);
});

test("the bucket refills with time and lets the sender through again", async () => {
	const { bridge, clock, received, pair, send } = await fixture();
	const token = pair("peer");
	for (const id of ["msg-burst-0001", "msg-burst-0002"]) {
		assert.equal((await call(bridge.port, INTERCOM_ROUTES.manifest, token, manifestOf(Buffer.alloc(MIB, 0x61), id))).status, 202);
	}
	assert.equal((await send(token, SMALL)).status, 429);
	clock.now += 50;
	assert.equal((await send(token, SMALL)).status, 429, "50 ms refill 3276 of the 4096 bytes");
	clock.now += 950;
	const through = await send(token, SMALL);
	assert.deepEqual([through.status, through.body], [202, { status: "admitted" }]);
	assert.deepEqual(received, [SMALL]);
});

test("one sender is limited while another still gets through", async () => {
	const { bridge, received, pair, send } = await fixture();
	const greedy = pair("greedy"), other = pair("other");
	for (const id of ["msg-greedy-001", "msg-greedy-002"]) {
		assert.equal((await call(bridge.port, INTERCOM_ROUTES.manifest, greedy, manifestOf(Buffer.alloc(MIB, 0x61), id))).status, 202);
	}
	assert.equal((await send(greedy, SMALL)).status, 429);
	assert.equal((await send(other, SMALL)).status, 202);
	assert.deepEqual(received, [SMALL]);
});

test("a part that fills a slot its manifest paid for costs nothing more; a duplicate part is charged what it carried", async () => {
	const { bridge, pair, send } = await fixture();
	const token = pair("peer");
	const PART = INTERCOM_LARGE_MESSAGES.partBytes;
	const bytes = Buffer.alloc(2 * PART, 0x61);
	// A full message, then a filler, then a two-part message: the bucket keeps one part's worth.
	const linked: IntercomPeer = { name: "workbox", host: "127.0.0.1", port: bridge.port, token };
	assert.deepEqual(await sendRemoteIntercomMessage({ peer: linked, to: TO, text: "a".repeat(MIB) }), { status: "admitted" });
	const filler = INTERCOM_RATE_LIMIT.burstBytes - MIB - 3 * PART;
	assert.equal((await call(bridge.port, INTERCOM_ROUTES.manifest, token, manifestOf(Buffer.alloc(filler, 0x61), "msg-filler-0001"))).status, 202);
	assert.equal((await call(bridge.port, INTERCOM_ROUTES.manifest, token, manifestOf(bytes, "msg-paid-00001"))).status, 202);
	const part = { messageId: "msg-paid-00001", index: 0, data: bytes.subarray(0, PART).toString("base64") };
	assert.equal((await call(bridge.port, INTERCOM_ROUTES.part, token, part)).status, 202);
	assert.equal((await send(token, SMALL)).status, 202, "the paid part spent nothing");
	assert.deepEqual((await call(bridge.port, INTERCOM_ROUTES.part, token, part)).body, { status: "duplicate" });
	assert.equal((await send(token, SMALL)).status, 429, "the duplicate spent the rest");
});

test("small sends below the limits answer exactly as before: 202 admitted, no retry-after", async () => {
	const { pair, send } = await fixture();
	const token = pair("peer");
	for (let i = 0; i < 64; i += 1) {
		const answer = await send(token, SMALL);
		assert.deepEqual([answer.status, answer.body, answer.headers["retry-after"]], [202, { status: "admitted" }, undefined], `send ${i}`);
	}
});

test("buckets are bounded by sender count, and an idle bucket that refilled is dropped", () => {
	let now = 0;
	const limit = createIntercomRateLimit({ burstBytes: 100, refillBytesPerSecond: 10, maxSenders: 2, now: () => now });
	assert.deepEqual(limit.take("a", 60), { ok: true });
	assert.deepEqual(limit.take("b", 60), { ok: true });
	assert.equal(limit.senders(), 2);
	assert.deepEqual(limit.take("c", 60), { ok: true });
	assert.equal(limit.senders(), 2, "the least recently used bucket made room");
	assert.deepEqual(limit.take("c", 60), { ok: false, retryAfterSeconds: 2 });
	now += 6_000;
	assert.deepEqual(limit.take("c", 10), { ok: true });
	assert.equal(limit.senders(), 1, "a bucket that refilled to its burst is the same as none and is dropped");
});

test("a clock set back never charges a sender for the step", () => {
	let now = 3_600_000;
	const limit = createIntercomRateLimit({ burstBytes: 100, refillBytesPerSecond: 10, maxSenders: 2, now: () => now });
	assert.deepEqual(limit.take("a", 60), { ok: true });
	now = 0;
	assert.deepEqual(limit.take("a", 40), { ok: true }, "the bytes it had left are still there");
	now += 6_000;
	assert.deepEqual(limit.take("a", 60), { ok: true }, "and it refills from the new time");
});

test("each inbox holds at most 16 queued messages per sender; the others still get in", async () => {
	const root = mkdtempSync(join(tmpdir(), "gentle-intercom-quota-"));
	cleanups.push(() => rmSync(root, { recursive: true, force: true }));
	const path = join(root, "local.sock");
	const local = await startIntercomLocalIpc(path);
	cleanups.push(() => local.close());
	const client = await connectIntercomLocal(path);
	cleanups.push(() => client.close());
	assert.deepEqual(await client.register(TO, "Backend"), { ok: true });
	assert.deepEqual(await client.register("act-2", "Frontend"), { ok: true });
	const greedy = { deviceId: "dev_greedy", name: "greedy" }, other = { deviceId: "dev_other", name: "other" };
	for (let i = 0; i < 16; i += 1) assert.equal(local.admit(TO, `greedy ${i}`, greedy), "admitted");
	assert.equal(local.admit(TO, "greedy 16", greedy), "full");
	assert.equal(local.admit(TO, "other 0", other), "admitted");
	assert.equal(local.admit("act-2", "greedy elsewhere", greedy), "admitted", "the quota is per activation");

	// A capped drain puts the rest back with their senders: the quota still counts them.
	const read = await client.drain(TO, { max: 8, maxBytes: 64 * 1024 });
	assert.ok(read.ok && read.batch);
	assert.deepEqual(read.messages.map((m) => "text" in m && m.text), Array.from({ length: 8 }, (_, i) => `greedy ${i}`));
	assert.deepEqual(await client.ack(TO, read.batch), { ok: true });
	for (let i = 16; i < 24; i += 1) assert.equal(local.admit(TO, `greedy ${i}`, greedy), "admitted");
	assert.equal(local.admit(TO, "greedy 24", greedy), "full");
	assert.equal(local.admit(TO, "other 1", other), "admitted");
});

/** A bridge stand-in that answers every request as `respond` says. */
async function stubPeer(respond: (path: string) => { status: number; headers?: Record<string, string>; body: unknown }) {
	const paths: string[] = [];
	const server = createServer((req: IncomingMessage, res) => {
		req.resume();
		req.on("end", () => {
			paths.push(req.url ?? "");
			const answer = respond(req.url ?? "");
			res.writeHead(answer.status, { "content-type": "application/json; charset=utf-8", ...answer.headers });
			res.end(JSON.stringify(answer.body));
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
	const peer: IntercomPeer = { name: "workbox", host: "127.0.0.1", port: (server.address() as AddressInfo).port, token: "tok" };
	return { peer, paths };
}

const LIMITED = { status: 429, headers: { "retry-after": "16" }, body: { error: { code: "rate_limited", message: "slow down" } } };

test("the sender maps 429 to rate-limited with retryAfterSeconds, on a small send and on a manifest, never as queued", async () => {
	const { peer, paths } = await stubPeer(() => LIMITED);
	const expected = { status: "rate-limited", retryAfterSeconds: 16, message: "workbox is receiving too much from this machine right now; retry in 16 s" };
	assert.deepEqual(await sendRemoteIntercomMessage({ peer, to: TO, text: "hello" }), expected);
	assert.deepEqual(await sendRemoteIntercomMessage({ peer, to: TO, text: "x".repeat(5000) }), expected);
	assert.deepEqual(paths, [INTERCOM_ROUTES.send, INTERCOM_ROUTES.manifest], "no part travels after a refused manifest");

	const bare = await stubPeer(() => ({ status: 429, body: { error: { code: "rate_limited", message: "slow down" } } }));
	assert.deepEqual(await sendRemoteIntercomMessage({ peer: bare.peer, to: TO, text: "hello" }), { status: "rate-limited", message: "workbox is receiving too much from this machine right now; retry later" });
});

test("too many incomplete messages answer 429 busy with the seconds until the oldest one expires", async () => {
	const { bridge, clock, pair } = await fixture();
	const token = pair("peer");
	const bytes = Buffer.alloc(2 * INTERCOM_LARGE_MESSAGES.partBytes, 0x61);
	for (let i = 0; i < INTERCOM_LARGE_MESSAGES.perSender; i += 1) {
		assert.equal((await call(bridge.port, INTERCOM_ROUTES.manifest, token, manifestOf(bytes, `msg-held-000${i}`))).status, 202);
	}
	clock.now += 30_000;
	const busy = await call(bridge.port, INTERCOM_ROUTES.manifest, token, manifestOf(bytes, "msg-held-0009"));
	assert.equal(busy.status, 429);
	assert.equal(busy.body.error.code, "busy");
	assert.equal(busy.headers["retry-after"], String((INTERCOM_LARGE_MESSAGES.ttlMs - 30_000) / 1000));
});
