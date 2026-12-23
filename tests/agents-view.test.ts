import assert from "node:assert/strict";
import test from "node:test";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getKeybindings, visibleWidth, type KeybindingsManager, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { emptyThread, TASK_EVENT, TASK_STATUS, TaskStore, type TaskRecord, type ThreadLimits } from "../lib/agents-protocol.ts";
import { renderThreadItem } from "../lib/agents-thread-view.ts";
import { AgentsView, taskHeader, type AgentsViewTheme } from "../lib/agents-view.ts";
import { createNativeFullscreenInteraction } from "../lib/native-fullscreen-interaction.ts";
import { CARD_CONTENT, cardContent, setCardContent } from "../lib/card-content-policy.ts";
import { CARD_STYLE, cardStyle, setCardStyle } from "../lib/shell-card.ts";
import { stripAnsi } from "../lib/terminal-theme.ts";
import { appKeybindings, installAppKeybindings } from "./app-keybindings.ts";

installAppKeybindings();

// Gentle Agents overlay: list left, selected thread right, tail-following,
// and only the selected task subscribed.

const plainTheme = { fg: (_color: string, text: string) => text };

function task(id: string, overrides: Partial<TaskRecord> = {}): TaskRecord {
	return { id, agent: "explore", mode: "task", prompt: "p", label: "p", cwd: "/r", parentSessionId: "s", status: TASK_STATUS.RUNNING, createdAt: 1000, startedAt: 1000, endedAt: null, model: "gpt-5.6-terra", thinking: undefined, sessionPath: "/sessions/x.jsonl", error: null, result: null, lastStep: "grep", lastActivityAt: 1000, turns: 0, toolCalls: 0, tokens: 34_000, cost: 0.27, ...overrides };
}

function harness(rows: number | (() => number) = 8, sessionId = "s", canCancel?: (task: TaskRecord) => boolean, theme: AgentsViewTheme = plainTheme, limits: Partial<ThreadLimits> = {}, keybindings: KeybindingsManager = getKeybindings()) {
	const store = new TaskStore(limits);
	const events: string[] = [];
	let renders = 0;
	const view = new AgentsView({
		theme,
		rows,
		store,
		sessionId,
		keybindings,
		now: () => 61_000,
		canCancel,
		onCancel: (entry) => events.push(`cancel:${entry.id}`),
		onOpen: (entry) => events.push(`open:${entry.id}`),
		onClose: () => events.push("close"),
		requestRender: () => (renders += 1),
	});
	return { store, view, events, renders: () => renders };
}

function clickLabel(view: AgentsView, label: string, width = 60): void {
	const frame = view.render(width).map(stripAnsi);
	const y = frame.findIndex((line) => line.includes(label));
	assert.ok(y >= 0, `${label} must be mouse accessible at ${width} columns`);
	const x = visibleWidth(frame[y].slice(0, frame[y].indexOf(label)));
	assert.equal(view.handleMouse(mouse(x, y, width, frame.length, "click"))?.handled, true);
}

test("multiline bash cards expand by click without output", (t) => {
	const previous = cardContent();
	t.after(() => setCardContent(previous));
	setCardContent(CARD_CONTENT.MINIMAL);
	const { store, view } = harness(16);
	const command = ["printf first", "printf second"].join(String.fromCharCode(10));
	store.restore(task("a"), { ...emptyThread(), items: [
		{ kind: "tool" as const, callId: "c", name: "bash", args: { command }, output: "", running: false, isError: false },
	] });
	const before = view.render(80).map(stripAnsi);
	const y = before.findIndex((row) => row.includes("printf first"));
	assert.ok(y >= 0);
	assert.ok(before.some((row) => row.includes("ctrl+o to expand")));
	assert.ok(!before.some((row) => row.includes("printf second")));
	assert.equal(view.handleMouse(mouse(50, y, 80, before.length, "click"))?.handled, true);
	const expanded = view.render(80).map(stripAnsi);
	assert.ok(expanded.some((row) => row.includes("printf second")));
	assert.ok(expanded.some((row) => row.includes("ctrl+o to collapse")));
	assert.equal(view.handleMouse(mouse(50, y, 80, expanded.length, "click"))?.handled, true);
	assert.ok(!view.render(80).some((row) => stripAnsi(row).includes("printf second")));
	view.dispose();
});

test("clicks after scrolling use the last displayed card map", () => {
	const { store, view } = harness(20);
	store.restore(task("a"), { ...emptyThread(), items: [
		{ kind: "tool" as const, callId: "first", name: "bash", args: { command: "first" }, output: ["one", "two", "three", "four", "five"].join(String.fromCharCode(10)), running: false, isError: false },
		{ kind: "tool" as const, callId: "second", name: "bash", args: { command: "second" }, output: "second output", running: false, isError: false },
	] });
	view.handleInput("F");
	view.handleInput(String.fromCharCode(27) + "[H");
	const frame = view.render(80).map(stripAnsi);
	const first = frame.findIndex((row) => row.includes("bash $ first"));
	const second = frame.findIndex((row) => row.includes("bash $ second"));
	assert.ok(first >= 0 && second > first);
	assert.equal(view.handleMouse(mouse(5, first, 80, frame.length, "click"))?.handled, true);
	view.handleInput(String.fromCharCode(27) + "[5~");
	assert.equal(view.handleMouse(mouse(5, second, 80, frame.length, "click"))?.handled, true);
	const result = view.render(80).map(stripAnsi);
	assert.ok(result.some((row) => row.includes("bash $ first") && row.includes("ctrl+o to collapse")));
	assert.ok(result.some((row) => row.includes("bash $ second") && row.includes("ctrl+o to collapse")));
	view.dispose();
});

test("narrow navigation enters a direct child, retains manual thread position, and Escape backs out", () => {
	const { store, view, events } = harness(8);
	store.add(task("a"));
	store.add(task("other", { parentSessionId: "other", agent: "foreign" }));
	for (let i = 0; i < 30; i++) store.apply("a", { type: TASK_EVENT.TEXT, text: `line ${i}\n` }, 2000);
	assert.match(view.render(40).join("\n"), /Subagent explore/);
	assert.deepEqual(events, [], "rendering the direct list never activates a child");
	assert.doesNotMatch(view.render(40).join("\n"), /foreign/);
	clickLabel(view, "Subagent explore", 40);
	assert.match(view.render(40).join("\n"), /line 29/);
	view.handleInput("\x1b[5~");
	const manual = view.render(40).slice(1, 6);
	view.handleInput("\x1b");
	assert.deepEqual(events, []);
	assert.match(view.render(40).join("\n"), /Subagent explore/);
	clickLabel(view, "Subagent explore", 40);
	assert.deepEqual(view.render(40).slice(1, 6), manual);
	view.render(80);
	assert.equal(view.selectedTask()?.id, "a");
	assert.deepEqual(view.render(40).slice(1, 6), manual);
	view.handleInput("\x1b");
	assert.match(view.render(40).join("\n"), /Subagent explore/);
	view.handleInput("\x1b");
	assert.deepEqual(events, ["close"]);
	view.dispose();
});

test("desktop fullscreen and every task action have mouse controls at the split boundary", () => {
	const { store, view, events } = harness(8, "s");
	store.add(task("a"));
	for (let i = 0; i < 30; i++) store.apply("a", { type: TASK_EVENT.TEXT, text: `line ${i}\n` }, 2000);
	view.render(60);
	view.handleInput("F");
	assert.doesNotMatch(view.render(60).join("\n"), /Subagent explore/);
	view.handleInput("\x1b[5~");
	const manual = view.render(60).slice(1, 6);
	clickLabel(view, "Back");
	clickLabel(view, "Fullscreen");
	assert.deepEqual(view.render(60).slice(1, 6), manual);
	clickLabel(view, "Follow");
	assert.match(view.render(60).join("\n"), /line 29/);
	clickLabel(view, "Open");
	clickLabel(view, "Stop");
	clickLabel(view, "Scope");
	assert.deepEqual(events, ["open:a", "cancel:a"]);
	clickLabel(view, "Close");
	assert.deepEqual(events, ["open:a", "cancel:a", "close"]);
	view.dispose();
});

test("tiny frames stay bounded and Close remains clickable whenever a cell exists", () => {
	for (const rows of [0, 1, 2, 3, 8]) for (const width of [0, 1, 2, 11, 12, 23, 24, 59, 60]) {
		const { store, view, events } = harness(rows);
		store.add(task("a"));
		const frame = view.render(width);
		assert.ok(frame.length <= rows);
		for (const line of frame) assert.ok(visibleWidth(line) <= width);
		if (rows && width) clickLabel(view, "×", width);
		assert.deepEqual(events, rows && width ? ["close"] : []);
		view.dispose();
	}
});

test("compact footer cycles mouse actions without clipped hit regions", () => {
	const { store, view, events } = harness(8, "s");
	store.add(task("a"));
	view.render(12);
	view.handleInput("\r");
	clickLabel(view, "Follow", 12);
	clickLabel(view, ">", 12);
	clickLabel(view, "Open", 12);
	clickLabel(view, ">", 12);
	clickLabel(view, "Stop", 12);
	clickLabel(view, ">", 12);
	clickLabel(view, "Scope", 12);
	assert.deepEqual(events, ["open:a", "cancel:a"]);
	view.dispose();
});

test("manual list wheels remain independent of selection and survive Back and resize", () => {
	const { store, view } = harness(6);
	for (let i = 0; i < 10; i++) store.add(task(`t${i}`, { agent: `agent${i}`, createdAt: 1000 - i }));
	view.render(40);
	view.handleMouse(mouse(4, 2, 40, 6, "wheel", 5));
	const viewport = () => view.render(40).slice(1, 4).map((line) => stripAnsi(line).replace("▸", " "));
	const manual = viewport();
	assert.match(manual[0], /agent5/);
	assert.equal(view.selectedTask()?.id, "t0", "wheel scrolling does not change selection");
	clickLabel(view, "Subagent agent5", 40);
	view.handleInput("\x1b");
	assert.match(stripAnsi(view.render(40)[1]), /▸.*Subagent agent5/, "clicking selects the visible child");
	assert.deepEqual(viewport(), manual, "Back preserves viewport content apart from the intentional selection marker");
	view.render(80);
	assert.deepEqual(viewport(), manual);
	assert.equal(view.selectedTask()?.id, "t5");
	view.dispose();
});

test("activating a visible child preserves the manual list offset through Back and height resize", () => {
	for (const target of [4, 5]) {
		let rows = 6;
		const { store, view } = harness(() => rows);
		for (let i = 0; i < 10; i++) store.add(task(`t${i}`, { agent: `agent${i}`, createdAt: 1000 - i }));
		view.render(40);
		for (let i = 0; i < 4; i++) view.handleInput("j");
		view.render(40);
		view.handleMouse(mouse(4, 2, 40, rows, "wheel", 1));
		assert.match(view.render(40)[1], /agent3/);
		clickLabel(view, `Subagent agent${target}`, 40);
		assert.equal(view.selectedTask()?.id, `t${target}`);
		view.handleInput("\x1b");
		assert.match(view.render(40)[1], /agent3/, "Back restores the manual offset, not selection-following");
		rows = 20;
		view.render(40);
		rows = 6;
		assert.match(view.render(40)[1], /agent3/, "temporary height clamping must not replace the saved offset");
		assert.equal(view.selectedTask()?.id, `t${target}`);
		view.dispose();
	}
});

test("a task finishing while its details are open in narrow mode keeps its thread visible instead of kicking back to the list", () => {
	const { store, view, events } = harness(8);
	store.add(task("a"));
	view.render(40);
	clickLabel(view, "Fullscreen", 80);
	assert.deepEqual(events, []);
	store.update("a", { status: TASK_STATUS.COMPLETED, endedAt: 5000 });
	assert.equal(view.selectedTask()?.id, "a", "the finished task stays selected as history instead of disappearing");
	assert.match(view.render(80).join("\n"), /Back|Subagent explore/, "narrow details mode stays open on the now-finished task");
	assert.deepEqual(events, []);
	view.dispose();
});

test("fullscreen retains every semantic block and hides Stop for unowned active tasks", () => {
	const { store, view, events } = harness(8, "s", () => false);
	const thread = { ...emptyThread(), items: [
		{ kind: "thinking" as const, text: "reasoning retained" },
		{ kind: "text" as const, text: "answer retained" },
		{ kind: "tool" as const, callId: "call", name: "bash", args: {}, output: Array.from({ length: 40 }, (_, i) => `output ${i}`).join("\n"), running: false, isError: false },
		{ kind: "note" as const, text: "final retained note" },
	] };
	store.restore(task("a"), thread);
	view.render(60);
	view.handleInput("F");
	// The overlay opens collapsed; both toggles reveal the retained blocks the
	// wheel-through below asserts on.
	view.handleInput("\x14");
	view.handleInput("\x0f");
	for (let i = 0; i < 12; i++) view.handleInput("\x1b[5~");
	const seen = new Set<string>();
	for (let i = 0; i < 50; i++) {
		const frame = view.render(60).map(stripAnsi);
		assert.doesNotMatch(frame.at(-2) ?? "", /\[Stop\]/);
		for (const line of frame.slice(1, 6)) seen.add(line);
		view.handleMouse(mouse(4, 2, 60, 8, "wheel", 1));
	}
	assert.match([...seen].join("\n"), /reasoning retained[\s\S]*answer retained[\s\S]*\$ bash[\s\S]*output 39[\s\S]*final retained note/);
	view.handleInput("s");
	assert.deepEqual(events, []);
	assert.deepEqual(store.thread("a"), thread, "presentation does not mutate retention");
	view.dispose();
});

test("AgentsView scrolling reaches every retained row of a long quiet-tool result, minimal cards included", (t) => {
	// The main transcript hides a minimal card result behind ctrl+o, and so does
	// the overlay since the ctrl+o toggle landed with branch 07: a collapsed
	// minimal card names the key, and scrolling reaches every row once expanded.
	const previous = cardContent();
	t.after(() => setCardContent(previous));
	setCardContent(CARD_CONTENT.MINIMAL);
	const { store, view } = harness(8, "s", () => false);
	const thread = { ...emptyThread(), items: [
		{ kind: "text" as const, text: "answer retained" },
		{ kind: "tool" as const, callId: "call", name: "bash", args: { command: "echo hi" }, output: Array.from({ length: 40 }, (_, index) => `output ${index}`).join("\n"), running: false, isError: false },
		{ kind: "note" as const, text: "final retained note" },
	] };
	store.restore(task("a"), thread);
	view.render(60);
	view.handleInput("F");
	assert.equal(view.render(60).map(stripAnsi).some((row) => row.includes("ctrl+o to expand")), true, "the collapsed minimal card names its expand key");
	view.handleInput("\x0f");
	const reached = new Set<number>();
	const seen: string[] = [];
	for (let page = 0; page < 20; page += 1) {
		const frame = view.render(60).map(stripAnsi);
		seen.push(...frame);
		for (const line of frame) for (const match of line.matchAll(/output ([0-9]+)/g)) reached.add(Number(match[1]));
		view.handleInput("\x1b[5~");
	}
	for (let index = 0; index < 40; index += 1) assert.equal(reached.has(index), true, `output ${index} is reachable by scrolling the thread`);
	assert.equal(seen.some((row) => row.includes("answer retained")) && seen.some((row) => row.includes("final retained note")), true, "scrolling spans the whole thread, from the answer to the closing note");
	assert.equal(seen.some((row) => row.includes("ctrl+o to collapse")), true, "the expanded thread names the collapse key");
	view.dispose();
});

test("AgentsView drops cached thread rows when the card style changes", (t) => {
	// A completed item keeps its object identity, so the view serves its rows
	// from the render cache while those rows read cardStyle() at render time:
	// a /gentle:customize change must reset that cache like a width change.
	const previous = cardStyle();
	t.after(() => setCardStyle(previous));
	// The two styles only differ visibly behind a tone background, the way the
	// overlay paints a float card.
	const cardTheme: AgentsViewTheme = { fg: plainTheme.fg, bg: (_role: string, text: string) => `\x1b[48;5;22m${text}\x1b[49m` };
	const { store, view } = harness(8, "s", () => false, cardTheme);
	store.restore(task("a"), { ...emptyThread(), items: [
		{ kind: "tool" as const, callId: "call", name: "bash", args: { command: "echo hi" }, output: "output 0", running: false, isError: false },
	] });
	setCardStyle(CARD_STYLE.FLOAT);
	const text = () => stripAnsi(view.render(60).join("\n"));
	assert.equal(text().includes("▎"), true, "the float style opens the card with its own rule");
	setCardStyle(CARD_STYLE.NEON);
	assert.equal(text().includes("╭"), true, "a style change reaches the completed item on the next frame");
	assert.equal(text().includes("▎"), false, "the float opener is gone once the outlined style applies");
	view.dispose();
});

test("narrow unknown origins stay isolated rather than sharing an inferred orchestrator", () => {
	const { store, view } = harness(8);
	store.add(task("a", { parentSessionId: "", agent: "alpha" }));
	store.add(task("b", { parentSessionId: " ", agent: "beta" }));
	view.handleInput("a");
	assert.doesNotMatch(view.render(40).join("\n"), /Unknown session|alpha|beta/);
	assert.equal(view.selectedTask(), undefined);
	assert.equal(store.list().length, 2, "unknown retained origins remain isolated from presence");
	view.dispose();
});

test("presentation changes invalidate pointer geometry before another frame", () => {
	const { store, view, events } = harness(8);
	store.add(task("a"));
	const frame = view.render(80);
	view.handleInput("F");
	assert.equal(view.handleMouse(mouse(4, 2, 80, frame.length, "click")), undefined);
	view.render(80);
	view.handleInput("\x1b");
	assert.equal(view.handleMouse(mouse(40, 2, 80, frame.length, "wheel", 1)), undefined);
	view.handleInput("F");
	view.handleInput("q");
	assert.deepEqual(events, ["close"]);
	view.dispose();
});

