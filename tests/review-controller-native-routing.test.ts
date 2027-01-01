import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os, { tmpdir } from "node:os";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join, resolve, sep } from "node:path";
import test, { after, before } from "node:test";
import { setWindowsAclAuthorityForTesting } from "../lib/review-candidate-view-owner.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { __testing, createGentleAiExtension, PendingReviewConsentRegistry } from "../extensions/gentle-ai.ts";
import { CandidateViewError, CandidateViewRegistry } from "../lib/review-candidate-view.ts";
import { NATIVE_REVIEW_ERROR_CODE, NativeReviewCliError, NativeReviewConsentRequiredError, NativeReviewIntegrationError, type NativeReviewCli } from "../lib/native-review-cli.ts";
import { decodeReviewLastEventClosureV1, decodeReviewConsentV3, decodeReviewStatusV3, type ReviewCollectInputV3, type ReviewStatusV3 } from "../lib/review-integration-v2.ts";
import { statusV9 } from "./support/status-v9.ts";

// Coordination tests use fixture authority; real Windows ACL coverage lives
// in review-candidate-view.test.ts, in a separate test process.
let fixtureAclChecks = 0;
before(() => {
	if (process.platform === "win32") {
		setWindowsAclAuthorityForTesting(() => { fixtureAclChecks++; });
	}
});
after(() => setWindowsAclAuthorityForTesting());

const SHA = `sha256:${"a".repeat(64)}`;
const TREE = "b".repeat(40);

function collectInput(lineageId: string): ReviewCollectInputV3 {
	const arguments_ = [
		{ name: "lineage", value: lineageId, token: `--lineage=${lineageId}` },
		{ name: "expected-revision", value: SHA, token: `--expected-revision=${SHA}` },
		{ name: "target", value: SHA, token: `--target=${SHA}` },
		{ name: "repository-context", value: `rctx1_${"c".repeat(64)}`, token: `--repository-context=rctx1_${"c".repeat(64)}` },
		{ name: "lens", value: "review-risk", token: "--lens=review-risk" },
		{ name: "order", value: "0", token: "--order=0" },
		{ name: "subject-hash", value: SHA, token: `--subject-hash=${SHA}` },
	];
	return {
		name: "reviewer_result",
		schema: "https://gentle-ai.dev/schema/review/reviewer/v1",
		captureOperation: "review.capture-result",
		arguments: arguments_,
		artifactSubject: {
			schema: "gentle-ai.review-artifact-subject/v2",
			subjectHash: SHA,
			lineageId,
			authorityRevision: SHA,
			targetIdentity: SHA,
			baseTree: TREE,
			candidateTree: TREE,
			changedPathManifestSha256: SHA,
			lens: "review-risk",
			selectedOrder: 0,
		},
		submission: {
			operationToken: "capture-result",
			argumentTokens: [...arguments_.map((argument) => argument.token!), "--input={{value}}"],
			values: [{ slot: "reviewer_result", domain: "artifact_path_or_stdin", substitutionLocation: 7 }],
		},
	};
}

function status(
	lineageId: string,
	inputs: readonly ReviewCollectInputV3[] = [collectInput(lineageId)],
	authorityState = "reviewing",
): ReviewStatusV3 {
	return {
		contract: "gentle-ai.review-integration/v2",
		applicability: "current_target",
		authority: { version: "compact-v2", lineageId, state: authorityState, generation: 1, revision: SHA },
		receipt: { status: "expected_missing" },
		action: "stop",
		replayability: "not_replayable",
		targetIdentity: SHA,
		projection: {
			schema: "gentle-ai.review-candidate-projection/v1",
			kind: "current-changes",
			projection: "workspace",
			baseTree: TREE,
			initialReviewTree: TREE,
			currentCandidateTree: TREE,
			pathsDigest: SHA,
			paths: ["app.ts"],
			intendedUntracked: [],
			intendedUntrackedProof: SHA,
			initialSnapshotIdentity: SHA,
			currentSnapshotIdentity: SHA,
		},
		repair: { schema: "gentle-ai.review-authority-repair-assessment/v1", status: "unsupported", counts: { lineages: 0, compactLineages: 0, legacyLineages: 0, events: 0, bytes: 0, eligibleCandidates: 0, unsupportedLineages: 0, conflicts: 0 }, supportedOperations: ["review/complete-fix", "review/validate-fix"], authorizationSchema: "gentle-ai.review-repair-authorization/v1" },
		candidates: [],
		nextTransition: { kind: "collect", reasonCode: "capture_required", collect: { inputs } },
		raw: { schema: "gentle-ai.review-integration.status/v5" },
	} as unknown as ReviewStatusV3;
}

function approvedAcknowledgementStatus(lineageId: string, cwd = process.cwd()): ReviewStatusV3 {
	const arguments_ = [{ name: "cwd", value: cwd, token: `--cwd=${cwd}` }, { name: "lineage", value: lineageId, token: `--lineage=${lineageId}` }, { name: "target", value: SHA, token: `--target=${SHA}` }, { name: "expected-revision", value: SHA, token: `--expected-revision=${SHA}` }, { name: "token", value: "provider-issued-once", token: "--token=provider-issued-once" }];
	const approved = status(lineageId, [], "approved");
	approved.nextTransition = { kind: "execute", reasonCode: "approved_acknowledgement_required", execute: { operation: "review.acknowledge-approved", command: "gentle-ai review acknowledge-approved --provider-vector", arguments: arguments_, preconditions: [{ name: "state", value: "approved", token: "--state=approved" }], binding: { lineageId, targetIdentity: SHA, revision: SHA } } };
	return approved;
}

function burnedAcknowledgementStatus(lineageId: string): ReviewStatusV3 {
	const burned = status(lineageId, [], "approved");
	burned.nextTransition = { kind: "stop", reasonCode: "approved_acknowledged" };
	return burned;
}

// gentle-pi#627: gentle-ai reports a stale managed-asset set as a typed stop
// carrying the exact `gentle-ai sync` invocation that resolves it.
function managedAssetsOutdatedStatus(lineageId: string): ReviewStatusV3 {
	const stopped = status(lineageId, [], "approved");
	stopped.nextTransition = { kind: "stop", reasonCode: "managed_assets_outdated", continuation: { operation: "sync", command: "gentle-ai sync --agent claude-code", agent: "claude-code", staleAssets: ["orchestration/claude-code.md"] } };
	return stopped;
}

test("STATUS renders the managed_assets_outdated continuation command as the actionable next step", async () => {
	const lineageId = "managed-assets-outdated";
	const native = { targetStatus: async () => managedAssetsOutdatedStatus(lineageId) } as unknown as NativeReviewCli;
	const blocked = await __testing.executeReviewControllerOperation({ operation: "status", lineageId }, process.cwd(), native);
	assert.equal(blocked.status, "blocked");
	assert.equal(blocked.hint, "run gentle-ai sync --agent claude-code");

	// an unknown stop reason code keeps rendering as a plain blocked result
	const otherStopNative = { targetStatus: async () => burnedAcknowledgementStatus(lineageId) } as unknown as NativeReviewCli;
	const plainBlocked = await __testing.executeReviewControllerOperation({ operation: "status", lineageId }, process.cwd(), otherStopNative);
	assert.equal(plainBlocked.status, "blocked");
	assert.equal(plainBlocked.hint, undefined);

	// an older gentle-ai may report this same stop with no continuation; the
	// renderer degrades to a plain blocked result instead of losing the status
	const noContinuation = status(lineageId, [], "approved");
	noContinuation.nextTransition = { kind: "stop", reasonCode: "managed_assets_outdated" };
	const noContinuationNative = { targetStatus: async () => noContinuation } as unknown as NativeReviewCli;
	const degraded = await __testing.executeReviewControllerOperation({ operation: "status", lineageId }, process.cwd(), noContinuationNative);
	assert.equal(degraded.status, "blocked");
	assert.equal(degraded.hint, undefined);
});

test("caller-relative STATUS approved guidance preserves selected root against a different session", async () => {
	const lineageId = "caller-relative-status";
	const root = realpathSync(process.cwd());
	const offered = approvedAcknowledgementStatus(lineageId, root);
	offered.raw = { ...offered.raw, next_transition: { kind: "execute", execute: { operation: "review.acknowledge-approved" } } };
	const native = { targetStatus: async () => offered } as unknown as NativeReviewCli;
	const result = await __testing.executeReviewControllerOperation({ operation: "status", lineageId, workspaceRoot: root }, dirname(root), native);
	assert.equal(result.next_action, `gentle_review {"operation":"acknowledge-approved","lineageId":"${lineageId}","workspaceRoot":${JSON.stringify(root)}}`);
	assert.equal((result.blocker as Record<string, unknown>).category, "continuation");
});

test("caller-relative approved closure guidance preserves selected root and canonical omission", async () => {
	const lineageId = "caller-relative-closure";
	const root = realpathSync(process.cwd());
	const { submission: _submission, artifactSubject: _artifactSubject, ...base } = collectInput(lineageId);
	const input = { ...base, name: "provider_refuter", schema: "https://gentle-ai.dev/schema/review/refuter/v1", captureOperation: "review.capture-refuter", arguments: [
		{ name: "lineage", value: lineageId, token: `--lineage=${lineageId}` },
		{ name: "target", value: SHA, token: `--target=${SHA}` },
		{ name: "agent", value: "pi", token: "--agent=pi" },
		{ name: "execute", value: "true", token: "--execute=true" },
	] } as unknown as ReviewCollectInputV3;
	const transition = approvedAcknowledgementStatus(lineageId, root).nextTransition;
	assert.equal(transition?.kind, "execute");
	if (transition?.kind !== "execute") throw new Error("expected acknowledgement transition");
	const acknowledgement = transition.execute;
	const native = {
		targetStatus: async () => ({ ...status(lineageId), nextTransition: { kind: "collect", reasonCode: "provider_role_required", collect: { inputs: [input] } } }),
		captureProviderRole: async () => ({ schema: "gentle-ai.review-last-event-closure/v1", operation: "review.capture-refuter", lineageId, state: "approved", storeRevision: SHA, acknowledgement }),
	} as unknown as NativeReviewCli;
	const result = await __testing.executeReviewCaptureOperation({ lineageId, workspaceRoot: root, collectBinding: JSON.stringify(input) }, dirname(root), native);
	assert.equal(result.next_action, `gentle_review {"operation":"acknowledge-approved","lineageId":"${lineageId}","workspaceRoot":${JSON.stringify(root)}}`);
	const canonical = await __testing.executeReviewCaptureOperation({ lineageId, collectBinding: JSON.stringify(input) }, root, native);
	assert.equal(canonical.next_action, `gentle_review {"operation":"acknowledge-approved","lineageId":"${lineageId}"}`);
	assert.deepEqual((result.closure as Record<string, unknown>).acknowledgement, (canonical.closure as Record<string, unknown>).acknowledgement);
	// This root-only registry double models a remembered lineage without a
	// frozen projection, and enforces the same root identity at admission.
	const boundViews = {
		resolveWorkspaceRoot: (requestedLineage: string) => {
			assert.equal(requestedLineage, lineageId);
			return root;
		},
		assertWorkspaceRoot: (requestedLineage: string, requestedRoot: string) => {
			assert.equal(requestedLineage, lineageId);
			assert.equal(realpathSync(requestedRoot), root);
		},
		hasProjection: () => false,
	} as unknown as CandidateViewRegistry;
	const bound = await __testing.executeReviewCaptureOperation({ lineageId, collectBinding: JSON.stringify(input) }, dirname(root), native, undefined, boundViews);
	assert.equal(bound.next_action, canonical.next_action);
});

test("caller-relative grouped capture closure preserves selected workspace root", async (t) => {
	t.after(() => __testing.setReviewHostRelayGroupRunnersForTesting());
	const lineageId = "caller-relative-grouped";
	const root = realpathSync(process.cwd());
	const inputs = (["review-risk", "review-resilience", "review-readability", "review-reliability"] as const).map((lens, order) => {
		const input = collectInput(lineageId);
		input.arguments = input.arguments.map((argument) => {
			const value = argument.name === "lens" ? lens : argument.name === "order" ? String(order) : argument.name === "subject-hash" ? `sha256:${String(order).repeat(64)}` : argument.value;
			return { ...argument, value, token: `--${argument.name}=${value}` };
		});
		input.submission!.argumentTokens = [...input.arguments.map((argument) => argument.token!), "--input={{value}}"];
		input.arguments = [...input.arguments, { name: "agent", value: "pi", token: "--agent=pi" }, { name: "materialize", value: "true", token: "--materialize=true" }];
		input.artifactSubject = { ...input.artifactSubject!, lens, selectedOrder: order, subjectHash: `sha256:${String(order).repeat(64)}` };
		return input;
	});
	const transition = approvedAcknowledgementStatus(lineageId, root).nextTransition;
	if (transition?.kind !== "execute") throw new Error("expected acknowledgement transition");
	const acknowledgement = transition.execute;
	const native = { targetStatus: async (request: { cwd: string }) => {
		assert.equal(request.cwd, root);
		return { ...status(lineageId, inputs), repositoryContext: { capability: "review.opaque_repository_context", handle: `rctx1_${"c".repeat(64)}`, revision: SHA, targetIdentity: SHA } };
	} } as unknown as NativeReviewCli;
	const wireAcknowledgement = { ...acknowledgement, binding: { lineage_id: lineageId, revision: SHA, target_identity: SHA } };
	const wireClosure = { schema: "gentle-ai.review-last-event-closure/v1", operation: "review/capture-result", lineage_id: lineageId, state: "approved", store_revision: SHA, action: "approved by reviewers", acknowledgement: wireAcknowledgement };
	const decodedClosure = decodeReviewLastEventClosureV1(wireClosure);
	assert.equal(decodedClosure.lineageId, lineageId);
	assert.deepEqual(decodedClosure.acknowledgement?.raw, wireAcknowledgement);
	let submissions = 0;
	__testing.setReviewHostRelayGroupRunnersForTesting(async (requests) => requests.map((request) => ({ request, promptByteLength: 64, resultByteLength: 32 })), async () => {
		submissions += 1;
		return { promptByteLength: 64, resultByteLength: 32, submission: JSON.stringify(wireClosure) };
	});
	const result = await __testing.executeReviewCaptureGroupOperation({ lineageId, workspaceRoot: root, collectBindings: inputs.map((input) => JSON.stringify(input)), reviewerRunAcknowledged: true }, dirname(root), native);
	assert.equal(submissions, 1, JSON.stringify(result));
	assert.equal(result.outcome, "native-last-event-closure", JSON.stringify(result));
	assert.equal(result.next_action, `gentle_review {"operation":"acknowledge-approved","lineageId":"${lineageId}","workspaceRoot":${JSON.stringify(root)}}`);
});

// Issue #1371: approved status mappings and closure envelopes provide additive next_action
test("STATUS on approved target renders additive next_action naming exact gentle_review acknowledge-approved invocation", async () => {
	const lineageId = "status-approved-ack";
	const native = { targetStatus: async () => approvedAcknowledgementStatus(lineageId) } as unknown as NativeReviewCli;
	const result = await __testing.executeReviewControllerOperation({ operation: "status", lineageId }, process.cwd(), native);
	assert.equal(result.status, "blocked");
	assert.equal(result.next_action, `gentle_review {"operation":"acknowledge-approved","lineageId":"${lineageId}"}`);
});

test("STATUS on approved target preserves workspaceRoot in next_action when distinct from process cwd", async (t) => {
	const lineageId = "status-approved-ack-worktree";
	const worktreeRoot = repository(t);
	const native = { targetStatus: async () => approvedAcknowledgementStatus(lineageId, worktreeRoot) } as unknown as NativeReviewCli;
	const result = await __testing.executeReviewControllerOperation({ operation: "status", lineageId, workspaceRoot: worktreeRoot }, worktreeRoot, native);
	assert.equal(result.status, "blocked");
	assert.equal(result.next_action, `gentle_review {"operation":"acknowledge-approved","lineageId":"${lineageId}","workspaceRoot":${JSON.stringify(worktreeRoot)}}`);
});

test("invalid acknowledgement input returns self-healing next_action for canonical lineage and fallback slug otherwise", async (t) => {
	const lineageId = "canonical-lineage-ack";
	const native = { targetStatus: async () => approvedAcknowledgementStatus(lineageId) } as unknown as NativeReviewCli;

	// 1. Controller-only input with canonical lineage (no workspaceRoot)
	const rejectedWithInput = await __testing.executeReviewControllerOperation(
		{ operation: "acknowledge-approved", lineageId, input: "{}" },
		process.cwd(),
		native,
	);
	assert.equal(rejectedWithInput.outcome, "native-approved-acknowledgement-input-invalid");
	assert.equal(rejectedWithInput.reason, "controller-only-input");
	assert.equal(rejectedWithInput.field, "input");
	assert.equal(rejectedWithInput.next_action, `gentle_review {"operation":"acknowledge-approved","lineageId":"${lineageId}"}`);

	// 2. Controller-only input with canonical lineage and distinct workspaceRoot
	const worktreeRoot = repository(t);
	const rejectedWithWorktree = await __testing.executeReviewControllerOperation(
		{ operation: "acknowledge-approved", lineageId, input: "{}", workspaceRoot: worktreeRoot },
		process.cwd(),
		native,
	);
	assert.equal(rejectedWithWorktree.outcome, "native-approved-acknowledgement-input-invalid");
	assert.equal(
		rejectedWithWorktree.next_action,
		`gentle_review {"operation":"acknowledge-approved","lineageId":"${lineageId}","workspaceRoot":${JSON.stringify(worktreeRoot)}}`,
	);

	// 3. Non-canonical / invalid lineage returns fallback slug
	const rejectedNonCanonical = await __testing.executeReviewControllerOperation(
		{ operation: "acknowledge-approved", lineageId: "invalid lineage with newline\n", input: "{}" },
		process.cwd(),
		native,
	);
	assert.equal(rejectedNonCanonical.outcome, "native-approved-acknowledgement-input-invalid");
	assert.equal(rejectedNonCanonical.reason, "controller-only-input");
	assert.equal(rejectedNonCanonical.next_action, "resubmit-the-exact-lineage-without-controller-only-input");
});

test("public acknowledgement relays one current provider vector and never replays after authority burn", async () => {
	const lineageId = "acknowledge-approved";
	const requests: Array<Record<string, unknown>> = [];
	const acknowledgementRequests: Array<{ argumentTokens: readonly string[]; cwd: string }> = [];
	const native = {
		targetStatus: async (request: Record<string, unknown>) => {
			requests.push(request);
			return requests.length === 1
				? approvedAcknowledgementStatus(lineageId)
				: burnedAcknowledgementStatus(lineageId);
		},
		acknowledgeApproved: async (request: { argumentTokens: readonly string[]; cwd: string }) => {
			acknowledgementRequests.push(request);
		},
	} as unknown as NativeReviewCli;

	const rejected = await __testing.executeReviewControllerOperation({ operation: "acknowledge-approved", lineageId, input: "{}" }, process.cwd(), native);
	assert.deepEqual({ outcome: rejected.outcome, calls: requests.length }, { outcome: "native-approved-acknowledgement-input-invalid", calls: 0 });
	const completed = await __testing.executeReviewControllerOperation({ operation: "acknowledge-approved", lineageId }, process.cwd(), native);
	assert.deepEqual(completed, { operation: "acknowledge-approved", status: "closed", outcome: "native-approved-acknowledgement-completed", lineage_id: lineageId, target_identity: SHA, authority: "burned", delivery: "ordinary-repository-policy", mutation_performed: true, mutation_outcome: "committed" });
	assert.deepEqual(requests, [{ cwd: process.cwd(), lineageId }]);
	assert.deepEqual(acknowledgementRequests, [{ cwd: process.cwd(), argumentTokens: [`--cwd=${process.cwd()}`, `--lineage=${lineageId}`, `--target=${SHA}`, `--expected-revision=${SHA}`, "--token=provider-issued-once"], binding: { lineageId, targetIdentity: SHA, revision: SHA } }]);

	const later = await __testing.executeReviewControllerOperation({ operation: "acknowledge-approved", lineageId }, process.cwd(), native);
	assert.equal(later.outcome, "native-approved-acknowledgement-not-current");
	assert.equal(requests.length, 2);
	assert.equal(acknowledgementRequests.length, 1);
});

test("approved acknowledgement uses fresh STATUS after an explicit excluded-untracked selection", async () => {
	const cwd = process.cwd();
	const lineageId = "acknowledge-approved-excluded-untracked";
	const selection = {
		untrackedScope: "exclude",
		expectedUntrackedInventory: "inventory-sha256",
		intendedUntracked: [],
	};
	const selections = new Map();
	const requests: Array<Record<string, unknown>> = [];
	let acknowledgements = 0;
	const native = {
		targetStatus: async (request: Record<string, unknown>) => {
			requests.push(request);
			return approvedAcknowledgementStatus(lineageId);
		},
		acknowledgeApproved: async () => { acknowledgements += 1; },
	} as unknown as NativeReviewCli;

	await __testing.executeReviewControllerOperation(
		{ operation: "status", lineageId, input: JSON.stringify(selection) },
		cwd,
		native,
		undefined,
		undefined,
		undefined,
		selections,
	);
	const acknowledged = await __testing.executeReviewControllerOperation(
		{ operation: "acknowledge-approved", lineageId },
		cwd,
		native,
		undefined,
		undefined,
		undefined,
		selections,
	);
	assert.equal(acknowledged.outcome, "native-approved-acknowledgement-completed");
	await __testing.executeReviewControllerOperation(
		{ operation: "status", lineageId },
		cwd,
		native,
		undefined,
		undefined,
		undefined,
		selections,
	);
	assert.deepEqual(requests, [
		{ cwd, lineageId, agent: "pi", ...selection },
		{ cwd, lineageId },
		{ cwd, lineageId, agent: "pi" },
	]);
	assert.equal(acknowledgements, 1);
});

test("public acknowledgement reports the burn from the review-acknowledged/v1 envelope when the provider prints one", async () => {
	const lineageId = "acknowledge-approved-envelope";
	let statusCalls = 0;
	const acknowledgementRequests: Array<Record<string, unknown>> = [];
	const native = {
		targetStatus: async () => {
			statusCalls += 1;
			return statusCalls === 1 ? approvedAcknowledgementStatus(lineageId) : burnedAcknowledgementStatus(lineageId);
		},
		acknowledgeApproved: async (request: Record<string, unknown>) => {
			acknowledgementRequests.push(request);
			return {
				schema: "gentle-ai.review-acknowledged/v1",
				operation: "review/acknowledge-approved",
				action: "acknowledged",
				lineageId,
				targetIdentity: SHA,
				consumedRevision: SHA,
				authority: "burned",
				raw: { schema: "gentle-ai.review-acknowledged/v1" },
			};
		},
	} as unknown as NativeReviewCli;

	const completed = await __testing.executeReviewControllerOperation({ operation: "acknowledge-approved", lineageId }, process.cwd(), native);
	assert.deepEqual(completed, {
		operation: "acknowledge-approved",
		status: "closed",
		outcome: "native-approved-acknowledgement-completed",
		lineage_id: lineageId,
		target_identity: SHA,
		consumed_revision: SHA,
		authority: "burned",
		burn_evidence: "gentle-ai.review-acknowledged/v1",
		delivery: "ordinary-repository-policy",
		mutation_performed: true,
		mutation_outcome: "committed",
	});
	assert.equal(statusCalls, 1, "the burn is reported from the envelope, never from a later STATUS");
	assert.deepEqual(acknowledgementRequests, [{
		cwd: process.cwd(),
		argumentTokens: [`--cwd=${process.cwd()}`, `--lineage=${lineageId}`, `--target=${SHA}`, `--expected-revision=${SHA}`, "--token=provider-issued-once"],
		binding: { lineageId, targetIdentity: SHA, revision: SHA },
	}]);
});

function candidateRepository(t: test.TestContext): string {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-native-routing-")));
	// The registry's views are 0555 dirs / 0444 files; restore writability before
	// the fixture teardown so a surviving view never breaks rmSync.
	t.after(() => { try { execFileSync("chmod", ["-R", "u+w", cwd]); } catch {} rmSync(cwd, { recursive: true, force: true }); });
	const git = (...arguments_: string[]) => execFileSync("git", arguments_, { cwd, encoding: "utf8" });
	git("init", "-b", "main");
	writeFileSync(join(cwd, "tracked.txt"), "base\n");
	git("add", "tracked.txt");
	git("-c", "user.name=Routing Test", "-c", "user.email=routing@example.invalid", "commit", "-m", "base");
	return realpathSync(git("rev-parse", "--show-toplevel").trim());
}

test("approved acknowledgement burn tears down the retained candidate view and keeps its projection", async (t) => {
	const lineageId = "acknowledge-approved-view-teardown";
	const contributorRoot = candidateRepository(t);
	writeFileSync(join(contributorRoot, "tracked.txt"), "candidate\n");
	const registry = new CandidateViewRegistry();
	t.after(() => registry.cleanupAll());
	const view = registry.create({ contributorRoot });
	registry.retain(view.token, lineageId);
	assert.ok(existsSync(view.root));
	let approved = false;
	const native = {
		targetStatus: async () => approved ? approvedAcknowledgementStatus(lineageId, contributorRoot) : status(lineageId),
		acknowledgeApproved: async () => {},
	} as unknown as NativeReviewCli;

	const blocked = await __testing.executeReviewControllerOperation({ operation: "acknowledge-approved", lineageId }, contributorRoot, native, undefined, registry);
	assert.equal(blocked.outcome, "native-approved-acknowledgement-not-current");
	assert.ok(existsSync(view.root), "a refused acknowledgement proves no burn; the view must survive");

	approved = true;
	const completed = await __testing.executeReviewControllerOperation({ operation: "acknowledge-approved", lineageId }, contributorRoot, native, undefined, registry);
	assert.equal(completed.outcome, "native-approved-acknowledgement-completed");
	assert.equal(existsSync(view.root), false, "the burn must tear down the immutable candidate view worktree");
	assert.ok(registry.hasProjection(lineageId, contributorRoot), "terminal approved cleanup keeps the lineage projection");
});

// gentle-ai#4003: the native burn is the committed authority outcome. A Pi-side
// candidate-view teardown failure after it must never be reported as a failed
// acknowledgement, or the caller cannot tell that authority was consumed.
test("approved acknowledgement reports the burn truthfully when candidate-view cleanup fails after it", async (t) => {
	const lineageId = "acknowledge-approved-deferred-cleanup";
	const contributorRoot = candidateRepository(t);
	writeFileSync(join(contributorRoot, "tracked.txt"), "candidate\n");
	const registry = new CandidateViewRegistry();
	t.after(() => registry.cleanupAll());
	const view = registry.create({ contributorRoot });
	// The view is an isolated clone removed as a directory; its first removal fails once.
	let failViewRemoval = true;
	const rmSyncOriginal = fs.rmSync;
	t.mock.method(fs, "rmSync", (path: Parameters<typeof fs.rmSync>[0], options?: Parameters<typeof fs.rmSync>[1]) => {
		if (failViewRemoval && path === view.root) {
			failViewRemoval = false;
			throw Object.assign(new Error("simulated view removal failure"), { code: "EBUSY" });
		}
		return rmSyncOriginal(path, options);
	});
	syncBuiltinESMExports();
	t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
	registry.retain(view.token, lineageId);
	const statusRequests: unknown[] = [];
	let acknowledgements = 0;
	const native = {
		targetStatus: async (request: unknown) => { statusRequests.push(request); return approvedAcknowledgementStatus(lineageId, contributorRoot); },
		acknowledgeApproved: async () => { acknowledgements += 1; },
	} as unknown as NativeReviewCli;

	const completed = await __testing.executeReviewControllerOperation({ operation: "acknowledge-approved", lineageId }, contributorRoot, native, undefined, registry);

	assert.equal(acknowledgements, 1, "exactly one native burn");
	assert.equal(statusRequests.length, 1, "no STATUS reconciliation after a cleanup-only failure");
	assert.equal(completed.status, "closed");
	assert.equal(completed.outcome, "native-approved-acknowledgement-completed");
	assert.equal(completed.authority, "burned");
	assert.equal(completed.mutation_performed, true);
	assert.equal(completed.mutation_outcome, "committed");
	assert.deepEqual(completed.candidate_view_cleanup, {
		status: "deferred",
		diagnostics: { code: "candidate-view-cleanup-failed" },
		next_action: "retry-candidate-view-cleanup-or-remove-the-view-out-of-band",
	});
	assert.ok(existsSync(view.root), "a failed teardown preserves the candidate view");
	assert.ok(registry.hasProjection(lineageId, contributorRoot), "the lineage projection survives the deferred cleanup");

	// The residue stays recoverable: the registry still owns the view, so a
	// later terminal cleanup removes it without replaying the burn.
	registry.cleanupTerminal(lineageId, "approved", contributorRoot);
	assert.equal(existsSync(view.root), false);
	assert.equal(acknowledgements, 1);
});

test("ambiguous acknowledgement reconciles STATUS once without replaying the provider vector", async () => {
	const lineageId = "ambiguous-acknowledgement";
	let statusCalls = 0;
	let acknowledgementCalls = 0;
	const native = {
		targetStatus: async () => {
			statusCalls += 1;
			return statusCalls === 1
				? approvedAcknowledgementStatus(lineageId)
				: burnedAcknowledgementStatus(lineageId);
		},
		acknowledgeApproved: async () => { acknowledgementCalls += 1; throw new NativeReviewCliError(NATIVE_REVIEW_ERROR_CODE.NON_ZERO, "review/acknowledge-approved", true, true, "acknowledgement outcome unknown"); },
	} as unknown as NativeReviewCli;

	const result = await __testing.executeReviewControllerOperation({ operation: "acknowledge-approved", lineageId }, process.cwd(), native);
	assert.equal(result.outcome, "native-mutation-status-reconciled");
	assert.equal(result.mutation_outcome, "unknown");
	assert.equal((result.diagnostics as { error_code?: string }).error_code, NATIVE_REVIEW_ERROR_CODE.NON_ZERO);
	assert.deepEqual(result.reconciliation, { schema: "gentle-ai.review-integration.status/v5" });
	assert.equal(statusCalls, 2);
	assert.equal(acknowledgementCalls, 1);
});

