import { assistantErrorCategory, type TerminalErrorCategory } from "./agents-protocol.ts";
import { fallbackContinuePrompt, type FallbackChange } from "./model-fallback-notice.ts";
import { pickModel, shouldFallBack, type ModelCooldown } from "./model-fallback-policy.ts";
import type { FallbackChain } from "./model-fallback-store.ts";
import type { ThinkingLevel } from "./model-routing-authority.ts";

// The main session's fallback. Pi fires agent_end on every failed attempt and
// only then decides to retry, so the decision waits for agent_settled: the
// run's last attempt failed after Pi's own retries. Then the `orchestrator`
// chain of the session's profile picks the next model, the session switches
// to it and a message resumes the work. An episode lasts until a turn
// succeeds or the user aborts, so a chain is walked at most once.
//
// A second, longer episode tracks the model the session fell back from. It
// outlives the successful turns on the fallback: at the user's next message,
// before the run starts, the session goes back to the best earlier model of
// the chain whose cooldown has ended (onUserMessage). A model the user picked
// by hand ends it. Availability is only ever read from the cooldown: no probes.

export interface OrchestratorFallbackDeps {
	chain(): FallbackChain;
	/** `provider/id` of the session model, undefined when unknown. */
	current(): string | undefined;
	/** The model is in Pi's catalog and can be selected. */
	available(model: string): boolean;
	setModel(model: string): Promise<boolean>;
	setThinking(level: ThinkingLevel): void;
	/** The session's effort when the episode began: a step without its own effort runs at it. */
	thinking(): ThinkingLevel | undefined;
	announce(change: FallbackChange): void;
	resume(message: string): void;
	cooldown: ModelCooldown;
	now(): number;
}

/** The fallback the session sits on, and where it came from. */
interface Return {
	origin: string | undefined;
	model: string;
	thinking: ThinkingLevel | undefined;
	/** Why the origin was left. */
	category: TerminalErrorCategory;
	/** Why each model of the episode was left, so a return names the right reason. */
	failed: ReadonlyMap<string, TerminalErrorCategory>;
}

type AssistantLike = { role?: unknown; stopReason?: unknown; errorMessage?: unknown; provider?: unknown; model?: unknown };
const lastAssistant = (messages: readonly unknown[]) => [...messages].reverse().find((message) => (message as AssistantLike)?.role === "assistant") as AssistantLike | undefined;