test("renderThreadItem renders labeled text, thinking, tool-output, and note blocks", () => {
	assert.deepEqual(renderThreadItem({ kind: "text", text: "one two three four" }, plainTheme, 9), [" one two ", " three   ", " four    "]);
	assert.deepEqual(renderThreadItem({ kind: "thinking", text: "deep\nthoughts" }, plainTheme, 20), [" deep               ", " thoughts           "]);
	const output = Array.from({ length: 10 }, (_, index) => `line ${index}`).join("\n");
	const call = { kind: "tool" as const, callId: "c", name: "bash", args: { command: "ls  -la" }, output, running: true, isError: false };
	const tool = renderThreadItem(call, plainTheme, 40).map(stripAnsi);
	assert.match(tool[0], /╭─ \$ bash \$ ls  -la/, "the tool card headlines with its glyph, verb, and command, verbatim like the main transcript");
	assert.match(tool[0], /ctrl\+o to expand/, "a collapsed card offers the expand hint on its head rule");
	assert.equal(tool.length, 6, "head, the running call's progress label, three preview rows, and the closing rule, like the main transcript's partial result");
	assert.match(tool[1], /… bash · 10 lines/);
	assert.match(tool[2], /line 7/);
	assert.match(tool[4], /line 9/);
	assert.doesNotMatch(tool.join("\n"), /line 0/, "earlier output rows stay folded behind the preview");
	// The ctrl+o toggle landed with branch 07: the folded rows stay one key away.
	const expanded = renderThreadItem(call, plainTheme, 40, { showToolOutput: true }).map(stripAnsi);
	assert.equal(expanded.length, 14, "head, the wrapped remainder of its command, the progress label, all ten output rows, and the closing rule once expanded");
	assert.match(expanded[1], /^│ -la +│$/, "the command past the heading room continues inside the frame instead of being dropped");
	assert.match(expanded[2], /… bash · 10 lines/);
	assert.match(expanded[3], /line 0/);
	assert.match(expanded[12], /line 9/);
	assert.match(expanded[0], /ctrl\+o to collapse/, "an expanded card offers the collapse hint on its head rule");
	assert.equal(tool.at(-1)?.startsWith("╰"), true, "the tool closes with a bottom rule");
	// A long output line wraps instead of being clipped, so nothing is hidden.
	const wide = renderThreadItem({ kind: "tool", callId: "c", name: "bash", args: {}, output: "alpha beta gamma delta", running: false, isError: false }, plainTheme, 12).map(stripAnsi);
	assert.ok(wide.some((row) => row.includes("delta")), "a long output line wraps, so its tail stays on screen");
	assert.doesNotMatch(wide.join("\n"), /alpha/, "the collapsed card folds the wrapped line's head behind its preview");
	assert.deepEqual(renderThreadItem({ kind: "note", text: "error: boom" }, plainTheme, 30), [" error: boom                  "]);
	assert.equal(taskHeader(task("a"), 61_000), "explore · running · gpt-5.6-terra · 34k · $0.270 · 1m00s");
});

test("taskHeader formats subagent cost with formatCost (three decimals below $1, two at or above $1)", () => {
	assert.match(taskHeader(task("small", { cost: 0.09 }), 1000), /\$0\.090/);
	assert.match(taskHeader(task("large", { cost: 12.5 }), 1000), /\$12\.50/);
	assert.doesNotMatch(taskHeader(task("zero", { cost: 0 }), 1000), /\$/);
});

test("AgentsView renders the frame with the task list and the selected thread's tail, at width", () => {
	const { store, view } = harness(8);
	store.add(task("a"));
	store.add(task("b", { agent: "worker", status: TASK_STATUS.COMPLETED, endedAt: 5000, createdAt: 900, lastActivityAt: 900 }));
	for (let index = 0; index < 6; index += 1) store.apply("a", { type: TASK_EVENT.TEXT, text: `line ${index}\n` }, 2000);
	const lines = view.render(90);
	for (const line of lines) assert.equal(visibleWidth(line), 90, `"${stripAnsi(line)}" is not 90 wide`);
	const plain = lines.map(stripAnsi);
	assert.equal(plain.length, 8);
	assert.match(plain[0], /^╭─ ❀ Agents · this session · 1 active · 1 finished ─+ \[F Fullscreen\] \[× Close\]╮$/);
	assert.match(plain[1], /▸ └ ◐ Subagent explore.*explore · running · gpt-5\.6-terra · 34k · \$0\.270 · 1m00s/, "the header row spends the pane's full width, as on origin/main");
	assert.match(plain[2], /line 2/, "the thread window follows the tail");
	assert.match(plain[3], /line 3/);
	assert.match(plain.join("\n"), /Subagent worker/, "the session's own finished task now stays listed as history");
	assert.doesNotMatch(plain.join("\n"), /orchestrator/i);
	assert.match(plain[4], /line 4/);
	assert.match(plain[6], /\[ Follow \].*\[ Open session \].*\[Stop\]/);
	assert.match(plain[7], /^╰─+╯$/);
});

test("AgentsView keys move the selection, scroll, follow, cancel, open, and close", () => {
	const { store, view, events } = harness(8);
	store.add(task("a"));
	store.add(task("b", { createdAt: 900, lastActivityAt: 900, status: TASK_STATUS.WAITING }));
	assert.equal(view.selectedTask()?.id, "a");
	view.handleInput("j");
	assert.equal(view.selectedTask()?.id, "b");
	view.handleInput("k");
	assert.deepEqual(events, [], "navigation alone does not cancel");
	view.handleInput("c");
	view.handleInput("o");
	assert.deepEqual(events, ["cancel:a", "open:a"]);
	for (let index = 0; index < 12; index += 1) store.apply("a", { type: TASK_EVENT.TEXT, text: `l${index}\n` }, 2000);
	view.render(80);
	view.handleInput("\x1b[5~");
	assert.match(stripAnsi(view.render(80)[2]), /  l4 +[│┃]│$/, "page up leaves follow mode one page above the tail");
	assert.match(stripAnsi(view.render(80)[3]), /  l5 +[│┃]│$/, "page up leaves follow mode and shows the row below it");
	view.handleInput("\x0a");
	assert.match(stripAnsi(view.render(80)[2]), /  l8 +[│┃]│$/, "ctrl+j scrolls one page down back to the tail");
	view.handleInput("\x0b");
	assert.match(stripAnsi(view.render(80)[2]), /  l4 +[│┃]│$/, "ctrl+k scrolls one page up to the row above the tail page");
	assert.match(stripAnsi(view.render(80)[3]), /  l5 +[│┃]│$/, "ctrl+k restores the row below it");
	view.handleInput("f");
	assert.match(stripAnsi(view.render(80)[2]), /  l8 +[│┃]│$/, "f follows the tail again");
	view.handleInput("\x1b");
	assert.deepEqual(events, ["cancel:a", "open:a", "close"]);
});

test("AgentsView clamps thread scrolling at the bottom so the first upward key moves", () => {
	for (const [down, up] of [["\x0a", "\x0b"], ["\x1b[6~", "\x1b[5~"]]) {
		const { store, view } = harness(8);
		try {
			store.add(task("a"));
			for (let i = 0; i < 30; i++) store.apply("a", { type: TASK_EVENT.TEXT, text: `line ${i}\n` }, 2000);
			const bottom = view.render(80).slice(1, 6);
			assert.match(bottom.join("\n"), /line 29/);
			view.handleInput(up);
			const previousPage = view.render(80).slice(1, 6);
			assert.notDeepEqual(previousPage, bottom, "ordinary upward scrolling still moves one page");
			view.handleInput(down);
			assert.deepEqual(view.render(80).slice(1, 6), bottom, "ordinary downward scrolling returns to the bottom");
			for (let i = 0; i < 7; i++) {
				view.handleInput(down);
				assert.deepEqual(view.render(80).slice(1, 6), bottom, "extra downward presses leave the bottom visible");
			}
			view.handleInput(up);
			assert.deepEqual(view.render(80).slice(1, 6), previousPage, "the first upward press moves immediately without consuming hidden offset");
			view.handleInput("f");
			assert.deepEqual(view.render(80).slice(1, 6), bottom, "follow still restores the tail");
		} finally {
			view.dispose();
		}
	}
});

test("AgentsView subscribes only to the selected task and survives an empty store", () => {
	const { store, view, renders } = harness(6);
	assert.match(stripAnsi(view.render(60)[1]), /no tasks yet/);
	store.add(task("a"));
	store.add(task("b", { createdAt: 900, lastActivityAt: 900 }));
	const before = renders();
	store.apply("b", { type: TASK_EVENT.TEXT, text: "quiet" }, 2000);
	assert.equal(renders(), before, "an event on the unselected task renders nothing");
	store.apply("a", { type: TASK_EVENT.TEXT, text: "loud" }, 2000);
	assert.equal(renders(), before + 1);
	view.dispose();
	store.apply("a", { type: TASK_EVENT.TEXT, text: "after" }, 2000);
	assert.equal(renders(), before + 1, "disposed views stay quiet");
});

test("current panel exposes active children directly at desktop and narrow widths, and keeps its own finished history", () => {
	for (const width of [40, 80]) {
		const { store, view, events } = harness(12, "s");
		try {
			for (const status of [TASK_STATUS.RUNNING, TASK_STATUS.QUEUED, TASK_STATUS.WAITING]) {
				store.add(task(status, { agent: status, status }));
			}
			for (const status of [TASK_STATUS.COMPLETED, TASK_STATUS.FAILED, TASK_STATUS.CANCELLED, TASK_STATUS.TIMED_OUT]) {
				store.add(task(status, { agent: `history_${status}`, status, endedAt: 60_999 }));
			}
			store.add(task("foreign", { agent: "foreign", parentSessionId: "other" }));
			const frame = view.render(width).map(stripAnsi).join("\n");
			assert.doesNotMatch(frame, /orchestrator|foreign/i);
			for (const status of ["running", "queued", "waiting"]) assert.match(frame, new RegExp(`Subagent ${status}`));
			// The narrow list column truncates each "history_<status>" label to a
			// common "history_…" prefix, so count occurrences instead of matching
			// each one by its full name.
			assert.equal((frame.match(/Subagent history_/g) ?? []).length, 4, "all four finished tasks of this session stay listed as history");
			assert.match(stripAnsi(view.render(width)[1]), /Subagent queued/, "equal creation times sort by ID, with no parent wrapper");
			assert.equal(view.selectedTask()?.id, "running", "adding earlier-sorted children preserves the existing selection");
			view.handleInput("k");
			assert.equal(view.selectedTask()?.id, "queued", "Up selects the preceding live child");
			const selected = view.selectedTask()!;
			view.handleInput("k");
			assert.equal(view.selectedTask()?.id, selected.id, "Up at the first child cannot select a hidden parent wrapper");
			assert.match(stripAnsi(view.render(width)[1]), /▸.*Subagent queued/);
			if (width < 60) clickLabel(view, `Subagent ${selected.agent}`, width);
			view.handleInput("s");
			assert.deepEqual(events, [`cancel:${selected.id}`]);
			store.update(selected.id, { status: TASK_STATUS.COMPLETED, endedAt: 61_000 });
			assert.equal(view.selectedTask()?.id, selected.id, "completion keeps the task selected, now as finished history");
		} finally {
			view.dispose();
		}
	}
});

test("current panel never promotes retained foreign or unknown tasks into open sessions, but keeps its own finished history", () => {
	const { store, view } = harness(12, "s");
	try {
		store.add(task("foreign", { agent: "foreign", parentSessionId: "closed" }));
		store.add(task("unknown", { agent: "unknown", parentSessionId: "" }));
		store.add(task("finished", { agent: "finished", status: TASK_STATUS.COMPLETED, endedAt: 61_000 }));
		assert.equal(view.selectedTask()?.id, "finished", "the session's own finished task is selectable even with nothing active");
		view.handleInput("a");
		// The "Current orchestrator" heading starts collapsed here: it has no
		// active task to auto-expand it, only finished history.
		view.handleInput("\x1b[C");
		const rendered = view.render(80).map(stripAnsi).join("\n");
		assert.doesNotMatch(rendered, /Subagent (foreign|unknown)|Orchestrator closed|Unknown session/);
		assert.match(rendered, /Subagent finished/, "the session's own finished task shows under all sessions too, once its heading is expanded");
		assert.equal(store.list().length, 3, "panel filtering never deletes retained history");
	} finally {
		view.dispose();
	}
});

function mouse(x: number, y: number, width: number, height: number, type: TuiMouseEvent["type"] = "move", wheelDelta?: number): TuiMouseEvent {
	return { type, button: type === "move" || type === "wheel" ? "none" : "left", x, y, screenX: x, screenY: y, width, height, shift: false, alt: false, ctrl: false, wheelDelta };
}

test("AgentsView pointer regions hover and select task rows without activating, and keep list and thread wheels independent", () => {
	const { store, view, events } = harness(6);
	for (const id of ["a", "b", "c", "d", "e"]) store.add(task(id, { agent: id }));
	for (let index = 0; index < 8; index += 1) store.apply("b", { type: TASK_EVENT.TEXT, text: `thread ${index}\n` }, 2000);
	const lines = view.render(80);

	assert.equal(view.handleMouse(mouse(4, 2, 80, lines.length))?.handled, true, "hover consumes only the task row");
	assert.equal(view.selectedTask()?.id, "a", "hover never changes keyboard selection or the displayed thread");
	assert.equal(view.handleMouse(mouse(4, 2, 80, lines.length, "click"))?.handled, true);
	assert.equal(view.selectedTask()?.id, "b", "click selects the task and displays its thread");
	assert.deepEqual(events, [], "click selects the task only; it never opens or cancels");
	view.render(80);
	assert.equal(view.handleMouse(mouse(50, 2, 80, lines.length, "wheel", -1))?.handled, true, "thread wheel is handled by its viewport");
	assert.match(stripAnsi(view.render(80)[2]), /thread 5/, "thread wheel moves only the selected thread");
	assert.equal(view.handleMouse(mouse(4, 2, 80, lines.length, "wheel", 1))?.handled, true, "list wheel is handled by its viewport");
	assert.match(stripAnsi(view.render(80)[1]), / b /, "list wheel changes only the task-list viewport");
	assert.equal(view.handleMouse(mouse(50, 2, 80, lines.length, "click")), undefined, "thread clicks are inert");
	view.dispose();
	assert.equal(view.handleMouse(mouse(4, 2, 80, lines.length)), undefined, "late pointer events are inert after disposal");
});

test("AgentsView retains narrow keyboard mode after selection and store invalidation", () => {
	const { store, view, events } = harness(6);
	store.add(task("a"));
	store.add(task("b", { agent: "b" }));
	for (let index = 0; index < 3; index += 1) store.apply("b", { type: TASK_EVENT.TEXT, text: `thread ${index}\n` }, 2000);
	view.render(40);
	view.handleInput("j");
	view.handleInput("\t");
	assert.match(view.render(40).map(stripAnsi).join("\n"), /thread 2/, "Tab still enters Details before a pointer-invalidating selection rerenders");
	view.handleInput("\t");
	view.handleInput("\t");
	assert.match(view.render(40).map(stripAnsi).join("\n"), /thread 2/, "repeated Tab toggles semantically before a frame");
	view.handleInput("\t");
	store.apply("b", { type: TASK_EVENT.TEXT, text: "after update\n" }, 2000);
	view.handleInput("\t");
	assert.match(view.render(40).map(stripAnsi).join("\n"), /after update/, "a selected-task update does not discard narrow keyboard knowledge");
	view.handleInput("\x1b");
	view.handleInput("\t");
	assert.equal(view.selectedTask()?.id, "b", "returning through the list retains its selected child");
	assert.deepEqual(events, [], "Tab never opens the editor");
	view.dispose();
});

test("AgentsView narrow drilldown has explicit Back, independent wheel and Open, and global close", () => {
	const { store, view, events } = harness(6);
	store.add(task("a"));
	store.add(task("b", { agent: "b" }));
	for (let index = 0; index < 8; index += 1) store.apply("b", { type: TASK_EVENT.TEXT, text: `thread ${index}\n` }, 2000);
	let frame = view.render(40);
	let top = stripAnsi(frame[0] ?? "");
	assert.match(top, /\[×\]/, "root has a compact global Close");
	clickLabel(view, "Subagent b", 40);
	assert.equal(view.selectedTask()?.id, "b");
	assert.deepEqual(events, [], "drilldown never opens or stops a task");
	assert.equal(view.handleMouse(mouse(4, 2, 40, frame.length, "click")), undefined, "a mode change invalidates old pointer bounds before render");
	frame = view.render(40);
	top = stripAnsi(frame[0] ?? "");
	assert.match(top, /\[← Back\]/);
	assert.match(frame.map(stripAnsi).join("\n"), /thread 7/, "Details is the local thread viewport");
	assert.equal(view.handleMouse(mouse(4, 2, 40, frame.length, "wheel", -1))?.handled, true, "the detail viewport owns its wheel");
	const backX = visibleWidth(top.slice(0, top.indexOf("[← Back]")));
	assert.equal(view.handleMouse(mouse(backX, 0, 40, frame.length, "click"))?.handled, true, "Back is an explicit pointer control");
	assert.match(view.render(40).map(stripAnsi).join("\n"), /Subagent b/, "Back restores the local List viewport");
	view.handleInput("\t");
	assert.match(view.render(40).map(stripAnsi).join("\n"), /thread 5/, "Tab enters Details only for a selected task");
	view.handleInput("\t");
	assert.match(view.render(40).map(stripAnsi).join("\n"), /Subagent b/, "Tab returns to List");
	view.handleInput("\t");
	view.handleInput("o");
	view.handleInput("\x1b");
	view.handleInput("k");
	view.handleInput("\x0d");
	view.handleInput("o");
	assert.deepEqual(events, ["open:b", "open:a"], "Enter inspects locally; o remains the editor action");
	assert.equal(view.render(11).length, 1, "width below 12 uses the bounded Close-only fallback");
	assert.equal(view.handleMouse(mouse(0, 0, 11, 1))?.handled, true, "the tiny Close cell remains hoverable");
	view.handleInput("\x1b");
	view.handleInput("q");
	assert.deepEqual(events, ["open:b", "open:a", "close"], "q closes once from any level without cancelling");
	view.dispose();
});