test("public acknowledgement rejects a typed decoy provider vector before invocation", async () => {
	const lineageId = "decoy-acknowledgement";
	const decoy = approvedAcknowledgementStatus(lineageId);
	const target = decoy.nextTransition!.execute!.arguments[2]!;
	target.value = `sha256:${"b".repeat(64)}`;
	target.token = `--target=${target.value}`;
	let statusCalls = 0;
	let acknowledgementCalls = 0;
	const native = {
		targetStatus: async () => { statusCalls += 1; return decoy; },
		acknowledgeApproved: async () => { acknowledgementCalls += 1; },
	} as unknown as NativeReviewCli;

	const result = await __testing.executeReviewControllerOperation({ operation: "acknowledge-approved", lineageId }, process.cwd(), native);
	assert.equal(result.outcome, "native-operation-failed");
	assert.equal(result.mutation_outcome, "none");
	assert.equal(statusCalls, 1);
	assert.equal(acknowledgementCalls, 0);
});

test("public acknowledgement rejects a mismatched provider cwd before invocation", async () => {
	let invoked = false;
	const result = await __testing.executeReviewControllerOperation({ operation: "acknowledge-approved", lineageId: "mismatched-cwd" }, process.cwd(), {
		targetStatus: async () => approvedAcknowledgementStatus("mismatched-cwd", "/provider/mismatch"),
		acknowledgeApproved: async () => { invoked = true; },
	} as unknown as NativeReviewCli);
	assert.deepEqual({ outcome: result.outcome, invoked }, { outcome: "native-operation-failed", invoked: false });
});

test("local acknowledgement failure remains pre-launch and does not reconcile STATUS", async () => {
	const lineageId = "local-acknowledgement-failure";
	let statusCalls = 0;
	let acknowledgementCalls = 0;
	const native = {
		targetStatus: async () => { statusCalls += 1; return approvedAcknowledgementStatus(lineageId); },
		acknowledgeApproved: async () => { acknowledgementCalls += 1; throw new TypeError("local acknowledgement validation failed"); },
	} as unknown as NativeReviewCli;

	const result = await __testing.executeReviewControllerOperation({ operation: "acknowledge-approved", lineageId }, process.cwd(), native);
	assert.equal(result.outcome, "native-operation-failed");
	assert.equal(result.mutation_outcome, "none");
	assert.equal(statusCalls, 1);
	assert.equal(acknowledgementCalls, 1);
});

function correctionPlanInput(lineageId: string): ReviewCollectInputV3 {
	const arguments_ = [{ name: "lineage", value: lineageId, token: `--lineage=${lineageId}` }, { name: "target", value: SHA, token: `--target=${SHA}` }];
	return { name: "correction_plan", schema: "https://gentle-ai.dev/schema/review/correction-plan/v1", captureOperation: "review.capture-correction-plan", arguments: arguments_, submission: { operationToken: "capture-correction-plan", argumentTokens: [`--lineage=${lineageId}`, "--correction-lines={{value}}"], values: [{ slot: "correction_lines", domain: "integer", substitutionLocation: 1, minimum: 1, maximum: 200 }] } } as unknown as ReviewCollectInputV3;
}

function bindingOf(result: Record<string, unknown>): string {
	return (result.collectBindings as readonly { collectBinding: string }[])[0]!.collectBinding;
}

test("public STATUS exposes one opaque current collect binding without advancing authority", async () => {
	const lineageId = "public-status-lineage";
	let statusCalls = 0;
	const native = {
		targetStatus: async (request: { lineageId?: string; agent?: string }) => {
			statusCalls += 1;
			assert.equal(request.lineageId, lineageId);
			assert.equal(request.agent, "pi");
			assert.equal("baseRef" in request, false);
			assert.equal("committedOnly" in request, false);
			return status(lineageId);
		},
	} as unknown as NativeReviewCli;
	const result = await __testing.executeReviewControllerOperation(
		{ operation: "status", lineageId },
		process.cwd(),
		native,
	);
	assert.equal(result.status, "blocked");
	assert.equal(statusCalls, 1);
	const collectBindings = result.collectBindings as readonly { collectBinding: string }[];
	assert.equal(collectBindings.length, 1);
	assert.deepEqual(JSON.parse(collectBindings[0]!.collectBinding), collectInput(lineageId));
});

test("interleaved sessions sharing a CLI retain only their own capture routes", async () => {
	const [a, b] = ["interleaved-a", "interleaved-b"];
	const inputs = new Map([[a, correctionPlanInput(a)], [b, correctionPlanInput(b)]]);
	const requests: Array<Record<string, unknown>> = [];
	let releaseA!: () => void, releaseB!: () => void, readyA!: () => void, readyB!: () => void;
	const waits = [new Promise<void>((resolve) => { releaseA = resolve; }), new Promise<void>((resolve) => { releaseB = resolve; })];
	const ready = [new Promise<void>((resolve) => { readyA = resolve; }), new Promise<void>((resolve) => { readyB = resolve; })];
	let captures = 0;
	const native = {
		targetStatus: async (request: Record<string, unknown>) => {
			requests.push(request);
			const index = requests.length - 1;
			if (index < 2) { [readyA, readyB][index]!(); await waits[index]!; }
			const lineageId = String(request.lineageId);
			// Cache absence alone is not foreign-session evidence. The provider
			// rejects selectorless requests for these committed-range candidates.
			return request.baseRef === (lineageId === a ? "base-a" : "base-b")
				? status(lineageId, [inputs.get(lineageId)!]) : status(lineageId, []);
		},
		captureCorrectionPlan: async ({ argumentTokens }: { argumentTokens: readonly string[] }) => {
			captures += 1;
			const lineageId = argumentTokens.find((token) => token.startsWith("--lineage="))!.slice("--lineage=".length);
			return { schema: "gentle-ai.review-last-event-closure/v1", operation: "review.capture-correction-plan", lineageId, state: "correction_required", storeRevision: SHA };
		},
	} as unknown as NativeReviewCli;
	const { controller, capture, sessionShutdown } = reviewRuntime(native, new CandidateViewRegistry());
	const contexts = [a, b].map((id) => ({ ...reviewContext(process.cwd()), sessionManager: { getSessionId: () => id } } as unknown as ExtensionContext));
	const listedA = controller.execute("", { operation: "status", lineageId: a, input: JSON.stringify({ baseRef: "base-a", committedOnly: true }) }, undefined, undefined, contexts[0]!);
	await ready[0];
	const listedB = controller.execute("", { operation: "status", lineageId: b, input: JSON.stringify({ baseRef: "base-b", committedOnly: true }) }, undefined, undefined, contexts[1]!);
	await ready[1]; releaseA(); await listedA; releaseB();
	const [resultA, resultB] = await Promise.all([listedA, listedB]);
	const ownA = await capture.execute("", { lineageId: a, collectBinding: bindingOf(resultA.details as Record<string, unknown>), correctionLines: 1 }, undefined, undefined, contexts[0]!);
	const ownB = await capture.execute("", { lineageId: b, collectBinding: bindingOf(resultB.details as Record<string, unknown>), correctionLines: 1 }, undefined, undefined, contexts[1]!);
	const foreign = await capture.execute("", { lineageId: a, collectBinding: bindingOf(resultA.details as Record<string, unknown>), correctionLines: 1 }, undefined, undefined, contexts[1]!);
	await sessionShutdown({}, contexts[0]!);
	const cleaned = await capture.execute("", { lineageId: a, collectBinding: bindingOf(resultA.details as Record<string, unknown>), correctionLines: 1 }, undefined, undefined, contexts[0]!);
	assert.deepEqual({
		outcomes: [ownA, ownB, foreign, cleaned].map(({ details }) => (details as { outcome?: string }).outcome),
		revalidationCalls: requests.length - 2,
		captures,
	}, { outcomes: ["native-last-event-closure", "native-last-event-closure", "capture-binding-rejected", "capture-binding-rejected"], revalidationCalls: 4, captures: 2 });
});

test("capture route recovery uses a trusted committed projection through unknown-outcome reconciliation", async (t) => {
	const candidateViews = new CandidateViewRegistry();
	t.after(() => candidateViews.cleanupAll());
	const cwd = repository(t), lineageId = "recovered-committed", input = correctionPlanInput(lineageId);
	const view = candidateViews.create({ contributorRoot: cwd, baseRef: execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).trim(), committedOnly: true });
	candidateViews.retain(view.token, lineageId);
	const target = candidateViews.resolveProjection(lineageId, cwd), requests: Array<Record<string, unknown>> = [];
	const native = {
		targetStatus: async (request: Record<string, unknown>) => { requests.push(request); return status(lineageId, [input]); },
		captureCorrectionPlan: async () => { throw Object.assign(new Error("lost response"), { mutationOutcome: "unknown", nextAction: "review.status" }); },
	} as unknown as NativeReviewCli;
	const result = await __testing.executeReviewCaptureOperation({ lineageId, collectBinding: JSON.stringify(input), correctionLines: 1 }, cwd, native, undefined, candidateViews, new Map(), true);
	assert.equal(result.outcome, "native-capture-outcome-unknown");
	assert.equal(requests.length, 2, "one admission STATUS and one reconciliation, never capture replay");
	assert.ok(requests.every((request) => request.cwd === cwd && request.lineageId === lineageId && request.baseRef === target.baseCommit && request.committedOnly === true));
	assert.equal(requests[0]!.agent, "pi");
});

test("REPAIR retains frozen committed collect selectors and leaves workspace routes unselected", async (t) => {
	const candidateViews = new CandidateViewRegistry(); t.after(() => candidateViews.cleanupAll());
	const cwd = repository(t), lineageId = "repair-committed", input = correctionPlanInput(lineageId); const view = candidateViews.create({ contributorRoot: cwd, baseRef: execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).trim(), committedOnly: true });
	candidateViews.retain(view.token, lineageId); const frozenTarget = candidateViews.resolveProjection(lineageId, cwd), selections = new Map(), requests: Array<Record<string, unknown>> = [];
	const native = {
		targetStatus: async (request: Record<string, unknown>) => { requests.push(request); return requests.length === 3 ? status(lineageId, [], "approved") : status(lineageId, [input]); },
		captureCorrectionPlan: async () => { throw Object.assign(new Error("lost response"), { mutationOutcome: "unknown", nextAction: "review.status" }); },
	} as unknown as NativeReviewCli;
	await __testing.executeReviewControllerOperation({ operation: "repair", lineageId }, cwd, native, undefined, candidateViews, undefined, selections);
	const result = await __testing.executeReviewCaptureOperation({ lineageId, collectBinding: JSON.stringify(input), correctionLines: 1 }, cwd, native, undefined, candidateViews, selections, true);
	const workspaceLineage = "repair-workspace", workspaceRequests: Array<Record<string, unknown>> = [];
	await __testing.executeReviewControllerOperation({ operation: "repair", lineageId: workspaceLineage }, cwd, { targetStatus: async (request: Record<string, unknown>) => { workspaceRequests.push(request); return status(workspaceLineage); } } as unknown as NativeReviewCli, undefined, candidateViews);
	assert.deepEqual({ outcome: result.outcome, routes: selections.size, selectors: requests.map(({ cwd: requestCwd, lineageId: id, baseRef, committedOnly }) => ({ cwd: requestCwd, lineageId: id, baseRef, committedOnly })) }, { outcome: "native-capture-outcome-unknown", routes: 0, selectors: Array.from({ length: 3 }, () => ({ cwd, lineageId, baseRef: frozenTarget.baseCommit, committedOnly: true })) });
	assert.deepEqual(workspaceRequests, [{ cwd, lineageId: workspaceLineage }]);
});

test("selectorless STATUS resumes a retained committed correction lineage", async (t) => {
	const candidateViews = new CandidateViewRegistry();
	t.after(() => candidateViews.cleanupAll());
	const cwd = repository(t);
	const lineageId = "retained-committed-correction";
	const view = candidateViews.create({
		contributorRoot: cwd,
		baseRef: execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).trim(),
		committedOnly: true,
	});
	candidateViews.retain(view.token, lineageId);
	const frozenTarget = candidateViews.resolveProjection(lineageId, cwd);
	const requests: Array<Record<string, unknown>> = [];
	const selections = new Map();
	let captures = 0;
	const native = {
		targetStatus: async (request: Record<string, unknown>) => {
			requests.push(request);
			return status(lineageId, [correctionPlanInput(lineageId)], "correction_required");
		},
		captureCorrectionPlan: async () => {
			captures += 1;
			return { schema: "gentle-ai.review-last-event-closure/v1", operation: "review.capture-correction-plan", lineageId, state: "correction_required", storeRevision: SHA };
		},
	} as unknown as NativeReviewCli;

	const listed = await __testing.executeReviewControllerOperation({ operation: "status", lineageId }, cwd, native, undefined, candidateViews, undefined, selections);
	const captured = await __testing.executeReviewCaptureOperation({ lineageId, collectBinding: bindingOf(listed), correctionLines: 1 }, cwd, native, undefined, candidateViews, selections, true);

	assert.equal(captured.outcome, "native-last-event-closure");
	assert.equal(captures, 1);
	assert.deepEqual(requests, Array.from({ length: 2 }, () => ({ cwd, lineageId, agent: "pi", baseRef: frozenTarget.baseCommit, committedOnly: true })));
});

test("selectorless STATUS uses a retained committed selector only at its retained workspace", async (t) => {
	const candidateViews = new CandidateViewRegistry();
	t.after(() => candidateViews.cleanupAll());
	const retainedRoot = repository(t);
	const otherRoot = repository(t);
	const lineageId = "retained-selector-boundary";
	const view = candidateViews.create({
		contributorRoot: retainedRoot,
		baseRef: execFileSync("git", ["rev-parse", "HEAD"], { cwd: retainedRoot, encoding: "utf8" }).trim(),
		committedOnly: true,
	});
	candidateViews.retain(view.token, lineageId);
	const frozenTarget = candidateViews.resolveProjection(lineageId, retainedRoot);
	const requests: Array<Record<string, unknown>> = [];
	const native = {
		targetStatus: async (request: Record<string, unknown>) => {
			requests.push(request);
			return status(String(request.lineageId ?? "unretained"));
		},
	} as unknown as NativeReviewCli;

	await __testing.executeReviewControllerOperation({ operation: "status", lineageId, input: JSON.stringify({ baseRef: "explicit-base", committedOnly: true }) }, retainedRoot, native, undefined, candidateViews);
	await __testing.executeReviewControllerOperation({ operation: "status", lineageId: "unretained" }, retainedRoot, native, undefined, candidateViews);
	await __testing.executeReviewControllerOperation({ operation: "status", lineageId }, otherRoot, native, undefined, candidateViews);

	assert.deepEqual(requests, [
		{ cwd: retainedRoot, lineageId, agent: "pi", baseRef: "explicit-base", committedOnly: true },
		{ cwd: retainedRoot, lineageId: "unretained", agent: "pi" },
		{ cwd: retainedRoot, lineageId, agent: "pi", baseRef: frozenTarget.baseCommit, committedOnly: true },
	]);
});

test("STATUS forwards only explicit intended-untracked selection and preserves replacement collection", async () => {
	const cwd = process.cwd();
	const lineageId = "selectorless-replacement";
	const selectedUntracked = {
		untrackedScope: "select",
		expectedUntrackedInventory: "inventory-sha256",
		intendedUntracked: ["generated/report.json"],
	};
	const initial = correctionPlanInput(lineageId);
	const replacement: ReviewCollectInputV3 = {
		...correctionPlanInput(lineageId),
		arguments: [
			...correctionPlanInput(lineageId).arguments,
			{ name: "replacement", value: "b", token: "--replacement=b" },
		],
	};
	const selections = new Map();
	const requests: Array<Record<string, unknown>> = [];
	let captures = 0;
	const native = {
		targetStatus: async (request: Record<string, unknown>) => {
			requests.push(request);
			return "baseRef" in request
				? status(lineageId, [])
				: status(lineageId, [requests.length === 1 ? initial : replacement]);
		},
		captureCorrectionPlan: async ({ correctionLines, cwd: captureCwd }: { correctionLines: number; cwd: string }) => {
			captures += 1;
			assert.deepEqual({ correctionLines, cwd: captureCwd }, { correctionLines: 1, cwd });
			return { schema: "gentle-ai.review-last-event-closure/v1", operation: "review.capture-correction-plan", lineageId, state: "correction_required", storeRevision: SHA };
		},
	} as unknown as NativeReviewCli;

	const initialStatus = await __testing.executeReviewControllerOperation(
		{ operation: "status", lineageId, input: JSON.stringify(selectedUntracked) },
		cwd,
		native,
		undefined,
		undefined,
		undefined,
		selections,
	);
	assert.equal(selections.size, 1);
	await __testing.executeReviewControllerOperation(
		{ operation: "status", lineageId, input: JSON.stringify({ baseRef: "main", committedOnly: true }) },
		cwd,
		native,
		undefined,
		undefined,
		undefined,
		selections,
	);
	assert.deepEqual(requests[1], { cwd, lineageId, agent: "pi", baseRef: "main", committedOnly: true });
	assert.equal(selections.size, 0);
	const replacementStatus = await __testing.executeReviewControllerOperation(
		{ operation: "status", lineageId },
		cwd,
		native,
		undefined,
		undefined,
		undefined,
		selections,
	);
	assert.equal(selections.size, 1);
	const bindingA = bindingOf(initialStatus);
	const bindingB = bindingOf(replacementStatus);
	assert.notEqual(bindingA, bindingB);

	const stale = await __testing.executeReviewCaptureOperation(
		{ lineageId, collectBinding: bindingA, correctionLines: 1 },
		cwd,
		native,
		undefined,
		undefined,
		selections,
		true,
	);
	assert.deepEqual({ outcome: stale.outcome, requests: requests.length, captures }, { outcome: "capture-binding-rejected", requests: 4, captures: 0 });
	assert.deepEqual(requests[3], { cwd, lineageId, agent: "pi" });

	const captured = await __testing.executeReviewCaptureOperation(
		{ lineageId, collectBinding: bindingB, correctionLines: 1 },
		cwd,
		native,
		undefined,
		undefined,
		selections,
		true,
	);
	assert.equal(captured.outcome, "native-last-event-closure");
	assert.deepEqual(requests, [
		{ cwd, lineageId, agent: "pi", ...selectedUntracked },
		{ cwd, lineageId, agent: "pi", baseRef: "main", committedOnly: true },
		{ cwd, lineageId, agent: "pi" },
		{ cwd, lineageId, agent: "pi" },
		{ cwd, lineageId, agent: "pi" },
	]);
	assert.equal(captures, 1);

	const override = { ...selectedUntracked, expectedUntrackedInventory: "override-inventory", intendedUntracked: ["generated/override.json"] };
	await __testing.executeReviewControllerOperation({ operation: "status", lineageId, input: JSON.stringify(override) }, cwd, native, undefined, undefined, undefined, selections);
	await __testing.executeReviewControllerOperation({ operation: "status", lineageId }, cwd, native, undefined, undefined, undefined, selections);
	assert.deepEqual(requests.slice(-2), [{ cwd, lineageId, agent: "pi", ...override }, { cwd, lineageId, agent: "pi" }]);
});

test("route retention caps, rejects collisions and invalid selectors, and clears every terminal state", async () => {
	const requests: Array<Record<string, unknown>> = [];
	const native = { targetStatus: async (request: Record<string, unknown>) => { requests.push(request); return status(String(request.lineageId), request.baseRef === undefined ? [] : [collectInput(String(request.lineageId))]); } } as unknown as NativeReviewCli;
	const selections = new Map();
	for (let index = 0; index <= 64; index += 1) await __testing.executeReviewControllerOperation({ operation: "status", lineageId: `bounded-${index}`, input: JSON.stringify({ baseRef: `base-${index}`, committedOnly: true }) }, process.cwd(), native, undefined, undefined, undefined, selections);
	assert.equal(selections.size, 64, "route retention remains bounded before native refresh");
	const evicted = await __testing.executeReviewCaptureOperation({ lineageId: "bounded-0", collectBinding: JSON.stringify(collectInput("bounded-0")) }, process.cwd(), native, undefined, undefined, selections, true);
	assert.equal(requests.length, 66, "eviction must negotiate fresh native STATUS before rejection");
	assert.deepEqual(requests.at(-1), { cwd: process.cwd(), lineageId: "bounded-0", agent: "pi" });
	const collision = new Map(), lineageId = "route-collision", input = correctionPlanInput(lineageId);
	await __testing.executeReviewControllerOperation({ operation: "status", lineageId, input: JSON.stringify({ baseRef: "base-a", committedOnly: true }) }, process.cwd(), { targetStatus: async () => status(lineageId, [input]) } as unknown as NativeReviewCli, undefined, undefined, undefined, collision);
	const rejected = await __testing.executeReviewControllerOperation({ operation: "status", lineageId, input: JSON.stringify({ baseRef: "base-b", committedOnly: true }) }, process.cwd(), { targetStatus: async () => status(lineageId, [input]) } as unknown as NativeReviewCli, undefined, undefined, undefined, collision);
	for (const state of ["invalidated", "approved", "escalated"]) {
		const routes = new Map(), id = `terminal-${state}`;
		await __testing.executeReviewControllerOperation({ operation: "status", lineageId: id, input: JSON.stringify({ baseRef: "base", committedOnly: true }) }, process.cwd(), { targetStatus: async () => status(id, [input]) } as unknown as NativeReviewCli, undefined, undefined, undefined, routes);
		await __testing.executeReviewControllerOperation({ operation: "status", lineageId: id }, process.cwd(), { targetStatus: async () => status(id, [], state) } as unknown as NativeReviewCli, undefined, undefined, undefined, routes);
		assert.equal(routes.size, 0, state);
	}
	let calls = 0;
	for (const value of [{ baseRef: "", committedOnly: true }, { committedOnly: true }, { baseRef: "base" }, { baseRef: "base", committedOnly: false }]) {
		const result = await __testing.executeReviewControllerOperation({ operation: "status", input: JSON.stringify(value) }, process.cwd(), { targetStatus: async () => { calls += 1; return status("unreachable"); } } as unknown as NativeReviewCli);
		assert.equal(result.outcome, "native-status-input-invalid");
	}
	assert.deepEqual({ routes: selections.size, evicted: evicted.outcome, collision: rejected.outcome, calls }, { routes: 64, evicted: "capture-binding-rejected", collision: "capture-route-registration-rejected", calls: 0 });
});

test("public INSPECT and STATUS publish the exact pi-bound binding that capture revalidates", async () => {
	const lineageId = "pi-bound-public-binding";
	const agentlessInput = collectInput(lineageId);
	const piBoundInput: ReviewCollectInputV3 = {
		...agentlessInput,
		arguments: [
			...agentlessInput.arguments,
			{ name: "agent", value: "pi", token: "--agent=pi" },
			{ name: "materialize", value: "true", token: "--materialize=true" },
		],
		submission: {
			...agentlessInput.submission!,
			argumentTokens: [
				...agentlessInput.submission!.argumentTokens.slice(0, -1),
				"--agent=pi",
				"--materialize=true",
				"--input={{value}}",
			],
			values: [{ slot: "reviewer_result", domain: "artifact_path_or_stdin", substitutionLocation: 9 }],
		},
	};
	const agentlessStatus = status(lineageId);
	agentlessStatus.nextTransition = {
		kind: "collect",
		reasonCode: "capture_required",
		collect: { inputs: [agentlessInput] },
	};
	const piBoundStatus = status(lineageId);
	piBoundStatus.nextTransition = {
		kind: "collect",
		reasonCode: "capture_required",
		collect: { inputs: [piBoundInput] },
	};
	const requests: Array<{ agent?: string; lineageId?: string }> = [];
	const native = {
		targetStatus: async (request: { agent?: string; lineageId?: string }) => {
			requests.push(request);
			return request.agent === "pi" ? piBoundStatus : agentlessStatus;
		},
	} as unknown as NativeReviewCli;

	const publicStatus = await __testing.executeReviewControllerOperation(
		{ operation: "status", lineageId },
		process.cwd(),
		native,
	);
	const statusBinding = (publicStatus.collectBindings as readonly { collectBinding: string }[])[0]!.collectBinding;
	assert.deepEqual(JSON.parse(statusBinding), piBoundInput);

	const publicInspect = await __testing.executeReviewControllerOperation(
		{ operation: "inspect" },
		process.cwd(),
		native,
	);
	const inspectBinding = (publicInspect.collectBindings as readonly { collectBinding: string }[])[0]!.collectBinding;
	assert.deepEqual(JSON.parse(inspectBinding), piBoundInput);

	const publicStart = await __testing.executeReviewControllerOperation(
		{ operation: "start", input: JSON.stringify({ mode: "ordinary" }) },
		process.cwd(),
		native,
	);
	const startBinding = (publicStart.collectBindings as readonly { collectBinding: string }[])[0]!.collectBinding;
	assert.deepEqual(JSON.parse(startBinding), piBoundInput);

	const forecast = await __testing.executeReviewCaptureOperation(
		{ lineageId, collectBinding: statusBinding },
		process.cwd(),
		native,
	);
	assert.equal(forecast.outcome, "reviewer-model-run-forecast");
	assert.deepEqual(requests.map((request) => request.agent), ["pi", "pi", "pi", "pi"]);
	assert.deepEqual(requests.map((request) => request.lineageId), [lineageId, undefined, undefined, lineageId]);
});

