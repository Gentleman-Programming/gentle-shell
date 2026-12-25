// Session-bound active profiles (gentle-shell#1064, slice 1).
//
// One parent Pi session may bind one saved profile for its own launches without
// touching any shared state: no clone pin (`p`), no repository declaration (`P`),
// no global routing, no materialized stores, no agent frontmatter, no Pi default
// settings. The binding is an in-process store keyed by the parent session id, so
// concurrent Pi processes are isolated by construction and a resumed session
// starts from the shared layers (`p → P → global`) until it binds again.
// Persistence across resume and reload semantics are deliberate follow-up
// slices; this module never writes a file.
//
// Pi loads every extension entrypoint with its own Jiti instance and
// `moduleCache: false` (loader.js `loadExtensionModule`), so a module-local Map
// would be re-evaluated per entrypoint: the panel writes one copy while the
// launch, usage, and status readers hold their own empty copies
// (gentle-shell#1558). The store therefore lives on `globalThis` behind a
// `Symbol.for` key, which every evaluation of this module in one process
// resolves to the same symbol and therefore the same shared Map.
import { isDeepStrictEqual } from "node:util";
import type { FallbackChain } from "./model-fallback-store.ts";
import type { AgentModelConfig } from "./model-routing-authority.ts";
import type { SessionProfileOrigin, SessionProfileStartupState } from "./session-profile-persistence.ts";

/**
 * A session's bound profile: its saved name plus the routing snapshot taken at
 * bind time, the origin of the record it came from (`user` for an explicit
 * choice) and, when known, the startup state the record carried (gentle-shell#2742).
 */
export interface SessionProfileBinding {
	readonly name: string;
	readonly origin: SessionProfileOrigin;
	readonly modelProfiles: AgentModelConfig;
	readonly startup?: SessionProfileStartupState;
	/** B1 (gentle-shell#3840): an edited private copy; the name is provenance, the copy is the authority. */
	readonly snapshot?: true;
	/** Digest of the source definition at snapshot time; notice evidence only, never routing. */
	readonly sourceDigest?: string;
}

/** Record provenance for one binding; omitted fields keep today's explicit choice. */
export interface SessionProfileBindingProvenance {
	origin?: SessionProfileOrigin;
	startup?: SessionProfileStartupState;
	snapshot?: true;
	sourceDigest?: string;
}

const bindingsRegistryKey = Symbol.for("gentle-pi:session-profile-bindings");

/** The one process-wide binding store, shared across every extension entrypoint that imports this module. */
function bindingsBySession(): Map<string, SessionProfileBinding> {
	const holder = globalThis as { [bindingsRegistryKey]?: Map<string, SessionProfileBinding> };
	(holder[bindingsRegistryKey] ??= new Map());
	return holder[bindingsRegistryKey]!;
}

// Only an observed selection or own startup can supply this process-local
// snapshot. Never reconstruct destinations from a replayed profile name.
// Key by the private binding object so clears and replacements drop it.
type ReviewerFallbacks = Readonly<Record<string, FallbackChain>>;
const reviewerRegistryKey = Symbol.for("gentle-pi:session-reviewer-fallbacks");
function reviewerSnapshots(): WeakMap<SessionProfileBinding, ReviewerFallbacks> {
	const holder = globalThis as { [reviewerRegistryKey]?: WeakMap<SessionProfileBinding, ReviewerFallbacks> };
	return holder[reviewerRegistryKey] ??= new WeakMap();
}

export function snapshotReviewerFallbacks(sessionId: string, chains: ReviewerFallbacks): void {
	const binding = bindingsBySession().get(sessionId);
	if (binding) reviewerSnapshots().set(binding, structuredClone(chains));
}

export function readSessionReviewerFallbacks(sessionId: string | undefined): ReviewerFallbacks | undefined {
	const binding = sessionId && bindingsBySession().get(sessionId);
	return binding ? structuredClone(reviewerSnapshots().get(binding)) : undefined;
}

// Sessions whose newest record says they started without a profile
// (gentle-shell#2742), kept apart from the bindings because no profile is bound.
const startupNoneRegistryKey = Symbol.for("gentle-pi:session-profile-startup-none");

function startupNoneSessions(): Set<string> {
	const holder = globalThis as { [startupNoneRegistryKey]?: Set<string> };
	return (holder[startupNoneRegistryKey] ??= new Set());
}

// Observers of binding changes (the Desktop `profile_binding_changed` event),
// shared on `globalThis` for the same reason as the store itself.
const observersRegistryKey = Symbol.for("gentle-pi:session-profile-binding-observers");

function bindingObservers(): Set<(sessionId: string) => void> {
	const holder = globalThis as { [observersRegistryKey]?: Set<(sessionId: string) => void> };
	return (holder[observersRegistryKey] ??= new Set());
}

function notifyBindingChange(sessionId: string): void {
	for (const observer of [...bindingObservers()]) {
		try { observer(sessionId); } catch { /* an observer never breaks a bind */ }
	}
}

/**
 * Observe every write to the binding store (bind, clear, recorded startup
 * without a profile), whoever made it: the `/gentle:profiles` screen, a resume,
 * or the Desktop. The observer receives the session id only and reads the
 * resulting state itself. Returns the unsubscribe function.
 */
export function observeSessionProfileBindings(observer: (sessionId: string) => void): () => void {
	bindingObservers().add(observer);
	return () => { bindingObservers().delete(observer); };
}

