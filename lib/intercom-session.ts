// One Pi session's opt-in to the LAN intercom (`/gentle:intercom`). The session
// owns one connection to the per-host daemon; its registration lives exactly as
// long as that connection, so closing it unregisters and discards unread
// messages. Nothing here reacts to an arrival: messages wait in the daemon until
// the session reads them on a turn its user started.

import { randomUUID } from "node:crypto";
import { formatIntercomBatch, type IntercomInboxPromptBatch } from "./intercom-inbox-read.ts";
import { connectIntercomLocal, type IntercomDrainLimit, type IntercomLocalAnswer, type IntercomLocalClient } from "./intercom-local-ipc.ts";

/** One turn shows at most this much; the rest waits for the next turn. */
export const INTERCOM_BATCH_LIMIT: IntercomDrainLimit = { max: 8, maxBytes: 16 * 1024 };

export type IntercomCommandResult = { level: "info" | "warning"; text: string };

export interface IntercomSession {
	/** Runs `/gentle:intercom <args>`. */
	command(args: string): Promise<IntercomCommandResult>;
	/** Drains one capped batch, or `undefined` when off or nothing arrived. */
	read(): Promise<IntercomInboxPromptBatch | undefined>;
	/** Ends the opt-in; the daemon drops the registration and its unread messages. */
	close(): Promise<void>;
}

const USAGE: IntercomCommandResult = { level: "warning", text: "Usage: /gentle:intercom on <alias> | off | status" };
const NO_DAEMON = "No intercom daemon is running for this agent home. Start one with `gentle-shell intercom serve --bind <host:port>`, then run /gentle:intercom on <alias> again.";

export function createIntercomSession(socketPath: () => Promise<string>): IntercomSession {
	let current: { client: IntercomLocalClient; activationId: string; alias: string } | undefined;
	const close = async () => {
		const ended = current;
		current = undefined;
		await ended?.client.close();
	};
	const on = async (alias: string): Promise<IntercomCommandResult> => {
		if (current) return { level: "warning", text: `Intercom is already on as ${current.alias}; run /gentle:intercom off first.` };
		let client: IntercomLocalClient;
		try { client = await connectIntercomLocal(await socketPath()); } catch { return { level: "warning", text: NO_DAEMON }; }
		const activationId = randomUUID();
		const answer: IntercomLocalAnswer = await client.register(activationId, alias).catch((error: Error) => ({ ok: false, error: error.message }));
		if (answer.ok === false) {
			await client.close();
			return { level: "warning", text: `Intercom opt-in refused: ${answer.error}` };
		}
		current = { client, activationId, alias };
		return { level: "info", text: `Intercom on as ${alias} (activation ${activationId}). Linked machines can list and message this session; their messages are shown on your next turn, never sooner.` };
	};
	return {
		close,
		async command(args) {
			const [, verb = "", rest = ""] = /^(\S*)\s*(.*)$/s.exec(args.trim()) ?? [];
			if (verb === "on" && rest !== "") return on(rest);
			if (verb === "off" && rest === "") {
				if (!current) return { level: "info", text: "Intercom is already off." };
				await close();
				return { level: "info", text: "Intercom off: linked machines no longer see this session, and unread messages were discarded." };
			}
			if (verb === "status" && rest === "") {
				return current
					? { level: "info", text: `Intercom is on as ${current.alias} (activation ${current.activationId}).` }
					: { level: "info", text: "Intercom is off. Run /gentle:intercom on <alias> to let linked machines reach this session." };
			}
			return USAGE;
		},
		async read() {
			if (!current) return undefined;
			const answer = await current.client.drain(current.activationId, INTERCOM_BATCH_LIMIT).catch(() => undefined);
			// A daemon that went away ended the opt-in; the turn goes on without intercom.
			if (!answer) { await close(); return undefined; }
			return answer.ok ? formatIntercomBatch(answer.messages, answer.remaining) : undefined;
		},
	};
}
