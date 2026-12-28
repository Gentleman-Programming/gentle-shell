import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { intercomMachineName, readTokenLine, runIntercom } from "../lib/intercom-cli.ts";
import { INTERCOM_WHILE_SESSIONS_GRACE_MS, intercomDaemonSocket, intercomDevicesFile, intercomTlsDir } from "../lib/intercom-daemon.ts";
import { connectIntercomLocal } from "../lib/intercom-local-ipc.ts";
import { spawnIntercomServe } from "../lib/intercom-pair-flow.ts";
import { startIntercomLink } from "../lib/intercom-pairing.ts";
import { intercomPeersPath, readIntercomPeers, writeIntercomPeers } from "../lib/intercom-peers.ts";
import { sendRemoteIntercomMessage } from "../lib/intercom-remote-send.ts";
import { ServeAuth } from "../lib/serve-auth.ts";
import { loadOrCreateServeTls } from "../lib/serve-tls.ts";

// `gentle-shell intercom serve|pair|link|unlink|peers|devices|revoke` (#3664 T11/H-B, T10b;
// S1, S4-S6): pairing, peer config, the issued credentials and the per-host daemon. Every
// case runs through runIntercom or the launcher with homes in a fresh temp dir.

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
		assert.deepEqual(run(env, argv), { code: 2, stdout: "", stderr: `gentle-shell intercom: a live credential is already named "tars" (${first.device.id}); pass --replace to issue a new one and revoke it\n` }, argv.join(" "));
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
	assert.deepEqual(listed.map((d: Record<string, unknown>) => Object.keys(d)), [["id", "name", "scopes", "createdAt", "lastUsedAt", "trusted"], ["id", "name", "scopes", "createdAt", "lastUsedAt", "trusted"]]);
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

test("link --token - cancelled with Ctrl+C at the terminal prompt exits 1 with one token-free line and leaves the peers file unchanged", (t) => {
	const { agentHome, env } = homes(t);
	writeIntercomPeers(agentHome, { peers: [{ name: "tars", host: "tars.lan", port: 9443, token: TOKEN }], exposed: [] });
	const before = readFileSync(intercomPeersPath(agentHome), "utf8");
	const { input, raw } = fakeInput(true, ["gss_typed_so_far\x03"]);
	let prompted = "";
	let stdout = "";
	let stderr = "";
	const code = runIntercom({
		argv: ["link", "workbox", "192.0.2.10:8443", "--token", "-", "--fingerprint", FP],
		env,
		// As the launcher wires it: the terminal prompt is read through readTokenLine.
		stdin: () => readTokenLine((text) => { prompted += text; }, input),
		stdout: (text) => { stdout += text; },
		stderr: (text) => { stderr += text; },
	});
	assert.deepEqual({ code, stdout, stderr }, { code: 1, stdout: "", stderr: "gentle-shell intercom: --token - was cancelled\n" });
	assert.ok(!stderr.includes("gss_typed_so_far") && !prompted.includes("gss_typed_so_far"), "nothing typed is shown");
	assert.deepEqual(raw, [true, false], "the terminal is restored");
	assert.equal(readFileSync(intercomPeersPath(agentHome), "utf8"), before);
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
		{ name: "workbox", host: "192.0.2.10", port: 8443, fingerprint: FP, trusted: false },
		{ name: "tars", host: "tars.lan", port: 9443, fingerprint: FP, trusted: false },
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
	assert.equal(bad.stderr, `gentle-shell intercom: unknown subcommand "bogus" (expected serve, pair, link, unlink, peers, devices, revoke, trust or untrust)\n`);
	const secret = spawnSync(process.execPath, [bin, "intercom", "link", "tars", "192.0.2.10:8443", `--token=${TOKEN}`, "--fingerprint", FP], { env, encoding: "utf8", timeout: 20000 });
	assert.equal(secret.status, 2);
	assert.ok(!secret.stderr.includes(TOKEN), "the launcher never echoes an option value");
});

