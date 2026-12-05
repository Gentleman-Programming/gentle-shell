import assert from "node:assert/strict";
import test from "node:test";
import { leftBehindProfileNotice } from "../lib/session-profile-new-notice.ts";

// gentle-shell#3720 (follow-up to #3639/#3691): the /new "left behind" notice decision lives in one pure helper.
const live = { origin: "global" as const, name: "live", modelProfiles: {} };
const notice = (uses: string) =>
	`Session profile "team" applied only to the previous session; this new session uses ${uses}. To use "team" here, open /gentle:profiles and choose Use in this session.`;
// The helper swallows resolver errors on purpose, so laziness is checked by counting calls after it returns.
function unusedResolver() {
	let calls = 0;
	return { resolveFollowDefault: () => { calls++; return "live"; }, assertUnused: () => assert.equal(calls, 0, "the follow-mode default is resolved only for a follow session without a startup state") };
}

test("#3720: nothing was left behind, so there is no notice", () => {
	const resolver = unusedResolver();
	assert.equal(leftBehindProfileNotice({ dropped: undefined, startup: live, follow: false, resolveFollowDefault: resolver.resolveFollowDefault }), undefined);
	resolver.assertUnused();
});

test("#3720: a different startup profile is named", () => {
	const resolver = unusedResolver();
	assert.equal(leftBehindProfileNotice({ dropped: "team", startup: live, follow: false, resolveFollowDefault: resolver.resolveFollowDefault }), notice('"live"'));
	resolver.assertUnused();
});

test("#3720: the same startup profile needs no notice", () => {
	const resolver = unusedResolver();
	assert.equal(leftBehindProfileNotice({ dropped: "live", startup: live, follow: false, resolveFollowDefault: resolver.resolveFollowDefault }), undefined);
	resolver.assertUnused();
});

test("#3720: a session that started with no profile says so", () => {
	const resolver = unusedResolver();
	assert.equal(leftBehindProfileNotice({ dropped: "team", startup: "none", follow: false, resolveFollowDefault: resolver.resolveFollowDefault }), notice("no profile"));
	resolver.assertUnused();
});

test("#3720: an unknown startup state outside follow mode names the default", () => {
	const resolver = unusedResolver();
	assert.equal(leftBehindProfileNotice({ dropped: "team", startup: undefined, follow: false, resolveFollowDefault: resolver.resolveFollowDefault }), notice("its default profile"));
	resolver.assertUnused();
});

test("#3720: follow mode compares with the current default", () => {
	assert.equal(leftBehindProfileNotice({ dropped: "team", startup: undefined, follow: true, resolveFollowDefault: () => "live" }), notice('"live"'));
	assert.equal(leftBehindProfileNotice({ dropped: "live", startup: undefined, follow: true, resolveFollowDefault: () => "live" }), undefined);
	assert.equal(leftBehindProfileNotice({ dropped: "team", startup: undefined, follow: true, resolveFollowDefault: () => undefined }), notice("no profile"));
});

test("#3720: a follow-mode default that cannot be read stays unknown", () => {
	assert.equal(leftBehindProfileNotice({ dropped: "team", startup: undefined, follow: true, resolveFollowDefault: () => { throw new Error("unreadable"); } }), notice("its default profile"));
});
