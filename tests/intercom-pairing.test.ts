import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer as createHttpsServer, request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, test, type TestContext } from "node:test";
import { INTERCOM_PAIRING_ROUTES, INTERCOM_ROUTES, startIntercomBridge } from "../lib/intercom-bridge.ts";
import { runIntercom } from "../lib/intercom-cli.ts";
import { createIntercomPairings, INTERCOM_PAIRING_TTL_MS, intercomDaemonPaths, intercomDaemonSocket, intercomPairingWords, startIntercomDaemon } from "../lib/intercom-daemon.ts";
import { connectIntercomLocal } from "../lib/intercom-local-ipc.ts";
import { startIntercomLink } from "../lib/intercom-pairing.ts";
import { readIntercomPeers, type IntercomPeer } from "../lib/intercom-peers.ts";
import { listRemoteIntercomActivations } from "../lib/intercom-remote-list.ts";
import { requestPeer } from "../lib/intercom-remote-send.ts";
import { ServeAuth } from "../lib/serve-auth.ts";
import { certificateFingerprint, createSelfSignedCertificate, loadOrCreateServeTls } from "../lib/serve-tls.ts";

// Agent-driven intercom pairing (#3664 W6 T1; S2, S4, S5, S6): B starts a pairing on its
// daemon, A connects with B's address and code only, checks B's pair proof against the
// certificate it saw, redeems, and both sides show the same three words. The credential
// stays pending on B and the peer is not written on A until both owners confirm.

const cleanups: Array<() => unknown> = [];
after(async () => { for (const fn of cleanups.reverse()) await fn(); });

function tempDir(): string {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "gentle-intercom-pairing-")));
	cleanups.push(() => rmSync(root, { recursive: true, force: true }));
	return root;
}

/** Machine B: a real daemon on 127.0.0.1, an ephemeral port, homes in a fresh temp dir. */
async function machineB(name?: string) {
	const root = tempDir();
	const agentHome = join(root, "agent-b"), configHome = join(root, "config-b");
	const socket = await intercomDaemonSocket(agentHome);
	cleanups.push(() => rmSync(dirname(socket), { recursive: true, force: true }));
	const daemon = await startIntercomDaemon({ agentHome, configHome, host: "127.0.0.1", port: 0, ...(name === undefined ? {} : { name }) });
	cleanups.push(() => daemon.close());
	return { daemon, agentHome, configHome, socket };
}

/** Machine A: only an agent home, where a confirmed link is written. */
function machineA() {
	return join(tempDir(), "agent-a");
}

const linkInput = (agentHome: string, port: number, code: string) => ({ agentHome, name: "workbox", host: "127.0.0.1", port, code, holder: "laptop" });
const noPeers = (agentHome: string) => assert.deepEqual(readIntercomPeers(agentHome), { status: "missing" }, "A wrote no peer");

/** A raw request to B's bridge over TLS pinned to its fingerprint, as a client that skips the library would send it. */
async function call(port: number, fingerprint: string, method: "GET" | "POST", path: string, options: { token?: string; body?: unknown } = {}) {
	const peer: IntercomPeer = { name: "b", host: "127.0.0.1", port, tlsFingerprint: fingerprint, token: options.token ?? "" };
	const answer = await requestPeer(peer, { method, path, body: options.body === undefined ? undefined : JSON.stringify(options.body), timeoutMs: 5_000, deadlineMs: 5_000, answerBytes: 64 * 1024 });
	assert.ok(!("status" in answer), `B answered ${path}`);
	return { status: answer.statusCode, body: JSON.parse(answer.body) as Record<string, unknown> };
}

const errorOf = (answer: { status: number; body: Record<string, unknown> }) => [answer.status, (answer.body.error as { code?: string } | undefined)?.code];

/** A redeem as A sends it: the code with a commitment to A's fresh nonce; B answers the pending token and its own nonce. */
async function rawRedeem(port: number, fingerprint: string, code: string) {
	const nonceA = randomBytes(32);
	const answer = await call(port, fingerprint, "POST", INTERCOM_PAIRING_ROUTES.redeem, { body: { code, name: "raw", commitment: createHash("sha256").update(nonceA).digest("base64url") } });
	assert.equal(answer.status, 200, JSON.stringify(answer.body));
	const token = answer.body.token as string;
	assert.equal(typeof token, "string");
	const nonceB = Buffer.from(String(answer.body.nonce), "base64url");
	assert.equal(nonceB.length, 32, "B answers a 32-byte nonce");
	return { token, nonceA, nonceB };
}

/** A reveals the nonce it committed to, with its pending token. */
const reveal = (port: number, fingerprint: string, token: string, nonce: Buffer) => call(port, fingerprint, "POST", INTERCOM_PAIRING_ROUTES.reveal, { token, body: { nonce: nonce.toString("base64url") } });