const bin = fileURLToPath(new URL("../bin/gentle-shell.mjs", import.meta.url));
const launcherEnv = (root: string) => ({ HOME: root, USERPROFILE: root, PATH: process.env.PATH, GENTLE_SHELL_NO_AUTO_SETUP: "1" });
const launch = (root: string, argv: string[], input?: string) => spawnSync(process.execPath, [bin, "intercom", ...argv], { env: launcherEnv(root), encoding: "utf8", timeout: 20000, input });
const unix = { skip: process.platform === "win32" && "the intercom daemon's local socket is unix-only" };

/** Starts `gentle-shell intercom serve` and resolves once it printed its ready line. */
async function serve(t: test.TestContext, root: string, argv: string[]) {
	const child = spawn(process.execPath, [bin, "intercom", "serve", ...argv], { env: launcherEnv(root), stdio: ["ignore", "pipe", "pipe"] });
	t.after(() => { child.kill("SIGKILL"); });
	let stdout = "", stderr = "";
	const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
	child.stdout.setEncoding("utf8");
	child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
	const ready = await new Promise<string>((resolve, reject) => {
		child.stdout.on("data", (chunk: string) => { stdout += chunk; if (stdout.includes("\n")) resolve(stdout); });
		void exited.then((code) => reject(new Error(`serve exited ${code}: ${stderr}`)));
	});
	return { child, exited, ready, stderr: () => stderr };
}

async function assertPortFree(port: number) {
	const server = createServer();
	await new Promise<void>((resolve, reject) => server.once("error", reject).listen(port, "127.0.0.1", resolve));
	await new Promise((resolve) => server.close(resolve));
}

test("serve runs the daemon until SIGTERM: a peer linked with pair's line is admitted and drained once", unix, async (t) => {
	const { root } = homes(t), other = homes(t).root;
	const daemon = await serve(t, root, ["--bind", "127.0.0.1:0", "--json"]);
	const ready = JSON.parse(daemon.ready);
	assert.equal(daemon.ready.split("\n").length, 2, "one JSON line");
	assert.deepEqual(Object.keys(ready), ["host", "port", "fingerprint", "pid"]);
	assert.equal(ready.pid, daemon.child.pid, "whoever started it can stop it later");
	assert.equal(ready.host, "127.0.0.1");
	assert.ok(Number.isInteger(ready.port) && ready.port > 0);
	const paired = launch(root, ["pair", "--for", "tars", "--name", "workbox", "--address", `127.0.0.1:${ready.port}`]);
	assert.equal(paired.stderr, "");
	assert.equal(paired.status, 0);
	const deviceId = /^Credential: {2}tars \((dev_[0-9a-f]+)\)/m.exec(paired.stdout)?.[1];
	assert.ok(deviceId, paired.stdout);
	const line = /^ {2}gentle-shell intercom link (.+)$/m.exec(paired.stdout)?.[1] ?? "";
	assert.match(line, new RegExp(`^workbox 127\\.0\\.0\\.1:${ready.port} --token - --fingerprint ${ready.fingerprint}$`));
	const token = /^Token:\n(gss_\S+)$/m.exec(paired.stdout)?.[1];
	assert.ok(token, paired.stdout);
	const linked = launch(other, ["link", ...line.split(" ")], `${token}\n`);
	assert.equal(linked.stderr, "");
	assert.equal(linked.status, 0);
	const peers = readIntercomPeers(join(other, ".gentle-shell", "agent"));
	assert.ok(peers.status === "valid");
	const local = await connectIntercomLocal(await intercomDaemonSocket(join(root, ".gentle-shell", "agent")));
	t.after(() => local.close());
	assert.deepEqual(await local.register("act-1", "Backend"), { ok: true });
	assert.equal((await sendRemoteIntercomMessage({ peer: peers.config.peers[0], to: "act-1", text: "hello" })).status, "admitted");
	const drained = await local.drain("act-1");
	assert.ok(drained.ok && drained.batch, JSON.stringify(drained));
	const { id, ...message } = drained.messages[0]!;
	assert.match(String(id), /^[0-9a-f-]{36}$/);
	assert.deepEqual([message, drained.messages.length], [{ from: "tars", fromId: deviceId, text: "hello" }, 1]);
	assert.deepEqual(await local.ack("act-1", drained.batch), { ok: true });
	assert.deepEqual(await local.drain("act-1"), { ok: true, messages: [] });
	const second = launch(root, ["serve", "--bind", "127.0.0.1:0"]);
	assert.equal(second.status, 1);
	assert.equal(second.stdout, "");
	assert.match(second.stderr, /^gentle-shell intercom: An intercom daemon is already listening on \S+\n$/);
	daemon.child.kill("SIGTERM");
	assert.equal(await daemon.exited, 0);
	assert.equal(daemon.stderr(), "");
	await assertPortFree(ready.port);
});

