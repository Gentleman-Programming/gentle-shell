// When a session counts as busy for the desktop's escalation checks: the
// desktop feed (extensions/gentle-desktop-feed.ts) and the desktop RPC vault
// methods (lib/desktop-rpc-vault.ts) both ask this one predicate, and record
// the answer on an activity timeline (lib/desktop-feed-actions.ts).
import { FINISHED_STATUSES } from "./agents-protocol.ts";
import type { TaskStatus } from "./agents-protocol.ts";

export interface DesktopSessionActivity {
	/** The agent works, as last told by agent_start / agent_settled. */
	working: boolean;
	/** The session's context; `isIdle() === false` counts as working. */
	ctx?: { isIdle?: () => boolean } | undefined;
	/** The session's background jobs, as the jobs owner projects them. */
	jobs?: readonly { status: string }[] | undefined;
	/** The session's subagents, as the agents owner projects them. */
	agents?: readonly { status: string }[] | undefined;
}

/** Busy: the agent works, or a background job or a subagent of this session runs. */
export function desktopSessionBusy(session: DesktopSessionActivity): boolean {
	let working = session.working;
	try { working = working || session.ctx?.isIdle?.() === false; } catch { /* stale context */ }
	return working
		|| (session.jobs ?? []).some((job) => job.status === "running")
		|| (session.agents ?? []).some((agent) => !FINISHED_STATUSES.includes(agent.status as TaskStatus));
}