export function createOrchestratorFallback(deps: OrchestratorFallbackDeps) {
	const tried = new Set<string>();
	let episodeThinking: ThinkingLevel | undefined;
	let away: Return | undefined;
	// `onSettled` runs unawaited from agent_settled while the user's next message
	// can arrive at any time: both run through one queue, so neither reads the
	// session model or the episode while the other is between Pi's model
	// assignment and its own bookkeeping.
	let queue: Promise<unknown> = Promise.resolve();
	const serial = <T>(task: () => Promise<T>): Promise<T> => {
		const run = queue.then(task);
		queue = run.catch(() => undefined);
		return run;
	};
	// Counts the user turns admitted (also while a run is still unsettled): a settle
	// overtaken by one never switches again nor resumes into the run the user started.
	let userTurn = 0;
	// `userTurn` as it was when the run that is about to settle started, so a user turn
	// admitted between its failure and its settle is seen as newer than that run.
	let runTurn: number | undefined;
	// `epoch` as it was when the run that is about to settle started: a selection made
	// during the run, before it settles, is newer than the run. Undefined until `onRunStart`
	// is called; the settle then falls back to the epoch it sees itself.
	let runEpoch: number | undefined;
	// The model the fallback itself is selecting: Pi's model_select for it is not a manual change.
	let selecting: string | undefined;
	// The text of the resume the fallback sent, until the run it starts is seen.
	let resumePending: string | undefined;
	// Bumped synchronously by every selection that is not the fallback's own. A switch
	// that finds it moved when `setModel` returns lost the race to the user: it ends
	// the episode instead of announcing, resuming or recording a fallback.
	let epoch = 0;
	// The last model the user selected by hand: Pi's setModel awaits a login check before it
	// assigns the model, so a switch that lost the race may still land over the user's pick.
	let userModel: string | undefined;
	// The model a settle is leaving, from before its switch until the episode records it
	// (`away`): `retryNow` must still see it while Pi has assigned the fallback model already.
	let pendingOrigin: string | undefined;
	// Safety cap on restoring the user's pick. Each extra restore only happens because the user
	// picked again while the previous one was in flight, so the loop ends when they stop picking;
	// the cap only guards against a host that reports its own selections as manual.
	const MAX_RESTORES = 32;
	/** "overridden": the user chose a model while the switch was in flight; theirs stands. */
	const switchTo = async (model: string): Promise<"switched" | "refused" | "overridden"> => {
		const before = epoch;
		selecting = model;
		let ok = false;
		try { ok = await deps.setModel(model).catch(() => false); }
		finally { selecting = undefined; }
		if (epoch !== before) {
			endEpisode();
			// Our switch landed over the user's pick: put it back, without announcing or resuming.
			// A newer pick during that restore wins in turn, until the user stops picking.
			for (let attempt = 0; attempt < MAX_RESTORES; attempt++) {
				const mine = userModel;
				if (!mine || deps.current() === mine) break;
				const seen = epoch;
				selecting = mine;
				try { await deps.setModel(mine).catch(() => false); }
				finally { selecting = undefined; }
				if (epoch === seen) break;
			}
			return "overridden";
		}
		return ok ? "switched" : "refused";
	};
	// A manual choice (or any other end of the episode) starts the next fallback from scratch.
	const endEpisode = () => {
		away = undefined;
		resumePending = undefined;
		tried.clear();
	};
	/** `failedModel` and `bound` (the selection epoch) are those of the moment the run settled, before it was queued. */
	const settle = async (turn: number, bound: number, failedModel: string | undefined, messages: readonly unknown[], settled: { aborted?: boolean }): Promise<boolean> => {
		if (settled.aborted) {
			// The user stopped the run: never resume it on another model.
			tried.clear();
			resumePending = undefined;
			return false;
		}
		const last = lastAssistant(messages);
		const category = assistantErrorCategory(last);
		if (category === undefined) {
			// Success or an abort ends the episode.
			tried.clear();
			resumePending = undefined;
			return false;
		}
		const chain = deps.chain();
		if (!chain.length || !shouldFallBack(category)) return false;
		const now = deps.now();
		const current = failedModel;
		// The failure belongs to the model that failed, whatever the session selects by now.
		if (current) deps.cooldown.mark(current, category, now, last?.errorMessage);
		// The user chose a model since the run failed: theirs stands.
		if (epoch !== bound) return false;
		// Overtaken by a newer user turn: only the cooldown above is recorded; the attempt
		// history (`tried`, the episode) is the newer run's.
		if (userTurn !== turn) return false;
		// A model chosen by hand since the last fallback starts over.
		if (away && away.model !== current) endEpisode();
		if (tried.size === 0) episodeThinking = deps.thinking();
		if (current) tried.add(current);
		for (;;) {
			const pick = pickModel(current, chain, { cooldown: deps.cooldown, now, tried });
			if (!pick?.fallback || !pick.model) return false;
			tried.add(pick.model);
			if (!deps.available(pick.model)) continue;
			// A user turn started since this run settled: the model stays as the user's turn found it.
			if (userTurn !== turn) return false;
			// Pi may refuse or throw (an expired login): the next step gets its turn.
			pendingOrigin = current;
			let switched: Awaited<ReturnType<typeof switchTo>>;
			try { switched = await switchTo(pick.model); }
			finally { pendingOrigin = undefined; }
			if (switched === "overridden") return false;
			if (switched === "refused") continue;
			const level = pick.thinking ?? episodeThinking;
			if (level) deps.setThinking(level);
			const failed = new Map(away?.failed);
			if (current) failed.set(current, category);
			// Back where the episode began: nothing left to return to.
			away = pick.model === away?.origin ? undefined : { origin: away ? away.origin : current, model: pick.model, thinking: away ? away.thinking : episodeThinking, category: away ? away.category : category, failed };
			deps.announce({ agent: "orchestrator", from: current ?? "default", to: pick.model, category });
			// The user's message started a run meanwhile: the continuation would land in it.
			if (userTurn !== turn) return true;
			const message = fallbackContinuePrompt(current, pick.model, category);
			resumePending = message;
			deps.resume(message);
			return true;
		}
	};
	return {
		/** Handles a settled run (its last attempt's messages); true when the session moved to a fallback and resumed. */
		onSettled(messages: readonly unknown[], settled: { aborted?: boolean } = {}): Promise<boolean> {
			const turn = runTurn ?? userTurn;
			runTurn = undefined;
			const named = lastAssistant(messages);
			const failedModel = typeof named?.provider === "string" && typeof named.model === "string" ? `${named.provider}/${named.model}` : deps.current();
			const bound = runEpoch ?? epoch;
			runEpoch = undefined;
			return serial(() => settle(turn, bound, failedModel, messages, settled));
		},
		/** A run starts (`agent_start`): the user turns admitted after this one are newer than the run if it fails. */
		onRunStart(): void {
			runTurn ??= userTurn;
			runEpoch ??= epoch;
		},
		/**
		 * Pi selected a model (`model_select`). A selection the fallback did not make
		 * itself is the user's own, whatever model it lands on: it ends the episode,
		 * and a switch in flight gives way to it. Runs synchronously and never on the
		 * queue: Pi awaits this event inside `setModel`, which the queue is awaiting.
		 */
		onModelSelected(model: string, source: string = "set"): void {
			// Only a plain `set` of the model the fallback is selecting right now is its own; a cycle never is.
			if (source === "set" && model === selecting) return;
			epoch += 1;
			userModel = model;
			endEpisode();
		},
		/**
		 * "Retry now" (the user reset their limit early): ends the quota waits of the
		 * chain's models (the model the session left, then the steps) and the provider
		 * waits of their providers. Transient and auth cooldowns stay: a reset limit
		 * says nothing about them. Never switches the model: the next user message
		 * returns through `onUserMessage`.
		 */
		retryNow(): { models: string[]; providers: string[] } {
			const now = deps.now();
			// A model Pi refused (a login fixed since) is a candidate again.
			tried.clear();
			// The model the session sits on counts too: with no episode (chain exhausted, a primary a
			// subagent cooled) or a settle in flight, it may be the very model that is cooling down.
			const models = [...new Set([...(deps.current() ? [deps.current()!] : []), ...(away?.origin ? [away.origin] : []), ...(pendingOrigin ? [pendingOrigin] : []), ...deps.chain().map((step) => step.model)])];
			const providers = [...new Set(models.flatMap((model) => (model.includes("/") ? [model.slice(0, model.indexOf("/"))] : [])))].filter((provider) => deps.cooldown.providerWaiting(provider, now));
			for (const provider of providers) deps.cooldown.clearProvider(provider);
			return { models: models.filter((model) => deps.cooldown.clearQuota(model, now)), providers };
		},
		/**
		 * Called when the user's message is about to start a run: goes back to the
		 * best earlier model whose limit has reset. True when the session moved.
		 * `running` (a run is in progress) and the fallback's own continuation
		 * (`resume`, or a `prompt` carrying the text it sent, once) never switch.
		 */
		onUserMessage(state: { running?: boolean; resume?: boolean; prompt?: string } = {}): Promise<boolean> {
			const resume = state.resume === true || (resumePending !== undefined && typeof state.prompt === "string" && state.prompt.includes(resumePending));
			if (resume) resumePending = undefined;
			if (!resume) userTurn += 1;
			// A user turn on its own starts a new episode: a model refused earlier (an expired login) may be tried again.
			if (!resume && !state.running) tried.clear();
			if (resume || state.running) return Promise.resolve(false);
			return serial(async () => {
				const episode = away;
				if (!episode) return false;
				if (deps.current() !== episode.model) {
					// The user changed the model by hand: theirs to keep.
					endEpisode();
					return false;
				}
				const chain = deps.chain();
				const index = chain.findIndex((step) => step.model === episode.model);
				const earlier: Array<{ model: string; thinking: ThinkingLevel | undefined }> = [];
				if (episode.origin) earlier.push({ model: episode.origin, thinking: episode.thinking });
				for (const step of index < 0 ? [] : chain.slice(0, index)) if (!earlier.some((entry) => entry.model === step.model)) earlier.push({ model: step.model, thinking: step.thinking ?? episode.thinking });
				for (const candidate of earlier) {
					const now = deps.now();
					if (candidate.model === episode.model || !deps.cooldown.available(candidate.model, now) || !deps.available(candidate.model)) continue;
					// Pi may refuse or throw (an expired login): the next candidate gets its turn.
					const switched = await switchTo(candidate.model);
					if (switched === "overridden") return false;
					if (switched === "refused") continue;
					if (candidate.thinking) deps.setThinking(candidate.thinking);
					deps.announce({ agent: "orchestrator", from: episode.model, to: candidate.model, category: episode.failed.get(candidate.model) ?? episode.category, restored: true, ...(episode.failed.has(candidate.model) ? {} : { unrecorded: true }) });
					away = candidate.model === episode.origin ? undefined : { ...episode, model: candidate.model };
					// A later failure may walk the chain again from the model it returned to.
					tried.clear();
					return true;
				}
				return false;
			});
		},
	};
}
