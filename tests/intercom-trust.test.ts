import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { runIntercom } from "../lib/intercom-cli.ts";
import { intercomDevicesFile, startIntercomDaemon } from "../lib/intercom-daemon.ts";
import { connectIntercomLocal } from "../lib/intercom-local-ipc.ts";
import { intercomPeersPath, readIntercomPeers, type IntercomPeer } from "../lib/intercom-peers.ts";
import { sendRemoteIntercomMessage } from "../lib/intercom-remote-send.ts";
import { createIntercomSession } from "../lib/intercom-session.ts";

// S36: a machine the person trusts wakes the agent. Trust lives in the credential's own record
// (messages in) and in the peer entry (messages out), so linking again starts untrusted.

const FP = "A".repeat(43);

function machine(t: TestContext) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "gi-trust-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const agentHome = join(root, "agent"), configHome = join(root, "config");
	const env = { GENTLE_PI_AGENT_HOME: agentHome, GENTLE_PI_CONFIG_HOME: configHome };
	const run = (...argv: string[]) => {
		let stdout = "", stderr = "";
		const code = runIntercom({ argv, env, stdin: () => "gss_fixture_token\n", stdout: (text) => { stdout += text; }, stderr: (text) => { stderr += text; } });
		return { code, stdout, stderr };
	};
	const json = (...argv: string[]) => JSON.parse(run(...argv, "--json").stdout);
	const link = () => json("link", "tars", "192.0.2.10:8443", "--token", "-", "--fingerprint", FP);
	const trusted = () => ({ in: json("devices").devices.map((d: { trusted: boolean }) => d.trusted), out: json("peers").peers.map((p: { trusted: boolean }) => p.trusted) });
	return { root, agentHome, configHome, devicesFile: intercomDevicesFile(configHome), run, json, link, trusted };
}

test("trust is off by default, set and lifted by name in both directions, shown in the listings, and repeatable", (t) => {
	const m = machine(t);
	const { device } = m.json("pair", "--for", "tars");
	m.link();
	assert.deepEqual(m.trusted(), { in: [false], out: [false] });
	assert.doesNotMatch(m.run("devices").stdout + m.run("peers").stdout, /trusted/);
	for (let i = 0; i < 2; i += 1) assert.deepEqual(m.run("trust", "tars", "--json"), { code: 0, stdout: `{"name":"tars","trusted":true,"credential":"${device.id}","peer":"tars"}\n`, stderr: "" });
	assert.deepEqual(m.trusted(), { in: [true], out: [true] });
	assert.match(m.run("devices").stdout, /last used never {2}trusted\n$/);
	assert.match(m.run("peers").stdout, / {2}trusted\n$/);
	assert.doesNotMatch(m.run("trust", "tars").stdout + m.run("devices", "--json").stdout, /gss_|[0-9a-f]{64}/);
	for (let i = 0; i < 2; i += 1) assert.deepEqual(m.run("untrust", "tars", "--json"), { code: 0, stdout: `{"name":"tars","trusted":false,"credential":"${device.id}","peer":"tars"}\n`, stderr: "" });
	assert.deepEqual(m.trusted(), { in: [false], out: [false] });
	assert.match(m.run("untrust", "tars").stdout, /^tars is no longer trusted\. Its messages wait to be read, those already waiting included\. Messages to it ask again, unless it is on your tailnet\.\n$/);
	assert.deepEqual(m.json("trust", device.id), { name: "tars", trusted: true, credential: device.id, peer: null }, "an id names the credential alone");
});

test("a machine linked again starts untrusted, whichever end is renewed", (t) => {
	const m = machine(t);
	m.json("pair", "--for", "tars"); m.link(); m.json("trust", "tars");
	m.link();
	assert.deepEqual(m.trusted(), { in: [true], out: [false] });
	m.json("pair", "--for", "tars", "--replace");
	assert.deepEqual(m.trusted(), { in: [false], out: [false] });
	m.json("trust", "tars"); m.json("revoke", "tars"); m.json("unlink", "tars");
	m.json("pair", "--for", "tars"); m.link();
	assert.deepEqual(m.trusted(), { in: [false], out: [false] });
	m.json("trust", "tars"); m.json("pair", "--for", "other");
	assert.deepEqual(m.trusted(), { in: [true, false], out: [true] }, "another pairing keeps it");
});

