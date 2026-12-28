import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, test, type TestContext } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import desktopRpc from "../extensions/gentle-desktop-rpc.ts";
import gentleAgents, { type AgentsDeps } from "../extensions/gentle-agents.ts";
import { DESKTOP_RPC_SCHEMA } from "../lib/desktop-rpc.ts";
import { DESKTOP_INTERCOM_EVENTS, DESKTOP_INTERCOM_METHODS } from "../lib/desktop-rpc-intercom.ts";
import { intercomDaemonSocket, startIntercomDaemon, type IntercomDaemon } from "../lib/intercom-daemon.ts";
import { readIntercomPeers } from "../lib/intercom-peers.ts";
import type { IntercomTailnet } from "../lib/intercom-tailscale.ts";
import { INTERACTIVE_HOST_ENV } from "../lib/rpc-host.ts";
import { fakeChild } from "./agents-fake-child.ts";

// #3664 W6 T3 (S3, S5): the desktop app pairs machines through Desktop RPC methods that drive the same pairing core as
// `/gentle:intercom pair|link`. The pairing code is answered only on the Desktop widget channel; the code, the words
// and the credential never reach a session entry, a message or a notification.

const METHODS = ["intercom_status", "intercom_pair_start", "intercom_pair_status", "intercom_pair_decide", "intercom_link_start", "intercom_link_decide"];

const cleanups: Array<() => unknown> = [];
after(async () => { for (const fn of cleanups.reverse()) await fn(); });

function tempDir(): string {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "gentle-desktop-intercom-")));
	cleanups.push(() => rmSync(root, { recursive: true, force: true }));
	return root;
}

function interactiveHost(t: TestContext) {
	const previous = process.env[INTERACTIVE_HOST_ENV];
	process.env[INTERACTIVE_HOST_ENV] = "1";
	t.after(() => {
		if (previous === undefined) delete process.env[INTERACTIVE_HOST_ENV];
		else process.env[INTERACTIVE_HOST_ENV] = previous;
	});
}

type Handler = (event: unknown, ctx: unknown) => unknown;
type Response = { ok: true; data: Record<string, any> } | { ok: false; error: { code: string; message: string } };

/** A real daemon for `agentHome` on 127.0.0.1, an ephemeral port. */
async function daemonFor(agentHome: string, name?: string): Promise<IntercomDaemon> {
	const socket = await intercomDaemonSocket(agentHome);
	cleanups.push(() => rmSync(dirname(socket), { recursive: true, force: true }));
	const daemon = await startIntercomDaemon({ agentHome, configHome: join(dirname(agentHome), "config"), host: "127.0.0.1", port: 0, ...(name === undefined ? {} : { name }) });
	cleanups.push(() => daemon.close());
	return daemon;
}

/**
 * One machine's session: the real Gentle Agents owner and the Desktop channel on one event bus. `recorded` holds
 * everything either extension wrote toward the session or the model: entries, messages and notifications.
 */
