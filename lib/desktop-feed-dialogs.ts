// Open session dialogs a desktop client may answer (odd/tasks/remote-dialog-answers.md S1-S4).
//
// Pi gives every extension the same `ctx.ui` object, so the desktop feed wraps its
// confirm, select and input once (`wrapDialogs`). Each dialog is registered here while
// it is open, with an id, its title, message and choices; `answerDialog` answers it
// exactly as the terminal would and dismisses the terminal dialog through its signal.
// The first answer wins, from either side; a closed dialog is never answered again.
// A dialog that is not one of those three (a custom component, such as review
// consent) registers itself with `registerDialog` and its own answer handler.

import { DESKTOP_FEED_LIMITS } from "./desktop-feed.ts";

/** One registry per process, whichever copy of this module an extension loaded. */
const REGISTRY = Symbol.for("gentle-pi.desktop.dialogs/v1");
const WRAPPED = Symbol.for("gentle-pi.desktop.dialogs.wrapped/v1");

export type DialogKind = "confirm" | "select" | "input" | "consent";
export interface DialogPick { option?: number; text?: string }

export interface OpenDialog {
	id: string;
	kind: DialogKind;
	title: string;
	/** The confirm dialog's message; null for the others. */
	message: string | null;
	/** The choices, in the dialog's order (confirm: Yes, No). */
	options: string[];
	/** Whether the dialog takes typed text (input). */
	custom: boolean;
	/** Date.now() when it opened. */
	openedAt: number;
}

interface Entry { dialog: OpenDialog; answer(pick: DialogPick): boolean }
interface Registry { seq: number; entries: Map<string, Entry>; listeners: Set<() => void> }

function registry(): Registry {
	const global = globalThis as unknown as Record<symbol, Registry | undefined>;
	let value = global[REGISTRY];
	if (!value || !(value.entries instanceof Map)) { value = { seq: 0, entries: new Map(), listeners: new Set() }; global[REGISTRY] = value; }
	return value;
}

function announce(): void {
	for (const listener of [...registry().listeners]) {
		try { listener(); } catch { /* a listener never breaks a dialog */ }
	}
}

/** The dialogs open now, oldest first. */
export function openDialogs(): OpenDialog[] {
	return [...registry().entries.values()].map((entry) => ({ ...entry.dialog, options: [...entry.dialog.options] }));
}

/** Calls `listener` whenever a dialog opens or closes; returns the unsubscribe. */
export function onDialogsChange(listener: () => void): () => void {
	registry().listeners.add(listener);
	return () => { registry().listeners.delete(listener); };
}

/**
 * Registers an open dialog. `answer` takes a remote pick and returns false when the
 * dialog cannot take it (it stays open). The dialog closes after an accepted answer
 * or when its owner calls `close` (answered in the terminal, dismissed).
 */
export function registerDialog(spec: Omit<OpenDialog, "id" | "openedAt">, answer: (pick: DialogPick) => boolean): { id: string; close(): void } {
	const state = registry();
	state.seq += 1;
	const id = `dialog-${state.seq}`;
	state.entries.set(id, { dialog: { ...spec, options: [...spec.options], id, openedAt: Date.now() }, answer });
	announce();
	return { id, close: () => { if (registry().entries.delete(id)) announce(); } };
}

/** Answers the open dialog `id`: `closed` when it is no longer open, `invalid` when it cannot take this pick. */
export function answerDialog(id: string, pick: DialogPick): "answered" | "closed" | "invalid" {
	const entry = registry().entries.get(id);
	if (!entry) return "closed";
	let accepted = false;
	try { accepted = entry.answer(pick) === true; } catch { accepted = false; }
	if (!accepted) return "invalid";
	if (registry().entries.delete(id)) announce();
	return "answered";
}

/**
 * Whether the feed publishes this dialog whole (lib/desktop-feed.ts DESKTOP_FEED_LIMITS): a
 * remote answer is only taken for what the client could read in full, so a longer title or
 * message, a clipped option, or more options than the feed lists keeps it in the terminal.
 */
