// One Pi session's opt-in to the LAN intercom (`/gentle:intercom`). The session
// owns one connection to the per-host daemon; its registration lives exactly as
// long as that connection, so closing it unregisters and discards unread
// messages. Messages wait in the daemon until the session counts them on a turn
// its user started and reads them through `intercom_read`. Only one from a machine
// the person trusts is announced (S36): the session then takes it when it can.

import { randomUUID } from "node:crypto";
import { formatIntercomRead } from "./intercom-inbox-read.ts";
import { connectIntercomLocal, IntercomCallTimeout, intercomAliasError, INTERCOM_READ_BUDGET_BYTES, INTERCOM_SENDER_CHECK_FAILED, type IntercomDrainLimit, type IntercomLocalAnswer, type IntercomLocalClient, type IntercomLocalMessage, type IntercomTrustedSignal } from "./intercom-local-ipc.ts";

/** One read takes at most 8 messages within the daemon's read budget, which leaves room for the label and delimiters. The rest waits. */
export const INTERCOM_BATCH_LIMIT: IntercomDrainLimit = { max: 8, maxBytes: INTERCOM_READ_BUDGET_BYTES };

/** This many daemon calls in a row left unanswered on an open connection end the opt-in like a lost daemon. */
export const INTERCOM_UNANSWERED_LIMIT = 3;

/** `noDaemon`: an opt-in found no daemon to register with. */
export type IntercomCommandResult = { level: "info" | "warning"; text: string; noDaemon?: true };
/** Whether this session is reachable, under which alias, and the activation id linked machines address it by. */
export type IntercomSessionState = { on: boolean; alias: string | null; activationId: string | null };
/** Starts a daemon for `on` when none answers (S14): its connected client, or why the session stays off. */
export type IntercomServeStart = () => Promise<IntercomLocalClient | IntercomCommandResult>;

export interface IntercomSession {
	/**
	 * Runs `/gentle:intercom <args>`; overlapping calls run one after another. When `on` finds no daemon, `start` (if given)
	 * starts one for an alias the daemon accepts; without it, `on` names the serve command.
	 */
	command(args: string, start?: IntercomServeStart): Promise<IntercomCommandResult>;
	isOn(): boolean;
	state(): IntercomSessionState;
	/** Ends an opt-in whose daemon connection closed, and says so once. It asks the daemon nothing, so a daemon that only pauses loses nothing. */
	dropped(): Promise<boolean>;
	/**
	 * How many messages wait, without reading them; `lost` when the daemon went away, which ended the opt-in.
	 * An older daemon that does not know `count`, or a count that timed out on an open connection, answers 0 and keeps the
	 * opt-in, unless it is the INTERCOM_UNANSWERED_LIMIT-th call in a row left unanswered; any other refusal ends it like a loss.
	 */
	waiting(): Promise<{ count: number; lost?: true }>;
	/**
	 * Drains one capped batch as `intercom_read` returns it, with its messages and the activation they came to, and acks it; no `text` when off or nothing waits. One read runs at a time.
	 * A read whose `signal` aborted by the time the batch is drained acks nothing and has no `text`: the next read returns that batch.
	 * A daemon whose sender check failed, or a drain that timed out on an open connection, keeps the messages queued: the
	 * opt-in stands and `text` says to try later. Any other refusal, a lost connection, or the INTERCOM_UNANSWERED_LIMIT-th
	 * call in a row left unanswered, ends it like a loss.
	 */
	read(signal?: AbortSignal): Promise<{ text?: string; messages?: readonly IntercomLocalMessage[]; activationId?: string; lost?: true }>;
	/**
	 * Hands `deliver` at most `max` waiting messages of one trusted sender, and acks them when it returns true. `kept`: it
	 * returned false, so the daemon holds them for the next call. `none`: nothing waits, or the sender is not trusted now.
	 * `later`: the daemon did not answer in time and the opt-in stands. `lost`: it went away, which ended the opt-in.
	 */
	take(fromId: string, max: number, deliver: (messages: readonly IntercomLocalMessage[], activationId: string) => boolean): Promise<"delivered" | "kept" | "none" | "later" | "lost">;
	/** Ends the opt-in, also one still starting; the daemon drops the registration and its unread messages. */
	close(): Promise<void>;
}

