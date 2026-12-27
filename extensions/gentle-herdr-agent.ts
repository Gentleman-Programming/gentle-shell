import net from "node:net";
import { posix, win32 } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { HERDR_REPORTER_ENV } from "../lib/gentle-shell-launcher.ts";
import { herdrAgentLabel, herdrDetected, resumeReproducesLaunch } from "../lib/herdr-activity.ts";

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
// Neither does a launch with options the command would drop, such as a tool
// allowlist: the conversation must not come back with more than it was given.
// Herdr rejects the whole report (`invalid_resume_argv`) when an argument holds
// an apostrophe or a control character, so such a session gets none either.
const RESUME_COMMAND = ["gentle-shell", "--isolated", "--session"];
// eslint-disable-next-line no-control-regex
const UNSAFE_RESUME_ARG = /['\u0000-\u001f\u007f-\u009f]/;

function resumeArgv(session: string, reproducible: boolean): string[] | undefined {
	return !reproducible || UNSAFE_RESUME_ARG.test(session) ? undefined : [...RESUME_COMMAND, session];
}

// Waits between attempts to deliver a release or a session report, the last one
// repeating; each attempt has its own socket retry.
const RETRY_MS = [1_000, 5_000, 15_000, 30_000];

type AgentState = "working" | "blocked" | "idle";
type HerdrRequest = { id: string; method: string; params: Record<string, unknown> };

interface HerdrAgentOptions {
	env?: NodeJS.ProcessEnv;
	/** Pi's own arguments, as the launcher passed them. */
	argv?: readonly string[];
	/** Resolves true only when Herdr accepted the request. */
	send?: (request: HerdrRequest, active: () => boolean) => Promise<boolean>;
}

function acceptedReply(line: string): boolean {
	try {
		return (JSON.parse(line) as { result?: { type?: unknown } } | null)?.result?.type === "ok";
	} catch {
		return false;
	}
}

/** Same socket framing and retry budget as Herdr's bridge; failures never block Pi. */
function socketTransport(env: NodeJS.ProcessEnv): (request: HerdrRequest, active: () => boolean) => Promise<boolean> {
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
	return async (request, active) => (await attempt(request, 500)) ?? (active() ? await attempt(request, 1500) : false) ?? false;
}

export function createHerdrAgentExtension(options: HerdrAgentOptions = {}) {
	return (pi: ExtensionAPI): void => {
		const env = options.env ?? process.env;
		if (env[HERDR_REPORTER_ENV] !== "1" || env.GENTLE_PI_AGENTS_CHILD === "1" || !herdrDetected(env)) return;
		const agent = herdrAgentLabel();
		const paneId = env.HERDR_PANE_ID!;
		const reproducible = !env.GENTLE_SHELL_HOME && resumeReproducesLaunch(options.argv ?? process.argv.slice(2), env);
		const send = options.send ?? socketTransport(env);
		let seq = Date.now() * 1000;
		let sessionRef: Record<string, string | string[]> | undefined;
		// The session Herdr accepted, and the one whose report is still on its way.
		let reportedSession: string | undefined;
		let pendingSession: string | undefined;
		let sessionStartSource: string | undefined;
		let resumeCleared = false;
		// Raised by each handoff and by shutdown, so an older handoff stops.
		let handoff = 0;
		// True until Herdr accepts the release this session needs; holds state reports.
		let clearing = false;
		// Pi replaces this instance on /resume: once shut down it sends nothing
		// more, or a late report would bring the old session's command back.
		let closed = false;
		const active = () => !closed;
		let retryTimer: ReturnType<typeof setTimeout> | undefined;
		let rootSession = false;
		let agentActive = false;
		let blockedCount = 0;
		let blockedMessage: string | undefined;
		let last: { state: AgentState; message?: string } | undefined;
		let queued: { state: AgentState; message?: string } | undefined;
		let draining: Promise<void> | undefined;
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
			const accepted = tail.then(() => active() && send(payload, active)).catch(() => false);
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
			const argv = session === undefined ? undefined : resumeArgv(session, reproducible);
			sessionRef = key && session ? { [key]: session, ...(argv ? { resume_argv: argv } : {}) } : undefined;
		};
		// One report in flight, only the latest state queued behind it. Resolves
		// once no state is left to send.
		const drain = async () => {
			while (queued && !clearing) {
				const next = queued;
				queued = undefined;
				// seq is taken at send time so it rises in the order Herdr receives reports.
				await post(request("pane.report_agent", { state: next.state, message: next.message, seq: ++seq }));
			}
			draining = undefined;
		};
		const publish = (force = false): Promise<void> => {
			const next = blockedCount > 0 ? { state: "blocked" as const, message: blockedMessage }
				: { state: agentActive ? "working" as const : "idle" as const, message: undefined };
			if (force || next.state !== last?.state || next.message !== last?.message) {
				last = next;
				queued = next;
				if (!clearing) draining ??= drain();
			}
			return draining ?? Promise.resolve();
		};

		// Cancelling clears the timer, which leaves this wait unresolved for good.
		const retryWait = (attempt: number) => new Promise<void>((resolve) => {
			retryTimer = setTimeout(resolve, RETRY_MS[Math.min(attempt, RETRY_MS.length - 1)]);
			retryTimer.unref?.();
		});
		const sessionKey = () => sessionRef ? JSON.stringify(sessionRef) : "";
		// Herdr keeps the last `resume_argv` when a report omits it, so a session
		// without a command would reopen an earlier conversation. Only a release
		// clears it; the state report that follows takes the pane back. Pi reloads
		// this extension on /resume, so a fresh instance releases too.
		// Retries until Herdr accepts it; false once a newer handoff or shutdown took over.
		const clearResume = async (current: number): Promise<boolean> => {
			for (let attempt = 0; ; attempt++) {
				const accepted = await post(request("pane.release_agent", { seq: ++seq }, {}));
				if (current !== handoff) return false;
				if (accepted) return true;
				await retryWait(attempt);
			}
		};
		const stopHandoff = () => {
			clearTimeout(retryTimer);
			return ++handoff;
		};
		// Release (when needed), state, session: the order Herdr requires.
		const handOff = async () => {
			const current = stopHandoff();
			const key = sessionKey();
			pendingSession = key;
			if (sessionRef?.resume_argv) resumeCleared = false;
			clearing = !sessionRef?.resume_argv && !resumeCleared;
			if (clearing) {
				if (!(await clearResume(current))) return;
				resumeCleared = true;
				clearing = false;
			}
			// An unaccepted session report leaves the previous command saved, so it is
			// retried without waiting for a turn. The state goes first each time: Herdr
			// refuses the session when it missed the state that takes the pane.
			for (let attempt = 0; ; attempt++) {
				pendingSession = key;
				await publish(true);
				if (current !== handoff) return;
				const accepted = !sessionRef
					|| await post(request("pane.report_agent_session", { seq: ++seq, session_start_source: sessionStartSource }));
				if (current !== handoff) return;
				pendingSession = undefined;
				reportedSession = accepted ? key : undefined;
				if (accepted) {
					sessionStartSource = undefined;
					return;
				}
				// A turn in the meantime starts a new handoff, which cancels this one.
				await retryWait(attempt);
			}
		};
		// Only a new session, a new session_start or an undelivered report starts a
		// handoff. It never holds up the session start or the turn.
		const publishSession = (force: boolean) => {
			if (force || sessionKey() !== (pendingSession ?? reportedSession)) void handOff();
			else void publish();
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
			closed = false;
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
		pi.on("session_shutdown", () => {
			closed = true;
			queued = undefined;
			stopHandoff();
		});
		pi.on("agent_settled", (_event, ctx) => {
			if (!rootSession || ctx.isIdle?.() !== true) return;
			agentActive = false;
			publish();
		});
	};
}

export default createHerdrAgentExtension();
