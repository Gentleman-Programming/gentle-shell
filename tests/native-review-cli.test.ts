import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createGentleAiExtension } from "../extensions/gentle-ai.ts";
import {
	decodeReviewConsentV3,
} from "../lib/review-integration-v2.ts";
import {
	NATIVE_REVIEW_OPERATION,
	NATIVE_REVIEW_DEFAULT_MAX_BUFFER_BYTES,
	NATIVE_REVIEW_ERROR_CODE,
	NativeReviewCliError,
	NativeReviewCliV216,
	NativeReviewIntegrationError,
	NativeReviewConsentRequiredError,
	createNativeReviewCli,
	createNodeExecFileAdapter,
	createWindowsProcessTreeKiller,
	windowsTaskkillPath,
	gentleAiProcessEnvironment,
	isNativeReviewUnachievableVerbRefused,
	type ExecFileAdapter,
	type NativeReviewModeRequest,
	type NativeTargetStatusRequest,
} from "../lib/native-review-cli.ts";
import { setBundledInstallForTesting } from "../lib/gentle-shell-bundled.ts";
import { capabilitiesV26 } from "./support/capabilities-v26.ts";
import { statusV9 } from "./support/status-v9.ts";

const fixture = (name: string): Record<string, unknown> => JSON.parse(
	readFileSync(join(process.cwd(), "tests", "fixtures", "devbinary", name), "utf8"),
) as Record<string, unknown>;

interface QueuedResult {
	stdout: string;
	stderr?: string;
	exitCode?: number;
	timedOut?: boolean;
	signal?: NodeJS.Signals | null;
	outputLimitExceeded?: boolean;
}

function queuedAdapter(results: readonly QueuedResult[]): {
	adapter: ExecFileAdapter;
	calls: Array<{ file: string; arguments: readonly string[]; cwd: string; timeoutMs: number | undefined }>;
} {
	const queue = [...results];
	const calls: Array<{ file: string; arguments: readonly string[]; cwd: string; timeoutMs: number | undefined }> = [];
	return {
		calls,
		adapter: async (request) => {
			calls.push({ file: request.file, arguments: request.arguments, cwd: request.cwd, timeoutMs: request.timeoutMs });
			const result = queue.shift();
			if (result === undefined) throw new Error("unexpected native invocation");
			return {
				stdout: result.stdout,
				stderr: result.stderr ?? "",
				exitCode: result.exitCode ?? 0,
				signal: result.signal ?? null,
				timedOut: result.timedOut ?? false,
				outputLimitExceeded: result.outputLimitExceeded ?? false,
			};
		},
	};
}

const fixtureExecutable = "/package/.gentle-ai/gentle-ai";

function client(adapter: ExecFileAdapter): NativeReviewCliV216 {
	return new NativeReviewCliV216(adapter, fixtureExecutable, 30_000, 1024 * 1024);
}

const modeClients = [
	["factory", (adapter: ExecFileAdapter, executable: () => string) => createNativeReviewCli(adapter, executable)],
	["constructor", (adapter: ExecFileAdapter, executable: () => string) => new NativeReviewCliV216(adapter, executable)],
] as const;
const modeCwd = "/isolated-review-mode-test";
const modeExecutable = "/package/.gentle-ai/gentle-ai";

function modeOutput(operation: "status" | "enable" | "disable", scope: "clone" | "global" | "both", global: "on" | "off", cloneLocal: "" | "off") {
	const effective = cloneLocal === "off" || global === "off" ? "off" : "on";
	const source = cloneLocal === "off" ? "clone_local" : "global";
	return {
		wire: JSON.stringify({ schema: "gentle-ai.review-mode/v1", operation, scope, status: { schema: "gentle-ai.rdd-mode-status/v1", global, clone_local: cloneLocal, effective, source } }),
		decoded: { operation, scope, status: { global, cloneLocal, effective, source } },
	};
}

test("native mode mutations honor each explicit clone or global scope", async (t) => {
	const cases = [
		{ operation: "enable", scope: "clone", global: "off", cloneLocal: "" },
		{ operation: "disable", scope: "clone", global: "on", cloneLocal: "off" },
		{ operation: "enable", scope: "global", global: "on", cloneLocal: "off" },
		{ operation: "disable", scope: "global", global: "off", cloneLocal: "" },
	] as const;
	for (const [name, makeClient] of modeClients) for (const scenario of cases) {
		await t.test(`${name}: ${scenario.operation} ${scenario.scope}`, async () => {
			const expected = modeOutput(scenario.operation, scenario.scope, scenario.global, scenario.cloneLocal);
			const queue = queuedAdapter([{ stdout: expected.wire, stderr: "", exitCode: 0 }]);
			const review = makeClient(queue.adapter, () => modeExecutable);
			const result = await review.reviewMode!({ cwd: modeCwd, operation: scenario.operation, scope: scenario.scope });
			assert.deepEqual(result, expected.decoded);
			assert.deepEqual(queue.calls, [{ file: modeExecutable, arguments: ["review", "mode", scenario.operation, "--cwd", modeCwd, "--scope", scenario.scope, "--json"], cwd: modeCwd, timeoutMs: undefined }]);
		});
	}
});

test("native mode status and mutations without scope preserve their exact argv and decoded status", async (t) => {
	for (const [name, makeClient] of modeClients) for (const operation of ["status", "enable", "disable"] as const) {
		await t.test(`${name}: ${operation}`, async () => {
			const expected = modeOutput(operation, operation === "status" ? "both" : "clone", "on", operation === "disable" ? "off" : "");
			const queue = queuedAdapter([{ stdout: expected.wire, stderr: "", exitCode: 0 }]);
			const review = makeClient(queue.adapter, () => modeExecutable);
			assert.deepEqual(await review.reviewMode!({ cwd: modeCwd, operation }), expected.decoded);
			assert.deepEqual(queue.calls, [{ file: modeExecutable, arguments: ["review", "mode", operation, "--cwd", modeCwd, ...(operation === "status" ? [] : ["--scope", "clone"]), "--json"], cwd: modeCwd, timeoutMs: operation === "status" ? 30_000 : undefined }]);
		});
	}
});

test("native mode rejects unsupported scopes and status scopes before cwd or native access", async (t) => {
	const cases = [
		...(["enable", "disable"] as const).flatMap(operation => ["both", "", "GLOBAL", " global", null, 17].map(scope => ({ operation, scope, message: "Native review mode scope must be clone or global" }))),
		...(["clone", "global"] as const).map(scope => ({ operation: "status", scope, message: "Native review mode scope is only valid for enable or disable" })),
	];
	for (const [name, makeClient] of modeClients) for (const scenario of cases) {
		await t.test(`${name}: ${scenario.operation} ${String(scenario.scope)}`, async () => {
			let cwdReads = 0, binaryResolutions = 0;
			const expected = modeOutput(scenario.operation as "status" | "enable" | "disable", "clone", "on", "");
			const queue = queuedAdapter([{ stdout: expected.wire }]);
			const review = makeClient(queue.adapter, () => { binaryResolutions++; return modeExecutable; });
			const request = { get cwd() { cwdReads++; return modeCwd; }, operation: scenario.operation, scope: scenario.scope } as unknown as NativeReviewModeRequest;
			await assert.rejects(() => review.reviewMode!(request), { name: "TypeError", message: scenario.message });
			assert.deepEqual({ cwdReads, binaryResolutions, calls: queue.calls.length }, { cwdReads: 0, binaryResolutions: 0, calls: 0 });
		});
	}
});

test("native mode binds operation and scope before asynchronous cwd resolution", async (t) => {
	for (const [name, makeClient] of modeClients) for (const operation of ["status", "enable"] as const) {
		await t.test(`${name}: ${operation}`, async () => {
			const expected = modeOutput(operation, operation === "status" ? "both" : "global", "on", "off");
			const queue = queuedAdapter([{ stdout: expected.wire }]);
			const review = makeClient(queue.adapter, () => modeExecutable);
			const request: NativeReviewModeRequest = { cwd: modeCwd, operation, ...(operation === "enable" ? { scope: "global" } : {}) };
			const pending = review.reviewMode!(request);
			request.operation = "disable";
			request.scope = "clone";
			assert.deepEqual(await pending, expected.decoded);
			assert.deepEqual(queue.calls.map(call => call.arguments), [["review", "mode", operation, "--cwd", modeCwd, ...(operation === "enable" ? ["--scope", "global"] : []), "--json"]]);
		});
	}
});

test("scoped native mode surfaces stderr, exit, and malformed responses without claiming success", async (t) => {
	const expected = modeOutput("enable", "global", "on", "off");
	const cases = [
		{ name: "nonzero", result: { stdout: "{}", stderr: "native refused\n", exitCode: 17 }, code: NATIVE_REVIEW_ERROR_CODE.NON_ZERO, stderr: "native refused", exit: 17 },
		{ name: "stderr", result: { stdout: expected.wire, stderr: "unexpected notice\n", exitCode: 0 }, code: NATIVE_REVIEW_ERROR_CODE.UNEXPECTED_STDERR, stderr: "unexpected notice", exit: 0 },
		{ name: "malformed JSON", result: { stdout: "not-json", stderr: "", exitCode: 0 }, code: NATIVE_REVIEW_ERROR_CODE.MALFORMED_JSON, stderr: undefined, exit: 0 },
		{ name: "foreign operation", result: { stdout: modeOutput("disable", "global", "off", "").wire, stderr: "", exitCode: 0 }, code: NATIVE_REVIEW_ERROR_CODE.SCHEMA_INCOMPATIBLE, stderr: undefined, exit: undefined },
	] as const;
	for (const [name, makeClient] of modeClients) for (const scenario of cases) {
		await t.test(`${name}: ${scenario.name}`, async () => {
			const queue = queuedAdapter([scenario.result]);
			const review = makeClient(queue.adapter, () => modeExecutable);
			const request = { cwd: modeCwd, operation: "enable", scope: "global" } as const;
			await assert.rejects(() => review.reviewMode!(request), (error: unknown) => {
				assert.ok(error instanceof NativeReviewCliError);
				assert.equal(error.code, scenario.code);
				assert.equal(error.operation, NATIVE_REVIEW_OPERATION.MODE);
				assert.equal(error.mutationOutcome, "unknown");
				assert.equal(error.diagnostics.stderr, scenario.stderr);
				assert.equal(error.diagnostics.exit_code, scenario.exit);
				return true;
			});
			assert.deepEqual(queue.calls.map(call => call.arguments), [["review", "mode", "enable", "--cwd", modeCwd, "--scope", "global", "--json"]]);
		});
	}
});

test("negotiated STATUS refuses an older status envelope with the actionable minimum-version error", async () => {
 for (const version of [5, 8]) {
  const older = fixture("status-v5.captured.json");
  older.schema = `gentle-ai.review-integration.status/v${version}`;
  const queue = queuedAdapter([{ stdout: JSON.stringify(older) }]);
  await assert.rejects(client(queue.adapter).targetStatus({ cwd: "/repo", lineageId: "review-status-fixture", agent: "pi" }), (error: any) => {
   assert.equal(error.code, "version-incompatible");
   assert.equal(error.message, `gentle-ai native review status/v${version} is older than the supported v9 (gentle-ai v4.6.0); update gentle-ai or remove the dev-binary override`);
   return true;
  });
 }
});

test("negotiated STATUS accepts the pinned status/v9 receipt before routing its transition", async () => {
	const status = statusV9(fixture("status-v5.captured.json"));
	const queue = queuedAdapter([{ stdout: JSON.stringify(status) }]);
	const result = await createNativeReviewCli(queue.adapter, fixtureExecutable).targetStatus({ cwd: "/repo", lineageId: "review-status-fixture", agent: "pi" });
	assert.deepEqual(result.receipt, { status: "not_applicable" });
	assert.equal(result.nextTransition?.kind, "collect");
	assert.deepEqual(queue.calls[0]?.arguments, [
		"review", "status", "--contract", "gentle-ai.review-integration/v2", "--cwd", "/repo",
		"--projection", "workspace", "--lineage", "review-status-fixture", "--agent", "pi", "--next-transition",
	]);
	assert.equal(queue.calls[0]?.timeoutMs, 125_000);
});

test("negotiated STATUS retains the unbound default and explicit bound timeout overrides", async () => {
	const stdout = JSON.stringify(currentStatusFixture());
	const queue = queuedAdapter([{ stdout }, { stdout }, { stdout }]);
	const bound = { cwd: "/repo", lineageId: "review-current", agent: "pi" } as const;
	await createNativeReviewCli(queue.adapter, fixtureExecutable).targetStatus({ cwd: bound.cwd });
	for (const timeout of [30_000, 0]) {
		await new NativeReviewCliV216(queue.adapter, fixtureExecutable, timeout).targetStatus(bound);
	}
	assert.deepEqual(queue.calls.map(call => call.timeoutMs), [30_000, 30_000, 0]);
});