function repository(t: test.TestContext): string {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-native-routing-")));
	t.after(() => {
		execFileSync("chmod", ["-R", "u+rwx", cwd], { stdio: "ignore" });
		chmodSync(cwd, 0o700);
		rmSync(cwd, { recursive: true, force: true });
	});
	execFileSync("git", ["init", "-b", "main"], { cwd, stdio: "ignore" });
	writeFileSync(join(cwd, "tracked.txt"), "base\n");
	execFileSync("git", ["add", "tracked.txt"], { cwd, stdio: "ignore" });
	execFileSync("git", ["-c", "user.name=Routing Test", "-c", "user.email=routing@example.invalid", "commit", "-m", "base"], { cwd, stdio: "ignore" });
	writeFileSync(join(cwd, "tracked.txt"), "candidate\n");
	return realpathSync(execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8" }).trim());
}

test("candidate lifecycle sweeps startup and cleans every shutdown including reload", async (t) => {
	const cwd = repository(t);
	for (const key of ["HOME", "GENTLE_PI_AGENT_HOME", "PI_CODING_AGENT_DIR", "GENTLE_PI_CONFIG_HOME", "GENTLE_PI_GENTLE_AI_DEV_BINARY"]) {
		const previous = process.env[key];
		process.env[key] = key === "GENTLE_PI_GENTLE_AI_DEV_BINARY" ? "" : join(cwd, key);
		if (process.env[key]) mkdirSync(process.env[key]!, { recursive: true });
		t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
	}
	t.mock.method(os, "homedir", () => join(cwd, "HOME"));
	const homeAgent = join(cwd, "HOME", ".agents", "isolation-probe.md");
	mkdirSync(dirname(homeAgent), { recursive: true });
	writeFileSync(homeAgent, "---\nname: isolation-probe\ndescription: Fixture\n---\n");
	writeFileSync(join(cwd, "GENTLE_PI_CONFIG_HOME", "models.json"), JSON.stringify({ "isolation-probe": { model: "fixture/model" } }));
	t.diagnostic(`startup routing: cwd=${cwd}; HOME, GENTLE_PI_AGENT_HOME, PI_CODING_AGENT_DIR, GENTLE_PI_CONFIG_HOME are same-named children; dev-binary override disabled`);
	const calls: string[] = [];
	const destinations: string[] = [];
	const violations: string[] = [];
	const discovery: string[] = [];
	const assets = resolve("assets");
	const inside = (root: string, path: string) => path === root || path.startsWith(`${root}${sep}`);
	const originalExists = fs.existsSync;
	const originalRealpath = fs.realpathSync;
	// Install guards BEFORE startup, including RED: a swallowed startup error
	// must never hide an attempted external write or read real-home contents.
	for (const [module, names] of [
		[fs, ["existsSync", "lstatSync", "readdirSync", "readFileSync", "mkdirSync", "writeFileSync", "rmSync"]],
		[fsp, ["access", "readdir", "readFile", "mkdir", "writeFile"]],
	] as const) {
		for (const name of names) {
			const original = (module as any)[name];
			t.mock.method(module as any, name, (value: string, ...args: unknown[]) => {
				const path = resolve(value);
				const writes = /^(mkdir|writeFile|rm)/.test(name);
				const allowed = inside(cwd, path) || (!writes && inside(assets, path));
				if (!allowed && name === "existsSync") return false;
				if (!allowed && ["access", "readdir"].includes(name)) return Promise.reject(Object.assign(new Error("fixture discovery boundary"), { code: "ENOENT" }));
				if (!allowed) { violations.push(`${name}:${path}`); throw new Error("fixture filesystem boundary"); }
				if (writes) {
					let ancestor = path;
					while (!originalExists(ancestor)) ancestor = dirname(ancestor);
					assert.ok(inside(cwd, originalRealpath(ancestor)), "write ancestor escaped fixture");
					destinations.push(path);
				}
				if (name.startsWith("readdir")) discovery.push(path);
				return original(value, ...args);
			});
		}
	}
	syncBuiltinESMExports();
	// Prove the guard refuses an escape without performing the attempted write.
	const escape = join(cwd, "..", "startup-isolation-escape");
	assert.throws(() => fs.writeFileSync(escape, "blocked"), /fixture filesystem boundary/);
	assert.deepEqual(violations, [`writeFileSync:${escape}`]);
	violations.length = 0;
	const hooks = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
	const registry = new CandidateViewRegistry();
	t.mock.method(registry, "sweepOrphans", (root: string) => { assert.equal(root, cwd); calls.push("sweep"); });
	t.mock.method(registry, "cleanupAll", () => { calls.push("cleanup"); });
	createGentleAiExtension({ nativeReviewCli: null, candidateViews: registry, processEnv: {} })({
		on(name: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) {
			hooks.set(name, [...(hooks.get(name) ?? []), handler]);
		},
		registerTool() {}, registerCommand() {},
	} as unknown as ExtensionAPI);
	try {
		assert.equal(hooks.get("session_start")?.length, 1);
		await hooks.get("session_start")![0]!({ reason: "startup" }, reviewContext(cwd));
		assert.deepEqual(violations, []);
		assert.ok(destinations.length > 0, "startup must actually write fixture assets");
		assert.ok(discovery.includes(join(cwd, "HOME", ".agents")), "home agent discovery must use the fixture");
		assert.equal(existsSync(join(cwd, "GENTLE_PI_AGENT_HOME", "gentle-ai", "managed-assets.json")), true);
		assert.match(readFileSync(homeAgent, "utf8"), /model: fixture\/model/);
		assert.ok(destinations.includes(homeAgent), "the discovered fixture agent must actually receive routing");
		assert.ok(destinations.includes(join(cwd, "GENTLE_PI_AGENT_HOME", "subagents.json")));
		t.diagnostic(`confined startup: ${destinations.length} filesystem mutations; fixture home-agent routing and managed-assets manifest verified; external violations=0`);
		assert.deepEqual(calls, ["sweep"]);
	} finally {
		// Restore only mocks before fixture teardown; never clean external paths.
		t.mock.restoreAll();
		syncBuiltinESMExports();
	}
	t.mock.method(registry, "cleanupAll", () => { calls.push("cleanup"); });
	for (const reason of ["quit", "reload", "new", "resume", "fork"]) {
		for (const hook of hooks.get("session_shutdown")!) await hook({ reason }, reviewContext(cwd));
	}
	assert.deepEqual(calls, ["sweep", ...Array(5).fill("cleanup")]);
});

interface RegisteredControllerTool {
	execute: (toolCallId: string, params: unknown, signal: AbortSignal | undefined, onUpdate: undefined, ctx: ExtensionContext) => Promise<{ details?: unknown }>;
}

function reviewRuntime(nativeReviewCli: NativeReviewCli, candidateViews: CandidateViewRegistry) {
	const tools = new Map<string, RegisteredControllerTool>();
	let toolCall: ((event: { toolName: string; input: unknown }, ctx: ExtensionContext) => Promise<unknown>) | undefined;
	let sessionShutdown: ((event: unknown, ctx: ExtensionContext) => unknown) | undefined;
	createGentleAiExtension({ nativeReviewCli, candidateViews })({
		on(name: string, handler: (event: { toolName: string; input: unknown }, ctx: ExtensionContext) => Promise<unknown>) {
			if (name === "tool_call") toolCall = handler;
			if (name === "session_shutdown") sessionShutdown = handler as unknown as (event: unknown, ctx: ExtensionContext) => unknown;
		},
		registerTool(definition: RegisteredControllerTool & { name: string }) { tools.set(definition.name, definition); },
		registerCommand() {},
	} as unknown as ExtensionAPI);
	const controller = tools.get("gentle_review");
	const capture = tools.get("gentle_review_capture");
	assert.ok(controller);
	assert.ok(capture);
	assert.ok(toolCall);
	assert.ok(sessionShutdown);
	return { controller, capture, toolCall, sessionShutdown };
}

function reviewContext(cwd: string): ExtensionContext {
	return { cwd, hasUI: false, ui: { confirm: async () => true } } as unknown as ExtensionContext;
}

function startStatus(cwd: string, baseRef?: string, intendedUntracked: readonly string[] = []): ReviewStatusV3 {
	const candidateViews = new CandidateViewRegistry();
	const checksBefore = fixtureAclChecks;
	const view = candidateViews.create({ contributorRoot: cwd, intendedUntracked, ...(baseRef === undefined ? {} : { baseRef, committedOnly: true }) });
	if (process.platform === "win32") assert.ok(fixtureAclChecks > checksBefore, "coordination candidates must use the fixture ACL authority");
	try {
		return {
			contract: "gentle-ai.review-integration/v2",
			applicability: "unrelated",
			action: "start",
			replayability: "not_replayable",
			targetIdentity: SHA,
			projection: {
				schema: "gentle-ai.review-candidate-projection/v1",
				kind: "current-changes",
				projection: "workspace",
				baseTree: view.baseTree,
				initialReviewTree: view.candidateTree,
				currentCandidateTree: view.candidateTree,
				pathsDigest: SHA,
				paths: [...view.paths],
				intendedUntracked: [...intendedUntracked],
				intendedUntrackedProof: SHA,
				initialSnapshotIdentity: SHA,
				currentSnapshotIdentity: SHA,
			},
			candidates: [],
			raw: { schema: "gentle-ai.review-integration.status/v5" },
		} as unknown as ReviewStatusV3;
	} finally {
		candidateViews.cleanup(view.token);
	}
}

test("START reports POSIX candidate parent privacy refusal without native START or permission repair", { skip: process.platform === "win32" }, async (t) => {
	const cwd = repository(t);
	const target = startStatus(cwd);
	const parent = join(cwd, ".git", "gentle-ai", "candidate-views");
	chmodSync(parent, 0o777);
	let starts = 0;
	const native = {
		targetStatus: async () => target,
		start: async () => { starts++; throw new Error("native START must not run"); },
	} as unknown as NativeReviewCli;
	let result: Record<string, unknown>;
	try {
		result = await __testing.executeReviewControllerOperation({ operation: "start", input: JSON.stringify({ mode: "ordinary" }) }, cwd, native);
	} finally {
		assert.equal(fs.lstatSync(parent).mode & 0o777, 0o777);
		chmodSync(parent, 0o700);
	}
	assert.equal(result.status, "blocked");
	assert.equal(result.outcome, "native-operation-failed");
	assert.equal(result.lineage_created, false);
	assert.equal(result.mutation_outcome, "none");
	assert.deepEqual(result.diagnostics, {
		code: "candidate-owner-parent-privacy",
		message: "candidate-views parent must be owned by the current user and inaccessible to group and others; inspect its ownership and permissions, then correct them out of band before retrying START",
	});
	assert.equal(starts, 0);
});

test("START reports ineffective POSIX private-mode mounts without native START or permission repair", { skip: process.platform === "win32" }, async (t) => {
	const cwd = repository(t);
	const target = startStatus(cwd);
	const parent = join(cwd, ".git", "gentle-ai", "candidate-views");
	mkdirSync(parent, { recursive: true, mode: 0o700 });
	chmodSync(parent, 0o777);
	const originalLstat = fs.lstatSync;
	t.mock.method(fs, "lstatSync", (path: Parameters<typeof fs.lstatSync>[0], ...args: unknown[]) => {
		const stat = (originalLstat as (...arguments_: unknown[]) => ReturnType<typeof fs.lstatSync>)(path, ...args);
		return typeof path === "string" && path.includes(".gentle-ai-chmod-probe-")
			? Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { mode: (Number(stat.mode) & ~0o777) | 0o777, uid: process.getuid?.() })
			: stat;
	});
	syncBuiltinESMExports();
	t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
	let starts = 0;
	const native = {
		targetStatus: async () => target,
		start: async () => { starts++; throw new Error("native START must not run"); },
	} as unknown as NativeReviewCli;
	let result: Record<string, unknown>;
	try {
		result = await __testing.executeReviewControllerOperation({ operation: "start", input: JSON.stringify({ mode: "ordinary" }) }, cwd, native);
	} finally {
		assert.equal(fs.lstatSync(parent).mode & 0o777, 0o777);
		chmodSync(parent, 0o700);
	}
	assert.equal(result.status, "blocked");
	assert.equal(result.outcome, "native-operation-failed");
	assert.equal(result.lineage_created, false);
	assert.equal(result.mutation_outcome, "none");
	assert.deepEqual(result.diagnostics, {
		code: "candidate-owner-parent-chmod-ineffective",
		message: "candidate-views parent filesystem does not honor POSIX permission changes; move this repository's Git common directory to a POSIX-metadata filesystem or enable metadata support before retrying START",
	});
	assert.equal(starts, 0);
});

test("ordinary START binds the native workspace candidate and returns the native result", async (t) => {
	const cwd = repository(t);
	const target = startStatus(cwd);
	let targetCalls = 0;
	let startCalls = 0;
	const native = {
		targetStatus: async (request: { cwd: string }) => {
			targetCalls += 1;
			assert.equal(request.cwd, cwd);
			return target;
		},
		start: async (request: { targetIdentity?: string }) => {
			startCalls += 1;
			assert.equal(request.targetIdentity, SHA);
			return { lineageId: "review-started", state: "reviewing", riskLevel: "low", selectedLenses: [], changedFiles: 1, changedLines: 1, correctionBudget: 1, action: "created", lensesRequired: false, riskReasons: [], raw: {} };
		},
	} as unknown as NativeReviewCli;
	const result = await __testing.executeReviewControllerOperation({ operation: "start", input: JSON.stringify({ mode: "ordinary" }) }, cwd, native);
	assert.equal(result.operation, "start");
	assert.equal(targetCalls, 1);
	assert.equal(startCalls, 1);
});

test("ordinary START materializes an excluded-untracked candidate exactly once before native START", async (t) => {
	const cwd = repository(t);
	writeFileSync(join(cwd, "unrelated.md"), "not part of the review\n");
	const target = startStatus(cwd, undefined, []);
	const candidateViews = new CandidateViewRegistry();
	t.after(() => candidateViews.cleanupAll());
	const creation = t.mock.method(candidateViews, "createOrReuse");
	let startCalls = 0;
	const native = {
		targetStatus: async () => target,
		start: async () => {
			startCalls += 1;
			return { lineageId: "excluded-untracked-start", state: "reviewing", riskLevel: "low", selectedLenses: [], changedFiles: 1, changedLines: 1, correctionBudget: 1, action: "created", lensesRequired: false, riskReasons: [], raw: {} };
		},
	} as unknown as NativeReviewCli;

	const result = await __testing.executeReviewControllerOperation(
		{ operation: "start", input: JSON.stringify({ mode: "ordinary" }) },
		cwd, native, undefined, candidateViews,
	);

	assert.equal(result.operation, "start");
	assert.equal(creation.mock.callCount(), 1);
	assert.deepEqual(creation.mock.calls[0]!.arguments[0].intendedUntracked, []);
	assert.equal(startCalls, 1);
});

test("ordinary START adopts the offered committed-range base while an untracked selection is in play", async (t) => {
	// Live-reproduced blocker (gentle-pi#874): the committed-range adoption was
	// skipped whenever an untracked selection was in play, so the provider's
	// base-diff projection was compared against a base-less candidate view and
	// assertNativeStartCandidateBinding failed with
	// candidate-target-projection-drift before native START ever ran. An in-play
	// selection must still pay the second read-only STATUS and materialize the
	// candidate view WITH the offered base.
	const cwd = repository(t);
	// Commit the candidate change so a real committed range exists: the offered
	// base commit's tree is the projection baseTree and the committed changed
	// path is the candidate scope.
	execFileSync("git", ["add", "tracked.txt"], { cwd });
	execFileSync("git", ["-c", "user.name=Routing Test", "-c", "user.email=routing@example.invalid", "commit", "-m", "candidate"], { cwd });
	const baseRef = execFileSync("git", ["rev-parse", "HEAD~1"], { cwd, encoding: "utf8" }).trim();
	const selection = { untrackedScope: "exclude", expectedUntrackedInventory: "inventory-sha256", intendedUntracked: [] as string[] };
	const offered = startStatus(cwd);
	offered.nextTransition = {
		kind: "execute",
		reasonCode: "start_required",
		execute: {
			operation: "review.start",
			arguments: [{ name: "base-ref", value: baseRef }, { name: "committed-only", value: "true" }],
			preconditions: [],
			binding: {},
		},
	} as unknown as ReviewStatusV3["nextTransition"];
	const adopted = startStatus(cwd, baseRef, []);
	const requests: Array<Record<string, unknown>> = [];
	const candidateViews = new CandidateViewRegistry();
	t.after(() => candidateViews.cleanupAll());
	const creation = t.mock.method(candidateViews, "createOrReuse");
	let startCalls = 0;
	const native = {
		targetStatus: async (request: Record<string, unknown>) => {
			requests.push(request);
			return requests.length === 1 ? offered : adopted;
		},
		start: async () => {
			startCalls += 1;
			return { lineageId: "adopted-base-untracked", state: "reviewing", riskLevel: "low", selectedLenses: [], changedFiles: 1, changedLines: 1, correctionBudget: 1, action: "created", lensesRequired: false, riskReasons: [], raw: {} };
		},
	} as unknown as NativeReviewCli;

	const result = await __testing.executeReviewControllerOperation(
		{ operation: "start", input: JSON.stringify({ mode: "ordinary", ...selection }) },
		cwd, native, undefined, candidateViews,
	);

	assert.equal(result.operation, "start");
	assert.deepEqual(requests, [
		{ cwd, agent: "pi", ...selection },
		{ cwd, agent: "pi", baseRef, committedOnly: true, ...selection },
	]);
	assert.equal(creation.mock.callCount(), 1);
	assert.equal(creation.mock.calls[0]!.arguments[0].baseRef, baseRef, "the candidate view adopts the offered base");
	assert.equal(startCalls, 1, "native START is reached exactly once without drift");
});

test("ordinary START adopts a provider-offered base tree without treating it as caller input", async (t) => {
	const cwd = repository(t);
	execFileSync("git", ["add", "tracked.txt"], { cwd });
	execFileSync("git", ["-c", "user.name=Routing Test", "-c", "user.email=routing@example.invalid", "commit", "-m", "candidate"], { cwd });
	const baseCommit = execFileSync("git", ["rev-parse", "HEAD~1"], { cwd, encoding: "utf8" }).trim();
	const baseTree = execFileSync("git", ["rev-parse", `${baseCommit}^{tree}`], { cwd, encoding: "utf8" }).trim();
	const offered = startStatus(cwd);
	offered.nextTransition = {
		kind: "execute", reasonCode: "start_required",
		execute: { operation: "review.start", arguments: [
			{ name: "target", value: offered.targetIdentity, token: `--target=${offered.targetIdentity}` },
			{ name: "projection", value: "workspace", token: "--projection=workspace" },
			{ name: "base-ref", value: baseTree, token: `--base-ref=${baseTree}` },
			{ name: "committed-only", value: "true", token: "--committed-only=true" },
			{ name: "agent", value: "pi", token: "--agent=pi" },
		], preconditions: [], binding: {} },
	} as unknown as ReviewStatusV3["nextTransition"];
	const adopted = startStatus(cwd, baseCommit);
	const requests: Array<Record<string, unknown>> = [];
	const starts: Array<Record<string, unknown>> = [];
	const native = {
		targetStatus: async (request: Record<string, unknown>) => {
			requests.push(request);
			return requests.length === 1 ? offered : adopted;
		},
		start: async (request: Record<string, unknown>) => {
			starts.push(request);
			return { lineageId: "tree-offer-started", state: "reviewing", riskLevel: "low", selectedLenses: [], changedFiles: 1, changedLines: 1, correctionBudget: 1, action: "created", lensesRequired: false, riskReasons: [], raw: {} };
		},
	} as unknown as NativeReviewCli;
	const views = new CandidateViewRegistry();
	t.after(() => views.cleanupAll());
	const result = await __testing.executeReviewControllerOperation({ operation: "start", input: JSON.stringify({ mode: "ordinary" }) }, cwd, native, undefined, views);
	assert.equal(result.operation, "start");
	assert.equal(requests.length, 2, "provider-offered tree requires a second bound STATUS");
	assert.equal(requests[1]!.baseRef, baseTree, "transport preserves the offered tree selector");
	assert.equal(starts.length, 1);
	assert.equal(starts[0]!.baseRef, baseTree, "native START receives the provider's original tree selector");
	assert.equal(starts[0]!.targetIdentity, adopted.targetIdentity);
	for (const input of [undefined, { baseRef: baseCommit, committedOnly: true }, undefined]) {
		const before = requests.length;
		const next = await __testing.executeReviewControllerOperation({ operation: "status", lineageId: "tree-offer-started", ...(input === undefined ? {} : { input: JSON.stringify(input) }) }, cwd, native, undefined, views);
		assert.equal(next.operation, "status");
		assert.equal(requests.length, before + 1);
		assert.equal(requests.at(-1)!.baseRef, input?.baseRef ?? baseTree, "selectorless STATUS must replay the provider tree; explicit caller commit wins only for its call");
		assert.equal(requests.at(-1)!.lineageId, "tree-offer-started");
	}
});

test("facade STATUS hydrates an ordinary staged-index reviewer candidate without treating its base tree as an offered range", async (t) => {
	const cwd = repository(t);
	const baseTree = execFileSync("git", ["rev-parse", "HEAD^{tree}"], { cwd, encoding: "utf8" }).trim();
	writeFileSync(join(cwd, "tracked.txt"), "staged index candidate\n");
	execFileSync("git", ["add", "tracked.txt"], { cwd });
	const stagedTree = execFileSync("git", ["write-tree"], { cwd, encoding: "utf8" }).trim();
	const lineageId = "staged-index-hydration";
	const target = status(lineageId);
	target.projection = { ...target.projection, projection: "staged", baseTree, initialReviewTree: stagedTree, currentCandidateTree: stagedTree, paths: ["tracked.txt"] };
	const views = new CandidateViewRegistry();
	t.after(() => views.cleanupAll());
	const native = { targetStatus: async () => target } as unknown as NativeReviewCli;
	await __testing.executeReviewControllerOperation({ operation: "status", lineageId }, cwd, native, undefined, views);
	const restored = views.resolveCurrentForLens("review-risk", cwd);
	assert.equal(restored.baseTree, baseTree);
	assert.equal(restored.candidateTree, stagedTree);
	assert.equal(restored.committedOnly, false);
	assert.equal(views.resolveProjection(lineageId, cwd).providerBaseTree, undefined);
});

test("fresh facade STATUS hydrates a historical commit-backed range without granting provider-tree provenance", async (t) => {
	const cwd = repository(t);
	const baseCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).trim();
	const baseTree = execFileSync("git", ["rev-parse", "HEAD^{tree}"], { cwd, encoding: "utf8" }).trim();
	writeFileSync(join(cwd, "tracked.txt"), "committed candidate\n");
	execFileSync("git", ["add", "tracked.txt"], { cwd });
	execFileSync("git", ["-c", "user.name=Routing Test", "-c", "user.email=routing@example.invalid", "commit", "-m", "candidate"], { cwd });
	const currentTree = execFileSync("git", ["rev-parse", "HEAD^{tree}"], { cwd, encoding: "utf8" }).trim();
	const historical = status("historical-commit-range");
	historical.projection = { ...historical.projection, projection: "staged", baseTree, initialReviewTree: currentTree, currentCandidateTree: currentTree, paths: ["tracked.txt"] };
	const views = new CandidateViewRegistry();
	t.after(() => views.cleanupAll());
	await __testing.executeReviewControllerOperation({ operation: "status", lineageId: "historical-commit-range" }, cwd, { targetStatus: async () => historical } as unknown as NativeReviewCli, undefined, views);
	const restored = views.resolveCurrentForLens("review-risk", cwd);
	assert.equal(restored.baseCommit, baseCommit);
	assert.equal(restored.baseTree, baseTree);
	assert.equal(restored.candidateTree, currentTree);
	assert.equal(restored.committedOnly, true);
	assert.equal(views.resolveProjection("historical-commit-range", cwd).providerBaseTree, undefined);
});

test("facade STATUS refuses an unreachable base tree and a false staged-index kind", async (t) => {
	const cwd = repository(t);
	const currentTree = execFileSync("git", ["rev-parse", "HEAD^{tree}"], { cwd, encoding: "utf8" }).trim();
	const unreachableTree = execFileSync("git", ["mktree"], { cwd, input: "", encoding: "utf8" }).trim();
	assert.notEqual(unreachableTree, currentTree);
	const unknown = status("unprovable-tree");
	unknown.projection = { ...unknown.projection, projection: "staged", baseTree: unreachableTree, initialReviewTree: currentTree, currentCandidateTree: currentTree, paths: ["tracked.txt"] };
	const views = new CandidateViewRegistry();
	t.after(() => views.cleanupAll());
	await __testing.executeReviewControllerOperation({ operation: "status", lineageId: "unprovable-tree" }, cwd, { targetStatus: async () => unknown } as unknown as NativeReviewCli, undefined, views);
	assert.equal(views.hasProjection("unprovable-tree", cwd), false);
	assert.throws(() => views.resolveCurrentForLens("review-risk", cwd), (error: unknown) => error instanceof CandidateViewError && error.reason === "current-binding-hydration-failed");

	writeFileSync(join(cwd, "tracked.txt"), "staged index candidate\n");
	execFileSync("git", ["add", "tracked.txt"], { cwd });
	const stagedTree = execFileSync("git", ["write-tree"], { cwd, encoding: "utf8" }).trim();
	writeFileSync(join(cwd, "tracked.txt"), "uncommitted workspace content\n");
	const falseKind = status("false-staged-index");
	falseKind.projection = { ...falseKind.projection, projection: "staged", baseTree: currentTree, initialReviewTree: stagedTree, currentCandidateTree: stagedTree, paths: ["tracked.txt"] };
	const otherViews = new CandidateViewRegistry();
	t.after(() => otherViews.cleanupAll());
	await __testing.executeReviewControllerOperation({ operation: "status", lineageId: "false-staged-index" }, cwd, { targetStatus: async () => falseKind } as unknown as NativeReviewCli, undefined, otherViews);
	assert.equal(otherViews.hasProjection("false-staged-index", cwd), false);
	assert.throws(() => otherViews.resolveCurrentForLens("review-risk", cwd), (error: unknown) => error instanceof CandidateViewError && error.reason === "current-binding-hydration-failed" && error.message.includes("candidate-view-invalid"));
});

test("provider tree adoption refuses drifted targets, malformed offers and explicit caller trees", async (t) => {
	const cwd = repository(t);
	execFileSync("git", ["add", "tracked.txt"], { cwd });
	execFileSync("git", ["-c", "user.name=Routing Test", "-c", "user.email=routing@example.invalid", "commit", "-m", "candidate"], { cwd });
	const baseCommit = execFileSync("git", ["rev-parse", "HEAD~1"], { cwd, encoding: "utf8" }).trim();
	const baseTree = execFileSync("git", ["rev-parse", `${baseCommit}^{tree}`], { cwd, encoding: "utf8" }).trim();
	const adopted = startStatus(cwd, baseCommit);
	const offered = startStatus(cwd);
	offered.nextTransition = { kind: "execute", reasonCode: "start_required", execute: { operation: "review.start", arguments: [{ name: "base-ref", value: baseTree }, { name: "committed-only", value: "true" }], preconditions: [], binding: {} } } as unknown as ReviewStatusV3["nextTransition"];
	const drifted = startStatus(cwd);
	const malformed = startStatus(cwd);
	malformed.nextTransition = { kind: "execute", reasonCode: "start_required", execute: { operation: "review.start", arguments: [{ name: "base-ref", value: baseTree }, { name: "base-ref", value: baseTree }, { name: "committed-only", value: "true" }], preconditions: [], binding: {} } } as unknown as ReviewStatusV3["nextTransition"];
	const malformedExtra = startStatus(cwd);
	malformedExtra.nextTransition = { kind: "execute", reasonCode: "start_required", execute: { operation: "review.start", arguments: [
		{ name: "agent", value: "pi" }, { name: "base-ref", value: baseTree, token: `--base-ref=${baseTree}` },
		{ name: "committed-only", value: "true", token: "--committed-only=true" }, { name: "committed-only", value: "false" },
	], preconditions: [], binding: {} } } as unknown as ReviewStatusV3["nextTransition"];
	const malformedToken = startStatus(cwd);
	malformedToken.nextTransition = { kind: "execute", reasonCode: "start_required", execute: { operation: "review.start", arguments: [
		{ name: "agent", value: "pi" }, { name: "base-ref", value: baseTree, token: "--base-ref=HEAD" },
		{ name: "committed-only", value: "true", token: "--committed-only=true" },
	], preconditions: [], binding: {} } } as unknown as ReviewStatusV3["nextTransition"];
	const blob = execFileSync("git", ["rev-parse", "HEAD:tracked.txt"], { cwd, encoding: "utf8" }).trim();
	const wrongType = startStatus(cwd);
	wrongType.nextTransition = { kind: "execute", reasonCode: "start_required", execute: { operation: "review.start", arguments: [{ name: "base-ref", value: blob }, { name: "committed-only", value: "true" }], preconditions: [], binding: {} } } as unknown as ReviewStatusV3["nextTransition"];
	for (const scenario of [
		{ name: "changed tree target", first: offered, second: drifted, expectedReads: 2 },
		{ name: "malformed duplicate offer", first: malformed, second: adopted, expectedReads: 1 },
		{ name: "conflicting selector among unrelated arguments", first: malformedExtra, second: adopted, expectedReads: 1 },
		{ name: "selector token disagrees with value", first: malformedToken, second: adopted, expectedReads: 1 },
		{ name: "wrong object type", first: wrongType, second: adopted, expectedReads: 2 },
	]) {
		let reads = 0, starts = 0;
		const views = new CandidateViewRegistry();
		t.after(() => views.cleanupAll());
		const native = { targetStatus: async () => (++reads === 1 ? scenario.first : scenario.second), start: async () => { starts++; throw new Error("native START must not run"); } } as unknown as NativeReviewCli;
		const result = await __testing.executeReviewControllerOperation({ operation: "start", input: JSON.stringify({ mode: "ordinary" }) }, cwd, native, undefined, views);
		assert.equal(reads, scenario.expectedReads, scenario.name);
		assert.equal(starts, 0, scenario.name);
		assert.equal(result.status, "blocked", scenario.name);
	}
	let reads = 0, starts = 0;
	const native = { targetStatus: async () => { reads++; return offered; }, start: async () => { starts++; throw new Error("native START must not run"); } } as unknown as NativeReviewCli;
	const rejected = await __testing.executeReviewControllerOperation({ operation: "start", input: JSON.stringify({ mode: "ordinary", baseRef: baseTree, committedOnly: true }) }, cwd, native);
	assert.equal(rejected.outcome, "native-start-base-ref-unresolvable");
	assert.equal(reads, 0);
	assert.equal(starts, 0);
});

test("ordinary START preserves sanitized foreign diagnostics through one ambiguous reconciliation", async (t) => {
	const cwd = repository(t);
	const target = startStatus(cwd);
	let targetCalls = 0;
	let startCalls = 0;
	const native = {
		targetStatus: async () => {
			targetCalls += 1;
			return target;
		},
		start: async () => {
			startCalls += 1;
			throw {
				name: "NativeReviewCliError",
				code: NATIVE_REVIEW_ERROR_CODE.NON_ZERO,
				mutationOutcome: "unknown",
				nextAction: "review.status",
				diagnostics: {
					operation: "review/start",
					error_code: NATIVE_REVIEW_ERROR_CODE.NON_ZERO,
					exit_code: 1,
					timed_out: false,
					output_limit_exceeded: false,
					stderr: "token=secret",
				},
			};
		},
	} as unknown as NativeReviewCli;

	const result = await __testing.executeReviewControllerOperation({ operation: "start", input: JSON.stringify({ mode: "ordinary" }) }, cwd, native);
	assert.equal(result.outcome, "native-mutation-status-reconciled");
	assert.equal(result.mutation_outcome, "unknown");
	assert.deepEqual(result.diagnostics, {
		operation: "review/start",
		error_code: NATIVE_REVIEW_ERROR_CODE.NON_ZERO,
		exit_code: 1,
		timed_out: false,
		output_limit_exceeded: false,
		stderr: "token=[REDACTED]",
	});
	assert.match(String(result.required_status_action), /Run target-scoped review\.status/);
	assert.equal(result.next_action, "start");
	assert.equal(targetCalls, 2, "START failure reconciles STATUS exactly once");
	assert.equal(startCalls, 1, "reconciliation never replays START");
});

test("ambiguous START reconciliation preserves the provider-selected recovery directive", async (t) => {
	const cwd = repository(t), recoveryStatus = status("recovery-lineage");
	recoveryStatus.action = "recover";
	recoveryStatus.actionDisposition = "escalated";
	recoveryStatus.nextTransition = { kind: "stop", reasonCode: "manual_intervention_required" };
	let targetCalls = 0, startCalls = 0;
	const native = {
		targetStatus: async () => {
			targetCalls += 1;
			return targetCalls === 1 ? startStatus(cwd) : recoveryStatus;
		},
		start: async () => {
			startCalls += 1;
			throw new NativeReviewCliError(NATIVE_REVIEW_ERROR_CODE.NON_ZERO, "review/start", true, true, "unknown mutation");
		},
	} as unknown as NativeReviewCli;

	const result = await __testing.executeReviewControllerOperation({ operation: "start", input: JSON.stringify({ mode: "ordinary" }) }, cwd, native);
	assert.equal(result.outcome, "native-mutation-status-reconciled");
	assert.equal(result.mutation_outcome, "unknown");
	assert.equal(result.next_action, "recover-with-provider-disposition");
	assert.equal(result.required_status_action, "Use only the provider-selected recovery disposition; do not substitute scope_changed, invalidated, or escalated.");
	assert.equal(targetCalls, 2, "START failure reconciles STATUS exactly once");
	assert.equal(startCalls, 1, "reconciliation never replays START");
});

