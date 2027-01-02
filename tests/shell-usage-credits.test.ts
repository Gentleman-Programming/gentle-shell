import assert from "node:assert/strict";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import {
	parseAnthropicHeaders,
	parseCodexUsage,
	parseNanUsage,
	renderUsageBar,
	renderUsagePanel,
} from "../lib/shell-usage.ts";

// GET /v1/usage report shape (nan.builders/docs/api, Usage tag). `credits` is
// `UsageCredits | null`; `totals.by_model` covers the requested dates only.
const NOW = 1_788_600_000_000;

const plainTheme = {
	fg(_color: string, text: string) {
		return text;
	},
};

const CREDITS = {
	period_start: "2026-08-21T00:00:00.000Z",
	period_end: "2026-09-21T00:00:00.000Z",
	allowance: 7_000,
	used: 876.4,
	remaining: 6_123.6,
	pack_credits: 0,
	pack_expires_at: null,
	frozen: false,
};

const CREDITS_REPORT = {
	object: "usage.report",
	start_date: "2026-09-01",
	end_date: "2026-09-05",
	data: [],
	totals: {
		by_model: [
			{ model: "glm5.3", credits: 500 },
			{ model: "deepseek-v4-flash", credits: 376.4 },
		],
	},
	credits: CREDITS,
};

const CODEX_PAYLOAD = {
	plan_type: "pro",
	rate_limit: { primary_window: { used_percent: 40, limit_window_seconds: 604_800, reset_at: 1_788_777_491 } },
};

test("credit plans show 12.5% used (876.4/7,000), not the 49% token reading", () => {
	const usage = parseNanUsage(CREDITS_REPORT, NOW);
	const [balance] = usage.limits;
	assert.equal(balance.name, "credits");
	assert.equal(balance.windows[0].usedPercent, (876.4 / 7_000) * 100);
	assert.equal(balance.windows[0].used, 876.4);
	assert.equal(balance.windows[0].budget, 7_000);
	assert.equal(balance.windows[0].resetAt, Date.parse("2026-09-21T00:00:00.000Z"));
	const lines = renderUsagePanel([usage], plainTheme, 120, NOW, { provider: "nan" });
	assert.ok(lines.some((line) => line.includes("12.5%")), "the exact percentage is reported");
	assert.ok(lines.some((line) => line.includes("876.4 / 7,000")), "the balance is reported in credits");
	assert.ok(lines.some((line) => line.includes("6,123.6 remaining")), "the remaining balance is reported");
	assert.ok(lines.some((line) => line.includes("2026-09-21")), "the reset date is reported");
	assert.equal(lines.some((line) => line.includes("49%")), false);
	for (const line of lines) assert.ok(visibleWidth(line) <= 120, `too wide: ${line}`);
});

test("switching models does not change the shared credit balance", () => {
	const usage = parseNanUsage(CREDITS_REPORT, NOW);
	const glm = renderUsageBar(usage, plainTheme, "glm5.3");
	const deepseek = renderUsageBar(usage, plainTheme, "deepseek-v4-flash");
	const gemma = renderUsageBar(usage, plainTheme, "gemma4");
	const noModel = renderUsageBar(usage, plainTheme);
	assert.equal(glm, deepseek);
	assert.equal(deepseek, gemma);
	assert.equal(gemma, noModel);
	assert.match(glm ?? "", /^credits [▰▱]{8} 13%$/);
});

test("a token-billed account (credits: null) marks the percentage unavailable instead of guessing", () => {
	const tokenReport = { ...CREDITS_REPORT, credits: null };
	const usage = parseNanUsage(tokenReport, NOW);
	assert.deepEqual(usage.limits, []);
	assert.ok(usage.notes?.some((note) => note.includes("percentage unavailable")));
	const lines = renderUsagePanel([usage], plainTheme, 100, NOW, { provider: "nan" });
	assert.match(lines[0], /^✿ nan$/);
	assert.ok(lines.some((line) => line.includes("percentage unavailable")));
	assert.equal(lines.some((line) => /\d+%/.test(line)), false, "no guessed percentage reaches the panel");
	assert.equal(lines.some((line) => line.includes("updated")), false);
});

