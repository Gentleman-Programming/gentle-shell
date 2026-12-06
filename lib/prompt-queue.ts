// odd/tasks/rdd-root-causes.md S6 (#1466, #3679, #3657, #3631): every human decision goes through one serialized
// queue. Parallel requests each get their own prompt in turn instead of colliding on one dialog; every dialog that
// waits for the human is one Herdr blocked interval; automatic work can wait until no decision is pending.

export type PromptBlockedEvent = { active: true; label: string } | { active: false };

const DIALOG_METHODS = new Set<PropertyKey>(["confirm", "select", "input", "editor"]);

export interface PromptQueue {
	/** True while a decision is shown or waiting for its turn. */
	readonly pending: boolean;
	/**
	 * Runs `ask` after every earlier decision settles. `ask` receives `ctx` with only `ui` replaced: each dialog it
	 * opens emits one blocked interval, so a decision answered without a dialog (a live grant) emits nothing.
	 */
	decide<C extends { ui?: object }, T>(label: string, ctx: C, ask: (ctx: C) => Promise<T>): Promise<T>;
	/** Called each time the last pending decision settles. */
	onIdle(listener: () => void): () => void;
}

export function createPromptQueue(emitBlocked: (event: PromptBlockedEvent) => void): PromptQueue {
	let tail: Promise<unknown> = Promise.resolve();
	let pending = 0;
	const idleListeners = new Set<() => void>();
	const blockingUi = <U extends object>(ui: U, label: string): U => new Proxy(ui, {
		get(target, property) {
			const member: unknown = Reflect.get(target, property, target);
			if (!DIALOG_METHODS.has(property) || typeof member !== "function") return member;
			return async (...args: unknown[]) => {
				emitBlocked({ active: true, label });
				try { return await Reflect.apply(member, target, args); }
				finally { emitBlocked({ active: false }); }
			};
		},
	});
	// Only `ui` is replaced; every other property reads the original context so liveness getters keep their receiver.
	const withBlockingUi = <C extends { ui?: object }>(ctx: C, label: string): C => {
		let wrapped: object | undefined;
		let wrappedTarget: object | undefined;
		return new Proxy(ctx, {
			get(target, property) {
				const value: unknown = Reflect.get(target, property, target);
				if (property !== "ui" || value === null || typeof value !== "object") return value;
				if (wrapped === undefined || wrappedTarget !== value) {
					wrappedTarget = value;
					wrapped = blockingUi(value, label);
				}
				return wrapped;
			},
		});
	};
	return {
		get pending() { return pending > 0; },
		decide(label, ctx, ask) {
			pending += 1;
			const result = tail.then(() => ask(withBlockingUi(ctx, label)));
			tail = result.then(() => undefined, () => undefined);
			return result.finally(() => {
				pending -= 1;
				if (pending === 0) for (const listener of [...idleListeners]) listener();
			});
		},
		onIdle(listener) {
			idleListeners.add(listener);
			return () => { idleListeners.delete(listener); };
		},
	};
}
