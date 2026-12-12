import assert from "node:assert/strict";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { emptyThread, TASK_EVENT, applyTaskEvent } from "../lib/agents-protocol.ts";
import { renderThreadItem } from "../lib/agents-thread-view.ts";
import { CARD_CONTENT, cardContent, setCardContent } from "../lib/card-content-policy.ts";
import { CARD_TONE, cardTopRows, cardTopTitleRoom, setCardStyle } from "../lib/shell-card.ts";
import { stripAnsi } from "../lib/terminal-theme.ts";
import { formatToolCall } from "../lib/tool-call-title.ts";
import { installAppKeybindings } from "./app-keybindings.ts";

installAppKeybindings();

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

test("initial indented markdown code keeps its code block styling", () => {
	for (const text of ["    alpha()\n    beta()", "\n\n    alpha()\n    beta()"]) {
		const rows = renderThreadItem({ kind: "text", text }, taggedTheme, 40).join("\n");
		assert.match(rows, /\[mdCodeBlock\]/);
		assert.match(rows, /alpha\(\)/);
		assert.match(rows, /beta\(\)/);
	}
});

test("regression: collapsed default multiline bash keeps one heading", (t) => {
	const previous = cardContent();
	t.after(() => setCardContent(previous));
	setCardContent(CARD_CONTENT.DEFAULT);
	const call = { kind: "tool" as const, callId: "c", name: "bash", args: { command: ["printf first", "printf second"].join(String.fromCharCode(10)) }, output: "ok", running: false, isError: false };
	const collapsed = renderThreadItem(call, plainTheme, 80);
	const expanded = renderThreadItem(call, plainTheme, 80, { showToolOutput: true });
	assert.ok(collapsed.some((row) => row.includes("printf first")));
	assert.ok(!collapsed.some((row) => row.includes("printf second")));
	assert.ok(expanded.some((row) => row.includes("printf second")));
});

test("regression: expanded generic argument values sanitize controls and retain formatting", () => {
	const esc = String.fromCharCode(27);
	const bel = String.fromCharCode(7);
	const value = "first" + esc + "[31mred" + esc + "]52;c;payload" + bel + String.fromCharCode(10) + "next" + String.fromCharCode(9) + "end";
	const call = { kind: "tool" as const, callId: "c", name: "search", args: { query: value }, output: "", running: false, isError: false };
	const rows = renderThreadItem(call, plainTheme, 80, { showToolOutput: true });
	assert.ok(rows.every((row) => !row.includes(esc) && !row.includes(bel)));
	assert.ok(rows.some((row) => row.includes("query: firstred")));
	assert.ok(rows.some((row) => row.includes("    next   end")));
});

test("regression: an expanded generic argument value leaks no control byte and keeps its formatting", () => {
	// The expanded row shows a string value as the child sent it, so the
	// sanitizer meets the raw bytes: beyond the ESC forms above, the DEL and
	// C1 bytes that no JSON.stringify pass would have escaped. Line breaks
	// and tabs are formatting, not escapes, and survive.
	const DEL = String.fromCharCode(0x7f);
	const OSC = String.fromCharCode(0x9d);
	const ST = String.fromCharCode(0x9c);
	const NL = String.fromCharCode(10);
	const TAB = String.fromCharCode(9);
	const value = [`first${OSC}52;c;payload${ST}red${DEL}`, `next${TAB}end`].join(NL);
	const call = { kind: "tool" as const, callId: "c", name: "search", args: { query: value }, output: "", running: false, isError: false };
	const rows = renderThreadItem(call, plainTheme, 80, { showToolOutput: true });
	const controls = rows.flatMap((row) => Array.from(row)).filter((glyph) => {
		const code = glyph.codePointAt(0) ?? 0;
		return code < 0x20 || (code >= 0x7f && code <= 0x9f);
	});
	assert.deepEqual(controls, [], "no control byte from an argument value reaches the frame");
	assert.ok(rows.some((row) => row.includes("query: firstred")), "the value renders with its escape sequences stripped");
	assert.ok(rows.some((row) => row.includes("    next   end")), "the line break opens an indented row and the tab renders as three spaces");
});

test("regression: minimal bash summaries clip whole graphemes", (t) => {
	const previous = cardContent();
	t.after(() => setCardContent(previous));
	setCardContent(CARD_CONTENT.MINIMAL);
	const title = formatToolCall("bash", { command: "echo " + "❤️".repeat(20) }, plainTheme, { width: 20 });
	assert.ok(visibleWidth(title) <= 20);
	assert.ok(title.endsWith("…"));
	assert.equal(formatToolCall("bash", { command: "echo ok" }, plainTheme, { width: 20 }), "echo ok");
});

test("default multiline bash cards fold only the later command lines", (t) => {
	const previous = cardContent();
	t.after(() => setCardContent(previous));
	setCardContent(CARD_CONTENT.DEFAULT);
	const command = ["printf first", "printf second"].join(String.fromCharCode(10));
	const call = { kind: "tool" as const, callId: "c", name: "bash", args: { command }, output: "done", running: false, isError: false };
	const collapsed = renderThreadItem(call, plainTheme, 80).map(stripAnsi);
	assert.ok(collapsed.some((row) => row.includes("printf first")));
	assert.ok(!collapsed.some((row) => row.includes("printf second")));
	const expanded = renderThreadItem(call, plainTheme, 80, { showToolOutput: true }).map(stripAnsi);
	assert.ok(expanded.some((row) => row.includes("printf first")));
	assert.ok(expanded.some((row) => row.includes("printf second")));
	assert.ok(expanded.some((row) => row.includes("done")));
});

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

