import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createHerdrAgentExtension } from "../extensions/gentle-herdr-agent.ts";
import { buildPiInvocation, parseLauncherArgs } from "../lib/gentle-shell-launcher.ts";

type Handler = (event: any, ctx: ExtensionContext) => unknown;
type Request = { id: string; method: string; params: Record<string, unknown> };

function harness(overrides: NodeJS.ProcessEnv = {}, argv: string[] = []) {
	const handlers = new Map<string, Handler>();
	const events = new Map<string, (data: any) => void>();
	const requests: Request[] = [];
	let idle = true;
	let reply: (request: Request) => boolean | Promise<boolean> = () => true;
	createHerdrAgentExtension({
		argv,
		env: {
			HERDR_ENV: "1", HERDR_PANE_ID: "pane-1", HERDR_SOCKET_PATH: "/herdr.sock",
			GENTLE_SHELL_HERDR_REPORTER: "1", GENTLE_SHELL_HERDR_INSTALLED_PACKAGE: "1", ...overrides,
		},
		send: async (request) => { requests.push(request as Request); return reply(request as Request); },
	})({
		on: (name: string, fn: Handler) => handlers.set(name, fn),
		events: { on: (name: string, fn: (data: any) => void) => { events.set(name, fn); return () => events.delete(name); } },
	} as unknown as ExtensionAPI);
	const ctx = (mode = "tui") => ({
		mode, isIdle: () => idle,
		sessionManager: { getSessionFile: () => "/sessions/root.jsonl", getSessionId: () => "root" },
	}) as unknown as ExtensionContext;
	return {
		requests, handlers, events,
		setIdle: (value: boolean) => { idle = value; },
		setReply: (value: (request: Request) => boolean | Promise<boolean>) => { reply = value; },
		fire: async (name: string, event: unknown = {}, context = ctx()) => { await handlers.get(name)?.(event, context); },
		emit: (name: string, data: unknown) => events.get(name)?.(data),
		ctx,
	};
}

// Retry timers run on the mocked clock, so no test depends on real elapsed time.
const advance = async (t: test.TestContext, ms: number) => { await settle(); t.mock.timers.tick(ms); await settle(); };
const settle = () => new Promise((resolve) => setImmediate(resolve));
const summary = (requests: Request[]) => requests.map(({ method, params }) => [method, params.source, params.agent, params.state, params.message]);

const resumeFor = (session: string) => ["gentle-shell", "--isolated", "--session", session];
const sessionCtx = (file: string | undefined, id = "id") => ({ mode: "tui", isIdle: () => true,
	sessionManager: { getSessionFile: () => file, getSessionId: () => id } }) as unknown as ExtensionContext;

test("Gentle Shell reports as pi from its own source, with session and lifecycle states", async () => {
	const h = harness();
	await h.fire("session_start", { reason: "startup" });
	await settle();
	h.setIdle(false);
	await h.fire("agent_start");
	h.emit("herdr:blocked", { active: true, label: "Waiting for a choice" });
	await settle();
	h.emit("herdr:blocked", { active: false });
	h.setIdle(true);
	await h.fire("agent_settled");
	await settle(); await settle();
	assert.deepEqual(summary(h.requests).filter(([method]) => method === "pane.report_agent").map(([, , , state, message]) => [state, message]), [
		["idle", undefined], ["working", undefined], ["blocked", "Waiting for a choice"], ["working", undefined], ["idle", undefined],
	]);
	for (const request of h.requests) {
		assert.equal(request.params.source, "gentle-shell");
		// Herdr drops a resume whose agent is not the detected one (herdrdev/herdr#5464).
		assert.equal(request.params.agent, "pi");
		assert.equal(request.params.agent_session_path, "/sessions/root.jsonl");
	}
	const seqs = h.requests.map((request) => request.params.seq as number);
	assert.deepEqual([...new Set(seqs)].sort((a, b) => a - b), seqs);
});

