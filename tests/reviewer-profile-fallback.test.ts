import assert from "node:assert/strict";
import test from "node:test";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { runInProcessReviewer, type InProcessReviewerRequest } from "../lib/inprocess-reviewer.ts";

import { sharedCooldown } from "../lib/model-fallback-policy.ts";

const quota = { stopReason: "error" as const, errorMessage: "five_hour limit", content: [] };
async function review(name: string, failure: Partial<AssistantMessage> = quota, partial = false, chain = true) {
	const selection = `primary/${name}`;
	const backup = `backup/${name}`;
	const calls: string[] = [], signals: AbortSignal[] = [];
	const request: InProcessReviewerRequest = {
		selection, prompt: Buffer.from("frozen"), timeoutMs: 3000, routingKey: "review-risk",
		...(chain ? { fallbacks: [{ model: selection }, { model: backup, thinking: "low" as const }] } : {}),
	};
	const outcome = await runInProcessReviewer(request, {
		registry: {
			find: (provider, id) => ({ provider, id, reasoning: true }) as Model<Api>,
			getApiKeyAndHeaders: async model => ({ ok: true, apiKey: model.provider }),
			getProvider: provider => ({
				streamSimple(model, context, options) {
					assert.equal(options?.apiKey, provider);
					assert.deepEqual(context.messages[0]?.content, [{ type: "text", text: "frozen" }]);
					if (provider === "backup") assert.equal(options?.reasoning, "low");
					signals.push(options!.signal!);
					calls.push(`${provider}/${model.id}`);
					return {
						async *[Symbol.asyncIterator]() {
							if (partial) yield { type: "thinking_delta", delta: "partial" } as never;
						},
						result: async () => (provider === "primary" || name === "spent" ? failure :
							{ stopReason: "stop", content: [{ type: "text", text: "accepted" }] }) as AssistantMessage,
					};
				},
			}),
		},
		complete: async () => assert.fail("must use the registered provider"),
	});
	return { calls, signals, outcome };
}

test("a quota refusal switches once with the same frozen prompt and deadline", async () => {
	const { calls, signals, outcome } = await review("lens");
	assert.deepEqual(calls, ["primary/lens", "backup/lens"]);
	assert.equal(signals[0], signals[1]);
	assert.equal(outcome.kind, "text");
	assert.equal(outcome.reviewerModel, "backup/lens");
	assert.equal(outcome.evidence?.reviewerModel, "backup/lens");
	assert.deepEqual(outcome.evidence?.fallbackTried, calls);
	assert.equal(sharedCooldown().available("primary/lens", Date.now()), true, "a reviewer cannot cool unrelated agents");
	assert.deepEqual((await review("lens")).calls, calls, "the next capture starts fresh");
	sharedCooldown().markModelUntil("primary/cooled", Date.now() + 60_000);
	assert.deepEqual((await review("cooled")).calls, ["backup/cooled"], "honor existing cooldowns");
});

test("an exhausted chain names each attempted model without retrying the primary", async () => {
	const { calls, outcome } = await review("spent", { ...quota, errorMessage: "usage limit reached" });
	assert.equal(outcome.kind, "refused");
	assert.deepEqual(calls, ["primary/spent", "backup/spent"]);
	assert.deepEqual(outcome.evidence?.fallbackTried, calls);
});

test("request, ambiguous transport, partial stream and unconfigured failures stay single-shot", async () => {
	for (const errorMessage of ["invalid_request", "context_length", "network", "timeout", "unknown"]) {
		const { calls, outcome } = await review(errorMessage, { ...quota, errorMessage });
		assert.equal(outcome.kind, "refused");
		assert.equal(calls.length, 1);
	}
	assert.deepEqual((await review("partial", quota, true)).calls, ["primary/partial"]);
	for (const [id, failure] of Object.entries({
		gateway: { ...quota, errorMessage: "HTTP 502 Bad Gateway" },
		reset: { ...quota, errorMessage: "HTTP 503 upstream connect error or disconnect/reset before headers. reset reason: remote reset" },
		mixed: { ...quota, rawStopReason: "invalid_request", errorMessage: "quota" },
		disconnected: { ...quota, rawStopReason: "network_error", errorMessage: "quota" },
		content: { ...quota, content: [{ type: "text" as const, text: "partial" }] },
		usage: { ...quota, usage: { output: 1 } as AssistantMessage["usage"] },
	})) {
		assert.deepEqual((await review(id, failure)).calls, [`primary/${id}`]);
	}
	const plain = await review("plain", quota, false, false);
	assert.deepEqual(plain.calls, ["primary/plain"]);
	assert.equal(plain.outcome.evidence?.fallbackTried, undefined);
});

for (const amount of ["500 requests per day", "received 500 requests in the last minute", "upstream returned 500 tokens"]) {
	test(`a quota amount is not an HTTP server status: ${amount}`, async () => {
		const result = await review("allowance", { ...quota, errorMessage: `Quota exceeded: ${amount}` });
		assert.deepEqual(result.calls, ["primary/allowance", "backup/allowance"]);
		assert.equal(result.outcome.kind, "text");
	});
}

for (const [name, failure] of Object.entries({
	spacedStatus: { errorMessage: "Authentication failed: status  code 503" },
	connect: { errorMessage: "Authentication failed: upstream connect error" },
	resetStream: { errorMessage: "Authentication failed: HTTP/2 stream reset" },
	transport: { errorMessage: "Authentication failed: transport failure" },
	upstream: { errorMessage: "Quota exceeded: upstream returned 503" },
	internal: { errorMessage: "Quota exceeded, internal error" },
	authServer: { errorMessage: "Internal server error in authentication service" },
	badGateway: { errorMessage: "Authentication failed: Bad Gateway" },
	dns: { errorMessage: "Quota service: EAI_AGAIN" },
	serverCode: { rawStopReason: "authentication_server_error", errorMessage: "Authentication failed" },
	statusCode: { diagnostics: [{ error: { code: "quota_internal_error" } }] },
	conflict: { rawStopReason: "invalid_request", diagnostics: [{ error: { code: "quota" } }] },
	outage: { errorMessage: "HTTP 503 Authentication service unavailable" },
	unavailable: { errorMessage: "Authentication service unavailable" },
	badQuota: { errorMessage: "HTTP 400: Invalid value for quota_project" },
	conflictingCodes: { diagnostics: [{ error: { code: "quota" } }, { error: { code: 503 } }] },
})) {
	test(`a conflicting refusal stays single-shot: ${name}`, async () => {
		const result = await review(name, { ...quota, ...failure } as Partial<AssistantMessage>);
		assert.deepEqual(result.calls, [`primary/${name}`]);
		assert.equal(result.outcome.kind, "refused");
	});
}
