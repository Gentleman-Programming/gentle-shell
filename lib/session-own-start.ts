import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

/**
 * Whether this `session_start` is the session's own start (gentle-shell#2742,
 * section 3). Pi has no new-session flag: "startup" also opens an existing
 * session file, and a reload or resume restarts a session that already began.
 * Before `session_start`, Pi records the model and thinking level of a session
 * without a conversation, a new one included, so an own start holds at most
 * that one pair. A profile record, any other entry, or an earlier pair means
 * the session started before, and its startup state stays unknown.
 */
export function isSessionOwnStart(event: { reason: string }, manager: Pick<ExtensionContext["sessionManager"], "getEntries">): boolean {
	if (event.reason !== "startup" && event.reason !== "new") return false;
	const seen = new Set<string>();
	for (const entry of manager.getEntries()) {
		// Pi can record the CLI session name before emitting session_start.
		if (entry.type === "session_info") continue;
		if ((entry.type !== "model_change" && entry.type !== "thinking_level_change") || seen.has(entry.type)) return false;
		seen.add(entry.type);
	}
	return true;
}