test("Gentle Shell Herdr reporter sends the resume command on both reports", async () => {
	const h = harness();
	await h.fire("session_start", { reason: "startup" });
	await h.fire("agent_start");
	await settle(); await settle();
	assert.deepEqual([...new Set(h.requests.map((request) => request.method))].sort(), ["pane.report_agent", "pane.report_agent_session"]);
	for (const request of h.requests) assert.deepEqual(request.params.resume_argv, resumeFor("/sessions/root.jsonl"), request.method);
	// Without a session file the id is the resumable reference.
	const byId = harness();
	await byId.fire("session_start", { reason: "startup" }, sessionCtx(undefined, "id-1"));
	await settle();
	assert.equal(byId.requests.length, 2);
	for (const request of byId.requests) assert.deepEqual(request.params.resume_argv, resumeFor("id-1"), request.method);
});

test("Gentle Shell Herdr reporter sends the first state report before the session report", async () => {
	// Herdr answers `resume_not_accepted` to a source that does not hold the pane yet.
	const h = harness();
	await h.fire("session_start", { reason: "startup" });
	await settle();
	assert.deepEqual(h.requests.map(({ method, params }) => [method, params.state, params.session_start_source]), [
		["pane.report_agent", "idle", undefined],
		["pane.report_agent_session", undefined, "startup"],
	]);
	assert.ok((h.requests[1].params.seq as number) > (h.requests[0].params.seq as number));
});

test("Gentle Shell Herdr reporter replaces the saved resume command on /new and /resume", async () => {
	const h = harness();
	const steps = [["startup", "/sessions/root.jsonl"], ["new", "/sessions/next.jsonl"], ["resume", "/sessions/old.jsonl"]];
	for (const [reason, file] of steps) {
		h.requests.length = 0;
		await h.fire("session_start", { reason }, sessionCtx(file));
		await settle();
		assert.deepEqual(h.requests.map(({ method, params }) => [method, params.session_start_source, params.agent_session_path, params.resume_argv]), [
			["pane.report_agent", undefined, file, resumeFor(file)],
			["pane.report_agent_session", reason, file, resumeFor(file)],
		]);
	}
	// An unchanged session is not re-reported on an agent turn.
	h.requests.length = 0;
	await h.fire("agent_start", {}, sessionCtx("/sessions/old.jsonl"));
	await settle();
	assert.deepEqual(h.requests.map(({ method, params }) => [method, params.resume_argv]), [["pane.report_agent", resumeFor("/sessions/old.jsonl")]]);
});

test("Gentle Shell Herdr reporter clears the saved resume command when the path has an apostrophe or a control character", async () => {
	// Herdr rejects the whole report with `invalid_resume_argv`, and keeps the previous command when
	// `resume_argv` is omitted or null: only a release clears it. Pi builds a new extension instance on
	// /resume, so the release cannot depend on what this instance reported before.
	for (const file of ["/sessions/it's.jsonl", "/sessions/a\nb.jsonl", "/sessions/a\u0007b.jsonl", "/sessions/a\u007fb.jsonl", "/sessions/a\u0085b.jsonl"]) {
		const h = harness();
		await h.fire("session_start", { reason: "resume" }, sessionCtx(file));
		await settle(); await settle();
		assert.deepEqual(h.requests.map(({ method, params }) => [method, params.source, params.agent, params.agent_session_path, "resume_argv" in params]), [
			["pane.release_agent", "gentle-shell", "pi", undefined, false],
			["pane.report_agent", "gentle-shell", "pi", file, false],
			["pane.report_agent_session", "gentle-shell", "pi", file, false],
		], JSON.stringify(file));
		const seqs = h.requests.map((request) => request.params.seq as number);
		assert.ok(seqs[0] < seqs[1] && seqs[1] < seqs[2]);
		// Cleared once: an unchanged session does not release the pane again.
		h.requests.length = 0;
		await h.fire("agent_start", {}, sessionCtx(file));
		await settle();
		assert.deepEqual(h.requests.map(({ method }) => method), ["pane.report_agent"]);
		// A safe session afterwards saves its command without a release.
		h.requests.length = 0;
		await h.fire("session_start", { reason: "resume" }, sessionCtx("/sessions/safe.jsonl"));
		await settle(); await settle();
		assert.deepEqual(h.requests.map(({ method, params }) => [method, params.resume_argv]), [
			["pane.report_agent", resumeFor("/sessions/safe.jsonl")], ["pane.report_agent_session", resumeFor("/sessions/safe.jsonl")],
		]);
	}
});

