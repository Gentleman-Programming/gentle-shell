import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { intercomPeersPath, readIntercomPeers, writeIntercomPeers, type IntercomPeersConfig } from "../lib/intercom-peers.ts";

// LAN intercom peer configuration: explicit machine aliases, the credential token
// received from pairing, and the sessions that opted in. No network, no discovery.

function agentHome(t: test.TestContext): string {
	const home = mkdtempSync(join(tmpdir(), "gentle-intercom-peers-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	return home;
}

const WORKBOX = { name: "workbox", host: "192.0.2.10", port: 8443, tlsFingerprint: "A".repeat(43), token: "gss_pairing_secret_workbox" };
const TARS = { name: "tars", host: "tars.lan", port: 9443, token: "gss_pairing_secret_tars" };

test("peer config is owner-only under the agent home and round-trips peers, credentials, and opt-in sessions", (t) => {
	const home = agentHome(t);
	const path = intercomPeersPath(home);
	assert.equal(path, join(home, "gentle-agents", "intercom-peers.json"));
	assert.deepEqual(readIntercomPeers(home), { status: "missing" });

	const config: IntercomPeersConfig = {
		peers: [WORKBOX, TARS],
		exposed: [{ sessionId: "session-backend", alias: "Backend" }],
	};
	assert.equal(writeIntercomPeers(home, config), path);
	if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o777, 0o600);
	assert.deepEqual(readIntercomPeers(home), { status: "valid", config });
	assert.deepEqual(readdirSync(dirname(path)), ["intercom-peers.json"], "no temporary file is left behind");
	assert.equal(JSON.parse(readFileSync(path, "utf8")).peers[0].token, WORKBOX.token, "the pairing token is stored for the peer");
});

test("duplicate peer names are rejected before the stored config changes", (t) => {
	const home = agentHome(t);
	const path = intercomPeersPath(home);
	writeIntercomPeers(home, { peers: [WORKBOX], exposed: [] });
	const before = readFileSync(path, "utf8");

	assert.throws(
		() => writeIntercomPeers(home, { peers: [WORKBOX, { ...TARS, name: "WORKBOX" }], exposed: [] }),
		(error: Error) => {
			assert.match(error.message, /duplicate peer name/);
			assert.ok(!error.message.includes(WORKBOX.token), "the token is not part of the error");
			return true;
		},
	);
	assert.equal(readFileSync(path, "utf8"), before, "the rejected write changed nothing");
});

test("malformed JSON is rejected safely and never echoes the file contents", (t) => {
	const home = agentHome(t);
	const path = intercomPeersPath(home);
	mkdirSync(dirname(path), { recursive: true });
	const secret = "gss_pairing_secret_in_broken_file";
	writeFileSync(path, `{"peers":[{"name":"workbox","token":"${secret}"`);

	const result = readIntercomPeers(home);
	assert.equal(result.status, "invalid");
	if (result.status !== "invalid") return;
	assert.match(result.reason, /not valid JSON/);
	assert.ok(!result.reason.includes(secret), "the token is not part of the error");
	assert.ok(!result.reason.includes("workbox"), "no file content is echoed");
});

test("unsafe names, malformed peers, and duplicate opt-in aliases are rejected with token-free errors", (t) => {
	const home = agentHome(t);
	const invalid: unknown[] = [
		{ peers: [{ ...WORKBOX, name: "workbox / Backend" }], exposed: [] },
		{ peers: [{ ...WORKBOX, host: " " }], exposed: [] },
		{ peers: [{ ...WORKBOX, host: "192.0.2.10\u0000" }], exposed: [] },
		{ peers: [{ ...WORKBOX, port: 0 }], exposed: [] },
		{ peers: [{ ...WORKBOX, tlsFingerprint: "short" }], exposed: [] },
		{ peers: [{ ...WORKBOX, token: "" }], exposed: [] },
		{ peers: [WORKBOX], exposed: [{ sessionId: "s1", alias: "Backend" }, { sessionId: "s2", alias: "Backend" }] },
		{ peers: [WORKBOX], exposed: [{ sessionId: "s1", alias: "A" }, { sessionId: "s1", alias: "B" }] },
	];

	for (const config of invalid) {
		assert.throws(
			() => writeIntercomPeers(home, config as IntercomPeersConfig),
			(error: Error) => {
				assert.ok(!error.message.includes(WORKBOX.token), "the token is not part of the error");
				return true;
			},
		);
	}
	assert.deepEqual(readIntercomPeers(home), { status: "missing" }, "nothing was written");
});

test("a peer host with a character that changes a URL authority is rejected, while names and IP literals are kept", (t) => {
	const home = agentHome(t);
	const authorityChanging = [
		"evil@192.0.2.10",
		"192.0.2.10:9999",
		"tars.lan:8443",
		"[::1]",
		"[192.0.2.10",
		"192.0.2.10]",
		"tars.lan\\evil",
		"tars.lan?x=1",
		"tars.lan#frag",
		"::1:8443:evil",
	];
	for (const host of authorityChanging) {
		assert.throws(
			() => writeIntercomPeers(home, { peers: [{ ...WORKBOX, host }], exposed: [] }),
			(error: Error) => {
				assert.match(error.message, /host must be a host name or IP address without a scheme/, host);
				assert.ok(!error.message.includes(WORKBOX.token), "the token is not part of the error");
				return true;
			},
			host,
		);
	}
	assert.deepEqual(readIntercomPeers(home), { status: "missing" }, "nothing was written");

	for (const host of ["192.0.2.10", "tars.lan", "localhost", "::1", "fe80::1"]) {
		const config: IntercomPeersConfig = { peers: [{ ...WORKBOX, host }], exposed: [] };
		writeIntercomPeers(home, config);
		assert.deepEqual(readIntercomPeers(home), { status: "valid", config }, host);
	}
});

test("a relative agent home is refused so peer tokens cannot land in a repository", () => {
	assert.throws(() => intercomPeersPath("relative/agent-home"), /absolute path/);
	assert.throws(() => readIntercomPeers("relative/agent-home"), /absolute path/);
	assert.throws(() => writeIntercomPeers("relative/agent-home", { peers: [WORKBOX], exposed: [] }), /absolute path/);
});
