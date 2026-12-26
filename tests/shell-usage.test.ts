import assert from "node:assert/strict";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import {
	accountIdFromToken,
	allowanceGroupsSupported,
	formatReset,
	groupUsageLimits,
	NAN_MODEL_WINDOW_NOTE,
	NAN_TOKEN_NOTE,
	NAN_UNAVAILABLE_NOTE,
	parseAnthropicHeaders,
	parseCodexHeaders,
	parseNanUsage,
	parseProviderUsage,
	parseUsageHeaders,
	parseCodexUsage,
	parseUsageSource,
	providerNote,
	renderUsageBar,
	renderUsagePanel,
	SUPPORTED_USAGE_PROVIDERS,
	usageScopeProviders,
	UsageSourceRegistry,
	USAGE_SOURCE_SCHEMA,
	UsageStore,
	windowLabel,
	type ProviderUsage,
	type UsageSource,
} from "../lib/shell-usage.ts";

// Subscription usage: what each connected provider says about its windows.
// Parsers are pure; the store only remembers the latest snapshot.

const NOW = 1_788_600_000_000;

const plainTheme = {
	fg(_color: string, text: string) {
		return text;
	},
};

const taggedTheme = {
	fg(color: string, text: string) {
		return `<${color}>${text}</${color}>`;
	},
};

const CODEX_PAYLOAD = {
	plan_type: "pro",
	rate_limit: {
		allowed: true,
		limit_reached: false,
		primary_window: { used_percent: 40, limit_window_seconds: 604_800, reset_after_seconds: 175_331, reset_at: 1_788_777_491 },
		secondary_window: null,
	},
	additional_rate_limits: [
		{
			limit_name: "codex_spark",
			metered_feature: "spark",
			rate_limit: {
				allowed: true,
				limit_reached: false,
				primary_window: { used_percent: 12, limit_window_seconds: 18_000, reset_after_seconds: 18_000, reset_at: 1_788_620_161 },
				secondary_window: { used_percent: 3, limit_window_seconds: 604_800, reset_after_seconds: 604_800, reset_at: 1_789_206_961 },
			},
		},
	],
	credits: { has_credits: false, unlimited: false, balance: "0" },
	email: "someone@example.com",
};

test("windowLabel names the common windows and falls back to hours or days", () => {
	assert.equal(windowLabel(18_000), "5h");
	assert.equal(windowLabel(604_800), "week");
	assert.equal(windowLabel(10_800), "3h");
	assert.equal(windowLabel(172_800), "2d");
	assert.equal(windowLabel(1_800), "30m");
});

test("formatReset speaks in minutes, hours, or days", () => {
	assert.equal(formatReset(NOW + 25 * 60_000, NOW), "resets in 25m");
	assert.equal(formatReset(NOW + (1 * 3600 + 48 * 60) * 1000, NOW), "resets in 1h 48m");
	assert.equal(formatReset(NOW + (2 * 86_400 + 5 * 3600) * 1000, NOW), "resets in 2d 5h");
	assert.equal(formatReset(NOW - 1000, NOW), "resets now");
	assert.equal(formatReset(null, NOW), "");
});

test("parseCodexUsage keeps plan, windows, and named limits, and never keeps the email", () => {
	const usage = parseCodexUsage(CODEX_PAYLOAD, NOW);
	assert.equal(usage.provider, "openai-codex");
	assert.equal(usage.plan, "pro");
	assert.equal(usage.fetchedAt, NOW);
	assert.deepEqual(
		usage.limits.map((limit) => ({ name: limit.name, windows: limit.windows.map((w) => `${w.label}:${w.usedPercent}`) })),
		[
			{ name: "codex", windows: ["week:40"] },
			{ name: "codex_spark", windows: ["5h:12", "week:3"] },
		],
	);
	assert.equal(usage.limits[0].windows[0].resetAt, 1_788_777_491_000);
	assert.equal(JSON.stringify(usage).includes("example.com"), false);
});

test("parseCodexUsage tolerates a payload without rate limits", () => {
	const usage = parseCodexUsage({ plan_type: "free" }, NOW);
	assert.equal(usage.plan, "free");
	assert.deepEqual(usage.limits, []);
});

