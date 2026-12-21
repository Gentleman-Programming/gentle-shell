import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { intercomDaemonSocket, startIntercomDaemon } from "../lib/intercom-daemon.ts";
import { INTERCOM_DEFAULT_PORT, runIntercomLinkFlow, runIntercomPairFlow, type IntercomPairUi } from "../lib/intercom-pair-flow.ts";
import { readIntercomPeers } from "../lib/intercom-peers.ts";
import { parseTailscaleStatus, readIntercomTailnet, type IntercomTailnet } from "../lib/intercom-tailscale.ts";

// #3664 W6 T2b (S2, D3): on Tailscale, A picks B from the devices of its own tailnet and B serves on its
// tailnet address by default, so nobody types an address. Discovery only finds the address: the pair
// proof still decides whom A trusts, so a listed device that is not B fails it and nothing is written.

const cleanups: Array<() => unknown> = [];
after(async () => { for (const fn of cleanups.reverse()) await fn(); });

function tempDir(): string {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "gentle-intercom-discovery-")));
	cleanups.push(() => rmSync(root, { recursive: true, force: true }));
	return root;
}

const STATUS = {
	BackendState: "Running",
	Self: { HostName: "laptop", DNSName: "laptop.tail1234.ts.net.", TailscaleIPs: ["100.64.0.1", "fd7a:115c:a1e0::1"], Online: true },
	Peer: {
		"nodekey:a": { HostName: "workbox", DNSName: "workbox.tail1234.ts.net.", TailscaleIPs: ["100.64.0.2", "fd7a:115c:a1e0::2"], Online: true },
		"nodekey:b": { HostName: "old-pi", DNSName: "old-pi.tail1234.ts.net.", TailscaleIPs: ["100.64.0.3"], Online: false },
		// A node of another tailnet that may connect to this one (shared-to user): `tailscale status` hides it.
		"nodekey:c": { HostName: "stranger", DNSName: "stranger.other-tailnet.ts.net.", TailscaleIPs: ["100.70.0.9"], Online: true, ShareeNode: true },
		"nodekey:d": { HostName: "v6only", DNSName: "v6only.tail1234.ts.net.", TailscaleIPs: ["fd7a:115c:a1e0::4"], Online: true },
		"nodekey:e": { HostName: "build\u001b[31m-box", DNSName: "build-box.tail1234.ts.net.", TailscaleIPs: ["100.64.0.5"], Online: true },
	},
};

test("tailscale status: only the online devices of this tailnet with an IPv4 address, named without control characters", () => {
	assert.deepEqual(parseTailscaleStatus(JSON.stringify(STATUS)), {
		self: "100.64.0.1",
		peers: [
			{ name: "build[31m-box", dnsName: "build-box.tail1234.ts.net", ipv4: "100.64.0.5" },
			{ name: "workbox", dnsName: "workbox.tail1234.ts.net", ipv4: "100.64.0.2" },
		],
	});
	assert.deepEqual(parseTailscaleStatus(JSON.stringify({ ...STATUS, Peer: undefined })), { self: "100.64.0.1", peers: [] });
});

// #3664 W6 T12 (S11): a host name could reorder or hide what the picker shows.
test("tailscale status: device names drop bidi and zero-width characters", () => {
	const peer = { HostName: "work\u202ebox\u200b\u2066\ufeff", DNSName: "workbox.tail1234.ts.net.", TailscaleIPs: ["100.64.0.2"], Online: true };
	assert.deepEqual(parseTailscaleStatus(JSON.stringify({ ...STATUS, Peer: { "nodekey:a": peer } }))?.peers, [{ name: "workbox", dnsName: "workbox.tail1234.ts.net", ipv4: "100.64.0.2" }]);
});

test("tailscale status: not running, logged out or unreadable output counts as no Tailscale", () => {
	for (const state of ["Stopped", "NeedsLogin", "Starting", undefined]) {
		assert.equal(parseTailscaleStatus(JSON.stringify({ ...STATUS, BackendState: state })), undefined, String(state));
	}
	for (const text of ["", "not json", "[]", "null", "{\"BackendState\":\"Running\",\"Self\":7}"]) {
		assert.equal(parseTailscaleStatus(text), undefined, text);
	}
});

