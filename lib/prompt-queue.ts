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
	 * a dialog (a live grant) emits nothing.
	 */
	decide<C extends { ui?: object }, T>(label: string, ctx: C, ask: (ctx: C) => Promise<T>): Promise<T>;
}

/** `onIdle` runs each time the last pending decision settles. */
export function createPromptQueue(emitBlocked: (event: PromptBlockedEvent) => void, onIdle: () => void): PromptQueue {
	let tail: Promise<unknown> = Promise.resolve();
	let pending = 0;
	return {
		get pending() { return pending > 0; },
		decide(label, ctx, ask) {
			pending += 1;
			const result = tail.then(() => ask(withBlockingUi(ctx, active => emitBlocked(active ? { active: true, label } : { active: false }))));
			tail = result.then(() => undefined, () => undefined);
			return result.finally(() => { if (--pending === 0) onIdle(); });
		},
	};
}
