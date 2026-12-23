// The outbound half of the LAN intercom: one request from `orchestrator_send_message`
// to a peer's bridge. A configured peer is dialled at its own address with its paired
// credential, over TLS pinned to the fingerprint it was linked with; there is no
// discovery and no fallback address. The answer is the queue status the bridge
// reported, never the remote session's reply. A message over 4096 bytes travels as a
// manifest then its numbered parts, one request each, in order; only a request of those
// that failed in transit is sent again, a bounded number of times.

import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIPv4, type Socket } from "node:net";
import { INTERCOM_LARGE_MESSAGES, INTERCOM_LIMITS, INTERCOM_ROUTES, isIntercomActivationId } from "./intercom-bridge.ts";
import type { IntercomPeer } from "./intercom-peers.ts";
import { isSensitiveRepositoryPath } from "./sensitive-paths.ts";
import { connectPinned } from "./serve-tls.ts";

export type RemoteIntercomSendResult =
	| { status: "admitted" }
	| { status: "inactive" }
	| { status: "invalid-message" }
	| { status: "full" }
	/** The peer keeps no more attachments (messages over 64 KiB) from this machine, or in total, for now. */
	| { status: "attachments-full"; message: string }
	| { status: "too-large" }
	| { status: "unauthorized"; message: string }
	/** The peer runs an intercom from before large messages: it answered the manifest route `404`. */
	| { status: "unsupported"; message: string }
	/** The peer answered `429`: this machine's bytes, or its incomplete messages, there are spent for now; nothing was queued. */
	| { status: "rate-limited"; retryAfterSeconds?: number; message: string }
	| PeerUnreachable;

/** `possiblyQueued` is set when the failure came after the request reached the peer, so it may have been admitted. */
export type PeerUnreachable = { status: "unreachable"; message: string; possiblyQueued?: true };

export interface RemoteIntercomSendInput {
	/** The linked machine, with its address, pairing credential and pinned fingerprint. */
	peer: IntercomPeer;
	/** The activation id the peer listed, never a session name. */
	to: string;
	text: string;
	/** How long each silent phase of this send may last; the default is `INTERCOM_SEND_TIMEOUT_MS`. */
	timeoutMs?: number;
	/** How long the whole send may last; the default is `INTERCOM_SEND_DEADLINE_MS`, or `intercomSendDeadlineMs` for a large message. */
	deadlineMs?: number;
	/** Cancels the send at any phase; a cancelled send fails as `unreachable`. */
	signal?: AbortSignal;
	/** A large message's bytes sent so far and its total, after each part the peer took. */
	onProgress?: (sentBytes: number, totalBytes: number) => void;
}

/**
 * The passive inbox's own per-message bound, in UTF-8 bytes; a caller checks it before asking for consent. A message
 * of at most this many bytes takes the single send request; a longer one, up to INTERCOM_LARGE_MESSAGES.maxBytes, a
 * manifest and parts.
 */
export const INTERCOM_MESSAGE_MAX_BYTES = 4096;

/**
 * An inactivity bound: it applies to each silent phase on its own (the pinned TLS
 * handshake, then any silence on the request socket), so a peer that stays silent in
 * one phase is cut off after this long instead of being held until the OS gives up.
 */
export const INTERCOM_SEND_TIMEOUT_MS = 5_000;
/** The total deadline, so a peer that keeps trickling bytes cannot hold a send open either. */
export const INTERCOM_SEND_DEADLINE_MS = 10_000;

/**
 * A large message's whole-send deadline: 10 s plus 5 s per started 256 KiB, at most 2 minutes. Each part is its own
 * pinned TLS connection, so over a relayed Tailscale link (DERP, about 100 KB/s and 100-200 ms a round trip) a 1 MiB
 * message spends about 10 s on its bytes and as much again on 23 handshakes; its 30 s leave room for a retried part.
 * The cap stays within the receiver's 2-minute hold of an incomplete message (INTERCOM_LARGE_MESSAGES.ttlMs).
 */
export function intercomSendDeadlineMs(bytes: number): number {
	return Math.min(120_000, INTERCOM_SEND_DEADLINE_MS + 5_000 * Math.ceil(bytes / (256 * 1024)));
}

/**
 * The waits before each new try of a large message's request that failed in transit: two more tries, so three in all.
 * The receiver keeps an announced message and its stored parts for two minutes, takes an identical manifest again
 * without charging it twice and answers a part it already holds as a duplicate, so a retry adds nothing there.
 */
