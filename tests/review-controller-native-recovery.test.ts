import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { __testing, createGentleAiExtension } from "../extensions/gentle-ai.ts";
import { CandidateViewRegistry } from "../lib/review-candidate-view.ts";
import { runReviewCoordinator } from "../lib/review-coordinator.ts";
import {
	gentleAiProcessEnvironment,
	NativeReviewCliError,
	NativeReviewCliV216,
	nativeReviewAbandonAuthorization,
	type ExecFileAdapter,
	type NativeTargetStatusRequest,
} from "../lib/native-review-cli.ts";

interface QueuedResult { stdout: string; stderr?: string; exitCode?: number; }

function queuedAdapter(results: readonly QueuedResult[]): {
	adapter: ExecFileAdapter;
	calls: Array<{ arguments: readonly string[]; cwd: string }>;
} {
	const queue = [...results];
	const calls: Array<{ arguments: readonly string[]; cwd: string }> = [];
	return {
		calls,
		adapter: async (request) => {
			calls.push({ arguments: request.arguments, cwd: request.cwd });
			const result = queue.shift();
			if (result === undefined) throw new Error("unexpected native invocation");
			return { stdout: result.stdout, stderr: result.stderr ?? "", exitCode: result.exitCode ?? 0, signal: null, timedOut: false, outputLimitExceeded: false };
		},
	};
}

function client(adapter: ExecFileAdapter): NativeReviewCliV216 {
	return new NativeReviewCliV216(adapter, "/package/.gentle-ai/gentle-ai");
}

const SHA = `sha256:${"a".repeat(64)}`;

test("#6221 ambient bound STATUS opt-in is stripped unless the process explicitly opts in", () => {
	const base = { GENTLE_AI_BOUND_SELECTION_CONTRACT: "gentle-ai.review-bound-selection/v1", gentle_ai_bound_selection_contract: "foreign" };
	const off = gentleAiProcessEnvironment(base), on = gentleAiProcessEnvironment(base, true);
	assert.equal(off.GENTLE_AI_BOUND_SELECTION_CONTRACT, undefined);
	assert.equal(on.GENTLE_AI_BOUND_SELECTION_CONTRACT, "gentle-ai.review-bound-selection/v1");
	assert.equal(on.gentle_ai_bound_selection_contract, undefined);
	assert.equal(base.gentle_ai_bound_selection_contract, "foreign");
});

async function boundStatusOffer() {
	const stdout = readFileSync(new URL("./fixtures/devbinary/status-v9-escalated-non-blocking.captured.json", import.meta.url), "utf8");
	const body = { ...JSON.parse(stdout), forecast: undefined };
	const lineageId = body.authority.lineage_id as string;
	const tree = body.projection.base_tree as string;
	const tokens = ["--contract=gentle-ai.review-integration/v2", "--next-transition=true", "--agent=pi", `--lineage=${lineageId}`, `--base-ref=${tree}`, "--committed-only=true", "--intended-untracked-selection={{value}}"];
	const schema = "gentle-ai.review-intended-untracked-selection/v1";
	body.projection.kind = "base-diff";
	body.next_transition = { kind: "collect", reason_code: "intended_untracked_selection_required", collect: { inputs: [{
		name: "intended_untracked_selection", schema, capture_operation: "external.select_intended_untracked",
		arguments: [["target_identity", body.target_identity], ["projection", "workspace"], ["base_tree", tree], ["candidate_tree", body.projection.current_candidate_tree], ["eligible_paths_json", '["new.ts"]'], ["expected_untracked_inventory", SHA]].map(([name, value]) => ({ name, value })),
		submission: { operation_token: "status", argument_tokens: tokens, value: { slot: "intended_untracked_selection", domain: "schema_bound_json", schema, substitution_location: 6 } },
	}] } };
	const queue = queuedAdapter([{ stdout: JSON.stringify(body) }, { stdout }]);
	const review = client(queue.adapter);
	const request = { cwd: "/repo", baseRef: "origin/main", committedOnly: true, lineageId, agent: "pi" } satisfies NativeTargetStatusRequest;
	const status = await review.targetStatus(request);
	const argumentTokens = status.nextTransition!.collect!.inputs[0]!.submission!.argumentTokens;
	const value = JSON.stringify({ schema, untracked_scope: "exclude", expected_untracked_inventory: SHA, intended_untracked: [] });
	return { queue, review, request, stdout, tokens, offerBody: body, submission: { argumentTokens, value } };
}

test("#6221 replays a decoded bound STATUS offer without a caller flag or re-forwarding its named ref", async () => {
	const { queue, review, request, stdout, tokens, submission } = await boundStatusOffer();
	assert.deepEqual((await review.targetStatus({ ...request, intendedUntrackedSelection: submission })).raw, JSON.parse(stdout));
	assert.deepEqual(queue.calls.slice(1), [{ cwd: "/repo", arguments: ["review", "status", "--cwd", "/repo", ...tokens.slice(0, -1), `--intended-untracked-selection=${submission.value}`] }]);
});

test("#6221 replays an equal copy from the same validated bound context", async () => {
	const { queue, review, request, stdout, tokens, submission } = await boundStatusOffer();
	const argumentTokens = [...submission.argumentTokens];
	assert.notEqual(argumentTokens, submission.argumentTokens);
	assert.deepEqual((await review.targetStatus({ ...request, intendedUntrackedSelection: { ...submission, argumentTokens, boundStatus: true, validatedOffer: submission.argumentTokens } })).raw, JSON.parse(stdout));
	assert.deepEqual(queue.calls.slice(1), [{ cwd: "/repo", arguments: ["review", "status", "--cwd", "/repo", ...tokens.slice(0, -1), `--intended-untracked-selection=${submission.value}`] }]);
});

test("#6221 a copy requires this client's original offer and unchanged tokens", async () => {
	const { review, request, submission, queue } = await boundStatusOffer();
	const other = await boundStatusOffer();
	const copy = [...submission.argumentTokens];
	for (const options of [{ argumentTokens: copy }, { argumentTokens: copy, validatedOffer: other.submission.argumentTokens }, { argumentTokens: copy.map(t => t.replace("--agent=pi", "--agent=other")), validatedOffer: submission.argumentTokens }]) {
		await assert.rejects(() => review.targetStatus({ ...request, intendedUntrackedSelection: { ...submission, ...options, boundStatus: true } }), /requires its validated offer/);
	}
	assert.equal(queue.calls.length, 1);
});

test("#6221 preserves independent bound offers when another base responds", async () => {
	const { offerBody, request, stdout, submission } = await boundStatusOffer();
	const otherRequest = { ...request, baseRef: "refs/heads/other-base" };
	const otherOffer = structuredClone(offerBody);
	const tree = "b".repeat(40);
	otherOffer.projection.base_tree = tree;
	const input = otherOffer.next_transition.collect.inputs[0];
	input.arguments[2].value = tree;
	input.submission.argument_tokens[4] = `--base-ref=${tree}`;
	const queue = queuedAdapter([{ stdout: JSON.stringify(offerBody) }, { stdout: JSON.stringify(otherOffer) }, { stdout }, { stdout }]);
	const review = client(queue.adapter);
	const a = await review.targetStatus(request), b = await review.targetStatus(otherRequest);
	for (const [req, status] of [[request, a], [otherRequest, b]] as const) {
		const argumentTokens = status.nextTransition!.collect!.inputs[0]!.submission!.argumentTokens;
		const replay = await review.targetStatus({ ...req, intendedUntrackedSelection: { ...submission, argumentTokens } });
		assert.deepEqual(replay.raw, JSON.parse(stdout));
		assert.deepEqual(queue.calls.at(-1)?.arguments, ["review", "status", "--cwd", req.cwd, ...argumentTokens.map(token => token.replace("{{value}}", submission.value))]);
	}
	assert.equal(queue.calls.length, 4);
});

test("#6221 refuses a findings flag absent from bound STATUS replay before dispatch", async () => {
	const { queue, review, request, submission } = await boundStatusOffer();
	await assert.rejects(() => review.targetStatus({ ...request, nonBlockingFindings: true, intendedUntrackedSelection: submission }), /cannot carry nonBlockingFindings/);
	assert.equal(queue.calls.length, 1);
});

test("#6221 refuses explicit context, lenses and escalation absent from the bound STATUS offer", async () => {
	const { queue, review, request, submission } = await boundStatusOffer();
	for (const options of [{ requestContextPath: "request.md" }, { lenses: ["reliability"], lensesReason: "requested" }, { escalate: { item: 3, reason: "requested" } }] satisfies Partial<NativeTargetStatusRequest>[]) {
		await assert.rejects(() => review.targetStatus({ ...request, ...options, intendedUntrackedSelection: { ...submission, boundStatus: true } }), /cannot carry request context, lenses, or escalation/);
	}
	assert.equal(queue.calls.length, 1);
});

test("#6221 requires the validated bound offer and matching request selectors", async () => {
	const { queue, review, request, tokens, submission } = await boundStatusOffer();
	for (const options of [{ intendedUntrackedSelection: { ...submission, argumentTokens: tokens.map(token => token.replace("--agent=pi", "--agent=other")), boundStatus: true as const } }, { intendedUntrackedSelection: { ...submission, argumentTokens: tokens.map(token => token.replace("--committed-only", "--workspace-overlay")) } }, { lineageId: "review-other" }, { baseRef: "other-ref" }, { projection: "staged" as const }, { cwd: "/other" }]) {
		await assert.rejects(() => review.targetStatus({ ...request, intendedUntrackedSelection: submission, ...options }), /requires its validated offer and matching selectors/);
	}
	assert.equal(queue.calls.length, 1);
});

// Recovery and maintenance commands retain their published legacy wire forms.
// These records are intentionally opaque: Pi validates command bindings, then
// relays the provider's audit record without reinterpreting authority state.
test("native reclaim and recover preserve their exact authority bindings", async () => {
	const queue = queuedAdapter([
		{ stdout: JSON.stringify({ schema: "gentle-ai.review-reclaim-audit/v1", lineage: "stuck", actor: "maintainer", reason: "incomplete" }) },
		{ stdout: JSON.stringify({ schema: "gentle-ai.review-recovery/v1", predecessor_lineage: "stuck", successor_lineage: "recovered" }) },
	]);
	const review = client(queue.adapter);
	assert.equal((await review.reclaim({ cwd: "/repo", lineage: "stuck", actor: "maintainer", reason: "incomplete" })).record.lineage, "stuck");
	assert.equal((await review.recover({
		cwd: "/repo",
		predecessorLineage: "stuck",
		expectedPredecessorRevision: "revision-1",
		successorLineage: "recovered",
		disposition: "invalidated",
		actor: "maintainer",
		reason: "recovery required",
		maintainerAuthorization: "approved\nbinding",
	})).record.successor_lineage, "recovered");
	assert.deepEqual(queue.calls.map((call) => call.arguments), [
		["review", "reclaim", "--cwd", "/repo", "--lineage", "stuck", "--actor", "maintainer", "--reason", "incomplete"],
		["review", "recover", "--cwd", "/repo", "--predecessor-lineage", "stuck", "--expected-predecessor-revision", "revision-1", "--successor-lineage", "recovered", "--disposition", "invalidated", "--actor", "maintainer", "--reason", "recovery required", "--maintainer-authorization", "approved\nbinding"],
	]);
});

