import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { filterChildSessionContextFiles, type ContextFileOptions } from "../lib/child-context-files.ts";
import { CHILD_SKILLS_CATALOG_ENV } from "../lib/agents-runner.ts";
import { hidePiSkillCatalog } from "../lib/path-consent-fence.ts";

// gentle-shell#1587: delegated children drop the orchestrator-only gentle-ai
// managed blocks and the engram-protocol memory block from their context files
// and keep everything else. Gentle Agents passes this file to every child with
// --extension because children do not load the gentle-pi package in the
// isolated Gentle Shell home. Outside a child session it is inert.
export function createChildContextExtension(env: NodeJS.ProcessEnv = process.env): (pi: ExtensionAPI) => void {
	return (pi) => {
		pi.on("before_agent_start", (event) => {
			if (env.GENTLE_PI_AGENTS_CHILD !== "1") return undefined;
			// The filtered copies replace contextFiles on the same options object
			// (pi-claude-bridge rebuilds its prompt from it). This never throws,
			// keeps the original files on any error or malformed markers, and is
			// idempotent: already-filtered content has nothing left to remove. The
			// engram-protocol block goes too, because gentle-engram injects its own
			// memory protocol every turn; the file on disk keeps it.
			const options = (event as { systemPromptOptions?: ContextFileOptions | null } | undefined)?.systemPromptOptions;
			filterChildSessionContextFiles(options);
			// Emptying Pi's per-turn skills array in place hides <available_skills>
			// across launch forms, including package skills from --extension that
			// --no-skills alone leaves loaded. The source skills remain for later turns.
			if (env[CHILD_SKILLS_CATALOG_ENV] === "1") hidePiSkillCatalog(event?.systemPromptOptions);
			return undefined;
		});
	};
}

export default function childContextExtension(pi: ExtensionAPI): void {
	createChildContextExtension()(pi);
}