function machine(t: TestContext, options: { deps?: Partial<AgentsDeps>; mode?: string; owner?: boolean } = {}) {
	const root = tempDir();
	const home = join(root, "home");
	const agentHome = join(home, ".pi", "agent");
	const cwd = join(root, "project");
	mkdirSync(join(agentHome, "agents"), { recursive: true });
	mkdirSync(cwd, { recursive: true });
	const listeners = new Map<string, Set<(data: unknown) => void>>();
	const events = {
		emit: (name: string, data: unknown) => { for (const listener of listeners.get(name) ?? []) listener(data); },
		on: (name: string, listener: (data: unknown) => void) => {
			const set = listeners.get(name) ?? new Set();
			listeners.set(name, set);
			set.add(listener);
			return () => { set.delete(listener); };
		},
	};
	const recorded: unknown[] = [];
	const agentsHandlers = new Map<string, Handler[]>();
	const agentsCommands = new Map<string, { handler(args: string, ctx: unknown): Promise<void> }>();
	const agentsTools = new Set<string>();
	const agentsPi = {
		appendEntry: (customType: string, data: unknown) => recorded.push({ entry: customType, data }),
		sendMessage: (message: unknown) => recorded.push({ message }),
		sendUserMessage: (content: unknown) => recorded.push({ user: content }),
		registerMarkdownTransformer() {},
		registerMessageRenderer() {},
		registerEntryRenderer() {},
		registerShortcut() {},
		registerTool: (tool: { name: string }) => agentsTools.add(tool.name),
		registerCommand: (name: string, command: { handler(args: string, ctx: unknown): Promise<void> }) => agentsCommands.set(name, command),
		on: (name: string, handler: Handler) => agentsHandlers.set(name, [...(agentsHandlers.get(name) ?? []), handler]),
		getActiveTools: () => [],
		setActiveTools() {},
		events,
	} as unknown as ExtensionAPI;
	const env = { PATH: process.env.PATH ?? "/bin", GENTLE_PI_CONFIG_HOME: join(root, "config") };
	if (options.owner !== false) {
		gentleAgents(agentsPi, env, {
			home,
			agentHome,
			env,
			spawn: () => fakeChild().child,
			now: () => Date.now(),
			schedule: (fn, ms) => { const timer = setTimeout(fn, ms); timer.unref(); return () => clearTimeout(timer); },
			pi: { command: "pi", args: [] },
			resolveWorktree: () => undefined,
			sessionTransport: {
				createRegistry: async () => ({ list: async () => [], listActivations: async () => [] }),
				createListener: (registry) => ({ registry, start: async () => {}, close: async () => {} }),
				createClient: () => ({ close() {}, sendNotification: async () => { throw new Error("these sessions send no notifications"); } }),
			},
			runtimeMetricsPolicy: { resolve: () => { throw new Error("Policy not configured in fixture"); } },
			intercomTailnet: async () => undefined,
			intercomServe: () => { throw new Error("this machine serves only when a test says so"); },
			...options.deps,
		});
	}
	const deskHandlers = new Map<string, Handler[]>();
	const deskCommands = new Map<string, { handler(args: string, ctx: unknown): Promise<void> }>();
	const deskPi = {
		registerCommand: (name: string, command: { handler(args: string, ctx: unknown): Promise<void> }) => deskCommands.set(name, command),
		registerShortcut() {},
		on: (name: string, handler: Handler) => deskHandlers.set(name, [...(deskHandlers.get(name) ?? []), handler]),
		events,
	} as unknown as ExtensionAPI;
	desktopRpc(deskPi, { telemetryStateDirectory: () => root, watch: () => () => {} });
	const widgets: string[] = [];
	const ui = {
		setWidget: (_key: string, lines: string[]) => { widgets.push(...lines); },
		notify: (message: string) => recorded.push({ notify: message }),
		setStatus() {},
	};
	const ctx = { mode: options.mode ?? "rpc", hasUI: true, cwd, ui, sessionManager: { getCwd: () => cwd, getSessionId: () => "s1", getEntries: () => [], getBranch: () => [], getSessionFile: () => undefined } };
	for (const handler of deskHandlers.get("session_start") ?? []) handler({}, ctx);
	let ended = false;
	const shutdown = async () => {
		if (ended) return;
		ended = true;
		for (const handler of deskHandlers.get("session_shutdown") ?? []) await handler({ reason: "quit" }, ctx);
		for (const handler of agentsHandlers.get("session_shutdown") ?? []) await handler({ reason: "quit" }, ctx);
	};
	t.after(shutdown);
	let sequence = 0;
	const call = async (method: string, params: Record<string, unknown> = {}): Promise<Response> => {
		const before = widgets.length;
		const requestId = `r${++sequence}`;
		await deskCommands.get("gentle:desktop")!.handler(JSON.stringify({ schema: DESKTOP_RPC_SCHEMA, requestId, method, params }), ctx);
		assert.equal(widgets.length, before + 1, `${method} answered once`);
		const line = JSON.parse(widgets.at(-1)!);
		assert.equal(line.requestId, requestId);
		return line.ok ? { ok: true, data: line.data } : { ok: false, error: line.error };
	};
	const intercom = (args: string) => agentsCommands.get("gentle:intercom")!.handler(args, ctx);
	return { agentHome, call, widgets, recorded, agentsTools, shutdown, intercom };
}