test("native ABANDON rejects free-text reasons before launching native", async () => {
	const queue = queuedAdapter([]);
	const request = {
		cwd: "/repo", lineage: "abandoned", expectedRevision: "revision-1", snapshotIdentity: SHA,
		capturedLensResults: ["00-risk.json"], findingsPresent: true, actor: "maintainer",
		reason: "discard candidate" as unknown as import("../lib/native-review-cli.ts").NativeReviewAbandonRequest["reason"],
	};
	await assert.rejects(
		() => client(queue.adapter).abandon({ ...request, maintainerAuthorization: nativeReviewAbandonAuthorization(request) }),
		/Native ABANDON reason must be "operator_disposition" or "retired_schema"/,
	);
	assert.equal(queue.calls.length, 0);
});

test("native abandon carries the exact discarded-work authorization and audit record", async () => {
	for (const reason of ["operator_disposition", "retired_schema"] as const) {
		const request = {
			cwd: "/repo",
			lineage: "abandoned",
			expectedRevision: "revision-1",
			snapshotIdentity: SHA,
			capturedLensResults: ["00-risk.json"],
			findingsPresent: true,
			actor: "maintainer",
			reason,
		};
		const queue = queuedAdapter([{ stdout: JSON.stringify({ operation: "review/abandon", record: { schema: "gentle-ai.review-reclaim-audit/v1", lineage_id: "abandoned", status: "committed" } }) }]);
		const result = await client(queue.adapter).abandon({ ...request, maintainerAuthorization: nativeReviewAbandonAuthorization(request) });
		assert.equal(result.record.status, "committed");
		assert.deepEqual(queue.calls[0]?.arguments.slice(0, 10), ["review", "abandon", "--cwd", "/repo", "--lineage", "abandoned", "--expected-revision", "revision-1", "--actor", "maintainer"]);
		assert.deepEqual(queue.calls[0]?.arguments.slice(10, 12), ["--reason", reason]);
	}
});

// gentle-ai 0ed9225f ("close on the last causal event") removed evidence records
// from CompactDiscardedWorkSummary, so the native v2 gate verifies an exact
// EIGHT-line binding with no evidence_records_present line. The facade-side
// derivation must match that contract byte-for-byte or native rejects every
// abandoned binding (issue #466).
test("nativeReviewAbandonAuthorization renders the native eight-line v2 binding", () => {
	const binding = nativeReviewAbandonAuthorization({
		lineage: "review-abc",
		expectedRevision: "revision-9",
		snapshotIdentity: "snapshot-1",
		capturedLensResults: ["00-risk.json", "01-refuter.json"],
		findingsPresent: true,
		actor: "maintainer",
		reason: "operator_disposition",
	});
	assert.equal(binding, [
		"gentle-ai.review-abandon-authorization/v2",
		"lineage=review-abc",
		"revision=revision-9",
		"snapshot_identity=snapshot-1",
		"reason=operator_disposition",
		"captured_lens_results=00-risk.json,01-refuter.json",
		"findings_present=true",
		"actor=maintainer",
	].join("\n"));
});

test("native authority inventory remains a strict read-only maintenance surface", async () => {
	const queue = queuedAdapter([{ stdout: JSON.stringify({
		schema: "gentle-ai.review-authority-status/v1",
		operation: "review/status",
		repository: process.cwd(),
		complete: true,
		authoritative: true,
		status: "active",
		entries: [{ version: "compact-v2", path: ".git/gentle-ai/reviews/current.json", status: "active", lineage_id: "current", state: "reviewing", revision: "revision-1", problems: [] }],
		locks: [],
		diagnostics: [],
	}) }]);
	const inventory = await client(queue.adapter).reviewStatus({ cwd: process.cwd() });
	assert.equal(inventory.authoritative, true);
	assert.equal(inventory.entries[0]?.lineageId, "current");
	assert.deepEqual(queue.calls[0]?.arguments, ["review", "status", "--cwd", process.cwd()]);
});

test("native recovery operations reject malformed canonical inputs before a process can mutate", async () => {
	const queue = queuedAdapter([]);
	await assert.rejects(() => client(queue.adapter).recover({
		cwd: "/repo", predecessorLineage: " predecessor", expectedPredecessorRevision: "revision", successorLineage: "successor", disposition: "invalidated", actor: "maintainer", reason: "reason",
	}), /predecessorLineage/);
	await assert.rejects(() => client(queue.adapter).reclaim({ cwd: "/repo", lineage: "lineage\n", actor: "maintainer", reason: "reason" }), /lineage/);
	assert.equal(queue.calls.length, 0);
});

test("native RECOVER rejects malformed or unacknowledged committed selectors before launch", async () => {
	const queue = queuedAdapter([]);
	const request = { cwd: "/repo", predecessorLineage: "predecessor", expectedPredecessorRevision: "revision-1", successorLineage: "successor", disposition: "invalidated" as const, actor: "maintainer", reason: "recover authority" };
	for (const selectors of [
		{ baseRef: " base", committedOnly: true },
		{ baseRef: "base\u0000", committedOnly: true },
		{ baseRef: "base" },
		{ baseRef: "base", committedOnly: false },
		{ committedOnly: true },
		{ committedOnly: false },
	]) {
		await assert.rejects(() => client(queue.adapter).recover({ ...request, ...selectors }), /Native RECOVER (baseRef|committedOnly)/);
	}
	assert.equal(queue.calls.length, 0);
});

test("partial maintenance failures preserve the provider audit record and unknown mutation outcome", async () => {
	const request = {
		cwd: "/repo", lineage: "abandoned", expectedRevision: "revision-1", snapshotIdentity: SHA,
		capturedLensResults: ["00-risk.json"], findingsPresent: true, actor: "maintainer", reason: "operator_disposition" as const,
	};
	const queue = queuedAdapter([{ exitCode: 1, stdout: JSON.stringify({ operation: "review/abandon", record: { schema: "gentle-ai.review-reclaim-audit/v1", lineage_id: request.lineage, status: "partial" } }) }]);
	await assert.rejects(
		() => client(queue.adapter).abandon({ ...request, maintainerAuthorization: nativeReviewAbandonAuthorization(request) }),
		(error: unknown) => error instanceof NativeReviewCliError && error.mutationOutcome === "unknown" && error.auditRecord?.status === "partial",
	);
	assert.equal(queue.calls.length, 1);
});

test("RESET requests native reclaim inputs rather than inventing authority values", async () => {
	const native = { reclaim: async () => { throw new Error("must not reclaim"); } } as unknown as import("../lib/native-review-cli.ts").NativeReviewCli;
	const result = await __testing.executeReviewControllerOperation({ operation: "reset", input: JSON.stringify({ lineage: "only-lineage" }) }, process.cwd(), native);
	assert.equal(result.outcome, "native-input-required");
	assert.deepEqual(result.missing_input, ["actor", "reason"]);
	assert.equal(result.mutation_outcome, "none");
});

test("RECOVER rejects caller-authored authorization before status, UI, or native mutation", async () => {
	let statusCalls = 0;
	const native = {
		targetStatus: async () => { statusCalls += 1; throw new Error("must not read status"); },
	} as unknown as import("../lib/native-review-cli.ts").NativeReviewCli;
	const result = await __testing.executeReviewControllerOperation({
		operation: "recover",
		input: JSON.stringify({ predecessorLineage: "predecessor", expectedPredecessorRevision: "revision", successorLineage: "successor", disposition: "invalidated", actor: "maintainer", reason: "recover", maintainerAuthorization: "caller-authored" }),
	}, process.cwd(), native);
	assert.equal(result.outcome, "native-recovery-caller-authorization-rejected");
	assert.equal(statusCalls, 0);
	assert.equal(result.mutation_outcome, "none");
});

test("native abandon rejects a legacy authorization before process launch", async () => {
	const request = {
		cwd: "/repo",
		lineage: "abandoned",
		expectedRevision: "revision-1",
		snapshotIdentity: SHA,
		capturedLensResults: ["00-risk.json"],
		findingsPresent: true,
		actor: "maintainer",
		reason: "operator_disposition" as const,
	};
	const queue = queuedAdapter([]);
	await assert.rejects(
		() => client(queue.adapter).abandon({ ...request, maintainerAuthorization: "gentle-ai.review-abandon-authorization/v1" }),
		/exact lineage, revision, snapshot, reason, discarded-work, and actor binding/,
	);
	assert.equal(queue.calls.length, 0);
});

function recoveryStatus(options: {
	lineageId?: string;
	revision?: string;
	targetIdentity?: string;
	disposition?: "scope_changed" | "invalidated" | "escalated";
	action?: "recover" | "start";
} = {}) {
	return {
		action: options.action ?? "recover",
		actionDisposition: options.disposition ?? "invalidated",
		authority: { lineageId: options.lineageId ?? "predecessor", revision: options.revision ?? "revision-1" },
		targetIdentity: options.targetIdentity ?? SHA,
		raw: { schema: "gentle-ai.review-integration.status/v5" },
	} as unknown as import("../lib/review-integration-v2.ts").ReviewStatusV3;
}

function registeredController(nativeReviewCli: import("../lib/native-review-cli.ts").NativeReviewCli, name = "gentle_review", views: CandidateViewRegistry | null = null) {
	const tools = new Map<string, { execute: (toolCallId: string, params: unknown, signal: AbortSignal | undefined, onUpdate: undefined, ctx: ExtensionContext) => Promise<{ details?: unknown }> }>();
	createGentleAiExtension({ nativeReviewCli, ...(name === "gentle_review_run" ? { processEnv: { GENTLE_AI_TELEMETRY: "0" }, candidateViews: views } : {}) })({
		on() {},
		registerTool(definition: { name: string; execute: (toolCallId: string, params: unknown, signal: AbortSignal | undefined, onUpdate: undefined, ctx: ExtensionContext) => Promise<{ details?: unknown }> }) { tools.set(definition.name, definition); },
		registerCommand() {},
	} as unknown as ExtensionAPI);
	const controller = tools.get(name);
	assert.ok(controller);
	return controller;
}

function interactiveContext(confirm: boolean): ExtensionContext {
	return { cwd: process.cwd(), hasUI: true, ui: { confirm: async () => confirm } } as unknown as ExtensionContext;
}

const SHA2 = `sha256:${"b".repeat(64)}`;

function abandonedInventoryNative(calls: Array<Record<string, unknown>>): import("../lib/native-review-cli.ts").NativeReviewCli {
	return {
		reviewStatus: async () => ({
			repository: "/canonical/repository",
			complete: true,
			authoritative: true,
			entries: [
				{ version: "legacy-v1", status: "invalid", path: "/authority/legacy", problems: [] },
				{ version: "compact-v2", status: "active", path: "/authority/compact", lineageId: "stranded", revision: SHA, snapshotIdentity: SHA2, state: "correction_required", discardedWork: { capturedLensResults: ["00-review-risk", "01-review-resilience"], findingsPresent: true } },
			],
		}),
		abandon: async (request: Record<string, unknown>) => { calls.push(request); return { record: { schema: "gentle-ai.review-reclaim-audit/v1", lineage_id: "stranded", status: "committed" } }; },
	} as unknown as import("../lib/native-review-cli.ts").NativeReviewCli;
}

