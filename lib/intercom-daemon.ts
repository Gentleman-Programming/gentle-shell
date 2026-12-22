// The per-host intercom daemon: one process per machine owns the LAN bridge and
// Pi sessions register with it over the owner-only local socket. The bridge lists
// exactly the live registrations and routes each delivery to the registered
// inbox. Credentials are minted by the CLI's pairing, or by a pairing the owner
// runs here (`pairing`, also reachable from a session over the local socket),
// which issues one only once both machines' owners confirm. A message over the
// inline bound is saved as an owner-only attachment under the agent home.

import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmodSync, closeSync, futimesSync, lstatSync, mkdirSync, openSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { basename, join, resolve } from "node:path";
import { gentlePiConfigHome } from "./agent-home.ts";
import { runtimeSocketDirectory } from "./agents-session-transport.ts";
import { INTERCOM_PAIRING_NONCE_BYTES, startIntercomBridge, type IntercomPairingDecision, type IntercomPairingEndpoint } from "./intercom-bridge.ts";
import { startIntercomLocalIpc, type IntercomAttachment, type IntercomLocalPairing } from "./intercom-local-ipc.ts";
import { PASSIVE_INTERCOM_MESSAGE_BYTES } from "./passive-intercom-inbox.ts";
import { hashSecret, normalizePairingCode, ServeAuth } from "./serve-auth.ts";
import { loadOrCreateServeTls, PairProofs } from "./serve-tls.ts";

export interface IntercomDaemonOptions {
	agentHome: string;
	/** Where the TLS identity and paired devices live; the Gentle AI config home by default. */
	configHome?: string;
	/** The address to bind, given explicitly: the daemon has no default that exposes it to the subnet. */
	host: string;
	port: number;
	socketPath?: string;
	/** Started by a session (D1): the daemon reports `idle` once no session has been connected for `graceMs`. */
	whileSessions?: { graceMs: number };
	/** This machine's name, answered to a pairing's redeem so the other machine can suggest it (S15); none without it. */
	name?: string;
}

export interface IntercomDaemon {
	port: number;
	/** The certificate fingerprint peers pin. */
	fingerprint: string;
	/** The devices this bridge accepts, as currently stored; pairing mints intercom credentials on it. */
	readonly auth: ServeAuth;
	/** Pairing another machine with a code and three words; its secrets reach only the caller's return values. */
	readonly pairing: IntercomPairings;
	/** With `whileSessions`: settles once no session has been connected for the grace period, or a session asked it to stop (S13); the caller then closes. */
	idle?: Promise<void>;
	close(): Promise<void>;
}

/** How long a daemon a session started keeps serving with no session connected (`serve --while-sessions`). */
export const INTERCOM_WHILE_SESSIONS_GRACE_MS = 5 * 60_000;

/** How long a pairing code, and the pairing it starts, lives (S5: 10 minutes, as the desktop app's phone pairing). */
export const INTERCOM_PAIRING_TTL_MS = 10 * 60_000;

