import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { __testing } from "../extensions/gentle-ai.ts";

// cost-speed-painpoints S15 P5b: each audited contradiction in the lazy orchestrator
// modules is resolved in the direction T12 decided (L36). Every test checks both
// sides: the wrong text is gone, and the rule that wins is still stated where the
// verdict says it lives.
const read = (path: string) => readFileSync(join(import.meta.dirname, "..", path), "utf8");
const tracking = read("assets/orchestrator-tracking.md");
const delegation = read("assets/orchestrator-delegation.md");
const writer = read("assets/orchestrator-writer.md");
const reference = read("assets/orchestrator-delegation-reference.md");
const card = read("assets/orchestrator-full-delegation-card.md");
const worker = read("assets/agents/gentle-ai-worker.md");
const explorer = read("assets/agents/gentle-ai-explore.md");
const prompts = (["gentleman", "neutral"] as const).map((persona) => __testing.buildGentlePrompt(persona));

test("C3: tracking drops the test-first restatement; the always-on rule adds no other cases", () => {
	assert.ok(!tracking.includes("relevant alternate cases"), "tracking still asks for alternate cases");
	assert.ok(!tracking.includes("observe RED before implementation"), "tracking still restates the test-first cycle");
	for (const prompt of prompts) {
		assert.ok(prompt.includes("add one test proving its previous behavior still holds; add no other cases."), "the always-on test-first rule is missing");
		assert.ok(!prompt.includes("relevant alternate cases"));
	}
	assert.ok(
		tracking.includes("forward this policy, the applicable exact runner and commands (when available), and any exception rationale on every implementation delegation"),
		"tracking must keep forwarding the policy to writers",
	);
	assert.ok(tracking.includes("record observed evidence or the reason for fallback in the feature document"), "tracking must keep recording the evidence");
});

test("C5: tracking drops what restated the injected review contract and keeps the commit-boundary rules", () => {
	for (const stale of [
		"Medium: defer to the PR slice",
		'`gentle_review` `{"operation":"start"}`',
		"start native review",
		"review at slice close",
		"deferred to slice",
		"native review runs only on grant",
	]) {
		assert.ok(!tracking.includes(stale), `tracking still restates the injected review contract: ${stale}`);
	}
	assert.ok(tracking.includes("When RDD is enabled, the injected Gentle AI contract governs native review; due reviews run unasked. This module adds only assessment and commit boundaries."), "tracking must defer the review to the injected contract and say a due review runs unasked");
	// Provider-owned boundary rules; tracking carries the slice assessment policy.
	for (const rule of [
		"A not-due `passive` commit needs no review and the boundary advances; `under_budget` stays pending in the slice and never triggers review by itself.",
		"Before a high-risk unit, assess any pending `under_budget` slice.",
		"If assessment fails or is unavailable, report missing assessment proof; never infer `reviewDue`, construct a preflight transition, lower the tier or infer low risk.",
	]) {
		assert.ok(tracking.includes(rule), `tracking lost a commit-boundary rule: ${rule}`);
	}
	assert.ok(tracking.includes('After each work-unit commit, assess it with `gentle_review` `{"operation":"assess"}` and `{"baseRef":"<last reviewed boundary>","committedOnly":true}`'));
	assert.match(tracking, /assess `escalate` field \(`orchestrator-verification\.md`\); never lower one/);
	assert.ok(tracking.includes("When RDD is disabled, do not start or prompt for RDD; ordinary checks remain."));
	// The rule that a high-risk unit is reviewed alone lives in always-on step 6.
	for (const prompt of prompts) {
		assert.ok(prompt.includes("a unit whose Risk line names a high-risk item gets its own commit so native review can take it alone"));
	}
});

test("X2: the dead Delivery strategy pointer section is gone; push and merge stay the user's decisions", () => {
	assert.ok(!tracking.includes("## Delivery strategy"), "the dead section is still there");
	assert.ok(!tracking.includes("under Checks and candidate consent above"));
	assert.ok(tracking.includes("Delivery follows work units."), "the delivery paragraph itself must stay");
	for (const prompt of prompts) {
		assert.ok(prompt.includes("push, pull request creation, and merge remain the user's decisions"));
	}
});

// Step 3 as the harness renders it from the mirrored provider routing, so the
// no-restatement check follows the canonical wording instead of a stale copy.
const STEP_3 = "3. **Resolve uncertainty.** ";
function renderedStepThree(prompt: string): string {
	const line = prompt.split("\n").find((candidate) => candidate.startsWith(STEP_3));
	assert.ok(line, "the rendered prompt must carry ODD step 3");
	return line.slice(STEP_3.length);
}

test("Duplicates: tracking keeps no restatement of step 3 or of the Phase reporting line", () => {
	const stepThree = renderedStepThree(prompts[0]);
	for (const prompt of prompts) assert.equal(renderedStepThree(prompt), stepThree, "every persona renders the same step 3");
	assert.ok(stepThree.includes("Recommend optional research only for a named uncertainty"), "step 3 must still own the research recommendation");
	// Every clause of the rendered step 3, so a reworded step can never be restated in tracking unnoticed.
	const stepThreeClauses = stepThree.split(/[.;,] /).map((clause) => clause.trim()).filter((clause) => clause.length >= 20);
	assert.ok(stepThreeClauses.length >= 5, "step 3 must split into its clauses");
	for (const restated of [
		...stepThreeClauses,
		"Use at most one scoped independent read-only assumption challenge",
		"inferred automatically from the primary session's tool activity",
		"never per tool call, per thought, or on a fixed cadence",
	]) {
		assert.ok(!tracking.includes(restated), `tracking still restates an always-on rule: ${restated}`);
	}
	for (const prompt of prompts) {
		assert.ok(prompt.includes("call it from the primary session only when its ODD phase actually changes, never per tool call or on a fixed cadence"));
	}
	// The rules step 3 does not carry stay in tracking.
	for (const kept of [
		"no fixed questionnaire or mandatory rounds",
		"workers return gaps to the parent",
		"prefer primary sources",
		"Forward these research instructions to an existing fresh general exploration/research worker",
		"The step 3 assumption challenge is independent and allowed even in a small security-critical change",
		"do not start a debate loop",
		"Deterministic failures need fixes, not model debate",
		"never duplicate or bypass it with this challenge",
		"Call `gentle_odd_phase` with `clear` only to leave the current phase before its turn ends.",
	]) {
		assert.ok(tracking.includes(kept), `tracking lost a rule step 3 or Phase reporting does not carry: ${kept}`);
	}
});

