import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import desktopRpc from "../extensions/gentle-desktop-rpc.ts";
import gentleShell from "../extensions/gentle-shell.ts";
import { DESKTOP_RPC_SCHEMA, DESKTOP_RPC_WIDGET, DesktopRpcRouter, type DesktopRpcDomain } from "../lib/desktop-rpc.ts";
import {
	DESKTOP_USAGE_EVENT,
	DESKTOP_USAGE_SERVICE_CHANNEL,
	DESKTOP_USAGE_SERVICE_SCHEMA,
	DESKTOP_USAGE_STALE_MS,
	desktopUsageStatus,
	parseUsageProviderParam,
	projectUsageEntry,
	type DesktopUsageEntry,
	type DesktopUsageOwnerEntry,
	type DesktopUsageOwnerRead,
	type DesktopUsageRecordedSnapshot,
	type DesktopUsageService,
} from "../lib/desktop-rpc-usage.ts";
import { DesktopUsageBridge, discoverDesktopUsageService } from "../lib/desktop-usage-service.ts";
import { CODEX_USAGE_URL, NAN_QUOTA_URL, parseAnthropicHeaders, parseCodexUsage, parseNanQuota, USAGE_SOURCE_EVENT, USAGE_SOURCE_SCHEMA, type ProviderUsage } from "../lib/shell-usage.ts";
import { INTERACTIVE_HOST_ENV } from "../lib/rpc-host.ts";

const NOW = 1_788_600_000_000;
// A synthetic OAuth-shaped token: only the chatgpt account claim is read, and no
// request ever leaves the in-process synthetic fetch.
const CODEX_TEST_TOKEN = `h.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-1" } })).toString("base64url")}.s`;

// ---- Fixtures ----

function codexSnapshot(fetchedAt = NOW, plan = "pro"): ProviderUsage {
	return parseCodexUsage(
		{ plan_type: plan, rate_limit: { primary_window: { used_percent: 40, limit_window_seconds: 604_800, reset_at: 1_788_777_491 } } },
		fetchedAt,
	);
}

function nanSnapshot(fetchedAt = NOW): ProviderUsage {
	return parseNanQuota({
		periodEnd: "2026-10-01T00:00:00.000Z",
		models: [{ model: "glm5.3", cap: 3_000_000_000, fullCap: 3_000_000_000, tokensUsed: 820_000_000 }],
	}, fetchedAt);
}

function anthropicSnapshot(fetchedAt = NOW): ProviderUsage {
	const usage = parseAnthropicHeaders(
		{ "anthropic-ratelimit-unified-5h-utilization": "0.25", "anthropic-ratelimit-unified-7d-utilization": "0.9" },
		fetchedAt,
	);
	assert.ok(usage);
	return usage;
}

function ownerEntry(overrides: Partial<DesktopUsageOwnerEntry> = {}): DesktopUsageOwnerEntry {
	return { provider: "openai-codex", supported: true, refreshable: true, failed: false, ...overrides };
}

function makeService(
	state: () => DesktopUsageOwnerRead,
	options: { refresh?: (provider?: string) => Promise<DesktopUsageOwnerRead> } = {},
) {
	const observers = new Set<(recorded: DesktopUsageRecordedSnapshot) => void>();
	const refreshCalls: Array<string | undefined> = [];
	const readCalls: Array<string | undefined> = [];
	const service: DesktopUsageService = {
		schema: DESKTOP_USAGE_SERVICE_SCHEMA,
		read(provider?: string) {
			readCalls.push(provider);
			const read = state();
			if (provider === undefined) return { providers: read.providers };
			// Mirror the owner: a filtered read still answers for the named provider,
			// reporting an unsupported entry when the owner knows nothing about it.
			const entry = read.providers.find((candidate) => candidate.provider === provider)
				?? { provider, supported: false, refreshable: false, failed: false };
			return { providers: [entry] };
		},
		async refresh(provider?: string) {
			refreshCalls.push(provider);
			if (options.refresh) return options.refresh(provider);
			return service.read(provider);
		},
		observe(callback) {
			observers.add(callback);
			return () => observers.delete(callback);
		},
		dispose() {
			observers.clear();
		},
	};
	return {
		service,
		observers,
		refreshCalls,
		readCalls,
		notify(recorded: DesktopUsageRecordedSnapshot) {
			for (const callback of [...observers]) callback(recorded);
		},
	};
}

function makeBridge(
	service: DesktopUsageService,
	options: { now?: () => number; staleAfterMs?: number } = {},
) {
	const bridge = new DesktopUsageBridge({} as ExtensionAPI, {
		discover: async () => service,
		now: options.now ?? (() => NOW),
		staleAfterMs: options.staleAfterMs,
	});
	bridge.attach({} as ExtensionContext);
	const events: Array<{ event: string; data: Record<string, unknown> }> = [];
	bridge.wire((event, data) => events.push({ event, data }));
	return { bridge, events };
}

// ---- Pure contract: status, projection, params ----

test("desktopUsageStatus maps owner facts to the five truthful statuses", () => {
	const base = { supported: true, refreshable: true, failed: false, now: NOW, staleAfterMs: DESKTOP_USAGE_STALE_MS };
	assert.equal(desktopUsageStatus({ ...base, fetchedAt: NOW - 60_000 }), "ok");
	assert.equal(desktopUsageStatus({ ...base, fetchedAt: NOW - DESKTOP_USAGE_STALE_MS - 1 }), "stale");
	assert.equal(desktopUsageStatus({ ...base, fetchedAt: undefined }), "pending");
	assert.equal(desktopUsageStatus({ ...base, fetchedAt: undefined, failed: true }), "failed");
	assert.equal(desktopUsageStatus({ ...base, fetchedAt: undefined, supported: false }), "unavailable");
	// A retained snapshot keeps ok/stale even after a failed refresh; only the age speaks.
	assert.equal(desktopUsageStatus({ ...base, fetchedAt: NOW - 60_000, failed: true }), "ok");
	// Anthropic is header-driven: its snapshot never ages into stale.
	assert.equal(
		desktopUsageStatus({ ...base, refreshable: false, fetchedAt: NOW - DESKTOP_USAGE_STALE_MS - 1 }),
		"ok",
	);
});

test("projectUsageEntry keeps only safe fields and the plan only when already public", () => {
	const codex = projectUsageEntry("openai-codex", "ok", codexSnapshot());
	assert.equal(codex.provider, "openai-codex");
	assert.equal(codex.status, "ok");
	assert.equal(codex.plan, "pro");
	assert.equal(codex.fetchedAt, NOW);
	assert.deepEqual(codex.limits?.[0].windows, [
		{ label: "week", usedPercent: 40, windowSeconds: 604_800, resetAt: 1_788_777_491_000 },
	]);
	assert.equal("scope" in (codex.limits?.[0] ?? {}), false, "the internal scope marker never crosses the wire");

	const anthropic = projectUsageEntry("anthropic", "ok", anthropicSnapshot());
	assert.equal("plan" in anthropic, false, "an absent plan is not invented");
	assert.deepEqual(
		anthropic.limits?.[0].windows.map((window) => `${window.label}:${window.usedPercent}`),
		["5h:25", "week:90"],
	);

	const nan = projectUsageEntry("nan", "ok", nanSnapshot());
	assert.equal(nan.limits?.[0].windows[0].used, 820_000_000, "NaN's raw allowance numbers are safe and kept");
	assert.equal(JSON.stringify(codex).includes("example.com"), false);
});

test("parseUsageProviderParam accepts empty or exactly one provider and rejects the rest", () => {
	assert.deepEqual(parseUsageProviderParam({}), { provider: undefined });
	assert.deepEqual(parseUsageProviderParam({ provider: "nan" }), { provider: "nan" });
	for (const params of [
		{ provider: 7 },
		{ provider: "" },
		{ unexpected: true },
		{ provider: "nan", extra: true },
		{ provider: "nan", provider2: "codex" },
	]) {
		const parsed = parseUsageProviderParam(params);
		assert.equal("error" in parsed, true, JSON.stringify(params));
		assert.deepEqual((parsed as { error: unknown }).error, { code: "invalid_request", message: "Invalid subscription usage parameters" });
	}
});

// ---- Bridge: reads ----

test("get_subscription_usage projects supported providers with truthful statuses", async () => {
	const read: DesktopUsageOwnerRead = {
		providers: [
			ownerEntry({ provider: "openai-codex", snapshot: codexSnapshot() }),
			ownerEntry({ provider: "nan", snapshot: nanSnapshot(NOW - DESKTOP_USAGE_STALE_MS - 1) }),
			ownerEntry({ provider: "anthropic", supported: true, refreshable: false, failed: false }),
			ownerEntry({ provider: "acme-cloud", snapshot: undefined, failed: true }),
			ownerEntry({ provider: "mystery", supported: false, refreshable: false, failed: false }),
		],
	};
	const { bridge, events } = makeBridge(makeService(() => read).service);
	const outcome = await bridge.handle("get_subscription_usage", {});
	assert.equal(outcome.ok, true);
	const providers = (outcome.data as { providers: DesktopUsageEntry[] }).providers;
	assert.deepEqual(
		providers.map((entry) => [entry.provider, entry.status]),
		[
			["openai-codex", "ok"],
			["nan", "stale"],
			["anthropic", "pending"],
			["acme-cloud", "failed"],
			["mystery", "unavailable"],
		],
	);
	assert.equal("refresh" in providers[0], false, "a read never reports a refresh disposition");
	assert.equal("plan" in (providers.find((entry) => entry.provider === "anthropic") ?? {}), false);
	assert.equal(events.length, 0, "a read never emits an event");
});

test("a provider filter narrows the read to one provider and unknown providers answer unavailable", async () => {
	const read: DesktopUsageOwnerRead = {
		providers: [
			ownerEntry({ provider: "openai-codex", snapshot: codexSnapshot() }),
			ownerEntry({ provider: "nan", snapshot: nanSnapshot() }),
		],
	};
	const { bridge } = makeBridge(makeService(() => read).service);

	const filtered = await bridge.handle("get_subscription_usage", { provider: "nan" });
	const filteredProviders = (filtered as { ok: true; data: { providers: DesktopUsageEntry[] } }).data.providers;
	assert.equal(filteredProviders.length, 1);
	assert.equal(filteredProviders[0].provider, "nan");
	assert.equal(filteredProviders[0].status, "ok");

	const unknown = await bridge.handle("get_subscription_usage", { provider: "mystery" });
	const unknownProviders = (unknown as { ok: true; data: { providers: DesktopUsageEntry[] } }).data.providers;
	assert.deepEqual(unknownProviders, [{ provider: "mystery", status: "unavailable" }]);
});

