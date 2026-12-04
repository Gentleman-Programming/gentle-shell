import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	clearReviewConsentPolicy,
	resolveReviewConsentPolicy,
	reviewConsentActionForRisk,
	writeReviewConsentPolicy,
	REVIEW_CONSENT_POLICY_FILE,
	REVIEW_CONSENT_POLICY_SCHEMA,
} from "../lib/review-consent-policy.ts";

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function fixture(t: test.TestContext) {
	const parent = mkdtempSync(join(tmpdir(), "gentle-pi-review-consent-policy-"));
	const root = join(parent, "repo");
	const other = join(parent, "other");
	const configHome = join(parent, "config");
	for (const dir of [root, other, configHome]) mkdirSync(dir);
	for (const dir of [root, other]) {
		git(dir, "init", "-b", "main");
		git(dir, "config", "user.email", "tests@example.com");
		git(dir, "config", "user.name", "Tests");
		writeFileSync(join(dir, "README.md"), "test\n");
		git(dir, "add", "README.md");
		git(dir, "commit", "-m", "initial");
	}
	t.after(() => rmSync(parent, { recursive: true, force: true }));
	return { root, other, options: { gentlePiConfigHome: configHome }, configHome };
}

test("nothing configured: manual, source default, every risk asks", (t) => {
	const { root, options } = fixture(t);
	const resolution = resolveReviewConsentPolicy(root, options);
	assert.deepEqual(resolution, { preset: "manual", levels: { medium: "ask", high: "ask" }, source: "default", malformed: false });
	assert.equal(reviewConsentActionForRisk(resolution, "medium"), "ask");
	assert.equal(reviewConsentActionForRisk(resolution, "high"), "ask");
});

test("presets map risk to action: manual asks, risk-based approves medium only, unattended approves medium and high", (t) => {
	const { root, options } = fixture(t);
	const expected = { manual: ["ask", "ask"], "risk-based": ["approve", "ask"], unattended: ["approve", "approve"] } as const;
	for (const [preset, [medium, high]] of Object.entries(expected)) {
		writeReviewConsentPolicy("global", root, preset as keyof typeof expected, options);
		const resolution = resolveReviewConsentPolicy(root, options);
		assert.equal(resolution.preset, preset);
		assert.equal(resolution.source, "global");
		assert.equal(reviewConsentActionForRisk(resolution, "medium"), medium);
		assert.equal(reviewConsentActionForRisk(resolution, "high"), high);
	}
});

test("unknown, unassessable or missing risk always asks, even under unattended", (t) => {
	const { root, options } = fixture(t);
	writeReviewConsentPolicy("global", root, "unattended", options);
	const resolution = resolveReviewConsentPolicy(root, options);
	for (const risk of [undefined, null, "", "low", "passive", "unknown", "HIGH", 3]) {
		assert.equal(reviewConsentActionForRisk(resolution, risk), "ask", String(risk));
	}
});

test("clone beats global and reports its source; clearing the clone falls back to global", (t) => {
	const { root, options } = fixture(t);
	writeReviewConsentPolicy("global", root, "unattended", options);
	writeReviewConsentPolicy("clone", root, "manual", options);
	assert.deepEqual(
		{ preset: resolveReviewConsentPolicy(root, options).preset, source: resolveReviewConsentPolicy(root, options).source },
		{ preset: "manual", source: "clone" },
	);
	clearReviewConsentPolicy("clone", root, options);
	const back = resolveReviewConsentPolicy(root, options);
	assert.equal(back.preset, "unattended");
	assert.equal(back.source, "global");
});

test("a clone setting never leaks into another repository", (t) => {
	const { root, other, options } = fixture(t);
	writeReviewConsentPolicy("clone", root, "unattended", options);
	assert.equal(resolveReviewConsentPolicy(root, options).preset, "unattended");
	const unrelated = resolveReviewConsentPolicy(other, options);
	assert.equal(unrelated.preset, "manual");
	assert.equal(unrelated.source, "default");
	assert.equal(reviewConsentActionForRisk(unrelated, "high"), "ask");
});

test("a malformed deciding file fails closed to ask and does not fall through to a looser global", (t) => {
	const { root, options, configHome } = fixture(t);
	writeFileSync(join(configHome, REVIEW_CONSENT_POLICY_FILE), `{"schema":"${REVIEW_CONSENT_POLICY_SCHEMA}","preset":"unattended"}\n`);
	writeReviewConsentPolicy("clone", root, "manual", options);
	const common = git(root, "rev-parse", "--path-format=absolute", "--git-common-dir");
	writeFileSync(join(common, "gentle-pi", "review-consent", "policy.json"), "{not json");
	const resolution = resolveReviewConsentPolicy(root, options);
	assert.equal(resolution.source, "clone");
	assert.equal(resolution.malformed, true);
	assert.equal(reviewConsentActionForRisk(resolution, "high"), "ask");
	assert.equal(reviewConsentActionForRisk(resolution, "medium"), "ask");
});

test("strict decode rejects unknown presets, extra keys and wrong schema", (t) => {
	const { root, options, configHome } = fixture(t);
	const path = join(configHome, REVIEW_CONSENT_POLICY_FILE);
	for (const body of [
		{ schema: REVIEW_CONSENT_POLICY_SCHEMA, preset: "yolo" },
		{ schema: REVIEW_CONSENT_POLICY_SCHEMA, preset: "unattended", extra: 1 },
		{ schema: "other/v1", preset: "unattended" },
		{ schema: REVIEW_CONSENT_POLICY_SCHEMA, preset: "custom", levels: { medium: "approve" } },
	]) {
		writeFileSync(path, JSON.stringify(body));
		const resolution = resolveReviewConsentPolicy(root, options);
		assert.equal(resolution.malformed, true, JSON.stringify(body));
		assert.equal(reviewConsentActionForRisk(resolution, "high"), "ask");
	}
});

test("a custom file can decline a level; writes are exact canonical bytes", (t) => {
	const { root, options, configHome } = fixture(t);
	const path = join(configHome, REVIEW_CONSENT_POLICY_FILE);
	writeFileSync(path, JSON.stringify({ schema: REVIEW_CONSENT_POLICY_SCHEMA, preset: "custom", levels: { medium: "decline", high: "ask" } }));
	const resolution = resolveReviewConsentPolicy(root, options);
	assert.equal(reviewConsentActionForRisk(resolution, "medium"), "decline");
	assert.equal(reviewConsentActionForRisk(resolution, "high"), "ask");
	writeReviewConsentPolicy("global", root, "risk-based", options);
	assert.equal(readFileSync(path, "utf8"), `{"schema":"${REVIEW_CONSENT_POLICY_SCHEMA}","preset":"risk-based"}\n`);
});
