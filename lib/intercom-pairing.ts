// Linking this machine (A) to one whose owner started a pairing (B, see the daemon's
// `pairing`). A is given B's address and the code B shows, never a fingerprint: it
// learns B's certificate in the TLS handshake and trusts it only once B proves it
// holds the code for that certificate (the pair proof); a machine in between with
// another certificate cannot, so A stops before it sends the code. A then redeems the
// code, with a commitment to a fresh nonce, for a credential B keeps pending and B's
// own fresh nonce; A reveals its nonce, and both screens show the same three words.
// A writes the peer only after its owner confirmed and B reported both owners did.
// B also answers the redeem with its own machine name; A takes it only as a suggestion,
// and only when it is a valid peer name, since anything B sends is untrusted (S15).
// The code, the credential and the words reach only the caller's return values; the
// credential never leaves this module except into the owner-only peers file.

import { createHash, randomBytes } from "node:crypto";
import { INTERCOM_PAIRING_NONCE_BYTES, INTERCOM_PAIRING_ROUTES } from "./intercom-bridge.ts";
import { INTERCOM_PAIRING_TTL_MS, intercomPairingWords } from "./intercom-daemon.ts";
import { IntercomPeersError, readIntercomPeers, validateIntercomPeers, writeIntercomPeers, type IntercomPeer, type IntercomPeersConfig } from "./intercom-peers.ts";
import { INTERCOM_SEND_DEADLINE_MS, INTERCOM_SEND_TIMEOUT_MS, requestPeer, type PeerRequest, type PeerUnreachable } from "./intercom-remote-send.ts";
import { PAIR_PROOF, peekFingerprint, verifyPairProof } from "./serve-tls.ts";

export interface IntercomLinkInput {
	/** Where the confirmed peer is written. */
	agentHome: string;
	/** The name this machine stores B under, unless `confirm` is given another; failure messages name B by it. */
	name: string;
	host: string;
	port: number;
	/** The code B's owner reads out; typed by the owner, never seen by a model. */
	code: string;
	/** This machine's name: shown to B's owner and given to the credential B issues. */
	holder: string;
}

export type IntercomLinkFailure =
	| { status: "invalid"; message: string }
	/** B did not prove the code for the certificate A saw: wrong or spent code, or a machine in between. */
	| { status: "unverified"; message: string }
	| { status: "refused"; message: string }
	| PeerUnreachable;

export type IntercomLinkOutcome =
	| { status: "linked"; name: string; replaced: boolean }
	| { status: "rejected" }
	| { status: "expired" }
	| { status: "failed"; message: string }
	| PeerUnreachable;

/** B issued a pending credential; nothing is stored until `confirm` resolves `linked`. */
export interface IntercomPendingLink {
	status: "confirming";
	/** B's certificate fingerprint, proven by the code. */
	fingerprint: string;
	/** The words to compare with B's screen. */
	words: string[];
	/** B's own machine name, as B sent it with the redeem, when it is a valid peer name: a suggestion, never trusted further. */
	peerName?: string;
	/**
	 * This machine's owner saw matching words: waits for B's owner, then stores the peer under `name` (the input's name by
	 * default) if both confirmed. A name the peers file would refuse ends the pairing before B is asked, as `reject` does.
	 */
	confirm(name?: string): Promise<IntercomLinkOutcome>;
	/**
	 * This machine's owner declines: B discards the pending credential (or lets it lapse if B cannot be reached).
	 * During a `confirm` still waiting for B, that confirm then stores nothing.
	 */
	reject(): Promise<void>;
}

const ANSWER_BYTES = 16 * 1024;
/** B ends every pairing within its lifetime; A waits that long for the answer to its confirm, plus this. */
const CONFIRM_GRACE_MS = 5_000;
const TOKEN = /^[\x21-\x7e]{1,512}$/;

const unverified = (name: string) => ({ status: "unverified" as const, message: `${name} did not prove it holds this code for its certificate: the code is wrong, used or expired, or another machine is in between` });

function config(agentHome: string): IntercomPeersConfig | { message: string } {
	try {
		const read = readIntercomPeers(agentHome);
		if (read.status === "missing") return { peers: [], exposed: [] };
		return read.status === "valid" ? read.config : { message: read.reason };
	} catch (error) {
		return { message: error instanceof IntercomPeersError ? error.message : "intercom peers file could not be read" };
	}
}

