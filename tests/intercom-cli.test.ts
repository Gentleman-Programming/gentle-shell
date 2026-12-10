import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { intercomDevicesFile, intercomTlsDir, readTokenLine, runIntercom } from "../lib/intercom-cli.ts";
import { intercomPeersPath, readIntercomPeers, writeIntercomPeers } from "../lib/intercom-peers.ts";
import { ServeAuth } from "../lib/serve-auth.ts";
import { loadOrCreateServeTls } from "../lib/serve-tls.ts";

// `gentle-shell intercom pair|link|unlink|peers|devices|revoke` (#3664 T11/H-B, S1, S4):
// offline pairing, peer config and the issued credentials. Every case runs through runIntercom with homes in a fresh temp dir.

const FP = "A".repeat(43);
const TOKEN = "gss_secret_token_for_cli_tests";

function homes(t: test.TestContext) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "gentle-intercom-cli-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const agentHome = join(root, "agent");
	const configHome = join(root, "config");
	return { root, agentHome, configHome, env: { GENTLE_PI_AGENT_HOME: agentHome, GENTLE_PI_CONFIG_HOME: configHome } };
}

function run(env: Record<string, string>, argv: string[], stdin = "") {
	let stdout = "";
	let stderr = "";
	const code = runIntercom({ argv, env, stdin: () => stdin, stdout: (text) => { stdout += text; }, stderr: (text) => { stderr += text; } });
	return { code, stdout, stderr };
}

test("pair --json issues an intercom-only credential the devices file accepts, with this host's fingerprint", (t) => {
	const { configHome, env } = homes(t);
	const result = run(env, ["pair", "--name", "workbox", "--json"]);
	assert.equal(result.code, 0);
	assert.equal(result.stderr, "");
	assert.ok(result.stdout.endsWith("}\n") && result.stdout.split("\n").length === 2, "one JSON line");
	const output = JSON.parse(result.stdout);
	assert.deepEqual(Object.keys(output), ["token", "fingerprint", "scopes", "device", "linkCommand", "revoked"]);
	assert.deepEqual(output.scopes, ["intercom"]);
	assert.equal(output.linkCommand, `gentle-shell intercom link workbox <host:port> --token - --fingerprint ${output.fingerprint}`);
	assert.ok(!output.linkCommand.includes(output.token), "the command never carries the token");
	assert.deepEqual(output.revoked, []);
	assert.match(output.device.id, /^dev_/);
	assert.match(output.device.name, /^peer-[0-9a-f]{6}$/, "without --for, a per-pairing default name");
	const identity = loadOrCreateServeTls(intercomTlsDir(configHome), { commonName: "unused", dnsNames: [], ips: [] });
	assert.equal(identity.created, false, "pair stored the TLS identity the daemon will load");
	assert.equal(output.fingerprint, identity.fingerprint);
	const auth = new ServeAuth({ devicesFile: intercomDevicesFile(configHome), adminToken: "unrelated-admin-token" });
	assert.deepEqual(auth.authenticate(output.token)?.scopes, ["intercom"], "never DEFAULT_PAIR_SCOPES");
	assert.equal(auth.authenticate("gss_not_issued"), undefined);
	const again = JSON.parse(run(env, ["pair", "--json"]).stdout);
	assert.equal(again.fingerprint, output.fingerprint, "the identity is reused");
	assert.notEqual(again.token, output.token, "each pairing is a new credential");
	assert.notEqual(again.device.name, output.device.name, "default names tell credentials apart");
});