/** 256 short, distinct, everyday words: one byte each. Part of the pairing contract: both machines must use this list. */
const PAIRING_WORDS = [
	"acorn", "actor", "agent", "alarm", "album", "alley", "amber", "anchor", "angle", "apple", "apron", "arrow",
	"atlas", "attic", "autumn", "avenue", "badge", "bagel", "baker", "bamboo", "banjo", "barrel", "basket",
	"beach", "beacon", "beaver", "berry", "bison", "blanket", "blossom", "border", "bottle", "bracket", "branch",
	"breeze", "brick", "bridge", "bronze", "brook", "bubble", "bucket", "buffalo", "button", "cabin", "cactus",
	"camel", "camera", "candle", "canoe", "canyon", "carpet", "castle", "cedar", "cellar", "chalk", "cherry",
	"chess", "circle", "citrus", "clover", "cobalt", "cocoa", "comet", "copper", "coral", "cotton", "cradle",
	"crane", "crater", "crayon", "cricket", "crystal", "cushion", "daisy", "dancer", "delta", "desert",
	"diamond", "dinner", "dolphin", "donkey", "dragon", "drum", "eagle", "echo", "elbow", "ember", "engine",
	"falcon", "feather", "fern", "fiddle", "flame", "flute", "forest", "fossil", "fountain", "galaxy", "garden",
	"garlic", "gecko", "geyser", "ginger", "glacier", "globe", "goose", "granite", "grape", "gravel", "guitar",
	"hammer", "harbor", "harvest", "hazel", "helmet", "heron", "hickory", "honey", "hornet", "husky", "igloo",
	"island", "ivory", "jacket", "jaguar", "jasmine", "jelly", "jigsaw", "jungle", "kayak", "kernel", "kettle",
	"kitten", "koala", "ladder", "lagoon", "lantern", "lemon", "lentil", "lily", "lizard", "lobster", "locket",
	"lotus", "magnet", "mango", "maple", "marble", "meadow", "melon", "mirror", "mitten", "monkey", "mosaic",
	"muffin", "nectar", "needle", "nickel", "noodle", "nutmeg", "oasis", "ocean", "olive", "onion", "orbit",
	"orchid", "otter", "owl", "paddle", "panda", "papaya", "parrot", "pebble", "pelican", "pepper", "piano",
	"pillow", "pilot", "pine", "planet", "plum", "pocket", "pony", "poppy", "prairie", "pretzel", "puffin",
	"pumpkin", "quartz", "quill", "rabbit", "radar", "radish", "raven", "ribbon", "river", "robin", "rocket",
	"saddle", "salmon", "sandal", "satin", "scarf", "sequoia", "shadow", "shell", "silver", "sketch", "sloth",
	"spider", "spruce", "squash", "stable", "statue", "stone", "summit", "sunset", "swan", "tablet", "tango",
	"teapot", "tiger", "timber", "tomato", "topaz", "tractor", "trumpet", "tulip", "tundra", "turtle",
	"umbrella", "valley", "velvet", "violin", "volcano", "wagon", "walnut", "walrus", "whistle", "willow",
	"window", "winter", "wizard", "yogurt", "zebra", "zephyr", "zipper", "meteor", "harp", "marsh", "nebula",
	"oyster", "peach", "quiche", "reef", "rhubarb",
] as const;

/**
 * The three words both screens show: SHA-256 over a fixed label, the normalized code,
 * the receiving machine's certificate fingerprint (base64url) and both machines' fresh
 * nonces (A's, then B's), one word per byte. A committed to its nonce in the redeem
 * before it saw B's, and B chose its own before A revealed: a machine in between with
 * another certificate yields other words and cannot search offline for a certificate
 * or nonce that yields the same ones.
 */
export function intercomPairingWords(code: string, fingerprint: string, nonceA: Buffer, nonceB: Buffer): string[] {
	const digest = createHash("sha256").update("gentle-shell/intercom-pairing-words/v1\0").update(normalizePairingCode(code)).update("\0").update(fingerprint).update("\0").update(nonceA).update(nonceB).digest();
	return [digest[0]!, digest[1]!, digest[2]!].map((byte) => PAIRING_WORDS[byte]!);
}

/**
 * `waiting` for the other machine to redeem the code and reveal its nonce, `confirming`
 * once it has (the credential is pending and the words are known), then one end:
 * `active` once both owners confirmed, `rejected` by either owner (or a reveal that
 * did not match), `expired`, `burned` after too many failed redeems, or
 * `too_many_devices` when this machine could hold no more credentials.
 */
export type IntercomPairingState = "waiting" | "confirming" | "active" | "rejected" | "expired" | "burned" | "too_many_devices";

export interface IntercomPairingStatus {
	id: string;
	state: IntercomPairingState;
	expiresAt: number;
	/** The name the other machine redeemed with, once it has. */
	requester?: string;
	/** The words to compare with the other screen, once the other machine redeemed. */
	words?: string[];
}

