import assert from "node:assert/strict";
import test from "node:test";
import { TERMINAL_ERROR_CATEGORY as C } from "../lib/agents-protocol.ts";
import { COOLDOWN_MS, ModelCooldown, pickModel, sharedCooldown, shouldFallBack, syncUsageCooldown } from "../lib/model-fallback-policy.ts";

test("only quota, auth and spent transient errors move a run to its next model", () => {
	for (const category of [C.QUOTA, C.AUTH, C.RATE_LIMIT, C.PROVIDER_UNAVAILABLE, C.TIMEOUT, C.NETWORK]) assert.equal(shouldFallBack(category), true, category);
	for (const category of [C.CONTEXT_LENGTH, C.INVALID_REQUEST, C.UNAVAILABLE, undefined]) assert.equal(shouldFallBack(category), false, String(category));
});

test("a model that ran out cools down for every agent; exhausted limits wait longer than transient ones", () => {
	const cooldown = new ModelCooldown();
	cooldown.mark("anthropic/opus", C.QUOTA, 1_000);
	cooldown.mark("openai/gpt", C.RATE_LIMIT, 1_000);
	assert.equal(cooldown.available("anthropic/opus", 1_000 + COOLDOWN_MS.exhausted - 1), false);
	assert.equal(cooldown.available("anthropic/opus", 1_000 + COOLDOWN_MS.exhausted), true);
	assert.equal(cooldown.available("openai/gpt", 1_000 + COOLDOWN_MS.transient), true);
	assert.ok(COOLDOWN_MS.exhausted > COOLDOWN_MS.transient);
	assert.equal(cooldown.available("never/marked", 0), true);
	cooldown.mark("anthropic/opus", C.CONTEXT_LENGTH, 99_999_999);
	assert.equal(cooldown.available("anthropic/opus", 1_000 + COOLDOWN_MS.exhausted), true, "errors that never fall back never cool a model down");
	assert.equal(sharedCooldown(), sharedCooldown(), "one registry per process, shared by the shell and the agents");
});

test("pickModel keeps the primary while it works, then walks the chain skipping tried and cooled models", () => {
	const cooldown = new ModelCooldown();
	const chain = [{ model: "openai/gpt-5.5", thinking: "high" as const }, { model: "qwen/qwen3.8" }];
	assert.deepEqual(pickModel("anthropic/opus", chain, { cooldown, now: 0 }), { model: "anthropic/opus", fallback: false });
	cooldown.mark("anthropic/opus", C.QUOTA, 0);
	assert.deepEqual(pickModel("anthropic/opus", chain, { cooldown, now: 1 }), { model: "openai/gpt-5.5", thinking: "high", fallback: true }, "a cooled primary starts on the first fallback");
	assert.deepEqual(pickModel("anthropic/opus", chain, { cooldown, now: 1, tried: new Set(["openai/gpt-5.5"]) }), { model: "qwen/qwen3.8", fallback: true });
	cooldown.mark("qwen/qwen3.8", C.NETWORK, 1);
	assert.equal(pickModel("anthropic/opus", chain, { cooldown, now: 2, tried: new Set(["openai/gpt-5.5"]) }), undefined, "nothing left");
	assert.deepEqual(pickModel(undefined, chain, { cooldown: new ModelCooldown(), now: 0 }), { model: undefined, fallback: false }, "an inheriting agent keeps inheriting while it works");
	assert.deepEqual(pickModel("anthropic/opus", chain, { cooldown: new ModelCooldown(), now: 0, tried: new Set(["anthropic/opus"]) }), { model: "openai/gpt-5.5", thinking: "high", fallback: true }, "a primary that just failed is tried");
});