test("parseCodexHeaders reads the SSE rate-limit headers when a provider sends them", () => {
	const usage = parseCodexHeaders(
		{
			"x-codex-primary-used-percent": "62",
			"x-codex-primary-window-minutes": "300",
			"x-codex-primary-reset-at": "1788620161",
			"x-codex-secondary-used-percent": "31",
			"x-codex-secondary-window-minutes": "10080",
			"x-codex-secondary-reset-at": "1789206961",
			"content-type": "text/event-stream",
		},
		NOW,
	);
	assert.ok(usage);
	assert.deepEqual(usage.limits[0].windows.map((w) => `${w.label}:${w.usedPercent}:${w.resetAt}`), ["5h:62:1788620161000", "week:31:1789206961000"]);
	assert.equal(parseCodexHeaders({ "content-type": "text/event-stream" }, NOW), undefined);
});

test("parseCodexHeaders ignores windows without a valid duration instead of inventing 0m", () => {
	for (const minutes of [undefined, "", " ", "0", "-1", "invalid", "300oops", "Infinity", "1e309"]) {
		const headers: Record<string, string> = { "x-codex-primary-used-percent": "0" };
		if (minutes !== undefined) headers["x-codex-primary-window-minutes"] = minutes;
		assert.equal(parseCodexHeaders(headers, NOW), undefined, `minutes: ${String(minutes)}`);
	}
});

test("parseCodexHeaders keeps genuine zero usage and only the valid provider windows", () => {
	const usage = parseCodexHeaders({
		"x-codex-primary-used-percent": "0",
		"x-codex-primary-window-minutes": "0",
		"x-codex-secondary-used-percent": "0",
		"x-codex-secondary-window-minutes": "10080",
	}, NOW);
	assert.ok(usage);
	assert.deepEqual(usage.limits[0].windows.map((w) => `${w.label}:${w.usedPercent}`), ["week:0"]);
	assert.equal(renderUsageBar(usage, plainTheme), "codex week ▱▱▱▱▱▱▱▱ 0%");
	assert.doesNotMatch(renderUsageBar(usage, plainTheme)!, /0m|5h/);
});

test("parseCodexUsage filters invalid numeric windows without inventing a five-hour quota", () => {
	for (const seconds of [undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, "18000"]) {
		const usage = parseCodexUsage({ rate_limit: {
			primary_window: { used_percent: 0, limit_window_seconds: seconds },
			secondary_window: { used_percent: 0, limit_window_seconds: 604_800 },
		} }, NOW);
		assert.deepEqual(usage.limits[0].windows.map((w) => `${w.label}:${w.usedPercent}`), ["week:0"], `seconds: ${String(seconds)}`);
	}
	for (const used of [undefined, Number.NaN, Number.POSITIVE_INFINITY]) {
		assert.deepEqual(parseCodexUsage({ rate_limit: { primary_window: { used_percent: used, limit_window_seconds: 604_800 } } }, NOW).limits, []);
	}
	assert.deepEqual(parseCodexUsage({ rate_limit: { primary_window: { used_percent: 0, limit_window_seconds: 0 } } }, NOW).limits, []);
});

test("accountIdFromToken decodes the chatgpt account claim from an OAuth JWT", () => {
	const claims = Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-123" } })).toString("base64url");
	assert.equal(accountIdFromToken(`header.${claims}.sig`), "acct-123");
	assert.equal(accountIdFromToken("sk-not-a-jwt"), undefined);
	assert.equal(accountIdFromToken("a.!!!.c"), undefined);
});

test("renderUsageBar summarizes the main limit with a gauge and the rest as percentages", () => {
	const usage = parseCodexUsage(CODEX_PAYLOAD, NOW);
	assert.equal(renderUsageBar(usage, plainTheme), "codex week ▰▰▰▱▱▱▱▱ 40%");
	const twoWindows = parseCodexUsage({ ...CODEX_PAYLOAD, rate_limit: CODEX_PAYLOAD.additional_rate_limits[0].rate_limit }, NOW);
	assert.equal(renderUsageBar(twoWindows, plainTheme), "codex 5h ▰▱▱▱▱▱▱▱ 12% · week 3%");
	const hot = renderUsageBar(parseCodexUsage({ rate_limit: { primary_window: { used_percent: 91, limit_window_seconds: 18_000, reset_at: 1 } } }, NOW), taggedTheme);
	assert.match(hot, /<warning>▰▰▰▰▰▰▰<\/warning>/);
	assert.equal(renderUsageBar(parseCodexUsage({}, NOW), plainTheme), undefined);
});

