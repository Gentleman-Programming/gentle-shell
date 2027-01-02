import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { ActiveSessionClient, ActiveSessionListener, SessionPresenceRegistry, type ReceivedNotification } from "../lib/agents-session-transport.ts";
import { PEER_MESSAGE_LIMIT } from "../lib/intercom-exchange-limit.ts";
import { PresencePublisher, listPresence } from "../lib/orchestrator-presence.ts";
import install from "../lib/native-orchestrator-peers.ts";

interface Result {
	content: { text: string }[];
	details: { error?: string; gentleAgents?: Record<string, unknown> };
}
interface Tool {
	name: string;
	execute(id: string, params: object, signal: AbortSignal, update: undefined, ctx: object): Promise<Result>;
}

function fixture(t: TestContext) {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "peers-")));
	const previous = process.env.GENTLE_PI_AGENT_HOME;
	const child = process.env.GENTLE_PI_AGENTS_CHILD;
	delete process.env.GENTLE_PI_AGENTS_CHILD;
	process.env.GENTLE_PI_AGENT_HOME = home;
	const stops: (() => Promise<void>)[] = [];
	t.after(async () => {
		if (child !== undefined) process.env.GENTLE_PI_AGENTS_CHILD = child;
		if (previous === undefined) delete process.env.GENTLE_PI_AGENT_HOME;
		else process.env.GENTLE_PI_AGENT_HOME = previous;
		for (const stop of stops) await stop();
		rmSync(home, { recursive: true, force: true });
	});
	async function start(cwd = home) {
		const id = randomUUID();
		const ctx = { cwd, sessionManager: { getSessionId: () => id } };
		const tools = new Map<string, Tool>();
		const handlers = new Map<string, (event: object, ctx: object) => Promise<void>>();
		const incoming: { message: unknown; options: unknown }[] = [];
		install({
			on: (name: string, handler: (event: object, ctx: object) => Promise<void>) => handlers.set(name, handler),
			registerTool: (tool: Tool) => tools.set(tool.name, tool),
			sendMessage: (message: unknown, options: unknown) => incoming.push({ message, options }),
		} as never);
		assert.deepEqual([...tools.keys()].sort(), ["orchestrator_consult", "orchestrator_list", "orchestrator_send_message", "orchestrator_session_id"]);
		const stop = () => handlers.get("session_shutdown")!({}, ctx);
		stops.push(stop);
		await handlers.get("session_start")!({}, ctx);
		const call = (name: string, args = {}, signal = new AbortController().signal) => tools.get(`orchestrator_${name}`)!.execute("call", args, signal, undefined, { ...ctx });
		const send = (target: string, message: string, signal?: AbortSignal) => call("send_message", { recipient_session_id: target, message, reason: "Check the review" }, signal);
		return { call, send, incoming, id, stop };
	}
	return { start, home };
}

test("independent native parents discover, consult and exchange attributed follow-ups; shutdown withdraws both publications", async t => {
	const { home, start } = fixture(t);
	const a = await start(), b = await start();
	assert.equal((await a.call("session_id")).details.gentleAgents?.senderSessionId, a.id);
	assert.deepEqual(JSON.parse((await a.call("list")).content[0].text).map((p: { sessionId: string }) => p.sessionId), [b.id]);
	const receipt = JSON.parse((await a.call("consult", { recipient_session_id: b.id })).content[0].text);
	assert.equal(receipt.snapshot.workspace, Array.from(home).length > 120 ? null : home);
	assert.equal(receipt.authority, "none");
	assert.equal(receipt.ownerReply, false);
	assert.deepEqual(b.incoming, []);
	for (const [from, to, body] of [[a, b, "Review?"], [b, a, "Reviewed."]] as const) {
		const result = await from.send(to.id, body);
		const id = result.details.gentleAgents?.messageId;
		assert.ok(id);
		assert.match(result.content[0].text, /accepted for delivery; it is not a delivery or read receipt/);
		assert.partialDeepStrictEqual(to.incoming, [{
			message: { customType: "gentle-agents.orchestrator-message", display: true,
				content: `Session message from ${from.id} (correlation ${id}): ${body}`,
				details: { gentleAgents: { senderSessionId: from.id, recipientSessionId: to.id, correlationId: id, direction: "incoming", message: body } } },
			options: { triggerTurn: true, deliverAs: "followUp" },
		}]);
	}
	await b.stop();
	assert.equal((await a.call("list")).content[0].text, "[]");
	assert.equal(listPresence(home).entries.length, 1);
	assert.equal((await a.send(b.id, "late")).details.error, "not accepted");
	assert.equal(b.incoming.length, 1);
});