test("a full /gentle:usage window cools a whole provider until it resets, and a later fetch with room releases it", () => {
	const cooldown = new ModelCooldown();
	const window = (usedPercent: number, resetAt: number | null) => ({ label: "5h", usedPercent, windowSeconds: 18_000, resetAt });
	syncUsageCooldown({ provider: "anthropic", limits: [{ name: "plan", limitReached: false, windows: [window(100, 50_000), window(40, 90_000)] }] }, cooldown, 1_000);
	assert.equal(cooldown.available("anthropic/claude-opus-5-5", 49_999), false, "every model of the provider waits");
	assert.equal(cooldown.reason("anthropic/claude-sonnet-5-5", 2_000), C.QUOTA);
	assert.equal(cooldown.available("anthropic/claude-opus-5-5", 50_000), true, "until the full window resets");
	assert.equal(cooldown.available("openai/gpt-5.5", 2_000), true, "other providers are untouched");
	syncUsageCooldown({ provider: "openai", limits: [{ name: "plan", limitReached: true, windows: [window(80, null)] }] }, cooldown, 1_000);
	assert.equal(cooldown.available("openai/gpt-5.5", 1_000 + COOLDOWN_MS.exhausted - 1), false, "a reached limit without a reset time waits the usual time");
	syncUsageCooldown({ provider: "openai", limits: [{ name: "plan", limitReached: false, windows: [window(10, null)] }] }, cooldown, 2_000);
	assert.equal(cooldown.available("openai/gpt-5.5", 2_000), true, "room again releases the provider");
	cooldown.mark("openai/gpt-5.5", C.QUOTA, 2_000);
	syncUsageCooldown({ provider: "openai", limits: [] }, cooldown, 3_000);
	assert.equal(cooldown.available("openai/gpt-5.5", 3_000), false, "usage never clears a model's own failure");
});

test("a provider that reports one limit per model only cools the exhausted model; the provider waits only when every limit is spent", () => {
	const cooldown = new ModelCooldown();
	const limit = (name: string, usedPercent: number, reached: boolean, resetAt: number | null) => ({ name, limitReached: reached, windows: [{ usedPercent, resetAt }] });
	syncUsageCooldown({ provider: "acme", limits: [limit("model-a", 100, true, 90_000), limit("model-b", 10, false, 90_000)] }, cooldown, 1_000);
	assert.equal(cooldown.available("acme/model-a", 2_000), false, "the spent model waits");
	assert.equal(cooldown.available("acme/model-b", 2_000), true, "its siblings keep working");
	assert.equal(cooldown.available("acme/model-a", 90_000), true, "until its own window resets");
	syncUsageCooldown({ provider: "acme", limits: [limit("model-a", 100, true, 50_000), limit("model-b", 100, true, 60_000)] }, cooldown, 1_000);
	assert.equal(cooldown.available("acme/other", 49_999), false, "every limit spent: the whole provider waits");
	assert.equal(cooldown.available("acme/other", 50_000), true, "until the earliest reset");
});

test("NaN's per-model quota snapshot is advisory and never cools a NaN model or the provider", () => {
	const cooldown = new ModelCooldown();
	const limit = (name: string, resetAt: number) => ({ name, limitReached: true, windows: [{ usedPercent: 100, resetAt }] });
	syncUsageCooldown({ provider: "nan", limits: [limit("glm5.3", 90_000), limit("deepseek-v4-flash", 90_000)] }, cooldown, 1_000);
	assert.equal(cooldown.available("nan/glm5.3", 2_000), true, "a spent quota row blocks nothing");
	assert.equal(cooldown.available("nan/deepseek-v4-flash", 2_000), true, "every row spent still blocks no NaN model");
	cooldown.mark("nan/glm5.3", C.QUOTA, 2_000);
	syncUsageCooldown({ provider: "nan", limits: [] }, cooldown, 3_000);
	assert.equal(cooldown.available("nan/glm5.3", 3_000), false, "a real quota error from NaN still cools the model");
});

test("a full window whose reset already passed is a stale reading and blocks nothing", () => {
	const cooldown = new ModelCooldown();
	syncUsageCooldown({ provider: "anthropic", limits: [{ name: "plan", limitReached: false, windows: [{ usedPercent: 100, resetAt: 500 }] }] }, cooldown, 1_000);
	assert.equal(cooldown.available("anthropic/claude-opus-5-5", 1_000), true);
});