test("AgentsView clears hover on leave, list scrolling, resize, updates, empty lists, and disposal", () => {
	const { store, view } = harness(6);
	store.add(task("a"));
	store.add(task("b", { agent: "b" }));
	store.add(task("c", { agent: "c" }));
	store.add(task("d", { agent: "d" }));
	const lines = view.render(80);
	const observer = view.mouseObserver();
	const dispatch = (event: TuiMouseEvent) => {
		observer.beforeMouse(event);
		try {
			return view.handleMouse(event);
		} finally {
			observer.afterMouse(event);
		}
	};
	dispatch(mouse(4, 3, 80, lines.length));
	assert.match(stripAnsi(view.render(80)[3]), /▹/, "the hovered row is styled without changing selection");
	dispatch(mouse(4, 3, 80, lines.length, "wheel", -1));
	assert.match(stripAnsi(view.render(80)[3]), /▹/, "a list wheel event at its boundary preserves hover");
	dispatch(mouse(4, 3, 80, lines.length, "wheel", 1));
	assert.doesNotMatch(stripAnsi(view.render(80).join("\n")), /▹/, "list scrolling clears hover so it cannot remain on the task formerly under the pointer");
	dispatch(mouse(4, 3, 80, lines.length));
	dispatch(mouse(50, 3, 80, lines.length));
	assert.doesNotMatch(stripAnsi(view.render(80)[3]), /▹/, "the root observer clears hover outside a child region");
	dispatch(mouse(4, 3, 80, lines.length));
	view.render(81);
	assert.doesNotMatch(stripAnsi(view.render(81)[3]), /▹/, "resize clears hover before the next frame");
	dispatch(mouse(4, 3, 81, lines.length));
	store.apply("a", { type: TASK_EVENT.TEXT, text: "update" }, 2000);
	assert.doesNotMatch(stripAnsi(view.render(81)[3]), /▹/, "task updates clear the actual hovered task row");
	view.dispose();
	const { view: empty } = harness(6);
	empty.render(80);
	assert.equal(empty.handleMouse(mouse(4, 1, 80, 6)), undefined, "empty task rows are inert");
	empty.dispose();
});

test("AgentsView advertises s to stop an active selection, retains c as an alias, and hides stopping for finished tasks", () => {
	const { store, view, events } = harness(8);
	store.add(task("active"));
	assert.match(stripAnsi(view.render(80).at(-2) ?? ""), /\[Stop\]/);
	view.handleInput("s");
	view.handleInput("c");
	assert.deepEqual(events, ["cancel:active", "cancel:active"]);
	store.update("active", { status: TASK_STATUS.CANCELLED, endedAt: 2000 });
	assert.doesNotMatch(stripAnsi(view.render(80).at(-2) ?? ""), /\[Stop\]/);
	view.handleInput("s");
	assert.deepEqual(events, ["cancel:active", "cancel:active"], "finished tasks never stop");
});

test("AgentsView close control, Escape, and q share rendered bounds and one idempotent close", () => {
	const { store, view, events } = harness(8);
	store.add(task("active"));
	const wide = 80;
	let lines = view.render(wide);
	let top = stripAnsi(lines[0]);
	assert.equal(visibleWidth(top), wide, "the full close header fits its rendered width");
	assert.match(top, /\[× Close\]/, "wide headers show the labelled close control");
	let closeX = visibleWidth(top.slice(0, top.indexOf("[× Close]")));
	assert.equal(view.handleMouse(mouse(closeX, 0, wide, lines.length))?.render, true, "hover targets only the rendered close bounds");
	assert.equal(view.selectedTask()?.id, "active", "close hover never changes task selection");
	assert.equal(view.handleMouse(mouse(closeX, 0, wide, lines.length, "press")), undefined, "press is inert");
	assert.equal(view.handleMouse({ ...mouse(closeX, 0, wide, lines.length, "click"), button: "right" }), undefined, "right click is inert");
	assert.equal(view.handleMouse({ ...mouse(closeX, 0, wide, lines.length, "click"), button: "middle" }), undefined, "middle click is inert");
	assert.equal(view.handleMouse(mouse(closeX, 0, wide + 1, lines.length, "click")), undefined, "stale width is inert");
	assert.equal(view.handleMouse(mouse(closeX, 0, wide, lines.length + 1, "click")), undefined, "stale height is inert");

	lines = view.render(59);
	top = stripAnsi(lines[0]);
	assert.equal(visibleWidth(top), 59, "the narrow header fits its rendered width");
	assert.match(top, /\[×\]/, "width 59 uses its narrow root instead of the fallback");
	assert.doesNotMatch(top, /Follow|Open session/, "narrow mode keeps footer controls out when they do not fit");

	lines = view.render(wide);
	top = stripAnsi(lines[0]);
	closeX = visibleWidth(top.slice(0, top.indexOf("[× Close]")));
	assert.equal(view.handleMouse(mouse(closeX, 0, wide, lines.length, "click"))?.handled, true);
	view.handleInput("\x1b");
	view.handleInput("q");
	assert.deepEqual(events, ["close"], "pointer and close keys share one idempotent close action without cancelling");
	assert.equal(view.handleMouse(mouse(closeX, 0, wide, lines.length, "click")), undefined, "late pointer events are inert after close");
	const { store: keyStore, view: keyView, events: keyEvents } = harness(8);
	keyStore.add(task("key-close"));
	keyView.handleInput("\x1b");
	keyView.handleInput("q");
	assert.deepEqual(keyEvents, ["close"], "Escape and q themselves close only once");
	keyView.dispose();
	view.dispose();
	assert.equal(view.handleMouse(mouse(closeX, 0, wide, lines.length)), undefined, "disposed close controls stay inert");
});

test("AgentsView scrolls the task list so the selection stays visible when there are more tasks than rows", () => {
	const { store, view } = harness(6);
	for (let index = 0; index < 6; index += 1) store.add(task(`t${index}`, { agent: `agent${index}`, createdAt: 1000 - index, lastActivityAt: 1000 - index }));
	const listed = () => view.render(80).slice(1, 4).map((line) => stripAnsi(line).slice(0, 24));
	assert.match(listed()[0], /▸ └ ◐ Subagent agent0/);
	assert.match(listed()[1], /Subagent agent1/);
	assert.match(listed()[2], /Subagent agent2/);
	for (let index = 0; index < 4; index += 1) view.handleInput("j");
	assert.equal(view.selectedTask()?.id, "t4");
	assert.match(listed()[2], /▸ └ ◐ Subagent agent4/, "the list scrolls down until the selection is the last visible row");
	assert.match(listed()[0], /Subagent agent2/);
	view.handleInput("j");
	view.handleInput("j");
	assert.equal(view.selectedTask()?.id, "t5", "the selection stops at the last task");
	assert.match(listed()[2], /▸ └ ◐ Subagent agent5/);
	for (let index = 0; index < 4; index += 1) view.handleInput("k");
	assert.match(listed()[0], /▸ └ ◐ Subagent agent1/, "moving up scrolls the list back");
	assert.match(listed()[2], /Subagent agent3/);
});

test("AgentsView scopes to this session's own children (active and finished) and toggles only the open-session directory", () => {
	const { store, view } = harness(12, "s");
	store.add(task("mine", { agent: "mine" }));
	store.add(task("theirs", { agent: "theirs", parentSessionId: "other", createdAt: 900, lastActivityAt: 900 }));
	store.add(task("fresh", { agent: "fresh", status: TASK_STATUS.COMPLETED, endedAt: 61_000 - 60_000, createdAt: 850, lastActivityAt: 850 }));
	store.add(task("stale", { agent: "stale", status: TASK_STATUS.COMPLETED, endedAt: 61_000 - 16 * 60_000, createdAt: 800, lastActivityAt: 800 }));
	const names = () => view.render(80).map(stripAnsi).filter((line) => /[◐✓] Subagent /.test(line)).map((line) => line.match(/[◐✓] Subagent (\w+)/)?.[1]);
	let plain = view.render(80).map(stripAnsi);
	assert.match(plain[0], /^╭─ ❀ Agents · this session · 1 active · 2 finished ─+ \[F Fullscreen\] \[× Close\]╮$/);
	assert.deepEqual(names(), ["mine", "fresh", "stale"], "the session's own history stays, newest ended first, after the active child; the foreign task stays out");
	assert.match(plain.at(-2) ?? "", /\[Scope\]/);
	view.handleInput("a");
	plain = view.render(80).map(stripAnsi);
	assert.match(plain[0], /^╭─ ❀ Agents · all sessions · 1 active · 2 finished ─+ \[F Fullscreen\] \[× Close\]╮$/);
	assert.deepEqual(names(), ["mine", "fresh", "stale"], "retained foreign tasks cannot manufacture open orchestrators");
	assert.match(plain.at(-2) ?? "", /\[Scope\]/);
	view.handleInput("j");
	assert.equal(view.selectedTask()?.id, "fresh", "navigation moves to the session's own next-newest history entry");
	view.handleInput("a");
	assert.equal(view.selectedTask()?.id, "mine", "a new scope reads from the top");
	assert.deepEqual(names(), ["mine", "fresh", "stale"]);
});

test("AgentsView footer buttons follow, open only a session-backed selection, and clear stale geometry", () => {
	const { store, view, events } = harness(8, "s");
	store.add(task("a", { sessionPath: "/sessions/a.jsonl" }));
	for (let index = 0; index < 12; index += 1) store.apply("a", { type: TASK_EVENT.TEXT, text: `line ${index}\n` }, 2000);
	const width = 160;
	const lines = view.render(width);
	const footerY = lines.length - 2;
	const followX = 2;
	const openX = 13;
	assert.match(stripAnsi(lines.at(-2) ?? ""), /\[ Follow \].*\[ Open session \]/, "buttons render only after the full key-hint row fits");

	view.handleInput("\x1b[5~");
	assert.match(stripAnsi(view.render(width)[2]), /line 4/, "page up leaves follow mode before the button restores it");
	assert.equal(view.handleMouse(mouse(followX, footerY, width, lines.length))?.render, true, "button hover requests a distinct frame");
	assert.equal(view.handleMouse(mouse(followX, footerY, width, lines.length, "press")), undefined, "press is inert");
	assert.equal(view.handleMouse({ ...mouse(followX, footerY, width, lines.length, "click"), button: "right" }), undefined, "right click is inert");
	assert.equal(view.handleMouse({ ...mouse(followX, footerY, width, lines.length, "click"), button: "middle" }), undefined, "middle click is inert");
	assert.equal(view.handleMouse(mouse(followX, footerY, width, lines.length, "click"))?.handled, true);
	assert.match(stripAnsi(view.render(width)[2]), /line 8/, "Follow returns the selected thread to its tail");
	assert.equal(view.handleMouse(mouse(openX, footerY, width, lines.length, "click"))?.handled, true);
	assert.deepEqual(events, ["open:a"], "Open delegates the selected task to the existing callback");
	assert.equal(view.handleMouse(mouse(followX, footerY, width + 1, lines.length, "click")), undefined, "a pre-render resize makes the prior footer geometry inert");

	store.update("a", { sessionPath: null });
	view.render(width);
	assert.equal(view.handleMouse(mouse(openX, footerY, width, lines.length, "click")), undefined, "Open is disabled when the selected task loses its session path");
	assert.deepEqual(events, ["open:a"]);
	view.render(200);
	assert.equal(view.handleMouse(mouse(followX, footerY, width, lines.length, "click")), undefined, "resize discards the old footer geometry before routing clicks");
	assert.match(stripAnsi(view.render(44).at(-2) ?? ""), /Follow|Open/, "controls take priority over keyboard hints");
	view.handleInput("a");
	assert.equal(view.handleMouse(mouse(followX, footerY, width, lines.length, "click")), undefined, "a scope change clears old footer geometry until the next frame");
	view.dispose();
	assert.equal(view.handleMouse(mouse(followX, footerY, width, lines.length, "click")), undefined, "disposed footer controls stay inert");
	const { view: empty } = harness(8, "s");
	const emptyLines = empty.render(width);
	assert.equal(empty.handleMouse(mouse(followX, footerY, width, emptyLines.length, "click")), undefined, "Follow is disabled with no selected task");
	assert.equal(empty.handleMouse(mouse(openX, footerY, width, emptyLines.length, "click")), undefined, "Open is disabled with no selected session");
	empty.dispose();
});

test("AgentsView reads live rows, preserves manual scroll and selection, and invalidates stale pointer bounds", () => {
	const store = new TaskStore();
	let rows = 8;
	const view = new AgentsView({
		theme: plainTheme,
		keybindings: getKeybindings(),
		rows: () => rows,
		store,
		sessionId: "s",
		now: () => 61_000,
		onCancel() {},
		onOpen() {},
		onClose() {},
		requestRender() {},
	});
	for (let index = 0; index < 6; index += 1) store.add(task(`t${index}`, { agent: `agent${index}`, createdAt: 1000 - index, lastActivityAt: 1000 - index }));
	for (let index = 0; index < 10; index += 1) store.apply("t4", { type: TASK_EVENT.TEXT, text: `line ${index}\n` }, 2000);
	for (let index = 0; index < 4; index += 1) view.handleInput("j");
	view.render(80);
	view.handleInput("\x1b[5~");
	rows = 6;
	const resized = view.render(80).map(stripAnsi);
	assert.equal(resized.length, 6, "the frame uses the live terminal height budget");
	assert.equal(view.selectedTask()?.id, "t4", "resize never changes the selected task");
	assert.match(resized[3] ?? "", /▸ └ ◐ Subagent agent4/, "the list scroll clamps while retaining the selected row");
	assert.doesNotMatch(resized.join("\n"), /line 9/, "manual thread scroll survives resize instead of returning to the tail");
	assert.equal(view.handleMouse(mouse(4, 2, 80, 8, "click")), undefined, "old-height pointer input is stale after resize");
	view.render(40);
	view.handleInput("\t");
	const narrow = view.render(40).map(stripAnsi);
	rows = 5;
	const narrower = view.render(40).map(stripAnsi);
	assert.equal(view.selectedTask()?.id, "t4", "a narrow resize retains the selection");
	assert.doesNotMatch(narrow.join("\n"), /line 9/);
	assert.doesNotMatch(narrower.join("\n"), /line 9/, "a narrow resize preserves manual detail scrolling");
	rows = 2;
	assert.equal(view.render(80).length, 1, "a tiny terminal gets one bounded fallback line, never forced chrome");
	view.dispose();
});

test("AgentsView rejects cached-height pointer input before the live resize renders", () => {
	const store = new TaskStore();
	let rows = 8;
	const view = new AgentsView({
		theme: plainTheme,
		keybindings: getKeybindings(),
		rows: () => rows,
		store,
		sessionId: "s",
		now: () => 61_000,
		onCancel() {},
		onOpen() {},
		onClose() {},
		requestRender() {},
	});
	store.add(task("a"));
	for (let index = 0; index < 12; index += 1) store.apply("a", { type: TASK_EVENT.TEXT, text: `l${index}\n` }, 2000);
	view.handleInput("\x1b[1;5H");
	const oldFrame = view.render(80);
	assert.match(stripAnsi(oldFrame[3] ?? ""), /l1/, "manual scrolling establishes a stable pre-resize position");
	rows = 6;
	assert.equal(view.handleMouse(mouse(50, 2, 80, oldFrame.length, "wheel", 1)), undefined, "old-height wheel input is inert before the resize frame");
	const resized = view.render(80);
	assert.match(stripAnsi(resized[3] ?? ""), /l1/, "the stale wheel leaves manual thread scroll unchanged");
	assert.equal(view.handleMouse(mouse(50, 2, 80, resized.length, "wheel", 1))?.handled, true, "the new-height wheel reaches the rendered thread region");
	assert.match(stripAnsi(view.render(80)[2] ?? ""), /l1/, "the live wheel scrolls past the top frameless row after the new frame");
	view.dispose();
});

test("End followed by Up before rendering scrolls one row above the tail", () => {
	const { store, view, renders } = harness(8);
	store.add(task("a"));
	for (let index = 0; index < 12; index += 1) store.apply("a", { type: TASK_EVENT.TEXT, text: `step ${index}\n` }, 2000);
	view.handleInput("F");
	view.render(80);
	view.handleInput("\x1b[H");
	const beforeEnd = renders();
	view.handleInput("\x1b[F");
	assert.equal(renders() - beforeEnd, 1);
	view.handleInput("\x1b[A");
	const actual = stripAnsi(view.render(80).join("\n"));
	assert.match(actual, /step 10/);
	assert.doesNotMatch(actual, /step 11/);
	view.dispose();
});

test("Up after End moves one row above the tail the thread grew to since the last frame", () => {
	// End re-arms follow at the tail the last frame painted. A TEXT event that
	// lands before the next frame grows the tail, and Up starts from that tail,
	// not from the offset End stored.
	const ESC = String.fromCharCode(27);
	const NL = String.fromCharCode(10);
	const { store, view } = harness(8);
	store.add(task("a"));
	for (let index = 0; index < 12; index += 1) store.apply("a", { type: TASK_EVENT.TEXT, text: `step ${index}${NL}` }, 2000);
	view.handleInput("F");
	view.render(80);
	view.handleInput(`${ESC}[F`);
	store.apply("a", { type: TASK_EVENT.TEXT, text: `late step${NL}` }, 2000);
	view.handleInput(`${ESC}[A`);
	const actual = stripAnsi(view.render(80).join(NL));
	assert.match(actual, /step 11/, "Up lands one row above the tail the thread grew to");
	assert.doesNotMatch(actual, /late step/, "the grown tail itself is left behind");
	view.dispose();
});

