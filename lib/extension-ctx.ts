import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

/**
 * Pi's runner invalidates an extension's `ctx` proxy after session replacement
 * (`newSession`, `fork`, `switchSession`) or `/reload` and throws on any
 * property access. Probing `ctx.sessionManager` reports whether the context is
 * still active without mutating state.
 */
export function isExtensionContextActive(ctx: ExtensionContext | undefined): ctx is ExtensionContext {
	if (!ctx) return false;
	try {
		void ctx.sessionManager;
		return true;
	} catch {
		return false;
	}
}

/** True when `error` is Pi's stale-context rejection after session replacement or reload. */
export function isStaleContextError(error: unknown): boolean {
	return error instanceof Error && error.message.includes("extension ctx is stale");
}
