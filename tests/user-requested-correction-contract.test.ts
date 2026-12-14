import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

// odd/tasks/verifier-shared-preparation.md S14 (#3400): after the automatic correction cap is exhausted, an explicit
// user request authorizes one more bounded correction for the named finding; no automatic loop.
// Instruction-delivery contract only, not proof of model adherence.
const verification = readFileSync(join(import.meta.dirname, "..", "assets", "orchestrator-verification.md"), "utf8");
const correction = verification.split("\n").find((line) => line.startsWith("5. **One correction**")) ?? "";

test("S14: the automatic cap stays and a user-requested round after it is bounded to the named finding", () => {
	for (const clause of [
		"verify blockers get one correction batch that fixes every reported blocker",
		"A second correction runs automatically only when the recheck shows the same blocker still failing; a new finding never earns one.",
		"Past that cap, each explicit user request allows one more bounded correction of the named finding: keep prior attempts and verdicts, recheck the changed candidate against that finding, stop again if still open; never automatic, never delivery approval, never bypassing verification, guards or native review.",
	]) assert.ok(correction.includes(clause), `the correction item is missing: ${clause}`);
	const partial = correction.indexOf("Blockers still open after that leave the unit `status: partial`");
	const requested = correction.indexOf("Past that cap, each explicit user request");
	assert.ok(partial >= 0 && partial < requested, "the user-requested round comes after the automatic cap's partial stop");
});