test("ctrl+home jumps to the transcript top, ctrl+end returns to the tail and re-arms follow", () => {
	const { store, view } = harness(8);
	store.add(task("a"));
	for (let index = 0; index < 12; index += 1) store.apply("a", { type: TASK_EVENT.TEXT, text: `step ${index}\n` }, 2000);
	view.render(80);
	const text = () => stripAnsi(view.render(80).join("\n"));
	view.handleInput("\x1b[1;5H");
	assert.match(text(), /step 0/, "ctrl+home shows the transcript's first row");
	assert.doesNotMatch(text(), /step 11/, "the tail row is gone, so follow is left");
	view.handleInput("\x1b[1;5F");
	assert.match(text(), /step 11/, "ctrl+end returns to the tail");
	view.handleInput("\x1b[H");
	assert.match(text(), /step 0/, "plain home shows the top as well");
	view.handleInput("\x1b[1;5F");
	store.apply("a", { type: TASK_EVENT.TEXT, text: "late event\n" }, 2000);
	assert.match(text(), /late event/, "a later TEXT event is visible after ctrl+end re-armed follow");
	view.dispose();
});

test("Up and Down arrows scroll the fullscreen transcript but keep the task selection in the panes view", () => {
	const { store, view } = harness(10);
	store.add(task("a"));
	store.add(task("b", { agent: "b", createdAt: 900, lastActivityAt: 900 }));
	for (let index = 0; index < 12; index += 1) store.apply("a", { type: TASK_EVENT.TEXT, text: `answer ${index}\n` }, 2000);
	view.render(80);
	view.handleInput("\x1b[B");
	assert.equal(view.selectedTask()?.id, "b", "Down still moves the task selection in the panes view");
	view.handleInput("\x1b[A");
	assert.equal(view.selectedTask()?.id, "a", "Up moves the selection back");
	view.handleInput("F");
	assert.match(stripAnsi(view.render(80).join("\n")), /answer 11/, "the fullscreen transcript tail-follows");
	view.handleInput("\x1b[A");
	view.handleInput("\x1b[A");
	view.handleInput("\x1b[A");
	const paged = stripAnsi(view.render(80).join("\n"));
	assert.match(paged, /answer 3/, "Up arrows scroll the transcript");
	assert.doesNotMatch(paged, /answer 9/, "three Ups scrolled past the rows above the tail");
	view.handleInput("\x1b[B");
	view.handleInput("\x1b[B");
	view.handleInput("\x1b[B");
	assert.match(stripAnsi(view.render(80).join("\n")), /answer 11/, "three Downs restore the tail");
	view.dispose();
});

test("PgUp and PgDn page the transcript by one page from its tail", () => {
	const { store, view } = harness(8);
	store.add(task("a"));
	for (let index = 0; index < 12; index += 1) store.apply("a", { type: TASK_EVENT.TEXT, text: `page ${index}\n` }, 2000);
	view.render(80);
	view.handleInput("\x1b[5~");
	const paged = stripAnsi(view.render(80).join("\n"));
	assert.match(paged, /page 7/, "PgUp leaves the tail body one page above");
	assert.doesNotMatch(paged, /page 11/, "the tail body is gone while paged up");
	view.handleInput("\x1b[6~");
	assert.match(stripAnsi(view.render(80).join("\n")), /page 11/, "PgDn returns to the tail");
	view.dispose();
});

test("a wheel-down at the transcript tail keeps follow on, so a later event stays in view", () => {
	const { store, view } = harness(8);
	store.add(task("a"));
	for (let index = 0; index < 12; index += 1) store.apply("a", { type: TASK_EVENT.TEXT, text: `wheel ${index}\n` }, 2000);
	const lines = view.render(80);
	const text = () => stripAnsi(view.render(80).join("\n"));
	assert.match(text(), /wheel 11/, "the tail is visible before the wheel");
	assert.equal(view.handleMouse(mouse(50, 2, 80, lines.length, "wheel", 1))?.handled, true, "the thread wheel is handled at the tail");
	store.apply("a", { type: TASK_EVENT.TEXT, text: "after wheel\n" }, 2000);
	assert.match(text(), /after wheel/, "a wheel-down at the tail is a visual no-op that leaves follow armed");
	view.dispose();
});

test("scrolling back down to the transcript tail re-arms follow without the Follow key", () => {
	const { store, view } = harness(8);
	store.add(task("a"));
	for (let index = 0; index < 12; index += 1) store.apply("a", { type: TASK_EVENT.TEXT, text: `return ${index}\n` }, 2000);
	view.render(80);
	const text = () => stripAnsi(view.render(80).join("\n"));
	view.handleInput("\x1b[5~");
	assert.doesNotMatch(text(), /return 11/, "page up leaves the tail");
	view.handleInput("\x1b[6~");
	assert.match(text(), /return 11/, "page down returns to the tail");
	store.apply("a", { type: TASK_EVENT.TEXT, text: "after return\n" }, 2000);
	assert.match(text(), /after return/, "reaching the tail by scrolling re-arms follow");
	view.dispose();
});

test("a wheel-up away from the transcript tail still leaves follow off", () => {
	const { store, view } = harness(8);
	store.add(task("a"));
	for (let index = 0; index < 12; index += 1) store.apply("a", { type: TASK_EVENT.TEXT, text: `away ${index}\n` }, 2000);
	const lines = view.render(80);
	const text = () => stripAnsi(view.render(80).join("\n"));
	assert.equal(view.handleMouse(mouse(50, 2, 80, lines.length, "wheel", -1))?.handled, true, "the thread wheel is handled");
	assert.match(text(), /away 10/, "the wheel moved one row above the tail");
	assert.doesNotMatch(text(), /away 11/, "the tail row is left");
	store.apply("a", { type: TASK_EVENT.TEXT, text: "after away\n" }, 2000);
	assert.doesNotMatch(text(), /after away/, "a position above the tail keeps follow off");
	assert.match(text(), /away 10/, "the viewport stays where the wheel left it");
	view.dispose();
});

test("AgentsView draws a scrollbar column beside the transcript with a thumb only when it overflows", () => {
	const { store, view } = harness(8);
	store.add(task("a"));
	for (let index = 0; index < 20; index += 1) store.apply("a", { type: TASK_EVENT.TEXT, text: `part ${index}\n` }, 2000);
	const lines = view.render(80).map(stripAnsi);
	assert.doesNotMatch(lines[1][78], /[│┃]/, "the transcript header row keeps no scrollbar cell");
	assert.equal(lines[2][77], " ", "one blank column separates the track from the transcript content");
	assert.equal(lines[2][78], "│", "the track fills the transcript pane's last column");
	assert.equal(lines[3][78], "│");
	assert.equal(lines[4][78], "│");
	assert.equal(lines[5][78], "┃", "at the tail the thumb rests on the last track row");
	view.handleInput("\x1b[5~");
	view.handleInput("\x1b[5~");
	view.handleInput("\x1b[5~");
	const paged = view.render(80).map(stripAnsi);
	assert.equal(paged[5][78], "│", "paging up lifts the thumb off the last track row");
	assert.equal(paged[4][78], "│", "the rows below the thumb become track again");
	assert.equal(paged[3][78], "┃", "the thumb follows the scroll position up the track");
	store.add(task("b", { agent: "b" }));
	store.apply("b", { type: TASK_EVENT.TEXT, text: "short\n" }, 2000);
	view.handleInput("j");
	const fits = view.render(80).map(stripAnsi);
	assert.equal(fits[3][78], "│", "a thread that fits shows the track");
	assert.equal(fits[4][78], "│");
	assert.equal(fits[5][78], "│");
	assert.doesNotMatch(fits.join("\n"), /┃/, "no thumb is drawn when everything fits");
	view.dispose();
});

test("AgentsView scrollbar press grabs the track, drag keeps moving under capture, and release ends it", () => {
	const { store, view } = harness(8);
	store.add(task("a"));
	for (let index = 0; index < 14; index += 1) store.apply("a", { type: TASK_EVENT.TEXT, text: `drag ${index}\n` }, 2000);
	view.render(80);
	const text = () => stripAnsi(view.render(80).join("\n"));
	assert.match(text(), /drag 13/, "the tail body is visible before the press");
	assert.deepEqual(view.handleMouse(mouse(78, 3, 80, 8, "press")), { handled: true, capture: true, render: true }, "press grabs the scrollbar and captures the drag");
	assert.match(text(), /drag 3/, "the press moved the transcript off its tail");
	assert.doesNotMatch(text(), /drag 13/, "follow is off after the press");
	assert.deepEqual(view.handleMouse(mouse(50, 5, 80, 8, "drag")), { handled: true, render: true }, "the captured drag keeps moving even away from the scrollbar column");
	assert.match(text(), /drag 12/, "a drag to another y moves the transcript further");
	assert.equal(view.handleMouse(mouse(50, 5, 80, 8, "release"))?.handled, true, "release ends the drag");
	assert.equal(view.handleMouse(mouse(50, 5, 80, 8, "drag")), undefined, "a drag after release is no longer handled");
	view.dispose();
});

// Only the warning role paints, as a real zero-width SGR, so the pin test
// below can see that a grabbed thumb never carries it.
const ESC = String.fromCharCode(27);
const WARNING_SGR = `${ESC}[33m`;
const DRAGGING_THUMB = `${WARNING_SGR}┃`;
const NL = String.fromCharCode(10);
const thumbTheme = { fg: (color: string, text: string) => (color === "warning" ? `${WARNING_SGR}${text}` : text) };

function thumbDragging(view: AgentsView): boolean {
	return view.render(80).some((row) => row.includes(DRAGGING_THUMB));
}

test("AgentsView keeps the scrollbar thumb one colour while it is dragged", () => {
	// The main context's thumb changes neither colour nor weight while it is
	// active, so the overlay's grabbed thumb keeps the selected colour: the
	// warning role never paints the scrollbar.
	const { store, view } = harness(8, "s", undefined, thumbTheme);
	store.add(task("a"));
	for (let index = 0; index < 14; index += 1) store.apply("a", { type: TASK_EVENT.TEXT, text: `hold ${index}${NL}` }, 2000);
	view.render(80);
	assert.deepEqual(view.handleMouse(mouse(78, 3, 80, 8, "press")), { handled: true, capture: true, render: true }, "press grabs the scrollbar and captures the drag");
	assert.equal(thumbDragging(view), false, "the grabbed thumb paints no warning colour: it keeps the selected colour");
	assert.equal(view.handleMouse(mouse(78, 3, 80, 8, "release"))?.handled, true, "release ends the drag");
	view.dispose();
});

test("AgentsView paints the scrollbar thumb with the main context's scrollbarThumb token", () => {
	// The main context's scrollbar reads the theme's scrollbarThumb token, so
	// the overlay's thumb reads the same one: it follows the active theme
	// exactly as the main context does, instead of the accent colour.
	const seen: string[] = [];
	const tokenTheme = { fg: (color: string, text: string) => { seen.push(color); return text; } };
	const { store, view } = harness(8, "s", undefined, tokenTheme);
	store.add(task("a"));
	for (let index = 0; index < 14; index += 1) store.apply("a", { type: TASK_EVENT.TEXT, text: `tone ${index}${NL}` }, 2000);
	view.render(80);
	assert.ok(seen.includes("scrollbarThumb"), "the thumb paints through the scrollbarThumb token");
	view.dispose();
});

test("AgentsView counts scroll limits at the displayed transcript width, so Up and Down move one wrapped row from the tail", () => {
	// At width 80 the fullscreen pane is 76 columns. The scrollbar takes two and
	// Markdown's margin one more, so a 74-column line fits the pane's full width
	// on one row but wraps at the 74 columns the transcript is displayed at.
	const { store, view } = harness(8);
	store.add(task("a"));
	const line = (id: string): string => `${Array.from({ length: 24 }, () => "ab").join(" ")} ${id}`;
	for (let index = 0; index < 12; index += 1) store.apply("a", { type: TASK_EVENT.TEXT, text: `${line(String(index).padStart(2, "0"))}${NL}` }, 2000);
	const item = store.thread("a").items[0];
	assert.ok(item, "the thread keeps the text");
	assert.equal(renderThreadItem(item, plainTheme, 76).length, 12, "the premise: every line fits the pane's full width on one row");
	assert.equal(renderThreadItem(item, plainTheme, 74).length, 24, "the premise: every line wraps at the displayed width");
	view.render(80);
	view.handleInput("F");
	const transcript = () => view.render(80).slice(2, 6).map((row) => stripAnsi(row).replace(/[│┃] │$/, "  │"));
	const tail = transcript();
	assert.equal(tail.join(NL).includes("11"), true, "the tail shows the last line's wrapped row");
	view.handleInput(`${ESC}[A`);
	assert.deepEqual(transcript().slice(1), tail.slice(0, 3), "Up moves exactly one displayed row up from the tail");
	view.handleInput(`${ESC}[B`);
	assert.deepEqual(transcript(), tail, "Down returns to the tail");
	view.dispose();
});

test("AgentsView drops cached thread rows when the card style or content preference changes", (t) => {
	// A completed item keeps its object identity, so the view serves its rows
	// from the render cache: a /gentle:customize change must still reach the
	// next frame, exactly as renderThreadItem reads the style at render time.
	const style = cardStyle();
	const content = cardContent();
	t.after(() => {
		setCardStyle(style);
		setCardContent(content);
	});
	const theme: AgentsViewTheme = { fg: (_color: string, text: string) => text, bg: (_role: string, text: string) => `${ESC}[48;5;22m${text}${ESC}[49m` };
	const { store, view } = harness(8, "s", undefined, theme);
	store.restore(task("a"), { ...emptyThread(), items: [
		{ kind: "tool" as const, callId: "call", name: "bash", args: { command: "echo hi" }, output: ["line 0", "line 1"].join(NL), running: false, isError: false },
	] });
	setCardStyle(CARD_STYLE.NEON);
	setCardContent(CARD_CONTENT.DEFAULT);
	const text = () => stripAnsi(view.render(80).join(NL));
	assert.equal(text().includes("╭─ $ bash $ echo hi"), true, "the default content titles the card with its verb");
	setCardContent(CARD_CONTENT.MINIMAL);
	assert.equal(text().includes("$ bash $"), false, "a content change drops the cached rows that still carried the verb");
	assert.equal(text().includes("╭─ $ echo hi"), true, "the minimal content reaches the completed item on the next frame");
	// A minimal card hides its collapsed body, so the style shows through the
	// card's head row: the ctrl+o toggle landed with branch 07.
	setCardStyle(CARD_STYLE.FLOAT);
	assert.equal(text().includes("▎ $ echo hi"), true, "a style change reaches the completed item on the next frame");
	assert.equal(text().includes("╭─ $ echo hi"), false, "the outlined head row is gone once the float style applies");
	view.dispose();
});

test("AgentsView scrollbar drag starts on press only, so a stationary click leaves no drag behind", () => {
	// pi-tui dispatches a stationary press and release, then a synthesized click
	// at the same cell. The press already moved the transcript, so the click
	// must not arm the drag again once the release ended it.
	const { store, view } = harness(8, "s", undefined, thumbTheme);
	store.add(task("a"));
	for (let index = 0; index < 14; index += 1) store.apply("a", { type: TASK_EVENT.TEXT, text: `click ${index}${NL}` }, 2000);
	view.render(80);
	assert.deepEqual(view.handleMouse(mouse(78, 3, 80, 8, "press")), { handled: true, capture: true, render: true }, "press grabs the scrollbar and captures the drag");
	assert.equal(view.handleMouse(mouse(78, 3, 80, 8, "release"))?.handled, true, "release ends the drag");
	view.handleMouse(mouse(78, 3, 80, 8, "click"));
	const frame = view.render(80);
	assert.equal(view.handleMouse(mouse(50, 5, 80, 8, "drag")), undefined, "no drag follows a completed click");
	assert.deepEqual(view.render(80), frame, "and the transcript stays where the gesture left it");
	view.dispose();
});

test("AgentsView scrollbar press on the thumb grabs it without moving the transcript, while a track press still jumps", () => {
	// With 104 rows in the four-row viewport a position of 50 rounds to thumb
	// index 2, and a position re-derived from that index reads 67: the press
	// records the grab offset and leaves the frame alone; only a track press
	// centres the thumb on the pointer. The drag then moves the thumb by the
	// pointer's displacement from the press.
	const { store, view } = harness(8, "s", undefined, thumbTheme);
	store.add(task("a"));
	for (let index = 0; index < 104; index += 1) store.apply("a", { type: TASK_EVENT.TEXT, text: `line ${index}${NL}` }, 2000);
	view.render(80);
	view.handleInput("F");
	for (let index = 0; index < 50; index += 1) view.handleInput(`${ESC}[A`);
	const before = view.render(80).map(stripAnsi);
	assert.match(before[2], /line 50/, "the premise: the viewport sits 50 rows above the tail");
	assert.equal(before[4][77], "┃", "the premise: that position rounds the thumb to track index 2, the fullscreen pane's column 77");
	assert.deepEqual(view.handleMouse(mouse(77, 4, 80, 8, "press")), { handled: true, capture: true, render: true }, "pressing the thumb grabs it and captures the drag");
	assert.deepEqual(view.render(80).map(stripAnsi), before, "the frame stays where it was: the rounded thumb index never re-derives the position");
	assert.deepEqual(view.handleMouse(mouse(50, 4, 80, 8, "drag")), { handled: true, render: true }, "horizontal movement keeps the capture");
	assert.deepEqual(view.render(80).map(stripAnsi), before, "horizontal movement keeps the original viewport");
	assert.deepEqual(view.handleMouse(mouse(50, 3, 80, 8, "drag")), { handled: true, render: true }, "the captured drag follows the pointer");
	assert.match(stripAnsi(view.render(80)[2]), /line 17/, "one row up from the press moves from the press position by one track-row displacement");
	assert.equal(view.handleMouse(mouse(50, 3, 80, 8, "release"))?.handled, true, "release ends the drag");
	assert.deepEqual(view.handleMouse(mouse(77, 2, 80, 8, "press")), { handled: true, capture: true, render: true }, "a press on the track still jumps");
	assert.match(stripAnsi(view.render(80)[2]), /line 0/, "the track press moves the viewport to the pointer");
	assert.equal(view.handleMouse(mouse(50, 5, 80, 8, "release"))?.handled, true, "release ends the track press");
	view.dispose();
});