// #3664 W6 T16 (S15): the machine name `pair --name` defaults to is the one serve sends with a pairing's redeem answer.
test("serve answers a pairing's redeem with this machine's name", unix, async (t) => {
	const { root } = homes(t), other = homes(t).root;
	const daemon = await serve(t, root, ["--bind", "127.0.0.1:0", "--json"]);
	const { port } = JSON.parse(daemon.ready) as { port: number };
	const local = await connectIntercomLocal(await intercomDaemonSocket(join(root, ".gentle-shell", "agent")));
	t.after(() => local.close());
	const started = await local.pairStart();
	assert.ok(started.ok, JSON.stringify(started));
	const link = await startIntercomLink({ agentHome: join(other, ".gentle-shell", "agent"), name: "workbox", host: "127.0.0.1", port, code: started.code, holder: "laptop" });
	assert.equal(link.status === "confirming" && link.peerName, intercomMachineName());
	if (link.status === "confirming") await link.reject();
	daemon.child.kill("SIGTERM");
	assert.equal(await daemon.exited, 0);
});

test("peers --check says which linked machines answer with their pinned certificate, never sending the token; peers alone dials nobody", unix, async (t) => {
	const { root } = homes(t);
	const daemon = await serve(t, root, ["--bind", "127.0.0.1:0", "--json"]);
	const { port, fingerprint } = JSON.parse(daemon.ready);
	const silent = createServer(() => {});
	await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
	t.after(() => silent.close());
	const closed = createServer();
	await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
	const closedPort = (closed.address() as { port: number }).port;
	await new Promise((resolve) => closed.close(resolve));
	const answering = async (onSocket: (socket: import("node:net").Socket) => void) => {
		const server = createServer((socket) => { socket.on("error", () => {}); onSocket(socket); });
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		t.after(() => server.close());
		return (server.address() as { port: number }).port;
	};
	const plain = await answering((socket) => socket.end("HTTP/1.1 400 Bad Request\r\n\r\n")), cut = await answering((socket) => socket.end()), reset = await answering((socket) => socket.resetAndDestroy());
	const link = (name: string, at: number, fp: string) => assert.equal(launch(root, ["link", name, `127.0.0.1:${at}`, "--token", "-", "--fingerprint", fp], `${TOKEN}\n`).status, 0);
	link("good", port, fingerprint); link("other-cert", port, FP); link("refused", closedPort, FP); link("silent", (silent.address() as { port: number }).port, FP);
	link("plain", plain, FP); link("cut", cut, FP); link("reset", reset, FP);
	const started = Date.now();
	// Not spawnSync: the silent server lives in this process and must accept.
	const child = spawn(process.execPath, [bin, "intercom", "peers", "--check", "--json"], { env: launcherEnv(root), stdio: ["ignore", "pipe", "pipe"] });
	let out = "", err = "";
	child.stdout.on("data", (chunk) => { out += chunk; }); child.stderr.on("data", (chunk) => { err += chunk; });
	assert.equal(await new Promise((resolve) => child.once("close", resolve)), 0);
	assert.equal(err, "");
	assert.ok(Date.now() - started < 10_000, "bounded, also by a peer that never answers");
	assert.deepEqual(JSON.parse(out).peers.map((p: { name: string; reachable: boolean; reason: unknown }) => [p.name, p.reachable, p.reason]), [["good", true, null], ["other-cert", false, "certificate-mismatch"], ["refused", false, "refused"], ["silent", false, "timeout"], ["plain", false, "not-intercom"], ["cut", false, "not-intercom"], ["reset", false, "not-intercom"]]);
	assert.ok(!out.includes(TOKEN));
	assert.deepEqual(Object.keys(JSON.parse(launch(root, ["peers", "--json"]).stdout).peers[0]), ["name", "host", "port", "fingerprint", "trusted"]);
	for (const name of ["plain", "cut", "reset"]) launch(root, ["unlink", name]);
	launch(root, ["unlink", "silent"]); launch(root, ["unlink", "refused"]);
	assert.equal(launch(root, ["peers", "--check"]).stdout, `good  127.0.0.1:${port}  ${fingerprint}  reachable\nother-cert  127.0.0.1:${port}  ${FP}  not reachable (certificate-mismatch)\n`);
});

