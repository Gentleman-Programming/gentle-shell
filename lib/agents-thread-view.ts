import { highlightCode } from "@earendil-works/pi-coding-agent";
import { Markdown, Text, truncateToWidth, visibleWidth, wrapTextWithAnsi, type MarkdownTheme } from "@earendil-works/pi-tui";
import { CARD_CONTENT, cardContent } from "./card-content-policy.ts";
import { CARD_TONE, cardBottom, cardInnerWidth, cardLine, cardRunningLine, cardTopRows, cardTopTitleRoom, floatRows, paintSurfaceRow, surfaceOpener, type CardTheme, type CardTone } from "./shell-card.ts";
import { formatToolCall, type QuietToolName } from "./tool-call-title.ts";
import { sanitizeTerminalText } from "./terminal-theme.ts";
import { THREAD_ITEM, type ThreadItem, type ToolItem } from "./agents-protocol.ts";

// Transcript items render exactly the way the main conversation transcript
// does: assistant text and shown thinking are frameless Markdown blocks on the
// same one-column margin, notes are frameless muted text, and each tool call
// is the Gentle conversation card built from the shared shell-card chrome.
// The card style is read at render time, so a /gentle:customize change shows
// up on the next frame.

export interface AgentsThreadTheme extends CardTheme {
	/** Pi themes carry text styles; markdown only styles what the theme has. */
	bold?(text: string): string;
	italic?(text: string): string;
	strikethrough?(text: string): string;
	underline?(text: string): string;
}

/** Which parts of the transcript the reader currently wants to see. `showToolOutput: true` expands every tool body to its full output; `expandedTools` maps a single tool card's callId to that card's state, outranking the global flag. `showThinkingItems` maps one thinking block's `thinkingKey` to its visibility, outranking `showThinking` for that block alone. */
export interface ThreadRenderOptions {
	showThinking?: boolean;
	/** Per-thinking-block visibility overrides, keyed by the caller's `thinkingKey`. */
	showThinkingItems?: ReadonlyMap<string, boolean>;
	/** The caller's identity of the thinking item currently being rendered: opaque here, it only has to match the key its state is stored under. */
	thinkingKey?: string;
	showToolOutput?: boolean;
	expandedTools?: ReadonlyMap<string, boolean>;
}

interface DefaultTextStyleLike {
	color?: (text: string) => string;
	italic?: boolean;
}

// The markdown chrome of the main transcript (getMarkdownTheme() reads pi's
// global theme), derived from the passed theme instead: at runtime that theme
// is pi's own, so every role renders the exact same bytes, while a stub theme
// without text styles degrades gracefully instead of throwing.
function markdownThemeFor(theme: AgentsThreadTheme): MarkdownTheme {
	const role = (name: string) => (text: string) => theme.fg(name, text);
	const style = (paint: ((text: string) => string) | undefined) => (text: string) => (paint ? paint(text) : text);
	return {
		heading: role("mdHeading"),
		link: role("mdLink"),
		linkUrl: role("mdLinkUrl"),
		code: role("mdCode"),
		codeBlock: role("mdCodeBlock"),
		codeBlockBorder: role("mdCodeBlockBorder"),
		quote: role("mdQuote"),
		quoteBorder: role("mdQuoteBorder"),
		hr: role("mdHr"),
		listBullet: role("mdListBullet"),
		bold: style(theme.bold),
		italic: style(theme.italic),
		strikethrough: style(theme.strikethrough),
		underline: style(theme.underline),
		highlightCode: (code, lang) => {
			// Pi's highlighting reads the global theme, which a test stub does not
			// initialize; degrade to the plain block role instead of failing.
			try {
				return highlightCode(code, lang);
			} catch {
				return code.split("\n").map((line) => theme.fg("mdCodeBlock", line));
			}
		},
	};
}

/** One frameless markdown block in the main transcript's shape: a 1-column left margin, no card, no label row. */
function markdownBlock(text: string, theme: AgentsThreadTheme, width: number, style?: DefaultTextStyleLike): string[] {
	if (text.trim().length === 0) return [];
	// Blank lines at either end carry no block structure, so they add no rows;
	// the first content line keeps its indentation, because four leading
	// spaces open an indented code block that a trim() turned into a paragraph.
	const body = text.replace(/^(?:[ \t\r]*\n)+/, "").trimEnd();
	// Markdown pads by its paddingX verbatim, so the one-column margin shrinks
	// where the width cannot hold it, the way Text.render reduces its padding.
	const paddingX = Math.min(1, Math.max(0, Math.floor((width - 1) / 2)));
	return clipToWidth(new Markdown(body, paddingX, 0, markdownThemeFor(theme), style).render(width), width);
}