test("ABANDON rejects free-text reasons before inventory, confirmation, or mutation", async () => {
	let statusCalls = 0;
	let confirmCalls = 0;
	let abandonCalls = 0;
	const native = {
		reviewStatus: async () => { statusCalls += 1; throw new Error("must not read inventory"); },
		abandon: async () => { abandonCalls += 1; throw new Error("must not abandon"); },
	} as unknown as import("../lib/native-review-cli.ts").NativeReviewCli;
	const context = { hasUI: true, ui: { confirm: async () => { confirmCalls += 1; return true; } } } as unknown as ExtensionContext;
	const result = await __testing.executeReviewControllerOperation({ operation: "abandon", input: JSON.stringify({ lineage: "stranded", actor: "maintainer", reason: "discard candidate" }) }, process.cwd(), native, undefined, undefined, context);
	assert.equal(result.outcome, "native-input-invalid");
	assert.deepEqual(result.allowed_reasons, ["operator_disposition", "retired_schema"]);
	assert.equal(result.mutation_performed, false);
	assert.equal(result.mutation_outcome, "none");
	assert.equal(statusCalls, 0);
	assert.equal(confirmCalls, 0);
	assert.equal(abandonCalls, 0);
});

test("ABANDON derives its discarded-work inputs from fresh native inventory", async () => {
	const calls: Array<Record<string, unknown>> = [];
	const native = abandonedInventoryNative(calls);
	const result = await __testing.executeReviewControllerOperation({ operation: "abandon", input: JSON.stringify({ lineage: "stranded", actor: "maintainer", reason: "operator_disposition" }) }, process.cwd(), native, undefined, undefined, interactiveContext(true));
	assert.equal(result.mutation_outcome, "committed");
	assert.equal(calls.length, 1);
	assert.equal(calls[0]?.lineage, "stranded");
	assert.equal(calls[0]?.expectedRevision, SHA);
	assert.equal(calls[0]?.snapshotIdentity, SHA2);
	assert.deepEqual(calls[0]?.capturedLensResults, ["00-review-risk", "01-review-resilience"]);
	assert.equal(calls[0]?.findingsPresent, true);
	assert.equal(calls[0]?.maintainerAuthorization, `gentle-ai.review-abandon-authorization/v2\nlineage=stranded\nrevision=${SHA}\nsnapshot_identity=${SHA2}\nreason=operator_disposition\ncaptured_lens_results=00-review-risk,01-review-resilience\nfindings_present=true\nactor=maintainer`);
});

// #3482: an abandoned lineage never reached cleanupTerminal, so its dispatch binding stayed current
// and a review in another root could not dispatch its lenses without a root selector.
test("a committed ABANDON drops the abandoned lineage's dispatch binding (#3482)", async (t) => {
	const repo = realpathSync(mkdtempSync(join(tmpdir(), "gentle-abandon-binding-")));
	t.after(() => rmSync(repo, { recursive: true, force: true }));
	execFileSync("git", ["init", "-q", repo]);
	execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "base"], { cwd: repo });
	const registry = new CandidateViewRegistry();
	t.after(() => registry.cleanupAll());
	const view = registry.create({ contributorRoot: repo });
	registry.bindCurrent({ token: view.token, lineageId: "stranded", selectedLenses: ["review-risk"] });
	const calls: Array<Record<string, unknown>> = [];
	const declined = await __testing.executeReviewControllerOperation({ operation: "abandon", lineageId: "stranded", input: JSON.stringify({ actor: "maintainer", reason: "operator_disposition" }) }, repo, abandonedInventoryNative(calls), undefined, registry, interactiveContext(false)).catch((error: unknown) => error);
	assert.match(String(declined), /not explicitly authorized/);
	assert.equal(registry.currentLineageId(repo), "stranded", "an unauthorized ABANDON keeps the binding");
	const result = await __testing.executeReviewControllerOperation({ operation: "abandon", lineageId: "stranded", input: JSON.stringify({ actor: "maintainer", reason: "operator_disposition" }) }, repo, abandonedInventoryNative(calls), undefined, registry, interactiveContext(true));
	assert.equal(result.mutation_outcome, "committed");
	assert.equal(registry.hasCurrentBinding(repo), false);
	assert.equal(existsSync(view.root), false);
});

// Windows 8.3 short names (C:\Users\AORELL~1) and case-insensitive spellings
// both name one directory twice; the JS realpath keeps either spelling, so the
// lineage root key must come from the native realpath (#3482).
test("ABANDON binds a lineage created through another spelling of the same root (#3482)", async (t) => {
	const repo = realpathSync.native(mkdtempSync(join(tmpdir(), "gentle-abandon-spelling-")));
	t.after(() => rmSync(repo, { recursive: true, force: true }));
	const spelling = join(dirname(repo), basename(repo).toUpperCase());
	if (!existsSync(spelling) || realpathSync(spelling) === repo) {
		t.skip("the filesystem exposes no second spelling of one directory");
		return;
	}
	execFileSync("git", ["init", "-q", repo]);
	execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "base"], { cwd: repo });
	const registry = new CandidateViewRegistry();
	t.after(() => registry.cleanupAll());
	const view = registry.create({ contributorRoot: spelling });
	registry.bindCurrent({ token: view.token, lineageId: "stranded", selectedLenses: ["review-risk"] });
	assert.equal(registry.resolveWorkspaceRoot("stranded"), repo);
	assert.equal(registry.currentLineageId(repo), "stranded");
	const calls: Array<Record<string, unknown>> = [];
	const result = await __testing.executeReviewControllerOperation({ operation: "abandon", lineageId: "stranded", input: JSON.stringify({ actor: "maintainer", reason: "operator_disposition" }) }, repo, abandonedInventoryNative(calls), undefined, registry, interactiveContext(true));
	assert.equal(result.mutation_outcome, "committed");
	assert.equal(registry.hasCurrentBinding(spelling), false);
	assert.equal(existsSync(view.root), false);
});

test("ABANDON accepts the top-level lineageId and requests only actor and reason", async () => {
	const calls: Array<Record<string, unknown>> = [];
	const native = abandonedInventoryNative(calls);
	const missing = await __testing.executeReviewControllerOperation({ operation: "abandon", lineageId: "stranded", input: JSON.stringify({}) }, process.cwd(), native);
	assert.equal(missing.outcome, "native-input-required");
	assert.deepEqual(missing.missing_input, ["actor", "reason"]);
	const committed = await __testing.executeReviewControllerOperation({ operation: "abandon", lineageId: "stranded", input: JSON.stringify({ actor: "maintainer", reason: "retired_schema" }) }, process.cwd(), native, undefined, undefined, interactiveContext(true));
	assert.equal(committed.mutation_outcome, "committed");
	assert.equal(calls[0]?.lineage, "stranded");
});

test("ABANDON rejects caller-supplied inventory-derived fields without mutating", async () => {
	const calls: Array<Record<string, unknown>> = [];
	const native = abandonedInventoryNative(calls);
	const injected = await __testing.executeReviewControllerOperation({ operation: "abandon", input: JSON.stringify({ lineage: "stranded", actor: "maintainer", reason: "operator_disposition", expectedRevision: SHA, snapshotIdentity: SHA2, capturedLensResults: ["00-review-risk"], findingsPresent: true }) }, process.cwd(), native, undefined, undefined, interactiveContext(true));
	assert.equal(injected.outcome, "native-input-invalid");
	const authorization = await __testing.executeReviewControllerOperation({ operation: "abandon", input: JSON.stringify({ lineage: "stranded", actor: "maintainer", reason: "operator_disposition", maintainerAuthorization: "forged" }) }, process.cwd(), native, undefined, undefined, interactiveContext(true));
	assert.equal(authorization.outcome, "native-input-invalid");
	assert.equal(calls.length, 0);
});

test("ABANDON blocks when no eligible compact-v2 entry carries discarded work", async () => {
	const native = {
		reviewStatus: async () => ({
			repository: "/canonical/repository",
			complete: true,
			authoritative: true,
			entries: [{ version: "compact-v2", status: "active", path: "/authority/compact", lineageId: "stranded", revision: SHA, snapshotIdentity: SHA2, state: "terminal", problems: [] }],
		}),
		abandon: async () => { throw new Error("abandon must not run for an ineligible lineage"); },
	} as unknown as import("../lib/native-review-cli.ts").NativeReviewCli;
	const ineligible = await __testing.executeReviewControllerOperation({ operation: "abandon", input: JSON.stringify({ lineage: "stranded", actor: "maintainer", reason: "operator_disposition" }) }, process.cwd(), native, undefined, undefined, interactiveContext(true));
	assert.equal(ineligible.outcome, "native-abandon-ineligible");
	assert.equal(ineligible.mutation_performed, false);
	const incomplete = {
		reviewStatus: async () => ({ repository: "/canonical/repository", complete: false, authoritative: false, entries: [] }),
		abandon: async () => { throw new Error("abandon must not run for an incomplete inventory"); },
	} as unknown as import("../lib/native-review-cli.ts").NativeReviewCli;
	const blocked = await __testing.executeReviewControllerOperation({ operation: "abandon", input: JSON.stringify({ lineage: "stranded", actor: "maintainer", reason: "operator_disposition" }) }, process.cwd(), incomplete, undefined, undefined, interactiveContext(true));
	assert.equal(blocked.outcome, "native-abandon-ineligible");
});

test("ABANDON rechecks the derived authority after approval and fails closed on drift", async () => {
	let reads = 0;
	const native = {
		reviewStatus: async () => {
			reads += 1;
			return reads === 1
				? {
					repository: "/canonical/repository",
					complete: true,
					authoritative: true,
					entries: [{ version: "compact-v2", status: "active", path: "/authority/compact", lineageId: "stranded", revision: SHA, snapshotIdentity: SHA2, state: "correction_required", discardedWork: { capturedLensResults: ["00-review-risk", "01-review-resilience"], findingsPresent: true } }],
				}
				: {
					repository: "/canonical/repository",
					complete: true,
					authoritative: true,
					entries: [{ version: "compact-v2", status: "active", path: "/authority/compact", lineageId: "stranded", revision: `sha256:${"c".repeat(64)}`, snapshotIdentity: SHA2, state: "correction_required", discardedWork: { capturedLensResults: ["00-review-risk", "01-review-resilience"], findingsPresent: true } }],
				};
		},
		abandon: async () => { throw new Error("must not abandon a drifted authority"); },
	} as unknown as import("../lib/native-review-cli.ts").NativeReviewCli;
	const drifted = await __testing.executeReviewControllerOperation({ operation: "abandon", input: JSON.stringify({ lineage: "stranded", actor: "maintainer", reason: "operator_disposition" }) }, process.cwd(), native, undefined, undefined, interactiveContext(true));
	assert.equal(drifted.outcome, "native-abandon-authority-changed");
	assert.equal(drifted.mutation_performed, false);
	assert.equal(reads, 2);
});

test("ABANDON fails closed headlessly and on declined approval", async () => {
	const calls: Array<Record<string, unknown>> = [];
	const native = abandonedInventoryNative(calls);
	await assert.rejects(
		__testing.executeReviewControllerOperation({ operation: "abandon", input: JSON.stringify({ lineage: "stranded", actor: "maintainer", reason: "operator_disposition" }) }, process.cwd(), native),
		/interactive Pi UI.*fails closed/i,
	);
	await assert.rejects(
		__testing.executeReviewControllerOperation({ operation: "abandon", input: JSON.stringify({ lineage: "stranded", actor: "maintainer", reason: "operator_disposition" }) }, process.cwd(), native, undefined, undefined, interactiveContext(false)),
		/not explicitly authorized/,
	);
	assert.equal(calls.length, 0);
});