test("Gentle Shell Herdr reporter retries a failed release at a capped delay and holds every report until Herdr accepts it", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const h = harness();
	const unsafe = sessionCtx("/sessions/it's.jsonl");
	const methods = () => h.requests.map(({ method }) => method);
	h.setReply(({ method }) => method !== "pane.release_agent");
	await h.fire("session_start", { reason: "resume" }, unsafe);
	let releases = 1;
	// 1, 5, 15 and 30 s, then every 30 s for as long as it takes.
	for (const delay of [1_000, 5_000, 15_000, 30_000, 30_000, 30_000, 30_000]) {
		await advance(t, delay - 1);
		assert.equal(h.requests.length, releases, `before ${delay}`);
		await advance(t, 1);
		assert.equal(h.requests.length, ++releases, `after ${delay}`);
	}
	// State changes meanwhile are held, and an agent turn starts no second retry.
	await h.fire("agent_start", {}, unsafe);
	h.emit("herdr:blocked", { active: true, label: "Waiting for a choice" });
	await settle();
	assert.deepEqual([...new Set(methods())], ["pane.release_agent"]);
	assert.equal(h.requests.length, releases);
	h.setReply(() => true);
	h.requests.length = 0;
	await advance(t, 30_000);
	await settle();
	// Only the latest state goes out, after the accepted release.
	assert.deepEqual(h.requests.map(({ method, params }) => [method, params.state, params.message, params.session_start_source]), [
		["pane.release_agent", undefined, undefined, undefined],
		["pane.report_agent", "blocked", "Waiting for a choice", undefined],
		["pane.report_agent_session", undefined, undefined, "resume"],
	]);
	const seqs = h.requests.map((request) => request.params.seq as number);
	assert.deepEqual([...new Set(seqs)].sort((a, b) => a - b), seqs);
	// Done: no timer is left, and later states go out as usual.
	h.requests.length = 0;
	await advance(t, 60_000);
	assert.deepEqual(methods(), []);
	h.emit("herdr:blocked", { active: false });
	await settle();
	assert.deepEqual(h.requests.map(({ params }) => params.state), ["working"]);
});

test("Gentle Shell Herdr reporter holds a state queued behind an in-flight one when the release fails", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const h = harness();
	let answer: (() => void) | undefined;
	let refuse = true;
	h.setReply(({ method }) => method === "pane.report_agent" && !answer
		? new Promise<boolean>((resolve) => { answer = () => resolve(true); }) : method !== "pane.release_agent" || !refuse);
	await h.fire("session_start", { reason: "startup" });
	await settle();
	h.emit("herdr:blocked", { active: true, label: "x" });
	await h.fire("session_start", { reason: "resume" }, sessionCtx("/sessions/it's.jsonl"));
	answer?.();
	await settle(); await settle();
	assert.deepEqual(h.requests.map(({ method }) => method), ["pane.report_agent", "pane.release_agent"]);
	refuse = false;
	await advance(t, 1_000);
	await settle();
	assert.deepEqual(h.requests.slice(2).map(({ method, params }) => [method, params.state]), [
		["pane.release_agent", undefined], ["pane.report_agent", "blocked"], ["pane.report_agent_session", undefined],
	]);
});

test("Gentle Shell Herdr reporter stops retrying a release on a new session and on shutdown", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const refuse = ({ method }: Request) => method !== "pane.release_agent";
	const methods = (h: ReturnType<typeof harness>) => h.requests.map(({ method }) => method);
	const unsafe = sessionCtx("/sessions/it's.jsonl");
	const moved = harness();
	moved.setReply(refuse);
	await moved.fire("session_start", { reason: "resume" }, unsafe);
	await settle();
	await moved.fire("session_start", { reason: "resume" }, sessionCtx("/sessions/safe.jsonl"));
	await advance(t, 60_000);
	await advance(t, 60_000);
	assert.deepEqual(methods(moved), ["pane.release_agent", "pane.report_agent", "pane.report_agent_session"]);

	const closed = harness();
	closed.setReply(refuse);
	await closed.fire("session_start", { reason: "resume" }, unsafe);
	await settle();
	await closed.fire("session_shutdown", { reason: "quit" }, unsafe);
	await advance(t, 60_000);
	await advance(t, 60_000);
	assert.deepEqual(methods(closed), ["pane.release_agent"]);
});

