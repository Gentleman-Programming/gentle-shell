// `gentle-shell intercom serve|pair|link|unlink|peers|devices|revoke` (#3664 T11, T10b):
// the LAN intercom. `serve` runs this machine's daemon in the foreground on an explicit
// address; the other commands are offline pairing and peer config and never dial a peer.
// `pair` runs on the receiving machine and issues an intercom-only credential named
// after the machine that will hold it; `link` stores it on that machine; `devices` and
// `revoke` manage the issued credentials. Only `pair` prints a token, once.

import { randomBytes } from "node:crypto";
import { isIP } from "node:net";
import { hostname } from "node:os";
import { gentlePiConfigHome, resolveGentlePiAgentHome } from "./agent-home.ts";
import { intercomDevicesFile, intercomTlsDir, startIntercomDaemon } from "./intercom-daemon.ts";
import { IntercomPeersError, readIntercomPeers, writeIntercomPeers, type IntercomPeersConfig } from "./intercom-peers.ts";
import { ServeAuth, type ServeScope } from "./serve-auth.ts";
import { loadOrCreateServeTls } from "./serve-tls.ts";

// The credential grants only list and send, never DEFAULT_PAIR_SCOPES.
const INTERCOM_SCOPES: readonly ServeScope[] = ["intercom"];
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
const USAGE = "expected serve, pair, link, unlink, peers, devices or revoke";

export interface IntercomCliIo {
	argv: string[];
	env: NodeJS.ProcessEnv;
	stdout: (text: string) => void;
	stderr: (text: string) => void;
}

class UsageError extends Error {}

interface Parsed {
	positional: string[];
	options: Map<string, string>;
	json: boolean;
}

function parse(args: string[], valued: readonly string[]): Parsed {
	const positional: string[] = [];
	const options = new Map<string, string>();
	let json = false;
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i];
		if (arg === "--json") json = true;
		else if (valued.includes(arg)) {
			const value = args[(i += 1)];
			if (value === undefined) throw new UsageError(`${arg} needs a value`);
			options.set(arg, value);
		} else if (arg.startsWith("-")) {
			// Only the option's name is reported: a value after "=" can be a token.
			const name = arg.split("=")[0];
			if (name !== arg && valued.includes(name)) throw new UsageError(`option "${name}" takes its value as the next argument, not after "="`);
			throw new UsageError(name !== arg && name === "--json" ? `option "--json" takes no value` : `unknown option "${name}"`);
		}
		else positional.push(arg);
	}
	return { positional, options, json };
}

function positionals(parsed: Parsed, names: string[]): string[] {
	if (parsed.positional.length !== names.length) throw new UsageError(`expected ${names.map((n) => `<${n}>`).join(" ") || "no arguments"}`);
	return parsed.positional;
}

/** Splits `host:port` or `[ipv6]:port`; the host comes back bare. */
function splitAddress(address: string, label: string): { host: string; port: number } {
	const colon = address.lastIndexOf(":");
	if (colon < 1 || !/^\d+$/.test(address.slice(colon + 1))) throw new UsageError(`${label} must be <host:port>`);
	let host = address.slice(0, colon);
	// `[fe80::1]:8443` is how people write an IPv6 address; the peers file and the bind keep it bare.
	if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
	return { host, port: Number(address.slice(colon + 1)) };
}

/** A --bind or --address value: a host name or IP address and a port from `lowestPort` to 65535. */
function checkedAddress(address: string, option: string, lowestPort: number): { host: string; port: number } {
	const parsed = splitAddress(address, option);
	if (parsed.port < lowestPort || parsed.port > 65535 || !(isIP(parsed.host) || /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(parsed.host))) {
		throw new UsageError(`${option} must be <host:port> with a host name or IP address and a port from ${lowestPort} to 65535`);
	}
	return parsed;
}

const showAddress = (host: string, port: number) => `${host.includes(":") ? `[${host}]` : host}:${port}`;

function readPeers(agentHome: string): IntercomPeersConfig {
	const read = readIntercomPeers(agentHome);
	if (read.status === "missing") return { peers: [], exposed: [] };
	if (read.status === "invalid") throw new Error(read.reason);
	return read.config;
}

/** The credentials this machine issued. The admin token is throwaway, never stored or printed. */
function issued(io: IntercomCliIo): ServeAuth {
	return new ServeAuth({ devicesFile: intercomDevicesFile(gentlePiConfigHome(io.env)), adminToken: randomBytes(32).toString("base64url") });
}