/** Copy one routing snapshot level deep — the layer a defensive copy needs, so a binding never aliases its source or its readers. */
function cloneProfiles(profiles: AgentModelConfig): AgentModelConfig {
	return Object.fromEntries(Object.entries(profiles).map(([agent, entry]) => [agent, { ...entry }]));
}

function cloneBinding(binding: SessionProfileBinding): SessionProfileBinding {
	const { startup, snapshot, sourceDigest } = binding;
	const copy = {
		name: binding.name,
		origin: binding.origin,
		modelProfiles: cloneProfiles(binding.modelProfiles),
		...(snapshot === true ? { snapshot } : {}),
		...(sourceDigest === undefined ? {} : { sourceDigest }),
	};
	if (startup === undefined) return copy;
	return { ...copy, startup: startup === "none" ? startup : { ...startup, modelProfiles: cloneProfiles(startup.modelProfiles) } };
}

/**
 * Bind (or rebind) one parent session to a profile. The routing snapshot is
 * copied, so later edits to the caller's object or to the saved profile
 * definition never mutate a session that already bound it; refreshing a bound
 * session requires an explicit re-selection.
 */
export function bindSessionProfile(
	sessionId: string,
	name: string,
	modelProfiles: AgentModelConfig,
	provenance: SessionProfileBindingProvenance = {},
): void {
	const { origin = "user", startup, snapshot, sourceDigest } = provenance;
	startupNoneSessions().delete(sessionId);
	const previous = bindingsBySession().get(sessionId);
	const next = cloneBinding({
		name,
		origin,
		modelProfiles,
		...(startup === undefined ? {} : { startup }),
		...(snapshot === true ? { snapshot } : {}),
		...(sourceDigest === undefined ? {} : { sourceDigest }),
	});
	// Authority reads republish the same detached record before every launch.
	if (!previous || !isDeepStrictEqual(previous, next)) bindingsBySession().set(sessionId, next);
	notifyBindingChange(sessionId);
}

/**
 * Read a session's binding as a private copy. Returns `undefined` for unknown,
 * cleared, or undefined session ids: an unbound session keeps resolving the
 * shared layers exactly as before.
 */
export function readSessionProfileBinding(sessionId: string | undefined): SessionProfileBinding | undefined {
	if (sessionId === undefined) return undefined;
	const binding = bindingsBySession().get(sessionId);
	return binding === undefined ? undefined : cloneBinding(binding);
}

/** Remove one session's binding, and any recorded startup without a profile, without touching any other session's. */
export function clearSessionProfileBinding(sessionId: string): void {
	bindingsBySession().delete(sessionId);
	startupNoneSessions().delete(sessionId);
	notifyBindingChange(sessionId);
}

/** Record that the session's newest record says it started with no profile in any layer; replaces its binding. */
export function recordSessionProfileStartupNone(sessionId: string): void {
	bindingsBySession().delete(sessionId);
	startupNoneSessions().add(sessionId);
	notifyBindingChange(sessionId);
}

/** Whether the session's newest record says it started with no profile in any layer. */
export function readSessionProfileStartupNone(sessionId: string | undefined): boolean {
	return sessionId !== undefined && startupNoneSessions().has(sessionId);
}

// gentle-shell#3639: /new replaces the extension runtime, so the profile a
// session leaves behind is handed to the next session's start process-wide.
const leftByNewRegistryKey = Symbol.for("gentle-pi:session-profile-left-by-new");

type ProfileLeftByNew = { readonly name: string; readonly targetSessionFile?: string };

function leftByNewHolder(): { [leftByNewRegistryKey]?: ProfileLeftByNew } {
	return globalThis as { [leftByNewRegistryKey]?: ProfileLeftByNew };
}

/** Remember the session profile a session leaves behind on `/new`, or forget any earlier one. */
export function rememberSessionProfileLeftByNew(name: string | undefined, targetSessionFile?: string): void {
	const holder = leftByNewHolder();
	if (name === undefined) delete holder[leftByNewRegistryKey];
	else holder[leftByNewRegistryKey] = { name, ...(targetSessionFile === undefined ? {} : { targetSessionFile }) };
}

/** Take, once, the profile the previous session left behind for this new session. */
export function takeSessionProfileLeftByNew(sessionFile: string | undefined): string | undefined {
	const holder = leftByNewHolder();
	const left = holder[leftByNewRegistryKey];
	delete holder[leftByNewRegistryKey];
	if (left === undefined) return undefined;
	return left.targetSessionFile === undefined || sessionFile === undefined || left.targetSessionFile === sessionFile ? left.name : undefined;
}

/** Testing-only reset of every binding. */
export function resetSessionProfileBindingsForTesting(): void {
	bindingsBySession().clear();
	startupNoneSessions().clear();
	delete leftByNewHolder()[leftByNewRegistryKey];
}

/**
 * The launch-time precedence for wholesale routing replacement: a session
 * binding outranks a winning pin, a pin alone still replaces, and neither
 * leaves today's routing untouched. Named so the precedence rule a launch and
 * the status display agree on lives in exactly one place.
 */
export function sessionOrPinModelProfiles(
	session: AgentModelConfig | undefined,
	pin: AgentModelConfig | undefined,
): AgentModelConfig | undefined {
	return session ?? pin;
}
