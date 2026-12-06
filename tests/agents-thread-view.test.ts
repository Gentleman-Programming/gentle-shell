import assert from "node:assert/strict";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { emptyThread, TASK_EVENT, applyTaskEvent } from "../lib/agents-protocol.ts";
import { renderThreadItem } from "../lib/agents-thread-view.ts";
import { CARD_CONTENT, cardContent, setCardContent } from "../lib/card-content-policy.ts";
import { CARD_TONE, cardTopRows, cardTopTitleRoom, setCardStyle } from "../lib/shell-card.ts";
import { stripAnsi } from "../lib/terminal-theme.ts";
import { formatToolCall } from "../lib/tool-call-title.ts";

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
	assert.equal(collapsed.length, 14, "two padding rows, the head, and all eleven output rows");
	assert.equal(collapsed[0].trim(), "", "the block opens with pi's Box padding row");
	assert.equal(collapsed.at(-1)?.trim(), "", "the block closes with pi's Box padding row");
	assert.equal(collapsed[1].trim(), '[toolTitle]tools_search [muted]query="review" limit=5', "the head is the plain tool name followed by its collapsed key=value pairs");
	const body = collapsed.slice(2, 13);
	for (let index = 0; index < 10; index += 1) assert.equal(body[index].includes(`[toolOutput]out line ${index}`), true, `out line ${index} renders in the toolOutput role`);
	assert.equal(body[10].trim(), "[toolOutput]out line 10", "the eleventh output line stays reachable: the overlay has no expand key");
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
	const lines = renderThreadItem(item, taggedTheme, 60).map(stripAnsi);
	assert.equal(lines[0].startsWith("[error]╭"), true, "an errored tool draws its card in the error tone");
	assert.equal(lines.some((line) => line.includes("…")), true, "the renderer retains the protocol marker rather than inventing one");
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


test("a quiet card keeps every retained output row reachable and names no expand key", () => {
	// The thread scrolls, but no key expands a tool row (AgentsView.handleInput
	// knows no ctrl+o), so a three-row preview would hide the rest of a long
	// result for good.
	setCardStyle("neon");
	const tool = { kind: "tool", callId: "c", name: "bash", args: { command: "echo hi" }, output: Array.from({ length: 11 }, (_, index) => `output line ${String(index).padStart(2, "0")}`).join("\n"), running: false, isError: false } as const;
	const rows = renderThreadItem(tool, plainTheme, 40).map(stripAnsi);
	for (let index = 0; index < 11; index += 1) {
		const label = `output line ${String(index).padStart(2, "0")}`;
		assert.equal(rows.some((row) => row.includes(label)), true, `${label} stays reachable: the overlay has no expand key`);
	}
	assert.doesNotMatch(rows.join("\n"), /ctrl[+]o|more lines/, "no expand hint and no fold row while the overlay has no expand key");
	assert.equal(rows.at(-1)?.startsWith("╰"), true, "the tool closes with its bottom rule");
});