export function fitsDesktop(spec: Pick<OpenDialog, "title" | "message" | "options">): boolean {
	return spec.title.length <= DESKTOP_FEED_LIMITS.question && (spec.message ?? "").length <= DESKTOP_FEED_LIMITS.question
		&& spec.options.length <= DESKTOP_FEED_LIMITS.options && spec.options.every((label) => label.length <= DESKTOP_FEED_LIMITS.text);
}

const optionAt = (pick: DialogPick, count: number): number | undefined =>
	pick.text === undefined && Number.isInteger(pick.option) && (pick.option as number) >= 0 && (pick.option as number) < count ? pick.option : undefined;
const typedText = (pick: DialogPick): string | undefined =>
	pick.option === undefined && typeof pick.text === "string" && pick.text.trim().length > 0 ? pick.text : undefined;

type DialogOptions = { signal?: AbortSignal; timeout?: number } | undefined;
type Show<T> = (opts: DialogOptions) => Promise<T>;

/**
 * Runs one dialog: registered while open, answered by whichever side answers first.
 * A remote answer aborts the terminal dialog through its signal; the caller's own
 * signal and timeout keep working.
 */
async function race<T>(spec: Omit<OpenDialog, "id" | "openedAt">, opts: DialogOptions, show: Show<T>, value: (pick: DialogPick) => { ok: true; value: T } | undefined): Promise<T> {
	if (opts?.signal?.aborted || !fitsDesktop(spec)) return show(opts);
	const controller = new AbortController();
	const forward = () => controller.abort();
	opts?.signal?.addEventListener("abort", forward, { once: true });
	let settled = false;
	let remote: { value: T } | undefined;
	const handle = registerDialog(spec, (pick) => {
		if (settled) return false;
		const picked = value(pick);
		if (!picked) return false;
		settled = true;
		remote = { value: picked.value };
		controller.abort();
		return true;
	});
	try {
		const local = await show({ ...opts, signal: controller.signal });
		settled = true;
		return remote ? remote.value : local;
	} finally {
		settled = true;
		opts?.signal?.removeEventListener("abort", forward);
		handle.close();
	}
}

const CONFIRM_OPTIONS = ["Yes", "No"];

interface DialogUi {
	confirm?(title: string, message: string, opts?: DialogOptions): Promise<boolean>;
	select?(title: string, options: string[], opts?: DialogOptions): Promise<string | undefined>;
	input?(title: string, placeholder?: string, opts?: DialogOptions): Promise<string | undefined>;
}

/** Wraps a pi UI object's confirm, select and input in place, once. */
export function wrapDialogs(ui: unknown): void {
	if (!ui || typeof ui !== "object") return;
	const target = ui as DialogUi & Record<symbol, unknown>;
	if (target[WRAPPED] === true) return;
	const { confirm, select, input } = target;
	if (typeof confirm === "function") {
		target.confirm = (title, message, opts) => race<boolean>(
			{ kind: "confirm", title: String(title ?? ""), message: String(message ?? ""), options: CONFIRM_OPTIONS, custom: false },
			opts, (o) => confirm.call(ui, title, message, o),
			(pick) => { const index = optionAt(pick, 2); return index === undefined ? undefined : { ok: true, value: index === 0 }; },
		);
	}
	if (typeof select === "function") {
		target.select = (title, options, opts) => {
			const labels = Array.isArray(options) ? options.map(String) : [];
			return race<string | undefined>(
				{ kind: "select", title: String(title ?? ""), message: null, options: labels, custom: false },
				opts, (o) => select.call(ui, title, options, o),
				(pick) => { const index = optionAt(pick, labels.length); return index === undefined ? undefined : { ok: true, value: options[index] }; },
			);
		};
	}
	if (typeof input === "function") {
		target.input = (title, placeholder, opts) => race<string | undefined>(
			{ kind: "input", title: String(title ?? ""), message: null, options: [], custom: true },
			opts, (o) => input.call(ui, title, placeholder, o),
			(pick) => { const text = typedText(pick); return text === undefined ? undefined : { ok: true, value: text }; },
		);
	}
	target[WRAPPED] = true;
}
