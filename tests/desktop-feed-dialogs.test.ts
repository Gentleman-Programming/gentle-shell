import test from "node:test";
import assert from "node:assert/strict";
import { answerDialog, fitsDesktop, onDialogsChange, openDialogs, registerDialog, wrapDialogs } from "../lib/desktop-feed-dialogs.ts";

type Opts = { signal?: AbortSignal; timeout?: number } | undefined;

/** A pi-like UI whose dialogs stay open until the test (the "terminal") answers or their signal aborts them. */
function fakeUi() {
	const open: Array<{ kind: string; title: string; settle(value: unknown): void; signal?: AbortSignal }> = [];
	const pending = <T>(kind: string, title: string, opts: Opts, dismissed: T) => new Promise<T>((resolve) => {
		const entry = { kind, title, settle: (value: unknown) => resolve(value as T), signal: opts?.signal };
		open.push(entry);
		opts?.signal?.addEventListener("abort", () => resolve(dismissed), { once: true });
	});
	const ui = {
		confirm: (title: string, _message: string, opts?: Opts) => pending<boolean>("confirm", title, opts, false),
		select: (title: string, _options: string[], opts?: Opts) => pending<string | undefined>("select", title, opts, undefined),
		input: (title: string, _placeholder?: string, opts?: Opts) => pending<string | undefined>("input", title, opts, undefined),
		notify() {},
	};
	return { ui, open };
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const clear = () => { for (const dialog of openDialogs()) answerDialog(dialog.id, { option: 0 }); };

test("S1/S2: a confirm is published with its id, message and Yes/No, and a remote answer closes it", async () => {
	clear();
	const { ui, open } = fakeUi();
	wrapDialogs(ui);
	const result = ui.confirm("Authorize foreign clone subagent", "Launch a subagent in /other?");
	const [dialog] = openDialogs();
	assert.ok(dialog, "the dialog is published while it is open");
	assert.match(dialog.id, /^dialog-\d+$/);
	assert.deepEqual({ ...dialog, id: undefined, openedAt: undefined }, { id: undefined, openedAt: undefined, kind: "confirm", title: "Authorize foreign clone subagent", message: "Launch a subagent in /other?", options: ["Yes", "No"], custom: false });
	assert.equal(answerDialog(dialog.id, { option: 0 }), "answered");
	assert.equal(await result, true, "the caller gets the remote answer");
	assert.equal(open[0]!.signal?.aborted, true, "the terminal dialog is dismissed");
	assert.deepEqual(openDialogs(), [], "withdrawn once answered");
	assert.equal(answerDialog(dialog.id, { option: 1 }), "closed", "never answered twice");
});

test("S2: No answers false; an answer the terminal gave first wins", async () => {
	clear();
	const { ui, open } = fakeUi();
	wrapDialogs(ui);
	const no = ui.confirm("Continue?", "");
	assert.equal(answerDialog(openDialogs()[0]!.id, { option: 1 }), "answered");
	assert.equal(await no, false);
	const local = ui.confirm("Again?", "");
	const id = openDialogs()[0]!.id;
	open[1]!.settle(true);
	assert.equal(await local, true);
	await tick();
	assert.equal(answerDialog(id, { option: 1 }), "closed", "the terminal answered it");
});

test("S1/S2: select publishes its options and takes an option; input takes text; wrong answers keep it open", async () => {
	clear();
	const { ui } = fakeUi();
	wrapDialogs(ui);
	const picked = ui.select("Model?", ["opus", "sonnet"]);
	const select = openDialogs()[0]!;
	assert.equal(select.kind, "select");
	assert.deepEqual(select.options, ["opus", "sonnet"]);
	assert.equal(select.custom, false);
	assert.equal(answerDialog(select.id, { option: 2 }), "invalid", "no such option");
	assert.equal(answerDialog(select.id, { text: "haiku" }), "invalid", "a select takes no text");
	assert.equal(openDialogs().length, 1, "still open");
	assert.equal(answerDialog(select.id, { option: 1 }), "answered");
	assert.equal(await picked, "sonnet");
	const typed = ui.input("Branch name?", "feat/");
	const input = openDialogs()[0]!;
	assert.deepEqual([input.kind, input.options, input.custom], ["input", [], true]);
	assert.equal(answerDialog(input.id, { option: 0 }), "invalid", "an input takes text");
	assert.equal(answerDialog(input.id, { text: "feat/x" }), "answered");
	assert.equal(await typed, "feat/x");
});

test("S4: a dialog its caller dismisses is withdrawn, and the caller's own signal still works", async () => {
	clear();
	const { ui } = fakeUi();
	wrapDialogs(ui);
	const controller = new AbortController();
	const result = ui.confirm("Wait?", "", { signal: controller.signal });
	const id = openDialogs()[0]!.id;
	controller.abort();
	assert.equal(await result, false);
	assert.deepEqual(openDialogs(), []);
	assert.equal(answerDialog(id, { option: 0 }), "closed");
});

test("S1: wrapping twice registers each dialog once; changes are announced", async () => {
	clear();
	const { ui } = fakeUi();
	wrapDialogs(ui);
	wrapDialogs(ui);
	let changes = 0;
	const stop = onDialogsChange(() => { changes += 1; });
	const result = ui.confirm("Once?", "");
	assert.equal(openDialogs().length, 1);
	answerDialog(openDialogs()[0]!.id, { option: 0 });
	await result;
	stop();
	assert.equal(changes, 2, "opened and closed");
});

test("S3: a registered dialog (a custom component) is answered through its own handler", () => {
	clear();
	const picks: number[] = [];
	const handle = registerDialog({ kind: "consent", title: "Review?", message: null, options: ["Allow", "Decline", "Allow for this session"], custom: false }, (pick) => {
		if (pick.option === undefined) return false;
		picks.push(pick.option);
		return true;
	});
	assert.equal(openDialogs()[0]!.kind, "consent");
	assert.equal(answerDialog(handle.id, { option: 2 }), "answered");
	assert.deepEqual(picks, [2]);
	assert.deepEqual(openDialogs(), [], "an answered dialog is closed");
	handle.close();
});

test("PR review: a dialog the feed cannot publish whole stays in the terminal (too many options, a clipped option)", async () => {
	clear();
	const { ui, open } = fakeUi();
	wrapDialogs(ui);
	const many = Array.from({ length: 11 }, (_, i) => `choice ${i}`);
	const pickMany = ui.select("Pick one", many);
	const pickLong = ui.select("Pick one", ["short", "x".repeat(501)]);
	await tick();
	assert.equal(open.length, 2, "both still open in the terminal");
	assert.deepEqual(openDialogs(), [], "neither is published for a remote answer");
	open[0].settle("choice 10");
	open[1].settle("short");
	assert.equal(await pickMany, "choice 10");
	assert.equal(await pickLong, "short");
	assert.equal(fitsDesktop({ title: "t", message: null, options: ["a", "b"] }), true);
});