describe("intercom pairing", { skip: process.platform === "win32" && "the intercom local socket is unix-only" }, () => {
	test("both owners confirm: A links B with the code alone, the words match, and A can list B's activations", async () => {
		const b = await machineB();
		const aHome = machineA();
		const started = b.daemon.pairing.start();
		assert.match(started.code, /^[0-9A-Z]{4}-[0-9A-Z]{4}$/);
		const ttl = started.expiresAt - Date.now();
		assert.ok(ttl > INTERCOM_PAIRING_TTL_MS - 5_000 && ttl <= INTERCOM_PAIRING_TTL_MS, "the code lives 10 minutes (S5)");
		assert.equal(INTERCOM_PAIRING_TTL_MS, 10 * 60_000);
		assert.deepEqual(b.daemon.pairing.status(started.id), { id: started.id, state: "waiting", expiresAt: started.expiresAt });

		// Typed in lower case with a space: the code is normalized as serve-auth does.
		const link = await startIntercomLink(linkInput(aHome, b.daemon.port, started.code.toLowerCase().replace("-", " ")));
		assert.equal(link.status, "confirming");
		if (link.status !== "confirming") return;
		assert.equal(link.fingerprint, b.daemon.fingerprint, "A learned B's fingerprint from the handshake, proven by the code");
		assert.equal(link.words.length, 3);
		assert.equal("token" in link, false, "the token never leaves the library");
		const onB = b.daemon.pairing.status(started.id);
		assert.equal(onB?.state, "confirming");
		assert.equal(onB?.requester, "laptop");
		assert.deepEqual(onB?.words, link.words, "both screens show the same three words");
		assert.deepEqual(b.daemon.auth.listDevices(), [], "the credential is pending, not issued");
		noPeers(aHome);

		// A's owner confirms first; A's request waits on B until B's owner decides.
		const outcome = link.confirm();
		await new Promise((resolve) => setTimeout(resolve, 250));
		noPeers(aHome);
		assert.deepEqual(b.daemon.auth.listDevices(), [], "still pending while B's owner has not confirmed");
		assert.equal(b.daemon.pairing.confirm(started.id)?.state, "active");
		assert.deepEqual(await outcome, { status: "linked", name: "workbox", replaced: false });
		assert.equal(b.daemon.pairing.status(started.id)?.state, "active");
		const devices = b.daemon.auth.listDevices();
		assert.deepEqual(devices.map((d) => [d.name, d.scopes]), [["laptop", ["intercom"]]], "an intercom-only credential, active once both confirmed");

		const read = readIntercomPeers(aHome);
		assert.equal(read.status, "valid");
		if (read.status !== "valid") return;
		const [peer] = read.config.peers;
		assert.deepEqual({ ...peer, token: "" }, { name: "workbox", host: "127.0.0.1", port: b.daemon.port, tlsFingerprint: b.daemon.fingerprint, token: "" });
		const client = await connectIntercomLocal(b.socket);
		cleanups.push(() => client.close());
		assert.deepEqual(await client.register("act-1", "Backend"), { ok: true });
		assert.deepEqual(await listRemoteIntercomActivations(peer!), { status: "ok", activations: [{ activationId: "act-1", alias: "Backend" }], skipped: 0 });

		const again = await startIntercomLink({ ...linkInput(machineA(), b.daemon.port, started.code) });
		assert.equal(again.status, "unverified", "the code is single use");
	});

	test("pairing the same machine again revokes the credential it held, as pair --replace does, so trust by its name works; a rejected one revokes nothing", async () => {
		const b = await machineB();
		const aHome = machineA();
		const pair = async (decide: "confirm" | "reject") => {
			const started = b.daemon.pairing.start();
			const link = await startIntercomLink(linkInput(aHome, b.daemon.port, started.code));
			assert.ok(link.status === "confirming", link.status);
			const replaces = b.daemon.pairing.status(started.id)?.replaces;
			const outcome = decide === "confirm" ? link.confirm() : undefined;
			b.daemon.pairing[decide](started.id);
			await (outcome ?? link.reject());
			return { replaces, ended: b.daemon.pairing.status(started.id) };
		};
		assert.equal((await pair("confirm")).replaces, undefined, "nothing to replace the first time");
		const [first] = b.daemon.auth.listDevices();
		const other = b.daemon.auth.redeem(b.daemon.auth.mintPairingCode(["intercom"]).code, "desk");
		assert.ok(!("error" in other));

		assert.equal((await pair("reject")).replaces, true, "B's owner is told before deciding");
		assert.deepEqual(b.daemon.auth.listDevices().map((d) => d.id), [first!.id, other.device.id], "a rejected pairing revokes nothing");

		const again = await pair("confirm");
		assert.deepEqual([again.replaces, again.ended?.state], [true, "active"]);
		const devices = b.daemon.auth.listDevices();
		assert.deepEqual(devices.map((d) => d.name), ["desk", "laptop"]);
		assert.ok(devices.every((d) => d.id !== first!.id));
		const [peer] = (readIntercomPeers(aHome) as { config: { peers: IntercomPeer[] } }).config.peers;
		assert.equal((await listRemoteIntercomActivations(peer!)).status, "ok", "the new credential works");
	});

	test("the words come from the code, B's fingerprint and both nonces: equal for both sides, different for another certificate or nonce", () => {
		const one = createSelfSignedCertificate({ commonName: "b", dnsNames: [], ips: ["127.0.0.1"] });
		const two = createSelfSignedCertificate({ commonName: "m", dnsNames: [], ips: ["127.0.0.1"] });
		const fp = certificateFingerprint;
		const nonceA = Buffer.alloc(32, 1), nonceB = Buffer.alloc(32, 2);
		const words = intercomPairingWords("ABCD-EFGH", fp(one.der), nonceA, nonceB);
		assert.equal(words.length, 3);
		assert.ok(words.every((word) => /^[a-z]+$/.test(word)));
		assert.deepEqual(intercomPairingWords("abcd efgh", fp(one.der), nonceA, nonceB), words, "the typed form does not matter");
		assert.notDeepEqual(intercomPairingWords("ABCD-EFGH", fp(two.der), nonceA, nonceB), words, "a man in the middle's certificate gives other words");
		assert.notDeepEqual(intercomPairingWords("ABCD-EFGJ", fp(one.der), nonceA, nonceB), words);
		// S9: with the code and the certificate fixed, each side's fresh nonce changes the words.
		assert.notDeepEqual(intercomPairingWords("ABCD-EFGH", fp(one.der), Buffer.alloc(32, 3), nonceB), words, "another nonce from A gives other words");
		assert.notDeepEqual(intercomPairingWords("ABCD-EFGH", fp(one.der), nonceA, Buffer.alloc(32, 3)), words, "another nonce from B gives other words");
	});

	test("S9: a reveal that does not match A's commitment ends the pairing: no words, nothing activated, the token stays dead", async () => {
		const b = await machineB();
		const { port, fingerprint } = b.daemon;
		const started = b.daemon.pairing.start();
		assert.deepEqual(errorOf(await call(port, fingerprint, "POST", INTERCOM_PAIRING_ROUTES.redeem, { body: { code: started.code, name: "raw" } })), [400, "invalid_commitment"]);
		assert.equal(b.daemon.pairing.status(started.id)?.state, "waiting", "a redeem without a commitment spends no code");
		const { token, nonceA } = await rawRedeem(port, fingerprint, started.code);
		const other = Buffer.from(nonceA);
		other[0] ^= 1;
		assert.deepEqual(errorOf(await reveal(port, fingerprint, token, other)), [409, "rejected"]);
		assert.equal(b.daemon.pairing.status(started.id)?.state, "rejected");
		assert.equal(b.daemon.pairing.status(started.id)?.words, undefined, "B never showed words");
		assert.equal(b.daemon.pairing.confirm(started.id)?.state, "rejected", "B's owner can no longer confirm");
		assert.deepEqual(errorOf(await reveal(port, fingerprint, token, nonceA)), [409, "rejected"], "the right nonce comes too late");
		assert.deepEqual(errorOf(await call(port, fingerprint, "POST", INTERCOM_PAIRING_ROUTES.confirm, { token })), [409, "rejected"]);
		assert.equal(b.daemon.auth.authenticate(token), undefined);
		assert.deepEqual(b.daemon.auth.listDevices(), [], "nothing was saved");
	});

	test("S9: before A's reveal B shows no words and takes no confirm from either owner; A's confirm without it ends the pairing", async () => {
		const b = await machineB();
		const { port, fingerprint } = b.daemon;
		const first = b.daemon.pairing.start();
		const redeemed = await rawRedeem(port, fingerprint, first.code);
		const unrevealed = { id: first.id, state: "waiting", expiresAt: first.expiresAt };
		assert.deepEqual(b.daemon.pairing.status(first.id), unrevealed, "no words before the reveal");
		assert.deepEqual(b.daemon.pairing.confirm(first.id), unrevealed, "nothing to confirm yet");
		assert.deepEqual(await reveal(port, fingerprint, redeemed.token, redeemed.nonceA), { status: 200, body: { status: "revealed" } });
		const shown = b.daemon.pairing.status(first.id);
		assert.deepEqual([shown?.state, shown?.requester, shown?.words?.length], ["confirming", "raw", 3]);
		const held = call(port, fingerprint, "POST", INTERCOM_PAIRING_ROUTES.confirm, { token: redeemed.token });
		await new Promise((resolve) => setTimeout(resolve, 150));
		assert.equal(b.daemon.pairing.status(first.id)?.state, "confirming", "the owner's early confirm was not recorded");
		assert.equal(b.daemon.auth.authenticate(redeemed.token), undefined);
		assert.equal(b.daemon.pairing.confirm(first.id)?.state, "active");
		assert.deepEqual(await held, { status: 200, body: { status: "active" } });

		const second = b.daemon.pairing.start();
		const early = await rawRedeem(port, fingerprint, second.code);
		assert.deepEqual(errorOf(await call(port, fingerprint, "POST", INTERCOM_PAIRING_ROUTES.confirm, { token: early.token })), [409, "rejected"]);
		assert.equal(b.daemon.pairing.status(second.id)?.state, "rejected");
		assert.equal(b.daemon.auth.authenticate(early.token), undefined);
		assert.deepEqual(b.daemon.auth.listDevices().map((device) => device.name), ["raw"], "only the revealed pairing issued a credential");
	});

	// #3664 W6 T16 (S15): B's own name travels with the redeem answer, outside the words, and is only a suggestion to A.
	test("S15: B answers the redeem with its machine name; A offers it, stores the name its owner chose, and the words are unchanged", async () => {
		const b = await machineB("tars");
		const started = b.daemon.pairing.start();
		const raw = await call(b.daemon.port, b.daemon.fingerprint, "POST", INTERCOM_PAIRING_ROUTES.proof, { body: { nonce: randomBytes(32).toString("base64url") } });
		assert.deepEqual(Object.keys(raw.body), ["proofs"], "the proof, which answers without the code, carries no name");
		const answered = await call(b.daemon.port, b.daemon.fingerprint, "POST", INTERCOM_PAIRING_ROUTES.redeem, { body: { code: started.code, name: "raw", commitment: createHash("sha256").update(randomBytes(32)).digest("base64url") } });
		assert.deepEqual([answered.status, Object.keys(answered.body).sort(), answered.body.name], [200, ["name", "nonce", "token"], "tars"]);

		const second = b.daemon.pairing.start();
		const aHome = machineA();
		const link = await startIntercomLink(linkInput(aHome, b.daemon.port, second.code));
		assert.equal(link.status, "confirming");
		if (link.status !== "confirming") return;
		assert.equal(link.peerName, "tars");
		assert.deepEqual(b.daemon.pairing.status(second.id)?.words, link.words, "both screens still show the same words");
		const outcome = link.confirm("devbox");
		b.daemon.pairing.confirm(second.id);
		assert.deepEqual(await outcome, { status: "linked", name: "devbox", replaced: false });
		const read = readIntercomPeers(aHome);
		assert.deepEqual(read.status === "valid" && read.config.peers.map((peer) => peer.name), ["devbox"]);

		const unnamed = await machineB();
		const third = unnamed.daemon.pairing.start();
		const plain = await startIntercomLink(linkInput(machineA(), unnamed.daemon.port, third.code));
		assert.equal(plain.status === "confirming" && plain.peerName, undefined, "a daemon given no name answers none");
		if (plain.status === "confirming") await plain.reject();
	});

	test("S15: a name A's owner chose that is not a plain peer name ends the pairing before B is asked to confirm; nothing is stored", async () => {
		const b = await machineB("tars");
		const started = b.daemon.pairing.start();
		const aHome = machineA();
		const link = await startIntercomLink(linkInput(aHome, b.daemon.port, started.code));
		assert.equal(link.status, "confirming");
		if (link.status !== "confirming") return;
		assert.deepEqual(await link.confirm("two words"), { status: "failed", message: "peer 1 name must be 1-32 letters, digits, dots, dashes, or underscores" });
		assert.equal(b.daemon.pairing.status(started.id)?.state, "rejected");
		assert.deepEqual(b.daemon.auth.listDevices(), []);
		noPeers(aHome);
	});

	test("S2: a redeemed credential authenticates nothing until both owners confirmed", async () => {
		const b = await machineB();
		const { port, fingerprint } = b.daemon;
		const started = b.daemon.pairing.start();
		const { token, nonceA } = await rawRedeem(port, fingerprint, started.code);
		assert.equal((await reveal(port, fingerprint, token, nonceA)).status, 200);
		assert.equal(b.daemon.auth.authenticate(token), undefined, "redeemed: pending");
		assert.equal(b.daemon.pairing.confirm(started.id)?.state, "confirming", "the owner's confirm alone");
		assert.equal(b.daemon.auth.authenticate(token), undefined, "still dead after the owner's confirm alone");
		assert.deepEqual(await call(port, fingerprint, "POST", INTERCOM_PAIRING_ROUTES.confirm, { token }), { status: 200, body: { status: "active" } });
		assert.equal(b.daemon.pairing.status(started.id)?.state, "active");
		assert.equal(b.daemon.auth.authenticate(token)?.name, "raw", "active once the holder confirmed too");
	});

	test("S11: a pairing whose code later pairings evicted reports expired, not waiting", async () => {
		const b = await machineB();
		const started = Array.from({ length: 17 }, () => b.daemon.pairing.start());
		assert.equal(b.daemon.pairing.status(started[0]!.id)?.state, "expired", "serve-auth keeps 16 live codes");
		assert.equal(b.daemon.pairing.status(started[1]!.id)?.state, "waiting");
		assert.equal(b.daemon.pairing.status(started[16]!.id)?.state, "waiting");
	});

	test("a machine with no code waiting, or a release without pairing, is named as such and not as a wrong code", async () => {
		// v5.5.0 answers its unknown pairing route with the same 401 as a machine where no code waits.
		const b = await machineB();
		const aHome = machineA();
		const proof = await call(b.daemon.port, b.daemon.fingerprint, "POST", INTERCOM_PAIRING_ROUTES.proof, { body: {} });
		assert.deepEqual([proof.status, (proof.body.error as { code: string }).code], [401, "unauthorized"]);
		const link = await startIntercomLink(linkInput(aHome, b.daemon.port, "0000-0000"));
		assert.equal(link.status, "unverified");
		assert.match("message" in link ? link.message : "", / has no pairing code waiting: the code was used or expired, or its gentle-shell is too old to pair this way\. Start a new pairing there, or update it or link manually$/);
		noPeers(aHome);
	});

	test("a relay with another certificate fails the pair proof: A aborts before redeeming and nothing is written", async () => {
		const b = await machineB();
		const aHome = machineA();
		const started = b.daemon.pairing.start();
		const relay = await mitmRelay(b.daemon.port);
		const link = await startIntercomLink(linkInput(aHome, relay.port, started.code));
		assert.equal(link.status, "unverified");
		assert.ok(relay.paths.includes(INTERCOM_PAIRING_ROUTES.proof), "A asked for the proof through the relay");
		assert.equal(relay.paths.includes(INTERCOM_PAIRING_ROUTES.redeem), false, "A never sent the code to redeem");
		assert.equal(b.daemon.pairing.status(started.id)?.state, "waiting", "the code was not spent");
		assert.deepEqual(b.daemon.auth.listDevices(), []);
		noPeers(aHome);

		const direct = await startIntercomLink(linkInput(aHome, b.daemon.port, started.code));
		assert.equal(direct.status, "confirming", "the owner can still pair directly");
		if (direct.status === "confirming") await direct.reject();
	});

	test("B's owner rejects: A's confirm reports it, A writes nothing and B issues nothing", async () => {
		const b = await machineB();
		const aHome = machineA();
		const started = b.daemon.pairing.start();
		const link = await startIntercomLink(linkInput(aHome, b.daemon.port, started.code));
		assert.equal(link.status, "confirming");
		if (link.status !== "confirming") return;
		assert.equal(b.daemon.pairing.reject(started.id)?.state, "rejected");
		assert.deepEqual(await link.confirm(), { status: "rejected" });
		assert.deepEqual(b.daemon.auth.listDevices(), []);
		noPeers(aHome);
	});

	test("a pending token lists and sends nothing, before and after B's owner confirms, and is gone once A rejects", async () => {
		const b = await machineB();
		const { port, fingerprint } = b.daemon;
		const started = b.daemon.pairing.start();
		const { token, nonceA } = await rawRedeem(port, fingerprint, started.code);
		assert.equal((await reveal(port, fingerprint, token, nonceA)).status, 200);
		const list = () => call(port, fingerprint, "GET", INTERCOM_ROUTES.list, { token });
		assert.equal((await list()).status, 401, "pending: no list");
		assert.equal((await call(port, fingerprint, "POST", INTERCOM_ROUTES.send, { token, body: { to: "act-1", text: "hi" } })).status, 401, "pending: no send");
		assert.equal(b.daemon.pairing.confirm(started.id)?.state, "confirming", "B's owner confirmed; A has not");
		assert.equal((await list()).status, 401, "still pending until A confirms");
		assert.deepEqual(await call(port, fingerprint, "POST", INTERCOM_PAIRING_ROUTES.reject, { token }), { status: 200, body: { status: "rejected" } });
		assert.equal(b.daemon.pairing.status(started.id)?.state, "rejected");
		assert.equal((await list()).status, 401);
		const late = await call(port, fingerprint, "POST", INTERCOM_PAIRING_ROUTES.confirm, { token });
		assert.deepEqual([late.status, (late.body.error as { code: string }).code], [409, "rejected"], "a rejected pairing cannot be confirmed later");
		assert.equal((await call(port, fingerprint, "POST", INTERCOM_PAIRING_ROUTES.reject, { token })).status, 401, "an ended pairing is no pairing route");
		assert.deepEqual(b.daemon.auth.listDevices(), []);
	});

	test("A's owner rejects after B's owner confirmed: B's credential never becomes active", async () => {
		const b = await machineB();
		const aHome = machineA();
		const started = b.daemon.pairing.start();
		const link = await startIntercomLink(linkInput(aHome, b.daemon.port, started.code));
		assert.equal(link.status, "confirming");
		if (link.status !== "confirming") return;
		assert.equal(b.daemon.pairing.confirm(started.id)?.state, "confirming");
		await link.reject();
		assert.equal(b.daemon.pairing.status(started.id)?.state, "rejected");
		assert.deepEqual(b.daemon.auth.listDevices(), []);
		noPeers(aHome);
	});

	test("an expired code no longer pairs, and a pairing that expires while confirming leaves nothing on either side", async (t) => {
		const fixture = await clockedB(t);
		const aHome = machineA();
		const first = fixture.pairings.start();
		fixture.advance(INTERCOM_PAIRING_TTL_MS);
		assert.equal(fixture.pairings.status(first.id)?.state, "expired");
		assert.equal((await startIntercomLink(linkInput(aHome, fixture.port, first.code))).status, "unverified");

		const second = fixture.pairings.start();
		const link = await startIntercomLink(linkInput(aHome, fixture.port, second.code));
		assert.equal(link.status, "confirming");
		if (link.status !== "confirming") return;
		assert.equal(fixture.pairings.confirm(second.id)?.state, "confirming");
		fixture.advance(INTERCOM_PAIRING_TTL_MS);
		assert.equal(fixture.pairings.status(second.id)?.state, "expired");
		assert.deepEqual(await link.confirm(), { status: "expired" });
		assert.deepEqual(fixture.auth.listDevices(), []);
		noPeers(aHome);
	});

	test("wrong codes count against serve-auth's limit; past it the live code is burned", async () => {
		const b = await machineB();
		const { port, fingerprint } = b.daemon;
		const started = b.daemon.pairing.start();
		const wrong = started.code.startsWith("0") ? "1111-1111" : "0000-0000";
		const commitment = createHash("sha256").update(randomBytes(32)).digest("base64url");
		assert.equal((await startIntercomLink(linkInput(machineA(), port, wrong))).status, "unverified", "A's proof check rejects a wrong code before it is sent");
		for (let attempt = 0; attempt < 10; attempt += 1) {
			const answer = await call(port, fingerprint, "POST", INTERCOM_PAIRING_ROUTES.redeem, { body: { code: wrong, name: "guess", commitment } });
			assert.deepEqual([answer.status, (answer.body.error as { code: string }).code], [401, "invalid_code"]);
		}
		const limited = await call(port, fingerprint, "POST", INTERCOM_PAIRING_ROUTES.redeem, { body: { code: started.code, name: "guess", commitment } });
		assert.deepEqual([limited.status, (limited.body.error as { code: string }).code], [429, "rate_limited"]);
		assert.equal(b.daemon.pairing.status(started.id)?.state, "burned");
		assert.equal((await startIntercomLink(linkInput(machineA(), port, started.code))).status, "unverified", "the burned code is gone");
		assert.deepEqual(b.daemon.auth.listDevices(), []);
	});

	test("outside a pairing the bridge answers the pairing routes like any unknown route: 401 without a token", async () => {
		const b = await machineB();
		for (const path of Object.values(INTERCOM_PAIRING_ROUTES)) {
			assert.equal((await call(b.daemon.port, b.daemon.fingerprint, "POST", path, { body: {} })).status, 401, path);
		}
	});

	test("S6: the CLI pair and link path still works unchanged against the daemon", async () => {
		const b = await machineB();
		const aHome = machineA();
		const run = (env: Record<string, string>, argv: string[], stdin = "") => {
			let stdout = "", stderr = "";
			const code = runIntercom({ argv, env, stdin: () => stdin, stdout: (text) => { stdout += text; }, stderr: (text) => { stderr += text; } });
			return { code, stdout, stderr };
		};
		const paired = run({ GENTLE_PI_AGENT_HOME: b.agentHome, GENTLE_PI_CONFIG_HOME: b.configHome }, ["pair", "--for", "laptop", "--json"]);
		assert.deepEqual([paired.code, paired.stderr], [0, ""]);
		const { token, fingerprint } = JSON.parse(paired.stdout);
		assert.equal(fingerprint, b.daemon.fingerprint);
		const linked = run({ GENTLE_PI_AGENT_HOME: aHome, GENTLE_PI_CONFIG_HOME: join(dirname(aHome), "config-a") }, ["link", "workbox", `127.0.0.1:${b.daemon.port}`, "--token", "-", "--fingerprint", fingerprint], `${token}\n`);
		assert.deepEqual(linked, { code: 0, stdout: `Linked peer workbox at 127.0.0.1:${b.daemon.port}.\n`, stderr: "" });
		const read = readIntercomPeers(aHome);
		assert.equal(read.status, "valid");
		if (read.status !== "valid") return;
		assert.deepEqual(await listRemoteIntercomActivations(read.config.peers[0]!), { status: "ok", activations: [], skipped: 0 });
	});
});