test("renderThreadItem renders non-quiet tools in pi's generic row shape", () => {
	const output = Array.from({ length: 11 }, (_, index) => `out line ${index}`).join("\n");
	const call = { kind: "tool" as const, callId: "c", name: "tools_search", args: { query: "review", limit: 5 }, output, running: false, isError: false };
	const collapsed = renderThreadItem(call, taggedTheme, 60).map(stripAnsi);
	assert.doesNotMatch(collapsed.join("\n"), /╭|╰|✿|▎/, "a non-quiet tool draws no Gentle card chrome");
	assert.equal(collapsed.length, 14, "two padding rows, the head, ten preview rows, and the fold row");
	assert.equal(collapsed[0].trim(), "", "the block opens with pi's Box padding row");
	assert.equal(collapsed.at(-1)?.trim(), "", "the block closes with pi's Box padding row");
	assert.equal(collapsed[1].trim(), '[toolTitle]tools_search [muted]query="review" limit=5', "the head is the plain tool name followed by its collapsed key=value pairs");
	const body = collapsed.slice(2, 13);
	for (let index = 0; index < 10; index += 1) assert.equal(body[index].includes(`[toolOutput]out line ${index}`), true, `out line ${index} previews in the toolOutput role`);
	assert.equal(body[10].trim(), "[muted]... (1 more lines, ctrl+o to expand)", "the remaining line folds behind the muted expand row");
	assert.equal(collapsed.some((row) => row.includes("out line 10")), false, "only the first ten output lines preview");
	// The ctrl+o toggle landed with branch 07: the folded line stays one key away.
	const expanded = renderThreadItem(call, taggedTheme, 60, { showToolOutput: true }).map(stripAnsi);
	assert.equal(expanded.length, 16, "two padding rows, the expanded one-row-per-argument head, and all eleven output rows");
	assert.deepEqual(expanded.slice(1, 4).map((row) => row.trim()), ["[toolTitle]tools_search", "[muted]  query: review", "[muted]  limit: 5"], "the expanded head lists one key: value row per argument, pi's formatToolCallWithArgs shape");
	assert.equal(expanded.some((row) => row.trim() === "[toolOutput]out line 10"), true, "ctrl+o reaches the folded line");
	assert.doesNotMatch(expanded.join("\n"), /more lines/, "no fold row while expanded");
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

test("a running generic tool keeps its running row and an error keeps its tail in the error role", () => {
	const output = Array.from({ length: 12 }, (_, index) => `err line ${index}`).join("\n");
	const running = renderThreadItem({ kind: "tool" as const, callId: "c", name: "tools_search", args: {}, output: "", running: true, isError: false }, taggedTheme, 60).map(stripAnsi);
	assert.deepEqual(running.map((row) => row.trim()), ["", "[toolTitle]tools_search", "[muted]running…", ""], "a running call with no output keeps one muted running row");
	const errored = renderThreadItem({ kind: "tool" as const, callId: "c", name: "tools_search", args: {}, output, running: false, isError: true }, taggedTheme, 60).map(stripAnsi);
	assert.equal(errored.some((row) => row.includes("[error]err line 11")), true, "the errored output tail stays visible");
	assert.equal(errored.some((row) => row.includes("err line 0")), false, "the head of the output folds away");
	const more = errored.findIndex((row) => row.includes("more lines"));
	const tail = errored.findIndex((row) => row.includes("[error]err line 2"));
	assert.ok(more >= 0 && tail > more, "the muted expand row precedes the retained error tail");
	assert.equal(errored[more].trim(), "[muted]... (2 more lines, ctrl+o to expand)");
	// The ctrl+o toggle landed with branch 07: the folded head of an error stays one key away.
	const expanded = renderThreadItem({ kind: "tool" as const, callId: "c", name: "tools_search", args: {}, output, running: false, isError: true }, taggedTheme, 60, { showToolOutput: true }).map(stripAnsi);
	const unfolded = expanded.filter((row) => row.includes("[error]err line"));
	assert.equal(unfolded.length, 12, "ctrl+o unfolds the whole errored output in the error role");
	assert.equal(unfolded[0].trim(), "[error]err line 0", "the head of the output stays reachable once expanded");
	assert.doesNotMatch(expanded.join("\n"), /more lines/, "no fold row while expanded");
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

test("renderThreadItem renders actual sanitized retention markers and the error tone", () => {
	setCardStyle("neon");
	let thread = emptyThread({ maxOutputChars: 24 });
	thread = applyTaskEvent(thread, { type: TASK_EVENT.TOOL_START, callId: "call", name: "bash", args: {} });
	thread = applyTaskEvent(thread, { type: TASK_EVENT.TOOL_END, callId: "call", output: "\u001b[31mfirst retained line\nlast retained line", isError: true });
	const item = thread.items[0];
	assert.equal(item?.kind, "tool");
	if (item?.kind !== "tool") throw new Error("expected the actual tool event to create a tool item");
	assert.equal(item.output.includes("\u001b"), false, "applyTaskEvent sanitizes terminal escapes before rendering");
	assert.equal(item.output.startsWith("…"), true, "the existing retention marker reaches the view unchanged");
	// The escape check reads the raw rows: a stripped copy could never show a
	// leaked sequence; the stripped rows serve the visible-text assertions.
	const frame = renderThreadItem(item, taggedTheme, 60);
	const lines = frame.map(stripAnsi);
	assert.equal(lines[0].startsWith("[error]╭"), true, "an errored tool draws its card in the error tone");
	assert.equal(lines.some((line) => line.includes("…")), true, "the renderer retains the protocol marker rather than inventing one");
	assert.equal(frame.every((row) => !row.includes("\u001b")), true, "terminal escapes never reach the frame");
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

test("the generic head sanitizes collapsed argument values the way it sanitizes keys", () => {
	// JSON.stringify escapes the C0 controls in a value but writes DEL and the
	// C1 bytes as they are, so the serialized pair needs the same strip as the key.
	const DEL = String.fromCharCode(0x7f);
	const OSC = String.fromCharCode(0x9d);
	const ST = String.fromCharCode(0x9c);
	const value = `ab${DEL}cd${OSC}52;c;YWJj${ST}ef`;
	const call = { kind: "tool" as const, callId: "c", name: "tools_search", args: { query: value, limit: 5 }, output: "", running: true, isError: false };
	const rows = renderThreadItem(call, plainTheme, 160);
	assert.equal(rows.some((row) => [DEL, OSC, ST].some((byte) => row.includes(byte))), false, "no DEL or C1 byte from an argument value reaches the frame");
	assert.equal(rows[1].trim(), 'tools_search query="abcdef" limit=5', "the value renders with its controls stripped and ordinary pairs unchanged");
});

test("a settled generic tool keeps every output line reachable behind its preview and the expand key", () => {
	// The ctrl+o toggle landed with branch 07: a long result folds behind a ten-line preview, and the
	// expand key keeps every line reachable.
	const output = Array.from({ length: 25 }, (_, index) => `out line ${index}`).join("\n");
	const call = { kind: "tool" as const, callId: "c", name: "tools_search", args: {}, output, running: false, isError: false };
	const settled = renderThreadItem(call, taggedTheme, 60).map(stripAnsi);
	assert.equal(settled.length, 14, "two padding rows, the head, ten preview rows, and the fold row");
	for (let index = 0; index < 10; index += 1) assert.equal(settled[2 + index].trim(), `[toolOutput]out line ${index}`, `out line ${index} previews in the toolOutput role`);
	assert.equal(settled[12].trim(), "[muted]... (15 more lines, ctrl+o to expand)", "the remaining lines fold behind the muted expand row");
	const expanded = renderThreadItem(call, taggedTheme, 60, { showToolOutput: true }).map(stripAnsi);
	assert.equal(expanded.length, 28, "two padding rows, the head, and all twenty-five output rows once expanded");
	for (let index = 0; index < 25; index += 1) assert.equal(expanded[2 + index].trim(), `[toolOutput]out line ${index}`, `out line ${index} stays reachable`);
	assert.doesNotMatch(expanded.join("\n"), /more lines/, "no fold row while expanded");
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
test("markdown and plain rows clip a glyph wider than the width, like the generic tool rows do", () => {
	// CodeRabbit: Markdown wraps a two-column 界 onto a row of its own, so at
	// width 3 (one content column beside the margin) and width 1 the row is
	// wider than pi-tui's render(width) contract allows, and a Text note row
	// overflows the same way. Like a generic tool row, each row is clipped to
	// the width: the glyph stays where it fits, and a row that cannot hold it
	// stays blank.
	for (const item of [{ kind: "text", text: "界" }, { kind: "note", text: "界" }] as const) {
		for (const width of [3, 1]) {
			const lines = renderThreadItem(item, plainTheme, width);
			assert.ok(lines.length > 0, `${item.kind}: the block renders a row at width ${width}`);
			for (const line of lines) assert.ok(visibleWidth(line) <= width, `${item.kind} "${line}" exceeds width ${width}`);
		}
		assert.ok(renderThreadItem(item, plainTheme, 3).some((line) => stripAnsi(line) === " 界"), `${item.kind}: three columns keep the margin and the glyph`);
		assert.ok(renderThreadItem(item, plainTheme, 1).every((line) => stripAnsi(line).trim() === ""), `${item.kind}: one column cannot hold the glyph, so its rows stay blank`);
	}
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


test("renderThreadItem draws the per-tool glyph and summary on the card head", () => {
	setCardStyle("neon");
	const bash = renderThreadItem({ kind: "tool", callId: "c", name: "bash", args: { command: "ls  -la" }, output: "", running: true, isError: false }, plainTheme, 40).map(stripAnsi);
	assert.match(bash[0], /╭─ \$ bash \$ ls  -la/, "bash headlines with its $ glyph and the command, verbatim like the main transcript");
	assert.equal(bash.at(-1)?.startsWith("╰"), true, "a running card without output closes its own frame");

	const read = renderThreadItem({ kind: "tool", callId: "c", name: "read", args: { path: "tmp/x.txt" }, output: "found", running: false, isError: false }, plainTheme, 60).map(stripAnsi);
	assert.match(read[0], /╭─ ≡ read tmp\/x\.txt/, "read headlines with its ≡ glyph and the path");

	const presence = renderThreadItem({ kind: "tool", callId: "c", name: "grep", args: {}, output: "", running: false, isError: false }, plainTheme, 40).map(stripAnsi);
		// Presence threads keep {} args: the head then reads exactly like the main
		// transcript's card for a call without a pattern or path.
		assert.ok(presence[0].includes("⌕ grep // in ."), "presence threads keep {} args and headline exactly like the main transcript's card for a missing pattern and path");

	const unknown = renderThreadItem({ kind: "tool", callId: "c", name: "custom-tool", args: { input: 1 }, output: "", running: false, isError: false }, plainTheme, 40).map(stripAnsi);
	assert.equal(unknown[0].trim(), "", "an unknown tool's block opens with pi's blank padding row");
	assert.equal(unknown[1].trim(), "custom-tool input=1", "an unknown tool headlines with its plain name and collapsed args");
	assert.doesNotMatch(unknown.join("\n"), /╭|✿/, "an unknown tool draws no Gentle card chrome");
});


test("a tool named after an inherited Object property renders the generic row, never the quiet card path", () => {
	setCardStyle("neon");
	// TOOL_GLYPH is a plain object: only an own-property lookup keeps a tool
	// named `constructor` or `toString` off the card path, where formatToolCall
	// has no title for it and the heading clip would read undefined.
	for (const name of ["constructor", "toString", "valueOf", "hasOwnProperty", "isPrototypeOf", "__proto__"]) {
		const call = { kind: "tool" as const, callId: "c", name, args: { input: 1 }, output: "done", running: false, isError: false };
		const rows = renderThreadItem(call, taggedTheme, 60).map(stripAnsi);
		assert.equal(rows[0].trim(), "", `${name} opens with the padding row of the generic Box block`);
		assert.equal(rows[1].trim(), `[toolTitle]${name} [muted]input=1`, `${name} headlines with its plain name and collapsed args`);
		assert.equal(rows.some((row) => row.trim() === "[toolOutput]done"), true, `${name} keeps its output in the generic toolOutput role`);
		assert.doesNotMatch(rows.join("\n"), /╭|╰|✿|▎/, `${name} draws no Gentle card chrome`);
	}
});


test("renderThreadItem defaults tools to a three-row collapsed preview with the expand hint", () => {
	setCardStyle("neon");
	const tool = { kind: "tool", callId: "c", name: "bash", args: { command: "echo hi" }, output: Array.from({ length: 11 }, (_, index) => `output line ${index}`).join("\n"), running: false, isError: false } as const;
	const collapsed = renderThreadItem(tool, plainTheme, 40).map(stripAnsi);
	const previews = collapsed.filter((line) => line.includes("output line"));
	assert.equal(previews.length <= 3, true, `collapsed output shows at most three rows, saw ${previews.length}`);
	assert.equal(collapsed.some((line) => line.includes("ctrl+o to expand")), true, "a collapsed card offers the expand hint on its head rule");
	assert.equal(collapsed.some((line) => line.includes("output line 10")), true, "the preview keeps the output tail");
	assert.equal(collapsed.some((line) => line.includes("output line 4")), false, "earlier rows stay folded behind the hint");
	// The ctrl+o toggle landed with branch 07: every folded row stays one key away.
	const expanded = renderThreadItem(tool, plainTheme, 40, { showToolOutput: true }).map(stripAnsi);
	for (let index = 0; index < 11; index += 1) {
		// Each label must end at its own index, so the label of index 1 is
		// not satisfied by the label of index 10 alone.
		const shows = (row: string, index: number): boolean => {
			const label = `output line ${index}`;
			const at = row.indexOf(label);
			return at >= 0 && !/[0-9]/.test(row.charAt(at + label.length));
		};
		assert.equal(expanded.some((row) => shows(row, index)), true, `output line ${index} stays reachable once expanded`);
	}
	assert.equal(expanded.some((line) => line.includes("ctrl+o to collapse")), true, "an expanded card offers the collapse hint on its head rule");
	assert.equal(expanded.at(-1)?.startsWith("╰"), true, "the expanded tool closes with its bottom rule");
});


test("renderThreadItem mirrors the Card content preference for command-only tools", (t) => {
	// The main transcript hides a minimal command-only result behind its expand
	// key, and so does the overlay: the ctrl+o toggle landed with branch 07.
	setCardStyle("neon");
	const previous = cardContent();
	t.after(() => setCardContent(previous));
	setCardContent(CARD_CONTENT.MINIMAL);
	const output = Array.from({ length: 6 }, (_, index) => `line ${index}`).join("\n");
	const call = { kind: "tool" as const, callId: "c", name: "bash", args: { command: "echo hi" }, output, running: false, isError: false };
	const collapsed = renderThreadItem(call, plainTheme, 40).map(stripAnsi);
	assert.equal(collapsed.length, 2, "a minimal collapsed command-only card is its head and bottom rule alone");
	assert.match(collapsed[0], /╭─ \$ echo hi/, "minimal bash titles with the bare command");
	assert.match(collapsed[0], /ctrl\+o to expand/, "the expand hint still rides the head rule");
	assert.doesNotMatch(collapsed.join("\n"), /line [0-5]/, "no preview rows are drawn while collapsed");
	const errored = { ...call, isError: true, output: Array.from({ length: 6 }, (_, index) => `err ${index}`).join("\n") };
	const errorRows = renderThreadItem(errored, plainTheme, 40).map(stripAnsi);
	assert.match(errorRows.join("\n"), /err 5/, "an errored tool keeps its bounded output tail");
	assert.doesNotMatch(errorRows.join("\n"), /err 0/, "the error tail stays bounded to the preview");
	assert.match(renderThreadItem({ ...call, output: "", running: true }, plainTheme, 40).map(stripAnsi).join("\n"), /running…/, "a running call keeps its running row");
	assert.doesNotMatch(renderThreadItem({ ...call, name: "read", args: { path: "tmp/x.txt" } }, plainTheme, 40).map(stripAnsi).join("\n"), /line [0-5]/, "every command-only tool drops its preview, read included");
	const unknown = renderThreadItem({ ...call, name: "custom-tool", args: {} }, plainTheme, 40).map(stripAnsi);
	assert.equal(unknown.some((row) => row.includes("line 5")), true, "an unknown tool keeps its output visible under minimal");
	assert.equal(unknown.some((row) => row.includes("line 0")), true, "the generic preview shows the output's first ten lines, not a card tail");
	assert.equal(unknown.some((row) => row.includes("more lines")), false, "six lines fit the generic preview without a fold row");
	// The hidden result stays one key away.
	const expanded = renderThreadItem(call, plainTheme, 40, { showToolOutput: true }).map(stripAnsi);
	assert.equal(expanded.some((row) => row.includes("line 0")) && expanded.some((row) => row.includes("line 5")), true, "ctrl+o reveals the whole hidden result of a minimal card");
	assert.match(expanded[0], /ctrl\+o to collapse/, "the expanded minimal card offers the collapse hint");
	const expandedError = renderThreadItem(errored, plainTheme, 40, { showToolOutput: true }).map(stripAnsi);
	assert.match(expandedError.join("\n"), /err 0/, "ctrl+o unfolds the bounded error tail");
	setCardContent(CARD_CONTENT.DEFAULT);
	const preview = renderThreadItem(call, plainTheme, 40).map(stripAnsi);
	assert.match(preview[0], /╭─ \$ bash \$ echo hi/, "the default preference restores the bash verb prefix");
	assert.equal(preview.some((row) => row.includes("line 5")), true, "the default preference keeps the three-row preview");
	assert.equal(preview.some((row) => row.includes("line 2")), false, "the default preview keeps only the output tail");
});


test("a minimal multi-line bash card titles with its first command line and the lines folded behind it, like the main transcript", (t) => {
	// The overlay's expand key reveals the folded command lines, so its collapsed
	// heading counts them exactly like the main transcript's card does.
	setCardStyle("neon");
	const previous = cardContent();
	t.after(() => setCardContent(previous));
	setCardContent(CARD_CONTENT.MINIMAL);
	const NL = String.fromCharCode(10);
	const command = ["cd lib && printf first", "printf second", "printf third"].join(NL);
	const call = { kind: "tool" as const, callId: "c", name: "bash", args: { command }, output: "done", running: false, isError: false };
	const heading = renderThreadItem(call, plainTheme, 60).map(stripAnsi)[0] ?? "";
	assert.match(heading, /^╭─ [$] printf first … [+]2 lines .+ctrl\+o to expand ╮$/, "the heading is the first command line without its cd hop, the folded-line count and the expand hint");
	const mainTranscript = stripAnsi(formatToolCall("bash", { command }, plainTheme, { width: 40 }));
	assert.match(mainTranscript, /^printf first … [+][2] lines$/, "the same summary the main transcript titles the card with");
});


test("ctrl+o expands a minimal multi-line bash card to its whole command above its output", (t) => {
	// CodeRabbit F46: the collapsed heading names the key that reveals the folded
	// command lines, so the expanded card shows every one of them, the way the main
	// transcript does, above the result the same key reveals.
	setCardStyle("neon");
	const previous = cardContent();
	t.after(() => setCardContent(previous));
	setCardContent(CARD_CONTENT.MINIMAL);
	const NL = String.fromCharCode(10);
	const command = ["printf first", "printf second"].join(NL);
	const call = { kind: "tool" as const, callId: "c", name: "bash", args: { command }, output: "ok", running: false, isError: false };
	const collapsed = renderThreadItem(call, plainTheme, 60).map(stripAnsi);
	assert.equal(collapsed.length, 2, "the collapsed minimal card stays its heading and bottom rule alone");
	assert.match(collapsed[0], /^╭─ [$] printf first .+ctrl[+]o to expand ╮$/, "the collapsed heading keeps its first-line summary and its expand hint");
	assert.equal(collapsed.some((row) => row.includes("printf second")), false, "the folded command line stays hidden while collapsed");
	const expanded = renderThreadItem(call, plainTheme, 60, { showToolOutput: true }).map(stripAnsi);
	assert.match(expanded[0], /^╭─ [$] printf first .+ctrl[+]o to collapse ╮$/, "the expanded heading keeps the first command line and offers the collapse hint");
	const commandRow = expanded.findIndex((row) => /^│ printf second[ ]+│$/.test(row));
	const outputRow = expanded.findIndex((row) => /^│ ok[ ]+│$/.test(row));
	assert.ok(commandRow > 0, "ctrl+o reveals the folded command line as a card row");
	assert.ok(outputRow > commandRow, "the command rows precede the output the same key reveals");
	assert.equal(expanded.at(-1)?.startsWith("╰"), true, "the expanded card closes with its bottom rule");
	assert.equal(stripAnsi(formatToolCall("bash", { command }, plainTheme)), command, "the expanded title is the whole command the formatter returns without a summary: what the main transcript expands to");
	// The per-card expanded state reaches the title, and an explicit false
	// override keeps the command folded under a global expanded state.
	const rows = renderThreadItem(call, plainTheme, 60, { expandedTools: new Map<string, boolean>([["c", true]]) }).map(stripAnsi);
	assert.deepEqual(rows, expanded, "the expandedTools entry of the card reveals the same command");
	const folded = renderThreadItem(call, plainTheme, 60, { showToolOutput: true, expandedTools: new Map<string, boolean>([["c", false]]) }).map(stripAnsi);
	assert.equal(folded.some((row) => row.includes("printf second")), false, "an explicit false override keeps the command folded");
	for (const width of [20, 40, 60, 80]) {
		const lines = renderThreadItem(call, plainTheme, width, { showToolOutput: true });
		const plain = lines.map(stripAnsi);
		for (const text of ["printf first", "printf second", "ok"]) {
			assert.equal(plain.some((row) => row.includes(text)), true, text + " stays visible once expanded at width " + width);
		}
		for (const line of lines) assert.ok(visibleWidth(line) <= width, stripAnsi(line) + " exceeds width " + width);
	}
});


test("an expanded bash card keeps the overflow of its first command line inside the frame", (t) => {
	// CodeRabbit U25: the expanded heading clipped its first command line to
	// the heading room before cardTopRows could wrap it, so the clipped suffix
	// was reachable by neither a click nor ctrl+o. The whole title now reaches
	// cardTopRows: one heading row, the overflow continued as card rows.
	setCardStyle("neon");
	const previous = cardContent();
	t.after(() => setCardContent(previous));
	const NL = String.fromCharCode(10);
	const words = Array.from({ length: 10 }, (_, index) => `word${index}`);
	const command = [`echo ${words.join(" ")}`, "echo short"].join(NL);
	const call = { kind: "tool" as const, callId: "c", name: "bash", args: { command }, output: "", running: false, isError: false };
	const headingRow = new RegExp("^╭─ .+ctrl[+]o to (expand|collapse) ╮$");
	for (const [content, heading] of [[CARD_CONTENT.MINIMAL, "$ echo"], [CARD_CONTENT.DEFAULT, "$ bash $ echo"]] as const) {
		setCardContent(content);
		const collapsed = renderThreadItem(call, plainTheme, 60).map(stripAnsi);
		assert.equal(collapsed.length, 2, `${content}: the collapsed card is one heading row and its bottom rule`);
		assert.match(collapsed[0], headingRow, `${content}: the heading keeps to one row with its hint`);
		assert.ok(collapsed[0].startsWith(`╭─ ${heading} word0 word1 `), `${content}: the heading starts the first command line`);
		assert.ok(collapsed[0].includes("…"), `${content}: the collapsed heading clips the first line`);
		assert.equal(collapsed.join(NL).includes("word9"), false, `${content}: the clipped suffix stays hidden while collapsed`);
		assert.equal(collapsed.join(NL).includes("echo short"), false, `${content}: the second line stays folded while collapsed`);
		const lines = renderThreadItem(call, plainTheme, 60, { showToolOutput: true });
		const expanded = lines.map(stripAnsi);
		assert.match(expanded[0], headingRow, `${content}: the expanded heading keeps to one row with its hint`);
		for (const text of [...words, "echo short"]) {
			assert.equal(expanded.some((row) => row.includes(text)), true, `${content}: ${text} stays reachable once expanded`);
		}
		assert.equal(expanded.some((row) => row.startsWith("│") && row.includes("word9")), true, `${content}: the overflow of the first line continues inside the frame`);
		assert.equal(expanded.at(-1)?.startsWith("╰"), true, `${content}: the expanded card closes with its bottom rule`);
		for (const line of lines) assert.ok(visibleWidth(line) <= 60, `${content}: ${stripAnsi(line)} fits the width`);
	}
});

test("renderThreadItem draws the codemode card with its λ Code head and keeps quiet tool cards", () => {
	setCardStyle("neon");
	const tagged = { fg: (color: string, text: string) => `[${color}]${text}` };
	const code = { kind: "tool" as const, callId: "c", name: "codemode", args: { code: "return 1" }, output: "script done", running: false, isError: false };
	const card = renderThreadItem(code, plainTheme, 60).map(stripAnsi);
	assert.match(card[0], /╭─ λ Code/, "the codemode card mirrors the main context's λ Code head");
	assert.equal(card.some((row) => row.includes("script done")), true, "the codemode card keeps the overlay's body behavior");
	const taggedCard = renderThreadItem(code, tagged, 60);
	assert.ok(taggedCard[0].includes("[accent]λ Code"), "the λ Code title rides the info tone's accent role");
	assert.ok(taggedCard[0].includes("[border]╭"), "the info tone keeps the plain border frame role");
	const bash = renderThreadItem({ ...code, name: "bash", args: { command: "echo hi" } }, plainTheme, 60).map(stripAnsi);
	assert.match(bash[0], /╭─ \$ bash \$ echo hi/, "a quiet tool keeps its Gentle card head");
});


test("quiet card body roles mirror quiet-tools: error always, partial muted, completed toolOutput", () => {
	setCardStyle("neon");
	// The body paints one role over its whole block, exactly like the main
	// transcript's card, so the role opens on the block's first row.
	const tagged = { fg: (color: string, text: string) => `[${color}]${text}` };
	const base = { kind: "tool" as const, callId: "c", name: "bash", args: { command: "echo hi" }, output: "alpha\nbeta\ngamma\ndelta\nepsilon", running: false, isError: false };
	const body = (rows: string[]): string => rows.slice(1, -1).map(stripAnsi).join("\n");
	const errored = body(renderThreadItem({ ...base, isError: true }, tagged, 60));
	assert.match(errored, /\[error\]gamma/, "an errored collapsed card previews its tail in the error role");
	assert.match(errored, /epsilon/);
	assert.doesNotMatch(errored, /alpha/, "the folded rows of an error never render");
	const preview = body(renderThreadItem(base, tagged, 60));
	assert.match(preview, /\[muted\]gamma/, "the completed collapsed preview stays muted");
	assert.doesNotMatch(preview, /alpha/, "the preview keeps only the output tail");
	const partial = body(renderThreadItem({ ...base, running: true }, tagged, 60));
	assert.match(partial, /\[warning\]… bash · 5 lines/, "a partial stream heads its preview with the main transcript's progress label");
	assert.match(partial, /\[muted\]gamma/, "a partial stream keeps its preview rows muted");
	const expanded = body(renderThreadItem(base, tagged, 60, { showToolOutput: true }));
	assert.match(expanded, /\[toolOutput\]alpha/, "an expanded card reads its result in toolOutput, the role the main transcript gives a full result");
	assert.match(expanded, /epsilon/, "and its output tail: the whole retained result stays reachable");
	const expandedError = body(renderThreadItem({ ...base, isError: true }, tagged, 60, { showToolOutput: true }));
	assert.match(expandedError, /\[error\]alpha/, "an expanded errored card keeps every retained row in the error role");
	assert.match(expandedError, /epsilon/);
});


test("quiet card heads paint every title part in the main transcript's roles", () => {
	setCardStyle("neon");
	// Every role closes, so an assertion pins where each span starts and ends.
	// The main transcript's palette: the glyph in the finished tone, the tool
	// in toolTitle (bold), the filename with its path in accent and the lines
	// in warning, painted by the quiet tools' own title formatter.
	const roleTheme = { fg: (color: string, text: string) => `<${color}>${text}</${color}>`, bold: (text: string) => `<b>${text}</b>` };
	const NL = String.fromCharCode(10);
	const cases = [
		["read", "≡", { path: "tmp/x.txt", offset: 1, limit: 400 }, "<toolTitle><b>read</b></toolTitle> <accent>tmp/x.txt</accent><warning>:1-400</warning>", "the verb in toolTitle, the path in accent and the line range in warning"],
		["bash", "$", { command: "git status -sb" }, "<toolTitle><b>bash $ git status -sb</b></toolTitle>", "the verb and its command in toolTitle"],
		["grep", "⌕", { pattern: "TODO", path: "lib", glob: "*.ts", limit: 5 }, "<toolTitle><b>grep</b></toolTitle> <accent>/TODO/</accent> in <accent>lib</accent><toolOutput> (*.ts)</toolOutput><toolOutput> limit 5</toolOutput>", "the pattern and the searched path in accent, the glob and limit in toolOutput"],
		["find", "⌖", { pattern: "*.ts", path: "lib" }, "<toolTitle><b>find</b></toolTitle> <accent>*.ts</accent> in <accent>lib</accent>", "the pattern and the searched path in accent"],
		["ls", "☷", { path: "lib", limit: 3 }, "<toolTitle><b>ls</b></toolTitle> <accent>lib</accent><toolOutput> limit 3</toolOutput>", "the path in accent and the limit in toolOutput"],
		["edit", "✎", { path: "lib/a.ts" }, "<toolTitle><b>edit</b></toolTitle> <accent>lib/a.ts</accent>", "the verb in toolTitle and the path in accent"],
		["write", "+", { path: "lib/a.ts", content: ["a", "b", "c"].join(NL) }, "<toolTitle><b>write</b></toolTitle> <accent>lib/a.ts</accent><muted> (3 lines)</muted>", "the path in accent and the line count in muted"],
	] as const;
	for (const [name, glyph, args, title, parts] of cases) {
		const head = renderThreadItem({ kind: "tool", callId: "c", name, args, output: "", running: false, isError: false }, roleTheme, 200)[0];
		assert.ok(head.includes(`<success>${glyph} ${title}</success>`), `${name} paints ${parts}: expected "${title}" in "${head}"`);
	}
});


test("a long painted quiet card head truncates ANSI-safely to its single heading row", () => {
	setCardStyle("neon");
	// Real SGR sequences in the theme's roles: clipping must count visible
	// columns only and never split an escape.
	const ESC = String.fromCharCode(27);
	const SGR: Record<string, number> = { success: 32, toolTitle: 33, accent: 35, warning: 33, muted: 90, toolOutput: 36 };
	const ansiTheme = {
		fg: (color: string, text: string) => ESC + "[" + (SGR[color] ?? 37) + "m" + text + ESC + "[39m",
		bold: (text: string) => ESC + "[1m" + text + ESC + "[22m",
	};
	const rows = renderThreadItem({ kind: "tool", callId: "c", name: "read", args: { path: `tmp/${"long-segment/".repeat(6)}file.txt`, offset: 1, limit: 400 }, output: "", running: false, isError: false }, ansiTheme, 40);
	assert.equal(rows.length, 2, "a long title adds no heading rows: the head and the closing rule alone");
	const head = rows[0];
	assert.equal(visibleWidth(head), 40, "the head row fills exactly the terminal width");
	// A clipped quiet title makes the card expandable, so its heading carries the
	// expand hint and clips at the room left of it.
	assert.equal(stripAnsi(head), "╭─ ≡ read tmp/long… ─ ctrl+o to expand ╮", "the painted read head clips at the heading room and ends with an ellipsis");
	assert.ok(head.includes(ESC + "[33m" + ESC + "[1mread"), "the verb keeps its toolTitle color and bold style");
	assert.ok(head.includes(ESC + "[35mtmp/long"), "the path keeps its accent color");
	const afterEscapes = head.split(ESC).slice(1);
	assert.ok(afterEscapes.length > 0 && afterEscapes.every((rest) => rest.startsWith("[") && /^[0-9;]*m/.test(rest.slice(1))), "every escape sequence stays whole");
});


test("a titled call with output keeps its heading at width 20 in both styles instead of a bare ellipsis", (t) => {
	// The reported defect: the overlay subtracted the expand hint from its
	// title room before cardTopRows dropped that hint at this width, so every
	// titled call with output collapsed to `…` while its rule had room.
	const call = { kind: "tool" as const, callId: "c", name: "bash", args: { command: "ls  -la" }, output: "done", running: false, isError: false };
	const ESC = String.fromCharCode(27);
	const floatTheme = { fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => ESC + "[48;5;22m" + text + ESC + "[49m" };
	t.after(() => setCardStyle("neon"));
	setCardStyle("neon");
	const neon = renderThreadItem(call, plainTheme, 20);
	assert.equal(stripAnsi(neon[0]), "╭─ $ bash $ ls  … ─╮", "neon: the title's start and the ellipsis fill the twelve-column room");
	setCardStyle("float");
	const float = renderThreadItem(call, floatTheme, 20);
	assert.equal(stripAnsi(float[1]), " ▎ $ bash $ ls…" + " ".repeat(5), "float: the title's start and the ellipsis fill the ten-column room");
	for (const head of [neon[0], float[1]]) {
		assert.equal(visibleWidth(head), 20, "the head row fills the width");
		assert.equal(head.includes("ctrl+o"), false, "both styles drop the hint at this width, exactly as cardTopRows does");
	}
});


test("a titled call budgets its heading room exactly like cardTopRows, keeping or dropping the hint by the same rule", (t) => {
	// The ctrl+o toggle landed with branch 07, so the overlay's hint is honest again.
	// A command long enough to hit the room at every width: the columns of it on
	// the overlay's head row are the room less the `bash $ ` prefix and the
	// ellipsis of its one-line title, while cardTopRows wraps the command and
	// its head row carries the room itself.
	const ESC = String.fromCharCode(27);
	const floatTheme = { fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => ESC + "[48;5;22m" + text + ESC + "[49m" };
	const styles = [
		{ style: "neon" as const, theme: plainTheme, headRow: 0, inner: (width: number) => width },
		{ style: "float" as const, theme: floatTheme, headRow: 1, inner: (width: number) => width - 2 },
	];
	const command = "x".repeat(120);
	const hint = "ctrl+o to expand";
	const commandColumns = (head: string): number => /x+/.exec(stripAnsi(head))?.[0].length ?? 0;
	t.after(() => setCardStyle("neon"));
	const mismatches: string[] = [];
	for (const { style, theme, headRow, inner: toInner } of styles) {
		setCardStyle(style);
		for (const width of [80, 40, 20]) {
			for (const output of ["", "done"]) {
				// A clipped title makes the card expandable with or without output, so
				// the hint rides the rule in both cases.
				const shown = hint;
				const inner = toInner(width);
				const label = `${style} width ${width}${shown ? " with hint" : ""}`;
				const overlayHead = renderThreadItem({ kind: "tool", callId: "c", name: "bash", args: { command }, output, running: false, isError: false }, theme, width)[headRow];
				const ruleHead = cardTopRows({ title: command, glyph: "$", body: [], tone: CARD_TONE.SUCCESS }, theme, inner, shown)[0];
				const overlayRoom = commandColumns(overlayHead) + visibleWidth("bash $ …");
				const budget = cardTopTitleRoom("$", inner, shown);
				if (budget.room !== overlayRoom) mismatches.push(`${label}: cardTopTitleRoom budgets ${budget.room} columns`);
				if ((budget.hint !== undefined) !== overlayHead.includes("ctrl+o")) mismatches.push(`${label}: cardTopTitleRoom and the overlay keep the hint unlike`);
				if (overlayRoom !== commandColumns(ruleHead)) mismatches.push(`${label}: the overlay budgets ${overlayRoom} columns, cardTopRows ${commandColumns(ruleHead)}`);
				if (overlayHead.includes("ctrl+o") !== ruleHead.includes("ctrl+o")) mismatches.push(`${label}: the hint rides one surface only`);
				if (visibleWidth(overlayHead) !== width) mismatches.push(`${label}: the head row is ${visibleWidth(overlayHead)} wide`);
			}
		}
	}
	assert.deepEqual(mismatches, [], "the overlay and cardTopRows give a title the same room and hint");
});
test("hidden thinking renders exactly one Thinking... label row at the transcript margin", () => {
	setCardStyle("neon");
	const hidden = renderThreadItem({ kind: "thinking", text: "deep thoughts" }, plainTheme, 40, { showThinking: false }).map(stripAnsi);
	assert.deepEqual(hidden, [" Thinking...".padEnd(40)], "hidden thinking keeps one frameless label row, padded to the width");
	const styled = { fg: (color: string, text: string) => `[${color}]${text}`, italic: (text: string) => `*${text}*` };
	const italic = renderThreadItem({ kind: "thinking", text: "deep" }, styled, 40, { showThinking: false });
	assert.equal(italic.length, 1);
	assert.equal(italic[0].includes("*[thinkingText]Thinking...*"), true, "the label is painted in the thinkingText role and italicized when the theme has the style");
	const shown = renderThreadItem({ kind: "thinking", text: "deep thoughts" }, plainTheme, 40, { showThinking: true }).map(stripAnsi);
	assert.equal(shown.some((row) => /deep/.test(row)), true, "shown thinking renders its own rows");
	assert.equal(shown.some((row) => row.includes("Thinking...")), false, "shown thinking drops the collapsed label");
});

test("renderThreadItem honors expandedTools per card over the global tool state", () => {
	setCardStyle("neon");
	const output = Array.from({ length: 6 }, (_, index) => `out ${index}`).join("\n");
	const first = { kind: "tool" as const, callId: "one", name: "bash", args: { command: "echo a" }, output, running: false, isError: false };
	const second = { kind: "tool" as const, callId: "two", name: "bash", args: { command: "echo b" }, output, running: false, isError: false };
	const overrides = new Map<string, boolean>([["one", true]]);
	const one = renderThreadItem(first, plainTheme, 40, { expandedTools: overrides }).map(stripAnsi);
	assert.match(one[0], /ctrl\+o to collapse/, "a mapped card expands");
	assert.equal(one.some((row) => row.includes("out 0")), true, "the mapped card shows its early output");
	const two = renderThreadItem(second, plainTheme, 40, { expandedTools: overrides }).map(stripAnsi);
	assert.match(two[0], /ctrl\+o to expand/, "an unmapped card keeps the global collapsed state");
	assert.equal(two.some((row) => row.includes("out 0")), false, "the unmapped card folds its early output");
	assert.equal(two.some((row) => row.includes("out 5")), true, "the unmapped card keeps its preview tail");
	const collapsed = renderThreadItem(first, plainTheme, 40, { showToolOutput: true, expandedTools: new Map<string, boolean>([["one", false]]) }).map(stripAnsi);
	assert.match(collapsed[0], /ctrl\+o to expand/, "an explicit false override beats the global expanded state");
	assert.equal(collapsed.some((row) => row.includes("out 0")), false);
});

test("renderThreadItem expands every retained output line across terminal widths", () => {
	setCardStyle("neon");
	const output = Array.from({ length: 11 }, (_, index) => `output line ${index}`).join("\n");
	for (const width of [20, 30, 40, 60, 80, 120]) {
		const lines = renderThreadItem({ kind: "tool", callId: "c", name: "bash", args: { command: "echo hi" }, output, running: false, isError: false }, plainTheme, width, { showToolOutput: true }).map(stripAnsi);
		for (let index = 0; index < 11; index += 1) {
			assert.equal(new RegExp(`output line ${index}(?![0-9])`).test(lines.join("\n")), true, `output line ${index} remains visible at width ${width}`);
		}
		// The collapse hint only rides the rule when it fits, exactly as the
		// main transcript's keyHint reservation behaves on a narrow frame.
		if (width >= 40) assert.equal(lines.some((line) => line.includes("ctrl+o to collapse")), true, `an expanded card offers the collapse hint at width ${width}`);
	}
	const thinking = renderThreadItem({ kind: "thinking", text: "one\n\ntwo\n  more" }, plainTheme, 40, { showThinking: true }).map(stripAnsi);
	assert.equal(thinking.some((line) => /one/.test(line)), true);
	assert.equal(thinking.some((line) => /two/.test(line)), true);
});

test("a generic error followed by blank lines keeps its diagnostic in the collapsed tail", () => {
	// The collapsed error tail is counted back from the last non-blank line:
	// `failed` and ten trailing newlines preview the diagnostic, not ten empty
	// rows, and the padding folds behind the expand row.
	const NL = String.fromCharCode(10);
	const call = { kind: "tool" as const, callId: "c", name: "tools_search", args: {}, output: `failed${NL.repeat(10)}`, running: false, isError: true };
	const collapsed = renderThreadItem(call, taggedTheme, 60).map(stripAnsi);
	assert.equal(collapsed.some((row) => row.trim() === "[error]failed"), true, "the diagnostic stays visible behind the blank padding");
	assert.equal(collapsed.filter((row) => row.trim() === "").length, 2, "only the Box padding rows are blank");
	assert.equal(collapsed.some((row) => row.trim() === "[muted]... (10 more lines, ctrl+o to expand)"), true, "the padding folds behind the expand row");
	const padded = renderThreadItem({ ...call, output: [...Array.from({ length: 12 }, (_, index) => `err line ${index}`), "", "", ""].join(NL) }, taggedTheme, 60).map(stripAnsi);
	assert.equal(padded.some((row) => row.trim() === "[error]err line 2"), true, "the ten lines before the padding preview");
	assert.equal(padded.some((row) => row.trim() === "[error]err line 1"), false, "the head of the output still folds away");
	assert.equal(padded.some((row) => row.trim() === "[muted]... (5 more lines, ctrl+o to expand)"), true, "the padding counts as folded lines");
	// Expanded output keeps every line, the blank padding included.
	const expanded = renderThreadItem(call, taggedTheme, 60, { showToolOutput: true }).map(stripAnsi);
	assert.equal(expanded.filter((row) => row.trim() === "[error]").length, 10, "expanded output keeps every blank line in the error role");
	assert.equal(expanded.some((row) => row.trim() === "[error]failed"), true, "the diagnostic stays reachable once expanded");
});

test("renderThreadItem honors showThinkingItems per block over the global thinking state", () => {
	// A block resolves its own `thinking:<index>` override first; an unmapped
	// block follows the global showThinking.
	const label = " Thinking...".padEnd(40);
	const revealed = new Map<string, boolean>([["thinking:0", true]]);
	const shown = renderThreadItem({ kind: "thinking", text: "revealed reasoning" }, plainTheme, 40, { showThinking: false, showThinkingItems: revealed, thinkingKey: "thinking:0" }).map(stripAnsi);
	assert.equal(shown.some((row) => /revealed reasoning/.test(row)), true, "a true override shows its block under a hidden global state");
	assert.equal(shown.some((row) => row.includes("Thinking...")), false, "the revealed block drops the collapsed label");
	assert.deepEqual(renderThreadItem({ kind: "thinking", text: "sibling reasoning" }, plainTheme, 40, { showThinking: false, showThinkingItems: revealed, thinkingKey: "thinking:1" }).map(stripAnsi), [label], "an unmapped sibling still follows the hidden global state");
	const concealed = new Map<string, boolean>([["thinking:0", false]]);
	const hidden = renderThreadItem({ kind: "thinking", text: "concealed reasoning" }, plainTheme, 40, { showThinking: true, showThinkingItems: concealed, thinkingKey: "thinking:0" }).map(stripAnsi);
	assert.deepEqual(hidden, [label], "a false override hides its block under a shown global state");
	const sibling = renderThreadItem({ kind: "thinking", text: "sibling reasoning" }, plainTheme, 40, { showThinking: true, showThinkingItems: concealed, thinkingKey: "thinking:1" }).map(stripAnsi);
	assert.equal(sibling.some((row) => /sibling reasoning/.test(row)), true, "an unmapped sibling still follows the shown global state");
	assert.equal(sibling.some((row) => row.includes("Thinking...")), false, "the sibling drops the collapsed label");
});

test("markdown blocks keep leading indentation, so an indented code block stays a code block", () => {
	// Four leading spaces open an indented code block; trimming the text before
	// parsing turned it into a paragraph. The blank-only check stays.
	const NL = String.fromCharCode(10);
	const text = renderThreadItem({ kind: "text", text: "    const kept = 1;" }, taggedTheme, 40).map(stripAnsi);
	assert.equal(text.length, 3, "an indented first line renders as a fenced code block");
	assert.equal(text.some((row) => row.includes("[mdCodeBlock]const kept = 1;")), true, "the line renders in the codeBlock role");
	assert.equal(text.filter((row) => row.includes("[mdCodeBlockBorder]```")).length, 2, "fenced like every code block");
	assert.equal(renderThreadItem({ kind: "text", text: `${NL}    const kept = 1;` }, taggedTheme, 40).map(stripAnsi).some((row) => row.includes("[mdCodeBlock]const kept = 1;")), true, "a leading blank line does not cost the block its indentation");
	assert.equal(renderThreadItem({ kind: "thinking", text: "    const kept = 1;" }, taggedTheme, 40, { showThinking: true }).map(stripAnsi).some((row) => row.includes("[mdCodeBlock]const kept = 1;")), true, "a shown thinking block keeps its indentation the same way");
	assert.deepEqual(renderThreadItem({ kind: "text", text: "  two-space indent" }, plainTheme, 40), ["   two-space indent".padEnd(40)], "an ordinary indented paragraph keeps its leading spaces");
});

test("markdown blocks still render nothing for blank-only text and no rows for the blank lines around the content", () => {
	// Blank lines at either end add nothing, exactly as before the first
	// content line kept its indentation.
	const NL = String.fromCharCode(10);
	assert.deepEqual(renderThreadItem({ kind: "text", text: `${NL}   ${NL}` }, plainTheme, 40), [], "blank-only text renders nothing");
	assert.deepEqual(renderThreadItem({ kind: "text", text: `alpha${NL}` }, plainTheme, 40), [" alpha".padEnd(40)], "a trailing newline adds no row");
	assert.deepEqual(renderThreadItem({ kind: "text", text: `${NL}${NL}alpha${NL}${NL}` }, plainTheme, 40), [" alpha".padEnd(40)], "blank lines around the content add no rows");
	assert.deepEqual(renderThreadItem({ kind: "thinking", text: `${NL}alpha${NL}` }, plainTheme, 40, { showThinking: true }), [" alpha".padEnd(40)], "a shown thinking block adds no rows for them either");
});

test("a failed generic tool names itself in the error role when the theme paints no tool background", () => {
	// Without a toolErrorBg the block's background cannot tell a failure from a
	// success, so the tool name carries the error role instead.
	const tagged = { fg: (color: string, text: string) => `[${color}]${text}` };
	const failed = { kind: "tool" as const, callId: "c", name: "tools_search", args: {}, output: "", running: false, isError: true };
	const plainRows = renderThreadItem(failed, tagged, 60).map(stripAnsi);
	assert.ok(plainRows.some((row) => row.includes("[error]tools_search")), "the failed tool's name is painted in the error role");
	const succeeded = renderThreadItem({ ...failed, isError: false }, tagged, 60).map(stripAnsi);
	assert.ok(succeeded.some((row) => row.includes("[toolTitle]tools_search")), "a successful call keeps the toolTitle role");
	const ESC = String.fromCharCode(27);
	const painted = { ...tagged, bg: (_color: string, text: string) => `${ESC}[48;5;52m${text}${ESC}[49m` };
	const withBackground = renderThreadItem(failed, painted, 60).map(stripAnsi);
	assert.ok(withBackground.some((row) => row.includes("[toolTitle]tools_search")), "a theme with the error background keeps the toolTitle role: the background says it failed");
});

test("every rendered tool argument drops terminal control bytes, collapsed and expanded, keys and nested values included", () => {
	// JSON.stringify escapes the C0 controls but passes DEL and the C1 bytes
	// (U+009B opens a CSI by itself) straight through.
	const DEL = String.fromCharCode(0x7f);
	const CSI = String.fromCharCode(0x9b);
	const OSC = String.fromCharCode(0x9d);
	const ST = String.fromCharCode(0x9c);
	const ESC = String.fromCharCode(27);
	const dirty = `a${DEL}b${CSI}31mc${OSC}52;c;x${ST}d${ESC}[2Je`;
	const isControl = (glyph: string): boolean => {
		const code = glyph.codePointAt(0) ?? 0;
		return code < 0x20 || (code >= 0x7f && code <= 0x9f);
	};
	const calls = [
		{ kind: "tool" as const, callId: "g", name: "tools_search", args: { [`k${CSI}ey`]: dirty, nested: { list: [dirty, { deep: dirty }] }, count: 3 }, output: "", running: false, isError: false },
		{ kind: "tool" as const, callId: "r", name: "read", args: { path: `lib/${dirty}.ts` }, output: "ok", running: false, isError: false },
		{ kind: "tool" as const, callId: "b", name: "bash", args: { command: `echo ${dirty}` }, output: "ok", running: false, isError: false },
		{ kind: "tool" as const, callId: "w", name: "write", args: { path: "a.txt", content: dirty }, output: "ok", running: false, isError: false },
	];
	for (const call of calls) {
		for (const showToolOutput of [false, true]) {
			const rows = renderThreadItem(call, plainTheme, 200, { showToolOutput });
			const leaked = rows.flatMap((row) => Array.from(row)).filter(isControl);
			assert.deepEqual(leaked, [], `${call.name} ${showToolOutput ? "expanded" : "collapsed"}: no control byte from an argument reaches the frame`);
		}
	}
	const expanded = renderThreadItem(calls[0], plainTheme, 200, { showToolOutput: true }).map(stripAnsi).join("\n");
	assert.match(expanded, /  ky: abcde/, "an expanded key and string value keep their printable text, the escape sequences stripped whole");
	assert.match(expanded, /"deep": "abcd/, "a nested string value keeps its printable text");
});

test("an expanded generic string argument is capped at the overlay's output cap with a visible notice, and the collapsed head stays bounded", () => {
	// The RPC reader bounds tool output at 16,000 characters, not an argument:
	// a megabyte string used to render one wrapped row per 76 characters.
	const size = 1_000_000;
	const call = { kind: "tool" as const, callId: "c", name: "mcp_search", args: { query: "x".repeat(size) }, output: "", running: false, isError: false };
	const expanded = renderThreadItem(call, plainTheme, 80, { showToolOutput: true }).map(stripAnsi);
	assert.ok(expanded.length <= Math.ceil(16_000 / 76) + 6, `the expanded card renders ${expanded.length} rows`);
	assert.ok(expanded.some((row) => row.includes(`... (${size - 16_000} more characters)`)), "the expanded card says how much of the argument it leaves out");
	assert.ok(expanded.some((row) => row.trim() === "query:") && expanded.some((row) => /^x{20,}$/.test(row.trim())), "the argument's head still shows, wrapped to the card");
	const collapsed = renderThreadItem(call, plainTheme, 80).map(stripAnsi);
	assert.ok(collapsed.length <= 5, `the collapsed card renders ${collapsed.length} rows`);
	assert.ok(collapsed.some((row) => row.includes("query=\"xxx")) && collapsed.some((row) => row.trimEnd().endsWith("...")), "the collapsed head clips the argument with its ellipsis");
});

test("a collapsed generic head cuts each argument value before serializing it", () => {
	// The head shows a hundred characters, so serializing a huge argument whole
	// to keep them is wasted work: a value is read only as far as the head can
	// show, and a long string still clips with the head's ellipsis.
	let reads = 0;
	const wide: Record<string, string> = {};
	for (let index = 0; index < 5000; index += 1) {
		Object.defineProperty(wide, `key${index}`, { enumerable: true, get: () => { reads += 1; return "value"; } });
	}
	const call = { kind: "tool" as const, callId: "c", name: "tools_search", args: { wide, text: "y".repeat(2_000_000) }, output: "", running: false, isError: false };
	const rows = renderThreadItem(call, plainTheme, 200).map(stripAnsi);
	assert.ok(reads < 100, `the collapsed head read ${reads} of 5000 properties`);
	const head = rows.find((row) => row.includes("tools_search")) ?? "";
	assert.match(head, /tools_search wide=\{"key0":"value","key1":"value",.*\.\.\./, "the head shows the start of the value and clips with the ellipsis");
	assert.ok(stripAnsi(head).trim().length <= "tools_search ".length + 100, "the collapsed pairs stay within the hundred-character head");
});

test("an expanded bash card shows its whole first command line, never an ellipsis", (t) => {
	setCardStyle("neon");
	const previous = cardContent();
	t.after(() => setCardContent(previous));
	const NL = String.fromCharCode(10);
	const first = `npm run build -- --filter=${"packages/".repeat(6)}thing --verbose`;
	const call = { kind: "tool" as const, callId: "c", name: "bash", args: { command: [first, "echo done"].join(NL) }, output: "ok", running: false, isError: false };
	for (const content of [CARD_CONTENT.MINIMAL, CARD_CONTENT.DEFAULT]) {
		setCardContent(content);
		for (const width of [40, 60, 120]) {
			const rows = renderThreadItem(call, plainTheme, width, { showToolOutput: true }).map(stripAnsi);
			assert.equal(rows.some((row) => row.includes("…")), false, `${content} at ${width}: the expanded card clips nothing`);
			const text = rows.join("").replace(/ctrl\+o to collapse/, "").replace(/[╭╮╰╯│─$\s]/g, "");
			assert.ok(text.includes(first.replace(/\s+/g, "")), `${content} at ${width}: every character of the first command line is on screen`);
		}
	}
});
