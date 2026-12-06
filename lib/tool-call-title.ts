import { visibleWidth } from "@earendil-works/pi-tui";
import { homedir } from "node:os";
import { CARD_CONTENT, cardContent } from "./card-content-policy.ts";
import { sanitizeTerminalText } from "./terminal-theme.ts";

// The quiet tools' call headline: the one painted line a read, bash, grep,
// find, ls, edit or write card titles a call with. The main transcript's
// quiet cards (extensions/quiet-tools.ts) format their headline through
// formatToolCall, so a call reads with the same words in the same roles:
// the verb in toolTitle (bold), the command, pattern or path in accent,
// the line range in warning, the secondary details in toolOutput or muted.

/** The tools whose call headline this module formats. */
export type QuietToolName = "read" | "bash" | "grep" | "find" | "ls" | "edit" | "write";

/** Pi themes carry both members; a theme without `bold` titles the verb in plain toolTitle. */
export interface ToolCallTitleTheme {
	fg(color: string, text: string): string;
	bold?(text: string): string;
}

function bold(theme: ToolCallTitleTheme, text: string): string {
	return theme.bold ? theme.bold(text) : text;
}

// The moved bodies read the sanitizer under the name quiet-tools gave it.
const safeText = sanitizeTerminalText;

function shortenPath(path: unknown): string {
	if (typeof path !== "string" || path.length === 0) return "";
	const home = homedir();
	return path.startsWith(home) ? `~${path.slice(home.length)}` : path;
}

function asString(value: unknown, fallback = ""): string {
	return typeof value === "string" && value.length > 0 ? value : fallback;
}

function lineRangeSuffix(args: Record<string, unknown>, theme: ToolCallTitleTheme): string {
	if (args.offset === undefined && args.limit === undefined) return "";
	const startLine = typeof args.offset === "number" ? args.offset : 1;
	const endLine = typeof args.limit === "number" ? startLine + args.limit - 1 : undefined;
	return theme.fg("warning", `:${startLine}${endLine === undefined ? "" : `-${endLine}`}`);
}

// A collapsed minimal bash card says what the command does in one row: its
// first line without leading `cd <dir> &&` hops, and how many lines fold behind
// where `foldCount` is set: a surface that cannot expand the card never counts.
function bashSummary(command: string, width: number, foldCount: boolean): string {
	const lines = command.replace(/\s+$/, "").split("\n");
	const first = lines.findIndex((line) => line.trim() !== "");
	// A blank command has no action row and nothing folded behind it: the
	// empty-command placeholder alone, never a bare fold count.
	if (first < 0) return "...";
	const line = lines[first] ?? "";
	const action = line.replace(/^\s*(?:cd\s+(?:"[^"]*"|'[^']*'|\S+)\s*&&\s*)+/, "").trim() || line.trim();
	const folded = foldCount ? lines.length - first - 1 : 0;
	const count = folded > 0 ? ` … +${folded} line${folded === 1 ? "" : "s"}` : "";
	// The count yields to the command: a row too narrow to hold it after at
	// least one command column titles the command alone.
	const suffix = visibleWidth(count) < width ? count : "";
	const room = Math.max(1, width - visibleWidth(suffix));
	return `${clipPlain(action, room)}${suffix}`;
}

// Clips plain text to `width` columns with a trailing ellipsis and no SGR reset,
// so the caller's title style still covers the suffix that follows. The scan
// walks the text once and stops before the glyph that would overflow the room,
// instead of re-copying and re-measuring the whole string per removed character.
function clipPlain(text: string, width: number): string {
	if (visibleWidth(text) <= width) return text;
	const glyphs = Array.from(new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text), ({ segment }) => segment);
	const room = Math.max(0, width - 1);
	let kept = 0;
	let keptWidth = 0;
	while (kept < glyphs.length) {
		const glyphWidth = visibleWidth(glyphs[kept]!);
		if (keptWidth + glyphWidth > room) break;
		keptWidth += glyphWidth;
		kept += 1;
	}
	return `${glyphs.slice(0, kept).join("")}…`;
}

/** The one-row summary a collapsed minimal bash card titles a call with. */
export interface ToolCallSummary {
	/** Columns the summary may fill. */
	width: number;
	/**
	 * Whether the row counts the command lines folded behind it. The main
	 * transcript's collapsed cards count them (the default): their expand key
	 * reveals every line. A surface with no way to reveal the folded lines
	 * passes false, so its heading never advertises rows it cannot show.
	 */
	foldCount?: boolean;
}
export function formatToolCall(toolName: QuietToolName, args: Record<string, unknown>, theme: ToolCallTitleTheme, summary?: ToolCallSummary): string {
	switch (toolName) {
		case "read": {
			const path = safeText(shortenPath(args.path) || "...");
			return `${theme.fg("toolTitle", bold(theme, "read"))} ${theme.fg("accent", path)}${lineRangeSuffix(args, theme)}`;
		}
		case "bash": {
			const command = safeText(asString(args.command, "..."));
			const timeout = typeof args.timeout === "number" ? theme.fg("muted", ` (timeout ${args.timeout}s)`) : "";
			// Minimal cards title bash with the bare command; the card glyph supplies the `$` prompt.
			// Collapsed, they keep it to one summary row; expanding shows every line.
			const title = cardContent() !== CARD_CONTENT.MINIMAL ? `bash $ ${command}`
			: summary ? bashSummary(command, Math.max(1, summary.width - visibleWidth(timeout)), summary.foldCount ?? true) : command;
			return `${theme.fg("toolTitle", bold(theme, title))}${timeout}`;
		}
		case "grep": {
			let text = `${theme.fg("toolTitle", bold(theme, "grep"))} ${theme.fg("accent", `/${safeText(asString(args.pattern))}/`)} in ${theme.fg("accent", safeText(shortenPath(args.path) || "."))}`;
			if (typeof args.glob === "string") text += theme.fg("toolOutput", ` (${safeText(args.glob)})`);
			if (typeof args.limit === "number") text += theme.fg("toolOutput", ` limit ${args.limit}`);
			return text;
		}
		case "find": {
			let text = `${theme.fg("toolTitle", bold(theme, "find"))} ${theme.fg("accent", safeText(asString(args.pattern, "*")))} in ${theme.fg("accent", safeText(shortenPath(args.path) || "."))}`;
			if (typeof args.limit === "number") text += theme.fg("toolOutput", ` limit ${args.limit}`);
			return text;
		}
		case "ls": {
			let text = `${theme.fg("toolTitle", bold(theme, "ls"))} ${theme.fg("accent", safeText(shortenPath(args.path) || "."))}`;
			if (typeof args.limit === "number") text += theme.fg("toolOutput", ` limit ${args.limit}`);
			return text;
		}
		case "edit":
			return `${theme.fg("toolTitle", bold(theme, "edit"))} ${theme.fg("accent", safeText(shortenPath(args.path) || "..."))}`;
		case "write": {
			const content = typeof args.content === "string" ? args.content : "";
			const lineInfo = content.length > 0 ? theme.fg("muted", ` (${content.split("\n").length} lines)`) : "";
			return `${theme.fg("toolTitle", bold(theme, "write"))} ${theme.fg("accent", safeText(shortenPath(args.path) || "..."))}${lineInfo}`;
		}
	}
}