test("maintenance cancellation preserves the exact signal and unknown mutation outcome", async () => {
	const controller = new AbortController();
	const request = {
		cwd: "/repo", lineage: "abandoned", expectedRevision: "revision-1", snapshotIdentity: SHA,
		capturedLensResults: ["00-risk.json"], findingsPresent: true,
		actor: "maintainer", reason: "operator_disposition" as const,
	};
	const adapter: ExecFileAdapter = async (call) => {
		assert.equal(call.signal, controller.signal);
		const error = new Error("cancelled");
		error.name = "AbortError";
		throw error;
	};
	await assert.rejects(
		() => client(adapter).abandon({ ...request, maintainerAuthorization: nativeReviewAbandonAuthorization(request), signal: controller.signal }),
		(error: unknown) => error instanceof NativeReviewCliError && error.code === "cancelled" && error.mutationOutcome === "unknown" && error.nextAction === "review.status",
	);
});

test("RECOVER derives a provider-bound authorization, rechecks it, and fails closed on every drift", async () => {
	const requests: Array<Record<string, unknown>> = [];
	const native = {
		targetStatus: async () => recoveryStatus(),
		recover: async (request: Record<string, unknown>) => { requests.push(request); return { record: { schema: "gentle-ai.review-recovery/v1", lineage: "successor" } }; },
	} as unknown as import("../lib/native-review-cli.ts").NativeReviewCli;
	const input = { predecessorLineage: "predecessor", expectedPredecessorRevision: "revision-1", successorLineage: "successor", disposition: "invalidated", actor: "maintainer", reason: "recover authority" };
	const result = await __testing.executeReviewControllerOperation({ operation: "recover", input: JSON.stringify(input) }, process.cwd(), native, undefined, undefined, interactiveContext(true));
	assert.equal(result.mutation_outcome, "committed");
	assert.equal(requests.length, 1);
	assert.match(String(requests[0]?.maintainerAuthorization), /^gentle-ai\.review-recovery-authorization\/v1\npredecessor_lineage=predecessor\npredecessor_revision=revision-1\ntarget_identity=/);

	const wrongDisposition = await __testing.executeReviewControllerOperation({ operation: "recover", input: JSON.stringify({ ...input, disposition: "escalated" }) }, process.cwd(), native, undefined, undefined, interactiveContext(true));
	assert.equal(wrongDisposition.outcome, "native-recovery-disposition-mismatch");
	assert.equal(wrongDisposition.mutation_outcome, "none");

	for (const status of [
		recoveryStatus({ lineageId: "foreign" }),
		recoveryStatus({ revision: "revision-2" }),
		recoveryStatus({ action: "start" }),
	]) {
		const blocked = await __testing.executeReviewControllerOperation({ operation: "recover", input: JSON.stringify(input) }, process.cwd(), {
			targetStatus: async () => status,
			recover: async () => { throw new Error("must not recover"); },
		} as unknown as import("../lib/native-review-cli.ts").NativeReviewCli, undefined, undefined, interactiveContext(true));
		assert.equal(blocked.outcome, "native-recovery-status-mismatch");
		assert.equal(blocked.mutation_outcome, "none");
	}

	let reads = 0;
	const changed = await __testing.executeReviewControllerOperation({ operation: "recover", input: JSON.stringify(input) }, process.cwd(), {
		targetStatus: async () => (++reads === 1 ? recoveryStatus() : recoveryStatus({ targetIdentity: `sha256:${"b".repeat(64)}` })),
		recover: async () => { throw new Error("must not recover"); },
	} as unknown as import("../lib/native-review-cli.ts").NativeReviewCli, undefined, undefined, interactiveContext(true));
	assert.equal(changed.outcome, "native-recovery-authority-changed");
	assert.equal(changed.mutation_outcome, "none");
});

test("approved RECOVER preserves the frozen committed-range selector from both STATUS reads", async () => {
	const baseCommit = "1".repeat(40);
	const providerBaseTree = "2".repeat(40);
	const statuses: Array<Record<string, unknown>> = [];
	const queue = queuedAdapter([{ stdout: JSON.stringify({ schema: "gentle-ai.review-recovery/v1" }) }]);
	const review = client(queue.adapter);
	const native = {
		targetStatus: async (request: Record<string, unknown>) => { statuses.push(request); return recoveryStatus(); },
		recover: review.recover.bind(review),
	} as unknown as import("../lib/native-review-cli.ts").NativeReviewCli;
	const views = {
		hasProjection: (lineage: string, cwd: string) => lineage === "predecessor" && cwd === process.cwd(),
		resolveProjection: () => ({ committedOnly: true, baseCommit, providerBaseTree }),
	} as unknown as NonNullable<Parameters<typeof __testing.executeReviewControllerOperation>[4]>;
	const input = { predecessorLineage: "predecessor", expectedPredecessorRevision: "revision-1", successorLineage: "successor", disposition: "invalidated", actor: "maintainer", reason: "recover authority" };
	const result = await __testing.executeReviewControllerOperation({ operation: "recover", input: JSON.stringify(input) }, process.cwd(), native, undefined, views, interactiveContext(true));
	assert.equal(result.mutation_outcome, "committed");
	assert.equal(statuses.length, 2);
	for (const status of statuses) {
		assert.equal(status.baseRef, providerBaseTree);
		assert.equal(status.committedOnly, true);
	}
	const args = queue.calls[0]!.arguments;
	assert.ok(args.includes("--base-ref"), "RECOVER must carry the STATUS base selector");
	assert.equal(args[args.indexOf("--base-ref") + 1], providerBaseTree);
	assert.ok(args.includes("--committed-only"));
	assert.ok(args.includes("--maintainer-authorization"));
});

test("RECOVER and RESET keep provider inputs and failures authority-scoped", async () => {
	const recoverMissing = await __testing.executeReviewControllerOperation({ operation: "recover", input: JSON.stringify({ predecessorLineage: "predecessor", disposition: "not-a-disposition" }) }, process.cwd(), {
		recover: async () => { throw new Error("must not recover"); },
	} as unknown as import("../lib/native-review-cli.ts").NativeReviewCli);
	assert.deepEqual(recoverMissing.missing_input, ["expectedPredecessorRevision", "successorLineage", "disposition", "actor", "reason"]);

	const resetUnavailable = await __testing.executeReviewControllerOperation({ operation: "reset", input: JSON.stringify({ lineage: "stuck", actor: "maintainer", reason: "incomplete" }) }, process.cwd(), null);
	assert.equal(resetUnavailable.outcome, "native-recovery-unavailable");

});

test("destructive maintenance remains UI-gated and derives authorization at the public controller boundary", async () => {
	const calls: Array<Record<string, unknown>> = [];
	const native = {
		reclaim: async (request: Record<string, unknown>) => { calls.push(request); return { record: { schema: "gentle-ai.review-reclaim-audit/v1" } }; },
	} as unknown as import("../lib/native-review-cli.ts").NativeReviewCli;
	const controller = registeredController(native);
	const reset = { operation: "reset", input: JSON.stringify({ lineage: "stuck", actor: "maintainer", reason: "incomplete" }) };
	await assert.rejects(controller.execute("headless", reset, undefined, undefined, { ...interactiveContext(true), hasUI: false } as ExtensionContext), /interactive Pi UI.*fails closed/i);
	await assert.rejects(controller.execute("declined", reset, undefined, undefined, interactiveContext(false)), /not explicitly authorized/);
	assert.equal(calls.length, 0, "a headless or declined RESET never reaches native reclaim");
	const prompts: string[] = [];
	const recording = { ...interactiveContext(true), ui: { ...interactiveContext(true).ui, confirm: async (title: string, body: string) => { prompts.push(`${title}\n${body}`); return true; } } } as ExtensionContext;
	const approved = await controller.execute("approved", reset, undefined, undefined, recording);
	assert.equal(prompts.length, 1);
	assert.match(prompts[0]!, /Lineage: stuck/);
	assert.match(prompts[0]!, /Lineage: stuck\nActor: maintainer\nReason: incomplete/);
	assert.doesNotMatch(prompts[0]!, /challenge|Repository:/);
	const legacyOnly = await controller.execute("legacy-only", { operation: "reset", input: JSON.stringify({ repositoryId: "r", commonDirHash: "a", inventoryHash: "b", confirmation: "c" }) }, undefined, undefined, recording);
	assert.equal((legacyOnly.details as { outcome?: string }).outcome, "native-input-required");
	assert.equal((approved.details as { mutation_outcome?: string }).mutation_outcome, "committed");
	assert.equal(calls.length, 1);
	assert.equal(calls[0]?.lineage, "stuck");

});

test("RECOVER requires a live UI decision", async () => {
	const input = { predecessorLineage: "predecessor", expectedPredecessorRevision: "revision-1", successorLineage: "successor", disposition: "invalidated", actor: "maintainer", reason: "recover authority" };
	const native = {
		targetStatus: async () => recoveryStatus(),
		recover: async () => ({ record: { schema: "gentle-ai.review-recovery/v1" } }),
		reclaim: async () => ({ record: { schema: "gentle-ai.review-reclaim-audit/v1" } }),
	} as unknown as import("../lib/native-review-cli.ts").NativeReviewCli;
	await assert.rejects(
		__testing.executeReviewControllerOperation({ operation: "recover", input: JSON.stringify(input) }, process.cwd(), native),
		/fresh explicit authorization through the interactive Pi UI/,
	);
	await assert.rejects(
		__testing.executeReviewControllerOperation({ operation: "recover", input: JSON.stringify(input) }, process.cwd(), native, undefined, undefined, interactiveContext(false)),
		/not explicitly authorized/,
	);

});

// Adapter-level ABANDON battery (reviewer input on #1668): the registered
// gentle_review tool driven through the real NativeReviewCliV216 adapter, so
// the native status decoder and the exact abandon argv are exercised, not a
// faked NativeReviewCli surface.
const ELIGIBLE_ENTRY = { version: "compact-v2", path: ".git/gentle-ai/reviews/current.json", status: "active", lineage_id: "stranded", state: "correction_required", revision: SHA, snapshot_identity: SHA2, problems: [], discarded_work: { captured_lens_results: ["00-review-risk", "01-review-resilience"], findings_present: true } };
const INCOMPLETE_DUPLICATE = { version: "compact-v2", path: ".git/gentle-ai/reviews/duplicate.json", status: "incomplete-store-entry", lineage_id: "stranded", problems: [] };
const ABANDON_RECORD = { operation: "review/abandon", record: { schema: "gentle-ai.review-reclaim-audit/v1", lineage_id: "stranded", status: "committed" } };

function statusStdout(entries: object[], repository: string = process.cwd(), authoritative: boolean = true): string {
	return JSON.stringify({ schema: "gentle-ai.review-authority-status/v1", operation: "review/status", repository, complete: authoritative, authoritative, status: "active", entries, locks: [], diagnostics: [] });
}

