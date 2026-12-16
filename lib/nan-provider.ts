// Pi's per-API subpath is the stable way to reach the completions factory, and compat is
// slated for deletion with the ModelManager migration. An older Pi that does not export the
// subpath still works through compat, and neither is loaded at module load.
import * as piAi from "@earendil-works/pi-ai";
import type { Provider, RefreshModelsContext } from "@earendil-works/pi-ai";
import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent";

export const NAN_PROVIDER_ID = "nan";
export const NAN_PROVIDER_BASE_URL = "https://api.nan.builders/v1";
export const NAN_MODELS_TIMEOUT_MS = 3_000;

export interface NanProviderOptions {
	fetchImpl?: typeof fetch;
	timeoutMs?: number;
	/**
	 * Best-effort notification after a refresh settles and changes the plan-derived provider
	 * name. Pi's provider-composer snapshots `base.name` into a string when a models.json overlay
	 * composes this provider, so a host that owns the composed provider must update its label
	 * without restarting discovery. Notification runs detached from the refresh promise and a
	 * throwing callback never changes the refresh outcome or masks a refresh error.
	 */
	onPlanNameChange?: () => void;
}

type NanChatModelConfig = Extract<ProviderModelConfig, { type?: "chat" }>;

// Pi requires numeric rates; NaN does not publish per-token prices. Zero is a placeholder, not a free-price claim.
const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

// Maintained chat subset from https://nan.builders/docs/models.
// Decimal bounds conservatively interpret the documented 1M/262K/131K/393K/64K labels.
// Pi models text/image inputs only; documented audio/video inputs are not advertised.
// Pi sends max_completion_tokens (DeepSeek Flash: max_tokens); NaN treats both as a total
// reasoning-plus-answer budget. DeepSeek Flash uses its exact published 393,216 budget and
// GLM 5.3 Flash and GLM 5.4 their exact published 131,072 (NaN lowers anything above),
// but GLM 5.4 requests omit the field: NaN rejects it there with HTTP 400 (#3925);
// Qwen 3.8 Flash retains 131,000 and Gemma 4, Qwen 3.6 and Qwen 4 35B A3B retain 65,536. The larger models publish Max answer caps (Kimi K3.1
// Pro 1M, Qwen 3.8 Max and Qwen 4 Max 131K, DeepSeek V4 Pro 393K, Claude 128,000, Hy4 and
// Hy4 Flash 64K); glm5.3 publishes no maximum, keeps 32,768, and is text-only (no image input).
// The GPT models NaN serves are omitted: on chat completions they reject function tools
// (Terra unless reasoning is none), and every Pi agent request carries tools.
// Pi requires explicit xhigh/max mappings to offer those levels; missing ordinary
// levels pass through. GLM always reasons, while none disables all other models.
const GLM_THINKING_LEVEL_MAP: NanChatModelConfig["thinkingLevelMap"] = {
	off: null, xhigh: "xhigh", max: "max",
};
const EXTENDED_THINKING_LEVEL_MAP: NanChatModelConfig["thinkingLevelMap"] = {
	off: "none", xhigh: "xhigh", max: "max",
};
// GLM 5.4 accepts only low, high and max; NaN applies minimal as low, medium as high and xhigh as max.
const GLM54_THINKING_LEVEL_MAP: NanChatModelConfig["thinkingLevelMap"] = {
	off: null, minimal: "low", medium: "high", xhigh: "max", max: "max",
};
// MiMo and Claude accept minimal and xhigh as aliases for low and max respectively.
const LOW_MAX_ALIAS_THINKING_LEVEL_MAP: NanChatModelConfig["thinkingLevelMap"] = {
	off: "none", minimal: "low", xhigh: "max", max: "max",
};

/** @deprecated The old automatic-depth classification is obsolete; efforts can affect depth. */
export const NAN_ADAPTIVE_REASONING_MODEL_IDS: ReadonlySet<string> = new Set();

export function isNanAdaptiveReasoningModel(model: { provider: string; id: string } | undefined): boolean {
	return model !== undefined && model.provider === NAN_PROVIDER_ID && NAN_ADAPTIVE_REASONING_MODEL_IDS.has(model.id);
}