test("pair --for names the credential after the machine that will hold it and prints that name", (t) => {
	const { configHome, env } = homes(t);
	const result = run(env, ["pair", "--for", "tars", "--name", "workbox", "--json"]);
	assert.equal(result.code, 0);
	const output = JSON.parse(result.stdout);
	assert.equal(output.device.name, "tars");
	const auth = new ServeAuth({ devicesFile: intercomDevicesFile(configHome), adminToken: "unrelated-admin-token" });
	assert.deepEqual(auth.authenticate(output.token), { deviceId: output.device.id, name: "tars", scopes: ["intercom"] });
	const human = run(env, ["pair", "--for", "box", "--name", "workbox"]);
	assert.match(human.stdout, /^Credential: {2}box \(dev_[0-9a-f]+\), revoke it here with: gentle-shell intercom revoke dev_[0-9a-f]+$/m);
	assert.match(human.stdout, /gentle-shell intercom link workbox <host:port> --token - /, "the link line still names this machine");
	const defaulted = run(env, ["pair"]);
	assert.match(defaulted.stdout, /^Credential: {2}peer-[0-9a-f]{6} \(dev_/m);
	for (const bad of ["bad name", "-x", "x".repeat(33)]) {
		const rejected = run(env, ["pair", "--for", bad]);
		assert.equal(rejected.code, 2, bad);
		assert.equal(rejected.stderr, "gentle-shell intercom: --for must be 1-32 letters, digits, dots, dashes, or underscores\n");
	}
	assert.equal(new ServeAuth({ devicesFile: intercomDevicesFile(configHome), adminToken: "x" }).listDevices().length, 3, "rejected input issues nothing");
});

test("pair --for refuses a name a live credential already has unless --replace, which revokes the old one", (t) => {
	const { configHome, env } = homes(t);
	const file = intercomDevicesFile(configHome);
	const first = JSON.parse(run(env, ["pair", "--for", "tars", "--json"]).stdout);
	const before = readFileSync(file, "utf8");
	for (const argv of [["pair", "--for", "tars"], ["pair", "--for", "tars", "--json"]]) {
		assert.deepEqual(run(env, argv), { code: 2, stdout: "", stderr: `gentle-shell intercom: a live credential is already named "tars" (${first.device.id}); pass --replace to revoke it and issue a new one\n` }, argv.join(" "));
	}
	assert.equal(readFileSync(file, "utf8"), before, "a refused pair issues nothing");
	const replaced = run(env, ["pair", "--for", "tars", "--replace", "--json"]);
	assert.equal(replaced.code, 0);
	const second = JSON.parse(replaced.stdout);
	assert.deepEqual(second.revoked, [first.device.id]);
	const auth = new ServeAuth({ devicesFile: file, adminToken: "unrelated-admin-token" });
	assert.equal(auth.authenticate(first.token), undefined, "the replaced credential stops working");
	assert.equal(auth.authenticate(second.token)?.name, "tars");
	const human = run(env, ["pair", "--replace", "--for", "tars"]);
	assert.equal(human.code, 0);
	assert.ok(human.stdout.includes(`Revoked the earlier credential named tars (${second.device.id}); its token no longer works.\n`));
	assert.deepEqual(auth.listDevices().length, 1);
	assert.equal(new ServeAuth({ devicesFile: file, adminToken: "x" }).listDevices().filter((d) => d.name === "tars").length, 1, "one live tars credential");
	assert.equal(run(env, ["pair"]).code, 0);
	assert.equal(run(env, ["pair", "--json"]).code, 0, "default peer-<hex> names are unaffected");
});

test("devices lists the issued credentials without tokens or hashes", (t) => {
	const { configHome, env } = homes(t);
	assert.deepEqual(run(env, ["devices"]), { code: 0, stdout: "No intercom credentials issued.\n", stderr: "" });
	assert.deepEqual(run(env, ["devices", "--json"]), { code: 0, stdout: `{"devices":[]}\n`, stderr: "" });
	const tars = JSON.parse(run(env, ["pair", "--for", "tars", "--json"]).stdout);
	const box = JSON.parse(run(env, ["pair", "--for", "workbox", "--json"]).stdout);
	const hashes = readFileSync(intercomDevicesFile(configHome), "utf8").match(/[0-9a-f]{64}/g) ?? [];
	assert.equal(hashes.length, 2);
	const json = run(env, ["devices", "--json"]);
	assert.equal(json.code, 0);
	const listed = JSON.parse(json.stdout).devices;
	assert.deepEqual(listed.map((d: Record<string, unknown>) => Object.keys(d)), [["id", "name", "scopes", "createdAt", "lastUsedAt"], ["id", "name", "scopes", "createdAt", "lastUsedAt"]]);
	assert.deepEqual(listed.map((d: { id: string; name: string; scopes: string[]; lastUsedAt: unknown }) => [d.id, d.name, d.scopes, d.lastUsedAt]), [[tars.device.id, "tars", ["intercom"], null], [box.device.id, "workbox", ["intercom"], null]]);
	const human = run(env, ["devices"]);
	assert.equal(human.code, 0);
	assert.match(human.stdout, new RegExp(`^${tars.device.id}  tars  intercom  created \\S+  last used never\n${box.device.id}  workbox  intercom  created \\S+  last used never\n$`));
	for (const out of [json.stdout, human.stdout]) {
		for (const secret of [tars.token, box.token, ...hashes]) assert.ok(!out.includes(secret), "never a token or its hash");
	}
});

test("revoke removes exactly one credential, by id or unique name, and a daemon's ServeAuth rejects it", (t) => {
	const { configHome, env } = homes(t);
	const tars1 = JSON.parse(run(env, ["pair", "--for", "tars", "--json"]).stdout);
	const file = intercomDevicesFile(configHome);
	// pair refuses a duplicate name now; a devices file written before that can still hold two.
	const older = new ServeAuth({ devicesFile: file, adminToken: "unrelated-admin-token" });
	const tars2 = older.redeem(older.mintPairingCode(["intercom"]).code, "tars");
	assert.ok(!("error" in tars2));
	const box = JSON.parse(run(env, ["pair", "--for", "workbox", "--json"]).stdout);
	const before = readFileSync(file, "utf8");
	const ambiguous = run(env, ["revoke", "tars"]);
	assert.deepEqual(ambiguous, { code: 2, stdout: "", stderr: `gentle-shell intercom: more than one credential is named "tars"; revoke one by id: ${tars1.device.id}, ${tars2.device.id}\n` });
	assert.deepEqual(run(env, ["revoke", "nope"]), { code: 1, stdout: "", stderr: `gentle-shell intercom: no intercom credential with id or name "nope"\n` });
	assert.equal(run(env, ["revoke"]).code, 2);
	assert.equal(readFileSync(file, "utf8"), before, "a refused revoke changes nothing");
	const byName = run(env, ["revoke", "workbox"]);
	assert.deepEqual(byName, { code: 0, stderr: "", stdout: `Revoked intercom credential workbox (${box.device.id}). A running intercom daemon rejects it immediately; it reloads the devices file.\n` });
	const byId = run(env, ["revoke", tars1.device.id, "--json"]);
	assert.deepEqual(byId, { code: 0, stderr: "", stdout: `{"id":"${tars1.device.id}","name":"tars","revoked":true}\n` });
	const auth = new ServeAuth({ devicesFile: file, adminToken: "unrelated-admin-token" });
	assert.equal(auth.authenticate(box.token), undefined);
	assert.equal(auth.authenticate(tars1.token), undefined);
	assert.equal(auth.authenticate(tars2.token)?.deviceId, tars2.device.id, "the other tars credential still works");
	assert.deepEqual(JSON.parse(run(env, ["devices", "--json"]).stdout).devices.map((d: { id: string }) => d.id), [tars2.device.id]);
});

test("pair prints the token once on its own line and a link line that reads it from stdin", (t) => {
	const { env } = homes(t);
	const result = run(env, ["pair", "--name", "workbox"]);
	assert.equal(result.code, 0);
	assert.equal(result.stderr, "");
	const lines = result.stdout.split("\n");
	const tokenLines = lines.filter((line) => line.includes("gss_"));
	assert.equal(tokenLines.length, 1, "the token appears once");
	const [token] = tokenLines;
	assert.match(token, /^gss_[A-Za-z0-9_-]+$/, "alone on its line");
	const fingerprint = /--fingerprint (\S+)/.exec(result.stdout)?.[1];
	assert.equal(fingerprint?.length, 43);
	assert.ok(lines.includes(`  gentle-shell intercom link workbox <host:port> --token - --fingerprint ${fingerprint}`));
	assert.match(result.stdout, /paste the token when it asks for it/);
	assert.match(result.stdout, /< <token-file>/);
	assert.match(result.stdout, /secret/i);
	assert.match(result.stdout, /shown once/i);
	assert.equal(run(env, ["pair", "--name", "bad name"]).code, 2);
});

test("link stores the peer without echoing the token and replaces a peer of the same name", (t) => {
	const { agentHome, env } = homes(t);
	const result = run(env, ["link", "workbox", "192.0.2.10:8443", "--token", TOKEN, "--fingerprint", FP]);
	assert.deepEqual(result, { code: 0, stdout: "Linked peer workbox at 192.0.2.10:8443.\n", stderr: "" });
	const json = run(env, ["link", "workbox", "[fe80::1]:9443", "--token", TOKEN, "--fingerprint", FP, "--json"]);
	assert.equal(json.code, 0);
	assert.ok(!json.stdout.includes(TOKEN));
	assert.deepEqual(JSON.parse(json.stdout), { name: "workbox", host: "fe80::1", port: 9443, fingerprint: FP, replaced: true });
	assert.deepEqual(readIntercomPeers(agentHome), { status: "valid", config: { peers: [{ name: "workbox", host: "fe80::1", port: 9443, token: TOKEN, tlsFingerprint: FP }], exposed: [] } });
	assert.equal(run(env, ["peers"]).stdout, `workbox  [fe80::1]:9443  ${FP}\n`, "an IPv6 host is bracketed before its port");
});

test("link --token - reads the token from the first line of stdin, trimmed, and refuses an empty one", (t) => {
	const { agentHome, env } = homes(t);
	const argv = ["link", "workbox", "192.0.2.10:8443", "--token", "-", "--fingerprint", FP];
	for (const empty of ["", "\n", "  \t\n", `\n${TOKEN}\n`]) {
		assert.deepEqual(run(env, argv, empty), { code: 2, stdout: "", stderr: "gentle-shell intercom: --token - read an empty token from standard input\n" }, JSON.stringify(empty));
		assert.equal(readIntercomPeers(agentHome).status, "missing", "nothing is written");
	}
	assert.deepEqual(run(env, argv, `  ${TOKEN}  \r\nsecond line\n`), { code: 0, stdout: "Linked peer workbox at 192.0.2.10:8443.\n", stderr: "" });
	assert.deepEqual(readIntercomPeers(agentHome), { status: "valid", config: { peers: [{ name: "workbox", host: "192.0.2.10", port: 8443, token: TOKEN, tlsFingerprint: FP }], exposed: [] } });
});

// A fake standard input: `chunks` are what each read returns, then end of input.
function fakeInput(isTTY: boolean, chunks: (string | Error)[]) {
	const raw: boolean[] = [];
	const pending = [...chunks];
	const input = {
		isTTY,
		setRawMode: (on: boolean) => { raw.push(on); },
		read: (buffer: Buffer) => {
			const next = pending.shift();
			if (next instanceof Error) throw next;
			return next === undefined ? 0 : buffer.write(next);
		},
	};
	return { input, raw };
}

test("readTokenLine on a terminal reads the token in raw mode, so it is never echoed, and always restores the terminal", () => {
	const token = `${TOKEN}_${"x".repeat(300)}`;
	for (const [chunks, expected] of [
		[[token.slice(0, 200), `${token.slice(200)}\rlater`], token],
		[[`${TOKEN}\n`], TOKEN],
		[[`${TOKEN}Z\x7f\r`], TOKEN],
		[[TOKEN], TOKEN],
		[[`${TOKEN}\x04`], TOKEN],
	] as const) {
		const { input, raw } = fakeInput(true, [...chunks]);
		let shown = "";
		assert.equal(readTokenLine((text) => { shown += text; }, input), expected, JSON.stringify(chunks));
		assert.deepEqual(raw, [true, false], "raw mode on, then restored");
		assert.equal(shown, "Paste the intercom token and press Enter (it is not shown): \n", "only the prompt and a newline reach the screen");
	}
	for (const chunks of [[`${TOKEN}\x03`], [TOKEN.slice(0, 4), new Error("EIO: i/o error, read")]]) {
		const { input, raw } = fakeInput(true, chunks);
		assert.throws(() => readTokenLine(() => {}, input), chunks.length === 1 ? { message: "--token - was cancelled" } : { message: "EIO: i/o error, read" });
		assert.deepEqual(raw, [true, false], "Ctrl+C and a read error restore the terminal too");
	}
});

test("readTokenLine on a pipe reads up to the first newline without touching the terminal mode or prompting", () => {
	const { input, raw } = fakeInput(false, [`${TOKEN}\nsec`, "ond\n"]);
	let shown = "";
	assert.equal(readTokenLine((text) => { shown += text; }, input), `${TOKEN}\nsec`);
	assert.deepEqual(raw, []);
	assert.equal(shown, "");
});

test("link rejects bad input with exit 2 and one token-free line, leaving the peers file unchanged", (t) => {
	const { agentHome, env } = homes(t);
	writeIntercomPeers(agentHome, { peers: [{ name: "tars", host: "tars.lan", port: 9443, token: TOKEN }], exposed: [] });
	const before = readFileSync(intercomPeersPath(agentHome), "utf8");
	for (const argv of [
		["link", "workbox", "a@b:8443", "--token", TOKEN, "--fingerprint", FP],
		["link", "workbox", "workbox.lan", "--token", TOKEN, "--fingerprint", FP],
		["link", "workbox", "workbox.lan:99999", "--token", TOKEN, "--fingerprint", FP],
		["link", "workbox", "workbox.lan:8443", "--token", TOKEN, "--fingerprint", "short"],
		["link", "workbox", "workbox.lan:8443", "--fingerprint", FP],
		["link", "workbox", "workbox.lan:8443", "--token", TOKEN],
		["link", "TARS", "workbox.lan:8443", "--token", TOKEN, "--fingerprint", FP],
		["link", "workbox", "--token", TOKEN, "--fingerprint", FP],
	]) {
		const result = run(env, argv);
		assert.equal(result.code, 2, argv.join(" "));
		assert.equal(result.stdout, "");
		assert.match(result.stderr, /^gentle-shell intercom: [^\n]+\n$/);
		assert.ok(!result.stderr.includes(TOKEN), "errors never include the token");
		assert.equal(readFileSync(intercomPeersPath(agentHome), "utf8"), before);
	}
});

test("peers lists name, address and fingerprint but never the token; unlink removes a peer", (t) => {
	const { agentHome, env } = homes(t);
	assert.deepEqual(run(env, ["peers"]), { code: 0, stdout: "No intercom peers linked.\n", stderr: "" });
	assert.equal(run(env, ["link", "workbox", "192.0.2.10:8443", "--token", TOKEN, "--fingerprint", FP]).code, 0);
	assert.equal(run(env, ["link", "tars", "tars.lan:9443", "--token", `${TOKEN}_2`, "--fingerprint", FP]).code, 0);
	assert.deepEqual(run(env, ["peers"]), { code: 0, stdout: `workbox  192.0.2.10:8443  ${FP}\ntars  tars.lan:9443  ${FP}\n`, stderr: "" });
	const json = run(env, ["peers", "--json"]);
	assert.deepEqual(JSON.parse(json.stdout), { peers: [
		{ name: "workbox", host: "192.0.2.10", port: 8443, fingerprint: FP },
		{ name: "tars", host: "tars.lan", port: 9443, fingerprint: FP },
	] });
	assert.ok(!json.stdout.includes(TOKEN));
	assert.deepEqual(run(env, ["unlink", "workbox"]), { code: 0, stdout: "Unlinked peer workbox. Its credential stays valid on workbox until it is revoked there with: gentle-shell intercom revoke\n", stderr: "" });
	assert.deepEqual(run(env, ["unlink", "tars", "--json"]), { code: 0, stdout: `{"name":"tars","removed":true,"credentialRevoked":false,"note":"the credential stays valid on tars until it is revoked there with: gentle-shell intercom revoke"}\n`, stderr: "" });
	assert.deepEqual(readIntercomPeers(agentHome), { status: "valid", config: { peers: [], exposed: [] } });
	const missing = run(env, ["unlink", "tars"]);
	assert.deepEqual(missing, { code: 1, stdout: "", stderr: `gentle-shell intercom: no linked peer named "tars"\n` });
});

test("unknown or missing subcommands and options are usage errors with exit 2", (t) => {
	const { env } = homes(t);
	for (const argv of [[], ["bogus"], ["serve"], ["peers", "--all"], ["unlink"], ["pair", "--name"], ["pair", "--for"], ["devices", "extra"], ["revoke", "a", "b"]]) {
		const result = run(env, argv);
		assert.equal(result.code, 2, argv.join(" "));
		assert.equal(result.stdout, "");
		assert.match(result.stderr, /^gentle-shell intercom: [^\n]+\n$/);
	}
});

test("usage errors name an --option=value by its option only, never its value", (t) => {
	const { env } = homes(t);
	const cases: Array<[string[], string]> = [
		[["link", "workbox", "192.0.2.10:8443", `--token=${TOKEN}`, "--fingerprint", FP], `option "--token" takes its value as the next argument, not after "="`],
		[["peers", `--secret=${TOKEN}`], `unknown option "--secret"`],
		[["devices", `--json=${TOKEN}`], `option "--json" takes no value`],
		[["revoke", `-t=${TOKEN}`], `unknown option "-t"`],
	];
	for (const [argv, message] of cases) {
		assert.deepEqual(run(env, argv), { code: 2, stdout: "", stderr: `gentle-shell intercom: ${message}\n` }, argv.join(" "));
	}
});

test("the gentle-shell launcher dispatches intercom against the resolved isolated home", (t) => {
	const { root } = homes(t);
	const bin = fileURLToPath(new URL("../bin/gentle-shell.mjs", import.meta.url));
	const env = { HOME: root, USERPROFILE: root, PATH: process.env.PATH, GENTLE_SHELL_NO_AUTO_SETUP: "1" };
	const linked = spawnSync(process.execPath, [bin, "intercom", "link", "workbox", "192.0.2.10:8443", "--token", TOKEN, "--fingerprint", FP], { env, encoding: "utf8", timeout: 20000 });
	assert.equal(linked.stderr, "");
	assert.equal(linked.status, 0);
	assert.equal(readIntercomPeers(join(root, ".gentle-shell", "agent")).status, "valid", "the home a launched session reads");
	const piped = spawnSync(process.execPath, [bin, "intercom", "link", "tars", "192.0.2.11:8443", "--token", "-", "--fingerprint", FP], { env, encoding: "utf8", timeout: 20000, input: `${TOKEN}_2\n` });
	assert.deepEqual([piped.status, piped.stderr, piped.stdout], [0, "", "Linked peer tars at 192.0.2.11:8443.\n"]);
	const stored = readIntercomPeers(join(root, ".gentle-shell", "agent"));
	assert.equal(stored.status === "valid" && stored.config.peers.find((peer) => peer.name === "tars")?.token, `${TOKEN}_2`, "the launcher reads the token from stdin");
	const bad = spawnSync(process.execPath, [bin, "intercom", "bogus"], { env, encoding: "utf8", timeout: 20000 });
	assert.equal(bad.status, 2);
	assert.equal(bad.stderr, `gentle-shell intercom: unknown subcommand "bogus" (expected pair, link, unlink, peers, devices or revoke)\n`);
	const secret = spawnSync(process.execPath, [bin, "intercom", "link", "tars", "192.0.2.10:8443", `--token=${TOKEN}`, "--fingerprint", FP], { env, encoding: "utf8", timeout: 20000 });
	assert.equal(secret.status, 2);
	assert.ok(!secret.stderr.includes(TOKEN), "the launcher never echoes an option value");
});