/** The config with `peer` in place of any peer of the same name, as `gentle-shell intercom link` stores it. */
function withPeer(current: IntercomPeersConfig, peer: IntercomPeer): IntercomPeersConfig {
	return { ...current, peers: [...current.peers.filter((p) => p.name !== peer.name), peer] };
}

/** Why the peers file would refuse B stored as `name` next to `current`'s peers; undefined when it would not. */
function nameProblem(current: IntercomPeersConfig, name: string, host: string, port: number): string | undefined {
	try {
		validateIntercomPeers(withPeer(current, { name, host, port, token: "pending" }));
		return undefined;
	} catch (error) {
		if (error instanceof IntercomPeersError) return error.message;
		throw error;
	}
}

/** The fingerprint B presents, trusting nothing yet; undefined when the handshake fails or stalls. */
async function presentedFingerprint(host: string, port: number): Promise<string | undefined> {
	const attempt = peekFingerprint({ host, port });
	let timer: ReturnType<typeof setTimeout> | undefined;
	const stalled = new Promise<undefined>((resolve) => { timer = setTimeout(resolve, INTERCOM_SEND_TIMEOUT_MS, undefined); });
	try {
		const seen = await Promise.race([attempt, stalled]);
		if (!seen) {
			void attempt.then(({ socket }) => socket.destroy(), () => {});
			return undefined;
		}
		seen.socket.destroy();
		return seen.fingerprint;
	} catch {
		return undefined;
	} finally {
		clearTimeout(timer);
	}
}

function parse(body: string): Record<string, unknown> {
	try {
		const value = JSON.parse(body) as unknown;
		return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
	} catch {
		return {};
	}
}

const errorCode = (body: string) => String((parse(body).error as { code?: unknown } | undefined)?.code ?? "");

/**
 * Checks B's pair proof for `code` against the certificate B presents, then redeems the
 * code. Nothing is sent to redeem unless the proof matched, and nothing is written here.
 */
