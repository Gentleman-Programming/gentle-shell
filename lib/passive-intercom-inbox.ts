const MAX_MESSAGES = 32;
/** D2: text up to 64 KiB is inline, read in pages when one read cannot hold it; the daemon makes a larger one an attachment. */
export const PASSIVE_INTERCOM_MESSAGE_BYTES = 64 * 1024;
/** S6: half the inbox, so one sender never fills it; another always finds room unless a second one also hits its quota. */
const MAX_MESSAGES_PER_SENDER = 16;

export type PassiveIntercomAdmission = "admitted" | "inactive" | "invalid-message" | "full";

/** One in-memory inbox for a fresh, owner-supplied activation ID, not a session name. */
export function createPassiveIntercomInbox(activationId: string) {
	let closed = false;
	let pending: string[] = [];
	// Beside `pending`, one per message: who sent it, when the caller said.
	let senders: (string | undefined)[] = [];

	return {
		// The adapter authenticates and routes first. This is a queue status, never
		// a session reply, and admission has no hooks into the agent or transcript.
		// A message with a `senderId` counts against that sender's quota; one without, only against the inbox's bound.
		admit(targetActivationId: string, message: unknown, senderId?: string): PassiveIntercomAdmission {
			if (closed || targetActivationId !== activationId) return "inactive";
			if (typeof message !== "string" || message.length > PASSIVE_INTERCOM_MESSAGE_BYTES
				|| Buffer.byteLength(message, "utf8") > PASSIVE_INTERCOM_MESSAGE_BYTES || message.trim() === "") return "invalid-message";
			if (pending.length >= MAX_MESSAGES) return "full";
			if (senderId !== undefined && senders.filter((id) => id === senderId).length >= MAX_MESSAGES_PER_SENDER) return "full";
			pending.push(message);
			senders.push(senderId);
			return "admitted";
		},
		// Only a receiver-local read path should call this; the delivery path must not.
		drainLocal(): readonly string[] {
			const drained = pending;
			pending = [];
			senders = [];
			return drained;
		},
		close(): void {
			closed = true;
			pending = [];
			senders = [];
		},
	};
}
