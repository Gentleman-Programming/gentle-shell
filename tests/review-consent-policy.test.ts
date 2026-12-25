import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { IDENTITY_FILENAME } from "../lib/review-repository.ts";
import {
	clearReviewConsentPolicy,
	resolveReviewConsentPolicy,
	reviewConsentActionForRisk,
	writeReviewConsentPolicy,
	REVIEW_CONSENT_POLICY_FILE,
	REVIEW_CONSENT_POLICY_SCHEMA,
	isTrustedPolicyFileStat,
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
	mkdirSync(join(common, "gentle-pi"), { recursive: true });
	writeFileSync(join(common, "gentle-pi", REVIEW_CONSENT_POLICY_FILE), "{not json");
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

test("an unsafe clone store (symlinked store file or gentle-pi directory) fails closed on the clone instead of falling to a looser global", (t) => {
	for (const kind of ["directory", "file"] as const) {
		const { root, options } = fixture(t);
		writeReviewConsentPolicy("global", root, "unattended", options);
		const common = git(root, "rev-parse", "--path-format=absolute", "--git-common-dir");
		const target = join(root, "elsewhere");
		mkdirSync(target);
		if (kind === "directory") {
			symlinkSync(target, join(common, "gentle-pi"));
		} else {
			mkdirSync(join(common, "gentle-pi"));
			writeFileSync(join(target, "p.json"), `{"schema":"${REVIEW_CONSENT_POLICY_SCHEMA}","preset":"unattended"}`);
			symlinkSync(join(target, "p.json"), join(common, "gentle-pi", REVIEW_CONSENT_POLICY_FILE));
		}
		const resolution = resolveReviewConsentPolicy(root, options);
		assert.equal(resolution.source, "clone", kind);
		assert.equal(resolution.malformed, true, kind);
		assert.equal(reviewConsentActionForRisk(resolution, "high"), "ask", kind);
	}
});

test("a corrupt pinned identity does not blind the clone policy: the Git common directory is enough", (t) => {
	const { root, options } = fixture(t);
	writeReviewConsentPolicy("global", root, "unattended", options);
	writeReviewConsentPolicy("clone", root, "manual", options);
	const common = git(root, "rev-parse", "--path-format=absolute", "--git-common-dir");
	mkdirSync(join(common, "gentle-ai", "reviews"), { recursive: true });
	writeFileSync(join(common, "gentle-ai", "reviews", IDENTITY_FILENAME), "{corrupt");
	const resolution = resolveReviewConsentPolicy(root, options);
	assert.equal(resolution.source, "clone");
	assert.equal(resolution.preset, "manual");
	assert.equal(resolution.malformed, false);
	assert.equal(reviewConsentActionForRisk(resolution, "high"), "ask");
	assert.equal(reviewConsentActionForRisk(resolution, "medium"), "ask");
});

test("a corrupt pinned identity without a clone policy still follows the global policy", (t) => {
	const { root, options } = fixture(t);
	writeReviewConsentPolicy("global", root, "risk-based", options);
	const common = git(root, "rev-parse", "--path-format=absolute", "--git-common-dir");
	mkdirSync(join(common, "gentle-ai", "reviews"), { recursive: true });
	writeFileSync(join(common, "gentle-ai", "reviews", IDENTITY_FILENAME), "{corrupt");
	const resolution = resolveReviewConsentPolicy(root, options);
	assert.equal(resolution.source, "global");
	assert.equal(resolution.preset, "risk-based");
	assert.equal(resolution.malformed, false);
});

test("a shallow clone sets manual over a global unattended from the Git common directory alone", (t) => {
	const { root, options } = fixture(t);
	const shallow = join(root, "..", "shallow");
	git(root, "clone", "--depth", "1", `file://${root}`, shallow);
	writeReviewConsentPolicy("global", shallow, "unattended", options);
	writeReviewConsentPolicy("clone", shallow, "manual", options);
	const resolution = resolveReviewConsentPolicy(shallow, options);
	assert.deepEqual({ preset: resolution.preset, source: resolution.source }, { preset: "manual", source: "clone" });
	assert.equal(resolution.malformed, false);
});

test("the clone store is the distinctive file directly under gentle-pi in the Git common directory", (t) => {
	const { root, options } = fixture(t);
	writeReviewConsentPolicy("clone", root, "manual", options);
	const common = git(root, "rev-parse", "--path-format=absolute", "--git-common-dir");
	assert.equal(existsSync(join(common, "gentle-pi", REVIEW_CONSENT_POLICY_FILE)), true);
	assert.equal(existsSync(join(common, "gentle-pi", "review-consent")), false, "the old nested store directory is not created");
	const resolution = resolveReviewConsentPolicy(root, options);
	assert.deepEqual({ preset: resolution.preset, source: resolution.source }, { preset: "manual", source: "clone" });
	assert.equal(resolution.malformed, false);
});

test("outside any Git repository there is no clone source and the global policy still governs", (t) => {
	const { options } = fixture(t);
	// A real non-repository directory: tmpdir is outside the fixture repositories and has no repository ancestor.
	const outside = mkdtempSync(join(tmpdir(), "gentle-pi-review-consent-outside-"));
	t.after(() => rmSync(outside, { recursive: true, force: true }));
	writeReviewConsentPolicy("global", outside, "unattended", options);
	assert.deepEqual(resolveReviewConsentPolicy(outside, options), {
		preset: "unattended", levels: { medium: "approve", high: "approve" }, source: "global", malformed: false,
	});
});

test("an inherited GIT_DIR fails the clone probe closed to asking instead of falling to global unattended", (t) => {
	const { root, options } = fixture(t);
	writeReviewConsentPolicy("global", root, "unattended", options);
	writeReviewConsentPolicy("clone", root, "manual", options);
	const previous = process.env.GIT_DIR;
	process.env.GIT_DIR = join(root, ".git");
	t.after(() => { if (previous === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = previous; });
	const resolution = resolveReviewConsentPolicy(root, options);
	assert.equal(reviewConsentActionForRisk(resolution, "high"), "ask");
	assert.equal(reviewConsentActionForRisk(resolution, "medium"), "ask");
});

test("a failing probe whose pathname contains 'not a git repository' fails closed instead of falling to global", (t) => {
	const { options } = fixture(t);
	const parent = mkdtempSync(join(tmpdir(), "gentle-pi-review-consent-pathname-"));
	t.after(() => rmSync(parent, { recursive: true, force: true }));
	const clone = join(parent, "not a git repository repo");
	mkdirSync(clone);
	writeFileSync(join(clone, ".git"), "gitdir: /nonexistent/not a git repository/missing\n");
	writeReviewConsentPolicy("global", clone, "unattended", options);
	const resolution = resolveReviewConsentPolicy(clone, options);
	assert.equal(resolution.source, "clone");
	assert.equal(resolution.malformed, true);
	assert.equal(reviewConsentActionForRisk(resolution, "high"), "ask");
	assert.equal(reviewConsentActionForRisk(resolution, "medium"), "ask");
});

test("a symlinked or group/world-writable policy file is never honored", (t) => {
	if (process.platform === "win32") return;
	const { root, options, configHome } = fixture(t);
	const path = join(configHome, REVIEW_CONSENT_POLICY_FILE);
	const body = `{"schema":"${REVIEW_CONSENT_POLICY_SCHEMA}","preset":"unattended"}\n`;
	writeFileSync(path, body);
	chmodSync(path, 0o666);
	assert.equal(resolveReviewConsentPolicy(root, options).malformed, true);
	chmodSync(path, 0o600);
	assert.equal(resolveReviewConsentPolicy(root, options).malformed, false);
	rmSync(path);
	writeFileSync(join(configHome, "real.json"), body, { mode: 0o600 });
	symlinkSync(join(configHome, "real.json"), path);
	const linked = resolveReviewConsentPolicy(root, options);
	assert.equal(linked.malformed, true);
	assert.equal(reviewConsentActionForRisk(linked, "high"), "ask");
});

test("writing the policy never follows a planted temp symlink", (t) => {
	if (process.platform === "win32") return;
	const { root, options, configHome } = fixture(t);
	const victim = join(configHome, "victim.txt");
	writeFileSync(victim, "keep\n");
	writeReviewConsentPolicy("global", root, "manual", options);
	for (const name of readdirSync(configHome).filter((entry) => entry.endsWith(".tmp"))) rmSync(join(configHome, name));
	symlinkSync(victim, join(configHome, `${REVIEW_CONSENT_POLICY_FILE}.${process.pid}.tmp`));
	writeReviewConsentPolicy("global", root, "unattended", options);
	assert.equal(readFileSync(victim, "utf8"), "keep\n");
	assert.equal(resolveReviewConsentPolicy(root, options).preset, "unattended");
});

test("a policy file owned by another account is never trusted, even with a private mode", () => {
	const file = { isFile: () => true, mode: 0o100644 };
	assert.equal(isTrustedPolicyFileStat({ ...file, uid: 1000 }, 1000), true);
	assert.equal(isTrustedPolicyFileStat({ ...file, uid: 1001 }, 1000), false);
	assert.equal(isTrustedPolicyFileStat({ ...file, mode: 0o100664, uid: 1000 }, 1000), false);
	assert.equal(isTrustedPolicyFileStat({ isFile: () => false, mode: 0o100600, uid: 1000 }, 1000), false);
});
