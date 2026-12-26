import assert from "node:assert/strict";
import { createSocket } from "node:dgram";
import { mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:net";
import { request as tlsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { INTERCOM_ROUTES, startIntercomBridge, type IntercomActivation, type IntercomAdmission, type IntercomBridge, type IntercomSender } from "../lib/intercom-bridge.ts";
import { createPassiveIntercomInbox, type PassiveIntercomAdmission } from "../lib/passive-intercom-inbox.ts";
import { ServeAuth, type ServeScope } from "../lib/serve-auth.ts";
import { createSelfSignedCertificate } from "../lib/serve-tls.ts";

const CERT = createSelfSignedCertificate({ commonName: "intercom.test", dnsNames: ["intercom.test"], ips: ["127.0.0.1"] });

interface Answer {
	status: number;
	text: string;
	body: any;
	headers: Record<string, string | string[] | undefined>;
}

interface Fixture {
	bridge: IntercomBridge;
	auth: ServeAuth;
	token: (name: string, scopes: readonly ServeScope[]) => string;
	inbox: (activationId: string) => ReturnType<typeof createPassiveIntercomInbox>;
	drain: (activationId: string) => readonly string[];
	optIn: (...activations: IntercomActivation[]) => void;
	received: { activationId: string; message: unknown; from: IntercomSender }[];
	root: string;
}

const cleanups: Array<() => unknown> = [];
after(async () => { for (const fn of cleanups.reverse()) await fn(); });

function parseJson(text: string): any {
	try { return JSON.parse(text); } catch { return undefined; }
}

function httpCall(port: number, method: string, path: string, options: { token?: string; body?: string; tls?: boolean } = {}): Promise<Answer> {
	return new Promise((resolve, reject) => {
		const headers: Record<string, string | number> = {};
		if (options.token !== undefined) headers.authorization = `Bearer ${options.token}`;
		if (options.body !== undefined) headers["content-length"] = Buffer.byteLength(options.body);
		const onResponse = (res: import("node:http").IncomingMessage) => {
			let text = "";
			res.setEncoding("utf8");
			res.on("data", (chunk) => (text += chunk));
			res.on("end", () => resolve({ status: res.statusCode ?? 0, text, body: parseJson(text), headers: res.headers }));
		};
		const base = { host: "127.0.0.1", port, method, path, headers };
		const req = options.tls ? tlsRequest({ ...base, rejectUnauthorized: false }, onResponse) : request(base, onResponse);
		req.on("error", reject);
		req.end(options.body);
	});
}

const list = (bridge: IntercomBridge, token?: string) => httpCall(bridge.port, "GET", INTERCOM_ROUTES.list, { token });
const send = (bridge: IntercomBridge, token: string | undefined, to: unknown, text: unknown) =>
	httpCall(bridge.port, "POST", INTERCOM_ROUTES.send, { token, body: JSON.stringify({ to, text }) });

function udpBindable(port: number): Promise<boolean> {
	return new Promise((resolve) => {
		const socket = createSocket("udp4");
		socket.once("error", () => { socket.close(); resolve(false); });
		socket.bind({ address: "127.0.0.1", port, exclusive: true }, () => { socket.close(); resolve(true); });
	});
}

async function fixture(activations: IntercomActivation[] = [{ sessionId: "act-1", alias: "Backend" }]): Promise<Fixture> {
	const root = mkdtempSync(join(tmpdir(), "gentle-intercom-bridge-"));
	cleanups.push(() => rmSync(root, { recursive: true, force: true }));
	const auth = new ServeAuth({ devicesFile: join(root, "devices.json"), adminToken: "admin-token" });
	const token = (name: string, scopes: readonly ServeScope[]) => {
		const minted = auth.mintPairingCode(scopes);
		const redeemed = auth.redeem(minted.code, name);
		assert.ok("token" in redeemed, `pairing ${name} failed: ${JSON.stringify(redeemed)}`);
		return redeemed.token;
	};
	const inboxes = new Map<string, ReturnType<typeof createPassiveIntercomInbox>>();
	const listed = [...activations];
	const inbox = (activationId: string) => {
		let existing = inboxes.get(activationId);
		if (!existing) {
			existing = createPassiveIntercomInbox(activationId);
			cleanups.push(() => existing.close());
			inboxes.set(activationId, existing);
		}
		return existing;
	};
	for (const activation of activations) inbox(activation.sessionId);
	const received: Fixture["received"] = [];
	const bridge = await startIntercomBridge({
		host: "127.0.0.1",
		port: 0,
		auth,
		tls: { certPem: CERT.certPem, keyPem: CERT.keyPem },
		inbox: {
			admit(activationId: string, message: unknown, from: IntercomSender): PassiveIntercomAdmission {
				const status = inboxes.get(activationId)?.admit(activationId, message) ?? "inactive";
				received.push({ activationId, message, from });
				return status;
			},
		},
		list: async () => listed.map((activation) => ({ ...activation })),
	});
	cleanups.push(() => bridge.close());
	return {
		bridge,
		auth,
		token,
		inbox,
		drain: (activationId) => inboxes.get(activationId)?.drainLocal() ?? [],
		optIn: (...next) => {
			const kept = new Set(next.map((activation) => activation.sessionId));
			for (const [activationId, replaced] of inboxes) if (!kept.has(activationId)) replaced.close();
			listed.splice(0, listed.length, ...next);
			for (const activation of next) inbox(activation.sessionId);
		},
		received,
		root,
	};
}

test("an unlinked client cannot list or send, and a scope that is not intercom is denied", async () => {
	const { bridge, token } = await fixture();
	const viewer = token("viewer", ["sessions:read"]);

	for (const answer of [await list(bridge), await send(bridge, undefined, "act-1", "hello")]) {
		assert.equal(answer.status, 401);
		assert.equal(answer.body.error.code, "unauthorized");
	}
	for (const answer of [await list(bridge, viewer), await send(bridge, viewer, "act-1", "hello")]) {
		assert.equal(answer.status, 403);
		assert.equal(answer.body.error.code, "forbidden");
	}
	assert.deepEqual((await list(bridge, token("peer", ["intercom"]))).status, 200);
});

test("the list shows only opted-in activations, by session id and alias, with reachability unknown", async () => {
	const { bridge, token, optIn } = await fixture([{ sessionId: "act-1", alias: "Backend" }]);
	const peer = token("peer", ["intercom"]);
	assert.deepEqual((await list(bridge, peer)).body, {
		activations: [{ sessionId: "act-1", alias: "Backend", reachability: "unknown" }],
	});

	optIn({ sessionId: "act-1", alias: "Backend" }, { sessionId: "act-2", alias: "Frontend" });
	assert.deepEqual((await list(bridge, peer)).body.activations.map((a: IntercomActivation) => a.sessionId), ["act-1", "act-2"]);
});

test("a send queues the exact text once and the acknowledgement reports queue status, not a session reply", async () => {
	const { bridge, token, drain } = await fixture();
	const peer = token("peer", ["intercom"]);
	const text = "  Please rebase #3664\n";
	const answer = await send(bridge, peer, "act-1", text);
	assert.equal(answer.status, 202);
	assert.match(answer.body.messageId, /^[0-9a-f-]{36}$/, "the message's id, created here on admission");
	assert.deepEqual(answer.body, { status: "admitted", messageId: answer.body.messageId });
	assert.notEqual((await send(bridge, peer, "act-1", text)).body.messageId, answer.body.messageId, "the same text again is another message");
	assert.equal("messageId" in (await send(bridge, peer, "gone", text)).body, false, "a refused message has none");
	assert.deepEqual(drain("act-1"), [text, text]);
	assert.deepEqual(drain("act-1"), []);
});

test("a delivery hands the inbox the authenticated sender's device id and name, and nothing else", async () => {
	const { bridge, auth, token, received } = await fixture();
	assert.equal((await send(bridge, token("laptop", ["intercom"]), "act-1", "hello")).status, 202);
	const device = auth.listDevices().find((d) => d.name === "laptop");
	assert.ok(device);
	assert.deepEqual(received, [{ activationId: "act-1", message: "hello", from: { deviceId: device.id, name: "laptop" } }]);
});

test("an unknown, closed or replaced destination is rejected without delivering anything", async () => {
	const { bridge, token, inbox, drain, optIn } = await fixture();
	const peer = token("peer", ["intercom"]);

	const unknown = await send(bridge, peer, "act-missing", "hello");
	assert.equal(unknown.status, 404);
	assert.equal(unknown.body.error.code, "inactive");

	inbox("act-closed").close();
	assert.equal((await send(bridge, peer, "act-closed", "hello")).status, 404);

	optIn({ sessionId: "act-2", alias: "Backend" });
	const replaced = await send(bridge, peer, "act-1", "hello replacement");
	assert.equal(replaced.status, 404);
	assert.deepEqual(drain("act-2"), []);

	assert.equal((await send(bridge, peer, "act-2", "hello current")).status, 202);
	assert.deepEqual(drain("act-2"), ["hello current"]);
});

test("an invalid message is refused and leaves the queue as it was", async () => {
	const { bridge, token, drain } = await fixture();
	const peer = token("peer", ["intercom"]);

	for (const text of [5, "", " \t\n", "🙂".repeat(1025)]) {
		const answer = await send(bridge, peer, "act-1", text);
		assert.equal(answer.status, 400, `text ${JSON.stringify(text).slice(0, 20)}`);
		assert.equal(answer.body.error.code, "invalid_message");
	}
	assert.deepEqual(drain("act-1"), []);

	const missing = await httpCall(bridge.port, "POST", INTERCOM_ROUTES.send, { token: peer, body: JSON.stringify({ text: "no destination" }) });
	assert.equal(missing.status, 400);
	assert.equal(missing.body.error.code, "invalid_destination");
	for (const to of ["", "a".repeat(129)]) {
		const bad = await httpCall(bridge.port, "POST", INTERCOM_ROUTES.send, { token: peer, body: JSON.stringify({ to, text: "hello" }) });
		assert.equal(bad.status, 400, `to of ${to.length} characters`);
		assert.equal(bad.body.error.code, "invalid_destination");
	}
	assert.deepEqual(drain("act-1"), []);

	assert.equal((await send(bridge, peer, "act-1", "still valid")).status, 202);
	assert.deepEqual(drain("act-1"), ["still valid"]);
});

test("a full inbox answers its own status and keeps the queued messages", async () => {
	const { bridge, token, drain } = await fixture();
	const peer = token("peer", ["intercom"]);
	const queued = Array.from({ length: 32 }, (_, i) => `queued ${i}`);
	for (const text of queued) assert.equal((await send(bridge, peer, "act-1", text)).status, 202);

	const full = await send(bridge, peer, "act-1", "overflow");
	assert.equal(full.status, 409);
	assert.equal(full.body.error.code, "full");
	assert.deepEqual(drain("act-1"), queued);
});

test("an oversized body is refused before admission", async () => {
	const { bridge, token, drain } = await fixture();
	const peer = token("peer", ["intercom"]);
	const body = JSON.stringify({ to: "act-1", text: "x".repeat(64 * 1024) });
	const answer = await httpCall(bridge.port, "POST", INTERCOM_ROUTES.send, { token: peer, body });
	assert.equal(answer.status, 413);
	assert.equal(answer.body.error.code, "too_large");
	assert.deepEqual(drain("act-1"), []);
});

test("an inbox refusing a message as too large to read answers 413 too_large", async () => {
	const root = mkdtempSync(join(tmpdir(), "gentle-intercom-bridge-"));
	cleanups.push(() => rmSync(root, { recursive: true, force: true }));
	const auth = new ServeAuth({ devicesFile: join(root, "devices.json"), adminToken: "admin-token" });
	const paired = auth.redeem(auth.mintPairingCode(["intercom"]).code, "peer");
	assert.ok("token" in paired);
	const bridge = await startIntercomBridge({ auth, inbox: { admit: (): IntercomAdmission => "too-large" }, list: async () => [] });
	cleanups.push(() => bridge.close());
	const answer = await send(bridge, paired.token, "act-1", "\u0001".repeat(1000));
	assert.equal(answer.status, 413);
	assert.equal(answer.body.error.code, "too_large");
});

test("only those two routes exist, with only their own method", async () => {
	const { bridge, token } = await fixture();
	const peer = token("peer", ["intercom"]);
	for (const path of ["/", "/api/sessions", "/api/intercom", "/.well-known/gentle-shell"]) {
		assert.equal((await httpCall(bridge.port, "GET", path, { token: peer })).status, 404, path);
	}
	assert.equal((await httpCall(bridge.port, "POST", INTERCOM_ROUTES.list, { token: peer })).status, 405);
	assert.equal((await httpCall(bridge.port, "GET", INTERCOM_ROUTES.send, { token: peer })).status, 405);
});

test("the listener is HTTPS on the configured loopback host and holds no UDP port", async () => {
	const { bridge, token } = await fixture();
	const peer = token("peer", ["intercom"]);
	assert.equal(bridge.url, `https://127.0.0.1:${bridge.port}`);

	const answer = await httpCall(bridge.port, "GET", INTERCOM_ROUTES.list, { token: peer, tls: true });
	assert.equal(answer.status, 200);
	assert.deepEqual(answer.body.activations.map((a: IntercomActivation) => a.alias), ["Backend"]);

	assert.equal(await udpBindable(bridge.port), true, "intercom mode must leave the port free for other protocols");
});

function freeTcpPort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const server = createServer();
		server.once("error", reject);
		server.listen({ host: "127.0.0.1", port: 0 }, () => {
			const address = server.address();
			server.close(() => resolve(address && typeof address === "object" ? address.port : 0));
		});
	});
}