test("trust refuses an unknown machine and a store it cannot read, changing nothing", (t) => {
	const m = machine(t);
	assert.deepEqual(m.run("trust", "tars"), { code: 1, stdout: "", stderr: `gentle-shell intercom: no intercom credential or linked peer named "tars"\n` });
	assert.equal(m.run("trust").code, 2);
	m.json("pair", "--for", "tars"); m.link();
	const peers = readFileSync(intercomPeersPath(m.agentHome), "utf8");
	writeFileSync(m.devicesFile, "{broken");
	assert.equal(m.run("trust", "tars").code, 1);
	assert.equal(readFileSync(m.devicesFile, "utf8"), "{broken");
	assert.equal(readFileSync(intercomPeersPath(m.agentHome), "utf8"), peers, "neither half is trusted when one cannot be");
});

test("untrust lifts the inbound trust first and always; by id it also finds the peer of that name; the output says which half changed", (t) => {
	const m = machine(t);
	const { device } = m.json("pair", "--for", "tars");
	m.link(); m.json("trust", "tars");
	assert.deepEqual(m.json("untrust", device.id), { name: "tars", trusted: false, credential: device.id, peer: "tars" });
	assert.deepEqual(m.trusted(), { in: [false], out: [false] });

	m.json("trust", "tars");
	const store = readFileSync(intercomPeersPath(m.agentHome), "utf8");
	writeFileSync(intercomPeersPath(m.agentHome), "{broken");
	for (const target of ["tars", device.id]) {
		m.json("devices");
		assert.deepEqual(m.run("untrust", target, "--json"), { code: 1, stdout: "", stderr: `gentle-shell intercom: the credential tars (${device.id}) is no longer trusted, but the linked peer was not changed: intercom peers file is not valid JSON\n` });
		assert.deepEqual(m.json("devices").devices.map((d: { trusted: boolean }) => d.trusted), [false]);
	}
	assert.deepEqual(m.run("untrust", "nobody"), { code: 1, stdout: "", stderr: "gentle-shell intercom: intercom peers file is not valid JSON\n" });
	writeFileSync(intercomPeersPath(m.agentHome), store);
	assert.deepEqual(m.trusted(), { in: [false], out: [true] }, "run again, it finishes");
	assert.equal(m.run("untrust", "tars").code, 0);
	assert.deepEqual(m.trusted(), { in: [false], out: [false] });

	m.json("revoke", "tars");
	assert.equal(m.run("untrust", "tars").stdout, "tars is no longer trusted. It holds no credential here. Messages to it ask again, unless it is on your tailnet.\n");
	m.json("pair", "--for", "tars"); m.json("unlink", "tars");
	assert.equal(m.run("untrust", "tars").stdout, "tars is no longer trusted. Its messages wait to be read, those already waiting included. No linked peer has that name.\n");
});

test("only the exact value true is trust; an older store without the field is untrusted and stays valid", (t) => {
	const m = machine(t);
	m.json("pair", "--for", "tars"); m.link();
	const devices = JSON.parse(readFileSync(m.devicesFile, "utf8")), peers = JSON.parse(readFileSync(intercomPeersPath(m.agentHome), "utf8"));
	assert.equal("trusted" in devices.devices[0] || "trusted" in peers.peers[0], false);
	for (const value of ["true", 1, {}, null]) {
		devices.devices[0].trusted = value; peers.peers[0].trusted = value;
		writeFileSync(m.devicesFile, JSON.stringify(devices)); writeFileSync(intercomPeersPath(m.agentHome), JSON.stringify(peers));
		assert.deepEqual(m.trusted(), { in: [false], out: [false] }, JSON.stringify(value));
		assert.equal(readIntercomPeers(m.agentHome).status, "valid");
	}
});

