// The desktop app's side of pairing (#3664 W6 T3; S3, S5): the same steps as
// `runIntercomPairFlow` (B) and `runIntercomLinkFlow` (A), run one Desktop RPC call
// at a time instead of in dialogs. A session holds at most one open pairing and one
// waiting link; both end with the session (`close`). The code goes only into the
// `intercom_pair_start` answer and the words into the status answers, which travel
// on the Desktop widget channel; nothing here writes a session entry, a message or a
// note, and the credential stays inside the pairing core and the peers file.

import { randomUUID } from "node:crypto";
import { intercomMachineName, showAddress } from "./intercom-cli.ts";
import type { IntercomPairingStatus } from "./intercom-daemon.ts";
import { connectIntercomLocal, type IntercomLocalClient } from "./intercom-local-ipc.ts";
import { ended, INTERCOM_DEFAULT_PORT, intercomPairStartFailed, intercomRequester, linkEnded, movedClient, parseAddress, REJECTED_HERE, servedClient, suggestedName, type IntercomPairOutcome, type IntercomTailnetReader } from "./intercom-pair-flow.ts";
import { startIntercomLink, type IntercomPendingLink } from "./intercom-pairing.ts";
import type { IntercomPeer } from "./intercom-peers.ts";
import type { DesktopRpcOutcome, DesktopRpcState } from "./desktop-rpc.ts";
import {
	DESKTOP_INTERCOM_SERVICE_SCHEMA,
	INTERCOM_LINK_BUSY,
	INTERCOM_LINK_NOT_FOUND,
	INTERCOM_NOT_SERVING,
	INTERCOM_PAIRING_BUSY,
	INTERCOM_PAIRING_NOT_FOUND,
	INTERCOM_UNAVAILABLE,
	invalidIntercomRequest,
	type DesktopIntercomService,
} from "./desktop-rpc-intercom.ts";

export interface IntercomDesktopOptions {
	agentHome: string;
	socketPath(): Promise<string>;
	/** Starts this machine's daemon on an address, as `/gentle:intercom pair` does. */
	serve(address: string): void;
	tailnet: IntercomTailnetReader;
	/** This session's opt-in. */
	optIn(): { on: boolean; alias?: string };
	/** The linked peers, as the intercom tools read them. */
	peers(): IntercomPeer[];
}

export interface IntercomDesktop extends Omit<DesktopIntercomService, "schema" | "dispose"> {
	/** Ends the open pairing (it expires) and rejects the waiting link. */
	close(): Promise<void>;
}

type Pairing = { id: string; client: IntercomLocalClient; last: IntercomPairingStatus; ended?: IntercomPairOutcome };
type Link = { id: string; pending: IntercomPendingLink; name: string; deciding: boolean };

const ok = (data: DesktopRpcState): DesktopRpcOutcome => ({ ok: true, data });
const fail = (error: { code: string; message: string }): DesktopRpcOutcome => ({ ok: false, error });
const unavailable = (message: string): DesktopRpcOutcome => fail({ code: INTERCOM_UNAVAILABLE.code, message });
const open = (status: IntercomPairingStatus) => status.state === "waiting" || status.state === "confirming";

