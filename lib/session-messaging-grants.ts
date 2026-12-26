import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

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

export function normalizeMessagingReason(value: unknown): string {
	if (typeof value !== "string") throw new Error("Cross-orchestrator communication requires a concrete reason of at least 8 trimmed characters and at most 512 UTF-8 bytes.");
	const reason = value.trim();
	if (Array.from(reason).length < MESSAGING_REASON_MIN_CHARACTERS || Buffer.byteLength(value, "utf8") > MESSAGING_REASON_MAX_UTF8_BYTES) {
		throw new Error("Cross-orchestrator communication requires a concrete reason of at least 8 trimmed characters and at most 512 UTF-8 bytes.");
	}
	return reason;
}

/** The only answers: a message to another machine is never allowed for a whole session. */
const ALLOW_ONCE = "Allow once", DENY = "Deny";

export interface RemoteMessageConsentOptions {
	message: string;
	/** Concrete caller-supplied reason explaining why this communication is needed. */
	reason: string;
	signal?: AbortSignal;
	/** The linked machine and the session on it, as the prompt names them. */
	remote: { peer: string; label: string };
}

/**
 * Asks the user before one message goes to a linked machine that is neither trusted nor on the tailnet; everything else sends
 * without a question. Fails closed without an interactive prompt, on an abort, and when the session changed meanwhile.
 */
export async function authorizeRemoteMessage(ctx: Pick<ExtensionContext, "sessionManager" | "hasUI" | "ui">, options: RemoteMessageConsentOptions): Promise<void> {
	const { message, remote, signal } = options;
	const reason = normalizeMessagingReason(options.reason);
	if (signal?.aborted) throw new Error("Cross-orchestrator message authorization aborted.");
	const manager = ctx.sessionManager, id = manager.getSessionId();
	if (!id) throw new Error("Cross-orchestrator communication requires an active session identity.");
	if (!ctx.hasUI || typeof ctx.ui?.select !== "function") {
		throw new Error("Cross-orchestrator communication requires interactive human consent before sending.");
	}
	// The message leaves this machine, so its consent shows all of it (at most 4096 bytes), escaped.
	const title = `Authorize cross-orchestrator message to ${escapePreviewText(remote.label)}?\nThis message leaves this machine over the LAN to ${escapePreviewText(remote.peer)}.\nReason: ${escapePreviewText(reason)}\nMessage: ${escapePreviewText(message)}`;
	const selected = await ctx.ui.select(title, [ALLOW_ONCE, DENY], { signal });
	if (signal?.aborted) throw new Error("Cross-orchestrator message authorization aborted.");
	if (ctx.sessionManager !== manager || manager.getSessionId() !== id) throw new Error("Session identity changed during authorization.");
	if (selected !== ALLOW_ONCE) throw new Error("Cross-orchestrator communication denied by user.");
}