describe("trusted messages in the daemon", { skip: process.platform === "win32" && "the intercom local socket is unix-only" }, () => {
	async function served(t: TestContext) {
		const m = machine(t), socketPath = join(m.root, "i.sock");
		const daemon = await startIntercomDaemon({ agentHome: m.agentHome, configHome: m.configHome, host: "127.0.0.1", port: 0, socketPath });
		t.after(() => daemon.close());
		const credential = (name: string) => {
			const { token, device } = m.json("pair", "--for", name);
			const peer: IntercomPeer = { name: "here", host: "127.0.0.1", port: daemon.port, tlsFingerprint: daemon.fingerprint, token };
			return { id: device.id as string, send: async (text: string) => (await sendRemoteIntercomMessage({ peer, to: "act-1", text })).status };
		};
		const tars = credential("tars"), other = credential("other");
		const signals: unknown[] = [];
		const client = await connectIntercomLocal(socketPath, { onTrusted: (signal) => signals.push(signal) });
		t.after(() => client.close());
		assert.deepEqual(await client.register("act-1", "Backend", true), { ok: true });
		// A round trip after a send: whatever the daemon wrote before it has arrived.
		const settled = async () => { const answer = await client.count("act-1"); assert.ok(answer.ok); return answer.count; };
		const take = async (from: string, max = 8) => { const answer = await client.drain("act-1", { max, maxBytes: 16_000 }, from); assert.ok(answer.ok, JSON.stringify(answer)); return answer; };
		const texts = async (from: string) => (await take(from)).messages.map((message) => message.text);
		return { m, client, signals, tars, other, settled, take, texts, socketPath };
	}

	test("only a trusted sender is signalled, without its text, and only its own messages are handed over", async (t) => {
		const { m, client, signals, tars, other, settled, take, texts } = await served(t);
		await tars.send("before trust");
		assert.equal(await settled(), 1);
		assert.deepEqual([signals, await texts(tars.id)], [[], []], "untrusted: no signal, and it cannot be taken");
		m.json("trust", "tars");
		await other.send("other 1"); await tars.send("tars 1"); await other.send("other 2");
		assert.equal(await settled(), 4);
		assert.deepEqual(signals, [{ from: "tars", fromId: tars.id }]);
		assert.deepEqual(await texts(other.id), []);
		const taken = await take(tars.id, 1);
		assert.deepEqual(taken.messages.map(({ id, ...message }) => [typeof id, message]), [["string", { from: "tars", fromId: tars.id, text: "before trust" }]]);
		assert.deepEqual((await take(tars.id)).messages, taken.messages, "held until its ack");
		await client.ack("act-1", taken.batch!);
		const second = await take(tars.id);
		assert.deepEqual(second.messages.map((message) => message.text), ["tars 1"]);
		await client.ack("act-1", second.batch!);
		const rest = await client.drain("act-1");
		assert.deepEqual(rest.ok && rest.messages.map((message) => message.text), ["other 1", "other 2"], "the untrusted ones keep waiting, in order");
	});

	test("a batch held from one sender never hides another trusted sender's messages, and both are still handed over", async (t) => {
		const { m, client, tars, other, settled, take, texts } = await served(t);
		m.json("trust", "tars"); m.json("trust", "other");
		await tars.send("tars 1"); await tars.send("tars 2"); await other.send("other 1");
		const first = await take(tars.id, 1);
		await client.ack("act-1", first.batch!);
		const held = await take(other.id, 1);
		assert.deepEqual(held.messages.map((message) => message.text), ["other 1"]);
		const second = await take(tars.id, 1);
		assert.deepEqual(second.messages.map((message) => message.text), ["tars 2"], "while other's batch awaits its ack");
		assert.equal(await settled(), 2, "both held batches still count");
		m.json("untrust", "other");
		assert.deepEqual(await texts(other.id), []);
		assert.deepEqual((await take(tars.id, 1)).messages, second.messages, "a held sender losing its trust blocks nobody");
		await client.ack("act-1", second.batch!);
		const rest = await client.drain("act-1", { max: 8, maxBytes: 16_000 });
		assert.deepEqual(rest.ok && rest.messages.map((message) => message.text), ["other 1"], "it waits for intercom_read");
		assert.deepEqual(await client.ack("act-1", held.batch!), { ok: true });
		assert.equal(await settled(), 0);
	});

	test("a batch held for intercom_read is never handed over as trusted", async (t) => {
		const { m, client, tars, other, texts } = await served(t);
		m.json("trust", "tars");
		await other.send("other 1"); await tars.send("tars 1");
		assert.ok((await client.drain("act-1")).ok);
		assert.deepEqual(await texts(tars.id), []);
	});

	test("lifting trust or the credential, or a store that cannot be read, stops waiting messages at once", async (t) => {
		const { m, client, signals, tars, settled, take, texts } = await served(t);
		m.json("trust", "tars"); await tars.send("one"); await settled();
		assert.equal((await take(tars.id)).messages.length, 1);
		m.json("untrust", "tars");
		assert.deepEqual(await texts(tars.id), [], "even a batch already held is refused");
		assert.equal(await settled(), 1, "it waits like any untrusted message");
		await tars.send("two"); await settled();
		assert.equal(signals.length, 1);
		m.json("trust", "tars");
		const store = readFileSync(m.devicesFile, "utf8");
		writeFileSync(m.devicesFile, "{broken");
		assert.deepEqual(await texts(tars.id), [], "unreadable: nothing is handed over");
		writeFileSync(m.devicesFile, store);
		m.json("revoke", "tars");
		assert.deepEqual(await texts(tars.id), []);
		assert.equal(await settled(), 0, "a revoked sender's messages are gone");
		assert.equal(await tars.send("three"), "unauthorized");
	});

	test("a drain that names a sender without its limits is refused, never answered with everybody's messages", async (t) => {
		const { client, other, settled } = await served(t);
		await other.send("other 1");
		assert.deepEqual(await client.drain("act-1", undefined, other.id), { ok: false, error: "from needs max and maxBytes" });
		assert.equal(await settled(), 1);
	});

	test("take reports a lost daemon, and an unanswered one as later until the limit", async (t) => {
		const m = machine(t), socketPath = join(m.root, "s.sock");
		let answering = true;
		const server = createServer((socket) => socket.setEncoding("utf8").on("data", (chunk: string) => {
			for (const line of chunk.split("\n").filter(Boolean)) if (answering) socket.write(`${JSON.stringify({ id: JSON.parse(line).id, ok: true })}\n`);
		}));
		await new Promise<void>((resolve) => server.listen(socketPath, resolve));
		t.after(() => server.close());
		const session = createIntercomSession(async () => socketPath, "gentle-shell intercom serve", { onTrusted: () => {} });
		await session.command("on Backend");
		answering = false;
		const take = () => session.take("dev_a", 1, () => true);
		assert.deepEqual([await take(), session.isOn(), await take(), await take(), session.isOn(), await take()], ["later", true, "later", "lost", false, "none"]);
	});

	test("a session that did not ask to be woken gets no signal, and an ended opt-in takes nothing", async (t) => {
		const { m, client, signals, tars, settled, socketPath } = await served(t);
		m.json("trust", "tars");
		await client.unregister("act-1");
		assert.equal(await tars.send("gone"), "inactive");
		await client.register("act-1", "Backend");
		await tars.send("quiet"); await settled();
		assert.deepEqual(signals, []);
		await client.unregister("act-1");

		let woken = 0;
		const session = createIntercomSession(async () => socketPath, "gentle-shell intercom serve", { onTrusted: () => { woken += 1; } });
		await session.command("on Backend");
		await session.command("off");
		assert.equal(await session.take(tars.id, 8, () => { throw new Error("nothing to hand over"); }), "none");
		assert.equal(woken, 0);
	});
});