const RETRY_DELAYS_MS = [250, 1_000];

/** The error a timed-out send fails with, so callers can tell a timeout from a refusal. */
const TIMEOUT_ERROR = Object.assign(new Error("intercom send timed out"), { code: "send_timeout" });
const OVERSIZED_ERROR = Object.assign(new Error("intercom answer too large"), { code: "answer_too_large" });
const CANCELLED_ERROR = Object.assign(new Error("intercom request cancelled"), { code: "cancelled" });

const FAILURE_REASONS: Record<string, string> = {
	cancelled: "request was cancelled",
	fingerprint_mismatch: "presented a certificate fingerprint that is not the pinned one",
	send_timeout: "accepted the connection but did not answer in time",
	answer_too_large: "answered with more than the intercom accepts",
};
const failureReason = (error: unknown) => FAILURE_REASONS[String((error as { code?: unknown } | null)?.code)] ?? "could not be reached";
/** Failures that a new try would meet again: a cancel, the wrong certificate, an oversized answer. */
const LASTING_FAILURES = new Set(["cancelled", "fingerprint_mismatch", "answer_too_large"]);

/** Races `promise` against `ms`; a value that arrives late, after the timeout already rejected, is destroyed. */
function raceTimeout<T extends { destroy(): void }>(promise: Promise<T>, ms: number, signal?: AbortSignal): Promise<T> {
	let timedOut = false;
	return new Promise<T>((resolve, reject) => {
		const give = (error: Error) => {
			timedOut = true;
			reject(error);
		};
		const timer = setTimeout(() => give(TIMEOUT_ERROR), ms);
		const abort = () => give(CANCELLED_ERROR);
		signal?.addEventListener("abort", abort, { once: true });
		const settle = () => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", abort);
		};
		promise.then(
			(value) => {
				settle();
				if (timedOut) value.destroy();
				else resolve(value);
			},
			(error) => {
				settle();
				reject(error);
			},
		);
	});
}

/** This machine, whose plain-HTTP bridge needs no certificate to pin. */
function isLoopbackHost(host: string): boolean {
	const plain = host.trim().toLowerCase();
	return plain === "localhost" || plain === "::1" || plain === "[::1]" || (isIPv4(plain) && plain.startsWith("127."));
}

export function unreachable(peer: IntercomPeer, reason: string): PeerUnreachable {
	return { status: "unreachable", message: `${peer.name} ${reason}` };
}

export interface PeerRequest {
	method: "GET" | "POST";
	path: string;
	body?: string;
	timeoutMs: number;
	deadlineMs: number;
	/** The largest answer body read; a longer one fails the request. */
	answerBytes: number;
	signal?: AbortSignal;
}

/**
 * One request to `peer` over TLS pinned to its fingerprint (plain HTTP only on
 * loopback), never a second attempt. Resolves with the HTTP status and body, or with a
 * token-free `unreachable` that names the peer and says whether the request had
 * already reached it.
 */
export async function requestPeer(peer: IntercomPeer, request: PeerRequest): Promise<PeerAnswer | PeerUnreachable> {
	const attempt = await attemptPeer(peer, request);
	return "failure" in attempt ? attempt.failure : attempt;
}

/** requestPeer's one attempt; a failure says whether it came from transit, where a new try may get through. */
async function attemptPeer(peer: IntercomPeer, request: PeerRequest): Promise<PeerAnswer | { failure: PeerUnreachable; transient: boolean }> {
	const failed = (error: unknown, failure = unreachable(peer, failureReason(error))) => ({ failure, transient: !LASTING_FAILURES.has(String((error as { code?: unknown } | null)?.code)) });
	if (!peer.tlsFingerprint && !isLoopbackHost(peer.host)) {
		return { failure: unreachable(peer, "has no pinned certificate fingerprint and is not a loopback peer, so the intercom will not send over plain HTTP"), transient: false };
	}
	if (request.signal?.aborted) return failed(CANCELLED_ERROR);
	const started = Date.now();
	let socket: Socket | undefined;
	if (peer.tlsFingerprint) {
		try {
			socket = await raceTimeout(connectPinned({ host: peer.host, port: peer.port }, peer.tlsFingerprint), Math.min(request.timeoutMs, request.deadlineMs), request.signal);
		} catch (error) {
			return failed(error);
		}
	}
	const connection = { reached: socket !== undefined };
	try {
		return await exchange(peer, request, socket, Math.max(0, request.deadlineMs - (Date.now() - started)), connection);
	} catch (error) {
		const failure = unreachable(peer, failureReason(error));
		return failed(error, connection.reached && request.body !== undefined ? { ...failure, possiblyQueued: true } : failure);
	} finally {
		socket?.destroy();
	}
}