function pair(args: string[], io: IntercomCliIo): void {
	const parsed = parse(args, ["--for", "--name", "--address"]);
	positionals(parsed, []);
	const address = parsed.options.get("--address");
	if (address !== undefined) checkedAddress(address, "--address", 1);
	// The credential is named after the machine that will hold it, so `revoke` can tell them apart.
	const holder = parsed.options.get("--for") ?? `peer-${randomBytes(3).toString("hex")}`;
	if (!NAME.test(holder)) throw new UsageError("--for must be 1-32 letters, digits, dots, dashes, or underscores");
	// --name is this machine's name in the printed link line.
	const name = parsed.options.get("--name") ?? (hostname().split(".")[0].replace(/[^A-Za-z0-9._-]/g, "").slice(0, 32) || "peer");
	if (!NAME.test(name)) throw new UsageError("--name must be 1-32 letters, digits, dots, dashes, or underscores");
	const { fingerprint } = loadOrCreateServeTls(intercomTlsDir(gentlePiConfigHome(io.env)), { commonName: "gentle-shell intercom", dnsNames: [hostname()], ips: [] });
	const auth = issued(io);
	const redeemed = auth.redeem(auth.mintPairingCode(INTERCOM_SCOPES).code, holder);
	if ("error" in redeemed) throw new Error(`could not issue a credential (${redeemed.error})`);
	const { token, device } = redeemed;
	if (parsed.json) {
		io.stdout(`${JSON.stringify({ token, fingerprint, scopes: [...INTERCOM_SCOPES], device: { id: device.id, name: device.name } })}\n`);
		return;
	}
	io.stdout([
		`Issued an intercom-only credential (list and send, nothing else) for ${holder} to reach this machine.`,
		"The token is a secret and is shown once: it is not stored here, only its hash.",
		`Credential:  ${device.name} (${device.id}), revoke it here with: gentle-shell intercom revoke ${device.id}`,
		`Token:       ${token}`,
		`Fingerprint: ${fingerprint}`,
		address === undefined ? "On the other machine, run (with this machine's intercom address as <host:port>):" : "On the other machine, run:",
		`  gentle-shell intercom link ${name} ${address ?? "<host:port>"} --token ${token} --fingerprint ${fingerprint}`,
		"",
	].join("\n"));
}

function link(args: string[], io: IntercomCliIo): void {
	const parsed = parse(args, ["--token", "--fingerprint"]);
	const [name, address] = positionals(parsed, ["name", "host:port"]);
	const token = parsed.options.get("--token");
	const fingerprint = parsed.options.get("--fingerprint");
	if (token === undefined) throw new UsageError("--token is required");
	if (fingerprint === undefined) throw new UsageError("--fingerprint is required");
	const { host, port } = splitAddress(address, "the address");
	const agentHome = resolveGentlePiAgentHome(io.env);
	const config = readPeers(agentHome);
	const replaced = config.peers.some((peer) => peer.name === name);
	const peers = [...config.peers.filter((peer) => peer.name !== name), { name, host, port, tlsFingerprint: fingerprint, token }];
	try {
		writeIntercomPeers(agentHome, { ...config, peers });
	} catch (error) {
		// Validation messages name the field, never its value.
		if (error instanceof IntercomPeersError && error.code !== "invalid_path") throw new UsageError(error.message);
		throw error;
	}
	io.stdout(parsed.json
		? `${JSON.stringify({ name, host, port, fingerprint, replaced })}\n`
		: `${replaced ? "Replaced" : "Linked"} peer ${name} at ${address}.\n`);
}

function unlink(args: string[], io: IntercomCliIo): number {
	const parsed = parse(args, []);
	const [name] = positionals(parsed, ["name"]);
	const agentHome = resolveGentlePiAgentHome(io.env);
	const config = readPeers(agentHome);
	if (!config.peers.some((peer) => peer.name === name)) {
		io.stderr(`gentle-shell intercom: no linked peer named "${name}"\n`);
		return 1;
	}
	writeIntercomPeers(agentHome, { ...config, peers: config.peers.filter((peer) => peer.name !== name) });
	const note = `the credential stays valid on ${name} until it is revoked there with: gentle-shell intercom revoke`;
	io.stdout(parsed.json
		? `${JSON.stringify({ name, removed: true, credentialRevoked: false, note })}\n`
		: `Unlinked peer ${name}. Its credential stays valid on ${name} until it is revoked there with: gentle-shell intercom revoke\n`);
	return 0;
}

