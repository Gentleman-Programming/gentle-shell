import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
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
const ORIGIN_MAIN_REF = "origin/main";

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

interface TreeSource {
	label: string;
	read(path: string): string | undefined;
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

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function readWorktreeFile(relativePath: string): string | undefined {
	const filePath = resolve(REPO_ROOT, relativePath);
	if (!isInsideRepo(filePath)) return undefined;
	try {
		if (!statSync(filePath).isFile()) return undefined;
		return readFileSync(filePath, "utf8");
	} catch {
		return undefined;
	}
}

function readRefFile(ref: string, relativePath: string): string | undefined {
	try {
		return execFileSync("git", ["show", `${ref}:${relativePath}`], {
			cwd: REPO_ROOT,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			maxBuffer: 64 * 1024 * 1024,
		});
	} catch {
		return undefined;
	}
}

function originMainAvailable(): boolean {
	try {
		execFileSync("git", ["rev-parse", "--verify", "--quiet", `${ORIGIN_MAIN_REF}^{commit}`], {
			cwd: REPO_ROOT,
			stdio: "ignore",
		});
		return true;
	} catch {
		return false;
	}
}

function containsCommandRegistration(sourceText: string, commandName: string): boolean {
	for (const match of sourceText.matchAll(/\bregister[A-Za-z0-9_]*(?:Command|Prompt|Tool)\(([^\n]*)/g)) {
		const callLine = match[0];
		if (callLine.includes(commandName)) return true;
		const template = match[1]?.match(/^\s*`([^`]*)`/);
		if (template) {
			const pattern = template[1]!.split(/\$\{[^}]*\}/).map(escapeRegExp).join(".*");
			if (new RegExp(`^${pattern}$`).test(commandName)) return true;
		}
		const identifier = match[1]?.match(/^\s*([A-Za-z_$][\w$]*)/);
		if (identifier) {
			const definition = new RegExp(`\\b(?:const|let|var)\\s+${escapeRegExp(identifier[1]!)}\\s*=\\s*["'\`]${escapeRegExp(commandName)}["'\`]`);
			if (definition.test(sourceText)) return true;
		}
	}
	return false;
}

function validateCitation(citation: Citation, source: TreeSource): void {
	const docRef = `${DOC_PATH}:${citation.docLine}`;
	const tree = ` (${source.label})`;
	const filePath = resolve(REPO_ROOT, citation.path);
	assert.ok(isInsideRepo(filePath), `${docRef}: cited source ${citation.path} resolves outside the repository${tree}`);
	const sourceText = source.read(citation.path);
	assert.ok(sourceText !== undefined, `${docRef}: cited source ${citation.path} does not exist or is not a file${tree}`);

	// Helper-file citations carry no line: existence is all the doc promises.
	if (citation.startLine === undefined) return;

	const sourceLines = sourceText.split(/\r?\n/);
	const lineCount = sourceLines.length;
	const citedRange = citation.endLine === citation.startLine ? `${citation.startLine}` : `${citation.startLine}-${citation.endLine}`;
	assert.ok(
		citation.startLine >= 1 && citation.startLine <= lineCount,
		`${docRef}: ${citation.path}:${citedRange} starts outside the file (${lineCount} lines)${tree}`,
	);
	assert.ok(
		citation.endLine !== undefined && citation.endLine >= citation.startLine && citation.endLine <= lineCount,
		`${docRef}: ${citation.path}:${citedRange} ends outside the file (${lineCount} lines)${tree}`,
	);

	const from = Math.max(1, citation.startLine - 3);
	const to = Math.min(lineCount, citation.endLine + 3);
	const windowText = sourceLines.slice(from - 1, to).join("\n");
	const hasRegistrationCall = REGISTRATION_CALL.test(windowText);
	const hasCommandRegistration = citation.commandName !== undefined && containsCommandRegistration(sourceText, citation.commandName);
	assert.ok(
		hasRegistrationCall || hasCommandRegistration,
		`${docRef}: ${citation.path}:${citedRange} has no registration call within ±3 lines` +
			`${citation.commandName === undefined ? "" : ` and no registration for "${citation.commandName}" anywhere in the file`}${tree}`,
	);
}

test("docs/commands.md source citations resolve to existing files and current call sites", () => {
	const doc = readFileSync(DOC_FILE, "utf8");
	const citations = extractCitations(doc);
	assert.ok(citations.length > 0, `${DOC_PATH}: no source citations were parsed`);
	for (const citation of citations) validateCitation(citation, { label: "worktree", read: readWorktreeFile });
	if (originMainAvailable()) {
		for (const citation of citations) {
			validateCitation(citation, { label: ORIGIN_MAIN_REF, read: (path) => readRefFile(ORIGIN_MAIN_REF, path) });
		}
	}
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
