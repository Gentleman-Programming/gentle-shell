// The list half of the LAN intercom client: one GET to a linked peer's bridge, over the
// same pinned connection as a send, and the `<peer>/<activationId>` recipient that the
// orchestrator tools use for a session on that peer. No discovery and no retry.

import { INTERCOM_LIMITS, INTERCOM_ROUTES } from "./intercom-bridge.ts";
import { INTERCOM_LOCAL_LIMITS } from "./intercom-local-ipc.ts";
import type { IntercomPeer } from "./intercom-peers.ts";
import { requestPeer, unreachable, type PeerUnreachable } from "./intercom-remote-send.ts";

export const INTERCOM_LIST_TIMEOUT_MS = 3_000;
/** A peer lists at most this many activations; a longer list is rejected, not truncated. */
const MAX_ACTIVATIONS = 256;
const MAX_ANSWER_BYTES = 128 * 1024;
/** Rows shown per peer; the rest are counted in a note. Matches the daemon's registration cap. */
const MAX_ROWS_PER_PEER = INTERCOM_LOCAL_LIMITS.registrations;
/** The daemon's alias rule (intercom-local-ipc): no C0, DEL, C1, bidi or format controls, or line separators. */
const UNSAFE_ALIAS = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069\u2028\u2029]/;
/** Covers the `randomUUID()` ids sessions register; nothing that can break a `<peer>/<id>` recipient. */
const ACTIVATION_ID = new RegExp(`^[A-Za-z0-9_-]{1,${INTERCOM_LIMITS.activationIdChars}}$`);

export interface RemoteIntercomActivation {
	activationId: string;
	alias: string;
}

export type RemoteIntercomListResult =
	| { status: "ok"; activations: RemoteIntercomActivation[]; skipped: number }
	| { status: "unauthorized"; message: string }
	| PeerUnreachable;

/**
 * The bridge's answer, checked at this trust boundary against the limits the bridge and
 * daemon enforce. A malformed answer is rejected; a single row that breaks them is skipped and counted.
 */
function activations(body: string): { activations: RemoteIntercomActivation[]; skipped: number } | undefined {
	let parsed: unknown;
	try { parsed = JSON.parse(body); } catch { return undefined; }
	const list = (parsed as { activations?: unknown } | null)?.activations;
	if (!Array.isArray(list) || list.length > MAX_ACTIVATIONS) return undefined;
	const result: RemoteIntercomActivation[] = [];
	for (const entry of list) {
		const { sessionId, alias } = (entry ?? {}) as Record<string, unknown>;
		if (typeof sessionId !== "string" || !ACTIVATION_ID.test(sessionId)) continue;
		if (typeof alias !== "string" || alias.trim() === "" || alias.length > INTERCOM_LOCAL_LIMITS.aliasChars || UNSAFE_ALIAS.test(alias)) continue;
		result.push({ activationId: sessionId, alias });
	}
	return { activations: result, skipped: list.length - result.length };
}

/** Lists the activations that opted in on `peer`; `timeoutMs` bounds the whole request. */
export async function listRemoteIntercomActivations(peer: IntercomPeer, options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<RemoteIntercomListResult> {
	const timeoutMs = options.timeoutMs ?? INTERCOM_LIST_TIMEOUT_MS;
	const answer = await requestPeer(peer, { method: "GET", path: INTERCOM_ROUTES.list, timeoutMs, deadlineMs: timeoutMs, answerBytes: MAX_ANSWER_BYTES, signal: options.signal });
	if ("status" in answer) return answer;
	if (answer.statusCode === 401 || answer.statusCode === 403) return { status: "unauthorized", message: `${peer.name} refused the intercom credential` };
	if (answer.statusCode !== 200) return unreachable(peer, "did not answer the intercom list");
	const listed = activations(answer.body);
	return listed ? { status: "ok", ...listed } : unreachable(peer, "answered with an intercom list this client does not accept");
}

export type LinkedSessionRow =
	| { peer: string; alias: string; recipientSessionId: string }
	| { peer: string; more: number; skipped: number }
	| { peer: string; unavailable: string };

/**
 * Up to 32 rows per listed peer, then one note row counting the rest and the skipped
 * rows, or one `unavailable` row with the token-free reason for a peer that could not
 * list; every peer is asked at once.
 */
export async function listLinkedSessions(peers: readonly IntercomPeer[]): Promise<LinkedSessionRow[]> {
	const results = await Promise.all(peers.map((peer) => listRemoteIntercomActivations(peer)));
	return results.flatMap((result, index): LinkedSessionRow[] => {
		const peer = peers[index]!.name;
		// Every failure message starts with the peer's name (see `unreachable`).
		if (result.status !== "ok") return [{ peer, unavailable: `${result.status}: ${result.message.slice(peer.length + 1)}` }];
		const rows: LinkedSessionRow[] = result.activations.slice(0, MAX_ROWS_PER_PEER)
			.map((activation) => ({ peer, alias: activation.alias, recipientSessionId: formatRemoteRecipient(peer, activation.activationId) }));
		const more = Math.max(0, result.activations.length - MAX_ROWS_PER_PEER);
		return more + result.skipped > 0 ? [...rows, { peer, more, skipped: result.skipped }] : rows;
	});
}

/** A session on a linked machine; `/` appears in neither a peer name nor a local session id. */
export function formatRemoteRecipient(peer: string, activationId: string): string {
	return `${peer}/${activationId}`;
}

export function parseRemoteRecipient(value: string): { peer: string; activationId: string } | undefined {
	const slash = value.indexOf("/");
	return slash < 0 ? undefined : { peer: value.slice(0, slash), activationId: value.slice(slash + 1) };
}