function peers(args: string[], io: IntercomCliIo): void {
	const parsed = parse(args, []);
	positionals(parsed, []);
	const list = readPeers(resolveGentlePiAgentHome(io.env)).peers
		.map((peer) => ({ name: peer.name, host: peer.host, port: peer.port, fingerprint: peer.tlsFingerprint ?? null }));
	if (parsed.json) io.stdout(`${JSON.stringify({ peers: list })}\n`);
	else if (list.length === 0) io.stdout("No intercom peers linked.\n");
	else io.stdout(list.map((peer) => `${peer.name}  ${showAddress(peer.host, peer.port)}  ${peer.fingerprint ?? "(no fingerprint)"}\n`).join(""));
}

function devices(args: string[], io: IntercomCliIo): void {
	const parsed = parse(args, []);
	positionals(parsed, []);
	// Fields are picked one by one so a token hash can never reach the output.
	const list = issued(io).listDevices()
		.map((device) => ({ id: device.id, name: device.name, scopes: device.scopes, createdAt: device.createdAt, lastUsedAt: device.lastUsedAt ?? null }));
	if (parsed.json) io.stdout(`${JSON.stringify({ devices: list })}\n`);
	else if (list.length === 0) io.stdout("No intercom credentials issued.\n");
	else io.stdout(list.map((d) => `${d.id}  ${d.name}  ${d.scopes.join(",")}  created ${d.createdAt}  last used ${d.lastUsedAt ?? "never"}\n`).join(""));
}

function revoke(args: string[], io: IntercomCliIo): number {
	const parsed = parse(args, []);
	const [target] = positionals(parsed, ["id|name"]);
	const auth = issued(io);
	const all = auth.listDevices();
	const byId = all.filter((device) => device.id === target);
	const matches = byId.length > 0 ? byId : all.filter((device) => device.name === target);
	if (matches.length > 1) throw new UsageError(`more than one credential is named "${target}"; revoke one by id: ${matches.map((device) => device.id).join(", ")}`);
	if (matches.length === 0) {
		io.stderr(`gentle-shell intercom: no intercom credential with id or name "${target}"\n`);
		return 1;
	}
	const [{ id, name }] = matches;
	auth.revoke(id);
	io.stdout(parsed.json
		? `${JSON.stringify({ id, name, revoked: true })}\n`
		: `Revoked intercom credential ${name} (${id}). A running intercom daemon rejects it immediately; it reloads the devices file.\n`);
	return 0;
}

function serveArgs(args: string[]) {
	const parsed = parse(args, ["--bind"]);
	positionals(parsed, []);
	const bind = parsed.options.get("--bind");
	if (bind === undefined) throw new UsageError("--bind <host:port> is required");
	return { ...checkedAddress(bind, "--bind", 0), json: parsed.json };
}

/** Runs the daemon on the given address, always over TLS, until SIGINT or SIGTERM. */
async function serve({ host, port, json }: ReturnType<typeof serveArgs>, io: IntercomCliIo): Promise<void> {
	const daemon = await startIntercomDaemon({ agentHome: resolveGentlePiAgentHome(io.env), configHome: gentlePiConfigHome(io.env), host, port });
	const stopped = new Promise<void>((resolve) => {
		const stop = () => { process.off("SIGINT", stop); process.off("SIGTERM", stop); resolve(); };
		process.on("SIGINT", stop);
		process.on("SIGTERM", stop);
	});
	io.stdout(json
		? `${JSON.stringify({ host, port: daemon.port, fingerprint: daemon.fingerprint })}\n`
		: `intercom: serving on ${showAddress(host, daemon.port)} (fingerprint ${daemon.fingerprint})\n`);
	await stopped;
	await daemon.close();
}

/**
 * Runs one `gentle-shell intercom` subcommand: 0 ok, 1 failed, 2 usage error. `serve`
 * answers with a promise that settles when the daemon stops; the others answer at once.
 */
export function runIntercom(io: IntercomCliIo): number | Promise<number> {
	const [command, ...args] = io.argv;
	const failed = (error: unknown) => {
		io.stderr(`gentle-shell intercom: ${error instanceof Error ? error.message : String(error)}\n`);
		return error instanceof UsageError ? 2 : 1;
	};
	try {
		if (command === "serve") return serve(serveArgs(args), io).then(() => 0, failed);
		if (command === "pair") pair(args, io);
		else if (command === "link") link(args, io);
		else if (command === "unlink") return unlink(args, io);
		else if (command === "peers") peers(args, io);
		else if (command === "devices") devices(args, io);
		else if (command === "revoke") return revoke(args, io);
		else throw new UsageError(command === undefined ? `missing subcommand (${USAGE})` : `unknown subcommand "${command}" (${USAGE})`);
		return 0;
	} catch (error) {
		return failed(error);
	}
}
