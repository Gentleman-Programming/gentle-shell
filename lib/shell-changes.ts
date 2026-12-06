import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

// Gentle Shell changes: the working tree against HEAD, new files included.
// Git is the source of truth; this module turns raw `git diff --numstat` and
// `git status --porcelain -z` output into a model and renders the widget.

export const CHANGE_STATUS = {
	MODIFIED: "modified",
	ADDED: "added",
	DELETED: "deleted",
	RENAMED: "renamed",
	UNTRACKED: "untracked",
} as const;

export type ChangeStatus = (typeof CHANGE_STATUS)[keyof typeof CHANGE_STATUS];

export interface ChangedFile {
	path: string;
	added: number;
	deleted: number;
	status: ChangeStatus;
	countsUnavailable?: string;
	diffRevision?: string;
}

export interface ChangesModel {
	files: ChangedFile[];
	added: number;
	deleted: number;
	/** Stored once per model build; the footer memo reads it every keystroke. */
	digest?: string;
	/** Verified line totals for the Git card; other Changes consumers keep their legacy totals. */
	gitCounts?: GitLineCounts;
}

interface GitLineCounts {
	added: number;
	deleted: number;
	missing: number;
}

export interface ChangesSnapshot {
	numstat: string;
	porcelain: string;
}

export interface ChangesTheme {
	fg(color: string, text: string): string;
}

interface NumstatEntry {
	path: string;
	added: number;
	deleted: number;
}

export const CHANGES_COMMAND = "/gentle:changes";
// Changes never caps the file inventory. Past either per-file diff limit the
// panel shows DIFF_TOO_LARGE instead of buffering and coloring that diff.
export const DIFF_MAX_BYTES = 1024 * 1024;
export const DIFF_MAX_LINES = 20_000;
export const DIFF_TOO_LARGE = "Diff too large — press o to open in editor.";
const WIDGET_GLYPH = "✎";
const STATUS_BY_CODE: Record<string, ChangeStatus> = {
	A: CHANGE_STATUS.ADDED,
	D: CHANGE_STATUS.DELETED,
	R: CHANGE_STATUS.RENAMED,
	C: CHANGE_STATUS.ADDED,
	"?": CHANGE_STATUS.UNTRACKED,
};
const RENAME_BRACES = /\{([^{}]*) => ([^{}]*)\}/g;
const HAS_RENAME_BRACES = /\{[^{}]* => [^{}]*\}/;
const RENAME_ARROW = " => ";

export function emptyChanges(): ChangesModel {
	return { files: [], added: 0, deleted: 0, digest: EMPTY_CHANGES_DIGEST };
}

function renamedPath(path: string): string {
	if (HAS_RENAME_BRACES.test(path)) return path.replace(RENAME_BRACES, "$2").replace(/\/\//g, "/");
	const arrow = path.indexOf(RENAME_ARROW);
	return arrow === -1 ? path : path.slice(arrow + RENAME_ARROW.length);
}

function count(value: string): number {
	const parsed = Number.parseInt(value, 10);
	return Number.isFinite(parsed) ? parsed : 0;
}

export function parseNumstat(text: string): NumstatEntry[] {
	return readNumstat(text);
}

const QUOTED_GIT_PATH = '"(?:[^"\\\\]|\\\\.)*"';
const QUOTED_RENAME_TARGET = new RegExp(`^(?:${QUOTED_GIT_PATH}|[^"].*) => (${QUOTED_GIT_PATH})$`);
const QUOTED_RENAME_SOURCE = new RegExp(`^${QUOTED_GIT_PATH} => (.*)$`);
const GIT_PATH_ESCAPE: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 };