const ABANDON_INPUT = { operation: "abandon", input: JSON.stringify({ lineage: "stranded", actor: "maintainer", reason: "operator_disposition" }) } as const;

const technicalHelp = { stdout: "Flags:\n  --technical   audited technical maintenance\n" };
const headless = { ...interactiveContext(false), hasUI: false } as ExtensionContext;
const technicalRecovery = { predecessorLineage: "predecessor", expectedPredecessorRevision: "revision-1", successorLineage: "successor" };

for (const [operation, input] of [
	["reset", '{"lineage":"other","lineage":"stuck"}'],
	["abandon", '{"lineage":"other","line\\u0061ge":"stranded"}'],
	["recover", `{"predecessorLineage":"other",${JSON.stringify(technicalRecovery).slice(1)}`],
]) {
	test(`${operation} rejects duplicate serialized selectors before any provider call`, async () => {
		const queue = queuedAdapter([technicalHelp]);
		const controller = registeredController(client(queue.adapter));
		await assert.rejects(controller.execute("t", { operation, input }, undefined, undefined, headless), /duplicate JSON member/);
		assert.equal(queue.calls.length, 0);
	});
}

function recoveryOffer(predecessor = "predecessor", revision = SHA, successor = "successor") {
	const raw = JSON.parse(readFileSync(new URL("./fixtures/devbinary/status-v9-escalated-non-blocking.captured.json", import.meta.url), "utf8"));
	const args = [["predecessor-lineage", predecessor], ["expected-predecessor-revision", revision], ["successor-lineage", successor], ["disposition", "invalidated"]]
		.map(([name, value]) => ({ name, value, token: `--${name}=${value}` }));
	return {
		...raw, forecast: undefined, escalation: undefined, non_blocking_findings: undefined,
		authority: { ...raw.authority, lineage_id: predecessor, revision, state: "invalidated" }, action: "recover", action_disposition: "invalidated",
		next_transition: { kind: "execute", reason_code: "recovery_authorized", execute: {
			operation: "review.recover", arguments: args, selector_arguments: [],
			binding: { lineage_id: predecessor, revision, target_identity: raw.target_identity },
			preconditions: [{ name: "state", value: "invalidated" }, { name: "recovery_authorization", value: "native" }],
		} },
	};
}

const response = (body: unknown) => ({ stdout: JSON.stringify(body) });
const maintenanceNone = { schema: "gentle-ai.review-maintenance/v1", operation: "none", lineage_id: "predecessor", binding: "" };
const reclaimOffer = { ...maintenanceNone, operation: "review.reclaim", binding: "a".repeat(64) };
const audit = { schema: "gentle-ai.review-reclaim-record/v1", status: "committed", lineage_id: "predecessor", actor: "gentle-ai",
	reason: "incomplete compact store maintenance", reclaimed_at: "2026-01-02T03:04:05Z", residue: [],
	source_path: join(process.cwd(), "v2", "predecessor"), quarantine_path: join(process.cwd(), "quarantine", "predecessor-123") };
const reclaimed = { ...reclaimOffer, record: audit };
const legacy = { stdout: "", stderr: 'Error: unknown review command "maintenance"\n', exitCode: 1 };

async function maintenanceRun(results: QueuedResult[], options: { offAt?: number; offAfterCalls?: number; cancelAt?: number; extra?: object; views?: CandidateViewRegistry } = {}) {
	const queue = queuedAdapter(results);
	const native = client(queue.adapter);
	const controller = new AbortController();
	let gates = 0;
	native.reviewMode = async () => {
		gates++;
		if (gates === options.cancelAt) controller.abort();
		return { operation: "status", scope: "clone", status: { global: "on", cloneLocal: "on", effective: gates === options.offAt || queue.calls.length === options.offAfterCalls ? "off" : "on", source: "global" } };
	};
	const run = registeredController(native, "gentle_review_run", options.views);
	const promise = run.execute("r", { lineageId: "predecessor", ...options.extra }, controller.signal, undefined, headless);
	if (options.cancelAt === 2) {
		await assert.rejects(promise, { name: "AbortError" });
		return { calls: queue.calls, details: undefined };
	}
	return { calls: queue.calls, details: (await promise).details as { outcome: string; result: unknown } };
}

test("registered resume quarantines only the offered residue and stops after verifying progress", async () => {
	const { calls, details } = await maintenanceRun([response(reclaimOffer), response(reclaimed), response(maintenanceNone)]);
	const probe = ["review", "maintenance", "--cwd", process.cwd(), "--lineage", "predecessor"];
	assert.deepEqual(calls.map(call => call.arguments), [probe, [...probe, "--binding", reclaimOffer.binding], probe]);
	assert.ok(calls.every(call => call.cwd === process.cwd()));
	assert.equal(details?.outcome, "quarantined");
	assert.deepEqual(details?.result, reclaimed);
});

test("registered resume refuses ambiguous offers, stale or partial writes and missing progress without fallback", async () => {
	const probe = response(reclaimOffer), write = response(reclaimed);
	for (const results of [
		...[{ ...reclaimOffer, operation: "review.abandon" }, { ...reclaimOffer, binding: "A".repeat(64) },
			{ ...reclaimOffer, lineage_id: "other" }, { ...maintenanceNone, binding: reclaimOffer.binding },
			{ ...reclaimOffer, arguments: [] }, reclaimed].map(body => [response(body)]),
		[{ stdout: probe.stdout.replace("{", '{"\\u0062inding":"",') }],
		[{ ...legacy, stderr: "stop: " + legacy.stderr }], [{ ...legacy, stdout: probe.stdout }],
		[probe, response(maintenanceNone)], [probe, { ...write, exitCode: 1 }], [probe, response({ ...reclaimed, binding: "b".repeat(64) })],
		[probe, { stdout: write.stdout.replace('"status"', '"status":"prepared","status"') }],
		...[{ lineage_id: "other" }, { status: "prepared" }, { actor: "other" }, { schema: "other" }, { abandonment: {} }].map(change =>
			[probe, response({ ...reclaimed, record: { ...audit, ...change } })]),
		[probe, write, probe], [probe, write, legacy], [probe, write, response({ ...maintenanceNone, lineage_id: "other" })],
	]) {
		const { calls, details } = await maintenanceRun(results);
		assert.equal(details?.outcome, "blocked");
		assert.deepEqual(calls.map(call => call.arguments[1]), results.map(() => "maintenance"));
		assert.equal(calls.filter(call => call.arguments.includes("--binding")).length, Number(results.length > 1));
	}
});

test("registered maintenance respects disabled mode and cancellation during the final dispatch gate", async () => {
	for (const offAt of [1, 2]) {
		const { calls, details } = await maintenanceRun([response(reclaimOffer)], { offAt });
		assert.equal(details?.outcome, "blocked");
		assert.equal(calls.length, offAt - 1);
	}
	const { calls } = await maintenanceRun([response(reclaimOffer)], { cancelAt: 2 });
	assert.deepEqual(calls.map(call => call.arguments[1]), ["maintenance"]);
});

test("registered resume keeps legacy and scoped STATUS stops without further probes", async () => {
	const stop = response({ ...successorStatus, authority: { ...successorStatus.authority, lineage_id: "predecessor" } });
	for (const extra of [undefined, { lenses: ["risk"], lensesReason: "risk" }, { untrackedScope: "exclude" }]) {
		const { calls, details } = await maintenanceRun(extra ? [stop] : [legacy, stop], { extra });
		assert.equal(details?.outcome, "stopped");
		assert.deepEqual(calls.map(call => call.arguments[1]), extra ? ["status"] : ["maintenance", "status"]);
	}
});

async function runRecovery(results: QueuedResult[], baseRef?: string) {
	const queue = queuedAdapter(baseRef ? results : [response(maintenanceNone), ...results]);
	const native = client(queue.adapter);
	native.reviewMode = async () => ({ operation: "status", scope: "clone", status: { global: "on", cloneLocal: "on", effective: "on", source: "global" } });
	const run = registeredController(native, "gentle_review_run");
	const { details } = await run.execute("r", { lineageId: "predecessor", ...(baseRef ? { baseRef, committedOnly: true } : {}) }, undefined, undefined, headless);
	if (!baseRef) assert.equal(queue.calls.shift()?.arguments[1], "maintenance");
	return { calls: queue.calls.map(call => call.arguments), details: details as { outcome: string; lineage_id: string; metrics: { facade_calls: number }; recovery_predecessor?: Record<string, unknown>; non_blocking_finding_claims?: unknown; result: { result: { escalation?: unknown } } } };
}

const offer = recoveryOffer();
const receipt = { operation: "review/recover", lineage_id: "successor", target_identity: offer.target_identity, state: "reviewing", projection: "workspace", store_revision: SHA2,
	recovery: { predecessor_lineage_id: "predecessor", predecessor_revision: SHA, disposition: "invalidated" } };
const successorStatus = { ...offer, action: "stop", action_disposition: undefined, authority: { ...offer.authority, state: "reviewing", lineage_id: "successor", revision: SHA2 },
	next_transition: { kind: "stop", reason_code: "native_stop_required" } };
const replacement = { predecessor_revision: SHA, predecessor_target_identity: SHA2, lineage_id: "successor",
	target_identity: offer.target_identity, lenses: ["review-risk"], lenses_reason: "scope" };
const abandon = { ...reclaimOffer, operation: "review.abandon", replacement };
const abandonment = { schema: "gentle-ai.review-pristine-maintenance/v1", lineage_id: "predecessor", revision: SHA,
	snapshot_identity: SHA2, discarded_work: { captured_lens_results: [], findings_present: false } };
const abandoned = { ...abandon, record: { ...audit, reason: "pristine_maintenance", residue: ["review-state.json"], abandonment } };
const progress = [response(abandon), response(abandoned), response(maintenanceNone)];
const due = response({ schema: "gentle-ai.review-assessment/v1", risk: "high", reasons: [], changed_paths: 1, changed_lines: 1,
	candidate: { kind: "current-changes" }, review_due: true, review_due_reason: "high_risk" });
const rows = (items: string[][]) => items.map(([name, value]) => ({ name, value, token: `--${name}=${value}` }));
const contract = ["contract", "gentle-ai.review-integration/v2"], workspace = ["projection", "workspace"];
const startArgs = rows([["cwd", process.cwd()], contract, ["target", replacement.target_identity], workspace, ["lineage", "successor"],
	["agent", "pi"], ["consent", "relay"], ["lenses", "review-risk"], ["lenses-reason", "scope"]]);
const ready = { ...offer, authority: undefined, frozen: undefined, applicability: "unrelated", action: "start", action_disposition: undefined,
	replayability: "not_replayable", next_transition: { kind: "execute", reason_code: "review_start_required", execute: {
		operation: "review.start", arguments: startArgs, preconditions: [], binding: { lineage_id: "successor", target_identity: offer.target_identity } } } };
const fresh = response(ready);