test("a final reviewer capture returns its native last-event closure without a follow-up command", async () => {
	const closure = fixture("last-event-capture-result-approved.captured.json");
	const queue = queuedAdapter([{ stdout: JSON.stringify(closure) }]);
	const result = await client(queue.adapter).captureResult({
		argumentTokens: ["--repository-context=rctx1_" + "a".repeat(64), "--lineage=review-c7c923a031112dd7"],
		resultDocument: "{\"subject_hash\":\"sha256:captured\"}",
	});

	assert.equal("operation" in result && result.operation, "review/capture-result");
	assert.deepEqual(queue.calls[0]?.arguments.slice(0, 4), ["review", "capture-result", "--repository-context=rctx1_" + "a".repeat(64), "--lineage=review-c7c923a031112dd7"]);
	assert.equal(queue.calls.length, 1);
	assert.equal(queue.calls[0]?.arguments.includes("--contract"), false);
});

test("correction-plan capture substitutes only the provider slot and closes natively", async () => {
	const closure = fixture("last-event-capture-correction-plan.captured.json");
	const queue = queuedAdapter([{ stdout: JSON.stringify(closure) }]);
	const result = await client(queue.adapter).captureCorrectionPlan({
		argumentTokens: ["--lineage=review-c7c923a031112dd7", "--correction-lines={{value}}"],
		correctionLines: 7,
		cwd: "/repo",
	});

	assert.equal(result.operation, "review.capture-correction-plan");
	assert.deepEqual(queue.calls[0]?.arguments, ["review", "capture-correction-plan", "--lineage=review-c7c923a031112dd7", "--correction-lines=7"]);
	await assert.rejects(
		() => client(queuedAdapter([]).adapter).captureCorrectionPlan({ argumentTokens: ["--a={{value}}", "--b={{value}}"], correctionLines: 1, cwd: "/repo" }),
		/CAPTURE_CORRECTION_PLAN requires exactly one/,
	);
});

test("provider-owned refuter and targeted-validator vectors accept only their mapped terminal closures", async () => {
	const captures = [
		{
			captureOperation: "review.capture-refuter",
			closure: fixture("last-event-capture-refuter-approved.captured.json"),
			closureOperation: "review.capture-refuter",
			commandOperation: "capture-refuter",
		},
		{
			captureOperation: "review.capture-validation",
			closure: fixture("last-event-capture-validation-approved.captured.json"),
			closureOperation: "review/capture-validation",
			commandOperation: "capture-validation",
		},
	] as const;

	for (const capture of captures) {
		const queue = queuedAdapter([{ stdout: JSON.stringify(capture.closure) }]);
		const result = await client(queue.adapter).captureProviderRole({
			captureOperation: capture.captureOperation,
			argumentTokens: ["--repository-context=rctx1_" + "a".repeat(64), "--agent=pi", "--execute=true"],
			cwd: "/repo",
		});
		assert.equal("operation" in result && result.operation, capture.closureOperation);
		assert.deepEqual(queue.calls[0]?.arguments, ["review", capture.commandOperation, "--repository-context=rctx1_" + "a".repeat(64), "--agent=pi", "--execute=true"]);
	}

	await assert.rejects(
		() => client(queuedAdapter([]).adapter).captureProviderRole({ captureOperation: "review.capture-result", argumentTokens: ["--agent=pi"], cwd: "/repo" }),
		/CAPTURE_PROVIDER_ROLE supports only/,
	);
});

// gentle-pi#638: the host relay's deterministic-failure exit declares the
// bound slot unachievable through the native verb instead of leaving the
// operator to re-spend an identical reviewer run. The invocation names the
// slot's frozen binding fields (--lineage/--target/--expected-revision/
// --request-hash), the machine-readable --reason, an optional bounded
// --detail, and the opaque --repository-context the slot carried; Go
// verifies all of them against the frozen authority before recording
// anything (internal/cli/review_capture_unachievable.go).
const UNACHIEVABLE_TARGET = `sha256:${"1".repeat(64)}`;
const UNACHIEVABLE_REVISION = `sha256:${"3".repeat(64)}`;
const UNACHIEVABLE_REQUEST_HASH = `sha256:${"0".repeat(64)}`;
const UNACHIEVABLE_ARTIFACT = { schema: "gentle-ai.review-capture-unachievable/v1", lineage_id: "relay-lineage", target_identity: UNACHIEVABLE_TARGET, lens: "review-reliability", selected_order: 0, reason: "relay_transport_bound_exceeded", recorded: true };
function unachievableRequest(cwd = "/repo") {
	return { cwd, lineageId: "relay-lineage", targetIdentity: UNACHIEVABLE_TARGET, expectedRevision: UNACHIEVABLE_REVISION, requestHash: UNACHIEVABLE_REQUEST_HASH, reason: "relay_transport_bound_exceeded" };
}

test("capture-unachievable declares the exact slot binding and decodes its recorded artifact", async () => {
	const queue = queuedAdapter([{ stdout: JSON.stringify(UNACHIEVABLE_ARTIFACT) }]);
	const result = await client(queue.adapter).captureUnachievableLens({ ...unachievableRequest(), detail: "killed after 2256004ms against a 2256000ms relay bound", repositoryContext: "rctx1_" + "e".repeat(64) });
	assert.deepEqual(result, { schema: "gentle-ai.review-capture-unachievable/v1", lineageId: "relay-lineage", targetIdentity: UNACHIEVABLE_TARGET, lens: "review-reliability", selectedOrder: 0, reason: "relay_transport_bound_exceeded", recorded: true });
	// gentle-pi#822: --repository-context is authoritative and mutually exclusive with a path, so a declaration carrying one names no --cwd; the process still runs from request.cwd.
	assert.deepEqual(queue.calls[0]?.arguments, ["review", "capture-unachievable", "--lineage", "relay-lineage", "--target", UNACHIEVABLE_TARGET, "--expected-revision", UNACHIEVABLE_REVISION, "--request-hash", UNACHIEVABLE_REQUEST_HASH, "--reason", "relay_transport_bound_exceeded", "--detail", "killed after 2256004ms against a 2256000ms relay bound", "--repository-context", "rctx1_" + "e".repeat(64)]);
	assert.equal(queue.calls[0]?.cwd, "/repo", "the process working directory stays request.cwd even when --cwd is not passed as an argument");
	assert.equal(queue.calls[0]?.timeoutMs, undefined, "the mutating declaration runs without the read-only negotiation timeout");

	// the optional detail and repository context are genuinely optional
	const bare = queuedAdapter([{ stdout: JSON.stringify(UNACHIEVABLE_ARTIFACT) }]);
	await client(bare.adapter).captureUnachievableLens(unachievableRequest());
	assert.deepEqual(bare.calls[0]?.arguments, ["review", "capture-unachievable", "--lineage", "relay-lineage", "--target", UNACHIEVABLE_TARGET, "--expected-revision", UNACHIEVABLE_REVISION, "--request-hash", UNACHIEVABLE_REQUEST_HASH, "--reason", "relay_transport_bound_exceeded", "--cwd", "/repo"]);
	assert.equal(bare.calls[0]?.cwd, "/repo");
});

test("capture-unachievable measures detail in UTF-8 bytes, not UTF-16 code units", async () => {
	const atLimit = queuedAdapter([{ stdout: JSON.stringify(UNACHIEVABLE_ARTIFACT) }]);
	await client(atLimit.adapter).captureUnachievableLens({ ...unachievableRequest(), detail: "é".repeat(256) });
	assert.equal(atLimit.calls.length, 1, "256 two-byte characters are exactly the 512-byte limit and must pass");

	const oneCharBeyond = queuedAdapter([]);
	await assert.rejects(() => client(oneCharBeyond.adapter).captureUnachievableLens({ ...unachievableRequest(), detail: "é".repeat(257) }), TypeError);
	assert.equal(oneCharBeyond.calls.length, 0, "257 two-byte characters are 514 bytes and are refused before any process launches");

	const shortButHeavy = queuedAdapter([]);
	await assert.rejects(() => client(shortButHeavy.adapter).captureUnachievableLens({ ...unachievableRequest(), detail: "é".repeat(300) }), TypeError);
	assert.equal(shortButHeavy.calls.length, 0, "300 code units pass a .length check but encode to 600 bytes and must throw");
});

test("capture-unachievable validates its request and artifact shape before and after the invocation", async () => {
	for (const request of [
		{ ...unachievableRequest(), lineageId: "" },
		{ ...unachievableRequest(), targetIdentity: "not-a-sha" },
		{ ...unachievableRequest(), expectedRevision: " " },
		{ ...unachievableRequest(), requestHash: "sha256:short" },
		{ ...unachievableRequest(), reason: "" },
		{ ...unachievableRequest(), detail: "x".repeat(513) },
		{ ...unachievableRequest(), repositoryContext: "no\u0000context" },
	]) {
		const queue = queuedAdapter([]);
		await assert.rejects(() => client(queue.adapter).captureUnachievableLens(request), TypeError);
		assert.equal(queue.calls.length, 0, "a malformed declaration is refused before any process launches");
	}

	for (const artifact of [
		{ ...UNACHIEVABLE_ARTIFACT, schema: "gentle-ai.review-capture-unachievable/v2" },
		{ ...UNACHIEVABLE_ARTIFACT, recorded: false },
		{ ...UNACHIEVABLE_ARTIFACT, selected_order: -1 },
	]) {
		const queue = queuedAdapter([{ stdout: JSON.stringify(artifact) }]);
		await assert.rejects(() => client(queue.adapter).captureUnachievableLens(unachievableRequest()));
		assert.equal(queue.calls.length, 1);
	}
});

test("an older binary's unknown-verb refusal classifies as a capability signal, not a capture failure", async () => {
	const queue = queuedAdapter([{ stdout: "", stderr: 'Error: unknown review command "capture-unachievable"\n', exitCode: 1 }]);
	const error = await client(queue.adapter).captureUnachievableLens(unachievableRequest()).then(() => undefined, (caught: unknown) => caught);
	assert.ok(error instanceof NativeReviewCliError, "an empty-stdout refusal rejects with the typed CLI error carrying stderr diagnostics");
	assert.equal(isNativeReviewUnachievableVerbRefused(error), true);

	// Every other stderr — a typed binding-mismatch refusal, a timeout, or a
	// clean run — is a real outcome, never a capability signal.
	assert.equal(isNativeReviewUnachievableVerbRefused(new Error('unknown review command "capture-unachievable"')), false, "only the captured native stderr classifies");
	const typedRefusal = new NativeReviewCliError(NATIVE_REVIEW_ERROR_CODE.NON_ZERO, "review/capture-unachievable", true, true, "native capture-unachievable refused", { operation: "review/capture-unachievable", error_code: NATIVE_REVIEW_ERROR_CODE.NON_ZERO, exit_code: 1, timed_out: false, output_limit_exceeded: false, stderr: "Error: review capture-unachievable binding does not match the current reviewing authority [invalid_request]" });
	assert.equal(isNativeReviewUnachievableVerbRefused(typedRefusal), false);
});

test("nonzero targeted-validator capture preserves its dot-form typed failure", async () => {
	const failure = {
		schema: "gentle-ai.review-integration.failure/v2",
		contract: "gentle-ai.review-integration/v2",
		operation: "review.capture-validation",
		phase: "native_running",
		code: "targeted_validation_failed",
		message: "the targeted validator rejected the candidate",
		mutation_outcome: "unknown",
		authority_applicability: "current_target",
		retry_safe: false,
		replayability: "status_required",
		required_inputs: [],
		next_action: "review.status",
	};
	const queue = queuedAdapter([{ stdout: JSON.stringify(failure), exitCode: 1 }]);
	await assert.rejects(
		() => client(queue.adapter).captureProviderRole({
			captureOperation: "review.capture-validation",
			argumentTokens: ["--repository-context=rctx1_" + "a".repeat(64), "--agent=pi", "--execute=true"],
			cwd: "/repo",
		}),
		(error: unknown) => {
			if (!(error instanceof NativeReviewIntegrationError)) return false;
			assert.equal(error.failureEnvelope.operation, "review.capture-validation");
			assert.equal(error.mutationOutcome, "unknown");
			assert.equal(error.nextAction, "review.status");
			assert.deepEqual(error.failureEnvelope.raw, failure);
			return true;
		},
	);
	assert.deepEqual(queue.calls[0]?.arguments, ["review", "capture-validation", "--repository-context=rctx1_" + "a".repeat(64), "--agent=pi", "--execute=true"]);
});