test("missing or zero allowance marks the balance unavailable", () => {
	for (const credits of [undefined, {}, { ...CREDITS, allowance: 0 }, { ...CREDITS, allowance: -1 }, { ...CREDITS, used: undefined }]) {
		const usage = parseNanUsage({ ...CREDITS_REPORT, credits }, NOW);
		assert.deepEqual(usage.limits, [], JSON.stringify(credits));
		if (credits === undefined || (typeof credits === "object" && !("allowance" in credits))) {
			assert.equal(usage.notes, undefined, "an absent credit report is not a snapshot at all");
		} else {
			assert.ok(usage.notes?.some((note) => note.includes("unavailable")), JSON.stringify(credits));
			assert.equal(renderUsageBar(usage, plainTheme, "glm5.3"), undefined);
		}
	}
});

test("pack credits stay separate from the allowance", () => {
	const usage = parseNanUsage({
		...CREDITS_REPORT,
		credits: { ...CREDITS, pack_credits: 250, pack_expires_at: "2026-12-01T00:00:00.000Z" },
	}, NOW);
	assert.equal(usage.limits[0].windows[0].budget, 7_000, "packs never enlarge the allowance");
	assert.equal(usage.limits[0].windows[0].used, 876.4);
	const lines = renderUsagePanel([usage], plainTheme, 120, NOW, { provider: "nan" });
	assert.ok(lines.some((line) => line.includes("pack credits") && line.includes("250")));
	assert.ok(lines.some((line) => line.includes("2026-12-01")));
	assert.equal(lines.some((line) => line.includes("250 / 7,000")), false);
});

test("per-model rows are labeled with the window they cover and are never summed into the balance", () => {
	const usage = parseNanUsage(CREDITS_REPORT, NOW);
	assert.deepEqual(usage.limits.map((limit) => limit.name), ["credits", "glm5.3", "deepseek-v4-flash"]);
	const [balance, glm, deepseek] = usage.limits;
	assert.equal(glm.windows[0].label, "2026-09-01..2026-09-05");
	assert.equal(deepseek.windows[0].label, "2026-09-01..2026-09-05");
	assert.equal(glm.windows[0].used, undefined, "percentage-only windows cannot be aggregated as allowances");
	assert.equal(glm.windows[0].budget, undefined);
	assert.equal(glm.windows[0].resetAt, null);
	assert.equal(balance.windows[0].usedPercent, (876.4 / 7_000) * 100, "the balance is read from credits, not from the rows");
	const lines = renderUsagePanel([usage], plainTheme, 120, NOW, { provider: "nan" });
	assert.ok(lines.some((line) => line.includes("per-model rows cover")));
	assert.ok(lines.some((line) => line.includes("2026-09-01..2026-09-05")));
	assert.equal(lines.some((line) => line.includes("total")), false);
});

test("the credit meter does not require undocumented fields", () => {
	const minimal = {
		start_date: "2026-09-01",
		end_date: "2026-09-05",
		credits: { allowance: 7_000, used: 876.4, remaining: 6_123.6, period_end: "2026-09-21T00:00:00.000Z" },
		totals: { by_model: [] },
	};
	const usage = parseNanUsage(minimal, NOW);
	assert.equal(usage.limits.length, 1);
	assert.equal(usage.limits[0].windows[0].usedPercent, (876.4 / 7_000) * 100);
	assert.equal(JSON.stringify(usage).includes("model_limits"), false);
});

test("NaN stops claiming freshness; Codex and Anthropic keep their previous panels", () => {
	const nan = parseNanUsage(CREDITS_REPORT, NOW);
	assert.match(renderUsagePanel([nan], plainTheme, 100, NOW, { provider: "nan" })[0], /^✿ nan$/);
	assert.equal(nan.fetchedAt, NOW, "fetchedAt stays for the store, but is not presented as freshness");
	const codex = parseCodexUsage(CODEX_PAYLOAD, NOW);
	const claude = parseAnthropicHeaders({ "anthropic-ratelimit-unified-5h-utilization": "0.2" }, NOW);
	assert.ok(claude);
	const lines = renderUsagePanel([codex, claude], plainTheme, 100, NOW, { provider: "openai-codex" });
	assert.match(lines[0], /^✿ openai-codex · pro · updated just now$/);
	assert.match(lines[1], /^ {2}codex week /);
	assert.match(lines.find((line) => line.startsWith("anthropic")) ?? "", /updated just now/);
	assert.equal(renderUsageBar(codex, plainTheme, "gpt-5.2-codex"), "codex week ▰▰▰▱▱▱▱▱ 40%");
	assert.equal(renderUsageBar(claude, plainTheme, "claude-opus-5-5"), "claude 5h ▰▰▱▱▱▱▱▱ 20%");
	assert.equal(lines.some((line) => line.includes("credit")), false);
});