test("renderUsagePanel lists each provider with meters, resets, and a stale marker", () => {
	const usage = parseCodexUsage(CODEX_PAYLOAD, NOW);
	const lines = renderUsagePanel([usage], plainTheme, 70, NOW + 3 * 60_000);
	for (const line of lines) assert.ok(visibleWidth(line) <= 70, `too wide: ${line}`);
	assert.match(lines[0], /^openai-codex · pro · updated 3m ago$/);
	// One row per window: the name, its meter, its percentage and, when the window
	// reports one, its reset, all on the same line.
	assert.match(lines[1], /^ {2}codex week +[▰▱]{16} +40% · resets in 2d 1h$/);
	assert.match(lines[2], /^ {2}codex_spark 5h +[▰▱]{16} +12% · resets in \d+h \d+m$/);
	assert.match(lines[3], /^ {2}codex_spark week +[▰▱]{16} +3% · resets in \d+d \d+h$/);
	assert.deepEqual(renderUsagePanel([], plainTheme, 120, NOW), ["No subscription usage yet. Usage arrives with the next response, or press r to fetch it."]);
});

test("renderUsagePanel puts the active provider first and explains missing data", () => {
	const codex = parseCodexUsage(CODEX_PAYLOAD, NOW);
	const claude = parseAnthropicHeaders({ "anthropic-ratelimit-unified-5h-utilization": "0.2" }, NOW);
	assert.ok(claude);
	const both = renderUsagePanel([codex, claude], plainTheme, 100, NOW, { provider: "anthropic" });
	assert.match(both[0], /^✿ anthropic · updated just now$/);
	assert.match(both[1], /^ {2}claude 5h +[▰▱]{16} +20%$/);
	assert.match(both.find((line) => line.startsWith("openai-codex")) ?? "", /^openai-codex · pro/);

	const apiKey = renderUsagePanel([codex], plainTheme, 100, NOW, { provider: "openai" });
	assert.match(apiKey[0], /^✿ openai · no subscription usage for this provider$/);
	assert.match(apiKey[1], /^openai-codex · pro/);

	const pending = renderUsagePanel([], plainTheme, 100, NOW, { provider: "anthropic" });
	assert.deepEqual(pending, ["✿ anthropic · usage arrives with the first response"]);
	assert.deepEqual(renderUsagePanel([], plainTheme, 100, NOW, { provider: "openai-codex" }), ["✿ openai-codex · no usage yet · r to fetch"]);
});

// NaN's published GET /v1/usage report: `credits` is `UsageCredits | null`
// and `totals.by_model` covers the requested dates, not the billing period.
const NAN_USAGE_REPORT = {
	object: "usage.report",
	start_date: "2026-09-01",
	end_date: "2026-09-05",
	data: [],
	totals: {
		by_model: [
			{ model: "glm5.3", credits: 500 },
			{ model: "deepseek-v4-flash", credits: 320 },
		],
	},
	credits: {
		period_start: "2026-08-21T00:00:00.000Z",
		period_end: "2026-10-01T00:00:00.000Z",
		allowance: 3_000,
		used: 820,
		remaining: 2_180,
		pack_credits: 0,
		pack_expires_at: null,
		frozen: false,
	},
};

test("parseNanUsage degrades to no meter instead of throwing on malformed /v1/usage reports", () => {
	// Nothing in a network payload is trusted: a report without a readable
	// `credits` field is not a snapshot at all, so the last valid one survives.
	for (const payload of [undefined, null, 7, "usage", [], {}, { credits: [] }, { credits: "nope" }, { credits: 3_000 }, { credits: { allowance: "3,000", used: 820 } }, { credits: { allowance: Number.NaN, used: 820 } }]) {
		const usage = parseNanUsage(payload, NOW);
		assert.deepEqual(usage.limits, [], `payload: ${JSON.stringify(payload)}`);
		assert.equal(usage.notes, undefined, `no readable credits is no snapshot: ${JSON.stringify(payload)}`);
		assert.equal(usage.provider, "nan");
		assert.equal(usage.fetchedAt, NOW);
	}
	// A readable but incomplete credit reading marks itself unavailable; it
	// never invents a percentage from partial data.
	for (const credits of [{ allowance: 3_000, used: "820" }, { allowance: 3_000, used: Number.POSITIVE_INFINITY }, { allowance: 3_000, used: -1 }]) {
		const usage = parseNanUsage({ ...NAN_USAGE_REPORT, credits }, NOW);
		assert.deepEqual(usage.limits, [], JSON.stringify(credits));
		assert.deepEqual(usage.notes, [NAN_UNAVAILABLE_NOTE], JSON.stringify(credits));
	}
});