const CHAT_MODELS: NanChatModelConfig[] = ([
	{
		id: "glm5.3", name: "GLM 5.3", input: ["text"], contextWindow: 1_000_000,
		thinkingLevelMap: GLM_THINKING_LEVEL_MAP,
	},
	{
		id: "deepseek-v4-flash", name: "DeepSeek V4 Flash", input: ["text", "image"], contextWindow: 1_000_000,
		thinkingLevelMap: EXTENDED_THINKING_LEVEL_MAP, maxTokens: 393_216,
		// Preserve the established field; NaN accepts both fields as a shared reasoning/answer budget.
		compat: { maxTokensField: "max_tokens" },
	},
	{
		id: "glm5.3-flash", name: "GLM 5.3 Flash", input: ["text", "image"], contextWindow: 1_000_000,
		thinkingLevelMap: GLM_THINKING_LEVEL_MAP, maxTokens: 131_072,
	},
	{
		id: "qwen3.8-flash", name: "Qwen 3.8 Flash", input: ["text", "image"], contextWindow: 1_048_576,
		thinkingLevelMap: EXTENDED_THINKING_LEVEL_MAP, maxTokens: 131_000,
	},
	{
		id: "mimo-v2.6-flash", name: "MiMo V2.6 Flash", input: ["text", "image"], contextWindow: 1_000_000,
		thinkingLevelMap: LOW_MAX_ALIAS_THINKING_LEVEL_MAP,
	},
	{
		id: "hy4-flash", name: "Hy4 Flash", input: ["text", "image"], contextWindow: 1_000_000,
		thinkingLevelMap: EXTENDED_THINKING_LEVEL_MAP, maxTokens: 64_000,
	},
	{
		id: "kimi-k3.1-pro", name: "Kimi K3.1 Pro", input: ["text", "image"], contextWindow: 1_000_000,
		thinkingLevelMap: EXTENDED_THINKING_LEVEL_MAP, maxTokens: 1_000_000,
	},
	{
		id: "qwen3.8-max", name: "Qwen 3.8 Max", input: ["text", "image"], contextWindow: 1_000_000,
		thinkingLevelMap: EXTENDED_THINKING_LEVEL_MAP, maxTokens: 131_000,
	},
	{
		id: "qwen4-max", name: "Qwen 4 Max", input: ["text", "image"], contextWindow: 1_000_000,
		thinkingLevelMap: EXTENDED_THINKING_LEVEL_MAP, maxTokens: 131_000,
	},
	{
		id: "deepseek-v4-pro", name: "DeepSeek V4 Pro", input: ["text"], contextWindow: 1_000_000,
		thinkingLevelMap: EXTENDED_THINKING_LEVEL_MAP, maxTokens: 393_000,
	},
	{
		id: "hy4", name: "Hy4", input: ["text", "image"], contextWindow: 1_000_000,
		thinkingLevelMap: EXTENDED_THINKING_LEVEL_MAP, maxTokens: 64_000,
	},
	{
		id: "qwen4-35b-a3b", name: "Qwen 4 35B A3B", input: ["text", "image"], contextWindow: 262_000,
		thinkingLevelMap: EXTENDED_THINKING_LEVEL_MAP, maxTokens: 65_536,
	},
	{
		id: "gemma4", name: "Gemma 4", input: ["text", "image"], contextWindow: 262_000,
		thinkingLevelMap: EXTENDED_THINKING_LEVEL_MAP, maxTokens: 65_536,
	},
	{
		id: "qwen3.6", name: "Qwen 3.6", input: ["text", "image"], contextWindow: 262_000,
		thinkingLevelMap: EXTENDED_THINKING_LEVEL_MAP, maxTokens: 65_536,
	},
	{
		id: "glm5.4", name: "GLM 5.4", input: ["text", "image"], contextWindow: 1_048_576,
		thinkingLevelMap: GLM54_THINKING_LEVEL_MAP, maxTokens: 131_072,
	},
	{
		id: "claude-haiku-5-5", name: "Claude Haiku 5.5", input: ["text", "image"], contextWindow: 1_000_000,
		thinkingLevelMap: LOW_MAX_ALIAS_THINKING_LEVEL_MAP, maxTokens: 128_000,
	},
	{
		id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", input: ["text", "image"], contextWindow: 1_000_000,
		thinkingLevelMap: LOW_MAX_ALIAS_THINKING_LEVEL_MAP, maxTokens: 128_000,
	},
	{
		id: "claude-opus-5-5", name: "Claude Opus 5.5", input: ["text", "image"], contextWindow: 1_000_000,
		thinkingLevelMap: LOW_MAX_ALIAS_THINKING_LEVEL_MAP, maxTokens: 128_000,
	},
] satisfies Partial<NanChatModelConfig>[]).map((model) => ({
	...model,
	api: "openai-completions",
	reasoning: true,
	cost: ZERO_COST,
	maxTokens: model.maxTokens ?? 32_768,
}));

