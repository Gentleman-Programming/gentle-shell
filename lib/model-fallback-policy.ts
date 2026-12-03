import { TERMINAL_ERROR_CATEGORY, type TerminalErrorCategory } from "./agents-protocol.ts";
import type { FallbackChain } from "./model-fallback-store.ts";
import type { ThinkingLevel } from "./model-routing-authority.ts";

// When a run moves to its next model, and which one. A terminal error only
// reaches us after Pi spent its own retries on the same model, so the error
// category alone decides: limits and unusable credentials move on, transient
// provider trouble moves on (Pi already retried), and request problems never
// do, since another model would fail the same way.

const FALL_BACK = new Set<TerminalErrorCategory>([
	TERMINAL_ERROR_CATEGORY.QUOTA,
	TERMINAL_ERROR_CATEGORY.AUTH,
	TERMINAL_ERROR_CATEGORY.RATE_LIMIT,
	TERMINAL_ERROR_CATEGORY.PROVIDER_UNAVAILABLE,
	TERMINAL_ERROR_CATEGORY.TIMEOUT,
	TERMINAL_ERROR_CATEGORY.NETWORK,
]);
const EXHAUSTED = new Set<TerminalErrorCategory>([TERMINAL_ERROR_CATEGORY.QUOTA, TERMINAL_ERROR_CATEGORY.AUTH]);

/** How long a failed model is skipped by every agent of the process. */
export const COOLDOWN_MS = { exhausted: 30 * 60_000, transient: 2 * 60_000 } as const;

const UNIT_MS = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000 } as const;

/**
 * When a quota error says its limit resets: `resets in 28h42m39s` (any of
 * d/h/m/s) or a local clock time, `resets 10:00:00 p.m.` / `resets 10:00 pm` /
 * `resets 22:00`, taken as its next occurrence. Epoch ms, undefined when the
 * text states none or the time is not in the future.
 */
export function parseQuotaReset(message: unknown, now: number): number | undefined {
	if (typeof message !== "string") return undefined;
	const relative = /\bresets?\s+in\s+((?:\d+\s*[dhms](?![a-z])\s*)+)(?![a-z0-9])(?!\s+\d)(?!\s*,\s*\d)/i.exec(message);
	if (relative) {
		let ms = 0;
		for (const part of relative[1]!.matchAll(/(\d+)\s*([dhms])/gi)) ms += Number(part[1]) * UNIT_MS[part[2]!.toLowerCase() as keyof typeof UNIT_MS];
		return ms > 0 ? now + ms : undefined;
	}
	const clock = /\bresets?\s+(?:at\s+)?(?<!\d)(\d{1,2}):(\d{2})(?!\d)(?::(\d{2})(?!\d))?(?!:?\d)(?!:\S)(?:\s*([ap])\.?\s*m\b\.?)?(?!\s*[ap]\.?\s*m)(?![a-z0-9])/i.exec(message);
	if (!clock) return undefined;
	let hour = Number(clock[1]);
	const minute = Number(clock[2]);
	const second = Number(clock[3] ?? 0);
	const meridian = clock[4]?.toLowerCase();
	if (meridian) {
		if (hour < 1 || hour > 12) return undefined;
		hour = (hour % 12) + (meridian === "p" ? 12 : 0);
	}
	if (hour > 23 || minute > 59 || second > 59) return undefined;
	const at = new Date(now);
	at.setHours(hour, minute, second, 0);
	if (at.getTime() <= now) at.setDate(at.getDate() + 1);
	return at.getTime();
}

export function shouldFallBack(category: TerminalErrorCategory | undefined): boolean {
	return category !== undefined && FALL_BACK.has(category);
}

const providerOf = (model: string) => (model.includes("/") ? model.slice(0, model.indexOf("/")) : undefined);