test("parseNanUsage ignores unreadable by_model rows and undocumented credit fields", () => {
	const usage = parseNanUsage({
		...NAN_USAGE_REPORT,
		credits: { ...NAN_USAGE_REPORT.credits, model_limits: [{ model: "glm5.3", cap: 1_000_000 }] },
		totals: { by_model: [null, "glm5.3", 7, [], { model: "" }, { model: "glm5.3", credits: "500" }, { model: "qwen3.8-flash", credits: 100 }] },
	}, NOW);
	assert.deepEqual(usage.limits.map((limit) => limit.name), ["credits", "qwen3.8-flash"]);
	assert.equal(usage.limits[1].windows[0].usedPercent, (100 / 3_000) * 100);
	assert.equal(JSON.stringify(usage).includes("model_limits"), false, "an undocumented extension is never recorded");
	const malformedTotals = parseNanUsage({ ...NAN_USAGE_REPORT, totals: { by_model: "none" } }, NOW);
	assert.deepEqual(malformedTotals.limits.map((limit) => limit.name), ["credits"]);
	assert.equal(malformedTotals.notes?.includes(NAN_MODEL_WINDOW_NOTE), false, "no per-model window note without rows");
});

test("nan is a supported usage provider with its own pending note", () => {
	assert.ok(SUPPORTED_USAGE_PROVIDERS.includes("nan"));
	assert.equal(providerNote("nan"), "no usage yet · r to fetch");
	assert.deepEqual(renderUsagePanel([], plainTheme, 100, NOW, { provider: "nan" }), ["✿ nan · no usage yet · r to fetch"]);
});

// A generic hook: any extension can register a usage source for its own
// provider at runtime, without gentle-shell knowing anything about it.

test("parseUsageSource validates the registration payload and ignores anything malformed", () => {
	const fetchFn = async () => undefined;
	const valid = parseUsageSource({ schema: USAGE_SOURCE_SCHEMA, provider: "acme-cloud", fetch: fetchFn });
	assert.equal(valid?.schema, USAGE_SOURCE_SCHEMA);
	assert.equal(valid?.provider, "acme-cloud");
	assert.equal(valid?.fetch, fetchFn);
	assert.equal(valid?.pendingNote, undefined);

	const withNote = parseUsageSource({ schema: USAGE_SOURCE_SCHEMA, provider: "acme-cloud", pendingNote: "warming up", fetch: fetchFn });
	assert.equal(withNote?.pendingNote, "warming up");

	assert.equal(parseUsageSource({ schema: "gentle-pi.usage-source/v0", provider: "acme-cloud", fetch: fetchFn }), undefined, "wrong schema");
	assert.equal(parseUsageSource({ schema: USAGE_SOURCE_SCHEMA, provider: "", fetch: fetchFn }), undefined, "empty provider");
	assert.equal(parseUsageSource({ schema: USAGE_SOURCE_SCHEMA, provider: "acme cloud", fetch: fetchFn }), undefined, "unsafe provider id");
	assert.equal(parseUsageSource({ schema: USAGE_SOURCE_SCHEMA, provider: "acme-cloud", fetch: "nope" }), undefined, "fetch not a function");
	assert.equal(parseUsageSource({ schema: USAGE_SOURCE_SCHEMA, provider: "acme-cloud", pendingNote: 7, fetch: fetchFn }), undefined, "pendingNote must be a string when present");
	assert.equal(parseUsageSource(null), undefined);
	assert.equal(parseUsageSource(undefined), undefined);
	assert.equal(parseUsageSource("acme-cloud"), undefined);
	assert.equal(parseUsageSource({}), undefined);
});

test("UsageSourceRegistry replaces a provider's source on re-registration", () => {
	const registry = new UsageSourceRegistry();
	assert.equal(registry.has("acme-cloud"), false);
	assert.equal(registry.get("acme-cloud"), undefined);
	assert.equal(registry.note("acme-cloud"), undefined);

	const first: UsageSource = { schema: USAGE_SOURCE_SCHEMA, provider: "acme-cloud", fetch: async () => undefined };
	registry.register(first);
	assert.equal(registry.has("acme-cloud"), true);
	assert.equal(registry.get("acme-cloud"), first);
	assert.equal(registry.note("acme-cloud"), "no usage yet · r to fetch", "default note when the source sets none");

	const second: UsageSource = { schema: USAGE_SOURCE_SCHEMA, provider: "acme-cloud", pendingNote: "still warming up", fetch: async () => undefined };
	registry.register(second);
	assert.equal(registry.get("acme-cloud"), second, "re-registration replaces, never accumulates");
	assert.equal(registry.note("acme-cloud"), "still warming up");
});

