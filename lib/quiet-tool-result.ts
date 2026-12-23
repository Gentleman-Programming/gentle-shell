import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import { CARD_CONTENT, cardContent } from "./card-content-policy.ts";
import { sanitizeTerminalText } from "./terminal-theme.ts";
import type { QuietToolName } from "./tool-call-title.ts";

// The quiet tools' result body: what a read, bash, grep, find, ls, edit or
// write card shows below its heading, collapsed and expanded. The main
// transcript's quiet cards (extensions/quiet-tools.ts) and the Agents
// overlay's thread cards (lib/agents-thread-view.ts) both build their body
// through quietResultBody, so a result reads with the same rows on either
// surface.

/** The one theme member a result body paints with. */
export type QuietResultTheme = { fg(color: string, text: string): string };

// Caller-owned identities: shared notices and lower widgets retain their glyphs.
export const TOOL_GLYPH = {
	read: "≡",
	bash: "$",
	grep: "⌕",
	find: "⌖",
	ls: "☷",
	edit: "✎",
	write: "+",
} as const satisfies Record<QuietToolName, string>;

const COLLAPSED_COUNT_LABELS: Partial<Record<QuietToolName, string>> = {
	grep: "matches",
	find: "files",
	ls: "entries",
};

// Cards that show only the command while the Card content preference is
// minimal: their results stay one expand key away and never add rows to the
// transcript view.
export const COMMAND_ONLY_TOOLS: ReadonlySet<QuietToolName> = new Set(["read", "bash", "grep", "find", "ls", "edit", "write"]);

const COLLAPSED_TAIL_LINE_LIMIT = 10;
const PREVIEW_LINE_LIMIT = 3;

const EMPTY_RESULT_MESSAGES: Partial<Record<QuietToolName, string[]>> = {
	grep: ["No matches found"],
	find: ["No files found matching pattern"],
	ls: ["Directory is empty", "(empty directory)"],
	bash: ["(no output)"],
};

export function countNonEmptyLines(text: string): number {
	return text.split("\n").filter((line) => line.trim().length > 0).length;
}

export function tailLines(text: string, limit: number): string {
	const lines = text.split("\n");
	return lines.slice(Math.max(0, lines.length - limit)).join("\n");
}

function outputLines(text: string): string[] {
	const normalized = text.replace(/\r\n/g, "\n").replace(/\n$/, "");
	return normalized.length > 0 ? normalized.split("\n") : [];
}

function firstLines(text: string, limit: number): string {
	return outputLines(text).slice(0, limit).join("\n");
}

function lastOutputLines(text: string, limit: number): string {
	return outputLines(text).slice(-limit).join("\n");
}

function lastMeaningfulOutputLines(text: string, limit: number): string {
	return outputLines(text)
		.filter((line) => line.trim().length > 0)
		.slice(-limit)
		.join("\n");
}