test("a spent provider-wide limit (Codex's main one) skips every model; an extra limit's display name is matched as a model id", () => {
	const cooldown = new ModelCooldown();
	const window = (usedPercent: number, resetAt: number | null) => ({ usedPercent, resetAt });
	syncUsageCooldown({ provider: "openai-codex", limits: [{ name: "codex", scope: "provider", limitReached: true, windows: [window(100, 80_000)] }, { name: "codex_spark", limitReached: false, windows: [window(10, 80_000)] }] }, cooldown, 1_000);
	assert.equal(cooldown.available("openai-codex/gpt-5.5", 2_000), false, "the main limit holds every model");
	assert.equal(cooldown.available("openai-codex/gpt-5.5", 80_000), true);
	const extras = new ModelCooldown();
	syncUsageCooldown({ provider: "openai-codex", limits: [{ name: "codex", scope: "provider", limitReached: false, windows: [window(40, 80_000)] }, { name: "GPT-5.3 Codex_Spark", limitReached: true, windows: [window(100, 90_000)] }] }, extras, 1_000);
	assert.equal(extras.available("openai-codex/gpt-5.3-codex-spark", 2_000), false, "display names are matched in id form");
	assert.equal(extras.available("openai-codex/gpt-5.5", 2_000), true);
});

test("a fresh reading whose provider-wide limit has room releases the provider wait even while one model's own limit is spent", () => {
	const cooldown = new ModelCooldown();
	const window = (usedPercent: number, resetAt: number | null) => ({ usedPercent, resetAt });
	syncUsageCooldown({ provider: "openai-codex", limits: [{ name: "codex", scope: "provider", limitReached: true, windows: [window(100, 80_000)] }, { name: "codex_spark", limitReached: false, windows: [window(10, 80_000)] }] }, cooldown, 1_000, { fetched: true });
	assert.equal(cooldown.available("openai-codex/gpt-5.5", 2_000), false, "the main limit is spent: every model waits");
	syncUsageCooldown({ provider: "openai-codex", limits: [{ name: "codex", scope: "provider", limitReached: false, windows: [window(10, 80_000)] }, { name: "codex_spark", limitReached: true, windows: [window(100, 90_000)] }] }, cooldown, 3_000, { fetched: true });
	assert.equal(cooldown.providerWaiting("openai-codex", 3_000), false, "the provider-wide quota is back");
	assert.equal(cooldown.available("openai-codex/gpt-5.5", 3_000), true, "ordinary models are usable again");
	assert.equal(cooldown.available("openai-codex/codex-spark", 3_000), false, "only the model whose own limit is spent waits");
});

test("a NaN quota reading never releases a model cooled by a real NaN error", () => {
	const cooldown = new ModelCooldown();
	cooldown.mark("nan/hy4", C.QUOTA, 1_000);
	syncUsageCooldown({ provider: "nan", limits: [{ name: "hy4", limitReached: false, windows: [{ usedPercent: 5, resetAt: 90_000 }] }] }, cooldown, 1_500);
	assert.equal(cooldown.available("nan/hy4", 2_000), false);
	assert.equal(cooldown.reason("nan/hy4", 2_000), C.QUOTA);
});

test("quota reset times: a relative `resets in 28h42m39s` and a local clock time parse; anything else does not", async () => {
	const { parseQuotaReset } = await import("../lib/model-fallback-policy.ts");
	const now = new Date(2026, 11, 3, 15, 0, 0).getTime();
	const local = (day: number, h: number, m = 0, s = 0) => new Date(2026, 11, day, h, m, s).getTime();
	assert.equal(parseQuotaReset("agy rate limit (ResourceExhausted): Antigravity quota exhausted; resets in 28h42m39s", now), now + ((28 * 60 + 42) * 60 + 39) * 1000);
	assert.equal(parseQuotaReset("quota exhausted, resets in 45m", now), now + 45 * 60_000);
	assert.equal(parseQuotaReset("resets in 30s", now), now + 30_000);
	assert.equal(parseQuotaReset("Claude quota exceeded — rate limit (seven_day_overage_included) — resets 10:00:00 p.m.: You've reached your Fable limit.", now), local(3, 22));
	assert.equal(parseQuotaReset("limit; resets 10:00 pm", now), local(3, 22));
	assert.equal(parseQuotaReset("limit; resets 22:00", now), local(3, 22));
	assert.equal(parseQuotaReset("limit; resets 10:00 a.m.", now), local(4, 10), "already past today: the next occurrence is tomorrow");
	assert.equal(parseQuotaReset("limit; resets 3:00 pm", now), local(4, 15), "exactly now is not in the future: tomorrow");
	assert.equal(parseQuotaReset("limit; resets 12:30 am", now), local(4, 0, 30));
	assert.equal(parseQuotaReset("limit; resets 12:30 pm", now), local(4, 12, 30));
	assert.equal(parseQuotaReset("insufficient_quota", now), undefined);
	assert.equal(parseQuotaReset("resets soon", now), undefined);
	assert.equal(parseQuotaReset(undefined, now), undefined);
});