test("malformed closure output remains a typed schema failure and never authorizes a retry", async () => {
	const queue = queuedAdapter([{ stdout: JSON.stringify({ schema: "gentle-ai.review-last-event-closure/v1", operation: "review/capture-result" }) }]);
	await assert.rejects(
		() => client(queue.adapter).captureResult({ argumentTokens: ["--repository-context=rctx1_" + "a".repeat(64)], resultDocument: "{}" }),
		(error: unknown) => error instanceof NativeReviewCliError
			&& error.code === NATIVE_REVIEW_ERROR_CODE.SCHEMA_INCOMPATIBLE
			&& error.mutationOutcome === "unknown",
	);
	assert.equal(queue.calls.length, 1);
});

function currentStatusFixture(): Record<string, unknown> {
	return statusV9(fixture("status-v5.captured.json"));
}

function negotiatedStartStatus(targetIdentity: string, tokens: readonly string[]): Record<string, unknown> {
	const status = currentStatusFixture();
	status.target_identity = targetIdentity;
	const projection = status.projection as Record<string, unknown>;
	projection.initial_snapshot_identity = targetIdentity;
	projection.current_snapshot_identity = targetIdentity;
	status.next_transition = {
		kind: "execute",
		reason_code: "review_start_required",
		execute: {
			operation: "review.start",
			arguments: tokens.map((token) => {
				const separator = token.indexOf("=");
				return { name: token.slice(2, separator), value: token.slice(separator + 1), token };
			}),
			preconditions: [],
			binding: { target_identity: targetIdentity },
		},
	};
	return status;
}

const TARGET = `sha256:${"b".repeat(64)}`;
const REPOSITORY_CONTEXT = `rctx1_${"c".repeat(64)}`;

function reviewingStartV4(targetIdentity: string): Record<string, unknown> {
	const start = fixture("start-v3-consent-granted.captured.json");
	start.schema = "gentle-ai.review-integration.start/v4";
	(start.repository_context as Record<string, unknown>).target_identity = targetIdentity;
	for (const subject of start.artifact_subjects as Record<string, unknown>[]) subject.target_identity = targetIdentity;
	const baseTree = start.base_tree as string;
	start.next_transition = {
		kind: "execute",
		reason_code: "review_status_required",
		execute: {
			operation: "review.status",
			arguments: [
				{ name: "contract", value: "gentle-ai.review-integration/v2", token: "--contract=gentle-ai.review-integration/v2" },
				{ name: "next-transition", value: "true", token: "--next-transition=true" },
				{ name: "lineage", value: start.lineage_id, token: `--lineage=${start.lineage_id}` },
				{ name: "agent", value: "pi", token: "--agent=pi" },
				{ name: "base-ref", value: baseTree, token: `--base-ref=${baseTree}` },
				{ name: "committed-only", value: "true", token: "--committed-only=true" },
			],
			preconditions: [],
			binding: { target_identity: targetIdentity },
		},
	};
	const execute = (start.next_transition as Record<string, unknown>).execute as Record<string, unknown>;
	execute.selector_arguments = (execute.arguments as Record<string, unknown>[]).slice(-2).map((argument) => ({ ...argument }));
	return start;
}

test("negotiated STATUS forwards its exact ordered workspace, base, lineage, and untracked selection argv", async () => {
	const queue = queuedAdapter([{ stdout: JSON.stringify(currentStatusFixture()) }]);
	const result = await createNativeReviewCli(queue.adapter, fixtureExecutable).targetStatus({
		cwd: "/repo with spaces",
		projection: "staged",
		baseRef: "origin/main",
		committedOnly: true,
		lineageId: "review-current",
		agent: "pi",
		untrackedScope: "select",
		expectedUntrackedInventory: "inventory-sha256",
		intendedUntracked: ["new.txt", "nested/other.txt"],
	});
	assert.equal(result.action, "start");
	assert.deepEqual(queue.calls[0]?.arguments, [
		"review", "status", "--contract", "gentle-ai.review-integration/v2", "--cwd", "/repo with spaces",
		"--projection", "staged", "--untracked-scope=select", "--expected-untracked-inventory=inventory-sha256",
		"--intended-untracked=new.txt", "--intended-untracked=nested/other.txt", "--base-ref", "origin/main", "--committed-only",
		"--lineage", "review-current", "--agent", "pi", "--next-transition",
	]);
	assert.equal(queue.calls[0]?.timeoutMs, 125_000);
});

test("negotiated STATUS emits the explicit committed selector argv", async () => {
	const queue = queuedAdapter([{ stdout: JSON.stringify(currentStatusFixture()) }]);
	await client(queue.adapter).targetStatus({
		cwd: "/repo",
		baseRef: "refs/heads/main",
		committedOnly: true,
	});
	assert.deepEqual(queue.calls[0]?.arguments, [
		"review", "status", "--contract", "gentle-ai.review-integration/v2", "--cwd", "/repo",
		"--projection", "workspace", "--base-ref", "refs/heads/main", "--committed-only", "--next-transition",
	]);
});

test("negotiated STATUS rejects malformed committed selectors before launching a process", async () => {
	for (const request of [
		{ cwd: "/repo", baseRef: "", committedOnly: true },
		{ cwd: "/repo", baseRef: 42, committedOnly: true },
		{ cwd: "/repo", committedOnly: true },
		{ cwd: "/repo", baseRef: "refs/heads/main" },
		{ cwd: "/repo", baseRef: "refs/heads/main", committedOnly: false },
		{ cwd: "/repo", baseRef: "refs/heads/main", committedOnly: "true" },
	]) {
		const queue = queuedAdapter([]);
		// gentle-pi#822: these fixtures are intentionally mistyped (a numeric baseRef, a string committedOnly) — the repo's `as unknown as` idiom keeps the invalid shapes reaching the validator instead of widening the request type.
		await assert.rejects(() => client(queue.adapter).targetStatus(request as unknown as NativeTargetStatusRequest), TypeError);
		assert.equal(queue.calls.length, 0);
	}
});

test("negotiated STATUS rejects malformed untracked selection before launching a process", async () => {
	const queue = queuedAdapter([]);
	await assert.rejects(
		() => client(queue.adapter).targetStatus({ cwd: "/repo", untrackedScope: "select", expectedUntrackedInventory: "inventory", intendedUntracked: ["../escape"] }),
		/unique repository-relative paths/,
	);
	assert.equal(queue.calls.length, 0);
});

test("negotiated STATUS rejects an unsupported provider execute operation before argv synthesis", async () => {
	const status = currentStatusFixture();
	status.next_transition = {
		kind: "execute",
		reason_code: "future_operation",
		execute: { operation: "review.dispose-result", arguments: [], preconditions: [], binding: { target_identity: TARGET } },
	};
	const queue = queuedAdapter([{ stdout: JSON.stringify(status) }]);
	await assert.rejects(
		() => client(queue.adapter).targetStatus({ cwd: "/repo" }),
		(error: unknown) => error instanceof NativeReviewCliError && error.code === NATIVE_REVIEW_ERROR_CODE.UNSUPPORTED_TRANSITION_OPERATION,
	);
	assert.equal(queue.calls.length, 1);
});

test("native START queries STATUS then executes only the provider-rendered ordered transition", async () => {
	const tokens = [
		"--contract=gentle-ai.review-integration/v2", "--cwd=/repo", `--target=${TARGET}`,
		"--projection=workspace", "--agent=pi", "--consent=relay",
	];
	const queue = queuedAdapter([
		{ stdout: JSON.stringify(negotiatedStartStatus(TARGET, tokens)) },
		{ stdout: JSON.stringify(fixture("start-v3-zero-lens-closed.captured.json")) },
	]);
	const result = await client(queue.adapter).start({ cwd: "/repo", targetIdentity: TARGET });
	assert.equal(result.action, "closed");
	assert.equal(result.hint, undefined);
	assert.deepEqual(queue.calls.map((call) => call.arguments), [
		["review", "status", "--contract", "gentle-ai.review-integration/v2", "--cwd", "/repo", "--projection", "workspace", "--agent", "pi", "--next-transition"],
		["review", "start", ...tokens],
	]);
});

// Captured from the released gentle-ai 4.0.0 binary, which predates START
// lens selection (verify-always-rdd-high S8).
const LENS_SELECTION_UNSUPPORTED_FAILURE = {
	schema: "gentle-ai.review-integration.failure/v2", contract: "gentle-ai.review-integration/v2", operation: "review.status",
	phase: "preflight", code: "invalid_request", message: "The negotiated review request is invalid.", mutation_outcome: "not_started",
	authority_applicability: "not_evaluated", retry_safe: true, replayability: "not_replayable", required_inputs: [],
	next_action: "correct_request", cause: "flag provided but not defined: -lenses",
};

function contextClient(responses: QueuedResult[], features = ["start_request_context", "start_options_preflight"], executable = join(process.cwd(), "package.json")) {
 const capabilities = capabilitiesV26(JSON.parse(readFileSync(join(process.cwd(), "contracts/review-integration/v2/fixtures/capabilities.fixture.json"), "utf8")));
 capabilities.executable.sha256 = "sha256:" + createHash("sha256").update(readFileSync(executable)).digest("hex");
 capabilities.features.optional.push(...features.map(name => ({ name, supported: true, requires: [] })));
 const queue = queuedAdapter([{ stdout: JSON.stringify(capabilities) }, ...responses]);
 return { ...queue, client: new NativeReviewCliV216(queue.adapter, executable) };
}

test("START discovers capabilities before forwarding the explicit request file unchanged", async () => {
 const path = "/repo/spec with spaces.md";
 const tokens = ["--contract=gentle-ai.review-integration/v2", "--cwd=/repo", "--target=" + TARGET, "--projection=workspace", "--agent=pi", "--consent=relay", "--request-context=" + path];
 const host = contextClient([
  { stdout: JSON.stringify(negotiatedStartStatus(TARGET, tokens)) },
  { stdout: JSON.stringify(fixture("start-v3-zero-lens-closed.captured.json")) },
 ]);
 await host.client.start({ cwd: "/repo", requestContextPath: path });
 assert.deepEqual(host.calls[0].arguments, ["review", "capabilities", "--contract", "gentle-ai.review-integration/v2"]);
 assert.deepEqual(host.calls[1].arguments.slice(-3), ["--request-context", path, "--next-transition"]);
 assert.deepEqual(host.calls[2].arguments, ["review", "start", ...tokens]);
});

const ESCALATE_BASE = ["--contract=gentle-ai.review-integration/v2", "--cwd=/repo", "--target=" + TARGET, "--projection=workspace", "--agent=pi", "--consent=relay"];
const ESCALATE_TOKENS = [...ESCALATE_BASE, "--escalate-item=3", "--escalate-reason=touches the auth boundary"];
const escalateFlags = (arguments_: readonly string[]) => arguments_.filter((token) => token.startsWith("--escalate"));

test("START sends the escalation only to a second STATUS after a fresh START is offered and runs the provider START unchanged", async () => {
 const escalate = { item: 3 as const, reason: "touches the auth boundary" };
 const queue = queuedAdapter([
  { stdout: JSON.stringify(negotiatedStartStatus(TARGET, ESCALATE_BASE)) },
  { stdout: JSON.stringify(negotiatedStartStatus(TARGET, ESCALATE_TOKENS)) },
  { stdout: JSON.stringify(fixture("start-v3-zero-lens-closed.captured.json")) },
 ]);
 await client(queue.adapter).start({ cwd: "/repo", escalate });
 assert.equal(queue.calls.length, 3);
 assert.deepEqual(escalateFlags(queue.calls[0].arguments), [], "the first STATUS never carries the escalation");
 assert.deepEqual(queue.calls[1].arguments.slice(-5), ["--escalate-item", "3", "--escalate-reason", "touches the auth boundary", "--next-transition"]);
 assert.deepEqual(queue.calls[1].arguments.filter((token) => token !== "--escalate-item" && token !== "3" && token !== "--escalate-reason" && token !== "touches the auth boundary"), queue.calls[0].arguments);
 assert.deepEqual(queue.calls[2].arguments, ["review", "start", ...ESCALATE_TOKENS]);
});

test("a STATUS whose next transition is not a fresh START never receives the escalation", async () => {
 const queue = queuedAdapter([{ stdout: JSON.stringify(currentStatusFixture()) }]);
 const status = await client(queue.adapter).targetStatus({ cwd: "/repo", escalate: { item: 3, reason: "r" } });
 assert.ok(status.targetIdentity !== undefined);
 assert.equal(queue.calls.length, 1);
 assert.deepEqual(escalateFlags(queue.calls[0].arguments), []);
});

