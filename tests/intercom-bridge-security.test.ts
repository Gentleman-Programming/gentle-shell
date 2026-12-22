// The LAN intercom's security surface, pinned beyond the route tests: malformed and
// oversized bodies (declared or counted), destination bounds, a generic 500 that leaks
// nothing, no UDP while a send is still streaming, a credential revoked between list and
// send, a fingerprint mismatch that writes no request, a wrong pin refused in the B-to-A
// direction too, and two real hosts in process.

import assert from "node:assert/strict";
import { createSocket } from "node:dgram";
import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { connect as netConnect, createServer as createNetServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { INTERCOM_LIMITS, INTERCOM_ROUTES, startIntercomBridge, type IntercomActivation, type IntercomBridge } from "../lib/intercom-bridge.ts";
import { drainIntercomInboxForPrompt, INTERCOM_INBOX_LABEL } from "../lib/intercom-inbox-read.ts";
import type { IntercomPeer } from "../lib/intercom-peers.ts";
import { sendRemoteIntercomMessage } from "../lib/intercom-remote-send.ts";
import { createPassiveIntercomInbox } from "../lib/passive-intercom-inbox.ts";
import { ServeAuth, type Principal, type ServeScope } from "../lib/serve-auth.ts";
import { certificateFingerprint, createSelfSignedCertificate } from "../lib/serve-tls.ts";

const CERT = createSelfSignedCertificate({ commonName: "intercom.test", dnsNames: ["intercom.test"], ips: ["127.0.0.1"] });
const STRANGER_CERT = createSelfSignedCertificate({ commonName: "intercom.test", dnsNames: ["intercom.test"], ips: ["127.0.0.1"] });
const FINGERPRINT = certificateFingerprint(CERT.der);
const PEER_NAME = "workbox";

interface Answer {
	status: number;
	text: string;
	body: any;
	headers: Record<string, string | string[] | undefined>;
}

const cleanups: Array<() => unknown> = [];
after(async () => { for (const fn of cleanups.reverse()) await fn(); });

function tempRoot(prefix: string): string {
	const root = mkdtempSync(join(tmpdir(), prefix));
	cleanups.push(() => rmSync(root, { recursive: true, force: true }));
	return root;
}

function parseJson(text: string): any {
	try { return JSON.parse(text); } catch { return undefined; }
}

function readAnswer(res: IncomingMessage): Promise<Answer> {
	return new Promise((resolve) => {
		let text = "";
		res.setEncoding("utf8");
		res.on("data", (chunk: string) => (text += chunk));
		res.on("end", () => resolve({ status: res.statusCode ?? 0, text, body: parseJson(text), headers: res.headers }));
	});
}

interface CallOptions {
	token?: string;
	body?: string;
	/** Send the body with no `content-length`, so the client frames it as chunked. */
	chunked?: boolean;
	/** Any other header, including a declared length that does not match the body. */
	headers?: Record<string, string | number>;
}

function httpsCall(port: number, method: string, path: string, options: CallOptions = {}): Promise<Answer> {
	return new Promise((resolve, reject) => {
		const headers: Record<string, string | number> = { ...options.headers };
		if (options.token !== undefined) headers.authorization = `Bearer ${options.token}`;
		if (options.body !== undefined && !options.chunked && headers["content-length"] === undefined) {
			headers["content-length"] = Buffer.byteLength(options.body, "utf8");
		}
		if (options.chunked && headers["content-length"] === undefined) headers["transfer-encoding"] = "chunked";
		const req = httpsRequest({ host: "127.0.0.1", port, method, path, headers, rejectUnauthorized: false }, (res) => {
			readAnswer(res).then(resolve, reject);
		});
		req.on("error", reject);
		req.end(options.body);
	});
}

/** A send body of exactly `bytes` ASCII bytes: the bridge measures the JSON it receives. */
function bodyOfSize(bytes: number): string {
	const prefix = '{"to":"act-1","text":"';
	const suffix = '"}';
	return `${prefix}${"x".repeat(bytes - prefix.length - suffix.length)}${suffix}`;
}

function udpBindable(port: number): Promise<boolean> {
	return new Promise((resolve) => {
		const socket = createSocket("udp4");
		socket.once("error", () => { socket.close(); resolve(false); });
		socket.bind({ address: "127.0.0.1", port, exclusive: true }, () => { socket.close(); resolve(true); });
	});
}

interface FixtureCounters {
	/** Every `inbox.admit` call, admitted or refused. */
	admit: number;
	/** Every `auth.authenticate` call, so a test can see when a request reached the bridge. */
	authenticate: number;
}

interface FixtureOptions {
	activations?: IntercomActivation[];
	list?: () => Promise<readonly IntercomActivation[]>;
	authenticate?: (token: string | undefined) => Principal | undefined;
}

interface Fixture {
	bridge: IntercomBridge;
	auth: ServeAuth;
	counters: FixtureCounters;
	/** Resolves when the bridge first authenticates a request. */
	requestSeen: Promise<void>;
	token(name: string, scopes: readonly ServeScope[]): string;
	inbox(activationId: string): ReturnType<typeof createPassiveIntercomInbox>;
	drain(activationId: string): readonly string[];
	post(token: string | undefined, body: string, options?: CallOptions): Promise<Answer>;
}

async function fixture(options: FixtureOptions = {}): Promise<Fixture> {
	const root = tempRoot("gentle-intercom-security-");
	const auth = new ServeAuth({ devicesFile: join(root, "devices.json"), adminToken: "admin-token" });
	const counters: FixtureCounters = { admit: 0, authenticate: 0 };
	const seen = Promise.withResolvers<void>();

	const inboxes = new Map<string, ReturnType<typeof createPassiveIntercomInbox>>();
	const inbox = (activationId: string) => {
		let existing = inboxes.get(activationId);
		if (!existing) {
			existing = createPassiveIntercomInbox(activationId);
			inboxes.set(activationId, existing);
			cleanups.push(() => existing.close());
		}
		return existing;
	};
	const listed: IntercomActivation[] = [...(options.activations ?? [{ sessionId: "act-1", alias: "Backend" }])];
	for (const activation of listed) inbox(activation.sessionId);

	const authenticate = options.authenticate ?? ((token: string | undefined) => auth.authenticate(token));
	const bridge = await startIntercomBridge({
		host: "127.0.0.1",
		port: 0,
		auth: {
			authenticate(token: string | undefined): Principal | undefined {
				counters.authenticate += 1;
				seen.resolve();
				return authenticate(token);
			},
		},
		tls: { certPem: CERT.certPem, keyPem: CERT.keyPem },
		inbox: {
			admit(activationId: string, message: unknown) {
				counters.admit += 1;
				return inboxes.get(activationId)?.admit(activationId, message) ?? "inactive";
			},
		},
		list: options.list ?? (async () => listed.map((activation) => ({ ...activation }))),
	});
	cleanups.push(() => bridge.close());

	return {
		bridge,
		auth,
		counters,
		requestSeen: seen.promise,
		token(name: string, scopes: readonly ServeScope[]): string {
			const minted = auth.mintPairingCode(scopes);
			const redeemed = auth.redeem(minted.code, name);
			assert.ok("token" in redeemed, `pairing ${name} failed: ${JSON.stringify(redeemed)}`);
			return redeemed.token;
		},
		inbox,
		drain: (activationId: string) => inboxes.get(activationId)?.drainLocal() ?? [],
		post: (token, body, callOptions = {}) => httpsCall(bridge.port, "POST", INTERCOM_ROUTES.send, { token, body, ...callOptions }),
	};
}

// --- TLS records -------------------------------------------------------------------
//
// A TLS record is type(1) version(2) length(2) payload. Before the pin check the client
// writes handshake records only; its first application-data record (0x17) is the request.
// Counting them is what proves "refused before any request byte" without decrypting.

function tlsApplicationRecords(bytes: Buffer): number {
	let offset = 0;
	let count = 0;
	while (offset + 5 <= bytes.length) {
		const type = bytes[offset];
		const length = bytes.readUInt16BE(offset + 3);
		if (offset + 5 + length > bytes.length) break; // a trailing partial record
		if (type === 0x17) count += 1;
		offset += 5 + length;
	}
	return count;
}

/** A transparent TCP hop in front of the bridge that keeps every client-to-server byte. */
async function recordingHop(targetPort: number): Promise<{ port: number; sent: () => Buffer; clientsClosed: () => Promise<void>; reset: () => void; close: () => Promise<void> }> {
	let chunks: Buffer[] = [];
	const sockets = new Set<Socket>();
	// One per accepted client connection: once it closes, every byte that client sent is in `chunks`.
	const clientClosed: Array<Promise<void>> = [];
	const track = (socket: Socket) => {
		sockets.add(socket);
		socket.once("close", () => sockets.delete(socket));
	};
	const server = createNetServer((socket) => {
		track(socket);
		clientClosed.push(new Promise<void>((resolve) => socket.once("close", () => resolve())));
		socket.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
		const upstream = netConnect(targetPort, "127.0.0.1");
		track(upstream);
		socket.pipe(upstream).pipe(socket);
		socket.on("error", () => upstream.destroy());
		upstream.on("error", () => socket.destroy());
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	const hop = {
		port: (server.address() as AddressInfo).port,
		sent: () => Buffer.concat(chunks),
		clientsClosed: async () => { await Promise.all(clientClosed); },
		reset: () => { chunks = []; },
		close: () => new Promise<void>((resolve) => {
			server.close(() => resolve());
			for (const socket of sockets) socket.destroy();
		}),
	};
	cleanups.push(() => hop.close());
	return hop;
}

function peerFor(port: number, token: string, fingerprint = FINGERPRINT): IntercomPeer {
	return { name: PEER_NAME, host: "127.0.0.1", port, tlsFingerprint: fingerprint, token };
}

// --- tests -------------------------------------------------------------------------

test("a malformed JSON body is refused as invalid_json and admits nothing", async () => {
	const f = await fixture();
	const peer = f.token("peer", ["intercom"]);

	for (const body of ['{"to":"act-1","text":', "not json at all", "[]", "null", '"a string"', "42", "{"]) {
		const answer = await f.post(peer, body);
		assert.equal(answer.status, 400, `body ${body}`);
		assert.equal(answer.body.error.code, "invalid_json", `body ${body}`);
		assert.equal(answer.body.error.message, "The body must be one JSON object", `body ${body}`);
	}
	assert.equal(f.counters.admit, 0, "a body the bridge could not read never reaches admission");
	assert.deepEqual(f.drain("act-1"), []);

	// The route still works afterwards: the refusal is per request, not a broken listener.
	const valid = await f.post(peer, JSON.stringify({ to: "act-1", text: "still valid" }));
	assert.equal(valid.status, 202);
	assert.deepEqual(f.drain("act-1"), ["still valid"]);
});

test("the body bound counts real bytes, not the declared length, and holds at 8192 with 8193 rejected", async () => {
	const f = await fixture();
	const peer = f.token("peer", ["intercom"]);
	const bound = INTERCOM_LIMITS.bodyBytes;

	// Exactly at the bound with a content-length: read in full, so the send route answers on
	// the text (past its 4096 bytes), never on the size.
	const atBound = await f.post(peer, bodyOfSize(bound));
	assert.equal(atBound.body.error.code, "invalid_message", "8192 bytes are read and answered on the text");
	assert.equal(f.counters.admit, 0, "a send route text past 4096 bytes never reaches admission");

	// One byte more, same declared length the client chose honestly: cut at the bound.
	const over = await f.post(peer, bodyOfSize(bound + 1));
	assert.equal(over.status, 413);
	assert.equal(over.body.error.code, "too_large");
	assert.equal(f.counters.admit, 0, "an over-limit body never reaches admission");

	// No declared length at all: the client frames it as chunked, so only the counted
	// bytes can decide. The same bound must hold.
	const chunkedAtBound = await f.post(peer, bodyOfSize(bound), { chunked: true });
	assert.equal(chunkedAtBound.body.error.code, "invalid_message", "8192 chunked bytes are read and answered on the text");
	assert.equal(f.counters.admit, 0);
	const chunkedOver = await f.post(peer, bodyOfSize(bound + 1), { chunked: true });
	assert.equal(chunkedOver.status, 413);
	assert.equal(chunkedOver.body.error.code, "too_large");
	assert.equal(f.counters.admit, 0);

	// A declared length over the bound is refused before any body byte is read.
	const declared = await f.post(peer, "", { headers: { "content-length": String(bound + 1) } });
	assert.equal(declared.status, 413);
	assert.equal(declared.body.error.code, "too_large");

	// A lying, undersized declared length is not a licence to send more. The request is
	// answered as a failure: the tail is never parsed as part of the body, the declared
	// bytes are what the bridge sees, and nothing is admitted. Which 4xx answers depends on
	// how Node's parser frames the tail, so only "a failure" is pinned, not one code.
	const raw = await rawPost(f.bridge.port, peer, 64, bodyOfSize(bound + 808));
	assert.ok(raw.statuses.length > 0, "the bridge answered the lying request");
	assert.ok(raw.statuses.every((status) => status >= 400), `statuses ${raw.statuses.join(",")}`);
	assert.doesNotMatch(raw.text, /admitted|202/);
	assert.equal(f.counters.admit, 0, "the pipelined tail is never admitted");

	assert.deepEqual(f.drain("act-1"), []);
});

/** A raw request whose declared length is smaller than the bytes that follow it. */
function rawPost(port: number, token: string, declared: number, body: string): Promise<{ statuses: number[]; text: string }> {
	return new Promise((resolve, reject) => {
		const socket = netConnect(port, "127.0.0.1");
		let text = "";
		socket.setEncoding("utf8");
		socket.on("data", (chunk: string) => { text += chunk; });
		socket.on("error", (error) => { if (!text) reject(error); });
		socket.setTimeout(5_000, () => socket.destroy());
		socket.once("connect", () => {
			socket.write([
				`POST ${INTERCOM_ROUTES.send} HTTP/1.1`,
				"host: 127.0.0.1",
				`authorization: Bearer ${token}`,
				"content-type: application/json",
				`content-length: ${declared}`,
				"connection: close",
				"",
				"",
			].join("\r\n"));
			socket.write(body);
		});
		socket.once("close", () => {
			const statuses = [...text.matchAll(/^HTTP\/1\.1 (\d{3})/gm)].map((match) => Number(match[1]));
			resolve({ statuses, text });
		});
	});
}

test("`to` is a non-empty string of at most 128 characters, and 128 still reaches admission", async () => {
	const bound = INTERCOM_LIMITS.activationIdChars;
	const longest = "a".repeat(bound);
	const f = await fixture({ activations: [{ sessionId: longest, alias: "Backend" }] });
	const peer = f.token("peer", ["intercom"]);

	for (const to of ["", 42, null, {}, [], true, "b".repeat(bound + 1)]) {
		const answer = await f.post(peer, JSON.stringify({ to, text: "hello" }));
		assert.equal(answer.status, 400, `to ${JSON.stringify(to)}`);
		assert.equal(answer.body.error.code, "invalid_destination", `to ${JSON.stringify(to)}`);
	}
	const missing = await f.post(peer, JSON.stringify({ text: "no destination" }));
	assert.equal(missing.status, 400);
	assert.equal(missing.body.error.code, "invalid_destination");
	assert.equal(f.counters.admit, 0, "no invalid destination reaches admission");

	// The 128-character destination is a real activation here: it is admitted, not refused.
	const accepted = await f.post(peer, JSON.stringify({ to: longest, text: "hello" }));
	assert.equal(accepted.status, 202);
	assert.deepEqual(accepted.body, { status: "admitted" });
	assert.deepEqual(f.drain(longest), ["hello"]);
});

test("a throwing handler answers 500 with a generic body, and no answer ever carries the token", async () => {
	const leak = "boom /home/secret/devices.json token=gss_internal";
	const listThrows = await fixture({ list: () => { throw new Error(leak); } });
	const listToken = listThrows.token("peer", ["intercom"]);
	const listAnswer = await httpsCall(listThrows.bridge.port, "GET", INTERCOM_ROUTES.list, { token: listToken });

	const authThrows = await fixture({ authenticate: () => { throw new Error("auth exploded: gss_device_hash"); } });
	const authToken = authThrows.token("peer", ["intercom"]);
	const authAnswer = await httpsCall(authThrows.bridge.port, "GET", INTERCOM_ROUTES.list, { token: authToken });

	// `httpsCall` returns a parsed JSON body of { code, message }; there is no stack
	// field to leak, so pin that the parsed body carries only the generic pair.
	for (const [label, answer] of [["list", listAnswer], ["authenticate", authAnswer]] as const) {
		assert.equal(answer.status, 500, label);
		assert.deepEqual(answer.body, { error: { code: "internal", message: "The intercom request failed" } }, label);
		assert.doesNotMatch(answer.text, /boom|exploded|devices\.json|\/home\/|gss_|at \w+ \(|\.ts:/, `${label} leaks no internals`);
	}

	// Nothing else on the bridge may echo a credential either: every negative answer here
	// is checked against the token it was made with, body and headers.
	const f = await fixture();
	const bearer = f.token("peer", ["intercom"]);
	const cases: Array<{ label: string; token: string; answer: Answer }> = [
		{ label: "500 list", token: listToken, answer: listAnswer },
		{ label: "500 authenticate", token: authToken, answer: authAnswer },
		{ label: "invalid_json", token: bearer, answer: await f.post(bearer, "{oops") },
		{ label: "too_large", token: bearer, answer: await f.post(bearer, bodyOfSize(INTERCOM_LIMITS.bodyBytes + 1)) },
		{ label: "invalid_destination", token: bearer, answer: await f.post(bearer, JSON.stringify({ to: "", text: "hello" })) },
		{ label: "inactive", token: bearer, answer: await f.post(bearer, JSON.stringify({ to: "act-missing", text: "hello" })) },
		{ label: "not_found", token: bearer, answer: await httpsCall(f.bridge.port, "GET", "/api/sessions", { token: bearer }) },
		{ label: "method_not_allowed", token: bearer, answer: await httpsCall(f.bridge.port, "POST", INTERCOM_ROUTES.list, { token: bearer }) },
	];
	for (const { label, token, answer } of cases) {
		assert.ok(answer.status >= 400, `${label} is a refusal`);
		assert.equal(`${answer.text}\n${JSON.stringify(answer.headers)}`.includes(token), false, `${label} never echoes the token`);
	}
});

test("the bridge holds no UDP port while a send is still streaming", { timeout: 15_000 }, async () => {
	const f = await fixture();
	const peer = f.token("peer", ["intercom"]);
	assert.equal(await udpBindable(f.bridge.port), true, "the port is UDP-free at rest");

	const body = JSON.stringify({ to: "act-1", text: "in flight" });
	const live = openSend(f.bridge.port, peer, body);
	await f.requestSeen; // the request is authenticated: the server is mid-body, the send is in flight
	assert.equal(await udpBindable(f.bridge.port), true, "the port stays UDP-free while a send is in flight");

	live.finish();
	assert.equal((await live.answer).status, 202);
	assert.deepEqual(f.drain("act-1"), ["in flight"]);
});

/** A send whose body is withheld after the first bytes, so the request stays open. */
function openSend(port: number, token: string, body: string): { finish: () => void; answer: Promise<Answer> } {
	const req = httpsRequest({
		host: "127.0.0.1",
		port,
		method: "POST",
		path: INTERCOM_ROUTES.send,
		headers: { authorization: `Bearer ${token}`, "content-length": Buffer.byteLength(body, "utf8") },
		rejectUnauthorized: false,
	});
	const answer = new Promise<Answer>((resolve, reject) => {
		req.on("response", (res) => { readAnswer(res).then(resolve, reject); });
		req.on("error", reject);
	});
	req.write(body.slice(0, 8));
	return { finish: () => req.end(body.slice(8)), answer };
}

test("a credential revoked between a successful list and the send surfaces unauthorized naming the peer", async () => {
	const f = await fixture();
	const peer = f.token("peer", ["intercom"]);

	const listed = await httpsCall(f.bridge.port, "GET", INTERCOM_ROUTES.list, { token: peer });
	assert.equal(listed.status, 200, "the list succeeds before the revocation");
	assert.deepEqual(listed.body.activations.map((a: IntercomActivation) => a.alias), ["Backend"]);

	const [device] = f.auth.listDevices();
	assert.equal(f.auth.revoke(device.id), true);

	const result = await sendRemoteIntercomMessage({ peer: peerFor(f.bridge.port, peer), to: "act-1", text: "after the revocation" });
	assert.equal(result.status, "unauthorized");
	assert.match((result as { message: string }).message, /workbox/);
	assert.match((result as { message: string }).message, /credential/);
	assert.equal(f.counters.admit, 0, "a revoked credential admits nothing");
	assert.deepEqual(f.drain("act-1"), []);
});

test("a fingerprint mismatch refuses before any request byte, while the same hop does carry one when pinned", async () => {
	const f = await fixture();
	const peer = f.token("peer", ["intercom"]);
	const hop = await recordingHop(f.bridge.port);

	const refused = await sendRemoteIntercomMessage({
		peer: peerFor(hop.port, peer, certificateFingerprint(STRANGER_CERT.der)),
		to: "act-1",
		text: "never sent",
	});
	assert.equal(refused.status, "unreachable");
	assert.match((refused as { message: string }).message, /fingerprint/);
	// The refused client closed its connection: once the hop sees that close, it holds
	// every byte the client will ever send on it.
	await hop.clientsClosed();

	const refusedBytes = hop.sent();
	assert.ok(refusedBytes.length > 0, "the handshake did reach the peer: the refusal is the pin, not a missing connection");
	assert.equal(tlsApplicationRecords(refusedBytes), 0, "no TLS application record carries a request before the pin check");
	assert.equal(f.counters.authenticate, 0, "the bridge never saw a request for the refused send");
	assert.equal(f.counters.admit, 0);

	// Control on the same hop: with the right pin the client does write an application record,
	// so the assertion above is not vacuous.
	hop.reset();
	const admitted = await sendRemoteIntercomMessage({ peer: peerFor(hop.port, peer), to: "act-1", text: "sent after the pin check" });
	assert.deepEqual(admitted, { status: "admitted" });
	// No wait needed: the hop records each chunk before forwarding it, and the bridge could
	// only admit after the request bytes went through the hop.
	assert.ok(tlsApplicationRecords(hop.sent()) >= 1, "the pinned send is what writes the request");
	assert.deepEqual(f.drain("act-1"), ["sent after the pin check"]);
});

test("B dialling A with a wrong pinned fingerprint is refused and A admits nothing", async () => {
	const a = await host("hosta");
	const b = await host("hostb");
	const aBackend = "act-a-backend";
	a.activate({ sessionId: aBackend, alias: "Backend" });
	const bToA = a.issue("hostb", ["intercom"]);

	// B pins A's address to B's own certificate: a valid credential, the wrong identity.
	const refused = await sendRemoteIntercomMessage({
		peer: peerFor(a.bridge.port, bToA, certificateFingerprint(b.der)),
		to: aBackend,
		text: "never sent",
	});
	assert.equal(refused.status, "unreachable");
	assert.match((refused as { message: string }).message, /fingerprint/);
	assert.deepEqual(a.inbox(aBackend).drainLocal(), [], "A admits nothing for the refused send");

	// Control: the same credential with A's real fingerprint is admitted, so the refusal is the pin.
	const admitted = await sendRemoteIntercomMessage({ peer: peerFor(a.bridge.port, bToA, certificateFingerprint(a.der)), to: aBackend, text: "pinned to A" });
	assert.deepEqual(admitted, { status: "admitted" });
	assert.deepEqual(a.inbox(aBackend).drainLocal(), ["pinned to A"]);
});

// --- two hosts, in process ---------------------------------------------------------

interface Host {
	name: string;
	auth: ServeAuth;
	der: Buffer;
	bridge: IntercomBridge;
	inbox(activationId: string): ReturnType<typeof createPassiveIntercomInbox>;
	/** Replaces what this host lists and opens: an activation dropped here is gone for good. */
	activate(...activations: IntercomActivation[]): void;
	/** A credential this host issues to another machine. */
	issue(name: string, scopes: readonly ServeScope[]): string;
}

async function host(name: string): Promise<Host> {
	const root = tempRoot(`gentle-intercom-${name}-`);
	const cert = createSelfSignedCertificate({ commonName: `${name}.intercom.test`, dnsNames: [`${name}.intercom.test`], ips: ["127.0.0.1"] });
	const auth = new ServeAuth({ devicesFile: join(root, "devices.json"), adminToken: `${name}-admin-token` });
	const inboxes = new Map<string, ReturnType<typeof createPassiveIntercomInbox>>();
	const exposed: IntercomActivation[] = [];
	const inbox = (activationId: string) => {
		let existing = inboxes.get(activationId);
		if (!existing) {
			existing = createPassiveIntercomInbox(activationId);
			inboxes.set(activationId, existing);
			cleanups.push(() => existing.close());
		}
		return existing;
	};
	const bridge = await startIntercomBridge({
		host: "127.0.0.1",
		port: 0,
		auth,
		tls: { certPem: cert.certPem, keyPem: cert.keyPem },
		inbox: { admit: (activationId, message) => inboxes.get(activationId)?.admit(activationId, message) ?? "inactive" },
		list: async () => exposed.map((activation) => ({ ...activation })),
	});
	cleanups.push(() => bridge.close());
	return {
		name,
		auth,
		der: cert.der,
		bridge,
		inbox,
		activate(...next) {
			const kept = new Set(next.map((activation) => activation.sessionId));
			for (const [activationId, replaced] of inboxes) if (!kept.has(activationId)) replaced.close();
			exposed.splice(0, exposed.length, ...next);
			for (const activation of next) inbox(activation.sessionId);
		},
		issue(deviceName: string, scopes: readonly ServeScope[]): string {
			const minted = auth.mintPairingCode(scopes);
			const redeemed = auth.redeem(minted.code, deviceName);
			assert.ok("token" in redeemed, `pairing ${deviceName} on ${name} failed: ${JSON.stringify(redeemed)}`);
			return redeemed.token;
		},
	};
}

test("two hosts list, send, reply with a new message, and refuse a replaced activation", async () => {
	const a = await host("hosta");
	const b = await host("hostb");
	const bBackend = "act-b-backend";
	const bFrontend = "act-b-frontend"; // a session on B that never opted in
	const aBackend = "act-a-backend";
	b.activate({ sessionId: bBackend, alias: "Backend" });
	a.activate({ sessionId: aBackend, alias: "Backend" });

	// Each machine issues the credential the other stores: a revocable intercom pairing.
	const aToB = b.issue("hosta", ["intercom"]);
	const bToA = a.issue("hostb", ["intercom"]);

	// A lists B: only the opted-in activation, by alias, with no reachability detail.
	const listed = await httpsCall(b.bridge.port, "GET", INTERCOM_ROUTES.list, { token: aToB });
	assert.equal(listed.status, 200);
	assert.deepEqual(listed.body, { activations: [{ sessionId: bBackend, alias: "Backend", reachability: "unknown" }] });
	assert.equal(listed.text.includes(bFrontend), false, "a session that never opted in is not listed");

	// A sends to B: admitted once, read once as one labelled batch.
	// Each peer is dialled at its own address and pinned to its own certificate.
	const toB = peerFor(b.bridge.port, aToB, certificateFingerprint(b.der));
	const toA = peerFor(a.bridge.port, bToA, certificateFingerprint(a.der));
	const sent = await sendRemoteIntercomMessage({ peer: toB, to: bBackend, text: "Please rebase #3664" });
	assert.deepEqual(sent, { status: "admitted" });
	const undelivered = await sendRemoteIntercomMessage({ peer: toB, to: bFrontend, text: "not opted in" });
	assert.equal(undelivered.status, "inactive", "a session that did not opt in is not reachable either");

	const batch = drainIntercomInboxForPrompt(b.inbox(bBackend));
	assert.ok(batch);
	assert.equal(batch.customType, "intercom-untrusted");
	assert.equal(batch.body, `${INTERCOM_INBOX_LABEL}\n${JSON.stringify(["Please rebase #3664"])}`);
	assert.equal(drainIntercomInboxForPrompt(b.inbox(bBackend)), undefined, "a second read is empty");

	// B answers with a new message of its own; the acknowledgement is not the reply.
	const reply = "Re #3664: rebased on main and pushed";
	assert.deepEqual(await sendRemoteIntercomMessage({ peer: toA, to: aBackend, text: reply }), { status: "admitted" });
	const delivered = a.inbox(aBackend).drainLocal();
	assert.deepEqual(delivered, [reply]);
	assert.equal(delivered.some((message) => /"status"\s*:\s*"admitted"/.test(message)), false, "no ACK is ever delivered as a message");
	assert.equal(delivered.some((message) => message.includes(aToB) || message.includes(bToA)), false, "no credential travels in a message");

	// B replaces its activation: the old destination is refused and the replacement stays empty.
	b.activate({ sessionId: "act-b-backend-v2", alias: "Backend" });
	const stale = await sendRemoteIntercomMessage({ peer: toB, to: bBackend, text: "for the closed activation" });
	assert.equal(stale.status, "inactive");
	assert.deepEqual(b.inbox("act-b-backend-v2").drainLocal(), [], "a replaced activation's message never reaches its replacement");
	assert.deepEqual(b.inbox(bBackend).drainLocal(), [], "the closed activation holds nothing either");

	const relisted = await httpsCall(b.bridge.port, "GET", INTERCOM_ROUTES.list, { token: aToB });
	assert.deepEqual(relisted.body.activations.map((activation: IntercomActivation) => activation.sessionId), ["act-b-backend-v2"]);
});