test("a registered provider is supported without touching the built-in note map", () => {
	const registry = new UsageSourceRegistry();
	assert.equal(providerNote("acme-cloud"), "no subscription usage for this provider");
	assert.equal(providerNote("acme-cloud", registry), "no subscription usage for this provider", "an empty registry changes nothing");
	registry.register({ schema: USAGE_SOURCE_SCHEMA, provider: "acme-cloud", fetch: async () => undefined });
	assert.equal(providerNote("acme-cloud", registry), "no usage yet · r to fetch");
	assert.equal(providerNote("nan", registry), "no usage yet · r to fetch", "the static built-ins are unaffected");
	assert.deepEqual(renderUsagePanel([], plainTheme, 100, NOW, { provider: "acme-cloud" }, registry), ["✿ acme-cloud · no usage yet · r to fetch"]);
});

// A registered source's resolved value crosses the same trust boundary a
// parsed HTTP payload does. parseProviderUsage validates it exactly like
// one, and the object gentle-shell records is always freshly built, never
// the caller's own reference.

const VALID_SOURCE_USAGE = {
	provider: "acme-cloud",
	plan: "Acme · 42 credits",
	fetchedAt: 100,
	limits: [
		{
			name: "acme-cloud",
			limitReached: false,
			windows: [
				{ label: "week", usedPercent: 40, windowSeconds: 604_800, resetAt: null },
				{ label: "day", usedPercent: 12, windowSeconds: 86_400, resetAt: 200, used: 5, budget: 40 },
			],
		},
	],
};

test("parseProviderUsage accepts a matching shape and copies it defensively", () => {
	const source = structuredClone(VALID_SOURCE_USAGE);
	const parsed = parseProviderUsage(source, "acme-cloud");
	assert.deepEqual(parsed, source);
	assert.notEqual(parsed, source, "the recorded object must never be the caller's own reference");
	assert.notEqual(parsed?.limits, source.limits);
	assert.notEqual(parsed?.limits[0], source.limits[0]);
	assert.notEqual(parsed?.limits[0].windows, source.limits[0].windows);
	assert.notEqual(parsed?.limits[0].windows[0], source.limits[0].windows[0]);

	// Mutating the caller's own object after the fact must never reach the copy.
	source.limits[0].windows[0].usedPercent = 999;
	assert.equal(parsed?.limits[0].windows[0].usedPercent, 40);
});

test("parseProviderUsage rejects a resolution for a different provider", () => {
	assert.equal(parseProviderUsage(structuredClone(VALID_SOURCE_USAGE), "other-provider"), undefined);
});

test("parseProviderUsage rejects a missing or malformed limits array", () => {
	assert.equal(parseProviderUsage({ provider: "acme-cloud", plan: undefined, fetchedAt: 0 }, "acme-cloud"), undefined, "limits missing entirely");
	assert.equal(parseProviderUsage({ provider: "acme-cloud", plan: undefined, fetchedAt: 0, limits: "nope" }, "acme-cloud"), undefined, "limits not an array");
	assert.equal(
		parseProviderUsage({ provider: "acme-cloud", plan: undefined, fetchedAt: 0, limits: [{ name: "x", limitReached: "nope", windows: [] }] }, "acme-cloud"),
		undefined,
		"limitReached must be a boolean",
	);
});

test("parseProviderUsage rejects a non-numeric usedPercent inside a window", () => {
	const usage = structuredClone(VALID_SOURCE_USAGE);
	(usage.limits[0].windows[0] as unknown as { usedPercent: unknown }).usedPercent = "40";
	assert.equal(parseProviderUsage(usage, "acme-cloud"), undefined);
});

test("parseProviderUsage rejects a limit whose windows is not an array", () => {
	const usage = structuredClone(VALID_SOURCE_USAGE);
	(usage.limits[0] as unknown as { windows: unknown }).windows = "nope";
	assert.equal(parseProviderUsage(usage, "acme-cloud"), undefined);
});

