import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RefreshModelsContext } from "@earendil-works/pi-ai";
import { clampThinkingLevel, createModels, getSupportedThinkingLevels, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import type { Provider } from "@earendil-works/pi-ai";
import { completeSimple } from "@earendil-works/pi-ai/compat";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import nanProviderExtension from "../extensions/nan-provider.ts";
import { createNanProviderConfig as createNativeProvider, isNanAdaptiveReasoningModel, nanPlanFromDisplayName, nanPlanFromUsageCredits, nanPlanSuggestion, NAN_ADAPTIVE_REASONING_MODEL_IDS, NAN_PROVIDER_BASE_URL, NAN_PROVIDER_ID, shouldFallbackToCompatCompletionsApi } from "../lib/nan-provider.ts";

// Keep catalog assertions independent of the native refresh's void return contract.
function createNanProviderConfig(options: Parameters<typeof createNativeProvider>[0] = {}) {
	const provider = createNativeProvider(options);
	return {
		...provider,
		models: provider.getModels(),
		async refreshModels(context: RefreshModelsContext) {
			await provider.refreshModels!(context);
			return provider.getModels();
		},
	};
}

const DOCUMENTED_CHAT_IDS = [
	"glm5.3", "deepseek-v4-flash", "glm5.3-flash", "qwen3.8-flash",
	"mimo-v2.6-flash", "hy4-flash", "kimi-k3.1-pro",
	"qwen3.8-max", "qwen4-max", "deepseek-v4-pro", "hy4", "qwen4-35b-a3b",
	"gemma4", "qwen3.6", "glm5.4", "claude-haiku-5-5", "claude-sonnet-5-5",
	"claude-opus-5-5",
];

// Pi 1.5 derives the compat and thinking-map types through pi-schema's Static, which
// collapses all-optional objects to `unknown` under this repository's `strict: false`.
// Both Pi 1.4 and 1.5 still read `compat.maxTokensField` at run time; these views name
// the fields the tests read and write.
type CatalogModel = ReturnType<ReturnType<typeof createNativeProvider>["getModels"]>[number];
const capCompat = (model: CatalogModel) => model.compat as { maxTokensField?: "max_tokens" | "max_completion_tokens" } | undefined;
const levelMap = (model: CatalogModel) => model.thinkingLevelMap as Record<string, string | null> | undefined;

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

function refreshContext(credential?: RefreshModelsContext["credential"]): RefreshModelsContext {
	return {
		credential,
		stored: undefined,
		allowNetwork: true,
		signal: new AbortController().signal,
		async publish(publication) {
			publication.update?.();
			return true;
		},
	};
}

// A host notification must run after the refresh promise settles; flush one turn so
// assertions observe both the callback and any swallowed callback failure.
function flushNotification(): Promise<void> {
	return new Promise<void>((resolve) => queueMicrotask(resolve));
}

test("native login rejects an explicitly submitted empty key", async () => {
	const provider = createNativeProvider();
	await assert.rejects(async () => provider.auth.apiKey!.login!({
		signal: new AbortController().signal,
		prompt: async () => "",
		notify() {},
	}), /non-empty/);
});

test("extension registers NaN with Pi's OpenAI-compatible and native API-key configuration", () => {
	let registeredConfig: Provider | undefined;
	nanProviderExtension({
		registerProvider(provider: Provider) { registeredConfig = provider; },
		on() { return () => {}; },
	} as never);
	assert.equal(registeredConfig?.id, NAN_PROVIDER_ID);
	assert.equal(registeredConfig?.name, "NaN · Unknown plan");
	assert.equal(registeredConfig?.baseUrl, NAN_PROVIDER_BASE_URL);
	assert.equal(registeredConfig?.getModels()[0]?.api, "openai-completions");
	assert.equal(typeof registeredConfig?.auth.apiKey?.login, "function");
	assert.equal(typeof registeredConfig?.streamSimple, "function");
	assert.equal(typeof registeredConfig?.refreshModels, "function");
});

test("native login awaits input, trims keys, and rejects whitespace or cancellation", async () => {
	const login = createNativeProvider().auth.apiKey!.login!;
	const controller = new AbortController();
	let submit!: (key: string) => void;
	let prompted = false;
	let finished = false;
	const pending = login({ signal: controller.signal, notify() {}, prompt: async (prompt) => {
		prompted = true;
		assert.equal(prompt.type, "secret");
		assert.equal(prompt.signal, controller.signal);
		return new Promise<string>((resolve) => { submit = resolve; });
	} }).then((result) => { finished = true; return result; });
	assert.equal(prompted, true);
	assert.equal(finished, false);
	submit("  synthetic-key \t");
	assert.deepEqual(await pending, { type: "api_key", key: "synthetic-key" });
	await assert.rejects(login({ signal: controller.signal, notify() {}, prompt: async () => " \t " }), /non-empty/);
	await assert.rejects(login({ signal: controller.signal, notify() {}, prompt: async () => { throw new Error("cancelled"); } }), /cancelled/);
	await assert.rejects(login({ signal: controller.signal, notify() {}, prompt: async () => {
		controller.abort(); return "synthetic-key";
	} }), { name: "AbortError" });
	let calls = 0;
	await assert.rejects(login({ signal: controller.signal, notify() {}, prompt: async () => { calls++; return "key"; } }), { name: "AbortError" });
	assert.equal(calls, 0);
});

test("native Models login never persists blank credentials and uses saved auth for requests", async () => {
	const credentials = new InMemoryCredentialStore();
	const models = createModels({ credentials, authContext: {
		env: async () => "env-key", fileExists: async () => false,
	} });
	models.setProvider(createNativeProvider());
	const interaction = { prompt: async () => "", notify() {} };
	await assert.rejects(models.login("nan", "api_key", interaction), /non-empty/);
	assert.equal(await credentials.read("nan"), undefined);
	await models.login("nan", "api_key", { ...interaction, prompt: async () => " saved-key " });
	assert.deepEqual((await models.getAuth("nan"))?.auth, { apiKey: "saved-key" });
	await assert.rejects(models.login("nan", "api_key", interaction), /non-empty/);
	assert.deepEqual(await credentials.read("nan"), { type: "api_key", key: "saved-key" });
	await models.logout("nan");
	assert.deepEqual((await models.getAuth("nan"))?.auth, { apiKey: "env-key" });
});

test("native auth resolves stored keys before environment and rejects empty configuration", async () => {
	const resolve = createNativeProvider().auth.apiKey!.resolve;
	let envCalls = 0;
	const input = {
		ctx: { async env(name: string) { envCalls++; assert.equal(name, "NAN_API_KEY"); return " env-key "; }, async fileExists() { return false; } },
		signal: new AbortController().signal,
	};
	assert.deepEqual(await resolve({ ...input, credential: { type: "api_key", key: " stored-key " } }), { auth: { apiKey: "stored-key" }, source: "API key" });
	assert.equal(envCalls, 0);
	assert.deepEqual(await resolve({ ...input, credential: { type: "api_key", key: " " } }), { auth: { apiKey: "env-key" }, source: "NAN_API_KEY" });
	assert.equal(await resolve({ ...input, ctx: { ...input.ctx, env: async () => " " } }), undefined);
});

test("native publication exposes the new catalog synchronously, including an empty catalog", async () => {
	for (const ids of [["glm5.3"], []]) {
		const provider = createNativeProvider({
			fetchImpl: async () => jsonResponse({ data: ids.map((id) => ({ id })) }),
		});
		let publications = 0;
		await provider.refreshModels!({
			...refreshContext({ type: "api_key", key: "snapshot-key" }),
			async publish(publication) {
				publications++;
				publication.update?.();
				assert.deepEqual(provider.getModels().map((model) => model.id), ids);
				return true;
			},
		});
		assert.equal(publications, 1);
	}
});

test("stale and aborted publication updates cannot replace the current key's catalog", async () => {
	for (const mode of ["changed-key", "aborted"] as const) {
		const provider = createNativeProvider({
			fetchImpl: async () => jsonResponse({ data: [{ id: "glm5.3" }] }),
		});
		const controller = new AbortController();
		await provider.refreshModels!({
			...refreshContext({ type: "api_key", key: "old-key" }), signal: controller.signal,
			async publish(publication) {
				if (mode === "changed-key") {
					await provider.refreshModels!({
						...refreshContext({ type: "api_key", key: "new-key" }), allowNetwork: false,
						publish: async () => { assert.fail("offline refresh must not publish"); },
					});
				} else controller.abort();
				publication.update?.();
				assert.deepEqual(provider.getModels().map((model) => model.id), DOCUMENTED_CHAT_IDS);
				return false;
			},
		});
		assert.deepEqual(provider.getModels().map((model) => model.id), DOCUMENTED_CHAT_IDS);
	}
});

test("offline and already-aborted refreshes invalidate keys without publication", async () => {
	const provider = createNativeProvider({ fetchImpl: async () => jsonResponse({ data: [{ id: "glm5.3" }] }) });
	await provider.refreshModels!(refreshContext({ type: "api_key", key: "first" }));
	for (const mode of ["offline", "aborted"] as const) {
		const controller = new AbortController();
		if (mode === "aborted") controller.abort();
		await provider.refreshModels!({
			...refreshContext({ type: "api_key", key: mode }),
			allowNetwork: mode !== "offline", signal: controller.signal,
			publish: async () => { assert.fail("refresh must not publish"); },
		});
		assert.deepEqual(provider.getModels().map((model) => model.id), DOCUMENTED_CHAT_IDS);
	}
});

test("initial catalog contains all eighteen documented chat models with configured output caps", () => {
	const models = createNanProviderConfig().models;
	assert.deepEqual(models.map((model) => model.id), DOCUMENTED_CHAT_IDS);
	const model = models.find((model) => model.id === "deepseek-v4-flash");
	assert.equal(model?.id, "deepseek-v4-flash");
	assert.equal(model?.api, "openai-completions");
	assert.equal(model?.reasoning, true);
	assert.deepEqual(model?.input, ["text", "image"]);
	assert.equal(model?.contextWindow, 1_000_000);
	assert.equal(models.length, 18);
	assert.equal(model?.maxTokens, 393_216);
	assert.deepEqual(model?.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
});

test("DeepSeek Flash keeps max_tokens as its configured output field", async () => {
	const models = createNativeProvider().getModels();
	const model = models.find((model) => model.id === "deepseek-v4-flash")!;
	let body: Record<string, unknown> | undefined;
	const result = await completeSimple(model, { messages: [{ role: "user", content: "offline probe", timestamp: 0 }] }, {
		apiKey: "synthetic-key", reasoning: "minimal",
		fetch: async (input, init) => {
			assert.equal(String(input), `${NAN_PROVIDER_BASE_URL}/chat/completions`);
			body = JSON.parse(String(init?.body));
			return new Response('data: {"id":"offline","choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
				headers: { "content-type": "text/event-stream" },
			});
		},
	});
	assert.equal(result.stopReason, "stop");
	assert.equal(body?.max_tokens, 393_216);
	assert.ok(!Object.hasOwn(body!, "max_completion_tokens"));
	assert.equal(body?.reasoning_effort, "minimal");
	assert.equal(model.maxTokens, 393_216);
	assert.equal(capCompat(model)?.maxTokensField, "max_tokens");
	assert.ok(models.filter((candidate) => candidate.id !== model.id).every((candidate) => candidate.compat === undefined));
});

test("DeepSeek compat is isolated across snapshots, providers, and live refreshes", async () => {
	const provider = createNativeProvider({ fetchImpl: async () => jsonResponse({ data: [{ id: "deepseek-v4-flash" }] }) });
	for (const live of [false, true]) {
		if (live) await provider.refreshModels!(refreshContext({ type: "api_key", key: "synthetic-key" }));
		const model = provider.getModels().find((model) => model.id === "deepseek-v4-flash")!;
		assert.equal(capCompat(model)?.maxTokensField, "max_tokens");
		capCompat(model)!.maxTokensField = "max_completion_tokens";
		assert.equal(capCompat(provider.getModels().find((candidate) => candidate.id === model.id)!)?.maxTokensField, "max_tokens");
		assert.equal(capCompat(createNativeProvider().getModels().find((model) => model.id === "deepseek-v4-flash")!)?.maxTokensField, "max_tokens");
	}
});

const providerComplete: typeof completeSimple = (model, context, options) =>
	createNativeProvider().streamSimple(model as never, context as never, options as never).result() as never;

const ALL_EFFORTS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
type Effort = (typeof ALL_EFFORTS)[number];

async function chatPayload(model: ReturnType<ReturnType<typeof createNativeProvider>["getModels"]>[number], reasoning?: Effort) {
	let body: Record<string, unknown> | undefined;
	// The provider's own stream, as the host calls it, so provider payload handling is covered.
	const result = await providerComplete(model, { messages: [{ role: "user", content: "offline probe", timestamp: 0 }] }, {
		// Pi's simple stream represents the model's off level by omitting reasoning.
		apiKey: "synthetic-key", reasoning: reasoning === "off" ? undefined : reasoning,
		fetch: async (input, init) => {
			assert.equal(String(input), `${NAN_PROVIDER_BASE_URL}/chat/completions`);
			body = JSON.parse(String(init?.body));
			return new Response('data: {"id":"offline","choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
				headers: { "content-type": "text/event-stream" },
			});
		},
	});
	assert.equal(result.stopReason, "stop");
	assert.ok(body);
	return body;
}

