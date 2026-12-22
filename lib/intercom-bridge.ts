// The LAN intercom bridge: four authenticated HTTPS routes over the vendored
// `serve` TLS/HTTP modules. It lists the activations that opted in and delivers
// a message to the passive inbox, a message over the send route's 4096 bytes as a
// manifest and numbered parts it assembles; it never serves sessions, terminals, files or
// session control, and it opens no UDP listener, so a peer is reached only at
// the address the caller configured. While its owner runs a pairing, it also
// answers the five pairing routes, which the pairing itself authorizes.

import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isIPv4, type Server as NetServer } from "node:net";
import type { PassiveIntercomAdmission } from "./passive-intercom-inbox.ts";
import { SERVE_AUTH_LIMITS, type Principal } from "./serve-auth.ts";
import { HttpError, need, readJsonBody, sendError, sendJson } from "./serve-http.ts";
import { createServeListener, PAIR_PROOF, type ServeTlsMaterial } from "./serve-tls.ts";

/**
 * The routes the bridge exposes, and nothing else: list, send, and for a message over the send route's 4096 bytes
 * its manifest then its numbered parts. A bridge before them answers both large-message routes `404 not_found`.
 */
export const INTERCOM_ROUTES = { list: "/api/intercom/activations", send: "/api/intercom/messages", manifest: "/api/intercom/manifests", part: "/api/intercom/parts" } as const;

/** A large message: a manifest `{to, messageId, totalParts, totalBytes, sha256}`, then its parts `{messageId, index, data}` (S2, S7). */
export const INTERCOM_LARGE_MESSAGES = {
	/** Part of the wire contract: every part but the last carries exactly this many bytes (base64 in `data`), the last the rest. */
	partBytes: 48 * 1024,
	/** D1: the default per-message cap, in bytes of the assembled text; a bridge may be given another. */
	maxBytes: 1024 * 1024,
	/**
	 * How long an incomplete message lives after its manifest before it is dropped with its parts. 1 MiB over a
	 * 100 KB/s link takes about 10 s; the sender's whole-send deadline for it is 30 s and never more than these two
	 * minutes (intercomSendDeadlineMs), while a sender that stalled holds its share of the bounds below for two minutes at most.
	 */
	ttlMs: 2 * 60_000,
	/** Incomplete messages held at once per sender and in total: with the cap they bound what assembly holds (8 MiB by default). */
	perSender: 2,
	total: 8,
};

/**
 * S6: a byte token bucket per sending device. A send costs its text's UTF-8 bytes and a manifest its totalBytes, up front,
 * so its parts travel paid; a duplicate part costs what it carried again. The burst is two messages at the 1 MiB cap (D1),
 * as many as one sender may hold incomplete (`perSender`). The refill, 64 KiB/s, is one full message every 16 s or sixteen
 * 4096-byte sends a second: far above what a session writes, so small sends are not limited in practice, while one device
 * gets no more than that steady share of the bridge however many requests it makes.
 */
export const INTERCOM_RATE_LIMIT = { burstBytes: 2 * 1024 * 1024, refillBytesPerSecond: 64 * 1024 };

export type IntercomRateLimitTake = { ok: true } | { ok: false; retryAfterSeconds: number };

/**
 * The buckets, by device id. A bucket that refilled to its burst is the same as none and is dropped, so only a sender
 * that spent bytes in the last burst/refill seconds (32 s by default) holds one; at most `maxSenders` are held, the least
 * recently used making room for a new one.
 */