function createdStart() {
	const start = JSON.parse(readFileSync(new URL("./fixtures/devbinary/start-v3-consent-granted.captured.json", import.meta.url), "utf8"));
	start.schema = "gentle-ai.review-integration.start/v4";
	start.lineage_id = "successor";
	start.repository_context.target_identity = offer.target_identity;
	start.selected_lenses = replacement.lenses;
	start.artifact_subjects = start.artifact_subjects.slice(0, 1);
	Object.assign(start.artifact_subjects[0], { target_identity: offer.target_identity, lineage_id: "successor" });
	start.next_transition = { kind: "execute", reason_code: "review_status_required", execute: { operation: "review.status",
		arguments: rows([contract, ["next-transition", "true"], ["lineage", "successor"], ["agent", "pi"], workspace]),
		selector_arguments: rows([workspace]), preconditions: [], binding: { target_identity: offer.target_identity } } };
	return response(start);
}

test("registered pristine abandonment replaces once with frozen settings and keeps the audit", async () => {
	for (const [next, outcome] of [[successorStatus, "stopped"], [ready, "blocked"], [recoveryOffer("successor", SHA2, "third"), "blocked"]] as const) {
		const { calls, details } = await maintenanceRun([...progress, due, fresh, fresh, fresh, fresh, createdStart(), response(next)]);
		assert.deepEqual(calls.map(call => call.arguments[1]), ["maintenance", "maintenance", "maintenance", "assess", "status", "status", "status", "status", "start", "status"], JSON.stringify(details));
		assert.deepEqual(calls[8]?.arguments, ["review", "start", ...startArgs.map(row => row.token)]);
		assert.partialDeepStrictEqual(details, { outcome, lineage_id: "successor", maintenance_audit: abandoned });
	}
});

test("registered pristine abandonment relays only matching record-only failure evidence and never starts", async () => {
	for (const [status, exitCode] of [["prepared", 1], ["committed", 1], ["committed", 0]] as const) {
		const partial = { ...reclaimOffer, operation: "review.abandon", record: { ...abandoned.record, status } };
		const { calls, details } = await maintenanceRun([response(abandon), { ...response(partial), exitCode }]);
		assert.equal(calls.length, 2);
		assert.partialDeepStrictEqual(details, { outcome: "blocked", result: { mutation_outcome: "unknown", audit: partial } });
	}
});

test("registered pristine abandonment keeps default lens selection and escalates the fresh assessment and START", async () => {
	const settings = { ...replacement, lenses_reason: "", escalate: { item: 2, reason: "authority" } };
	const args = startArgs.slice(0, -2);
	const status = (tokens: typeof args) => response({ ...ready, next_transition: { ...ready.next_transition, execute: { ...ready.next_transition.execute, arguments: tokens } } });
	const escalated = [...args, ...rows([["escalate-item", "2"], ["escalate-reason", "authority"]])];
	const pair = [status(args), status(escalated)];
	const { calls, details } = await maintenanceRun([response({ ...abandon, replacement: settings }), response({ ...abandoned, replacement: settings }),
		response(maintenanceNone), due, fresh, ...pair, ...pair, ...pair, createdStart(), response(successorStatus)]);
	assert.equal(details?.outcome, "stopped");
	assert.ok(calls[3]?.arguments.includes("authority"));
	assert.deepEqual(calls[11]?.arguments, ["review", "start", ...escalated.map(row => row.token)]);
	assert.ok(calls.every(call => !call.arguments.includes("--lenses")));
});

test("registered pristine abandonment refuses malformed, uncertain and repeated evidence", async () => {
	for (const results of [
		...[{ lineage_id: "predecessor" }, { lenses: ["review-other"] }, { escalate: { item: 0 } }, { escalate: { item: 2, reason: "x\0y" } }, { base_ref: "main" }].map(change =>
			[response({ ...abandon, replacement: { ...replacement, ...change } })]),
		[response(abandon), response({ ...abandoned, replacement: { ...replacement, lenses_reason: "other" } })],
		...[{ revision: SHA2 }, { snapshot_identity: SHA }, { discarded_work: { ...abandonment.discarded_work, findings_present: true } }].map(change =>
			[response(abandon), response({ ...abandoned, record: { ...abandoned.record, abandonment: { ...abandonment, ...change } } })]),
		[response(abandon), response(abandoned), response(abandon)],
	]) {
		const { calls, details } = await maintenanceRun(results);
		assert.equal(details?.outcome, "blocked");
		assert.equal(calls.length, results.length);
	}
});

test("registered pristine abandonment refuses a committed selector in the replacement START receipt", async () => {
	const result = JSON.parse(createdStart().stdout);
	const execute = result.next_transition.execute;
	execute.selector_arguments = rows([["base-ref", result.base_tree], ["committed-only", "true"]]);
	execute.arguments = [...execute.arguments.slice(0, -1), ...execute.selector_arguments];
	const { calls, details } = await maintenanceRun([...progress, due, fresh, fresh, fresh, fresh, response(result), response(successorStatus)]);
	assert.partialDeepStrictEqual(details, { outcome: "blocked", maintenance_audit: abandoned });
	assert.equal(calls.filter(call => call.arguments[1] === "start").length, 1);
});

test("registered pristine abandonment checks mode after the final START negotiation", async () => {
	const { calls, details } = await maintenanceRun([...progress, due, fresh, fresh, fresh, fresh], { offAfterCalls: 8 });
	assert.equal(calls.length, 8);
	assert.partialDeepStrictEqual(details, { outcome: "blocked", maintenance_audit: abandoned });
});

test("a run that fails after the committed abandonment keeps its audit and its cause", async () => {
	const answers = [abandon, abandoned, maintenanceNone];
	const details = await runReviewCoordinator({ lineageId: "predecessor" }, {
		maintenance: async () => structuredClone(answers.shift()),
		invoke: async () => { throw new Error("assess transport failed"); },
	});
	assert.partialDeepStrictEqual(details, { outcome: "blocked", maintenance_audit: abandoned,
		result: { outcome: "maintenance-continuation-interrupted", error: "assess transport failed" } });
});

test("registered pristine abandonment rejects START drift at every negotiation", async () => {
	for (const index of [0, 1, 2]) for (const change of [{ binding: { target_identity: offer.target_identity } },
		{ arguments: startArgs.slice(0, -2) }, { arguments: startArgs.map(row => row.name === "lineage" ? { ...row, token: "--lineage=other" } : row) },
		{ arguments: [...startArgs, ...rows([["base-ref", "main"]])] }]) {
		const drift = response({ ...ready, next_transition: { ...ready.next_transition, execute: { ...ready.next_transition.execute, ...change } } });
		const { calls, details } = await maintenanceRun([...progress, due, fresh, ...Array(index).fill(fresh), drift]);
		assert.equal(calls.length, 6 + index);
		assert.partialDeepStrictEqual(details, { outcome: "blocked", maintenance_audit: abandoned });
	}
});

test("registered pristine abandonment preserves the audit on cancellation and cleans a retained workspace only", async (t) => {
	const workspaceRoot = realpathSync(mkdtempSync(join(tmpdir(), "gentle-retained-")));
	t.after(() => rmSync(workspaceRoot, { recursive: true, force: true }));
	const git = (...args: string[]) => execFileSync("git", args, { cwd: workspaceRoot, encoding: "utf8" }).trim();
	git("init", "-q");
	git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "base");
	const views = new CandidateViewRegistry();
	const tree = git("rev-parse", "HEAD^{tree}");
	views.restoreProjection("predecessor", workspaceRoot, git("rev-parse", "HEAD"), tree, tree, []);
	const extra = { workspaceRoot };
	const retained = await maintenanceRun([response(reclaimOffer)], { views, extra });
	assert.equal(retained.calls.length, 1);
	assert.equal(retained.details?.outcome, "blocked");
	assert.equal(views.hasProjection("predecessor", workspaceRoot), true);
	const { calls, details } = await maintenanceRun(progress, { cancelAt: 3, views, extra });
	assert.equal(calls.length, 2);
	assert.partialDeepStrictEqual(details, { outcome: "cancelled", maintenance_audit: abandoned });
	assert.equal(views.hasProjection("predecessor", workspaceRoot), false);
});

const throughRechecks = [response(offer), technicalHelp, response(offer), response(offer)];

test("registered run follows only the committed technical RECOVER successor without prompting", async () => {
	const { calls, details } = await runRecovery([...throughRechecks, response(receipt), response(successorStatus)]);
	assert.equal(details.outcome, "stopped");
	assert.equal(details.lineage_id, "successor");
	assert.equal(details.metrics.facade_calls, 3);
	assert.deepEqual(calls.map(args => args[1]), ["status", "abandon", "status", "status", "recover", "status"]);
	assert.deepEqual(calls[4], ["review", "recover", "--cwd", process.cwd(), "--predecessor-lineage", "predecessor", "--expected-predecessor-revision", SHA,
		"--successor-lineage", "successor", "--disposition", "invalidated", "--expected-target-identity", offer.target_identity]);
	assert.equal(calls[5]![calls[5]!.indexOf("--lineage") + 1], "successor");
});

test("registered RECOVER relays the committed receipt when the run is cancelled or the next STATUS fails", async () => {
	for (const cancel of [true, false]) {
		const queue = queuedAdapter([response(maintenanceNone), ...throughRechecks, response(receipt)]);
		const native = client(queue.adapter);
		native.reviewMode = async () => ({ operation: "status", scope: "clone", status: { global: "on", cloneLocal: "on", effective: "on", source: "global" } });
		const controller = new AbortController();
		const recover = native.recover.bind(native), targetStatus = native.targetStatus.bind(native);
		let committed = false;
		native.recover = async (request) => {
			const result = await recover(request);
			committed = true;
			if (cancel) controller.abort();
			return result;
		};
		native.targetStatus = async (request) => {
			if (committed) throw new Error("status transport failed");
			return await targetStatus(request);
		};
		const run = registeredController(native, "gentle_review_run");
		const { details } = await run.execute("r", { lineageId: "predecessor" }, controller.signal, undefined, headless);
		assert.partialDeepStrictEqual(details, { outcome: cancel ? "cancelled" : "blocked", lineage_id: "successor" });
		assert.partialDeepStrictEqual(details, { recovery_receipt: { mutation_outcome: "committed", result: receipt } });
		assert.equal(queue.calls.filter(call => call.arguments[1] === "recover").length, 1);
	}
});