for (const statusSchema of ["gentle-ai.review-integration.status/v6", "gentle-ai.review-integration.status/v7"]) test(`pre-lineage intended-untracked selection revalidates and starts at an explicit workspace root (${statusSchema})`, async (t) => {
	const cwd = realpathSync(repository(t)), sessionCwd = repository(t), eligible = "selected.md";
	writeFileSync(join(cwd, eligible), "selected\n");
	const initialTarget = startStatus(cwd), target = startStatus(cwd, undefined, [eligible]);
	const selection: ReviewCollectInputV3 = {
		name: "intended_untracked_selection", schema: "gentle-ai.review-intended-untracked-selection/v1", captureOperation: "external.select_intended_untracked",
		arguments: [
			{ name: "target_identity", value: SHA }, { name: "projection", value: "workspace" },
			{ name: "base_tree", value: initialTarget.projection.baseTree }, { name: "candidate_tree", value: initialTarget.projection.currentCandidateTree },
			{ name: "eligible_paths_json", value: JSON.stringify([eligible]) }, { name: "expected_untracked_inventory", value: SHA },
		],
		submission: { operationToken: "status", argumentTokens: ["--contract=gentle-ai.review-integration/v2", "--next-transition=true", "--agent=pi", "--projection=workspace", "--intended-untracked-selection={{value}}"], values: [{ slot: "intended_untracked_selection", domain: "schema_bound_json", schema: "gentle-ai.review-intended-untracked-selection/v1", substitutionLocation: 4 }] },
	};
	const initial = { ...initialTarget, nextTransition: { kind: "collect", reasonCode: "intended_untracked_selection_required", collect: { inputs: [selection] } }, raw: { schema: statusSchema } } as ReviewStatusV3;
	const requests: Array<Record<string, unknown>> = [], starts: Array<Record<string, unknown>> = [], retained = new Map();
	const native = {
		reviewMode: async () => ({ operation: "status", scope: "clone", status: { global: "on", cloneLocal: "on", effective: "on", source: "clone_local" } }),
		targetStatus: async (request: Record<string, unknown>) => { requests.push(request); return "intendedUntrackedSelection" in request ? target : initial; },
		start: async (request: Record<string, unknown>) => { assert.equal(retained.size, 0); starts.push(request); return { lineageId: "selected", state: "reviewing", riskLevel: "low", selectedLenses: [], changedFiles: 1, changedLines: 1, correctionBudget: 1, action: "created", lensesRequired: false, riskReasons: [], raw: {} }; },
	} as unknown as NativeReviewCli;
	const listed = await __testing.executeReviewControllerOperation({ operation: "status", workspaceRoot: cwd }, sessionCwd, native, undefined, undefined, undefined, retained);
	const selectionBinding = listed.selectionBinding as string;
	assert.equal(typeof selectionBinding, "string");
	const selectedResult = await __testing.executeReviewControllerOperation({ operation: "select-intended-untracked", selectionBinding, intendedUntracked: [eligible], workspaceRoot: cwd } as never, sessionCwd, native, undefined, undefined, undefined, retained);
	assert.equal(starts.length, 1, JSON.stringify(selectedResult));
	assert.deepEqual(requests.map((request) => request.cwd), [cwd, cwd, cwd]);
	assert.equal(starts[0]!.cwd, cwd);
	assert.deepEqual(starts[0]!.intendedUntrackedSelection, { argumentTokens: selection.submission!.argumentTokens, value: JSON.stringify({ schema: "gentle-ai.review-intended-untracked-selection/v1", untracked_scope: "select", expected_untracked_inventory: SHA, intended_untracked: [eligible] }) });
	// gentle-pi#941: every refusal named its own check, so a caller holding
	// provider-issued bytes can tell a stale binding from an ineligible path
	// instead of retrying the same call.
	for (const { reason, field, ...invalid } of [
		{ selectionBinding: selectionBinding.replace(eligible, "docs/stale.md"), intendedUntracked: [eligible], reason: "binding-mismatch" },
		{ selectionBinding, intendedUntracked: [eligible, eligible], reason: "untracked-selection-invalid" },
		{ selectionBinding, intendedUntracked: ["docs/unknown.md"], reason: "path-not-eligible", field: "docs/unknown.md" },
	] as ReadonlyArray<{ reason: string; field?: string; selectionBinding: string; intendedUntracked: readonly string[] }>) {
		const rejection = await __testing.executeReviewControllerOperation({ operation: "select-intended-untracked", ...invalid } as never, cwd, native, undefined, undefined, undefined, retained);
		assert.equal(rejection.status, "blocked", JSON.stringify(invalid));
		assert.equal(rejection.outcome, "intended-untracked-selection-binding-rejected", JSON.stringify(invalid));
		assert.equal(rejection.reason, reason, JSON.stringify(rejection));
		assert.equal(rejection.field, field, JSON.stringify(rejection));
		assert.equal(rejection.mutation_performed, false, JSON.stringify(invalid));
		assert.equal(rejection.mutation_outcome, "none", JSON.stringify(invalid));
	}
	await assert.rejects(() => __testing.executeReviewControllerOperation({ operation: "select-intended-untracked", selectionBinding, intendedUntracked: [eligible], input: "{}" } as never, cwd, native, undefined, undefined, undefined, retained), /exactly selectionBinding/);
	assert.equal(starts.length, 1);
	assert.equal(requests.every((request) => !("lineageId" in request)), true);
});

// gentle-pi#941: a selection refused because the live status moved names the field
// that moved, and an empty selection -- the only honest answer when the candidate
// touches no untracked file -- is accepted rather than refused.
for (const scenario of [
	{ name: "target_identity", moved: (status: ReviewStatusV3) => ({ ...status, targetIdentity: `sha256:${"d".repeat(64)}` }) },
	{ name: "candidate_tree", moved: (status: ReviewStatusV3) => ({ ...status, projection: { ...status.projection, currentCandidateTree: "e".repeat(40) } }) },
]) test(`a moved ${scenario.name} refuses the selection by name rather than opaquely`, async (t) => {
	const cwd = realpathSync(repository(t)), eligible = "selected.md";
	writeFileSync(join(cwd, eligible), "selected\n");
	const initialTarget = startStatus(cwd, undefined, [eligible]);
	const selection = intendedUntrackedSelection(initialTarget, [eligible]);
	const initial = { ...initialTarget, nextTransition: { kind: "collect", reasonCode: "intended_untracked_selection_required", collect: { inputs: [selection] } }, raw: { schema: "gentle-ai.review-integration.status/v7" } } as ReviewStatusV3;
	let statusCalls = 0;
	const starts: Array<Record<string, unknown>> = [], retained = new Map();
	const native = {
		reviewMode: async () => ({ operation: "status", scope: "clone", status: { global: "on", cloneLocal: "on", effective: "on", source: "clone_local" } }),
		// The binding is issued against the first status and revalidated against
		// the second, which is where a real repository drifts under the caller.
		targetStatus: async () => (++statusCalls === 1 ? initial : scenario.moved(initial)),
		start: async (request: Record<string, unknown>) => { starts.push(request); return { lineageId: "unreachable", state: "reviewing", riskLevel: "low", selectedLenses: [], changedFiles: 1, changedLines: 1, correctionBudget: 1, action: "created", lensesRequired: false, riskReasons: [], raw: {} }; },
	} as unknown as NativeReviewCli;
	const listed = await __testing.executeReviewControllerOperation({ operation: "status", workspaceRoot: cwd }, cwd, native, undefined, undefined, undefined, retained);
	const rejection = await __testing.executeReviewControllerOperation({ operation: "select-intended-untracked", selectionBinding: listed.selectionBinding as string, intendedUntracked: [eligible], workspaceRoot: cwd } as never, cwd, native, undefined, undefined, undefined, retained);
	assert.equal(rejection.outcome, "intended-untracked-selection-binding-rejected", JSON.stringify(rejection));
	assert.equal(rejection.reason, "status-field-mismatch", JSON.stringify(rejection));
	assert.equal(rejection.field, scenario.name, JSON.stringify(rejection));
	assert.equal(starts.length, 0);
});

// The reporter's own case in gentle-pi#941: the candidate touches only tracked
// files while the repository carries an unrelated untracked inventory, so the
// only honest selection is the empty one. It must start, not be refused.
test("an empty intended-untracked selection excludes every eligible path and starts", async (t) => {
	const cwd = realpathSync(repository(t)), sessionCwd = repository(t);
	writeFileSync(join(cwd, "qa screenshot 1.png"), "noise\n");
	writeFileSync(join(cwd, "mcp.log"), "noise\n");
	const initialTarget = startStatus(cwd), target = startStatus(cwd);
	const selection = intendedUntrackedSelection(initialTarget, ["qa screenshot 1.png", "mcp.log"]);
	const initial = { ...initialTarget, nextTransition: { kind: "collect", reasonCode: "intended_untracked_selection_required", collect: { inputs: [selection] } }, raw: { schema: "gentle-ai.review-integration.status/v7" } } as ReviewStatusV3;
	const starts: Array<Record<string, unknown>> = [], retained = new Map();
	const native = {
		reviewMode: async () => ({ operation: "status", scope: "clone", status: { global: "on", cloneLocal: "on", effective: "on", source: "clone_local" } }),
		targetStatus: async (request: Record<string, unknown>) => ("intendedUntrackedSelection" in request ? target : initial),
		start: async (request: Record<string, unknown>) => { starts.push(request); return { lineageId: "excluded", state: "reviewing", riskLevel: "low", selectedLenses: [], changedFiles: 1, changedLines: 1, correctionBudget: 1, action: "created", lensesRequired: false, riskReasons: [], raw: {} }; },
	} as unknown as NativeReviewCli;
	const listed = await __testing.executeReviewControllerOperation({ operation: "status", workspaceRoot: cwd }, sessionCwd, native, undefined, undefined, undefined, retained);
	const result = await __testing.executeReviewControllerOperation({ operation: "select-intended-untracked", selectionBinding: listed.selectionBinding as string, intendedUntracked: [], workspaceRoot: cwd } as never, sessionCwd, native, undefined, undefined, undefined, retained);
	assert.equal(starts.length, 1, JSON.stringify(result));
	// EXCLUDE, with an empty selection: nothing untracked joins the candidate.
	assert.deepEqual(starts[0]!.intendedUntrackedSelection, { argumentTokens: selection.submission!.argumentTokens, value: JSON.stringify({ schema: "gentle-ai.review-intended-untracked-selection/v1", untracked_scope: "exclude", expected_untracked_inventory: SHA, intended_untracked: [] }) });
	assert.equal(result.reason, undefined, JSON.stringify(result));
});

function intendedUntrackedSelection(status: ReviewStatusV3, eligible: readonly string[]): ReviewCollectInputV3 {
	return {
		name: "intended_untracked_selection", schema: "gentle-ai.review-intended-untracked-selection/v1", captureOperation: "external.select_intended_untracked",
		arguments: [
			{ name: "target_identity", value: SHA }, { name: "projection", value: "workspace" },
			{ name: "base_tree", value: status.projection.baseTree }, { name: "candidate_tree", value: status.projection.currentCandidateTree },
			{ name: "eligible_paths_json", value: JSON.stringify([...eligible]) }, { name: "expected_untracked_inventory", value: SHA },
		],
		submission: { operationToken: "status", argumentTokens: ["--contract=gentle-ai.review-integration/v2", "--next-transition=true", "--agent=pi", "--projection=workspace", "--intended-untracked-selection={{value}}"], values: [{ slot: "intended_untracked_selection", domain: "schema_bound_json", schema: "gentle-ai.review-intended-untracked-selection/v1", substitutionLocation: 4 }] },
	} as unknown as ReviewCollectInputV3;
}

test("committed-range inspect stop carries its binding selector into selection STATUS and START, rejecting a mismatched binding", async (t) => {
	const { cwd, eligible, selection } = untrackedStopFixture(t);
	const baseRef = execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).trim();
	const initialTarget = startStatus(cwd, baseRef), target = startStatus(cwd, baseRef, [eligible]);
	const boundSelection = { ...selection, arguments: selection.arguments.map((arg) => arg.name === "base_tree" ? { ...arg, value: initialTarget.projection.baseTree } : arg.name === "candidate_tree" ? { ...arg, value: initialTarget.projection.currentCandidateTree } : arg) };
	const initial = { ...initialTarget, nextTransition: { kind: "collect", reasonCode: "intended_untracked_selection_required", collect: { inputs: [boundSelection] } }, raw: { schema: "gentle-ai.review-integration.status/v7" } } as ReviewStatusV3;
	const requests: Array<Record<string, unknown>> = [], starts: Array<Record<string, unknown>> = [], retained = new Map();
	const native = {
		targetStatus: async (request: Record<string, unknown>) => { requests.push(request); return "intendedUntrackedSelection" in request ? target : initial; },
		start: async (request: Record<string, unknown>) => { starts.push(request); return { lineageId: "review-selected", state: "reviewing", riskLevel: "low", selectedLenses: [], changedFiles: 1, changedLines: 1, correctionBudget: 1, action: "created", lensesRequired: false, riskReasons: [], raw: {} }; },
	} as unknown as NativeReviewCli;
	const inspected = await __testing.executeReviewControllerOperation({ operation: "inspect", input: JSON.stringify({ baseRef: "HEAD", committedOnly: true }) }, cwd, native, undefined, undefined, undefined, retained);
	assert.equal(typeof inspected.selectionBinding, "string");
	assert.equal(retained.has(`${cwd}\u0000`), true, "plain inspect stop retains its selector");
	const mismatch = await __testing.executeReviewControllerOperation({ operation: "select-intended-untracked", selectionBinding: (inspected.selectionBinding as string).replace(eligible, "other.md"), intendedUntracked: [eligible] }, cwd, native, undefined, undefined, undefined, retained);
	assert.equal(mismatch.outcome, "intended-untracked-selection-binding-rejected");
	assert.equal(mismatch.reason, "binding-mismatch");
	assert.equal(requests.length, 1, "mismatched binding must not request another STATUS");
	assert.equal(starts.length, 0);
	const selected = await __testing.executeReviewControllerOperation({ operation: "select-intended-untracked", selectionBinding: inspected.selectionBinding, intendedUntracked: [eligible] }, cwd, native, undefined, undefined, undefined, retained);
	assert.equal(selected.operation, "select-intended-untracked");
	assert.equal(starts.length, 1, JSON.stringify(selected));
	assert.equal(requests.length, 3);
	for (const request of requests) { assert.equal(request.baseRef, baseRef); assert.equal(request.committedOnly, true); }
	assert.equal(starts[0]!.baseRef, baseRef);
	assert.equal(starts[0]!.committedOnly, true);
});

test("committed-range selection rejects target-identity drift before START", async (t) => {
	const { cwd, eligible, selection } = untrackedStopFixture(t);
	const baseRef = execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).trim();
	const initialTarget = startStatus(cwd, baseRef);
	const boundSelection = { ...selection, arguments: selection.arguments.map((arg) => arg.name === "base_tree" ? { ...arg, value: initialTarget.projection.baseTree } : arg.name === "candidate_tree" ? { ...arg, value: initialTarget.projection.currentCandidateTree } : arg) };
	const initial = { ...initialTarget, nextTransition: { kind: "collect", reasonCode: "intended_untracked_selection_required", collect: { inputs: [boundSelection] } }, raw: { schema: "gentle-ai.review-integration.status/v7" } } as ReviewStatusV3;
	const changed = { ...initial, targetIdentity: `sha256:${"d".repeat(64)}` } as ReviewStatusV3;
	const requests: Array<Record<string, unknown>> = [];
	let starts = 0;
	const retained = new Map();
	const native = {
		targetStatus: async (request: Record<string, unknown>) => { requests.push(request); return requests.length === 1 ? initial : changed; },
		start: async () => { starts++; throw new Error("START must not run for a changed target"); },
	} as unknown as NativeReviewCli;
	const inspected = await __testing.executeReviewControllerOperation({ operation: "inspect", input: JSON.stringify({ baseRef: "HEAD", committedOnly: true }) }, cwd, native, undefined, undefined, undefined, retained);
	assert.equal(typeof inspected.selectionBinding, "string");
	const rejected = await __testing.executeReviewControllerOperation({ operation: "select-intended-untracked", selectionBinding: inspected.selectionBinding, intendedUntracked: [eligible] }, cwd, native, undefined, undefined, undefined, retained);
	assert.equal(rejected.status, "blocked");
	assert.equal(rejected.outcome, "intended-untracked-selection-binding-rejected");
	assert.equal(rejected.reason, "status-field-mismatch");
	assert.equal(rejected.field, "target_identity");
	assert.equal(rejected.mutation_performed, false);
	assert.equal(rejected.mutation_outcome, "none");
	assert.equal(requests.length, 2);
	assert.equal(requests[1]!.baseRef, baseRef);
	assert.equal(requests[1]!.committedOnly, true);
	assert.equal(starts, 0);
});

test("#6221 registered controller resolves bound intended-untracked selection as STATUS, without START or RECOVER", async (t) => {
	const cwd = realpathSync(repository(t)), otherRoot = realpathSync(repository(t));
	const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
	const lineageId = "review-6221", baseRef = git("rev-parse", "HEAD"), namedBase = "refs/heads/main";
	const bound = status(lineageId, [], "escalated");
	bound.projection.kind = "base-diff";
	bound.projection.baseTree = git("rev-parse", "HEAD^{tree}");
	bound.raw = { schema: "gentle-ai.review-integration.status/v9" };
	const eligible = "unrelated.md";
	const input = intendedUntrackedSelection(bound, [eligible]);
	const argumentTokens = ["--contract=gentle-ai.review-integration/v2", "--next-transition=true", "--agent=pi", `--lineage=${lineageId}`, `--base-ref=${bound.projection.baseTree}`, "--committed-only=true", "--intended-untracked-selection={{value}}"];
	const submission = { ...input.submission!, argumentTokens, values: [{ ...input.submission!.values[0]!, substitutionLocation: 6 }] };
	bound.nextTransition = { kind: "collect", reasonCode: "intended_untracked_selection_required", collect: { inputs: [{ ...input, submission }] } };
	const recovery: ReviewStatusV3 = {
		...bound, action: "recover", actionDisposition: "escalated",
		nextTransition: { kind: "execute", reasonCode: "escalation_recovery_available", execute: { operation: "review.recover", arguments: [], preconditions: [], binding: { lineageId, targetIdentity: SHA, revision: SHA } } },
		raw: { ...bound.raw, authority: { lineage_id: lineageId, revision: SHA, state: "escalated" }, next_transition: { kind: "execute", execute: { operation: "review.recover" } } },
	};
	const requests: Array<Record<string, unknown>> = [], mutations: string[] = [];
	let reread: ReviewStatusV3 = bound;
	let ambient: ReviewStatusV3 = { ...bound, authority: undefined, applicability: "unrelated", nextTransition: undefined };
	const native = {
		targetStatus: async (request: Record<string, unknown>) => {
			requests.push(request);
			if (request.intendedUntrackedSelection !== undefined) return recovery;
			return request.lineageId === lineageId ? reread : ambient;
		},
		start: async () => { mutations.push("START"); throw new Error("unexpected START"); },
		recover: async () => { mutations.push("RECOVER"); throw new Error("unexpected RECOVER"); },
	} as unknown as NativeReviewCli;
	const { controller } = reviewRuntime(native, new CandidateViewRegistry());
	const context = reviewContext(cwd);
	const run = async (parameters: Record<string, unknown>) => (await controller.execute("6221", parameters, undefined, undefined, context)).details as Record<string, unknown>;
	const statusParameters = { operation: "status", lineageId, workspaceRoot: cwd, input: JSON.stringify({ baseRef, committedOnly: true }) };
	const withBase = (ref: string) => ({ ...statusParameters, input: JSON.stringify({ baseRef: ref, committedOnly: true }) });
	const offered = await run(withBase(namedBase));
	assert.equal(typeof offered.selectionBinding, "string");
	const choose = { operation: "select-intended-untracked", selectionBinding: offered.selectionBinding as string, intendedUntracked: [eligible], workspaceRoot: cwd };
	const selector = { cwd, agent: "pi", lineageId, baseRef: namedBase, committedOnly: true };
	await t.test("equivalent STATUS selectors preserve the exact binding, but another commit does not", async () => {
		const equivalent = await run(statusParameters);
		assert.equal(equivalent.selectionBinding, offered.selectionBinding, JSON.stringify(equivalent));
		// A different commit with the same tree is not an alias of the offered selector.
		const otherCommit = git("-c", "user.name=Routing Test", "-c", "user.email=routing@example.invalid", "commit-tree", bound.projection.baseTree, "-p", baseRef, "-m", "different base");
		const conflict = await run(withBase(otherCommit));
		assert.deepEqual([conflict.outcome, conflict.reason, conflict.mutation_performed, conflict.mutation_outcome], ["capture-route-registration-rejected", "selector-mismatch", false, "none"]);
	});
	const previous = requests.length;
	const selected = await run(choose);
	assert.equal(selected.provider_action, "recover", JSON.stringify(selected));
	assert.deepEqual(requests.slice(previous), [selector, { ...selector, intendedUntrackedSelection: {
		boundStatus: true, argumentTokens, value: JSON.stringify({ schema: input.schema, untracked_scope: "select", expected_untracked_inventory: SHA, intended_untracked: [eligible] }),
	} }]);
	assert.equal(selected.operation, choose.operation);
	assert.equal(selected.status, "blocked");
	assert.equal(selected.next_action, "recover-with-provider-disposition");
	assert.deepEqual(selected.result, recovery.raw);
	assert.deepEqual(mutations, []);

	await run(withBase(namedBase)); // Obtain a current offer before exercising refusals.
	const offset = requests.length;
	const assertRefused = (result: Record<string, unknown>, reason: string) => {
		assert.equal(result.outcome, "intended-untracked-selection-binding-rejected", JSON.stringify(result));
		assert.equal(result.reason, reason);
		assert.equal(result.status, "blocked");
		assert.equal(result.mutation_performed, false);
		assert.equal(result.mutation_outcome, "none");
	};
	assertRefused(await run({ ...choose, workspaceRoot: otherRoot }), "binding-mismatch");
	assert.deepEqual(requests.slice(offset), []);
	assertRefused(await run({ ...choose, selectionBinding: choose.selectionBinding.replace(lineageId, "review-tampered") }), "selection-input-absent");
	assert.deepEqual(requests.slice(offset), [{ cwd, agent: "pi" }]);
	await assert.rejects(() => run({ ...choose, lineageId: "review-tampered" }), /exactly selectionBinding/);
	reread = { ...bound, authority: { ...bound.authority!, lineageId: "review-other" } };
	assertRefused(await run(choose), "binding-mismatch");
	reread = { ...bound, targetIdentity: `sha256:${"d".repeat(64)}` };
	const stale = await run(choose);
	assertRefused(stale, "status-field-mismatch");
	assert.equal(stale.field, "target_identity");
	assert.deepEqual(requests.slice(offset + 1), [selector, selector]);

	// An old provider can issue a selection while omitting bound lineage in
	// the descriptor. Neither a STATUS selection nor an inspect shortcut may
	// reinterpret that descriptor as fresh selection or repair its argv.
	const legacy = { ...bound, nextTransition: { ...bound.nextTransition!, collect: { inputs: [input] } } };
	reread = legacy;
	for (const ref of [namedBase, baseRef]) {
		const observation = await run(withBase(ref));
		assert.deepEqual(observation.result, legacy.raw, JSON.stringify(observation));
		assert.equal(observation.selectionBinding, undefined);
	}
	const legacySelectOffset = requests.length;
	const unsupported = await run({ ...choose, selectionBinding: JSON.stringify(input) });
	assertRefused(unsupported, "selection-input-absent");
	assert.deepEqual(requests.slice(legacySelectOffset), [{ cwd, agent: "pi" }]);
	ambient = legacy;
	const inspect = { operation: "inspect", input: statusParameters.input, untrackedScope: "select" };
	const observation = { cwd, baseRef, committedOnly: true, agent: "pi" };
	await t.test("legacy INSPECT validates and replays explicit selection as STATUS", async () => {
		const from = requests.length;
		const invalid = await run({ ...inspect, intendedUntracked: ["other.md"] });
		const valid = await run({ ...inspect, intendedUntracked: [eligible] });
		assert.deepEqual([invalid.status, invalid.outcome, invalid.reason, invalid.mutation_performed, invalid.mutation_outcome], [
			"blocked", "inspect-untracked-scope-invalid",
			"The requested untrackedScope/intendedUntracked combination is invalid for the current intended-untracked stop: paths must be members of the eligible inventory, exclude selects none, and select selects at least one.", false, "none",
		]);
		assert.equal(valid.provider_action, "recover", JSON.stringify(valid));
		assert.deepEqual(valid.result, recovery.raw);
		assert.deepEqual(requests.slice(from), [observation, observation, { ...observation, untrackedScope: "select", expectedUntrackedInventory: SHA, intendedUntracked: [eligible], intendedUntrackedSelection: {
			argumentTokens: input.submission!.argumentTokens, value: JSON.stringify({ schema: input.schema, untracked_scope: "select", expected_untracked_inventory: SHA, intended_untracked: [eligible] }),
		} }]);
	});
	const inspected = await run({ operation: "inspect", input: statusParameters.input });
	assert.equal(inspected.selectionBinding, undefined);
	assert.doesNotMatch(String(inspected.nextStep), /select-intended-untracked|START/);
	assert.deepEqual(mutations, []);
});

// gentle-pi#941: the two remaining refusal reasons had no coverage, so a future
// refactor could reorder or drop them without a red test. Name each one.
test("a selection answer against a status with no selection input names the absent input", async (t) => {
	const cwd = repository(t), eligible = "selected.md";
	writeFileSync(join(cwd, eligible), "selected\n");
	// v7 schema but no intended-untracked collect: the caller holds a binding
	// this status cannot answer, so the input itself is absent.
	const target = { ...startStatus(cwd), raw: { schema: "gentle-ai.review-integration.status/v7" } } as ReviewStatusV3;
	let starts = 0;
	const native = {
		reviewMode: async () => ({ operation: "status", scope: "clone", status: { global: "on", cloneLocal: "on", effective: "on", source: "clone_local" } }),
		targetStatus: async () => target,
		start: async () => { starts++; throw new Error("START must not run without a selection input"); },
	} as unknown as NativeReviewCli;
	const rejection = await __testing.executeReviewControllerOperation({ operation: "select-intended-untracked", selectionBinding: JSON.stringify({ name: "intended_untracked_selection" }), intendedUntracked: [eligible] } as never, cwd, native);
	assert.equal(rejection.status, "blocked", JSON.stringify(rejection));
	assert.equal(rejection.outcome, "intended-untracked-selection-binding-rejected");
	assert.equal(rejection.reason, "selection-input-absent");
	assert.equal(rejection.field, undefined);
	assert.equal(rejection.mutation_performed, false);
	assert.equal(rejection.mutation_outcome, "none");
	assert.equal(starts, 0);
});

test("an eligible-paths list that is not a JSON array names the unreadable field", async (t) => {
	const cwd = repository(t), eligible = "selected.md";
	writeFileSync(join(cwd, eligible), "selected\n");
	const initialTarget = startStatus(cwd, undefined, [eligible]);
	const selection = intendedUntrackedSelection(initialTarget, [eligible]);
	// Valid JSON, wrong shape: an object where the provider contract promises an
	// array, so the host cannot read eligibility.
	for (const argument of selection.arguments) if (argument.name === "eligible_paths_json") argument.value = "{}";
	const initial = { ...initialTarget, nextTransition: { kind: "collect", reasonCode: "intended_untracked_selection_required", collect: { inputs: [selection] } }, raw: { schema: "gentle-ai.review-integration.status/v7" } } as ReviewStatusV3;
	const starts: Array<Record<string, unknown>> = [];
	const native = {
		reviewMode: async () => ({ operation: "status", scope: "clone", status: { global: "on", cloneLocal: "on", effective: "on", source: "clone_local" } }),
		targetStatus: async () => initial,
		start: async (request: Record<string, unknown>) => { starts.push(request); throw new Error("START must not run with an unreadable eligible list"); },
	} as unknown as NativeReviewCli;
	const listed = await __testing.executeReviewControllerOperation({ operation: "status", workspaceRoot: cwd }, cwd, native);
	assert.equal(typeof listed.selectionBinding, "string", JSON.stringify(listed));
	const rejection = await __testing.executeReviewControllerOperation({ operation: "select-intended-untracked", selectionBinding: listed.selectionBinding, intendedUntracked: [eligible] } as never, cwd, native);
	assert.equal(rejection.status, "blocked", JSON.stringify(rejection));
	assert.equal(rejection.outcome, "intended-untracked-selection-binding-rejected");
	assert.equal(rejection.reason, "eligible-paths-unreadable");
	assert.equal(rejection.mutation_performed, false);
	assert.equal(rejection.mutation_outcome, "none");
	assert.equal(starts.length, 0);
});