/** A peer's answer; `retryAfter` is its `Retry-After` header, when it sent one. */
export type PeerAnswer = { statusCode: number; body: string; retryAfter?: string };

function exchange(peer: IntercomPeer, request: PeerRequest, socket: Socket | undefined, remainingMs: number, connection: { reached: boolean }): Promise<PeerAnswer> {
	const { promise, resolve, reject } = Promise.withResolvers<PeerAnswer>();
	const options = {
		host: peer.host,
		port: peer.port,
		method: request.method,
		path: request.path,
		headers: {
			...(request.body === undefined ? {} : {
				"content-type": "application/json; charset=utf-8",
				"content-length": Buffer.byteLength(request.body, "utf8"),
			}),
			authorization: `Bearer ${peer.token}`,
			connection: "close",
		},
		// A pinned socket is already the TLS connection; `createConnection` also keeps
		// the client from opening or reusing any other one. The TLS branch passes no
		// `agent` on purpose: with no agent and a `createConnection`, Node uses no Agent
		// at all, so the pinned socket is never pooled. `agent: false` would instead
		// create a fresh Agent that ignores `createConnection` and dials a new, unpinned
		// TLS connection.
		createConnection: socket === undefined ? undefined : () => socket,
	};
	const fail = (error: Error) => {
		reject(error);
		req.destroy();
	};
	const onResponse = (res: IncomingMessage) => {
		const chunks: Buffer[] = [];
		let size = 0;
		res.on("data", (chunk: Buffer) => {
			size += chunk.length;
			if (size > request.answerBytes) fail(OVERSIZED_ERROR);
			else chunks.push(chunk);
		});
		const retryAfter = res.headers["retry-after"];
		res.once("end", () => resolve({ statusCode: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8"), ...(retryAfter === undefined ? {} : { retryAfter }) }));
		res.once("close", () => { if (!res.complete) reject(new Error("intercom answer was cut short")); });
	};
	const req = socket === undefined ? httpRequest({ ...options, agent: false }, onResponse) : httpsRequest(options, onResponse);
	req.once("socket", (opened) => {
		if (!opened.connecting) connection.reached = true;
		else opened.once("connect", () => { connection.reached = true; });
	});
	req.once("error", reject);
	// Covers a peer that completed the handshake but never answers: without this, the
	// caller hangs until the socket dies on its own.
	req.setTimeout(request.timeoutMs, () => fail(TIMEOUT_ERROR));
	const deadline = setTimeout(() => fail(TIMEOUT_ERROR), remainingMs);
	const abort = () => fail(CANCELLED_ERROR);
	request.signal?.addEventListener("abort", abort, { once: true });
	if (request.signal?.aborted) abort();
	void promise.finally(() => {
		clearTimeout(deadline);
		request.signal?.removeEventListener("abort", abort);
	}).catch(() => {});
	req.end(request.body);
	return promise;
}

/**
 * The request body of a send, or `undefined` when it exceeds the bridge's body bound;
 * a caller checks it before asking for consent.
 */
export function intercomSendBody(to: string, text: string): string | undefined {
	// `to` and `text` travel as JSON: this is exactly what the bridge's body bound measures.
	const body = JSON.stringify({ to, text });
	return Buffer.byteLength(body, "utf8") > INTERCOM_LIMITS.bodyBytes ? undefined : body;
}

/**
 * Delivers `text` to the activation `to` on `peer` and maps the bridge's answer to
 * its own status. The local pre-checks run before any connection: a destination the
 * bridge would refuse, an oversized body and a peer with no pinned fingerprint off
 * this machine are refused here, so the peer never receives a request for them.
 */
export async function sendRemoteIntercomMessage(input: RemoteIntercomSendInput): Promise<RemoteIntercomSendResult> {
	const { peer, to, text } = input;
	// The bridge's own rule; it answers 400 for a bad destination, which maps to `invalid-message` below.
	if (!isIntercomActivationId(to)) return { status: "invalid-message" };
	if (Buffer.byteLength(text, "utf8") > INTERCOM_MESSAGE_MAX_BYTES) return sendLargeIntercomMessage(input);
	const body = intercomSendBody(to, text);
	if (body === undefined) return { status: "too-large" };
	const answer = await requestPeer(peer, {
		method: "POST", path: INTERCOM_ROUTES.send, body, answerBytes: INTERCOM_LIMITS.bodyBytes,
		timeoutMs: input.timeoutMs ?? INTERCOM_SEND_TIMEOUT_MS, deadlineMs: input.deadlineMs ?? INTERCOM_SEND_DEADLINE_MS, signal: input.signal,
	});
	if ("status" in answer) return answer;
	const status = answer.statusCode;

	switch (status) {
		case 202: return { status: "admitted" };
		case 400: return { status: "invalid-message" };
		case 404: return { status: "inactive" };
		case 401:
		case 403: return { status: "unauthorized", message: `${peer.name} refused the intercom credential` };
		case 409: return { status: "full" };
		case 413: return { status: "too-large" };
		case 429: return rateLimited(peer, answer.retryAfter);
		default: return unreachable(peer, "did not answer the intercom send");
	}
}

/** A `429`, with the whole seconds of its `Retry-After` when it gave them. */
function rateLimited(peer: IntercomPeer, retryAfter: string | undefined): RemoteIntercomSendResult {
	const message = `${peer.name} is receiving too much from this machine right now; retry`;
	if (retryAfter === undefined || !/^\d{1,9}$/.test(retryAfter.trim())) return { status: "rate-limited", message: `${message} later` };
	const retryAfterSeconds = Number(retryAfter.trim());
	return { status: "rate-limited", retryAfterSeconds, message: `${message} in ${retryAfterSeconds} s` };
}

/** A large send's refusal: a `404` on the manifest is a bridge without the route; on a part, the admission's `inactive`. */
function largeRefusal(peer: IntercomPeer, answer: PeerAnswer, phase: "manifest" | "part"): RemoteIntercomSendResult {
	switch (answer.statusCode) {
		case 400: return { status: "invalid-message" };
		case 404: return phase === "manifest"
			? { status: "unsupported", message: `${peer.name} runs an older intercom that cannot receive messages over ${INTERCOM_MESSAGE_MAX_BYTES} bytes` }
			: { status: "inactive" };
		case 401:
		case 403: return { status: "unauthorized", message: `${peer.name} refused the intercom credential` };
		case 409: return errorCode(answer) === "attachments_full"
			? { status: "attachments-full", message: `${peer.name} keeps no more intercom attachments from this machine for now; they expire 24 hours after they arrive` }
			: { status: "full" };
		case 410: return unreachable(peer, "dropped the incomplete message before its last part arrived");
		case 413: return { status: "too-large" };
		case 422: return unreachable(peer, "refused the message because its parts did not match its sha256");
		case 429: return rateLimited(peer, answer.retryAfter);
		default: return unreachable(peer, "did not answer the intercom send");
	}
}

/** The `error.code` of a bridge's error answer, when its body has one. */
function errorCode(answer: PeerAnswer): unknown {
	try { return (JSON.parse(answer.body) as { error?: { code?: unknown } } | null)?.error?.code; } catch { return undefined; }
}

/** Resolves after `ms`, or at once when `signal` aborts. */
function pause(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		const done = () => { clearTimeout(timer); signal?.removeEventListener("abort", done); resolve(); };
		const timer = setTimeout(done, ms);
		signal?.addEventListener("abort", done, { once: true });
	});
}

/**
 * Sends the manifest, then each part in order, within the one whole-send deadline. A request that failed in transit is
 * sent again (RETRY_DELAYS_MS) while the deadline allows, except a last part that reached the peer: that one may have
 * completed the message. Only the last part can admit the message, so a failure before it never reports `possiblyQueued`.
 */
async function sendLargeIntercomMessage(input: RemoteIntercomSendInput): Promise<RemoteIntercomSendResult> {
	const { peer, to } = input;
	const bytes = Buffer.from(input.text, "utf8");
	if (bytes.length > INTERCOM_LARGE_MESSAGES.maxBytes) return { status: "too-large" };
	const { partBytes } = INTERCOM_LARGE_MESSAGES;
	const totalParts = Math.ceil(bytes.length / partBytes);
	const messageId = randomUUID();
	const started = Date.now();
	const deadlineMs = input.deadlineMs ?? intercomSendDeadlineMs(bytes.length);
	const remaining = () => Math.max(0, deadlineMs - (Date.now() - started));
	const post = async (path: string, body: unknown, last = false): Promise<PeerAnswer | PeerUnreachable> => {
		for (let tries = 0; ; tries += 1) {
			const attempt = await attemptPeer(peer, {
				method: "POST", path, body: JSON.stringify(body), answerBytes: INTERCOM_LIMITS.bodyBytes,
				timeoutMs: input.timeoutMs ?? INTERCOM_SEND_TIMEOUT_MS, deadlineMs: remaining(), signal: input.signal,
			});
			if (!("failure" in attempt)) return attempt;
			const delay = RETRY_DELAYS_MS[tries];
			if (!attempt.transient || (last && attempt.failure.possiblyQueued) || delay === undefined || remaining() <= delay) return attempt.failure;
			await pause(delay, input.signal);
		}
	};
	const notQueued = ({ possiblyQueued: _, ...failure }: PeerUnreachable): PeerUnreachable => failure;
	const manifest = await post(INTERCOM_ROUTES.manifest, { to, messageId, totalParts, totalBytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
	if ("status" in manifest) return notQueued(manifest);
	if (manifest.statusCode !== 202) return largeRefusal(peer, manifest, "manifest");
	for (let index = 0; index < totalParts; index += 1) {
		const last = index === totalParts - 1;
		const data = bytes.subarray(index * partBytes, (index + 1) * partBytes).toString("base64");
		const answer = await post(INTERCOM_ROUTES.part, { messageId, index, data }, last);
		if ("status" in answer) return last ? answer : notQueued(answer);
		if (last && answer.statusCode === 202) {
			input.onProgress?.(bytes.length, bytes.length);
			return { status: "admitted" };
		}
		// A part sent again after its answer was lost is answered `200 duplicate`: the peer holds it.
		if (last || (answer.statusCode !== 202 && answer.statusCode !== 200)) return largeRefusal(peer, answer, "part");
		input.onProgress?.(Math.min(bytes.length, (index + 1) * partBytes), bytes.length);
	}
	return unreachable(peer, "did not answer the intercom send");
}

/** F1 T4 (S3): a local file read to be sent as a message, with what its consent names; `path` is its real path. */
export interface IntercomSendFile { path: string; text: string; bytes: number; sha256: string }

/**
 * Reads the file at the absolute `path` to send it: a regular file, not a symbolic link, not on the sensitive-path list
 * (lib/sensitive-paths.ts) by its own name or its real one, not under Linux's /proc or /sys (process and kernel state,
 * environments included), at most the 1 MiB cap (D1), and UTF-8 text that is not blank. It is opened
 * without following a link and checked again once open, so a file swapped in after the checks is not read either.
 */
export function readIntercomSendFile(path: string): IntercomSendFile | { error: string } {
	const refused = (why: string) => ({ error: `${path} cannot be sent: ${why}` });
	const sensitive = refused("it is on the sensitive-path list (environment files, keys, credentials)");
	if (isSensitiveRepositoryPath(path)) return sensitive;
	let stat: ReturnType<typeof lstatSync>;
	try { stat = lstatSync(path, { throwIfNoEntry: false }); } catch { return refused("it could not be read"); }
	if (!stat) return refused("it does not exist");
	if (stat.isSymbolicLink()) return refused("it is a symbolic link");
	if (!stat.isFile()) return refused("it is not a regular file");
	let real: string;
	try { real = realpathSync(path); } catch { return refused("it could not be read"); }
	if (isSensitiveRepositoryPath(real)) return sensitive;
	if (/^\/(?:proc|sys)\//.test(real)) return refused("it is a system file, not a stored one");
	const { maxBytes } = INTERCOM_LARGE_MESSAGES;
	if (stat.size > maxBytes) return refused(`it is over ${maxBytes} bytes`);
	let bytes: Buffer;
	try {
		const fd = openSync(real, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0));
		try {
			if (!fstatSync(fd).isFile()) return refused("it is not a regular file");
			bytes = readFileSync(fd);
		} finally { closeSync(fd); }
	} catch { return refused("it could not be read"); }
	if (bytes.length > maxBytes) return refused(`it is over ${maxBytes} bytes`);
	let text: string;
	// A byte order mark is kept, so the text sent re-encodes to the very bytes hashed.
	try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); } catch { return refused("it is not UTF-8 text"); }
	if (text.trim() === "") return refused("it is blank");
	return { path: real, text, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
}