test("both directions are set up, repeated, resumed after an interruption and undone with nobody typing (S34)", unix, async (t) => {
	const a = homes(t).root, b = homes(t).root;
	const json = (root: string, argv: string[], input?: string) => {
		const result = launch(root, [...argv, "--json"], input);
		assert.deepEqual([result.status, result.stderr], [0, ""], argv.join(" "));
		assert.equal(result.stdout.split("\n").length, 2, "one JSON line");
		return JSON.parse(result.stdout);
	};
	const ready = { a: JSON.parse((await serve(t, a, ["--bind", "127.0.0.1:0", "--json"])).ready), b: JSON.parse((await serve(t, b, ["--bind", "127.0.0.1:0", "--json"])).ready) };
	/** `to` lets `from` in, and `from` stores the way there. */
	const direction = (from: string, fromName: string, to: string, toName: string, at: { port: number }) => {
		const paired = json(to, ["pair", "--for", fromName, "--name", toName, "--address", `127.0.0.1:${at.port}`, "--replace"]);
		const linked = json(from, ["link", toName, `127.0.0.1:${at.port}`, "--token", "-", "--fingerprint", paired.fingerprint], `${paired.token}\n`);
		assert.ok(!JSON.stringify(linked).includes(paired.token));
	};
	const state = (root: string) => [json(root, ["devices"]).devices.map((d: { name: string; trusted: boolean }) => [d.name, d.trusted]), json(root, ["peers", "--check"]).peers.map((p: { name: string; trusted: boolean; reachable: boolean }) => [p.name, p.trusted, p.reachable])];
	// Interrupted: B issued a credential that A never stored. Running it all again, twice, ends in the same state.
	json(b, ["pair", "--for", "a", "--name", "b", "--replace"]);
	for (let i = 0; i < 2; i += 1) {
		direction(a, "a", b, "b", ready.b); direction(b, "b", a, "a", ready.a);
		json(a, ["trust", "b"]); json(b, ["trust", "a"]);
		assert.deepEqual([state(a), state(b)], [[[["b", true]], [["b", true, true]]], [[["a", true]], [["a", true, true]]]]);
	}
	for (const [root, other] of [[a, "b"], [b, "a"]] as const) {
		assert.equal(json(root, ["untrust", other]).trusted, false);
		for (const device of json(root, ["devices"]).devices) assert.equal(json(root, ["revoke", device.id]).revoked, true);
		assert.equal(json(root, ["unlink", other]).removed, true);
		assert.deepEqual(state(root), [[], []]);
		for (const verb of ["untrust", "revoke", "unlink"]) assert.deepEqual([launch(root, [verb, other]).status, launch(root, [verb, other]).stdout], [1, ""], "already undone: exit 1, nothing changes");
	}
});