export function createIntercomRateLimit(options: { burstBytes: number; refillBytesPerSecond: number; maxSenders: number; now: () => number }) {
	const { burstBytes, refillBytesPerSecond, maxSenders, now } = options;
	const buckets = new Map<string, { tokens: number; at: number }>();
	const level = (bucket: { tokens: number; at: number }, at: number) => Math.min(burstBytes, bucket.tokens + (Math.max(0, at - bucket.at) * refillBytesPerSecond) / 1000);
	const current = (id: string) => {
		const at = now();
		for (const [key, bucket] of buckets) if (level(bucket, at) >= burstBytes) buckets.delete(key);
		const bucket = buckets.get(id) ?? { tokens: burstBytes, at };
		bucket.tokens = level(bucket, at);
		bucket.at = at;
		// Re-inserted last, so the map's first key is the least recently used.
		buckets.delete(id);
		if (buckets.size >= maxSenders) buckets.delete(buckets.keys().next().value as string);
		buckets.set(id, bucket);
		return bucket;
	};
	return {
		/** Takes `bytes` from `id`'s bucket, or refuses, taking nothing, with the whole seconds until it holds them. */
		take(id: string, bytes: number): IntercomRateLimitTake {
			const bucket = current(id);
			if (bucket.tokens >= bytes) {
				bucket.tokens -= bytes;
				return { ok: true };
			}
			return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((bytes - bucket.tokens) / refillBytesPerSecond)) };
		},
		/** Takes up to `bytes` without refusing: for traffic that already arrived. */
		spend(id: string, bytes: number): void {
			const bucket = current(id);
			bucket.tokens = Math.max(0, bucket.tokens - bytes);
		},
		/** How many buckets are held. */
		senders: () => buckets.size,
	};
}

/** A `429` with its `Retry-After` seconds: the sender's bytes, or its incomplete messages, are spent for now. */
class RetryLater extends HttpError {
	readonly retryAfterSeconds: number;
	constructor(retryAfterSeconds: number, code: string, message: string) {
		super(429, code, `${message}; retry in ${retryAfterSeconds} s`);
		this.retryAfterSeconds = retryAfterSeconds;
	}
}

function pay(rateLimit: ReturnType<typeof createIntercomRateLimit>, from: IntercomSender, bytes: number): void {
	const taken = rateLimit.take(from.deviceId, bytes);
	if ("retryAfterSeconds" in taken) throw new RetryLater(taken.retryAfterSeconds, "rate_limited", "This sender sent more bytes than this machine takes from one sender at a time");
}

/** A part's body bound: `partBytes` as base64 plus its JSON fields. */
const PART_BODY_BYTES = Math.ceil(INTERCOM_LARGE_MESSAGES.partBytes / 3) * 4 + 1024;
const MESSAGE_ID = /^[A-Za-z0-9_-]{8,64}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export const INTERCOM_LIMITS = {
	/** The send route's text, in UTF-8 bytes: a larger one travels as a manifest and parts. */
	sendTextBytes: 4096,
	/**
	 * JSON body bound: above the send route's 4096-byte text bound, below a flood.
	 * JSON escaping can push a legal 4096-byte text past it (a text of control
	 * characters becomes `\u00XX` six bytes each); that text is refused as too
	 * large, never admitted cut.
	 */
	bodyBytes: 8 * 1024,
	/** A destination is an activation id supplied by the runtime, never a session name. */
	activationIdChars: 128,
};

/**
 * Pairing, answered only while the owner runs one (see `IntercomPairingEndpoint`):
 * the pairing proof, the redeem that issues a pending credential, and the holder's
 * reveal of the nonce it committed to, confirm or reject with that pending credential.
 */
export const INTERCOM_PAIRING_ROUTES = { proof: "/api/pair/proof", redeem: "/api/pair", reveal: "/api/pair/reveal", confirm: "/api/pair/confirm", reject: "/api/pair/reject" } as const;

/** The bytes of each side's fresh pairing nonce and of A's commitment to its own (SHA-256): part of the pairing contract. */
export const INTERCOM_PAIRING_NONCE_BYTES = 32;

/** How a pairing ended for the holder that confirmed it. */
export type IntercomPairingDecision = "active" | "rejected" | "expired" | "too_many_devices";