test("invalid params are typed rejections without events", async () => {
	const { bridge, events } = makeBridge(makeService(() => ({ providers: [] })).service);
	for (const params of [{ provider: 7 }, { provider: "" }, { unexpected: true }]) {
		const outcome = await bridge.handle("get_subscription_usage", params);
		assert.equal(outcome.ok, false);
		assert.deepEqual(outcome.error, { code: "invalid_request", message: "Invalid subscription usage parameters" });
	}
	assert.equal(events.length, 0);
});

test("no owner answers usage_unavailable without inventing data", async () => {
	const bridge = new DesktopUsageBridge({} as ExtensionAPI, { discover: async () => undefined, now: () => NOW });
	bridge.attach({} as ExtensionContext);
	const outcome = await bridge.handle("get_subscription_usage", {});
	assert.equal(outcome.ok, false);
	assert.deepEqual(outcome.error, { code: "usage_unavailable", message: "Usage owner unavailable for this session" });
});

// ---- Bridge: refresh ----

test("refresh_subscription_usage delegates to the owner and returns response before one rate_limit event", async () => {
	let snapshot: ProviderUsage | undefined;
	const { service, refreshCalls } = makeService(
		() => ({ providers: [ownerEntry({ provider: "openai-codex", snapshot })] }),
		{
			refresh: async (provider) => {
				snapshot = codexSnapshot(NOW + 1);
				return { providers: [ownerEntry({ provider: "openai-codex", snapshot })] };
			},
		},
	);
	const { bridge, events } = makeBridge(service);

	const outcome = await bridge.handle("refresh_subscription_usage", { provider: "openai-codex" });
	assert.equal(outcome.ok, true);
	assert.deepEqual(refreshCalls, ["openai-codex"], "the provider filter is forwarded to the owner refresh");
	const providers = (outcome.data as { providers: DesktopUsageEntry[] }).providers;
	assert.equal(providers[0].status, "ok");
	assert.equal(providers[0].fetchedAt, NOW + 1);
	assert.equal(outcome.event?.name, DESKTOP_USAGE_EVENT);
	assert.deepEqual(outcome.event?.data, {
		source: "refresh",
		snapshots: [{ provider: "openai-codex", status: "ok", fetchedAt: NOW + 1, plan: "pro", limits: providers[0].limits }],
	});
	assert.equal(events.length, 0, "the refresh event rides the outcome, not the async emit path");
});

test("the router publishes the refresh response before its single rate_limit event", async () => {
	// A fresh owner whose every refresh advances the snapshot, so the outcome
	// always carries exactly one changed snapshot.
	let snapshot: ProviderUsage | undefined;
	let stamp = NOW;
	const { service } = makeService(
		() => ({ providers: [ownerEntry({ provider: "openai-codex", snapshot })] }),
		{
			refresh: async () => {
				stamp += 1;
				snapshot = codexSnapshot(stamp);
				return { providers: [ownerEntry({ provider: "openai-codex", snapshot })] };
			},
		},
	);
	const bridge = new DesktopUsageBridge({} as ExtensionAPI, { discover: async () => service, now: () => NOW });
	bridge.attach({} as ExtensionContext);
	const domain: DesktopRpcDomain = (method, params) => bridge.handle(method, params as Record<string, unknown>);
	const lines: string[] = [];
	const router = new DesktopRpcRouter(
		["capabilities", "get_snapshot", "get_subscription_usage", "refresh_subscription_usage"],
		[DESKTOP_USAGE_EVENT],
		undefined,
		domain,
	);
	router.start((line) => lines.push(line));
	await router.handle(JSON.stringify({ schema: DESKTOP_RPC_SCHEMA, requestId: "refresh-1", method: "refresh_subscription_usage", params: { provider: "openai-codex" } }));
	assert.deepEqual(lines.map((line) => JSON.parse(line).kind), ["response", "event"]);
	const event = JSON.parse(lines[1]);
	assert.equal(event.seq, 1);
	assert.equal(event.event, DESKTOP_USAGE_EVENT);
	assert.deepEqual(event.data, { source: "refresh", snapshots: [{ provider: "openai-codex", status: "ok", fetchedAt: NOW + 1, plan: "pro", limits: JSON.parse(lines[0]).data.providers[0].limits }] });
});

test("an Anthropic refresh is a typed no-op with no event", async () => {
	const read: DesktopUsageOwnerRead = {
		providers: [ownerEntry({ provider: "anthropic", supported: true, refreshable: false, failed: false })],
	};
	const { service, refreshCalls } = makeService(() => read);
	const { bridge } = makeBridge(service);

	const outcome = await bridge.handle("refresh_subscription_usage", { provider: "anthropic" });
	assert.equal(outcome.ok, true);
	const providers = (outcome.data as { providers: DesktopUsageEntry[] }).providers;
	assert.deepEqual(providers, [{ provider: "anthropic", status: "pending", refresh: "unsupported" }]);
	assert.equal(outcome.event, undefined, "a no-op refresh never emits a duplicate event");
	assert.deepEqual(refreshCalls, ["anthropic"], "the owner is still asked, and its own refreshUsage skips the fetch");
});

test("refreshing an unknown provider answers unavailable without a refresh marker or event", async () => {
	const { service, refreshCalls } = makeService(() => ({ providers: [] }));
	const { bridge } = makeBridge(service);
	const outcome = await bridge.handle("refresh_subscription_usage", { provider: "mystery" });
	assert.equal(outcome.ok, true);
	const providers = (outcome.data as { providers: DesktopUsageEntry[] }).providers;
	assert.deepEqual(providers, [{ provider: "mystery", status: "unavailable" }]);
	assert.equal(outcome.event, undefined);
	assert.deepEqual(refreshCalls, ["mystery"], "the owner still answers the named provider");
});

test("a failed refresh emits no event and reports the truthful failed status", async () => {
	const read: DesktopUsageOwnerRead = {
		providers: [ownerEntry({ provider: "openai-codex", failed: true })],
	};
	const { bridge } = makeBridge(makeService(() => read).service);
	const outcome = await bridge.handle("refresh_subscription_usage", { provider: "openai-codex" });
	assert.equal(outcome.ok, true);
	const providers = (outcome.data as { providers: DesktopUsageEntry[] }).providers;
	assert.equal(providers[0].status, "failed");
	assert.equal(outcome.event, undefined);
});

test("a throwing refresh never leaks raw owner errors", async () => {
	const { service } = makeService(() => ({ providers: [ownerEntry()] }), {
		refresh: async () => { throw new Error("secret-token-xyz /etc/passwd https://chatgpt.com/wham"); },
	});
	const { bridge } = makeBridge(service);
	const outcome = await bridge.handle("refresh_subscription_usage", { provider: "openai-codex" });
	assert.equal(outcome.ok, true);
	const text = JSON.stringify(outcome);
	assert.equal(text.includes("secret-token-xyz"), false);
	assert.equal(text.includes("/etc/passwd"), false);
	assert.equal(text.includes("chatgpt.com"), false);
	assert.equal(outcome.event, undefined);
});

test("a scope-filtered refresh that never fetched reports refresh out_of_scope with no event", async () => {
	const snapshot = codexSnapshot(NOW);
	const { service } = makeService(() => ({ providers: [ownerEntry({ provider: "openai-codex", snapshot })] }), {
		refresh: async () => ({
			providers: [
				{ provider: "openai-codex", supported: true, refreshable: true, failed: false, outOfScope: true, snapshot },
			],
		}),
	});
	const { bridge } = makeBridge(service);
	const outcome = await bridge.handle("refresh_subscription_usage", { provider: "openai-codex" });
	assert.equal(outcome.ok, true);
	const providers = (outcome.data as { providers: DesktopUsageEntry[] }).providers;
	assert.equal(providers[0].provider, "openai-codex");
	assert.equal(providers[0].status, "ok", "the current snapshot is preserved");
	assert.equal(providers[0].fetchedAt, NOW);
	assert.equal(providers[0].refresh, "out_of_scope");
	assert.equal(outcome.event, undefined, "an out-of-scope no-op emits nothing");
});

test("changedSnapshots compares content, not only fetchedAt", async () => {
	const make = (usedPercent: number, fetchedAt: number) => parseCodexUsage(
		{ plan_type: "pro", rate_limit: { primary_window: { used_percent: usedPercent, limit_window_seconds: 604_800, reset_at: 1_788_777_491 } } },
		fetchedAt,
	);

	// A changed payload in the same millisecond emits exactly one event.
	let sameMs = make(40, NOW);
	const { service: sameMsService } = makeService(
		() => ({ providers: [ownerEntry({ provider: "openai-codex", snapshot: sameMs })] }),
		{ refresh: async () => { sameMs = make(65, NOW); return { providers: [ownerEntry({ provider: "openai-codex", snapshot: sameMs })] }; } },
	);
	const changed = await makeBridge(sameMsService).bridge.handle("refresh_subscription_usage", { provider: "openai-codex" });
	assert.equal(changed.ok, true);
	const changedEvent = (changed as { ok: true; event?: { name: string; data: Record<string, unknown> } }).event;
	assert.equal(changedEvent?.name, DESKTOP_USAGE_EVENT);
	assert.equal((changedEvent?.data as { source: string }).source, "refresh");
	assert.equal((changedEvent?.data as { snapshots: unknown[] }).snapshots.length, 1);

	// Byte-equivalent data at a later timestamp stays a no-op.
	let equivalent = make(40, NOW);
	const { service: equivalentService } = makeService(
		() => ({ providers: [ownerEntry({ provider: "openai-codex", snapshot: equivalent })] }),
		{ refresh: async () => { equivalent = make(40, NOW + 1000); return { providers: [ownerEntry({ provider: "openai-codex", snapshot: equivalent })] }; } },
	);
	const noop = await makeBridge(equivalentService).bridge.handle("refresh_subscription_usage", { provider: "openai-codex" });
	assert.equal(noop.ok, true);
	assert.equal(noop.event, undefined, "identical content is never re-emitted");
});

