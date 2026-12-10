import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { runIntercom } from "../lib/intercom-cli.ts";
import { intercomDaemonSocket, intercomDevicesFile, intercomTlsDir } from "../lib/intercom-daemon.ts";
import { connectIntercomLocal } from "../lib/intercom-local-ipc.ts";
import { intercomPeersPath, readIntercomPeers, writeIntercomPeers } from "../lib/intercom-peers.ts";
import { sendRemoteIntercomMessage } from "../lib/intercom-remote-send.ts";
import { ServeAuth } from "../lib/serve-auth.ts";
import { loadOrCreateServeTls } from "../lib/serve-tls.ts";

// `gentle-shell intercom serve|pair|link|unlink|peers` (#3664 T11, T10b; S1, S4-S6): pairing,
// peer config and the per-host daemon. Every case runs through runIntercom or the launcher
// with homes in a fresh temp dir.

const FP = "A".repeat(43);
const TOKEN = "gss_secret_token_for_cli_tests";

function homes(t: test.TestContext) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "gentle-intercom-cli-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const agentHome = join(root, "agent");
	const configHome = join(root, "config");
	return { root, agentHome, configHome, env: { GENTLE_PI_AGENT_HOME: agentHome, GENTLE_PI_CONFIG_HOME: configHome } };
}

function run(env: Record<string, string>, argv: string[]) {
	let stdout = "";
	let stderr = "";
	const code = runIntercom({ argv, env, stdout: (text) => { stdout += text; }, stderr: (text) => { stderr += text; } });
	return { code, stdout, stderr };
}

test("pair --json issues an intercom-only credential the devices file accepts, with this host's fingerprint", (t) => {
	const { configHome, env } = homes(t);
	const result = run(env, ["pair", "--json"]);
	assert.equal(result.code, 0);
	assert.equal(result.stderr, "");
	assert.ok(result.stdout.endsWith("}\n") && result.stdout.split("\n").length === 2, "one JSON line");
	const output = JSON.parse(result.stdout);
	assert.deepEqual(Object.keys(output), ["token", "fingerprint", "scopes"]);
	assert.deepEqual(output.scopes, ["intercom"]);
	const identity = loadOrCreateServeTls(intercomTlsDir(configHome), { commonName: "unused", dnsNames: [], ips: [] });
	assert.equal(identity.created, false, "pair stored the TLS identity the daemon will load");
	assert.equal(output.fingerprint, identity.fingerprint);
	const auth = new ServeAuth({ devicesFile: intercomDevicesFile(configHome), adminToken: "unrelated-admin-token" });
	assert.deepEqual(auth.authenticate(output.token)?.scopes, ["intercom"], "never DEFAULT_PAIR_SCOPES");
	assert.equal(auth.authenticate("gss_not_issued"), undefined);
	const again = JSON.parse(run(env, ["pair", "--json"]).stdout);
	assert.equal(again.fingerprint, output.fingerprint, "the identity is reused");
	assert.notEqual(again.token, output.token, "each pairing is a new credential");
});

test("pair prints the token once with a warning and the exact link line for the other machine", (t) => {
	const { env } = homes(t);
	const result = run(env, ["pair", "--name", "workbox"]);
	assert.equal(result.code, 0);
	assert.equal(result.stderr, "");
	const token = /--token (\S+)/.exec(result.stdout)?.[1];
	const fingerprint = /--fingerprint (\S+)/.exec(result.stdout)?.[1];
	assert.ok(token?.startsWith("gss_") && fingerprint?.length === 43);
	assert.ok(result.stdout.includes(`gentle-shell intercom link workbox <host:port> --token ${token} --fingerprint ${fingerprint}\n`));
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
	assert.deepEqual(run(env, ["unlink", "workbox"]), { code: 0, stdout: "Unlinked peer workbox.\n", stderr: "" });
	assert.deepEqual(run(env, ["unlink", "tars", "--json"]), { code: 0, stdout: `{"name":"tars","removed":true}\n`, stderr: "" });
	assert.deepEqual(readIntercomPeers(agentHome), { status: "valid", config: { peers: [], exposed: [] } });
	const missing = run(env, ["unlink", "tars"]);
	assert.deepEqual(missing, { code: 1, stdout: "", stderr: `gentle-shell intercom: no linked peer named "tars"\n` });
});

