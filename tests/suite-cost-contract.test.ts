import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

// odd/tasks/verifier-shared-preparation.md S13 (#3526): full-suite runs are cost-aware in the parent's rules.
// Non-goals: no change to test-first, to focused tests, or to the independent verifier rule.
// Instruction-delivery contract only, not proof of model adherence.
const read = (relative: string): string => readFileSync(join(import.meta.dirname, "..", relative), "utf8");
const tracking = read("assets/orchestrator-tracking.md");
const readme = read("docs/readme-reference.md");
const verification = read("assets/orchestrator-verification.md");
const surfaces = { "assets/orchestrator-tracking.md": tracking, "docs/readme-reference.md": readme };

test("S13.1: the parent records the observed suite duration the first time it runs in a session", () => {
	for (const [path, text] of Object.entries(surfaces)) {
		assert.ok(text.includes("Record the observed suite duration on its first run in a session"), `${path} must record the first-run duration`);
	}
});

test("S13.2: above about 5 minutes, units run only touched packages or files and the full suite runs once at closure or in CI", () => {
	for (const [path, text] of Object.entries(surfaces)) {
		assert.ok(
			text.includes("above about 5 minutes, units run only touched packages or files and the full suite runs once at feature closure, or in CI when CI covers it"),
			`${path} must scope expensive suites`,
		);
	}
	assert.ok(
		verification.includes("catches seams between units. Over the suite-cost threshold it waits for closure or CI."),
		"the seam check must follow the suite-cost threshold",
	);
});

test("S13.3: two broad suites never run at once; a parent background check waits for or replaces the writer's final run", () => {
	for (const [path, text] of Object.entries(surfaces)) {
		assert.ok(
			text.includes("Never run two broad suites at once in one workspace or machine: a parent background check waits for or replaces the writer's final run."),
			`${path} must forbid concurrent broad suites`,
		);
	}
});

test("S13.4: the closing report states the suite cost", () => {
	for (const [path, text] of Object.entries(surfaces)) {
		assert.ok(text.includes("The closing report states suite cost."), `${path} must report the suite cost`);
	}
});

test("S13 non-goals: the closure full suite, test-first, focused checks and the independent verifier rule stay", () => {
	assert.ok(tracking.includes("During iteration, run focused checks for the behavior being changed, then run the applicable full suite at closure."));
	assert.ok(tracking.includes("Test-first is the always-on harness principle"));
	assert.ok(readme.includes("run focused checks while iterating, then the applicable full suite at closure."));
	assert.ok(verification.includes("The independent verifier runs only when the change touches a named Task Size high-risk item"));
	assert.ok(verification.includes("3. **Seam check**: after parallel units finish, one full-suite command run by the parent (the parent spot check) catches seams between units."));
});