// gentle-pi#706: inspect names the exact continuation for the intended-untracked
// stop and can resolve it in one call through top-level untrackedScope.
function untrackedStopFixture(
	t: test.TestContext,
	statusSchema = "gentle-ai.review-integration.status/v7",
): {
	cwd: string;
	eligible: string;
	initial: ReviewStatusV3;
	target: ReviewStatusV3;
	selection: ReviewCollectInputV3;
} {
	const cwd = repository(t),
		eligible = "selected.md";
	writeFileSync(join(cwd, eligible), "selected\n");
	const initialTarget = startStatus(cwd),
		target = startStatus(cwd, undefined, [eligible]);
	const selection: ReviewCollectInputV3 = {
		name: "intended_untracked_selection",
		schema: "gentle-ai.review-intended-untracked-selection/v1",
		captureOperation: "external.select_intended_untracked",
		arguments: [
			{ name: "target_identity", value: SHA },
			{ name: "projection", value: "workspace" },
			{ name: "base_tree", value: initialTarget.projection.baseTree },
			{
				name: "candidate_tree",
				value: initialTarget.projection.currentCandidateTree,
			},
			{ name: "eligible_paths_json", value: JSON.stringify([eligible]) },
			{ name: "expected_untracked_inventory", value: SHA },
		],
		submission: {
			operationToken: "status",
			argumentTokens: [
				"--contract=gentle-ai.review-integration/v2",
				"--next-transition=true",
				"--agent=pi",
				"--projection=workspace",
				"--intended-untracked-selection={{value}}",
			],
			values: [
				{
					slot: "intended_untracked_selection",
					domain: "schema_bound_json",
					schema: "gentle-ai.review-intended-untracked-selection/v1",
					substitutionLocation: 4,
				},
			],
		},
	};
	const initial = {
		...initialTarget,
		nextTransition: {
			kind: "collect",
			reasonCode: "intended_untracked_selection_required",
			collect: { inputs: [selection] },
		},
		raw: { schema: statusSchema },
	} as ReviewStatusV3;
	return { cwd, eligible, initial, target, selection };
}

for (const statusSchema of [
	"gentle-ai.review-integration.status/v6",
	"gentle-ai.review-integration.status/v7",
])
	test(`inspect on the intended-untracked stop returns nextStep and the selection binding (${statusSchema})`, async (t) => {
		const { cwd, initial } = untrackedStopFixture(t, statusSchema);
		let targetCalls = 0;
		const native = {
			targetStatus: async () => {
				targetCalls += 1;
				return initial;
			},
		} as unknown as NativeReviewCli;
		const result = await __testing.executeReviewControllerOperation(
			{ operation: "inspect" },
			cwd,
			native,
		);
		assert.equal(result.status, "blocked");
		assert.equal(typeof result.selectionBinding, "string");
		assert.equal(typeof result.nextStep, "string");
		for (const fragment of [
			"select-intended-untracked",
			"untrackedScope",
			".gitignore",
			"path names",
		]) {
			assert.equal((result.nextStep as string).includes(fragment), true, fragment);
		}
		assert.equal(targetCalls, 1);
	});

test("inspect with untrackedScope exclude resolves the intended-untracked stop in one round trip", async (t) => {
	const { cwd, initial, target, selection } = untrackedStopFixture(t);
	const baseRef = execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).trim();
	const requests: Array<Record<string, unknown>> = [],
		retained = new Map();
	const native = {
		targetStatus: async (request: Record<string, unknown>) => {
			requests.push(request);
			return "intendedUntrackedSelection" in request ? target : initial;
		},
	} as unknown as NativeReviewCli;
	const result = await __testing.executeReviewControllerOperation(
		{
			operation: "inspect",
			input: JSON.stringify({ baseRef: "HEAD", committedOnly: true }),
			untrackedScope: "exclude",
		},
		cwd,
		native,
		undefined,
		undefined,
		undefined,
		retained,
	);
	assert.equal(result.status, "ready");
	assert.equal("selectionBinding" in result, false);
	assert.equal(requests.length, 2);
	for (const request of requests) {
		assert.equal(request.baseRef, baseRef);
		assert.equal(request.committedOnly, true);
	}
	assert.equal(requests[1]!.untrackedScope, "exclude");
	assert.equal(requests[1]!.expectedUntrackedInventory, SHA);
	assert.deepEqual(requests[1]!.intendedUntracked, []);
	assert.deepEqual(requests[1]!.intendedUntrackedSelection, {
		argumentTokens: selection.submission!.argumentTokens,
		value: JSON.stringify({
			schema: "gentle-ai.review-intended-untracked-selection/v1",
			untracked_scope: "exclude",
			expected_untracked_inventory: SHA,
			intended_untracked: [],
		}),
	});
	const retainedEntry = retained.get(`${cwd}\u0000`) as
		| { untrackedScope: string; submission?: unknown }
		| undefined;
	assert.notEqual(retainedEntry, undefined);
	assert.equal(retainedEntry!.untrackedScope, "exclude");
	assert.notEqual(retainedEntry!.submission, undefined);
});

test("inspect with untrackedScope select resolves the stop with exactly the selected paths", async (t) => {
	const { cwd, eligible, initial, target } = untrackedStopFixture(t);
	const requests: Array<Record<string, unknown>> = [];
	const native = {
		targetStatus: async (request: Record<string, unknown>) => {
			requests.push(request);
			return "intendedUntrackedSelection" in request ? target : initial;
		},
	} as unknown as NativeReviewCli;
	const result = await __testing.executeReviewControllerOperation(
		{
			operation: "inspect",
			untrackedScope: "select",
			intendedUntracked: [eligible],
		},
		cwd,
		native,
	);
	assert.equal(result.status, "ready");
	assert.equal(requests.length, 2);
	assert.equal(requests[1]!.untrackedScope, "select");
	assert.deepEqual(requests[1]!.intendedUntracked, [eligible]);
	const submission = requests[1]!.intendedUntrackedSelection as {
		value: string;
	};
	assert.deepEqual(JSON.parse(submission.value), {
		schema: "gentle-ai.review-intended-untracked-selection/v1",
		untracked_scope: "select",
		expected_untracked_inventory: SHA,
		intended_untracked: [eligible],
	});
});

test("inspect with untrackedScope select rejects a path outside the eligible inventory", async (t) => {
	const { cwd, initial } = untrackedStopFixture(t);
	let targetCalls = 0;
	const native = {
		targetStatus: async () => {
			targetCalls += 1;
			return initial;
		},
	} as unknown as NativeReviewCli;
	const result = await __testing.executeReviewControllerOperation(
		{
			operation: "inspect",
			untrackedScope: "select",
			intendedUntracked: ["docs/unknown.md"],
		},
		cwd,
		native,
	);
	assert.equal(result.status, "blocked");
	assert.equal(result.outcome, "inspect-untracked-scope-invalid");
	assert.equal(result.mutation_performed, false);
	assert.equal(result.mutation_outcome, "none");
	assert.equal(targetCalls, 1);
});

for (const invalid of [
	{ untrackedScope: "select" },
	{ untrackedScope: "exclude", intendedUntracked: ["selected.md"] },
] as const)
	test(`inspect rejects an inconsistent untracked scope combination (${JSON.stringify(invalid)})`, async (t) => {
		const { cwd, initial } = untrackedStopFixture(t);
		let targetCalls = 0;
		const native = {
			targetStatus: async () => {
				targetCalls += 1;
				return initial;
			},
		} as unknown as NativeReviewCli;
		if (invalid.untrackedScope === "exclude") {
			await assert.rejects(
				() => __testing.executeReviewControllerOperation({ operation: "inspect", ...invalid }, cwd, native),
				/requires untrackedScope select/,
			);
			assert.equal(targetCalls, 0);
			return;
		}
		const result = await __testing.executeReviewControllerOperation(
			{ operation: "inspect", ...invalid },
			cwd,
			native,
		);
		assert.equal(result.status, "blocked");
		assert.equal(result.outcome, "inspect-untracked-scope-invalid");
		assert.equal(result.mutation_performed, false);
		assert.equal(result.mutation_outcome, "none");
		assert.equal(targetCalls, 1);
	});

test("inspect with untrackedScope and no intended-untracked stop reports not-required", async (t) => {
	const { cwd, target } = untrackedStopFixture(t);
	let targetCalls = 0;
	const native = {
		targetStatus: async () => {
			targetCalls += 1;
			return target;
		},
	} as unknown as NativeReviewCli;
	const result = await __testing.executeReviewControllerOperation(
		{ operation: "inspect", untrackedScope: "exclude" },
		cwd,
		native,
	);
	assert.equal(result.status, "ready");
	assert.equal(result.untracked_selection, "not-required");
	assert.equal(targetCalls, 1);
});

test("plain START adopts the pre-lineage selection retained by inspect and deletes it after success", async (t) => {
	const { cwd, eligible, initial, target, selection } = untrackedStopFixture(t);
	const requests: Array<Record<string, unknown>> = [],
		starts: Array<Record<string, unknown>> = [],
		retained = new Map();
	const native = {
		targetStatus: async (request: Record<string, unknown>) => {
			requests.push(request);
			return "intendedUntrackedSelection" in request ? target : initial;
		},
		start: async (request: Record<string, unknown>) => {
			starts.push(request);
			return {
				lineageId: "review-started",
				state: "reviewing",
				riskLevel: "low",
				selectedLenses: [],
				changedFiles: 1,
				changedLines: 1,
				correctionBudget: 1,
				action: "created",
				lensesRequired: false,
				riskReasons: [],
				raw: {},
			};
		},
	} as unknown as NativeReviewCli;
	const resolved = await __testing.executeReviewControllerOperation(
		{
			operation: "inspect",
			untrackedScope: "select",
			intendedUntracked: [eligible],
		},
		cwd,
		native,
		undefined,
		undefined,
		undefined,
		retained,
	);
	assert.equal(resolved.status, "ready");
	const started = await __testing.executeReviewControllerOperation(
		{ operation: "start", input: JSON.stringify({ mode: "ordinary" }) },
		cwd,
		native,
		undefined,
		undefined,
		undefined,
		retained,
	);
	assert.equal(started.operation, "start");
	assert.ok(typeof started.result === "object" && started.result !== null && "lineage_id" in started.result);
	assert.equal(started.result.lineage_id, "review-started");
	assert.equal(starts.length, 1);
	assert.equal(requests.length, 3);
	const startStatusRequest = requests[2]!;
	assert.equal(startStatusRequest.untrackedScope, "select");
	assert.equal(startStatusRequest.expectedUntrackedInventory, SHA);
	assert.deepEqual(startStatusRequest.intendedUntracked, [eligible]);
	assert.deepEqual(startStatusRequest.intendedUntrackedSelection, {
		argumentTokens: selection.submission!.argumentTokens,
		value: JSON.stringify({
			schema: "gentle-ai.review-intended-untracked-selection/v1",
			untracked_scope: "select",
			expected_untracked_inventory: SHA,
			intended_untracked: [eligible],
		}),
	});
	assert.equal(starts[0]!.untrackedScope, "select");
	assert.equal(retained.has(`${cwd}\u0000`), false);
});

test("untrackedScope is accepted only by the inspect operation", async (t) => {
	const { cwd, initial } = untrackedStopFixture(t);
	const native = {
		targetStatus: async () => initial,
	} as unknown as NativeReviewCli;
	await assert.rejects(
		() =>
			__testing.executeReviewControllerOperation(
				{ operation: "status", untrackedScope: "exclude" } as never,
				cwd,
				native,
			),
		/does not accept untrackedScope/,
	);
	await assert.rejects(
		() =>
			__testing.executeReviewControllerOperation(
				{
					operation: "start",
					input: JSON.stringify({ mode: "ordinary" }),
					untrackedScope: "exclude",
				} as never,
				cwd,
				native,
			),
		/does not accept untrackedScope/,
	);
});

test("top-level intendedUntracked is accepted only by inspect select", async (t) => {
		const { cwd, initial } = untrackedStopFixture(t);
		const native = { targetStatus: async () => initial } as unknown as NativeReviewCli;
		for (const parameters of [
			{ operation: "inspect", intendedUntracked: ["selected.md"] },
			{ operation: "inspect", untrackedScope: "exclude", intendedUntracked: ["selected.md"] },
			{ operation: "status", intendedUntracked: ["selected.md"] },
			{ operation: "start", input: JSON.stringify({ mode: "ordinary" }), intendedUntracked: ["selected.md"] },
		] as const) {
			await assert.rejects(
				() => __testing.executeReviewControllerOperation(parameters as never, cwd, native),
				/intendedUntracked/,
				JSON.stringify(parameters),
			);
		}
	});

test("empty intendedUntracked default is ignored across review controller operations (#1648)", async (t) => {
	const { cwd, initial, target } = untrackedStopFixture(t);
	const requests: Array<Record<string, unknown>> = [];
	const startRequests: Array<Record<string, unknown>> = [];
	let fixtureStatus = target;
	const native = {
		targetStatus: async (request: Record<string, unknown>) => {
			requests.push(request);
			return fixtureStatus;
		},
		start: async (request: Record<string, unknown>) => {
			startRequests.push(request);
			return {
				lineageId: "review-started-empty-untracked",
				state: "reviewing",
				riskLevel: "low",
				selectedLenses: [],
				changedFiles: 1,
				changedLines: 1,
				correctionBudget: 1,
				action: "created",
				lensesRequired: false,
				riskReasons: [],
				raw: {},
			};
		},
	} as unknown as NativeReviewCli;

	for (const parameters of [
		{ operation: "inspect", intendedUntracked: [] as string[] },
		{ operation: "inspect", untrackedScope: "exclude", intendedUntracked: [] as string[] },
		{ operation: "status", intendedUntracked: [] as string[] },
		{ operation: "start", input: JSON.stringify({ mode: "ordinary" }), intendedUntracked: [] as string[] },
	]) {
		fixtureStatus = target;
		const result = await __testing.executeReviewControllerOperation(parameters as never, cwd, native);
		assert.deepEqual(parameters.intendedUntracked, []);
		if (parameters.operation === "start") {
			assert.equal(result.operation, "start", JSON.stringify(parameters));
			assert.equal((result.result as { lineage_id?: string } | undefined)?.lineage_id, "review-started-empty-untracked", JSON.stringify(parameters));
		} else {
			assert.equal(result.status, "ready", JSON.stringify(parameters));
		}
	}
	assert.equal(startRequests.length, 1);
	assert.equal("intendedUntracked" in startRequests[0], false);
	for (const request of requests) {
		assert.equal("intendedUntracked" in request, false);
	}

	fixtureStatus = initial;
	const inspectStop = await __testing.executeReviewControllerOperation(
		{ operation: "inspect", intendedUntracked: [] },
		cwd,
		native,
	);
	assert.equal(inspectStop.status, "blocked");
	assert.equal("selectionBinding" in inspectStop, true);
	assert.equal("intendedUntracked" in requests.at(-1)!, false);

	const excludeNative = {
		targetStatus: async (request: Record<string, unknown>) => {
			requests.push(request);
			return "intendedUntrackedSelection" in request ? target : initial;
		},
	} as unknown as NativeReviewCli;
	const inspectExcludeStop = await __testing.executeReviewControllerOperation(
		{ operation: "inspect", untrackedScope: "exclude", intendedUntracked: [] },
		cwd,
		excludeNative,
	);
	assert.equal(inspectExcludeStop.status, "ready");
	assert.equal(requests.at(-1)?.untrackedScope, "exclude");
	assert.deepEqual(requests.at(-1)?.intendedUntracked, []);
	for (const op of ["inspect", "status", "start"] as const) {
		for (const bad of [null, "", undefined]) {
			assert.throws(
				() => __testing.parseReviewControllerParameters({ operation: op, intendedUntracked: bad }),
				/does not accept intendedUntracked|requires untrackedScope select/,
			);
		}
	}
});

test("a fresh unsuccessful inspect invalidates its prior pre-lineage selection", async (t) => {
		const { cwd, eligible, initial, target } = untrackedStopFixture(t);
		const retained = new Map();
		let failInspect = false;
		const native = {
			targetStatus: async (request: Record<string, unknown>) => {
				if (failInspect) throw new Error("inspect unavailable");
				return "intendedUntrackedSelection" in request ? target : initial;
			},
		} as unknown as NativeReviewCli;
		await __testing.executeReviewControllerOperation(
			{ operation: "inspect", untrackedScope: "select", intendedUntracked: [eligible] },
			cwd, native, undefined, undefined, undefined, retained,
		);
		assert.equal(retained.has(`${cwd}\u0000`), true);
		failInspect = true;
		const failed = await __testing.executeReviewControllerOperation(
			{ operation: "inspect" }, cwd, native, undefined, undefined, undefined, retained,
		);
		assert.equal(failed.outcome, "native-status-unavailable");
		assert.equal(retained.has(`${cwd}\u0000`), false);
	});

// gentle-pi#1192: a committed-range inspect's retained pre-lineage selection
// must remember its own baseRef/committedOnly too, so a later plain START
// replays the same committed range instead of falling back to the
// workspace-diff one.
test("inspect with a committed-range selector retains baseRef/committedOnly, and a plain START adopts it", async (t) => {
	const cwd = repository(t), eligible = "selected.md";
	writeFileSync(join(cwd, eligible), "selected\n");
	const baseRef = execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).trim();
	// The inspect handler carries its committed-range selector through both the
	// pre-resolution and resolution STATUS calls, so a faithful fixture for
	// this scenario must project the committed range on both, not the
	// workspace-diff range untrackedStopFixture builds.
	const initialTarget = startStatus(cwd, baseRef),
		target = startStatus(cwd, baseRef, [eligible]);
	const selection: ReviewCollectInputV3 = {
		name: "intended_untracked_selection",
		schema: "gentle-ai.review-intended-untracked-selection/v1",
		captureOperation: "external.select_intended_untracked",
		arguments: [
			{ name: "target_identity", value: SHA },
			{ name: "projection", value: "workspace" },
			{ name: "base_tree", value: initialTarget.projection.baseTree },
			{ name: "candidate_tree", value: initialTarget.projection.currentCandidateTree },
			{ name: "eligible_paths_json", value: JSON.stringify([eligible]) },
			{ name: "expected_untracked_inventory", value: SHA },
		],
		submission: {
			operationToken: "status",
			argumentTokens: [
				"--contract=gentle-ai.review-integration/v2",
				"--next-transition=true",
				"--agent=pi",
				"--projection=workspace",
				"--intended-untracked-selection={{value}}",
			],
			values: [
				{
					slot: "intended_untracked_selection",
					domain: "schema_bound_json",
					schema: "gentle-ai.review-intended-untracked-selection/v1",
					substitutionLocation: 4,
				},
			],
		},
	};
	const initial = {
		...initialTarget,
		nextTransition: {
			kind: "collect",
			reasonCode: "intended_untracked_selection_required",
			collect: { inputs: [selection] },
		},
		raw: { schema: "gentle-ai.review-integration.status/v7" },
	} as ReviewStatusV3;
	const requests: Array<Record<string, unknown>> = [],
		starts: Array<Record<string, unknown>> = [],
		retained = new Map();
	const native = {
		targetStatus: async (request: Record<string, unknown>) => {
			requests.push(request);
			return "intendedUntrackedSelection" in request ? target : initial;
		},
		start: async (request: Record<string, unknown>) => {
			starts.push(request);
			return {
				lineageId: "review-started", state: "reviewing", riskLevel: "low", selectedLenses: [],
				changedFiles: 1, changedLines: 1, correctionBudget: 1, action: "created", lensesRequired: false,
				riskReasons: [], raw: {},
			};
		},
	} as unknown as NativeReviewCli;
	const resolved = await __testing.executeReviewControllerOperation(
		{
			operation: "inspect",
			input: JSON.stringify({ baseRef: "HEAD", committedOnly: true }),
			untrackedScope: "select",
			intendedUntracked: [eligible],
		},
		cwd, native, undefined, undefined, undefined, retained,
	);
	assert.equal(resolved.status, "ready");
	const retainedEntry = retained.get(`${cwd}\u0000`) as { baseRef?: string; committedOnly?: true } | undefined;
	assert.notEqual(retainedEntry, undefined);
	assert.equal(retainedEntry!.baseRef, baseRef);
	assert.equal(retainedEntry!.committedOnly, true);

	const started = await __testing.executeReviewControllerOperation(
		{ operation: "start", input: JSON.stringify({ mode: "ordinary" }) },
		cwd, native, undefined, undefined, undefined, retained,
	);
	assert.equal(started.operation, "start");
	assert.equal((started.result as { lineage_id?: string }).lineage_id, "review-started");
	assert.equal(requests.length, 3);
	const startStatusRequest = requests[2]!;
	assert.equal(startStatusRequest.baseRef, baseRef);
	assert.equal(startStatusRequest.committedOnly, true);
	assert.equal(startStatusRequest.untrackedScope, "select");
	assert.deepEqual(startStatusRequest.intendedUntrackedSelection, {
		argumentTokens: selection.submission!.argumentTokens,
		value: JSON.stringify({
			schema: "gentle-ai.review-intended-untracked-selection/v1",
			untracked_scope: "select",
			expected_untracked_inventory: SHA,
			intended_untracked: [eligible],
		}),
	});
	assert.equal(starts.length, 1);
	assert.equal(starts[0]!.baseRef, baseRef);
	assert.equal(starts[0]!.committedOnly, true);
	assert.equal(starts[0]!.untrackedScope, "select");
	assert.equal(retained.has(`${cwd}\u0000`), false);
});

// gentle-pi#review-ready-inspect-selector: a plain inspect that resolves ready
// without ever needing an untrackedScope decision must still retain its own
// committed-range selector, so the following plain START replays the exact
// inspected range instead of adopting the native default base-ref (#874).
test("a plain ready inspect retains its committed selector, and a plain START adopts it", async (t) => {
	const cwd = repository(t);
	const baseRef = execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).trim();
	const target = startStatus(cwd, baseRef);
	const requests: Array<Record<string, unknown>> = [],
		starts: Array<Record<string, unknown>> = [],
		retained = new Map();
	const native = {
		targetStatus: async (request: Record<string, unknown>) => { requests.push(request); return target; },
		start: async (request: Record<string, unknown>) => {
			starts.push(request);
			return {
				lineageId: "ready-started", state: "reviewing", riskLevel: "low", selectedLenses: [],
				changedFiles: 1, changedLines: 1, correctionBudget: 1, action: "created", lensesRequired: false,
				riskReasons: [], raw: {},
			};
		},
	} as unknown as NativeReviewCli;
	const inspected = await __testing.executeReviewControllerOperation(
		{ operation: "inspect", input: JSON.stringify({ baseRef: "HEAD", committedOnly: true }) },
		cwd, native, undefined, undefined, undefined, retained,
	);
	assert.equal(inspected.status, "ready");
	const retainedEntry = retained.get(`${cwd}\u0000`) as { baseRef?: string; committedOnly?: true } | undefined;
	assert.notEqual(retainedEntry, undefined);
	assert.equal(retainedEntry!.baseRef, baseRef);
	assert.equal(retainedEntry!.committedOnly, true);

	const started = await __testing.executeReviewControllerOperation(
		{ operation: "start", input: JSON.stringify({ mode: "ordinary" }) },
		cwd, native, undefined, undefined, undefined, retained,
	);
	assert.equal(started.operation, "start");
	assert.equal((started.result as { lineage_id?: string }).lineage_id, "ready-started");
	assert.equal(requests.length, 2);
	const startStatusRequest = requests[1]!;
	assert.equal(startStatusRequest.baseRef, baseRef);
	assert.equal(startStatusRequest.committedOnly, true);
	assert.equal(starts.length, 1);
	assert.equal(starts[0]!.baseRef, baseRef);
	assert.equal(starts[0]!.committedOnly, true);
	assert.equal(retained.has(`${cwd}\u0000`), false);
});

test("a later ready inspect with a different baseRef replaces the earlier retained selector", async (t) => {
	const cwd = repository(t);
	const baseRef1 = execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).trim();
	const target1 = startStatus(cwd, baseRef1);
	execFileSync("git", ["add", "tracked.txt"], { cwd, stdio: "ignore" });
	execFileSync("git", ["-c", "user.name=Routing Test", "-c", "user.email=routing@example.invalid", "commit", "-m", "second"], { cwd, stdio: "ignore" });
	const baseRef2 = execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).trim();
	const target2 = startStatus(cwd, baseRef2);
	const starts: Array<Record<string, unknown>> = [],
		retained = new Map();
	const native = {
		targetStatus: async (request: Record<string, unknown>) => (request.baseRef === baseRef2 ? target2 : target1),
		start: async (request: Record<string, unknown>) => {
			starts.push(request);
			return {
				lineageId: "second-started", state: "reviewing", riskLevel: "low", selectedLenses: [],
				changedFiles: 1, changedLines: 1, correctionBudget: 1, action: "created", lensesRequired: false,
				riskReasons: [], raw: {},
			};
		},
	} as unknown as NativeReviewCli;
	await __testing.executeReviewControllerOperation(
		{ operation: "inspect", input: JSON.stringify({ baseRef: baseRef1, committedOnly: true }) },
		cwd, native, undefined, undefined, undefined, retained,
	);
	await __testing.executeReviewControllerOperation(
		{ operation: "inspect", input: JSON.stringify({ baseRef: baseRef2, committedOnly: true }) },
		cwd, native, undefined, undefined, undefined, retained,
	);
	const retainedEntry = retained.get(`${cwd}\u0000`) as { baseRef?: string } | undefined;
	assert.equal(retainedEntry?.baseRef, baseRef2);

	const started = await __testing.executeReviewControllerOperation(
		{ operation: "start", input: JSON.stringify({ mode: "ordinary" }) },
		cwd, native, undefined, undefined, undefined, retained,
	);
	assert.equal((started.result as { lineage_id?: string }).lineage_id, "second-started");
	assert.equal(starts.length, 1);
	assert.equal(starts[0]!.baseRef, baseRef2);
});

test("START rejects a ready-inspect retained selector when fresh STATUS identifies a changed candidate", async (t) => {
	const cwd = repository(t);
	const baseRef = execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).trim();
	const candidateA = startStatus(cwd, baseRef);
	const candidateB = {
		...candidateA,
		targetIdentity: "target-b",
		projection: { ...candidateA.projection, currentCandidateTree: "candidate-b" },
	} as ReviewStatusV3;
	const retained = new Map();
	let statusCalls = 0;
	let starts = 0;
	const native = {
		targetStatus: async () => { statusCalls += 1; return statusCalls === 1 ? candidateA : candidateB; },
		start: async () => {
			starts += 1;
			return {
				lineageId: "unexpected", state: "reviewing", riskLevel: "low", selectedLenses: [],
				changedFiles: 1, changedLines: 1, correctionBudget: 1, action: "created", lensesRequired: false,
				riskReasons: [], raw: {},
			};
		},
	} as unknown as NativeReviewCli;
	await __testing.executeReviewControllerOperation(
		{ operation: "inspect", input: JSON.stringify({ baseRef: "HEAD", committedOnly: true }) },
		cwd, native, undefined, null, undefined, retained,
	);
	const rejected = await __testing.executeReviewControllerOperation(
		{ operation: "start", input: JSON.stringify({ mode: "ordinary" }) },
		cwd, native, undefined, null, undefined, retained,
	);
	assert.equal(rejected.outcome, "native-start-retained-selection-candidate-mismatch");
	assert.equal(starts, 0);
	assert.equal(retained.has(`${cwd}\u0000`), false);
});

test("an explicit baseRef that conflicts with a retained committed-range selector is not adopted", async (t) => {
	const { cwd, eligible, initial, target } = untrackedStopFixture(t);
	const headRef = execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).trim();
	writeFileSync(join(cwd, "tracked.txt"), "second\n");
	execFileSync("git", ["add", "tracked.txt"], { cwd, stdio: "ignore" });
	execFileSync("git", ["-c", "user.name=Routing Test", "-c", "user.email=routing@example.invalid", "commit", "-m", "second"], { cwd, stdio: "ignore" });
	const otherRef = execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).trim();
	const readyTarget = startStatus(cwd, otherRef);
	const starts: Array<Record<string, unknown>> = [],
		retained = new Map();
	const native = {
		targetStatus: async (request: Record<string, unknown>) =>
			request.baseRef === otherRef ? readyTarget : ("intendedUntrackedSelection" in request ? target : initial),
		start: async (request: Record<string, unknown>) => {
			starts.push(request);
			return {
				lineageId: "review-started", state: "reviewing", riskLevel: "low", selectedLenses: [],
				changedFiles: 1, changedLines: 1, correctionBudget: 1, action: "created", lensesRequired: false,
				riskReasons: [], raw: {},
			};
		},
	} as unknown as NativeReviewCli;
	await __testing.executeReviewControllerOperation(
		{
			operation: "inspect",
			input: JSON.stringify({ baseRef: headRef, committedOnly: true }),
			untrackedScope: "select",
			intendedUntracked: [eligible],
		},
		cwd, native, undefined, undefined, undefined, retained,
	);
	const retainedEntry = retained.get(`${cwd}\u0000`) as { baseRef?: string } | undefined;
	assert.equal(retainedEntry?.baseRef, headRef);

	const started = await __testing.executeReviewControllerOperation(
		{ operation: "start", input: JSON.stringify({ mode: "ordinary", baseRef: otherRef, committedOnly: true }) },
		cwd, native, undefined, undefined, undefined, retained,
	);
	assert.equal(started.operation, "start");
	assert.equal(starts.length, 1);
	assert.equal(starts[0]!.baseRef, otherRef);
	// The conflicting explicit START never adopts the retained scope/inventory.
	assert.equal("untrackedScope" in starts[0]!, false);
	// A successful START always clears the pre-lineage "" entry (gentle-pi#706),
	// whether or not it consumed it: a new lineage invalidates any stale
	// pre-lineage selection regardless of this START's own adoption choice.
	assert.equal(retained.has(`${cwd}\u0000`), false);
});

