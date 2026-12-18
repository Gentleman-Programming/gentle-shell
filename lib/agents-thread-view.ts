import { highlightCode } from '@earendil-works/pi-coding-agent';
import { Markdown, Text, truncateToWidth, visibleWidth, wrapTextWithAnsi, type MarkdownTheme } from '@earendil-works/pi-tui';
import { paintSurfaceRow, surfaceOpener, type CardTheme } from './shell-card.ts';
import { sanitizeTerminalText } from './terminal-theme.ts';
import { THREAD_ITEM, type ThreadItem, type ToolItem } from './agents-protocol.ts';

// Transcript items render exactly the way the main conversation transcript
// does: assistant text and shown thinking are frameless Markdown blocks on the
// same one-column margin, notes are frameless muted text, and each tool call
// renders pi's generic row shape.

export interface AgentsThreadTheme extends CardTheme {
	/** Pi themes carry text styles; markdown only styles what the theme has. */
	bold?(text: string): string;
	italic?(text: string): string;
	strikethrough?(text: string): string;
	underline?(text: string): string;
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
	// Markdown pads by its paddingX verbatim, so the one-column margin shrinks
	// where the width cannot hold it, the way Text.render reduces its padding.
	const paddingX = Math.min(1, Math.max(0, Math.floor((width - 1) / 2)));
	return [...new Markdown(text.trim(), paddingX, 0, markdownThemeFor(theme), style).render(width)];
}

/** Frameless wrapped text at the transcript margin, painted in `role`. */
function plainBlock(text: string, theme: AgentsThreadTheme, role: string, width: number): string[] {
	const trimmed = text.trim();
	if (trimmed.length === 0) return [];
	return [...new Text(theme.fg(role, trimmed), 1, 0).render(width)];
}

// Pi's generic tool row (render-utils.js): the collapsed args summary clips
// at 100 characters, and the output sits inside one Box(1,1) block whose rows
// carry a state-dependent background, exactly the roles pi's
// ToolExecutionComponent picks (updateDisplay): pending while the call runs,
// error when it failed, success once it finished. Pi previews the first ten
// lines behind a ctrl+o expand row; the overlay has no expand key, so every
// line stays rendered and reachable through the scrolling the thread has.
const COLLAPSED_ARGS_CHARS = 100;
const GENERIC_RUNNING_TEXT = "running…";

// The Box background role pi's generic tool block uses for `item`'s call state.
function genericBackgroundRole(item: ToolItem): string {
	if (item.running) return "toolPendingBg";
	return item.isError ? "toolErrorBg" : "toolSuccessBg";
}

// Pi's replaceTabs (render-utils.js): tabs render as three spaces inside
// generic tool rows.
function replaceTabs(text: string): string {
	return text.replace(/\t/g, "   ");
}

// Pi's formatToolCallWithArgs (render-utils.js): the bold tool name in the
// toolTitle role, then the collapsed `key=value` pairs clipped to 100
// characters, or one `  key: value` row per argument when expanded.
function genericToolHead(item: ToolItem, theme: AgentsThreadTheme, expanded: boolean): string[] {
	const title = theme.fg("toolTitle", theme.bold ? theme.bold(item.name) : item.name);
	const args = item.args;
	if (args == null) return [title];
	// The protocol keeps the argument object as the child sent it, so a key is
	// sanitized here like the protocol sanitizes the tool name; the collapsed
	// pairs rely on JSON.stringify to escape control characters in each value.
	const entries: Array<[string, unknown]> = typeof args === "object" && args !== null && !Array.isArray(args)
		? Object.entries(args).map(([key, value]): [string, unknown] => [sanitizeTerminalText(key), value])
		: [["args", args]];
	if (entries.length === 0) return [title];
	if (expanded) {
		return [title, ...entries.map(([key, value]) => {
			const text = typeof value === "string" ? value : (JSON.stringify(value, null, 2) ?? String(value));
			return theme.fg("muted", `  ${key}: ${replaceTabs(text).replace(/\r/g, "").split("\n").join("\n    ")}`);
		})];
	}
	const pairs = entries.map(([key, value]) => `${key}=${JSON.stringify(value) ?? String(value)}`).join(" ");
	const preview = pairs.length > COLLAPSED_ARGS_CHARS ? `${pairs.slice(0, COLLAPSED_ARGS_CHARS - 3)}...` : pairs;
	return [`${title} ${theme.fg("muted", preview)}`];
}

// Pi's generic result fallback (tool-execution.js): the output lines in the
// toolOutput role, in the error role for a failed call. Unlike the ten-line
// preview behind a ctrl+o row, every line stays rendered: the overlay has no
// expand key, so a fold row would hide the rest of a long result for good.
function genericToolBody(item: ToolItem, theme: AgentsThreadTheme): string[] {
	if (item.output.length === 0) return item.running ? [theme.fg("muted", GENERIC_RUNNING_TEXT)] : [];
	const role = item.isError ? "error" : "toolOutput";
	return item.output.split("\n").map((line) => theme.fg(role, replaceTabs(line)));
}

// One pi generic tool block (tool-execution.js): the rows sit inside a
// Box(1,1) — a blank row above and below, one padding column — and every row
// carries the theme's toolPendingBg background when the theme can paint it.
function renderGenericTool(item: ToolItem, theme: AgentsThreadTheme, width: number, expanded: boolean): string[] {
	const inner = Math.max(1, width - 2);
	const rows = [...genericToolHead(item, theme, expanded), ...genericToolBody(item, theme)]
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

/** Render already-sanitized, bounded protocol items in the main transcript's shapes. */
export function renderThreadItem(item: ThreadItem, theme: AgentsThreadTheme, width: number): string[] {
	if (width <= 0) return [];
	switch (item.kind) {
		case THREAD_ITEM.TEXT:
			return markdownBlock(item.text, theme, width);
		case THREAD_ITEM.THINKING:
			return markdownBlock(item.text, theme, width, {
				color: (text: string) => theme.fg('thinkingText', text),
				italic: true,
			});
		case THREAD_ITEM.NOTE:
			return plainBlock(item.text, theme, 'muted', width);
		case THREAD_ITEM.TOOL:
			return renderGenericTool(item, theme, width, false);
		default:
			return [];
	}
}

