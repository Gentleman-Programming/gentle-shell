// The outbound half of the LAN intercom: one request from `orchestrator_send_message`
// to a peer's bridge. A configured peer is dialled at its own address with its paired
// credential, over TLS pinned to the fingerprint it was linked with; there is no
// discovery, no fallback address and no retry. The answer is the queue status the
// bridge reported, never the remote session's reply.

import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import type { Socket } from "node:net";
import { INTERCOM_LIMITS, INTERCOM_ROUTES, isIntercomActivationId } from "./intercom-bridge.ts";
import type { IntercomPeer } from "./intercom-peers.ts";
import { connectPinned } from "./serve-tls.ts";

export type RemoteIntercomSendResult =
	| { status: "admitted" }
	| { status: "inactive" }
	| { status: "invalid-message" }
	| { status: "full" }
	| { status: "too-large" }
	| { status: "unauthorized"; message: string }
	| { status: "unreachable"; message: string };

export interface RemoteIntercomSendInput {
	/** The linked machine, with its address, pairing credential and pinned fingerprint. */
	peer: IntercomPeer;
	/** The activation id the peer listed, never a session name. */
	to: string;
	text: string;
	/** How long each silent phase of this send may last; the default is `INTERCOM_SEND_TIMEOUT_MS`. */
	timeoutMs?: number;
}

/**
 * An inactivity bound, not a total deadline: it applies to each silent phase on its own
 * (the pinned TLS handshake, then any silence on the request socket), so a peer that
 * stays silent in one phase is cut off after this long instead of being held until the
 * OS gives up, while a send whose phases each answer in time may take longer in total.
 */
export const INTERCOM_SEND_TIMEOUT_MS = 5_000;

/** The error a timed-out send fails with, so callers can tell a timeout from a refusal. */
const TIMEOUT_ERROR = Object.assign(new Error("intercom send timed out"), { code: "send_timeout" });

/** Races `promise` against `ms`; a value that arrives late, after the timeout already rejected, is destroyed. */
function raceTimeout<T extends { destroy(): void }>(promise: Promise<T>, ms: number): Promise<T> {
	let timedOut = false;
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => {
			timedOut = true;
			reject(TIMEOUT_ERROR);
		}, ms);
		promise.then(
			(value) => {
				clearTimeout(timer);
				if (timedOut) value.destroy();
				else resolve(value);
			},
			(error) => {
				clearTimeout(timer);
				reject(error);
			},
		);
	});
}

/** This machine, whose plain-HTTP bridge needs no certificate to pin. */
function isLoopbackHost(host: string): boolean {
	const plain = host.trim().toLowerCase();
	return plain === "localhost" || plain === "::1" || plain === "[::1]" || /^127\./.test(plain);
}

function unreachable(peer: IntercomPeer, reason: string): RemoteIntercomSendResult {
	return { status: "unreachable", message: `${peer.name} ${reason}` };
}

/** One POST over `socket` when it was pinned, else one plain-HTTP connection; never a second attempt. */
function postSend(peer: IntercomPeer, body: string, socket: Socket | undefined, timeoutMs: number): Promise<number> {
	const { promise, resolve, reject } = Promise.withResolvers<number>();
	const options = {
		host: peer.host,
		port: peer.port,
		method: "POST",
		path: INTERCOM_ROUTES.send,
		headers: {
			"content-type": "application/json; charset=utf-8",
			"content-length": Buffer.byteLength(body, "utf8"),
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
	const onResponse = (res: IncomingMessage) => {
		res.resume();
		res.once("end", () => resolve(res.statusCode ?? 0));
	};
	const req = socket === undefined ? httpRequest({ ...options, agent: false }, onResponse) : httpsRequest(options, onResponse);
	req.once("error", reject);
	// Covers a peer that completed the handshake but never answers: without this, the
	// caller hangs until the socket dies on its own.
	req.setTimeout(timeoutMs, () => req.destroy(TIMEOUT_ERROR));
	req.end(body);
	return promise;
}

/**
 * Delivers `text` to the activation `to` on `peer` and maps the bridge's answer to
 * its own status. The local pre-checks run before any connection: a destination the
 * bridge would refuse, an oversized body and a peer with no pinned fingerprint off
 * this machine are refused here, so the peer never receives a request for them.
 */
export async function sendRemoteIntercomMessage(input: RemoteIntercomSendInput): Promise<RemoteIntercomSendResult> {
	const { peer, to, text } = input;
	const timeoutMs = input.timeoutMs ?? INTERCOM_SEND_TIMEOUT_MS;
	// The bridge's own rule; it answers 400 for a bad destination, which maps to `invalid-message` below.
	if (!isIntercomActivationId(to)) return { status: "invalid-message" };
	// `to` and `text` travel as JSON: this is exactly what the bridge's body bound measures.
	const body = JSON.stringify({ to, text });
	if (Buffer.byteLength(body, "utf8") > INTERCOM_LIMITS.bodyBytes) return { status: "too-large" };
	if (!peer.tlsFingerprint && !isLoopbackHost(peer.host)) {
		return unreachable(peer, "has no pinned certificate fingerprint and is not a loopback peer, so the intercom will not send over plain HTTP");
	}

	let socket: Socket | undefined;
	if (peer.tlsFingerprint) {
		try {
			socket = await raceTimeout(connectPinned({ host: peer.host, port: peer.port }, peer.tlsFingerprint), timeoutMs);
		} catch (error) {
			const mismatch = typeof error === "object" && error !== null && "code" in error && error.code === "fingerprint_mismatch";
			const timedOut = typeof error === "object" && error !== null && "code" in error && error.code === "send_timeout";
			return unreachable(peer, mismatch ? "presented a certificate fingerprint that is not the pinned one" : timedOut ? "accepted the connection but did not answer in time" : "could not be reached");
		}
	}

	let status: number;
	try {
		status = await postSend(peer, body, socket, timeoutMs);
	} catch (error) {
		const timedOut = typeof error === "object" && error !== null && "code" in error && error.code === "send_timeout";
		return unreachable(peer, timedOut ? "accepted the connection but did not answer in time" : "could not be reached");
	} finally {
		socket?.destroy();
	}

	switch (status) {
		case 202: return { status: "admitted" };
		case 400: return { status: "invalid-message" };
		case 404: return { status: "inactive" };
		case 401:
		case 403: return { status: "unauthorized", message: `${peer.name} refused the intercom credential` };
		case 409: return { status: "full" };
		case 413: return { status: "too-large" };
		default: return unreachable(peer, "did not answer the intercom send");
	}
}