test("quota reset times: a malformed tail never half-parses", async () => {
	const { parseQuotaReset } = await import("../lib/model-fallback-policy.ts");
	const now = new Date(2026, 11, 3, 15, 0, 0).getTime();
	// `min` is not supported: the whole text is unparseable, never a truncated 2h.
	assert.equal(parseQuotaReset("quota exhausted; resets in 2h30min", now), undefined);
	assert.equal(parseQuotaReset("quota exhausted; resets in 2h 30 minutes", now), undefined);
	assert.equal(parseQuotaReset("limit; resets 10:00 pmx", now), undefined, "never read as the 24h 10:00");
	assert.equal(parseQuotaReset("limit; resets 10:00x", now), undefined);
	assert.equal(parseQuotaReset("quota exhausted; resets in 2h 30m and then", now), now + (2 * 60 + 30) * 60_000);
	assert.equal(parseQuotaReset("quota exhausted; resets in 45m.", now), now + 45 * 60_000);
	assert.equal(parseQuotaReset("limit; resets 10:00 pm.", now), new Date(2026, 11, 3, 22).getTime());
});

test("a quota error with a reset cools the model down until then; unparseable keeps the fixed 30 minutes", () => {
	const now = new Date(2026, 11, 3, 15, 0, 0).getTime();
	const cooldown = new ModelCooldown();
	cooldown.mark("agy/gemini", C.QUOTA, now, "quota exhausted; resets in 28h42m39s");
	const reset = now + ((28 * 60 + 42) * 60 + 39) * 1000;
	assert.equal(cooldown.available("agy/gemini", reset - 1), false);
	assert.equal(cooldown.available("agy/gemini", reset), true);
	cooldown.mark("agy/other", C.QUOTA, now, "insufficient_quota");
	assert.equal(cooldown.available("agy/other", now + 30 * 60_000 - 1), false);
	assert.equal(cooldown.available("agy/other", now + 30 * 60_000), true);
	cooldown.mark("agy/net", C.NETWORK, now, "resets in 5h");
	assert.equal(cooldown.available("agy/net", now + 2 * 60_000), true, "only a quota error trusts a stated reset");
});

test("ModelCooldown.clearQuota ends only a quota wait; clearProviderQuota ends those of one provider", () => {
	const cooldown = new ModelCooldown();
	cooldown.mark("a/one", C.QUOTA, 1_000);
	cooldown.mark("a/two", C.QUOTA, 1_000);
	cooldown.mark("a/flaky", C.PROVIDER_UNAVAILABLE, 1_000);
	cooldown.mark("b/one", C.QUOTA, 1_000);
	assert.equal(cooldown.clearQuota("a/flaky", 1_500), false, "a transient wait stays");
	assert.equal(cooldown.available("a/flaky", 1_500), false);
	assert.equal(cooldown.clearQuota("a/one", 1_500), true);
	assert.equal(cooldown.available("a/one", 1_500), true);
	assert.equal(cooldown.clearQuota("a/one", 1_500), false, "nothing left to clear");
	assert.deepEqual(cooldown.clearProviderQuota("a", 1_500), ["a/two"]);
	assert.equal(cooldown.available("b/one", 1_500), false, "other providers are untouched");
});