test("an owner that omits recorded keeps the legacy before/after comparison", async () => {
	const make = (usedPercent: number, fetchedAt: number) => parseCodexUsage(
		{ plan_type: "pro", rate_limit: { primary_window: { used_percent: usedPercent, limit_window_seconds: 604_800, reset_at: 1_788_777_491 } } },
		fetchedAt,
	);
	const before = make(40, NOW);
	const after = make(65, NOW + 1000);
	// A legacy v1 owner never answers `recorded`: it reports only the providers it
	// holds, so content that changed across the two reads is the whole report.
	const { service } = makeService(
		() => ({ providers: [ownerEntry({ provider: "openai-codex", snapshot: before })] }),
		{ refresh: async () => ({ providers: [ownerEntry({ provider: "openai-codex", snapshot: after })] }) },
	);
	const manual = await makeBridge(service).bridge.handle("refresh_subscription_usage", { provider: "openai-codex" });
	assert.equal(manual.ok, true);
	const outcome = manual as { ok: true; event?: { name: string; data: Record<string, unknown> } };
	assert.equal(outcome.event?.name, DESKTOP_USAGE_EVENT);
	assert.equal((outcome.event?.data as { source?: string }).source, "refresh");
	assert.deepEqual(
		(outcome.event?.data as { snapshots?: DesktopUsageEntry[] }).snapshots?.map(usedPercents),
		[[65]],
		"the omission is the only state that still diffs the two reads",
	);
});

test("an explicit empty recorded answer suppresses the event and keeps the provider read", async () => {
	const make = (usedPercent: number, fetchedAt: number) => parseCodexUsage(
		{ plan_type: "pro", rate_limit: { primary_window: { used_percent: usedPercent, limit_window_seconds: 604_800, reset_at: 1_788_777_491 } } },
		fetchedAt,
	);
	const before = make(40, NOW);
	const after = make(65, NOW + 1000);
	// An empty array is the owner's own "this invocation recorded nothing": a
	// no-op it already knows, whose answer is still the truthful read.
	const { service } = makeService(
		() => ({ providers: [ownerEntry({ provider: "openai-codex", snapshot: before })] }),
		{ refresh: async () => ({ providers: [ownerEntry({ provider: "openai-codex", snapshot: after })], recorded: [] }) },
	);
	const manual = await makeBridge(service).bridge.handle("refresh_subscription_usage", { provider: "openai-codex" });
	assert.equal(manual.ok, true);
	const outcome = manual as { ok: true; event?: unknown; data: { providers: DesktopUsageEntry[] } };
	assert.equal(outcome.event, undefined, "an explicit empty answer attributes nothing to this invocation");
	assert.equal(outcome.data.providers.length, 1, "the provider read is preserved");
	assert.equal(outcome.data.providers[0].provider, "openai-codex");
	assert.equal(outcome.data.providers[0].status, "ok");
	assert.equal(outcome.data.providers[0].fetchedAt, NOW + 1000);
	assert.deepEqual(usedPercents(outcome.data.providers[0]), [65]);
});

test("a recorded field that is present but unusable suppresses the event and keeps the provider read", async () => {
	const make = (usedPercent: number, fetchedAt: number) => parseCodexUsage(
		{ plan_type: "pro", rate_limit: { primary_window: { used_percent: usedPercent, limit_window_seconds: 604_800, reset_at: 1_788_777_491 } } },
		fetchedAt,
	);
	// A present field proves the owner answers per invocation, whether or not its
	// value can be used: a malformed non-array is `recorded nothing`, never a
	// legacy owner whose snapshots another invocation wrote. A present array of
	// unusable entries keeps the same per-record defensive parse.
	for (const malformed of ["recorded-nothing", null, {}, 0, [null, "not-a-record"]]) {
		const before = make(40, NOW);
		const after = make(65, NOW + 1000);
		const { service } = makeService(
			() => ({ providers: [ownerEntry({ provider: "openai-codex", snapshot: before })] }),
			{ refresh: async () => ({ providers: [ownerEntry({ provider: "openai-codex", snapshot: after })], recorded: malformed } as unknown as DesktopUsageOwnerRead) },
		);
		const manual = await makeBridge(service).bridge.handle("refresh_subscription_usage", { provider: "openai-codex" });
		assert.equal(manual.ok, true);
		const outcome = manual as { ok: true; event?: unknown; data: { providers: DesktopUsageEntry[] } };
		assert.equal(
			outcome.event,
			undefined,
			`a present recorded value (${JSON.stringify(malformed)}) never falls back to the content comparison`,
		);
		assert.equal(outcome.data.providers.length, 1, "the provider read is preserved");
		assert.equal(outcome.data.providers[0].provider, "openai-codex");
		assert.equal(outcome.data.providers[0].status, "ok");
		assert.equal(outcome.data.providers[0].fetchedAt, NOW + 1000);
		assert.deepEqual(usedPercents(outcome.data.providers[0]), [65]);
	}
});

// ---- Bridge: header-driven events and stale sessions ----

test("header-driven snapshots become rate_limit events with source response through the router", async () => {
	const { service, notify } = makeService(() => ({ providers: [] }));
	const { bridge, events } = makeBridge(service);
	// Discovery subscribes the observer before any header arrives.
	await bridge.handle("get_subscription_usage", {});

	notify({ provider: "anthropic", usage: anthropicSnapshot() });
	assert.equal(events.length, 1);
	assert.equal(events[0].event, DESKTOP_USAGE_EVENT);
	assert.deepEqual(events[0].data, {
		source: "response",
		snapshots: [
			{
				provider: "anthropic",
				status: "ok",
				fetchedAt: NOW,
				limits: [{ name: "claude", windows: [{ label: "5h", usedPercent: 25, windowSeconds: 18_000, resetAt: null }, { label: "week", usedPercent: 90, windowSeconds: 604_800, resetAt: null }], limitReached: false }],
			},
		],
	});

	// A malformed recording (wrong provider, or raw header text) is dropped.
	notify({ provider: "anthropic", usage: { provider: "openai-codex", plan: undefined, fetchedAt: NOW, limits: [] } });
	assert.equal(events.length, 1, "a recording naming another provider is never projected");
});

test("session reset disconnects observers and drops stale async outcomes", async () => {
	let release: (() => void) | undefined;
	const gate = new Promise<void>((resolve) => { release = resolve; });
	const { service, notify } = makeService(
		() => ({ providers: [ownerEntry()] }),
		{ refresh: async () => { await gate; return { providers: [ownerEntry({ snapshot: codexSnapshot() })] }; } },
	);
	const bridge = new DesktopUsageBridge({} as ExtensionAPI, { discover: async () => service, now: () => NOW });
	bridge.attach({} as ExtensionContext);
	const events: Array<{ event: string; data: Record<string, unknown> }> = [];
	bridge.wire((event, data) => events.push({ event, data }));

	// Subscribe the observer, then reset before the header arrives.
	await bridge.handle("get_subscription_usage", {});
	bridge.reset();
	notify({ provider: "anthropic", usage: anthropicSnapshot() });
	assert.equal(events.length, 0, "a disposed session never delivers a header event");

	// A refresh that resolves after the session was replaced is dropped.
	bridge.attach({} as ExtensionContext);
	bridge.wire((event, data) => events.push({ event, data }));
	const pending = bridge.handle("refresh_subscription_usage", { provider: "openai-codex" });
	bridge.reset();
	release!();
	const outcome = await pending;
	assert.equal(outcome.ok, false, "a stale refresh resolves to a safe typed answer");
	assert.deepEqual(outcome.error, { code: "usage_unavailable", message: "Usage owner unavailable for this session" });
	assert.equal(events.length, 0);
});

test("a late discovery after reset is disposed and never cached for the next session", async () => {
	let releaseOld: (service: DesktopUsageService) => void = () => {};
	const oldGate = new Promise<DesktopUsageService>((resolve) => { releaseOld = resolve; });
	const disposed: string[] = [];
	const { service: oldService } = makeService(() => ({ providers: [] }));
	const originalDispose = oldService.dispose.bind(oldService);
	oldService.dispose = () => { disposed.push("old"); originalDispose(); };
	const { service: newService } = makeService(() => ({
		providers: [ownerEntry({ provider: "nan", snapshot: nanSnapshot() })],
	}));

	let discoverCount = 0;
	const bridge = new DesktopUsageBridge({} as ExtensionAPI, {
		discover: () => { discoverCount += 1; return discoverCount === 1 ? oldGate : Promise.resolve(newService); },
		now: () => NOW,
	});
	bridge.attach({} as ExtensionContext);
	const first = bridge.handle("get_subscription_usage", {});
	bridge.reset();
	releaseOld(oldService);
	const firstOutcome = await first;
	assert.equal(firstOutcome.ok, false, "the superseded discovery answers unavailable");
	assert.deepEqual(disposed, ["old"], "the late adapter is disposed, never cached");

	// The next session must discover its own owner, not reuse the stale one.
	bridge.attach({} as ExtensionContext);
	bridge.wire(() => {});
	const second = await bridge.handle("get_subscription_usage", {});
	assert.equal(second.ok, true);
	assert.equal(discoverCount, 2);
	const providers = (second as { ok: true; data: { providers: DesktopUsageEntry[] } }).data.providers;
	assert.equal(providers[0].provider, "nan");
});

// ---- Discovery: versioned, defensive adapter ----

test("discoverDesktopUsageService accepts the versioned adapter and ignores malformed responders", async () => {
	const listeners = new Map<string, (value: unknown) => void>();
	const pi = {
		events: {
			on(name: string, handler: (value: unknown) => void) { listeners.set(name, handler); return () => listeners.delete(name); },
			emit(name: string, value: unknown) { listeners.get(name)?.(value); },
		},
	} as unknown as ExtensionAPI;
	const ctx = {} as ExtensionContext;

	// A well-formed responder resolves.
	listeners.set(DESKTOP_USAGE_SERVICE_CHANNEL, (payload) => {
		const request = payload as { respond(service: unknown): void };
		request.respond({
			schema: DESKTOP_USAGE_SERVICE_SCHEMA,
			read: () => ({ providers: [] }),
			refresh: async () => ({ providers: [] }),
			observe: () => () => {},
			dispose: () => {},
		});
	});
	const service = await discoverDesktopUsageService(pi, ctx);
	assert.equal(service?.schema, DESKTOP_USAGE_SERVICE_SCHEMA);

	// A wrong-schema or missing-method responder is ignored and the discovery times out closed.
	listeners.set(DESKTOP_USAGE_SERVICE_CHANNEL, (payload) => {
		(payload as { respond(service: unknown): void }).respond({ schema: "gentle-pi.desktop-usage-service/v0", read: () => ({ providers: [] }) });
	});
	assert.equal(await discoverDesktopUsageService(pi, ctx), undefined);
});

