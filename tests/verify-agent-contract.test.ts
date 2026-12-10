import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

// gentle-shell#1731 T11 (S4, S5; L24): in the bench the independent verifier
// re-ran the writer's own tests and happy-path examples and missed defects that
// blind adversarial probes found (an import accepting invalid split groups; a
// budget ignoring refund parts whose own test locked the bug in). The verifier
// now derives its own probes from the spec. These are instruction-delivery
// contracts, not proof of model adherence.

const read = (relative: string): string => readFileSync(join(import.meta.dirname, "..", relative), "utf8");
const verify = read("assets/agents/gentle-ai-verify.md");

function checklistItem(n: number): string {
	const line = verify.split("\n").find((entry) => entry.startsWith(`${n}. **`));
	assert.ok(line, `verify checklist item ${n} is missing`);
	return line;
}

function containsAll(text: string, clauses: readonly string[], label: string): void {
	for (const clause of clauses) assert.ok(text.includes(clause), `${label} is missing: ${clause}`);
}

test("T11.1: verify reuses valid evidence without replacing independent spec-derived probes", () => {
	assert.ok(verify.includes("they are evidence, not a substitute for the independent probes required by the risk tier"));
	containsAll(checklistItem(1), [
		"verbatim request",
		"every in-scope numbered rule or requirement",
		"derive your own probes",
		"positive examples",
		"negative and boundary cases",
		"exact error messages and exit codes",
	], "probe item");
});

test("T11.2: verify checks stored-data and legacy-output invariants against the baseline", () => {
	containsAll(checklistItem(2), [
		"after every rejected or failing command",
		"byte-identical",
		"hash before and after",
		"commands that existed before the change",
		"same output as at the baseline commit",
		"unless the request changes them",
	], "invariant item");
});

test("T11.3: verify probes the cross-feature interactions the request implies", () => {
	containsAll(checklistItem(3), ["cross-feature interactions", "new data", "existing reports, totals, and exports"], "interaction item");
});

test("T11.4: verify runs the typecheck or build and flags scope creep", () => {
	containsAll(checklistItem(4), ["typecheck or build", "when the project has one", "outside the request's scope"], "build and scope item");
});

test("T11.5: verify distinguishes unit exclusions from unmet spec items", () => {
	containsAll(checklistItem(5), [
		"verdict for EVERY spec item",
		"met, unmet, not implemented, or out of scope",
		"assess only its requirements and affected interactions",
		"unrelated future work must not block that unit",
		"the parent resolves every in-scope unmet item before closing, with one correction batch and one recheck limited to the reported blockers",
	], "verdict item");
	assert.ok(verify.includes("verdict per `S#`"), "the feature-document verdict per S# must stay");
});

// Cost-speed P8 C2: the writer adds the probes; the parent owns git and commits them only when a commit is authorized (P16).
test("T11.6: verify leaves its probes as regression tests the writer adds and the parent commits", () => {
	containsAll(checklistItem(6), [
		"regression tests",
		"the project's test suite",
		"the writer, who adds them; the parent commits them only when a commit is authorized, otherwise they stay uncommitted",
		"you never write them",
	], "durable probe item");
});

// T16 replaced "Run every probe only through command forms the parent authorized and only on isolated state the
// parent named": probes now run on the first launch in a fresh scratch copy (verify-first-launch-contract).
test("T11: probes stay inside the authorized commands or the scratch copy, and verify stays read-only", () => {
	containsAll(verify, [
		"execute only exact test, build, lint, or spec example commands explicitly authorized by the parent",
		"only inside your scratch copy or on isolated state the parent named",
		"report that probe as unverified with its exact command instead of running it",
		"Do not edit, write, or fix findings.",
		"Treat every unexpected mutation as a blocker",
		"at most ~2k tokens",
	], "verify agent");
	const tools = verify.split("---")[1] ?? "";
	assert.ok(!/\n {2}- (edit|write)\n/.test(tools), "verify must not gain edit or write tools");
});

test("gentle-shell#3082: verification inputs bind to named commits, not live files", () => {
	containsAll(verify, [
		"Bind verification inputs to the commits the parent named (baseline and candidate), not to live workspace files",
		"report a preparation failure naming the path and both versions",
		"mutable progress bookkeeping (task documents, receipts, trackers) is never source drift",
		"never verify the live copy silently instead",
	], "input identity boundary");
});

test("gentle-shell#3082: a safety-guard denial is reportable evidence in the handoff", () => {
	containsAll(verify, [
		"A safety-guard denial is not an infrastructure failure",
		"rule and blocked path, sanitized of secret contents",
		"mark that probe unverified",
	], "denial evidence handoff");
});

test("S2: browser probes require established output isolation before the first call", () => {
	containsAll(verify, [
		"Before the first Playwright MCP call",
		"local stdio server",
		"PLAYWRIGHT_MCP_OUTPUT_DIR",
		"--output-dir",
		"explicit filenames",
		"remote, unsupported, or unknown",
		"skip the browser probe and report it unverified",
		"including hidden and ignored files",
	], "browser artifact isolation");
});

// Discord report after gentle-shell#2946: the verifier could reach Playwright
// through MCP but had no background job, so it could not keep `pnpm dev`
// running for its probes. It declares the child job tools and may serve its
// scratch copy on loopback only, stopping every job before it returns.
test("verify declares the child job tools and serves only its scratch copy on loopback", () => {
	const frontmatter = verify.split("---")[1] ?? "";
	for (const tool of ["bash_background", "job_stop", "job_list"]) assert.ok(frontmatter.includes(`\n  - ${tool}\n`), `verify must declare ${tool}`);
	assert.ok(!/\n {2}- monitor\n/.test(frontmatter), "monitor stays parent-only");
	containsAll(verify, [
		"start a local dev server or preview as a background job with `bash_background` only from your scratch copy, never from the workspace",
		"Bind it to loopback (`127.0.0.1` or `localhost`) on a free port of its own, never a port another server already holds",
		"check that what answers there is the server you started, and reach it only on loopback",
		"a browser, Playwright, or an MCP tool against that loopback address is allowed",
		"anything external and every install stay forbidden",
		"Stop every job you started with `job_stop` before returning and list each one (job id and command) in your result",
		"When `bash_background` is unavailable, report each probe that needs the server unverified with its exact command",
		"No network, no installs, no writes outside the scratch directory.",
	], "scratch server rule");
});