// #3664 W6 T2a (S1, S5, D1): a session runs B's pairing over the daemon's owner-only local socket. The pairing belongs
// to the connection that started it and ends as expired when that connection closes.
describe("intercom pairing over the local socket", { skip: process.platform === "win32" && "the intercom local socket is unix-only" }, () => {
	test("a session starts a pairing, sees A's words once A redeemed, and both confirmations link A", async () => {
		const b = await machineB();
		const aHome = machineA();
		const session = await connectIntercomLocal(b.socket);
		cleanups.push(() => session.close());
		const started = await session.pairStart();
		assert.ok(started.ok, JSON.stringify(started));
		if (!started.ok) return;
		assert.match(started.code, /^[0-9A-Z]{4}-[0-9A-Z]{4}$/);
		assert.deepEqual([started.host, started.port], ["127.0.0.1", b.daemon.port], "the address the other machine dials");
		assert.deepEqual(await session.pairStatus(started.pairing), { ok: true, status: { id: started.pairing, state: "waiting", expiresAt: started.expiresAt } });

		const link = await startIntercomLink(linkInput(aHome, b.daemon.port, started.code));
		assert.equal(link.status, "confirming");
		if (link.status !== "confirming") return;
		assert.deepEqual(await session.pairStatus(started.pairing), { ok: true, status: { id: started.pairing, state: "confirming", expiresAt: started.expiresAt, requester: "laptop", words: link.words } });
		const outcome = link.confirm();
		await new Promise((resolve) => setTimeout(resolve, 100));
		const confirmed = await session.pairConfirm(started.pairing);
		assert.ok(confirmed.ok);
		assert.deepEqual(await outcome, { status: "linked", name: "workbox", replaced: false });
		const ended = await session.pairStatus(started.pairing);
		assert.equal(ended.ok && ended.status.state, "active");
		assert.deepEqual(b.daemon.auth.listDevices().map((d) => d.name), ["laptop"]);
	});

	test("only the starting connection sees or decides its pairing, a reject ends it, and closing the connection expires it", async () => {
		const b = await machineB();
		const owner = await connectIntercomLocal(b.socket);
		const other = await connectIntercomLocal(b.socket);
		cleanups.push(() => other.close());
		const first = await owner.pairStart();
		assert.ok(first.ok);
		if (!first.ok) return;
		const notYours = { ok: false, error: "no pairing with that id was started on this connection" };
		assert.deepEqual(await other.pairStatus(first.pairing), notYours);
		assert.deepEqual(await other.pairConfirm(first.pairing), notYours);
		assert.deepEqual(await other.pairReject(first.pairing), notYours);
		assert.equal(b.daemon.pairing.status(first.pairing)?.state, "waiting");

		const rejected = await owner.pairReject(first.pairing);
		assert.deepEqual(rejected.ok && rejected.status.state, "rejected");
		assert.equal((await startIntercomLink(linkInput(machineA(), b.daemon.port, first.code))).status, "unverified", "a rejected code no longer pairs");

		const second = await owner.pairStart();
		assert.ok(second.ok);
		if (!second.ok) return;
		await owner.close();
		assert.equal(b.daemon.pairing.status(second.pairing)?.state, "expired", "the owner's connection closed");
		assert.equal((await startIntercomLink(linkInput(machineA(), b.daemon.port, second.code))).status, "unverified");
		assert.deepEqual(b.daemon.auth.listDevices(), []);
	});

	test("a malformed pairing request is refused and changes nothing", async () => {
		const b = await machineB();
		const answers = await rawLines(b.socket, [
			{ op: "pair-status", id: 1 },
			{ op: "pair-confirm", pairing: "x".repeat(65), id: 2 },
			{ op: "pair-start", pairing: "extra", id: 3 },
		]);
		assert.deepEqual(answers, [
			{ ok: false, error: "pairing must be the id pair-start returned", id: 1 },
			{ ok: false, error: "pairing must be the id pair-start returned", id: 2 },
			{ ok: false, error: "pair-start takes no pairing", id: 3 },
		]);
		assert.equal(b.daemon.pairing.endpoint.waiting(), false, "no pairing was started");
	});

	test("while-sessions: the daemon goes idle after the grace period with no session connected, never while one is", async () => {
		const root = tempDir();
		const agentHome = join(root, "agent");
		const socket = await intercomDaemonSocket(agentHome);
		cleanups.push(() => rmSync(dirname(socket), { recursive: true, force: true }));
		const daemon = await startIntercomDaemon({ agentHome, configHome: join(root, "config"), host: "127.0.0.1", port: 0, whileSessions: { graceMs: 150 } });
		cleanups.push(() => daemon.close());
		let idle = false;
		void daemon.idle?.then(() => { idle = true; });
		assert.ok(daemon.idle, "a while-sessions daemon reports when it goes idle");
		const session = await connectIntercomLocal(socket);
		await new Promise((resolve) => setTimeout(resolve, 400));
		assert.equal(idle, false, "a connected session keeps it serving");
		await session.close();
		await daemon.idle;
		assert.equal(idle, true);

		const plain = await machineB();
		assert.equal(plain.daemon.idle, undefined, "without the option the daemon never goes idle");
	});

	// S13: a serve a session started stops when its pairing flow moves it to another address; a serve its owner started does not.
	test("stop: a while-sessions daemon stops through its own idle path when asked; a plain daemon refuses and keeps serving", async () => {
		const root = tempDir();
		const agentHome = join(root, "agent");
		const socket = await intercomDaemonSocket(agentHome);
		cleanups.push(() => rmSync(dirname(socket), { recursive: true, force: true }));
		const daemon = await startIntercomDaemon({ agentHome, configHome: join(root, "config"), host: "127.0.0.1", port: 0, whileSessions: { graceMs: 60_000 } });
		cleanups.push(() => daemon.close());
		let idle = false;
		void daemon.idle?.then(() => { idle = true; });
		const session = await connectIntercomLocal(socket);
		assert.deepEqual(await session.stop(), { ok: true });
		await daemon.idle;
		assert.equal(idle, true, "a connected session no longer keeps it serving once it was asked to stop");
		await session.close();

		const plain = await machineB();
		const owner = await connectIntercomLocal(plain.socket);
		assert.deepEqual(await owner.stop(), { ok: false, error: "this intercom daemon was not started by a session; stop `gentle-shell intercom serve` where it runs" });
		assert.equal((await owner.pairStart()).ok, true, "the plain daemon still serves");
		await owner.close();
	});

	test("while-sessions: with no session ever connecting the daemon goes idle once the grace period passed", async () => {
		const root = tempDir();
		const agentHome = join(root, "agent");
		const socket = await intercomDaemonSocket(agentHome);
		cleanups.push(() => rmSync(dirname(socket), { recursive: true, force: true }));
		// The grace period starts inside the start call, so it is timed from before it.
		const began = Date.now();
		const daemon = await startIntercomDaemon({ agentHome, configHome: join(root, "config"), host: "127.0.0.1", port: 0, whileSessions: { graceMs: 100 } });
		cleanups.push(() => daemon.close());
		await daemon.idle;
		assert.ok(Date.now() - began >= 90);
	});
});