test("START rejects a retained pre-lineage selection when fresh STATUS identifies a changed candidate", async (t) => {
		const { cwd, eligible, initial, target } = untrackedStopFixture(t);
		const retained = new Map();
		const candidateA = {
			...target,
			targetIdentity: "target-a",
			projection: { ...target.projection, currentCandidateTree: "candidate-a" },
		} as ReviewStatusV3;
		const candidateB = {
			...target,
			targetIdentity: "target-b",
			projection: { ...target.projection, currentCandidateTree: "candidate-b" },
		} as ReviewStatusV3;
		let resolved = false;
		let starts = 0;
		const native = {
			targetStatus: async (request: Record<string, unknown>) => {
				if (!("intendedUntrackedSelection" in request)) return initial;
				if (!resolved) { resolved = true; return candidateA; }
				return candidateB;
			},
			start: async () => {
				starts += 1;
				return { lineageId: "unexpected", state: "reviewing", riskLevel: "low", selectedLenses: [], changedFiles: 1, changedLines: 1, correctionBudget: 1, action: "created", lensesRequired: false, riskReasons: [], raw: {} };
			},
		} as unknown as NativeReviewCli;
		await __testing.executeReviewControllerOperation(
			{ operation: "inspect", untrackedScope: "select", intendedUntracked: [eligible] },
			cwd, native, undefined, null, undefined, retained,
		);
		const rejected = await __testing.executeReviewControllerOperation(
			{ operation: "start", input: JSON.stringify({ mode: "ordinary" }) },
			cwd, native, undefined, null, undefined, retained,
		);
		assert.equal(rejected.outcome, "native-start-retained-selection-candidate-mismatch");
		assert.equal(starts, 0);
		assert.equal(retained.has(`${cwd}\u0000`), false);
	});

test("a failed START retains a pre-lineage selection for a same-candidate retry", async (t) => {
		const { cwd, eligible, initial, target } = untrackedStopFixture(t);
		const retained = new Map();
		let starts = 0;
		const native = {
			targetStatus: async (request: Record<string, unknown>) =>
				"intendedUntrackedSelection" in request ? target : initial,
			start: async () => {
				starts += 1;
				if (starts === 1) throw Object.assign(new Error("retryable failure"), { mutationOutcome: "none" });
				return { lineageId: "retried", state: "reviewing", riskLevel: "low", selectedLenses: [], changedFiles: 1, changedLines: 1, correctionBudget: 1, action: "created", lensesRequired: false, riskReasons: [], raw: {} };
			},
		} as unknown as NativeReviewCli;
		await __testing.executeReviewControllerOperation(
			{ operation: "inspect", untrackedScope: "select", intendedUntracked: [eligible] },
			cwd, native, undefined, null, undefined, retained,
		);
		const failed = await __testing.executeReviewControllerOperation(
			{ operation: "start", input: JSON.stringify({ mode: "ordinary" }) },
			cwd, native, undefined, null, undefined, retained,
		);
		assert.equal(failed.mutation_outcome, "none");
		assert.equal(retained.has(`${cwd}\u0000`), true);
		const retried = await __testing.executeReviewControllerOperation(
			{ operation: "start", input: JSON.stringify({ mode: "ordinary" }) },
			cwd, native, undefined, null, undefined, retained,
		);
		assert.ok(typeof retried.result === "object" && retried.result !== null && "lineage_id" in retried.result);
		assert.equal(retried.result.lineage_id, "retried");
		assert.equal(starts, 2);
		assert.equal(retained.has(`${cwd}\u0000`), false);
	});

test("ordinary START relays native consent without authoring or advancing it", async (t) => {
	const cwd = repository(t);
	const consent = decodeReviewConsentV3(JSON.parse(readFileSync(join(process.cwd(), "tests", "fixtures", "devbinary", "consent-v3.captured.json"), "utf8")));
	const native = {
		targetStatus: async () => startStatus(cwd),
		start: async () => { throw new NativeReviewConsentRequiredError(consent); },
	} as unknown as NativeReviewCli;
	const result = await __testing.executeReviewControllerOperation({ operation: "start", input: JSON.stringify({ mode: "ordinary" }) }, cwd, native);
	assert.equal(result.outcome, "native-review-consent-required");
	assert.equal(typeof result.consent_binding, "string");
	assert.equal(result.mutation_outcome, "none");
});

test("shutdown preserves failed consent candidates without interrupting session teardown", async (t) => {
	const cwd = repository(t);
	const consent = decodeReviewConsentV3(JSON.parse(readFileSync(join(process.cwd(), "tests", "fixtures", "devbinary", "consent-v3.captured.json"), "utf8")));
	const native = {
		targetStatus: async () => startStatus(cwd),
		start: async () => { throw new NativeReviewConsentRequiredError(consent); },
	} as unknown as NativeReviewCli;
	const registry = new CandidateViewRegistry();
	const runtime = reviewRuntime(native, registry);
	const ctx = reviewContext(cwd);
	const result = await runtime.controller.execute("pending", { operation: "start", input: JSON.stringify({ mode: "ordinary" }) }, undefined, undefined, ctx);
	assert.equal((result.details as { outcome: string }).outcome, "native-review-consent-required");
	t.mock.method(registry, "cleanup", () => { throw new Error("fixture unsafe ownership"); });
	assert.doesNotThrow(() => runtime.sessionShutdown({ reason: "reload" }, ctx));
});

test("ordinary START obeys the review-mode kill switch before target STATUS", async () => {
	let targetCalls = 0;
	const native = {
		reviewMode: async () => ({ operation: "status", scope: "clone", status: { global: "on", cloneLocal: "off", effective: "off", source: "clone_local" } }),
		targetStatus: async () => { targetCalls += 1; return status("unreachable"); },
	} as unknown as NativeReviewCli;
	const result = await __testing.executeReviewControllerOperation({ operation: "start", input: JSON.stringify({ mode: "ordinary" }) }, process.cwd(), native);
	assert.equal(result.outcome, "review-mode-disabled");
	assert.equal(targetCalls, 0);
});

test("STATUS preserves a native process failure without inventing authority recovery", async () => {
	const native = {
		targetStatus: async () => { throw new NativeReviewCliError(NATIVE_REVIEW_ERROR_CODE.UNAVAILABLE, "review/status", false, false, "native unavailable"); },
	} as unknown as NativeReviewCli;
	const result = await __testing.executeReviewControllerOperation({ operation: "status" }, process.cwd(), native);
	assert.equal(result.status, "blocked");
	assert.equal(result.outcome, "native-operation-failed");
	assert.equal(result.mutation_outcome, "none");
});

test("foreign native errors with malformed diagnostics remain untrusted", async () => {
	const native = {
		targetStatus: async () => { throw {
			name: "NativeReviewCliError",
			code: NATIVE_REVIEW_ERROR_CODE.NON_ZERO,
			diagnostics: {
				operation: "review/status",
				error_code: "forged-code",
				timed_out: false,
				output_limit_exceeded: false,
			},
		}; },
	} as unknown as NativeReviewCli;
	const result = await __testing.executeReviewControllerOperation({ operation: "status" }, process.cwd(), native);
	assert.equal(result.outcome, "native-operation-failed");
	assert.equal("diagnostics" in result, false);
});

test("STATUS preserves ambiguous native status as read-only provider-owned state", async () => {
	const lineageId = "ambiguous-lineage";
	const native = {
		targetStatus: async () => ({ ...status(lineageId), applicability: "ambiguous", action: "stop" }) as ReviewStatusV3,
	} as unknown as NativeReviewCli;
	const result = await __testing.executeReviewControllerOperation({ operation: "status", lineageId }, process.cwd(), native);
	assert.equal(result.operation, "status");
	assert.equal(result.status, "blocked");
	assert.deepEqual(result.result, { schema: "gentle-ai.review-integration.status/v5" });
});

test("STATUS routes an explicit workspace root to the provider and reports it", async () => {
	const cwd = process.cwd();
	const native = {
		targetStatus: async (request: { cwd: string }) => {
			assert.equal(request.cwd, cwd);
			return status("workspace-root");
		},
	} as unknown as NativeReviewCli;
	const result = await __testing.executeReviewControllerOperation({ operation: "status", lineageId: "workspace-root", workspaceRoot: cwd }, cwd, native);
	assert.equal(result.workspace_root, cwd);
});

test("a public provider-role collect binding remains reachable through one native capture", async () => {
	const closureLineage = "review-61da8af1a89ff96a";
	const baseInput = collectInput(closureLineage);
	const { submission: _submission, artifactSubject: _artifactSubject, ...roleInput } = baseInput;
	void _submission;
	void _artifactSubject;
	const input = {
		...roleInput,
		name: "provider_refuter",
		schema: "https://gentle-ai.dev/schema/review/refuter/v1",
		captureOperation: "review.capture-refuter",
		arguments: [
			{ name: "lineage", value: closureLineage, token: `--lineage=${closureLineage}` },
			{ name: "target", value: SHA, token: `--target=${SHA}` },
			{ name: "agent", value: "pi", token: "--agent=pi" },
			{ name: "execute", value: "true", token: "--execute=true" },
		],
	} as unknown as ReviewCollectInputV3;
	const roleStatus = { ...status(closureLineage), nextTransition: { kind: "collect", reasonCode: "provider_role_required", collect: { inputs: [input] } } } as ReviewStatusV3;
	let captureCalls = 0;
	const native = {
		targetStatus: async (request: { agent?: string }) => {
			assert.equal(request.agent, "pi");
			return roleStatus;
		},
		captureProviderRole: async (request: { captureOperation: string; argumentTokens: readonly string[] }) => {
			captureCalls += 1;
			assert.equal(request.captureOperation, "review.capture-refuter");
			assert.deepEqual(request.argumentTokens, [`--lineage=${closureLineage}`, `--target=${SHA}`, "--agent=pi", "--execute=true"]);
			return { schema: "gentle-ai.review-last-event-closure/v1", operation: "review.capture-refuter", lineageId: closureLineage, state: "approved", storeRevision: SHA };
		},
	} as unknown as NativeReviewCli;
	const result = await __testing.executeReviewCaptureOperation({ lineageId: closureLineage, collectBinding: JSON.stringify(input) }, process.cwd(), native);
	assert.equal(result.status, "closed");
	assert.equal(result.outcome, "native-last-event-closure");
	assert.equal(captureCalls, 1);
});

test("ordinary START follows a provider reconciliation status without creating a candidate or invoking START", async () => {
	let startCalls = 0;
	const native = {
		targetStatus: async () => status("reconcile-current"),
		start: async () => { startCalls += 1; throw new Error("must not start"); },
	} as unknown as NativeReviewCli;
	const result = await __testing.executeReviewControllerOperation({ operation: "start", input: JSON.stringify({ mode: "ordinary" }) }, process.cwd(), native);
	assert.equal(result.status, "blocked");
	assert.deepEqual(result.result, { schema: "gentle-ai.review-integration.status/v5" });
	assert.equal(startCalls, 0);
});

test("STATUS rejects locally-authored untracked input before reading native authority", async () => {
	let statusCalls = 0;
	const native = {
		targetStatus: async () => { statusCalls += 1; return status("unreachable"); },
	} as unknown as NativeReviewCli;
	const result = await __testing.executeReviewControllerOperation({ operation: "status", input: JSON.stringify({ unexpected: true }) }, process.cwd(), native);
	assert.equal(result.outcome, "native-status-input-invalid");
	assert.equal(result.mutation_outcome, "none");
	assert.equal(statusCalls, 0);
});

test("INSPECT remains a read-only negotiated STATUS projection with no inventory reconstruction", async () => {
	let calls = 0;
	const native = {
		targetStatus: async (request: { cwd: string }) => {
			calls += 1;
			assert.equal(request.cwd, process.cwd());
			return { ...status("inspect-lineage"), applicability: "ambiguous" } as ReviewStatusV3;
		},
	} as unknown as NativeReviewCli;
	const result = await __testing.executeReviewControllerOperation({ operation: "inspect" }, process.cwd(), native);
	assert.equal(result.operation, "inspect");
	assert.equal(result.status, "blocked");
	assert.equal("mutation_performed" in result, false);
	assert.equal(calls, 1);
});

test("targeted-validator provider vectors preserve their nonuniform native closure operation", async () => {
	const closureLineage = "review-validator";
	const baseInput = collectInput(closureLineage);
	const { submission: _submission, artifactSubject: _artifactSubject, ...roleInput } = baseInput;
	void _submission;
	void _artifactSubject;
	const input = {
		...roleInput,
		name: "provider_targeted_validator",
		schema: "https://gentle-ai.dev/schema/review/targeted-validator/v1",
		captureOperation: "review.capture-validation",
		arguments: [
			{ name: "lineage", value: closureLineage, token: `--lineage=${closureLineage}` },
			{ name: "target", value: SHA, token: `--target=${SHA}` },
			{ name: "agent", value: "pi", token: "--agent=pi" },
			{ name: "execute", value: "true", token: "--execute=true" },
		],
	} as unknown as ReviewCollectInputV3;
	const roleStatus = { ...status(closureLineage), nextTransition: { kind: "collect", reasonCode: "provider_role_required", collect: { inputs: [input] } } } as ReviewStatusV3;
	const native = {
		targetStatus: async () => roleStatus,
		captureProviderRole: async (request: { captureOperation: string }) => {
			assert.equal(request.captureOperation, "review.capture-validation");
			return { schema: "gentle-ai.review-last-event-closure/v1", operation: "review/capture-validation", lineageId: closureLineage, state: "approved", storeRevision: SHA };
		},
	} as unknown as NativeReviewCli;
	const result = await __testing.executeReviewCaptureOperation({ lineageId: closureLineage, collectBinding: JSON.stringify(input) }, process.cwd(), native);
	assert.equal(result.status, "closed");
	assert.equal(result.outcome, "native-last-event-closure");
	assert.equal("correction_target_identity" in result, false);
});

test("approved capture closure envelope carries additive next_action alongside untouched raw acknowledgement", async () => {
	const closureLineage = "review-approved-closure-next-action";
	const input = {
		name: "provider_targeted_validator",
		schema: "https://gentle-ai.dev/schema/review/targeted-validator/v1",
		captureOperation: "review.capture-validation",
		arguments: [
			{ name: "lineage", value: closureLineage, token: `--lineage=${closureLineage}` },
			{ name: "target", value: SHA, token: `--target=${SHA}` },
			{ name: "agent", value: "pi", token: "--agent=pi" },
			{ name: "execute", value: "true", token: "--execute=true" },
		],
	} as unknown as ReviewCollectInputV3;
	const roleStatus = { ...status(closureLineage), nextTransition: { kind: "collect", reasonCode: "provider_role_required", collect: { inputs: [input] } } } as ReviewStatusV3;
	const ackContinuation = {
		operation: "review.acknowledge-approved",
		command: "gentle-ai review acknowledge-approved --provider-vector",
		arguments: [
			{ name: "cwd", value: process.cwd(), token: `--cwd=${process.cwd()}` },
			{ name: "lineage", value: closureLineage, token: `--lineage=${closureLineage}` },
			{ name: "target", value: SHA, token: `--target=${SHA}` },
			{ name: "expected-revision", value: SHA, token: `--expected-revision=${SHA}` },
			{ name: "token", value: "provider-tok", token: "--token=provider-tok" },
		],
		preconditions: [{ name: "state", value: "approved" }],
		binding: { lineageId: closureLineage, revision: SHA, targetIdentity: SHA },
	};
	const native = {
		targetStatus: async () => roleStatus,
		captureProviderRole: async () => ({
			schema: "gentle-ai.review-last-event-closure/v1",
			operation: "review/capture-validation",
			lineageId: closureLineage,
			state: "approved",
			action: "approved by validator",
			storeRevision: SHA,
			acknowledgement: {
				operation: "review.acknowledge-approved",
				command: "gentle-ai review acknowledge-approved --provider-vector",
				arguments: ackContinuation.arguments,
				preconditions: ackContinuation.preconditions,
				binding: ackContinuation.binding,
				raw: ackContinuation,
			},
		}),
	} as unknown as NativeReviewCli;
	const result = await __testing.executeReviewCaptureOperation({ lineageId: closureLineage, collectBinding: JSON.stringify(input) }, process.cwd(), native);
	assert.equal(result.status, "closed");
	assert.equal(result.outcome, "native-last-event-closure");
	assert.equal(result.next_action, `gentle_review {"operation":"acknowledge-approved","lineageId":"${closureLineage}"}`);
	assert.equal((result.closure as { next_action?: string }).next_action, `gentle_review {"operation":"acknowledge-approved","lineageId":"${closureLineage}"}`);
	assert.deepEqual((result.closure as { acknowledgement?: unknown }).acknowledgement, ackContinuation);
});

test("approved capture closure envelope preserves workspaceRoot in next_action when distinct from process cwd", async (t) => {
	const closureLineage = "review-approved-closure-next-action-worktree";
	const worktreeRoot = repository(t);
	const input = {
		name: "provider_targeted_validator",
		schema: "https://gentle-ai.dev/schema/review/targeted-validator/v1",
		captureOperation: "review.capture-validation",
		arguments: [
			{ name: "lineage", value: closureLineage, token: `--lineage=${closureLineage}` },
			{ name: "target", value: SHA, token: `--target=${SHA}` },
			{ name: "agent", value: "pi", token: "--agent=pi" },
			{ name: "execute", value: "true", token: "--execute=true" },
		],
	} as unknown as ReviewCollectInputV3;
	const roleStatus = { ...status(closureLineage), nextTransition: { kind: "collect", reasonCode: "provider_role_required", collect: { inputs: [input] } } } as ReviewStatusV3;
	const ackContinuation = {
		operation: "review.acknowledge-approved",
		command: "gentle-ai review acknowledge-approved --provider-vector",
		arguments: [
			{ name: "cwd", value: worktreeRoot, token: `--cwd=${worktreeRoot}` },
			{ name: "lineage", value: closureLineage, token: `--lineage=${closureLineage}` },
			{ name: "target", value: SHA, token: `--target=${SHA}` },
			{ name: "expected-revision", value: SHA, token: `--expected-revision=${SHA}` },
			{ name: "token", value: "provider-tok", token: "--token=provider-tok" },
		],
		preconditions: [{ name: "state", value: "approved" }],
		binding: { lineageId: closureLineage, revision: SHA, targetIdentity: SHA },
	};
	const native = {
		targetStatus: async () => roleStatus,
		captureProviderRole: async () => ({
			schema: "gentle-ai.review-last-event-closure/v1",
			operation: "review/capture-validation",
			lineageId: closureLineage,
			state: "approved",
			action: "approved by validator",
			storeRevision: SHA,
			acknowledgement: {
				operation: "review.acknowledge-approved",
				command: "gentle-ai review acknowledge-approved --provider-vector",
				arguments: ackContinuation.arguments,
				preconditions: ackContinuation.preconditions,
				binding: ackContinuation.binding,
				raw: ackContinuation,
			},
		}),
	} as unknown as NativeReviewCli;
	const result = await __testing.executeReviewCaptureOperation({ lineageId: closureLineage, collectBinding: JSON.stringify(input), workspaceRoot: worktreeRoot }, worktreeRoot, native);
	assert.equal(result.status, "closed");
	assert.equal(result.outcome, "native-last-event-closure");
	assert.equal(result.next_action, `gentle_review {"operation":"acknowledge-approved","lineageId":"${closureLineage}","workspaceRoot":${JSON.stringify(worktreeRoot)}}`);
	assert.equal((result.closure as { next_action?: string }).next_action, `gentle_review {"operation":"acknowledge-approved","lineageId":"${closureLineage}","workspaceRoot":${JSON.stringify(worktreeRoot)}}`);
	assert.deepEqual((result.closure as { acknowledgement?: unknown }).acknowledgement, ackContinuation);
});

test("targeted-validator captures echo the distinct provider correction target identity", async () => {
	const closureLineage = "review-validator-correction-target";
	const correctionTarget = `sha256:${"d".repeat(64)}`;
	const baseInput = collectInput(closureLineage);
	const { submission: _submission, artifactSubject: _artifactSubject, ...roleInput } = baseInput;
	void _submission;
	void _artifactSubject;
	const input = {
		...roleInput,
		name: "provider_targeted_validator",
		schema: "https://gentle-ai.dev/schema/review/targeted-validator/v1",
		captureOperation: "review.capture-validation",
		arguments: [
			{ name: "lineage", value: closureLineage, token: `--lineage=${closureLineage}` },
			{ name: "target", value: correctionTarget, token: `--target=${correctionTarget}` },
			{ name: "agent", value: "pi", token: "--agent=pi" },
			{ name: "execute", value: "true", token: "--execute=true" },
		],
		validationRequest: { correctionTargetIdentity: correctionTarget },
	} as unknown as ReviewCollectInputV3;
	const roleStatus = { ...status(closureLineage), nextTransition: { kind: "collect", reasonCode: "provider_role_required", collect: { inputs: [input] } } } as ReviewStatusV3;
	const native = {
		targetStatus: async () => roleStatus,
		captureProviderRole: async () => ({ schema: "gentle-ai.review-last-event-closure/v1", operation: "review/capture-validation", lineageId: closureLineage, state: "approved", storeRevision: SHA }),
	} as unknown as NativeReviewCli;
	const result = await __testing.executeReviewCaptureOperation({ lineageId: closureLineage, collectBinding: JSON.stringify(input) }, process.cwd(), native);
	assert.equal(result.outcome, "native-last-event-closure");
	assert.equal(result.correction_target_identity, correctionTarget);
});

test("capture schema and guidance name diff-line units apart from the frozen logical correction budget", () => {
	const tools = new Map<string, { description: string; promptGuidelines?: readonly string[]; parameters: unknown }>();
	createGentleAiExtension({ nativeReviewCli: null })({
		on() {},
		registerTool(definition: { name: string; description: string; promptGuidelines?: readonly string[]; parameters: unknown }) { tools.set(definition.name, definition); },
		registerCommand() {},
	} as unknown as ExtensionAPI);
	const capture = tools.get("gentle_review_capture");
	const controller = tools.get("gentle_review");
	assert.ok(capture);
	assert.ok(controller);
	const schema = JSON.stringify(capture.parameters);
	assert.match(schema, /diff lines/);
	assert.match(schema, /logical correction budget/);
	const captureGuidance = (capture.promptGuidelines ?? []).join("\n");
	assert.match(captureGuidance, /diff lines/);
	assert.match(captureGuidance, /logical correction budget/);
	const controllerGuidance = (controller.promptGuidelines ?? []).join("\n");
	assert.match(controllerGuidance, /logical correction/);
	assert.match(controllerGuidance, /diff lines/);
});

test("correction-plan collection demands provider-bounded lines, then returns its terminal closure", async () => {
	const lineageId = "review-correction";
	const input = {
		name: "correction_plan",
		schema: "https://gentle-ai.dev/schema/review/correction-plan/v1",
		captureOperation: "review.capture-correction-plan",
		arguments: [
			{ name: "lineage", value: lineageId, token: `--lineage=${lineageId}` },
			{ name: "target", value: SHA, token: `--target=${SHA}` },
		],
		submission: {
			operationToken: "capture-correction-plan",
			argumentTokens: [`--lineage=${lineageId}`, "--correction-lines={{value}}"],
			values: [{ slot: "correction_lines", domain: "integer", substitutionLocation: 1, minimum: 2, maximum: 8 }],
		},
	} as unknown as ReviewCollectInputV3;
	const planStatus = { ...status(lineageId), nextTransition: { kind: "collect", reasonCode: "correction_plan_required", collect: { inputs: [input] } } } as ReviewStatusV3;
	let captures = 0;
	const native = {
		targetStatus: async () => planStatus,
		captureCorrectionPlan: async (request: { correctionLines: number; argumentTokens: readonly string[] }) => {
			captures += 1;
			assert.equal(request.correctionLines, 3);
			assert.deepEqual(request.argumentTokens, [`--lineage=${lineageId}`, "--correction-lines={{value}}"]);
			return { schema: "gentle-ai.review-last-event-closure/v1", operation: "review.capture-correction-plan", lineageId, state: "approved", storeRevision: SHA };
		},
	} as unknown as NativeReviewCli;
	const binding = JSON.stringify(input);
	const required = await __testing.executeReviewCaptureOperation({ lineageId, collectBinding: binding }, process.cwd(), native);
	assert.equal(required.outcome, "correction-lines-required");
	const complete = await __testing.executeReviewCaptureOperation({ lineageId, collectBinding: binding, correctionLines: 3 }, process.cwd(), native);
	assert.equal(complete.outcome, "native-last-event-closure");
	assert.equal(captures, 1);
});

test("capture refuses a stale binding before any provider mutation", async () => {
	const lineageId = "review-stale-binding";
	const current = collectInput(lineageId);
	const native = {
		targetStatus: async () => status(lineageId),
		captureResult: async () => { throw new Error("must not capture"); },
	} as unknown as NativeReviewCli;
	const stale = { ...current, arguments: [...current.arguments, { name: "unexpected", value: "drift", token: "--unexpected=drift" }] };
	const result = await __testing.executeReviewCaptureOperation({ lineageId, collectBinding: JSON.stringify(stale) }, process.cwd(), native);
	assert.equal(result.outcome, "capture-binding-rejected");
	assert.equal(result.mutation_outcome, "none");
	const foreign = { ...current, arguments: current.arguments.map((argument) => argument.name === "lineage" ? { ...argument, value: "foreign-lineage", token: "--lineage=foreign-lineage" } : argument) };
	const foreignResult = await __testing.executeReviewCaptureOperation({ lineageId, collectBinding: JSON.stringify(foreign) }, process.cwd(), native);
	assert.equal(foreignResult.outcome, "capture-binding-rejected");
	assert.equal(foreignResult.mutation_outcome, "none");
});

test("ordinary START rejects unknown, legacy-policy, and invalid focus inputs before the mode gate", async () => {
	for (const input of [
		{ mode: "ordinary", unexpected: true },
		{ mode: "ordinary", policyHash: "legacy-policy" },
		{ mode: "ordinary", focus: "not-a-native-focus" },
	]) {
		let statusCalls = 0;
		const native = {
			reviewMode: async () => { throw new Error("mode gate must not run"); },
			targetStatus: async () => { statusCalls += 1; return status("unreachable"); },
		} as unknown as NativeReviewCli;
		const result = await __testing.executeReviewControllerOperation({ operation: "start", input: JSON.stringify(input) }, process.cwd(), native);
		assert.match(String(result.outcome), /^native-start-/);
		assert.equal(result.mutation_outcome, "none");
		assert.equal(statusCalls, 0);
	}
});

test("ordinary START preserves a target STATUS failure instead of constructing compact fallback authority", async () => {
	const native = {
		targetStatus: async () => { throw new NativeReviewCliError(NATIVE_REVIEW_ERROR_CODE.OUTPUT_LIMIT, "review/status", true, false, "status too large"); },
	} as unknown as NativeReviewCli;
	const result = await __testing.executeReviewControllerOperation({ operation: "start", input: JSON.stringify({ mode: "ordinary" }) }, process.cwd(), native);
	assert.equal(result.status, "blocked");
	assert.equal(result.outcome, "native-operation-failed");
	assert.equal(result.mutation_outcome, "none");
	assert.equal((result.diagnostics as { error_code?: string }).error_code, NATIVE_REVIEW_ERROR_CODE.OUTPUT_LIMIT);
});

test("ordinary START leaves the review-mode gate dark when the native client does not expose it", async (t) => {
	const cwd = repository(t);
	const native = {
		targetStatus: async () => startStatus(cwd),
		start: async () => ({ lineageId: "dark-mode-lineage", state: "reviewing", riskLevel: "medium", selectedLenses: ["review-reliability"], changedFiles: 1, changedLines: 1, correctionBudget: 1, action: "created", lensesRequired: true, riskReasons: [] }),
	} as unknown as NativeReviewCli;
	const result = await __testing.executeReviewControllerOperation({ operation: "start", input: JSON.stringify({ mode: "ordinary" }) }, cwd, native);
	assert.equal(result.operation, "start");
	assert.equal((result.result as { lineage_id?: string }).lineage_id, "dark-mode-lineage");
});

test("current STATUS binding allows exactly one provider capture and never follows a retired lifecycle route", async () => {
	const lineageId = "last-event-provider-role";
	const base = collectInput(lineageId);
	const { submission: _submission, artifactSubject: _artifactSubject, ...withoutReviewerDocument } = base;
	void _submission;
	void _artifactSubject;
	const input = {
		...withoutReviewerDocument,
		name: "provider_refuter",
		schema: "https://gentle-ai.dev/schema/review/refuter/v1",
		captureOperation: "review.capture-refuter",
		arguments: [
			{ name: "lineage", value: lineageId, token: `--lineage=${lineageId}` },
			{ name: "target", value: SHA, token: `--target=${SHA}` },
			{ name: "agent", value: "pi", token: "--agent=pi" },
			{ name: "execute", value: "true", token: "--execute=true" },
		],
	} as unknown as ReviewCollectInputV3;
	let statusCalls = 0;
	let captureCalls = 0;
	const native = {
		targetStatus: async () => {
			statusCalls += 1;
			return { ...status(lineageId), nextTransition: { kind: "collect", reasonCode: "provider_role_required", collect: { inputs: [input] } } } as ReviewStatusV3;
		},
		captureProviderRole: async (request: { captureOperation: string; argumentTokens: readonly string[] }) => {
			captureCalls += 1;
			assert.equal(request.captureOperation, "review.capture-refuter");
			assert.deepEqual(request.argumentTokens, [`--lineage=${lineageId}`, `--target=${SHA}`, "--agent=pi", "--execute=true"]);
			return { schema: "gentle-ai.review-last-event-closure/v1", operation: "review.capture-refuter", lineageId, state: "approved", storeRevision: SHA };
		},
	} as unknown as NativeReviewCli;
	const result = await __testing.executeReviewCaptureOperation({ lineageId, collectBinding: JSON.stringify(input) }, process.cwd(), native);
	assert.equal(result.outcome, "native-last-event-closure");
	assert.equal(result.status, "closed");
	assert.equal(statusCalls, 1);
	assert.equal(captureCalls, 1);
});