/** The maintained chat catalog's ids; anything else NaN reports (a retired model) is not ours to show. */
export const NAN_CHAT_MODEL_IDS: ReadonlySet<string> = new Set(CHAT_MODELS.map((model) => model.id));

// The cold/offline baseline declares documented chat support, not key entitlement.
// A successful live catalog remains authoritative for the credential that fetched it.
const OFFLINE_MODELS = CHAT_MODELS;

function cloneModel(model: NanChatModelConfig): NanChatModelConfig {
	return {
		...model,
		input: [...model.input],
		cost: { ...model.cost },
		// structuredClone keeps the declared type: Pi 1.5 types the map `unknown` under strict: false, which a spread rejects.
		thinkingLevelMap: model.thinkingLevelMap ? structuredClone(model.thinkingLevelMap) : undefined,
		...(model.compat ? { compat: { ...model.compat } } : {}),
	};
}

function knownChatModels(ids: readonly string[]): NanChatModelConfig[] {
	return ids.flatMap((id) => {
		const known = CHAT_MODELS.find((model) => model.id === id);
		return known ? [cloneModel(known)] : [];
	});
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Returns undefined on an unusable response; an empty data array is authoritative. */
async function fetchLiveModelIds(options: {
	apiKey?: string;
	signal: AbortSignal;
	fetchImpl: typeof fetch;
	timeoutMs: number;
}): Promise<string[] | undefined> {
	const { apiKey, signal, fetchImpl, timeoutMs } = options;
	if (signal.aborted) return undefined;

	const controller = new AbortController();
	const abort = () => controller.abort(signal.reason);
	if (signal.aborted) abort();
	else signal.addEventListener("abort", abort, { once: true });
	const timeout = setTimeout(() => controller.abort(), timeoutMs);

	try {
		const headers: Record<string, string> = { Accept: "application/json" };
		if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
		const response = await fetchImpl(`${NAN_PROVIDER_BASE_URL}/models`, {
			method: "GET",
			headers,
			signal: controller.signal,
			redirect: "error",
			cache: "no-store",
		});
		if (!response.ok) return undefined;

		const payload: unknown = await response.json();
		if (!isRecord(payload) || !Array.isArray(payload.data)) return undefined;
		if (payload.data.length === 0) return [];

		const ids = new Set<string>();
		for (const row of payload.data) {
			if (!isRecord(row) || typeof row.id !== "string") continue;
			const id = row.id.trim();
			if (id) ids.add(id);
		}
		return ids.size > 0 ? [...ids] : undefined;
	} catch {
		// Discovery is best-effort. Never log request or response data: it may contain credentials.
		return undefined;
	} finally {
		clearTimeout(timeout);
		signal.removeEventListener("abort", abort);
	}
}

/** Marker appended to a model name when the catalog was not confirmed for the active key. */
export const NAN_UNVERIFIED_SUFFIX = " (unverified)";

/** Reads '/v1/usage' for plan naming. Returns the credits object, null (not billed in credits), or undefined when unusable. */
async function fetchUsageCredits(options: {
	apiKey?: string;
	signal: AbortSignal;
	fetchImpl: typeof fetch;
	timeoutMs: number;
}): Promise<Record<string, unknown> | null | undefined> {
	const { apiKey, signal, fetchImpl, timeoutMs } = options;
	if (signal.aborted) return undefined;

	const controller = new AbortController();
	const abort = () => controller.abort(signal.reason);
	if (signal.aborted) abort();
	else signal.addEventListener("abort", abort, { once: true });
	const timeout = setTimeout(() => controller.abort(), timeoutMs);

	try {
		const headers: Record<string, string> = { Accept: "application/json" };
		if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
		const response = await fetchImpl(`${NAN_PROVIDER_BASE_URL}/usage`, {
			method: "GET",
			headers,
			signal: controller.signal,
			redirect: "error",
			cache: "no-store",
		});
		if (!response.ok) return undefined;

		const payload: unknown = await response.json();
		if (!isRecord(payload) || !("credits" in payload)) return undefined;
		if (payload.credits === null) return null;
		return isRecord(payload.credits) ? payload.credits : undefined;
	} catch {
		// Never log request or response data: it may contain credentials.
		return undefined;
	} finally {
		clearTimeout(timeout);
		signal.removeEventListener("abort", abort);
	}
}

/**
 * Names the credit-billed plans from the documented allowance constants
 * (nan.builders openapi.json / getting-started: Inference 14,000, Premium 40,000;
 * Community and pack-only accounts both show a zero allowance, so zero stays unnamed). `null` credits means quota-per-model
 * billing, which is the Gentle plan's mode. Other values stay unnamed; the number couples
 * to NaN's published constants and changing them degrades to "Unknown plan" again.
 */
export function nanPlanFromUsageCredits(credits: Record<string, unknown> | null): string | undefined {
	if (credits === null) return "Gentle plan";
	if (typeof credits.allowance !== "number") return undefined;
	if (credits.allowance === 14_000) return "Inference";
	if (credits.allowance === 40_000) return "Premium";
	return undefined;
}

/** Shown while the plan cannot be proven; NaN publishes no plan field. */
export const NAN_UNKNOWN_PLAN = "Unknown plan";

/** Display-name prefix the provider owns; the plan after it is what the plan surfaces read. */
const NAN_NAME_PREFIX = "NaN · ";

/**
 * Reads the plan the provider advertises in its display name. The provider names a plan only
 * when one of its two key-scoped reports proves it, so an unproven or foreign name yields
 * undefined rather than a guess.
 */
export function nanPlanFromDisplayName(name: string | undefined): string | undefined {
	if (typeof name !== "string" || !name.startsWith(NAN_NAME_PREFIX)) return undefined;
	const plan = name.slice(NAN_NAME_PREFIX.length).trim();
	return plan === "" || plan === NAN_UNKNOWN_PLAN ? undefined : plan;
}

export interface NanPlanSuggestion {
	model: string;
	thinking: "high" | "medium" | "low";
}

/**
 * The two models each billable plan can call: the authoring one and the review one. Gentle and
 * Inference share a credit pool, so Flash goes furthest there; Premium can afford Pro and GLM 5.3.
 * Community includes no credits or API key, so it never drafts anything (credit-pack keys still call models).
 */
const NAN_PLAN_SUGGESTION_MODELS: ReadonlyMap<string, { authoring: string; review: string; other: string }> = new Map([
	["Gentle plan", { authoring: "deepseek-v4-flash", review: "glm5.3-flash", other: "glm5.3-flash" }],
	["Inference", { authoring: "deepseek-v4-flash", review: "glm5.3-flash", other: "glm5.3-flash" }],
	["Premium", { authoring: "deepseek-v4-pro", review: "glm5.3", other: "deepseek-v4-flash" }],
]);

/** The widest-reaching model every billable plan can call, used when a preferred one is missing. */
const NAN_PLAN_SUGGESTION_FALLBACK_ID = "deepseek-v4-flash";

/**
 * Drafts model and effort for one routing row under a proven plan. An unproven plan or one
 * without callable models yields undefined, and so does a row whose plan model and fallback
 * are both outside the credential's catalog, so that row is left untouched.
 */
export function nanPlanSuggestion(
	plan: string | undefined,
	key: string,
	availableIds: readonly string[],
): NanPlanSuggestion | undefined {
	const models = plan === undefined ? undefined : NAN_PLAN_SUGGESTION_MODELS.get(plan);
	if (models === undefined) return undefined;
	const available = new Set(availableIds);
	const row = key.toLowerCase();
	// verify reasons with the authoring model at a lower effort; anything unrouted gets the plan's default.
	const kind = row.includes("verify") ? "verify"
		: row === "orchestrator" || row.includes("write") ? "authoring"
			: row.startsWith("review") ? "review" : "other";
	const preferred = kind === "review" ? models.review : kind === "other" ? models.other : models.authoring;
	const id = available.has(preferred) ? preferred : available.has(NAN_PLAN_SUGGESTION_FALLBACK_ID) ? NAN_PLAN_SUGGESTION_FALLBACK_ID : undefined;
	if (id === undefined) return undefined;
	return { model: `${NAN_PROVIDER_ID}/${id}`, thinking: kind === "authoring" || kind === "review" ? "high" : "medium" };
}

// The Gentle plan (cloud.nan.builders/gentle, EUR 20/month) includes exactly these two models.
const GENTLE_PLAN_MODEL_IDS: ReadonlySet<string> = new Set(["deepseek-v4-flash", "glm5.3-flash"]);

/**
 * Names the plan only when the entitled id set proves it. NaN publishes no plan field, so
 * any other set yields undefined and the provider stays plain "NaN" rather than guessing.
 */
export function nanPlanLabel(entitledIds: readonly string[]): string | undefined {
	const ids = new Set(entitledIds);
	if (ids.size === GENTLE_PLAN_MODEL_IDS.size && [...GENTLE_PLAN_MODEL_IDS].every((id) => ids.has(id))) return "Gentle plan";
	return undefined;
}

function cloneCatalog(models: readonly NanChatModelConfig[]): NanChatModelConfig[] {
	return models.map(cloneModel);
}

/** Runs a host notification after the refresh promise settles without affecting its outcome. */
function notifyBestEffort(callback: () => void): void {
	try {
		queueMicrotask(() => {
			try {
				callback();
			} catch {
				// Best-effort: a throwing host callback never changes discovery.
			}
		});
	} catch {
		// Best-effort scheduling can never change the refresh result.
	}
}

/**
 * Returns true when importing Pi's per-API subpath fails because the subpath is missing or
 * unexported. Under Pi 1.8.0 extension loader aliasing, the stable subpath fails as CommonJS
 * `MODULE_NOT_FOUND` (without the `ERR_` prefix) and must also fall back to compat.
 */
export function shouldFallbackToCompatCompletionsApi(error: unknown): boolean {
	if (!isRecord(error)) return false;
	return error.code === "ERR_MODULE_NOT_FOUND"
		|| error.code === "ERR_PACKAGE_PATH_NOT_EXPORTED"
		|| error.code === "MODULE_NOT_FOUND";
}

/**
 * Prefers Pi's stable per-API subpath and falls back to compat for a Pi that predates it
 * or whose extension loader aliases pi-ai through CommonJS resolution.
 * Loaded on the first stream, so a Pi without either entrypoint fails that stream rather
 * than the module import that the extension and the published host entrypoint depend on.
 */
async function loadCompletionsApi() {
	const stable = await import("@earendil-works/pi-ai/api/openai-completions.lazy").catch((error: unknown) => {
		if (!shouldFallbackToCompatCompletionsApi(error)) throw error;
		return undefined;
	});
	if (stable) return stable.openAICompletionsApi();
	return (await import("@earendil-works/pi-ai/compat")).openAICompletionsApi();
}

/** Native auth belongs to the provider; Pi persists only a successful login result. */
export function createNanProviderConfig(options: NanProviderOptions = {}): Provider<"openai-completions"> {
	const config = createCatalogConfig(options);
	const api = piAi.lazyApi(loadCompletionsApi);
	return {
		id: NAN_PROVIDER_ID,
		// Read per call by Pi: reflects the plan once live discovery proves it.
		get name() {
			return `NaN · ${config.plan() ?? NAN_UNKNOWN_PLAN}`;
		},
		baseUrl: NAN_PROVIDER_BASE_URL,
		auth: { apiKey: {
			name: "NaN API key",
			async login(interaction) {
				interaction.signal.throwIfAborted();
				const entered = await interaction.prompt({
					type: "secret", message: "Enter API key", signal: interaction.signal,
				});
				interaction.signal.throwIfAborted();
				const key = entered.trim();
				if (!key) throw new Error("NaN requires a non-empty API key");
				return { type: "api_key", key };
			},
			async resolve({ ctx, credential, signal }) {
				signal.throwIfAborted();
				const stored = credential?.key?.trim();
				const key = stored || (await ctx.env("NAN_API_KEY"))?.trim();
				signal.throwIfAborted();
				return key ? { auth: { apiKey: key }, source: stored ? "API key" : "NAN_API_KEY" } : undefined;
			},
		} },
		getModels: () => config.getModels().map((model) => ({
			...cloneModel(model), name: config.verified() ? model.name : `${model.name}${NAN_UNVERIFIED_SUFFIX}`, provider: NAN_PROVIDER_ID,
			baseUrl: NAN_PROVIDER_BASE_URL, api: "openai-completions" as const,
		})),
		refreshModels: (context) => config.refreshModels(context),
		stream: (model, context, options) => api.stream(model, context, withoutRejectedOutputLimit(model, options)),
		streamSimple: (model, context, options) => api.streamSimple(model, context, withoutRejectedOutputLimit(model, options)),
	};
}

/** NaN answers HTTP 400 when a GLM 5.4 request carries either output limit field (#3925). */
function withoutRejectedOutputLimit<T extends { onPayload?: (payload: unknown, model: never) => unknown }>(
	model: { id: string }, options: T | undefined,
): T | undefined {
	if (model.id !== "glm5.4") return options;
	const callerHook = options?.onPayload;
	return {
		...options,
		onPayload: async (payload: unknown, hookModel: never) => {
			const body = isRecord(payload) ? { ...payload } : payload;
			if (isRecord(body)) {
				delete body.max_completion_tokens;
				delete body.max_tokens;
			}
			// Undefined means "unchanged" to Pi, which would resend the original capped payload.
			return (callerHook ? await callerHook(body, hookModel) : undefined) ?? body;
		},
	} as T;
}

function createCatalogConfig(options: NanProviderOptions = {}): {
	getModels(): NanChatModelConfig[];
	/** True only while the catalog came from a live discovery for the current key. */
	verified(): boolean;
	/** The plan proven by the verified ids or the usage constants; undefined when neither proves one. */
	plan(): string | undefined;
	refreshModels(context: RefreshModelsContext): Promise<void>;
} {
	let catalog = cloneCatalog(OFFLINE_MODELS);
	let catalogKey: string | undefined;
	let verified = false;
	// Full discovered ids: knownChatModels drops unknown ones, which would fake an exact Gentle pair.
	let discoveredIds: readonly string[] = [];
	let planFromUsage: string | undefined;
	let credentialRevision = 0;
	const fetchImpl = options.fetchImpl ?? globalThis.fetch;
	const plan = (): string | undefined => (verified ? nanPlanLabel(discoveredIds) : undefined) ?? planFromUsage;

	return {
		// One source of truth lets Pi snapshot the new catalog inside publish.update.
		getModels: () => cloneCatalog(catalog),
		verified: () => verified,
		// Verified Gentle ids win; otherwise the documented /v1/usage constants name the plan.
		plan,
		refreshModels: async (context: RefreshModelsContext) => {
			// Captured before the reset below: a credential change re-derives the name from an
			// empty state, and a composed provider still carries the previous key's plan.
			const planBefore = plan();
			try {
				const apiKey = context.credential?.type === "api_key" ? context.credential.key : undefined;
				if (apiKey !== catalogKey) {
					// A live catalog is authoritative only for the credential that discovered it.
					catalogKey = apiKey;
					credentialRevision++;
					catalog = cloneCatalog(OFFLINE_MODELS);
					verified = false;
					discoveredIds = [];
					planFromUsage = undefined;
				}
				const revision = credentialRevision;
				if (!context.allowNetwork || context.signal.aborted || typeof fetchImpl !== "function") {
					return;
				}

				const [ids, credits] = await Promise.all([
					fetchLiveModelIds({
						apiKey,
						signal: context.signal,
						fetchImpl,
						timeoutMs: options.timeoutMs ?? NAN_MODELS_TIMEOUT_MS,
					}),
					fetchUsageCredits({
						apiKey,
						signal: context.signal,
						fetchImpl,
						timeoutMs: options.timeoutMs ?? NAN_MODELS_TIMEOUT_MS,
					}),
				]);
				if (revision !== credentialRevision || context.signal.aborted) {
					return;
				}
				if (credits !== undefined) planFromUsage = nanPlanFromUsageCredits(credits);
				if (ids === undefined) {
					return;
				}

				await context.publish({ update: () => {
					if (revision === credentialRevision && !context.signal.aborted) { catalog = knownChatModels(ids); discoveredIds = [...ids]; verified = true; }
				} });
			} finally {
				// Detach from the refresh promise so the host is never re-entered and a throwing
				// callback cannot reject a successful refresh or replace the original error.
				if (plan() !== planBefore && options.onPlanNameChange) notifyBestEffort(options.onPlanNameChange);
			}
		},
	};
}