const USAGE: IntercomCommandResult = { level: "warning", text: "Usage: /gentle:intercom on <alias> | off | status | pair | link <host:port>" };
const CANCELLED: IntercomCommandResult = { level: "warning", text: "Intercom opt-in cancelled: this session changed while it was starting." };
/** A daemon from before `count` refuses it with its op list ("op must be register, drain[, ack] or unregister"). */
const countUnknown = (error: string) => error.startsWith("op must be ") && !/\bcount\b/.test(error);
const CHECK_LATER = "Intercom messages could not be checked right now; they stay queued. Try intercom_read again later.";
const ANSWER_LATER = "The intercom daemon did not answer in time; messages stay queued. Try intercom_read again later.";

/** Runs each task after the one before it has settled. */
function serial() {
	let tail: Promise<unknown> = Promise.resolve();
	return <T>(task: () => Promise<T>): Promise<T> => {
		const result = tail.then(task);
		tail = result.catch(() => {});
		return result;
	};
}

/** `serveCommand` is the command `on` names when no daemon runs: the launcher this session runs from (intercomServeCommand). */
export function createIntercomSession(socketPath: () => Promise<string>, serveCommand: string, options: { onTrusted?(signal: IntercomTrustedSignal): void } = {}): IntercomSession {
	// `unanswered` counts the calls in a row this opt-in's daemon left unanswered; any answer resets it.
	let current: { client: IntercomLocalClient; activationId: string; alias: string; unanswered: number } | undefined;
	// A close (a session change) moves this on, so an opt-in started before it never takes effect.
	let generation = 0;
	const commands = serial();
	const noDaemon: IntercomCommandResult = { level: "warning", text: `No intercom daemon is running for this agent home. Start one with \`${serveCommand}\`, then run /gentle:intercom on <alias> again.`, noDaemon: true };
	// Two reads at once would both get the batch held for its ack.
	const reads = serial();
	const end = async () => {
		const ended = current;
		current = undefined;
		await ended?.client.close();
	};
	const close = () => { generation += 1; return end(); };
	const on = async (alias: string, started: number, start?: IntercomServeStart): Promise<IntercomCommandResult> => {
		if (current) return { level: "warning", text: `Intercom is already on as ${current.alias}; run /gentle:intercom off first.` };
		if (started !== generation) return CANCELLED;
		let client: IntercomLocalClient;
		const connect = async () => connectIntercomLocal(await socketPath(), { onTrusted: (signal) => { if (current?.client === client) options.onTrusted?.(signal); } });
		try { client = await connect(); } catch {
			// No daemon is started for an alias it would refuse.
			const served = start && intercomAliasError(alias) === undefined ? await start() : undefined;
			if (served === undefined) return noDaemon;
			if ("level" in served) return served;
			// The client that saw the daemon start does not listen for trusted messages.
			try { client = await connect(); } catch { return noDaemon; } finally { await served.close(); }
		}
		const activationId = randomUUID();
		const answer: IntercomLocalAnswer = await client.register(activationId, alias, options.onTrusted !== undefined).catch((error: Error) => ({ ok: false, error: error.message }));
		if (answer.ok === false || started !== generation) {
			await client.close();
			return answer.ok === false ? { level: "warning", text: `Intercom opt-in refused: ${answer.error}` } : CANCELLED;
		}
		current = { client, activationId, alias, unanswered: 0 };
		return { level: "info", text: `Intercom on as ${alias} (activation ${activationId}). Linked machines can list and message this session; your next turn says how many are waiting, and intercom_read shows them.` };
	};
	const run = async (args: string, started: number, start?: IntercomServeStart): Promise<IntercomCommandResult> => {
		const [, verb = "", rest = ""] = /^(\S*)\s*(.*)$/s.exec(args.trim()) ?? [];
		if (verb === "on" && rest !== "") return on(rest, started, start);
		if (verb === "off" && rest === "") {
			if (!current) return { level: "info", text: "Intercom is already off." };
			await end();
			return { level: "info", text: "Intercom off: linked machines no longer see this session, and unread messages were discarded." };
		}
		if (verb === "status" && rest === "") {
			return current
				? { level: "info", text: `Intercom is on as ${current.alias} (activation ${current.activationId}).` }
				: { level: "info", text: "Intercom is off. Run /gentle:intercom on <alias> to let linked machines reach this session." };
		}
		return USAGE;
	};
	/**
	 * Runs one daemon call for the current opt-in. A call that timed out on a connection that stays open changes nothing and
	 * is `timeout`, unless it is the INTERCOM_UNANSWERED_LIMIT-th in a row: then the daemon counts as lost. A lost
	 * connection, or an older daemon's timeout that dropped it, ends that opt-in and reports it lost once; so does a refusal,
	 * unless `refusalKeeps` accepts its error.
	 */
	const ask = async <T extends { ok: boolean; error?: string }>(call: (client: IntercomLocalClient, activationId: string) => Promise<T>, refusalKeeps?: (error: string) => boolean): Promise<T | "lost" | "timeout" | undefined> => {
		const asked = current;
		if (!asked) return undefined;
		const answer = await call(asked.client, asked.activationId).catch((error: unknown) => error instanceof IntercomCallTimeout ? "timeout" as const : undefined);
		if (answer === "timeout") {
			if (current !== asked || ++asked.unanswered < INTERCOM_UNANSWERED_LIMIT) return answer;
		} else if (answer !== undefined) {
			// An answer that arrives after `off` or a session change belongs to an opt-in that ended: nothing of it reaches the model.
			if (current !== asked) return undefined;
			asked.unanswered = 0;
			if (answer.ok || refusalKeeps?.(answer.error ?? "") === true) return answer;
		}
		if (current !== asked) return undefined;
		await end();
		return "lost";
	};
	/** Acks a batch already handed over; false when the daemon was lost. A refused or timed-out ack changes nothing. */
	const acked = async (batch: string) => await ask(async (client, id) => { await client.ack(id, batch); return { ok: true }; }) !== "lost";
	return {
		close,
		isOn: () => current !== undefined,
		state: () => ({ on: current !== undefined, alias: current?.alias ?? null, activationId: current?.activationId ?? null }),
		async dropped() {
			if (!current || current.client.isOpen()) return false;
			await end();
			return true;
		},
		command(args, start) {
			const started = generation;
			return commands(() => run(args, started, start));
		},
		async waiting() {
			// A daemon from before `count` refuses it: the count is unknown, the opt-in stands.
			const answer = await ask((client, id) => client.count(id), countUnknown);
			if (answer === "lost") return { count: 0, lost: true };
			return { count: answer !== "timeout" && answer?.ok ? answer.count : 0 };
		},
		take: (fromId, max, deliver) => reads(async () => {
			const asked = current;
			// A refused call leaves the messages in the daemon, where the next user turn counts them.
			const answer = await ask((client, id) => client.drain(id, { ...INTERCOM_BATCH_LIMIT, max: Math.min(max, INTERCOM_BATCH_LIMIT.max) }, fromId), () => true);
			if (answer === "lost") return "lost";
			if (answer === "timeout") return "later";
			const batch = answer?.ok ? answer.batch : undefined;
			if (!asked || !answer?.ok || batch === undefined) return "none";
			if (!deliver(answer.messages, asked.activationId)) return "kept";
			return await acked(batch) ? "delivered" : "lost";
		}),
		read: (signal) => reads(async () => {
			const activationId = current?.activationId;
			const answer = await ask((client, id) => client.drain(id, INTERCOM_BATCH_LIMIT), (error) => error === INTERCOM_SENDER_CHECK_FAILED);
			if (answer === "lost") return { lost: true };
			if (answer === "timeout") return { text: ANSWER_LATER };
			if (answer?.ok === false) return { text: CHECK_LATER };
			const text = answer?.ok ? formatIntercomRead(answer.messages, answer.remaining) : undefined;
			// An aborted tool call never hands the batch to the model, so it stays held for the next read.
			if (text === undefined || signal?.aborted) return {};
			// The daemon holds the batch until this ack, so a read that fails before here gets it again.
			// Only a lost connection ends the opt-in; a refused or timed-out ack changes nothing: the batch shows, and an ack
			// that never reached the daemon shows it once more on the next read rather than losing it.
			const batch = answer !== undefined && answer.ok ? answer.batch : undefined;
			if (batch !== undefined && !await acked(batch)) return { lost: true };
			return { text, activationId, messages: answer?.ok ? answer.messages : [] };
		}),
	};
}