test("START without escalate issues one STATUS free of escalation flags; a START that drops the escalation is rejected", async () => {
 const plain = queuedAdapter([{ stdout: JSON.stringify(negotiatedStartStatus(TARGET, ESCALATE_BASE)) }, { stdout: JSON.stringify(fixture("start-v3-zero-lens-closed.captured.json")) }]);
 await client(plain.adapter).start({ cwd: "/repo" });
 assert.equal(plain.calls.length, 2);
 assert.deepEqual(escalateFlags(plain.calls[0].arguments), []);
 const dropped = queuedAdapter([{ stdout: JSON.stringify(negotiatedStartStatus(TARGET, ESCALATE_BASE)) }, { stdout: JSON.stringify(negotiatedStartStatus(TARGET, ESCALATE_BASE)) }]);
 await assert.rejects(client(dropped.adapter).start({ cwd: "/repo", escalate: { item: 3, reason: "r" } }), /did not retain the agent escalation/);
 assert.equal(dropped.calls.length, 2);
});

test("an invalid escalate is rejected before any native call", async () => {
 for (const escalate of [{ item: 9, reason: "x" }, { item: 2, reason: "" }, { item: 2, reason: "é".repeat(251) }, { item: 2, reason: "a\nb" }]) {
  const queue = queuedAdapter([]);
  await assert.rejects(client(queue.adapter).targetStatus({ cwd: "/repo", escalate: escalate as never }), /escalate/);
  await assert.rejects(client(queue.adapter).start({ cwd: "/repo", escalate: escalate as never }), /escalate/);
  assert.equal(queue.calls.length, 0);
 }
});

test("request context reuses capabilities while every STATUS remains fresh", async () => {
 const host = contextClient([1, 2].map(() => ({ stdout: JSON.stringify(negotiatedStartStatus(TARGET, [])) })));
 for (let i = 0; i < 2; i++) await host.client.targetStatus({ cwd: "/repo", requestContextPath: "/spec.md" });
 assert.deepEqual(host.calls.map(call => call.arguments[1]), ["capabilities", "status", "status"]);
});

test("request context invalidates capabilities when executable bytes change", async t => {
 const directory = mkdtempSync(join(tmpdir(), "context-capabilities-"));
 t.after(() => rmSync(directory, { recursive: true, force: true }));
 const executable = join(directory, "native");
 writeFileSync(executable, "first executable");
 const replacementCapabilities = capabilitiesV26(JSON.parse(readFileSync(join(process.cwd(), "contracts/review-integration/v2/fixtures/capabilities.fixture.json"), "utf8")));
 replacementCapabilities.executable.sha256 = "sha256:" + createHash("sha256").update("replacement executable").digest("hex");
 const host = contextClient([{ stdout: JSON.stringify(negotiatedStartStatus(TARGET, [])) }, { stdout: JSON.stringify(replacementCapabilities) }], undefined, executable);
 await host.client.targetStatus({ cwd: "/repo", requestContextPath: "/spec.md" });
 writeFileSync(executable, "replacement executable");
 // The old capability result cannot authorize a STATUS with the replacement.
 await assert.rejects(host.client.targetStatus({ cwd: "/repo", requestContextPath: "/spec.md" }), /provider does not support request context/);
 assert.deepEqual(host.calls.map(call => call.arguments[1]), ["capabilities", "status", "capabilities"]);
});

test("request context refuses an older capabilities advertisement with the actionable minimum-version error", async () => {
 const older = JSON.parse(readFileSync(join(process.cwd(), "contracts/review-integration/v2/fixtures/capabilities.fixture.json"), "utf8"));
 const executable = join(process.cwd(), "package.json");
 older.schema = "gentle-ai.review-integration.capabilities/v2.5";
 older.executable.sha256 = "sha256:" + createHash("sha256").update(readFileSync(executable)).digest("hex");
 const queue = queuedAdapter([{ stdout: JSON.stringify(older) }]);
 await assert.rejects(new NativeReviewCliV216(queue.adapter, executable).targetStatus({ cwd: "/repo", requestContextPath: "/spec.md" }), (error: any) => {
  assert.equal(error.code, "version-incompatible");
  assert.equal(error.message, "gentle-ai native review capabilities/v2.5 is older than the supported v2.6 (gentle-ai v4.6.0); update gentle-ai or remove the dev-binary override");
  return true;
 });
});

test("request context never caches malformed capability discovery", async () => {
 const host = contextClient([]);
 let discoveries = 0;
 const adapter: ExecFileAdapter = async request => {
  if (++discoveries === 1) return { stdout: "{}", stderr: "", exitCode: 0, signal: null, timedOut: false, outputLimitExceeded: false };
  return host.adapter(request);
 };
 const subject = new NativeReviewCliV216(adapter, join(process.cwd(), "package.json"));
 await assert.rejects(subject.targetStatus({ cwd: "/repo", requestContextPath: "/spec.md" }));
 // The second discovery succeeds; only the subsequent unqueued STATUS fails.
 await assert.rejects(subject.targetStatus({ cwd: "/repo", requestContextPath: "/spec.md" }));
 assert.deepEqual(host.calls.map(call => call.arguments[1]), ["capabilities", "status"]);
});

test("Windows request paths preserve exact START and consent spelling and reject normalization drift", async () => {
 for (const path of ["C:\\work\\spec with spaces.md", "C:\\work\\spec.md.", "C:\\work\\spec.md ", "\\\\?\\C:\\work\\spec.md"]) {
  // A trailing space is an invalid process string even before negotiation.
  if (path.endsWith(" ")) {
   const queue = queuedAdapter([]);
   await assert.rejects(client(queue.adapter).start({ cwd: "/repo", requestContextPath: path }));
   assert.equal(queue.calls.length, 0);
   continue;
  }
  const tokens = ["--contract=gentle-ai.review-integration/v2", "--cwd=/repo", "--target=" + TARGET, "--projection=workspace", "--agent=pi", "--consent=relay", "--request-context=" + path];
  const host = contextClient([{ stdout: JSON.stringify(negotiatedStartStatus(TARGET, tokens)) }, { stdout: JSON.stringify(fixture("start-v3-zero-lens-closed.captured.json")) }]);
  await host.client.start({ cwd: "/repo", requestContextPath: path });
  assert.ok(host.calls[2].arguments.includes("--request-context=" + path));
  const changed = path.startsWith("\\\\?\\") ? path.slice(4) : path.endsWith(".") ? path.slice(0, -1) : path.replaceAll("\\", "/");
  const drift = contextClient([{ stdout: JSON.stringify(negotiatedStartStatus(TARGET, tokens.slice(0, -1).concat("--request-context=" + changed))) }]);
  await assert.rejects(drift.client.start({ cwd: "/repo", requestContextPath: path }), /context/);
  assert.equal(drift.calls.length, 2);
  const raw = requestContextConsent(path);
  const queue = queuedAdapter([{ stdout: JSON.stringify(reviewingStartV4(raw.target_identity)) }]);
  await client(queue.adapter).answerConsent({ cwd: "/repo", consent: decodeReviewConsentV3(raw, "pi"), answer: "granted", requestContextPath: path });
  assert.ok(queue.calls[0].arguments.includes(path));
  const refused = queuedAdapter([]);
  await assert.rejects(client(refused.adapter).answerConsent({ cwd: "/repo", consent: decodeReviewConsentV3(raw, "pi"), answer: "granted", requestContextPath: changed }), /context/);
  assert.equal(refused.calls.length, 0);
 }
});

test("request context refuses absent or unsupported advertised capabilities before STATUS or START", async () => {
 for (const features of [[], ["start_request_context"], ["start_options_preflight"]]) {
  const host = contextClient([], features);
  await assert.rejects(host.client.start({ cwd: "/repo", requestContextPath: "/spec.md" }), /provider does not support request context/);
  assert.equal(host.calls.length, 1);
 }
 const host = contextClient([]);
 const adapter: ExecFileAdapter = async request => {
  const response = await host.adapter(request);
  const body = JSON.parse(response.stdout);
  body.features.optional.find((f: { name: string }) => f.name === "start_request_context").supported = false;
  return { ...response, stdout: JSON.stringify(body) };
 };
 await assert.rejects(new NativeReviewCliV216(adapter, join(process.cwd(), "package.json")).targetStatus({ cwd: "/repo", requestContextPath: "/spec.md" }), /provider does not support request context/);
 assert.equal(host.calls.length, 1);
});

test("START never drops requested context from a malformed provider transition", async () => {
 const host = contextClient([{ stdout: JSON.stringify(negotiatedStartStatus(TARGET, [])) }]);
 await assert.rejects(host.client.start({ cwd: "/repo", requestContextPath: "/spec.md" }), /did not retain the requested context/);
 assert.equal(host.calls.length, 2);
});

test("invalid request context paths are refused before any native invocation", async () => {
	for (const path of ["", " spaced ", "bad\0path"]) {
		const queue = queuedAdapter([]);
		await assert.rejects(client(queue.adapter).start({ cwd: "/repo", requestContextPath: path }), /requestContextPath/);
		assert.equal(queue.calls.length, 0);
	}
});

test("native START preflights the agent lens selection through STATUS", async () => {
	const tokens = [
		"--contract=gentle-ai.review-integration/v2", "--cwd=/repo", `--target=${TARGET}`,
		"--projection=workspace", "--agent=pi", "--consent=relay",
		"--lenses=review-risk,review-reliability", "--lenses-reason=changes token parsing",
	];
	const queue = queuedAdapter([
		{ stdout: JSON.stringify(negotiatedStartStatus(TARGET, tokens)) },
		{ stdout: JSON.stringify(fixture("start-v3-zero-lens-closed.captured.json")) },
	]);
	await client(queue.adapter).start({ cwd: "/repo", targetIdentity: TARGET, lenses: ["review-risk", "review-reliability"], lensesReason: "changes token parsing" });
	assert.deepEqual(queue.calls.map((call) => call.arguments), [
		["review", "status", "--contract", "gentle-ai.review-integration/v2", "--cwd", "/repo", "--projection", "workspace", "--agent", "pi",
			"--lenses", "review-risk,review-reliability", "--lenses-reason", "changes token parsing", "--next-transition"],
		["review", "start", ...tokens],
	]);
});

test("native START no longer falls back when the provider refuses lens selection: the refusal surfaces and STATUS is not retried", async () => {
	const queue = queuedAdapter([{ stdout: JSON.stringify(LENS_SELECTION_UNSUPPORTED_FAILURE), exitCode: 1 }]);
	await assert.rejects(
		() => client(queue.adapter).start({ cwd: "/repo", targetIdentity: TARGET, lenses: ["review-risk"], lensesReason: "changes token parsing" }),
		(error: unknown) => error instanceof NativeReviewIntegrationError && error.failureEnvelope.cause === LENS_SELECTION_UNSUPPORTED_FAILURE.cause,
	);
	assert.deepEqual(queue.calls.map((call) => call.arguments), [
		["review", "status", "--contract", "gentle-ai.review-integration/v2", "--cwd", "/repo", "--projection", "workspace", "--agent", "pi",
			"--lenses", "review-risk", "--lenses-reason", "changes token parsing", "--next-transition"],
	]);
});

test("native START never retries a selection refusal that is not an unknown lens flag", async () => {
	const refusal = { ...LENS_SELECTION_UNSUPPORTED_FAILURE, cause: 'review status --lenses names unknown lens "security"' };
	const queue = queuedAdapter([{ stdout: JSON.stringify(refusal), exitCode: 1 }]);
	await assert.rejects(
		() => client(queue.adapter).start({ cwd: "/repo", targetIdentity: TARGET, lenses: ["security"], lensesReason: "why" }),
		(error: unknown) => error instanceof NativeReviewIntegrationError && error.failureEnvelope.cause === refusal.cause,
	);
	assert.equal(queue.calls.length, 1);
});

