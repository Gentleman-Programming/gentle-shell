import assert from "node:assert/strict";
import test from "node:test";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { runInProcessReviewer, type InProcessReviewerRequest } from "../lib/inprocess-reviewer.ts";

import { sharedCooldown } from "../lib/model-fallback-policy.ts";

const quota = { stopReason: "error" as const, errorMessage: "five_hour limit", content: [] };
async function review(name: string, failure: Partial<AssistantMessage> = quota, partial = false, chain = true, now = Date.now()) {
	const selection = `primary/${name}`;
	const backup = `backup/${name}`;
	const calls: string[] = [], signals: AbortSignal[] = [];
	const request: InProcessReviewerRequest = {
		selection, prompt: Buffer.from("frozen"), timeoutMs: 3000, routingKey: "review-risk",
		...(chain ? { fallbacks: [{ model: selection }, { model: backup, thinking: "low" as const }] } : {}),
	};
	const outcome = await runInProcessReviewer(request, {
		now: () => now,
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

test("a bridge login diagnostic alone never replays the reviewer prompt", async () => {
	const login = { ...quota, errorMessage: "Antigravity login missing or expired. Run `agy acp --login` in a terminal, then retry this turn." };
	for (const provider of [undefined, "antigravity"]) {
		const { calls, outcome } = await review("login", { ...login, provider });
		assert.deepEqual(calls, ["primary/login"]);
		assert.equal(outcome.kind, "refused");
	}
	const confirmed = await review("confirmed", { ...login, rawStopReason: "401" });
	assert.deepEqual(confirmed.calls, ["primary/confirmed", "backup/confirmed"]);
});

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

test("another agent's timeout cannot reroute a reviewer or suppress all attempts", async () => {
	const shared = sharedCooldown();
	for (const provider of ["primary", "backup"]) shared.mark(provider + "/slow", "timeout", 1000);
	const { calls } = await review("slow", quota, false, true, 1001);
	assert.deepEqual(calls, ["primary/slow", "backup/slow"]);
	assert.equal(shared.reason("primary/slow", 1001), "timeout");
	assert.equal(shared.reason("backup/slow", 1001), "timeout");
});

test("confirmed limits survive transient errors, expire exactly and do not change single-shot runs", async () => {
	const shared = sharedCooldown();
	for (const reason of ["auth", "quota", "rate_limit"] as const) {
		shared.mark("primary/" + reason, reason, 1000);
		shared.mark("primary/" + reason, "timeout", 1100);
		const { calls, outcome } = await review(reason, quota, false, true, 1200);
		assert.deepEqual(calls, ["backup/" + reason]);
		assert.deepEqual(outcome.evidence?.fallbackSkipped, [{ model: "primary/" + reason, reason, resetAt: reason === "rate_limit" ? 121000 : 1801000 }]);
		assert.deepEqual((await review(reason, quota, false, false, 1200)).calls, ["primary/" + reason]);
	}
	shared.markModelUntil("backup/last", 5000);
	const { outcome } = await review("last", quota, false, true, 1000);
	assert.deepEqual(outcome.evidence?.fallbackSkipped, [{ model: "backup/last", reason: "quota", resetAt: 5000 }]);
	assert.deepEqual((await review("rate_limit", quota, false, true, 121000)).calls, ["primary/rate_limit", "backup/rate_limit"]);
});

test("provider and model windows block even over a longer timeout, with actionable zero-call evidence", async () => {
	const shared = sharedCooldown();
	shared.mark("primary/window", "timeout", 1000);
	shared.markProvider("primary", 3000);
	shared.mark("backup/window", "network", 1000);
	shared.markModelUntil("backup/window", 2000);
	const { calls, outcome } = await review("window", quota, false, true, 1999);
	assert.deepEqual(calls, []);
	assert.equal(outcome.kind, "refused");
	assert.deepEqual(outcome.evidence?.fallbackTried, []);
	assert.deepEqual(outcome.evidence?.fallbackSkipped, [
		{ model: "primary/window", reason: "quota", resetAt: 3000 },
		{ model: "backup/window", reason: "quota", resetAt: 2000 },
	]);
	assert.deepEqual((await review("window", quota, false, true, 2000)).calls, ["backup/window"]);
	assert.deepEqual((await review("window", quota, false, true, 3000)).calls, ["primary/window", "backup/window"]);
});

test("a usage block cannot bypass a missing primary model", async () => {
	const selection = "primary/missing";
	sharedCooldown().markModelUntil(selection, 2000);
	const lookups: string[] = [];
	const outcome = await runInProcessReviewer({
		selection, prompt: Buffer.from("frozen"), timeoutMs: 3000, routingKey: "review-risk",
		fallbacks: [{ model: "backup/available" }],
	}, {
		now: () => 1000,
		registry: {
			find(provider, id) {
				lookups.push(`${provider}/${id}`);
				return provider === "primary" ? undefined : { provider, id } as Model<Api>;
			},
			getApiKeyAndHeaders: async () => assert.fail("unexpected authentication"),
		},
		complete: async () => assert.fail("unexpected dispatch"),
	});
	assert.deepEqual(lookups, [selection]);
	assert.equal(outcome.kind, "refused");
	assert.equal(outcome.code, "model-not-found");
	assert.deepEqual(outcome.evidence?.fallbackTried, []);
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

for (const amount of [
	"500 requests per day", "(500 requests per day)", "(400 credits)", "(500 messages per day)",
	"( 500 messages per day)", "received 500 requests in the last minute", "upstream returned 500 tokens",
	"(500 error-free requests per day)", "(500 requests before failure)", "(500 failure reports)",
	"upstream returned 500 messages per day", "received 500 operations per minute",
	"received 500 requests in the last 60 seconds", "received 500 requests per 10 minutes",
	"received 500 requests in the last 1.5 hours",
]) {
	test(`a quota amount is not an HTTP server status: ${amount}`, async () => {
		const result = await review("allowance", { ...quota, errorMessage: `Quota exceeded: ${amount}` });
		assert.deepEqual(result.calls, ["primary/allowance", "backup/allowance"]);
		assert.equal(result.outcome.kind, "text");
	});
}

test("provider quota and 429 fixtures still advance an explicit chain", async () => {
	for (const errorMessage of [
		'429 {"type":"error","error":{"type":"rate_limit_error"}}',
		"429 You exceeded your current quota (insufficient_quota)",
		"429 insufficient_quota: monthly usage limit reached",
		"429 rate limit exceeded",
		"429 Too many concurrent connections",
		"Rate limit exceeded: maximum concurrent connections reached",
	]) {
		assert.deepEqual((await review("limited", { ...quota, errorMessage })).calls, ["primary/limited", "backup/limited"], errorMessage);
	}
});

for (const [name, failure] of Object.entries({
	eof: { errorMessage: "429 Too many concurrent connections: unexpected EOF while reading response body" },
	incompleteRate: { errorMessage: "429 rate limit exceeded: unexpected EOF while reading response body" },
	incompleteBody: { errorMessage: "Quota exceeded: incomplete response body" },
	messageStatus: { errorMessage: "Quota exceeded: upstream returned 503 messages: gateway failure" },
	statusDuration: { errorMessage: "Quota exceeded: upstream returned 503 error in the last 60 seconds" },
	statusRate: { errorMessage: "Quota exceeded: upstream returned 503 failures per minute" },
	longMessage: { errorMessage: "Quota exceeded: " + "x".repeat(4096) + " HTTP 503" },
	longReason: { rawStopReason: "quota " + "x".repeat(4096) + " HTTP 503" },
	excessCodes: { diagnostics: [...Array(8).fill({ error: { code: "quota" } }), { error: { code: 503 } }] },
	closed: { errorMessage: "429 Too many concurrent connections: peer closed without sending complete message body" },
	disconnected: { errorMessage: "429 Too many concurrent connections: remote disconnected without response" },
	countOnly: { errorMessage: "Too many concurrent connections" },
	connection: { errorMessage: "429 Too many concurrent connections: connection reset" },
	network: { errorMessage: "Quota exceeded: network failure" },
	service: { errorMessage: "429 rate limit service unavailable" },
	spacedStatus: { errorMessage: "Authentication failed: status  code 503" },
	connect: { errorMessage: "Authentication failed: upstream connect error" },
	resetStream: { errorMessage: "Authentication failed: HTTP/2 stream reset" },
	transport: { errorMessage: "Authentication failed: transport failure" },
	upstream: { errorMessage: "Quota exceeded: upstream returned 503" },
	parenthesized: { errorMessage: "Quota exceeded (503)" },
	parenthesizedError: { errorMessage: "Quota exceeded (500 error)" },
	parenthesizedFailure: { errorMessage: "Quota exceeded (502 failure)" },
	proxyError: { errorMessage: "Authentication failed (502 Proxy Error)" },
	upstreamProxyError: { errorMessage: "Quota exceeded: upstream returned 502 Proxy Error" },
	proxyDetail: { errorMessage: "Authentication failed (502 Proxy Error, upstream rejected)" },
	standardDetail: { errorMessage: "Quota exceeded (501 Not Implemented: unsupported operation)" },
	nestedReason: { errorMessage: "Authentication failed (503: upstream rejected (edge))" },
	truncatedReason: { errorMessage: "Authentication failed (503: upstream rejected" },
	notImplemented: { errorMessage: "Quota exceeded (501 Not Implemented)" },
	notFound: { errorMessage: "Authentication failed (404 Not Found)" },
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