/** Frameless wrapped text at the transcript margin, painted in `role`. */
function plainBlock(text: string, theme: AgentsThreadTheme, role: string, width: number): string[] {
	const trimmed = text.trim();
	if (trimmed.length === 0) return [];
	return clipToWidth(new Text(theme.fg(role, trimmed), 1, 0).render(width), width);
}

// Markdown and Text keep a glyph wider than their wrap width on a row of its
// own (a two-column 界 at a one-column width), so a row can still exceed the
// width pi-tui's render(width) contract requires. Like a generic tool row
// (renderGenericTool), such a row is clipped to the width.
function clipToWidth(rows: readonly string[], width: number): string[] {
	return rows.map((row) => (visibleWidth(row) > width ? truncateToWidth(row, width, "", true) : row));
}

// Per-tool glyphs, the same identities the quiet tool cards in the main
// transcript use; a tool without an entry here renders pi's generic row
// shape instead of a Gentle card.
const TOOL_GLYPH: Record<string, string> = {
	read: "≡",
	bash: "$",
	grep: "⌕",
	find: "⌖",
	ls: "☷",
	edit: "✎",
	write: "+",
};

const PREVIEW_LINE_LIMIT = 3;
// The tools whose cards draw the command alone while the Card content
// preference is minimal — the same set the main transcript's quiet tools use.
const COMMAND_ONLY_TOOLS: ReadonlySet<string> = new Set(["read", "bash", "grep", "find", "ls", "edit", "write"]);
// The one row a hidden thinking block keeps, mirroring the main transcript's
// collapsed-thinking label (pi assistant-message.js).
const HIDDEN_THINKING_LABEL = "Thinking...";
const COLLAPSE_HINT = "ctrl+o to collapse";
const EXPAND_HINT = "ctrl+o to expand";
// Pi's generic tool row (render-utils.js): the collapsed args summary clips
// at 100 characters, and the body previews its first ten lines
// (tool-execution.js FALLBACK_PREVIEW_LINES) inside one Box(1,1) block whose
// rows carry a state-dependent background, exactly the roles pi's
// ToolExecutionComponent picks (updateDisplay): pending while the call runs,
// error when it failed, success once it finished.
const COLLAPSED_ARGS_CHARS = 100;
const GENERIC_PREVIEW_LINES = 10;
const GENERIC_RUNNING_TEXT = "running…";

// The Box background role pi's generic tool block uses for `item`'s call state.
function genericBackgroundRole(item: ToolItem): string {
	if (item.running) return "toolPendingBg";
	return item.isError ? "toolErrorBg" : "toolSuccessBg";
}

// The heading room comes from the main transcript's own budget for a
// continuing tool top (cardTopTitleRoom), so the overlay titles a call with
// exactly the columns its rule keeps and drops the hint under the same rule.
function headSummaryRoom(inner: number, glyph: string, hint?: string): number {
	return cardTopTitleRoom(glyph, inner, hint).room;
}

// The heading the main transcript's quiet cards give the same call: their
// shared formatter paints the verb, the path and the call's details in the
// same roles: kept to the one heading row an overlay card spends on a title,
// the remaining command lines continued inside an expanded frame.
function toolTitle(item: ToolItem, theme: AgentsThreadTheme, room: number, expanded: boolean): string {
	// Only a tool in TOOL_GLYPH reaches here, and those are the formatter's tools.
	// A collapsed minimal card heads with its first command line and counts no
	// folded lines: the hint on its rule already names the key that reveals them.
	if (expanded) {
		// The expanded card keeps that promise: the formatter returns the whole
		// command without a summary, and cardTopRows starts the first line in the
		// heading room like every overlay title while wrapping what exceeds it,
		// and the remaining lines, into the body rows of the frame exactly like
		// the main transcript does. Clipping the first line here would drop its
		// suffix before that wrap, out of reach of both the click and the key.
		return formatToolCall(item.name as QuietToolName, item.args ?? {}, theme);
	}
	const [first = ""] = formatToolCall(item.name as QuietToolName, item.args ?? {}, theme, { width: room, foldCount: false }).split("\n");
	return truncateToWidth(first, room, "…");
}

// The tone of a quiet card by call state.
function quietTone(item: ToolItem): CardTone {
	return item.isError ? CARD_TONE.ERROR : item.running ? CARD_TONE.WARNING : CARD_TONE.SUCCESS;
}