test("native START relays provider-owned intended-untracked selection and transition argv verbatim", async () => {
	const selectionValue = JSON.stringify(["new.ts", "nested/other.ts"]);
	const selectionTokens = ["--selection-kind=untracked", "--selection-json={{value}}", "--selection-proof=provider-issued"];
	const startTokens = [
		"--contract=gentle-ai.review-integration/v2", "--cwd=/repo", `--target=${TARGET}`,
		"--projection=workspace", "--agent=pi", "--consent=relay",
	];
	const queue = queuedAdapter([
		{ stdout: JSON.stringify(negotiatedStartStatus(TARGET, startTokens)) },
		{ stdout: JSON.stringify(fixture("start-v3-zero-lens-closed.captured.json")) },
	]);
	await client(queue.adapter).start({
		cwd: "/repo",
		targetIdentity: TARGET,
		intendedUntrackedSelection: { argumentTokens: selectionTokens, value: selectionValue },
	});
	assert.deepEqual(queue.calls.map((call) => call.arguments), [
		["review", "status", "--cwd", "/repo", "--selection-kind=untracked", `--selection-json=${selectionValue}`, "--selection-proof=provider-issued"],
		["review", "start", ...startTokens],
	]);
	for (const flag of ["--untracked-scope", "--expected-untracked-inventory", "--intended-untracked", "--contract", "--agent", "--projection"]) {
		assert.equal(queue.calls[0]?.arguments.includes(flag), false, flag);
	}

	for (const argumentTokens of [["--selection-json=value"], ["--selection-json={{value}}", "--duplicate={{value}}"], ["--selection-json={{value}}{{value}}"]]) {
		const rejected = queuedAdapter([]);
		await assert.rejects(
			() => client(rejected.adapter).start({ cwd: "/repo", targetIdentity: TARGET, intendedUntrackedSelection: { argumentTokens, value: selectionValue } }),
			/exactly one provider-issued \{\{value\}\} token/,
		);
		assert.equal(rejected.calls.length, 0);
	}
});

test("native START retains the provider-owned START/v4 status transition in exact argument order", async () => {
	const tokens = [
		"--contract=gentle-ai.review-integration/v2", "--cwd=/repo", `--target=${TARGET}`,
		"--projection=workspace", "--agent=pi", "--consent=relay",
	];
	const start = reviewingStartV4(TARGET);
	const queue = queuedAdapter([
		{ stdout: JSON.stringify(negotiatedStartStatus(TARGET, tokens)) },
		{ stdout: JSON.stringify(start) },
	]);
	const result = await client(queue.adapter).start({ cwd: "/repo", targetIdentity: TARGET });
	assert.deepEqual(result.nextTransition?.execute?.arguments.map((argument) => argument.token), [
		"--contract=gentle-ai.review-integration/v2",
		"--next-transition=true",
		`--lineage=${result.lineageId}`,
		"--agent=pi",
		`--base-ref=${start.base_tree}`,
		"--committed-only=true",
	]);
	assert.deepEqual(result.nextTransition?.execute?.selectorArguments?.map((argument) => argument.token), [
		`--base-ref=${start.base_tree}`,
		"--committed-only=true",
	]);
	assert.deepEqual(queue.calls[1]?.arguments, ["review", "start", ...tokens]);
});

test("native consent completion decodes START/v4 and replays its provider argv unchanged", async () => {
	const rawConsent = fixture("consent-v3.captured.json");
	rawConsent.agent = "pi";
	for (const choice of rawConsent.choices as Record<string, unknown>[]) {
		choice.invocation = String(choice.invocation)
			.replace(/--cwd \S+ --target/, "--cwd /repo --target")
			.replace(" --consent ", " --agent pi --consent ");
	}
	const consent = decodeReviewConsentV3(rawConsent, "pi");
	const queue = queuedAdapter([{ stdout: JSON.stringify(reviewingStartV4(consent.targetIdentity)) }]);
	const answered = await client(queue.adapter).answerConsent({ cwd: "/repo", consent, answer: "granted" });
	assert.equal(answered.kind, "started");
	if (answered.kind !== "started") throw new Error("expected started consent result");
	assert.equal(answered.start.nextTransition?.execute?.operation, "review.status");
	assert.deepEqual(queue.calls[0]?.arguments, consent.choices[0].invocation.split(" ").slice(1));
});

// Builds a Pi-bound consent/v3 envelope whose choices carry `--lenses-reason`
// rendered exactly as `rendered`, plus the argv Pi must replay for the granted
// choice when that rendering splits into `reason`.
function consentWithLensReason(rendered: string, reason: string): { consent: ReturnType<typeof decodeReviewConsentV3>; expected: readonly string[] } {
	const rawConsent = fixture("consent-v3.captured.json");
	rawConsent.agent = "pi";
	const expected: string[][] = [];
	for (const choice of rawConsent.choices as Record<string, unknown>[]) {
		const bound = String(choice.invocation)
			.replace(/--cwd \S+ --target/, "--cwd /repo --target")
			.replace(" --consent ", " --agent pi --lenses-reason REASON --consent ");
		choice.invocation = bound.replace("REASON", () => rendered);
		expected.push(bound.split(" ").slice(1).map((word) => word === "REASON" ? reason : word));
	}
	const consent = decodeReviewConsentV3(rawConsent, "pi");
	assert.ok(consent.choices[0].invocation.includes(` --lenses-reason ${rendered} `));
	return { consent, expected: expected[0]! };
}

// Answers the granted choice and proves Pi launched the package binary exactly
// once with the exact argv, through execFile and never through a shell.
async function assertLensReasonReplay(rendered: string, reason: string): Promise<void> {
	const { consent, expected } = consentWithLensReason(rendered, reason);
	const queue = queuedAdapter([{ stdout: JSON.stringify(reviewingStartV4(consent.targetIdentity)) }]);
	const answered = await client(queue.adapter).answerConsent({ cwd: "/repo", consent, answer: "granted" });
	assert.equal(answered.kind, "started");
	assert.equal(queue.calls.length, 1);
	assert.equal(queue.calls[0]?.file, "/package/.gentle-ai/gentle-ai");
	assert.deepEqual(queue.calls[0]?.arguments, expected);
	const replayed = queue.calls[0]?.arguments ?? [];
	const reasonIndex = replayed.indexOf("--lenses-reason");
	assert.deepEqual(replayed.slice(reasonIndex, reasonIndex + 2), ["--lenses-reason", reason]);
}

// gentle-ai renders a lens reason with POSIX shell quoting, so an apostrophe
// arrives as `'...'\''...'`. Pi splits it into exact argv and never runs a shell.
test("native consent answer replays a POSIX-quoted apostrophe lens reason as one exact argument", async () => {
	await assertLensReasonReplay("'touched the package'\\''s parser'", "touched the package's parser");
});

test("native consent answer treats a backslash before an apostrophe outside quotes as an escaped apostrophe", async () => {
	await assertLensReasonReplay("package\\'s", "package's");
});

test("native consent answer treats a backslash before a double quote outside quotes as an escaped double quote", async () => {
	await assertLensReasonReplay('say\\"x\\"', 'say"x"');
});

test("native consent answer joins a token across a backslash-escaped space outside quotes", async () => {
	await assertLensReasonReplay("touched\\ parser", "touched parser");
});

test("native consent answer keeps a backslash before any other character verbatim outside quotes", async () => {
	await assertLensReasonReplay("C:\\repo", "C:\\repo");
	await assertLensReasonReplay("\\\\server\\share", "\\\\server\\share");
	await assertLensReasonReplay("touched\\nparser", "touched\\nparser");
});

test("native consent answer keeps single quotes literal around double quotes and backslashes", async () => {
	await assertLensReasonReplay("'say \"x\" and \\y'", 'say "x" and \\y');
	await assertLensReasonReplay("'touched the package\\'", "touched the package\\");
});

test("native consent answer keeps backslashes verbatim inside double quotes", async () => {
	await assertLensReasonReplay('"C:\\repo\\"', "C:\\repo\\");
});

test("native consent answer still rejects an unterminated quote before launching the provider", async () => {
	for (const rendered of ["'touched the package'\\''s parser", "'touched the package", '"say x']) {
		const { consent } = consentWithLensReason(rendered, "unused");
		const queue = queuedAdapter([]);
		await assert.rejects(
			() => client(queue.adapter).answerConsent({ cwd: "/repo", consent, answer: "granted" }),
			(error: unknown) => error instanceof TypeError && error.message === "Native consent invocation has invalid quoting",
		);
		assert.deepEqual(queue.calls, []);
	}
});

test("native START refuses invalid committed-range and target bindings before STATUS", async () => {
	for (const request of [
		{ cwd: "/repo", baseRef: "origin/main" },
		{ cwd: "/repo", committedOnly: true },
		{ cwd: "/repo", baseRef: " origin/main", committedOnly: true },
		{ cwd: "/repo", targetIdentity: "not-a-sha" },
	]) {
		const queue = queuedAdapter([]);
		await assert.rejects(() => client(queue.adapter).start(request), TypeError);
		assert.equal(queue.calls.length, 0);
	}
});

test("capture-result stages a private input and preserves provider tokens without adding a contract", async () => {
	const queue = queuedAdapter([{ stdout: JSON.stringify(fixture("last-event-capture-result-approved.captured.json")) }]);
	const result = await client(queue.adapter).captureResult({
		argumentTokens: [`--repository-context=${REPOSITORY_CONTEXT}`, "--lineage=review-c7c923a031112dd7", "--target=sha256:captured"],
		resultDocument: "{\"subject_hash\":\"sha256:captured\"}",
	});
	assert.equal("operation" in result && result.operation, "review/capture-result");
	assert.deepEqual(queue.calls[0]?.arguments.slice(0, 5), ["review", "capture-result", `--repository-context=${REPOSITORY_CONTEXT}`, "--lineage=review-c7c923a031112dd7", "--target=sha256:captured"]);
	assert.equal(queue.calls[0]?.arguments.includes("--contract"), false);
	assert.equal(queue.calls[0]?.arguments.at(-2), "--input");
	assert.equal(queue.calls[0]?.timeoutMs, undefined);
});

test("capture-result rejects an empty document and a conflicting repository context before launch", async () => {
	for (const request of [
		{ argumentTokens: [`--repository-context=${REPOSITORY_CONTEXT}`], resultDocument: "" },
		{ argumentTokens: [`--repository-context=${REPOSITORY_CONTEXT}`], resultDocument: "{}", cwd: "/repo" },
	]) {
		const queue = queuedAdapter([]);
		await assert.rejects(() => client(queue.adapter).captureResult(request), TypeError);
		assert.equal(queue.calls.length, 0);
	}
});

test("terminal correction and provider-role captures preserve unknown mutation failure semantics", async () => {
	for (const run of [
		(review: NativeReviewCliV216) => review.captureCorrectionPlan({ argumentTokens: ["--lineage=review-c7c923a031112dd7", "--correction-lines={{value}}"], correctionLines: 1, cwd: "/repo" }),
		(review: NativeReviewCliV216) => review.captureProviderRole({ captureOperation: "review.capture-refuter", argumentTokens: ["--lineage=review-c7c923a031112dd7"], cwd: "/repo" }),
	]) {
		const queue = queuedAdapter([{ stdout: "", timedOut: true }]);
		await assert.rejects(
			() => run(client(queue.adapter)),
			(error: unknown) => error instanceof NativeReviewCliError && error.code === NATIVE_REVIEW_ERROR_CODE.TIMEOUT && error.mutationOutcome === "unknown" && error.nextAction === "review.status",
		);
	}
});

test("read-only STATUS process failures remain typed and never claim mutation", async () => {
	for (const [result, code] of [
		[{ stdout: "", outputLimitExceeded: true }, NATIVE_REVIEW_ERROR_CODE.OUTPUT_LIMIT],
		[{ stdout: "", timedOut: true }, NATIVE_REVIEW_ERROR_CODE.TIMEOUT],
		[{ stdout: "", signal: "SIGTERM" as NodeJS.Signals }, NATIVE_REVIEW_ERROR_CODE.SIGNAL],
		[{ stdout: "not-json" }, NATIVE_REVIEW_ERROR_CODE.MALFORMED_JSON],
	] as const) {
		const queue = queuedAdapter([result]);
		await assert.rejects(
			() => client(queue.adapter).targetStatus({ cwd: "/repo" }),
			(error: unknown) => error instanceof NativeReviewCliError && error.code === code && error.mutationOutcome === "none",
		);
	}
});

test("read-only STATUS rejects unexpected stderr and nonzero failures without decoding authority", async () => {
	for (const result of [
		{ stdout: JSON.stringify(currentStatusFixture()), stderr: "unexpected provider noise" },
		{ stdout: JSON.stringify({ schema: "gentle-ai.review-integration.failure/v2" }), exitCode: 1 },
	]) {
		const queue = queuedAdapter([result]);
		await assert.rejects(
			() => client(queue.adapter).targetStatus({ cwd: "/repo" }),
			(error: unknown) => error instanceof NativeReviewCliError && error.mutationOutcome === "none",
		);
	}
});

test("negotiated STATUS accepts only exact provider forecast narration on stderr", async () => {
	const narration = [
		"Forecast horizon: partial",
		"step 1: collect; reason_code=provider_refuter_required; description=run the provider-owned refuter",
		"Re-query STATUS after completing this partial head.",
	].join("\n");
	const accepted = queuedAdapter([{ stdout: JSON.stringify(currentStatusFixture()), stderr: narration }]);
	assert.equal((await client(accepted.adapter).targetStatus({ cwd: "/repo" })).action, "start");

	for (const stderr of [
		"Forecast horizon: unknown",
		`prefix ${narration}`,
		`${narration}\nunexpected provider noise`,
	]) {
		const rejected = queuedAdapter([{ stdout: JSON.stringify(currentStatusFixture()), stderr }]);
		await assert.rejects(
			() => client(rejected.adapter).targetStatus({ cwd: "/repo" }),
			(error: unknown) => error instanceof NativeReviewCliError && error.code === NATIVE_REVIEW_ERROR_CODE.UNEXPECTED_STDERR,
		);
	}
});

