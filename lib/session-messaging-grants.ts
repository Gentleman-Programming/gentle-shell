import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { INTERCOM_LARGE_MESSAGES } from "./intercom-bridge.ts";
import { PASSIVE_INTERCOM_MESSAGE_BYTES } from "./passive-intercom-inbox.ts";

export const MESSAGING_REASON_MIN_CHARACTERS = 8;
export const MESSAGING_REASON_MAX_UTF8_BYTES = 512;

const PREVIEW_CONTROL_CHARACTER = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

function escapePreviewText(value: string): string {
	return Array.from(value, (character) => {
		if (!PREVIEW_CONTROL_CHARACTER.test(character)) return character;
		if (character === "\r") return "\\r";
		if (character === "\n") return "\\n";
		if (character === "\t") return "\\t";
		// One \uXXXX per UTF-16 unit, so a supplementary-plane character reads as a valid escape pair.
		return Array.from({ length: character.length }, (_, i) => `\\u${character.charCodeAt(i).toString(16).toUpperCase().padStart(4, "0")}`).join("");
	}).join("");
}

/** A remote consent shows a message whole up to this many UTF-8 bytes, the send route's own bound; past it, this many and says so. */
const REMOTE_PREVIEW_BYTES = 4096;

/** `bytes` as the consent states them: exact, and in KiB from 1 KiB. */
function sizeText(bytes: number): string {
	return bytes < 1024 ? `${bytes} bytes` : `${bytes} bytes (${(bytes / 1024).toFixed(1)} KiB)`;
}

/** D2: how the receiver gets text of `bytes`: inline up to 64 KiB, as a quarantined attachment file above. */
function receivedAs(peer: string, bytes: number): string {
	return bytes > PASSIVE_INTERCOM_MESSAGE_BYTES ? `${peer} receives it as an attachment file, not inline` : `${peer} reads it inline`;
}

/** The leading whole characters of `text` within `maxBytes` UTF-8 bytes. */
function leadingBytes(text: string, maxBytes: number): string {
	let bytes = 0;
	let end = 0;
	for (const character of text) {
		bytes += Buffer.byteLength(character, "utf8");
		if (bytes > maxBytes) break;
		end += character.length;
	}
	return text.slice(0, end);
}

export function normalizeMessagingReason(value: unknown): string {
	if (typeof value !== "string") throw new Error("Cross-orchestrator communication requires a concrete reason of at least 8 trimmed characters and at most 512 UTF-8 bytes.");
	const reason = value.trim();
	if (Array.from(reason).length < MESSAGING_REASON_MIN_CHARACTERS || Buffer.byteLength(value, "utf8") > MESSAGING_REASON_MAX_UTF8_BYTES) {
		throw new Error("Cross-orchestrator communication requires a concrete reason of at least 8 trimmed characters and at most 512 UTF-8 bytes.");
	}
	return reason;
}

/**
 * Supported decision tokens for cross-orchestrator communication consent.
 */
export const MESSAGING_CONSENT_DECISIONS = {
	ALLOW_ONCE: "Allow once",
	ALLOW_SESSION: "Allow for this session",
	DENY: "Deny",
} as const;

export type MessagingConsentDecision =
	(typeof MESSAGING_CONSENT_DECISIONS)[keyof typeof MESSAGING_CONSENT_DECISIONS];

/**
 * Options for requesting human authorization before outbound cross-session communication.
 */
export interface MessagingConsentOptions {
	/** Outbound message payload. */
	message: string;
	/** Concrete caller-supplied reason explaining why this communication is needed. */
	reason: string;
	/** Optional abort signal for request cancellation. */
	signal?: AbortSignal;
	/**
	 * A session on a linked machine: consent covers this message only, and the prompt names the machine, states the size
	 * and how the receiver gets it, and names a local `file` sent after the message with its size and sha256.
	 */
	remote?: { peer: string; label: string; file?: { path: string; bytes: number; sha256: string } };
}

/**
 * Ephemeral in-memory grant manager for cross-orchestrator communication.
 * Permissions are scoped strictly to the live session identity and session manager instance.
 */
export class SessionMessagingGrants {
	private readonly grants = new Map<string, Set<string>>();
	private manager?: ExtensionContext["sessionManager"];
	private sessionId?: string;