// The inner width floatRows gives a quiet card's parts at `width` in the
// active style: the width its heading room is sized from. floatRows owns
// that rule, so it is asked for it, with nothing to draw, rather than copied.
function quietCardInner(item: ToolItem, theme: AgentsThreadTheme, width: number): number {
	let inner = width;
	floatRows(quietTone(item), theme, width, (given) => {
		inner = given;
		return { head: [], body: [] };
	});
	return inner;
}

// Whether the collapsed heading of a quiet card clips its title. The expanded
// card hands cardTopRows the whole title, which continues what the heading
// room cannot hold inside the frame, so a title wider than that room has a
// tail only the expansion reveals. The room is the one the collapsed card
// sizes its title with once the clip makes it expandable: its own hint.
function quietTitleClipped(item: ToolItem, glyph: string, theme: AgentsThreadTheme, inner: number): boolean {
	const [first = ""] = formatToolCall(item.name as QuietToolName, item.args ?? {}, theme).split("\n");
	return visibleWidth(first) > headSummaryRoom(inner, glyph, EXPAND_HINT);
}

// Cards with output, a folded bash command, a quiet title its collapsed
// heading clips, or a generic head whose collapsed argument pairs clip can
// reveal more content; anything else is inert. `width` is the width the card
// renders at.
export function expandableTool(item: ToolItem, theme: AgentsThreadTheme, width: number): boolean {
	if (item.output.length > 0) return true;
	// The codemode card and the quiet cards fold only what their body reveals:
	// for a quiet card that is the later lines of a bash command or the tail
	// of a title its collapsed heading clips, never an argument the title omits.
	if (item.name === "codemode" || Object.hasOwn(TOOL_GLYPH, item.name)) {
		if (item.name === "bash" && typeof item.args?.command === "string" && item.args.command.trimEnd().includes(String.fromCharCode(10))) return true;
		// Only a quiet card reaches here: the codemode card's fixed title never clips.
		return item.name !== "codemode" && quietTitleClipped(item, TOOL_GLYPH[item.name], theme, quietCardInner(item, theme, width));
	}
	// The generic head clips its collapsed pairs at COLLAPSED_ARGS_CHARS, so the
	// tail of the arguments stays hidden until the card expands.
	if (item.args == null) return false;
	const entries = genericArgEntries(item.args);
	return entries.length > 0 && genericArgPairs(entries).length > COLLAPSED_ARGS_CHARS;
}

function expandHint(item: ToolItem, theme: AgentsThreadTheme, width: number, expanded: boolean): string | undefined {
	return !expandableTool(item, theme, width) ? undefined : expanded ? COLLAPSE_HINT : EXPAND_HINT;
}

// Pi's replaceTabs (render-utils.js): tabs render as three spaces inside
// generic tool rows.
function replaceTabs(text: string): string {
	return text.replace(/\t/g, "   ");
}

// The argument entries a generic head lists. The protocol keeps the argument
// object as the child sent it, so a key is sanitized here like the protocol
// sanitizes the tool name, and so is each collapsed value: JSON.stringify
// escapes the C0 controls but passes DEL and the C1 bytes through to the
// summary.
function genericArgEntries(args: unknown): Array<[string, unknown]> {
	return typeof args === "object" && args !== null && !Array.isArray(args)
		? Object.entries(args).map(([key, value]): [string, unknown] => [sanitizeTerminalText(key), value])
		: [["args", args]];
}

// The most characters one serialized argument value may spend in a frame. The
// RPC reader bounds tool output, not an argument: JSON.stringify returns text
// of any length and throws on a value it cannot serialize (a RangeError on one
// nested too deeply where it recurses), and either kept the selected
// transcript from returning a frame.
const ARG_VALUE_CHARS = 16_000;
const ARG_VALUE_PLACEHOLDER = "(argument too large)";

// One bounded serialization of an argument value, shared by the collapsed
// pairs, the clickability check and the expanded rows: a value that cannot be
// serialized, or whose text exceeds the limit, renders as the placeholder, so
// the tool and its output stay visible.
function argValueText(value: unknown, indent?: number): string {
	try {
		const text = JSON.stringify(value, null, indent) ?? String(value);
		return text.length > ARG_VALUE_CHARS ? ARG_VALUE_PLACEHOLDER : text;
	} catch {
		return ARG_VALUE_PLACEHOLDER;
	}
}