test("parseProviderUsage rejects malformed inputs outright", () => {
	assert.equal(parseProviderUsage(undefined, "acme-cloud"), undefined);
	assert.equal(parseProviderUsage(null, "acme-cloud"), undefined);
	assert.equal(parseProviderUsage("acme-cloud", "acme-cloud"), undefined);
	assert.equal(parseProviderUsage({ provider: "acme-cloud", plan: 7, fetchedAt: 0, limits: [] }, "acme-cloud"), undefined, "plan must be a string when present");
	assert.equal(parseProviderUsage({ provider: "acme-cloud", plan: undefined, fetchedAt: Number.POSITIVE_INFINITY, limits: [] }, "acme-cloud"), undefined, "fetchedAt must be finite");
	assert.deepEqual(parseProviderUsage({ provider: "acme-cloud", plan: undefined, fetchedAt: 0, limits: [] }, "acme-cloud"), { provider: "acme-cloud", plan: undefined, fetchedAt: 0, limits: [] });
});

test("renderUsagePanel renders NaN's notes as dim lines after the meter rows", () => {
	const usage = parseNanUsage(NAN_USAGE_REPORT, NOW);
	assert.ok(usage.notes && usage.notes.length > 0);
	const lines = renderUsagePanel([usage], plainTheme, 100, NOW, { provider: "nan" });
	for (const line of lines) assert.ok(visibleWidth(line) <= 100, `too wide: ${line}`);
	assert.match(lines[0], /^✿ nan$/, "no freshness claim from the local fetch time");
	assert.match(lines[1], /^ {2}credits +[▰▱]{16} +27% · resets in \d+d \d+h$/, "the shared balance and its period_end reset share a row");
	assert.equal(lines.some((line) => line.includes("total")), false, "an aggregate row only costs space");
	const tagged = renderUsagePanel([usage], taggedTheme, 100, NOW, { provider: "nan" });
	const noteLines = tagged.filter((line) => line.startsWith("  <dim>"));
	assert.equal(noteLines.length, usage.notes.length, "every note becomes one dim line");
	for (const note of usage.notes) assert.ok(noteLines.includes(`  <dim>${note}</dim>`), `note rendered: ${note}`);
	assert.ok(tagged.indexOf(noteLines[0]) > tagged.findIndex((line) => /[▰▱]/.test(line)), "the notes sit under the rows");
});

test("Codex and Anthropic panels carry no NaN caveats", () => {
	const claude = parseAnthropicHeaders({ "anthropic-ratelimit-unified-5h-utilization": "0.2" }, NOW);
	assert.ok(claude);
	const lines = renderUsagePanel([parseCodexUsage(CODEX_PAYLOAD, NOW), claude], plainTheme, 100, NOW, { provider: "openai-codex" });
	assert.equal(lines.some((line) => [NAN_UNAVAILABLE_NOTE, NAN_TOKEN_NOTE, NAN_MODEL_WINDOW_NOTE, "credit"].some((note) => line.includes(note))), false);
	assert.equal(renderUsageBar(claude, plainTheme, "claude-opus-5-5"), "claude 5h ▰▰▱▱▱▱▱▱ 20%");
});

test("renderUsageBar leaves providers without raw allowances on their first limit", () => {
	assert.equal(renderUsageBar(parseCodexUsage(CODEX_PAYLOAD, NOW), plainTheme, "gpt-5.2-codex"), "codex week ▰▰▰▱▱▱▱▱ 40%");
});

test("parseNanUsage keeps the raw credit numbers, and Codex still reports none", () => {
	const [credits] = parseNanUsage(NAN_USAGE_REPORT, NOW).limits;
	assert.equal(credits.name, "credits");
	assert.equal(credits.scope, "provider");
	assert.equal(credits.windows[0].used, 820);
	assert.equal(credits.windows[0].budget, 3_000);
	const [codex] = parseCodexUsage(CODEX_PAYLOAD, NOW).limits[0].windows;
	assert.equal(codex.used, undefined, "only NaN reports raw allowance numbers, which is what gates the aggregates");
	assert.equal(codex.budget, undefined);
});

test("groupUsageLimits keeps the credit balance first and orders NaN's per-model rows by family and consumption", () => {
	// The payload reports the biggest consumer last and the two glm rows apart:
	// the panel still prints one family per block, most used first (docs/gentle-shell.md).
	const usage = parseNanUsage({
		...NAN_USAGE_REPORT,
		totals: { by_model: [{ model: "glm5.3", credits: 10 }, { model: "deepseek-v4-flash", credits: 600 }, { model: "glm5.3-flash", credits: 200 }] },
	}, NOW);
	assert.equal(allowanceGroupsSupported(usage.limits), false, "percentage-only windows are not allowances");
	assert.deepEqual(groupUsageLimits(usage.limits).map((limit) => limit.name), ["credits", "deepseek-v4-flash", "glm5.3-flash", "glm5.3"]);
	const lines = renderUsagePanel([usage], plainTheme, 90, NOW, { provider: "nan" });
	assert.deepEqual(
		lines.slice(2, 5).map((line) => line.trim().split(/\s+/)[0]),
		["deepseek-v4-flash", "glm5.3-flash", "glm5.3"],
		"the shared balance leads and the per-model rows keep the documented order",
	);
	const codex = parseCodexUsage(CODEX_PAYLOAD, NOW);
	assert.deepEqual(groupUsageLimits(codex.limits).map((limit) => limit.name), ["codex", "codex_spark"], "Codex's grouping is untouched");
});