const unixOnly = { skip: process.platform === "win32" ? "fake tailscale binaries are shell scripts" : false };

function fakeTailscale(body: string): string {
	const path = join(tempDir(), "tailscale");
	writeFileSync(path, `#!/bin/sh\n${body}\n`);
	chmodSync(path, 0o700);
	return path;
}

test("reading tailscale runs `status --json` and parses its answer", unixOnly, async () => {
	const fixture = join(tempDir(), "status.json");
	writeFileSync(fixture, JSON.stringify(STATUS));
	const command = fakeTailscale(`[ "$1 $2 $#" = "status --json 2" ] || exit 3\ncat '${fixture}'`);
	assert.deepEqual((await readIntercomTailnet({ command }))?.peers.map((peer) => peer.name), ["build[31m-box", "workbox"]);
});

test("reading tailscale: a missing binary, a failing one or one that hangs past the timeout is no Tailscale", unixOnly, async () => {
	assert.equal(await readIntercomTailnet({ command: join(tempDir(), "no-such-tailscale") }), undefined);
	assert.equal(await readIntercomTailnet({ command: fakeTailscale("echo 'failed to connect to local tailscaled' >&2\nexit 1") }), undefined);
	const started = Date.now();
	assert.equal(await readIntercomTailnet({ command: fakeTailscale("exec sleep 10"), timeoutMs: 200 }), undefined);
	assert.ok(Date.now() - started < 5_000, "the hung binary was not waited for");
});

/** Machine B (or an impostor): a real daemon on 127.0.0.1 with its own TLS identity, and a pairing waiting. */
async function daemonWithPairing(name?: string) {
	const root = tempDir();
	const agentHome = join(root, "agent"), configHome = join(root, "config");
	const socket = await intercomDaemonSocket(agentHome);
	cleanups.push(() => rmSync(dirname(socket), { recursive: true, force: true }));
	const daemon = await startIntercomDaemon({ agentHome, configHome, host: "127.0.0.1", port: 0, ...(name === undefined ? {} : { name }) });
	cleanups.push(() => daemon.close());
	const pairing = daemon.pairing.start();
	return { daemon, pairing };
}

const theme = { fg: (_color: string, value: string) => value };
/** A's or B's dialogs, answered from a script; every title (and input placeholder) is recorded. */
function scriptedUi(script: { pick?: (options: string[]) => string | undefined; inputs?: Array<string | undefined>; code?: string; onWords?: () => void }) {
	const titles: string[] = [];
	const lists: string[][] = [];
	const ui = {
		select: async (title: string, options: string[]) => {
			titles.push(title);
			if (title.includes("Do these words match")) {
				script.onWords?.();
				return options[0];
			}
			if (title.startsWith("Pairing code:")) return options[0];
			lists.push(options);
			return script.pick?.(options);
		},
		input: async (title: string, placeholder?: string) => { titles.push(`${title} | ${placeholder ?? ""}`); return script.inputs?.shift(); },
		custom: async (factory: (...args: unknown[]) => unknown) => {
			let result: unknown;
			const component = await factory({ requestRender() {} }, theme, {}, (value: unknown) => { result = value; }) as { handleInput(data: string): void };
			for (const char of script.code ?? "") component.handleInput(char);
			component.handleInput("\r");
			return result;
		},
		notify: () => {},
	};
	return { ui: ui as unknown as IntercomPairUi, titles, lists };
}

const tailnetWith = (devices: IntercomTailnet["peers"], self?: string) => async (): Promise<IntercomTailnet> => ({ ...(self ? { self } : {}), peers: devices });
const OWN_DEVICE = (ipv4: string) => ({ name: "workbox", dnsName: "workbox.tail1234.ts.net", ipv4 });