function semanticJsonPreview(text: string): string | undefined {
	const trimmed = text.trim();
	if (!/^[\[{]/.test(trimmed)) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		return undefined;
	}
	const normalized = JSON.stringify(parsed, null, 2);
	if (normalized === undefined) return undefined;
	return outputLines(normalized)
		.filter((line) => !/^[\s{}\[\],]*$/.test(line))
		.slice(0, PREVIEW_LINE_LIMIT)
		.join("\n");
}

export function extractTextContent(result: AgentToolResult<unknown>): string {
	return result.content
		.flatMap((content) => (content.type === "text" ? [content.text] : []))
		.join("\n");
}

// The moved bodies read the sanitizer under the name quiet-tools gave it.
const safeText = sanitizeTerminalText;

export function sanitizeValue(value: unknown): unknown {
	if (typeof value === "string") return safeText(value);
	return value;
}

function isEmptyResultMessage(toolName: QuietToolName, text: string): boolean {
	const normalized = text.trim();
	return EMPTY_RESULT_MESSAGES[toolName]?.some((message) => normalized === message) ?? false;
}

function grepMatchCount(text: string, args: Record<string, unknown> | undefined): number {
	const context = args?.context;
	if (typeof context !== "number" || context <= 0) return countNonEmptyLines(text);
	return outputLines(text).filter((line) => /^\s*.+:\d+:\s?/.test(line)).length;
}

function isGitCommand(args: Record<string, unknown> | undefined): boolean {
	const command = typeof args?.command === "string" ? args.command.trim() : "";
	return /^(?:env\s+\S+=\S+\s+|command\s+|\w+=\S+\s+)*git(?:\s|$)/.test(command);
}

interface ToolResultFormatOptions {
	expanded: boolean;
	isError?: boolean;
	args?: Record<string, unknown>;
}

function detailsRecord(result: AgentToolResult<unknown>): Record<string, unknown> {
	const details = sanitizeValue(result.details);
	return details && typeof details === "object" && !Array.isArray(details)
		? details as Record<string, unknown>
		: {};
}

function diffStats(diff: string): { additions: number; removals: number } {
	let additions = 0;
	let removals = 0;
	for (const line of diff.split("\n")) {
		if (line.startsWith("+") && !line.startsWith("+++")) additions++;
		if (line.startsWith("-") && !line.startsWith("---")) removals++;
	}
	return { additions, removals };
}

function editSummary(result: AgentToolResult<unknown>): string {
	const diff = detailsRecord(result).diff;
	if (typeof diff === "string") {
		const stats = diffStats(diff);
		return `✓ +${stats.additions} / -${stats.removals}`;
	}
	return "✓ applied";
}

function writeSummary(text: string): string {
	const bytes = text.match(/(?:Successfully )?wrote\s+(\d+)\s+bytes/i)?.[1];
	return `✓ ${bytes ? `wrote ${bytes} bytes` : "written"}`;
}

function expandedResultText(toolName: QuietToolName, result: AgentToolResult<unknown>, text: string): string {
	if (toolName === "edit") {
		const diff = detailsRecord(result).diff;
		if (typeof diff === "string") return safeText(diff);
	}
	return text;
}

export function formatToolResultOutput(
	toolName: QuietToolName,
	result: AgentToolResult<unknown>,
	{ expanded, isError = false, args }: ToolResultFormatOptions,
): string {
	const text = safeText(extractTextContent(result));
	if (expanded) {
		// Write results only acknowledge the operation; the body lives in the call args.
		const detail = toolName === "write" && !isError && typeof args?.content === "string" && args.content.length > 0
			? safeText(args.content)
			: expandedResultText(toolName, result, text);
		return detail ? `\n${detail}` : "";
	}
	if (isError) {
		const tail = lastMeaningfulOutputLines(text, PREVIEW_LINE_LIMIT);
		return tail ? `\n${tail}` : "";
	}
	const summaryLabel = COLLAPSED_COUNT_LABELS[toolName];
	if (summaryLabel) {
		if (isEmptyResultMessage(toolName, text)) return "";
		const count = toolName === "grep" ? grepMatchCount(text, args) : countNonEmptyLines(text);
		return count > 0 ? ` → ${count} ${summaryLabel}` : "";
	}
	if (toolName === "bash" && isGitCommand(args)) {
		const tail = tailLines(text, COLLAPSED_TAIL_LINE_LIMIT);
		return tail ? `\n${tail}` : "";
	}
	if (toolName === "read") {
		const head = firstLines(text, PREVIEW_LINE_LIMIT);
		return head ? `\n${head}` : "";
	}
	if (toolName === "bash") {
		const preview = semanticJsonPreview(text);
		const tail = preview ?? lastOutputLines(text, PREVIEW_LINE_LIMIT);
		return tail ? `\n${tail}` : "";
	}
	if (toolName === "edit") return `\n${editSummary(result)}`;
	if (toolName === "write") return `\n${writeSummary(text)}`;
	return "";
}

function shouldRenderPreviewTail(
	toolName: QuietToolName,
	text: string,
	isError: boolean,
	args: Record<string, unknown> | undefined,
): boolean {
	if (isError) return true;
	if (toolName !== "bash") return false;
	return isGitCommand(args) || semanticJsonPreview(text) === undefined;
}

function partialLabel(toolName: QuietToolName, text: string): string {
	const lineCount = countNonEmptyLines(text);
	return lineCount === 0
		? `… ${toolName}`
		: `… ${toolName} · ${lineCount} ${lineCount === 1 ? "line" : "lines"}`;
}

/** One painted block of a bounded body: its first (or, with `tail`, last) `rows` wrapped rows are shown. */
export interface QuietResultSection {
	text: string;
	rows: number;
	tail?: boolean;
}

/**
 * A quiet card's body below its heading: either one painted text shown whole
 * (an expanded result, or "" for no rows), or bounded sections, each cut to
 * its row budget after wrapping to the card's content columns.
 */
export type QuietResultBody = { text: string } | { sections: QuietResultSection[] };

export interface QuietResultOptions {
	expanded: boolean;
	isError: boolean;
	isPartial: boolean;
	args?: Record<string, unknown>;
}

/** The body a quiet card draws for `result`; the caller wraps it to its content columns and frames it. */
export function quietResultBody(toolName: QuietToolName, result: AgentToolResult<unknown>, { expanded, isError, isPartial, args }: QuietResultOptions, theme: QuietResultTheme): QuietResultBody {
	const text = safeText(extractTextContent(result));
	// Under the minimal Card content preference, every quiet tool draws
	// the command alone while collapsed; the expand key still reveals
	// the full result. Failures keep their bounded error tail so a red
	// card always says why. The default preference keeps the previews.
	if (COMMAND_ONLY_TOOLS.has(toolName) && !expanded && !isError && cardContent() === CARD_CONTENT.MINIMAL) return { text: "" };
	if (isPartial) {
		if (expanded) return { text: `${theme.fg("warning", partialLabel(toolName, text))}\n${theme.fg("muted", text)}` };
		const visible = lastOutputLines(text, PREVIEW_LINE_LIMIT);
		return { sections: [
			{ text: theme.fg("warning", partialLabel(toolName, text)), rows: 1 },
			...(visible ? [{ text: theme.fg("muted", visible), rows: PREVIEW_LINE_LIMIT, tail: true }] : []),
		] };
	}
	let output = formatToolResultOutput(toolName, result, { expanded, isError, args });
	// Counts alone hide the result: retain their useful totals alongside actual rows.
	if (!expanded && !isError && output && COLLAPSED_COUNT_LABELS[toolName]) {
		output += `\n${firstLines(text, PREVIEW_LINE_LIMIT - 1)}`;
	}
	if (!expanded && !isError && toolName === "edit") {
		const diff = detailsRecord(result).diff;
		if (typeof diff === "string") output += `\n${firstLines(safeText(diff).split("\n").filter((line) => /^[+-]/.test(line)).join("\n"), PREVIEW_LINE_LIMIT - 1)}`;
	}
	const color = isError ? "error" : expanded ? "toolOutput" : "muted";
	if (expanded) return { text: output ? theme.fg(color, output.replace(/^\n/, "")) : "" };
	if (output) {
		const tail = shouldRenderPreviewTail(toolName, text, isError, args);
		return { sections: [{ text: theme.fg(color, output.replace(/^\n/, "")), rows: PREVIEW_LINE_LIMIT, tail }] };
	}
	// The card top rule carries the expand key, so an empty result only closes the frame.
	return { text: "" };
}