test("AgentsView clamps the drag baseline of a thumb grab to the range a resize left on screen", () => {
	// 104 rows sit at the tail with Follow off (a thumb press leaves Follow
	// there) when the terminal grows from 8 to 58 rows: the frame now shows 54 of
	// them, so it clamps to row 50, while the saved position stays at 100 for
	// the day the terminal shrinks again. A thumb press made there takes the
	// displayed position as its drag baseline, so one row up moves the
	// viewport at once instead of being absorbed by the 50 rows the saved
	// position sits beyond the range.
	let rows = 8;
	const { store, view } = harness(() => rows, "s", undefined, thumbTheme);
	store.add(task("a"));
	for (let index = 0; index < 104; index += 1) store.apply("a", { type: TASK_EVENT.TEXT, text: `line ${index}${NL}` }, 2000);
	view.render(80);
	view.handleInput("F");
	view.render(80);
	// Reaching the tail by scrolling re-arms Follow (the tail rule), so the saved
	// position survives through a thumb press instead: the press leaves Follow
	// off with the viewport still at the tail. Fullscreen draws the bar in
	// column 77, with the thumb resting on the last track row.
	assert.deepEqual(view.handleMouse(mouse(77, 5, 80, 8, "press")), { handled: true, capture: true, render: true }, "the thumb press grabs it and leaves Follow off");
	assert.equal(view.handleMouse(mouse(77, 5, 80, 8, "release"))?.handled, true, "the release ends that press");
	assert.match(stripAnsi(view.render(80)[2]), /line 100/, "the premise: the viewport is back at the tail with Follow off");
	rows = 58;
	const resized = view.render(80);
	assert.match(stripAnsi(resized[2]), /line 50/, "the premise: the resized frame shows the position clamped to the range it displays");
	const thumb = resized.findIndex((row) => stripAnsi(row)[77] === "┃");
	assert.ok(thumb >= 0, "the premise: the resized frame draws its thumb");
	assert.deepEqual(view.handleMouse(mouse(77, thumb, 80, 58, "press")), { handled: true, capture: true, render: true }, "the thumb press grabs it");
	rows = 8;
	assert.match(stripAnsi(view.render(80)[2]), /line 100/, "the press kept the saved position: the tail returns at the old size");
	rows = 58;
	view.render(80);
	assert.deepEqual(view.handleMouse(mouse(77, thumb - 1, 80, 58, "drag")), { handled: true, render: true }, "a drag one row up");
	assert.match(stripAnsi(view.render(80)[2]), /line 48/, "the drag moves the viewport from the displayed position: one track row up of the 26 the thumb travels");
	view.dispose();
});

test("AgentsView thumb press leaves Follow, so output arriving before a same-row drag keeps the grabbed viewport", () => {
	// 14 rows put the followed viewport at offset 10 with the thumb on the
	// last track row. Output arriving after the press used to advance the
	// followed viewport to offset 20, and a drag along the pressed row then
	// restored offset 10 from the press baseline: a jump with no vertical
	// pointer movement. The press leaves Follow instead, so the viewport
	// stays where it was grabbed and that drag moves nothing.
	const { store, view } = harness(8, "s", undefined, thumbTheme);
	store.add(task("a"));
	for (let index = 0; index < 14; index += 1) store.apply("a", { type: TASK_EVENT.TEXT, text: `drag ${index}${NL}` }, 2000);
	view.render(80);
	assert.match(stripAnsi(view.render(80)[5]), /drag 13/, "the premise: Follow shows the tail");
	assert.equal(stripAnsi(view.render(80)[5])[78], "┃", "the premise: at offset 10 the thumb rests on the last track row");
	assert.deepEqual(view.handleMouse(mouse(78, 5, 80, 8, "press")), { handled: true, capture: true, render: true }, "the thumb press grabs it");
	for (let index = 14; index < 24; index += 1) store.apply("a", { type: TASK_EVENT.TEXT, text: `late ${index}${NL}` }, 2000);
	const held = view.render(80).map(stripAnsi);
	assert.match(held[2], /drag 10/, "output arriving under the grab leaves the viewport where it was grabbed: Follow is off");
	assert.deepEqual(view.handleMouse(mouse(50, 5, 80, 8, "drag")), { handled: true, render: true }, "a drag along the pressed row");
	assert.deepEqual(view.render(80).map(stripAnsi), held, "a drag with no vertical displacement keeps the grabbed viewport");
	view.dispose();
});

test("AgentsView thumb drag that reaches an end of the track lands on the matching end of the transcript", () => {
	// 104 rows in the four-row viewport put offset 50 on track index 2 of 4,
	// and one track row is a third of the range: the displacement alone stops
	// at 83 one row further down, short of the tail, with the pointer already
	// on the last track row. Reaching an end of the track selects the scroll
	// position of that end; between the ends the displacement still applies.
	const { store, view } = harness(8, "s", undefined, thumbTheme);
	store.add(task("a"));
	for (let index = 0; index < 104; index += 1) store.apply("a", { type: TASK_EVENT.TEXT, text: `line ${index}${NL}` }, 2000);
	view.render(80);
	view.handleInput("F");
	for (let index = 0; index < 50; index += 1) view.handleInput(`${ESC}[A`);
	assert.equal(stripAnsi(view.render(80)[4])[77], "┃", "the premise: offset 50 rests the thumb on track index 2");
	assert.deepEqual(view.handleMouse(mouse(77, 4, 80, 8, "press")), { handled: true, capture: true, render: true }, "the thumb press grabs it");
	assert.deepEqual(view.handleMouse(mouse(77, 5, 80, 8, "drag")), { handled: true, render: true }, "a drag to the last track row");
	assert.match(stripAnsi(view.render(80)[2]), /line 100/, "the last track row reaches the tail");
	assert.equal(stripAnsi(view.render(80)[5])[77], "┃", "the thumb rests under the pointer");
	assert.deepEqual(view.handleMouse(mouse(77, 2, 80, 8, "drag")), { handled: true, render: true }, "a drag to the first track row");
	assert.match(stripAnsi(view.render(80)[2]), /line 0/, "the first track row reaches the top");
	assert.equal(stripAnsi(view.render(80)[2])[77], "┃", "the thumb rests under the pointer again");
	assert.deepEqual(view.handleMouse(mouse(77, 4, 80, 8, "drag")), { handled: true, render: true }, "a drag back to the pressed row");
	assert.match(stripAnsi(view.render(80)[2]), /line 50/, "between the ends the displacement from the press still applies");
	view.dispose();
});

test("AgentsView ends a captured scrollbar drag on release even after a task update cleared the pointer layout", () => {
	// A selected-task update drops the pointer geometry until the next frame; a
	// release arriving in that window must still end the drag.
	const { store, view } = harness(8, "s", undefined, thumbTheme);
	store.add(task("a"));
	for (let index = 0; index < 14; index += 1) store.apply("a", { type: TASK_EVENT.TEXT, text: `late ${index}${NL}` }, 2000);
	view.render(80);
	assert.deepEqual(view.handleMouse(mouse(78, 3, 80, 8, "press")), { handled: true, capture: true, render: true }, "press grabs the scrollbar and captures the drag");
	store.apply("a", { type: TASK_EVENT.TEXT, text: `late update${NL}` }, 2000);
	assert.equal(view.handleMouse(mouse(78, 3, 80, 8, "release"))?.handled, true, "the release ends the drag although the update dropped the pointer layout");
	assert.equal(view.handleMouse(mouse(50, 5, 80, 8, "drag")), undefined, "no drag survives the release once the next frame exists");
	view.dispose();
});

test("AgentsView routes a captured scrollbar drag and its release ahead of the header controls", () => {
	// A drag that wanders over the Close button keeps moving the thumb, and a
	// release there ends the drag: the header's hit test owns ordinary clicks
	// only, and a release is no click.
	const { store, view, events } = harness(8, "s", undefined, thumbTheme);
	store.add(task("a"));
	for (let index = 0; index < 14; index += 1) store.apply("a", { type: TASK_EVENT.TEXT, text: `over ${index}${NL}` }, 2000);
	const lines = view.render(80);
	const top = stripAnsi(lines[0] ?? "");
	const closeX = visibleWidth(top.slice(0, top.indexOf("[× Close]")));
	assert.deepEqual(view.handleMouse(mouse(78, 3, 80, 8, "press")), { handled: true, capture: true, render: true }, "press grabs the scrollbar and captures the drag");
	const before = stripAnsi(view.render(80)[2] ?? "");
	assert.match(before, /over 3/, "the press moved the transcript off its tail");
	assert.deepEqual(view.handleMouse(mouse(closeX, 0, 80, 8, "drag")), { handled: true, render: true }, "the captured drag keeps moving over the Close button");
	assert.match(stripAnsi(view.render(80)[2] ?? ""), /over 0/, "a drag up to the header scrolls the transcript to its top");
	assert.deepEqual(view.handleMouse(mouse(closeX, 0, 80, 8, "release")), { handled: true, render: true }, "the release over the Close button ends the drag");
	assert.deepEqual(events, [], "a release is no click: Close never fires");
	assert.equal(view.handleMouse(mouse(50, 5, 80, 8, "drag")), undefined, "no drag survives the release");
	view.dispose();
});

test("ctrl+t reveals and re-hides thinking blocks, leaving one Thinking... row while hidden", () => {
	const { store, view } = harness(16);
	store.restore(task("a"), { ...emptyThread(), items: [
		{ kind: "thinking" as const, text: "secret reasoning" },
		{ kind: "text" as const, text: "visible answer\n" },
		{ kind: "note" as const, text: "kept note" },
	] });
	const initialLines = view.render(80).map(stripAnsi);
	const initial = initialLines.join("\n");
	assert.doesNotMatch(initial, /secret reasoning/, "the overlay opens with thinking hidden");
	assert.equal((initial.match(/Thinking\.\.\./g) ?? []).length, 1, "hidden thinking keeps exactly one label row");
	assert.match(initialLines[2] ?? "", /Thinking\.\./, "the label row sits at the transcript margin like every frameless row");
	assert.match(initial, /visible answer/, "text items stay visible");
	assert.match(initial, /kept note/, "note items stay visible");
	assert.match(initial, /Subagent explore/, "the task list row is untouched");
	view.handleInput("\x14");
	const shown = stripAnsi(view.render(80).join("\n"));
	assert.match(shown, /secret reasoning/, "ctrl+t reveals the thinking block");
	assert.doesNotMatch(shown, /Thinking\.\./, "the label row is gone once the reasoning itself shows");
	view.handleInput("\x14");
	const hidden = stripAnsi(view.render(80).join("\n"));
	assert.doesNotMatch(hidden, /secret reasoning/, "ctrl+t hides the thinking block again");
	assert.match(hidden, /Thinking\.\./, "the single label row returns");
	assert.equal(view.selectedTask()?.id, "a", "the toggle never changes the selection");
	view.dispose();
});

test("ctrl+o expands the tool output body from its preview and collapses it back", () => {
	const { store, view } = harness(16);
	store.restore(task("a"), { ...emptyThread(), items: [
		{ kind: "tool" as const, callId: "call", name: "bash", args: {}, output: Array.from({ length: 8 }, (_, index) => `secret stdout ${index}`).join("\n"), running: false, isError: false },
	] });
	const text = () => stripAnsi(view.render(80).join("\n"));
	const initial = text();
	assert.doesNotMatch(initial, /secret stdout 0/, "the overlay opens with the early output rows folded behind the preview");
	assert.match(initial, /secret stdout 7/, "the preview keeps the output tail, so the body is never lost");
	assert.match(initial, /ctrl\+o to expand/, "a collapsed tool card says how to restore its output");
	assert.match(initial, /\$ bash/, "the tool card head stays visible");
	view.handleInput("\x0f");
	const expanded = text();
	assert.match(expanded, /secret stdout 0/, "ctrl+o expands the full output under its tool card");
	assert.match(expanded, /ctrl\+o to collapse/, "an expanded tool card says how to fold its output");
	view.handleInput("\x0f");
	const collapsed = text();
	assert.doesNotMatch(collapsed, /secret stdout 0/, "the early output rows fold away again");
	assert.match(collapsed, /secret stdout 7/, "the preview tail returns");
	assert.match(collapsed, /ctrl\+o to expand/);
	view.dispose();
});

test("AgentsView footer hints no longer advertise the ctrl+o tools toggle", () => {
	const { store, view } = harness(8);
	store.add(task("active"));
		const footer = stripAnsi(view.render(220).find((line) => stripAnsi(line).includes("ctrl+t thinking")) ?? "");
	assert.ok(footer.length > 0, "the footer with the thinking hint is rendered");
	assert.equal(footer.includes("ctrl+o tools"), false, "the tool-output toggle leaves the footer hints");
	assert.equal(footer.includes("ctrl+t thinking"), true, "the thinking hint stays");
});

test("AgentsView task header row spends the full pane width, which the scrollbar leaves blank on that row", () => {
	const { store, view } = harness(12);
	store.restore(task("a"), { ...emptyThread(), items: Array.from({ length: 30 }, (_, index) => ({ kind: "text" as const, text: `line ${index}` })) });
	const narrow = view.render(80).map(stripAnsi);
	// origin/main, before the scrollbar, clipped this header at the 50-column pane.
	assert.ok(narrow[1]?.endsWith("│ explore · running · gpt-5.6-terra · 34k · $0.270 …│"), `the header keeps origin/main's text at 80 columns: ${narrow[1]}`);
	assert.match(narrow[3] ?? "", / [│┃]│$/, "transcript rows still give up the scrollbar's columns");
	const wide = view.render(120).map(stripAnsi);
	assert.match(wide[1] ?? "", /│ explore · running · gpt-5\.6-terra · 34k · \$0\.270 · 1m00s {24}│$/, "a header that fits renders whole at 120 columns");
	view.dispose();
});

test("AgentsView footer shows the thinking hint at 80 and 120 columns without displacing the controls", () => {
	for (const fullscreen of [false, true]) {
		for (const width of [80, 120]) {
			const { store, view } = harness(12);
			store.add(task("a"));
			view.render(width);
			if (fullscreen) view.handleInput("F");
			const frame = view.render(width).map(stripAnsi);
			const footer = frame[frame.length - 2] ?? "";
			const where = `${fullscreen ? "fullscreen" : "panes"} at ${width} columns`;
			for (const control of ["[ Follow ]", "[ Open session ]", "[Stop]", "[Scope]"]) assert.ok(footer.includes(control), `${control} stays in the footer, ${where}: ${footer}`);
			assert.ok(frame[0]?.includes("[× Close]"), `Close stays in the header, ${where}`);
			assert.ok(footer.includes("ctrl+t thinking"), `the thinking hint is visible, ${where}: ${footer}`);
			view.dispose();
		}
	}
});

test("AgentsView matches and words the expand and thinking toggles through the injected keybindings", () => {
	// The process-wide manager keeps ctrl+o and ctrl+t; only the injected one is rebound.
	const keybindings = appKeybindings({ toolsExpand: "ctrl+y", thinkingToggle: "ctrl+g" });
	const { store, view } = harness(16, "s", undefined, plainTheme, {}, keybindings);
	store.restore(task("a"), { ...emptyThread(), items: [
		{ kind: "thinking" as const, text: "secret reasoning" },
		{ kind: "tool" as const, callId: "call", name: "bash", args: {}, output: Array.from({ length: 8 }, (_, index) => `secret stdout ${index}`).join("\n"), running: false, isError: false },
	] });
	const text = () => stripAnsi(view.render(120).join("\n"));
	const initial = text();
	assert.match(initial, /ctrl\+g thinking/, "the footer names the rebound thinking key");
	assert.doesNotMatch(initial, /ctrl\+t thinking/);
	assert.match(initial, /ctrl\+y to expand/, "the card names the rebound expand key");
	assert.doesNotMatch(initial, /ctrl\+o to expand/);
	view.handleInput("\x0f");
	view.handleInput("\x14");
	const defaults = text();
	assert.doesNotMatch(defaults, /secret stdout 0/, "the default expand key no longer toggles");
	assert.doesNotMatch(defaults, /secret reasoning/, "the default thinking key no longer toggles");
	view.handleInput("\x19");
	view.handleInput("\x07");
	const rebound = text();
	assert.match(rebound, /secret stdout 0/, "the rebound expand key expands the tool output");
	assert.match(rebound, /ctrl\+y to collapse/, "the expanded card names the rebound key");
	assert.match(rebound, /secret reasoning/, "the rebound thinking key reveals the thinking block");
	view.dispose();
});

