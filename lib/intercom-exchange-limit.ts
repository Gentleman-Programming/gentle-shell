// What stops two agents from answering each other for ever, now that sending asks nothing (S37).
// Each session counts what it received from one sender. A loop needs both ends to keep waking, so it is
// enough that one end stops: past the limit a message wakes nobody, no answer follows, and nothing restarts
// it by itself. Only the person writing here, or a quiet stretch no loop has, starts the count again.

export const PEER_MESSAGE_LIMIT = { messages: 20, quietMs: 30 * 60_000 };

export function createPeerMessageLimit(now: () => number) {
	const senders = new Map<string, { count: number; last: number }>();
	const current = (sender: string) => {
		const at = now();
		for (const [key, entry] of senders) if (at - entry.last >= PEER_MESSAGE_LIMIT.quietMs) senders.delete(key);
		let entry = senders.get(sender);
		if (!entry) senders.set(sender, entry = { count: 0, last: at });
		// A refused try counts as activity too, so a sender that keeps trying never waits the quiet out.
		entry.last = at;
		return entry;
	};
	return {
		/** How many more messages from `sender` this session still takes; asking counts as activity. */
		left: (sender: string): number => PEER_MESSAGE_LIMIT.messages - current(sender).count,
		spend(sender: string): void { current(sender).count += 1; },
		/** The person wrote in this session, or it is another session. */
		reset(): void { senders.clear(); },
	};
}