// Assert the public Pi level list and actual OpenAI-compatible wire payload, not
// just the map: ordinary levels pass through, while off, MiMo, Claude and GLM 5.4 use aliases.
for (const id of DOCUMENTED_CHAT_IDS) {
	test(`${id} exposes and serializes NaN's accepted reasoning efforts`, async () => {
		const model = createNativeProvider().getModels().find((candidate) => candidate.id === id);
		assert.ok(model);
		const glm54 = id === "glm5.4";
		const glm = id === "glm5.3" || id === "glm5.3-flash" || glm54;
		const aliased = id === "mimo-v2.6-flash" || id.startsWith("claude-");
		const supported = glm ? ALL_EFFORTS.slice(1) : [...ALL_EFFORTS];
		assert.deepEqual(getSupportedThinkingLevels(model), supported);
		if (glm) assert.equal(clampThinkingLevel(model, "off"), "minimal");
		for (const effort of supported) {
			const body = await chatPayload(model, effort);
			const glm54Aliases: Record<string, string> = { minimal: "low", medium: "high", xhigh: "max" };
			const expected = effort === "off" ? "none"
				: glm54 ? glm54Aliases[effort] ?? effort
				: aliased && effort === "minimal" ? "low" : aliased && effort === "xhigh" ? "max" : effort;
			assert.equal(body.model, id);
			assert.equal(body.reasoning_effort, expected, `${id} ${effort}`);
			assert.equal(Object.hasOwn(body, "thinking"), false, `${id} ${effort} must use reasoning_effort`);
			const capField = id === "deepseek-v4-flash" ? "max_tokens" : "max_completion_tokens";
			const otherField = capField === "max_tokens" ? "max_completion_tokens" : "max_tokens";
			// Pi clamps the configured cap to the context window minus its 4,096-token
			// safety reserve and this probe's 4 estimated tokens. Only Kimi K3.1 Pro
			// (Max answer 1M == context window) hits that clamp: 1,000,000 - 4,100.
			const expectedCap = model.maxTokens >= model.contextWindow ? 995_900 : model.maxTokens;
			if (glm54) {
				// NaN rejects GLM 5.4 requests carrying either output limit field with HTTP 400 (#3925).
				assert.equal(Object.hasOwn(body, "max_completion_tokens"), false, `${id} ${effort} output cap`);
				assert.equal(Object.hasOwn(body, "max_tokens"), false, `${id} ${effort} alternate cap`);
				assert.equal(model.maxTokens, 131_072, `${id} keeps its catalog budget`);
				continue;
			}
			assert.equal(body[capField], expectedCap, `${id} ${effort} output cap`);
			assert.equal(Object.hasOwn(body, otherField), false, `${id} ${effort} alternate cap`);
		}
	});
}