// The collapsed `key=value` pairs of a generic call, the string the head of
// pi clips at COLLAPSED_ARGS_CHARS.
function genericArgPairs(entries: ReadonlyArray<readonly [string, unknown]>): string {
	return entries.map(([key, value]) => `${key}=${sanitizeTerminalText(argValueText(value))}`).join(" ");
}

// Pi's formatToolCallWithArgs (render-utils.js): the bold tool name in the
// toolTitle role, then the collapsed `key=value` pairs clipped to 100
// characters, or one `  key: value` row per argument when expanded.
function genericToolHead(item: ToolItem, theme: AgentsThreadTheme, expanded: boolean): string[] {
	const title = theme.fg("toolTitle", theme.bold ? theme.bold(item.name) : item.name);
	const args = item.args;
	if (args == null) return [title];
	const entries = genericArgEntries(args);
	if (entries.length === 0) return [title];
	if (expanded) {
		return [title, ...entries.map(([key, value]) => {
			// An expanded row shows a string value as the child sent it, so it is
			// sanitized like the key; tabs and line breaks survive for the row formatting.
			const text = sanitizeTerminalText(typeof value === "string" ? value : argValueText(value, 2));
			return theme.fg("muted", `  ${key}: ${replaceTabs(text).split("\n").join("\n    ")}`);
		})];
	}
	const pairs = genericArgPairs(entries);
	const preview = pairs.length > COLLAPSED_ARGS_CHARS ? `${pairs.slice(0, COLLAPSED_ARGS_CHARS - 3)}...` : pairs;
	return [`${title} ${theme.fg("muted", preview)}`];
}

// Pi's generic result fallback (tool-execution.js): the first ten output
// lines in the toolOutput role with a muted expand row for the rest; an
// errored call keeps its output tail visible in the error role instead.
function genericToolBody(item: ToolItem, theme: AgentsThreadTheme, expanded: boolean): string[] {
	if (item.output.length === 0) return item.running ? [theme.fg("muted", GENERIC_RUNNING_TEXT)] : [];
	const lines = item.output.split("\n").map(replaceTabs);
	if (expanded) return lines.map((line) => theme.fg(item.isError ? "error" : "toolOutput", line));
	// The error tail is counted back from its last non-blank line, so blank
	// padding after the diagnostic never displaces it from the collapsed preview.
	let end = lines.length;
	while (end > 0 && lines[end - 1] === "") end -= 1;
	const shown = item.isError ? lines.slice(Math.max(0, end - GENERIC_PREVIEW_LINES), end) : lines.slice(0, GENERIC_PREVIEW_LINES);
	const rows = shown.map((line) => theme.fg(item.isError ? "error" : "toolOutput", line));
	const hidden = lines.length - shown.length;
	if (hidden <= 0) return rows;
	const more = theme.fg("muted", `... (${hidden} more lines, ${EXPAND_HINT})`);
	return item.isError ? [more, ...rows] : [...rows, more];
}

// One pi generic tool block (tool-execution.js): the rows sit inside a
// Box(1,1) — a blank row above and below, one padding column — and every row
// carries the theme's toolPendingBg background when the theme can paint it.
function renderGenericTool(item: ToolItem, theme: AgentsThreadTheme, width: number, expanded: boolean): string[] {
	const inner = Math.max(1, width - 2);
	const rows = [...genericToolHead(item, theme, expanded), ...genericToolBody(item, theme, expanded)]
		.flatMap((row) => row.split("\n").flatMap((line) => (line === "" ? [""] : wrapTextWithAnsi(line, inner))));
	const open = surfaceOpener(theme, genericBackgroundRole(item));
	const boxed = (row: string): string => {
		const room = Math.max(0, width - visibleWidth(row));
		const filled = row + " ".repeat(room);
		// wrapTextWithAnsi keeps a glyph wider than its wrap width on a row of
		// its own (a two-column 界 at a one-column width), so the padding column
		// can still push a row past the width: that row is clipped to the width.
		const fitted = visibleWidth(filled) > width ? truncateToWidth(filled, width, "", true) : filled;
		return paintSurfaceRow(fitted, open);
	};
	const blank = boxed("");
	// The Box padding column only where the width leaves one outside the
	// wrapped content: at one column that single column is all content.
	const pad = inner < width ? " " : "";
	return [blank, ...rows.map((line) => boxed(`${pad}${line}`)), blank];
}