// --numstat uses C-quoted paths by default; porcelain -z uses raw UTF-8.
// Decode only for GIT summary evidence, leaving the legacy numeric model alone.
function numstatEvidencePath(path: string): string {
	if (!path.includes('"')) return renamedPath(path);
	const target = QUOTED_RENAME_TARGET.exec(path)?.[1] ?? QUOTED_RENAME_SOURCE.exec(path)?.[1] ?? path;
	if (!target.startsWith('"') || !target.endsWith('"')) return renamedPath(target);
	const chunks = [...target.slice(1, -1).matchAll(/\\([0-7]{3}|[abtnvfr"\\])|[^\\]+/g)];
	return Buffer.concat(chunks.map(([text, escape]) => escape === undefined ? Buffer.from(text)
		: Buffer.from([escape.length === 3 ? Number.parseInt(escape, 8) : GIT_PATH_ESCAPE[escape]]))).toString();
}

type NumericCounts = Pick<ChangedFile, "added" | "deleted">;
type CountEvidence = Map<ChangedFile, NumericCounts>;

function readNumstat(text: string, countedPaths?: Map<string, NumericCounts>): NumstatEntry[] {
	const entries: NumstatEntry[] = [];
	for (const line of text.split("\n")) {
		const [added, deleted, ...rest] = line.split("\t");
		if (added === undefined || deleted === undefined || rest.length === 0) continue;
		const raw = rest.join("\t");
		const numbers = { added: count(added), deleted: count(deleted) };
		if (countedPaths && /^\d+$/.test(added) && /^\d+$/.test(deleted)) countedPaths.set(numstatEvidencePath(raw), numbers);
		entries.push({ path: renamedPath(raw), ...numbers });
	}
	return entries;
}

export function parsePorcelain(text: string): Map<string, ChangeStatus> {
	const statuses = new Map<string, ChangeStatus>();
	const records = text.split("\0").filter((record) => record.length > 0);
	for (let index = 0; index < records.length; index += 1) {
		const record = records[index];
		const code = record.slice(0, 2);
		const path = record.slice(3);
		// A trailing "/" is Git's own marker for an embedded repository (a
		// nested .git directory, e.g. an inner repo inside an outer one) or an
		// excluded directory -- never an individual file. Even with
		// --untracked-files=all, Git reports these as one directory-shaped line
		// instead of expanding into files, so keeping it would show a phantom
		// changed "file" on whatever ancestor repository contains the nested one.
		if (!path.endsWith("/")) statuses.set(path, STATUS_BY_CODE[code[0]] ?? STATUS_BY_CODE[code[1]] ?? CHANGE_STATUS.MODIFIED);
		if (code[0] === "R" || code[0] === "C") index += 1;
	}
	return statuses;
}

export function snapshotChanges(snapshot: ChangesSnapshot): ChangedFile[] {
	return inventoryChanges(snapshot);
}

function inventoryChanges(snapshot: ChangesSnapshot, known?: CountEvidence, numstatValid = true): ChangedFile[] {
	const countedPaths = known && numstatValid ? new Map<string, NumericCounts>() : undefined;
	const counts = new Map(readNumstat(snapshot.numstat, countedPaths).map((entry) => [entry.path, entry]));
	const files: ChangedFile[] = [];
	for (const [path, status] of parsePorcelain(snapshot.porcelain)) {
		// Dependency backups are local artifacts; tracked files remain visible.
		if (status === CHANGE_STATUS.UNTRACKED && /(?:^|\/)node_modules\.backup-[^/]+\//.test(path)) continue;
		const entry = counts.get(path);
		const file = { path, added: entry?.added ?? 0, deleted: entry?.deleted ?? 0, status };
		files.push(file);
		const verified = status === CHANGE_STATUS.UNTRACKED ? undefined : countedPaths?.get(path);
		if (verified) known?.set(file, verified);
	}
	return files;
}

export function changesModel(changed: ChangedFile[]): ChangesModel {
	const files = [...changed].sort((a, b) => a.path.localeCompare(b.path));
	return {
		files,
		added: files.reduce((total, file) => total + file.added, 0),
		deleted: files.reduce((total, file) => total + file.deleted, 0),
		digest: changesDigest({ files, added: 0, deleted: 0 }),
	};
}

function gitLineCounts(files: ChangedFile[], known: CountEvidence): GitLineCounts {
	const result = { added: 0, deleted: 0, missing: 0 };
	for (const file of files) {
		const counts = known.get(file);
		if (counts) {
			result.added += counts.added;
			result.deleted += counts.deleted;
		} else result.missing++;
	}
	return result;
}

// The footer Status memo asks "did any change move?" on every keystroke, so
// the answer must be O(1) to read: the model stores this digest once per
// build (changesModel/emptyChanges) and consumers read the stored field.
// It is a 64-bit FNV-1a roll over every per-file tuple the renderer consumes
// (path, status, counts, diffRevision, countsUnavailable), so counts alone
// cannot miss a same-count edit. A hash collision could only skip one
// refresh until the next change moves the digest again -- it never renders a
// wrong picture -- but it is a probabilistic signal, not an exact one.
function fnv1a(hash: number, text: string): number {
	for (let index = 0; index < text.length; index += 1) {
		hash ^= text.charCodeAt(index);
		hash = Math.imul(hash, 0x01000193);
	}
	return hash >>> 0;
}

const FNV_OFFSET_BASIS = 0x811c9dc5;
const SECOND_SEED = 0x811c9dc5 ^ 0x9e3779b9;

export function changesDigest(model: ChangesModel): string {
	let first = FNV_OFFSET_BASIS;
	let second = SECOND_SEED;
	for (const file of model.files) {
		const tuple = `\u0000${file.path}\u0000${file.status}\u0000${file.added}\u0000${file.deleted}\u0000${file.diffRevision ?? ""}\u0000${file.countsUnavailable ?? ""}`;
		first = fnv1a(first, tuple);
		second = fnv1a(second, tuple);
	}
	return `${first.toString(16).padStart(8, "0")}${second.toString(16).padStart(8, "0")}`;
}

const EMPTY_CHANGES_DIGEST = changesDigest({ files: [], added: 0, deleted: 0 });

export function changesSummary(model: ChangesModel): string {
	const noun = model.files.length === 1 ? "file" : "files";
	return `${model.files.length} ${noun} · +${model.added} −${model.deleted}${model.files.some(file => file.countsUnavailable) ? " · partial counts" : ""}`;
}

// One line: summary, the files joined by dots, and the command pushed to
// the right edge. The file list goes first when the terminal is narrow.
// The idle widget exists only while files are tracked. An unborn root (no
// commits yet) is silence here: /gentle:changes explains the state on demand,
// where the message has room and context.
//
// Both surfaces that paint it (the sidebar part and the below-input header
// row) re-render every frame, so the paint is memoized per digest, width and
// theme identity -- one stored frame, like CodemodeCard's cachedFrame. The
// digest already rolls up every per-file detail the paint consumes (path,
// status, counts, diffRevision, countsUnavailable), so a digest hit skips the
// per-file join entirely; a digest-less (hand-built) model never caches, and
// a new theme object repaints.
type WidgetFrame = { digest: string; width: number; theme: ChangesTheme; lines: string[] };
let widgetFrame: WidgetFrame | undefined;

export function renderChangesWidget(model: ChangesModel, theme: ChangesTheme, width: number): string[] {
	if (model.files.length === 0) return [];
	if (model.digest !== undefined && widgetFrame?.digest === model.digest && widgetFrame.width === width && widgetFrame.theme === theme) return widgetFrame.lines;
	const noun = model.files.length === 1 ? "file" : "files";
	const dot = theme.fg("muted", "·");
	const head = `${theme.fg("accent", WIDGET_GLYPH)} ${theme.fg("text", `${model.files.length} ${noun}`)} ${dot} ${theme.fg("success", `+${model.added}`)} ${theme.fg("error", `−${model.deleted}`)}${model.files.some(file => file.countsUnavailable) ? " · partial counts" : ""}`;
	const hint = theme.fg("dim", CHANGES_COMMAND);
	const list = model.files.map((file) => theme.fg("muted", file.path)).join(` ${dot} `);
	const left = `${head} ${dot} ${list}`;
	let lines: string[];
	const gap = width - visibleWidth(left) - visibleWidth(hint);
	if (gap >= 2) lines = [`${left}${" ".repeat(gap)}${hint}`];
	else {
		const headGap = width - visibleWidth(head) - visibleWidth(hint);
		lines = headGap >= 2 ? [`${head}${" ".repeat(headGap)}${hint}`] : [truncateToWidth(head, width, "…")];
	}
	if (model.digest === undefined) return lines;
	widgetFrame = { digest: model.digest, width, theme, lines };
	return lines;
}

export interface GitResult {
	stdout: string;
	code: number;
	/** The runner stopped reading at its output bound; stdout is partial. */
	truncated?: boolean;
	/** The Git deadline elapsed; stdout is diagnostic output, not a complete result. */
	timedOut?: boolean;
	/** Git could not be run at all (a closed or unusable reader); nothing was answered. */
	unavailable?: boolean;
}

export type GitRunner = (args: string[]) => Promise<GitResult>;
export type LineCounter = (path: string) => Promise<number>;
/** Unlike the legacy line counter, undefined means no confirmed textual count. */
export type GitLineCounter = (path: string) => Promise<number | undefined>;
/** Enriches all roots' untracked inventories under one shared scan budget. */
export type UntrackedLineScan = (inventories: readonly { root: string; files: ChangedFile[] }[], known?: Set<ChangedFile>) => Promise<void>;
export interface UntrackedLineCounts {
	beginScan(): UntrackedLineScan;
	retainRoots(roots: ReadonlySet<string>): void;
	close?(): Promise<void>;
}
/** A cheap content identity (e.g. size and mtime) so same-count edits refresh their diff. */
export type FileRevision = (path: string) => Promise<string | undefined>;

export interface WorktreeChanges {
	root: string;
	branch?: string;
	model: ChangesModel;
}

/** A one-shot result for the selected GIT root, requested only at turn end. */
export type RootChangesCapture = {
	root: string;
	maxBytes: number;
	resolve(model: ChangesModel | undefined): void;
};

// -z avoids Git's quoting of paths containing whitespace or newlines.
export function parseWorktrees(text: string): Array<{ root: string; branch?: string }> {
	return text.split("\0\0").flatMap((record) => {
		const fields = record.split("\0");
		const root = fields.find((field) => field.startsWith("worktree "))?.slice(9);
		if (!root || fields.some((field) => field === "bare" || field.startsWith("prunable"))) return [];
		const branch = fields.find((field) => field.startsWith("branch "))?.slice(7).replace(/^refs\/heads\//, "");
		return [branch ? { root, branch } : { root }];
	});
}

// A root the view shows as-is when its own HEAD could not be determined at
// all -- distinct from "detached", which means git answered and there really
// is no branch. Exported so callers and tests share one literal.
export const UNKNOWN_BRANCH = "unknown";

// Resolve a foreign clone's own HEAD directly instead of assuming "detached":
// a real branch name, "no commits yet" for an unborn branch (a branch ref
// that exists but has no commit), or undefined for a genuine detached HEAD
// (the caller falls back to "detached" in that case). A GitRunner that
// cannot even ask -- it rejects, e.g. because the root was removed or git
// itself is unavailable -- rejects here too, on purpose: that is a real
// failure to distinguish from git successfully reporting "no branch", and
// callers must not fold the two into the same undefined result.
export async function foreignRootBranch(git: GitRunner): Promise<string | undefined> {
	const symbolic = await git(["symbolic-ref", "--quiet", "--short", "HEAD"]);
	const branch = symbolic.code === 0 ? symbolic.stdout.trim() : "";
	if (!branch) return undefined;
	const verified = await git(["rev-parse", "--verify", "-q", "HEAD"]);
	return verified.code === 0 ? branch : "no commits yet";
}

// A root whose HEAD is unborn (no commits yet) has no baseline: `git diff
// HEAD` is meaningless and `git status` reports every file as untracked.
// Worktree-holder folders -- repositories that exist only to parent linked
// worktrees -- look exactly like this, and scanning them floods Changes with
// thousands of phantom untracked files (the whole holder's contents). One
// cheap verify answers "is there anything to diff against" before a scan.
const HEAD_EXISTS_ARGS = ["rev-parse", "--verify", "-q", "HEAD"];

function incompleteGitRead(result: GitResult | undefined) {
	return result?.unavailable ? "unavailable" : result?.timedOut ? "timeout" : result?.truncated ? "truncated" : undefined;
}

function gitReadFailure(result: GitResult) {
	return incompleteGitRead(result) ?? (result.code !== 0 ? "failed" : undefined);
}

// /gentle:changes: one group per registered root holding its working tree
// against HEAD. A root whose Git fails (timed out, rejected) has no group but
// is listed in failedRoots: a failed scan is never reported as a clean root.
// A root with no commits has no group either, listed in unbornRoots: there is
// nothing to track yet, and the bar says so instead of scanning the holder.
export class WorktreeChangesTracker {
	worktrees: WorktreeChanges[] = [];
	failedRoots: string[] = [];
	/** Registered roots whose HEAD is unborn: skipped, never scanned. */
	unbornRoots: string[] = [];
	scannedRootCount = 0;
	untrackedCountsPending = false;
	/** How many files still wait for their line count; the idle continuation stops when it stops moving. */
	untrackedCountsPendingFiles = 0;
	private failureReasons = new Map<string, string>();
	private inFlight: Promise<ChangesModel> | undefined;
	private readonly discover: GitRunner;
	private readonly gitForRoot: (root: string) => GitRunner;
	private readonly linesForRoot: (root: string) => LineCounter;
	private readonly registeredRoots: () => readonly string[];
	private readonly revisionForRoot: (root: string) => FileRevision | undefined;
	private readonly untrackedLines: UntrackedLineCounts | undefined;

	constructor(discover: GitRunner, gitForRoot: (root: string) => GitRunner, linesForRoot: (root: string) => LineCounter = () => noLines, registeredRoots: () => readonly string[] = () => [], revisionForRoot: (root: string) => FileRevision | undefined = () => undefined, untrackedLines?: UntrackedLineCounts) {
		this.discover = discover;
		this.gitForRoot = gitForRoot;
		this.linesForRoot = linesForRoot;
		this.registeredRoots = registeredRoots;
		this.revisionForRoot = revisionForRoot;
		this.untrackedLines = untrackedLines;
	}

	/** Diagnostic reason for each failed root in the last completed scan. */
	get failedRootReasons(): ReadonlyMap<string, string> {
		return this.failureReasons;
	}

	private modelOf: WorktreeChanges[] | undefined;
	private combined: ChangesModel = emptyChanges();

	// Footers read this every frame; rebuild only when a scan replaced the trees.
	get model(): ChangesModel {
		if (this.modelOf !== this.worktrees) {
			this.modelOf = this.worktrees;
			this.combined = this.worktrees.length === 1 ? this.worktrees[0].model : changesModel(this.worktrees.flatMap((tree) => tree.model.files.map((file) => ({
				...file,
				path: `${tree.root}/${file.path}`,
			}))));
		}
		return this.combined;
	}

	async start(): Promise<void> {
		await this.refresh();
	}

	/** Flush completed count snapshots; a closing session does not wait on repository IO. */
	closeUntrackedCounts(): Promise<void> | undefined {
		return this.untrackedLines?.close?.();
	}

	async refresh(rootCapture?: RootChangesCapture): Promise<ChangesModel> {
		// MAIN coalesces polls, but a new turn must not borrow an older capture.
		if (this.inFlight) {
			rootCapture?.resolve(undefined);
			return this.inFlight;
		}
		try {
			this.inFlight = this.capture(this.untrackedLines?.beginScan(), rootCapture);
			return await this.inFlight;
		} catch (error) {
			rootCapture?.resolve(undefined);
			throw error;
		} finally {
			this.inFlight = undefined;
		}
	}

	private async capture(scanUntracked?: UntrackedLineScan, rootCapture?: RootChangesCapture): Promise<ChangesModel> {
		// Discovery labels registered roots; it never grants visibility to siblings.
		const roots = new Set(this.registeredRoots());
		if (rootCapture && !roots.has(rootCapture.root)) {
			rootCapture.resolve(undefined);
			rootCapture = undefined;
		}
		this.untrackedLines?.retainRoots(roots);
		// No root to scan means no Git at all, not even branch discovery.
		if (roots.size === 0) {
			this.worktrees = [];
			this.failedRoots = [];
			this.failureReasons = new Map();
			this.scannedRootCount = 0;
			this.untrackedCountsPending = false;
			this.untrackedCountsPendingFiles = 0;
			return this.model;
		}
		const result = await this.discover(["worktree", "list", "--porcelain", "-z"]).catch(() => ({ code: 128, stdout: "" }));
		const metadata = new Map((result.code === 0 ? parseWorktrees(result.stdout) : []).map((tree) => [tree.root, tree]));
		// Roots scan in parallel so one slow root does not delay the others.
		const failed = new Map<string, string>();
		const unborn: string[] = [];
		const knownCounts: CountEvidence | undefined = rootCapture ? new Map() : undefined;
		const scanned = await Promise.all([...roots].map(async (root) => {
			const known = metadata.get(root);
			const fail = (reason: string) => { failed.set(root, reason); return undefined; };
			try {
				// Only an answered "no" means unborn: a rejected verify cannot tell
				// unborn from broken Git, so the scan below still decides.
				const head = await this.gitForRoot(root)(HEAD_EXISTS_ARGS).catch(() => undefined);
				const headFailure = incompleteGitRead(head);
				if (headFailure) return fail(`head-${headFailure}`);
				if (head && head.code !== 0) {
					unborn.push(root);
					return undefined;
				}
				const [numstat, porcelain] = await readChangesGit(this.gitForRoot(root));
				const statusFailure = gitReadFailure(porcelain);
				if (statusFailure) return fail(`status-${statusFailure}`);
				// As before this change, a numstat that answered badly does not hide the
				// root: status is the inventory, so its files stay listed and only the
				// counts numstat would have given are missing.
				const files = await captureChangesFiles({ numstat: numstat.stdout, porcelain: porcelain.stdout }, this.linesForRoot(root), this.revisionForRoot(root), scanUntracked !== undefined,
					root === rootCapture?.root ? knownCounts : undefined, !gitReadFailure(numstat));
				// A root missing from this discovery scan belongs to a different Git
				// clone entirely (e.g. an inner repository nested inside an outer
				// one) -- worktree list can never describe a foreign clone, so ask
				// it directly instead of defaulting to "detached". A root the scan
				// DID describe is trusted as-is: its own "detached" marker (or lack
				// of a branch) is already accurate for that clone. The direct ask
				// can fail on its own (root gone, git unavailable) without the
				// change scan above failing -- that must label the root
				// UNKNOWN_BRANCH, not drop real, already-captured changes.
				const branch = files.length ? (known ? known.branch : await foreignRootBranch(this.gitForRoot(root)).catch(() => UNKNOWN_BRANCH)) : undefined;
				const compatibleGit = rootCapture?.root === root && head?.code === 0 && !gitReadFailure(numstat)
					&& Buffer.byteLength(numstat.stdout) <= rootCapture.maxBytes
					&& Buffer.byteLength(porcelain.stdout) <= rootCapture.maxBytes;
				return { root, branch, files, compatibleGit };
			} catch (error) {
				// A root the caller stops registering mid-scan (e.g. a removed
				// worktree) triggers the rescan below without it, not a failure.
				// A short code, never the message: messages can carry local paths.
				const code = (error as { code?: unknown } | undefined)?.code;
				const name = typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code) ? code : error instanceof Error ? error.name : "unknown";
				return fail(`exception: ${name}`);
			}
		}));
		const inventories = scanned.filter((tree) => tree !== undefined);
		const knownUntracked = knownCounts ? new Set<ChangedFile>() : undefined;
		await scanUntracked?.(inventories, knownUntracked);
		if (knownUntracked) for (const file of knownUntracked) knownCounts?.set(file, file);
		const latest = new Set(this.registeredRoots());
		// A root admitted during status must not wait for a later poll (which may
		// be disabled). Ordinary overlapping polls still share exactly one scan.
		if (latest.size !== roots.size || [...latest].some((root) => !roots.has(root))) return this.capture(scanUntracked, rootCapture);
		const trees: WorktreeChanges[] = inventories.filter(({ files }) => files.length > 0).map(({ root, branch, files }) => ({
			root, ...(branch ? { branch } : {}), model: changesModel(files),
		}));
		this.worktrees = trees;
		this.failedRoots = [...failed.keys()];
		this.failureReasons = failed;
		this.unbornRoots = unborn;
		this.scannedRootCount = roots.size;
		this.untrackedCountsPendingFiles = scanUntracked === undefined ? 0 : trees.reduce((sum, tree) => sum + tree.model.files.reduce((n, file) => n + (file.countsUnavailable ? 1 : 0), 0), 0);
		this.untrackedCountsPending = this.untrackedCountsPendingFiles > 0;
		if (rootCapture) {
			// The batch uses the same untracked reader as GIT, but may defer
			// counts under its shared budget. Check only after enrichment.
			const captured = inventories.find(tree => tree.compatibleGit);
			const complete = captured?.files.every(file => !file.countsUnavailable
				&& (file.status !== CHANGE_STATUS.UNTRACKED || scanUntracked !== undefined));
			rootCapture.resolve(complete && captured && knownCounts ? {
				...(trees.find(tree => tree.root === rootCapture.root)?.model ?? emptyChanges()),
				gitCounts: gitLineCounts(captured.files, knownCounts),
			} : undefined);
		}
		return this.model;
	}
}

const noLines: LineCounter = async () => 0;

// Per-file line counts and revision lookups are file IO: a large change set
// runs this many files at a time instead of one by one or all at once.
export const FILE_WORK_CONCURRENCY = 8;

export async function eachLimited<T>(items: readonly T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
	let next = 0;
	const worker = async () => {
		while (next < items.length) await work(items[next++]);
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

const NUMSTAT_ARGS = ["diff", "--numstat", "HEAD"];
const PORCELAIN_ARGS = ["status", "--porcelain=v1", "--untracked-files=all", "-z"];

function readChangesGit(git: GitRunner) {
	return Promise.all([git(NUMSTAT_ARGS), git(PORCELAIN_ARGS)]);
}

async function captureChangesFiles(snapshot: ChangesSnapshot, countLines: GitLineCounter, revision: FileRevision | undefined, deferUntracked = false, known?: CountEvidence, numstatValid = true): Promise<ChangedFile[]> {
	const files = inventoryChanges(snapshot, known, numstatValid);
	// The batched inventory counter obtains untracked revisions from lstat.
	await eachLimited(deferUntracked ? files.filter((file) => file.status !== CHANGE_STATUS.UNTRACKED) : files, FILE_WORK_CONCURRENCY, async (file) => {
		const [added, fileRevision] = await Promise.all([
			file.status === CHANGE_STATUS.UNTRACKED ? countLines(file.path).catch(() => undefined) : undefined,
			revision?.(file.path).catch(() => undefined),
		]);
		if (file.status === CHANGE_STATUS.UNTRACKED) {
			file.added = added ?? 0;
			if (added !== undefined) known?.set(file, file);
		}
		if (fileRevision) file.diffRevision = fileRevision;
	});
	return files;
}

// Tracks working-tree changes. Concurrent refreshes coalesce: one git
// round-trip runs at a time and a refresh requested meanwhile triggers
// exactly one more.
export class ChangesTracker {
	private readonly git: GitRunner;
	private readonly countLines: GitLineCounter;
	private readonly revision: FileRevision | undefined;
	private readonly reportGitCounts: boolean;
	private current: ChangesModel = emptyChanges();
	private available = false;
	private currentStatusRead = false;
	private inFlight: Promise<ChangesModel> | undefined;
	private queued = false;
	private adopted = 0;

	constructor(git: GitRunner, countLines: GitLineCounter = noLines, revision?: FileRevision, reportGitCounts = false) {
		this.git = git;
		this.countLines = countLines;
		this.revision = revision;
		this.reportGitCounts = reportGitCounts;
	}

	get model(): ChangesModel {
		return this.current;
	}

	/** The GIT card also marks a failed warm status read without dropping its inventory. */
	get statusRead(): boolean {
		return this.reportGitCounts ? this.currentStatusRead : this.available;
	}

	async start(): Promise<void> {
		const model = await this.capture();
		this.available = this.currentStatusRead = model !== undefined;
		this.current = model ?? emptyChanges();
	}

	async refresh(): Promise<ChangesModel> {
		if (!this.available) return this.current;
		if (this.inFlight) {
			this.queued = true;
			return this.inFlight;
		}
		this.inFlight = this.runRefresh();
		try {
			return await this.inFlight;
		} finally {
			this.inFlight = undefined;
		}
	}

	/** Use a compatible capture as last-good, superseding an older direct read. */
	adopt(model: ChangesModel): void {
		this.adopted++;
		this.available = this.currentStatusRead = true;
		this.current = model;
	}

	private async runRefresh(): Promise<ChangesModel> {
		do {
			this.queued = false;
			const adopted = this.adopted;
			let model: ChangesModel | undefined;
			try { model = await this.capture(); } catch (error) {
				if (!this.reportGitCounts) throw error;
			}
			if (adopted !== this.adopted) continue;
			this.currentStatusRead = model !== undefined;
			if (model) this.current = model;
		} while (this.queued);
		return this.current;
	}

	private async capture(): Promise<ChangesModel | undefined> {
		const [numstat, porcelain] = await readChangesGit(this.git);
		if (porcelain.code !== 0 || (this.reportGitCounts && gitReadFailure(porcelain))) return undefined;
		const known: CountEvidence | undefined = this.reportGitCounts ? new Map() : undefined;
		const numstatValid = !gitReadFailure(numstat);
		const files = await captureChangesFiles({ numstat: numstat.stdout, porcelain: porcelain.stdout }, this.countLines, this.revision, false, known, numstatValid);
		const model = changesModel(files);
		if (known) model.gitCounts = gitLineCounts(files, known);
		return model;
	}
}