export class ModelCooldown {
	/** Waits that are not a spent quota (auth, rate limit, outage...), and why. */
	private readonly until = new Map<string, number>();
	private readonly why = new Map<string, TerminalErrorCategory>();
	/** Quota waits, apart so that clearing them never releases an auth or transient wait. */
	private readonly quota = new Map<string, number>();
	/** Providers whose subscription window is full, until it resets. */
	private readonly providers = new Map<string, number>();
	markProvider(provider: string, until: number): void {
		this.providers.set(provider, until);
	}
	clearProvider(provider: string): void {
		this.providers.delete(provider);
	}
	/** True while the provider as a whole is waiting for a subscription window to reset. */
	providerWaiting(provider: string, now: number): boolean {
		const until = this.providers.get(provider);
		return until !== undefined && now < until;
	}
	/** Ends a model's own quota wait (never a transient or auth one); true when one was running. */
	clearQuota(model: string, now: number): boolean {
		const until = this.quota.get(model);
		if (until === undefined || now >= until) return false;
		this.quota.delete(model);
		return true;
	}
	/** Ends the quota wait of every model of `provider`; returns the models released. */
	clearProviderQuota(provider: string, now: number): string[] {
		return [...this.quota.keys()].filter((model) => providerOf(model) === provider && this.clearQuota(model, now));
	}
	private providerWaits(model: string, now: number): boolean {
		const provider = providerOf(model);
		const until = provider === undefined ? undefined : this.providers.get(provider);
		if (until === undefined) return false;
		if (now < until) return true;
		this.providers.delete(provider!);
		return false;
	}
	/** `message` is the provider's error text: a quota error that states its reset cools the model down until then. */
	mark(model: string, category: TerminalErrorCategory, now: number, message?: unknown): void {
		if (!shouldFallBack(category)) return;
		const reset = category === TERMINAL_ERROR_CATEGORY.QUOTA ? parseQuotaReset(message, now) : undefined;
		const until = reset ?? now + (EXHAUSTED.has(category) ? COOLDOWN_MS.exhausted : COOLDOWN_MS.transient);
		if (category === TERMINAL_ERROR_CATEGORY.QUOTA) {
			this.quota.set(model, Math.max(this.quota.get(model) ?? 0, until));
			return;
		}
		if (until >= (this.until.get(model) ?? 0)) this.why.set(model, category);
		this.until.set(model, Math.max(this.until.get(model) ?? 0, until));
	}
	/** A model whose own usage limit is spent waits until that limit resets. */
	markModelUntil(model: string, until: number): void {
		if (until <= (this.quota.get(model) ?? 0)) return;
		this.quota.set(model, until);
	}
	/** Why a model is cooling down, while it is. */
	reason(model: string, now: number): TerminalErrorCategory | undefined {
		if (this.available(model, now)) return undefined;
		const other = this.until.get(model);
		// The wait that ends last names the reason; a provider-wide wait alone is a quota.
		if (other !== undefined && other > (this.quota.get(model) ?? 0)) return this.why.get(model) ?? TERMINAL_ERROR_CATEGORY.QUOTA;
		return TERMINAL_ERROR_CATEGORY.QUOTA;
	}
	available(model: string, now: number): boolean {
		if (this.providerWaits(model, now)) return false;
		let waiting = false;
		const other = this.until.get(model);
		if (other !== undefined) {
			if (now < other) waiting = true;
			else { this.until.delete(model); this.why.delete(model); }
		}
		const quota = this.quota.get(model);
		if (quota !== undefined) {
			if (now < quota) waiting = true;
			else this.quota.delete(model);
		}
		return !waiting;
	}
}

type UsageLike = {
	provider: string;
	limits: ReadonlyArray<{ name?: string; scope?: "provider"; limitReached: boolean; windows: ReadonlyArray<{ label?: string; windowSeconds?: number; usedPercent: number; resetAt: number | null }> }>;
};

/**
 * Mirrors a /gentle:usage reading into the cooldown. A spent limit that
 * covers the whole provider (`scope: "provider"`, Codex's main limit), or
 * every limit spent at once, makes the provider wait until the earliest
 * reset. Any other spent limit names one model (NaN reports one per model,
 * Codex extras use display names, matched in id form): only that model waits. The whole
 * provider waits only when every limit is spent, until the earliest reset;
 * a reading with room releases it. A full window whose reset already passed
 * is a stale reading and blocks nothing; a spent limit with no reset time at
 * all waits the usual exhausted time. A model's own failures stay.
 * With `source.fetched` and no limit reached, the provider's per-model quota waits end too.
 * NaN's reading is advisory: it reports legacy per-model token caps while
 * billing from a shared credit pool, so it never cools anything down; NaN's
 * real quota errors still do, through `mark`.
 */