function toolBodyRows(item: ToolItem, theme: AgentsThreadTheme, tone: CardTone, inner: number, expanded: boolean): string[] {
	const lines = item.output.split("\n");
	while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
	if (lines.length === 0) return item.running ? [cardRunningLine(tone, theme, inner)] : [];
	// Minimal command-only cards hide their collapsed result: the command in
	// the head is the card, one expand key away, exactly like the main
	// transcript. Errors keep their tail so a red card always says why.
	if (!expanded && !item.isError && cardContent() === CARD_CONTENT.MINIMAL && COMMAND_ONLY_TOOLS.has(item.name)) return [];
	// The main transcript wraps each row to the card's content columns and only
	// tails the wrapped rows when collapsed, so wrapping never cuts output.
	const wrapped = lines.flatMap((line) => (line === "" ? [""] : wrapTextWithAnsi(line.trimEnd(), cardInnerWidth(inner))));
	// quiet-tools' body roles: an error reads in the error role at every
	// state, a partial (still running) stream keeps its rows muted, and a
	// completed call shows toolOutput only once expanded.
	const role = item.isError ? "error" : item.running ? "muted" : expanded ? "toolOutput" : "muted";
	return (expanded ? wrapped : wrapped.slice(-PREVIEW_LINE_LIMIT)).map((row) => cardLine(theme.fg(role, row), tone, theme, inner));
}

function renderTool(item: ToolItem, theme: AgentsThreadTheme, width: number, expanded: boolean): string[] {
	// The codemode card mirrors the main context's own card head exactly
	// (codemode-renderer.ts): glyph λ, title "Code", and the info tone on a
	// finished call, over the overlay's existing body and preview behavior.
	if (item.name === "codemode") {
		const tone: CardTone = item.isError ? CARD_TONE.ERROR : item.running ? CARD_TONE.WARNING : CARD_TONE.INFO;
		return floatRows(tone, theme, width, (inner) => {
			const hint = expandHint(item, theme, width, expanded);
			return {
				head: cardTopRows({ title: "Code", glyph: "λ", body: [], tone }, theme, inner, hint),
				body: toolBodyRows(item, theme, tone, inner, expanded),
				bottom: cardBottom(tone, theme, inner),
				afterHeading: true,
			};
		});
	}
	// An own-property lookup: a tool named after an inherited member
	// (`constructor`, `toString`) has no glyph and takes the generic path.
	const glyph = Object.hasOwn(TOOL_GLYPH, item.name) ? TOOL_GLYPH[item.name] : undefined;
	// Every other non-quiet tool (MCP tools, tools_search, unknown names)
	// renders pi's generic row shape instead of a Gentle card.
	if (glyph === undefined) return renderGenericTool(item, theme, width, expanded);
	const tone = quietTone(item);
	return floatRows(tone, theme, width, (inner) => {
		const hint = expandHint(item, theme, width, expanded);
		return {
			head: cardTopRows({ title: toolTitle(item, theme, headSummaryRoom(inner, glyph, hint), expanded), glyph, body: [], tone }, theme, inner, hint),
			body: toolBodyRows(item, theme, tone, inner, expanded),
			bottom: cardBottom(tone, theme, inner),
			afterHeading: true,
		};
	});
}

/** Render already-sanitized, bounded protocol items in the main transcript's shapes. */
export function renderThreadItem(item: ThreadItem, theme: AgentsThreadTheme, width: number, options: ThreadRenderOptions = {}): string[] {
	if (width <= 0) return [];
	switch (item.kind) {
		case THREAD_ITEM.TEXT:
			return markdownBlock(item.text, theme, width);
		case THREAD_ITEM.THINKING: {
			// A block's own override outranks the global state, exactly like
			// pi's per-run thinkingVisibilityOverrides over hideThinkingBlock.
			const override = options.thinkingKey === undefined ? undefined : options.showThinkingItems?.get(options.thinkingKey);
			const shown = override ?? options.showThinking !== false;
			if (!shown) {
				// Hidden thinking keeps exactly one label row, the main
				// transcript's collapsed-thinking recipe: the label in the
				// thinkingText role, italic only when the theme has the style.
				const label = theme.fg("thinkingText", HIDDEN_THINKING_LABEL);
				return [...new Text(theme.italic ? theme.italic(label) : label, 1, 0).render(width)];
			}
			return markdownBlock(item.text, theme, width, {
				color: (text) => theme.fg("thinkingText", text),
				italic: true,
			});
		}
		case THREAD_ITEM.NOTE:
			return plainBlock(item.text, theme, "muted", width);
		case THREAD_ITEM.TOOL:
			return renderTool(item, theme, width, options.expandedTools?.get(item.callId) ?? options.showToolOutput === true);
		default:
			return [];
	}
}
