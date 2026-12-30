const MAX_MESSAGES = 32;
const MAX_MESSAGE_BYTES = 4096;

export type PassiveIntercomAdmission = "admitted" | "inactive" | "invalid-message" | "full";

/** One in-memory inbox for a fresh, owner-supplied activation ID, not a session name. */
export function createPassiveIntercomInbox(activationId: string) {
	let closed = false;
	let pending: string[] = [];

	return {
		// The adapter authenticates and routes first. This is a queue status, never
		// a session reply, and admission has no hooks into the agent or transcript.
		admit(targetActivationId: string, message: unknown): PassiveIntercomAdmission {
			if (closed || targetActivationId !== activationId) return "inactive";
			if (typeof message !== "string" || message.length > MAX_MESSAGE_BYTES
				|| Buffer.byteLength(message, "utf8") > MAX_MESSAGE_BYTES || message.trim() === "") return "invalid-message";
			if (pending.length >= MAX_MESSAGES) return "full";
			pending.push(message);
			return "admitted";
		},
		// Only a receiver-local read path should call this; the delivery path must not.
		drainLocal(): readonly string[] {
			const drained = pending;
			pending = [];
			return drained;
		},
		close(): void {
			closed = true;
			pending = [];
		},
	};
}