// ---- Real owner service: Claude 5h/7d windows from response headers ----

function gentleShellHarness(t: test.TestContext, options: { hasUI?: boolean; now?: () => number; fetch?: typeof fetch; apiKeys?: Record<string, string> } = {}) {
	const home = mkdtempSync(join(tmpdir(), "desktop-usage-owner-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const handlers = new Map<string, Array<(event: any, ctx: any) => unknown>>();
	const listeners = new Map<string, (value: unknown) => void>();
	const fetchCalls: unknown[] = [];
	const pi = {
		on(name: string, handler: any) { handlers.set(name, [...(handlers.get(name) ?? []), handler]); },
		events: {
			on(name: string, handler: (value: unknown) => void) { listeners.set(name, handler); return () => { if (listeners.get(name) === handler) listeners.delete(name); }; },
			emit(name: string, value: unknown) { listeners.get(name)?.(value); },
		},
		registerCommand(_name: string, _command: any) {},
		registerShortcut(_key: string, _registration: any) {},
		registerTool(_tool: any) {},
		registerMessageRenderer(_type: string, _renderer: any) {},
		getThinkingLevel() { return "medium"; },
		getCommands() { return []; },
		sendUserMessage(_content: string, _options?: unknown) {},
		appendEntry(_customType: string, _data: unknown) {},
		async exec(_command: string, _args: string[]) { return { stdout: "", stderr: "", code: 0, killed: false }; },
	} as unknown as ExtensionAPI;
	gentleShell(pi, { GENTLE_PI_CONFIG_HOME: home, GENTLE_PI_SHELL_CHANGES_WATCH_MS: "off" }, {
		fetch: options.fetch ?? ((async (...args: unknown[]) => { fetchCalls.push(args); throw new Error("network forbidden in test"); }) as unknown as typeof fetch),
		now: options.now ?? (() => NOW),
		resolveWorktree: () => ({ root: "/repo", commonDir: "/repo/.git" }),
		gitRunner: () => async () => ({ stdout: "", stderr: "", code: 0, killed: false }),
		rootExists: () => true,
	});
	const ctx = {
		mode: "rpc",
		hasUI: options.hasUI ?? true,
		cwd: "/repo",
		model: { id: "claude-opus-5-5", provider: "anthropic", reasoning: true, contextWindow: 272_000 },
		sessionManager: { getSessionId: () => "session-1", getEntries: () => [], getCwd: () => "/repo", getSessionName: () => "s" },
		modelRegistry: { isUsingOAuth: () => true, getApiKeyForProvider: async (provider: string) => options.apiKeys?.[provider] },
		getContextUsage: () => ({ tokens: 0, contextWindow: 272_000, percent: 0 }),
		ui: {
			setWidget: () => {},
			setStatus: () => {},
			notify: () => {},
			getAllThemes: () => [],
			setFooter: () => {},
			setEditorComponent: () => {},
		},
	} as unknown as ExtensionContext;
	return { pi, handlers, ctx, fetchCalls, home };
}

test("the real owner service delivers Claude 5h/7d windows from response headers as structured rate_limit snapshots", async (t) => {
	const { pi, handlers, ctx } = gentleShellHarness(t);
	const service = await discoverDesktopUsageService(pi, ctx);
	assert.ok(service, "the owner seam must answer in-process");

	const recorded: DesktopUsageRecordedSnapshot[] = [];
	const unsubscribe = service.observe((snapshot) => recorded.push(snapshot));
	for (const handler of handlers.get("after_provider_response") ?? []) {
		handler(
			{ status: 200, headers: { "anthropic-ratelimit-unified-5h-utilization": "0.25", "anthropic-ratelimit-unified-7d-utilization": "0.9" } },
			ctx,
		);
	}
	assert.equal(recorded.length, 1, "one header response records exactly one snapshot");
	assert.equal(recorded[0].provider, "anthropic");
	assert.deepEqual(
		recorded[0].usage.limits[0].windows.map((window) => `${window.label}:${window.usedPercent}`),
		["5h:25", "week:90"],
		"the structured windows arrive already parsed, never as header text",
	);
	assert.equal(recorded[0].usage.provider, "anthropic");

	unsubscribe();
	service.dispose();
	// A second response after unsubscribe/dispose reaches no consumer.
	for (const handler of handlers.get("after_provider_response") ?? []) {
		handler({ status: 200, headers: { "anthropic-ratelimit-unified-5h-utilization": "0.5" } }, ctx);
	}
	assert.equal(recorded.length, 1);
});

test("the real owner answers an out-of-scope refresh without attempting a fetch", async (t) => {
	const { pi, ctx, fetchCalls } = gentleShellHarness(t);
	const service = await discoverDesktopUsageService(pi, ctx);
	assert.ok(service);
	// The session model is anthropic, so openai-codex is outside the scope.
	const read = await service.refresh("openai-codex");
	assert.equal(read.providers.length, 1);
	assert.equal(read.providers[0].provider, "openai-codex");
	assert.equal(read.providers[0].outOfScope, true);
	assert.equal(read.providers[0].snapshot, undefined);
	assert.equal(fetchCalls.length, 0, "an out-of-scope refresh never reaches the fetcher");
	service.dispose();
});

test("the real owner hands every Desktop observer its own envelope", async (t) => {
	// Consumers are independent of each other, as they were when the header path
	// allocated one envelope per observer: what one writes to its envelope never
	// reaches a sibling. The snapshot inside stays the owner's single object.
	const { pi, handlers, ctx } = gentleShellHarness(t);
	const service = await discoverDesktopUsageService(pi, ctx);
	assert.ok(service);
	const written: DesktopUsageRecordedSnapshot[] = [];
	const received: DesktopUsageRecordedSnapshot[] = [];
	const mutate = service.observe((recorded) => {
		written.push(recorded);
		recorded.provider = "mutated-by-sibling";
	});
	const unsubscribe = service.observe((recorded) => received.push(recorded));
	for (const handler of handlers.get("after_provider_response") ?? []) {
		handler({ status: 200, headers: { "anthropic-ratelimit-unified-5h-utilization": "0.25" } }, ctx);
	}
	mutate();
	unsubscribe();
	service.dispose();
	assert.equal(received.length, 1, "every subscribed observer receives the recording");
	assert.equal(received[0].provider, "anthropic", "a sibling's write to its own envelope never reaches this observer");
	assert.equal(written[0].provider, "mutated-by-sibling", "each observer really did receive a writable envelope");
	assert.equal(received[0].usage, written[0].usage, "the snapshot itself is still the owner's one object: the isolation is shallow");
});

// ---- Real owner + real bridge: automatic external-source refresh ----

test("an automatic scoped refresh of a USAGE_SOURCE_EVENT source records usage and publishes one rate_limit event", async (t) => {
	// The advertised rate_limit event covers every recording the owner makes, not
	// only response-carried headers: a generic external source that enters through
	// the real registration event is refreshed automatically for the session's own
	// provider, and that recorded snapshot must reach an already subscribed Desktop
	// consumer without anyone asking for a manual refresh first.
	const { pi, handlers, ctx } = gentleShellHarness(t);
	// The generic provider is the session's own, so the owner's scope targets it.
	Object.assign((ctx as unknown as { model: object }).model, { provider: "acme-cloud" });

	const bridge = new DesktopUsageBridge(pi, { now: () => NOW });
	bridge.attach(ctx);
	const events: Array<{ event: string; data: Record<string, unknown> }> = [];
	bridge.wire((event, data) => events.push({ event, data }));

	let fetches = 0;
	let firstFetchStarted: () => void = () => {};
	const firstStarted = new Promise<void>((resolve) => { firstFetchStarted = resolve; });
	let releaseFirst: (usage: ProviderUsage) => void = () => {};
	const firstResult = new Promise<ProviderUsage>((resolve) => { releaseFirst = resolve; });

	// The generic source enters through the documented registration event; its
	// first fetch is held at a barrier so the subscription below cannot race it.
	pi.events.emit(USAGE_SOURCE_EVENT, {
		schema: USAGE_SOURCE_SCHEMA,
		provider: "acme-cloud",
		pendingNote: "acme quota",
		fetch: async () => {
			fetches += 1;
			if (fetches === 1) {
				firstFetchStarted();
				return firstResult;
			}
			return acmeUsage(65, NOW);
		},
	});

	// An open Desktop usage consumer: the read discovers the real owner through the
	// real service channel and subscribes its observer before the refresh runs.
	const pending = await bridge.handle("get_subscription_usage", {});
	assert.equal(pending.ok, true);
	assert.deepEqual((pending as { ok: true; data: { providers: DesktopUsageEntry[] } }).data.providers, [
		{ provider: "acme-cloud", status: "pending" },
	], "the registered source is visible as a supported, refreshable provider with no snapshot yet");
	assert.equal(events.length, 0, "a read never emits a rate_limit event");

	// An ordinary turn end refreshes the session scope on its own; no Desktop
	// refresh request happens anywhere in this test.
	for (const handler of handlers.get("agent_end") ?? []) await handler({}, ctx);
	await firstStarted;
	releaseFirst(acmeUsage(40, NOW));
	// From the release onward the owner's fetch chain is promise-only, so one
	// macrotask boundary settles the recording and any event it publishes.
	await new Promise<void>((resolve) => setImmediate(resolve));

	const recorded = await bridge.handle("get_subscription_usage", {});
	assert.equal(recorded.ok, true);
	const providers = (recorded as { ok: true; data: { providers: DesktopUsageEntry[] } }).data.providers;
	assert.equal(providers.length, 1);
	assert.equal(providers[0].provider, "acme-cloud");
	assert.equal(providers[0].status, "ok", "the automatic refresh recorded the external snapshot in the owner store");
	assert.equal(providers[0].fetchedAt, NOW);
	assert.deepEqual(providers[0].limits?.[0].windows, [
		{ label: "week", usedPercent: 40, windowSeconds: 604_800, resetAt: null },
	]);
	const automaticEvents = [...events];

	// A manual refresh of changed data still answers with exactly one event, and
	// that same response is never duplicated through the asynchronous path.
	const manual = await bridge.handle("refresh_subscription_usage", { provider: "acme-cloud" });
	assert.equal(manual.ok, true);
	const manualEvent = (manual as { ok: true; event?: { name: string; data: Record<string, unknown> } }).event;
	assert.equal(manualEvent?.name, DESKTOP_USAGE_EVENT);
	assert.equal((manualEvent?.data as { source?: string }).source, "refresh");
	const manualSnapshots = (manualEvent?.data as { snapshots?: DesktopUsageEntry[] }).snapshots;
	assert.equal(manualSnapshots?.length, 1, "one event for the manual refresh's changed data");
	assert.equal(manualSnapshots?.[0].limits?.[0].windows[0].usedPercent, 65);
	assert.equal(events.length, automaticEvents.length, "the manual response never duplicates its event asynchronously");
	assert.equal(fetches, 2, "the manual refresh is the only other fetch: the automatic one is not repeated");

	// The regression: the automatic refresh's recording is data the owner already
	// holds, so it owes the advertised event exactly once, before any manual refresh.
	assert.equal(
		automaticEvents.length,
		1,
		`the automatic refresh must publish exactly one ${DESKTOP_USAGE_EVENT} event; observed ${automaticEvents.length}`,
	);
	assert.equal(automaticEvents[0].event, DESKTOP_USAGE_EVENT);
	const data = automaticEvents[0].data as { source?: unknown; snapshots?: DesktopUsageEntry[] };
	assert.equal(data.source, "refresh", "the owner's fetch cycle, never a response header, produced this event");
	assert.equal(data.snapshots?.length, 1);
	assert.equal(data.snapshots?.[0].provider, "acme-cloud");
	assert.equal(data.snapshots?.[0].status, "ok");
	assert.equal(data.snapshots?.[0].fetchedAt, NOW);
	assert.deepEqual(data.snapshots?.[0].limits?.[0].windows, [
		{ label: "week", usedPercent: 40, windowSeconds: 604_800, resetAt: null },
	]);
});

test("a response-header recording from the real owner still reaches the bridge as source response", async (t) => {
	// The automatic-refresh broadcast shares one guarded observer loop with the
	// header path: the header origin and its wired event stay exactly as before.
	const { pi, handlers, ctx } = gentleShellHarness(t);
	const bridge = new DesktopUsageBridge(pi, { now: () => NOW });
	bridge.attach(ctx);
	const events: Array<{ event: string; data: Record<string, unknown> }> = [];
	bridge.wire((event, data) => events.push({ event, data }));
	const opened = await bridge.handle("get_subscription_usage", {});
	assert.equal(opened.ok, true);

	for (const handler of handlers.get("after_provider_response") ?? []) {
		handler(
			{ status: 200, headers: { "anthropic-ratelimit-unified-5h-utilization": "0.25", "anthropic-ratelimit-unified-7d-utilization": "0.9" } },
			ctx,
		);
	}
	assert.equal(events.length, 1, "one header response still publishes exactly one event");
	assert.equal(events[0].event, DESKTOP_USAGE_EVENT);
	const data = events[0].data as { source?: unknown; snapshots?: DesktopUsageEntry[] };
	assert.equal(data.source, "response", "a header recording keeps its response origin");
	assert.equal(data.snapshots?.length, 1);
	assert.equal(data.snapshots?.[0].provider, "anthropic");
	assert.equal(data.snapshots?.[0].status, "ok");
});

// ---- Transport: the complete capabilities, for every domain ----

test("the Desktop transport advertises exactly the complete list of methods and events", async (t) => {
	const previous = process.env[INTERACTIVE_HOST_ENV];
	process.env[INTERACTIVE_HOST_ENV] = "1";
	t.after(() => {
		if (previous === undefined) delete process.env[INTERACTIVE_HOST_ENV];
		else process.env[INTERACTIVE_HOST_ENV] = previous;
	});
	const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> }>();
	const events = new Map<string, (event: unknown, ctx: any) => void>();
	const pi = {
		registerCommand(name: string, command: any) { commands.set(name, command); },
		on(name: string, handler: any) { events.set(name, handler); },
	} as unknown as ExtensionAPI;
	const telemetryRoot = mkdtempSync(join(tmpdir(), "gs-telemetry-state-"));
	t.after(() => rmSync(telemetryRoot, { recursive: true, force: true }));
	desktopRpc(pi, { telemetryStateDirectory: () => telemetryRoot, watch: () => () => {} });
	const widgets: Array<{ key: string; lines: string[] }> = [];
	const ctx = { mode: "rpc", ui: { setWidget(key: string, lines: string[]) { widgets.push({ key, lines }); } } };
	events.get("session_start")?.({}, ctx);
	await commands.get("gentle:desktop")!.handler(
		JSON.stringify({ schema: DESKTOP_RPC_SCHEMA, requestId: "cap-1", method: "capabilities", params: {} }),
		ctx,
	);
	assert.equal(widgets[0].key, DESKTOP_RPC_WIDGET);
	const response = JSON.parse(widgets[0].lines[0]);
	assert.deepEqual(response.data.methods, [
		"capabilities",
		"get_snapshot",
		"get_config",
		"set_config",
		"get_permission_mode",
		"set_permission_mode",
		"get_subscription_usage",
		"refresh_subscription_usage",
		"get_design_canvas",
		"list_jobs",
		"cancel_job",
		"get_job_output",
		"voice_status",
		"voice_install",
		"voice_start",
		"voice_stop",
		"voice_cancel",
		"apply_profile",
		"save_profile",
		"list_subagents",
		"cancel_subagent",
		"get_subagent_thread",
		"list_sessions",
		"switch_session",
		"get_changes",
		"get_change_diff",
		"get_review_mode",
		"set_review_mode",
		"get_usage_stats",
		"get_update_status",
		"list_agent_definitions",
		"get_status",
		"get_background_subagents",
		"set_background_subagents",
		"get_profile_binding",
		"clear_profile_binding",
		"get_auth_status",
		"reload_credentials",
		"get_telemetry",
		"set_telemetry",
		"session_intercom",
	]);
	assert.deepEqual(response.data.events, ["config_changed", "permission_mode_changed", "rate_limit", "design_canvas", "jobs_update", "voice_update", "profile_applied", "agents_update", "review_mode_changed", "profile_binding_changed", "telemetry_changed"]);
});

test("get_subscription_usage answers usage_unavailable through the transport without an owner extension", async (t) => {
	const previous = process.env[INTERACTIVE_HOST_ENV];
	process.env[INTERACTIVE_HOST_ENV] = "1";
	t.after(() => {
		if (previous === undefined) delete process.env[INTERACTIVE_HOST_ENV];
		else process.env[INTERACTIVE_HOST_ENV] = previous;
	});
	const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> }>();
	const events = new Map<string, (event: unknown, ctx: any) => void>();
	const pi = {
		registerCommand(name: string, command: any) { commands.set(name, command); },
		on(name: string, handler: any) { events.set(name, handler); },
	} as unknown as ExtensionAPI;
	desktopRpc(pi);
	const widgets: Array<{ key: string; lines: string[] }> = [];
	const ctx = { mode: "rpc", ui: { setWidget(key: string, lines: string[]) { widgets.push({ key, lines }); } } };
	events.get("session_start")?.({}, ctx);
	await commands.get("gentle:desktop")!.handler(
		JSON.stringify({ schema: DESKTOP_RPC_SCHEMA, requestId: "usage-1", method: "get_subscription_usage", params: {} }),
		ctx,
	);
	const response = JSON.parse(widgets[0].lines[0]);
	assert.equal(response.ok, false);
	assert.deepEqual(response.error, { code: "usage_unavailable", message: "Usage owner unavailable for this session" });
});


