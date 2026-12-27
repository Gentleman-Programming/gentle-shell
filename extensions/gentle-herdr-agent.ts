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
// reported; without one the pane reopens as a plain shell. The launcher enables
// this reporter only for the isolated home, so the command names that home:
// the saved default may be another one. GENTLE_SHELL_HOME moves the isolated
// home and the restored shell may not have it, so such a launch gets no command.
// Herdr rejects the whole report (`invalid_resume_argv`) when an argument holds
// an apostrophe or a control character, so such a session gets none either.
const RESUME_COMMAND = ["gentle-shell", "--isolated", "--session"];
// eslint-disable-next-line no-control-regex
const UNSAFE_RESUME_ARG = /['\u0000-\u001f\u007f-\u009f]/;

function resumeArgv(session: string, env: NodeJS.ProcessEnv): string[] | undefined {
	return env.GENTLE_SHELL_HOME || UNSAFE_RESUME_ARG.test(session) ? undefined : [...RESUME_COMMAND, session];
}

type AgentState = "working" | "blocked" | "idle";
type HerdrRequest = { id: string; method: string; params: Record<string, unknown> };

interface HerdrAgentOptions {
	env?: NodeJS.ProcessEnv;
	/** Resolves true only when Herdr accepted the request. */
	send?: (request: HerdrRequest) => Promise<boolean>;
}

function acceptedReply(line: string): boolean {
	try {
		return (JSON.parse(line) as { result?: { type?: unknown } } | null)?.result?.type === "ok";
	} catch {
		return false;
	}
}

/** Same socket framing and retry budget as Herdr's bridge; failures never block Pi. */
function socketTransport(env: NodeJS.ProcessEnv): (request: HerdrRequest) => Promise<boolean> {
	const socketPath = env.HERDR_SOCKET_PATH!;
	const endpoint = process.platform === "win32" ? `\\\\.\\pipe\\${socketPath}` : socketPath;
	// Resolves undefined when Herdr gave no answer; only that is worth a retry.
	const attempt = (request: HerdrRequest, timeoutMs: number) => new Promise<boolean | undefined>((resolve) => {
		let done = false;
		let reply = "";
		const socket = net.createConnection(endpoint);
		const finish = (accepted?: boolean) => {
			if (done) return;
			done = true;
			clearTimeout(timeout);
			socket.destroy();
			resolve(accepted);
		};
		socket.setEncoding("utf8");
		socket.on("error", () => finish());
		socket.on("connect", () => socket.write(`${JSON.stringify(request)}\n`));
		socket.on("data", (chunk: string) => {
			reply += chunk;
			const end = reply.indexOf("\n");
			if (end >= 0) finish(acceptedReply(reply.slice(0, end)));
		});
		socket.on("end", () => finish());
		const timeout = setTimeout(() => finish(), timeoutMs);
		timeout.unref?.();
	});
	return async (request) => (await attempt(request, 500)) ?? (await attempt(request, 1500)) ?? false;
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
		// The session Herdr accepted, and the one whose report is still on its way.
		let reportedSession: string | undefined;
		let pendingSession: string | undefined;
		let sessionStartSource: string | undefined;
		let resumeCleared = false;
		let rootSession = false;
		let agentActive = false;
		let blockedCount = 0;
		let blockedMessage: string | undefined;
		let last: { state: AgentState; message?: string } | undefined;
		let queued: { state: AgentState; message?: string } | undefined;
		let inFlight = false;
		const request = (method: string, params: Record<string, unknown>, session = sessionRef): HerdrRequest => ({
			id: `${SOURCE}:${Date.now()}:${Math.random().toString(36).slice(2)}`,
			method,
			params: { pane_id: paneId, source: SOURCE, agent, ...params, ...session },
		});

		// Every report goes out in call order, so the first state report always
		// reaches Herdr before a session report: Herdr accepts session and resume
		// reports only from the source that already holds the pane.
		let tail: Promise<unknown> = Promise.resolve();
		const post = (payload: HerdrRequest): Promise<boolean> => {
			const accepted = tail.then(() => send(payload)).catch(() => false);
			tail = accepted;
			return accepted;
		};

		// Prefer the session file, as Herdr's bridge does; fall back to the id.
		const updateSessionRef = (ctx: ExtensionContext) => {
			let file: unknown;
			let id: unknown;
			try { file = ctx.sessionManager?.getSessionFile?.(); } catch { file = undefined; }
			try { id = ctx.sessionManager?.getSessionId?.(); } catch { id = undefined; }
			const [key, session] = typeof file === "string" && (posix.isAbsolute(file) || win32.isAbsolute(file))
				? ["agent_session_path", file]
				: typeof id === "string" && id.length > 0 ? ["agent_session_id", id] : [undefined, undefined];
			const argv = session === undefined ? undefined : resumeArgv(session, env);
			sessionRef = key && session ? { [key]: session, ...(argv ? { resume_argv: argv } : {}) } : undefined;
		};
		const sessionKey = () => sessionRef ? JSON.stringify(sessionRef) : undefined;
		const reportSession = async () => {
			const current = sessionKey();
			if (!current) return;
			pendingSession = current;
			const accepted = await post(request("pane.report_agent_session", { seq: ++seq, session_start_source: sessionStartSource }));
			// A newer report settles these itself.
			if (pendingSession !== current) return;
			pendingSession = undefined;
			reportedSession = accepted ? current : undefined;
			if (accepted) sessionStartSource = undefined;
		};
		// Herdr keeps the last `resume_argv` when a report omits it, so a session
		// without a command would reopen an earlier conversation. Only a release
		// clears it; the state report that follows takes the pane back. Pi reloads
		// this extension on /resume, so a fresh instance releases too.
		const clearResume = async () => {
			resumeCleared = true;
			if (!(await post(request("pane.release_agent", { seq: ++seq }, {})))) resumeCleared = false;
		};
		// Release (when needed), state, session: the order Herdr requires. Only a
		// new session, a new session_start or an undelivered report is sent again.
		const publishSession = (force: boolean) => {
			const clear = !sessionRef?.resume_argv && !resumeCleared;
			const report = force || clear || sessionKey() !== (pendingSession ?? reportedSession);
			if (sessionRef?.resume_argv) resumeCleared = false;
			if (clear) void clearResume();
			publish(report);
			// Never holds up the session start or the turn.
			if (report) void reportSession();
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
			sessionStartSource = (event as { reason?: string } | undefined)?.reason;
			publishSession(true);
		});
		pi.on("agent_start", (_event, ctx) => {
			if (!rootSession) return;
			updateSessionRef(ctx);
			agentActive = true;
			publishSession(false);
		});
		pi.on("agent_settled", (_event, ctx) => {
			if (!rootSession || ctx.isIdle?.() !== true) return;
			agentActive = false;
			publish();
		});
	};
}

export default createHerdrAgentExtension();