test("native client requires an absolute package-local executable before any invocation", () => {
	assert.throws(() => new NativeReviewCliV216(queuedAdapter([]).adapter, "gentle-ai"), /absolute package-local executable/);
	assert.throws(() => new NativeReviewCliV216(queuedAdapter([]).adapter, "relative/gentle-ai"), /absolute package-local executable/);
});

// O012 migrated from the retired per-operation version probe. V216 executes
// negotiated argv directly; this test proves the argv boundary without
// resurrecting NativeReviewCliV213 or capability/version negotiation.
test("native client executes current negotiated argv without a shell", async () => {
	const literal = "$GENTLE_PI_MUST_NOT_EXPAND";
	const result = await createNodeExecFileAdapter()({
		file: process.execPath,
		arguments: ["-p", "process.argv[1]", literal],
		cwd: process.cwd(),
		timeoutMs: 30_000,
		maxBufferBytes: 1024,
	});
	assert.equal(result.exitCode, 0);
	assert.equal(result.stderr, "");
	assert.equal(result.stdout.trim(), literal);
});

test("current STATUS preserves bounded output configuration and output-limit precedence", async () => {
	const previous = process.env.GENTLE_PI_REVIEW_MAX_BUFFER_BYTES;
	try {
		for (const [environmentValue, expectedBuffer] of [[undefined, NATIVE_REVIEW_DEFAULT_MAX_BUFFER_BYTES], ["2097152", 2_097_152], ["invalid", NATIVE_REVIEW_DEFAULT_MAX_BUFFER_BYTES]] as const) {
			if (environmentValue === undefined) delete process.env.GENTLE_PI_REVIEW_MAX_BUFFER_BYTES;
			else process.env.GENTLE_PI_REVIEW_MAX_BUFFER_BYTES = environmentValue;
			const calls: Array<{ timeoutMs: number | undefined; maxBufferBytes: number }> = [];
			const adapter: ExecFileAdapter = async (request) => {
				calls.push({ timeoutMs: request.timeoutMs, maxBufferBytes: request.maxBufferBytes });
				return { stdout: JSON.stringify(currentStatusFixture()), stderr: "", exitCode: 0, signal: null, timedOut: false, outputLimitExceeded: false };
			};
			await new NativeReviewCliV216(adapter, "/package/.gentle-ai/gentle-ai").targetStatus({ cwd: "/repo" });
			assert.deepEqual(calls, [{ timeoutMs: 30_000, maxBufferBytes: expectedBuffer }]);
		}
	} finally {
		if (previous === undefined) delete process.env.GENTLE_PI_REVIEW_MAX_BUFFER_BYTES;
		else process.env.GENTLE_PI_REVIEW_MAX_BUFFER_BYTES = previous;
	}

	const outputLimited = new NativeReviewCliV216(async () => ({
		stdout: "", stderr: "", exitCode: 0, signal: "SIGTERM", timedOut: true, outputLimitExceeded: true,
	}), "/package/.gentle-ai/gentle-ai");
	await assert.rejects(
		() => outputLimited.targetStatus({ cwd: "/repo" }),
		(error: unknown) => error instanceof NativeReviewCliError
			&& error.code === NATIVE_REVIEW_ERROR_CODE.OUTPUT_LIMIT
			&& error.mutationOutcome === "none"
			&& error.diagnostics.timed_out === false
			&& error.diagnostics.output_limit_exceeded === true
			&& error.diagnostics.max_buffer_bytes === NATIVE_REVIEW_DEFAULT_MAX_BUFFER_BYTES
			&& error.diagnostics.configuration_hint === "Inspect native review state before any new START; GENTLE_PI_REVIEW_MAX_BUFFER_BYTES accepts a positive decimal up to 67108864.",
	);
});

test("node execFile adapter passes AbortSignal to child_process", async () => {
	const controller = new AbortController();
	const pending = createNodeExecFileAdapter()({
		file: process.execPath,
		arguments: ["-e", "setTimeout(() => {}, 10_000)"],
		cwd: process.cwd(),
		timeoutMs: 30_000,
		maxBufferBytes: 1024,
		signal: controller.signal,
	});
	controller.abort();
	await assert.rejects(pending, (error: unknown) => error instanceof Error && error.name === "AbortError");
});

test("POSIX review STATUS settles as timed out when the native child ignores SIGTERM", { skip: process.platform === "win32" }, async (t) => {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-native-status-")));
	const invocation = join(cwd, "invocation.json");
	const binary = join(cwd, "gentle-ai.cjs");
	t.after(() => {
		try { process.kill(JSON.parse(readFileSync(invocation, "utf8")).pid, "SIGKILL"); } catch { /* Not started, or already reaped. */ }
		rmSync(cwd, { recursive: true, force: true });
	});
	execFileSync("git", ["init", "-q"], { cwd });
	const status = negotiatedStartStatus(TARGET, ["--contract=gentle-ai.review-integration/v2"]);
	writeFileSync(binary, `#!${process.execPath}
if (!process.argv.includes("--lineage")) {
	process.stdout.write(${JSON.stringify(JSON.stringify(status))});
} else {
	process.on("SIGTERM", () => {});
	require("node:fs").writeFileSync(${JSON.stringify(invocation)}, JSON.stringify({ argv: process.argv.slice(2), pid: process.pid }));
	setTimeout(() => {}, 10_000);
}
`, { mode: 0o700 });
	let review: { execute(id: string, parameters: Record<string, unknown>, signal: undefined, onUpdate: undefined, context: unknown): Promise<{ details: Record<string, unknown>; content: unknown }> };
	// The override stays far below production defaults while leaving Node
	// startup headroom for the ready fixture on a loaded machine.
	createGentleAiExtension({ nativeReviewCli: new NativeReviewCliV216(createNodeExecFileAdapter(), binary, 1_500), candidateViews: null, processEnv: { GENTLE_AI_TELEMETRY: "0" } })(
		{ on() {}, registerCommand() {}, registerTool(tool: typeof review & { name: string }) { if (tool.name === "gentle_review") review = tool; } } as never);
	const context = { cwd, hasUI: false, sessionManager: { getSessionId: () => cwd } };
	const normal = await review!.execute("status-complete", { operation: "status" }, undefined, undefined, context);
	assert.deepEqual(normal.details, { operation: "status", status: "ready", result: status });

	const lineageId = "stalled-native-status";
	const pending = review!.execute("status-timeout", { operation: "status", lineageId }, undefined, undefined, context);
	const result = await Promise.race([pending, delay(5_000, "still pending", { ref: false })]);
	const { argv, pid } = JSON.parse(readFileSync(invocation, "utf8"));
	assert.deepEqual(argv, ["review", "status", "--contract", "gentle-ai.review-integration/v2", "--cwd", cwd, "--projection", "workspace", "--lineage", lineageId, "--agent", "pi", "--next-transition"]);
	assert.notEqual(result, "still pending", "STATUS was still pending 5,000 ms after invocation (test deadline 1,500 ms)");
	if (typeof result === "string") return;
	assert.deepEqual(result.content, [{ type: "text", text: JSON.stringify(result.details) }]);
	assert.deepEqual({
		status: result.details.status,
		outcome: result.details.outcome,
		mutationPerformed: result.details.mutation_performed,
		mutationOutcome: result.details.mutation_outcome,
		nextAction: result.details.next_action,
		diagnostics: result.details.diagnostics,
	}, {
		status: "blocked", outcome: "native-status-timed-out", mutationPerformed: false, mutationOutcome: "none", nextAction: "rerun-native-status",
		diagnostics: { operation: "review/status", error_code: "timeout", exit_code: 1, timed_out: true, output_limit_exceeded: false },
	});
	// Settlement doesn't wait for libuv to reap the signalled child.
	const reapingDeadline = Date.now() + 1_000;
	while (Date.now() < reapingDeadline) {
		try { process.kill(pid, 0); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return; throw error; }
		await delay(10);
	}
	assert.throws(() => process.kill(pid, 0), { code: "ESRCH" }, "timed-out child must not be left running");
});

test("POSIX review STATUS settles as timed out after the native child exits with inherited pipes open", { skip: process.platform === "win32" }, async (t) => {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "gentle-pi-native-status-pipes-")));
	const invocation = join(cwd, "invocation.json");
	const binary = join(cwd, "gentle-ai.cjs");
	const readInvocation = (): { pid: number; descendantPid: number; argv: string[] } => JSON.parse(readFileSync(invocation, "utf8"));
	t.after(() => {
		try { process.kill(readInvocation().descendantPid, "SIGKILL"); } catch { /* Not started, or already gone. */ }
		rmSync(cwd, { recursive: true, force: true });
	});
	execFileSync("git", ["init", "-q"], { cwd });
	writeFileSync(binary, `#!${process.execPath}
const { spawn } = require("node:child_process");
const { renameSync, writeFileSync } = require("node:fs");
const descendant = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30_000)"], { detached: true, stdio: "inherit" });
const invocation = ${JSON.stringify(invocation)};
writeFileSync(invocation + ".tmp", JSON.stringify({ pid: process.pid, descendantPid: descendant.pid, argv: process.argv.slice(2) }));
renameSync(invocation + ".tmp", invocation);
process.exit(0);
`, { mode: 0o700 });
	let review: { execute(id: string, parameters: Record<string, unknown>, signal: undefined, onUpdate: undefined, context: unknown): Promise<{ details: Record<string, unknown> }> };
	createGentleAiExtension({ nativeReviewCli: new NativeReviewCliV216(createNodeExecFileAdapter(), binary, 500), candidateViews: null, processEnv: { GENTLE_AI_TELEMETRY: "0" } })(
		{ on() {}, registerCommand() {}, registerTool(tool: typeof review & { name: string }) { if (tool.name === "gentle_review") review = tool; } } as never);
	const lineageId = "exited-native-status";
	const pending = review!.execute("status-open-pipes", { operation: "status", lineageId }, undefined, undefined, { cwd, hasUI: false, sessionManager: { getSessionId: () => cwd } });
	const limit = delay(1_500, "still pending", { ref: false });
	const reaped = async () => {
		while (!existsSync(invocation)) await delay(10, undefined, { ref: false, signal: t.signal });
		const record = readInvocation();
		for (;;) {
			try { process.kill(record.pid, 0); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return record; throw error; }
			await delay(10, undefined, { ref: false, signal: t.signal });
		}
	};
	const first = await Promise.race([reaped(), pending, limit]);
	assert.ok(typeof first === "object" && "descendantPid" in first, "the native child must exit before STATUS settles");
	assert.deepEqual(first.argv, ["review", "status", "--contract", "gentle-ai.review-integration/v2", "--cwd", cwd, "--projection", "workspace", "--lineage", lineageId, "--agent", "pi", "--next-transition"]);

	const result = await Promise.race([pending, limit]);
	assert.ok(typeof result !== "string", "STATUS must settle without waiting for the descendant to close the pipes");
	assert.equal(result.details.status, "blocked");
	assert.equal(result.details.outcome, "native-status-timed-out");
	assert.equal(result.details.mutation_performed, false);
	assert.equal(result.details.mutation_outcome, "none");
	assert.deepEqual(result.details.diagnostics, { operation: "review/status", error_code: "timeout", exit_code: 1, timed_out: true, output_limit_exceeded: false });
	assert.doesNotThrow(() => process.kill(first.descendantPid, 0), "the descendant is still alive when STATUS settles");
});

test("POSIX non-STATUS adapter calls retain Node's ordinary timeout handling", { skip: process.platform === "win32" }, async () => {
	const result = await createNodeExecFileAdapter()({
		file: process.execPath, arguments: ["-e", "setTimeout(() => {}, 10_000)"],
		cwd: process.cwd(), maxBufferBytes: 1024, timeoutMs: 100,
	});
	assert.deepEqual(result, { stdout: "", stderr: "", exitCode: 1, signal: "SIGTERM", timedOut: true, outputLimitExceeded: false });
});

