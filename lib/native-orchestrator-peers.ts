import { basename, isAbsolute, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { resolveGentlePiAgentHome } from "./agent-home.ts";
import { ActiveSessionClientError, PeerPausedError, type PresenceRecord } from "./agents-session-transport.ts";
import { createPeerMessageLimit } from "./intercom-exchange-limit.ts";
import { consultPublishedMetadata } from "./orchestrator-consultation.ts";
import { discoverOrchestrators } from "./orchestrator-discovery.ts";
import {
	acceptedPeerMessage, createDefaultSessionTransport, incomingPeerMessage, validTransportSessionId,
	type SessionTransportClient, type SessionTransportListener,
} from "./orchestrator-peer-transport.ts";
import { PresencePublisher, rootFor, sanitizeDisplayLabel } from "./orchestrator-presence.ts";
import { MESSAGING_REASON_MAX_UTF8_BYTES, MESSAGING_REASON_MIN_CHARACTERS, normalizeMessagingReason } from "./session-messaging-grants.ts";

type PeerHost = Pick<ExtensionAPI, "on" | "registerTool" | "sendMessage">;
type Context = Pick<ExtensionContext, "sessionManager" | "cwd">;

function text(value: string, details: Record<string, unknown> = {}) {
	return { content: [{ type: "text" as const, text: value }], details };
}

// A native tools host owns one independent parent. No Pi branch, child tools,
// remote peers, or human-input events are implied by a native turn.
export default function install(pi: PeerHost) {
	if (process.env.GENTLE_PI_AGENTS_CHILD === "1") return;
	const profile = resolve(resolveGentlePiAgentHome());
	const factory = createDefaultSessionTransport();
	let active: Awaited<ReturnType<typeof openPeer>> | undefined;
	let lifecycle = Promise.resolve();
	let generation = 0;

	async function openPeer(ctx: Context, epoch: number) {
		const sessionId = ctx.sessionManager.getSessionId();
		const workspace = ctx.cwd;
		if (!validTransportSessionId(sessionId) || !isAbsolute(workspace)) throw new Error("Invalid native peer identity.");
		const current = (call: Context = ctx) => epoch === generation && call.sessionManager === ctx.sessionManager
			&& call.sessionManager.getSessionId() === sessionId && call.cwd === workspace;
		const label = sanitizeDisplayLabel(basename(workspace)) || "Orchestrator";
		const limit = createPeerMessageLimit(Date.now);
		// A fresh native profile has no Pi history store to initialize the shared parent.
		rootFor(profile, true);
		const registry = await factory.createRegistry(profile);
		let listener: SessionTransportListener | undefined;
		let client: SessionTransportClient | undefined;
		let presence: PresencePublisher | undefined;
		async function close() {
			presence?.dispose();
			client?.close();
			try { await listener?.close(); }
			finally { if (!listener?.closesRegistry) await registry.close?.(); }
		}
		// Only recent metadata bound to the registry's exact activation can
		// establish a workspace. Never match labels, path prefixes or empty paths.
		function local(records: readonly PresenceRecord[], recipientSessionId?: string) {
			return discoverOrchestrators(profile, records, Date.now(), { recipientSessionId, requiredWorkspace: workspace })
				.filter(peer => peer.freshness === "recent");
		}
		const activations = () => registry.listActivations(sessionId);
		try {
			listener = factory.createListener(registry, sessionId, async (notification, signal) => {
				const sender = notification.senderSessionId;
				const [peer] = local(await activations(), sender);
				if (signal?.aborted || !current() || !presence || !peer) throw new Error("Unavailable peer");
				if (limit.left(sender) <= 0) throw new PeerPausedError();
				limit.spend(sender);
				pi.sendMessage(incomingPeerMessage(notification, sessionId, peer.label, label), { triggerTurn: true, deliverAs: "followUp" });
			});
			client = factory.createClient(registry, sessionId);
			await listener.start();
			if (!listener.record || !current()) throw new Error("Inactive peer");
			presence = PresencePublisher.start({ profile, sessionId, label, activity: [] });
			presence.updateDiscovery(listener.record, { workspace, tasks: [] });
			return { sessionId, current, workspace, label, activations, local, client, close };
		} catch (error) {
			await close();
			throw error;
		}
	}

	// Invalidate in-flight calls immediately, but finish retiring the listener
	// (including a pending start) before publishing another activation.
	function transition(ctx?: Context) {
		const epoch = ++generation;
		const operation = lifecycle.then(async () => {
			const previous = active;
			active = undefined;
			await previous?.close();
			if (ctx && generation === epoch) active = await openPeer(ctx, epoch);
		}).catch(() => { throw new Error("Native session messaging unavailable."); });
		lifecycle = operation.catch(() => {});
		return operation;
	}
	pi.on("session_start", (_event, ctx) => transition(ctx));
	pi.on("session_shutdown", () => transition());

	const recipient_session_id = Type.String({ pattern: "^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$" });
	const empty = Type.Object({}, { additionalProperties: false });
	const unavailable = () => text("Error: session messaging is not ready.", { error: "not ready" });
	pi.registerTool({
		name: "orchestrator_session_id", label: "Orchestrator session ID",
		description: "Return this independent session's stable local routing ID.", parameters: empty,
		async execute(_id, _params, _signal, _update, ctx) {
			if (!active?.current(ctx)) return unavailable();
			return text(`Active session ID: ${active.sessionId}`, { gentleAgents: { senderSessionId: active.sessionId } });
		},
	});
	pi.registerTool({
		name: "orchestrator_list", label: "List orchestrators",
		description: "List other active local sessions in this profile and workspace. Route by sessionId, never by label.", parameters: empty,
		async execute(_id, _params, signal, _update, ctx) {
			const source = active;
			if (!source?.current(ctx)) return unavailable();
			const records = await source.activations();
			if (!source.current(ctx) || signal?.aborted) return unavailable();
			const peers = source.local(records).map(({ sessionId, label, aliases, workspace }) => ({ sessionId, label, aliases, workspace }));
			return text(JSON.stringify(peers), { gentleAgents: { senderSessionId: source.sessionId, peers } });
		},
	});
	pi.registerTool({
		name: "orchestrator_consult", label: "Consult published context",
		description: "Read published metadata only. Not an owner reply, permission or private context.",
		parameters: Type.Object({ recipient_session_id, kind: Type.Optional(Type.Literal("metadata")), cursor: Type.Optional(Type.String({ maxLength: 1024 })) }, { additionalProperties: false }),
		async execute(_id, params, signal, _update, ctx) {
			const source = active;
			if (!source?.current(ctx)) return unavailable();
			const target = params.recipient_session_id;
			if (!validTransportSessionId(target) || (params.kind !== undefined && params.kind !== "metadata")) throw new Error("Invalid metadata consultation parameters.");
			const records = await source.activations();
			if (!source.current(ctx) || signal?.aborted) return unavailable();
			const receipt = consultPublishedMetadata(profile, records, { recipientSessionId: target, cursor: params.cursor, requiredWorkspace: source.workspace });
			return text(JSON.stringify(receipt), { gentleAgents: { senderSessionId: source.sessionId, receipt } });
		},
	});
	pi.registerTool({
		name: "orchestrator_send_message", label: "Send orchestrator message",
		description: "Send to an explicit peer in this trusted local profile and workspace. Acceptance is not a reply or human authorization.",
		parameters: Type.Object({ recipient_session_id, message: Type.String({ maxLength: 8192 }),
			reason: Type.String({ minLength: MESSAGING_REASON_MIN_CHARACTERS, maxLength: MESSAGING_REASON_MAX_UTF8_BYTES, description: "Concrete reason, at least 8 trimmed characters and at most 512 UTF-8 bytes." }),
		}, { additionalProperties: false }),
		async execute(_id, params, signal, _update, ctx) {
			const source = active;
			if (!source?.current(ctx)) return unavailable();
			const { recipient_session_id: target, message } = params;
			const invalid = () => text("Error: recipient session ID, message or reason is invalid.", { error: "invalid input" });
			if (!validTransportSessionId(target) || typeof message !== "string" || Buffer.byteLength(message) > 8192) return invalid();
			let reason: string;
			try { reason = normalizeMessagingReason(params.reason); } catch { return invalid(); }
			if (source.sessionId === target) return text("Error: cannot send a message to the active session.", { error: "self" });
			const cancelled = () => text("Cross-orchestrator communication was cancelled.", { error: "cancelled" });
			const rejected = () => text("Error: session message was not accepted.", { error: "not accepted" });
			if (signal?.aborted) return cancelled();
			try {
				const records = await source.activations();
				if (!source.current(ctx) || signal?.aborted) return cancelled();
				const [peer] = source.local(records, target);
				const activation = records.find(record => record.sessionId === target);
				if (!peer || !activation) return rejected();
				const { id } = await source.client.sendNotification(target, message, {
					signal, expectedActivation: activation, beforeConnect: () => source.current(ctx) && source.local([activation], target).length === 1,
				});
				return text(acceptedPeerMessage(id, source.sessionId, target), { gentleAgents: {
					messageId: id, senderSessionId: source.sessionId, recipientSessionId: target, state: "accepted", message, reason, senderLabel: source.label, recipientLabel: peer.label,
				} });
			} catch (error) {
				if (signal?.aborted) return cancelled();
				if (error instanceof ActiveSessionClientError && error.code === "remote_paused") return text("Peer messages are paused. Do not resend; tell the user.", { error: "paused" });
				return rejected();
			}
		},
	});
}