export interface IntercomPairingEndpoint {
	/** Whether a pairing code waits to be redeemed: the proof and redeem routes answer only then. */
	waiting(): boolean;
	/** One proof per waiting code for `nonce`; undefined once the proof budget is spent. */
	proofs(nonce: Buffer): Promise<string[]> | undefined;
	/**
	 * Redeems `code` with the holder's `commitment` to the nonce it reveals next; answers the pending token, this machine's
	 * fresh nonce and, when it has one, this machine's name for the holder to suggest (S15).
	 */
	redeem(code: unknown, name: unknown, commitment: Buffer): { token: string; nonce: Buffer; name?: string } | { error: "invalid_code" | "rate_limited" | "too_many_devices" };
	/**
	 * The holder reveals the nonce it committed to, with its pending token. Undefined for a token no pairing holds;
	 * otherwise the check of the nonce: `revealed` when it matches the commitment, else the pairing ends and how it ended.
	 */
	reveal(token: string | undefined): ((nonce: Buffer | undefined) => "revealed" | IntercomPairingDecision) | undefined;
	/** The holder confirms with its pending token; settles once the owner decides or the pairing ends. Undefined for a token no pairing holds. */
	confirm(token: string | undefined): Promise<IntercomPairingDecision> | undefined;
	/** False for a token no pairing holds. */
	reject(token: string | undefined): boolean;
}

const REDEEM_ERRORS = {
	invalid_code: { status: 401, message: "That pairing code is not valid" },
	rate_limited: { status: 429, message: "Too many failed pairing attempts" },
	too_many_devices: { status: 409, message: "This machine holds too many credentials" },
} as const;

const DECISION_ANSWERS = {
	active: { status: 200, code: "active", message: "" },
	rejected: { status: 409, code: "rejected", message: "The owner of this machine rejected the pairing" },
	expired: { status: 410, code: "expired", message: "The pairing expired" },
	too_many_devices: { status: 409, code: "too_many_devices", message: "This machine holds too many credentials" },
} as const satisfies Record<IntercomPairingDecision, { status: number; code: string; message: string }>;

/** The longest device or machine name: a `pair --for` credential, a `pair --name` and a linked peer's name. */
export const INTERCOM_NAME_CHARS = 32;

/** The destination rule both ends apply: a non-empty activation id of at most `activationIdChars` characters. */
export function isIntercomActivationId(to: unknown): to is string {
	return typeof to === "string" && to.length > 0 && to.length <= INTERCOM_LIMITS.activationIdChars;
}

const DEFAULT_HOST = "127.0.0.1";

/** One activation that opted in: what a peer may see, with no endpoint or reachability detail. */
export interface IntercomActivation {
	sessionId: string;
	alias: string;
}

/** Who sent a delivery: the authenticated device, as the bridge's own auth resolved it, never a field of the body. */
export type IntercomSender = Pick<Principal, "deviceId" | "name">;

/**
 * The passive inbox's statuses, `too-large` for a message the receiver could not read, and `attachments-full` for one
 * over the inline bound when the receiver keeps no more attachments from that sender or in total.
 */
export type IntercomAdmission = PassiveIntercomAdmission | "too-large" | "attachments-full";

export interface IntercomInbox {
	/** Queue status only: the passive inbox decides validity, capacity and liveness. */
	admit(activationId: string, message: unknown, from: IntercomSender): IntercomAdmission;
}

export interface IntercomBridgeOptions {
	/** The address to bind; loopback by default. The caller opts into a LAN address explicitly, and only with `tls`. */
	host?: string;
	port?: number;
	auth: { authenticate(token: string | undefined): Principal | undefined };
	tls?: ServeTlsMaterial;
	inbox: IntercomInbox;
	/** The activations that opted in on this machine. */
	list(): Promise<readonly IntercomActivation[]>;
	/** The daemon's pairing; without it the pairing routes are unknown routes. */
	pairing?: IntercomPairingEndpoint;
	/** Overrides INTERCOM_LARGE_MESSAGES' per-message cap (D1) and incomplete-message TTL. */
	largeMessages?: { maxBytes?: number; ttlMs?: number };
	/** The clock the rate limit and a busy answer's retry-after read; `Date.now` by default. */
	now?: () => number;
}

export interface IntercomBridge {
	url: string;
	port: number;
	close(): Promise<void>;
}