test("A on Tailscale picks B from its tailnet, gives only the port, and links after B's proof and both confirmations", async () => {
	const b = await daemonWithPairing();
	const agentHome = join(tempDir(), "agent-a");
	const { ui, titles, lists } = scriptedUi({
		pick: (options) => options.find((option) => option.startsWith("workbox")),
		inputs: [String(b.daemon.port), ""],
		code: b.pairing.code,
		onWords: () => b.daemon.pairing.confirm(b.pairing.id),
	});
	const outcome = await runIntercomLinkFlow({ agentHome, ui, tailnet: tailnetWith([OWN_DEVICE("127.0.0.1"), { name: "nas", ipv4: "100.64.0.9" }]) });
	assert.deepEqual(outcome, { status: "linked", text: "Linked to workbox." });
	assert.deepEqual(lists[0], ["workbox  127.0.0.1  (workbox.tail1234.ts.net)", "nas  100.64.0.9", "Type an address"]);
	assert.match(titles[0]!, /^Machine to link, from your Tailscale devices/);
	// Each default is in the title too: Pi's input dialog does not show the placeholder.
	assert.equal(titles[1], `Intercom port on workbox, shown on its pairing screen (Enter for ${INTERCOM_DEFAULT_PORT}) | Enter keeps ${INTERCOM_DEFAULT_PORT}`);
	assert.equal(titles[2], `Name for 127.0.0.1:${b.daemon.port} on this machine (Enter for workbox) | Enter keeps workbox`);
	const read = readIntercomPeers(agentHome);
	assert.equal(read.status, "valid");
	const [peer] = read.status === "valid" ? read.config.peers : [];
	assert.deepEqual({ ...peer, token: "" }, { name: "workbox", host: "127.0.0.1", port: b.daemon.port, tlsFingerprint: b.daemon.fingerprint, token: "" });
});

test("a listed device that is not B fails B's proof: A sends no code, stores nothing, and both pairings stay waiting", async () => {
	const b = await daemonWithPairing();
	const impostor = await daemonWithPairing();
	const agentHome = join(tempDir(), "agent-a");
	const { ui } = scriptedUi({ pick: (options) => options[0], inputs: [String(impostor.daemon.port), ""], code: b.pairing.code });
	const outcome = await runIntercomLinkFlow({ agentHome, ui, tailnet: tailnetWith([OWN_DEVICE("127.0.0.1")]) });
	assert.equal(outcome.status, "unverified");
	assert.deepEqual(readIntercomPeers(agentHome), { status: "missing" });
	assert.equal(b.daemon.pairing.status(b.pairing.id)?.state, "waiting");
	assert.equal(impostor.daemon.pairing.status(impostor.pairing.id)?.state, "waiting", "the impostor never received a code to redeem");
	assert.deepEqual(impostor.daemon.auth.listDevices(), []);
});

test("A without Tailscale, with no online device, or choosing to type, is asked for the address as before", async () => {
	for (const tailnet of [undefined, async () => undefined, tailnetWith([])]) {
		const { ui, titles } = scriptedUi({ inputs: [undefined] });
		assert.deepEqual(await runIntercomLinkFlow({ agentHome: join(tempDir(), "agent-a"), ui, tailnet }), { status: "cancelled", text: "Pairing cancelled; nothing was saved." });
		assert.deepEqual(titles, ["Address of the machine to link, as host:port, shown on its pairing screen | shown on its pairing screen"]);
	}
	const { ui, titles } = scriptedUi({ pick: (options) => options.at(-1), inputs: ["nonsense"] });
	assert.equal((await runIntercomLinkFlow({ agentHome: join(tempDir(), "agent-a"), ui, tailnet: tailnetWith([OWN_DEVICE("100.64.0.2")]) })).text, "the address must be <host:port>");
	assert.equal(titles[1], "Address of the machine to link, as host:port, shown on its pairing screen | shown on its pairing screen");
});

test("A given an address does not read Tailscale; a dismissed device list or port cancels", async () => {
	let read = 0;
	const counted = async () => { read += 1; return { peers: [OWN_DEVICE("100.64.0.2")] }; };
	const given = scriptedUi({ inputs: [undefined] });
	assert.equal((await runIntercomLinkFlow({ agentHome: join(tempDir(), "agent-a"), ui: given.ui, address: "127.0.0.1:1", tailnet: counted })).status, "cancelled");
	assert.equal(read, 0);
	for (const script of [{ pick: () => undefined }, { pick: (options: string[]) => options[0], inputs: [undefined] }]) {
		const { ui } = scriptedUi(script);
		assert.equal((await runIntercomLinkFlow({ agentHome: join(tempDir(), "agent-a"), ui, tailnet: counted })).status, "cancelled");
	}
	const { ui } = scriptedUi({ pick: (options) => options[0], inputs: ["0"] });
	assert.equal((await runIntercomLinkFlow({ agentHome: join(tempDir(), "agent-a"), ui, tailnet: counted })).text, "the address must be <host:port> with a host name or IP address and a port from 1 to 65535");
});

