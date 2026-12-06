import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { __testing } from "../extensions/gentle-ai.ts";

// gentle-shell#3631 (odd/tasks/rdd-root-causes.md S6): an automatic verification or continuation that runs after a
// turn must not displace the question the human was about to answer (worked example: alesierraalta/tsp#542). The
// rule is flow-agnostic and lives in the primary-session prompt for every persona and workflow mode.

const MODES = ["organic", "full-delegation"] as const;
const PERSONAS = ["gentleman", "neutral"] as const;
const ACTIVE_TOOLS = ["read", "bash", "edit", "write", "subagent_run"] as const;
const PENDING_DECISION_FIRST = "A pending human decision goes first: an automatic verification, check or continuation waits; ask the question, then re-read the state after the answer.";

let scratch: string;
const previousConfigHome = process.env.GENTLE_PI_CONFIG_HOME;
before(() => {
	scratch = mkdtempSync(join(tmpdir(), "pending-decision-first-"));
	process.env.GENTLE_PI_CONFIG_HOME = join(scratch, "config");
});
after(() => {
	if (previousConfigHome === undefined) delete process.env.GENTLE_PI_CONFIG_HOME;
	else process.env.GENTLE_PI_CONFIG_HOME = previousConfigHome;
	rmSync(scratch, { recursive: true, force: true });
});

test("#3631: every primary-session prompt puts a pending human decision before automatic work", () => {
	for (const mode of MODES) for (const persona of PERSONAS) {
		const prompt = __testing.buildGentlePrompt(persona, join(scratch, "project"), ACTIVE_TOOLS, undefined, undefined, mode);
		assert.ok(prompt.includes(PENDING_DECISION_FIRST), `[${mode}/${persona}] primary prompt is missing the pending-decision-first rule`);
		assert.ok(!/\bTSP\b/i.test(prompt), `[${mode}/${persona}] the rule must stay flow-agnostic`);
	}
});