export interface IntercomPairings {
	/** Mints a single-use intercom-only code; the caller shows it to the owner, never to a model. */
	start(): { id: string; code: string; expiresAt: number };
	status(id: string): IntercomPairingStatus | undefined;
	/** The owner saw matching words; the credential is issued once the other machine's owner confirmed too. */
	confirm(id: string): IntercomPairingStatus | undefined;
	/** The owner declines: the pairing ends and nothing is issued. */
	reject(id: string): IntercomPairingStatus | undefined;
	/** Ends an open pairing as expired, as its time running out does. */
	expire(id: string): void;
	/** What the bridge answers the pairing routes with. */
	readonly endpoint: IntercomPairingEndpoint;
	/** Ends every open pairing as expired. */
	close(): void;
}

interface Pairing {
	id: string;
	/** Normalized. */
	code: string;
	expiresAt: number;
	state: IntercomPairingState;
	deviceId?: string;
	/** sha256 of the pending credential, so the holder hears how the pairing ended. */
	tokenHash?: Buffer;
	/** The holder's commitment (sha256) to its nonce, sent with the redeem. */
	commitment?: Buffer;
	/** This machine's fresh nonce, answered to the redeem. */
	nonceB?: Buffer;
	/** The holder's nonce once revealed and matching its commitment: only then are there words to compare. */
	nonceA?: Buffer;
	requester?: string;
	ownerConfirmed: boolean;
	holderConfirmed: boolean;
	waiters: Array<(decision: IntercomPairingDecision) => void>;
	timer: ReturnType<typeof setTimeout>;
}

/**
 * The pairings this machine's owner runs, over `auth`'s codes, pending devices and
 * failure limit, and the pair proof for `fingerprint`. Reaching the rate limit burns
 * every waiting code. Expiry is checked on every use and by a timer.
 */