test("AgentsView footer hints place ctrl+home top and ctrl+end bottom right after ctrl+t thinking", () => {
	const { store, view } = harness(8);
	store.add(task("active"));
		const footer = stripAnsi(view.render(220).find((line) => stripAnsi(line).includes("ctrl+t thinking")) ?? "");
	const thinking = footer.indexOf("ctrl+t thinking");
	const top = footer.indexOf("ctrl+home top");
	const bottom = footer.indexOf("ctrl+end bottom");
	assert.ok(thinking >= 0, "the thinking hint is rendered");
	assert.ok(top > thinking, "ctrl+home top follows the thinking hint");
	assert.ok(bottom > top, "ctrl+end bottom follows ctrl+home top");
});

test("AgentsView ends a scrollbar grab once another transcript is selected, so the stale drag never moves it", () => {
	// The grab belongs to the transcript it was pressed on. An update to that
	// same transcript keeps the grab; selecting another task ends it, and no
	// captured drag reaches the newly rendered thread.
	const { store, view } = harness(8, "s", undefined, thumbTheme);
	store.add(task("a"));
	store.add(task("b", { agent: "b", createdAt: 900, lastActivityAt: 900 }));
	for (let index = 0; index < 14; index += 1) store.apply("a", { type: TASK_EVENT.TEXT, text: `drag ${index}${NL}` }, 2000);
	for (let index = 0; index < 14; index += 1) store.apply("b", { type: TASK_EVENT.TEXT, text: `other ${index}${NL}` }, 2000);
	view.render(80);
	assert.deepEqual(view.handleMouse(mouse(78, 3, 80, 8, "press")), { handled: true, capture: true, render: true }, "press grabs the scrollbar and captures the drag");
	store.apply("a", { type: TASK_EVENT.TEXT, text: `same ${NL}` }, 2000);
	view.render(80);
	assert.deepEqual(view.handleMouse(mouse(78, 2, 80, 8, "drag")), { handled: true, render: true }, "an update to the same transcript keeps the grab: the captured drag still moves it");
	view.handleInput("j");
	assert.equal(view.selectedTask()?.id, "b", "j selects the next task mid-drag");
	assert.equal(view.handleMouse(mouse(50, 5, 80, 8, "drag")), undefined, "the stale captured drag does not reach the new transcript");
	assert.match(stripAnsi(view.render(80).join(NL)), /other 13/, "the new transcript still shows its tail");
	assert.equal(view.handleMouse(mouse(78, 3, 80, 8, "release")), undefined, "no grab remains for the release to end");
	view.dispose();
});

test("End establishes the tail before the next scroll input, so PageUp straight after End pages up from the tail", () => {
	// ctrl+end re-arms Follow without a frame in between; the next scroll
	// input starts from the tail that End resolved, not from the offset the
	// last frame painted, and End alone still follows new output.
	const { store, view } = harness(8);
	store.add(task("a"));
	for (let index = 0; index < 12; index += 1) store.apply("a", { type: TASK_EVENT.TEXT, text: `step ${index}${NL}` }, 2000);
	const text = () => stripAnsi(view.render(80).join(NL));
	view.handleInput(`${ESC}[1;5H`);
	assert.match(text(), /step 0/, "the premise: ctrl+home leaves the viewport at the top");
	view.handleInput(`${ESC}[1;5F`);
	view.handleInput(`${ESC}[5~`);
	const paged = text();
	assert.match(paged, /step 7/, "PageUp straight after End shows the row one page above the tail");
	assert.doesNotMatch(paged, /step 11/, "the tail row sits one page below the viewport");
	assert.doesNotMatch(paged, /step 0/, "the viewport did not stay at the top");
	view.handleInput(`${ESC}[1;5F`);
	store.apply("a", { type: TASK_EVENT.TEXT, text: `late event${NL}` }, 2000);
	assert.match(text(), /late event/, "End by itself still follows new output");
	view.dispose();
});

test("AgentsView ignores a scrollbar press while the transcript fits, and a release still ends a grab that outlived the overflow", () => {
	// No thumb is drawn when everything fits, so a press on the track neither
	// grabs the pointer nor leaves Follow: output that overflows later keeps
	// arriving in view. A grab taken while the transcript overflowed still
	// ends on release once everything fits.
	const short = harness(8, "s", undefined, thumbTheme);
	short.store.add(task("a"));
	short.view.render(80);
	assert.equal(short.view.handleMouse(mouse(78, 3, 80, 8, "press")), undefined, "a press on a track without a thumb is inert");
	assert.equal(thumbDragging(short.view), false, "no grab was started");
	for (let index = 0; index < 14; index += 1) short.store.apply("a", { type: TASK_EVENT.TEXT, text: `late ${index}${NL}` }, 2000);
	assert.match(stripAnsi(short.view.render(80).join(NL)), /late 13/, "Follow stayed armed, so the output that now overflows shows its tail");
	short.view.dispose();
	let rows = 8;
	const { store, view } = harness(() => rows, "s", undefined, thumbTheme);
	store.add(task("a"));
	for (let index = 0; index < 14; index += 1) store.apply("a", { type: TASK_EVENT.TEXT, text: `fits ${index}${NL}` }, 2000);
	view.render(80);
	assert.deepEqual(view.handleMouse(mouse(78, 3, 80, 8, "press")), { handled: true, capture: true, render: true }, "press grabs the scrollbar while the transcript overflows");
	rows = 24;
	const frame = view.render(80);
	assert.equal(stripAnsi(frame.join(NL)).includes("█"), false, "no thumb is drawn once everything fits");
	assert.equal(view.handleMouse(mouse(78, 3, 80, frame.length, "release"))?.handled, true, "the release still ends the grab that outlived the overflow");
	assert.equal(thumbDragging(view), false, "the next frame shows no active drag");
	view.dispose();
});

test("AgentsView ignores a drag that enters the scrollbar column without a press on the bar", () => {
	// A text-selection drag, or a right-button drag, can wander into the
	// scrollbar column: with no press on the bar there is no grab, so the
	// transcript keeps its frame and Follow stays armed.
	const { store, view } = harness(8, "s", undefined, thumbTheme);
	store.add(task("a"));
	for (let index = 0; index < 14; index += 1) store.apply("a", { type: TASK_EVENT.TEXT, text: `drag ${index}${NL}` }, 2000);
	const before = view.render(80);
	assert.equal(thumbDragging(view), false, "the premise: nothing is being dragged");
	assert.equal(view.handleMouse(mouse(78, 3, 80, 8, "drag")), undefined, "a left-button drag without a press on the bar is inert");
	assert.equal(view.handleMouse({ ...mouse(78, 3, 80, 8, "drag"), button: "right" }), undefined, "a right-button drag is inert too");
	assert.equal(thumbDragging(view), false, "no drag started");
	assert.deepEqual(view.render(80), before, "the transcript keeps its frame");
	store.apply("a", { type: TASK_EVENT.TEXT, text: `late event${NL}` }, 2000);
	assert.match(stripAnsi(view.render(80).join(NL)), /late event/, "Follow stayed armed");
	view.dispose();
});

test("clicking a tool card row expands only that card, and clicking again collapses it back", () => {
	const { store, view } = harness(16);
	store.restore(task("a"), { ...emptyThread(), items: [
		{ kind: "tool" as const, callId: "one", name: "bash", args: {}, output: Array.from({ length: 4 }, (_, index) => `first out ${index}`).join("\n"), running: false, isError: false },
		{ kind: "tool" as const, callId: "two", name: "bash", args: {}, output: Array.from({ length: 4 }, (_, index) => `second out ${index}`).join("\n"), running: false, isError: false },
	] });
	const frame = () => view.render(80).map(stripAnsi);
	const initial = frame();
	assert.doesNotMatch(initial.join("\n"), /first out 0/, "the first card starts folded behind its preview");
	const firstCardRow = initial.findIndex((line) => line.includes("first out"));
	assert.ok(firstCardRow >= 1, "a body row of the first card is on screen");
	const separatorRow = firstCardRow + 4;
	assert.equal(initial[separatorRow].slice(29, 77).trim().length, 0, "the row below the first card is the blank separator");
	assert.equal(view.handleMouse(mouse(40, separatorRow, 80, initial.length, "click")), undefined, "blank separator rows stay inert");
	assert.equal(view.handleMouse(mouse(40, firstCardRow, 80, initial.length, "click"))?.handled, true, "a left click on the card's rows toggles it");
	const expanded = frame();
	assert.match(expanded.join("\n"), /first out 0/, "an early output row of the clicked card appears");
	assert.match(expanded.join("\n"), /ctrl\+o to collapse/, "the clicked card offers the collapse hint");
	assert.match(expanded.join("\n"), /second out 3/, "the second card keeps its collapsed preview tail");
	assert.doesNotMatch(expanded.join("\n"), /second out 0/, "the second card stays collapsed");
	assert.match(expanded.join("\n"), /ctrl\+o to expand/, "the second card keeps the expand hint");
	assert.equal(view.handleMouse({ ...mouse(40, firstCardRow, 80, initial.length, "click"), button: "right" }), undefined, "right clicks on card rows stay inert");
	const again = frame();
	const cardRow = again.findIndex((line) => line.includes("first out"));
	assert.ok(cardRow >= 1);
	assert.equal(view.handleMouse(mouse(40, cardRow, 80, again.length, "click"))?.handled, true, "clicking a row of the expanded card collapses it");
	const collapsed = frame();
	assert.doesNotMatch(collapsed.join("\n"), /first out 0/, "clicking again folds the card back behind its preview");
	assert.match(collapsed.join("\n"), /first out 3/, "the preview tail returns");
	view.dispose();
});

test("after an individual click expansion, ctrl+o resets every card to the global state", () => {
	const { store, view } = harness(16);
	store.restore(task("a"), { ...emptyThread(), items: [
		{ kind: "tool" as const, callId: "one", name: "bash", args: {}, output: Array.from({ length: 4 }, (_, index) => `first out ${index}`).join("\n"), running: false, isError: false },
		{ kind: "tool" as const, callId: "two", name: "bash", args: {}, output: Array.from({ length: 4 }, (_, index) => `second out ${index}`).join("\n"), running: false, isError: false },
	] });
	const text = () => stripAnsi(view.render(80).join("\n"));
	const clickFirstCard = (): void => {
		const lines = view.render(80).map(stripAnsi);
		const row = lines.findIndex((line) => line.includes("first out"));
		assert.ok(row >= 1, "a first-card row is on screen");
		assert.equal(view.handleMouse(mouse(40, row, 80, lines.length, "click"))?.handled, true);
	};
	clickFirstCard();
	assert.match(text(), /first out 0/, "the clicked card is expanded on its own");
	assert.doesNotMatch(text(), /second out 0/, "the other card stays collapsed");
	clickFirstCard();
	assert.doesNotMatch(text(), /first out 0/, "the clicked card is individually collapsed");
	view.handleInput("\x0f");
	assert.match(text(), /first out 0/, "ctrl+o reclaims the individually collapsed card into the expanded global state");
	assert.match(text(), /second out 0/, "ctrl+o resets every card to the global state");
	view.handleInput("\x0f");
	assert.doesNotMatch(text(), /first out 0/);
	assert.doesNotMatch(text(), /second out 0/, "the second flip collapses both cards again");
	view.dispose();
});

test("a card expansion belongs to one task, so a sibling reusing the callId stays collapsed", () => {
	// A callId names a card inside one task's thread: two tasks carrying the
	// same callId are different cards and must not share an expansion choice.
	const { store, view } = harness(16);
	const card = (label: string) => ({ kind: "tool" as const, callId: "call", name: "bash", args: {}, output: Array.from({ length: 4 }, (_, index) => `${label} out ${index}`).join("\n"), running: false, isError: false });
	store.restore(task("a"), { ...emptyThread(), items: [card("alpha")] });
	store.restore(task("b"), { ...emptyThread(), items: [card("beta")] });
	if (view.selectedTask()?.id !== "a") view.handleInput("j");
	assert.equal(view.selectedTask()?.id, "a");
	const text = () => stripAnsi(view.render(80).join("\n"));
	const clickCard = (label: string): void => {
		const lines = view.render(80).map(stripAnsi);
		const row = lines.findIndex((line) => line.includes(label));
		assert.ok(row >= 1, `a ${label} row is on screen`);
		assert.equal(view.handleMouse(mouse(40, row, 80, lines.length, "click"))?.handled, true);
	};
	clickCard("alpha out");
	assert.match(text(), /alpha out 0/, "the selected task's card expands");
	view.handleInput("j");
	assert.equal(view.selectedTask()?.id, "b");
	assert.doesNotMatch(text(), /beta out 0/, "the sibling task's card reusing the callId stays collapsed");
	assert.match(text(), /beta out 3/, "the sibling keeps its preview tail");
	view.handleInput("k");
	assert.equal(view.selectedTask()?.id, "a");
	assert.match(text(), /alpha out 0/, "the first task's own choice survives the visit to its sibling");
	view.dispose();
});

test("clicking a tool card in the fullscreen details view toggles that card", () => {
	const { store, view } = harness(16);
	store.restore(task("a"), { ...emptyThread(), items: [
		{ kind: "tool" as const, callId: "call", name: "bash", args: {}, output: Array.from({ length: 4 }, (_, index) => `tail out ${index}`).join("\n"), running: false, isError: false },
	] });
	view.render(80);
	view.handleInput("F");
	const lines = view.render(80).map(stripAnsi);
	assert.match(lines.join("\n"), /ctrl\+o to expand/, "the card starts collapsed in the details view");
	const cardRow = lines.findIndex((line) => line.includes("tail out"));
	assert.ok(cardRow >= 1, "a card body row is on screen");
	assert.equal(view.handleMouse(mouse(40, cardRow, 80, lines.length, "click"))?.handled, true, "the details pane's transcript columns toggle the card");
	assert.match(view.render(80).map(stripAnsi).join("\n"), /tail out 0/, "the expanded body appears in the fullscreen view");
	view.dispose();
});

test("a card-style change re-renders the transcript tool cards on the next frame without closing the overlay", () => {
	const previous = cardStyle();
	const ESC = String.fromCharCode(27);
	const bgTheme = {
		fg: (_color: string, text: string) => text,
		bg: (_color: string, text: string) => ESC + "[45m" + text + ESC + "[49m",
	};
	const { store, view, events } = harness(16, "s", undefined, bgTheme);
	store.restore(task("a"), { ...emptyThread(), items: [
		{ kind: "text" as const, text: "style text\n" },
		{ kind: "tool" as const, callId: "call", name: "bash", args: { command: "echo hi" }, output: "style 4\nstyle 5\n", running: false, isError: false },
	] });
	setCardStyle(CARD_STYLE.FLOAT);
	view.render(80);
	const floatRows = view.render(80).map(stripAnsi);
	setCardStyle(CARD_STYLE.NEON);
	view.render(80);
	const neonRows = view.render(80).map(stripAnsi);
	const body = (rows: string[]) => rows.slice(2, rows.length - 2).join("\n");
	const textRow = (rows: string[]) => rows.find((line) => line.includes("style text"));
	assert.notEqual(body(neonRows), body(floatRows), "the style change re-renders the tool cards on the next frame while the overlay stays open");
	assert.ok(textRow(floatRows) !== undefined && textRow(neonRows) !== undefined, "the frameless text block stays on screen in both styles");
	assert.equal(textRow(neonRows), textRow(floatRows), "frameless text blocks render identically in both card styles");
	assert.match(body(floatRows), /\$ bash \$ echo hi[\s\S]*style 4[\s\S]*style 5/, "the transcript body is still on screen in the new style");
	assert.match(body(floatRows), /▎/, "the float style paints its accent bars");
	assert.doesNotMatch(body(floatRows), /╰─/, "the float style drops the rounded closing rule");
	assert.match(body(neonRows), /╰─/, "the outlined style closes its card with a rounded rule");
	assert.doesNotMatch(body(neonRows), /▎/, "the outlined style has no accent bars");
	assert.deepEqual(events, [], "a style change never closes the overlay");
	setCardStyle(previous);
});

test("a Card content change re-renders the transcript tool cards on the next frame", (t) => {
	const previous = cardContent();
	t.after(() => setCardContent(previous));
	setCardContent(CARD_CONTENT.DEFAULT);
	const { store, view, events } = harness(16);
	store.restore(task("a"), { ...emptyThread(), items: [
		{ kind: "tool" as const, callId: "call", name: "bash", args: { command: "echo hi" }, output: Array.from({ length: 6 }, (_, index) => `cache out ${index}`).join("\n"), running: false, isError: false },
	] });
	const preview = view.render(80).map(stripAnsi);
	assert.match(preview.join("\n"), /bash \$ echo hi/, "the default preference titles bash with its verb prefix");
	assert.match(preview.join("\n"), /cache out 5/, "the default preference keeps the three-row preview tail");
	assert.doesNotMatch(preview.join("\n"), /cache out 0/, "the default preview folds the early rows");
	setCardContent(CARD_CONTENT.MINIMAL);
	const minimal = view.render(80).map(stripAnsi);
	assert.doesNotMatch(minimal.join("\n"), /bash \$ echo hi/, "the minimal preference titles bash with the bare command");
	assert.match(minimal.join("\n"), /\$ echo hi/);
	assert.match(minimal.join("\n"), /ctrl\+o to expand/, "the minimal card keeps its expand hint");
	assert.doesNotMatch(minimal.join("\n"), /cache out 5/, "the minimal preference drops the preview rows on the next frame");
	assert.deepEqual(events, [], "a content change never closes the overlay");
	view.dispose();
});