// ---- Automatic external refresh: the behaviors the broadcast must not change ----

function acmeUsage(usedPercent: number, fetchedAt: number): ProviderUsage {
	return { provider: "acme-cloud", plan: "Acme cloud", limits: [{ name: "acme-cloud", limitReached: false, windows: [{ label: "week", usedPercent, windowSeconds: 604_800, resetAt: null }] }], fetchedAt };
}

const rateLimitKeys = (data: Record<string, unknown> | undefined) => Object.keys(data ?? {}).sort();

const usedPercents = (entry: DesktopUsageEntry | undefined) => entry?.limits?.[0].windows.map((window) => window.usedPercent);

test("a source registration in an active session refreshes automatically and publishes one refresh event", async (t) => {
	const { pi, handlers, ctx } = gentleShellHarness(t, { hasUI: false });
	Object.assign((ctx as unknown as { model: object }).model, { provider: "acme-cloud" });
	const bridge = new DesktopUsageBridge(pi, { now: () => NOW });
	bridge.attach(ctx);
	const events: Array<{ event: string; data: Record<string, unknown> }> = [];
	bridge.wire((event, data) => events.push({ event, data }));
	const opened = await bridge.handle("get_subscription_usage", {});
	assert.equal(opened.ok, true, "the bridge subscribes to the owner before the registration");
	for (const handler of handlers.get("session_start") ?? []) await handler({ type: "session_start", sessionId: "session-1" }, ctx);
	let fetches = 0;
	pi.events.emit(USAGE_SOURCE_EVENT, {
		schema: USAGE_SOURCE_SCHEMA,
		provider: "acme-cloud",
		fetch: async (_apiKey: string | undefined, _fetch: typeof fetch, now: number) => {
			fetches += 1;
			return acmeUsage(40, now);
		},
	});
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(fetches, 1, "the registration forces exactly one refresh for the targeted provider");
	assert.equal(events.length, 1, `the registration's own fetch must publish one event; observed ${events.length}`);
	assert.equal(events[0].event, DESKTOP_USAGE_EVENT);
	const data = events[0].data as { source?: unknown; snapshots?: DesktopUsageEntry[] };
	assert.deepEqual(rateLimitKeys(data), ["snapshots", "source"], "no new rate_limit wire keys");
	assert.equal(data.source, "refresh", "the owner's fetch cycle, never a response header, produced this event");
	assert.deepEqual(data.snapshots?.map(usedPercents), [[40]]);
});