test("Gentle Shell Herdr reporter sends release, state, session when a state report is in flight", async () => {
	const h = harness();
	let answer: (() => void) | undefined;
	h.setReply(({ method }) => method === "pane.report_agent" && !answer
		? new Promise<boolean>((resolve) => { answer = () => resolve(true); }) : true);
	await h.fire("session_start", { reason: "startup" });
	await settle();
	await h.fire("session_start", { reason: "resume" }, sessionCtx("/sessions/it's.jsonl"));
	await settle();
	assert.deepEqual(h.requests.map(({ method }) => method), ["pane.report_agent"]);
	h.requests.length = 0;
	answer?.();
	await settle(); await settle();
	const sent = h.requests.map(({ method, params }) => [method, params.agent_session_path]);
	assert.deepEqual(sent.slice(sent.findIndex(([method]) => method === "pane.release_agent")), [
		["pane.release_agent", undefined],
		["pane.report_agent", "/sessions/it's.jsonl"],
		["pane.report_agent_session", "/sessions/it's.jsonl"],
	]);
});

test("Gentle Shell Herdr reporter saves no resume command when GENTLE_SHELL_HOME moved the isolated home", async () => {
	// The restored shell may not have the variable, and the command would then open another home.
	const h = harness({ GENTLE_SHELL_HOME: "/elsewhere/agent" });
	await h.fire("session_start", { reason: "startup" });
	await settle(); await settle();
	assert.deepEqual(h.requests.map(({ method, params }) => [method, "resume_argv" in params]), [
		["pane.release_agent", false], ["pane.report_agent", false], ["pane.report_agent_session", false],
	]);
});

test("Gentle Shell Herdr reporter saves a resume command only for a launch that command reproduces", async () => {
	const launch = (typed: string[], takeOver = false) => {
		const { command: _command, args, env } = buildPiInvocation({
			runtime: { kind: "path", command: "pi", args: [] },
			home: { mode: "isolated", dir: "/home/u/.gentle-shell/agent", source: "default" },
			packageRoot: "/pkg", declaration: undefined, takeOver, otherPackagePaths: ["/other"], looseExtensionEntries: ["/loose.ts"],
			passthrough: parseLauncherArgs(typed).passthrough, baseEnv: {}, homedir: "/home/u", cwd: "/work",
		});
		return harness(env as NodeJS.ProcessEnv, args);
	};
	const report = async (h: ReturnType<typeof harness>) => {
		await h.fire("session_start", { reason: "startup" });
		await settle(); await settle();
		return h.requests.map(({ method, params }) => [method, params.resume_argv]);
	};
	const argv = resumeFor("/sessions/root.jsonl");
	const saved = [["pane.report_agent", argv], ["pane.report_agent_session", argv]];
	const cleared = [["pane.release_agent", undefined], ["pane.report_agent", undefined], ["pane.report_agent_session", undefined]];
	for (const typed of [[], ["--isolated"], ["--isolated", "--session", "/s.jsonl"], ["-c"], ["--continue"], ["-r"], ["--resume"],
		["--session-id", "x"], ["--fork", "x"], ["--name", "--odd"], ["-n", "x"], ["--mode", "text"], ["--verbose"],
		["--tui-mode", "regular"], ["--use-theme", "x"], ["fix the bug", "@notes.md"]]) {
		assert.deepEqual(await report(launch(typed)), saved, JSON.stringify(typed));
	}
	assert.deepEqual(await report(launch([], true)), saved, "take-over arguments are the launcher's own");
	for (const typed of [["--tools", "read"], ["-t", "read"], ["--exclude-tools", "bash"], ["-xt", "bash"], ["--no-tools"], ["-nt"],
		["--no-builtin-tools"], ["-nbt"], ["--no-mcp"], ["-e", "/mine.ts"], ["--extension", "/mine.ts"], ["--no-extensions"],
		["--skill", "/s"], ["--no-skills"], ["-ns"], ["--prompt-template", "/p"], ["-np"], ["--theme", "/t"], ["--no-themes"],
		["--no-context-files"], ["-nc"], ["--system-prompt", "x"], ["--append-system-prompt", "x"], ["--model", "x"], ["--provider", "x", "--model", "y"],
		["--models", "x"], ["--thinking", "high"], ["--api-key", "x"], ["--approve"], ["-a"], ["--no-approve"], ["-na"], ["--offline"],
		["--session-dir", "/d"], ["--no-session"], ["--mode"], ["--session"], ["--session=x"], ["--from-an-extension"], ["-c", "fix", "--tools", "read"]]) {
		assert.deepEqual(await report(launch(typed)), cleared, JSON.stringify(typed));
	}
});

