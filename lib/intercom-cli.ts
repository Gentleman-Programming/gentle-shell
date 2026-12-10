// `gentle-shell intercom pair|link|unlink|peers` (#3664 T11): offline pairing and peer
// config for the LAN intercom. Nothing here dials a peer or opens a listener.
// `pair` runs on the receiving machine and issues an intercom-only credential; `link`
// stores it on the connecting machine. A token is printed only by `pair`, once.

import { randomBytes } from "node:crypto";
import { hostname } from "node:os";
import { join } from "node:path";
import { gentlePiConfigHome, resolveGentlePiAgentHome } from "./agent-home.ts";
import { IntercomPeersError, readIntercomPeers, writeIntercomPeers, type IntercomPeersConfig } from "./intercom-peers.ts";
import { ServeAuth, type ServeScope } from "./serve-auth.ts";
import { loadOrCreateServeTls } from "./serve-tls.ts";

/** The serve directory whose `tls/` folder holds this machine's intercom TLS identity. */
export function intercomTlsDir(configHome: string): string {
	return join(configHome, "intercom");
}

/** The owner-only devices file holding the hashes of the credentials `pair` issued. */
export function intercomDevicesFile(configHome: string): string {
	return join(configHome, "intercom", "devices.json");
}

// The credential grants only list and send, never DEFAULT_PAIR_SCOPES.
const INTERCOM_SCOPES: readonly ServeScope[] = ["intercom"];
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
const USAGE = "expected pair, link, unlink or peers";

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
		} else if (arg.startsWith("-")) throw new UsageError(`unknown option "${arg}"`);
		else positional.push(arg);
	}
	return { positional, options, json };
}

function positionals(parsed: Parsed, names: string[]): string[] {
	if (parsed.positional.length !== names.length) throw new UsageError(`expected ${names.map((n) => `<${n}>`).join(" ") || "no arguments"}`);
	return parsed.positional;
}

function readPeers(agentHome: string): IntercomPeersConfig {
	const read = readIntercomPeers(agentHome);
	if (read.status === "missing") return { peers: [], exposed: [] };
	if (read.status === "invalid") throw new Error(read.reason);
	return read.config;
}

function pair(args: string[], io: IntercomCliIo): void {
	const parsed = parse(args, ["--name"]);
	positionals(parsed, []);
	const name = parsed.options.get("--name") ?? (hostname().split(".")[0].replace(/[^A-Za-z0-9._-]/g, "").slice(0, 32) || "peer");
	if (!NAME.test(name)) throw new UsageError("--name must be 1-32 letters, digits, dots, dashes, or underscores");
	const configHome = gentlePiConfigHome(io.env);
	const { fingerprint } = loadOrCreateServeTls(intercomTlsDir(configHome), { commonName: "gentle-shell intercom", dnsNames: [hostname()], ips: [] });
	// The admin token is never stored or printed: this process only issues one credential.
	const auth = new ServeAuth({ devicesFile: intercomDevicesFile(configHome), adminToken: randomBytes(32).toString("base64url") });
	const redeemed = auth.redeem(auth.mintPairingCode(INTERCOM_SCOPES).code, `intercom ${name}`);
	if ("error" in redeemed) throw new Error(`could not issue a credential (${redeemed.error})`);
	const { token } = redeemed;
	if (parsed.json) {
		io.stdout(`${JSON.stringify({ token, fingerprint, scopes: [...INTERCOM_SCOPES] })}\n`);
		return;
	}
	io.stdout([
		"Issued an intercom-only credential (list and send, nothing else) for this machine.",
		"The token is a secret and is shown once: it is not stored here, only its hash.",
		`Token:       ${token}`,
		`Fingerprint: ${fingerprint}`,
		"On the other machine, run (with this machine's intercom address as <host:port>):",
		`  gentle-shell intercom link ${name} <host:port> --token ${token} --fingerprint ${fingerprint}`,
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
	const colon = address.lastIndexOf(":");
	if (colon < 1 || !/^\d+$/.test(address.slice(colon + 1))) throw new UsageError("the address must be <host:port>");
	let host = address.slice(0, colon);
	// `[fe80::1]:8443` is how people write an IPv6 address; the peers file keeps it bare.
	if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
	const port = Number(address.slice(colon + 1));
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
	io.stdout(parsed.json ? `${JSON.stringify({ name, removed: true })}\n` : `Unlinked peer ${name}.\n`);
	return 0;
}

function peers(args: string[], io: IntercomCliIo): void {
	const parsed = parse(args, []);
	positionals(parsed, []);
	const list = readPeers(resolveGentlePiAgentHome(io.env)).peers
		.map((peer) => ({ name: peer.name, host: peer.host, port: peer.port, fingerprint: peer.tlsFingerprint ?? null }));
	if (parsed.json) io.stdout(`${JSON.stringify({ peers: list })}\n`);
	else if (list.length === 0) io.stdout("No intercom peers linked.\n");
	else io.stdout(list.map((peer) => `${peer.name}  ${peer.host.includes(":") ? `[${peer.host}]` : peer.host}:${peer.port}  ${peer.fingerprint ?? "(no fingerprint)"}\n`).join(""));
}

/** Runs one `gentle-shell intercom` subcommand: 0 ok, 1 failed, 2 usage error. */
export function runIntercom(io: IntercomCliIo): number {
	const [command, ...args] = io.argv;
	try {
		if (command === "pair") pair(args, io);
		else if (command === "link") link(args, io);
		else if (command === "unlink") return unlink(args, io);
		else if (command === "peers") peers(args, io);
		else throw new UsageError(command === undefined ? `missing subcommand (${USAGE})` : `unknown subcommand "${command}" (${USAGE})`);
		return 0;
	} catch (error) {
		io.stderr(`gentle-shell intercom: ${error instanceof Error ? error.message : String(error)}\n`);
		return error instanceof UsageError ? 2 : 1;
	}
}
