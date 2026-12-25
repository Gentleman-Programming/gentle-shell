import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

// odd/tasks/verifier-shared-preparation.md S14 (#3400): after the automatic corrections stop, an explicit
// user request authorizes one more bounded correction for the named finding; no automatic loop.
// gentle-shell#4049: the automatic corrections stop on lack of progress, not on a round count.
// Instruction-delivery contract only, not proof of model adherence.
const verification = readFileSync(join(import.meta.dirname, "..", "assets", "orchestrator-verification.md"), "utf8");
const correction = verification.split("\n").find((line) => line.startsWith("5. **Correction bounds**")) ?? "";

test("S14: a user-requested round after the automatic stop is bounded to the named finding", () => {
	for (const clause of [
		"After that, each explicit user request allows one more bounded correction of the named finding: keep prior attempts and verdicts, recheck the changed candidate against that finding, stop again if still open; never delivery approval, never bypassing verification, guards or native review.",
	]) assert.ok(correction.includes(clause), `the correction item is missing: ${clause}`);
	const partial = correction.indexOf("leave the unit `status: partial`");
	const requested = correction.indexOf("After that, each explicit user request");
	assert.ok(partial >= 0 && partial < requested, "the user-requested round comes after the automatic partial stop");
});

test("#4049: a fixable blocker in a recheck starts another correction, with no round cap", () => {
	for (const clause of [
		"a blocker is work, not a stop",
		"Repeat unasked, for new or remaining blockers, while a round closes one or tries a new cause.",
		"From round two, ask for every case of that class; fix them with one rule, test each.",
	]) assert.ok(correction.includes(clause), `the correction item is missing: ${clause}`);
	assert.doesNotMatch(verification, /a new finding never earns one|second correction runs automatically only|Past that cap/);
});

test("#4049: no new hypothesis stops the loop and leaves the attempts listed", () => {
	for (const clause of [
		"After three failed fixes for one cause (regressions count), rethink from the root.",
		"Stop only for a genuine human decision, an explicit limit, or the same blocker back with no new hypothesis: leave the unit `status: partial`, logging attempts, next step to resume first and any human decision; independent authorized work continues.",
	]) assert.ok(correction.includes(clause), `the correction item is missing: ${clause}`);
});

test("#4049: advisories and problems the base already has never start a correction", () => {
	assert.ok(correction.includes("Advisories never start a correction; an unrequested base problem not worsened is separate work: record it."));
});