test("ordinary START transports native focus and safe policy inputs without rebuilding provider authority", async (t) => {
	const cwd = repository(t);
	const seen: Array<Record<string, unknown>> = [];
	mkdirSync(join(cwd, ".gentle-ai", "policies"), { recursive: true });
	const policyPath = join(cwd, ".gentle-ai", "policies", "focus.json");
	writeFileSync(policyPath, "{}\n");
	const native = {
		targetStatus: async () => startStatus(cwd),
		start: async (request: Record<string, unknown>) => {
			seen.push(request);
			return { lineageId: `focus-${seen.length}`, state: "reviewing", riskLevel: "medium", selectedLenses: ["review-reliability"], changedFiles: 1, changedLines: 1, correctionBudget: 1, action: "created", lensesRequired: true, riskReasons: [] };
		},
	} as unknown as NativeReviewCli;
	for (const focus of [undefined, "risk", "resilience", "readability", "reliability"] as const) {
		const input = { mode: "ordinary", ...(focus === undefined ? {} : { focus }), ...(focus === "risk" ? { policyPath: ".gentle-ai/policies/focus.json" } : {}) };
		const result = await __testing.executeReviewControllerOperation({ operation: "start", input: JSON.stringify(input) }, cwd, native);
		assert.equal(result.operation, "start");
	}
	assert.equal(seen.length, 5);
	assert.equal("focus" in seen[0]!, false);
	assert.equal(seen[1]?.focus, "risk");
	assert.equal(seen[1]?.policyPath, policyPath);
	assert.deepEqual(seen.slice(2).map((request) => request.focus), ["resilience", "readability", "reliability"]);

	let statusCalls = 0;
	for (const input of [
		{ mode: "ordinary", focus: "unsupported" },
		{ mode: "ordinary", policyHash: "retired-local-policy" },
		{ mode: "ordinary", policyPath: "../outside" },
	]) {
		const rejected = await __testing.executeReviewControllerOperation({ operation: "start", input: JSON.stringify(input) }, cwd, {
			targetStatus: async () => { statusCalls += 1; return startStatus(cwd); },
		} as unknown as NativeReviewCli);
		assert.match(String(rejected.outcome), /^native-start-/);
		assert.equal(rejected.mutation_outcome, "none");
	}
	assert.equal(statusCalls, 0);
});

test("INSPECT forwards an explicit committed-only base selector to negotiated STATUS", async (t) => {
	const cwd = repository(t);
	const baseRef = execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).trim();
	const requests: Array<Record<string, unknown>> = [];
	const native = {
		targetStatus: async (request: Record<string, unknown>) => {
			requests.push(request);
			return startStatus(cwd, baseRef);
		},
	} as unknown as NativeReviewCli;

	const result = await __testing.executeReviewControllerOperation(
		{ operation: "inspect", input: JSON.stringify({ baseRef, committedOnly: true }) },
		cwd,
		native,
	);

	assert.equal(result.status, "ready");
	assert.deepEqual(
		requests.map(({ baseRef: selectedBase, committedOnly }) => ({ baseRef: selectedBase, committedOnly })),
		[{ baseRef, committedOnly: true }],
	);
});

test("INSPECT rejects malformed committed-range selectors before negotiated STATUS", async (t) => {
	const cwd = repository(t);
	let targetCalls = 0;
	const native = {
		targetStatus: async () => {
			targetCalls += 1;
			return startStatus(cwd);
		},
	} as unknown as NativeReviewCli;

	for (const { input, reason, field } of [
		{ input: { baseRef: "HEAD", committedOnly: false }, reason: "committed-only-required" },
		{ input: { baseRef: "HEAD" }, reason: "committed-only-required" },
		{ input: { committedOnly: true }, reason: "committed-only-invalid" },
		{ input: { baseRef: " HEAD", committedOnly: true }, reason: "base-ref-invalid" },
		{ input: { baseRef: 42, committedOnly: true }, reason: "base-ref-invalid" },
		{ input: { baseRef: "HEAD", committedOnly: true, mode: "ordinary" }, reason: "unknown-field", field: "mode" },
	]) {
		const rejected = await __testing.executeReviewControllerOperation(
			{ operation: "inspect", input: JSON.stringify(input) },
			cwd,
			native,
		);
		assert.equal(rejected.status, "blocked");
		assert.equal(rejected.reason, reason);
		assert.equal(rejected.field, field);
		assert.equal(rejected.outcome, "native-inspect-input-invalid");
		assert.equal(rejected.mutation_performed, false);
		assert.equal(rejected.mutation_outcome, "none");
		assert.equal(targetCalls, 0);
	}
	assert.equal(targetCalls, 0);
});

test("INSPECT accepts empty object and empty string input for ambient inspection", async (t) => {
	const cwd = repository(t);
	let targetCalls = 0;
	const requests: Array<Record<string, unknown>> = [];
	const native = {
		targetStatus: async (request: Record<string, unknown>) => {
			targetCalls += 1;
			requests.push(request);
			return startStatus(cwd);
		},
	} as unknown as NativeReviewCli;

	for (const input of ["{}", "", "   "]) {
		const result = await __testing.executeReviewControllerOperation(
			{ operation: "inspect", input },
			cwd,
			native,
		);
		assert.equal(result.status, "ready", `expected ready for input ${JSON.stringify(input)}`);
	}
	assert.equal(targetCalls, 3);
	for (const request of requests) {
		assert.equal(request.baseRef, undefined);
		assert.equal(request.committedOnly, undefined);
	}
});

test("INSPECT ambient input with top-level selected-empty stays read-only when selection is not required", async (t) => {
	const cwd = repository(t);
	const requests: Array<Record<string, unknown>> = [];
	let mutationCalls = 0;
	const mutationMethods = [
		"start", "answerConsent", "reclaim", "recover", "abandon",
		"captureResult", "captureCorrectionPlan", "captureProviderRole", "captureUnachievableLens",
		"reviewMode",
	] as const satisfies readonly (keyof NativeReviewCli)[];
	const mutationSpies = Object.fromEntries(mutationMethods.map((method) => [method, async () => {
		mutationCalls += 1;
		throw new Error(`Unexpected NativeReviewCli.${method} call during ambient INSPECT`);
	}]));
	const native = {
		...mutationSpies,
		targetStatus: async (request: Record<string, unknown>) => {
			requests.push(request);
			return startStatus(cwd);
		},
	} as unknown as NativeReviewCli;
	for (const input of [undefined, "{}", "", "   "]) {
		const parameters = { operation: "inspect", ...(input === undefined ? {} : { input }), untrackedScope: "select", intendedUntracked: [] };
		const result = await __testing.executeReviewControllerOperation(parameters, cwd, native);
		assert.equal(result.status, "ready");
		assert.equal(mutationCalls, 0, `unexpected mutation for input ${JSON.stringify(input)}`);
		assert.equal(result.untracked_selection, "not-required");
		assert.deepEqual(parameters.intendedUntracked, []);
	}
	assert.equal(requests.length, 4);
	for (const request of requests) {
		assert.equal(request.cwd, cwd);
		assert.equal("baseRef" in request, false);
		assert.equal("committedOnly" in request, false);
		// Without a provider selection stop, no selection submission is needed.
		assert.equal("untrackedScope" in request, false);
		assert.equal("intendedUntracked" in request, false);
	}
});

test("ordinary START keeps default and explicit base selection fail-closed before native mutation", async (t) => {
	const cwd = repository(t);
	let targetCalls = 0;
	const native = {
		targetStatus: async () => { targetCalls += 1; return startStatus(cwd); },
		start: async () => { throw new Error("must not start"); },
	} as unknown as NativeReviewCli;
	for (const input of [
		{ mode: "ordinary", baseRef: "missing-base", committedOnly: true },
		{ mode: "ordinary", baseRef: "HEAD", committedOnly: false },
		{ mode: "ordinary", baseRef: " HEAD", committedOnly: true },
		{ mode: "ordinary", committedOnly: true },
	]) {
		const rejected = await __testing.executeReviewControllerOperation({ operation: "start", input: JSON.stringify(input) }, cwd, native);
		assert.match(String(rejected.outcome), /^native-start-/);
		assert.equal(rejected.mutation_outcome, "none");
	}
	assert.equal(targetCalls, 0);
});

test("START and consent ambiguity reconciliation register their returned committed collect route", async (t) => {
	const cwd = repository(t), baseRef = execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).trim();
	const lineageId = "reconciled-collect", input = correctionPlanInput(lineageId), unknown = () => { throw new NativeReviewCliError(NATIVE_REVIEW_ERROR_CODE.NON_ZERO, "review/start", true, true, "unknown mutation"); };
	const selectors = (requests: readonly Record<string, unknown>[]) => requests.map(({ baseRef: base, committedOnly }) => ({ baseRef: base, committedOnly }));
	const directRequests: Array<Record<string, unknown>> = [], directRoutes = new Map();
	let directStartCalls = 0;
	const directNative = {
		targetStatus: async (request: Record<string, unknown>) => { directRequests.push(request); return directRequests.length === 1 ? startStatus(cwd, baseRef) : status(lineageId, [input]); },
		start: () => { directStartCalls += 1; return unknown(); },
		captureCorrectionPlan: async () => ({ schema: "gentle-ai.review-last-event-closure/v1", operation: "review.capture-correction-plan", lineageId, state: "correction_required", storeRevision: SHA }),
	} as unknown as NativeReviewCli;
	const directStart = await __testing.executeReviewControllerOperation({ operation: "start", input: JSON.stringify({ mode: "ordinary", baseRef, committedOnly: true }) }, cwd, directNative, undefined, undefined, undefined, directRoutes);
	assert.deepEqual({ outcome: directStart.outcome, status: directStart.status, mutationOutcome: directStart.mutation_outcome, startCalls: directStartCalls, statusCalls: directRequests.length }, { outcome: "native-mutation-status-reconciled", status: "blocked", mutationOutcome: "unknown", startCalls: 1, statusCalls: 2 });
	assert.equal((directStart.diagnostics as { error_code?: string }).error_code, NATIVE_REVIEW_ERROR_CODE.NON_ZERO);
	assert.equal("next_action" in directStart, false);
	const directCapture = await __testing.executeReviewCaptureOperation({ lineageId, collectBinding: bindingOf(directStart), correctionLines: 1 }, cwd, directNative, undefined, undefined, directRoutes, true);
	const consent = decodeReviewConsentV3(JSON.parse(readFileSync(join(process.cwd(), "tests", "fixtures", "devbinary", "consent-v3.captured.json"), "utf8")));
	const consentRequests: Array<Record<string, unknown>> = [], consentRoutes = new Map(), registry = new PendingReviewConsentRegistry(), session = Symbol("consent-session");
	const consentNative = {
		targetStatus: async (request: Record<string, unknown>) => { consentRequests.push(request); return consentRequests.length === 1 ? startStatus(cwd, baseRef) : status(lineageId, [input]); },
		start: async () => { throw new NativeReviewConsentRequiredError(consent); },
		answerConsent: unknown,
		captureCorrectionPlan: directNative.captureCorrectionPlan,
	} as unknown as NativeReviewCli;
	const run = (parameters: Record<string, unknown>) => __testing.executeReviewControllerOperation(parameters, cwd, consentNative, undefined, undefined, undefined, consentRoutes, registry, session);
	const pending = await run({ operation: "start", input: JSON.stringify({ mode: "ordinary", baseRef, committedOnly: true }) });
	await run({ operation: "answer-consent", input: JSON.stringify({ consentBinding: pending.consent_binding, answer: "granted" }) });
	const consentCapture = await __testing.executeReviewCaptureOperation({ lineageId, collectBinding: JSON.stringify(input), correctionLines: 1 }, cwd, consentNative, undefined, undefined, consentRoutes, true);
	assert.deepEqual({
		outcomes: [directCapture.outcome, consentCapture.outcome],
		directStartCalls,
		selectors: [selectors(directRequests), selectors(consentRequests)],
	}, {
		outcomes: ["native-last-event-closure", "native-last-event-closure"],
		directStartCalls: 1,
		selectors: [Array.from({ length: 3 }, () => ({ baseRef, committedOnly: true })), Array.from({ length: 3 }, () => ({ baseRef, committedOnly: true }))],
	});
});

test("ordinary START refuses a target projection that no longer matches the frozen candidate", async (t) => {
	const cwd = repository(t);
	let startCalls = 0;
	const target = startStatus(cwd);
	target.projection = { ...target.projection, currentCandidateTree: "c".repeat(40) };
	const result = await __testing.executeReviewControllerOperation({ operation: "start", input: JSON.stringify({ mode: "ordinary" }) }, cwd, {
		targetStatus: async () => target,
		start: async () => { startCalls += 1; throw new Error("must not start"); },
	} as unknown as NativeReviewCli);
	assert.equal(result.outcome, "native-operation-failed");
	assert.equal(result.mutation_outcome, "none");
	assert.equal(startCalls, 0);
});

// gentle-pi#455: a consent binding one active Pi session's START created must
// be answerable from another active session presenting the same opaque
// binding id -- consent bindings are not partitioned by which session's
// START created them, only by the repository and candidate they are scoped to.
test("answer-consent resolves a valid binding presented by a different active Pi session", async (t) => {
	const cwd = repository(t);
	const consent = decodeReviewConsentV3(JSON.parse(readFileSync(join(process.cwd(), "tests", "fixtures", "devbinary", "consent-v3.captured.json"), "utf8")));
	const registry = new PendingReviewConsentRegistry();
	const sessionA = Symbol("session-a"), sessionB = Symbol("session-b");
	let answerCalls = 0;
	const native = {
		targetStatus: async () => startStatus(cwd),
		start: async () => { throw new NativeReviewConsentRequiredError(consent); },
		answerConsent: async () => {
			answerCalls += 1;
			return { kind: "granted", start: { lineageId: "cross-session", state: "reviewing", riskLevel: "low", selectedLenses: [], changedFiles: 1, changedLines: 1, correctionBudget: 1, action: "created", lensesRequired: false, riskReasons: [] } };
		},
	} as unknown as NativeReviewCli;
	const started = await __testing.executeReviewControllerOperation({ operation: "start", input: JSON.stringify({ mode: "ordinary" }) }, cwd, native, undefined, undefined, undefined, undefined, registry, sessionA);
	assert.equal(typeof started.consent_binding, "string", JSON.stringify(started));
	const answered = await __testing.executeReviewControllerOperation({ operation: "answer-consent", input: JSON.stringify({ consentBinding: started.consent_binding, answer: "granted" }) }, cwd, native, undefined, undefined, undefined, undefined, registry, sessionB);
	assert.equal(answerCalls, 1, JSON.stringify(answered));
	assert.equal((answered.result as { lineage_id?: string } | undefined)?.lineage_id, "cross-session", JSON.stringify(answered));
	assert.notEqual(answered.status, "blocked", JSON.stringify(answered));
});

// gentle-pi#455: cross-session resolution must still enforce single use --
// once a binding is answered by any session, no session (including the one
// whose START created it) may answer it again.
test("a consumed consent binding cannot be answered a second time from any session", async (t) => {
	const cwd = repository(t);
	const consent = decodeReviewConsentV3(JSON.parse(readFileSync(join(process.cwd(), "tests", "fixtures", "devbinary", "consent-v3.captured.json"), "utf8")));
	const registry = new PendingReviewConsentRegistry();
	const sessionA = Symbol("session-a"), sessionB = Symbol("session-b");
	let answerCalls = 0;
	const native = {
		targetStatus: async () => startStatus(cwd),
		start: async () => { throw new NativeReviewConsentRequiredError(consent); },
		answerConsent: async () => {
			answerCalls += 1;
			return { kind: "granted", start: { lineageId: "single-use", state: "reviewing", riskLevel: "low", selectedLenses: [], changedFiles: 1, changedLines: 1, correctionBudget: 1, action: "created", lensesRequired: false, riskReasons: [] } };
		},
	} as unknown as NativeReviewCli;
	const started = await __testing.executeReviewControllerOperation({ operation: "start", input: JSON.stringify({ mode: "ordinary" }) }, cwd, native, undefined, undefined, undefined, undefined, registry, sessionA);
	const binding = started.consent_binding as string;
	const first = await __testing.executeReviewControllerOperation({ operation: "answer-consent", input: JSON.stringify({ consentBinding: binding, answer: "granted" }) }, cwd, native, undefined, undefined, undefined, undefined, registry, sessionB);
	assert.equal(answerCalls, 1, JSON.stringify(first));
	const replay = await __testing.executeReviewControllerOperation({ operation: "answer-consent", input: JSON.stringify({ consentBinding: binding, answer: "granted" }) }, cwd, native, undefined, undefined, undefined, undefined, registry, sessionA);
	assert.equal(answerCalls, 1, JSON.stringify(replay));
	assert.equal(replay.status, "blocked", JSON.stringify(replay));
	assert.equal(replay.outcome, "consent-binding-stale", JSON.stringify(replay));
	assert.equal((replay.diagnostics as { code?: string } | undefined)?.code, "consent-binding-already-consumed", JSON.stringify(replay));
});

// gentle-pi#455 correction: cross-session resolution looks a binding up by
// its opaque id alone, so it must independently refuse an answer presented
// from a different repository than the one its owning START minted it for,
// without ever running the mode gate or native answerConsent, and without
// consuming the binding -- leaving it answerable from the right repository.
test("answer-consent refuses a binding presented from a different repository than the one its START minted, and leaves it answerable from the right one", async (t) => {
	const cwdA = repository(t), cwdB = repository(t);
	const consent = decodeReviewConsentV3(JSON.parse(readFileSync(join(process.cwd(), "tests", "fixtures", "devbinary", "consent-v3.captured.json"), "utf8")));
	const registry = new PendingReviewConsentRegistry();
	const sessionA = Symbol("session-a"), sessionB = Symbol("session-b");
	let answerCalls = 0;
	const native = {
		targetStatus: async () => startStatus(cwdA),
		start: async () => { throw new NativeReviewConsentRequiredError(consent); },
		answerConsent: async () => {
			answerCalls += 1;
			return { kind: "granted", start: { lineageId: "right-repo", state: "reviewing", riskLevel: "low", selectedLenses: [], changedFiles: 1, changedLines: 1, correctionBudget: 1, action: "created", lensesRequired: false, riskReasons: [] } };
		},
	} as unknown as NativeReviewCli;
	const started = await __testing.executeReviewControllerOperation({ operation: "start", input: JSON.stringify({ mode: "ordinary" }) }, cwdA, native, undefined, undefined, undefined, undefined, registry, sessionA);
	const binding = started.consent_binding as string;
	const wrongRepo = await __testing.executeReviewControllerOperation({ operation: "answer-consent", input: JSON.stringify({ consentBinding: binding, answer: "granted" }) }, cwdB, native, undefined, undefined, undefined, undefined, registry, sessionB);
	assert.equal(answerCalls, 0, JSON.stringify(wrongRepo));
	assert.equal(wrongRepo.status, "blocked", JSON.stringify(wrongRepo));
	assert.equal(wrongRepo.outcome, "consent-binding-repository-mismatch", JSON.stringify(wrongRepo));
	assert.equal((wrongRepo.diagnostics as { code?: string } | undefined)?.code, "consent-binding-repository-mismatch", JSON.stringify(wrongRepo));
	assert.equal(wrongRepo.mutation_performed, false, JSON.stringify(wrongRepo));
	const rightRepo = await __testing.executeReviewControllerOperation({ operation: "answer-consent", input: JSON.stringify({ consentBinding: binding, answer: "granted" }) }, cwdA, native, undefined, undefined, undefined, undefined, registry, sessionA);
	assert.equal(answerCalls, 1, JSON.stringify(rightRepo));
	assert.equal((rightRepo.result as { lineage_id?: string } | undefined)?.lineage_id, "right-repo", JSON.stringify(rightRepo));
});

// gentle-pi#323: within the live consent TTL window, a content-independent
// replay key let a second ordinary START reuse the first START's still-live
// (never lineage-bound) frozen candidate view even though the live candidate
// content changed underneath it, and then dead-ended at
// candidate-target-projection-drift instead of minting a fresh view and a
// fresh consent envelope. An intended-untracked selection is retained across
// both calls so the pre-existing empty-untracked drift-recovery branch does
// not mask the general content-change gap this covers.
test("ordinary START mints a fresh candidate view when candidate content changes within the live consent TTL window", async (t) => {
	const candidateViews = new CandidateViewRegistry();
	t.after(() => candidateViews.cleanupAll());
	const cwd = repository(t);
	writeFileSync(join(cwd, "extra.md"), "kept\n");
	const consent = decodeReviewConsentV3(JSON.parse(readFileSync(join(process.cwd(), "tests", "fixtures", "devbinary", "consent-v3.captured.json"), "utf8")));
	const native = {
		targetStatus: async () => startStatus(cwd, undefined, ["extra.md"]),
		start: async () => { throw new NativeReviewConsentRequiredError(consent); },
	} as unknown as NativeReviewCli;
	const first = await __testing.executeReviewControllerOperation({ operation: "start", input: JSON.stringify({ mode: "ordinary" }) }, cwd, native, undefined, candidateViews);
	assert.equal(first.outcome, "native-review-consent-required", JSON.stringify(first));
	writeFileSync(join(cwd, "tracked.txt"), "candidate two\n");
	const second = await __testing.executeReviewControllerOperation({ operation: "start", input: JSON.stringify({ mode: "ordinary" }) }, cwd, native, undefined, candidateViews);
	assert.notEqual(second.outcome, "native-operation-failed", JSON.stringify(second));
	assert.equal(second.outcome, "native-review-consent-required", JSON.stringify(second));
	assert.notEqual(second.consent_binding, first.consent_binding, JSON.stringify(second));
});

test("controller-owned dispatch confines single and parallel graph actors to the current candidate view", async (t) => {
	const cwd = repository(t);
	const candidateViews = new CandidateViewRegistry();
	const lenses = ["review-risk", "review-resilience", "review-readability", "review-reliability"] as const;
	const { controller, toolCall } = reviewRuntime({
		targetStatus: async () => startStatus(cwd),
		start: async () => ({ lineageId: "current-4r", state: "reviewing", riskLevel: "high", selectedLenses: lenses, changedFiles: 1, changedLines: 1, correctionBudget: 1, action: "created", lensesRequired: true, riskReasons: [] }),
	} as unknown as NativeReviewCli, candidateViews);
	await controller.execute("start", { operation: "start", input: JSON.stringify({ mode: "ordinary" }) }, undefined, undefined, reviewContext(cwd));
	const current = candidateViews.resolveForLens("current-4r", "review-risk");
	try {
		const single = { agent: "review-risk", task: "Inspect", mode: "task" };
		const parallel = { agents: [...lenses], task: "Inspect", mode: "task" };
		assert.equal(await toolCall({ toolName: "subagent_run", input: single }, reviewContext(cwd)), undefined);
		assert.equal(await toolCall({ toolName: "subagent_run", input: parallel }, reviewContext(cwd)), undefined);
		for (const task of [single.task, parallel.task]) {
			assert.match(task, /Controller-owned review lineage: `current-4r`/);
			assert.match(task, new RegExp(`Frozen candidate tree: \`${current.candidateTree}\``));
			assert.match(task, /ambient contributor working directory is out of scope/);
		}
		for (const malformed of [
			{ agent: "review-risk", agents: ["review-risk"], task: "Inspect", mode: "task" },
			{ agents: ["review-risk", "worker"], task: "Inspect", mode: "task" },
			{ agent: "review-risk", task: "Inspect", mode: "background" },
		]) {
			const rejected = await toolCall({ toolName: "subagent_run", input: malformed }, reviewContext(cwd)) as { block?: boolean };
			assert.equal(rejected.block, true);
		}
	} finally {
		candidateViews.cleanup(current.token);
	}
});

test("controller forwards AbortSignal and retains typed native diagnostics without fallback authority", async (t) => {
	const cwd = repository(t);
	const controller = new AbortController();
	let targetSignal: AbortSignal | undefined;
	let startSignal: AbortSignal | undefined;
	const native = {
		targetStatus: async (request: { signal?: AbortSignal }) => { targetSignal = request.signal; return startStatus(cwd); },
		start: async (request: { signal?: AbortSignal }) => {
			startSignal = request.signal;
			return { lineageId: "signal-lineage", state: "reviewing", riskLevel: "medium", selectedLenses: ["review-reliability"], changedFiles: 1, changedLines: 1, correctionBudget: 1, action: "created", lensesRequired: true, riskReasons: [] };
		},
	} as unknown as NativeReviewCli;
	const started = await __testing.executeReviewControllerOperation({ operation: "start", input: JSON.stringify({ mode: "ordinary" }) }, cwd, native, controller.signal);
	assert.equal(started.operation, "start");
	assert.equal(targetSignal, controller.signal);
	assert.equal(startSignal, controller.signal);

	for (const operation of ["inspect", "start", "repair"] as const) {
		const input = operation === "start" ? JSON.stringify({ mode: "ordinary" }) : undefined;
		const failed = await __testing.executeReviewControllerOperation({ operation, ...(input === undefined ? {} : { input }) }, cwd, {
			targetStatus: async () => { throw new NativeReviewCliError(NATIVE_REVIEW_ERROR_CODE.PACKAGE_BINARY_MISSING, "review/status", false, false, "package binary missing"); },
		} as unknown as NativeReviewCli);
		assert.equal(failed.outcome, "native-status-package-binary-missing");
		assert.equal(failed.mutation_outcome, "none");
		assert.equal((failed.diagnostics as { error_code?: string }).error_code, NATIVE_REVIEW_ERROR_CODE.PACKAGE_BINARY_MISSING);
	}
});

// #465: a collect-state STATUS/INSPECT/START answer used to carry every
// provider collect input twice, once inside result.next_transition.collect
// and once as the canonical collectBinding string, so a four-lens review paid
// roughly 28k characters per call and again on every blocked retry. The
// consumed projection is collectBindings; the raw inputs are the duplicate.
function fourLensCollectStatus(): { raw: Record<string, unknown>; lenses: readonly string[] } {
	const captured = statusV9(JSON.parse(readFileSync(new URL("./fixtures/devbinary/status-v5-capture-result-submission.captured.json", import.meta.url), "utf8"))) as Record<string, unknown>;
	const nextTransition = captured.next_transition as { collect: { inputs: Array<Record<string, unknown>> } };
	const template = nextTransition.collect.inputs[0]!;
	const lenses = ["review-risk", "review-readability", "review-reliability", "review-resilience"] as const;
	// The captured input names its lens in the capture arguments and again in
	// the provider-owned submission tokens; rewrite every occurrence so each of
	// the four inputs is one distinct provider slot.
	const inputs = lenses.map((lens, order) => JSON.parse(JSON.stringify(template).replaceAll("review-reliability", lens).replaceAll("--order=0", `--order=${order}`)) as Record<string, unknown>);
	// The captured envelope predates the current action enumeration; the collect transition is what this test exercises.
	return { raw: { ...captured, action: "stop", next_transition: { ...nextTransition, collect: { inputs } } }, lenses };
}

function occurrences(haystack: string, needle: string): number {
	return haystack.split(needle).length - 1;
}

test("collect-state public STATUS, INSPECT, and START serialize each provider collect input exactly once", async () => {
	const { raw, lenses } = fourLensCollectStatus();
	const status = decodeReviewStatusV3(raw);
	const lineageId = status.authority!.lineageId!;
	const native = { targetStatus: async () => status } as unknown as NativeReviewCli;
	for (const parameters of [
		{ operation: "status", lineageId },
		{ operation: "inspect" },
		{ operation: "start", input: JSON.stringify({ mode: "ordinary" }) },
	] as const) {
		const result = await __testing.executeReviewControllerOperation(parameters, process.cwd(), native);
		assert.equal(result.status, "blocked", parameters.operation);
		const bindings = result.collectBindings as readonly { collectBinding: string }[];
		assert.equal(bindings.length, lenses.length, parameters.operation);
		const serialized = JSON.stringify(result);
		const projected = JSON.stringify(bindings);
		for (const lens of lenses) {
			const needle = `--lens=${lens}`;
			assert.ok(occurrences(projected, needle) > 0, `${lens} must be published through collectBindings`);
			assert.equal(occurrences(JSON.stringify(result.result), needle), 0, `${parameters.operation} must not repeat the ${lens} collect input inside result (${serialized.length} characters)`);
			assert.equal(occurrences(serialized, needle), occurrences(projected, needle), `${parameters.operation} must serialize the ${lens} collect input exactly once (${serialized.length} characters)`);
		}
		const transition = (result.result as { next_transition: { kind: string } }).next_transition;
		assert.equal(transition.kind, "collect", `${parameters.operation} keeps the transition kind so the orchestrator still sees the collect state`);
		assert.ok(serialized.length < 2 * JSON.stringify(bindings).length, `${parameters.operation} answer (${serialized.length} characters) must not double the ${JSON.stringify(bindings).length}-character binding projection`);
	}
});

