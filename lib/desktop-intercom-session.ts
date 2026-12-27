// Gentle Desktop `session_intercom` (S34): lets the app make the session it hosts reachable from linked machines, or stop
// it, or ask which it is. The owner is the `/gentle:intercom` code in `extensions/gentle-agents.ts`, found per request on
// the event bus, so this keeps no state. It is a Desktop method, never a tool: only the host process reaches it.

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { DesktopRpcOutcome } from "./desktop-rpc.ts";
import { INTERCOM_ALIAS } from "./intercom-local-ipc.ts";
import type { IntercomSessionState } from "./intercom-session.ts";

export const DESKTOP_INTERCOM_SESSION_METHODS = ["session_intercom"] as const;
export const DESKTOP_INTERCOM_SESSION_CHANNEL = "gentle:desktop:session-intercom/v1";

const INVALID = { code: "invalid_request", message: "Invalid session_intercom parameters" } as const;
const UNAVAILABLE = { code: "session_intercom_unavailable", message: "The intercom is not available in this session" } as const;

/** What the session was asked: `on` with its alias, `off`, or nothing but its state. */
export type DesktopIntercomAction = { action: "on"; alias: string } | { action: "off" } | { action: "state" };
/** The state after the action, or why it was refused; `no-daemon` when no intercom daemon runs for this agent home. */
export type DesktopIntercomResult = { state: IntercomSessionState } | { refused: string; noDaemon: boolean };
export interface DesktopIntercomRequest {
	context: ExtensionContext;
	action: DesktopIntercomAction;
	/** The owner of `context`'s session answers at once with its pending result; nobody else answers. */
	respond(result: Promise<DesktopIntercomResult>): void;
}

function parse(params: Record<string, unknown>): DesktopIntercomAction | undefined {
	const { action, alias, ...rest } = params;
	if (Object.keys(rest).length > 0) return undefined;
	if (action === "on") return typeof alias === "string" && alias === alias.trim() && INTERCOM_ALIAS.test(alias) ? { action, alias } : undefined;
	return (action === "off" || action === "state") && !("alias" in params) ? { action } : undefined;
}

export class DesktopIntercomSessionBridge {
	private readonly pi: ExtensionAPI;
	private host: ExtensionContext | undefined;

	constructor(pi: ExtensionAPI) { this.pi = pi; }

	attach(context: ExtensionContext): void { this.host = context; }

	reset(): void { this.host = undefined; }

	async handle(method: string, params: Record<string, unknown>): Promise<DesktopRpcOutcome | undefined> {
		if (method !== "session_intercom") return undefined;
		const action = parse(params), context = this.host;
		if (!action) return { ok: false, error: INVALID };
		if (!context) return { ok: false, error: UNAVAILABLE };
		try {
			// Each request brings its own context object; the session is its manager.
			const session = context.sessionManager;
			let pending: Promise<DesktopIntercomResult> | undefined;
			this.pi.events.emit(DESKTOP_INTERCOM_SESSION_CHANNEL, { context, action, respond: (result) => { pending ??= result; } } satisfies DesktopIntercomRequest);
			const result = await pending;
			// A session replaced meanwhile: its answer says nothing about the one now attached.
			if (!result || this.host?.sessionManager !== session) return { ok: false, error: UNAVAILABLE };
			if ("state" in result) return { ok: true, data: { ...result.state } };
			return { ok: false, error: { code: result.noDaemon ? "intercom_daemon_unavailable" : "session_intercom_refused", message: result.refused } };
		} catch {
			return { ok: false, error: UNAVAILABLE };
		}
	}
}