test("long workspace identity is exact without exposing a path or digest in list or consult", async t => {
	const { home, start } = fixture(t);
	const prefix = join(home, "p".repeat(121));
	const workspace = join(prefix, "one");
	const other = join(prefix, "two");
	mkdirSync(workspace, { recursive: true });
	mkdirSync(other);
	const a = await start(workspace), b = await start(workspace), c = await start(other);
	const listed = await a.call("list");
	assert.deepEqual(JSON.parse(listed.content[0].text), [{ sessionId: b.id, label: "one", workspace: "" }]);
	const consult = await a.call("consult", { recipient_session_id: b.id });
	const receipt = JSON.parse(consult.content[0].text);
	assert.equal(receipt.status, "available");
	assert.equal(receipt.snapshot.workspace, null);
	assert.doesNotMatch(JSON.stringify([listed, consult]), /pppppp|workspaceHash|workspaceDigest/);
	assert.equal((await a.send(b.id, "same workspace")).details.gentleAgents?.state, "accepted");
	assert.equal(b.incoming.length, 1);
	assert.equal(JSON.parse((await a.call("consult", { recipient_session_id: c.id })).content[0].text).status, "unavailable");
	assert.equal((await a.send(c.id, "same prefix")).details.error, "not accepted");
	assert.deepEqual(c.incoming, []);
	const unsafe = join(prefix, "bad  name");
	const d = await start(unsafe), e = await start(unsafe);
	assert.equal((await d.call("list")).content[0].text, "[]");
	assert.equal((await d.send(e.id, "unsafe")).details.error, "not accepted");
	assert.deepEqual(e.incoming, []);
});

test("native tools require explicit local recipients and reasons, reject cancellation and hide other workspaces", async t => {
	const { home, start } = fixture(t);
	const other = join(home, "other");
	mkdirSync(other);
	const a = await start(), b = await start(other);
	assert.equal((await a.call("list")).content[0].text, "[]");
	const receipt = JSON.parse((await a.call("consult", { recipient_session_id: b.id })).content[0].text);
	assert.equal(receipt.status, "unavailable");
	assert.equal(receipt.snapshot, undefined);
	assert.equal((await a.send(b.id, "blocked")).details.error, "not accepted");
	const c = await start();
	assert.equal((await a.send(`remote/${c.id}`, "blocked")).details.error, "invalid input");
	assert.equal((await a.call("send_message", { message: "blocked", reason: "review this" })).details.error, "invalid input");
	assert.equal((await a.call("send_message", { recipient_session_id: c.id, message: "blocked", reason: "short" })).details.error, "invalid input");
	assert.equal((await a.send(c.id, "cancelled", AbortSignal.abort())).details.error, "cancelled");
	assert.deepEqual(b.incoming, []);
	assert.deepEqual(c.incoming, []);
});

for (const expires of ["sender", "receiver"]) test(`${expires} timeout during discovery cannot deliver a native follow-up or spend the sender's budget`, { skip: process.platform === "win32" }, async t => {
	const { start } = fixture(t);
	// Wait for the receiver to clear its callback timer on disconnect before releasing discovery.
	const disconnected = Promise.withResolvers<void>();
	const clear = clearTimeout;
	const watch = t.mock.method(globalThis, "clearTimeout", (handle: NodeJS.Timeout) => {
		clear(handle);
		disconnected.resolve();
	});
	const first = await start();
	watch.mock.restore();
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const second = await start();
	const [sender, receiver] = expires === "sender" ? [second, first] : [first, second];
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const list = SessionPresenceRegistry.prototype.listActivations;
	t.mock.method(SessionPresenceRegistry.prototype, "listActivations", async function (this: SessionPresenceRegistry, exclude?: string) {
		const records = await list.call(this, exclude);
		if (exclude === receiver.id) {
			entered.resolve();
			await release.promise;
		}
		return records;
	});
	const pending = sender.send(receiver.id, "expired");
	await entered.promise;
	t.mock.timers.tick(2000);
	assert.equal((await pending).details.error, "not accepted");
	if (expires === "sender") await disconnected.promise;
	release.resolve();
	await new Promise<void>(resolve => setImmediate(resolve));
	assert.deepEqual(receiver.incoming, []);
	for (let i = 0; i < PEER_MESSAGE_LIMIT.messages; i++) {
		assert.equal((await sender.send(receiver.id, "fresh")).details.gentleAgents?.state, "accepted");
	}
	assert.equal(receiver.incoming.length, PEER_MESSAGE_LIMIT.messages);
});

test("Pi transport interoperates in both directions only with a matching workspace and within the loop budget", { skip: process.platform === "win32" }, async t => {
	const { home, start } = fixture(t);
	const workspace = join(home, "w".repeat(121), "repo");
	mkdirSync(workspace, { recursive: true });
	const native = await start(workspace);
	const registry = await SessionPresenceRegistry.create(home);
	const received: ReceivedNotification[] = [];
	const listener = new ActiveSessionListener(registry, "pi", async message => { received.push(message); });
	const client = new ActiveSessionClient(registry, "pi");
	const presence = PresencePublisher.start({ profile: home, sessionId: "pi", label: "Pi", activity: [] });
	try {
		await listener.start();
		await assert.rejects(client.sendNotification(native.id, "unpublished"));
		presence.updateDiscovery(listener.record!, { workspace: join(workspace, "other"), tasks: [] });
		await assert.rejects(client.sendNotification(native.id, "different workspace"));
		assert.deepEqual(native.incoming, []);
		presence.updateDiscovery(listener.record!, { workspace, tasks: [] });
		const result = await native.send("pi", "check");
		assert.deepEqual(received, [{ senderSessionId: native.id, message: "check", id: result.details.gentleAgents?.messageId }]);
		for (let i = 0; i < PEER_MESSAGE_LIMIT.messages; i++) await client.sendNotification(native.id, "reply");
		await assert.rejects(client.sendNotification(native.id, "loop"), { code: "remote_paused" });
		assert.equal(native.incoming.length, PEER_MESSAGE_LIMIT.messages);
		await native.stop();
		assert.deepEqual(await registry.list("pi"), []);
	} finally {
		client.close();
		presence.dispose();
		await listener.close();
	}
});