test("a correction-plan binding bound to the frozen authority target is captured after the worktree drifts", async () => {
	// gentle-ai binds correction-plan collect inputs to authority_target_identity
	// (the frozen candidate), not to the live target_identity, once the
	// candidate has drifted; the host must accept the target the provider issued.
	const lineageId = "drifted-correction";
	const frozenTarget = `sha256:${"c".repeat(64)}`;
	const input = correctionPlanInput(lineageId);
	(input.arguments as { name: string; value: string; token?: string }[])[1] = { name: "target", value: frozenTarget, token: `--target=${frozenTarget}` };
	const drifted = (): ReviewStatusV3 => ({ ...status(lineageId, [input], "correction_required"), authorityTargetIdentity: frozenTarget });
	let captures = 0;
	const native = {
		targetStatus: async () => drifted(),
		captureCorrectionPlan: async () => {
			captures += 1;
			// The provider echoes the frozen target it was invoked with.
			return { schema: "gentle-ai.review-last-event-closure/v1", operation: "review.capture-correction-plan", lineageId, targetIdentity: frozenTarget, state: "correction_required", storeRevision: SHA };
		},
	} as unknown as NativeReviewCli;
	const { controller, capture } = reviewRuntime(native, new CandidateViewRegistry());
	const context = reviewContext(process.cwd());
	const listed = await controller.execute("", { operation: "status", lineageId }, undefined, undefined, context);
	const captured = await capture.execute("", { lineageId, collectBinding: bindingOf(listed.details as Record<string, unknown>), correctionLines: 1 }, undefined, undefined, context);
	assert.equal((captured.details as { outcome?: string }).outcome, "native-last-event-closure");
	assert.equal((captured.details as { mutation_outcome?: string }).mutation_outcome === "none", false);
	assert.equal(captures, 1);

	// A target that is neither the frozen authority target nor the live one stays refused.
	const foreign = correctionPlanInput(lineageId);
	(foreign.arguments as { name: string; value: string; token?: string }[])[1] = { name: "target", value: `sha256:${"d".repeat(64)}`, token: `--target=sha256:${"d".repeat(64)}` };
	const foreignNative = {
		targetStatus: async () => ({ ...status(lineageId, [foreign], "correction_required"), authorityTargetIdentity: frozenTarget }),
		captureCorrectionPlan: async () => { throw new Error("must not capture"); },
	} as unknown as NativeReviewCli;
	const runtime = reviewRuntime(foreignNative, new CandidateViewRegistry());
	const foreignListed = await runtime.controller.execute("", { operation: "status", lineageId }, undefined, undefined, context);
	const refused = await runtime.capture.execute("", { lineageId, collectBinding: bindingOf(foreignListed.details as Record<string, unknown>), correctionLines: 1 }, undefined, undefined, context);
	assert.equal((refused.details as { outcome?: string }).outcome, "capture-binding-rejected");
});

test("request context survives unrelated untracked selection and its START continuation", async (t) => {
 const { cwd, eligible, initial, target } = untrackedStopFixture(t);
 const retained = new Map(); const starts: Array<Record<string, unknown>> = [];
 const context = join(cwd, "spec.md"); writeFileSync(context, "Requested behavior");
 const native = { targetStatus: async (request: Record<string, unknown>) => "intendedUntrackedSelection" in request ? target : initial,
  start: async (request: Record<string, unknown>) => { starts.push(request); return { lineageId: "context-selected", state: "reviewing", riskLevel: "low", selectedLenses: [], changedFiles: 1, changedLines: 1, correctionBudget: 1, action: "created", lensesRequired: false, riskReasons: [], raw: {} }; }
 } as unknown as NativeReviewCli;
 const run = (parameters: Record<string, unknown>) => __testing.executeReviewControllerOperation(parameters, cwd, native, undefined, undefined, undefined, retained);
 const stopped = await run({ operation: "start", input: JSON.stringify({ mode: "ordinary", requestContextPath: "spec.md" }) });
 assert.equal(typeof stopped.selectionBinding, "string", JSON.stringify(stopped));
 const selected = await run({ operation: "select-intended-untracked", selectionBinding: stopped.selectionBinding, intendedUntracked: [eligible] });
 assert.equal(starts.length, 1, JSON.stringify(selected));
 assert.equal(starts[0].requestContextPath, context);
});

test("START with escalate and eligible untracked files still stops for the selection, then carries the escalate only in the native START", async (t) => {
 const escalate = { item: 2, reason: "changes the auth boundary" };
 for (const withEscalate of [false, true]) {
  const { cwd, eligible, initial, target } = untrackedStopFixture(t);
  const retained = new Map(), starts: Array<Record<string, unknown>> = [], statuses: Array<Record<string, unknown>> = [];
  // Like the provider: an escalation is refused on any STATUS that does not offer a fresh START.
  const native = { targetStatus: async (request: Record<string, unknown>) => {
    statuses.push(request);
    const status = "intendedUntrackedSelection" in request ? target : initial;
    if (request.escalate !== undefined && status.nextTransition?.kind !== "execute") throw new Error("invalid_request: --escalate-item can only preflight a fresh START");
    return status; },
   start: async (request: Record<string, unknown>) => { starts.push(request); return { lineageId: "escalated-selected", state: "reviewing", riskLevel: "high", selectedLenses: [], changedFiles: 1, changedLines: 1, correctionBudget: 1, action: "created", lensesRequired: false, riskReasons: [], raw: {} }; }
  } as unknown as NativeReviewCli;
  const run = (parameters: Record<string, unknown>) => __testing.executeReviewControllerOperation(parameters, cwd, native, undefined, undefined, undefined, retained);
  const stopped = await run({ operation: "start", input: JSON.stringify({ mode: "ordinary", ...(withEscalate ? { escalate } : {}) }) });
  assert.equal(typeof stopped.selectionBinding, "string", JSON.stringify(stopped));
  await run({ operation: "select-intended-untracked", selectionBinding: stopped.selectionBinding, intendedUntracked: [eligible] });
  assert.equal(starts.length, 1);
  assert.deepEqual(starts[0].escalate, withEscalate ? escalate : undefined);
  for (const request of statuses) assert.equal("escalate" in request, false, "the host's own STATUS preflights never carry the escalation");
  if (!withEscalate) assert.equal("escalate" in starts[0]!, false);
 }
});

test("START rejects an invalid escalate as native-start-input-invalid before any native call", async (t) => {
 const { cwd, initial } = untrackedStopFixture(t);
 let calls = 0;
 const native = { targetStatus: async () => { calls++; return initial; }, start: async () => { calls++; throw new Error("must not start"); } } as unknown as NativeReviewCli;
 for (const bad of [{ item: 9, reason: "x" }, { item: 2, reason: "" }, { item: 2, reason: "é".repeat(251) }, { item: 2, reason: "x", extra: 1 }, { item: 2, reason: "a\nb" }]) {
  const rejected = await __testing.executeReviewControllerOperation({ operation: "start", input: JSON.stringify({ mode: "ordinary", escalate: bad }) }, cwd, native);
  assert.equal(rejected.outcome, "native-start-input-invalid", JSON.stringify(rejected));
  assert.equal(rejected.status, "blocked");
  assert.equal(rejected.reason, "escalate-invalid");
  assert.equal(rejected.mutation_performed, false);
 }
 assert.equal(calls, 0);
});

test("START options survive intended-untracked continuation with and without request context", async t => {
 for (const withContext of [false, true]) for (const selection of ["lenses", "focus"]) for (const includeFile of [false, true]) await t.test(`${selection}, context=${withContext}, include=${includeFile}`, async t => {
  const { cwd, eligible, initial, target } = untrackedStopFixture(t);
  const retained = new Map(), starts: Array<Record<string, unknown>> = [];
  mkdirSync(join(cwd, ".gentle-ai", "policies"), { recursive: true });
  const policyPath = join(cwd, ".gentle-ai", "policies", "review.json"); writeFileSync(policyPath, "{}\n");
  if (withContext) writeFileSync(join(cwd, "spec.md"), "Requested behavior");
  const native = { targetStatus: async (request: Record<string, unknown>) => "intendedUntrackedSelection" in request ? target : initial,
   start: async (request: Record<string, unknown>) => { starts.push(request); return { lineageId: "options-selected", state: "reviewing", riskLevel: "low", selectedLenses: [], changedFiles: 1, changedLines: 1, correctionBudget: 1, action: "created", lensesRequired: false, riskReasons: [], raw: {} }; }
  } as unknown as NativeReviewCli;
  const run = (parameters: Record<string, unknown>) => __testing.executeReviewControllerOperation(parameters, cwd, native, undefined, undefined, undefined, retained);
  const requested = selection === "lenses" ? { lenses: ["risk"], lensesReason: "permission checks" } : { focus: "reliability" };
  const stopped = await run({ operation: "start", input: JSON.stringify({ mode: "ordinary", ...requested, policyPath: ".gentle-ai/policies/review.json", ...(withContext ? { requestContextPath: "spec.md" } : {}) }) });
  assert.equal(typeof stopped.selectionBinding, "string", JSON.stringify(stopped));
  const resumed = await run({ operation: "select-intended-untracked", selectionBinding: stopped.selectionBinding, intendedUntracked: includeFile ? [eligible] : [] });
  assert.equal(starts.length, 1, JSON.stringify(resumed));
  assert.equal(starts[0].policyPath, policyPath);
  assert.equal(starts[0].untrackedScope, includeFile ? "select" : "exclude");
  assert.deepEqual(starts[0].intendedUntracked, includeFile ? [eligible] : []);
  assert.equal(starts[0].requestContextPath, withContext ? join(cwd, "spec.md") : undefined);
  if (selection === "lenses") { assert.deepEqual(starts[0].lenses, ["review-risk"]); assert.equal(starts[0].lensesReason, "permission checks"); }
  else assert.equal(starts[0].focus, "reliability");
 });
});

test("retained START options reject a changed target before resuming", async t => {
 const { cwd, eligible, initial } = untrackedStopFixture(t);
 let changed = false, starts = 0;
 const native = { targetStatus: async () => changed ? { ...initial, targetIdentity: `sha256:${"f".repeat(64)}` } : initial,
  start: async () => { starts++; throw new Error("changed target must not start"); } } as unknown as NativeReviewCli;
 const retained = new Map();
 const run = (parameters: Record<string, unknown>) => __testing.executeReviewControllerOperation(parameters, cwd, native, undefined, undefined, undefined, retained);
 const stopped = await run({ operation: "start", input: JSON.stringify({ mode: "ordinary", lenses: ["risk"], lensesReason: "permission checks" }) });
 changed = true;
 const result = await run({ operation: "select-intended-untracked", selectionBinding: stopped.selectionBinding, intendedUntracked: [eligible] });
 assert.equal(result.outcome, "intended-untracked-selection-binding-rejected"); assert.equal(result.field, "target_identity"); assert.equal(starts, 0);
});

test("capture routes retain a verified selector when identical offers alternate explicit and omitted selectors", async t => {
 for (const { explicitFirst, frozenDrift } of [{ explicitFirst: true, frozenDrift: false }, { explicitFirst: false, frozenDrift: false }, { explicitFirst: true, frozenDrift: true }]) await t.test(`explicitFirst=${explicitFirst}, frozenDrift=${frozenDrift}`, async t => {
  const cwd = repository(t), lineageId = "same-offer", routes = new Map(), requests: Array<Record<string, unknown>> = [];
  const baseRef = execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).trim();
  const input = correctionPlanInput(lineageId);
  const native = { targetStatus: async (request: Record<string, unknown>) => { requests.push(request); return { ...status(lineageId, [input], "correction_required"), ...(frozenDrift ? { authorityTargetIdentity: SHA, targetIdentity: requests.length > 1 ? `sha256:${"f".repeat(64)}` : SHA } : {}) }; },
   captureCorrectionPlan: async () => ({ schema: "gentle-ai.review-last-event-closure/v1", operation: "review.capture-correction-plan", lineageId, state: "correction_required", storeRevision: SHA }) } as unknown as NativeReviewCli;
  let observed: Record<string, unknown> = {};
  for (const explicit of [explicitFirst, !explicitFirst]) {
   observed = await __testing.executeReviewControllerOperation({ operation: "status", lineageId, ...(explicit ? { input: JSON.stringify({ baseRef, committedOnly: true }) } : {}) }, cwd, native, undefined, undefined, undefined, routes);
   assert.notEqual(observed.outcome, "capture-route-registration-rejected", JSON.stringify(observed));
  }
  const captured = await __testing.executeReviewCaptureOperation({ lineageId, collectBinding: bindingOf(observed), correctionLines: 1 }, cwd, native, undefined, undefined, routes, true);
  assert.equal(captured.outcome, "native-last-event-closure", JSON.stringify(captured));
  assert.equal(requests.at(-1)?.baseRef, baseRef); assert.equal(requests.at(-1)?.committedOnly, true);
 });
});

test("capture route registration reports safe reasons for target and selector conflicts", async () => {
 for (const conflict of ["selector", "target", "unverifiable"]) {
  const lineageId = "conflicting-offer", input = correctionPlanInput(lineageId), routes = new Map();
  let calls = 0;
  const native = { targetStatus: async () => { calls++; return { ...status(lineageId, [input]), targetIdentity: conflict === "unverifiable" ? "not-a-target-hash" : conflict === "target" && calls > 1 ? `sha256:${"f".repeat(64)}` : SHA }; } } as unknown as NativeReviewCli;
  await __testing.executeReviewControllerOperation({ operation: "status", lineageId, input: JSON.stringify({ baseRef: "base-a", committedOnly: true }) }, process.cwd(), native, undefined, undefined, undefined, routes);
  const rejected = await __testing.executeReviewControllerOperation({ operation: "status", lineageId, ...(conflict === "selector" ? { input: JSON.stringify({ baseRef: "base-b", committedOnly: true }) } : {}) }, process.cwd(), native, undefined, undefined, undefined, routes);
  assert.equal(rejected.outcome, "capture-route-registration-rejected");
  assert.equal(rejected.reason, `${conflict === "unverifiable" ? "target-unverifiable" : conflict + "-mismatch"}`);
 }
});

test("request context preserves unrelated non-start native stops", async (t) => {
 const cwd = repository(t); writeFileSync(join(cwd, "spec.md"), "Requested behavior"); const target = startStatus(cwd);
 target.action = "stop"; target.nextTransition = { kind: "stop", reasonCode: "managed_assets_outdated" };
 const native = { targetStatus: async () => target } as unknown as NativeReviewCli;
 const result = await __testing.executeReviewControllerOperation({ operation: "start", input: JSON.stringify({ mode: "ordinary", requestContextPath: "spec.md" }) }, cwd, native);
 assert.notEqual(result.reason, "request-context-requires-fresh-review");
 assert.equal(result.result, target.raw);
});

test("request context remains host-bound through the consent registry", async (t) => {
 const cwd = repository(t), registry = new PendingReviewConsentRegistry(), session = Symbol("intent-consent");
 writeFileSync(join(cwd, "spec.md"), "Requested behavior");
 const consent = decodeReviewConsentV3(JSON.parse(readFileSync(join(process.cwd(), "tests/fixtures/devbinary/consent-v3.captured.json"), "utf8")));
 const answers: Array<Record<string, unknown>> = [];
 const native = { targetStatus: async () => startStatus(cwd), start: async () => { throw new NativeReviewConsentRequiredError(consent, join(cwd, "spec.md")); },
  answerConsent: async (request: Record<string, unknown>) => { answers.push(request); return { kind: "declined", targetIdentity: consent.targetIdentity, projection: consent.projection, riskLevel: consent.riskLevel, changedFiles: 1, changedLines: 1, consent: "declined_this_candidate", raw: {} }; }
 } as unknown as NativeReviewCli;
 const run = (parameters: Record<string, unknown>) => __testing.executeReviewControllerOperation(parameters, cwd, native, undefined, undefined, undefined, new Map(), registry, session);
 const pending = await run({ operation: "start", input: JSON.stringify({ mode: "ordinary", requestContextPath: "spec.md" }) });
 assert.equal(pending.outcome, "native-review-consent-required");
 await run({ operation: "answer-consent", input: JSON.stringify({ consentBinding: pending.consent_binding, answer: "declined" }) });
 assert.equal(answers.length, 1);
 assert.equal(answers[0].requestContextPath, join(cwd, "spec.md"));
});

test("request context rechecks sensitive aliases before selection and consent continuations", async (t) => {
 for (const phase of ["selection", "consent"]) {
  const { cwd, eligible, initial } = untrackedStopFixture(t);
  fs.mkdirSync(join(cwd, "docs")); writeFileSync(join(cwd, "docs", "request.md"), "allowed fixture");
  const retained = new Map(), registry = new PendingReviewConsentRegistry(), session = Symbol(phase);
  const consent = decodeReviewConsentV3(JSON.parse(readFileSync(join(process.cwd(), "tests/fixtures/devbinary/consent-v3.captured.json"), "utf8")));
  let queries = 0, answers = 0;
  const native = { targetStatus: async () => { queries++; return phase === "selection" ? initial : startStatus(cwd); },
   start: async () => { throw new NativeReviewConsentRequiredError(consent, join(cwd, "docs", "request.md")); },
   answerConsent: async () => { answers++; throw new Error("sensitive alias must not be forwarded"); }
  } as unknown as NativeReviewCli;
  const run = (parameters: Record<string, unknown>) => __testing.executeReviewControllerOperation(parameters, cwd, native, undefined, undefined, undefined, retained, registry, session);
  const stopped = await run({ operation: "start", input: JSON.stringify({ mode: "ordinary", requestContextPath: "docs/request.md" }) });
  fs.renameSync(join(cwd, "docs"), join(cwd, "prior-docs")); fs.mkdirSync(join(cwd, "secrets")); writeFileSync(join(cwd, "secrets", "request.md"), "private fixture");
  fs.symlinkSync(join(cwd, "secrets"), join(cwd, "docs"), process.platform === "win32" ? "junction" : "dir");
  const before = queries;
  const result = await run(phase === "selection" ? { operation: "select-intended-untracked", selectionBinding: stopped.selectionBinding, intendedUntracked: [eligible] } : { operation: "answer-consent", input: JSON.stringify({ consentBinding: stopped.consent_binding, answer: "granted" }) });
  assert.equal(result.reason, "request-context-sensitive-path", phase); assert.equal(queries, before); assert.equal(answers, 0);
 }
});

// gentle-shell#3412: a lineage retained with its committed-range projection is
// bound by that range alone. A status input that carries only an untracked
// declaration (or nothing) must not be validated against the workspace
// projection, and the committed range sends no untracked selection flags.
test("bound STATUS on a committed-only lineage uses the retained range and ignores untracked declarations", async (t) => {
	const candidateViews = new CandidateViewRegistry();
	t.after(() => candidateViews.cleanupAll());
	const cwd = repository(t), lineageId = "committed-only-bound";
	const view = candidateViews.create({ contributorRoot: cwd, baseRef: execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).trim(), committedOnly: true });
	candidateViews.retain(view.token, lineageId);
	const frozen = candidateViews.resolveProjection(lineageId, cwd);
	const requests: Array<Record<string, unknown>> = [];
	const native = { targetStatus: async (request: Record<string, unknown>) => { requests.push(request); return status(lineageId); } } as unknown as NativeReviewCli;
	for (const input of [undefined, "{}", JSON.stringify({ untrackedScope: "exclude" })]) {
		const result = await __testing.executeReviewControllerOperation({ operation: "status", lineageId, ...(input === undefined ? {} : { input }) }, cwd, native, undefined, candidateViews);
		assert.notEqual((result as { outcome?: string }).outcome, "native-status-input-invalid", String(input));
	}
	assert.deepEqual(requests, Array.from({ length: 3 }, () => ({ cwd, lineageId, agent: "pi", baseRef: frozen.baseCommit, committedOnly: true })));
});

test("bound STATUS on a workspace-projection lineage still validates its untracked declaration", async (t) => {
	const candidateViews = new CandidateViewRegistry();
	t.after(() => candidateViews.cleanupAll());
	const cwd = repository(t), lineageId = "workspace-bound";
	const view = candidateViews.create({ contributorRoot: cwd });
	candidateViews.retain(view.token, lineageId);
	const native = { targetStatus: async () => status(lineageId) } as unknown as NativeReviewCli;
	for (const input of ["{}", JSON.stringify({ untrackedScope: "exclude" })]) {
		const result = await __testing.executeReviewControllerOperation({ operation: "status", lineageId, input }, cwd, native, undefined, candidateViews);
		assert.deepEqual({ outcome: (result as { outcome?: string }).outcome, reason: (result as { reason?: string }).reason }, { outcome: "native-status-input-invalid", reason: "untracked-selection-invalid" });
	}
});

function committedStatus(lineageId: string): ReviewStatusV3 {
	const committed = status(lineageId);
	(committed.projection as { kind: string; projection: string }).kind = "base-diff";
	(committed.projection as { kind: string; projection: string }).projection = "committed";
	return committed;
}

test("fresh-session bound STATUS {} and exclude resolve an unretained committed-only lineage through its own binding", async (t) => {
	const candidateViews = new CandidateViewRegistry();
	t.after(() => candidateViews.cleanupAll());
	const cwd = repository(t), lineageId = "committed-fresh";
	const requests: Array<Record<string, unknown>> = [];
	const native = { targetStatus: async (request: Record<string, unknown>) => { requests.push(request); return committedStatus(lineageId); } } as unknown as NativeReviewCli;
	for (const input of ["{}", JSON.stringify({ untrackedScope: "exclude" })]) {
		const result = await __testing.executeReviewControllerOperation({ operation: "status", lineageId, input }, cwd, native, undefined, candidateViews);
		assert.notEqual((result as { outcome?: string }).outcome, "native-status-input-invalid", input);
	}
	assert.equal(requests.length, 2);
	for (const request of requests) { assert.equal(request.lineageId, lineageId); assert.equal("untrackedScope" in request, false); assert.equal("baseRef" in request, false); }
});

test("retained committed-only lineage still rejects malformed untracked declarations without native calls", async (t) => {
	const candidateViews = new CandidateViewRegistry();
	t.after(() => candidateViews.cleanupAll());
	const cwd = repository(t), lineageId = "committed-malformed";
	const view = candidateViews.create({ contributorRoot: cwd, baseRef: execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).trim(), committedOnly: true });
	candidateViews.retain(view.token, lineageId);
	let calls = 0;
	const native = { targetStatus: async () => { calls += 1; return status(lineageId); } } as unknown as NativeReviewCli;
	for (const body of [
		{ untrackedScope: "include" },
		{ untrackedScope: "bogus" },
		{ untrackedScope: "select", expectedUntrackedInventory: SHA, intendedUntracked: ["../x"] },
		{ untrackedScope: "select", intendedUntracked: ["a.ts"] },
	]) {
		const result = await __testing.executeReviewControllerOperation({ operation: "status", lineageId, input: JSON.stringify(body) }, cwd, native, undefined, candidateViews);
		assert.deepEqual({ outcome: (result as { outcome?: string }).outcome, reason: (result as { reason?: string }).reason }, { outcome: "native-status-input-invalid", reason: "untracked-selection-invalid" }, JSON.stringify(body));
	}
	assert.equal(calls, 0);
});

test("fresh-session bound STATUS {} on an unretained workspace lineage keeps the untracked-selection refusal", async (t) => {
	const candidateViews = new CandidateViewRegistry();
	t.after(() => candidateViews.cleanupAll());
	const cwd = repository(t), lineageId = "workspace-fresh";
	const native = { targetStatus: async () => status(lineageId) } as unknown as NativeReviewCli;
	const result = await __testing.executeReviewControllerOperation({ operation: "status", lineageId, input: "{}" }, cwd, native, undefined, candidateViews);
	assert.deepEqual({ outcome: (result as { outcome?: string }).outcome, reason: (result as { reason?: string }).reason }, { outcome: "native-status-input-invalid", reason: "untracked-selection-invalid" });
});

// gentle-shell#3412 (probe side effects): the fresh-session probe must keep the
// untracked refusal on any non-success outcome and never cache a transport refusal.
const probeRefusal = { outcome: "native-status-input-invalid", reason: "untracked-selection-invalid" };
const probeOutcome = (result: unknown) => ({ outcome: (result as { outcome?: string }).outcome, reason: (result as { reason?: string }).reason });

test("fresh-session probe keeps the untracked refusal when the provider refuses transport, and does not cache it", async (t) => {
	const candidateViews = new CandidateViewRegistry();
	t.after(() => candidateViews.cleanupAll());
	const cwd = repository(t), lineageId = "probe-transport";
	let calls = 0;
	const refusal = new NativeReviewIntegrationError({
		schema: "gentle-ai.review-integration.failure/v2", contract: "gentle-ai.review-integration/v2", operation: "status", phase: "preflight",
		code: "immutable_review_transport_unsupported", message: "transport unsupported", mutationOutcome: "none", authorityApplicability: "unknown",
		retrySafe: false, replayability: "none", requiredInputs: [], nextAction: "none",
	} as never);
	assert.equal(refusal.failureEnvelope.code, "immutable_review_transport_unsupported");
	const native = { targetStatus: async () => { calls += 1; throw refusal; } } as unknown as NativeReviewCli;
	__testing.clearReviewTransportProbeForTesting(native);
	t.after(() => __testing.clearReviewTransportProbeForTesting(native));
	for (const input of ["{}", JSON.stringify({ untrackedScope: "exclude" }), "{}"]) {
		const before = calls;
		const result = await __testing.executeReviewControllerOperation({ operation: "status", lineageId, input }, cwd, native, undefined, candidateViews);
		assert.deepEqual(probeOutcome(result), probeRefusal, input);
		assert.equal(calls, before + 1, `native is called again: ${input}`);
	}
});

test("fresh-session probe keeps the untracked refusal on a plain native throw", async (t) => {
	const candidateViews = new CandidateViewRegistry();
	t.after(() => candidateViews.cleanupAll());
	const cwd = repository(t), lineageId = "probe-throw";
	const native = { targetStatus: async () => { throw new Error("boom"); } } as unknown as NativeReviewCli;
	for (const input of ["{}", JSON.stringify({ untrackedScope: "exclude" })]) {
		const result = await __testing.executeReviewControllerOperation({ operation: "status", lineageId, input }, cwd, native, undefined, candidateViews);
		assert.deepEqual(probeOutcome(result), probeRefusal, input);
	}
});

test("retained committed lineage: {} and exclude-with-digest equal the omitted-input result", async (t) => {
	const candidateViews = new CandidateViewRegistry();
	t.after(() => candidateViews.cleanupAll());
	const cwd = repository(t), lineageId = "committed-equal";
	const view = candidateViews.create({ contributorRoot: cwd, baseRef: execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).trim(), committedOnly: true });
	candidateViews.retain(view.token, lineageId);
	const native = { targetStatus: async () => committedStatus(lineageId) } as unknown as NativeReviewCli;
	const run = (input?: string) => __testing.executeReviewControllerOperation({ operation: "status", lineageId, ...(input === undefined ? {} : { input }) }, cwd, native, undefined, candidateViews);
	const omitted = await run();
	assert.deepEqual(await run("{}"), omitted);
	assert.deepEqual(await run(JSON.stringify({ untrackedScope: "exclude", expectedUntrackedInventory: SHA })), omitted);
});

// gentle-shell#3424 follow-up A1: an older-than-pinned native contract must
// reach the tool result with its exact actionable message, not a generic
// native-operation-failed / native-status-unsupported remediation.
const STATUS_V8_TOO_OLD = "gentle-ai native review status/v8 is older than the supported v9 (gentle-ai v4.6.0); update gentle-ai or remove the dev-binary override";
const CAPABILITIES_V25_TOO_OLD = "gentle-ai native review capabilities/v2.5 is older than the supported v2.6 (gentle-ai v4.6.0); update gentle-ai or remove the dev-binary override";
const tooOldNative = (message: string) => ({
	targetStatus: async () => { throw new NativeReviewCliError(NATIVE_REVIEW_ERROR_CODE.VERSION_INCOMPATIBLE, "review/status", true, false, message, { operation: "review/status", error_code: NATIVE_REVIEW_ERROR_CODE.VERSION_INCOMPATIBLE, timed_out: false, output_limit_exceeded: false }); },
}) as unknown as NativeReviewCli;

test("STATUS surfaces the exact status/v8 too-old message as the remediation", async () => {
	const result = await __testing.executeReviewControllerOperation({ operation: "status" }, process.cwd(), tooOldNative(STATUS_V8_TOO_OLD));
	assert.equal(result.status, "blocked");
	assert.equal(result.reason, STATUS_V8_TOO_OLD);
});

test("INSPECT surfaces the exact capabilities/v2.5 too-old message as the remediation", async () => {
	const result = await __testing.executeReviewControllerOperation({ operation: "inspect" }, process.cwd(), tooOldNative(CAPABILITIES_V25_TOO_OLD));
	assert.equal(result.status, "blocked");
	assert.equal(result.reason, CAPABILITIES_V25_TOO_OLD);
});

test("a version-incompatible error with a foreign message never leaks it as remediation", async () => {
	const result = await __testing.executeReviewControllerOperation({ operation: "status" }, process.cwd(), tooOldNative("/Users/someone/private/path is broken"));
	assert.equal("reason" in result, false);
	assert.equal(JSON.stringify(result).includes("/Users/someone"), false);
});

// A bare capabilities/v2 is a real decoder too-old identity (#3424 follow-up).
test("INSPECT surfaces the bare capabilities/v2 too-old message", async () => {
	const message = "gentle-ai native review capabilities/v2 is older than the supported v2.6 (gentle-ai v4.6.0); update gentle-ai or remove the dev-binary override";
	const result = await __testing.executeReviewControllerOperation({ operation: "inspect" }, process.cwd(), tooOldNative(message));
	assert.equal(result.reason, message);
});

// Forged near-matches and not-older versions never become a reason.
test("forged or not-older too-old messages never surface as reason", async () => {
	const forged = [
		STATUS_V8_TOO_OLD.replace("status/v8", "status/v9"), STATUS_V8_TOO_OLD.replace("status/v8", "status/v12"),
		CAPABILITIES_V25_TOO_OLD.replace("v2.5 is", "v2.6 is"), CAPABILITIES_V25_TOO_OLD.replace("v2.5 is", "v2.7 is"), CAPABILITIES_V25_TOO_OLD.replace("v2.5 is", "v3.0 is"),
		"x" + STATUS_V8_TOO_OLD, STATUS_V8_TOO_OLD + " /Users/someone/secret", STATUS_V8_TOO_OLD + "\n",
		STATUS_V8_TOO_OLD.replace("v4.6.0", "v4.5.0"),
	];
	for (const message of forged) for (const operation of ["status", "inspect"] as const) {
		const result = await __testing.executeReviewControllerOperation({ operation }, process.cwd(), tooOldNative(message));
		assert.equal("reason" in result, false, `${operation}: ${JSON.stringify(message)}`);
	}
});