export async function startIntercomLink(input: IntercomLinkInput): Promise<IntercomPendingLink | IntercomLinkFailure> {
	const { agentHome, name, host, port, code, holder } = input;
	const current = config(agentHome);
	if ("message" in current) return { status: "invalid", message: current.message };
	// The would-be entry, checked before B is contacted so a bad name never spends the code.
	const problem = nameProblem(current, name, host, port);
	if (problem !== undefined) return { status: "invalid", message: problem };
	if (typeof code !== "string" || code.length === 0 || code.length > 32) return { status: "invalid", message: "the pairing code must be 1-32 characters" };

	const fingerprint = await presentedFingerprint(host, port);
	// A blocked port looks the same as a machine that is off: name both places that can block it.
	if (fingerprint === undefined) return { status: "unreachable", message: `${name} could not be reached; check that it is serving intercom and that its firewall and, on Tailscale, the tailnet ACL allow TCP port ${port}` };
	// Every request below runs over TLS pinned to the certificate seen here.
	const peer: IntercomPeer = { name, host, port, tlsFingerprint: fingerprint, token: "" };
	const post = (path: string, body: unknown, request: Partial<PeerRequest> = {}, token = "") => requestPeer({ ...peer, token }, {
		method: "POST", path, body: body === undefined ? undefined : JSON.stringify(body), answerBytes: ANSWER_BYTES,
		timeoutMs: INTERCOM_SEND_TIMEOUT_MS, deadlineMs: INTERCOM_SEND_DEADLINE_MS, ...request,
	});

	const nonce = randomBytes(PAIR_PROOF.nonceMinBytes * 2);
	const proof = await post(INTERCOM_PAIRING_ROUTES.proof, { nonce: nonce.toString("base64url") });
	if ("status" in proof) return proof;
	if (proof.statusCode === 429) return { status: "refused", message: `${name} is refusing pairing proofs for now; try again in a minute` };
	// A machine where no code waits and a release without pairing give the same 401: name both causes.
	if (proof.statusCode === 401) return { status: "unverified", message: `${name} has no pairing code waiting: the code was used or expired, or its gentle-shell is too old to pair this way. Start a new pairing there, or update it or link manually` };
	const proofs = proof.statusCode === 200 ? parse(proof.body).proofs : undefined;
	if (!Array.isArray(proofs) || !(await verifyPairProof({ code, fingerprint, nonce, proofs }))) return unverified(name);

	// Committed before B's nonce is seen, revealed only after: neither side can pick its nonce to steer the words.
	const nonceA = randomBytes(INTERCOM_PAIRING_NONCE_BYTES);
	const redeem = await post(INTERCOM_PAIRING_ROUTES.redeem, { code, name: holder, commitment: createHash("sha256").update(nonceA).digest("base64url") });
	if ("status" in redeem) return redeem;
	if (redeem.statusCode !== 200) {
		const reason = errorCode(redeem.body);
		if (reason === "invalid_code") return unverified(name);
		if (reason === "rate_limited") return { status: "refused", message: `${name} saw too many failed pairing attempts and burned its code; its owner must start a new pairing` };
		if (reason === "too_many_devices") return { status: "refused", message: `${name} holds too many intercom credentials` };
		return { status: "refused", message: `${name} did not accept the pairing` };
	}
	const answered = parse(redeem.body);
	const issued = answered.token;
	if (typeof issued !== "string" || !TOKEN.test(issued)) return { status: "refused", message: `${name} answered the pairing with a credential this client does not accept` };
	const nonceB = typeof answered.nonce === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(answered.nonce) ? Buffer.from(answered.nonce, "base64url") : undefined;
	// Untrusted: kept only when the peers file would store it as is; otherwise the caller keeps its own suggestion.
	const peerName = typeof answered.name === "string" && nameProblem(current, answered.name, host, port) === undefined ? answered.name : undefined;
	const revealed = nonceB?.length === INTERCOM_PAIRING_NONCE_BYTES ? await post(INTERCOM_PAIRING_ROUTES.reveal, { nonce: nonceA.toString("base64url") }, {}, issued) : undefined;
	if (revealed === undefined || "status" in revealed || revealed.statusCode !== 200 || parse(revealed.body).status !== "revealed") {
		// B lets the pending credential lapse if this does not reach it.
		await post(INTERCOM_PAIRING_ROUTES.reject, undefined, {}, issued);
		return { status: "refused", message: `${name} did not accept the pairing` };
	}

	// Held until a decision; `cancelled` once this machine's owner rejected, so a confirm still waiting stores nothing.
	let token: string | undefined = issued;
	let confirming = false, cancelled = false;
	const reject = async () => {
		const held = token;
		if (held === undefined || cancelled) return;
		cancelled = true;
		if (!confirming) token = undefined;
		await post(INTERCOM_PAIRING_ROUTES.reject, undefined, {}, held);
	};
	return {
		status: "confirming",
		fingerprint,
		words: intercomPairingWords(code, fingerprint, nonceA, nonceB!),
		...(peerName === undefined ? {} : { peerName }),
		async confirm(chosen = name) {
			const held = token;
			if (held === undefined || confirming) return { status: "failed", message: "this link was already confirmed or rejected" };
			// Checked before B is asked, so B never activates a credential this machine then cannot store.
			const before = config(agentHome);
			const refused = "message" in before ? before.message : nameProblem(before, chosen, host, port);
			if (refused !== undefined) {
				await reject();
				return { status: "failed", message: refused };
			}
			confirming = true;
			const waitMs = INTERCOM_PAIRING_TTL_MS + CONFIRM_GRACE_MS;
			const answer = await post(INTERCOM_PAIRING_ROUTES.confirm, undefined, { timeoutMs: waitMs, deadlineMs: waitMs }, held);
			token = undefined;
			if (cancelled) return { status: "rejected" };
			if ("status" in answer) return answer;
			if (answer.statusCode !== 200 || parse(answer.body).status !== "active") {
				const reason = errorCode(answer.body);
				if (reason === "rejected") return { status: "rejected" };
				// 401: B no longer holds a pairing for this credential.
				if (reason === "expired" || answer.statusCode === 401) return { status: "expired" };
				return { status: "failed", message: reason === "too_many_devices" ? `${chosen} holds too many intercom credentials` : `${chosen} did not confirm the pairing` };
			}
			const latest = config(agentHome);
			if ("message" in latest) return { status: "failed", message: latest.message };
			try {
				writeIntercomPeers(agentHome, withPeer(latest, { name: chosen, host, port, tlsFingerprint: fingerprint, token: held }));
			} catch (error) {
				return { status: "failed", message: error instanceof IntercomPeersError ? error.message : "the intercom peers file could not be written" };
			}
			return { status: "linked", name: chosen, replaced: latest.peers.some((p) => p.name === chosen) };
		},
		reject,
	};
}
