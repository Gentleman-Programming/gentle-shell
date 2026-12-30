import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PROVIDER_CONTRACT_LOCK_FILE, PROVIDER_CONTRACT_MIRROR_ROOT } from "../scripts/mirror-provider-contract.mjs";
import {
	REVIEW_HOST_RELAY_FAILURE,
	ReviewHostRelayError,
	runReviewHostRelaySlot,
	type ReviewHostRelayRequest,
} from "../lib/review-host-relay.ts";

test("the installed Pi contract explains how to acknowledge a bound reviewer forecast", () => {
	const root = join(import.meta.dirname, "..", PROVIDER_CONTRACT_MIRROR_ROOT);
	const lock = JSON.parse(readFileSync(join(root, PROVIDER_CONTRACT_LOCK_FILE), "utf8"));
	const pi = readFileSync(join(root, `v${lock.contract_semver}`, "bundle", "orchestration", "pi.md"), "utf8");
	const guidance = pi.replace(/\s+/g, " ");
	assert.ok(guidance.includes(
		"then resubmit the same exact binding with `reviewerRunAcknowledged: true` without waiting for an answer. " +
		"If issued, set `reviewerForecastId` to the current `cost_forecast.forecast_id`; " +
		"omit `reviewerForecastId` when no ID is issued.",
	), "Pi must acknowledge the same binding, relay the current forecast ID only if issued, and omit it otherwise");
});

// The relay's first argument is "review": use that as the Node entrypoint
// instead of relying on Unix shebang execution on Windows.
const FAKE_CLI = `
const fs = require("node:fs");
const stage = process.argv.includes("--materialize=true") ? "materialize" : "submit";
if (process.env.TRACE_RELAY) fs.appendFileSync("trace", stage + ";");
if (stage === "submit") fs.writeFileSync("submitted", process.argv.at(-1).slice("--input=".length));
if (stage === process.env.FLOOD_STAGE) {
	process[process.env.FLOOD_STREAM].write(Buffer.alloc(Number(process.env.FLOOD_BYTES), 0xff));
}
if (stage !== process.env.FLOOD_STAGE || process.env.FLOOD_STREAM === "stderr") {
	process.stdout.write(stage === "materialize" ? "prompt" : "accepted");
}
`;

function request(t: test.TestContext, stage: string, stream: string, bytes: number): ReviewHostRelayRequest {
	const targetCwd = mkdtempSync(join(tmpdir(), "relay-bounds-"));
	t.after(() => rmSync(targetCwd, { recursive: true, force: true }));
	writeFileSync(join(targetCwd, "review"), FAKE_CLI);
	return {
		targetCwd,
		gentleAiExecutable: process.execPath,
		environment: { ...process.env, FLOOD_STAGE: stage, FLOOD_STREAM: stream, FLOOD_BYTES: String(bytes) },
		captureArgumentTokens: ["--materialize=true"],
		submission: {
			operationToken: "capture-result",
			argumentTokens: ["--input={{value}}"],
			values: [{ slot: "reviewer_result", domain: "artifact_path_or_stdin", substitutionLocation: 0 }],
		},
		reviewerRegistry: {
			find: () => ({ id: "gpt-5", provider: "openai", reasoning: true }) as never,
			getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test" }),
		},
		selection: "openai/gpt-5",
		routingKey: "review-reliability",
	};
}

test("a fully blocked relay reports the reasons and resets without starting or submitting", async t => {
	const { sharedCooldown } = await import("../lib/model-fallback-policy.ts");
	const base = request(t, "none", "stdout", 0);
	const now = Date.now();
	sharedCooldown().markModelUntil("spent/main", now + 60_000);
	sharedCooldown().mark("spent/backup", "rate_limit", now);
	let authCalls = 0;
	await assert.rejects(runReviewHostRelaySlot({
		...base, selection: "spent/main", fallbacks: [{ model: "spent/backup" }],
		reviewerRegistry: { ...base.reviewerRegistry!, find: (provider, id) => ({ provider, id }) as never,
			getApiKeyAndHeaders: async () => { authCalls++; return { ok: false, error: "unexpected auth" }; } },
	}), error => {
		assert.ok(error instanceof ReviewHostRelayError);
		assert.deepEqual(error.reviewerEvidence?.fallbackTried, [], error.message);
		assert.deepEqual(error.reviewerEvidence?.fallbackSkipped, [
			{ model: "spent/main", reason: "quota", resetAt: now + 60_000 },
			{ model: "spent/backup", reason: "rate_limit", resetAt: now + 120_000 },
		]);
		return true;
	});
	assert.equal(authCalls, 0);
	assert.equal(existsSync(join(base.targetCwd!, "submitted")), false);
});