const data = (response: Response) => {
	assert.ok(response.ok, JSON.stringify(response));
	return response.data;
};
const error = (response: Response) => {
	assert.equal(response.ok, false, JSON.stringify(response));
	return (response as { error: { code: string; message: string } }).error;
};

/** B serves, starts a pairing and A redeems its code: both now show the same words. */
async function redeemed(t: TestContext) {
	const b = machine(t);
	const daemon = await daemonFor(b.agentHome);
	const a = machine(t);
	const started = data(await b.call("intercom_pair_start"));
	const link = data(await a.call("intercom_link_start", { address: started.linkHint, code: started.code, name: "workbox" }));
	return { a, b, daemon, started, link };
}

/** No pairing secret in what either session recorded, nor the credential anywhere on the Desktop channel. */
function assertNoSecrets(machines: Array<ReturnType<typeof machine>>, secrets: { code: string; words: string[]; token?: string }) {
	const forms = [secrets.code, secrets.code.replace("-", ""), ...secrets.words];
	for (const [index, one] of machines.entries()) {
		const seen = JSON.stringify(one.recorded);
		assert.deepEqual(forms.filter((form) => seen.includes(form)), [], `machine ${index} recorded no pairing secret`);
		if (secrets.token) assert.equal(one.widgets.join("\n").includes(secrets.token), false, `machine ${index} never sent the credential to the Desktop`);
	}
}

const peersOf = (agentHome: string) => {
	const read = readIntercomPeers(agentHome);
	return read.status === "valid" ? read.config.peers : read.status;
};

