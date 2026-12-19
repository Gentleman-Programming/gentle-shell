import assert from "node:assert/strict";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { emptyThread, TASK_EVENT, applyTaskEvent } from "../lib/agents-protocol.ts";
import { renderThreadItem } from "../lib/agents-thread-view.ts";
import { stripAnsi } from "../lib/terminal-theme.ts";

// The agents thread view mirrors the main conversation transcript's reading
// shapes: assistant text and shown thinking are frameless markdown rows on a
// one-column margin, notes are frameless muted text, and every tool call
// renders pi's generic row shape. A theme without backgrounds/styles keeps
// the shapes deterministic, so these stubs stay plain on purpose.

const plainTheme = { fg: (_color: string, text: string) => text };
const taggedTheme = { fg: (color: string, text: string) => `[${color}]${text}` };

function textRows(item: Parameters<typeof renderThreadItem>[0], theme = plainTheme, width = 40): string[] {
	const plain = renderThreadItem(item, theme, width).map(stripAnsi);
	return plain.filter((line) => line.trim().length > 0);
}

test("renderThreadItem renders text, thinking, and notes in the transcript's frameless shapes", () => {
	const text = textRows({ kind: "text", text: "alpha\n\n  code" });
	assert.equal(text.some((line) => /(^|\s)alpha(\s|$)/.test(line)), true, "assistant text keeps its own markdown paragraph");
	assert.equal(text.some((line) => line.trim().endsWith("code")), true, "multiline text keeps its second paragraph");
	assert.equal(text.some((line) => /^\s*✿/.test(line.trim())), false, "assistant text is frameless, never a labeled card");
	const shown = textRows({ kind: "thinking", text: "deep\nthoughts" });
	assert.equal(shown.some((line) => /deep/.test(line)), true, "shown thinking renders its own markdown rows");
	assert.equal(shown.some((line) => /thoughts/.test(line)), true);
	const note = renderThreadItem({ kind: "note", text: "keep this" }, taggedTheme, 40).map(stripAnsi);
	assert.equal(note.some((line) => line.trim().includes("[muted]keep this")), true, "a note is frameless muted text at the transcript margin");
	assert.equal(note.some((line) => /^\s*✿/.test(line.trim())), false, "a note never grows a card");
	assert.equal(renderThreadItem({ kind: "unknown" } as never, plainTheme, 60).length, 0);
	assert.deepEqual(renderThreadItem({ kind: "text", text: "wide" }, plainTheme, 0), []);
});

test("renderThreadItem renders every tool in pi's generic row shape", () => {
	const output = Array.from({ length: 11 }, (_, index) => `out line ${index}`).join("\n");
	const call = { kind: "tool" as const, callId: "c", name: "tools_search", args: { query: "review", limit: 5 }, output, running: false, isError: false };
	const collapsed = renderThreadItem(call, taggedTheme, 60).map(stripAnsi);
	assert.doesNotMatch(collapsed.join("\n"), /╭|╰|✿|▎/, "no tool draws Gentle card chrome in the rows view");
	assert.equal(collapsed.length, 14, "two padding rows, the head, and all eleven output rows");
	assert.equal(collapsed[0].trim(), "", "the block opens with pi's Box padding row");
	assert.equal(collapsed.at(-1)?.trim(), "", "the block closes with pi's Box padding row");
	assert.equal(collapsed[1].trim(), '[toolTitle]tools_search [muted]query="review" limit=5', "the head is the plain tool name followed by its collapsed key=value pairs");
	const body = collapsed.slice(2, 13);
	for (let index = 0; index < 10; index += 1) assert.equal(body[index].includes(`[toolOutput]out line ${index}`), true, `out line ${index} renders in the toolOutput role`);
	assert.equal(body[10].trim(), "[toolOutput]out line 10", "the eleventh output line stays reachable: the overlay has no expand key");
	const quiet = renderThreadItem({ ...call, name: "bash", args: { command: "echo hi" }, output: "done" }, taggedTheme, 60).map(stripAnsi);
	assert.equal(quiet[1].trim(), '[toolTitle]bash [muted]command="echo hi"', "a quiet tool renders the same generic head in the rows view");
});