test("renderUsagePanel leaves providers without raw allowances ungrouped", () => {
	const lines = renderUsagePanel([parseCodexUsage(CODEX_PAYLOAD, NOW)], plainTheme, 70, NOW);
	assert.equal(lines.some((line) => line.includes("total")), false);
	assert.match(lines[1], /^ {2}codex week /);
});

test("UsageStore keeps the latest snapshot per provider and lists them in order", () => {
	const store = new UsageStore();
	const first: ProviderUsage = { provider: "openai-codex", plan: "pro", limits: [], fetchedAt: 1 };
	const second: ProviderUsage = { provider: "openai-codex", plan: "pro", limits: [], fetchedAt: 2 };
	store.record(first);
	store.record({ provider: "anthropic", plan: undefined, limits: [], fetchedAt: 1 });
	store.record(second);
	assert.equal(store.get("openai-codex"), second);
	assert.deepEqual(store.all().map((usage) => usage.provider), ["openai-codex", "anthropic"]);
});

test("UsageStore keeps a NaN credit snapshot with its notes under the nan key", () => {
	const store = new UsageStore();
	const usage = parseNanUsage(NAN_USAGE_REPORT, NOW);
	store.record(usage);
	assert.equal(store.get("nan"), usage);
	assert.deepEqual(store.get("nan")?.notes, usage.notes, "the credit caveats survive recording");
	assert.deepEqual(store.all().map((snapshot) => snapshot.provider), ["nan"]);
});

test("parseAnthropicHeaders turns the unified utilization fractions into 5h and weekly windows", () => {
	const headers = {
		"anthropic-ratelimit-unified-status": "allowed_warning",
		"anthropic-ratelimit-unified-5h-utilization": "0.42",
		"anthropic-ratelimit-unified-5h-reset": "1788620161",
		"anthropic-ratelimit-unified-7d-utilization": "0.875",
		"anthropic-ratelimit-unified-7d-reset": "1789206961",
		"anthropic-ratelimit-unified-representative-claim": "seven_day",
	};
	const usage = parseAnthropicHeaders(headers, NOW);
	assert.ok(usage);
	assert.equal(usage.provider, "anthropic");
	assert.deepEqual(usage.limits.map((limit) => limit.name), ["claude"]);
	assert.deepEqual(usage.limits[0].windows.map((w) => `${w.label}:${w.usedPercent}:${w.resetAt}`), ["5h:42:1788620161000", "week:87.5:1789206961000"]);
	assert.equal(usage.limits[0].limitReached, false);
	assert.equal(parseAnthropicHeaders({ ...headers, "anthropic-ratelimit-unified-status": "rejected" }, NOW)?.limits[0].limitReached, true);
	assert.equal(parseAnthropicHeaders({ "anthropic-ratelimit-requests-remaining": "99" }, NOW), undefined);
});

test("parseUsageHeaders picks whichever provider the headers belong to", () => {
	assert.equal(parseUsageHeaders({ "x-codex-primary-used-percent": "10", "x-codex-primary-window-minutes": "300" }, NOW)?.provider, "openai-codex");
	assert.equal(parseUsageHeaders({ "anthropic-ratelimit-unified-5h-utilization": "0.1" }, NOW)?.provider, "anthropic");
	assert.equal(parseUsageHeaders({ "content-type": "application/json" }, NOW), undefined);
});

// Targeted providers: the session's own provider plus every provider the
// active profile's subagent routing names. A qualified ref ("provider/id")
// resolves directly; a bare model id resolves only through the registry
// callback, so an ambiguous ref is dropped instead of guessed.

test("usageScopeProviders targets the main provider and every qualified routing provider", () => {
	assert.deepEqual(
		usageScopeProviders("openai-codex", ["nan/glm5.3", "openai-codex/gpt-5.5", undefined], undefined),
		["openai-codex", "nan"],
	);
});