function tcpBindable(host: string, port: number): Promise<boolean> {
	return new Promise((resolve) => {
		const server = createServer();
		server.once("error", () => resolve(false));
		server.listen({ host, port, exclusive: true }, () => server.close(() => resolve(true)));
	});
}

test("a bridge off loopback without TLS refuses to start, names the host, and leaves no listener", async () => {
	const root = mkdtempSync(join(tmpdir(), "gentle-intercom-bridge-"));
	cleanups.push(() => rmSync(root, { recursive: true, force: true }));
	const auth = new ServeAuth({ devicesFile: join(root, "devices.json"), adminToken: "admin-token" });
	const base = { auth, inbox: { admit: (): PassiveIntercomAdmission => "inactive" }, list: async () => [] };
	for (const host of ["0.0.0.0", "192.168.200.10", "::", "intercom.example"]) {
		const port = await freeTcpPort();
		await assert.rejects(startIntercomBridge({ ...base, host, port }), (error: Error) => {
			assert.match(error.message, /TLS/);
			assert.ok(error.message.includes(host), `${error.message} names ${host}`);
			return true;
		});
		assert.equal(await tcpBindable("0.0.0.0", port), true, `${host}:${port} must stay free`);
	}

	for (const host of ["127.0.0.1", "127.0.0.2", "localhost", undefined]) {
		const bridge = await startIntercomBridge({ ...base, host, port: 0 });
		assert.match(bridge.url, /^http:\/\//, String(host));
		await bridge.close();
	}
	const offLoopback = await startIntercomBridge({ ...base, host: "0.0.0.0", port: 0, tls: { certPem: CERT.certPem, keyPem: CERT.keyPem } });
	assert.match(offLoopback.url, /^https:\/\//);
	await offLoopback.close();
});

test("a malformed or non-object JSON body is refused before admission", async () => {
	const { bridge, token, drain } = await fixture();
	const peer = token("peer", ["intercom"]);
	for (const body of ["{\"to\": \"act-1\", \"text\": ", JSON.stringify([{ to: "act-1", text: "hello" }])]) {
		const answer = await httpCall(bridge.port, "POST", INTERCOM_ROUTES.send, { token: peer, body });
		assert.equal(answer.status, 400, body);
		assert.equal(answer.body.error.code, "invalid_json");
	}
	assert.deepEqual(drain("act-1"), []);
});

test("a default pairing still grants no intercom scope, so only an explicit peer gets it", async () => {
	const { bridge, auth } = await fixture();
	const minted = auth.mintPairingCode();
	const paired = auth.redeem(minted.code, "default-device");
	assert.ok("token" in paired);
	assert.equal(paired.device.scopes.includes("intercom"), false);
	assert.equal((await list(bridge, paired.token)).status, 403);
});

test("a token whose device was revoked is refused on the next request", async () => {
	const { bridge, auth, token } = await fixture();
	const peer = token("peer", ["intercom"]);
	assert.equal((await list(bridge, peer)).status, 200);
	const [device] = auth.listDevices();
	assert.equal(auth.revoke(device.id), true);
	assert.equal((await list(bridge, peer)).status, 401);
});

test("an admission answer the bridge does not know is a 500 that names nothing internal, and the bridge keeps serving", async () => {
	const root = mkdtempSync(join(tmpdir(), "gentle-intercom-bridge-"));
	cleanups.push(() => rmSync(root, { recursive: true, force: true }));
	const auth = new ServeAuth({ devicesFile: join(root, "devices.json"), adminToken: "admin-token" });
	const bridge = await startIntercomBridge({ auth, port: 0, inbox: { admit: () => "surprise" as unknown as PassiveIntercomAdmission }, list: async () => [] });
	cleanups.push(() => bridge.close());
	for (let i = 0; i < 2; i++) {
		const answer = await httpCall(bridge.port, "POST", INTERCOM_ROUTES.send, { token: "admin-token", body: JSON.stringify({ to: "act-1", text: "hello" }) });
		assert.equal(answer.status, 500);
		assert.equal(answer.body.error.code, "internal");
		assert.doesNotMatch(JSON.stringify(answer.body), /surprise/);
	}
});