test("the generic head clips its collapsed args at 100 characters", () => {
	const call = { kind: "tool" as const, callId: "c", name: "mcp__codegraph__codegraph_explore", args: { query: "x".repeat(140) }, output: "", running: true, isError: false };
	const head = renderThreadItem(call, taggedTheme, 160).map(stripAnsi)[1].trimEnd();
	const pairs = head.slice(head.indexOf("[muted]") + "[muted]".length);
	assert.equal(pairs.length, 100, "the pairs string clips at pi's COLLAPSED_ARGS_CHARS");
	assert.ok(pairs.endsWith("..."), "the clip ends with an ellipsis");
	assert.ok(pairs.startsWith('query="'), "the clip keeps the argument's head");
});

test("the generic tool block paints every row with the theme's background", () => {
	const ESC = String.fromCharCode(27);
	const bgTheme = { fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => ESC + "[45m" + text + ESC + "[49m" };
	const call = { kind: "tool" as const, callId: "c", name: "tools_search", args: { query: "review" }, output: "one\ntwo", running: false, isError: false };
	const painted = renderThreadItem(call, bgTheme, 60);
	assert.equal(painted.length, 5, "two padding rows around the head and the two output rows");
	assert.equal(painted[0], ESC + "[45m" + " ".repeat(60) + ESC + "[49m", "the top padding row paints the full width");
	assert.equal(painted.at(-1), ESC + "[45m" + " ".repeat(60) + ESC + "[49m", "the bottom padding row paints the full width");
	assert.ok(painted.every((row) => row.startsWith(ESC + "[45m") && row.endsWith(ESC + "[49m")), "every box row carries the background");
	const plain = renderThreadItem(call, plainTheme, 60);
	assert.ok(plain.every((row) => !row.includes(ESC)), "a theme without backgrounds keeps the rows unpainted");
});

test("a running generic tool keeps its running row and an error keeps its whole output in the error role", () => {
	const output = Array.from({ length: 12 }, (_, index) => `err line ${index}`).join("\n");
	const running = renderThreadItem({ kind: "tool" as const, callId: "c", name: "tools_search", args: {}, output: "", running: true, isError: false }, taggedTheme, 60).map(stripAnsi);
	assert.deepEqual(running.map((row) => row.trim()), ["", "[toolTitle]tools_search", "[muted]running…", ""], "a running call with no output keeps one muted running row");
	const errored = renderThreadItem({ kind: "tool" as const, callId: "c", name: "tools_search", args: {}, output, running: false, isError: true }, taggedTheme, 60).map(stripAnsi);
	const shown = errored.filter((row) => row.includes("[error]err line"));
	assert.equal(shown.length, 12, "every errored output line stays visible: the overlay has no expand key");
	assert.equal(shown[0].trim(), "[error]err line 0", "the head of the output stays reachable");
	assert.equal(shown[11].trim(), "[error]err line 11", "the errored output tail stays visible");
	assert.doesNotMatch(errored.join("\n"), /more lines|ctrl\+o/, "no fold row or expand hint surrounds the error output");
});

test("the generic tool block paints its background by call state like the main context", () => {
	// Pi's ToolExecutionComponent picks the generic box background by call state
	// (tool-execution.js updateDisplay): toolPendingBg while the call runs,
	// toolErrorBg when it failed, toolSuccessBg once it finished. The overlay's
	// generic block picks the same roles so a finished MCP call never reads as
	// perpetually pending.
	const RESET = String.fromCharCode(27) + "[49m";
	const stateTheme = {
		fg: (color: string, text: string) => `[${color}]${text}`,
		bg: (color: string, text: string) => `<${color}>${text}${RESET}`,
	};
	const call = (state: { running?: boolean; isError?: boolean }) => ({ kind: "tool" as const, callId: "c", name: "tools_search", args: { query: "review" }, output: "one\ntwo", running: state.running ?? false, isError: state.isError ?? false });
	const running = renderThreadItem(call({ running: true }), stateTheme, 60);
	assert.ok(running.length > 0 && running.every((row) => row.startsWith("<toolPendingBg>")), "a running call keeps the pending background");
	const finished = renderThreadItem(call({}), stateTheme, 60);
	assert.ok(finished.length > 0 && finished.every((row) => row.startsWith("<toolSuccessBg>")), "a finished call paints the success background");
	const errored = renderThreadItem(call({ isError: true }), stateTheme, 60);
	assert.ok(errored.length > 0 && errored.every((row) => row.startsWith("<toolErrorBg>")), "an errored call paints the error background");
	const plain = renderThreadItem(call({}), plainTheme, 60);
	assert.ok(plain.every((row) => !row.includes(RESET)), "a theme without backgrounds keeps the rows unpainted in every state");
});