test("A cannot reach B's address: the failure keeps its prefix, hints at serving, the firewall and the tailnet ACL, and stores nothing", async () => {
	const free = createServer();
	await new Promise<void>((resolve) => free.listen(0, "127.0.0.1", resolve));
	const port = (free.address() as { port: number }).port;
	await new Promise<void>((resolve) => free.close(() => resolve()));
	const agentHome = join(tempDir(), "agent-a");
	const { ui, titles } = scriptedUi({ inputs: ["workbox"], code: "ABCD-EFGH" });
	assert.deepEqual(await runIntercomLinkFlow({ agentHome, ui, address: `127.0.0.1:${port}` }), {
		status: "failed",
		text: `Pairing failed: peer-127-0-0-1 could not be reached; check that it is serving intercom and that its firewall and, on Tailscale, the tailnet ACL allow TCP port ${port}.`,
	});
	assert.deepEqual(readIntercomPeers(agentHome), { status: "missing" });
	assert.deepEqual(titles, [], "B's name comes with its answer, so the name is asked only once B answered");
});

// #3664 W6 T16 (S15): B answers the redeem with its own machine name, and A's name prompt offers it instead of a
// name made from the address; the owner may still type another.
test("A's name prompt defaults to the name B sends, and the owner may still type another", async () => {
	for (const [typed, stored] of [["", "tars"], [" devbox ", "devbox"]] as const) {
		const b = await daemonWithPairing("tars");
		const agentHome = join(tempDir(), "agent-a");
		const { ui, titles } = scriptedUi({ inputs: [typed], code: b.pairing.code, onWords: () => b.daemon.pairing.confirm(b.pairing.id) });
		assert.deepEqual(await runIntercomLinkFlow({ agentHome, ui, address: `127.0.0.1:${b.daemon.port}` }), { status: "linked", text: `Linked to ${stored}.` });
		assert.equal(titles[0], `Name for 127.0.0.1:${b.daemon.port} on this machine (Enter for tars) | Enter keeps tars`);
		assert.match(titles[1]!, new RegExp(`^Do these words match the screen of ${stored}\\?`));
		const read = readIntercomPeers(agentHome);
		assert.deepEqual(read.status === "valid" && read.config.peers.map((peer) => [peer.name, peer.tlsFingerprint]), [[stored, b.daemon.fingerprint]]);
	}
});

// #3664 W6 T16 (S15): the name crosses the network, so A takes it only when it is a plain peer name.
test("a name B sends that is not a plain peer name is ignored: A offers the name it offered before", async () => {
	for (const hostile of ["../etc", "tars\u001b[31m", "tars\u202e", "\u200btars", "two words", "n".repeat(33), "", 42]) {
		const b = await daemonWithPairing(hostile as string);
		const agentHome = join(tempDir(), "agent-a");
		const { ui, titles } = scriptedUi({ inputs: [""], code: b.pairing.code, onWords: () => b.daemon.pairing.confirm(b.pairing.id) });
		assert.deepEqual(await runIntercomLinkFlow({ agentHome, ui, address: `127.0.0.1:${b.daemon.port}` }), { status: "linked", text: "Linked to peer-127-0-0-1." }, JSON.stringify(hostile));
		assert.equal(titles[0], "Name for 127.0.0.1:" + b.daemon.port + " on this machine (Enter for peer-127-0-0-1) | Enter keeps peer-127-0-0-1");
		const read = readIntercomPeers(agentHome);
		assert.deepEqual(read.status === "valid" && read.config.peers.map((peer) => peer.name), ["peer-127-0-0-1"]);
	}
});