test("unknown or missing subcommands and options are usage errors with exit 2", (t) => {
	const { env } = homes(t);
	for (const argv of [[], ["bogus"], ["serve"], ["peers", "--all"], ["unlink"], ["pair", "--name"]]) {
		const result = run(env, argv);
		assert.equal(result.code, 2, argv.join(" "));
		assert.equal(result.stdout, "");
		assert.match(result.stderr, /^gentle-shell intercom: [^\n]+\n$/);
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
	const bad = spawnSync(process.execPath, [bin, "intercom", "bogus"], { env, encoding: "utf8", timeout: 20000 });
	assert.equal(bad.status, 2);
	assert.equal(bad.stderr, `gentle-shell intercom: unknown subcommand "bogus" (expected serve, pair, link, unlink or peers)\n`);
});

const bin = fileURLToPath(new URL("../bin/gentle-shell.mjs", import.meta.url));
const launcherEnv = (root: string) => ({ HOME: root, USERPROFILE: root, PATH: process.env.PATH, GENTLE_SHELL_NO_AUTO_SETUP: "1" });
const launch = (root: string, argv: string[]) => spawnSync(process.execPath, [bin, "intercom", ...argv], { env: launcherEnv(root), encoding: "utf8", timeout: 20000 });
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
	assert.deepEqual(Object.keys(ready), ["host", "port", "fingerprint"]);
	assert.equal(ready.host, "127.0.0.1");
	assert.ok(Number.isInteger(ready.port) && ready.port > 0);
	const paired = launch(root, ["pair", "--name", "workbox", "--address", `127.0.0.1:${ready.port}`]);
	assert.equal(paired.stderr, "");
	assert.equal(paired.status, 0);
	const line = /^ {2}gentle-shell intercom link (.+)$/m.exec(paired.stdout)?.[1] ?? "";
	assert.match(line, new RegExp(`^workbox 127\\.0\\.0\\.1:${ready.port} --token gss_\\S+ --fingerprint ${ready.fingerprint}$`));
	const linked = launch(other, ["link", ...line.split(" ")]);
	assert.equal(linked.stderr, "");
	assert.equal(linked.status, 0);
	const peers = readIntercomPeers(join(other, ".gentle-shell", "agent"));
	assert.ok(peers.status === "valid");
	const local = await connectIntercomLocal(await intercomDaemonSocket(join(root, ".gentle-shell", "agent")));
	t.after(() => local.close());
	assert.deepEqual(await local.register("act-1", "Backend"), { ok: true });
	assert.equal((await sendRemoteIntercomMessage({ peer: peers.config.peers[0], to: "act-1", text: "hello" })).status, "admitted");
	assert.deepEqual(await local.drain("act-1"), { ok: true, messages: ["hello"] });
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

test("serve prints a human ready line and stops cleanly on SIGINT", unix, async (t) => {
	const { root } = homes(t);
	const daemon = await serve(t, root, ["--bind", "127.0.0.1:0"]);
	const match = /^intercom: serving on 127\.0\.0\.1:(\d+) \(fingerprint ([A-Za-z0-9_-]{43})\)\n$/.exec(daemon.ready);
	assert.ok(match, daemon.ready);
	daemon.child.kill("SIGINT");
	assert.equal(await daemon.exited, 0);
	await assertPortFree(Number(match[1]));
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
	const token = /--token (\S+)/.exec(result.stdout)?.[1];
	const fingerprint = /--fingerprint (\S+)/.exec(result.stdout)?.[1];
	assert.ok(result.stdout.includes(`\n  gentle-shell intercom link workbox [fe80::1]:8443 --token ${token} --fingerprint ${fingerprint}\n`));
	assert.ok(!result.stdout.includes("<host:port>"));
	for (const address of ["fe80::1", "workbox.lan:0", "a@b:8443"]) {
		const bad = run(env, ["pair", "--address", address]);
		assert.deepEqual([bad.code, bad.stdout], [2, ""], address);
		assert.match(bad.stderr, /^gentle-shell intercom: [^\n]+\n$/);
	}
});