test("usageScopeProviders resolves bare model ids only through the registry callback", () => {
	assert.deepEqual(usageScopeProviders(undefined, ["glm5.3"], (id) => (id === "glm5.3" ? "nan" : undefined)), ["nan"]);
	assert.deepEqual(
		usageScopeProviders(undefined, ["glm5.3", "mystery"], () => undefined),
		[],
		"an id the registry cannot resolve to exactly one provider is dropped, never guessed",
	);
});

function scopePanel(usages: ProviderUsage[], providers: string[], failed: string[] = []): string[] {
	return renderUsagePanel(usages, plainTheme, 100, NOW, { provider: "openai-codex" }, undefined, {
		providers,
		failed: new Set(failed),
	});
}

test("renderUsagePanel draws the targeted scope in scope order with no-data and failed-fetch notes", () => {
	const codex = parseCodexUsage(CODEX_PAYLOAD, NOW);
	const nan = parseNanUsage(NAN_USAGE_REPORT, NOW);
	const lines = scopePanel([nan, codex], ["openai-codex", "nan", "acme-cloud"], ["acme-cloud"]);
	assert.match(lines[0], /^✿ openai-codex · pro/);
	assert.match(lines.find((line) => line.startsWith("nan")) ?? "", /^nan$/, "NaN's headline claims no freshness from the local fetch time");
	assert.ok(lines.some((line) => line.includes("credits") && /[▰▱]/.test(line)), "a targeted provider with data still renders its rows");
	assert.match(lines.find((line) => line.startsWith("acme-cloud")) ?? "", /^acme-cloud · fetch failed · r to retry$/);
});

test("renderUsagePanel keeps a headers-only targeted provider pending, never a false failure", () => {
	const pending = (providers: string[], failed: string[] = []) =>
		renderUsagePanel([], plainTheme, 100, NOW, undefined, undefined, { providers, failed: new Set(failed) });
	assert.deepEqual(
		pending(["anthropic"]),
		["anthropic · usage arrives with the first response"],
	);
	assert.deepEqual(
		pending(["openai-codex"]),
		["openai-codex · no usage yet · r to fetch"],
		"an unattempted fetch still says pending, not failed",
	);
	assert.deepEqual(
		pending(["openai-codex"], ["openai-codex"]),
		["openai-codex · fetch failed · r to retry"],
	);
});

test("renderUsagePanel never presents a provider outside the current scope after a profile switch", () => {
	const codex = parseCodexUsage(CODEX_PAYLOAD, NOW);
	const nan = parseNanUsage(NAN_USAGE_REPORT, NOW);
	const lines = scopePanel([nan, codex], ["openai-codex"]);
	assert.ok(lines.some((line) => line.startsWith("✿ openai-codex · pro")));
	assert.equal(lines.some((line) => line === "nan" || line.startsWith("nan ·")), false, "the previous profile's provider is not current scope");
});

test("renderUsagePanel renders the failure note beside a retained snapshot, and only after a real failure", () => {
	const codex = parseCodexUsage(CODEX_PAYLOAD, NOW);
	const afterFailure = scopePanel([codex], ["openai-codex"], ["openai-codex"]);
	assert.match(afterFailure[0], /^✿ openai-codex · pro/, "the retained snapshot stays the provider's headline");
	assert.match(afterFailure[1], /^ {2}codex week /, "the last good snapshot survives the failed refresh");
	assert.ok(afterFailure.some((line) => /^ {2}fetch failed · r to retry$/.test(line)), "the failure is visible beside the retained snapshot");
	assert.equal(scopePanel([codex], ["openai-codex"]).some((line) => line.includes("fetch failed")), false, "a provider whose latest refresh succeeded carries no failure note");
});

test("UsageStore hands every recorded reading to its onRecord hook (the fallback cooldown listens there)", () => {
	const seen: string[] = [];
	const store = new UsageStore((usage) => seen.push(usage.provider));
	store.record({ provider: "anthropic", plan: undefined, limits: [], fetchedAt: 1 });
	assert.deepEqual(seen, ["anthropic"]);
	assert.equal(store.get("anthropic")?.provider, "anthropic");
	assert.doesNotThrow(() => new UsageStore().record({ provider: "openai", plan: undefined, limits: [], fetchedAt: 1 }));
});

test("Codex's main limit covers the whole provider; its extra limits cover one model each", () => {
	const usage = parseCodexUsage(CODEX_PAYLOAD, NOW);
	assert.deepEqual(usage.limits.map((limit) => [limit.name, limit.scope]), [["codex", "provider"], ["codex_spark", undefined]]);
});