const ADMISSION_ANSWERS = {
	admitted: { status: 202, code: "admitted", message: "Queued for passive delivery" },
	inactive: { status: 404, code: "inactive", message: "That activation is not active" },
	"invalid-message": { status: 400, code: "invalid_message", message: "The message must be non-blank text of at most 4096 bytes" },
	full: { status: 409, code: "full", message: "The destination inbox is full" },
	"too-large": { status: 413, code: "too_large", message: "The message is too large to read once escaped" },
	"attachments-full": { status: 409, code: "attachments_full", message: "This machine keeps no more intercom attachments from this sender or in total for now; they expire 24 hours after they arrive" },
} as const satisfies Record<IntercomAdmission, { status: number; code: string; message: string }>;

/** An incomplete large message, keyed by its sender's device id and its message id. */
interface Incoming {
	senderId: string;
	to: string;
	totalBytes: number;
	sha256: string;
	parts: (Buffer | undefined)[];
	received: number;
	expiresAt: number;
	timer: ReturnType<typeof setTimeout>;
}

/**
 * Assembles large messages: a manifest reserves a slot within the cap and the per-sender and total bounds before
 * any part travels; a part is stored once at its index with its exact length; the last one hands the text, once the
 * sha256 matches, to the inbox's admit path. Each message is dropped when it completes, fails or expires.
 */
function createAssembly(options: IntercomBridgeOptions, now: () => number) {
	const { partBytes, perSender, total } = INTERCOM_LARGE_MESSAGES;
	const maxBytes = options.largeMessages?.maxBytes ?? INTERCOM_LARGE_MESSAGES.maxBytes;
	const ttlMs = options.largeMessages?.ttlMs ?? INTERCOM_LARGE_MESSAGES.ttlMs;
	const incoming = new Map<string, Incoming>();
	const drop = (key: string) => {
		clearTimeout(incoming.get(key)?.timer);
		incoming.delete(key);
	};
	return {
		/** Reserves the message once `pay` took its bytes; an announcement already held is not paid again. */
		announce(body: Record<string, unknown>, from: IntercomSender, pay: (bytes: number) => void): void {
			const { to, messageId, totalParts, totalBytes, sha256 } = body;
			if (!isIntercomActivationId(to)) throw new HttpError(400, "invalid_destination", "to must be an activation id");
			if (typeof messageId !== "string" || !MESSAGE_ID.test(messageId) || typeof sha256 !== "string" || !SHA256_HEX.test(sha256)
				|| !Number.isSafeInteger(totalBytes) || (totalBytes as number) < 1 || totalParts !== Math.ceil((totalBytes as number) / partBytes)) {
				throw new HttpError(400, "invalid_manifest", `A manifest needs a messageId (8-64 of A-Z a-z 0-9 _ -), totalBytes of at least 1, totalParts of ${partBytes}-byte parts and a lowercase hex sha256`);
			}
			const bytes = totalBytes as number;
			if (bytes > maxBytes) throw new HttpError(413, "too_large", `The message is over this machine's ${maxBytes}-byte limit`);
			const key = `${from.deviceId}/${messageId}`;
			const held = incoming.get(key);
			if (held) {
				if (held.to === to && held.totalBytes === bytes && held.sha256 === sha256) return;
				throw new HttpError(409, "message_conflict", "That message id was announced with another manifest");
			}
			const mine = [...incoming.values()].filter((entry) => entry.senderId === from.deviceId);
			const blocking = mine.length >= perSender ? mine : incoming.size >= total ? [...incoming.values()] : [];
			if (blocking.length > 0) {
				// A slot frees when the oldest blocking message expires, at the latest.
				const wait = Math.min(...blocking.map((entry) => entry.expiresAt)) - now();
				throw new RetryLater(Math.max(1, Math.ceil(wait / 1000)), "busy", "This machine holds too many incomplete messages");
			}
			pay(bytes);
			const timer = setTimeout(() => incoming.delete(key), ttlMs);
			timer.unref();
			incoming.set(key, { senderId: from.deviceId, to, totalBytes: bytes, sha256, parts: new Array(totalParts as number).fill(undefined), received: 0, expiresAt: now() + ttlMs, timer });
		},
		/** `stored` or `duplicate` for a part that does not complete the message; the assembled text and destination for the last one. */
		store(body: Record<string, unknown>, from: IntercomSender): "stored" | "duplicate" | { to: string; text: string } {
			const { messageId, index, data } = body;
			if (typeof messageId !== "string" || !MESSAGE_ID.test(messageId)) throw new HttpError(400, "invalid_part", "messageId must be the announced message id");
			const key = `${from.deviceId}/${messageId}`;
			const entry = incoming.get(key);
			if (!entry) throw new HttpError(410, "unknown_message", "No incomplete message has that id: it expired, completed, failed or was never announced");
			const last = entry.parts.length - 1;
			if (!Number.isSafeInteger(index) || (index as number) < 0 || (index as number) > last) throw new HttpError(400, "invalid_part", `index must be 0-${last}`);
			const at = index as number;
			if (entry.parts[at]) return "duplicate";
			const expected = at === last ? entry.totalBytes - last * partBytes : partBytes;
			const bytes = typeof data === "string" && BASE64.test(data) ? Buffer.from(data, "base64") : undefined;
			if (bytes?.length !== expected) throw new HttpError(400, "invalid_part", `Part ${at} must carry exactly ${expected} bytes, base64`);
			entry.parts[at] = bytes;
			entry.received += 1;
			if (entry.received < entry.parts.length) return "stored";
			drop(key);
			const assembled = Buffer.concat(entry.parts as Buffer[]);
			if (createHash("sha256").update(assembled).digest("hex") !== entry.sha256) throw new HttpError(422, "checksum_mismatch", "The assembled message does not match its sha256; it was dropped");
			let text: string;
			// A byte order mark is kept: the text admitted is the one the sha256 covers.
			try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(assembled); } catch { throw new HttpError(400, "invalid_message", "The assembled message is not UTF-8 text; it was dropped"); }
			return { to: entry.to, text };
		},
		close(): void { for (const key of [...incoming.keys()]) drop(key); },
	};
}