test("renderThreadItem keeps every row inside the transcript width", () => {
	const tool = { kind: "tool" as const, callId: "c", name: "long-running-command", args: {}, output: Array.from({ length: 8 }, (_, index) => `output line ${index}`).join("\n"), running: true, isError: false };
	for (const width of [20, 30, 40, 60, 80, 120]) {
		const lines = renderThreadItem(tool, plainTheme, width);
		for (const line of lines) assert.ok(visibleWidth(line) <= width, `"${stripAnsi(line)}" exceeds width ${width}`);
	}
});

test("renderThreadItem renders actual sanitized retention markers in the generic rows", () => {
	let thread = emptyThread({ maxOutputChars: 24 });
	thread = applyTaskEvent(thread, { type: TASK_EVENT.TOOL_START, callId: "call", name: "bash", args: {} });
	thread = applyTaskEvent(thread, { type: TASK_EVENT.TOOL_END, callId: "call", output: "\u001b[31mfirst retained line\nlast retained line", isError: true });
	const item = thread.items[0];
	assert.equal(item?.kind, "tool");
	if (item?.kind !== "tool") throw new Error("expected the actual tool event to create a tool item");
	assert.equal(item.output.includes("\u001b"), false, "applyTaskEvent sanitizes terminal escapes before rendering");
	assert.equal(item.output.startsWith("…"), true, "the existing retention marker reaches the view unchanged");
	const lines = renderThreadItem(item, taggedTheme, 60).map(stripAnsi);
	assert.equal(lines[0].trim(), "", "the generic block opens with pi's padding row");
	assert.equal(lines[1].trim(), "[toolTitle]bash", "the errored call keeps its generic head");
	assert.equal(lines.some((line) => line.trim().startsWith("[error]…")), true, "the retained marker renders in the error role");
	assert.equal(lines.some((line) => line.includes("[error]last retained line")), true, "the retained tail renders in the error role");
	assert.equal(lines.every((line) => !line.includes("\u001b")), true, "terminal escapes never reach the frame");
});

test("the generic head sanitizes argument keys the way the protocol sanitizes tool names", () => {
	// The protocol keeps the argument object exactly as the child sent it, so
	// the view is what stands between an argument key and the terminal.
	const ESC = String.fromCharCode(27);
	const BEL = String.fromCharCode(7);
	const key = `${ESC}]52;c;payload${BEL}query`;
	const call = { kind: "tool" as const, callId: "c", name: "tools_search", args: { [key]: "review", limit: 5 }, output: "", running: true, isError: false };
	const rows = renderThreadItem(call, plainTheme, 160);
	assert.equal(rows.some((row) => row.includes(ESC) || row.includes(BEL)), false, "no escape or control byte from an argument key reaches the frame");
	assert.equal(rows[1].trim(), 'tools_search query="review" limit=5', "the key renders with its escape sequence stripped and ordinary keys unchanged");
});

test("a settled generic tool keeps every output line reachable and names no expand key", () => {
	// The thread scrolls, but no key expands a tool row, so a preview limit
	// would hide the rest of a long result for good.
	const output = Array.from({ length: 25 }, (_, index) => `out line ${index}`).join("\n");
	const call = { kind: "tool" as const, callId: "c", name: "tools_search", args: {}, output, running: false, isError: false };
	const settled = renderThreadItem(call, taggedTheme, 60).map(stripAnsi);
	assert.equal(settled.length, 28, "two padding rows, the head, and all twenty-five output rows");
	for (let index = 0; index < 25; index += 1) assert.equal(settled[2 + index].trim(), `[toolOutput]out line ${index}`, `out line ${index} stays reachable`);
	assert.doesNotMatch(settled.join("\n"), /more lines|ctrl\+o/, "no fold row and no expand hint while the overlay has no expand key");
});

