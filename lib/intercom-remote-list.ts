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
const CONTROL = /[\u0000-\u001f\u007f]/;

export interface RemoteIntercomActivation {
	activationId: string;
	alias: string;
}

export type RemoteIntercomListResult =
	| { status: "ok"; activations: RemoteIntercomActivation[] }
	| { status: "unauthorized"; message: string }
	| PeerUnreachable;

/** The bridge's answer, checked at this trust boundary against the limits the bridge and daemon enforce. */
function activations(body: string): RemoteIntercomActivation[] | undefined {
	let parsed: unknown;
	try { parsed = JSON.parse(body); } catch { return undefined; }
	const list = (parsed as { activations?: unknown } | null)?.activations;
	if (!Array.isArray(list) || list.length > MAX_ACTIVATIONS) return undefined;
	const result: RemoteIntercomActivation[] = [];
	for (const entry of list) {
		const { sessionId, alias } = (entry ?? {}) as Record<string, unknown>;
		if (typeof sessionId !== "string" || sessionId.length === 0 || sessionId.length > INTERCOM_LIMITS.activationIdChars || CONTROL.test(sessionId)) return undefined;
		if (typeof alias !== "string" || alias.trim() === "" || alias.length > INTERCOM_LOCAL_LIMITS.aliasChars || CONTROL.test(alias)) return undefined;
		result.push({ activationId: sessionId, alias });
	}
	return result;
}

/** Lists the activations that opted in on `peer`; `timeoutMs` bounds the whole request. */
export async function listRemoteIntercomActivations(peer: IntercomPeer, options: { timeoutMs?: number } = {}): Promise<RemoteIntercomListResult> {
	const timeoutMs = options.timeoutMs ?? INTERCOM_LIST_TIMEOUT_MS;
	const answer = await requestPeer(peer, { method: "GET", path: INTERCOM_ROUTES.list, timeoutMs, deadlineMs: timeoutMs, answerBytes: MAX_ANSWER_BYTES });
	if ("status" in answer) return answer;
	if (answer.statusCode === 401 || answer.statusCode === 403) return { status: "unauthorized", message: `${peer.name} refused the intercom credential` };
	if (answer.statusCode !== 200) return unreachable(peer, "did not answer the intercom list");
	const listed = activations(answer.body);
	return listed ? { status: "ok", activations: listed } : unreachable(peer, "answered with an intercom list this client does not accept");
}

export type LinkedSessionRow = { peer: string; alias: string; recipientSessionId: string } | { peer: string; unavailable: string };

/** One row per listed session, or one `unavailable` row for a peer that could not list; every peer is asked at once. */
export async function listLinkedSessions(peers: readonly IntercomPeer[]): Promise<LinkedSessionRow[]> {
	const results = await Promise.all(peers.map((peer) => listRemoteIntercomActivations(peer)));
	return results.flatMap((result, index): LinkedSessionRow[] => {
		const peer = peers[index]!.name;
		return result.status === "ok"
			? result.activations.map((activation) => ({ peer, alias: activation.alias, recipientSessionId: formatRemoteRecipient(peer, activation.activationId) }))
			: [{ peer, unavailable: result.status }];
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