/** Answers an admission: 202 `admitted`, or its error. */
function answerAdmission(res: ServerResponse, admission: IntercomAdmission): void {
	// An answer outside ADMISSION_ANSWERS leaves `answer` undefined: the request handler turns that into a plain 500 `internal`.
	const answer = ADMISSION_ANSWERS[admission];
	if (answer.code === "admitted") return sendJson(res, answer.status, { status: answer.code });
	throw new HttpError(answer.status, answer.code, answer.message);
}

function bearerToken(req: IncomingMessage): string | undefined {
	const header = req.headers.authorization;
	if (typeof header !== "string") return undefined;
	const [scheme, token] = header.trim().split(/\s+/);
	if (scheme?.toLowerCase() !== "bearer") return undefined;
	return token || undefined;
}

/** A pairing nonce or commitment as the holder sends it: INTERCOM_PAIRING_NONCE_BYTES bytes, base64url. */
function pairingBytes(value: unknown): Buffer | undefined {
	const bytes = typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value) ? Buffer.from(value, "base64url") : undefined;
	return bytes?.length === INTERCOM_PAIRING_NONCE_BYTES ? bytes : undefined;
}

function requestPath(req: IncomingMessage): string {
	return (req.url ?? "").split("?")[0];
}

function requireMethod(req: IncomingMessage, method: string): void {
	if (req.method !== method) throw new HttpError(405, "method_not_allowed", `${requestPath(req)} answers ${method} only`);
}

/**
 * Answers a pairing request and resolves true, or resolves false so the request is
 * treated like any other: a pairing route is only one while a code waits (proof,
 * redeem) or for the pending token a pairing holds (reveal, confirm, reject), and only for POST.
 */