test("registered RECOVER keeps a remembered foreign root for the successor STATUS", async (t) => {
	const root = realpathSync.native(mkdtempSync(join(tmpdir(), "gentle-recover-root-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
	git("init", "-q");
	git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "base");
	const views = new CandidateViewRegistry();
	const tree = git("rev-parse", "HEAD^{tree}");
	views.restoreProjection("predecessor", root, git("rev-parse", "HEAD"), tree, tree, []);
	// A live view remembers the root of the predecessor only.
	views.resolveWorkspaceRoot = (lineage) => lineage === "predecessor" ? root : undefined;
	views.assertWorkspaceRoot = () => {};
	const queue = queuedAdapter([response(maintenanceNone), ...throughRechecks, response(receipt), response(successorStatus)]);
	const native = client(queue.adapter);
	native.reviewMode = async () => ({ operation: "status", scope: "clone", status: { global: "on", cloneLocal: "on", effective: "on", source: "global" } });
	const run = registeredController(native, "gentle_review_run", views);
	const { details } = await run.execute("r", { lineageId: "predecessor" }, undefined, undefined, headless);
	assert.deepEqual(queue.calls.map(call => call.cwd), queue.calls.map(() => root));
	assert.partialDeepStrictEqual(details, { outcome: "stopped", lineage_id: "successor" });
});

for (const cause of ["targeted_validator_rejected", "correction_budget_exceeded"]) {
	test(`registered RECOVER retains ID-only ${cause} separately from overlapping successor evidence`, async () => {
		const predecessor = recoveryOffer();
		const execute = predecessor.next_transition.execute;
		predecessor.authority.state = predecessor.action_disposition = execute.preconditions[0]!.value = "escalated";
		execute.arguments[3] = { name: "disposition", value: "escalated", token: "--disposition=escalated" };
		const escalation = { cause, finding_ids: ["R3-001"] };
		const finding = { id: "R3-002", severity: "WARNING", disposition: "informational" };
		const warnings = (claim: string) => ({ statement: "Non-blocking", findings: [{ ...finding, claim }] });
		const first = response({ ...predecessor, escalation, non_blocking_findings: warnings("predecessor claim") });
		const committed = { ...receipt, state: "escalated", recovery: { ...receipt.recovery, disposition: "escalated" } };
		const next = { ...successorStatus, authority: { ...successorStatus.authority, state: "escalated" },
			escalation: { cause: "unknown_causality", finding_ids: ["R3-001"] }, non_blocking_findings: warnings("successor claim") };
		const { details, calls } = await runRecovery([first, technicalHelp, first, first, response(committed), response(next)]);
		assert.equal(details.outcome, "stopped");
		assert.equal(calls.filter(args => args[1] === "recover").length, 1);
		assert.deepEqual(details.recovery_predecessor, { lineage_id: "predecessor", escalation,
			non_blocking_findings: { statement: "Non-blocking", findings: [finding] }, non_blocking_finding_claims: { "R3-002": "predecessor claim" } });
		assert.deepEqual(details.result.result.escalation, next.escalation);
		assert.deepEqual(details.non_blocking_finding_claims, { "R3-002": "successor claim" });
	});
}

test("registered run keeps the exact committed pair through both rechecks, RECOVER and successor STATUS", async () => {
	const range = recoveryOffer();
	const base = "origin/main";
	range.projection.kind = "base-diff";
	const selectors = [{ name: "base-ref", value: base }, { name: "committed-only", value: "true" }];
	Object.assign(range.next_transition.execute, { selector_arguments: selectors });
	range.next_transition.execute.arguments.push(...selectors.map(arg => ({ ...arg, token: `--${arg.name}=${arg.value}` })));
	const first = response(range);
	const { calls, details } = await runRecovery([first, technicalHelp, first, first, response(receipt), response({ ...successorStatus, projection: range.projection })], base);
	assert.equal(details.outcome, "stopped");
	for (const args of calls.filter(args => args[1] !== "abandon")) {
		const offset = args.indexOf("--base-ref");
		assert.deepEqual(args.slice(offset, offset + 3), ["--base-ref", base, "--committed-only"]);
	}
	const conflict = await runRecovery([first], "different");
	assert.equal(conflict.details.outcome, "blocked");
	assert.equal(conflict.calls.length, 1);
});

test("registered run never mutates twice, including after a lineage change or ambiguous result", async () => {
	for (const [result, next] of [
		[response({ ...receipt, state: "invalidated" }), recoveryOffer("successor", SHA2, "third")],
		[response(receipt), offer],
		[response(receipt), { ...successorStatus, authority: { ...successorStatus.authority, revision: SHA } }],
		[response({ ...receipt, lineage_id: "third" }), undefined],
		[response({ ...receipt, target_identity: SHA }), undefined],
		[response({ ...receipt, recovery: { ...receipt.recovery, predecessor_revision: SHA2 } }), undefined],
		[response(receipt), { ...successorStatus, authority_target_identity: SHA }],
		[{ stdout: "unknown flag", exitCode: 1 }, undefined],
	] as const) {
		const { calls, details } = await runRecovery([...throughRechecks, result, response(next)]);
		assert.equal(details.outcome, "blocked");
		assert.equal(calls.length, next === undefined ? 5 : 6);
		assert.equal(calls.filter(args => args[1] === "recover").length, 1);
	}
});

test("registered run refuses manual, unknown, malformed, unsupported and drifting recovery offers before mutation", async () => {
	const manual = recoveryOffer(), duplicate = recoveryOffer(), badToken = recoveryOffer();
	manual.next_transition.execute.preconditions[1]!.value = "provided";
	duplicate.next_transition.execute.arguments.push(duplicate.next_transition.execute.arguments[2]!);
	badToken.next_transition.execute.arguments[2]!.token = "--successor-lineage=other";
	const drift = recoveryOffer("predecessor", SHA, "other");
	const active = recoveryOffer();
	active.authority.state = active.next_transition.execute.preconditions[0]!.value = "reviewing";
	// Without a usable technical offer nothing was attempted: the parent keeps the
	// ordinary manual handoff. Drift of a technical offer stays blocked.
	for (const [outcome, results] of [
		...[manual, active, duplicate, badToken, recoveryOffer("predecessor", SHA, "predecessor"), { ...offer, escalation: { cause: "unknown_causality", finding_ids: ["B1"] } }].map(body => ["handoff", [response(body)]] as const),
		["handoff", [response(offer), { stdout: "old provider" }]],
		["blocked", [response(offer), technicalHelp, response(drift)]],
		["blocked", [response(offer), technicalHelp, response(offer), response(drift)]],
	] as const) {
		const { calls, details } = await runRecovery([...results]);
		assert.equal(details.outcome, outcome);
		assert.equal(calls.length, results.length);
		assert.doesNotMatch(JSON.stringify(details), /native-input-required/);
		assert.ok(calls.every(args => args[1] === "status" || args[2] === "--help"));
	}
});

test("technical RESET reclaims just one incomplete lineage with machine provenance", async () => {
	const queue = queuedAdapter([technicalHelp, { stdout: JSON.stringify({ lineage: "stuck" }) }]);
	const result = await registeredController(client(queue.adapter)).execute("t", { operation: "reset", input: { lineage: "stuck" } }, undefined, undefined, headless);
	assert.equal((result.details as { mutation_outcome: string }).mutation_outcome, "committed");
	assert.deepEqual(queue.calls.map(call => call.arguments), [
		["review", "abandon", "--help"],
		["review", "reclaim", "--cwd", process.cwd(), "--lineage", "stuck", "--actor", "gentle-shell", "--reason", "technical reset of incomplete review lineage"],
	]);
});

test("technical support requires a successful help listing of the exact flag", async () => {
	for (const help of [{ stdout: "  --technical-preview" }, { ...technicalHelp, exitCode: 1 }]) {
		const queue = queuedAdapter([help]);
		const result = await registeredController(client(queue.adapter)).execute("t", { operation: "abandon", input: { lineage: "stranded" } }, undefined, undefined, headless);
		assert.deepEqual((result.details as { missing_input: string[] }).missing_input, ["actor", "reason"]);
		assert.deepEqual(queue.calls.map(call => call.arguments), [["review", "abandon", "--help"]]);
	}
});

test("technical RECOVER pins the provider disposition and frozen target without attestation", async () => {
	const queue = queuedAdapter([technicalHelp, { stdout: JSON.stringify({ successor_lineage: "successor" }) }, technicalHelp, { stdout: "unknown flag: --expected-target-identity", exitCode: 1 }]);
	const native = client(queue.adapter);
	const requests: NativeTargetStatusRequest[] = [];
	native.targetStatus = async request => { requests.push(request); return recoveryStatus(); };
	const base = "2".repeat(40);
	const views = { hasProjection: () => true, resolveProjection: () => ({ committedOnly: true, baseCommit: "1".repeat(40), providerBaseTree: base }) } as unknown as CandidateViewRegistry;
	const result = await __testing.executeReviewControllerOperation({ operation: "recover", input: JSON.stringify(technicalRecovery) }, process.cwd(), native, undefined, views, headless);
	assert.equal(result.mutation_outcome, "committed");
	assert.deepEqual(requests, Array(2).fill({ cwd: process.cwd(), lineageId: "predecessor", baseRef: base, committedOnly: true }));
	assert.deepEqual(queue.calls[1]?.arguments, ["review", "recover", "--cwd", process.cwd(), "--base-ref", base, "--committed-only", "--predecessor-lineage", "predecessor", "--expected-predecessor-revision", "revision-1", "--successor-lineage", "successor", "--disposition", "invalidated", "--expected-target-identity", SHA]);
	const refused = await __testing.executeReviewControllerOperation({ operation: "recover", input: JSON.stringify(technicalRecovery) }, process.cwd(), native, undefined, views, headless);
	assert.notEqual(refused.mutation_outcome, "committed");
	assert.equal(queue.calls.length, 4, "never retry without the target binding");
	assert.deepEqual(queue.calls[3]?.arguments, queue.calls[1]?.arguments);
});

test("technical RECOVER rejects conflicting selectors, substituted disposition or changed target before dispatch", async () => {
	for (const [lineageId, disposition, expected, statusReads] of [
		["other", "invalidated", "native-input-invalid", 0], ["review-stale", "escalated", "native-recovery-disposition-mismatch", 1],
		["review-stale", "invalidated", "native-recovery-authority-changed", 2],
	] as const) {
		const queue = queuedAdapter([technicalHelp, { stdout: JSON.stringify({ successor_lineage: "successor" }) }]);
		const native = client(queue.adapter);
		let reads = 0;
		native.targetStatus = async () => recoveryStatus({ lineageId: "review-stale", targetIdentity: ++reads === 2 && statusReads === 2 ? SHA2 : SHA });
		const input = { ...technicalRecovery, predecessorLineage: "review-stale", disposition };
		const { details } = await registeredController(native).execute("t", { operation: "recover", lineageId, input }, undefined, undefined, headless);
		assert.partialDeepStrictEqual(details, { outcome: expected, mutation_outcome: "none" });
		assert.deepEqual([reads, queue.calls.length], [statusReads, lineageId === "other" ? 0 : 1]);
	}
});

test("technical ABANDON rechecks inventory, returns audit and never retries a refusal", async () => {
	const entry = { ...ELIGIBLE_ENTRY, state: "reviewing", discarded_work: { captured_lens_results: [], findings_present: false } };
	for (const scenario of ["success", "drift", "refusal"]) {
		const queue = queuedAdapter([technicalHelp, { stdout: statusStdout([entry]) }, { stdout: statusStdout([{ ...entry, revision: scenario === "drift" ? SHA2 : SHA }]) },
			scenario === "refusal" ? { stdout: "", exitCode: 1 } : { stdout: JSON.stringify(ABANDON_RECORD) }]);
		const result = await registeredController(client(queue.adapter)).execute("t", { operation: "abandon", input: { lineage: "stranded" } }, undefined, undefined, headless);
		const details = result.details as Record<string, unknown>;
		assert.equal(queue.calls.length, scenario === "drift" ? 3 : 4);
		if (scenario === "drift") assert.equal(details.outcome, "native-abandon-authority-changed");
		else assert.deepEqual(queue.calls[3]?.arguments, ["review", "abandon", "--technical", "--cwd", process.cwd(), "--lineage", "stranded", "--expected-revision", SHA]);
		if (scenario === "success") assert.deepEqual(details.result, ABANDON_RECORD.record);
		else assert.notEqual(details.mutation_outcome, "committed");
	}
});

test("registered ABANDON decodes authoritative inventory and dispatches the exact binding once", async () => {
	const queue = queuedAdapter([{ stdout: statusStdout([ELIGIBLE_ENTRY]) }, { stdout: statusStdout([ELIGIBLE_ENTRY]) }, { stdout: JSON.stringify(ABANDON_RECORD) }]);
	const controller = registeredController(client(queue.adapter) as unknown as import("../lib/native-review-cli.ts").NativeReviewCli);
	const result = await controller.execute("t", ABANDON_INPUT, undefined, undefined, interactiveContext(true));
	assert.equal((result.details as { mutation_outcome?: string }).mutation_outcome, "committed");
	assert.equal(queue.calls.length, 3);
	assert.deepEqual(queue.calls[0]?.arguments, ["review", "status", "--cwd", process.cwd()]);
	assert.deepEqual(queue.calls[2]?.arguments, ["review", "abandon", "--cwd", process.cwd(), "--lineage", "stranded", "--expected-revision", SHA, "--actor", "maintainer", "--reason", "operator_disposition", "--maintainer-authorization", `gentle-ai.review-abandon-authorization/v2\nlineage=stranded\nrevision=${SHA}\nsnapshot_identity=${SHA2}\nreason=operator_disposition\ncaptured_lens_results=00-review-risk,01-review-resilience\nfindings_present=true\nactor=maintainer`]);
});

test("registered ABANDON rejects duplicate and non-authoritative inventories before approval", async () => {
	const duplicateQueue = queuedAdapter([{ stdout: statusStdout([ELIGIBLE_ENTRY, INCOMPLETE_DUPLICATE]) }]);
	const duplicate = await (registeredController(client(duplicateQueue.adapter) as unknown as import("../lib/native-review-cli.ts").NativeReviewCli)).execute("t", ABANDON_INPUT, undefined, undefined, interactiveContext(true));
	assert.equal((duplicate.details as { outcome?: string }).outcome, "native-abandon-ineligible");
	assert.equal(duplicateQueue.calls.length, 1);
	const unauthoritativeQueue = queuedAdapter([{ stdout: statusStdout([ELIGIBLE_ENTRY], process.cwd(), false) }]);
	const unauthoritative = await (registeredController(client(unauthoritativeQueue.adapter) as unknown as import("../lib/native-review-cli.ts").NativeReviewCli)).execute("t", ABANDON_INPUT, undefined, undefined, interactiveContext(true));
	assert.equal((unauthoritative.details as { outcome?: string }).outcome, "native-abandon-ineligible");
	assert.equal(unauthoritativeQueue.calls.length, 1);
});

test("registered ABANDON blocks foreign repositories and inventory failures without dispatch", async () => {
	const foreignQueue = queuedAdapter([{ stdout: statusStdout([ELIGIBLE_ENTRY], "/foreign/repository") }]);
	const foreign = await (registeredController(client(foreignQueue.adapter) as unknown as import("../lib/native-review-cli.ts").NativeReviewCli)).execute("t", ABANDON_INPUT, undefined, undefined, interactiveContext(true));
	assert.equal((foreign.details as { status?: string }).status, "blocked");
	assert.equal(foreignQueue.calls.length, 1);
	const brokenQueue = queuedAdapter([{ stdout: "{not json" }]);
	const broken = await (registeredController(client(brokenQueue.adapter) as unknown as import("../lib/native-review-cli.ts").NativeReviewCli)).execute("t", ABANDON_INPUT, undefined, undefined, interactiveContext(true));
	assert.equal((broken.details as { status?: string }).status, "blocked");
	assert.equal(brokenQueue.calls.length, 1);
});

test("native status repository identity tolerates Windows casing and rejects foreign roots", async () => {
	const cased = queuedAdapter([{ stdout: statusStdout([ELIGIBLE_ENTRY], "c:\\REPO") }]);
	const inventory = await client(cased.adapter).reviewStatus({ cwd: "C:\\Repo" });
	assert.equal(inventory.repository, "c:\\REPO");
	const foreign = queuedAdapter([{ stdout: statusStdout([ELIGIBLE_ENTRY], "D:\\Other") }]);
	await assert.rejects(() => client(foreign.adapter).reviewStatus({ cwd: "C:\\Repo" }), /repository mismatch/);
});

test("registered ABANDON fails closed on cancellation at the inventory and approval boundaries", async () => {
	const cancelling = new AbortController();
	const cancellingAdapter: ExecFileAdapter = async (request) => {
		cancelling.abort();
		return { stdout: statusStdout([ELIGIBLE_ENTRY]), stderr: "", exitCode: 0, signal: null, timedOut: false, outputLimitExceeded: false };
	};
	await assert.rejects(
		(registeredController(client(cancellingAdapter) as unknown as import("../lib/native-review-cli.ts").NativeReviewCli)).execute("t", ABANDON_INPUT, cancelling.signal, undefined, interactiveContext(true)),
		/cancelled/,
	);
	const afterApproval = new AbortController();
	const queue = queuedAdapter([{ stdout: statusStdout([ELIGIBLE_ENTRY]) }]);
	const context = { cwd: process.cwd(), hasUI: true, ui: { confirm: async () => { afterApproval.abort(); return true; } } } as unknown as ExtensionContext;
	await assert.rejects(
		(registeredController(client(queue.adapter) as unknown as import("../lib/native-review-cli.ts").NativeReviewCli)).execute("t", ABANDON_INPUT, afterApproval.signal, undefined, context),
		/cancelled/,
	);
	assert.equal(queue.calls.length, 1);
});

test("registered ABANDON cancels during the second inventory without dispatching abandon argv", async () => {
	const cancelling = new AbortController();
	const calls: Array<Parameters<ExecFileAdapter>[0]> = [];
	const adapter: ExecFileAdapter = async (request) => {
		calls.push(request);
		assert.equal(request.signal, cancelling.signal);
		if (calls.length === 2) cancelling.abort();
		return { stdout: request.arguments[1] === "abandon" ? JSON.stringify(ABANDON_RECORD) : statusStdout([ELIGIBLE_ENTRY]), stderr: "", exitCode: 0, signal: null, timedOut: false, outputLimitExceeded: false };
	};
	let approvals = 0;
	const context = { cwd: process.cwd(), hasUI: true, ui: { confirm: async (_title: string, message: string) => {
		approvals++;
		assert.equal(cancelling.signal.aborted, false);
		assert.ok(message.includes(`gentle-ai.review-abandon-authorization/v2\nlineage=stranded\nrevision=${SHA}\nsnapshot_identity=${SHA2}\nreason=operator_disposition\ncaptured_lens_results=00-review-risk,01-review-resilience\nfindings_present=true\nactor=maintainer`));
		return true;
	} } } as unknown as ExtensionContext;
	const controller = registeredController(client(adapter) as unknown as import("../lib/native-review-cli.ts").NativeReviewCli);
	let cancellation: unknown;
	try {
		await controller.execute("second-inventory-cancel", ABANDON_INPUT, cancelling.signal, undefined, context);
	} catch (error) {
		cancellation = error;
	}
	assert.equal(approvals, 1);
	assert.ok(calls.every((request) => request.arguments[1] === "status"), "cancellation during the second inventory must not dispatch abandon argv");
	assert.equal(calls.length, 2);
	assert.match(String(cancellation), /cancelled/);
});

test("registered ABANDON rejects terminal status and terminal state entries before approval", async () => {
	const terminalStatusEntry = { ...ELIGIBLE_ENTRY, status: "approved" };
	const terminalStatusQueue = queuedAdapter([{ stdout: statusStdout([terminalStatusEntry]) }]);
	const terminalStatus = await (registeredController(client(terminalStatusQueue.adapter) as unknown as import("../lib/native-review-cli.ts").NativeReviewCli)).execute("t", ABANDON_INPUT, undefined, undefined, interactiveContext(true));
	assert.equal((terminalStatus.details as { outcome?: string }).outcome, "native-abandon-ineligible");
	assert.equal(terminalStatusQueue.calls.length, 1);
	const terminalStateQueue = queuedAdapter([{ stdout: statusStdout([{ ...ELIGIBLE_ENTRY, state: "closed" }]) }]);
	const terminalState = await (registeredController(client(terminalStateQueue.adapter) as unknown as import("../lib/native-review-cli.ts").NativeReviewCli)).execute("t", ABANDON_INPUT, undefined, undefined, interactiveContext(true));
	assert.equal((terminalState.details as { outcome?: string }).outcome, "native-abandon-ineligible");
	assert.equal(terminalStateQueue.calls.length, 1);
});

test("removed recovery verbs are refused as unsupported operations, never routed natively", async () => {
	const native = {
		reclaim: async () => { throw new Error("must not reclaim"); },
		quarantineLegacy: async () => { throw new Error("must not quarantine"); },
		reconcileAuthority: async () => { throw new Error("must not reconcile"); },
		repairLegacyAlias: async () => { throw new Error("must not repair alias"); },
	} as unknown as import("../lib/native-review-cli.ts").NativeReviewCli;
	const controller = registeredController(native);
	for (const operation of ["recover-lock", "quarantine-legacy", "reconcile-authority", "repair-legacy-alias"]) {
		await assert.rejects(
			__testing.executeReviewControllerOperation({ operation, input: JSON.stringify({ lineage: "stuck", actor: "maintainer", reason: "stale" }) }, process.cwd(), native),
			(error: unknown) => error instanceof Error && error.message === "Review controller operation is unsupported",
			operation,
		);
		await assert.rejects(
			controller.execute(operation, { operation, input: "{}" }, undefined, undefined, interactiveContext(true)),
			(error: unknown) => error instanceof Error && error.message === "Review controller operation is unsupported",
			operation,
		);
	}
	let published: readonly string[] = [];
	createGentleAiExtension({ nativeReviewCli: native })({
		on() {},
		registerTool(definition: { name: string; parameters: { properties: { operation: { enum: readonly string[] } } } }) {
			if (definition.name === "gentle_review") published = definition.parameters.properties.operation.enum;
		},
		registerCommand() {},
	} as unknown as ExtensionAPI);
	for (const operation of ["reset", "recover", "abandon", "repair"]) assert.ok(published.includes(operation), `${operation} must remain published`);
	for (const operation of ["recover-lock", "quarantine-legacy", "reconcile-authority", "repair-legacy-alias"]) assert.ok(!published.includes(operation), `${operation} must not be published`);
});

test("REPAIR on a legacy-looking status performs no store mutation", async () => {
	const repo = mkdtempSync(join(tmpdir(), "gentle-repair-legacy-"));
	try {
		execFileSync("git", ["init", "-q", repo]);
		const before = readdirSync(repo, { recursive: true }).sort();
		const native = {
			targetStatus: async () => ({ applicability: "current_target", action: "start", authority: { version: "legacy-v1", lineageId: "legacy", state: "reviewing", generation: 1, revision: "a".repeat(64) } }),
		} as unknown as import("../lib/native-review-cli.ts").NativeReviewCli;
		const result = await __testing.executeReviewControllerOperation({ operation: "repair", lineageId: "legacy" }, repo, native, undefined, undefined, interactiveContext(true));
		assert.notEqual(result.repaired, true);
		assert.deepEqual(readdirSync(repo, { recursive: true }).sort(), before);
		assert.ok(!existsSync(join(repo, ".git", "reviews")));
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});