// On Windows, killing gentle-ai alone leaves its git children running against
// the repository index; abort and timeout must take the whole tree down.
test("node execFile adapter kills the whole process tree on Windows abort and timeout", async () => {
	const killed: number[] = [];
	const killProcessTree = (pid: number) => { killed.push(pid); process.kill(pid); };
	const adapter = createNodeExecFileAdapter({ platform: "win32", killProcessTree });
	const request = { file: process.execPath, arguments: ["-e", "setTimeout(() => {}, 10_000)"], cwd: process.cwd(), maxBufferBytes: 1024 };

	const controller = new AbortController();
	const aborted = adapter({ ...request, timeoutMs: 30_000, signal: controller.signal });
	setTimeout(() => controller.abort(), 50);
	await assert.rejects(aborted, (error: unknown) => error instanceof Error && error.name === "AbortError");
	assert.equal(killed.length, 1, "abort kills the tree once");

	const timedOut = await adapter({ ...request, timeoutMs: 50 });
	assert.equal(timedOut.timedOut, true);
	assert.equal(killed.length, 2, "timeout kills the tree once");

	const preAborted = new AbortController();
	preAborted.abort();
	await assert.rejects(adapter({ ...request, timeoutMs: 30_000, signal: preAborted.signal }), (error: unknown) => error instanceof Error && error.name === "AbortError");
	assert.equal(killed.length, 2, "an already-aborted call spawns nothing");

	const finished = await adapter({ ...request, arguments: ["-p", "'done'"], timeoutMs: 30_000 });
	assert.deepEqual([finished.exitCode, finished.stdout.trim(), finished.timedOut], [0, "done", false]);
	assert.equal(killed.length, 2, "a call that finishes kills nothing");
});

// taskkill can be unavailable (AppLocker, a broken PATH): the deadline must
// still hold, through a direct kill of gentle-ai itself.
test("node execFile adapter still enforces the timeout on Windows when the tree kill does nothing", async () => {
	const adapter = createNodeExecFileAdapter({ platform: "win32", killProcessTree: () => {} });
	const startedAt = Date.now();
	const result = await adapter({ file: process.execPath, arguments: ["-e", "setTimeout(() => {}, 5_000)"], cwd: process.cwd(), maxBufferBytes: 1024, timeoutMs: 100 });
	assert.equal(result.timedOut, true);
	assert.ok(Date.now() - startedAt < 3_000, `settled after ${Date.now() - startedAt}ms`);
});

// A descendant that inherited gentle-ai's stdout/stderr keeps the pipes open
// after gentle-ai itself exits; the deadline must still hold.
test("node execFile adapter enforces the Windows timeout when a descendant holds the inherited pipes", async () => {
	const directory = mkdtempSync(join(tmpdir(), "gentle-pi-tree-kill-"));
	const pidFile = join(directory, "descendant.pid");
	const script = `const { spawn } = require("node:child_process"); const d = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "inherit" }); require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(d.pid)); d.unref();`;
	try {
		const adapter = createNodeExecFileAdapter({ platform: "win32", killProcessTree: () => {} });
		const startedAt = Date.now();
		const pending = adapter({ file: process.execPath, arguments: ["-e", script], cwd: process.cwd(), maxBufferBytes: 1024, timeoutMs: 300 });
		const result = await Promise.race([pending, new Promise<"unsettled">((resolve) => setTimeout(() => resolve("unsettled"), 6_000).unref())]);
		assert.notEqual(result, "unsettled", "the call settles while the descendant still holds the pipes");
		if (result === "unsettled") return;
		assert.equal(result.timedOut, true);
		assert.ok(Date.now() - startedAt < 4_000, `settled after ${Date.now() - startedAt}ms`);
	} finally {
		try { process.kill(Number(readFileSync(pidFile, "utf8"))); } catch { /* Already gone. */ }
		rmSync(directory, { recursive: true, force: true });
	}
});

// A bare "taskkill" resolves from the current directory first on Windows, so a
// repository shipping its own taskkill.exe would run on any abort or timeout.
test("Windows tree kill runs taskkill by its absolute System32 path from a trusted cwd", () => {
	const calls: Array<{ file: string; args: readonly string[]; cwd: string }> = [];
	const kill = createWindowsProcessTreeKiller({ SystemRoot: "D:\\Windows" }, (file, args, options) => { calls.push({ file, args, cwd: options.cwd }); return { on() {} }; });
	kill(42);
	assert.deepEqual(calls, [{ file: "D:\\Windows\\System32\\taskkill.exe", args: ["/pid", "42", "/T", "/F"], cwd: "D:\\Windows\\System32" }]);
	assert.equal(windowsTaskkillPath({}), "C:\\Windows\\System32\\taskkill.exe");
	assert.equal(windowsTaskkillPath({ SystemRoot: "relative\\dir" }), "C:\\Windows\\System32\\taskkill.exe", "a relative SystemRoot is never trusted");
});

test("capture-result receives the controller AbortSignal without an automatic mutation timeout", async () => {
	const controller = new AbortController();
	controller.abort();
	let receivedSignal: AbortSignal | undefined;
	let receivedTimeout: number | undefined;
	const adapter: ExecFileAdapter = async (request) => {
		receivedSignal = request.signal;
		receivedTimeout = request.timeoutMs;
		const error = new Error("cancelled");
		error.name = "AbortError";
		throw error;
	};
	await assert.rejects(
		() => new NativeReviewCliV216(adapter, "/package/.gentle-ai/gentle-ai").captureResult({
			argumentTokens: [`--repository-context=${REPOSITORY_CONTEXT}`],
			resultDocument: "{}",
			signal: controller.signal,
		}),
		(error: unknown) => error instanceof NativeReviewCliError
			&& error.code === NATIVE_REVIEW_ERROR_CODE.CANCELLED
			&& error.mutationOutcome === "unknown"
			&& error.nextAction === "review.status",
	);
	assert.equal(receivedSignal, controller.signal);
	assert.equal(receivedTimeout, undefined);
});

test("native review transport has no SDD operations or methods", () => {
	assert.equal(Object.values(NATIVE_REVIEW_OPERATION).some((operation) => operation.startsWith("sdd-")), false);
	const transport = client(queuedAdapter([]).adapter) as unknown as Record<string, unknown>;
	assert.equal("sddStatus" in transport, false);
	assert.equal("sddContinue" in transport, false);
});

test("read-only authority inventory rejects a repository identity mismatch after decoding", async () => {
	const queue = queuedAdapter([{ stdout: JSON.stringify({
		schema: "gentle-ai.review-authority-status/v1", operation: "review/status", repository: "/foreign-repository",
		complete: true, authoritative: true, status: "clean", entries: [], locks: [], diagnostics: [],
	}) }]);
	await assert.rejects(
		() => client(queue.adapter).reviewStatus({ cwd: "/repo" }),
		(error: unknown) => error instanceof NativeReviewCliError && error.code === NATIVE_REVIEW_ERROR_CODE.IDENTITY_MISMATCH && error.mutationOutcome === "none",
	);
	assert.deepEqual(queue.calls[0]?.arguments, ["review", "status", "--cwd", "/repo"]);
});


test("current native process boundary preserves caps, timeout classes, and sanitized diagnostics", async () => {
	const calls: Array<{ timeoutMs: number | undefined; maxBufferBytes: number }> = [];
	const adapter: ExecFileAdapter = async (request) => {
		calls.push({ timeoutMs: request.timeoutMs, maxBufferBytes: request.maxBufferBytes });
		if (request.arguments[1] === "capture-result") {
			return { stdout: JSON.stringify(fixture("last-event-capture-result-approved.captured.json")), stderr: "", exitCode: 0, signal: null, timedOut: false, outputLimitExceeded: false };
		}
		return { stdout: JSON.stringify(currentStatusFixture()), stderr: "", exitCode: 0, signal: null, timedOut: false, outputLimitExceeded: false };
	};
	const review = new NativeReviewCliV216(adapter, "/package/.gentle-ai/gentle-ai", 321, 654);
	await review.targetStatus({ cwd: "/repo" });
	await review.captureResult({ argumentTokens: [`--repository-context=${REPOSITORY_CONTEXT}`], resultDocument: "{}" });
	assert.deepEqual(calls, [{ timeoutMs: 321, maxBufferBytes: 654 }, { timeoutMs: undefined, maxBufferBytes: 654 }]);

	const diagnostics = queuedAdapter([{ stdout: JSON.stringify(currentStatusFixture()), stderr: "\u001b]8;;https://example.invalid/token\u0007token=super-secret\n" }]);
	await assert.rejects(
		() => client(diagnostics.adapter).targetStatus({ cwd: "/repo" }),
		(error: unknown) => error instanceof NativeReviewCliError
			&& error.code === NATIVE_REVIEW_ERROR_CODE.UNEXPECTED_STDERR
			&& !String(error.diagnostics.stderr).includes("super-secret")
			&& !/[\u0000-\u001f\u007f]/.test(String(error.diagnostics.stderr)),
	);
});

test("authority inventory accepts compact discarded work and historical entry statuses", async () => {
	const repository = process.cwd();
	const discardedWork = { captured_lens_results: [], findings_present: false };
	const statuses = ["incomplete-store-entry", "historical-pre-receipt", "invalidated"] as const;
	const body = {
		schema: "gentle-ai.review-authority-status/v1",
		operation: "review/status",
		repository,
		complete: true,
		authoritative: true,
		status: "active",
		entries: statuses.map((status) => ({
			version: "compact-v2",
			lineage_id: `review-${status}`,
			path: `${repository}/.git/gentle-ai/${status}`,
			status,
			discarded_work: discardedWork,
			problems: [],
		})),
		locks: [],
		diagnostics: [],
	};
	const decoded = await client(queuedAdapter([{ stdout: JSON.stringify(body) }]).adapter).reviewStatus({ cwd: repository });
	assert.deepEqual(decoded.entries.map((entry) => ({ status: entry.status, discardedWork: entry.discardedWork })), statuses.map((status) => ({
		status,
		discardedWork: { capturedLensResults: [], findingsPresent: false },
	})));

	for (const entry of [
		{ ...body.entries[0], discarded_work: { captured_lens_results: "not-an-array", findings_present: false } },
		{ ...body.entries[0], discarded_work: { ...discardedWork, unexpected: true } },
		{ ...body.entries[0], status: "future-status" },
	]) {
		await assert.rejects(
			() => client(queuedAdapter([{ stdout: JSON.stringify({ ...body, entries: [entry] }) }]).adapter).reviewStatus({ cwd: repository }),
			(error: unknown) => error instanceof NativeReviewCliError && error.code === NATIVE_REVIEW_ERROR_CODE.SCHEMA_INCOMPATIBLE,
		);
	}
});

test("current review STATUS retains compact snapshot and released-lock wire fields", async (t) => {
	const repository = process.cwd();
	const snapshotIdentity = `sha256:${"d".repeat(64)}`;
	const body = {
		schema: "gentle-ai.review-authority-status/v1",
		operation: "review/status",
		repository,
		complete: true,
		authoritative: true,
		status: "active",
		entries: [{ version: "compact-v2", lineage_id: "current-lineage", path: `${repository}/.git/gentle-ai`, status: "active", revision: `sha256:${"e".repeat(64)}`, snapshot_identity: snapshotIdentity, problems: [] }],
		locks: [{ version: "compact-v2", path: `${repository}/.git/gentle-ai/LOCK`, status: "released" }],
		diagnostics: [],
	};
	const queue = queuedAdapter([{ stdout: JSON.stringify(body) }]);
	const status = await client(queue.adapter).reviewStatus({ cwd: repository });
	assert.equal(status.entries[0]?.snapshotIdentity, snapshotIdentity);
	assert.deepEqual(status.locks, [{ version: "compact-v2", path: `${repository}/.git/gentle-ai/LOCK`, status: "released" }]);
	for (const lockStatus of ["Released", "stale", "future"]) {
		const malformed = queuedAdapter([{ stdout: JSON.stringify({ ...body, locks: [{ ...body.locks[0], status: lockStatus }] }) }]);
		await assert.rejects(
			() => client(malformed.adapter).reviewStatus({ cwd: repository }),
			(error: unknown) => error instanceof NativeReviewCliError && error.code === NATIVE_REVIEW_ERROR_CODE.SCHEMA_INCOMPATIBLE,
		);
	}
	if (process.platform !== "win32") {
		const root = mkdtempSync(join(tmpdir(), "gentle-pi-native-status-"));
		const alias = `${root}-alias`;
		symlinkSync(root, alias, "dir");
		t.after(() => {
			rmSync(alias, { force: true });
			rmSync(root, { recursive: true, force: true });
		});
		const canonical = queuedAdapter([{ stdout: JSON.stringify({ ...body, repository: root }) }]);
		assert.equal((await client(canonical.adapter).reviewStatus({ cwd: alias })).repository, root);
	}
});

// ---------------------------------------------------------------------------
// acknowledge-approved — gentle-ai #3947 made the burn print one typed
// `gentle-ai.review-acknowledged/v1` envelope; every published release up to
// v2.5.0-rc.3 burns in silence. Both are a successful burn; anything else on
// stdout is not.
// ---------------------------------------------------------------------------