async function answerPairing(req: IncomingMessage, res: ServerResponse, path: string, pairing: IntercomPairingEndpoint): Promise<boolean> {
	if (req.method !== "POST") return false;
	if (path === INTERCOM_PAIRING_ROUTES.proof || path === INTERCOM_PAIRING_ROUTES.redeem) {
		if (!pairing.waiting()) return false;
		const body = await readJsonBody(req, INTERCOM_LIMITS.bodyBytes);
		if (path === INTERCOM_PAIRING_ROUTES.redeem) {
			// Checked before the code is looked at, so a malformed redeem spends no code.
			const commitment = pairingBytes(body.commitment);
			if (!commitment) throw new HttpError(400, "invalid_commitment", `commitment must be the SHA-256 of a ${INTERCOM_PAIRING_NONCE_BYTES}-byte nonce, base64url`);
			const redeemed = pairing.redeem(body.code, body.name, commitment);
			if ("error" in redeemed) throw new HttpError(REDEEM_ERRORS[redeemed.error].status, redeemed.error, REDEEM_ERRORS[redeemed.error].message);
			sendJson(res, 200, { token: redeemed.token, nonce: redeemed.nonce.toString("base64url"), ...(redeemed.name === undefined ? {} : { name: redeemed.name }) });
			return true;
		}
		const nonce = typeof body.nonce === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(body.nonce) ? Buffer.from(body.nonce, "base64url") : undefined;
		if (!nonce || nonce.length < PAIR_PROOF.nonceMinBytes || nonce.length > PAIR_PROOF.nonceMaxBytes) {
			throw new HttpError(400, "invalid_nonce", `nonce must be ${PAIR_PROOF.nonceMinBytes}-${PAIR_PROOF.nonceMaxBytes} bytes, base64url`);
		}
		const proofs = pairing.proofs(nonce);
		if (!proofs) throw new HttpError(429, "rate_limited", "Too many pairing proof requests");
		sendJson(res, 200, { proofs: await proofs });
		return true;
	}
	if (path === INTERCOM_PAIRING_ROUTES.reveal) {
		const reveal = pairing.reveal(bearerToken(req));
		if (!reveal) return false;
		const outcome = reveal(pairingBytes((await readJsonBody(req, INTERCOM_LIMITS.bodyBytes)).nonce));
		if (outcome === "revealed") sendJson(res, 200, { status: "revealed" });
		else if (outcome === "active") sendJson(res, 200, { status: "active" });
		else sendError(res, DECISION_ANSWERS[outcome].status, DECISION_ANSWERS[outcome].code, DECISION_ANSWERS[outcome].message);
		return true;
	}
	if (path === INTERCOM_PAIRING_ROUTES.reject) {
		if (!pairing.reject(bearerToken(req))) return false;
		sendJson(res, 200, { status: "rejected" });
		return true;
	}
	if (path === INTERCOM_PAIRING_ROUTES.confirm) {
		const decision = pairing.confirm(bearerToken(req));
		if (!decision) return false;
		const outcome = DECISION_ANSWERS[await decision];
		if (outcome.code === "active") sendJson(res, 200, { status: "active" });
		else sendError(res, outcome.status, outcome.code, outcome.message);
		return true;
	}
	return false;
}