test("renderThreadItem keeps the output of a minimal command-only card reachable and still titles it with the bare command", (t) => {
	// The main transcript hides a minimal command-only result behind its expand
	// key; the overlay has none, so the rows stay rendered for the scrolling
	// the thread has.
	setCardStyle("neon");
	const previous = cardContent();
	t.after(() => setCardContent(previous));
	setCardContent(CARD_CONTENT.MINIMAL);
	const output = Array.from({ length: 6 }, (_, index) => `line ${index}`).join("\n");
	const call = { kind: "tool" as const, callId: "c", name: "bash", args: { command: "echo hi" }, output, running: false, isError: false };
	const collapsed = renderThreadItem(call, plainTheme, 40).map(stripAnsi);
	assert.equal(collapsed.length, 8, "a minimal command-only card is its head, all six output rows, and the bottom rule: the overlay has no expand key");
	assert.match(collapsed[0], /╭─ \$ echo hi/, "minimal bash titles with the bare command");
	assert.doesNotMatch(collapsed.join("\n"), /ctrl[+]o/, "the card names no expand key: the overlay has none");
	assert.equal(collapsed.some((row) => row.includes("line 0")) && collapsed.some((row) => row.includes("line 5")), true, "a minimal card keeps its whole result reachable");
	const errored = { ...call, isError: true, output: Array.from({ length: 6 }, (_, index) => `err ${index}`).join("\n") };
	const errorRows = renderThreadItem(errored, plainTheme, 40).map(stripAnsi);
	assert.match(errorRows.join("\n"), /err 5/, "an errored tool keeps its output tail");
	assert.match(errorRows.join("\n"), /err 0/, "and its output head: no preview bounds the error");
	assert.match(renderThreadItem({ ...call, output: "", running: true }, plainTheme, 40).map(stripAnsi).join("\n"), /running…/, "a running call keeps its running row");
	assert.match(renderThreadItem({ ...call, name: "read", args: { path: "tmp/x.txt" } }, plainTheme, 40).map(stripAnsi).join("\n"), /line [0-5]/, "every command-only tool keeps its result reachable, read included");
	const unknown = renderThreadItem({ ...call, name: "custom-tool", args: {} }, plainTheme, 40).map(stripAnsi);
	assert.equal(unknown.some((row) => row.includes("line 5")), true, "an unknown tool keeps its output visible under minimal");
	assert.equal(unknown.some((row) => row.includes("line 0")), true, "the generic preview shows the output's first ten lines, not a card tail");
	assert.equal(unknown.some((row) => row.includes("more lines")), false, "six lines fit the generic preview without a fold row");
	setCardContent(CARD_CONTENT.DEFAULT);
	const preview = renderThreadItem(call, plainTheme, 40).map(stripAnsi);
	assert.match(preview[0], /╭─ \$ bash \$ echo hi/, "the default preference restores the bash verb prefix");
	assert.equal(preview.some((row) => row.includes("line 5")), true, "the default preference keeps its output tail");
	assert.equal(preview.some((row) => row.includes("line 0")), true, "and its output head: the default card is no preview either");
});


	test("a minimal multi-line bash card titles with its first command line and counts no folded lines", (t) => {
		// The main transcript counts the command lines folded behind a collapsed minimal
		// card's title because its expand key reveals them; the overlay has no expand
		// key, so the same count would advertise rows nothing on this surface shows.
		setCardStyle("neon");
		const previous = cardContent();
		t.after(() => setCardContent(previous));
		setCardContent(CARD_CONTENT.MINIMAL);
		const NL = String.fromCharCode(10);
		const command = ["cd lib && printf first", "printf second", "printf third"].join(NL);
		const call = { kind: "tool" as const, callId: "c", name: "bash", args: { command }, output: "done", running: false, isError: false };
		const heading = renderThreadItem(call, plainTheme, 60).map(stripAnsi)[0] ?? "";
		assert.doesNotMatch(heading, /… [+][0-9]+ lines?/, "the overlay heading counts no folded command lines: no key here reveals them");
		assert.match(heading, /^╭─ [$] printf first ─+╮$/, "the heading is the first command line, without its cd hop");
		const mainTranscript = stripAnsi(formatToolCall("bash", { command }, plainTheme, { width: 40 }));
		assert.match(mainTranscript, /^printf first … [+][2] lines$/, "the default summary keeps its fold count: the main transcript expands the card to reveal those lines");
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
	const tagged = { fg: (color: string, text: string) => `[${color}]${text}` };
	const base = { kind: "tool" as const, callId: "c", name: "bash", args: { command: "echo hi" }, output: "alpha\nbeta\ngamma\ndelta\nepsilon", running: false, isError: false };
	const errored = renderThreadItem({ ...base, isError: true }, tagged, 60).map(stripAnsi);
	assert.ok(errored.some((row) => row.includes("[error]epsilon")), "an errored card keeps its output tail in the error role");
	assert.ok(errored.some((row) => row.includes("[error]alpha")), "and its output head: every retained row of an error reads in the error role");
	assert.ok(renderThreadItem({ ...base, running: true }, tagged, 60).map(stripAnsi).some((row) => row.includes("[muted]alpha")), "a partial stream keeps its rows muted");
	const completed = renderThreadItem(base, tagged, 60).map(stripAnsi);
	assert.ok(completed.some((row) => row.includes("[toolOutput]epsilon")), "a completed card reads its result in toolOutput, the role the main transcript gives a full result");
	assert.ok(completed.some((row) => row.includes("[toolOutput]alpha")), "and its output head: the whole retained result stays reachable");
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
	assert.equal(stripAnsi(head), "╭─ ≡ read tmp/long-segment/long-segm… ─╮", "the painted read head clips at the heading room and ends with an ellipsis");
	assert.ok(head.includes(ESC + "[33m" + ESC + "[1mread"), "the verb keeps its toolTitle color and bold style");
	assert.ok(head.includes(ESC + "[35mtmp/long-segment/"), "the path keeps its accent color");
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


test("a titled call budgets its heading room exactly like cardTopRows, with or without output", (t) => {
	// A command long enough to hit the room at every width: the columns of it on
	// the overlay's head row are the room less the `bash $ ` prefix and the
	// ellipsis of its one-line title, while cardTopRows wraps the command and
	// its head row carries the room itself. The overlay names no expand key, so
	// output never reserves hint columns on its head rule.
	const ESC = String.fromCharCode(27);
	const floatTheme = { fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => ESC + "[48;5;22m" + text + ESC + "[49m" };
	const styles = [
		{ style: "neon" as const, theme: plainTheme, headRow: 0, inner: (width: number) => width },
		{ style: "float" as const, theme: floatTheme, headRow: 1, inner: (width: number) => width - 2 },
	];
	const command = "x".repeat(120);
	const commandColumns = (head: string): number => /x+/.exec(stripAnsi(head))?.[0].length ?? 0;
	t.after(() => setCardStyle("neon"));
	const mismatches: string[] = [];
	for (const { style, theme, headRow, inner: toInner } of styles) {
		setCardStyle(style);
		for (const width of [80, 40, 20]) {
			for (const output of ["", "done"]) {
				const inner = toInner(width);
				const label = `${style} width ${width}${output ? " with output" : ""}`;
				const overlayHead = renderThreadItem({ kind: "tool", callId: "c", name: "bash", args: { command }, output, running: false, isError: false }, theme, width)[headRow];
				const ruleHead = cardTopRows({ title: command, glyph: "$", body: [], tone: CARD_TONE.SUCCESS }, theme, inner)[0];
				const overlayRoom = commandColumns(overlayHead) + visibleWidth("bash $ …");
				const budget = cardTopTitleRoom("$", inner);
				if (budget.room !== overlayRoom) mismatches.push(`${label}: cardTopTitleRoom budgets ${budget.room} columns`);
				if (overlayRoom !== commandColumns(ruleHead)) mismatches.push(`${label}: the overlay budgets ${overlayRoom} columns, cardTopRows ${commandColumns(ruleHead)}`);
				if (overlayHead.includes("ctrl+o")) mismatches.push(`${label}: the overlay names an expand key it does not have`);
				if (visibleWidth(overlayHead) !== width) mismatches.push(`${label}: the head row is ${visibleWidth(overlayHead)} wide`);
			}
		}
	}
	assert.deepEqual(mismatches, [], "the overlay and cardTopRows give a title the same room, and the overlay names no hint");
});