describe("Desktop RPC intercom pairing", { skip: process.platform === "win32" && "the intercom local socket is unix-only" }, () => {
	test("capabilities lists the intercom methods once each and no event", async (t) => {
		interactiveHost(t);
		assert.deepEqual([...DESKTOP_INTERCOM_METHODS], METHODS);
		assert.deepEqual([...DESKTOP_INTERCOM_EVENTS], []);
		const one = machine(t);
		const capabilities = data(await one.call("capabilities"));
		for (const method of METHODS) assert.equal(capabilities.methods.filter((name: string) => name === method).length, 1, method);
		assert.deepEqual(capabilities.methods.filter((name: string) => name.startsWith("intercom_")), METHODS);
		assert.equal(capabilities.events.some((name: string) => name.startsWith("intercom")), false);
		for (const method of METHODS) assert.equal(one.agentsTools.has(method), false, `${method} is no agent tool`);
	});

	test("the methods are absent when the Desktop channel is off", async (t) => {
		const previous = process.env[INTERACTIVE_HOST_ENV];
		delete process.env[INTERACTIVE_HOST_ENV];
		t.after(() => { if (previous !== undefined) process.env[INTERACTIVE_HOST_ENV] = previous; });
		for (const mode of ["rpc", "tui"]) {
			const one = machine(t, { mode });
			const before = one.widgets.length;
			await assert.rejects(one.call("intercom_status"), /intercom_status answered once/);
			assert.equal(one.widgets.length, before, `${mode} without the interactive host answers nothing`);
		}
	});

	test("full pairing through the methods: both screens get the same words, A lists B, and no secret is recorded", async (t) => {
		interactiveHost(t);
		const tailnet: IntercomTailnet = { self: "100.64.0.2", peers: [{ name: "workbox", dnsName: "workbox.tail1234.ts.net", ipv4: "127.0.0.1" }] };
		const b = machine(t);
		const daemon = await daemonFor(b.agentHome);
		const a = machine(t, { deps: { intercomTailnet: async () => tailnet } });
		assert.deepEqual(data(await a.call("intercom_status")), { on: false, peers: [], tailnet: [{ name: "workbox", address: "127.0.0.1" }] });
		assert.deepEqual(data(await b.call("intercom_status")), { on: false, peers: [] }, "no tailnet without Tailscale");

		const started = data(await b.call("intercom_pair_start"));
		assert.deepEqual(Object.keys(started).sort(), ["code", "expiresAt", "linkHint", "pairingId", "serving"]);
		assert.match(started.code, /^[0-9A-Z]{4}-[0-9A-Z]{4}$/);
		assert.deepEqual(started.serving, { host: "127.0.0.1", port: daemon.port });
		assert.equal(started.linkHint, `127.0.0.1:${daemon.port}`);
		const ttl = started.expiresAt - Date.now();
		assert.ok(ttl > 10 * 60_000 - 5_000 && ttl <= 10 * 60_000, "the code lives 10 minutes");
		assert.deepEqual(data(await b.call("intercom_pair_status", { pairingId: started.pairingId })), { pairingId: started.pairingId, state: "waiting", expiresAt: started.expiresAt });
		assert.deepEqual(error(await b.call("intercom_pair_start")), { code: "intercom_pairing_busy", message: "A pairing is already open in this session; finish or reject it first" });

		const link = data(await a.call("intercom_link_start", { address: started.linkHint, code: started.code, name: "workbox" }));
		assert.deepEqual(Object.keys(link).sort(), ["linkId", "peerName", "words"]);
		assert.equal(link.peerName, "workbox");
		assert.equal(link.words.length, 3);
		const confirming = data(await b.call("intercom_pair_status", { pairingId: started.pairingId }));
		assert.equal(confirming.state, "confirming");
		assert.deepEqual(confirming.words, link.words, "both screens show the same three words");
		assert.equal(typeof confirming.requester, "string");
		assert.deepEqual(error(await a.call("intercom_link_start", { address: started.linkHint, code: started.code })), { code: "intercom_link_busy", message: "A link is already waiting in this session; confirm or reject it first" });

		const aDecided = a.call("intercom_link_decide", { linkId: link.linkId, decision: "confirm" });
		await new Promise((resolve) => setTimeout(resolve, 250));
		assert.equal(peersOf(a.agentHome), "missing", "A stores nothing before B's owner confirms");
		const bDecided = data(await b.call("intercom_pair_decide", { pairingId: started.pairingId, decision: "confirm" }));
		assert.ok(["confirming", "linked"].includes(bDecided.state), bDecided.state);
		assert.deepEqual(data(await aDecided), { state: "linked", peerName: "workbox", replaced: false, message: "Linked to workbox." });
		const ended = data(await b.call("intercom_pair_status", { pairingId: started.pairingId }));
		assert.equal(ended.state, "linked");
		assert.match(ended.message, /^Linked with /);
		assert.equal("words" in ended, false, "the words go once the pairing ended");

		const peers = peersOf(a.agentHome);
		assert.ok(Array.isArray(peers));
		assert.deepEqual(peers.map((peer) => [peer.name, peer.host, peer.port, peer.tlsFingerprint]), [["workbox", "127.0.0.1", daemon.port, daemon.fingerprint]]);
		const status = data(await a.call("intercom_status"));
		assert.deepEqual(status.peers, [{ name: "workbox", host: "127.0.0.1", port: daemon.port }], "A lists B without its credential or fingerprint");
		assert.deepEqual(daemon.auth.listDevices().map((device) => device.scopes), [["intercom"]]);
		assertNoSecrets([a, b], { code: started.code, words: link.words, token: peers[0]!.token });
		assert.equal(a.widgets.join("\n").includes(daemon.fingerprint), false, "the fingerprint never crosses");

		await b.intercom("on Backend");
		assert.deepEqual(data(await b.call("intercom_status")), { on: true, alias: "Backend", peers: [] });
	});

	// #3664 W6 T16 (S15): without a name, intercom_link_start takes the name B sends; a name given still wins.
	test("intercom_link_start without a name takes B's own machine name; a given name still wins", async (t) => {
		interactiveHost(t);
		const b = machine(t);
		await daemonFor(b.agentHome, "tars");
		const a = machine(t);
		const started = data(await b.call("intercom_pair_start"));
		const link = data(await a.call("intercom_link_start", { address: started.linkHint, code: started.code }));
		assert.equal(link.peerName, "tars");
		const aDecided = a.call("intercom_link_decide", { linkId: link.linkId, decision: "confirm" });
		await new Promise((resolve) => setTimeout(resolve, 250));
		data(await b.call("intercom_pair_decide", { pairingId: started.pairingId, decision: "confirm" }));
		assert.deepEqual(data(await aDecided), { state: "linked", peerName: "tars", replaced: false, message: "Linked to tars." });
		assert.deepEqual((peersOf(a.agentHome) as Array<{ name: string }>).map((peer) => peer.name), ["tars"]);

		const next = data(await b.call("intercom_pair_start"));
		const named = data(await a.call("intercom_link_start", { address: next.linkHint, code: next.code, name: "devbox" }));
		assert.equal(named.peerName, "devbox");
		await a.call("intercom_link_decide", { linkId: named.linkId, decision: "reject" });
	});

	test("either owner rejects: the other side hears it and nothing is saved", async (t) => {
		interactiveHost(t);
		const first = await redeemed(t);
		const rejectedHere = data(await first.b.call("intercom_pair_decide", { pairingId: first.started.pairingId, decision: "reject" }));
		assert.deepEqual(rejectedHere, { pairingId: first.started.pairingId, state: "rejected", expiresAt: first.started.expiresAt, requester: rejectedHere.requester, message: "Pairing rejected; nothing was saved." });
		assert.deepEqual(data(await first.a.call("intercom_link_decide", { linkId: first.link.linkId, decision: "confirm" })), { state: "rejected", peerName: "workbox", message: "The other machine rejected the pairing; nothing was saved." });
		assert.equal(peersOf(first.a.agentHome), "missing");
		assert.deepEqual(first.daemon.auth.listDevices(), []);
		assert.deepEqual(error(await first.a.call("intercom_link_decide", { linkId: first.link.linkId, decision: "confirm" })), { code: "intercom_link_not_found", message: "No link with that id is waiting in this session" });

		const second = await redeemed(t);
		assert.deepEqual(data(await second.a.call("intercom_link_decide", { linkId: second.link.linkId, decision: "reject" })), { state: "rejected", peerName: "workbox", message: "Pairing rejected; nothing was saved." });
		const heard = data(await second.b.call("intercom_pair_status", { pairingId: second.started.pairingId }));
		assert.equal(heard.state, "rejected");
		assert.equal(heard.message, "The other machine rejected the pairing; nothing was saved.");
		assert.equal(peersOf(second.a.agentHome), "missing");
		assert.deepEqual(second.daemon.auth.listDevices(), []);
		assertNoSecrets([first.a, first.b, second.a, second.b], { code: first.started.code, words: first.link.words });
		assertNoSecrets([second.a, second.b], { code: second.started.code, words: second.link.words });
	});

	test("an expired pairing ends on both sides, and a session that ends takes its open pairing and link with it", async (t) => {
		interactiveHost(t);
		const expiring = await redeemed(t);
		expiring.daemon.pairing.expire(expiring.started.pairingId);
		const expired = data(await expiring.b.call("intercom_pair_status", { pairingId: expiring.started.pairingId }));
		assert.deepEqual([expired.state, expired.message], ["expired", "The pairing expired; nothing was saved."]);
		assert.deepEqual(data(await expiring.a.call("intercom_link_decide", { linkId: expiring.link.linkId, decision: "confirm" })), { state: "expired", peerName: "workbox", message: "The pairing expired; nothing was saved." });
		assert.equal(peersOf(expiring.a.agentHome), "missing");
		const next = data(await expiring.b.call("intercom_pair_start"));
		assert.notEqual(next.pairingId, expiring.started.pairingId, "an ended pairing frees the slot");

		const closing = await redeemed(t);
		await closing.a.shutdown();
		assert.equal(closing.daemon.pairing.status(closing.started.pairingId)?.state, "rejected", "A's session ended: its link was rejected");
		const again = data(await closing.b.call("intercom_pair_start"));
		assert.notEqual(again.pairingId, closing.started.pairingId, "B saw its pairing end and starts another");
		await closing.b.shutdown();
		assert.equal(closing.daemon.pairing.status(again.pairingId)?.state, "expired", "B's session ended: its open pairing expired");
		assert.equal(peersOf(closing.a.agentHome), "missing");
		assert.deepEqual(closing.daemon.auth.listDevices(), []);
	});

	// #3664 W6 T12 (S11): the session ends while A's confirm waits for B's owner.
	test("a session that ends while its link confirm waits never writes the peer afterwards", async (t) => {
		interactiveHost(t);
		const { a, b, daemon, started, link } = await redeemed(t);
		// The Desktop channel ends with the session, so this decide answer is never sent.
		const deciding = a.call("intercom_link_decide", { linkId: link.linkId, decision: "confirm" }).catch(() => undefined);
		await new Promise((resolve) => setTimeout(resolve, 250));
		await a.shutdown();
		await b.call("intercom_pair_decide", { pairingId: started.pairingId, decision: "confirm" });
		await deciding;
		await new Promise((resolve) => setTimeout(resolve, 100));
		assert.equal(peersOf(a.agentHome), "missing", "A stored nothing after its session ended");
		assert.equal(daemon.pairing.status(started.pairingId)?.state, "rejected", "A's session ended: its link was rejected");
		assert.deepEqual(daemon.auth.listDevices(), []);
	});

	test("with no daemon B serves on the address given, or says it is not serving", async (t) => {
		interactiveHost(t);
		const served: string[] = [];
		let daemon: IntercomDaemon | undefined;
		const b = machine(t, { deps: { intercomServe: (address) => { served.push(address); void daemonFor(b.agentHome).then((started) => { daemon = started; }); } } });
		assert.deepEqual(error(await b.call("intercom_pair_start")), { code: "intercom_not_serving", message: "Intercom is not serving on this machine; pass the address to serve on as host:port" });
		assert.deepEqual(served, []);
		const started = data(await b.call("intercom_pair_start", { address: "127.0.0.1:65001" }));
		assert.deepEqual(served, ["127.0.0.1:65001"], "the daemon a session starts, on the address given");
		assert.deepEqual(started.serving, { host: "127.0.0.1", port: daemon!.port });

		const tailnet = machine(t, { deps: { intercomTailnet: async () => ({ self: "100.64.0.7", peers: [] }), intercomServe: (address) => { served.push(address); void daemonFor(tailnet.agentHome); } } });
		assert.equal(data(await tailnet.call("intercom_pair_start")).code.length, 9);
		assert.equal(served.at(-1), "100.64.0.7:8443", "on Tailscale B serves on its tailnet address and the default port");
	});

	// #3664 W6 T14 (S13): an address that differs from a running serve a session started moves it there.
	test("an address other than the running serve's restarts a serve a session started there, and is refused for a serve its owner started", async (t) => {
		interactiveHost(t);
		const served: string[] = [];
		const daemons: IntercomDaemon[] = [];
		const b = machine(t, { deps: { intercomServe: (address) => { served.push(address); void serveForSessions(); } } });
		// What `gentle-shell intercom serve --while-sessions` does: serve until idle, then close.
		const serveForSessions = async () => {
			const socket = await intercomDaemonSocket(b.agentHome);
			cleanups.push(() => rmSync(dirname(socket), { recursive: true, force: true }));
			const started = await startIntercomDaemon({ agentHome: b.agentHome, configHome: join(dirname(b.agentHome), "config"), host: "127.0.0.1", port: 0, whileSessions: { graceMs: 60_000 } });
			cleanups.push(() => started.close());
			void started.idle?.then(() => started.close());
			daemons.push(started);
			return started;
		};
		const first = await serveForSessions();
		const kept = data(await b.call("intercom_pair_start", { address: `127.0.0.1:${first.port}` }));
		assert.deepEqual([kept.serving, served], [{ host: "127.0.0.1", port: first.port }, []], "the same address keeps the running serve");
		data(await b.call("intercom_pair_decide", { pairingId: kept.pairingId, decision: "reject" }));

		const moved = data(await b.call("intercom_pair_start", { address: "127.0.0.1:65002" }));
		assert.deepEqual(served, ["127.0.0.1:65002"], "a new serve started on the address given");
		assert.equal(daemons.length, 2);
		assert.deepEqual(moved.serving, { host: "127.0.0.1", port: daemons[1]!.port });
		assert.equal(first.pairing.endpoint.waiting(), false, "the first serve's code is gone");
		assert.equal(await Promise.race([first.idle!.then(() => true), new Promise((resolve) => setTimeout(resolve, 100, false))]), true, "the first serve stopped through its own path");

		const owner = machine(t);
		const plain = await daemonFor(owner.agentHome);
		assert.deepEqual(error(await owner.call("intercom_pair_start", { address: "127.0.0.1:65003" })), { code: "intercom_unavailable", message: "Intercom could not move to 127.0.0.1:65003: this intercom daemon was not started by a session; stop `gentle-shell intercom serve` where it runs." });
		assert.equal(plain.pairing.endpoint.waiting(), false, "no code stays open");
		assert.equal(data(await owner.call("intercom_pair_start")).serving.port, plain.port, "the owner's serve still serves");
	});

	test("invalid parameters are refused before anything runs", async (t) => {
		interactiveHost(t);
		const one = machine(t);
		const invalid = (method: string) => ({ code: "invalid_request", message: `Invalid ${method} parameters` });
		const cases: Array<[string, Record<string, unknown>]> = [
			["intercom_status", { extra: 1 }],
			["intercom_pair_start", { address: 7 }],
			["intercom_pair_start", { address: "no-port" }],
			["intercom_pair_start", { address: "127.0.0.1:1", extra: true }],
			["intercom_pair_status", {}],
			["intercom_pair_status", { pairingId: "" }],
			["intercom_pair_decide", { pairingId: "p", decision: "maybe" }],
			["intercom_pair_decide", { decision: "confirm" }],
			["intercom_link_start", { code: "ABCD-EFGH" }],
			["intercom_link_start", { address: "127.0.0.1:8443" }],
			["intercom_link_start", { address: "127.0.0.1:8443", code: "x".repeat(33) }],
			["intercom_link_start", { address: "127.0.0.1", code: "ABCD-EFGH" }],
			["intercom_link_start", { address: "127.0.0.1:8443", code: "ABCD-EFGH", name: 3 }],
			["intercom_link_decide", { linkId: "l", decision: "yes" }],
			["intercom_link_decide", { decision: "reject" }],
		];
		for (const [method, params] of cases) assert.deepEqual(error(await one.call(method, params)), invalid(method), `${method} ${JSON.stringify(params)}`);
		assert.deepEqual(error(await one.call("intercom_pair_status", { pairingId: "nope" })), { code: "intercom_pairing_not_found", message: "No pairing with that id is open in this session" });
		assert.deepEqual(error(await one.call("intercom_pair_decide", { pairingId: "nope", decision: "reject" })), { code: "intercom_pairing_not_found", message: "No pairing with that id is open in this session" });
		assert.deepEqual(error(await one.call("intercom_link_decide", { linkId: "nope", decision: "reject" })), { code: "intercom_link_not_found", message: "No link with that id is waiting in this session" });
		assert.deepEqual(one.recorded, []);
	});

	test("a wrong code or an unreachable machine fails the link start and stores nothing", async (t) => {
		interactiveHost(t);
		const b = machine(t);
		const daemon = await daemonFor(b.agentHome);
		const a = machine(t);
		const started = data(await b.call("intercom_pair_start"));
		const wrong = started.code.startsWith("0") ? "1111-1111" : "0000-0000";
		const unverified = error(await a.call("intercom_link_start", { address: started.linkHint, code: wrong }));
		assert.equal(unverified.code, "intercom_link_unverified");
		assert.equal(unverified.message.includes(wrong), false);
		assert.equal(daemon.pairing.status(started.pairingId)?.state, "waiting", "the code was not spent");
		const closed = await daemonFor(join(tempDir(), "agent-c"));
		const port = closed.port;
		await closed.close();
		assert.deepEqual(error(await a.call("intercom_link_start", { address: `127.0.0.1:${port}`, code: started.code })), {
			code: "intercom_link_unreachable",
			message: `peer-127-0-0-1 could not be reached; check that it is serving intercom and that its firewall and, on Tailscale, the tailnet ACL allow TCP port ${port}`,
		});
		assert.equal(peersOf(a.agentHome), "missing");
	});

	test("without the Gentle Agents owner the methods answer intercom_unavailable", async (t) => {
		interactiveHost(t);
		const one = machine(t, { owner: false });
		assert.deepEqual(error(await one.call("intercom_status")), { code: "intercom_unavailable", message: "Intercom pairing is not available in this session" });
	});
});
