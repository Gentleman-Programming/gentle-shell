// The per-host intercom daemon: one process per machine owns the LAN bridge and
// Pi sessions register with it over the owner-only local socket. The bridge lists
// exactly the live registrations and routes each delivery to the registered
// inbox. Credentials are minted by the CLI's pairing, never here.

import { randomBytes } from "node:crypto";
import { statSync } from "node:fs";
import { isIP } from "node:net";
import { join, resolve } from "node:path";
import { gentlePiConfigHome } from "./agent-home.ts";
import { runtimeSocketDirectory } from "./agents-session-transport.ts";
import { formatRemoteRecipient, startIntercomBridge } from "./intercom-bridge.ts";
import { startIntercomLocalIpc } from "./intercom-local-ipc.ts";
import { readIntercomPeers } from "./intercom-peers.ts";
import { readDevicesFile, ServeAuth, writeDevicesFile, type PublicDevice } from "./serve-auth.ts";
import { loadOrCreateServeTls } from "./serve-tls.ts";

export interface IntercomDaemonOptions {
	agentHome: string;
	/** Where the TLS identity and paired devices live; the Gentle AI config home by default. */
	configHome?: string;
	/** The address to bind, given explicitly: the daemon has no default that exposes it to the subnet. */
	host: string;
	port: number;
	socketPath?: string;
}

export interface IntercomDaemon {
	port: number;
	/** The certificate fingerprint peers pin. */
	fingerprint: string;
	/** The devices this bridge accepts, as currently stored; pairing mints intercom credentials on it. */
	readonly auth: ServeAuth;
	close(): Promise<void>;
}

/** The serve directory whose `tls/` folder holds this machine's intercom TLS identity. */
export function intercomTlsDir(configHome: string): string {
	return join(configHome, "intercom");
}

/** The owner-only devices file holding the hashes of the credentials `pair` issued. */
export function intercomDevicesFile(configHome: string): string {
	return join(intercomTlsDir(configHome), "devices.json");
}

/**
 * Whether the person trusts a credential's machine to wake their agents (S36). The mark lives in the credential's own
 * record, so revoking or replacing the credential drops it, and only the exact value `true` counts.
 */
export function isTrustedDevice(device: PublicDevice): boolean {
	return (device as { trusted?: unknown }).trusted === true;
}

/** Marks or unmarks one credential; only `gentle-shell intercom trust|untrust` calls it. */
export function setDeviceTrust(devicesFile: string, id: string, trusted: boolean): void {
	writeDevicesFile(devicesFile, readDevicesFile(devicesFile).map((device) => {
		if (device.id !== id) return device;
		const { trusted: _earlier, ...record } = device as typeof device & { trusted?: unknown };
		return trusted ? { ...record, trusted } : record;
	}));
}

/** The daemon's TLS identity and paired devices, under the config home. */
export function intercomDaemonPaths(configHome: string = gentlePiConfigHome()) {
	return { serveDir: intercomTlsDir(configHome), devicesFile: intercomDevicesFile(configHome) };
}

/**
 * The daemon's default local socket, in the agent home's short per-user runtime
 * directory that the session transport also uses: a socket under a deep agent
 * home would pass the unix socket path limit. The transport only touches
 * `<token>.sock` names its presence records point at, never this one.
 */
export async function intercomDaemonSocket(agentHome: string): Promise<string> {
	return join(await runtimeSocketDirectory(resolve(agentHome)), "intercom.sock");
}

/** Starts the local socket first, so a second daemon fails before it touches the bridge port. */
export async function startIntercomDaemon(options: IntercomDaemonOptions): Promise<IntercomDaemon> {
	// An empty host would bind every interface: refuse it before anything is created.
	if (options.host.trim() === "") throw new Error("The intercom daemon needs an explicit host to bind");
	const paths = intercomDaemonPaths(options.configHome);
	// The admin token is never handed out: only paired devices authenticate.
	// `gentle-shell intercom pair` writes the devices file from another process, so
	// a changed file is read again: a new pairing works and a revocation takes effect
	// without restarting the daemon. The daemon only reads that file: `lastUsedAt` is
	// never persisted, so it never races the CLI's writes. The stamp is taken before
	// each load, so a write landing during a load is seen as a change next time.
	const load = () => new ServeAuth({ devicesFile: paths.devicesFile, adminToken: randomBytes(32).toString("base64url"), limits: { lastUsedPersistMs: Number.POSITIVE_INFINITY } });
	const stamp = () => { try { const s = statSync(paths.devicesFile); return `${s.mtimeMs}:${s.size}:${s.ino}`; } catch { return "missing"; } };
	let seen = stamp(), auth = load();
	const current = () => { const now = stamp(); if (now !== seen) { auth = load(); seen = now; } return auth; };
	// A message waiting for its reader is dropped once its sender's credential is revoked.
	const isSenderValid = (fromId: string) => current().listDevices().some((device) => device.id === fromId && device.scopes.includes("intercom"));
	const isSenderTrusted = (fromId: string) => current().listDevices().some((device) => device.id === fromId && device.scopes.includes("intercom") && isTrustedDevice(device));
	// Where an answer to `sender`'s session goes: the linked peer of its credential's name, the pair `trust` marks together.
	// Without that peer, or with two credentials of that name, which machine it is would be a guess.
	const replyTo = (sender: string, activationId: string | undefined) => {
		if (activationId === undefined || current().listDevices().filter((device) => device.name === sender).length !== 1) return undefined;
		const peers = readIntercomPeers(resolve(options.agentHome));
		return peers.status === "valid" && peers.config.peers.some((peer) => peer.name === sender) ? formatRemoteRecipient(sender, activationId) : undefined;
	};
	const local = await startIntercomLocalIpc(options.socketPath ?? await intercomDaemonSocket(options.agentHome), { isSenderValid, isSenderTrusted });
	try {
		const tls = loadOrCreateServeTls(paths.serveDir, { commonName: "gentle-shell intercom", dnsNames: ["localhost"], ips: isIP(options.host) ? [options.host] : [] });
		const bridge = await startIntercomBridge({
			host: options.host,
			port: options.port,
			auth: { authenticate: (token) => current().authenticate(token) },
			tls: { certPem: tls.certPem, keyPem: tls.keyPem },
			inbox: { admit: (to, text, from, messageId, senderActivationId) => local.admit(to, text, from, messageId, replyTo(from.name, senderActivationId)) },
			list: async () => local.registrations().map((r) => ({ sessionId: r.activationId, alias: r.alias })),
		});
		return {
			port: bridge.port,
			fingerprint: tls.fingerprint,
			get auth() { return current(); },
			close: async () => { await Promise.all([bridge.close(), local.close()]); },
		};
	} catch (error) {
		await local.close();
		throw error;
	}
}