export function createIntercomPairings(options: { auth: () => ServeAuth; fingerprint: string; now?: () => number; name?: string }): IntercomPairings {
	const now = options.now ?? Date.now;
	const proofs = new PairProofs(options.fingerprint, now);
	const pairings = new Map<string, Pairing>();
	const open = (pairing: Pairing) => pairing.state === "waiting" || pairing.state === "confirming";
	const end = (pairing: Pairing, state: IntercomPairingState) => {
		if (!open(pairing)) return;
		const auth = options.auth();
		if (pairing.state === "waiting") auth.dropPairingCode(pairing.code);
		if (pairing.deviceId !== undefined && state !== "active") auth.discardPending(pairing.deviceId);
		pairing.state = state;
		clearTimeout(pairing.timer);
		for (const resolve of pairing.waiters.splice(0)) resolve(decisionOf(state));
	};
	const sweep = () => { for (const pairing of pairings.values()) if (open(pairing) && now() >= pairing.expiresAt) end(pairing, "expired"); };
	const waiting = () => { sweep(); return [...pairings.values()].filter((pairing) => pairing.state === "waiting"); };
	// Both owners confirmed: only now does the pending credential authenticate.
	const settle = (pairing: Pairing) => {
		if (pairing.state !== "confirming" || !pairing.ownerConfirmed || !pairing.holderConfirmed || pairing.deviceId === undefined) return;
		const issued = options.auth().activatePending(pairing.deviceId);
		end(pairing, issued === "activated" ? "active" : issued === "too_many_devices" ? "too_many_devices" : "expired");
	};
	// Every redeemed pairing's hash is compared, so the time taken does not depend on which one matched.
	const byToken = (token: string | undefined) => {
		if (!token) return undefined;
		sweep();
		const digest = hashSecret(token);
		let found: Pairing | undefined;
		for (const pairing of pairings.values()) if (pairing.tokenHash && timingSafeEqual(pairing.tokenHash, digest)) found = pairing;
		return found;
	};
	const decisionOf = (state: IntercomPairingState): IntercomPairingDecision => (state === "active" || state === "rejected" || state === "too_many_devices" ? state : "expired");
	// Until the holder revealed its nonce there are no words: the owner still sees the pairing waiting.
	const view = (pairing: Pairing): IntercomPairingStatus => ({
		id: pairing.id,
		state: pairing.state === "confirming" && pairing.nonceA === undefined ? "waiting" : pairing.state,
		expiresAt: pairing.expiresAt,
		...(pairing.requester === undefined || pairing.nonceA === undefined || pairing.nonceB === undefined ? {} : { requester: pairing.requester, words: intercomPairingWords(pairing.code, options.fingerprint, pairing.nonceA, pairing.nonceB) }),
	});
	const owned = (id: string) => { sweep(); return pairings.get(id); };
	const endpoint: IntercomPairingEndpoint = {
		waiting: () => waiting().length > 0,
		proofs: (nonce) => (proofs.allow() ? proofs.proofs(waiting().map((pairing) => pairing.code), nonce) : undefined),
		redeem: (code, name, commitment) => {
			sweep();
			const auth = options.auth();
			const redeemed = auth.redeem(code, name, { pending: true });
			const pairing = typeof code === "string" ? waiting().find((p) => p.code === normalizePairingCode(code)) : undefined;
			if ("error" in redeemed) {
				if (redeemed.error === "rate_limited") for (const p of waiting()) end(p, "burned");
				if (redeemed.error === "too_many_devices" && pairing) end(pairing, "too_many_devices");
				return { error: redeemed.error };
			}
			if (!pairing) {
				// A live code no pairing started: never a pairing credential.
				auth.discardPending(redeemed.device.id);
				return { error: "invalid_code" };
			}
			pairing.state = "confirming";
			pairing.deviceId = redeemed.device.id;
			pairing.tokenHash = hashSecret(redeemed.token);
			pairing.requester = redeemed.device.name;
			pairing.commitment = commitment;
			pairing.nonceB = randomBytes(INTERCOM_PAIRING_NONCE_BYTES);
			return { token: redeemed.token, nonce: pairing.nonceB, ...(options.name === undefined ? {} : { name: options.name }) };
		},
		reveal: (token) => {
			const pairing = byToken(token);
			if (!pairing) return undefined;
			return (nonce) => {
				sweep();
				// One reveal, matching the commitment sent with the redeem; any other reveal ends the pairing.
				const matches = nonce !== undefined && pairing.commitment !== undefined && timingSafeEqual(createHash("sha256").update(nonce).digest(), pairing.commitment);
				if (pairing.state === "confirming" && pairing.nonceA === undefined && matches) {
					pairing.nonceA = nonce;
					return "revealed";
				}
				end(pairing, "rejected");
				return decisionOf(pairing.state);
			};
		},
		confirm: (token) => {
			const pairing = byToken(token);
			if (!pairing) return undefined;
			// A confirm before the reveal confirms words nobody saw: the pairing ends.
			if (pairing.state === "confirming" && pairing.nonceA === undefined) end(pairing, "rejected");
			// Already ended (rejected by the owner, expired): the holder hears how.
			if (pairing.state !== "confirming") return Promise.resolve(decisionOf(pairing.state));
			pairing.holderConfirmed = true;
			const decided = new Promise<IntercomPairingDecision>((resolve) => pairing.waiters.push(resolve));
			settle(pairing);
			return decided;
		},
		reject: (token) => {
			const pairing = byToken(token);
			if (pairing?.state !== "confirming") return false;
			end(pairing, "rejected");
			return true;
		},
	};
	return {
		start() {
			sweep();
			for (const [id, pairing] of pairings) if (!open(pairing) && now() >= pairing.expiresAt) pairings.delete(id);
			const auth = options.auth();
			const minted = auth.mintPairingCode(["intercom"]);
			// serve-auth keeps a bounded number of live codes and drops the oldest: its pairing can no longer be redeemed.
			const live = new Set(auth.livePairingCodes());
			for (const pairing of pairings.values()) if (pairing.state === "waiting" && !live.has(pairing.code)) end(pairing, "expired");
			const pairing: Pairing = {
				id: randomUUID(), code: normalizePairingCode(minted.code), expiresAt: minted.expiresAt, state: "waiting",
				ownerConfirmed: false, holderConfirmed: false, waiters: [],
				timer: setTimeout(() => end(pairing, "expired"), Math.max(0, minted.expiresAt - now())),
			};
			pairing.timer.unref();
			pairings.set(pairing.id, pairing);
			return { id: pairing.id, code: minted.code, expiresAt: minted.expiresAt };
		},
		status: (id) => { const pairing = owned(id); return pairing && view(pairing); },
		confirm(id) {
			const pairing = owned(id);
			if (!pairing) return undefined;
			// Before the other machine redeemed and revealed its nonce there are no words to compare: nothing to confirm yet.
			if (pairing.state === "confirming" && pairing.nonceA !== undefined) {
				pairing.ownerConfirmed = true;
				settle(pairing);
			}
			return view(pairing);
		},
		reject(id) {
			const pairing = owned(id);
			if (!pairing) return undefined;
			end(pairing, "rejected");
			return view(pairing);
		},
		expire(id) {
			const pairing = owned(id);
			if (pairing) end(pairing, "expired");
		},
		endpoint,
		close() { for (const pairing of pairings.values()) end(pairing, "expired"); },
	};
}