const ACKNOWLEDGED_LINEAGE = "review-3ec95251db75f626";
const ACKNOWLEDGED_TARGET = "sha256:b505dcd8d82395c053c9786935e11e0e235cbdecca4f1f46f98c768ea6248d3d";
const ACKNOWLEDGED_REVISION = "sha256:9732b1c3526bfecd3851093239241145c970cc126acea59bfaf14133214b60ee";
const ACKNOWLEDGEMENT_TOKENS = [`--cwd=/repo`, `--lineage=${ACKNOWLEDGED_LINEAGE}`, `--target=${ACKNOWLEDGED_TARGET}`, `--expected-revision=${ACKNOWLEDGED_REVISION}`, "--token=provider-issued-once"] as const;
const ACKNOWLEDGED_BINDING = { lineageId: ACKNOWLEDGED_LINEAGE, targetIdentity: ACKNOWLEDGED_TARGET, revision: ACKNOWLEDGED_REVISION } as const;

test("acknowledge-approved keeps accepting the pinned silent burn byte-for-byte", async () => {
	const queue = queuedAdapter([{ stdout: "" }]);
	const result = await client(queue.adapter).acknowledgeApproved({ argumentTokens: ACKNOWLEDGEMENT_TOKENS, cwd: "/repo", binding: ACKNOWLEDGED_BINDING });
	assert.equal(result, undefined);
	assert.deepEqual(queue.calls[0]?.arguments, ["review", "acknowledge-approved", ...ACKNOWLEDGEMENT_TOKENS]);
	assert.equal(queue.calls[0]?.cwd, "/repo");
	assert.equal(queue.calls[0]?.timeoutMs, undefined);
	assert.equal(queue.calls.length, 1);
});

test("acknowledge-approved decodes the captured review-acknowledged/v1 burn envelope", async () => {
	const raw = readFileSync(join(process.cwd(), "tests", "fixtures", "devbinary", "review-acknowledged-v1.captured.json"), "utf8");
	const queue = queuedAdapter([{ stdout: raw }]);
	const result = await client(queue.adapter).acknowledgeApproved({ argumentTokens: ACKNOWLEDGEMENT_TOKENS, cwd: "/repo", binding: ACKNOWLEDGED_BINDING });
	assert.equal(result?.schema, "gentle-ai.review-acknowledged/v1");
	assert.deepEqual(
		{ lineageId: result?.lineageId, targetIdentity: result?.targetIdentity, consumedRevision: result?.consumedRevision, authority: result?.authority },
		{ lineageId: ACKNOWLEDGED_LINEAGE, targetIdentity: ACKNOWLEDGED_TARGET, consumedRevision: ACKNOWLEDGED_REVISION, authority: "burned" },
	);
	assert.deepEqual(queue.calls[0]?.arguments, ["review", "acknowledge-approved", ...ACKNOWLEDGEMENT_TOKENS]);
	assert.equal(queue.calls.length, 1);

	const unbound = await client(queuedAdapter([{ stdout: raw }]).adapter).acknowledgeApproved({ argumentTokens: ACKNOWLEDGEMENT_TOKENS, cwd: "/repo" });
	assert.equal(unbound?.consumedRevision, ACKNOWLEDGED_REVISION);
});

test("acknowledge-approved fails closed on a foreign, drifted, or mismatched success body", async () => {
	const raw = JSON.parse(readFileSync(join(process.cwd(), "tests", "fixtures", "devbinary", "review-acknowledged-v1.captured.json"), "utf8")) as Record<string, unknown>;
	const bodies: Array<[string, string, { lineageId: string; targetIdentity: string; revision: string }]> = [
		["a STATUS envelope", JSON.stringify(statusV9(fixture("status-v5.captured.json"))), ACKNOWLEDGED_BINDING],
		["a last-event closure", JSON.stringify(fixture("last-event-capture-result-approved.captured.json")), ACKNOWLEDGED_BINDING],
		["an envelope with an unknown field", JSON.stringify({ ...raw, receipt: {} }), ACKNOWLEDGED_BINDING],
		["an envelope naming another lineage", JSON.stringify(raw), { ...ACKNOWLEDGED_BINDING, lineageId: "review-other" }],
		["an envelope naming another revision", JSON.stringify(raw), { ...ACKNOWLEDGED_BINDING, revision: `sha256:${"c".repeat(64)}` }],
		["non-JSON output", "acknowledged\n", ACKNOWLEDGED_BINDING],
	];
	for (const [name, stdout, binding] of bodies) {
		const queue = queuedAdapter([{ stdout }]);
		await assert.rejects(
			() => client(queue.adapter).acknowledgeApproved({ argumentTokens: ACKNOWLEDGEMENT_TOKENS, cwd: "/repo", binding }),
			(error: unknown) => error instanceof NativeReviewCliError
				&& (error.code === NATIVE_REVIEW_ERROR_CODE.SCHEMA_INCOMPATIBLE || error.code === NATIVE_REVIEW_ERROR_CODE.MALFORMED_JSON)
				&& error.mutationOutcome === "unknown",
			name,
		);
		assert.equal(queue.calls.length, 1, name);
	}
});

test("acknowledge-approved keeps its fail-closed stderr and typed refusal discipline around the envelope", async () => {
	const raw = readFileSync(join(process.cwd(), "tests", "fixtures", "devbinary", "review-acknowledged-v1.captured.json"), "utf8");
	await assert.rejects(
		() => client(queuedAdapter([{ stdout: raw, stderr: "note: burned\n" }]).adapter).acknowledgeApproved({ argumentTokens: ACKNOWLEDGEMENT_TOKENS, cwd: "/repo", binding: ACKNOWLEDGED_BINDING }),
		(error: unknown) => error instanceof NativeReviewCliError && error.code === NATIVE_REVIEW_ERROR_CODE.UNEXPECTED_STDERR,
	);
	await assert.rejects(
		() => client(queuedAdapter([{ stdout: "", stderr: "note: burned\n" }]).adapter).acknowledgeApproved({ argumentTokens: ACKNOWLEDGEMENT_TOKENS, cwd: "/repo", binding: ACKNOWLEDGED_BINDING }),
		(error: unknown) => error instanceof NativeReviewCliError && error.code === NATIVE_REVIEW_ERROR_CODE.UNEXPECTED_STDERR,
	);
	const failure = {
		schema: "gentle-ai.review-integration.failure/v2",
		contract: "gentle-ai.review-integration/v2",
		operation: "review.capture-result",
		phase: "pre_native",
		code: "gate_scope_changed",
		message: "the target scope changed since START",
		mutation_outcome: "not_started",
		authority_applicability: "current_target",
		retry_safe: true,
		replayability: "manual_action_required",
		required_inputs: [],
		next_action: "explicit-maintainer-action",
	};
	await assert.rejects(
		() => client(queuedAdapter([{ stdout: JSON.stringify(failure), exitCode: 1 }]).adapter).acknowledgeApproved({ argumentTokens: ACKNOWLEDGEMENT_TOKENS, cwd: "/repo", binding: ACKNOWLEDGED_BINDING }),
		(error: unknown) => error instanceof Error && error.name === "NativeReviewIntegrationError",
	);
	await assert.rejects(
		() => client(queuedAdapter([{ stdout: "", stderr: "Error: approved acknowledgement names no live compact authority\n", exitCode: 1 }]).adapter).acknowledgeApproved({ argumentTokens: ACKNOWLEDGEMENT_TOKENS, cwd: "/repo", binding: ACKNOWLEDGED_BINDING }),
		(error: unknown) => error instanceof NativeReviewCliError && error.code === NATIVE_REVIEW_ERROR_CODE.EMPTY_OUTPUT,
	);
});

// S9: this package running from a bundled install (the testing overlay stands
// in for its location; the detection itself is tested with real installs in
// gentle-ai-binary-isolation.test.ts) and the launcher's GENTLE_SHELL_PREFIX.
function bundledIsolation(t: { after: (fn: () => void) => void }): { prefix: string; env: NodeJS.ProcessEnv } {
	const prefix = realpathSync(mkdtempSync(join(tmpdir(), "gentle-ai-isolation-site-")));
	setBundledInstallForTesting({ root: prefix });
	t.after(() => {
		setBundledInstallForTesting(undefined);
		rmSync(prefix, { recursive: true, force: true });
	});
	return { prefix, env: { PATH: "/usr/bin", GENTLE_SHELL_PREFIX: prefix } };
}

test("the central gentle-ai environment carries Gentle AI's isolation variables only in a bundled install", (t) => {
	const { prefix, env } = bundledIsolation(t);
	const bundled = gentleAiProcessEnvironment(env);
	assert.equal(bundled.GENTLE_AI_HOME, join(prefix, "gentle-ai"));
	assert.equal(bundled.GENTLE_AI_PI_CONFIG_DIR, join(prefix, "config", "gentle-ai"));
	assert.equal(bundled.GENTLE_PI_CONFIG_HOME, join(prefix, "config"), "the parent Gentle AI 4.0.0 reads it as");
	assert.equal(bundled.GENTLE_AI_NO_SELF_UPDATE, "1");
	assert.equal(bundled.GENTLE_PI_REVIEW_RELAY_CONTRACT, "gentle-pi.review-relay/v1");
	const ordinary = gentleAiProcessEnvironment({ PATH: "/usr/bin" });
	assert.deepEqual(ordinary, { PATH: "/usr/bin", GENTLE_PI_REVIEW_RELAY_CONTRACT: "gentle-pi.review-relay/v1" });
});

function requestContextConsent(path: string): Record<string, any> {
 const raw = fixture("consent-v3.captured.json") as Record<string, any>;
 raw.agent = "pi";
 for (const choice of raw.choices) choice.invocation = String(choice.invocation)
  .replace(/--cwd \S+ --target/, "--cwd /repo --target")
  .replace(" --consent ", " --agent pi --request-context '" + path + "' --consent ");
 return raw;
}

test("request context is retained and checked before consent replay", async () => {
 const path = "/repo/spec with spaces.md";
 const raw = requestContextConsent(path);
 const tokens = ["--contract=gentle-ai.review-integration/v2", "--cwd=/repo", "--target=" + raw.target_identity, "--projection=workspace", "--agent=pi", "--consent=relay", "--request-context=" + path];
 const host = contextClient([{ stdout: JSON.stringify(negotiatedStartStatus(raw.target_identity, tokens)) }, { stdout: JSON.stringify(raw) }]);
 let pending: NativeReviewConsentRequiredError | undefined;
 try { await host.client.start({ cwd: "/repo", requestContextPath: path }); } catch (error) { assert.ok(error instanceof NativeReviewConsentRequiredError); pending = error; }
 assert.ok(pending);
 assert.equal(pending.requestContextPath, path);
 for (const mutation of ["missing", "changed", "duplicate"]) {
  const copy = requestContextConsent(path);
  copy.choices[0].invocation = mutation === "missing" ? copy.choices[0].invocation.replace(" --request-context '" + path + "'", "")
   : mutation === "changed" ? copy.choices[0].invocation.replace(path, "/other.md")
   : copy.choices[0].invocation.replace(" --consent ", " --request-context '/other.md' --consent ");
  const queue = queuedAdapter([]);
  await assert.rejects(client(queue.adapter).answerConsent({ cwd: "/repo", consent: decodeReviewConsentV3(copy, "pi"), answer: "granted", requestContextPath: path }), /context/);
  assert.equal(queue.calls.length, 0);
 }
 const queue = queuedAdapter([{ stdout: JSON.stringify(reviewingStartV4(raw.target_identity)) }]);
 assert.equal((await client(queue.adapter).answerConsent({ cwd: "/repo", consent: pending.consent, answer: "granted", requestContextPath: path } as any)).kind, "started");
 assert.ok(queue.calls[0].arguments.includes(path));
});

test("START refuses consent choices that lose the requested context before presenting consent", async () => {
 const path = "/repo/spec.md";
 const raw = requestContextConsent(path);
 raw.choices[1].invocation = raw.choices[1].invocation.replace(" --request-context '" + path + "'", "");
 const tokens = ["--contract=gentle-ai.review-integration/v2", "--cwd=/repo", "--target=" + raw.target_identity, "--projection=workspace", "--agent=pi", "--consent=relay", "--request-context=" + path];
 const host = contextClient([{ stdout: JSON.stringify(negotiatedStartStatus(raw.target_identity, tokens)) }, { stdout: JSON.stringify(raw) }]);
 await assert.rejects(host.client.start({ cwd: "/repo", requestContextPath: path }), /context/);
 assert.equal(host.calls.length, 3);
});
