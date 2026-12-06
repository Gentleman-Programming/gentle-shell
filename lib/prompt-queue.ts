// odd/tasks/rdd-root-causes.md S6 (#1466, #3679, #3657, #3631): every human decision goes through one serialized
// queue. Parallel requests each get their own prompt in turn instead of colliding on one dialog (Pi before 1.4.0, still
// supported, replaced a visible dialog with a concurrent one and never settled the first); every dialog that waits for
// the human is one Herdr blocked interval; automatic work can wait until no decision is pending.

export type PromptBlockedEvent = { active: true; label: string } | { active: false };

const DIALOG_METHODS = new Set<PropertyKey>(["confirm", "select", "input", "editor", "custom"]);

/**
 * Projects every human-facing dialog opened through this context's UI as one blocked interval. Only `ui` is replaced;
 * every other property reads the original context so its liveness getters keep their own receiver.
 */
export function withBlockingUi<C extends { ui?: object }>(ctx: C, blocked: (active: boolean) => void): C {
	let wrappedUi: object | undefined;
	let wrappedTarget: object | undefined;
	return new Proxy(ctx, {
		get(target, property) {
			const ui: unknown = Reflect.get(target, property, target);
			if (property !== "ui" || ui === null || typeof ui !== "object") return ui;
			if (wrappedTarget === ui) return wrappedUi;
			wrappedTarget = ui;
			wrappedUi = new Proxy(ui, {
				get(uiTarget, method) {
					const member: unknown = Reflect.get(uiTarget, method, uiTarget);
					if (!DIALOG_METHODS.has(method) || typeof member !== "function") return member;
					return async (...args: unknown[]) => {
						blocked(true);
						try { return await Reflect.apply(member, uiTarget, args); }
						finally { blocked(false); }
					};
				},
			});
			return wrappedUi;
		},
	});
}

export interface PromptQueue {
	/** True while a decision is shown or waiting for its turn. */
	readonly pending: boolean;
	/**
	 * Runs `ask` after every earlier decision settles, with `ctx` through `withBlockingUi`: a decision answered without
	 * a dialog (a live grant) emits nothing. A `signal` that is or becomes aborted before the decision's turn rejects it
	 * at once with `signal.reason`: `ask` never runs and the queue continues.
	 */
	decide<C extends { ui?: object }, T>(label: string, ctx: C, ask: (ctx: C) => Promise<T>, signal?: AbortSignal): Promise<T>;
}

/** `onIdle` runs each time the last pending decision settles; its errors never change a decision's result. */
export function createPromptQueue(emitBlocked: (event: PromptBlockedEvent) => void, onIdle: () => void): PromptQueue {
	let tail: Promise<unknown> = Promise.resolve();
	let pending = 0;
	return {
		get pending() { return pending > 0; },
		decide(label, ctx, ask, signal) {
			pending += 1;
			let abandon!: (reason: unknown) => void;
			const abandoned = new Promise<never>((_resolve, reject) => { abandon = reject; });
			const onAbort = () => abandon(signal!.reason);
			if (signal?.aborted) onAbort();
			else signal?.addEventListener("abort", onAbort, { once: true });
			// The turn stays in line even when abandoned, so a later decision never overtakes an earlier one.
			const turn = tail.then(() => {
				signal?.removeEventListener("abort", onAbort);
				if (signal?.aborted) throw signal.reason;
				return ask(withBlockingUi(ctx, active => emitBlocked(active ? { active: true, label } : { active: false })));
			});
			tail = turn.then(() => undefined, () => undefined);
			const result = signal ? Promise.race([turn, abandoned]) : turn;
			return result.finally(() => {
				if (--pending !== 0) return;
				try { onIdle(); } catch { /* An idle listener never turns a settled decision into a failure. */ }
			});
		},
	};
}