/** The serve directory whose `tls/` folder holds this machine's intercom TLS identity. */
export function intercomTlsDir(configHome: string): string {
	return join(configHome, "intercom");
}

/** The owner-only devices file holding the hashes of the credentials `pair` issued. */
export function intercomDevicesFile(configHome: string): string {
	return join(intercomTlsDir(configHome), "devices.json");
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

/**
 * D3: what the daemon keeps of messages over the inline bound (D2, 64 KiB). An attachment is removed 24 hours after it
 * arrived, by a sweep when the daemon starts, every hour while it runs and before each new attachment: a day covers the
 * work it was sent for, and the files hold untrusted data, so they do not stay longer. The folder holds at most 256 MiB
 * (256 messages at the 1 MiB cap) and one sender at most 64 MiB of it, a quarter, since the inbox quota counts messages
 * and not bytes; past either bound a new attachment is refused as `attachments-full`, and no older one is evicted.
 */
export const INTERCOM_ATTACHMENTS = { retentionMs: 24 * 60 * 60_000, sweepMs: 60 * 60_000, maxTotalBytes: 256 * 1024 * 1024, maxSenderBytes: 64 * 1024 * 1024 };

/** Where attachments are kept: always this folder under the agent home, never a repository, the cwd or a path a sender names. */
export function intercomAttachmentsDir(agentHome: string): string {
	return join(resolve(agentHome), "intercom", "inbox");
}

/** An attachment's file name: 128 random bits, nothing a sender chose. */
const ATTACHMENT_NAME = /^[0-9a-f]{32}\.txt$/;

export interface IntercomAttachments {
	/** Saves `bytes` from `senderId` as a new owner-only file, or refuses, writing nothing, past the disk cap or the sender's bound. */
	store(bytes: Buffer, senderId: string): IntercomAttachment | "attachments-full";
	/** Removes an attachment this store saved whose reference was not queued. */
	discard(attachment: IntercomAttachment): void;
	/** Removes the attachments past their retention; files it did not name are left alone. */
	sweep(): void;
}

/**
 * The attachment folder (0700) and its files (0600, never executable, never opened again by the daemon). An attachment's
 * age is its file's modification time, set from `now`, so a restarted daemon still removes it on time. Which sender saved
 * each file is known only to the daemon that saved it: after a restart, older files count against the disk cap alone.
 */
export function createIntercomAttachments(options: { dir: string; now?: () => number; retentionMs?: number; maxTotalBytes?: number; maxSenderBytes?: number }): IntercomAttachments {
	const { dir } = options;
	const now = options.now ?? Date.now;
	const { retentionMs = INTERCOM_ATTACHMENTS.retentionMs, maxTotalBytes = INTERCOM_ATTACHMENTS.maxTotalBytes, maxSenderBytes = INTERCOM_ATTACHMENTS.maxSenderBytes } = options;
	const saved = new Map<string, { senderId: string; bytes: number }>();
	const remove = (path: string) => { try { unlinkSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; } };
	// Removes the expired attachments and answers the bytes of those kept. A folder that is not a real one is never read.
	const sweep = (): number => {
		if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return 0;
		let kept = 0;
		const present = new Set<string>();
		for (const name of readdirSync(dir)) {
			if (!ATTACHMENT_NAME.test(name)) continue;
			const path = join(dir, name);
			const stat = lstatSync(path, { throwIfNoEntry: false });
			if (!stat?.isFile()) continue;
			if (now() - stat.mtimeMs >= retentionMs) { remove(path); continue; }
			present.add(name);
			kept += stat.size;
		}
		for (const name of saved.keys()) if (!present.has(name)) saved.delete(name);
		return kept;
	};
	const prepare = () => {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const stat = lstatSync(dir);
		if (stat.isSymbolicLink() || !stat.isDirectory() || (typeof process.getuid === "function" && stat.uid !== process.getuid())) {
			throw new Error(`The intercom attachment folder ${dir} must be a real directory only its owner can access (0700)`);
		}
		if ((stat.mode & 0o777) !== 0o700) chmodSync(dir, 0o700);
	};
	return {
		store(bytes, senderId) {
			prepare();
			const kept = sweep();
			let mine = 0;
			for (const held of saved.values()) if (held.senderId === senderId) mine += held.bytes;
			if (kept + bytes.length > maxTotalBytes || mine + bytes.length > maxSenderBytes) return "attachments-full";
			const name = `${randomBytes(16).toString("hex")}.txt`;
			const path = join(dir, name);
			// `wx` creates the file or fails: never one that exists, nor through a link in its place.
			const fd = openSync(path, "wx", 0o600);
			try {
				try {
					writeFileSync(fd, bytes);
					futimesSync(fd, now() / 1000, now() / 1000);
				} finally { closeSync(fd); }
			} catch (error) {
				// A file cut short by a full disk is not left behind.
				remove(path);
				throw error;
			}
			saved.set(name, { senderId, bytes: bytes.length });
			return { path, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
		},
		discard(attachment) {
			const name = basename(attachment.path);
			if (!saved.has(name) || join(dir, name) !== attachment.path) return;
			remove(attachment.path);
			saved.delete(name);
		},
		sweep: () => void sweep(),
	};
}

/** Starts the local socket first, so a second daemon fails before it touches the bridge port. */
export async function startIntercomDaemon(options: IntercomDaemonOptions): Promise<IntercomDaemon> {
	// An empty host would bind every interface: refuse it before anything is created.
	if (options.host.trim() === "") throw new Error("The intercom daemon needs an explicit host to bind");
	const paths = intercomDaemonPaths(options.configHome);
	// The admin token is never handed out: only paired devices authenticate.
	// `gentle-shell intercom pair` writes the devices file from another process, so
	// a changed file is read again: a new pairing works and a revocation takes effect
	// without restarting the daemon. Reading it again keeps the live pairing codes,
	// pending devices and failure count. `lastUsedAt` is never persisted; the daemon
	// writes the file only when both owners confirm a pairing, right after reading any
	// change. The stamp is taken before each load, so a write landing during a load is
	// seen as a change next time.
	const stamp = () => { try { const s = statSync(paths.devicesFile); return `${s.mtimeMs}:${s.size}:${s.ino}`; } catch { return "missing"; } };
	let seen = stamp();
	const auth = new ServeAuth({ devicesFile: paths.devicesFile, adminToken: randomBytes(32).toString("base64url"), limits: { lastUsedPersistMs: Number.POSITIVE_INFINITY, pairingCodeTtlMs: INTERCOM_PAIRING_TTL_MS } });
	const current = () => { const now = stamp(); if (now !== seen) { auth.reloadDevices(); seen = now; } return auth; };
	// A message waiting for its reader is dropped once its sender's credential is revoked.
	const isSenderValid = (fromId: string) => current().listDevices().some((device) => device.id === fromId && device.scopes.includes("intercom"));
	// Set once the bridge listens: until then a session's pairing request is refused.
	let localPairing: IntercomLocalPairing | undefined;
	// `whileSessions`: the grace period restarts whenever the last session connection goes, and stops while one is open.
	let idleTimer: ReturnType<typeof setTimeout> | undefined;
	let closed = false;
	const idle = options.whileSessions && Promise.withResolvers<void>();
	const connections = (count: number) => {
		clearTimeout(idleTimer);
		if (idle && !closed && count === 0) idleTimer = setTimeout(idle.resolve, options.whileSessions!.graceMs);
	};
	connections(0);
	const local = await startIntercomLocalIpc(options.socketPath ?? await intercomDaemonSocket(options.agentHome), { isSenderValid, pairing: () => localPairing, onConnections: connections, ...(idle ? { stop: idle.resolve } : {}) })
		.catch((error: unknown) => { clearTimeout(idleTimer); throw error; });
	const attachments = createIntercomAttachments({ dir: intercomAttachmentsDir(options.agentHome) });
	// A sweep that fails is tried again an hour later; a new attachment sweeps first and reports its own failure.
	const sweep = () => { try { attachments.sweep(); } catch { /* retried */ } };
	sweep();
	const sweeper = setInterval(sweep, INTERCOM_ATTACHMENTS.sweepMs);
	sweeper.unref();
	try {
		const tls = loadOrCreateServeTls(paths.serveDir, { commonName: "gentle-shell intercom", dnsNames: ["localhost"], ips: isIP(options.host) ? [options.host] : [] });
		const pairing = createIntercomPairings({ auth: current, fingerprint: tls.fingerprint, name: options.name });
		const bridge = await startIntercomBridge({
			host: options.host,
			port: options.port,
			auth: { authenticate: (token) => current().authenticate(token) },
			tls: { certPem: tls.certPem, keyPem: tls.keyPem },
			inbox: {
				admit: (activationId, message, from) => {
					// D2: text over the inline bound is saved as an attachment and queued as a reference to it.
					if (typeof message !== "string" || Buffer.byteLength(message, "utf8") <= PASSIVE_INTERCOM_MESSAGE_BYTES) return local.admit(activationId, message, from);
					// Refused as a short one would be, before anything is written to disk.
					if (message.trim() === "") return "invalid-message";
					if (!local.registrations().some((registration) => registration.activationId === activationId)) return "inactive";
					const stored = attachments.store(Buffer.from(message, "utf8"), from.deviceId);
					if (stored === "attachments-full") return stored;
					const status = local.attach(activationId, stored, from);
					if (status !== "admitted") attachments.discard(stored);
					return status;
				},
			},
			list: async () => local.registrations().map((r) => ({ sessionId: r.activationId, alias: r.alias })),
			pairing: pairing.endpoint,
		});
		localPairing = { start: () => ({ ...pairing.start(), host: options.host, port: bridge.port }), status: pairing.status, confirm: pairing.confirm, reject: pairing.reject, expire: pairing.expire };
		return {
			port: bridge.port,
			fingerprint: tls.fingerprint,
			get auth() { return current(); },
			pairing,
			...(idle ? { idle: idle.promise } : {}),
			close: async () => { closed = true; clearTimeout(idleTimer); clearInterval(sweeper); pairing.close(); await Promise.all([bridge.close(), local.close()]); },
		};
	} catch (error) {
		closed = true;
		clearTimeout(idleTimer);
		clearInterval(sweeper);
		await local.close();
		throw error;
	}
}