test("serve prints a human ready line and stops cleanly on SIGINT", unix, async (t) => {
	const { root } = homes(t);
	const daemon = await serve(t, root, ["--bind", "127.0.0.1:0"]);
	const match = /^intercom: serving on 127\.0\.0\.1:(\d+) \(fingerprint ([A-Za-z0-9_-]{43})\)\n$/.exec(daemon.ready);
	assert.ok(match, daemon.ready);
	daemon.child.kill("SIGINT");
	assert.equal(await daemon.exited, 0);
	await assertPortFree(Number(match[1]));
});

// #3664 W6 T2a (D1): a session starts `serve --while-sessions`, which stops by itself once no session has been connected
// for INTERCOM_WHILE_SESSIONS_GRACE_MS. Without the switch serve runs until a signal, as before.
test("serve --while-sessions exits 0 once no session connected for the grace period, and takes no value", unix, async (t) => {
	const { env } = homes(t);
	t.after(async () => rmSync(dirname(await intercomDaemonSocket(env.GENTLE_PI_AGENT_HOME)), { recursive: true, force: true }));
	const signals = [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];
	t.mock.timers.enable({ apis: ["setTimeout"] });
	let stdout = "", stderr = "";
	const code = runIntercom({ argv: ["serve", "--bind", "127.0.0.1:0", "--while-sessions"], env, stdin: () => "", stdout: (text) => { stdout += text; }, stderr: (text) => { stderr += text; } });
	assert.ok(code instanceof Promise);
	let exited: number | undefined;
	void code.then((value) => { exited = value; });
	const deadline = Date.now() + 10_000;
	while (!stdout.includes("\n") && Date.now() < deadline) await new Promise((resolve) => setImmediate(resolve));
	assert.match(stdout, /^intercom: serving on 127\.0\.0\.1:\d+ \(fingerprint [A-Za-z0-9_-]{43}\)\n$/);
	t.mock.timers.tick(INTERCOM_WHILE_SESSIONS_GRACE_MS - 1);
	for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
	assert.equal(exited, undefined, "still serving within the grace period");
	t.mock.timers.tick(1);
	t.mock.timers.reset();
	assert.equal(await code, 0);
	assert.equal(stderr, "");
	assert.deepEqual([process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")], signals, "the signal handlers are gone");

	const valued = run(env, ["serve", "--bind", "127.0.0.1:0", "--while-sessions=yes"]);
	assert.deepEqual(valued, { code: 2, stdout: "", stderr: "gentle-shell intercom: option \"--while-sessions\" takes no value\n" });
});

/** Spawns the serve a session with this env and agent home would, and waits for its local socket to answer. */
async function spawnedServe(t: test.TestContext, env: Record<string, string | undefined>, agentHome: string) {
	const socket = await intercomDaemonSocket(agentHome);
	t.after(() => rmSync(dirname(socket), { recursive: true, force: true }));
	const child = spawnIntercomServe("127.0.0.1:0", env, agentHome);
	const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
	t.after(() => { child.kill("SIGKILL"); });
	let client: Awaited<ReturnType<typeof connectIntercomLocal>> | undefined;
	for (const deadline = Date.now() + 20_000; !client && Date.now() < deadline;) {
		client = await connectIntercomLocal(socket).catch(() => undefined);
		if (!client) await new Promise((resolve) => setTimeout(resolve, 100));
	}
	assert.ok(client, "the spawned daemon answers on the session home's socket");
	return { client, child, exited };
}

test("the serve a session spawns runs detached in the launcher's home, where a session can start a pairing", unix, async (t) => {
	const { root } = homes(t);
	// An isolated session, as buildPiInvocation sets its env: its config home sits next to its agent home.
	const agentHome = join(root, ".gentle-shell", "agent");
	const configHome = join(root, ".gentle-shell", "gentle-ai");
	const env = { ...launcherEnv(root), GENTLE_PI_AGENT_HOME: agentHome, PI_CODING_AGENT_DIR: agentHome, GENTLE_SHELL_CONFIG_HOME: configHome };
	const { client, child, exited } = await spawnedServe(t, env, agentHome);
	const started = await client.pairStart();
	assert.deepEqual(started.ok && [started.host, started.port > 0], ["127.0.0.1", true]);
	await client.close();
	child.kill("SIGTERM");
	assert.equal(await exited, 0);
	assert.ok(existsSync(intercomTlsDir(configHome)), "the daemon keeps its identity in the session's config home");
});

// #3664 W6 S8: a session launched with --home spawns its serve in that home, not the launcher's default one.
test("the serve a session launched with --home spawns uses that session's agent home", unix, async (t) => {
	const { root } = homes(t);
	const agentHome = join(root, "custom-home");
	const env = { ...launcherEnv(root), GENTLE_PI_AGENT_HOME: agentHome, PI_CODING_AGENT_DIR: agentHome };
	const { client, child, exited } = await spawnedServe(t, env, agentHome);
	const started = await client.pairStart();
	assert.deepEqual(started.ok && [started.host, started.port > 0], ["127.0.0.1", true]);
	await client.close();
	child.kill("SIGTERM");
	assert.equal(await exited, 0);
	// A custom home keeps the shared config home, as the session itself does.
	assert.ok(existsSync(intercomTlsDir(join(root, ".pi", "gentle-ai"))), "the daemon keeps its identity in the shared config home");
	assert.ok(!existsSync(join(root, ".gentle-shell")), "nothing is created in the launcher's default home");
});

test("serve refuses a missing or bad --bind with exit 2 and a busy port with exit 1, one line each", unix, async (t) => {
	const { root, env } = homes(t);
	for (const argv of [["serve"], ["serve", "--bind", "127.0.0.1"], ["serve", "--bind", "a@b:8443"], ["serve", "--bind", "127.0.0.1:70000"], ["serve", "--bind", "127.0.0.1:0", "extra"]]) {
		const result = run(env, argv);
		assert.equal(result.code, 2, argv.join(" "));
		assert.equal(result.stdout, "");
		assert.match(result.stderr, /^gentle-shell intercom: [^\n]+\n$/);
	}
	const busy = createServer();
	await new Promise<void>((resolve) => busy.listen(0, "127.0.0.1", resolve));
	t.after(() => busy.close());
	const result = launch(root, ["serve", "--bind", `127.0.0.1:${(busy.address() as { port: number }).port}`]);
	assert.equal(result.status, 1);
	assert.equal(result.stdout, "");
	assert.match(result.stderr, /^gentle-shell intercom: [^\n]*EADDRINUSE[^\n]*\n$/);
});

test("pair --address prints the exact link line and refuses a bad address", (t) => {
	const { env } = homes(t);
	const result = run(env, ["pair", "--name", "workbox", "--address", "[fe80::1]:8443"]);
	assert.equal(result.code, 0);
	const fingerprint = /--fingerprint (\S+)/.exec(result.stdout)?.[1];
	assert.ok(result.stdout.includes(`\n  gentle-shell intercom link workbox [fe80::1]:8443 --token - --fingerprint ${fingerprint}\n`));
	assert.ok(!result.stdout.includes("<host:port>"));
	assert.equal(JSON.parse(run(env, ["pair", "--name", "workbox", "--address", "[fe80::1]:8443", "--json"]).stdout).linkCommand,
		`gentle-shell intercom link workbox [fe80::1]:8443 --token - --fingerprint ${fingerprint}`);
	for (const address of ["fe80::1", "workbox.lan:0", "a@b:8443"]) {
		const bad = run(env, ["pair", "--address", address]);
		assert.deepEqual([bad.code, bad.stdout], [2, ""], address);
		assert.match(bad.stderr, /^gentle-shell intercom: [^\n]+\n$/);
	}
});