test("Gentle Shell Herdr reporter saves no resume command unless the launcher says the installed package is loaded", async () => {
	// The command would load the installed package instead of the one --package-root chose.
	for (const value of [undefined, "", "0"]) {
		const h = harness({ GENTLE_SHELL_HERDR_INSTALLED_PACKAGE: value });
		await h.fire("session_start", { reason: "startup" });
		await settle(); await settle();
		assert.deepEqual(h.requests.map(({ method, params }) => [method, "resume_argv" in params]), [
			["pane.release_agent", false], ["pane.report_agent", false], ["pane.report_agent_session", false],
		], String(value));
	}
});

test("Gentle Shell Herdr reporter resends a session report Herdr did not accept", async () => {
	const h = harness();
	h.setReply(({ method }) => method !== "pane.report_agent_session");
	await h.fire("session_start", { reason: "resume" });
	await settle(); await settle();
	h.setReply(() => true);
	h.requests.length = 0;
	await h.fire("agent_start");
	await settle(); await settle();
	assert.deepEqual(h.requests.map(({ method, params }) => [method, params.session_start_source, params.resume_argv]), [
		["pane.report_agent", undefined, resumeFor("/sessions/root.jsonl")],
		["pane.report_agent_session", "resume", resumeFor("/sessions/root.jsonl")],
	]);
	// Accepted now, so the next turn does not send it again.
	h.requests.length = 0;
	await h.fire("agent_start");
	await settle();
	assert.deepEqual(h.requests, []);
});

test("Gentle Shell Herdr reporter keeps retrying an unaccepted session report while the pane is idle", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const h = harness();
	await h.fire("session_start", { reason: "startup" }, sessionCtx("/sessions/first.jsonl"));
	await settle(); await settle();
	h.requests.length = 0;
	// Neither report with the replacement command gets through.
	h.setReply(() => false);
	await h.fire("session_start", { reason: "resume" }, sessionCtx("/sessions/second.jsonl"));
	await settle();
	const pair = ["pane.report_agent", "pane.report_agent_session"];
	const expected = [...pair];
	for (const delay of [1_000, 5_000, 15_000, 30_000, 30_000, 30_000]) {
		await advance(t, delay - 1);
		assert.deepEqual(h.requests.map(({ method }) => method), expected, `before ${delay}`);
		await advance(t, 1);
		await settle();
		expected.push(...pair);
		assert.deepEqual(h.requests.map(({ method }) => method), expected, `after ${delay}`);
	}
	h.setReply(() => true);
	h.requests.length = 0;
	await advance(t, 30_000);
	await settle();
	assert.deepEqual(h.requests.map(({ method, params }) => [method, params.session_start_source, params.resume_argv]), [
		["pane.report_agent", undefined, resumeFor("/sessions/second.jsonl")],
		["pane.report_agent_session", "resume", resumeFor("/sessions/second.jsonl")],
	]);
	// Accepted: no timer is left.
	h.requests.length = 0;
	await advance(t, 60_000);
	assert.deepEqual(h.requests, []);
});

test("Gentle Shell Herdr reporter stops retrying a session report on a new session and on shutdown", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	for (const next of ["session_start", "session_shutdown"]) {
		const h = harness();
		h.setReply(() => false);
		await h.fire("session_start", { reason: "resume" }, sessionCtx("/sessions/first.jsonl"));
		await settle(); await settle();
		h.setReply(() => true);
		h.requests.length = 0;
		await h.fire(next, { reason: "resume" }, sessionCtx("/sessions/second.jsonl"));
		await advance(t, 60_000);
		await advance(t, 60_000);
		assert.deepEqual(h.requests.map(({ params }) => params.agent_session_path),
			next === "session_start" ? ["/sessions/second.jsonl", "/sessions/second.jsonl"] : [], next);
	}
});

