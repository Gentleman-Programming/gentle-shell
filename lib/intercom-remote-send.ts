// The outbound half of the LAN intercom: one request from `orchestrator_send_message`
// to a peer's bridge. A configured peer is dialled at its own address with its paired
// credential, over TLS pinned to the fingerprint it was linked with; there is no
// discovery, no fallback address and no retry. The answer is the queue status the
// bridge reported, never the remote session's reply. A message over 4096 bytes travels
// as a manifest then its numbered parts, one request each, in order.

import { createHash, randomUUID } from "node:crypto";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIPv4, type Socket } from "node:net";
import { INTERCOM_LARGE_MESSAGES, INTERCOM_LIMITS, INTERCOM_ROUTES, isIntercomActivationId } from "./intercom-bridge.ts";
import type { IntercomPeer } from "./intercom-peers.ts";
import { connectPinned } from "./serve-tls.ts";

export type RemoteIntercomSendResult =
	| { status: "admitted" }
	| { status: "inactive" }
	| { status: "invalid-message" }
	| { status: "full" }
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
	/** How long the whole send may last; the default is `INTERCOM_SEND_DEADLINE_MS`. */
	deadlineMs?: number;
	/** Cancels the send at any phase; a cancelled send fails as `unreachable`. */
	signal?: AbortSignal;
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
	if (!peer.tlsFingerprint && !isLoopbackHost(peer.host)) {
		return unreachable(peer, "has no pinned certificate fingerprint and is not a loopback peer, so the intercom will not send over plain HTTP");
	}
	if (request.signal?.aborted) return unreachable(peer, failureReason(CANCELLED_ERROR));
	const started = Date.now();
	let socket: Socket | undefined;
	if (peer.tlsFingerprint) {
		try {
			socket = await raceTimeout(connectPinned({ host: peer.host, port: peer.port }, peer.tlsFingerprint), Math.min(request.timeoutMs, request.deadlineMs), request.signal);
		} catch (error) {
			return unreachable(peer, failureReason(error));
		}
	}
	const connection = { reached: socket !== undefined };
	try {
		return await exchange(peer, request, socket, Math.max(0, request.deadlineMs - (Date.now() - started)), connection);
	} catch (error) {
		const failure = unreachable(peer, failureReason(error));
		return connection.reached && request.body !== undefined ? { ...failure, possiblyQueued: true } : failure;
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
		case 409: return { status: "full" };
		case 410: return unreachable(peer, "dropped the incomplete message before its last part arrived");
		case 413: return { status: "too-large" };
		case 422: return unreachable(peer, "refused the message because its parts did not match its sha256");
		case 429: return rateLimited(peer, answer.retryAfter);
		default: return unreachable(peer, "did not answer the intercom send");
	}
}

/**
 * Sends the manifest, then each part in order, within the one whole-send deadline. Only the last part can admit
 * the message, so a failure before it never reports `possiblyQueued`.
 */
async function sendLargeIntercomMessage(input: RemoteIntercomSendInput): Promise<RemoteIntercomSendResult> {
	const { peer, to } = input;
	const bytes = Buffer.from(input.text, "utf8");
	if (bytes.length > INTERCOM_LARGE_MESSAGES.maxBytes) return { status: "too-large" };
	const { partBytes } = INTERCOM_LARGE_MESSAGES;
	const totalParts = Math.ceil(bytes.length / partBytes);
	const messageId = randomUUID();
	const started = Date.now();
	const deadlineMs = input.deadlineMs ?? INTERCOM_SEND_DEADLINE_MS;
	const post = (path: string, body: unknown) => requestPeer(peer, {
		method: "POST", path, body: JSON.stringify(body), answerBytes: INTERCOM_LIMITS.bodyBytes,
		timeoutMs: input.timeoutMs ?? INTERCOM_SEND_TIMEOUT_MS, deadlineMs: Math.max(0, deadlineMs - (Date.now() - started)), signal: input.signal,
	});
	const notQueued = ({ possiblyQueued: _, ...failure }: PeerUnreachable): PeerUnreachable => failure;
	const manifest = await post(INTERCOM_ROUTES.manifest, { to, messageId, totalParts, totalBytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
	if ("status" in manifest) return notQueued(manifest);
	if (manifest.statusCode !== 202) return largeRefusal(peer, manifest, "manifest");
	for (let index = 0; index < totalParts; index += 1) {
		const last = index === totalParts - 1;
		const data = bytes.subarray(index * partBytes, (index + 1) * partBytes).toString("base64");
		const answer = await post(INTERCOM_ROUTES.part, { messageId, index, data });
		if ("status" in answer) return last ? answer : notQueued(answer);
		if (last && answer.statusCode === 202) return { status: "admitted" };
		if (last || answer.statusCode !== 202) return largeRefusal(peer, answer, "part");
	}
	return unreachable(peer, "did not answer the intercom send");
}