test("a manual delegated refresh never mutes a later owner-initiated refresh", async (t) => {
	const clock = { now: NOW };
	const { pi, handlers, ctx } = gentleShellHarness(t, { now: () => clock.now });
	Object.assign((ctx as unknown as { model: object }).model, { provider: "acme-cloud" });
	let fetches = 0;
	pi.events.emit(USAGE_SOURCE_EVENT, {
		schema: USAGE_SOURCE_SCHEMA,
		provider: "acme-cloud",
		fetch: async (_apiKey: string | undefined, _fetch: typeof fetch, now: number) => {
			fetches += 1;
			return acmeUsage(fetches === 1 ? 65 : 80, now);
		},
	});
	const bridge = new DesktopUsageBridge(pi, { now: () => clock.now });
	bridge.attach(ctx);
	const events: Array<{ event: string; data: Record<string, unknown> }> = [];
	bridge.wire((event, data) => events.push({ event, data }));
	const opened = await bridge.handle("get_subscription_usage", {});
	assert.equal(opened.ok, true);
	const manual = await bridge.handle("refresh_subscription_usage", { provider: "acme-cloud" });
	const manualEvent = (manual as { ok: true; event?: { name: string; data: Record<string, unknown> } }).event;
	assert.equal(manualEvent?.name, DESKTOP_USAGE_EVENT);
	assert.deepEqual((manualEvent?.data as { snapshots?: DesktopUsageEntry[] }).snapshots?.map(usedPercents), [[65]]);
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(events.length, 0, "the delegated refresh is never also broadcast asynchronously");
	clock.now += 5 * 60_000 + 1;
	for (const handler of handlers.get("agent_end") ?? []) await handler({ type: "agent_end" }, ctx);
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(fetches, 2, "the later turn end past the 5-minute rule refreshes the source again");
	assert.equal(events.length, 1, `a later owner refresh must still publish; observed ${events.length}`);
	const data = events[0].data as { source?: unknown; snapshots?: DesktopUsageEntry[] };
	assert.equal(data.source, "refresh");
	assert.deepEqual(data.snapshots?.map(usedPercents), [[80]]);
});

test("an automatic external refresh that fails publishes nothing and records no snapshot", async (t) => {
	const { pi, handlers, ctx } = gentleShellHarness(t);
	Object.assign((ctx as unknown as { model: object }).model, { provider: "acme-cloud" });
	pi.events.emit(USAGE_SOURCE_EVENT, {
		schema: USAGE_SOURCE_SCHEMA,
		provider: "acme-cloud",
		fetch: async () => { throw new Error("acme unavailable"); },
	});
	const bridge = new DesktopUsageBridge(pi, { now: () => NOW });
	bridge.attach(ctx);
	const events: Array<{ event: string; data: Record<string, unknown> }> = [];
	bridge.wire((event, data) => events.push({ event, data }));
	const opened = await bridge.handle("get_subscription_usage", {});
	assert.equal(opened.ok, true);
	for (const handler of handlers.get("agent_end") ?? []) await handler({ type: "agent_end" }, ctx);
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(events.length, 0, "a failed automatic refresh emits no fabricated snapshot");
	const after = await bridge.handle("get_subscription_usage", {});
	const providers = (after as { ok: true; data: { providers: DesktopUsageEntry[] } }).data.providers;
	assert.equal(providers.length, 1);
	assert.equal(providers[0].fetchedAt, undefined, "no snapshot bytes may be recorded by a failing refresh");
	assert.equal(providers[0].limits, undefined);
});

test("the builtin providers' own refresh cycle still stores its snapshot without a rate_limit event", async (t) => {
	// Codex and NaN keep feeding reads only. A synthetic success is what proves it:
	// with no credentials or a failing fetch nothing is stored, so silence on its
	// own would be vacuous. Both real parsers turn the synthetic payloads into a
	// recorded snapshot, and neither produces an event.
	const codexPayload = { plan_type: "pro", rate_limit: { primary_window: { used_percent: 40, limit_window_seconds: 604_800, reset_at: 1_788_777_491 } } };
	const nanPayload = { periodEnd: "2026-10-01T00:00:00.000Z", models: [{ model: "glm5.3", cap: 3_000_000_000, fullCap: 3_000_000_000, tokensUsed: 820_000_000 }] };
	const syntheticFetch = (async (input: unknown) => {
		const url = String(input);
		if (url === CODEX_USAGE_URL) return { ok: true, json: async () => codexPayload } as Response;
		if (url === NAN_QUOTA_URL) return { ok: true, json: async () => nanPayload } as Response;
		throw new Error(`unexpected request in test: ${url}`);
	}) as unknown as typeof fetch;

	const codex = gentleShellHarness(t, { fetch: syntheticFetch, apiKeys: { "openai-codex": CODEX_TEST_TOKEN } });
	Object.assign((codex.ctx as unknown as { model: object }).model, { provider: "openai-codex" });
	const codexBridge = new DesktopUsageBridge(codex.pi, { now: () => NOW });
	codexBridge.attach(codex.ctx);
	const codexEvents: Array<{ event: string; data: Record<string, unknown> }> = [];
	codexBridge.wire((event, data) => codexEvents.push({ event, data }));
	assert.equal((await codexBridge.handle("get_subscription_usage", {})).ok, true);
	for (const handler of codex.handlers.get("agent_end") ?? []) await handler({ type: "agent_end" }, codex.ctx);
	await new Promise<void>((resolve) => setImmediate(resolve));
	const codexEntry = ((await codexBridge.handle("get_subscription_usage", {})) as { ok: true; data: { providers: DesktopUsageEntry[] } }).data.providers[0];
	assert.equal(codexEntry.provider, "openai-codex");
	assert.equal(codexEntry.status, "ok", "the successful Codex fetch stored a snapshot");
	assert.equal(codexEntry.fetchedAt, NOW);
	assert.equal(codexEntry.plan, "pro");
	assert.deepEqual(codexEntry.limits?.[0].windows, [{ label: "week", usedPercent: 40, windowSeconds: 604_800, resetAt: 1_788_777_491_000 }]);
	assert.equal(codexEvents.length, 0, "Codex's own fetch cycle publishes no rate_limit event");

	const nan = gentleShellHarness(t, { fetch: syntheticFetch, apiKeys: { nan: "sk-nan-synthetic" } });
	Object.assign((nan.ctx as unknown as { model: object }).model, { provider: "nan" });
	const nanBridge = new DesktopUsageBridge(nan.pi, { now: () => NOW });
	nanBridge.attach(nan.ctx);
	const nanEvents: Array<{ event: string; data: Record<string, unknown> }> = [];
	nanBridge.wire((event, data) => nanEvents.push({ event, data }));
	assert.equal((await nanBridge.handle("get_subscription_usage", {})).ok, true);
	for (const handler of nan.handlers.get("agent_end") ?? []) await handler({ type: "agent_end" }, nan.ctx);
	await new Promise<void>((resolve) => setImmediate(resolve));
	const nanEntry = ((await nanBridge.handle("get_subscription_usage", {})) as { ok: true; data: { providers: DesktopUsageEntry[] } }).data.providers[0];
	assert.equal(nanEntry.provider, "nan");
	assert.equal(nanEntry.status, "ok", "the successful NaN fetch stored a snapshot");
	assert.equal(nanEntry.fetchedAt, NOW);
	assert.equal(nanEntry.limits?.[0].name, "glm5.3");
	assert.equal(nanEntry.limits?.[0].windows[0].used, 820_000_000);
	assert.equal(nanEntry.limits?.[0].windows[0].budget, 3_000_000_000);
	assert.equal(Math.round(nanEntry.limits?.[0].windows[0].usedPercent ?? 0), 27);
	assert.equal(nanEvents.length, 0, "NaN's own fetch cycle publishes no rate_limit event");
});

test("an overlapping automatic fetch superseded by a manual refresh publishes no stale event", async (t) => {
	const { pi, handlers, ctx } = gentleShellHarness(t);
	Object.assign((ctx as unknown as { model: object }).model, { provider: "acme-cloud" });
	let fetches = 0;
	let releaseFirst: (value: ProviderUsage) => void = () => {};
	const firstResult = new Promise<ProviderUsage>((resolve) => { releaseFirst = resolve; });
	let firstStarted: () => void = () => {};
	const started = new Promise<void>((resolve) => { firstStarted = resolve; });
	pi.events.emit(USAGE_SOURCE_EVENT, {
		schema: USAGE_SOURCE_SCHEMA,
		provider: "acme-cloud",
		fetch: async (_apiKey: string | undefined, _fetch: typeof fetch, now: number) => {
			fetches += 1;
			if (fetches === 1) { firstStarted(); return firstResult; }
			return acmeUsage(70, now);
		},
	});
	const bridge = new DesktopUsageBridge(pi, { now: () => NOW });
	bridge.attach(ctx);
	const events: Array<{ event: string; data: Record<string, unknown> }> = [];
	bridge.wire((event, data) => events.push({ event, data }));
	const opened = await bridge.handle("get_subscription_usage", {});
	assert.equal(opened.ok, true);
	for (const handler of handlers.get("agent_end") ?? []) void handler({ type: "agent_end" }, ctx);
	await started;
	const manual = await bridge.handle("refresh_subscription_usage", { provider: "acme-cloud" });
	const manualEvent = (manual as { ok: true; event?: { name: string; data: Record<string, unknown> } }).event;
	assert.equal(manualEvent?.name, DESKTOP_USAGE_EVENT);
	assert.deepEqual((manualEvent?.data as { snapshots?: DesktopUsageEntry[] }).snapshots?.map(usedPercents), [[70]]);
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(events.length, 0, "the delegated refresh stays the single report");
	releaseFirst(acmeUsage(40, NOW));
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(events.length, 0, "the superseded automatic fetch must not publish a stale event");
	const final = await bridge.handle("get_subscription_usage", {});
	const providers = (final as { ok: true; data: { providers: DesktopUsageEntry[] } }).data.providers;
	assert.deepEqual(providers.map(usedPercents), [[70]], "the newer manual snapshot owns the store");
});

