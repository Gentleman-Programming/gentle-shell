// Peer configuration for the LAN intercom: the machines the user explicitly linked
// (`peers`) and the sessions that opted in to be listed (`exposed`). This module is
// pure config storage and validation: it never dials a peer, starts a listener, or
// discovers anything. The later outbound/inbound modules consume these plain records.
//
// The per-peer `token` is the credential received from pairing. It lives only in the
// owner-only file under the agent home, never in a repository, and this module never
// logs a config value or puts one in an error message: a malformed file is reported
// by a fixed reason, because Node's JSON parser quotes the input it could not read.

import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { BlockList, isIP, isIPv6 } from "node:net";
import { dirname, isAbsolute, join } from "node:path";
import { INTERCOM_NAME_CHARS } from "./intercom-bridge.ts";

export interface IntercomPeer {
	name: string;
	host: string;
	port: number;
	/** SHA-256 of the peer certificate, base64url (the format `serve-tls` pins). */
	tlsFingerprint?: string;
	/** Opaque pairing credential. Stored, never printed. */
	token: string;
	/** The person trusts this machine (S36): a message to it asks nothing. `link` writes a new entry, so it starts without it. */
	trusted?: true;
}

export interface IntercomExposedSession {
	sessionId: string;
	alias: string;
}

export interface IntercomPeersConfig {
	peers: IntercomPeer[];
	exposed: IntercomExposedSession[];
}

export type IntercomPeersRead =
	| { status: "missing" }
	| { status: "invalid"; reason: string }
	| { status: "valid"; config: IntercomPeersConfig };

export class IntercomPeersError extends Error {
	readonly code: "invalid_path" | "invalid_config" | "duplicate_peer" | "duplicate_exposed";

	constructor(code: IntercomPeersError["code"], message: string) {
		super(message);
		this.code = code;
		this.name = "IntercomPeersError";
	}
}