const LIMIT = 16 * 1024 * 1024;

test("a prompt exactly at the byte limit reaches the reviewer intact", async (t) => {
	const result = await runReviewHostRelaySlot(request(t, "materialize", "stdout", LIMIT), async ({ prompt }) => {
		assert.equal(prompt.length, LIMIT);
		assert.equal(prompt.at(-1), 0xff);
		return { kind: "text", text: "result", reviewerModel: "openai/gpt-5" };
	});
	assert.equal(result.submission, "accepted");
});

for (const stage of ["materialize", "submit"]) {
	for (const stream of ["stdout", "stderr"]) {
		test(`relay rejects oversized ${stage} ${stream} without accepting partial output`, async (t) => {
			const input = request(t, stage, stream, LIMIT + 1);
			let reviews = 0;
			await assert.rejects(runReviewHostRelaySlot(input, async () => {
				reviews++;
				return { kind: "text", text: "result", reviewerModel: "openai/gpt-5" };
			}), (error) => {
				assert.ok(error instanceof ReviewHostRelayError);
				assert.equal(error.stage, stage);
				assert.equal(error.kind, stage === "submit" ? REVIEW_HOST_RELAY_FAILURE.SUBMISSION_REFUSED : REVIEW_HOST_RELAY_FAILURE.MATERIALIZE_FAILED);
				assert.match(error.message, new RegExp(stream + " exceeded .*byte"));
				assert.equal(error.stderr, "");
				assert.equal(error.mutationOutcome, stage === "submit" ? "unknown" : "none");
				return true;
			});
			assert.equal(reviews, stage === "submit" ? 1 : 0);
			const marker = join(input.targetCwd!, "submitted");
			if (stage === "submit") assert.equal(existsSync(readFileSync(marker, "utf8")), false);
			else assert.equal(existsSync(marker), false);
		});
	}
}