test("switching the session provider moves the automatic refresh and its event to the new provider", async (t) => {
	const clock = { now: NOW };
	const BETA = "beta-cloud";
	const { pi, handlers, ctx } = gentleShellHarness(t, { now: () => clock.now });
	Object.assign((ctx as unknown as { model: object }).model, { provider: "acme-cloud" });
	const bridge = new DesktopUsageBridge(pi, { now: () => clock.now });
	bridge.attach(ctx);
	const events: Array<{ event: string; data: Record<string, unknown> }> = [];
	bridge.wire((event, data) => events.push({ event, data }));
	const opened = await bridge.handle("get_subscription_usage", {});
	assert.equal(opened.ok, true);
	const calls: Record<string, number> = { "acme-cloud": 0, [BETA]: 0 };
	pi.events.emit(USAGE_SOURCE_EVENT, { schema: USAGE_SOURCE_SCHEMA, provider: "acme-cloud", fetch: async (_apiKey: string | undefined, _fetch: typeof fetch, now: number) => { calls["acme-cloud"] += 1; return acmeUsage(30, now); } });
	pi.events.emit(USAGE_SOURCE_EVENT, { schema: USAGE_SOURCE_SCHEMA, provider: BETA, fetch: async (_apiKey: string | undefined, _fetch: typeof fetch, now: number) => { calls[BETA] += 1; return { ...acmeUsage(55, now), provider: BETA }; } });
	for (const handler of handlers.get("agent_end") ?? []) await handler({ type: "agent_end" }, ctx);
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.deepEqual(calls, { "acme-cloud": 1, [BETA]: 0 }, "only the session's own provider is refreshed");
	assert.deepEqual(events.map((entry) => (entry.data as { snapshots: DesktopUsageEntry[] }).snapshots[0].provider), ["acme-cloud"]);
	Object.assign((ctx as unknown as { model: object }).model, { provider: BETA });
	clock.now += 5 * 60_000 + 1;
	for (const handler of handlers.get("agent_end") ?? []) await handler({ type: "agent_end" }, ctx);
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(calls[BETA], 1, "the switched-to provider is the one refreshed");
	assert.deepEqual(events.map((entry) => (entry.data as { snapshots: DesktopUsageEntry[] }).snapshots[0].provider), ["acme-cloud", BETA]);
	assert.equal((events[1].data as { source?: string }).source, "refresh");
	const read = await bridge.handle("get_subscription_usage", {});
	assert.deepEqual((read as { ok: true; data: { providers: DesktopUsageEntry[] } }).data.providers.map((entry) => entry.provider), [BETA], "reads follow the switched scope");
	for (const handler of handlers.get("agent_end") ?? []) await handler({ type: "agent_end" }, ctx);
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(events.length, 2, "an in-window turn end adds no event");
});

test("a stale automatic result rejected by the generation guard never publishes", async (t) => {
	const clock = { now: NOW };
	const { pi, handlers, ctx } = gentleShellHarness(t, { now: () => clock.now });
	Object.assign((ctx as unknown as { model: object }).model, { provider: "acme-cloud" });
	let fetches = 0;
	let releaseFirst: (value: ProviderUsage) => void = () => {};
	const firstResult = new Promise<ProviderUsage>((resolve) => { releaseFirst = resolve; });
	let firstStarted: () => void = () => {};
	const started = new Promise<void>((resolve) => { firstStarted = resolve; });
	pi.events.emit(USAGE_SOURCE_EVENT, {
		schema: USAGE_SOURCE_SCHEMA,
		provider: "acme-cloud",
		fetch: async (_apiKey: string | undefined, _fetch: typeof fetch, now: number) => {
			fetches += 1;
			if (fetches === 1) { firstStarted(); return firstResult; }
			return acmeUsage(80, now);
		},
	});
	const bridge = new DesktopUsageBridge(pi, { now: () => clock.now });
	bridge.attach(ctx);
	const events: Array<{ event: string; data: Record<string, unknown> }> = [];
	bridge.wire((event, data) => events.push({ event, data }));
	const opened = await bridge.handle("get_subscription_usage", {});
	assert.equal(opened.ok, true);
	for (const handler of handlers.get("agent_end") ?? []) void handler({ type: "agent_end" }, ctx);
	await started;
	clock.now += 5 * 60_000 + 1;
	for (const handler of handlers.get("agent_end") ?? []) await handler({ type: "agent_end" }, ctx);
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(events.length, 1, "the newer automatic refresh publishes its own change");
	releaseFirst(acmeUsage(40, clock.now));
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(events.length, 1, "the stale older result publishes nothing");
	const final = await bridge.handle("get_subscription_usage", {});
	assert.deepEqual((final as { ok: true; data: { providers: DesktopUsageEntry[] } }).data.providers.map(usedPercents), [[80]], "the newer snapshot owns the store");
});

test("distinct provider ids for the same account stay separate in events and reads", async (t) => {
	const clock = { now: NOW };
	const A = "account-primary";
	const B = "account-secondary";
	const { pi, handlers, ctx } = gentleShellHarness(t, { now: () => clock.now });
	Object.assign((ctx as unknown as { model: object }).model, { provider: A });
	const sameAccount = (provider: string, fetchedAt: number): ProviderUsage => ({ provider, plan: "Pro", limits: [{ name: "same-account", limitReached: false, windows: [{ label: "week", usedPercent: 50, windowSeconds: 604_800, resetAt: null }] }], fetchedAt });
	const bridge = new DesktopUsageBridge(pi, { now: () => clock.now });
	bridge.attach(ctx);
	const events: Array<{ event: string; data: Record<string, unknown> }> = [];
	bridge.wire((event, data) => events.push({ event, data }));
	const opened = await bridge.handle("get_subscription_usage", {});
	assert.equal(opened.ok, true);
	for (const id of [A, B]) {
		pi.events.emit(USAGE_SOURCE_EVENT, { schema: USAGE_SOURCE_SCHEMA, provider: id, fetch: async (_apiKey: string | undefined, _fetch: typeof fetch, now: number) => sameAccount(id, now) });
	}
	for (const handler of handlers.get("agent_end") ?? []) await handler({ type: "agent_end" }, ctx);
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.deepEqual(events.map((entry) => (entry.data as { snapshots: DesktopUsageEntry[] }).snapshots[0].provider), [A], "the first id publishes under its own name");
	Object.assign((ctx as unknown as { model: object }).model, { provider: B });
	clock.now += 5 * 60_000 + 1;
	for (const handler of handlers.get("agent_end") ?? []) await handler({ type: "agent_end" }, ctx);
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.deepEqual(events.map((entry) => (entry.data as { snapshots: DesktopUsageEntry[] }).snapshots[0].provider), [A, B], "identical content under another id is a separate provider, never merged");
	assert.equal((events[1].data as { snapshots: DesktopUsageEntry[] }).snapshots.length, 1);
	assert.equal((events[1].data as { snapshots: DesktopUsageEntry[] }).snapshots[0].plan, "Pro");
	const read = await bridge.handle("get_subscription_usage", {});
	assert.deepEqual(
		(read as { ok: true; data: { providers: DesktopUsageEntry[] } }).data.providers.map((entry) => [entry.provider, entry.limits?.[0].windows[0].usedPercent]),
		[[B, 50]],
		"reads stay scoped to the active provider id",
	);
});

// ---- Per-invocation attribution: a superseded refresh owes no event ----

test("a superseded Desktop refresh publishes nothing and keeps the automatic refresh's single event", async (t) => {
	// Inverse order of the overlap above: Desktop's delegated refresh is the one
	// left pending while the owner re-registers the source on its own and records
	// 73%. The older delegated fetch settles afterwards, already discarded by the
	// owner's generation and source guards, so it owes no event of its own and its
	// response still answers the owner's current snapshot.
	const { pi, handlers, ctx } = gentleShellHarness(t, { hasUI: false });
	Object.assign((ctx as unknown as { model: object }).model, { provider: "acme-cloud" });
	for (const handler of handlers.get("session_start") ?? []) await handler({ type: "session_start", sessionId: "session-1" }, ctx);
	let fetches = 0;
	let releaseStale: (usage: ProviderUsage) => void = () => {};
	const staleResult = new Promise<ProviderUsage>((resolve) => { releaseStale = resolve; });
	let staleStarted: () => void = () => {};
	const started = new Promise<void>((resolve) => { staleStarted = resolve; });
	// The first registration's forced refresh records 40%; the delegated refresh
	// that reaches this same source object is held until the test releases it.
	pi.events.emit(USAGE_SOURCE_EVENT, {
		schema: USAGE_SOURCE_SCHEMA,
		provider: "acme-cloud",
		fetch: async (_apiKey: string | undefined, _fetch: typeof fetch, now: number) => {
			fetches += 1;
			if (fetches === 1) return acmeUsage(40, now);
			staleStarted();
			return staleResult;
		},
	});
	await new Promise<void>((resolve) => setImmediate(resolve));

	const bridge = new DesktopUsageBridge(pi, { now: () => NOW });
	bridge.attach(ctx);
	const events: Array<{ event: string; data: Record<string, unknown> }> = [];
	bridge.wire((event, data) => events.push({ event, data }));
	const opened = await bridge.handle("get_subscription_usage", {});
	assert.equal(opened.ok, true);

	const delegated = bridge.handle("refresh_subscription_usage", { provider: "acme-cloud" });
	await started;
	// Re-registering the source is a documented automatic refresh of its own: it
	// supersedes the pending delegated fetch and records 73%.
	pi.events.emit(USAGE_SOURCE_EVENT, {
		schema: USAGE_SOURCE_SCHEMA,
		provider: "acme-cloud",
		fetch: async (_apiKey: string | undefined, _fetch: typeof fetch, now: number) => acmeUsage(73, now),
	});
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(events.length, 1, `the re-registration's own refresh publishes once; observed ${events.length}`);
	assert.deepEqual((events[0].data as { snapshots: DesktopUsageEntry[] }).snapshots.map(usedPercents), [[73]]);

	releaseStale(acmeUsage(12, NOW));
	const manual = await delegated;
	await new Promise<void>((resolve) => setImmediate(resolve));
	const manualEvent = (manual as { ok: true; event?: { name: string; data: Record<string, unknown> } }).event;
	assert.equal(manualEvent, undefined, "a delegated refresh whose own fetch was superseded reports no event");
	assert.equal(events.length, 1, `the superseded delegated fetch must not duplicate the automatic refresh's event; observed ${events.length}`);
	assert.deepEqual(
		(manual as { ok: true; data: { providers: DesktopUsageEntry[] } }).data.providers.map(usedPercents),
		[[73]],
		"the response still answers the owner's current snapshot",
	);
	const final = await bridge.handle("get_subscription_usage", {});
	assert.deepEqual(
		(final as { ok: true; data: { providers: DesktopUsageEntry[] } }).data.providers.map(usedPercents),
		[[73]],
		"the discarded stale fetch never owns the store",
	);
	assert.equal(events.length, 1, "no stale 12% snapshot is ever published");
});