	/**
	 * Authorizes an outbound cross-orchestrator message to the given recipient.
	 * Prompts the user interactively when no session-level grant exists, and fails closed otherwise.
	 */
	async authorize(
		ctx: Pick<ExtensionContext, "sessionManager" | "hasUI" | "ui">,
		recipient: string,
		options: MessagingConsentOptions
	): Promise<void> {
		const message = options.message;
		// D1: a message to a linked machine may be up to the intercom's 1 MiB; a local one keeps its 8192 bytes.
		const maxBytes = options.remote ? INTERCOM_LARGE_MESSAGES.maxBytes : 8192;
		if (typeof message !== "string" || Buffer.byteLength(message, "utf8") > maxBytes) throw new Error("Cross-orchestrator message is invalid.");
		const reason = normalizeMessagingReason(options.reason);
		const signal = options.signal;
		if (signal?.aborted) throw new Error("Cross-orchestrator message authorization aborted.");
		const id = ctx.sessionManager.getSessionId();
		if (!id) throw new Error("Cross-orchestrator communication requires an active session identity.");
		if (this.manager !== ctx.sessionManager || this.sessionId !== id) {
			this.grants.clear();
			this.manager = ctx.sessionManager;
			this.sessionId = id;
		}
		if (!ctx.hasUI || typeof ctx.ui?.select !== "function") {
			throw new Error("Cross-orchestrator communication requires interactive human consent before sending.");
		}
		const remote = options.remote;
		if (!remote && this.grants.get(id)?.has(recipient)) return;

		// A remote message leaves this machine, so its consent shows all of it, escaped, up to 4096 bytes; past that the
		// first 4096 and how many there are. It states the size and whether the receiver reads it inline (S5, D2).
		const bytes = Buffer.byteLength(message, "utf8");
		const messageLabel = remote
			? bytes > REMOTE_PREVIEW_BYTES
				? `Message (the first ${REMOTE_PREVIEW_BYTES} of ${bytes} bytes, escaped): ${escapePreviewText(leadingBytes(message, REMOTE_PREVIEW_BYTES))}…`
				: `Message: ${escapePreviewText(message)}`
			: message.length > 200
				? `Message (${message.length} chars, preview): ${escapePreviewText(message.slice(0, 197))}...`
				: `Message: ${escapePreviewText(message)}`;
		const peer = remote && escapePreviewText(remote.peer);
		const file = remote?.file && `\nFile: ${escapePreviewText(remote.file.path)}, ${sizeText(remote.file.bytes)}, sha256 ${remote.file.sha256}; sent after the message, ${receivedAs(peer as string, remote.file.bytes)}.`;
		const lan = remote ? `\nThis message leaves this machine over the LAN to ${peer}.\nSize: ${sizeText(bytes)}; ${receivedAs(peer as string, bytes)}.${file || ""}` : "";
		const title = `Authorize cross-orchestrator message to ${escapePreviewText(remote?.label ?? recipient)}?${lan}\nReason: ${escapePreviewText(reason)}\n${messageLabel}`;

		const selected = await ctx.ui.select(
			title,
			remote
				? [MESSAGING_CONSENT_DECISIONS.ALLOW_ONCE, MESSAGING_CONSENT_DECISIONS.DENY]
				: [
					MESSAGING_CONSENT_DECISIONS.ALLOW_ONCE,
					MESSAGING_CONSENT_DECISIONS.ALLOW_SESSION,
					MESSAGING_CONSENT_DECISIONS.DENY,
				],
			{ signal }
		);

		if (signal?.aborted) throw new Error("Cross-orchestrator message authorization aborted.");
		if (ctx.sessionManager !== this.manager || ctx.sessionManager.getSessionId() !== id) {
			throw new Error("Session identity changed during authorization.");
		}

		if (selected === MESSAGING_CONSENT_DECISIONS.ALLOW_SESSION && !remote) {
			const sessionGrants = this.grants.get(id) ?? new Set<string>();
			sessionGrants.add(recipient);
			this.grants.set(id, sessionGrants);
			return;
		}

		if (selected === MESSAGING_CONSENT_DECISIONS.ALLOW_ONCE) {
			return;
		}

		throw new Error("Cross-orchestrator communication denied by user.");
	}

	/**
	 * Checks whether a live session-level grant exists for the target recipient in the current session.
	 */
	assertCurrent(ctx: Pick<ExtensionContext, "sessionManager">, recipient: string): boolean {
		if (
			ctx.sessionManager !== this.manager ||
			!this.sessionId ||
			ctx.sessionManager.getSessionId() !== this.sessionId
		) {
			return false;
		}
		return this.grants.get(this.sessionId)?.has(recipient) ?? false;
	}
}
