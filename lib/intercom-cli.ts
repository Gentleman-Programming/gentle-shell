// `gentle-shell intercom pair|link|unlink|peers|devices|revoke` (#3664 T11): offline
// pairing and peer config for the LAN intercom. Nothing here dials a peer or opens a
// listener. `pair` runs on the receiving machine and issues an intercom-only credential
// named after the machine that will hold it; `link` stores it on that machine;
// `devices` and `revoke` manage the issued credentials. Only `pair` prints a token, once.

import { randomBytes } from "node:crypto";
import { readSync } from "node:fs";
import { hostname } from "node:os";
import { isatty, type ReadStream } from "node:tty";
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
const USAGE = "expected pair, link, unlink, peers, devices or revoke";

export interface IntercomCliIo {
	argv: string[];
	env: NodeJS.ProcessEnv;
	/** Standard input up to its first line; read only by `link --token -`. */
	stdin: () => string;
	stdout: (text: string) => void;
	stderr: (text: string) => void;
}

// Bytes asked for per read: read granularity only, not a limit on the token's length.
const READ_CHUNK_BYTES = 256;

/** Standard input as `readTokenLine` uses it; tests pass a fake. */
export interface TokenInput {
	isTTY: boolean;
	setRawMode: (raw: boolean) => void;
	read: (buffer: Buffer) => number;
}

const standardInput = (): TokenInput => ({
	isTTY: isatty(0),
	setRawMode: (raw) => { (process.stdin as ReadStream).setRawMode(raw); },
	read: (buffer) => {
		for (;;) {
			try {
				return readSync(0, buffer);
			} catch (error) {
				// process.stdin reopens a terminal fd 0 non-blocking, so wait for the next keystroke.
				if ((error as NodeJS.ErrnoException).code !== "EAGAIN") throw error;
				Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
			}
		}
	},
});

/**
 * Reads standard input up to its first newline, for `link --token -`, so the token never
 * reaches shell history or the process list. A terminal gets a prompt on `prompt` first and
 * is read in raw mode, so the pasted token is not echoed to the screen or its scrollback.
 */
export function readTokenLine(prompt: (text: string) => void, input: TokenInput = standardInput()): string {
	const chunk = Buffer.alloc(READ_CHUNK_BYTES);
	if (!input.isTTY) {
		let text = "";
		for (let read = input.read(chunk); read > 0; read = input.read(chunk)) {
			text += chunk.toString("utf8", 0, read);
			if (text.includes("\n")) break;
		}
		return text;
	}
	prompt("Paste the intercom token and press Enter (it is not shown): ");
	// Raw mode also turns off the terminal's own Enter, Backspace, Ctrl+C and Ctrl+D, so they are handled here.
	input.setRawMode(true);
	const bytes: number[] = [];
	try {
		for (let read = input.read(chunk); read > 0; read = input.read(chunk)) {
			for (const byte of chunk.subarray(0, read)) {
				if (byte === 0x0d || byte === 0x0a || byte === 0x04) return Buffer.from(bytes).toString("utf8");
				if (byte === 0x03) throw new Error("--token - was cancelled");
				if (byte === 0x7f || byte === 0x08) bytes.pop();
				else bytes.push(byte);
			}
		}
		return Buffer.from(bytes).toString("utf8");
	} finally {
		input.setRawMode(false);
		// Enter was not echoed either; end the prompt's line.
		prompt("\n");
	}
}

class UsageError extends Error {}

interface Parsed {
	positional: string[];
	options: Map<string, string>;
	json: boolean;
	switches: Set<string>;
}

function parse(args: string[], valued: readonly string[], switchable: readonly string[] = []): Parsed {
	const positional: string[] = [];
	const options = new Map<string, string>();
	const switches = new Set<string>();
	let json = false;
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i];
		if (arg === "--json") json = true;
		else if (switchable.includes(arg)) switches.add(arg);
		else if (valued.includes(arg)) {
			const value = args[(i += 1)];
			if (value === undefined) throw new UsageError(`${arg} needs a value`);
			options.set(arg, value);
		} else if (arg.startsWith("-")) {
			// Only the option's name is reported: a value after "=" can be a token.
			const name = arg.split("=")[0];
			if (name !== arg && valued.includes(name)) throw new UsageError(`option "${name}" takes its value as the next argument, not after "="`);
			throw new UsageError(name !== arg && (name === "--json" || switchable.includes(name)) ? `option "${name}" takes no value` : `unknown option "${name}"`);
		}
		else positional.push(arg);
	}
	return { positional, options, json, switches };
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

/** The credentials this machine issued. The admin token is throwaway, never stored or printed. */
function issued(io: IntercomCliIo): ServeAuth {
	return new ServeAuth({ devicesFile: intercomDevicesFile(gentlePiConfigHome(io.env)), adminToken: randomBytes(32).toString("base64url") });
}