export function createIntercomDesktop(options: IntercomDesktopOptions): IntercomDesktop {
	let pairing: Pairing | undefined;
	let link: Link | undefined;
	// A pairing or link start in flight holds its slot; a close moves this on, so one started before it never takes effect.
	let pairStarting = false, linkStarting = false, generation = 0;

	/** Records the daemon's answer; once the pairing ended, its connection goes. */
	const settle = (current: Pairing, status: IntercomPairingStatus | undefined, rejectedHere = false) => {
		if (current.ended) return;
		if (status && open(status)) { current.last = status; return; }
		if (status) current.last = status;
		current.ended = rejectedHere && status?.state === "rejected" ? REJECTED_HERE : ended(status, intercomRequester(current.last) ?? "the other machine");
		void current.client.close().catch(() => {});
	};
	const refresh = async (current: Pairing) => {
		if (current.ended) return;
		settle(current, await current.client.pairStatus(current.id).then((answer) => (answer.ok ? answer.status : undefined), () => undefined));
	};
	const view = (current: Pairing): DesktopRpcState => {
		const requester = intercomRequester(current.last);
		const shown = { pairingId: current.id, expiresAt: current.last.expiresAt, ...(requester ? { requester } : {}) };
		if (current.ended) return { ...shown, state: current.ended.status, message: current.ended.text };
		return { ...shown, state: current.last.state, ...(current.last.state === "confirming" ? { words: current.last.words ?? [] } : {}) };
	};
	/** Starts this machine's daemon when none answers on `socketPath`. */
	const served = async (socketPath: string, address: string | undefined): Promise<IntercomLocalClient | DesktopRpcOutcome> => {
		const self = address === undefined ? (await options.tailnet())?.self : undefined;
		const chosen = address ?? (self === undefined ? undefined : showAddress(self, INTERCOM_DEFAULT_PORT));
		if (chosen === undefined) return fail(INTERCOM_NOT_SERVING);
		const served = await servedClient(socketPath, chosen, options.serve);
		return "pairStart" in served ? served : unavailable(served.text);
	};

	return {
		async status() {
			const { on, alias } = options.optIn();
			const tailnet = await options.tailnet();
			return ok({
				on,
				...(alias !== undefined ? { alias } : {}),
				peers: options.peers().map((peer) => ({ name: peer.name, host: peer.host, port: peer.port })),
				...(tailnet ? { tailnet: tailnet.peers.map((device) => ({ name: device.name, address: device.ipv4 })) } : {}),
			});
		},

		async pairStart(address) {
			if (address !== undefined && "error" in parseAddress(address)) return fail(invalidIntercomRequest("intercom_pair_start"));
			if (pairStarting) return fail(INTERCOM_PAIRING_BUSY);
			pairStarting = true;
			const started = generation;
			try {
				// A pairing that ended since it was last read frees the slot.
				if (pairing) await refresh(pairing);
				if (pairing && !pairing.ended) return fail(INTERCOM_PAIRING_BUSY);
				const socketPath = await options.socketPath();
				const running = await connectIntercomLocal(socketPath).catch(() => undefined);
				let client = running ?? await served(socketPath, address);
				if (!("pairStart" in client)) return client;
				const start = (on: IntercomLocalClient) => on.pairStart().catch((error: Error) => ({ ok: false as const, error: error.message }));
				let answer = await start(client);
				// S13: a running serve on another address than the one given moves there; closing this connection ends its pairing.
				const wanted = address === undefined ? undefined : parseAddress(address);
				if (running && wanted && "host" in wanted && "pairing" in answer && (answer.host !== wanted.host || answer.port !== wanted.port)) {
					const moved = await movedClient(client, socketPath, address!, options.serve);
					if (!("pairStart" in moved)) return unavailable(moved.text);
					client = moved;
					answer = await start(client);
				}
				if ("error" in answer) {
					await client.close().catch(() => {});
					return unavailable(intercomPairStartFailed(answer.error).text);
				}
				// The session ended meanwhile: closing the connection expires the pairing.
				if (started !== generation) {
					await client.close().catch(() => {});
					return fail(INTERCOM_UNAVAILABLE);
				}
				pairing = { id: answer.pairing, client, last: { id: answer.pairing, state: "waiting", expiresAt: answer.expiresAt } };
				// A daemon serving every interface cannot say which address the other machine dials.
				const everywhere = answer.host === "0.0.0.0" || answer.host === "::";
				return ok({ pairingId: answer.pairing, code: answer.code, expiresAt: answer.expiresAt, serving: { host: answer.host, port: answer.port }, ...(everywhere ? {} : { linkHint: showAddress(answer.host, answer.port) }) });
			} finally {
				pairStarting = false;
			}
		},

		async pairStatus(pairingId) {
			const current = pairing;
			if (current?.id !== pairingId) return fail(INTERCOM_PAIRING_NOT_FOUND);
			await refresh(current);
			return ok(view(current));
		},

		async pairDecide(pairingId, decision) {
			const current = pairing;
			if (current?.id !== pairingId) return fail(INTERCOM_PAIRING_NOT_FOUND);
			if (!current.ended) {
				const call = decision === "confirm" ? current.client.pairConfirm(pairingId) : current.client.pairReject(pairingId);
				settle(current, await call.then((answer) => (answer.ok ? answer.status : undefined), () => undefined), decision === "reject");
			}
			return ok(view(current));
		},

		async linkStart(input) {
			const address = parseAddress(input.address);
			if ("error" in address) return fail(invalidIntercomRequest("intercom_link_start"));
			if (link || linkStarting) return fail(INTERCOM_LINK_BUSY);
			linkStarting = true;
			const started = generation;
			try {
				const given = input.name?.trim();
				const result = await startIntercomLink({ agentHome: options.agentHome, name: given || suggestedName(address.host), host: address.host, port: address.port, code: input.code.trim(), holder: intercomMachineName() });
				// invalid, unverified, refused or unreachable; the message names no code.
				if (result.status !== "confirming") return fail({ code: `intercom_link_${result.status}`, message: result.message });
				if (started !== generation) {
					await result.reject();
					return fail(INTERCOM_UNAVAILABLE);
				}
				// Without a name given, B's own name when it sent a plain one (S15).
				const name = given || result.peerName || suggestedName(address.host);
				link = { id: randomUUID(), pending: result, name, deciding: false };
				return ok({ linkId: link.id, words: result.words, peerName: name });
			} finally {
				linkStarting = false;
			}
		},

		async linkDecide(linkId, decision) {
			const current = link;
			if (current?.id !== linkId) return fail(INTERCOM_LINK_NOT_FOUND);
			if (current.deciding) return fail(INTERCOM_LINK_BUSY);
			current.deciding = true;
			try {
				if (decision === "reject") {
					await current.pending.reject();
					return ok({ state: REJECTED_HERE.status, peerName: current.name, message: REJECTED_HERE.text });
				}
				// Waits for B's owner, up to the pairing's lifetime.
				const done = await current.pending.confirm(current.name);
				const outcome = linkEnded(done, current.name);
				return ok({ state: outcome.status, peerName: current.name, ...(done.status === "linked" ? { replaced: done.replaced } : {}), message: outcome.text });
			} finally {
				if (link === current) link = undefined;
			}
		},

		async close() {
			generation += 1;
			const ending = pairing, waiting = link;
			pairing = undefined;
			link = undefined;
			await Promise.all([
				ending && !ending.ended ? ending.client.close().catch(() => {}) : undefined,
				// Also during a confirm still waiting for B: it then writes no peer after the session ended.
				waiting ? waiting.pending.reject().catch(() => {}) : undefined,
			]);
		},
	};
}

/** Answers one Desktop discovery request on DESKTOP_INTERCOM_SERVICE_CHANNEL with `desktop`. */
export function respondDesktopIntercomService(payload: unknown, desktop: IntercomDesktop): void {
	const respond = (payload as { respond?: unknown } | null)?.respond;
	if (typeof respond !== "function") return;
	const { close: _close, ...methods } = desktop;
	// The pairing state outlives one request: only the session's end disposes it.
	respond({ schema: DESKTOP_INTERCOM_SERVICE_SCHEMA, ...methods, dispose() {} } satisfies DesktopIntercomService);
}