test("clicking a Thinking... label row reveals that block alone, and clicking its shown rows hides it again", () => {
	const { store, view } = harness(16);
	store.restore(task("a"), { ...emptyThread(), items: [
		{ kind: "thinking" as const, text: "first reasoning" },
		{ kind: "text" as const, text: "visible answer\n" },
		{ kind: "thinking" as const, text: "second reasoning" },
	] });
	const frame = () => view.render(80).map(stripAnsi);
	const initial = frame();
	assert.equal((initial.join("\n").match(/Thinking\.\.\./g) ?? []).length, 2, "both thinking blocks start collapsed");
	const firstLabel = initial.findIndex((line) => line.includes("Thinking..."));
	assert.ok(firstLabel >= 1, "a collapsed thinking label row is on screen");
	assert.equal(view.handleMouse(mouse(40, firstLabel, 80, initial.length, "click"))?.handled, true, "a left click on the label row reveals that block");
	const shown = frame();
	assert.match(shown.join("\n"), /first reasoning/, "the clicked block reveals its reasoning");
	assert.doesNotMatch(shown.join("\n"), /second reasoning/, "the second block keeps its reasoning hidden");
	assert.equal((shown.join("\n").match(/Thinking\.\.\./g) ?? []).length, 1, "the second block keeps its own label row");
	const reasoningRow = shown.findIndex((line) => line.includes("first reasoning"));
	assert.ok(reasoningRow >= 1, "a shown reasoning row is on screen");
	assert.equal(view.handleMouse(mouse(40, reasoningRow, 80, shown.length, "click"))?.handled, true, "a left click on a shown row hides the block again");
	const hidden = frame();
	assert.doesNotMatch(hidden.join("\n"), /first reasoning/, "the clicked block collapsed back to its label row");
	assert.equal((hidden.join("\n").match(/Thinking\.\.\./g) ?? []).length, 2, "both labels are back");
	const textRow = hidden.findIndex((line) => line.includes("visible answer"));
	assert.ok(textRow >= 1, "a text row is on screen");
	assert.equal(view.handleMouse(mouse(40, textRow, 80, hidden.length, "click")), undefined, "text rows stay inert");
	const separator = hidden.findIndex((line, index) => index > 1 && line.slice(29, 77).trim().length === 0);
	assert.ok(separator >= 1, "a blank separator row is on screen");
	assert.equal(view.handleMouse(mouse(40, separator, 80, hidden.length, "click")), undefined, "blank separator rows stay inert");
	view.handleInput("\x14");
	const global = frame();
	assert.match(global.join("\n"), /first reasoning/, "ctrl+t still flips every block globally");
	assert.match(global.join("\n"), /second reasoning/, "the global flip reclaims any individual choice");
	view.handleInput("\x14");
	const reset = frame();
	assert.doesNotMatch(reset.join("\n"), /first reasoning/, "the second global flip hides every block again");
	assert.doesNotMatch(reset.join("\n"), /second reasoning/);
	view.dispose();
});

test("real-shaped clicks through the native fullscreen interaction toggle thinking blocks, tool cards, and the pre-existing controls", () => {
	// The overlay mounts the view inside a NativeFullscreenInteraction, and pi's
	// alt screen dispatches real mouse events to that interaction with the
	// overlay frame's bounds (the fullscreen overlay is terminal-sized), local
	// x/y and button "left"; pi itself synthesizes the click on release, so a
	// plain press stays inert. This pins the mounting path the view-level tests
	// bypass: every toggle must keep working through interaction.handleMouse.
	const { store, view, events } = harness(40);
	store.restore(task("a"), { ...emptyThread(), items: [
		{ kind: "thinking" as const, text: "first reasoning" },
		{ kind: "tool" as const, callId: "call", name: "bash", args: { command: "echo hi" }, output: "alpha\nbeta\ngamma\ndelta", running: false, isError: false },
		{ kind: "text" as const, text: "visible answer\n" },
	] });
	const interaction = createNativeFullscreenInteraction({ keyboardTarget: view, requestRender: () => {}, mouseObserver: view.mouseObserver() });
	interaction.addChild(view);
	const frame = () => interaction.render(80).map(stripAnsi);
	const click = (x: number, y: number) => interaction.handleMouse(mouse(x, y, 80, 40, "click"));

	const initial = frame();
	assert.equal(initial.length, 40, "the fullscreen overlay renders one row per terminal row");
	const labelRow = initial.findIndex((line) => line.includes("Thinking..."));
	assert.ok(labelRow >= 1, "a collapsed thinking label row is on screen");
	assert.equal(interaction.handleMouse(mouse(60, labelRow, 80, 40, "press")), undefined, "a press stays inert: pi synthesizes the click on release itself");
	assert.equal(click(60, labelRow)?.handled, true, "a real-shaped click on the label row reveals that block through the interaction");
	assert.match(frame().join("\n"), /first reasoning/, "the clicked block reveals its reasoning through the interaction");
	const reasoningRow = frame().findIndex((line) => line.includes("first reasoning"));
	assert.equal(click(60, reasoningRow)?.handled, true, "a real-shaped click on a shown row hides the block again");
	assert.doesNotMatch(frame().join("\n"), /first reasoning/, "the block collapsed back to its label row");

	const collapsed = frame();
	const toolRow = collapsed.findIndex((line) => line.includes("bash"));
	assert.ok(toolRow >= 1, "a tool card row is on screen");
	assert.doesNotMatch(collapsed.join("\n"), /alpha/, "the collapsed card keeps only its preview tail");
	assert.equal(click(60, toolRow)?.handled, true, "a real-shaped click on the tool card expands it through the interaction");
	assert.match(frame().join("\n"), /alpha/, "the clicked card shows its early output");

	assert.equal(click(4, 1)?.handled, true, "a task-row click through the interaction still selects the task");
	assert.equal(view.selectedTask()?.id, "a", "the task-row click keeps the selection");
	assert.equal(click(5, 38)?.handled, true, "a footer Follow click through the interaction still works");
	assert.deepEqual(events, [], "the pre-existing pointer controls fire no side effects here");
	assert.equal(click(60, 40), undefined, "a click below the rendered frame stays inert");
	view.dispose();
});

// Clicks the nth body row of the selected task's transcript that shows `label`,
// through the same left click pi synthesizes on release.
function clickThreadRow(view: AgentsView, label: string, occurrence = 0): void {
	const lines = view.render(80).map(stripAnsi);
	const rows = lines.flatMap((line, index) => (line.includes(label) ? [index] : []));
	assert.ok(rows.length > occurrence, `${label} row ${occurrence} must be on screen`);
	assert.equal(view.handleMouse(mouse(40, rows[occurrence], 80, lines.length, "click"))?.handled, true);
}

test("a click on the task header row stays inert when the transcript is scrolled, even with a card row just above the window", () => {
	// Body row 0 is the task header. Once the transcript scrolled, the click
	// hit-test indexed flat line start - 1 for it, so a header click toggled
	// the thinking block or tool card scrolled off just above the window.
	const { store, view } = harness(16);
	store.restore(task("a"), { ...emptyThread(), items: [
		{ kind: "thinking" as const, text: "secret reasoning" },
		{ kind: "tool" as const, callId: "call", name: "bash", args: {}, output: Array.from({ length: 6 }, (_, index) => `card out ${index}`).join(NL), running: false, isError: false },
		...Array.from({ length: 12 }, (_, index) => ({ kind: "text" as const, text: `line ${index}${NL}` })),
	] });
	const frame = (): string[] => view.render(80).map(stripAnsi);
	const top = (): string[] => {
		view.handleInput(`${ESC}[1;5H`);
		return frame();
	};
	const wheel = (delta: number): void => {
		assert.equal(view.handleMouse(mouse(50, 2, 80, frame().length, "wheel", delta))?.handled, true, "a wheel notch scrolls the transcript by one line");
	};
	const headerClick = () => view.handleMouse(mouse(40, 1, 80, frame().length, "click"));
	const initial = top();
	assert.match(initial[1], /running · gpt-5\.6-terra/, "the premise: body row 0 is the task header line");
	assert.match(initial[2], /Thinking\.\.\./, "the premise: from the top, the hidden block's label is the first transcript line");
	const cardBottom = initial.findIndex((line) => line.includes("╰─"));
	assert.ok(cardBottom > 2 && cardBottom < 14, "the premise: the collapsed tool card is on screen from the top");
	wheel(1);
	const labelAbove = frame();
	assert.doesNotMatch(labelAbove.join(NL), /Thinking\.\.\./, "the premise: one notch down leaves the label row just above the window");
	assert.equal(headerClick(), undefined, "a header click toggles nothing while a thinking block sits right above the window");
	assert.deepEqual(frame(), labelAbove, "the header click leaves the frame unchanged");
	assert.match(top().join(NL), /Thinking\.\.\./, "the block above the window is still hidden");
	for (let notch = 1; notch < cardBottom; notch += 1) wheel(1);
	const cardAbove = frame();
	assert.doesNotMatch(cardAbove.slice(1, 14).join(NL), /card out|bash|╰─/, "the premise: the whole tool card sits above the window");
	assert.equal(headerClick(), undefined, "a header click toggles nothing while the tool card's last row sits right above the window");
	assert.deepEqual(frame(), cardAbove, "the header click leaves the frame unchanged");
	assert.match(top().join(NL), /ctrl\+o to expand/, "the card above the window is still collapsed");
	for (let notch = 1; notch < cardBottom; notch += 1) wheel(1);
	wheel(-1);
	assert.match(frame()[2], /╰─/, "the premise: one notch up brings the card's last row right under the header");
	assert.equal(view.handleMouse(mouse(40, 2, 80, frame().length, "click"))?.handled, true, "a transcript row under the header still toggles the card it shows");
	assert.match(top().join(NL), /ctrl\+o to collapse/, "that card expanded");
	view.dispose();
});

test("a clicked thinking block's override belongs to its own task, so another task's block at the same index stays hidden", () => {
	// The override key is scoped to the task, so it is never shared with the
	// block another task's thread keeps at the same index.
	const { store, view } = harness(16);
	store.restore(task("a"), { ...emptyThread(), items: [
		{ kind: "thinking" as const, text: "alpha reasoning" },
		{ kind: "text" as const, text: `alpha answer${NL}` },
	] });
	store.restore(task("b", { agent: "b", createdAt: 900, lastActivityAt: 900 }), { ...emptyThread(), items: [
		{ kind: "thinking" as const, text: "beta reasoning" },
		{ kind: "text" as const, text: `beta answer${NL}` },
	] });
	const text = () => stripAnsi(view.render(80).join(NL));
	assert.equal(view.selectedTask()?.id, "a", "the newest task is selected first");
	clickThreadRow(view, "Thinking...");
	assert.match(text(), /alpha reasoning/, "the clicked block of the selected task is revealed");
	view.handleInput("j");
	assert.equal(view.selectedTask()?.id, "b", "j selects the other task");
	assert.doesNotMatch(text(), /beta reasoning/, "the other task's block at the same index keeps the hidden default");
	assert.match(text(), /Thinking\.\.\./, "the other task's block keeps its label row");
	clickThreadRow(view, "Thinking...");
	assert.match(text(), /beta reasoning/, "the other task's block reveals on its own click");
	view.handleInput("k");
	assert.match(text(), /alpha reasoning/, "returning to the first task finds its block still revealed");
	view.handleInput("\x14");
	assert.match(text(), /alpha reasoning/, "ctrl+t reveals every block globally");
	view.handleInput("j");
	assert.match(text(), /beta reasoning/, "the global flip reaches the other task's thread too");
	view.handleInput("\x14");
	assert.doesNotMatch(text(), /beta reasoning/, "the second global flip clears every task's override");
	view.handleInput("k");
	assert.doesNotMatch(text(), /alpha reasoning/, "including the first task's clicked block");
	assert.equal((text().match(/Thinking\.\.\./g) ?? []).length, 1, "the block is back to its single label row");
	view.dispose();
});

test("a clicked thinking block keeps its override when front retention drops earlier items", () => {
	// A thread over its item limit drops items from the front and counts them
	// in `dropped`, which moves every surviving item's index. The override key
	// follows the item, so a revealed block stays revealed and its next click
	// collapses that same block instead of re-revealing it.
	const { store, view } = harness(16, "s", undefined, plainTheme, { maxItems: 3 });
	store.restore(task("a"), { ...emptyThread(), items: [
		{ kind: "thinking" as const, text: "first reasoning" },
		{ kind: "text" as const, text: `filler answer${NL}` },
		{ kind: "thinking" as const, text: "kept reasoning" },
	] });
	const text = () => stripAnsi(view.render(80).join(NL));
	clickThreadRow(view, "Thinking...", 1);
	assert.match(text(), /kept reasoning/, "the second block is revealed on its own");
	assert.doesNotMatch(text(), /first reasoning/, "the first block keeps the hidden default");
	store.apply("a", { type: TASK_EVENT.NOTE, text: "late note" }, 2000);
	assert.equal(store.thread("a").dropped, 1, "the premise: the note over the limit dropped the first item");
	assert.match(text(), /1 earlier items not kept/, "the premise: the transcript shows the retention notice");
	assert.match(text(), /kept reasoning/, "the revealed block stays revealed after the trim");
	clickThreadRow(view, "kept reasoning");
	assert.doesNotMatch(text(), /kept reasoning/, "clicking the surviving block collapses it instead of re-revealing it");
	assert.match(text(), /Thinking\.\.\./, "the block is back to its label row");
	clickThreadRow(view, "Thinking...");
	assert.match(text(), /kept reasoning/, "a further click reveals the same block again");
	view.dispose();
});

// Writes a presence pair directly (the shape projectActivity publishes) so a
// test controls the content of a peer thread and the timing of every poll,
// without the publisher debounce.
function publishPeerThread(profile: string, session: { sessionId: string; incarnation: string }, thread: { version: number; dropped: number; items: Array<Record<string, unknown>> }): void {
	const root = join(profile, "gentle-agents", "presence");
	mkdirSync(root, { recursive: true, mode: 0o700 });
	const sessionHash = createHash("sha256").update(session.sessionId).digest("hex");
	const summary = { id: "peer-task", agent: "worker", label: "peer task", status: TASK_STATUS.RUNNING, model: "test-model", createdAt: 1000, startedAt: 1000, endedAt: null, lastActivityAt: 1000 };
	const bytes = Buffer.from(JSON.stringify({ schema: 1, sessionHash, incarnation: session.incarnation, generation: 1, activity: { tasks: [{ summary, thread }] } }), "utf8");
	const header = { schema: 1, sessionHash, incarnation: session.incarnation, label: "peer", heartbeat: Date.now(), generation: 1, counts: { running: 1, queued: 0, waiting: 0, finished: 0 }, digest: createHash("sha256").update(bytes).digest("hex"), unavailable: null };
	// Header last: readers validate the activity bytes against the header digest.
	const stem = sessionHash + "." + session.incarnation;
	writeFileSync(join(root, stem + ".activity.json"), bytes);
	writeFileSync(join(root, stem + ".header.json"), JSON.stringify(header));
}

// The transcript text of a frame row at a width that draws the scrollbar: the
// columns after the list separator, before the track and the closing frame.
function threadPaneText(row: string): string {
	return stripAnsi(row).slice(row.indexOf("│", 1) + 2, -3).trim();
}

// Resolves once `probe` returns a value, polling on real timers: a presence
// poll lands through the timer of the view itself.
function until<T>(probe: () => T | undefined, description: string, timeoutMs = 5_000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	return new Promise<T>((resolve, reject) => {
		const step = (): void => {
			const found = probe();
			if (found !== undefined) return resolve(found);
			if (Date.now() > deadline) return reject(new Error(`timed out waiting for ${description}`));
			setTimeout(step, 5);
		};
		step();
	});
}

test("clicking a generic card whose collapsed arguments fold expands it to one row per argument, and clicking again folds it", () => {
	// CodeRabbit U26: only output or a folded bash command made a card
	// expandable, so a generic call whose argument pairs clip in its head had
	// no click target: the click did nothing while ctrl+o revealed the tail.
	const query = "x".repeat(140);
	// The card rows run to the blank padding row that closes the block.
	const cardText = (rows: string[], from: number): string => {
		let end = from;
		while (end < rows.length && threadPaneText(rows[end]) !== "") end += 1;
		return rows.slice(from, end).map(threadPaneText).join("");
	};
	const { store, view } = harness(16);
	store.restore(task("a"), { ...emptyThread(), items: [
		{ kind: "tool" as const, callId: "search", name: "tools_search", args: { query }, output: "", running: false, isError: false },
	] });
	const frame = (): string[] => view.render(160).map(stripAnsi);
	const initial = frame();
	const head = initial.findIndex((line) => line.includes("tools_search"));
	assert.ok(head >= 1, "the generic card is on screen");
	assert.equal(initial[head].includes("..."), true, "the premise: the collapsed head clips its argument pairs");
	assert.equal(initial.join(NL).includes("query: "), false, "the premise: the whole argument is hidden while collapsed");
	assert.equal(view.handleMouse(mouse(49, head, 160, initial.length, "click"))?.handled, true, "a left click on a row of the generic card toggles it");
	const expanded = frame();
	const title = expanded.findIndex((line) => threadPaneText(line) === "tools_search");
	assert.ok(title >= 1, "the expanded head is the bare tool name");
	const argument = expanded.findIndex((line) => threadPaneText(line) === "query:");
	assert.ok(argument > title, "the argument follows the head at full length, one row per argument");
	assert.ok(cardText(initial, head).split("x").length - 1 < query.length, "the premise: the collapsed head clips the value");
	assert.equal(cardText(expanded, argument).split("x").length - 1, query.length, "the whole value is reachable once expanded, one row per argument");
	assert.equal(expanded.join(NL).includes("query="), false, "the collapsed pairs are gone while expanded");
	assert.equal(view.handleMouse(mouse(49, argument, 160, expanded.length, "click"))?.handled, true, "a left click on an expanded argument row toggles the card back");
	assert.deepEqual(frame(), initial, "the card folds back to its clipped head");
	view.dispose();
});