test("Gentle Shell Herdr reporter sends nothing queued once its session shut down", async () => {
	// Pi replaces the reporter on /resume; a late report would bring the old command back.
	const h = harness();
	let answer: (() => void) | undefined;
	h.setReply(() => new Promise<boolean>((resolve) => { answer = () => resolve(true); }));
	await h.fire("session_start", { reason: "startup" });
	await settle();
	h.emit("herdr:blocked", { active: true, label: "x" }); // Queued behind the first state.
	await h.fire("session_shutdown", { reason: "resume" });
	h.emit("herdr:blocked", { active: false });
	answer?.();
	await settle(); await settle();
	assert.deepEqual(h.requests.map(({ params }) => params.state), ["idle"]);

	// The same for a report already handed to the send queue.
	const posted = harness();
	const answers: Array<() => void> = [];
	posted.setReply(() => new Promise<boolean>((resolve) => { answers.push(() => resolve(true)); }));
	await posted.fire("session_start", { reason: "startup" });
	await settle();
	await posted.fire("session_start", { reason: "resume" }, sessionCtx("/sessions/it's.jsonl")); // Release waits for the state.
	await posted.fire("session_shutdown", { reason: "resume" });
	answers.shift()?.();
	await settle(); await settle();
	assert.deepEqual(posted.requests.map(({ method }) => method), ["pane.report_agent"]);
});

test("Gentle Shell Herdr transport does not repeat an unanswered report after shutdown", { skip: process.platform === "win32" }, async () => {
	const dir = mkdtempSync(join(tmpdir(), "herdr-agent-"));
	const socketPath = join(dir, "h.sock");
	const handlers = new Map<string, Handler>();
	const ctx = sessionCtx("/sessions/root.jsonl");
	for (const shutdown of [false, true]) {
		let connections = 0;
		let closed: () => void = () => {};
		const done = new Promise<void>((resolve) => { closed = resolve; });
		const server = net.createServer((socket) => {
			socket.on("error", () => {});
			connections += 1;
			socket.once("data", async () => {
				if (shutdown) await handlers.get("session_shutdown")!({ reason: "resume" }, ctx);
				socket.destroy();
				if (shutdown || connections === 2) closed();
			});
		});
		await new Promise<void>((resolve) => server.listen(socketPath, resolve));
		try {
			createHerdrAgentExtension({ argv: [], env: { HERDR_ENV: "1", HERDR_PANE_ID: "p", HERDR_SOCKET_PATH: socketPath, GENTLE_SHELL_HERDR_REPORTER: "1", GENTLE_SHELL_HERDR_INSTALLED_PACKAGE: "1" } })(
				{ on: (name: string, fn: Handler) => handlers.set(name, fn), events: { on: () => () => {} } } as unknown as ExtensionAPI);
			await handlers.get("session_start")!({ reason: "startup" }, ctx);
			await done;
			if (shutdown) {
				await new Promise((resolve) => setTimeout(resolve, 100));
				assert.equal(connections, 1);
			}
			await handlers.get("session_shutdown")!({ reason: "quit" }, ctx);
		} finally {
			await new Promise((resolve) => server.close(resolve));
		}
	}
	rmSync(dir, { recursive: true, force: true });
});

