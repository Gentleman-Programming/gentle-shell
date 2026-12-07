// The outbound half of the LAN intercom: one request from `orchestrator_send_message`
// to a peer's bridge. A configured peer is dialled at its own address with its paired
// credential, over TLS pinned to the fingerprint it was linked with; there is no
// discovery, no fallback address and no retry. The answer is the queue status the
// bridge reported, never the remote session's reply.

import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import type { Socket } from "node:net";
import { INTERCOM_LIMITS, INTERCOM_ROUTES } from "./intercom-bridge.ts";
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
function postSend(peer: IntercomPeer, body: string, socket: Socket | undefined): Promise<number> {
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
		// the client from opening or reusing any other one.
		createConnection: socket === undefined ? undefined : () => socket,
	};
	const onResponse = (res: IncomingMessage) => {
		res.resume();
		res.once("end", () => resolve(res.statusCode ?? 0));
	};
	const req = socket === undefined ? httpRequest({ ...options, agent: false }, onResponse) : httpsRequest(options, onResponse);
	req.once("error", reject);
	req.end(body);
	return promise;
}

/**
 * Delivers `text` to the activation `to` on `peer` and maps the bridge's answer to
 * its own status. The local pre-checks run before any connection: an oversized body
 * and a peer with no pinned fingerprint off this machine are refused here, so the
 * peer never receives a request for them.
 */
export async function sendRemoteIntercomMessage(input: RemoteIntercomSendInput): Promise<RemoteIntercomSendResult> {
	const { peer, to, text } = input;
	// `to` and `text` travel as JSON: this is exactly what the bridge's body bound measures.
	const body = JSON.stringify({ to, text });
	if (Buffer.byteLength(body, "utf8") > INTERCOM_LIMITS.bodyBytes) return { status: "too-large" };
	if (!peer.tlsFingerprint && !isLoopbackHost(peer.host)) {
		return unreachable(peer, "has no pinned certificate fingerprint and is not a loopback peer, so the intercom will not send over plain HTTP");
	}

	let socket: Socket | undefined;
	if (peer.tlsFingerprint) {
		try {
			socket = await connectPinned({ host: peer.host, port: peer.port }, peer.tlsFingerprint);
		} catch (error) {
			const mismatch = typeof error === "object" && error !== null && "code" in error && error.code === "fingerprint_mismatch";
			return unreachable(peer, mismatch ? "presented a certificate fingerprint that is not the pinned one" : "could not be reached");
		}
	}

	let status: number;
	try {
		status = await postSend(peer, body, socket);
	} catch {
		return unreachable(peer, "could not be reached");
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