test("glm5.4 hands a caller payload hook the uncapped body and keeps the rest of the request", async () => {
	const model = createNativeProvider().getModels().find((candidate) => candidate.id === "glm5.4");
	assert.ok(model);
	let seen: Record<string, unknown> | undefined;
	let sent: Record<string, unknown> | undefined;
	const result = await providerComplete(model, {
		messages: [
			{ role: "system", content: "system probe", timestamp: 0, toolsAdded: [{
				name: "read", description: "read a file", parameters: { type: "object", properties: {} },
			}] } as never,
			{ role: "user", content: "hola", timestamp: 0 },
		],
	}, {
		apiKey: "synthetic-key", reasoning: "high",
		onPayload: async (payload) => { seen = payload as Record<string, unknown>; return undefined; },
		fetch: async (_input, init) => {
			sent = JSON.parse(String(init?.body));
			return new Response('data: {"id":"offline","choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
				headers: { "content-type": "text/event-stream" },
			});
		},
	});
	assert.equal(result.stopReason, "stop");
	assert.ok(seen && sent);
	assert.deepEqual(sent, JSON.parse(JSON.stringify(seen)));
	for (const body of [seen, sent]) {
		assert.equal(Object.hasOwn(body, "max_completion_tokens"), false);
		assert.equal(Object.hasOwn(body, "max_tokens"), false);
		assert.equal(body.reasoning_effort, "high");
		assert.equal((body.tools as unknown[]).length, 1);
		assert.equal((body.messages as unknown[]).length, 2);
	}
});

test("glm5.4 forwards a caller hook's replacement body without the output limit", async () => {
	const model = createNativeProvider().getModels().find((candidate) => candidate.id === "glm5.4");
	assert.ok(model);
	let sent: Record<string, unknown> | undefined;
	const result = await providerComplete(model, { messages: [{ role: "user", content: "hola", timestamp: 0 }] }, {
		apiKey: "synthetic-key", reasoning: "low",
		onPayload: async (payload) => ({ ...(payload as Record<string, unknown>), marker: 1 }),
		fetch: async (_input, init) => {
			sent = JSON.parse(String(init?.body));
			return new Response('data: {"id":"offline","choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
				headers: { "content-type": "text/event-stream" },
			});
		},
	});
	assert.equal(result.stopReason, "stop");
	assert.ok(sent);
	assert.equal(sent.marker, 1);
	assert.equal(sent.reasoning_effort, "low");
	assert.equal(Object.hasOwn(sent, "max_completion_tokens"), false);
	assert.equal(Object.hasOwn(sent, "max_tokens"), false);
});

test("the raw stream path omits only GLM 5.4's output limit", async () => {
	const expected: Record<string, [string | undefined, number | undefined]> = {
		"glm5.4": [undefined, undefined], "glm5.3": ["max_completion_tokens", 1000], "deepseek-v4-flash": ["max_tokens", 1000],
	};
	for (const [id, [field, value]] of Object.entries(expected)) {
		const provider = createNativeProvider();
		const model = provider.getModels().find((candidate) => candidate.id === id)!;
		let sent: Record<string, unknown> | undefined;
		await provider.stream(model as never, { messages: [{ role: "user", content: "hola", timestamp: 0 }] } as never, {
			apiKey: "synthetic-key", maxTokens: 1000,
			fetch: async (_input: unknown, init?: RequestInit) => {
				sent = JSON.parse(String(init?.body));
				return new Response('data: {"id":"offline","choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
					headers: { "content-type": "text/event-stream" },
				});
			},
		} as never).result();
		assert.ok(sent, id);
		for (const name of ["max_completion_tokens", "max_tokens"]) {
			assert.equal(sent[name], name === field ? value : undefined, `${id} ${name}`);
		}
	}
});

test("Hy4 forwards explicit effort; Pi's off mapping does not invent its server default", async () => {
	const model = createNativeProvider().getModels().find((candidate) => candidate.id === "hy4");
	assert.ok(model);
	assert.equal((await chatPayload(model, "high")).reasoning_effort, "high");
	assert.equal((await chatPayload(model, "off")).reasoning_effort, "none");
	// Pi's simple stream also uses the off map when no option was supplied.
	assert.equal((await chatPayload(model)).reasoning_effort, "none");
});

test("the legacy adaptive marker is retained but no longer classifies NaN models", () => {
	assert.deepEqual([...NAN_ADAPTIVE_REASONING_MODEL_IDS], []);
	for (const model of createNativeProvider().getModels()) assert.equal(isNanAdaptiveReasoningModel(model), false);
	assert.equal(isNanAdaptiveReasoningModel(undefined), false);
	assert.equal(isNanAdaptiveReasoningModel({ provider: "openai", id: "deepseek-v4-flash" }), false);
});

test("thinking maps are isolated across snapshots, providers, and live catalog refreshes", async () => {
	const provider = createNativeProvider({
		fetchImpl: async () => jsonResponse({ data: DOCUMENTED_CHAT_IDS.map((id) => ({ id })) }),
	});
	const baseline = provider.getModels();
	for (const model of provider.getModels()) {
		const map = levelMap(model);
		assert.ok(map);
		map.off = "mutated";
		map.medium = null;
	}
	assert.deepEqual(provider.getModels(), baseline);
	assert.deepEqual(createNativeProvider().getModels(), baseline);
	await provider.refreshModels!(refreshContext({ type: "api_key", key: "map-key" }));
	// Live discovery verifies the catalog, which only drops the unverified marker from names.
	const verified = baseline.map((model) => ({ ...model, name: model.name.replace(" (unverified)", "") }));
	assert.deepEqual(provider.getModels(), verified);
	for (const model of provider.getModels()) {
		const map = levelMap(model);
		assert.ok(map);
		map.xhigh = "mutated";
	}
	assert.deepEqual(provider.getModels(), verified);
	await provider.refreshModels!(refreshContext({ type: "api_key", key: "map-key" }));
	assert.deepEqual(provider.getModels(), verified);
});

