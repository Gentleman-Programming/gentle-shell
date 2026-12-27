import type { AgentModelConfig } from "./model-routing-authority.ts";
import type { ProfileWorkflow } from "./agent-profiles.ts";

export interface ProfileBaseline {
	revision: string | undefined;
	config: AgentModelConfig;
	workflow: ProfileWorkflow;
}

export interface ProfileDraftValues {
	config: AgentModelConfig;
	orchestratorMode?: ProfileWorkflow["orchestratorMode"];
	controlledEngineering?: boolean;
}

export interface SessionProfileDraft extends ProfileDraftValues {
	baseline: ProfileBaseline;
	/** Set when edited from this session's snapshot copy, with the record's source digest if it has one (#3929). */
	snapshot?: { sourceDigest?: string };
}

// Shared by extension entrypoints and reloads, never part of the session record.
const key = Symbol.for("gentle-pi:session-profile-drafts");
const holder = globalThis as { [key]?: Map<string, Map<string, SessionProfileDraft>> };

export function sessionProfileDrafts(sessionId: string | undefined): Map<string, SessionProfileDraft> {
	if (!sessionId) return new Map();
	const registry = holder[key] ??= new Map();
	let drafts = registry.get(sessionId);
	if (!drafts) registry.set(sessionId, drafts = new Map());
	return drafts;
}

export function clearSessionProfileDrafts(sessionId: string): void {
	holder[key]?.get(sessionId)?.clear();
	holder[key]?.delete(sessionId);
}