test("the generic tool block stays inside the width down to one column", () => {
	const call = { kind: "tool" as const, callId: "c", name: "x", args: {}, output: "y", running: false, isError: false };
	for (const width of [1, 2, 3]) {
		const lines = renderThreadItem(call, plainTheme, width);
		assert.equal(lines.length, 4, `width ${width}: two padding rows, the head, and the one output row`);
		for (const line of lines) assert.ok(visibleWidth(line) <= width, `"${line}" exceeds width ${width}`);
	}
	assert.deepEqual(renderThreadItem(call, plainTheme, 2), ["  ", " x", " y", "  "], "two columns keep the Box padding column");
	assert.deepEqual(renderThreadItem(call, plainTheme, 3), ["   ", " x ", " y ", "   "], "three columns keep the padding column and the right rail");
	// A glyph wider than the wrap width survives wrapTextWithAnsi on a row of
	// its own, so the Box padding column could push that row past the width:
	// the completed row is clipped to the width, while a glyph that fits beside
	// the padding column still renders.
	const wide = { ...call, name: "界", output: "界" };
	for (const width of [1, 2, 3]) {
		const lines = renderThreadItem(wide, plainTheme, width);
		for (const line of lines) assert.ok(visibleWidth(line) <= width, `"${line}" exceeds width ${width}`);
	}
	assert.equal(renderThreadItem(wide, plainTheme, 3).filter((line) => line === " 界").length, 2, "three columns hold the two-column glyph of the head and the output beside the padding column");
	assert.ok(renderThreadItem(wide, plainTheme, 2).every((line) => stripAnsi(line).trim() === ""), "at two columns a glyph that cannot fit beside the padding column leaves its rows blank");
});

test("markdown blocks shrink the one-column margin to the width like a Text block does", () => {
	// Text.render caps its horizontal padding at floor((width - 1) / 2) so content
	// and padding always fit the width; Markdown pads by its paddingX verbatim, so
	// the block passes it the same capped value instead of a one-column margin that
	// makes a one-character row three columns wide (" x ") at every width.
	const blocks = [{ kind: "text", text: "x" }, { kind: "thinking", text: "x" }] as const;
	for (const item of blocks) {
		for (const width of [1, 2, 3]) {
			const lines = renderThreadItem(item, plainTheme, width);
			for (const line of lines) assert.ok(visibleWidth(line) <= width, `${item.kind} "${line}" exceeds width ${width}`);
		}
	}
	assert.deepEqual(renderThreadItem({ kind: "text", text: "x" }, plainTheme, 1), ["x"], "one column is all content");
	assert.deepEqual(renderThreadItem({ kind: "text", text: "x" }, plainTheme, 2), ["x "], "two columns cannot hold a margin on both sides of a character");
	assert.deepEqual(renderThreadItem({ kind: "text", text: "x" }, plainTheme, 3), [" x "], "three columns keep the one-column margin");
	assert.deepEqual(renderThreadItem({ kind: "thinking", text: "x" }, plainTheme, 2), ["x "], "shown thinking follows the same rule");
	assert.deepEqual(renderThreadItem({ kind: "text", text: "ab cd" }, plainTheme, 2), ["ab", "cd"], "two columns wrap words across the whole width");
	assert.deepEqual(renderThreadItem({ kind: "text", text: "x" }, plainTheme, 40), [" x" + " ".repeat(38)], "ordinary widths keep the one-column margin");
	assert.deepEqual(renderThreadItem({ kind: "text", text: "   " }, plainTheme, 1), [], "blank text still renders nothing at any width");
});
test("markdown blocks forward the strikethrough and underline painters the main context uses", () => {
	// pi forwards theme.strikethrough and theme.underline to its markdown;
	// pi-tui strikes ~~text~~ and underlines links and level-one headings.
	const styled = {
		...plainTheme,
		strikethrough: (text: string) => `<s>${text}</s>`,
		underline: (text: string) => `<u>${text}</u>`,
	};
	const text = renderThreadItem({ kind: "text", text: "~~obsolete~~ [docs](https://example.com)\n\n# Title\n\n## Deeper" }, styled, 60);
	assert.equal(text.some((row) => row.includes("<s>obsolete</s>")), true, "strikethrough reaches the painter the theme supplies");
	assert.equal(text.some((row) => row.includes("<u>docs</u>")), true, "the text of a link reaches the underline painter");
	assert.equal(text.some((row) => row.includes("<u>Title</u>")), true, "a level-one heading reaches the underline painter");
	assert.equal(text.some((row) => row.includes("<u>Deeper</u>")), false, "deeper headings stay ununderlined, as in the main context");
	const bare = renderThreadItem({ kind: "text", text: "~~obsolete~~ [docs](https://example.com)" }, plainTheme, 60);
	assert.equal(bare.some((row) => row.includes("<s>") || row.includes("<u>")), false, "a theme without the styles keeps the text plain");
});