async function answer(req: IncomingMessage, res: ServerResponse, options: IntercomBridgeOptions, assembly: ReturnType<typeof createAssembly>, rateLimit: ReturnType<typeof createIntercomRateLimit>): Promise<void> {
	const path = requestPath(req);
	if (options.pairing && await answerPairing(req, res, path, options.pairing)) return;
	// Authorization first: an unknown route is not even named to a caller without the scope.
	const principal = need(options.auth.authenticate(bearerToken(req)), "intercom");
	if (path === INTERCOM_ROUTES.list) {
		requireMethod(req, "GET");
		const activations = await options.list();
		sendJson(res, 200, { activations: activations.map((a) => ({ sessionId: a.sessionId, alias: a.alias, reachability: "unknown" })) });
		return;
	}
	if (path === INTERCOM_ROUTES.send) {
		requireMethod(req, "POST");
		const body = await readJsonBody(req, INTERCOM_LIMITS.bodyBytes);
		if (!isIntercomActivationId(body.to)) {
			throw new HttpError(400, "invalid_destination", "to must be an activation id");
		}
		const from = { deviceId: principal.deviceId, name: principal.name };
		const textBytes = typeof body.text === "string" ? Buffer.byteLength(body.text, "utf8") : 0;
		pay(rateLimit, from, textBytes);
		if (textBytes > INTERCOM_LIMITS.sendTextBytes) return answerAdmission(res, "invalid-message");
		return answerAdmission(res, options.inbox.admit(body.to, body.text, from));
	}
	const from = { deviceId: principal.deviceId, name: principal.name };
	if (path === INTERCOM_ROUTES.manifest) {
		requireMethod(req, "POST");
		assembly.announce(await readJsonBody(req, INTERCOM_LIMITS.bodyBytes), from, (bytes) => pay(rateLimit, from, bytes));
		return sendJson(res, 202, { status: "announced" });
	}
	if (path === INTERCOM_ROUTES.part) {
		requireMethod(req, "POST");
		const body = await readJsonBody(req, PART_BODY_BYTES);
		const stored = assembly.store(body, from);
		if (stored === "stored") return sendJson(res, 202, { status: "stored" });
		if (stored === "duplicate") {
			// Its slot was paid with the manifest and filled already: this copy is charged what it carried.
			rateLimit.spend(from.deviceId, typeof body.data === "string" ? Buffer.byteLength(body.data, "base64") : 0);
			return sendJson(res, 200, { status: "duplicate" });
		}
		return answerAdmission(res, options.inbox.admit(stored.to, stored.text, from));
	}
	throw new HttpError(404, "not_found", "The intercom bridge serves only its list, send, manifest and part routes");
}

function listen(server: NetServer, host: string, port: number): Promise<number> {
	const { promise, resolve, reject } = Promise.withResolvers<number>();
	const onError = (error: Error) => {
		server.off("listening", onListening);
		reject(error);
	};
	const onListening = () => {
		server.off("error", onError);
		const address = server.address();
		resolve(address && typeof address === "object" ? address.port : port);
	};
	server.once("error", onError);
	server.once("listening", onListening);
	server.listen({ host, port, exclusive: true });
	return promise;
}

/** 127.0.0.0/8, ::1 and localhost: the only hosts that may serve without TLS. */
function isLoopbackHost(host: string): boolean {
	const name = host.toLowerCase();
	return name === "localhost" || name === "::1" || (isIPv4(name) && name.startsWith("127."));
}

function urlHost(host: string): string {
	return host.includes(":") ? `[${host}]` : host;
}

/**
 * Starts the bridge on `host:port` (loopback and an ephemeral port unless the
 * caller says otherwise) and resolves once it is listening. Any host other than
 * loopback requires TLS material; without it the bridge rejects before opening
 * a listener. Closing it ends every open connection.
 */
export async function startIntercomBridge(options: IntercomBridgeOptions): Promise<IntercomBridge> {
	const host = options.host ?? DEFAULT_HOST;
	if (!options.tls && !isLoopbackHost(host)) {
		throw new Error(`The intercom bridge refuses to listen on ${host} without TLS: only loopback (127.0.0.0/8, ::1, localhost) may serve plain HTTP`);
	}
	const now = options.now ?? Date.now;
	const assembly = createAssembly(options, now);
	// At most one bucket per device the devices file can hold.
	const rateLimit = createIntercomRateLimit({ ...INTERCOM_RATE_LIMIT, maxSenders: SERVE_AUTH_LIMITS.maxDevices, now });
	const listener = createServeListener({
		tls: options.tls,
		setup: (server) => {
			server.on("request", (req, res) => {
				void answer(req, res, options, assembly, rateLimit).catch((error: unknown) => {
					if (error instanceof RetryLater && !res.headersSent) res.setHeader("Retry-After", String(error.retryAfterSeconds));
					const httpError = error instanceof HttpError ? error : new HttpError(500, "internal", "The intercom request failed");
					sendError(res, httpError.status, httpError.code, httpError.message);
				});
			});
		},
	});
	const port = await listen(listener.server, host, options.port ?? 0);
	return {
		url: `${options.tls ? "https" : "http"}://${urlHost(host)}:${port}`,
		port,
		close() {
			const { promise, resolve } = Promise.withResolvers<void>();
			assembly.close();
			listener.closeAllConnections();
			listener.server.close(() => resolve());
			return promise;
		},
	};
}