test("C4: web and MCP routing follows declared tools and keeps writes, test runs, state changes and remote commands away from the explorer", () => {
	for (const text of [delegation, card]) {
		assert.ok(!text.includes("shell, HTTP or MCP work"), "the card still forbids HTTP or MCP work to the explorer");
		assert.ok(!text.includes("never give a read-only explorer shell work"), "the card still forbids the shell the explorer declares");
		assert.ok(text.includes("never give a read-only explorer work that writes, mutates state, runs tests or builds, or needs its shell to reach remote systems (`gh` included)"), "the read-only restriction must stay");
		assert.ok(text.includes("Check the agent's declared `tools` in `subagent_list_agents` before launching"));
	}
	assert.match(explorer, /^ {2}- web_search$/m, "the explorer declares web tools");
	assert.match(explorer, /^ {2}- bash$/m, "the explorer declares a shell");
	assert.doesNotMatch(explorer, /^ {2}- (?:edit|write)$/m, "the explorer declares no write tool");
});

test("C11: the writer card omits `mode` like every other launch rule", () => {
	assert.ok(!writer.includes('mode: "background"'), "the writer card still passes an explicit background mode");
	const parallel = writer.split("\n").find((line) => line.startsWith("- **Parallelism**")) ?? "";
	assert.ok(parallel.includes("launch every independent unit in the same turn via `subagent_run` without `mode`"));
	assert.ok(delegation.includes("omit `mode`"));
	assert.ok(reference.includes("so omit `mode` for ordinary delegation"));
});

test("C14: the reference points at the worker's Known environmental failures definition without restating it", () => {
	assert.ok(!reference.includes("exact pre-existing base failures reported as evidence, never blockers"), "the reference restates the definition");
	assert.ok(reference.includes("`## Known environmental failures`: `gentle-ai-worker`'s Verification contract."));
	assert.ok(worker.includes("this is the canonical definition; other assets reference it, they do not restate it"));
	assert.ok(worker.includes("Any OTHER required command that fails -- one not named under that heading -- still forces `status: partial`."));
});

test("X4: the reference names only agents and options that exist, and no delegate-by-default rule", () => {
	for (const ghost of ["`scout`", "scout maps", "`context-builder`", "`oracle`", "`planner`", "`researcher`", "`delegate`", "outputMode", "file-only", "## Pi Delegation Bindings"]) {
		assert.ok(!reference.includes(ghost), `the reference still names something that does not exist: ${ghost}`);
	}
	assert.ok(!reference.includes("Prefer delegation when fresh context improves correctness"), "the reference contradicts the inline default");
	assert.ok(reference.includes("Route generic exploration first to the installed package-owned `gentle-ai-explore`"));
	assert.ok(reference.includes("do not pass the `model` parameter by default"));
	for (const prompt of prompts) assert.ok(prompt.includes("when in doubt, work inline"));
	assert.ok(delegation.includes("Parallel writers only with disjoint Allowed edit surfaces (runtime-enforced) or isolated worktrees."));
});

test("X4: the README reference and the gentle-ai skill name the explorer that exists, not `scout` or `context-builder`", () => {
	const readme = read("docs/readme-reference.md");
	const skill = read("skills/gentle-ai/SKILL.md");
	for (const text of [readme, skill]) {
		assert.doesNotMatch(text, /scout|context-builder/, "a text still names an agent that does not exist");
		assert.ok(text.includes("gentle-ai-explore"));
	}
	assert.ok(readme.includes("Launch the package-owned `gentle-ai-explore`"));
	assert.ok(readme.includes("`gentle-ai-explore` saves parent context by compressing broad exploration."));
	assert.ok(skill.includes("clarify → gentle-ai-explore when the evidence budget is exceeded → inline"));
});

test("X5: the large task pattern label matches its inline diagram", () => {
	const lines = reference.split("\n");
	const label = lines.findIndex((line) => line.startsWith("Large task pattern"));
	assert.ok(label !== -1);
	assert.equal(lines[label], "Large task pattern (no Writer rule reason; with one, one bounded worker per unit writes instead):");
	assert.ok(lines[label + 3]?.includes("parent edits inline following the logbook"), "the diagram must stay the inline one");
});

// harness-continuity S8 (T8b): the runtime infers the phase label from tool activity, so the model call
// is an optional refinement, never a per-phase obligation; the `clear` rule stays.
test("S8: tracking makes `gentle_odd_phase` an optional refinement, never required per phase", () => {
	const start = tracking.indexOf("#### Signaling the ODD phase to the Gentle prompt");
	assert.ok(start >= 0, "tracking keeps the phase-signaling section");
	const section = tracking.slice(start, tracking.indexOf("\n\n", tracking.indexOf("\n\n", start) + 2));
	assert.ok(section.includes("`gentle_odd_phase` is an optional refinement, never required per phase"), "the phase call must be optional");
	assert.ok(section.includes("Call `gentle_odd_phase` with `clear` only to leave the current phase before its turn ends."));
});