// #3664 W6 T16: the name is asked once B answered; a name that is not a plain peer name is asked again, and a dismissed
// prompt ends the pairing on both machines with nothing saved.
test("A asks again for a name that is not a plain peer name, and a dismissed name prompt rejects the pairing", async () => {
	const b = await daemonWithPairing("tars");
	const agentHome = join(tempDir(), "agent-a");
	const { ui, titles } = scriptedUi({ inputs: ["two words", "devbox"], code: b.pairing.code, onWords: () => b.daemon.pairing.confirm(b.pairing.id) });
	assert.deepEqual(await runIntercomLinkFlow({ agentHome, ui, address: `127.0.0.1:${b.daemon.port}` }), { status: "linked", text: "Linked to devbox." });
	assert.equal(titles[1], `Use 1-32 letters, digits, dots, dashes, or underscores. Name for 127.0.0.1:${b.daemon.port} on this machine (Enter for tars) | Enter keeps tars`);

	const again = await daemonWithPairing("tars");
	const other = join(tempDir(), "agent-a");
	const dismissed = scriptedUi({ inputs: [undefined], code: again.pairing.code });
	assert.deepEqual(await runIntercomLinkFlow({ agentHome: other, ui: dismissed.ui, address: `127.0.0.1:${again.daemon.port}` }), { status: "cancelled", text: "Pairing cancelled; nothing was saved." });
	assert.deepEqual(readIntercomPeers(other), { status: "missing" });
	assert.equal(again.daemon.pairing.status(again.pairing.id)?.state, "rejected", "B hears that A ended the pairing");
	assert.deepEqual(again.daemon.auth.listDevices(), []);
});

/** B with no daemon yet: `serve` records the address and starts a real daemon on loopback, as the spawned one would. */
async function bWithoutDaemon() {
	const root = tempDir();
	const agentHome = join(root, "agent-b"), configHome = join(root, "config-b");
	const socketPath = await intercomDaemonSocket(agentHome);
	cleanups.push(() => rmSync(dirname(socketPath), { recursive: true, force: true }));
	const served: string[] = [];
	const serve = (address: string) => {
		served.push(address);
		void startIntercomDaemon({ agentHome, configHome, host: "127.0.0.1", port: 0, socketPath }).then((daemon) => cleanups.push(() => daemon.close()));
	};
	return { socketPath, served, serve };
}

test("B on Tailscale serves on its tailnet address and the default port when its owner presses Enter", async () => {
	const b = await bWithoutDaemon();
	const { ui, titles } = scriptedUi({ inputs: [""] });
	const outcome = await runIntercomPairFlow({ socketPath: b.socketPath, ui, serve: b.serve, tailnet: tailnetWith([], "100.64.0.1") });
	assert.deepEqual(b.served, [`100.64.0.1:${INTERCOM_DEFAULT_PORT}`]);
	// The title carries the default: Pi's input dialog does not show the placeholder.
	assert.equal(titles[0], `Intercom is not serving on this machine. Address to serve on, as host:port (Enter for 100.64.0.1:${INTERCOM_DEFAULT_PORT}, this machine's Tailscale address); if the other machine is not on your tailnet, type this machine's LAN address | Enter keeps 100.64.0.1:${INTERCOM_DEFAULT_PORT}, this machine's Tailscale address`);
	assert.match(titles[1]!, /^Pairing code: /);
	assert.equal(outcome.status, "cancelled");
});

test("B without Tailscale keeps asking for the address: Enter cancels and starts nothing", async () => {
	for (const tailnet of [undefined, async () => undefined, tailnetWith([OWN_DEVICE("100.64.0.2")])]) {
		const b = await bWithoutDaemon();
		const { ui, titles } = scriptedUi({ inputs: [""] });
		assert.deepEqual(await runIntercomPairFlow({ socketPath: b.socketPath, ui, serve: b.serve, tailnet }), { status: "cancelled", text: "Pairing cancelled; nothing was saved." });
		assert.deepEqual(b.served, []);
		assert.deepEqual(titles, ["Intercom is not serving on this machine. Address to serve on, as host:port; if the other machine is not on your tailnet, type this machine's LAN address | this machine's Tailscale or LAN address and a free port"]);
	}
});