test("a FETCHED reading with no limit reached ends the provider's per-model quota waits; a header reading never does", () => {
	const window = (usedPercent: number, resetAt: number | null) => ({ label: "7d", usedPercent, windowSeconds: 604_800, resetAt });
	const room = { provider: "openai", limits: [{ name: "codex", scope: "provider" as const, limitReached: false, windows: [window(10, 90_000)] }] };
	const setup = () => {
		const cooldown = new ModelCooldown();
		cooldown.mark("openai/gpt-5.5", C.QUOTA, 1_000, "usage limit");
		cooldown.mark("openai/gpt-5.4", C.AUTH, 1_000);
		return cooldown;
	};
	const headers = setup();
	syncUsageCooldown(room, headers, 2_000);
	assert.equal(headers.available("openai/gpt-5.5", 2_000), false, "default (header) readings never clear a model");
	syncUsageCooldown(room, headers, 2_000, { fetched: false });
	assert.equal(headers.available("openai/gpt-5.5", 2_000), false);
	const fetched = setup();
	syncUsageCooldown(room, fetched, 2_000, { fetched: true });
	assert.equal(fetched.available("openai/gpt-5.5", 2_000), true, "the quota wait ends");
	assert.equal(fetched.available("openai/gpt-5.4", 2_000), false, "a non-quota failure stays");
	const empty = setup();
	syncUsageCooldown({ provider: "openai", limits: [] }, empty, 2_000, { fetched: true });
	assert.equal(empty.available("openai/gpt-5.5", 2_000), false, "a reading without limits says nothing");
});

test("a fetched reading keeps a model cooling down while its own named limit is spent, and never touches NaN", () => {
	const window = (usedPercent: number, resetAt: number | null) => ({ label: "7d", usedPercent, windowSeconds: 604_800, resetAt });
	const cooldown = new ModelCooldown();
	cooldown.mark("openai/gpt-5.5", C.QUOTA, 1_000);
	syncUsageCooldown({ provider: "openai", limits: [{ name: "codex", scope: "provider", limitReached: false, windows: [window(10, 90_000)] }, { name: "gpt-5.5", limitReached: true, windows: [window(100, 50_000)] }] }, cooldown, 2_000, { fetched: true });
	assert.equal(cooldown.available("openai/gpt-5.5", 49_999), false, "its own spent limit holds it");
	assert.equal(cooldown.available("openai/gpt-5.5", 50_000), false, "a reading with a spent limit clears nothing: the earlier quota wait stands");
	const own = new ModelCooldown();
	syncUsageCooldown({ provider: "openai", limits: [{ name: "gpt-5.5", limitReached: true, windows: [window(100, 50_000)] }] }, own, 2_000, { fetched: true });
	assert.equal(own.available("openai/gpt-5.5", 49_999), false);
	assert.equal(own.available("openai/gpt-5.5", 50_000), true, "held until its own limit resets");
	const nan = new ModelCooldown();
	nan.mark("nan/glm", C.QUOTA, 1_000);
	syncUsageCooldown({ provider: "nan", limits: [{ name: "glm", limitReached: false, windows: [window(1, 90_000)] }] }, nan, 2_000, { fetched: true });
	assert.equal(nan.available("nan/glm", 2_000), false, "NaN stays advisory: its real quota errors keep standing");
});

test("quota reset clock times: midnight and noon, the second around now, and invalid times", async () => {
	const { parseQuotaReset } = await import("../lib/model-fallback-policy.ts");
	const now = new Date(2026, 11, 3, 15, 0, 0).getTime();
	const local = (day: number, h: number, m = 0, s = 0) => new Date(2026, 11, day, h, m, s).getTime();
	assert.equal(parseQuotaReset("resets 12:00 a.m.", now), local(4, 0), "12:00 a.m. is midnight");
	assert.equal(parseQuotaReset("resets 12:00 p.m.", now), local(4, 12), "12:00 p.m. is noon (past today)");
	assert.equal(parseQuotaReset("resets 12:30 a.m.", now), local(4, 0, 30));
	const noon = new Date(2026, 11, 3, 11, 0, 0).getTime();
	assert.equal(parseQuotaReset("resets 12:00 p.m.", noon), local(3, 12), "noon still ahead today");
	assert.equal(parseQuotaReset("resets 3:00:01 pm", now), local(3, 15, 0, 1), "one second ahead: today");
	assert.equal(parseQuotaReset("resets 3:00:00 pm", now + 1000), local(4, 15), "one second behind: tomorrow");
	assert.equal(parseQuotaReset("resets 2:59:59 pm", now), local(4, 14, 59, 59), "one second behind now: tomorrow");
	for (const bad of ["resets 25:00", "resets 10:60", "resets 0:00 am", "resets 13:00 pm", "resets 10:00:60", "resets in 0s", "resets in 0h0m"]) assert.equal(parseQuotaReset(bad, now), undefined, bad);
	assert.equal(parseQuotaReset("resets 10:005", now), undefined, "digit boundary after the minutes");
	assert.equal(parseQuotaReset("resets 10:00:005", now), undefined, "digit boundary after the seconds");
	assert.equal(parseQuotaReset("resets 10:00:00 p.m.: You've reached", now), local(3, 22), "the live claude-bridge format still parses");
	assert.equal(parseQuotaReset("resets 22:00, then", now), local(3, 22));
});