test("a delegated refresh omits recordings replaced while another provider is pending", async () => {
	const earlier = acmeUsage(50, NOW);
	const current = acmeUsage(73, NOW);
	const codex = codexSnapshot();
	const acme = (snapshot: ProviderUsage) => ownerEntry({ provider: "acme-cloud", snapshot });
	const owner = makeService(() => ({ providers: [acme(acmeUsage(12, NOW)), ownerEntry()] }), {
		refresh: async () => ({
			// Acme's automatic refresh replaced the delegated recording before Codex settled.
			providers: [acme(current), ownerEntry({ snapshot: codex })],
			recorded: [{ provider: earlier.provider, snapshot: earlier }, { provider: codex.provider, snapshot: codex }],
		}),
	});
	const { bridge } = makeBridge(owner.service);
	const manual = await bridge.handle("refresh_subscription_usage", {});
	assert.ok(manual.ok);
	assert.deepEqual((manual.data.providers as DesktopUsageEntry[]).map(usedPercents), [[73], [40]]);
	const event = manual.event?.data as { source: string; snapshots: DesktopUsageEntry[] } | undefined;
	assert.equal(event?.source, "refresh");
	assert.deepEqual(event?.snapshots.map((entry) => [entry.provider, usedPercents(entry)]), [[codex.provider, [40]]]);
});

test("a delegated refresh omits an identical snapshot replaced by an automatic recording", async (t) => {
	const { pi, handlers, ctx, home } = gentleShellHarness(t, { hasUI: false });
	Object.assign(ctx.model!, { provider: "acme-cloud" });
	Object.assign(ctx.sessionManager, { getSessionId: () => "usage-identical-replacement" });
	writeFileSync(join(home, "profiles.json"), JSON.stringify({
		kind: "gentle-pi.agent_model_profiles", version: 1, active: "usage-scope",
		profiles: { "usage-scope": { worker: { model: "beta-cloud/fixture" } } },
	}));
	for (const handler of handlers.get("session_start") ?? []) await handler({ type: "session_start", sessionId: "usage-identical-replacement" }, ctx);
	const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
	const register = (provider: string, fetch: () => Promise<ProviderUsage>) =>
		pi.events.emit(USAGE_SOURCE_EVENT, { schema: USAGE_SOURCE_SCHEMA, provider, fetch });
	const betaUsage = (percent: number) => ({ ...acmeUsage(percent, NOW), provider: "beta-cloud" });
	const cached = acmeUsage(73, NOW);
	let acmeFetches = 0;
	let betaFetches = 0;
	let releaseBeta: (usage: ProviderUsage) => void = () => {};
	const betaPending = new Promise<ProviderUsage>((resolve) => { releaseBeta = resolve; });
	t.after(() => releaseBeta(betaUsage(90)));
	register("acme-cloud", async () => ++acmeFetches === 1 ? acmeUsage(12, NOW) : cached);
	register("beta-cloud", async () => ++betaFetches === 1 ? betaUsage(20) : betaPending);
	await flush();

	const bridge = new DesktopUsageBridge(pi, { now: () => NOW });
	bridge.attach(ctx);
	const snapshots = (data: { snapshots?: unknown }) => (data.snapshots as DesktopUsageEntry[]).map((entry) => [entry.provider, usedPercents(entry), entry.fetchedAt]);
	const automatic: unknown[] = [];
	bridge.wire((event, data) => automatic.push([event, data.source, snapshots(data)]));
	const read = async (provider?: string) => {
		const outcome = await bridge.handle("get_subscription_usage", provider === undefined ? {} : { provider });
		assert.ok(outcome.ok);
		return (outcome.data.providers as DesktopUsageEntry[]).map(usedPercents);
	};
	assert.deepEqual(await read(), [[12], [20]]);
	const delegated = bridge.handle("refresh_subscription_usage", {});
	await flush();
	assert.equal(betaFetches, 2, "Beta's delegated fetch is still pending");
	assert.deepEqual(await read("acme-cloud"), [[73]], "Acme's delegated fetch has already recorded");
	assert.deepEqual(automatic, []);
	register("acme-cloud", async () => cached);
	await flush();
	assert.deepEqual(automatic, [[DESKTOP_USAGE_EVENT, "refresh", [["acme-cloud", [73], NOW]]]]);

	releaseBeta(betaUsage(90));
	const manual = await delegated;
	assert.ok(manual.ok);
	assert.deepEqual((manual.data.providers as DesktopUsageEntry[]).map(usedPercents), [[73], [90]]);
	assert.equal(manual.event?.name, DESKTOP_USAGE_EVENT);
	assert.equal(manual.event.data.source, "refresh");
	assert.deepEqual(snapshots(manual.event.data), [["beta-cloud", [90], NOW]], "the identical automatic recording must not be sent again");
});

// ---- The event entry is the same safe projection a read answers ----

test("an automatic refresh event reports the status a read answers for its snapshot", async (t) => {
	// The advertised snapshot entry is the same safe projection as
	// get_subscription_usage, status included: a fetch-cycle recording whose own
	// fetchedAt is already past the bridge's staleness window is `stale` in the
	// event exactly as in a read. A response-carried header snapshot keeps the
	// `ok` this path has always sent.
	const { pi, handlers, ctx } = gentleShellHarness(t, { hasUI: false });
	Object.assign((ctx as unknown as { model: object }).model, { provider: "acme-cloud" });
	for (const handler of handlers.get("session_start") ?? []) await handler({ type: "session_start", sessionId: "session-1" }, ctx);
	const bridge = new DesktopUsageBridge(pi, { now: () => NOW + DESKTOP_USAGE_STALE_MS + 1 });
	bridge.attach(ctx);
	const events: Array<{ event: string; data: Record<string, unknown> }> = [];
	bridge.wire((event, data) => events.push({ event, data }));
	const opened = await bridge.handle("get_subscription_usage", {});
	assert.equal(opened.ok, true);
	pi.events.emit(USAGE_SOURCE_EVENT, {
		schema: USAGE_SOURCE_SCHEMA,
		provider: "acme-cloud",
		fetch: async (_apiKey: string | undefined, _fetch: typeof fetch, now: number) => acmeUsage(40, now),
	});
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(events.length, 1, `the registration's own refresh publishes once; observed ${events.length}`);
	const data = events[0].data as { source?: unknown; snapshots?: DesktopUsageEntry[] };
	assert.equal(data.source, "refresh");
	assert.equal(data.snapshots?.[0].status, "stale", "the event carries the status a read answers for the same snapshot");
	const read = await bridge.handle("get_subscription_usage", { provider: "acme-cloud" });
	assert.equal((read as { ok: true; data: { providers: DesktopUsageEntry[] } }).data.providers[0].status, "stale");

	// A header recording is response-fresh by definition: it keeps its `ok`.
	Object.assign((ctx as unknown as { model: object }).model, { provider: "anthropic" });
	for (const handler of handlers.get("after_provider_response") ?? []) {
		handler({ status: 200, headers: { "anthropic-ratelimit-unified-5h-utilization": "0.25" } }, ctx);
	}
	assert.equal(events.length, 2, "the header recording publishes exactly one more event");
	const header = events[1].data as { source?: unknown; snapshots?: DesktopUsageEntry[] };
	assert.equal(header.source, "response", "a header recording keeps its response origin");
	assert.equal(header.snapshots?.[0].status, "ok", "a response-carried snapshot keeps the status it always reported");
});

test("a delegated refresh that records byte-equivalent content stays a no-op", async (t) => {
	// The content-based no-op survives the owner's per-invocation answer: a fetch
	// that returned the same payload the client already had records a newer
	// fetchedAt but is not a change, so it publishes no event.
	const clock = { now: NOW };
	const { pi, handlers, ctx } = gentleShellHarness(t, { hasUI: false, now: () => clock.now });
	Object.assign((ctx as unknown as { model: object }).model, { provider: "acme-cloud" });
	for (const handler of handlers.get("session_start") ?? []) await handler({ type: "session_start", sessionId: "session-1" }, ctx);
	const bridge = new DesktopUsageBridge(pi, { now: () => clock.now });
	bridge.attach(ctx);
	const events: Array<{ event: string; data: Record<string, unknown> }> = [];
	bridge.wire((event, data) => events.push({ event, data }));
	const opened = await bridge.handle("get_subscription_usage", {});
	assert.equal(opened.ok, true);
	pi.events.emit(USAGE_SOURCE_EVENT, {
		schema: USAGE_SOURCE_SCHEMA,
		provider: "acme-cloud",
		fetch: async (_apiKey: string | undefined, _fetch: typeof fetch, now: number) => acmeUsage(40, now),
	});
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(events.length, 1, "the registration's own refresh is the baseline event");

	clock.now += 1000;
	const manual = await bridge.handle("refresh_subscription_usage", { provider: "acme-cloud" });
	assert.equal(manual.ok, true);
	assert.equal(
		(manual as { ok: true; event?: unknown }).event,
		undefined,
		"byte-equivalent data is a no-op even when the refresh recorded a newer fetchedAt",
	);
	assert.equal(events.length, 1, "the no-op delegated refresh adds no event");
	const read = await bridge.handle("get_subscription_usage", { provider: "acme-cloud" });
	const entry = (read as { ok: true; data: { providers: DesktopUsageEntry[] } }).data.providers[0];
	assert.equal(entry.fetchedAt, NOW + 1000, "the refresh really recorded its snapshot");
	assert.deepEqual(usedPercents(entry), [40]);
});