// A machine alias is a short, human-typed label, so only a simple charset is accepted:
// no spaces, separators, or lookalike whitespace that would make `machine / alias` ambiguous.
const NAME = new RegExp(`^[A-Za-z0-9][A-Za-z0-9._-]{0,${INTERCOM_NAME_CHARS - 1}}$`);
// pi's session ID charset, as the transport and resume handoff already use.
const SESSION_ID = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
const TLS_FINGERPRINT = /^[A-Za-z0-9_-]{43}$/;
const MAX_TOKEN_LENGTH = 512;
// Linked machines and opted-in sessions are hand-made entries; a longer list is refused, not truncated.
const MAX_ENTRIES = 256;
const UNSAFE_SECRET_CHAR = /[\s\u0000-\u001f\u007f]/;
// Whitespace, controls, and every character that would change a URL authority (user info,
// port, IPv6 brackets, path, query, fragment), plus `< > ^ | %` for defense in depth (so no
// percent-encoding or IPv6 zone ID either). `:` is allowed only inside an IPv6 literal,
// stored unbracketed because the socket connect that consumes `host` resolves `[::1]` as a name.
const UNSAFE_HOST_CHAR = /[\s/\\@\[\]?#<>^|%\u0000-\u001f\u007f]/;

const TAILNET = new BlockList();
TAILNET.addSubnet("100.64.0.0", 10, "ipv4");
TAILNET.addSubnet("fd7a:115c:a1e0::", 48, "ipv6");

/** Whether a linked peer's `host` is a Tailscale address or MagicDNS name, so a message to it asks nothing. The pinned certificate still decides who answers there. */
export function isTailnetHost(host: string): boolean {
	const family = isIP(host);
	return family === 0 ? /^(?:[a-z0-9-]+\.)+ts\.net$/i.test(host) : TAILNET.check(host, family === 6 ? "ipv6" : "ipv4");
}

export function intercomPeersPath(agentHome: string): string {
	if (typeof agentHome !== "string" || agentHome.includes("\0") || !isAbsolute(agentHome)) {
		throw new IntercomPeersError("invalid_path", "agent home must be an absolute path");
	}
	return join(agentHome, "gentle-agents", "intercom-peers.json");
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalid(message: string): never {
	throw new IntercomPeersError("invalid_config", message);
}

function name(value: unknown, label: string): string {
	if (typeof value !== "string" || !NAME.test(value)) invalid(`${label} must be 1-32 letters, digits, dots, dashes, or underscores`);
	return value;
}

function host(value: unknown, label: string): string {
	if (
		typeof value !== "string" || value.length === 0 || value.length > 253 || value.trim() !== value ||
		UNSAFE_HOST_CHAR.test(value) || (value.includes(":") && !isIPv6(value))
	) {
		invalid(`${label} must be a host name or IP address without a scheme`);
	}
	return value;
}

function port(value: unknown, label: string): number {
	if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > 65535) invalid(`${label} must be a TCP port from 1 to 65535`);
	return value as number;
}

function token(value: unknown, label: string): string {
	if (typeof value !== "string" || value.length === 0 || value.length > MAX_TOKEN_LENGTH || UNSAFE_SECRET_CHAR.test(value)) {
		invalid(`${label} must be a non-empty pairing token without whitespace`);
	}
	return value;
}

function tlsFingerprint(value: unknown, label: string): string {
	if (typeof value !== "string" || !TLS_FINGERPRINT.test(value)) invalid(`${label} must be a base64url SHA-256 certificate fingerprint`);
	return value;
}

/** Validates and rebuilds the config from known fields only, so parsed junk cannot be re-written. */
function normalizeConfig(value: unknown): IntercomPeersConfig {
	if (!isRecord(value) || !Array.isArray(value.peers) || !Array.isArray(value.exposed)) {
		invalid("intercom peers config must contain peers and exposed arrays");
	}
	if (value.peers.length > MAX_ENTRIES) invalid(`intercom peers config must list at most ${MAX_ENTRIES} peers`);
	if (value.exposed.length > MAX_ENTRIES) invalid(`intercom peers config must list at most ${MAX_ENTRIES} exposed sessions`);

	const peers: IntercomPeer[] = [];
	const peerNames = new Set<string>();
	for (const [index, entry] of value.peers.entries()) {
		if (!isRecord(entry)) invalid(`peer ${index + 1} is not an object`);
		const peerName = name(entry.name, `peer ${index + 1} name`);
		// DNS names are case-insensitive; `Workbox` and `workbox` would be the same machine.
		const key = peerName.toLowerCase();
		if (peerNames.has(key)) throw new IntercomPeersError("duplicate_peer", `duplicate peer name "${peerName}"`);
		peerNames.add(key);
		const peer: IntercomPeer = {
			name: peerName,
			host: host(entry.host, `peer "${peerName}" host`),
			port: port(entry.port, `peer "${peerName}" port`),
			token: token(entry.token, `peer "${peerName}" token`),
		};
		if (entry.tlsFingerprint !== undefined) peer.tlsFingerprint = tlsFingerprint(entry.tlsFingerprint, `peer "${peerName}" TLS fingerprint`);
		if (entry.trusted === true) peer.trusted = true;
		peers.push(peer);
	}

	const exposed: IntercomExposedSession[] = [];
	const sessionIds = new Set<string>();
	const aliases = new Set<string>();
	for (const [index, entry] of value.exposed.entries()) {
		if (!isRecord(entry)) invalid(`exposed session ${index + 1} is not an object`);
		const alias = name(entry.alias, `exposed session ${index + 1} alias`);
		if (typeof entry.sessionId !== "string" || !SESSION_ID.test(entry.sessionId)) {
			invalid(`exposed session ${index + 1} has an invalid session ID`);
		}
		const sessionId = entry.sessionId;
		if (sessionIds.has(sessionId)) throw new IntercomPeersError("duplicate_exposed", `duplicate exposed session "${sessionId}"`);
		if (aliases.has(alias.toLowerCase())) throw new IntercomPeersError("duplicate_exposed", `duplicate exposed alias "${alias}"`);
		sessionIds.add(sessionId);
		aliases.add(alias.toLowerCase());
		exposed.push({ sessionId, alias });
	}

	return { peers, exposed };
}

function parseConfig(raw: string): IntercomPeersConfig {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
	} catch {
		// Never propagate the parser message: it quotes the input, which may hold a token.
		throw new IntercomPeersError("invalid_config", "intercom peers file is not valid JSON");
	}
	return normalizeConfig(parsed);
}

/**
 * `missing` when the file is absent, `invalid` with a token-free reason when it cannot
 * be read or does not match the shape. An absolute agent home is required so a relative
 * value cannot place pairing credentials inside a repository.
 */
export function readIntercomPeers(agentHome: string): IntercomPeersRead {
	const path = intercomPeersPath(agentHome);
	let raw: string;
	try {
		raw = readFileSync(path, "utf8");
	} catch (error) {
		const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
		if (code === "ENOENT") return { status: "missing" };
		return { status: "invalid", reason: "intercom peers file could not be read" };
	}
	try {
		return { status: "valid", config: parseConfig(raw) };
	} catch (error) {
		return {
			status: "invalid",
			reason: error instanceof IntercomPeersError ? error.message : "intercom peers file is invalid",
		};
	}
}

/** Validates a config exactly as `writeIntercomPeers` does, without writing; throws `IntercomPeersError`. */
export function validateIntercomPeers(config: IntercomPeersConfig): void {
	normalizeConfig(config);
}

/**
 * Validates the config first, then atomically replaces the owner-only (0600) file.
 * A rejected config leaves any stored file untouched.
 */
export function writeIntercomPeers(agentHome: string, config: IntercomPeersConfig): string {
	const path = intercomPeersPath(agentHome);
	const normalized = normalizeConfig(config);
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const temporary = `${path}.${randomUUID()}.tmp`;
	try {
		writeFileSync(temporary, `${JSON.stringify(normalized)}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
		renameSync(temporary, path);
		// `mode` is filtered by the process umask; the stored token file is always owner-only.
		chmodSync(path, 0o600);
	} finally {
		try { unlinkSync(temporary); } catch { /* Rename consumed the temporary file. */ }
	}
	return path;
}
