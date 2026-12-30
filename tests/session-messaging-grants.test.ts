import assert from "node:assert/strict";
import test from "node:test";
import { authorizeRemoteMessage, normalizeMessagingReason } from "../lib/session-messaging-grants.ts";

// The question before a message goes to a linked machine that is neither on the tailnet nor trusted (S37).

const REASON = "because the peer needs an update";
const REMOTE = { peer: "workbox", label: "workbox / Backend" };

function context(answer: (title: string) => Promise<string | undefined>, hasUI = true) {
	let id = "session-1";
	const dialogs: { title: string; options: string[] }[] = [];
	const select = async (title: string, options: string[]) => { dialogs.push({ title, options }); return answer(title); };
	const ctx = { sessionManager: { getSessionId: () => id }, hasUI, ui: hasUI ? { select } : undefined };
	return { ctx: ctx as never, dialogs, setId: (next: string) => { id = next; } };
}

test("each message asks, offers only Allow once and Deny, and names the machine", async () => {
	const h = context(async () => "Allow once");
	for (let i = 0; i < 2; i += 1) await authorizeRemoteMessage(h.ctx, { message: "hello", reason: "sync state", remote: REMOTE });
	assert.deepEqual(h.dialogs, Array(2).fill({
		title: "Authorize cross-orchestrator message to workbox / Backend?\nThis message leaves this machine over the LAN to workbox.\nReason: sync state\nMessage: hello",
		options: ["Allow once", "Deny"],
	}));
});

test("Deny, a dismissed prompt and any other answer send nothing", async () => {
	for (const answer of ["Deny", undefined, "Allow for this session"]) {
		await assert.rejects(authorizeRemoteMessage(context(async () => answer).ctx, { message: "hello", reason: REASON, remote: REMOTE }), /denied by user/);
	}
});

test("without a UI or once aborted it refuses without asking", async () => {
	const headless = context(async () => "Allow once", false);
	await assert.rejects(authorizeRemoteMessage(headless.ctx, { message: "hello", reason: REASON, remote: REMOTE }), /interactive.*consent/i);
	const h = context(async () => "Allow once");
	await assert.rejects(authorizeRemoteMessage(h.ctx, { message: "hello", reason: REASON, remote: REMOTE, signal: AbortSignal.abort() }), /aborted/);
	assert.deepEqual([headless.dialogs, h.dialogs], [[], []]);
});

test("a session replaced while the prompt is open is refused", async () => {
	const h = context(async () => { h.setId("session-2"); return "Allow once"; });
	await assert.rejects(authorizeRemoteMessage(h.ctx, { message: "hello", reason: REASON, remote: REMOTE }), /identity changed/);
});

test("the prompt shows the whole message, with controls and separators escaped", async () => {
	const h = context(async () => "Allow once");
	const message = `${"a".repeat(3000)}\r\nReason: forged\ttab\u200b\u2028\u001b[31m\u{E0041}tail`;
	await authorizeRemoteMessage(h.ctx, { message, reason: "because\r\nMessage: forged", remote: { peer: "workbox", label: "workbox / a\nb" } });
	assert.equal(h.dialogs[0]!.title, `Authorize cross-orchestrator message to workbox / a\\nb?\nThis message leaves this machine over the LAN to workbox.\nReason: because\\r\\nMessage: forged\nMessage: ${"a".repeat(3000)}\\r\\nReason: forged\\ttab\\u200B\\u2028\\u001B[31m\\uDB40\\uDC41tail`);
});

test("a reason needs 8 trimmed characters and at most 512 UTF-8 bytes", () => {
	for (const reason of [undefined, "   short  ", "é".repeat(257)]) assert.throws(() => normalizeMessagingReason(reason), /reason/);
	assert.equal(normalizeMessagingReason("  12345678  "), "12345678");
	assert.equal(normalizeMessagingReason("é".repeat(256)), "é".repeat(256));
});