export function syncUsageCooldown(usage: UsageLike, cooldown: ModelCooldown, now: number, source: { fetched?: boolean } = {}): void {
	if (ADVISORY_USAGE_PROVIDERS.has(usage.provider)) {
		cooldown.clearProvider(usage.provider);
		return;
	}
	const spentUntil = (limit: UsageLike["limits"][number]): number | undefined => {
		const full = limit.windows.filter((window) => limit.limitReached || window.usedPercent >= 100);
		if (!limit.limitReached && full.length === 0) return undefined;
		const resets = full.map((window) => window.resetAt).filter((reset): reset is number => typeof reset === "number");
		if (resets.length === 0) return now + COOLDOWN_MS.exhausted;
		const future = resets.filter((reset) => reset > now);
		return future.length ? Math.min(...future) : undefined;
	};
	const spent = usage.limits.map(spentUntil);
	// The provider waits when a limit that covers all of it is spent, or when every limit is.
	const covering = usage.limits.flatMap((limit, index) => (limit.scope === "provider" && spent[index] !== undefined ? [spent[index]!] : []));
	const all = spent.length > 0 && spent.every((until) => until !== undefined);
	const providerUntil = covering.length ? Math.min(...covering) : all ? Math.min(...(spent as number[])) : undefined;
	// A provider-wide wait is released only by a reading that shows room (below): a stale full window shows none.
	if (providerUntil !== undefined) cooldown.markProvider(usage.provider, providerUntil);
	// A reading the provider published on request, with no limit reached, shows the
	// quota is back (e.g. an early reset the user bought): per-model quota waits end.
	// A reading that arrived with a response (headers) never does: it comes with the
	// very response of a rejected model and would bring that model straight back.
	// A stale full window (its reset passed) shows no room either: it neither adds nor clears a wait.
	const roomy = (limit: UsageLike["limits"][number]) => !limit.limitReached && limit.windows.every((window) => window.usedPercent < 100);
	const hasRoom = usage.limits.length > 0 && usage.limits.every(roomy);
	// The provider-wide wait comes back with room on the limits that cover the provider: a
	// fresh provider-scope limit with room releases it even while one model's own limit is
	// still spent (that model keeps its own wait below). Without such a limit, only a reading
	// where every limit has room does.
	const providerScoped = usage.limits.filter((limit) => limit.scope === "provider");
	const providerRoom = providerScoped.length > 0 ? providerScoped.every(roomy) : hasRoom;
	if (providerRoom && providerUntil === undefined) cooldown.clearProvider(usage.provider);
	if (source.fetched && hasRoom) cooldown.clearProviderQuota(usage.provider, now);
	usage.limits.forEach((limit, index) => {
		const until = spent[index];
		// Display names ("GPT-5.3 Codex_Spark") are matched in model-id form.
		const id = limit.name?.trim().toLowerCase().replace(/[\s_]+/g, "-");
		if (until !== undefined && limit.scope !== "provider" && id && SAFE_MODEL_NAME.test(id)) cooldown.markModelUntil(`${usage.provider}/${id}`, until);
	});
}

const SAFE_MODEL_NAME = /^[A-Za-z0-9._~:@+%-]+$/;
// Kept local so the agents runner never loads the shell's usage module.
const ADVISORY_USAGE_PROVIDERS: ReadonlySet<string> = new Set(["nan"]);

const SHARED = Symbol.for("gentle-pi.model-fallback.cooldown");
/** One registry per process: the orchestrator and the agents runner share what ran out. */
export function sharedCooldown(): ModelCooldown {
	const host = globalThis as unknown as Record<symbol, ModelCooldown | undefined>;
	return (host[SHARED] ??= new ModelCooldown());
}

export type ModelPick = { model: string | undefined; thinking?: ThinkingLevel; fallback: boolean };

/**
 * The model a run should use: the primary while it is usable and untried,
 * else the first chain step neither tried in this run nor cooling down.
 * Undefined when nothing is left. An undefined primary means "inherit".
 */
export function pickModel(primary: string | undefined, chain: FallbackChain, state: { cooldown: ModelCooldown; now: number; tried?: ReadonlySet<string> }): ModelPick | undefined {
	const usable = (model: string) => !state.tried?.has(model) && state.cooldown.available(model, state.now);
	if (primary === undefined ? !state.tried?.size : usable(primary)) return { model: primary, fallback: false };
	for (const step of chain) {
		if (step.model === primary || !usable(step.model)) continue;
		return step.thinking ? { model: step.model, thinking: step.thinking, fallback: true } : { model: step.model, fallback: true };
	}
	return undefined;
}