test("a parsed quota reset never shortens a longer wait the model already has", () => {
	const now = new Date(2026, 11, 3, 15, 0, 0).getTime();
	const cooldown = new ModelCooldown();
	cooldown.markModelUntil("agy/gemini", now + 10 * 3_600_000);
	cooldown.mark("agy/gemini", C.QUOTA, now, "quota exhausted; resets in 1h");
	assert.equal(cooldown.available("agy/gemini", now + 3_600_000), false, "mark keeps the longer wait");
	assert.equal(cooldown.available("agy/gemini", now + 10 * 3_600_000), true);
	cooldown.mark("agy/long", C.QUOTA, now, "quota exhausted; resets in 10h");
	cooldown.markModelUntil("agy/long", now + 3_600_000);
	cooldown.mark("agy/long", C.QUOTA, now, "insufficient_quota");
	assert.equal(cooldown.available("agy/long", now + 9 * 3_600_000), false, "neither markModelUntil nor a 30 min mark shortens it");
	syncUsageCooldown({ provider: "agy", limits: [{ name: "long", limitReached: true, windows: [{ usedPercent: 100, resetAt: now + 3_600_000 }] }] }, cooldown, now);
	assert.equal(cooldown.available("agy/long", now + 9 * 3_600_000), false, "a usage reading with an earlier reset does not shorten it either");
});

// CodeRabbit review of the orchestrator return.
test("review: a quota wait added over an AUTH wait never releases it when quota waits are cleared", () => {
	const window = (usedPercent: number, resetAt: number | null) => ({ label: "7d", usedPercent, windowSeconds: 604_800, resetAt });
	const cooldown = new ModelCooldown();
	cooldown.mark("openai/gpt-5.4", C.AUTH, 1_000); // until 1_000 + 30 min
	cooldown.markModelUntil("openai/gpt-5.4", 1_000 + 3_600_000); // a longer quota wait
	assert.equal(cooldown.reason("openai/gpt-5.4", 2_000), C.QUOTA, "the longer wait names the reason");
	assert.equal(cooldown.clearQuota("openai/gpt-5.4", 2_000), true, "the quota wait was running");
	assert.equal(cooldown.available("openai/gpt-5.4", 2_000), false, "the AUTH wait stands");
	assert.equal(cooldown.reason("openai/gpt-5.4", 2_000), C.AUTH);
	assert.equal(cooldown.available("openai/gpt-5.4", 1_000 + 30 * 60_000), true, "until the AUTH wait ends");
	const fetched = new ModelCooldown();
	fetched.mark("openai/gpt-5.4", C.AUTH, 1_000);
	fetched.markModelUntil("openai/gpt-5.4", 1_000 + 3_600_000);
	syncUsageCooldown({ provider: "openai", limits: [{ name: "codex", scope: "provider", limitReached: false, windows: [window(10, 90_000_000)] }] }, fetched, 2_000, { fetched: true });
	assert.equal(fetched.available("openai/gpt-5.4", 2_000), false, "a fetched reading with room keeps the AUTH wait");
	const quotaThenAuth = new ModelCooldown();
	quotaThenAuth.mark("a/m", C.QUOTA, 1_000, "resets in 10h");
	quotaThenAuth.mark("a/m", C.AUTH, 1_000);
	assert.equal(quotaThenAuth.clearQuota("a/m", 2_000), true);
	assert.equal(quotaThenAuth.available("a/m", 2_000), false, "a later AUTH failure survives the quota clear");
});

