import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { __testing } from "../extensions/gentle-ai.ts";

const tracking = readFileSync(new URL("../assets/orchestrator-tracking.md", import.meta.url), "utf8");
const lockedSemver = (JSON.parse(readFileSync(new URL("../contracts/review-provider-contract-mirror/provider-contract.lock.json", import.meta.url), "utf8")) as { contract_semver: string }).contract_semver;

test("pending and failed assessment never manufacture review entry", () => {
	assert.doesNotMatch(tracking, /close the open slice first, assessing and reviewing|treat the commit as due/);
	assert.match(tracking, /only when `reviewDue` is true or the user explicitly asks/);
	assert.match(tracking, /otherwise preserve the pending boundary/);
	assert.match(tracking, /A task boundary neither authorizes review nor advances a reviewed boundary/);
	assert.match(tracking, /report missing assessment proof/);
	assert.match(tracking, /never infer `reviewDue`, construct a preflight transition/);
});

test("delivered contract preserves consent, authority and risk floor", () => {
	const contract = __testing.readMirroredReviewContractFragment();
	assert.ok(contract);
	assert.ok(contract.includes(`mirrored provider bundle ${lockedSemver}`), "the fragment names the locked mirror version");
	assert.match(contract, /only when its `reviewDue` is true.*or the user explicitly asks/);
	assert.doesNotMatch(contract, /## Consent and forecast/, "consent detail loads on demand");
	const packaged = readFileSync(/`([^`]+[\\/]orchestration[\\/]pi\.md)`/.exec(contract)![1]!, "utf8");
	assert.match(packaged, /While review is enabled, never ask whether to review a candidate: call the offered START/);
	assert.match(packaged, /When the user leaves this candidate unreviewed, obey and do not start it/);
	assert.match(packaged, /Destructive or maintenance authorizations \(reset, recover, abandon\) still ask/);
	assert.match(contract, /prompt prose never creates authority or decides delivery/);
	assert.match(tracking, /lower the tier or infer low risk/);
	assert.match(tracking, /When RDD is disabled, do not start or prompt for RDD; ordinary checks remain/);
});