test("a bound reviewer uses only its own explicit chain between materialization and submission", async t => {
	const { __testing } = await import("../extensions/gentle-ai.ts");
	const { bindSessionProfile, clearSessionProfileBinding } = await import("../lib/session-profile-binding.ts");
	const { emptyFallbacksFile, fallbacksFilePath, writeFallbacksFile } = await import("../lib/model-fallback-store.ts");
	const base = request(t, "none", "stdout", 0);
	const root = base.targetCwd!;
	const previous = process.env.GENTLE_PI_CONFIG_HOME;
	process.env.GENTLE_PI_CONFIG_HOME = root;
	t.after(() => {
		clearSessionProfileBinding("profile-relay");
		if (previous === undefined) delete process.env.GENTLE_PI_CONFIG_HOME;
		else process.env.GENTLE_PI_CONFIG_HOME = previous;
	});
	writeFallbacksFile(fallbacksFilePath(root), { ...emptyFallbacksFile(), profiles: {
		owner: { "*": [{ model: "ambient/default" }], "review-reliability": [{ model: "next/model" }] },
		other: { "review-reliability": [{ model: "foreign/model" }] },
	} });
	bindSessionProfile("profile-relay", "owner", {
		"review-reliability": { model: "first/model" }, "review-risk": { model: "first/other" },
	});
	__testing.freezeReviewerFallbacks("profile-relay");
	writeFallbacksFile(fallbacksFilePath(root), { ...emptyFallbacksFile(), profiles: {
		owner: { "review-reliability": [{ model: "replacement/model" }] },
	} });
	// A successful authority read republishes the bound record before capture.
	bindSessionProfile("profile-relay", "owner", {
		"review-reliability": { model: "first/model" }, "review-risk": { model: "first/other" },
	}, { origin: "user" });
	const routing = __testing.readReviewerRouting(root, "profile-relay");
	const select = (lens: string) => __testing.reviewHostRelaySelection(lens, routing.config, routing.source, routing.fallbacks);
	assert.equal(select("risk").fallbacks, undefined);
	const forecast = (acknowledged: boolean, binding: string, id?: string) => __testing.reviewerRunPlan(
		[{ lens: "reliability" }, { lens: "risk" }], routing, acknowledged, [root, binding], id);
	const first = forecast(false, "bound");
	assert.equal(first.modelRuns, 3);
	assert.deepEqual(select("reliability").fallbacks, [{ model: "next/model" }]);
	const replacement = forecast(true, "bound");
	assert.equal(replacement.authorized, false);
	assert.match(replacement.next_action!, /reviewerRunAcknowledged: true/);
	assert.ok(replacement.next_action!.includes(`reviewerForecastId: "${replacement.forecastId}"`));
	assert.equal(forecast(true, "other", first.forecastId).authorized, false);
	const newer = forecast(false, "bound");
	assert.equal(forecast(true, "bound", first.forecastId).authorized, false, "a delayed acknowledgement cannot consume another forecast");
	assert.equal(forecast(true, "bound", newer.forecastId).authorized, true);
	assert.equal(forecast(true, "bound", newer.forecastId).authorized, false, "a previous forecast is not reusable");
	const attempts: string[] = [];
	const result = await runReviewHostRelaySlot({
		...base, ...select("reliability"), environment: { ...base.environment, TRACE_RELAY: "1" },
		reviewerRegistry: {
			...base.reviewerRegistry!,
			find: (provider, id) => ({ provider, id }) as never,
			getProvider: provider => ({
				streamSimple: () => {
					attempts.push(provider);
					return { result: async () => (provider === "first" ?
						{ stopReason: "error", content: [], errorMessage: "usage limit reached" } :
						{ stopReason: "stop", content: [{ type: "text", text: "verdict" }] }) as never };
				},
			}),
		},
	});
	assert.equal(result.reviewerEvidence?.reviewerModel, "next/model");
	assert.deepEqual(attempts, ["first", "next"]);
	assert.equal(readFileSync(join(root, "trace"), "utf8"), "materialize;submit;");
	clearSessionProfileBinding("profile-relay");
	bindSessionProfile("profile-relay", "owner", { "review-reliability": { model: "first/model" } }, { origin: "user" });
	const replay = __testing.readReviewerRouting(root, "profile-relay");
	assert.equal(replay.fallbacks, undefined, "replayed routing cannot prove chain ownership");
	const reduced = __testing.reviewerRunPlan([{ lens: "reliability" }], replay, true, [root, "bound"], first.forecastId);
	assert.equal(reduced.authorized, false);
	assert.match(reduced.next_action!, /omit reviewerForecastId/);
});

test("concurrent bindings keep their own forecast and never authorize a different primary", async () => {
	const { __testing } = await import("../extensions/gentle-ai.ts");
	const slots = [{ lens: "risk" }];
	const plan = (binding: string, model: string, id?: string, extra = true) => __testing.reviewerRunPlan(slots, {
		config: { "review-risk": { model } }, source: "profile",
		...(extra ? { fallbacks: { "review-risk": [{ model: "backup/model" }] } } : {}),
	}, id !== undefined, ["concurrent", binding], id);
	const [a, b] = await Promise.all(["a", "b"].map(async key => plan(key, "first/model")));
	assert.ok(a.forecastId && b.forecastId);
	assert.equal(plan("b", "first/model", a.forecastId).authorized, false);
	const changed = plan("a", "new/model", a.forecastId);
	assert.equal(changed.authorized, false);
	assert.notEqual(changed.forecastId, a.forecastId);
	assert.equal(plan("b", "first/model", b.forecastId).authorized, true);
	const reduced = plan("a", "different/model", changed.forecastId, false);
	assert.equal(reduced.authorized, false);
	assert.match(reduced.next_action!, /omit reviewerForecastId/);
});