test("review: a fetched reading with only stale full windows neither adds nor clears waits", () => {
	const window = (usedPercent: number, resetAt: number | null) => ({ label: "7d", usedPercent, windowSeconds: 604_800, resetAt });
	const cooldown = new ModelCooldown();
	cooldown.mark("openai/gpt-5.5", C.QUOTA, 1_000, "usage limit");
	syncUsageCooldown({ provider: "openai", limits: [{ name: "codex", scope: "provider", limitReached: false, windows: [window(100, 500)] }] }, cooldown, 2_000, { fetched: true });
	assert.equal(cooldown.available("openai/gpt-5.5", 2_000), false, "a stale reading does not show room: the quota error's wait stands");
	assert.equal(cooldown.providerWaiting("openai", 2_000), false, "and it adds no provider wait");
	syncUsageCooldown({ provider: "openai", limits: [{ name: "codex", scope: "provider", limitReached: false, windows: [window(10, 90_000), window(100, 500)] }] }, cooldown, 2_000, { fetched: true });
	assert.equal(cooldown.available("openai/gpt-5.5", 2_000), false, "one stale full window among others is no room either");
});

test("review: a relative reset never accepts a prefix of a comma-separated duration", async () => {
	const { parseQuotaReset } = await import("../lib/model-fallback-policy.ts");
	const now = new Date(2026, 11, 3, 15, 0, 0).getTime();
	assert.equal(parseQuotaReset("quota exhausted; resets in 1h, 30m", now), undefined);
	assert.equal(parseQuotaReset("quota exhausted; resets in 1h,30m", now), undefined);
	assert.equal(parseQuotaReset("quota exhausted; resets in 45m, then", now), now + 45 * 60_000, "a comma before words still ends the duration");
	assert.equal(parseQuotaReset("quota exhausted; resets in 45m.", now), now + 45 * 60_000);
});

test("review: a clock reset with an invalid seconds field is unparseable", async () => {
	const { parseQuotaReset } = await import("../lib/model-fallback-policy.ts");
	const now = new Date(2026, 11, 3, 9, 0, 0).getTime();
	for (const bad of ["limit; resets 10:00:xx", "limit; resets 10:00:x p.m."]) assert.equal(parseQuotaReset(bad, now), undefined, bad);
	assert.equal(parseQuotaReset("limit; resets 10:00: You've reached", now), new Date(2026, 11, 3, 10).getTime(), "a colon before prose is not a seconds field");
	assert.equal(parseQuotaReset("Claude quota exceeded — resets 10:00:00 p.m.: You've reached your Fable limit.", now), new Date(2026, 11, 3, 22).getTime());
});

test("review V3: a fetched stale full provider window neither releases nor adds a live provider wait", () => {
	const window = (usedPercent: number, resetAt: number | null) => ({ label: "7d", usedPercent, windowSeconds: 604_800, resetAt });
	const cooldown = new ModelCooldown();
	cooldown.markProvider("openai", 90_000);
	syncUsageCooldown({ provider: "openai", limits: [{ name: "codex", scope: "provider", limitReached: false, windows: [window(100, 500)] }] }, cooldown, 2_000, { fetched: true });
	assert.equal(cooldown.providerWaiting("openai", 2_000), true, "a stale reading shows no room: the live wait stands");
	syncUsageCooldown({ provider: "openai", limits: [{ name: "codex", scope: "provider", limitReached: false, windows: [window(100, 500)] }] }, cooldown, 2_000);
	assert.equal(cooldown.providerWaiting("openai", 2_000), true, "nor does a header reading release it");
	syncUsageCooldown({ provider: "openai", limits: [{ name: "codex", scope: "provider", limitReached: false, windows: [window(10, 99_000)] }] }, cooldown, 2_000, { fetched: true });
	assert.equal(cooldown.providerWaiting("openai", 2_000), false, "a fresh reading with room still releases it");
	syncUsageCooldown({ provider: "openai", limits: [{ name: "codex", scope: "provider", limitReached: false, windows: [window(100, 50_000)] }] }, cooldown, 2_000, { fetched: true });
	assert.equal(cooldown.providerWaiting("openai", 2_000), true, "a fresh spent window still sets the wait");
});