test("a generic card whose arguments fit its collapsed head and that has no output stays inert", () => {
	// CodeRabbit U26: nothing is hidden behind such a head, so the overlay
	// records no click target for it.
	const { store, view } = harness(16);
	store.restore(task("a"), { ...emptyThread(), items: [
		{ kind: "tool" as const, callId: "search", name: "tools_search", args: { query: "review", limit: 5 }, output: "", running: false, isError: false },
	] });
	const frame = (): string[] => view.render(160).map(stripAnsi);
	const initial = frame();
	const head = initial.findIndex((line) => line.includes("tools_search"));
	assert.ok(head >= 1, "the generic card is on screen");
	assert.equal(initial[head].includes("query=") && initial[head].includes("review"), true, "the premise: the whole argument fits the head");
	assert.equal(view.handleMouse(mouse(49, head, 160, initial.length, "click")), undefined, "a left click toggles nothing");
	assert.deepEqual(frame(), initial, "the frame is unchanged");
	view.dispose();
});

test("a quiet card whose collapsed heading clips its title expands by click, and a short title stays inert", () => {
	// CodeRabbit: a quiet card without output or a folded command recorded no
	// click target, so the tail of a long read path or bash command that its
	// heading clips was reachable by ctrl+o alone. Clickability now follows the
	// title that fits the heading: a clipped title makes the card expandable,
	// and a short title with nothing hidden stays inert.
	const path = "q".repeat(160);
	const command = `echo ${"z".repeat(160)}`;
	const { store, view } = harness(16);
	store.restore(task("a"), { ...emptyThread(), items: [
		{ kind: "tool" as const, callId: "read", name: "read", args: { path }, output: "", running: false, isError: false },
		{ kind: "tool" as const, callId: "bash", name: "bash", args: { command }, output: "", running: false, isError: false },
		{ kind: "tool" as const, callId: "short", name: "bash", args: { command: "echo one line" }, output: "", running: false, isError: false },
	] });
	const frame = (): string[] => view.render(160).map(stripAnsi);
	// The rows of one card, from its heading to the blank row after its block.
	const cardText = (rows: string[], from: number): string => {
		let end = from;
		while (end < rows.length && threadPaneText(rows[end]) !== "") end += 1;
		return rows.slice(from, end).map(threadPaneText).join("");
	};
	const count = (text: string, glyph: string): number => text.split(glyph).length - 1;
	const initial = frame();
	for (const [label, glyph, length] of [["read", "q", path.length], ["echo zzzz", "z", 160]] as const) {
		const row = initial.findIndex((line) => line.includes(label));
		assert.ok(row >= 1, `${label} is on screen`);
		assert.equal(initial[row].includes("…"), true, `${label}: the premise: the collapsed heading clips its title`);
		assert.ok(count(cardText(initial, row), glyph) < length, `${label}: the premise: the clipped tail stays hidden while collapsed`);
		assert.equal(view.handleMouse(mouse(49, row, 160, initial.length, "click"))?.handled, true, `${label}: a left click on the clipped heading expands the card`);
		const expanded = frame();
		// The one expanded card is the one whose heading offers the collapse hint.
		const heading = expanded.findIndex((line) => line.includes("ctrl+o to collapse"));
		assert.ok(heading >= 1, `${label}: the expanded card is on screen`);
		assert.equal(count(cardText(expanded, heading), glyph), length, `${label}: the whole title is reachable once expanded, wrapped inside the frame`);
		assert.equal(initial[row].includes("ctrl+o to expand"), true, `${label}: the collapsed heading names the key that reveals the clipped tail`);
		assert.equal(view.handleMouse(mouse(49, heading, 160, expanded.length, "click"))?.handled, true, `${label}: a second click folds the card`);
		assert.deepEqual(frame(), initial, `${label}: the card folds back to its clipped heading`);
	}
	const short = initial.findIndex((line) => line.includes("echo one line"));
	assert.ok(short >= 1, "the short command is on screen");
	assert.equal(view.handleMouse(mouse(49, short, 160, initial.length, "click")), undefined, "a short title with nothing hidden stays inert");
	assert.deepEqual(frame(), initial, "the frame is unchanged");
	view.dispose();
});

test("ctrl+o renders an expanded generic argument of two hundred thousand lines capped like tool output", () => {
	// CodeRabbit U27: the RPC reader bounds tool output, not an argument
	// string. Expanded, one row rendered per argument line, and appending those
	// rows through a spread threw RangeError before the frame could return (the
	// call-argument limit of this Node sits between 120,000 and 125,000). The
	// expanded argument now keeps the output cap and names what it leaves out.
	const rows = 200_000;
	const value = Array.from({ length: rows }, (_, index) => `arg line ${index}`).join(NL);
	const { store, view } = harness(8);
	store.restore(task("a"), { ...emptyThread(), items: [
		{ kind: "tool" as const, callId: "search", name: "tools_search", args: { query: value }, output: "", running: false, isError: false },
	] });
	const text = (): string => view.render(80).map(stripAnsi).join(NL);
	assert.match(text(), /tools_search/, "the collapsed card shows its clipped head");
	view.handleInput(String.fromCharCode(15));
	let expanded: string[] = [];
	assert.doesNotThrow(() => { expanded = view.render(80); }, "an expanded block of a huge argument still renders");
	assert.equal(expanded.some((row) => threadPaneText(row).endsWith(` more characters)`)), true, "Follow keeps the cap's notice, the last expanded row, in view");
	assert.equal(expanded.some((row) => threadPaneText(row) === `arg line ${rows - 1}`), false, "the argument's tail past the cap is left out");
	view.handleInput(`${ESC}[1;5H`);
	assert.match(text(), /query: arg line 0/, "ctrl+home reaches the first expanded row");
	view.handleInput(String.fromCharCode(15));
	assert.doesNotMatch(text(), /query: arg line 0/, "ctrl+o folds the card back behind its clipped head");
	view.dispose();
});

test("a generic argument JSON.stringify cannot serialize renders as a placeholder in both visibility states, one past the formatting limit once expanded, and the output stays visible", () => {
	// CodeRabbit: the RPC reader bounds tool output, not an argument. The
	// collapsed head and the expanded rows both serialized the whole value, so
	// a serialization failure kept the selected transcript from returning a
	// frame, where the previous renderer still showed the tool and its output:
	// a RangeError on a value nested too deeply where JSON.stringify recurses
	// (it serializes any depth on this Node), a TypeError on a circular value.
	// Expanded, a value whose text exceeds the limit renders as the placeholder
	// as well; collapsed, the head shows the start it can hold.
	let nested: unknown = "leaf";
	for (let depth = 0; depth < 100_000; depth += 1) nested = { nested };
	const circular: Record<string, unknown> = {};
	circular.self = circular;
	const { store, view } = harness(16);
	store.restore(task("a"), { ...emptyThread(), items: [
		{ kind: "tool" as const, callId: "deep", name: "tools_search", args: { query: nested }, output: "deep output", running: false, isError: false },
		{ kind: "tool" as const, callId: "cycle", name: "tools_search", args: { query: circular }, output: "cycle output", running: false, isError: false },
	] });
	const frame = (): string => view.render(160).map(stripAnsi).join(NL);
	let collapsed = "";
	assert.doesNotThrow(() => { collapsed = frame(); }, "arguments JSON.stringify cannot serialize, or cannot serialize within the limit, still render collapsed");
	assert.equal(collapsed.split("query=(argument too large)").length - 1, 1, "the circular value's collapsed head shows the placeholder in place of its value");
	assert.match(collapsed, /tools_search query=\{"nested":\{"nested":.*\.\.\./, "the deeply nested value's collapsed head shows its start, cut before serializing, and clips like any long value");
	assert.match(collapsed, /deep output/, "the output of the deeply nested call stays visible");
	assert.match(collapsed, /cycle output/, "the output of the circular call stays visible");
	view.handleInput(String.fromCharCode(15));
	let expanded = "";
	assert.doesNotThrow(() => { expanded = frame(); }, "the same values still render expanded");
	assert.equal(expanded.split("query: (argument too large)").length - 1, 2, "each expanded argument row shows the placeholder");
	assert.match(expanded, /deep output/, "the output of the deeply nested call stays visible once expanded");
	assert.match(expanded, /cycle output/, "the output of the circular call stays visible once expanded");
	view.dispose();
});

test("a peer thinking block that front retention moved into the slot of a revealed block renders under its own state, not the cached revealed rows", async (t) => {
	// CodeRabbit U28: every presence poll re-reads a peer thread, and an item
	// equal to the prior object at the same index reused that object, and with
	// it the render cache. Front retention moves every surviving item to another
	// index, so an identically worded block that slid into the slot of a
	// revealed block inherited the revealed rows while carrying its own click
	// key: the rows showed, and the first click re-revealed instead of
	// collapsing. A changed dropped count now keeps every item a fresh identity.
	// Presence rejects symlinked profile ancestors, and macOS tmpdir() lives
	// under the /var -> /private/var symlink, so the fixture uses the canonical path.
	const profile = mkdtempSync(join(realpathSync(tmpdir()), "agents-view-retention-"));
	const view = new AgentsView({ theme: plainTheme, rows: 16, store: new TaskStore(), sessionId: "local", keybindings: getKeybindings(), now: () => 61_000, onCancel: () => {}, onOpen: () => {}, onClose: () => {}, requestRender: () => {}, presence: { profile } });
	t.after(() => view.dispose());
	t.after(() => rmSync(profile, { recursive: true, force: true }));
	const session = { sessionId: "peer session", incarnation: randomUUID() };
	const block = { kind: "thinking", text: "same reasoning" };
	const answer = { kind: "text", text: "peer answer" + NL };
	publishPeerThread(profile, session, { version: 1, dropped: 0, items: [block, block, answer] });
	const text = (): string => view.render(80).map(stripAnsi).join(NL);
	const labels = (): number => text().split("Thinking...").length - 1;
	// The all-sessions scope lists the peer; the selection keeps its row, the
	// local heading, so the peer task is selected through the list.
	view.handleInput("a");
	await until(() => (text().includes("Subagent worker") ? true : undefined), "the peer task in the list");
	clickLabel(view, "Subagent worker", 80);
	await until(() => (labels() === 2 ? true : undefined), "the two hidden blocks of the peer");
	assert.doesNotMatch(text(), /same reasoning/, "the premise: both blocks start hidden");
	clickThreadRow(view, "Thinking...");
	assert.match(text(), /same reasoning/, "the premise: a click reveals the first block");
	assert.equal(labels(), 1, "the premise: the second block keeps its label row");
	publishPeerThread(profile, session, { version: 2, dropped: 1, items: [block, answer] });
	await until(() => (text().includes("1 earlier items not kept") ? true : undefined), "the trimmed poll");
	assert.doesNotMatch(text(), /same reasoning/, "the surviving block keeps the hidden default: the revealed rows of the dropped block are not reused");
	assert.equal(labels(), 1, "the surviving block shows its own label row");
	clickThreadRow(view, "Thinking...");
	assert.match(text(), /same reasoning/, "a click reveals the surviving block on its own");
	assert.equal(labels(), 0, "its label row is gone while it shows");
	clickThreadRow(view, "same reasoning");
	assert.doesNotMatch(text(), /same reasoning/, "a click on its shown rows collapses it again");
	assert.equal(labels(), 1, "its label row returns");
});

test("plain Home and End leave the narrow task list alone and scroll only a transcript on screen", () => {
	const { store, view, renders } = harness(8);
	store.add(task("a"));
	for (let index = 0; index < 30; index += 1) store.apply("a", { type: TASK_EVENT.TEXT, text: `line ${index}${NL}` }, 2000);
	assert.match(view.render(40).join(NL), /Subagent explore/, "the narrow overlay opens on its task list");
	const before = renders();
	view.handleInput(`${ESC}[H`);
	view.handleInput(`${ESC}[F`);
	assert.equal(renders() - before, 0, "Home and End request no frame while the list, not a transcript, is on screen");
	clickLabel(view, "Subagent explore", 40);
	assert.match(stripAnsi(view.render(40).join(NL)), /line 29/, "the transcript still follows its tail: Home in the list moved nothing");
	view.handleInput(`${ESC}[H`);
	const top = stripAnsi(view.render(40).join(NL));
	assert.match(top, /line 0/, "Home scrolls the transcript on screen to its top");
	assert.doesNotMatch(top, /line 29/);
	view.handleInput(`${ESC}[F`);
	assert.match(stripAnsi(view.render(40).join(NL)), /line 29/, "End returns it to the tail");
	view.handleInput(`${ESC}[1;5H`);
	assert.match(stripAnsi(view.render(40).join(NL)), /line 0/, "ctrl+home keeps working as before");
	view.dispose();
});

test("the thinking and tool toggles follow pi's rebindable actions, and every hint names the bound key", (t) => {
	installAppKeybindings({ toolsExpand: "ctrl+e", thinkingToggle: "ctrl+y" });
	t.after(() => installAppKeybindings());
	const { store, view } = harness(16);
	store.restore(task("a"), { ...emptyThread(), items: [
		{ kind: "thinking" as const, text: "secret reasoning" },
		{ kind: "tool" as const, callId: "call", name: "bash", args: { command: "npm test" }, output: Array.from({ length: 8 }, (_, index) => `secret stdout ${index}`).join(NL), running: false, isError: false },
	] });
	const text = (): string => stripAnsi(view.render(220).join(NL));
	const initial = text();
	assert.match(initial, /ctrl\+e to expand/, "the card's hint names the rebound expand key");
	assert.doesNotMatch(initial, /ctrl\+o|ctrl\+t thinking/, "no hint names the default keys");
	assert.match(initial, /ctrl\+y thinking/, "the footer names the rebound thinking key");
	view.handleInput(String.fromCharCode(15));
	view.handleInput(String.fromCharCode(20));
	assert.equal(text(), initial, "the default keys toggle nothing once rebound");
	view.handleInput(String.fromCharCode(5));
	const expanded = text();
	assert.match(expanded, /secret stdout 0/, "the rebound expand key expands the tool output");
	assert.match(expanded, /ctrl\+e to collapse/);
	view.handleInput(String.fromCharCode(25));
	assert.match(text(), /secret reasoning/, "the rebound thinking key reveals the thinking block");
	view.dispose();
});

test("a click or a global toggle re-renders only the items whose visibility changed, and a repeated frame re-renders nothing", () => {
	const painted: string[] = [];
	const countingTheme = { fg: (_color: string, text: string) => { painted.push(text); return text; } };
	const { store, view } = harness(40, "s", undefined, countingTheme);
	const output = Array.from({ length: 5 }, (_, index) => `row ${index}`).join(NL);
	store.restore(task("a"), { ...emptyThread(), items: [
		{ kind: "text" as const, text: "an answer with `MARKTEXT` code" },
		{ kind: "tool" as const, callId: "b", name: "read", args: { path: "MARKB.ts" }, output, running: false, isError: false },
		{ kind: "tool" as const, callId: "c", name: "read", args: { path: "MARKC.ts" }, output, running: false, isError: false },
		// No output: whether it can expand depends on its formatted title.
		{ kind: "tool" as const, callId: "d", name: "read", args: { path: "MARKD.ts" }, output: "", running: false, isError: false },
	] });
	const count = (mark: string): number => painted.filter((text) => text.includes(mark)).length;
	view.render(120);
	painted.length = 0;
	const frame = view.render(120);
	assert.deepEqual([count("MARKTEXT"), count("MARKB"), count("MARKC"), count("MARKD")], [0, 0, 0, 0], "a repeated frame formats no item again, tool clickability included");
	view.handleInput(`${ESC}[5~`);
	view.render(120);
	assert.equal(count("MARKD"), 0, "a scroll key re-checks no card's clickability");
	painted.length = 0;
	view.handleInput(String.fromCharCode(15));
	view.render(120);
	assert.equal(count("MARKTEXT"), 0, "the tools toggle leaves unchanged text alone");
	assert.ok(count("MARKB") > 0 && count("MARKC") > 0, "both tool cards re-render under the new state");
	const rows = view.render(120).map(stripAnsi);
	const y = rows.findIndex((row) => row.includes("MARKC.ts"));
	assert.ok(y > 0, "the second card is on screen");
	painted.length = 0;
	assert.equal(view.handleMouse(mouse(50, y, 120, frame.length, "click"))?.handled, true, "a click toggles the second card");
	view.render(120);
	assert.deepEqual([count("MARKTEXT"), count("MARKB")], [0, 0], "a click re-renders neither the text nor the other card");
	assert.ok(count("MARKC") > 0, "the clicked card re-renders");
	view.dispose();
});

test("AgentsView paints track and thumb with the scrollbar tokens, and with pi's fallback roles for a theme without them", () => {
	const lines = (theme: AgentsViewTheme): string[] => {
		const { store, view } = harness(8, "s", undefined, theme);
		store.add(task("a"));
		for (let index = 0; index < 14; index += 1) store.apply("a", { type: TASK_EVENT.TEXT, text: `tone ${index}${NL}` }, 2000);
		const frame = view.render(80);
		view.dispose();
		return frame;
	};
	const seen: string[] = [];
	lines({ fg: (color: string, text: string) => { seen.push(`${color}:${text}`); return text; } });
	assert.ok(seen.includes("scrollbarTrack:│"), "the track paints through the scrollbarTrack token");
	assert.ok(seen.includes("scrollbarThumb:┃"), "the thumb paints through the scrollbarThumb token");
	const fallback: string[] = [];
	const older = { fg: (color: string, text: string) => {
		if (color.startsWith("scrollbar")) throw new Error(`Unknown theme color: ${color}`);
		fallback.push(`${color}:${text}`);
		return text;
	} };
	let frame: string[] = [];
	assert.doesNotThrow(() => { frame = lines(older); }, "a theme without the scrollbar tokens still renders the overlay");
	assert.ok(frame.some((row) => stripAnsi(row).includes("┃")), "the thumb is drawn");
	assert.ok(fallback.includes("muted:│"), "the track falls back to muted, as pi's scrollbar does");
	assert.ok(fallback.includes("text:┃"), "the thumb falls back to text, as pi's scrollbar does");
});
