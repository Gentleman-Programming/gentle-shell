import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createHerdrAgentExtension } from "../extensions/gentle-herdr-agent.ts";

type Handler = (event: any, ctx: ExtensionContext) => unknown;
type Request = { id: string; method: string; params: Record<string, unknown> };

function harness(overrides: NodeJS.ProcessEnv = {}) {
	const handlers = new Map<string, Handler>();
	const events = new Map<string, (data: any) => void>();
	const requests: Request[] = [];
	let idle = true;
	createHerdrAgentExtension({
		env: {
			HERDR_ENV: "1", HERDR_PANE_ID: "pane-1", HERDR_SOCKET_PATH: "/herdr.sock",
			GENTLE_SHELL_HERDR_REPORTER: "1", ...overrides,
		},
		send: async (request) => { requests.push(request as Request); },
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
		fire: async (name: string, event: unknown = {}, context = ctx()) => { await handlers.get(name)?.(event, context); },
		emit: (name: string, data: unknown) => events.get(name)?.(data),
		ctx,
	};
}

const settle = () => new Promise((resolve) => setImmediate(resolve));
const summary = (requests: Request[]) => requests.map(({ method, params }) => [method, params.source, params.agent, params.state, params.message]);

const resumeFor = (session: string) => ["gentle-shell", "--session", session];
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

test("Gentle Shell Herdr reporter omits the resume command when the path has an apostrophe or a control character", async () => {
	// Herdr rejects the whole report with `invalid_resume_argv`, so the state and session still go out without it.
	for (const file of ["/sessions/it's.jsonl", "/sessions/a\nb.jsonl", "/sessions/a\u0007b.jsonl", "/sessions/a\u007fb.jsonl", "/sessions/a\u0085b.jsonl"]) {
		const h = harness();
		await h.fire("session_start", { reason: "startup" }, sessionCtx("/sessions/safe.jsonl"));
		await settle();
		assert.deepEqual(h.requests.map(({ params }) => params.resume_argv), [resumeFor("/sessions/safe.jsonl"), resumeFor("/sessions/safe.jsonl")]);
		h.requests.length = 0;
		await h.fire("session_start", { reason: "resume" }, sessionCtx(file));
		await settle();
		assert.deepEqual(h.requests.map(({ method, params }) => [method, params.agent_session_path, "resume_argv" in params]), [
			["pane.report_agent", file, false], ["pane.report_agent_session", file, false],
		], JSON.stringify(file));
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
		env: { HERDR_ENV: "1", HERDR_PANE_ID: "p", HERDR_SOCKET_PATH: "/s", GENTLE_SHELL_HERDR_REPORTER: "1" },
		send: (request) => {
			requests.push(request as Request);
			return (request as Request).method === "pane.report_agent" && requests.length === 1
				? new Promise<void>((resolve) => { release = resolve; }) : Promise.resolve();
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