function pair(args: string[], io: IntercomCliIo): void {
	const parsed = parse(args, ["--for", "--name"], ["--replace"]);
	positionals(parsed, []);
	// The credential is named after the machine that will hold it, so `revoke` can tell them apart.
	const holder = parsed.options.get("--for") ?? `peer-${randomBytes(3).toString("hex")}`;
	if (!NAME.test(holder)) throw new UsageError("--for must be 1-32 letters, digits, dots, dashes, or underscores");
	// --name is this machine's name in the printed link line.
	const name = parsed.options.get("--name") ?? (hostname().split(".")[0].replace(/[^A-Za-z0-9._-]/g, "").slice(0, 32) || "peer");
	if (!NAME.test(name)) throw new UsageError("--name must be 1-32 letters, digits, dots, dashes, or underscores");
	const auth = issued(io);
	// One live credential per holder name, so `revoke <name>` stays unambiguous.
	const earlier = auth.listDevices().filter((device) => device.name === holder).map((device) => device.id);
	if (earlier.length > 0 && !parsed.switches.has("--replace")) throw new UsageError(`a live credential is already named "${holder}" (${earlier.join(", ")}); pass --replace to issue a new one and revoke it`);
	const { fingerprint } = loadOrCreateServeTls(intercomTlsDir(gentlePiConfigHome(io.env)), { commonName: "gentle-shell intercom", dnsNames: [hostname()], ips: [] });
	const redeemed = auth.redeem(auth.mintPairingCode(INTERCOM_SCOPES).code, holder);
	if ("error" in redeemed) throw new Error(`could not issue a credential (${redeemed.error})`);
	// The new credential exists before the old ones go, so a failed issue never leaves the holder with none.
	for (const id of earlier) auth.revoke(id);
	const { token, device } = redeemed;
	const linkCommand = `gentle-shell intercom link ${name} <host:port> --token - --fingerprint ${fingerprint}`;
	if (parsed.json) {
		io.stdout(`${JSON.stringify({ token, fingerprint, scopes: [...INTERCOM_SCOPES], device: { id: device.id, name: device.name }, linkCommand, revoked: earlier })}\n`);
		return;
	}
	io.stdout([
		`Issued an intercom-only credential (list and send, nothing else) for ${holder} to reach this machine.`,
		...(earlier.length > 0 ? [`Revoked the earlier credential named ${holder} (${earlier.join(", ")}); its token no longer works.`] : []),
		"The token is a secret and is shown once: it is not stored here, only its hash.",
		`Credential:  ${device.name} (${device.id}), revoke it here with: gentle-shell intercom revoke ${device.id}`,
		`Fingerprint: ${fingerprint}`,
		"Token:",
		token,
		"On the other machine, run this with this machine's intercom address as <host:port>, and paste the token when it asks for it",
		"(or append `< <token-file>` to read it from a file; never put the token itself on the command line):",
		`  ${linkCommand}`,
		"",
	].join("\n"));
}

function link(args: string[], io: IntercomCliIo): void {
	const parsed = parse(args, ["--token", "--fingerprint"]);
	const [name, address] = positionals(parsed, ["name", "host:port"]);
	let token = parsed.options.get("--token");
	const fingerprint = parsed.options.get("--fingerprint");
	if (token === undefined) throw new UsageError("--token is required");
	if (fingerprint === undefined) throw new UsageError("--fingerprint is required");
	const colon = address.lastIndexOf(":");
	if (colon < 1 || !/^\d+$/.test(address.slice(colon + 1))) throw new UsageError("the address must be <host:port>");
	let host = address.slice(0, colon);
	// `[fe80::1]:8443` is how people write an IPv6 address; the peers file keeps it bare.
	if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
	const port = Number(address.slice(colon + 1));
	// Read after the address parses, so a malformed one fails before anyone pastes a secret.
	if (token === "-") {
		token = io.stdin().split("\n")[0].trim();
		if (token === "") throw new UsageError("--token - read an empty token from standard input");
	}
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
	else io.stdout(list.map((peer) => `${peer.name}  ${peer.host.includes(":") ? `[${peer.host}]` : peer.host}:${peer.port}  ${peer.fingerprint ?? "(no fingerprint)"}\n`).join(""));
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

/** Runs one `gentle-shell intercom` subcommand: 0 ok, 1 failed, 2 usage error. */
export function runIntercom(io: IntercomCliIo): number {
	const [command, ...args] = io.argv;
	try {
		if (command === "pair") pair(args, io);
		else if (command === "link") link(args, io);
		else if (command === "unlink") return unlink(args, io);
		else if (command === "peers") peers(args, io);
		else if (command === "devices") devices(args, io);
		else if (command === "revoke") return revoke(args, io);
		else throw new UsageError(command === undefined ? `missing subcommand (${USAGE})` : `unknown subcommand "${command}" (${USAGE})`);
		return 0;
	} catch (error) {
		io.stderr(`gentle-shell intercom: ${error instanceof Error ? error.message : String(error)}\n`);
		return error instanceof UsageError ? 2 : 1;
	}
}
