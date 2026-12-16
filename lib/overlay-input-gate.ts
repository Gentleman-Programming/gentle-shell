import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import type { Component, KeybindingsManager, OverlayOptions, TUI } from "@earendil-works/pi-tui";

/**
 * Input-ownership gate between fullscreen overlay menus and the agent ask tools
 * (gentle-shell#2995). Pi routes raw keys to the focused component, not to the
 * topmost visible one: a docked `ask_user_choice` / `ask_user_question` mounted
 * while an `{ overlay: true }` menu is open takes focus beneath that menu, so
 * the question is invisible and the first Escape silently cancels it — and the
 * focus restore can then land the user's next keys in the menu (an accidental
 * model selection was field-reported). The ask tools therefore wait for
 * `waitForOverlayInputIdle()` before docking, and every capturing overlay opens
 * through `showGatedOverlay()` so the gate knows a menu owns input.
 * Non-capturing overlays (the guide popover in agent mode) never steal focus
 * and do not gate asks. The docked-question direction (overlay opened over an
 * already-visible question) is safe: the overlay takes focus visibly.
 */

/** One gate per process, whichever copy of this module an extension loaded. */
const REGISTRY = Symbol.for("gentle-pi.overlay-input-gate/v1");

interface GateState {
	open: number;
	waiters: Set<() => void>;
}

function gate(): GateState {
	const global = globalThis as unknown as Record<symbol, GateState | undefined>;
	let current = global[REGISTRY];
	if (!current || typeof current.open !== "number" || !(current.waiters instanceof Set)) {
		current = { open: 0, waiters: new Set() };
		global[REGISTRY] = current;
	}
	return current;
}

/** Whether at least one capturing overlay currently owns keyboard input. */
export function overlayInputActive(): boolean {
	return gate().open > 0;
}

/**
 * Registers one capturing overlay as owning input; returns an idempotent
 * release. When the last overlay releases, every idle waiter resolves.
 */
export function beginOverlayInput(): () => void {
	const state = gate();
	state.open += 1;
	let released = false;
	return () => {
		if (released) return;
		released = true;
		state.open -= 1;
		if (state.open === 0) {
			const waiters = [...state.waiters];
			state.waiters.clear();
			for (const resolve of waiters) resolve();
		}
	};
}

/**
 * Resolves when no capturing overlay owns input. With an abort signal, rejects
 * on abort (before or during the wait) so an aborted ask never docks later.
 */
export function waitForOverlayInputIdle(signal?: AbortSignal): Promise<void> {
	const state = gate();
	if (state.open === 0) return Promise.resolve();
	const abortError = () => signal?.reason ?? new DOMException("Aborted", "AbortError");
	if (signal?.aborted) return Promise.reject(abortError());
	return new Promise<void>((resolve, reject) => {
		const settle = () => { cleanup(); resolve(); };
		const onAbort = () => { cleanup(); reject(abortError()); };
		const cleanup = () => {
			state.waiters.delete(settle);
			signal?.removeEventListener("abort", onAbort);
		};
		state.waiters.add(settle);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

type CustomUi = ExtensionContext["ui"];
type CustomOptions = NonNullable<Parameters<CustomUi["custom"]>[1]>;

/** The factory shape of `ctx.ui.custom`, kept identical so call sites pass through unchanged. */
export type GatedOverlayFactory<T> = (
	tui: TUI,
	theme: Theme,
	keybindings: KeybindingsManager,
	done: (result: T) => void,
) => (Component & { dispose?(): void }) | Promise<Component & { dispose?(): void }>;

function capturesInput(options: CustomOptions | undefined): boolean {
	if (!options?.overlay) return false;
	let overlayOptions: OverlayOptions | undefined;
	try {
		overlayOptions = typeof options.overlayOptions === "function" ? options.overlayOptions() : options.overlayOptions;
	} catch {
		// A failing dynamic getter still attempted an overlay; gate conservatively.
		return true;
	}
	return overlayOptions?.nonCapturing !== true;
}

/**
 * Drop-in `ctx.ui.custom` for overlay menus: identical call and result, plus a
 * gate registration for the lifetime of the custom call when the overlay
 * captures input. Non-overlay and non-capturing calls pass straight through.
 */
export function showGatedOverlay<T>(ui: CustomUi, factory: GatedOverlayFactory<T>, options: CustomOptions): Promise<T> {
	if (!capturesInput(options)) return ui.custom<T>(factory, options);
	const release = beginOverlayInput();
	let pending: Promise<T>;
	try {
		pending = ui.custom<T>(factory, options);
	} catch (error) {
		release();
		throw error;
	}
	return pending.finally(release);
}