test("Gentle Shell Herdr transport counts a session report as delivered only when Herdr answers ok", { skip: process.platform === "win32" }, async () => {
	const dir = mkdtempSync(join(tmpdir(), "herdr-agent-"));
	const socketPath = join(dir, "h.sock");
	const received: string[] = [];
	let accept = false;
	const server = net.createServer((socket) => {
		socket.on("error", () => {});
		let line = "";
		socket.setEncoding("utf8");
		socket.on("data", (chunk: string) => {
			if (line.includes("\n")) return;
			line += chunk;
			if (!line.includes("\n")) return;
			const { id, method } = JSON.parse(line.slice(0, line.indexOf("\n"))) as Request;
			// The reporter closes its socket once it has read the answer.
			socket.once("close", () => received.push(method));
			const ok = accept || method !== "pane.report_agent_session";
			socket.end(`${JSON.stringify(ok ? { id, result: { type: "ok" } } : { id, error: { code: "resume_not_accepted", message: "no" } })}\n`);
		});
	});
	await new Promise<void>((resolve) => server.listen(socketPath, resolve));
	// Resolves once `count` requests in total were answered and the answers read.
	const until = async (count: number) => {
		const deadline = Date.now() + 10_000;
		while (received.length < count) {
			assert.ok(Date.now() < deadline, `timed out with ${JSON.stringify(received)}`);
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
		await settle();
	};
	try {
		const handlers = new Map<string, Handler>();
		createHerdrAgentExtension({ env: { HERDR_ENV: "1", HERDR_PANE_ID: "p", HERDR_SOCKET_PATH: socketPath, GENTLE_SHELL_HERDR_REPORTER: "1", GENTLE_SHELL_HERDR_INSTALLED_PACKAGE: "1" } })(
			{ on: (name: string, fn: Handler) => handlers.set(name, fn), events: { on: () => () => {} } } as unknown as ExtensionAPI);
		const ctx = sessionCtx("/sessions/root.jsonl");
		await handlers.get("session_start")!({ reason: "startup" }, ctx);
		await until(2);
		accept = true;
		await handlers.get("agent_start")!({}, ctx);
		await until(4);
		// Accepted now: this turn sends nothing, and the settled state comes right after.
		await handlers.get("agent_start")!({}, ctx);
		await handlers.get("agent_settled")!({}, ctx);
		await until(5);
		// Reports are serial, so an on-the-spot retry of the rejected one would show here.
		assert.deepEqual(received, [
			"pane.report_agent", "pane.report_agent_session", "pane.report_agent", "pane.report_agent_session", "pane.report_agent",
		]);
	} finally {
		await new Promise((resolve) => server.close(resolve));
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Gentle Shell Herdr reporter stays silent without the launcher handoff, outside Herdr, in children and headless modes", async () => {
	for (const overrides of [{ GENTLE_SHELL_HERDR_REPORTER: undefined }, { GENTLE_SHELL_HERDR_REPORTER: "0" },
		{ HERDR_ENV: undefined }, { HERDR_PANE_ID: "" }, { HERDR_SOCKET_PATH: "" }, { GENTLE_PI_AGENTS_CHILD: "1" }]) {
		const h = harness(overrides);
		assert.equal(h.handlers.size, 0, JSON.stringify(overrides));
	}
	for (const mode of ["rpc", "json", "print"]) {
		const h = harness();
		await h.fire("session_start", { reason: "startup" }, h.ctx(mode));
		await h.fire("agent_start", {}, h.ctx(mode));
		h.emit("herdr:blocked", { active: true, label: "x" });
		await settle();
		assert.deepEqual(h.requests, [], mode);
	}
});

test("Gentle Shell Herdr reporter keeps only the latest queued state while a report is in flight", async () => {
	const requests: Request[] = [];
	let release: (() => void) | undefined;
	const handlers = new Map<string, Handler>();
	createHerdrAgentExtension({
		env: { HERDR_ENV: "1", HERDR_PANE_ID: "p", HERDR_SOCKET_PATH: "/s", GENTLE_SHELL_HERDR_REPORTER: "1", GENTLE_SHELL_HERDR_INSTALLED_PACKAGE: "1" },
		send: (request) => {
			requests.push(request as Request);
			return (request as Request).method === "pane.report_agent" && requests.length === 1
				? new Promise<boolean>((resolve) => { release = () => resolve(true); }) : Promise.resolve(true);
		},
	})({ on: (name: string, fn: Handler) => handlers.set(name, fn), events: { on: () => () => {} } } as unknown as ExtensionAPI);
	let idle = true;
	const ctx = { mode: "tui", isIdle: () => idle, sessionManager: { getSessionFile: () => undefined, getSessionId: () => "id-1" } } as unknown as ExtensionContext;
	await handlers.get("session_start")!({ reason: "startup" }, ctx);
	await settle();
	idle = false; await handlers.get("agent_start")!({}, ctx);
	idle = true; await handlers.get("agent_settled")!({}, ctx);
	idle = false; await handlers.get("agent_start")!({}, ctx);
	release?.();
	await settle(); await settle();
	const states = requests.filter((request) => request.method === "pane.report_agent").map((request) => request.params.state);
	assert.deepEqual(states, ["idle", "working"]);
	assert.equal(requests.at(-1)?.params.agent_session_id, "id-1");
});