test("catalog snapshots cannot mutate the offline baseline or another provider", async () => {
	const provider = createNativeProvider();
	const snapshot = [...provider.getModels()];
	snapshot[0].id = "mutated";
	snapshot[0].input.push("image");
	snapshot[0].cost.input = 99;
	snapshot.pop();
	const fresh = provider.getModels();
	assert.deepEqual(fresh.map((model) => model.id), DOCUMENTED_CHAT_IDS);
	assert.deepEqual(fresh[0].input, ["text"]);
	assert.equal(fresh[0].cost.input, 0);
	assert.deepEqual(createNativeProvider().getModels(), fresh);
	await provider.refreshModels!({
		...refreshContext({ type: "api_key", key: "changed-key" }), allowNetwork: false,
	});
	assert.deepEqual(provider.getModels(), fresh);
});

test("live discovery uses the key-scoped endpoint and replaces the fallback with listed models", async () => {
	let request: { url: string; init?: RequestInit } | undefined;
	const config = createNanProviderConfig({
		fetchImpl: async (input, init) => {
			const url = String(input);
			if (url.endsWith("/models")) {
				request = { url, init };
				return jsonResponse({ data: [{ id: " glm5.3 " }, { id: "glm5.3" }, { id: "hy4" }, { id: "qwen3.8-max" }, { id: "deepseek-v4-pro" }, { id: "kimi-k3.1-pro" }, { id: "unknown-chat" }, { id: "embedding" }, { id: "image" }, { id: "speech" }, { id: "rerank" }] });
			}
			return jsonResponse({ object: "usage.report", credits: null });
		},
	});
	const fallbackId = "deepseek-v4-flash";
	assert.ok(fallbackId);

	const models = await config.refreshModels?.(refreshContext({ type: "api_key", key: "test-secret" }));

	assert.equal(request?.url, `${NAN_PROVIDER_BASE_URL}/models`);
	assert.equal(request?.init?.method, "GET");
	assert.equal(new Headers(request?.init?.headers).get("authorization"), "Bearer test-secret");
	assert.equal(request?.init?.redirect, "error");
	assert.deepEqual(models?.map((model) => model.id), ["glm5.3", "hy4", "qwen3.8-max", "deepseek-v4-pro", "kimi-k3.1-pro"]);
	assert.ok(!models?.some((model) => model.id === fallbackId));

	const known = models?.[0];
	assert.equal(known?.api, "openai-completions");
	assert.equal(known?.reasoning, true);
	assert.deepEqual(known?.input, ["text"]);
	assert.equal(known?.contextWindow, 1_000_000);
	assert.equal(known?.maxTokens, 32_768);
	assert.deepEqual(known?.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
});

test("known chat models retain documented capabilities without advertising audio", async () => {
	const expected = [
		["glm5.3", 1_000_000, ["text"], 32_768],
		["deepseek-v4-flash", 1_000_000, ["text", "image"], 393_216],
		["glm5.3-flash", 1_000_000, ["text", "image"], 131_072],
		["qwen3.8-flash", 1_048_576, ["text", "image"], 131_000],
		["mimo-v2.6-flash", 1_000_000, ["text", "image"], 32_768],
		["hy4-flash", 1_000_000, ["text", "image"], 64_000],
		["kimi-k3.1-pro", 1_000_000, ["text", "image"], 1_000_000],
		["qwen3.8-max", 1_000_000, ["text", "image"], 131_000],
		["qwen4-max", 1_000_000, ["text", "image"], 131_000],
		["deepseek-v4-pro", 1_000_000, ["text"], 393_000],
		["hy4", 1_000_000, ["text", "image"], 64_000],
		["qwen4-35b-a3b", 262_000, ["text", "image"], 65_536],
		["gemma4", 262_000, ["text", "image"], 65_536],
		["qwen3.6", 262_000, ["text", "image"], 65_536],
		["glm5.4", 1_048_576, ["text", "image"], 131_072],
		["claude-haiku-5-5", 1_000_000, ["text", "image"], 128_000],
		["claude-sonnet-5-5", 1_000_000, ["text", "image"], 128_000],
		["claude-opus-5-5", 1_000_000, ["text", "image"], 128_000],
	] as const;
	const config = createNanProviderConfig({
		fetchImpl: async () => jsonResponse({ data: expected.map(([id]) => ({ id })) }),
	});
	const models = await config.refreshModels?.(refreshContext({ type: "api_key", key: "test-key" }));
	assert.equal(models?.length, expected.length);
	for (const [index, [id, contextWindow, input, maxTokens]] of expected.entries()) {
		const model = models?.[index];
		assert.equal(model?.id, id);
		assert.equal(model?.reasoning, true);
		assert.equal(model?.api, "openai-completions");
		assert.equal(model?.contextWindow, contextWindow);
		assert.deepEqual(model?.input, input);
		assert.equal(model?.maxTokens, maxTokens);
		assert.deepEqual(model?.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
		assert.deepEqual(model?.compat, id === "deepseek-v4-flash" ? { maxTokensField: "max_tokens" } : undefined);
	}
});

test("a successful list containing only unknown or non-chat IDs stays empty", async () => {
	const config = createNanProviderConfig({
		fetchImpl: async () => jsonResponse({ data: ["unknown", "embedding", "image", "speech", "rerank"].map((id) => ({ id })) }),
	});
	const context = refreshContext({ type: "api_key", key: "test-key" });
	assert.deepEqual(await config.refreshModels?.(context), []);
	assert.deepEqual(await config.refreshModels?.({ ...context, allowNetwork: false }), []);
});

test("a successful empty key-scoped catalog does not restore offline fallback models", async () => {
	const config = createNanProviderConfig({ fetchImpl: async () => jsonResponse({ data: [] }) });
	assert.ok(config.models && config.models.length > 0);

	const models = await config.refreshModels?.(refreshContext({ type: "api_key", key: "test-secret" }));

	assert.deepEqual(models, []);
	assert.deepEqual(await config.refreshModels({
		...refreshContext({ type: "api_key", key: "test-secret" }), allowNetwork: false,
	}), []);
});

test("failed or malformed discovery preserves the documented baseline or last successful catalog", async () => {
	const failingFetches: Array<typeof fetch> = [
		async () => jsonResponse({ error: "unavailable" }, 503),
		async () => new Response("not-json", { status: 200 }),
		async () => jsonResponse({ models: [{ id: "not-the-supported-shape" }] }),
		async () => {
			throw new Error("network unavailable");
		},
	];

	for (const fetchImpl of failingFetches) {
		const config = createNanProviderConfig({ fetchImpl });
		const baseline = config.models;
		const afterFailure = await config.refreshModels?.(refreshContext({ type: "api_key", key: "test-secret" }));
		assert.deepEqual(afterFailure, baseline);
	}

	let fail = false;
	const config = createNanProviderConfig({
		fetchImpl: async () => fail ? jsonResponse({ error: "unavailable" }, 503) : jsonResponse({ data: [{ id: "glm5.3" }] }),
	});
	const live = await config.refreshModels?.(refreshContext({ type: "api_key", key: "test-secret" }));
	fail = true;
	assert.deepEqual(await config.refreshModels?.(refreshContext({ type: "api_key", key: "test-secret" })), live);
	assert.deepEqual(await config.refreshModels({
		...refreshContext({ type: "api_key", key: "test-secret" }), allowNetwork: false,
	}), live);
});

test("offline model refresh does not make a network request", async () => {
	let calls = 0;
	const config = createNanProviderConfig({
		fetchImpl: async () => {
			calls++;
			return jsonResponse({ data: [] });
		},
	});
	const context = refreshContext({ type: "api_key", key: "test-secret" });
	const models = await config.refreshModels?.({ ...context, allowNetwork: false });
	assert.equal(calls, 0);
	assert.deepEqual(models, config.models);
	assert.deepEqual(models.map((model) => model.id), DOCUMENTED_CHAT_IDS);
	const changed = await config.refreshModels({
		...refreshContext({ type: "api_key", key: "different-key" }), allowNetwork: false,
	});
	assert.deepEqual(changed.map((model) => model.id), DOCUMENTED_CHAT_IDS);
	assert.equal(calls, 0);
});

test("credential changes discard previous live models before failed, offline, or cancelled discovery", async () => {
	for (const mode of ["failure", "offline", "cancelled", "removed"] as const) {
		// Counts only /models calls; /usage serves plan naming and never affects the catalog.
		let calls = 0;
		const config = createNanProviderConfig({
			fetchImpl: async (input, init) => {
				const first = new Headers(init?.headers).get("authorization") === "Bearer first-key";
				if (String(input).endsWith("/usage")) {
					return first ? jsonResponse({ credits: { allowance: 14_000 } }) : jsonResponse({ error: "denied" }, 401);
				}
				calls++;
				return first ? jsonResponse({ data: [{ id: "glm5.3" }] }) : jsonResponse({ error: "denied" }, 401);
			},
		});
		await config.refreshModels?.(refreshContext({ type: "api_key", key: "first-key" }));
		const controller = new AbortController();
		if (mode === "cancelled") controller.abort();
		const context = refreshContext(mode === "removed" ? undefined : { type: "api_key", key: "second-key" });
		const models = await config.refreshModels?.({
			...context,
			allowNetwork: mode !== "offline",
			signal: controller.signal,
		});
		assert.deepEqual(models, config.models, mode);
		assert.equal(calls, mode === "offline" || mode === "cancelled" ? 1 : 2);
	}
});

test("same-key failure retains an authoritative empty catalog", async () => {
	// Counts only /models calls; /usage serves plan naming and never affects the catalog.
	let modelsCalls = 0;
	const config = createNanProviderConfig({
		fetchImpl: async (input) => {
			if (String(input).endsWith("/usage")) return jsonResponse({ credits: { allowance: 0 } });
			modelsCalls++;
			return modelsCalls === 1 ? jsonResponse({ data: [] }) : jsonResponse({ error: "unavailable" }, 503);
		},
	});
	const context = refreshContext({ type: "api_key", key: "empty-key" });
	assert.deepEqual(await config.refreshModels?.(context), []);
	assert.deepEqual(await config.refreshModels?.(context), []);
	assert.equal(modelsCalls, 2);
});

test("cancelling discovery aborts fetch and does not restore the previous key's catalog", async () => {
	let calls = 0;
	let requestSignal: AbortSignal | undefined;
	let started!: () => void;
	const pending = new Promise<void>((resolve) => { started = resolve; });
	const config = createNanProviderConfig({
		fetchImpl: async (input, init) => {
			if (String(input).endsWith("/usage")) {
				return jsonResponse({ credits: { allowance: 14_000 } });
			}
			if (++calls === 1) return jsonResponse({ data: [{ id: "glm5.3" }] });
			requestSignal = init?.signal as AbortSignal;
			return new Promise<Response>((_resolve, reject) => {
				requestSignal!.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
				started();
			});
		},
	});
	await config.refreshModels?.(refreshContext({ type: "api_key", key: "first-key" }));
	const controller = new AbortController();
	const result = config.refreshModels?.({
		...refreshContext({ type: "api_key", key: "second-key" }), signal: controller.signal,
	});
	await pending;
	controller.abort();
	assert.deepEqual(await result, config.models);
	assert.equal(requestSignal?.aborted, true);
});

test("an old in-flight discovery cannot overwrite a changed credential's catalog", async () => {
	let resolveOld!: (response: Response) => void;
	const config = createNanProviderConfig({
		fetchImpl: async (input, init) => {
			if (new Headers(init?.headers).get("authorization") !== "Bearer first-key") {
				return String(input).endsWith("/usage")
					? jsonResponse({ credits: { allowance: 40_000 } })
					: jsonResponse({ data: [] });
			}
			if (String(input).endsWith("/usage")) return jsonResponse({ credits: { allowance: 14_000 } });
			return new Promise<Response>((resolve) => { resolveOld = resolve; });
		},
	});
	const old = config.refreshModels?.(refreshContext({ type: "api_key", key: "first-key" }));
	assert.deepEqual(await config.refreshModels?.(refreshContext({ type: "api_key", key: "second-key" })), []);
	resolveOld(jsonResponse({ data: [{ id: "glm5.3" }] }));
	assert.deepEqual(await old, []);
	assert.deepEqual(await config.refreshModels?.({
		...refreshContext({ type: "api_key", key: "second-key" }), allowNetwork: false,
	}), []);
});

test("NaN effort levels per model follow the reasoning contract", () => {
	const models = createNativeProvider().getModels();
	const levels = Object.fromEntries(models.map((model) => [model.id, getSupportedThinkingLevels(model).join(",")]));
	const full = "off,minimal,low,medium,high,xhigh,max";
	const glm = "minimal,low,medium,high,xhigh,max";
	assert.deepEqual(levels, {
		"glm5.3": glm, "glm5.3-flash": glm,
		"deepseek-v4-flash": full, "qwen3.8-flash": full, "mimo-v2.6-flash": full, "hy4-flash": full,
		"kimi-k3.1-pro": full, "qwen3.8-max": full, "qwen4-max": full, "deepseek-v4-pro": full, hy4: full,
		"qwen4-35b-a3b": full, gemma4: full, "qwen3.6": full, "glm5.4": glm,
		"claude-haiku-5-5": full, "claude-sonnet-5-5": full, "claude-opus-5-5": full,
	});
	const aliased = { off: "none", minimal: "low", xhigh: "max", max: "max" };
	for (const id of ["mimo-v2.6-flash", "claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5"]) {
		assert.deepEqual(models.find((model) => model.id === id)?.thinkingLevelMap, aliased, id);
	}
	// GLM 5.4 always reasons over low/high/max only: minimal and medium round up to the nearest accepted level.
	assert.deepEqual(models.find((model) => model.id === "glm5.4")?.thinkingLevelMap,
		{ off: null, minimal: "low", medium: "high", xhigh: "max", max: "max" });
});

test("completions API loader falls back to compat on ESM and CommonJS missing-subpath errors only", () => {
	for (const code of ["ERR_MODULE_NOT_FOUND", "ERR_PACKAGE_PATH_NOT_EXPORTED", "MODULE_NOT_FOUND"]) {
		assert.equal(shouldFallbackToCompatCompletionsApi(Object.assign(new Error("missing"), { code })), true, code);
	}
	for (const error of [
		Object.assign(new Error("permission denied"), { code: "EACCES" }),
		Object.assign(new Error("bad arg"), { code: "ERR_INVALID_ARG_TYPE" }),
		Object.assign(new Error("invalid specifier"), { code: "ERR_INVALID_MODULE_SPECIFIER" }),
		new Error("unexpected failure"),
		{ code: 404 },
		{},
		null,
		undefined,
		"MODULE_NOT_FOUND",
		42,
		[],
	]) {
		assert.equal(shouldFallbackToCompatCompletionsApi(error), false);
	}
});

test("an unverified catalog is marked, and a verified one is not", async () => {
	const failing = createNativeProvider({ fetchImpl: async () => jsonResponse({}, 500) });
	await failing.refreshModels!(refreshContext({ type: "api_key", key: "k" }));
	assert.equal(failing.name, "NaN · Unknown plan");
	assert.deepEqual(failing.getModels().map((model) => model.id), DOCUMENTED_CHAT_IDS);
	assert.ok(failing.getModels().every((model) => model.name.endsWith(" (unverified)")));

	const live = createNativeProvider({ fetchImpl: async () => jsonResponse({ data: [{ id: "hy4" }, { id: "glm5.3" }] }) });
	await live.refreshModels!(refreshContext({ type: "api_key", key: "k" }));
	assert.deepEqual(live.getModels().map((model) => model.name), ["Hy4", "GLM 5.3"]);
});

test("the provider names the Gentle plan only when the entitled ids prove it", async () => {
	const gentle = createNativeProvider({ fetchImpl: async () => jsonResponse({ data: [{ id: "deepseek-v4-flash" }, { id: "glm5.3-flash" }] }) });
	assert.equal(gentle.name, "NaN · Unknown plan");
	await gentle.refreshModels!(refreshContext({ type: "api_key", key: "k" }));
	assert.equal(gentle.name, "NaN · Gentle plan");

	const other = createNativeProvider({ fetchImpl: async () => jsonResponse({ data: [{ id: "deepseek-v4-flash" }, { id: "hy4" }] }) });
	await other.refreshModels!(refreshContext({ type: "api_key", key: "k" }));
	assert.equal(other.name, "NaN · Unknown plan");

	await gentle.refreshModels!(refreshContext({ type: "api_key", key: "other-key" }));
	assert.equal(gentle.name, "NaN · Gentle plan");
});

test("the provider's display name is the only source of a proven plan", () => {
	assert.equal(nanPlanFromDisplayName("NaN · Gentle plan"), "Gentle plan");
	assert.equal(nanPlanFromDisplayName("NaN · Inference"), "Inference");
	assert.equal(nanPlanFromDisplayName("NaN · Premium"), "Premium");
	assert.equal(nanPlanFromDisplayName("NaN · Community"), "Community");
	assert.equal(nanPlanFromDisplayName("NaN · Unknown plan"), undefined);
	assert.equal(nanPlanFromDisplayName("NaN"), undefined);
	assert.equal(nanPlanFromDisplayName("OpenAI Codex"), undefined);
	assert.equal(nanPlanFromDisplayName(undefined), undefined);
});

const GENTLE_PLAN_MODEL_IDS = ["deepseek-v4-flash", "glm5.3-flash"];

test("the credit-billed plans draft Flash for authoring and GLM Flash for review", () => {
	const expected = {
		orchestrator: { model: "nan/deepseek-v4-flash", thinking: "high" },
		writer: { model: "nan/deepseek-v4-flash", thinking: "high" },
		verify: { model: "nan/deepseek-v4-flash", thinking: "medium" },
		"review-resilience": { model: "nan/glm5.3-flash", thinking: "high" },
		"reviews-arbitrary-agent": { model: "nan/glm5.3-flash", thinking: "high" },
		"some-custom-agent": { model: "nan/glm5.3-flash", thinking: "medium" },
	} as const;
	for (const [plan, ids] of [
		["Gentle plan", GENTLE_PLAN_MODEL_IDS],
		["Inference", DOCUMENTED_CHAT_IDS],
	] as const) {
		for (const [key, suggestion] of Object.entries(expected)) {
			assert.deepEqual(nanPlanSuggestion(plan, key, ids), suggestion, `${plan} ${key}`);
		}
	}
});

test("the Premium plan drafts Pro for authoring and GLM 5.3 for review", () => {
	const expected = {
		orchestrator: { model: "nan/deepseek-v4-pro", thinking: "high" },
		writer: { model: "nan/deepseek-v4-pro", thinking: "high" },
		verify: { model: "nan/deepseek-v4-pro", thinking: "medium" },
		"review-resilience": { model: "nan/glm5.3", thinking: "high" },
		"reviews-arbitrary-agent": { model: "nan/glm5.3", thinking: "high" },
		"some-custom-agent": { model: "nan/deepseek-v4-flash", thinking: "medium" },
	} as const;
	for (const [key, suggestion] of Object.entries(expected)) {
		assert.deepEqual(nanPlanSuggestion("Premium", key, DOCUMENTED_CHAT_IDS), suggestion, key);
	}
});

test("a plan without callable models, or an unproven plan, suggests nothing", () => {
	for (const plan of ["Community", "Unknown plan", "OpenAI", undefined]) {
		for (const key of ["orchestrator", "writer", "verify", "review-resilience", "some-custom-agent"]) {
			assert.equal(nanPlanSuggestion(plan, key, DOCUMENTED_CHAT_IDS), undefined, `${plan} ${key}`);
		}
	}
});

test("a model the key cannot call falls back to Flash, and leaves the row untouched without it", () => {
	// Premium prefers Pro and GLM 5.3; only the Flash fallback is callable here.
	const flashOnly = ["deepseek-v4-flash"];
	assert.deepEqual(nanPlanSuggestion("Premium", "orchestrator", flashOnly), { model: "nan/deepseek-v4-flash", thinking: "high" });
	assert.deepEqual(nanPlanSuggestion("Premium", "verify", flashOnly), { model: "nan/deepseek-v4-flash", thinking: "medium" });
	assert.deepEqual(nanPlanSuggestion("Premium", "review-resilience", flashOnly), { model: "nan/deepseek-v4-flash", thinking: "high" });
	assert.deepEqual(nanPlanSuggestion("Premium", "some-custom-agent", flashOnly), { model: "nan/deepseek-v4-flash", thinking: "medium" });
	// The Gentle plan's review model is absent too, and Flash is available.
	assert.deepEqual(nanPlanSuggestion("Gentle plan", "review-resilience", flashOnly), { model: "nan/deepseek-v4-flash", thinking: "high" });
	// Neither the plan's models nor the fallback are callable: the row keeps whatever it had.
	for (const plan of ["Gentle plan", "Inference", "Premium"]) {
		for (const key of ["orchestrator", "verify", "review-resilience", "some-custom-agent"]) {
			assert.equal(nanPlanSuggestion(plan, key, ["gemma4", "hy4"]), undefined, `${plan} ${key}`);
			assert.equal(nanPlanSuggestion(plan, key, []), undefined, `${plan} ${key} empty`);
		}
	}
});

test("the usage endpoint names the credit-billed plans from its allowances", () => {
	assert.equal(nanPlanFromUsageCredits(null), "Gentle plan");
	assert.equal(nanPlanFromUsageCredits({ allowance: 14_000 }), "Inference");
	assert.equal(nanPlanFromUsageCredits({ allowance: 40_000 }), "Premium");
	assert.equal(nanPlanFromUsageCredits({ allowance: 0 }), undefined);
	assert.equal(nanPlanFromUsageCredits({ allowance: 12_345 }), undefined);
	assert.equal(nanPlanFromUsageCredits({}), undefined);
});

test("the provider resolves its name from both reports, verified ids first", async () => {
	const planUrl = "https://api.nan.builders/v1/usage";
	const mk = (usage: unknown) => createNativeProvider({
		fetchImpl: async (input, init) => {
			if (!String(input).endsWith("/usage")) {
				return jsonResponse({ data: [{ id: "deepseek-v4-pro" }] });
			}
			assert.equal(String(input), planUrl);
			assert.equal(new Headers(init?.headers).get("authorization"), "Bearer test-secret");
			return jsonResponse(usage);
		},
	});
	const rows: Array<[unknown, string]> = [
		[{ credits: { allowance: 40_000 } }, "NaN · Premium"],
		[{ credits: { allowance: 14_000 } }, "NaN · Inference"],
		[{ credits: { allowance: 0 } }, "NaN · Unknown plan"],
		[{ credits: null }, "NaN · Gentle plan"],
		[{ credits: { allowance: 500 } }, "NaN · Unknown plan"],
	];
	for (const [usage, expected] of rows) {
		const config = mk(usage);
		await config.refreshModels!(refreshContext({ type: "api_key", key: "test-secret" }));
		assert.equal(config.name, expected);
	}

	const silent = mk(500);
	await silent.refreshModels!(refreshContext({ type: "api_key", key: "test-secret" }));
	assert.equal(silent.name, "NaN · Unknown plan");
});

test("the Gentle pair plus an unknown id is not the Gentle plan, while the exact pair is", async () => {
	const mk = (ids: string[]) => createNativeProvider({
		fetchImpl: async (input) => String(input).endsWith("/usage")
			? jsonResponse({ error: "denied" }, 401)
			: jsonResponse({ data: ids.map((id) => ({ id })) }),
	});
	const extra = mk(["deepseek-v4-flash", "glm5.3-flash", "brand-new-model"]);
	await extra.refreshModels!(refreshContext({ type: "api_key", key: "test-secret" }));
	assert.equal(extra.name, "NaN · Unknown plan");
	const exact = mk(["deepseek-v4-flash", "glm5.3-flash"]);
	await exact.refreshModels!(refreshContext({ type: "api_key", key: "test-secret" }));
	assert.equal(exact.name, "NaN · Gentle plan");
});

test("onPlanNameChange stays silent when a refresh does not change the plan", async () => {
	let notifications = 0;
	const provider = createNativeProvider({
		fetchImpl: async (input) => String(input).endsWith("/usage")
			? jsonResponse({ error: "denied" }, 401)
			: jsonResponse({ data: [{ id: "deepseek-v4-flash" }, { id: "glm5.3-flash" }] }),
		onPlanNameChange: () => { notifications++; },
	});
	const context = refreshContext({ type: "api_key", key: "same-key" });
	const aborted = new AbortController();
	aborted.abort();
	await provider.refreshModels!({ ...context, signal: aborted.signal });
	await flushNotification();
	assert.equal(notifications, 0, "aborted initial discovery changes nothing");
	await provider.refreshModels!(context);
	await flushNotification();
	assert.equal(notifications, 1, "proven plan notifies once");
	await provider.refreshModels!(context);
	await flushNotification();
	assert.equal(notifications, 1, "same-key repeat must stay silent");
	await provider.refreshModels!({ ...context, allowNetwork: false });
	await flushNotification();
	assert.equal(notifications, 1, "offline same-key refresh must stay silent");
	await provider.refreshModels!({ ...context, signal: aborted.signal });
	await flushNotification();
	assert.equal(notifications, 1, "aborted same-key refresh must stay silent");
});

test("a throwing plan-name notification never changes the refresh outcome", async () => {
	let notifications = 0;
	const provider = createNativeProvider({
		fetchImpl: gentleDiscoveryFetch,
		onPlanNameChange: () => {
			notifications++;
			throw new Error("notification failed");
		},
	});
	await assert.doesNotReject(provider.refreshModels!(refreshContext({ type: "api_key", key: "notify-key" })));
	await flushNotification();
	assert.equal(notifications, 1);
	assert.equal(provider.name, "NaN · Gentle plan");

	let failedNotifications = 0;
	const failing = createNativeProvider({
		fetchImpl: gentleDiscoveryFetch,
		onPlanNameChange: () => {
			failedNotifications++;
			throw new Error("notification failed");
		},
	});
	const errorContext: RefreshModelsContext = {
		...refreshContext({ type: "api_key", key: "publish-key" }),
		async publish(publication) {
			publication.update?.();
			throw new Error("publish failed");
		},
	};
	await assert.rejects(failing.refreshModels!(errorContext), /publish failed/);
	await flushNotification();
	assert.equal(failedNotifications, 1);
});

// --- Real Pi composition (provider-composer + ModelRuntime) -------------------------------------
//
// Pi composes this provider whenever models.json defines a nan entry. The composer snapshots
// `base.name` into a plain string at compose time, and Pi recomposes only before discovery
// (registration, credential changes), never after it completes. Without an overlay Pi serves
// the builtin directly, so these tests run the real ModelRuntime to cover both paths.

interface ComposedRuntime {
	runtime: ModelRuntime;
	/** Every provider object passed to the fake ExtensionAPI, in registration order. */
	registrations: Provider[];
	composed: () => Provider | undefined;
}

interface ComposedOptions {
	/** Runtime API key to store before the test flow; null keeps auth environment-only. */
	runtimeApiKey?: string | null;
}

/**
 * Registers the extension into a real ModelRuntime whose models.json lives in a temp dir, with
 * `fetchImpl` installed as the process fetch for the whole flow: the extension's provider
 * captures `globalThis.fetch` at construction, so the swap must precede registration.
 * Tests delete the temp directory they create.
 */
async function withComposedNanProvider(
	modelsJson: unknown,
	fetchImpl: typeof fetch,
	run: (composed: ComposedRuntime) => Promise<void>,
	options: ComposedOptions = {},
): Promise<void> {
	const dir = await mkdtemp(join(tmpdir(), "nan-composer-"));
	const originalFetch = globalThis.fetch;
	globalThis.fetch = fetchImpl;
	try {
		const modelsPath = join(dir, "models.json");
		await writeFile(modelsPath, JSON.stringify(modelsJson));
		const runtime = await ModelRuntime.create({
			modelsPath,
			credentials: new InMemoryCredentialStore(),
			refreshOnCreate: false,
		});
		const registrations: Provider[] = [];
		const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
		nanProviderExtension({
			registerProvider(provider: Provider) {
				registrations.push(provider);
				runtime.registerNativeProvider(provider);
			},
			on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
				const list = handlers.get(event) ?? [];
				list.push(handler);
				handlers.set(event, list);
				return () => {};
			},
		} as never);
		const modelRegistry = new ModelRegistry(runtime);
		for (const handler of handlers.get("session_start") ?? []) {
			await handler({ type: "session_start", reason: "startup" }, { modelRegistry });
		}
		// A runtime key synchronizes offline (no fetch), so the key is set before network refreshes.
		if (options.runtimeApiKey === null) {
			await runtime.refresh({ allowNetwork: false, providers: [NAN_PROVIDER_ID] });
		} else {
			await runtime.setRuntimeApiKey(NAN_PROVIDER_ID, options.runtimeApiKey ?? "test-key");
		}
		await run({ runtime, registrations, composed: () => runtime.getProvider(NAN_PROVIDER_ID) });
	} finally {
		globalThis.fetch = originalFetch;
		await rm(dir, { recursive: true, force: true });
	}
}

/** Serves the exact Gentle pair from /models and denies /usage, so the label comes from ids alone. */
const gentleDiscoveryFetch: typeof fetch = async (input) => {
	assert.equal(String(input).startsWith(NAN_PROVIDER_BASE_URL), true, String(input));
	return String(input).endsWith("/usage")
		? jsonResponse({ error: "denied" }, 401)
		: jsonResponse({ data: [{ id: "deepseek-v4-flash" }, { id: "glm5.3-flash" }] });
};

// A context-window override is the minimal models.json entry that triggers composition, and it
// must keep composing models: the bug under test is only that the composed name freezes.
const OVERRIDE_ONLY_MODELS_JSON = {
	providers: { [NAN_PROVIDER_ID]: { modelOverrides: { "glm5.3-flash": { contextWindow: 500_000 } } } },
};

// The override composes the provider, the composer snapshots "NaN · Unknown plan" at the
// pre-discovery recompose, so the plan update must reach the composed provider in place.
// The override itself must keep applying to the discovered models.
test("a models.json override keeps the discovered plan live on the composed provider", async () => {
	await withComposedNanProvider(OVERRIDE_ONLY_MODELS_JSON, gentleDiscoveryFetch, async ({ runtime, registrations, composed }) => {
		await runtime.refresh({ allowNetwork: true, providers: [NAN_PROVIDER_ID] });
		const provider = composed();
		assert.ok(provider);
		assert.equal(provider.name, "NaN · Gentle plan");
		assert.deepEqual(provider.getModels().map((model) => model.id), ["deepseek-v4-flash", "glm5.3-flash"]);
		assert.equal(provider.getModels().find((model) => model.id === "glm5.3-flash")?.contextWindow, 500_000);
		// Updating the composed metadata must not re-register or restart discovery.
		assert.equal(registrations.length, 1, `registrations: ${registrations.length}`);
	});
});

// Authenticating through NAN_API_KEY leaves no stored credential. The composed provider must
// still show the proven plan and keep the discovered catalog after the refresh settles.
test("a NAN_API_KEY discovery updates the composed plan without discarding models", async () => {
	const previousKey = process.env.NAN_API_KEY;
	process.env.NAN_API_KEY = "env-secret-key";
	let modelRequests = 0;
	const fetchImpl: typeof fetch = async (input, init) => {
		assert.equal(new Headers(init?.headers).get("authorization"), "Bearer env-secret-key");
		if (String(input).endsWith("/usage")) return jsonResponse({ error: "denied" }, 401);
		modelRequests++;
		return jsonResponse({ data: [{ id: "deepseek-v4-flash" }, { id: "glm5.3-flash" }] });
	};
	try {
		await withComposedNanProvider(OVERRIDE_ONLY_MODELS_JSON, fetchImpl, async ({ runtime, registrations, composed }) => {
			await runtime.refresh({ allowNetwork: true, providers: [NAN_PROVIDER_ID] });
			const provider = composed();
			assert.ok(provider);
			assert.equal(provider.name, "NaN · Gentle plan");
			assert.deepEqual(provider.getModels().map((model) => model.id), ["deepseek-v4-flash", "glm5.3-flash"]);
			assert.equal(provider.getModels().find((model) => model.id === "glm5.3-flash")?.contextWindow, 500_000);
			assert.equal(registrations.length, 1, `registrations: ${registrations.length}`);
			assert.equal(modelRequests, 1, `model requests: ${modelRequests}`);
		}, { runtimeApiKey: null });
	} finally {
		if (previousKey === undefined) delete process.env.NAN_API_KEY;
		else process.env.NAN_API_KEY = previousKey;
	}
});

// The user's explicit models.json name keeps precedence over the discovered plan.
test("an explicit models.json name survives discovery on the composed provider", async () => {
	const modelsJson = {
		providers: { [NAN_PROVIDER_ID]: { name: "My NaN", ...OVERRIDE_ONLY_MODELS_JSON.providers[NAN_PROVIDER_ID] } },
	};
	await withComposedNanProvider(modelsJson, gentleDiscoveryFetch, async ({ runtime, composed }) => {
		await runtime.refresh({ allowNetwork: true, providers: [NAN_PROVIDER_ID] });
		const provider = composed();
		assert.ok(provider);
		assert.equal(provider.name, "My NaN");
		assert.equal(provider.getModels().find((model) => model.id === "glm5.3-flash")?.contextWindow, 500_000);
	});
});

// Without a models.json entry Pi serves the builtin directly, whose name getter stays live.
test("without a models.json entry the provider name stays live without re-registration", async () => {
	await withComposedNanProvider({ providers: {} }, gentleDiscoveryFetch, async ({ runtime, registrations, composed }) => {
		await runtime.refresh({ allowNetwork: true, providers: [NAN_PROVIDER_ID] });
		const provider = composed();
		assert.ok(provider);
		assert.equal(provider.name, "NaN · Gentle plan");
		assert.deepEqual(provider.getModels().map((model) => model.id), ["deepseek-v4-flash", "glm5.3-flash"]);
		assert.equal(registrations.length, 1, `registrations: ${registrations.length}`);
	});
});

// A credential change must not leave the old key's plan on the composed provider, and the new
// key's plan (here: Premium via /usage) must reach it after discovery.
test("a credential change replaces the composed provider's plan", async () => {
	const fetchImpl: typeof fetch = async (input, init) => {
		const key = new Headers(init?.headers).get("authorization");
		if (key === "Bearer second-key") {
			return String(input).endsWith("/usage")
				? jsonResponse({ credits: { allowance: 40_000 } })
				: jsonResponse({ error: "denied" }, 401);
		}
		return gentleDiscoveryFetch(input, init);
	};
	await withComposedNanProvider(OVERRIDE_ONLY_MODELS_JSON, fetchImpl, async ({ runtime, composed }) => {
		await runtime.refresh({ allowNetwork: true, providers: [NAN_PROVIDER_ID] });
		assert.equal(composed()?.name, "NaN · Gentle plan");
		await runtime.setRuntimeApiKey(NAN_PROVIDER_ID, "second-key");
		await runtime.refresh({ allowNetwork: true, providers: [NAN_PROVIDER_ID] });
		assert.equal(composed()?.name, "NaN · Premium");
	});
});