/** Request lines written raw to the local socket, and the answers to each. */
async function rawLines(socket: string, requests: object[]): Promise<unknown[]> {
	const { createConnection } = await import("node:net");
	const connection = createConnection(socket);
	const answers: unknown[] = [];
	let buffer = "";
	const { promise, resolve } = Promise.withResolvers<void>();
	connection.setEncoding("utf8").on("data", (chunk: string) => {
		buffer += chunk;
		const lines = buffer.split("\n");
		buffer = lines.pop() ?? "";
		for (const line of lines) answers.push(JSON.parse(line));
		if (answers.length === requests.length) resolve();
	});
	connection.write(requests.map((request) => `${JSON.stringify(request)}\n`).join(""));
	await promise;
	connection.destroy();
	return answers;
}

/** A TLS relay with its own certificate that forwards every request to B and records the paths it saw. */
async function mitmRelay(targetPort: number) {
	const own = createSelfSignedCertificate({ commonName: "relay", dnsNames: ["localhost"], ips: ["127.0.0.1"] });
	const paths: string[] = [];
	const server = createHttpsServer({ key: own.keyPem, cert: own.certPem }, (req, res) => {
		paths.push((req.url ?? "").split("?")[0]);
		const upstream = httpsRequest({ host: "127.0.0.1", port: targetPort, method: req.method, path: req.url, headers: req.headers, rejectUnauthorized: false }, (answer) => {
			res.writeHead(answer.statusCode ?? 502, answer.headers);
			answer.pipe(res);
		});
		upstream.on("error", () => res.destroy());
		req.pipe(upstream);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	cleanups.push(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
	const address = server.address();
	return { port: typeof address === "object" && address ? address.port : 0, paths };
}

/** B's pairing and bridge composed as the daemon does, on a clock the test moves. */
async function clockedB(t: TestContext) {
	const root = tempDir();
	let now = Date.now();
	const paths = intercomDaemonPaths(join(root, "config"));
	const tls = loadOrCreateServeTls(paths.serveDir, { commonName: "gentle-shell intercom", dnsNames: ["localhost"], ips: ["127.0.0.1"] });
	const auth = new ServeAuth({ devicesFile: paths.devicesFile, adminToken: "unused-admin-token", now: () => now, limits: { pairingCodeTtlMs: INTERCOM_PAIRING_TTL_MS } });
	const pairings = createIntercomPairings({ auth: () => auth, fingerprint: tls.fingerprint, now: () => now });
	const bridge = await startIntercomBridge({
		host: "127.0.0.1", port: 0, auth, tls: { certPem: tls.certPem, keyPem: tls.keyPem },
		inbox: { admit: () => "inactive" }, list: async () => [], pairing: pairings.endpoint,
	});
	t.after(async () => { pairings.close(); await bridge.close(); });
	return { port: bridge.port, auth, pairings, advance: (ms: number) => { now += ms; } };
}
