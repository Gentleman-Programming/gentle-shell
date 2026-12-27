import net from "node:net";
import { posix, win32 } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { HERDR_REPORTER_ENV } from "../lib/gentle-shell-launcher.ts";
import { herdrAgentLabel, herdrDetected } from "../lib/herdr-activity.ts";

// Gentle Shell's own Herdr agent integration (gentle-shell#2705). Herdr's
// managed Pi bridge cannot resume through the launcher, so the launcher stops
// loading it and sets HERDR_REPORTER_ENV; this extension then reports the
// same lifecycle under Herdr's documented custom-agent contract, from its own
// stable source (never `herdr:`). One reporter per pane. The agent name stays
// `pi` until herdrdev/herdr#5464 ships: Herdr discards `resume_argv` when the
// agent differs from the detected process.
const SOURCE = "gentle-shell";
// Herdr restores a pane held by a custom source only from the `resume_argv` it
// reported; without one the pane reopens as a plain shell. Herdr rejects the whole report (`invalid_resume_argv`) when an
// argument holds an apostrophe or a control character, so such a session is
// reported without one.
const RESUME_COMMAND = "gentle-shell";
// eslint-disable-next-line no-control-regex
const UNSAFE_RESUME_ARG = /['\u0000-\u001f\u007f-\u009f]/;

function resumeArgv(session: string): string[] | undefined {
	return UNSAFE_RESUME_ARG.test(session) ? undefined : [RESUME_COMMAND, "--session", session];
}

type AgentState = "working" | "blocked" | "idle";
type HerdrRequest = { id: string; method: string; params: Record<string, unknown> };

interface HerdrAgentOptions {
	env?: NodeJS.ProcessEnv;
	send?: (request: HerdrRequest) => Promise<void>;
}

/** Same socket framing and retry budget as Herdr's bridge; failures never block Pi. */
function socketTransport(env: NodeJS.ProcessEnv): (request: HerdrRequest) => Promise<void> {
	const socketPath = env.HERDR_SOCKET_PATH!;
	const endpoint = process.platform === "win32" ? `\\\\.\\pipe\\${socketPath}` : socketPath;
	const attempt = (request: HerdrRequest, timeoutMs: number) => new Promise<boolean>((resolve) => {
		let done = false;
		const socket = net.createConnection(endpoint);
		const finish = (delivered: boolean) => {
			if (done) return;
			done = true;
			clearTimeout(timeout);
			socket.destroy();
			resolve(delivered);
		};
		socket.on("error", () => finish(false));
		socket.on("connect", () => socket.write(`${JSON.stringify(request)}\n`));
		socket.on("data", () => finish(true));
		socket.on("end", () => finish(false));
		const timeout = setTimeout(() => finish(false), timeoutMs);
		timeout.unref?.();
	});
	return async (request) => {
		if (!(await attempt(request, 500))) await attempt(request, 1500);
	};
}

export function createHerdrAgentExtension(options: HerdrAgentOptions = {}) {
	return (pi: ExtensionAPI): void => {
		const env = options.env ?? process.env;
		if (env[HERDR_REPORTER_ENV] !== "1" || env.GENTLE_PI_AGENTS_CHILD === "1" || !herdrDetected(env)) return;
		const agent = herdrAgentLabel();
		const paneId = env.HERDR_PANE_ID!;
		const send = options.send ?? socketTransport(env);
		let seq = Date.now() * 1000;
		let sessionRef: Record<string, string | string[]> | undefined;
		let reportedSession: string | undefined;
		let rootSession = false;
		let agentActive = false;
		let blockedCount = 0;
		let blockedMessage: string | undefined;
		let last: { state: AgentState; message?: string } | undefined;
		let queued: { state: AgentState; message?: string } | undefined;
		let inFlight = false;
		const request = (method: string, params: Record<string, unknown>): HerdrRequest => ({
			id: `${SOURCE}:${Date.now()}:${Math.random().toString(36).slice(2)}`,
			method,
			params: { pane_id: paneId, source: SOURCE, agent, ...params, ...sessionRef },
		});

		// Every report goes out in call order, so the first state report always
		// reaches Herdr before a session report: Herdr accepts session and resume
		// reports only from the source that already holds the pane.
		let tail: Promise<void> = Promise.resolve();
		const post = (payload: HerdrRequest) => (tail = tail.then(() => send(payload)).catch(() => {}));

		// Prefer the session file, as Herdr's bridge does; fall back to the id.
		const updateSessionRef = (ctx: ExtensionContext) => {
			let file: unknown;
			let id: unknown;
			try { file = ctx.sessionManager?.getSessionFile?.(); } catch { file = undefined; }
			try { id = ctx.sessionManager?.getSessionId?.(); } catch { id = undefined; }
			const [key, session] = typeof file === "string" && (posix.isAbsolute(file) || win32.isAbsolute(file))
				? ["agent_session_path", file]
				: typeof id === "string" && id.length > 0 ? ["agent_session_id", id] : [undefined, undefined];
			const argv = session === undefined ? undefined : resumeArgv(session);
			sessionRef = key && session ? { [key]: session, ...(argv ? { resume_argv: argv } : {}) } : undefined;
		};
		// Only a new session (or a new session_start) is re-reported.
		const reportSession = (force: boolean, sessionStartSource?: string) => {
			const current = sessionRef ? JSON.stringify(sessionRef) : undefined;
			if (!current || (!force && current === reportedSession)) return Promise.resolve();
			reportedSession = current;
			return post(request("pane.report_agent_session", { seq: ++seq, session_start_source: sessionStartSource }));
		};
		// One report in flight, only the latest state queued behind it.
		const drain = async () => {
			if (inFlight) return;
			inFlight = true;
			try {
				while (queued) {
					const next = queued;
					queued = undefined;
					// seq is taken at send time so it rises in the order Herdr receives reports.
					await post(request("pane.report_agent", { state: next.state, message: next.message, seq: ++seq }));
				}
			} finally {
				inFlight = false;
				if (queued) void drain();
			}
		};
		const publish = (force = false) => {
			const next = blockedCount > 0 ? { state: "blocked" as const, message: blockedMessage }
				: { state: agentActive ? "working" as const : "idle" as const, message: undefined };
			if (!force && next.state === last?.state && next.message === last?.message) return;
			last = next;
			queued = next;
			void drain();
		};

		pi.events.on("herdr:blocked", (data: unknown) => {
			if (!rootSession) return;
			const event = data as { active?: boolean; label?: string } | undefined;
			if (!event?.active) {
				blockedCount = Math.max(0, blockedCount - 1);
				if (blockedCount === 0) blockedMessage = undefined;
			} else {
				blockedCount += 1;
				blockedMessage = event.label;
			}
			publish();
		});
		pi.on("session_start", async (event, ctx) => {
			// TUI only: RPC still reports hasUI, so mode is the reliable gate.
			if (ctx.mode !== "tui") return;
			rootSession = true;
			updateSessionRef(ctx);
			// A reload can replace this extension mid-run without another agent_start.
			agentActive = ctx.isIdle?.() === false;
			publish(true);
			// Queued behind the state report; never holds up the session start.
			void reportSession(true, (event as { reason?: string } | undefined)?.reason);
		});
		pi.on("agent_start", (_event, ctx) => {
			if (!rootSession) return;
			updateSessionRef(ctx);
			void reportSession(false);
			agentActive = true;
			publish();
		});
		pi.on("agent_settled", (_event, ctx) => {
			if (!rootSession || ctx.isIdle?.() !== true) return;
			agentActive = false;
			publish();
		});
	};
}

export default createHerdrAgentExtension();
