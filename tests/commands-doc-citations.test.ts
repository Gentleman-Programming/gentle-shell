import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// docs/commands.md ties each command to its implementation through backticked
// source citations (`path:line`, or a helper file without a line). This guard
// keeps those citations honest so the command reference cannot silently drift
// away from the code after a refactor.

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DOC_PATH = "docs/commands.md";
const DOC_FILE = resolve(REPO_ROOT, DOC_PATH);

const SOURCE_CITATION = /`((?:extensions|lib|prompts)\/[A-Za-z0-9_.\-/]+\.(?:ts|tsx|mjs|js|md))(?::(\d+)(?:-(\d+))?)?`/g;
const COMMAND_HEADING = /`(\/[A-Za-z0-9:_-]+)`/;
// Helper wrappers such as registerBannerCommand(...) are registration call
// sites too; the documentation cites them directly for the startup banner.
const REGISTRATION_CALL = /\bregister[A-Za-z0-9_]*(?:Command|Prompt|Tool)\(/;
const STATED_COUNT = /Of these (\d+)/;
const INDEX_ROW = /^\|\s*(\d+)\s*\|\s*`(\/[^`]+)`\s*\|/gm;

interface Citation {
	path: string;
	startLine?: number;
	endLine?: number;
	docLine: number;
	commandName?: string;
}

function lineNumberAt(text: string, index: number): number {
	return text.slice(0, index).split(/\r?\n/).length;
}

function nearestCommandName(lines: string[], docLine: number): string | undefined {
	for (let i = docLine - 2; i >= 0; i -= 1) {
		const line = lines[i] ?? "";
		if (!/^#{1,6}\s/.test(line)) continue;
		const heading = line.match(COMMAND_HEADING);
		if (!heading) return undefined;
		return heading[1]!.replace(/^\//, "");
	}
	return undefined;
}

function extractCitations(text: string): Citation[] {
	const lines = text.split(/\r?\n/);
	const citations: Citation[] = [];
	for (const match of text.matchAll(SOURCE_CITATION)) {
		const docLine = lineNumberAt(text, match.index ?? 0);
		const startLine = match[2] === undefined ? undefined : Number(match[2]);
		const endLine = match[3] === undefined ? startLine : Number(match[3]);
		citations.push({
			path: match[1]!,
			startLine,
			endLine,
			docLine,
			commandName: nearestCommandName(lines, docLine),
		});
	}
	return citations;
}

function isInsideRepo(path: string): boolean {
	const rel = relative(REPO_ROOT, path);
	return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function validateCitation(citation: Citation): void {
	const docRef = `${DOC_PATH}:${citation.docLine}`;
	const filePath = resolve(REPO_ROOT, citation.path);
	assert.ok(isInsideRepo(filePath), `${docRef}: cited source ${citation.path} resolves outside the repository`);
	assert.ok(existsSync(filePath), `${docRef}: cited source ${citation.path} does not exist`);
	assert.ok(statSync(filePath).isFile(), `${docRef}: cited source ${citation.path} is not a file`);

	// Helper-file citations carry no line: existence is all the doc promises.
	if (citation.startLine === undefined) return;

	const sourceLines = readFileSync(filePath, "utf8").split(/\r?\n/);
	const lineCount = sourceLines.length;
	const citedRange = citation.endLine === citation.startLine ? `${citation.startLine}` : `${citation.startLine}-${citation.endLine}`;
	assert.ok(
		citation.startLine >= 1 && citation.startLine <= lineCount,
		`${docRef}: ${citation.path}:${citedRange} starts outside the file (${lineCount} lines)`,
	);
	assert.ok(
		citation.endLine !== undefined && citation.endLine >= citation.startLine && citation.endLine <= lineCount,
		`${docRef}: ${citation.path}:${citedRange} ends outside the file (${lineCount} lines)`,
	);

	const from = Math.max(1, citation.startLine - 3);
	const to = Math.min(lineCount, citation.endLine + 3);
	const windowText = sourceLines.slice(from - 1, to).join("\n");
	const hasRegistrationCall = REGISTRATION_CALL.test(windowText);
	const hasCommandName = citation.commandName !== undefined && windowText.includes(citation.commandName);
	assert.ok(
		hasRegistrationCall || hasCommandName,
		`${docRef}: ${citation.path}:${citedRange} has no registration call or command name` +
			`${citation.commandName === undefined ? "" : ` "${citation.commandName}"`} within ±3 lines`,
	);
}

test("docs/commands.md source citations resolve to existing files and current call sites", () => {
	const doc = readFileSync(DOC_FILE, "utf8");
	const citations = extractCitations(doc);
	assert.ok(citations.length > 0, `${DOC_PATH}: no source citations were parsed`);
	for (const citation of citations) validateCitation(citation);
});

test("docs/commands.md stated indexed command count matches its Command index rows", () => {
	const doc = readFileSync(DOC_FILE, "utf8");
	const stated = doc.match(STATED_COUNT);
	assert.ok(stated, `${DOC_PATH}: could not find the stated indexed command count ("Of these N")`);
	const indexStart = doc.indexOf("## Command index");
	const detailsStart = doc.indexOf("## Details");
	assert.ok(
		indexStart !== -1 && detailsStart > indexStart,
		`${DOC_PATH}: could not locate the Command index section`,
	);
	const rows = [...doc.slice(indexStart, detailsStart).matchAll(INDEX_ROW)];
	assert.ok(rows.length > 0, `${DOC_PATH}: could not find command rows in the Command index`);
	const statedCount = Number(stated[1]);
	assert.equal(
		rows.length,
		statedCount,
		`${DOC_PATH}: states ${statedCount} indexed commands but the Command index has ${rows.length} rows`,
	);
});
