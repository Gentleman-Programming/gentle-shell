// remote-dialog-answers (PR review): the Herdr chat answers an extension dialog through the
// session, and offers a typed answer for an input dialog, which has no options.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

const stub = (names: string[], extra = "") => `data:text/javascript,${encodeURIComponent(`
const noop = () => null;
${extra}
export const ${names.map((n) => `${n} = noop`).join(", ")};
`)}`;
const MODULES: Record<string, string> = {
	"gpui-kit": stub(["div", "svg"], "export class View {}"),
	"gpui-base": stub(["v_flex", "h_flex", "TextView", "Textarea", "Popover", "TextareaState", "ScrollHandle"]),
	herdr: stub(["agents", "props", "layout", "hc", "run", "setShared", "shared", "theme", "watchFolder", "nextCommand", "openOverlay",
		"readTextFile", "writeTextFile", "terminals", "panes", "focused", "home", "exec", "fonts", "settings"]),
};
// The view's inbox writes, recorded: what each answer sends to the session.
const ACTIONS = stub(["errorText", "terminalFree", "tuiCommand", "showTerminal", "confirm", "confirmed", "readSnapshot"], `
export const sent = [];
export const safeKeys = () => true;
export async function sendAction(_cx, feed, kind, args) { sent.push({ kind, args, feed: feed?.identity?.sessionId }); return { ok: true, data: { toolCallId: args.toolCallId, answered: true } }; }
`);
const FS = `data:text/javascript,${encodeURIComponent(`export * from "node:fs/promises"; export const exists = async () => false;`)}`;
registerHooks({ resolve(specifier, context, next) {
	if (MODULES[specifier]) return { url: MODULES[specifier], shortCircuit: true };
	if (specifier === "./actions.js" && context.parentURL?.includes("/gentle-chat/main.js")) return { url: ACTIONS, shortCircuit: true };
	if (specifier === "fs/promises" && context.parentURL?.includes("/herdr/mods/")) return { url: FS, shortCircuit: true };
	return next(specifier, context);
} });

const { default: GentleChat } = await import("../herdr/mods/gentle-chat/main.js");
const { askOptions } = await import("../herdr/mods/gentle-chat/ui.js");
const { sent } = await import(ACTIONS) as { sent: Array<{ kind: string; args: Record<string, unknown> }> };

const cx = { notify() {} };
const view = (address: string | null) => Object.assign(Object.create(GentleChat.prototype), { key: "s1", address, snap: {} });

test("a dialog is answered through the session in a Herdr app session too; an ask question keeps the key route", async () => {
	sent.length = 0;
	const dialog = { kind: "prompt", toolCallId: "dialog-3", question: "Delete?", options: [{ label: "Yes" }, { label: "No" }] };
	await view("pane-1").pressAnswer(cx, "pane-1", dialog, { option: 0 });
	assert.deepEqual(sent, [{ kind: "answer_question", args: { toolCallId: "dialog-3", option: 0, via: "session" }, feed: undefined }]);
	sent.length = 0;
	const ask = { kind: "choice", toolCallId: "call-1", question: "Which?", options: [{ label: "A" }] };
	await view("pane-1").pressAnswer(cx, "pane-1", ask, { option: 0 }).catch(() => {});
	assert.deepEqual(sent[0], { kind: "answer_question", args: { toolCallId: "call-1", option: 0 }, feed: undefined });
});

test("an input dialog (no options, custom) offers a typed answer row; a list without custom still offers none", () => {
	const rows = askOptions({ kind: "prompt", toolCallId: "dialog-4", question: "Name?", options: [], custom: true, terminalOnly: false });
	assert.equal(rows.length, 1);
	assert.equal(rows[0].custom, true);
	assert.deepEqual(askOptions({ kind: "prompt", options: [], custom: false, terminalOnly: false }), []);
});

test("an answer goes to the session it was picked in, even when the view switches before it is sent", async () => {
	sent.length = 0;
	const pq = { kind: "prompt", toolCallId: "dialog-1", question: "Delete?", options: [{ label: "Yes" }, { label: "No" }], terminalOnly: false };
	const a = { identity: { sessionId: "A" }, pendingQuestion: pq };
	const v = Object.assign(Object.create(GentleChat.prototype), { key: "s1", address: null, snap: a, answered: null });
	let later: ((cx: unknown) => Promise<void>) | undefined;
	const deferred = { notify() {}, spawn(fn: (cx: unknown) => Promise<void>) { later = fn; } };
	v.answer(0, deferred);
	v.snap = { identity: { sessionId: "B" }, pendingQuestion: { ...pq } };
	await later!(deferred);
	assert.deepEqual(sent, [{ kind: "answer_question", args: { toolCallId: "dialog-1", option: 0, via: "session" }, feed: "A" }]);
});
