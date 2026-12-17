import assert from "node:assert/strict";
import test from "node:test";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { visibleWidth } from "@earendil-works/pi-tui";
import {
	CHANGE_STATUS,
	ChangesTracker,
	FILE_WORK_CONCURRENCY,
	WorktreeChangesTracker,
	UNKNOWN_BRANCH,
	foreignRootBranch,
	parseWorktrees,
	changesSummary,
	changesDigest,
	emptyChanges,
	parseNumstat,
	parsePorcelain,
	renderChangesWidget,
	changesModel,
	snapshotChanges,
	type ChangedFile,
	type ChangesModel,
	type GitResult,
} from "../lib/shell-changes.ts";

// The changes view shows the working tree against HEAD, new files included,
// so a resumed session sees the same picture as a fresh one.

const plainTheme = {
	fg(_color: string, text: string) {
		return text;
	},
	bold(text: string) {
		return text;
	},
};

const taggedTheme = {
	fg(color: string, text: string) {
		return `<${color}>${text}</${color}>`;
	},
	bold(text: string) {
		return text;
	},
};

function file(path: string, added: number, deleted: number, status: ChangedFile["status"] = CHANGE_STATUS.MODIFIED): ChangedFile {
	return { path, added, deleted, status };
}

test("parseNumstat reads counts, treats binaries as zero, and resolves rename braces", () => {
	const parsed = parseNumstat("12\t3\tlib/a.ts\n-\t-\tassets/logo.png\n0\t0\tsrc/{old => new}/file.ts\n5\t1\told.ts => new.ts\n");
	assert.deepEqual(parsed, [
		{ path: "lib/a.ts", added: 12, deleted: 3 },
		{ path: "assets/logo.png", added: 0, deleted: 0 },
		{ path: "src/new/file.ts", added: 0, deleted: 0 },
		{ path: "new.ts", added: 5, deleted: 1 },
	]);
});

test("parsePorcelain reads NUL-separated status entries including renames and untracked files", () => {
	const raw = [" M lib/a.ts", "A  lib/b.ts", " D lib/c.ts", "?? notes.md", "R  new.ts", "old.ts", "MM lib/d.ts"].join("\0") + "\0";
	const parsed = parsePorcelain(raw);
	assert.deepEqual(
		[...parsed.entries()],
		[
			["lib/a.ts", CHANGE_STATUS.MODIFIED],
			["lib/b.ts", CHANGE_STATUS.ADDED],
			["lib/c.ts", CHANGE_STATUS.DELETED],
			["notes.md", CHANGE_STATUS.UNTRACKED],
			["new.ts", CHANGE_STATUS.RENAMED],
			["lib/d.ts", CHANGE_STATUS.MODIFIED],
		],
	);
});

test("parsePorcelain drops embedded-repository markers, never a real file", () => {
	// Git reports a nested .git directory (an embedded/foreign repository, the
	// live evidence's ~/work/NaN-builders inside ~/work) as one directory-shaped
	// "?? path/" line, never expanded into files, even with --untracked-files=all.
	// Treating that line as a changed file creates a phantom entry for whatever
	// ancestor repository happens to contain the nested one.
	const raw = ["?? NaN-builders/", "?? notes.md", " M lib/a.ts"].join("\0") + "\0";
	assert.deepEqual([...parsePorcelain(raw).entries()], [["notes.md", CHANGE_STATUS.UNTRACKED], ["lib/a.ts", CHANGE_STATUS.MODIFIED]]);
});

test("snapshotChanges merges status with counts and keeps untracked files without counts", () => {
	const files = snapshotChanges({
		numstat: "4\t2\tlib/a.ts\n",
		porcelain: " M lib/a.ts\0?? notes.md\0",
	});
	assert.deepEqual(files, [file("lib/a.ts", 4, 2), file("notes.md", 0, 0, CHANGE_STATUS.UNTRACKED)]);
});

test("changesModel sorts files by path and totals the counts", () => {
	const model = changesModel([file("lib/b.ts", 10, 0, CHANGE_STATUS.ADDED), file("lib/a.ts", 4, 2)]);
	assert.deepEqual(model.files, [file("lib/a.ts", 4, 2), file("lib/b.ts", 10, 0, CHANGE_STATUS.ADDED)]);
	assert.equal(model.added, 14);
	assert.equal(model.deleted, 2);
});

// The footer Status memo reads the changes digest on every keystroke, so the
// model stores it once per build and reading it never walks the file list.
// The digest hashes every per-file tuple the renderer consumes (path, status,
// counts, diffRevision, countsUnavailable); a 64-bit collision could only
// skip one refresh until the next change moves it again -- never render a
// wrong picture.
test("the changes digest is stored on the model and stays equal while nothing moves", () => {
	const files = [file("lib/a.ts", 4, 2), file("lib/b.ts", 10, 0, CHANGE_STATUS.ADDED)];
	const model = changesModel([...files]);
	assert.equal(Object.hasOwn(model, "digest"), true, "the digest is a stored field, not recomputed per read");
	assert.equal(model.digest, changesDigest(model), "the stored digest matches an independently computed one");
	assert.equal(changesModel([...files]).digest, model.digest, "an unchanged model rebuilds to the same digest");
	assert.equal(emptyChanges().digest, emptyChanges().digest, "the empty model carries a stable digest");
});

test("the changes digest moves with every per-file detail the renderer consumes", () => {
	const base = changesModel([file("lib/a.ts", 4, 2)]).digest;
	const digestFor = (files: ChangedFile[]) => changesModel(files).digest!;
	assert.notEqual(digestFor([file("lib/a.ts", 4, 2, CHANGE_STATUS.RENAMED)]), base, "a status change moves the digest even at equal counts");
	assert.notEqual(digestFor([file("lib/a.ts", 5, 2)]), base, "an added-count change moves the digest");
	assert.notEqual(digestFor([file("lib/a.ts", 4, 3)]), base, "a deleted-count change moves the digest");
	assert.notEqual(digestFor([file("lib/b.ts", 4, 2)]), base, "a path change moves the digest");
	const revised = file("lib/a.ts", 4, 2);
	revised.diffRevision = "abc123";
	assert.notEqual(digestFor([revised]), base, "a diffRevision change moves the digest");
	const partial = file("lib/a.ts", 4, 2);
	partial.countsUnavailable = "timeout";
	assert.notEqual(digestFor([partial]), base, "countsUnavailable moves the digest");
});

test("changesSummary and the widget describe the session at a glance", () => {
	const model = changesModel([file("extensions/gentle-shell.ts", 31, 0, CHANGE_STATUS.ADDED), file("lib/shell-bar.ts", 9, 7), file("tests/x.test.ts", 2, 0)]);
	assert.equal(changesSummary(model), "3 files · +42 −7");
	assert.equal(changesSummary(changesModel([file("a.ts", 1, 0)])), "1 file · +1 −0");

	const [line, ...rest] = renderChangesWidget(model, plainTheme, 120);
	assert.equal(rest.length, 0);
	assert.match(line, /^✎ 3 files · \+42 −7 · extensions\/gentle-shell\.ts · lib\/shell-bar\.ts · tests\/x\.test\.ts {2,}\/gentle:changes$/);
	assert.equal(visibleWidth(line), 120, "the command sits on the right edge");
});

test("renderChangesWidget colors counts by direction and yields nothing when clean", () => {
	const model = changesModel([file("a.ts", 1, 2)]);
	const [line] = renderChangesWidget(model, taggedTheme, 400);
	assert.match(line, /<accent>✎<\/accent>/);
	assert.match(line, /<success>\+1<\/success> <error>−2<\/error>/);
	assert.match(line, /<dim>\/gentle:changes<\/dim>$/);
	assert.deepEqual(renderChangesWidget(emptyChanges(), plainTheme, 120), []);
});

// The unborn state (no commits yet) is silence in the idle bar: the widget
// renders only tracked files, and /gentle:changes explains the state on demand.
test("renderChangesWidget stays silent when nothing is tracked", () => {
	assert.deepEqual(renderChangesWidget(emptyChanges(), plainTheme, 120), []);
	assert.deepEqual(renderChangesWidget(emptyChanges(), taggedTheme, 400), []);
	assert.deepEqual(renderChangesWidget(emptyChanges(), plainTheme, 12), []);
});

test("renderChangesWidget drops the file list before truncating on narrow terminals", () => {
	const model = changesModel([file("a/very/long/path/one.ts", 1, 0), file("a/very/long/path/two.ts", 1, 0)]);
	const [line] = renderChangesWidget(model, plainTheme, 40);
	assert.equal(visibleWidth(line), 40);
	assert.match(line, /^✎ 2 files · \+2 −0 +\/gentle:changes$/);
	assert.doesNotMatch(line, /one\.ts/);
	const [tiny] = renderChangesWidget(model, plainTheme, 20);
	assert.ok(visibleWidth(tiny) <= 20);
	assert.match(tiny, /^✎ 2 files/);
});

// Repeated frames hit the widget from two surfaces (the sidebar part and the
// below-input header row), but its paint depends only on what the model digest
// already covers plus the width and the theme. A counting theme is the seam: a
// cache hit paints nothing, so theme.fg stays silent instead of walking files.
function countingTheme() {
	let calls = 0;
	return {
		get fgCalls() {
			return calls;
		},
		fg(_color: string, text: string) {
			calls += 1;
			return text;
		},
	};
}

test("renderChangesWidget memoizes a frame per digest, width and theme so an unchanged model repaints nothing", () => {
	const model = changesModel([file("lib/a.ts", 4, 2), file("lib/b.ts", 10, 0, CHANGE_STATUS.ADDED)]);
	const theme = countingTheme();
	const first = renderChangesWidget(model, theme, 120);
	assert.ok(theme.fgCalls > 0, "the first render paints");
	const afterFirst = theme.fgCalls;
	const second = renderChangesWidget(model, theme, 120);
	assert.deepEqual(second, first, "an unchanged model, width and theme return the same rows");
	assert.equal(theme.fgCalls, afterFirst, "a memo hit repaints nothing: no per-file iteration");
});

test("renderChangesWidget re-renders when the digest moves", () => {
	const theme = countingTheme();
	const before = changesModel([file("lib/a.ts", 4, 2)]);
	renderChangesWidget(before, theme, 120);
	const afterFirst = theme.fgCalls;
	const moved = changesModel([file("lib/a.ts", 5, 2)]);
	assert.notEqual(moved.digest, before.digest, "a count change moves the digest");
	const lines = renderChangesWidget(moved, theme, 120);
	assert.ok(theme.fgCalls > afterFirst, "a digest change re-renders");
	assert.match(lines.join("\n"), /\+5/, "the re-render shows the new totals");
});

test("renderChangesWidget re-renders when the width or the theme changes", () => {
	const model = changesModel([file("lib/a.ts", 4, 2)]);
	const theme = countingTheme();
	const wide = renderChangesWidget(model, theme, 400);
	const afterWide = theme.fgCalls;
	renderChangesWidget(model, theme, 40);
	assert.ok(theme.fgCalls > afterWide, "a width change re-renders");
	const otherTheme = countingTheme();
	assert.deepEqual(renderChangesWidget(model, otherTheme, 400), wide, "a new theme object repaints the same wide frame");
	assert.ok(otherTheme.fgCalls > 0, "the new theme did the painting");
});

test("renderChangesWidget never caches a digest-less model", () => {
	const model = { files: [file("lib/a.ts", 4, 2)], added: 4, deleted: 2 };
	const theme = countingTheme();
	renderChangesWidget(model, theme, 120);
	const afterFirst = theme.fgCalls;
	renderChangesWidget(model, theme, 120);
	assert.ok(theme.fgCalls > afterFirst, "a hand-built model without a digest re-renders every call");
});

function fakeGit(numstats: string[], porcelains: string[], code = 0) {
	const calls: string[][] = [];
	let round = 0;
	const git = async (args: string[]) => {
		calls.push(args);
		const isNumstat = args[0] === "diff";
		const index = Math.min(isNumstat ? round : round++, numstats.length - 1);
		return { stdout: isNumstat ? numstats[index] : porcelains[index], code };
	};
	return { git, calls };
}

test("ChangesTracker reads the working tree on start and again on refresh", async () => {
	const { git, calls } = fakeGit(
		["4\t2\tlib/a.ts\n", "4\t2\tlib/a.ts\n10\t0\tlib/b.ts\n"],
		[" M lib/a.ts\0", " M lib/a.ts\0A  lib/b.ts\0"],
	);
	const tracker = new ChangesTracker(git);
	await tracker.start();
	assert.deepEqual(tracker.model.files, [file("lib/a.ts", 4, 2)]);
	const model = await tracker.refresh();
	assert.deepEqual(model.files, [file("lib/a.ts", 4, 2), file("lib/b.ts", 10, 0, CHANGE_STATUS.ADDED)]);
	assert.equal(calls.length, 4);
	assert.deepEqual(calls[0], ["diff", "--numstat", "HEAD"]);
	assert.deepEqual(calls[1], ["status", "--porcelain=v1", "--untracked-files=all", "-z"]);
});

test("ChangesTracker skips untracked dependency backups but preserves tracked edits and legitimate new files", async () => {
	const backup = "node_modules.backup-20261007-192802/pkg/index.js";
	const nestedBackup = "packages/app/node_modules.backup-local/pkg/index.js";
	const tracked = "node_modules.backup-local/tracked.ts";
	const legitimate = ["src/new.ts", "node_modules.backup-notes.md", "node_modules.backup-/new.ts"];
	const { git } = fakeGit(
		[`4\t2\t${tracked}\n`],
		[[`?? ${backup}`, `?? ${nestedBackup}`, ` M ${tracked}`, ...legitimate.map((path) => `?? ${path}`)].join("\0") + "\0"],
	);
	const counted: string[] = [];
	const tracker = new ChangesTracker(git, async (path) => { counted.push(path); return 3; });
	await tracker.start();
	assert.deepEqual(counted.sort(), [...legitimate].sort());
	assert.deepEqual(tracker.model, changesModel([
		file(tracked, 4, 2), ...legitimate.map((path) => file(path, 3, 0, CHANGE_STATUS.UNTRACKED)),
	]));
});

test("ChangesTracker stays quiet outside a git repository", async () => {
	const { git, calls } = fakeGit([""], [""], 128);
	const tracker = new ChangesTracker(git);
	await tracker.start();
	assert.deepEqual(await tracker.refresh(), emptyChanges());
	assert.equal(calls.length, 2);
});

test("ChangesTracker coalesces overlapping refreshes into at most one extra round", async () => {
	let resolveGate: (() => void) | undefined;
	let rounds = 0;
	const git = async (args: string[]) => {
		if (args[0] === "diff") {
			rounds += 1;
			if (rounds === 2) await new Promise<void>((resolve) => { resolveGate = resolve; });
		}
		return { stdout: "", code: 0 };
	};
	const tracker = new ChangesTracker(git);
	await tracker.start();
	const first = tracker.refresh();
	const second = tracker.refresh();
	const third = tracker.refresh();
	await new Promise((resolve) => setTimeout(resolve, 0));
	resolveGate?.();
	await Promise.all([first, second, third]);
	assert.equal(rounds, 3);
});

test("registered roots hide clean and missing worktrees while metadata never admits bare or prunable siblings", async () => {
	let roots = "worktree /main\0branch refs/heads/main\0\0worktree /linked space\0detached\0\0worktree /clean\0\0worktree /gone\0\0worktree /pruned\0prunable missing\0\0worktree /bare\0bare\0\0";
	const calls: string[] = [];
	let registered = ["/main", "/linked space", "/clean", "/gone"];
	const tracker = new WorktreeChangesTracker(async () => ({ stdout: roots, code: 0 }), (root) => async (args) => {
		calls.push(root);
		if (root === "/gone") throw new Error("missing directory");
		return { stdout: args[0] === "status" && root !== "/clean" ? "?? same.ts\0" : "", code: 0 };
	}, (root) => async () => root === "/main" ? 2 : 3, () => registered);
	await tracker.start();
	assert.deepEqual(tracker.worktrees.map((tree) => [tree.root, tree.branch, tree.model.added]), [["/main", "main", 2], ["/linked space", undefined, 3]]);
	assert.equal(tracker.model.files.length, 2, "identical filenames in different roots remain distinct");
	assert.equal(new Set(tracker.model.files.map((file) => file.path)).size, 2);
	assert.ok(!calls.includes("/pruned") && !calls.includes("/bare"));
	assert.deepEqual(tracker.failedRoots, ["/gone"], "a registered root Git cannot read is a failure, not a clean root");
	roots += "worktree /new\0branch refs/heads/new\0\0";
	registered.push("/new");
	await tracker.refresh();
	assert.equal(tracker.worktrees.length, 3);
	roots = "worktree /clean\0\0";
	registered = ["/clean"];
	await tracker.refresh();
	assert.deepEqual(tracker.worktrees, []);
	assert.deepEqual(tracker.model, emptyChanges());
});

test("a root whose Git status fails or rejects is kept apart from clean roots", async () => {
	let broken = true;
	const tracker = new WorktreeChangesTracker(async () => ({ stdout: "", code: 0 }), (root) => async (args) => {
		if (broken && root === "/rejects") throw new Error("git timed out");
		if (broken && root === "/fails" && args[0] === "status") return { stdout: "", code: 128 };
		return { stdout: args[0] === "status" && root === "/dirty" ? "?? a.ts\0" : "", code: 0 };
	}, undefined, () => ["/dirty", "/clean", "/fails", "/rejects"]);
	await tracker.start();
	assert.deepEqual(tracker.worktrees.map((tree) => tree.root), ["/dirty"]);
	assert.deepEqual([...tracker.failedRoots].sort(), ["/fails", "/rejects"], "a failed scan is not a clean root");
	assert.equal(tracker.scannedRootCount, 4);
	broken = false;
	await tracker.refresh();
	assert.deepEqual(tracker.failedRoots, [], "a later successful scan clears the failure");
});

test("no registered root is neither a failure nor a scan", async () => {
	const tracker = new WorktreeChangesTracker(async () => { throw new Error("no Git expected"); }, () => async () => { throw new Error("no Git expected"); });
	await tracker.start();
	assert.deepEqual(tracker.failedRoots, []);
	assert.equal(tracker.scannedRootCount, 0);
});

test("only registered worktrees are scanned, with whole preexisting and untracked contents", async () => {
	const queried: string[] = [];
	const roots = ["/used"];
	const tracker = new WorktreeChangesTracker(async () => ({ code: 0, stdout: "worktree /used\0\0worktree /hidden\0\0" }), (root) => async (args) => {
		queried.push(root);
		return { code: 0, stdout: args[0] === "status" ? " M old.ts\0?? new.ts\0" : "4\t2\told.ts\n" };
	}, () => async () => 3, () => roots);
	await tracker.start();
	assert.deepEqual(new Set(queried), new Set(["/used"]));
	assert.equal(tracker.model.files.length, 2);
	assert.equal(tracker.model.added, 7);
	roots.push("/hidden");
	await tracker.refresh();
	assert.equal(tracker.model.files.length, 4);
});

test("worktree refresh shares one scan so polling faster than discovery cannot prolong it", async () => {
	let release: (() => void) | undefined;
	let scans = 0;
	const tracker = new WorktreeChangesTracker(async () => {
		scans++;
		if (scans === 2) await new Promise<void>((resolve) => { release = resolve; });
		return { stdout: "", code: 0 };
	}, () => async () => ({ stdout: "", code: 0 }), undefined, () => ["/root"]); // A root to scan; none means no Git at all.
	await tracker.start();
	const first = tracker.refresh();
	const overlapping = tracker.refresh();
	release!();
	await Promise.all([first, overlapping]);
	assert.equal(scans, 2, "overlapping poll must not extend an already slow scan");
	await tracker.refresh();
	assert.equal(scans, 3, "next refresh still rediscovers roots");
});

test("event capture shares only complete, compatible root-local models", async () => {
	const limit = 1024 * 1024;
	let mode = "good";
	const makeTracker = (batch: boolean) => new WorktreeChangesTracker(async () => ({ code: 0, stdout: "worktree /selected\0\0worktree /other\0\0" }), root => async args => {
		if (root === "/other") return { code: 0, stdout: args[0] === "status" ? " M other.ts\0" : "" };
		if (args[0] === "rev-parse") return { code: mode === "unborn" ? 1 : 0, stdout: "" };
		if (args[0] === "diff") {
			if (mode === "rejected") throw new Error("diff rejected");
			return { code: mode === "failed" ? 128 : 0, stdout: mode === "oversized" ? "é".repeat(limit / 2 + 1) : "2\t1\tselected.ts\n", truncated: mode === "partial" };
		}
		return { code: mode === "status-failed" ? 128 : 0, stdout: mode.startsWith("untracked") ? "?? new.ts\0" : " M selected.ts\0", timedOut: mode === "status-timeout" };
	}, undefined, () => ["/selected", "/other"], undefined, batch ? {
		beginScan: () => async inventories => {
			if (!mode.startsWith("untracked")) return;
			const file = inventories.find(tree => tree.root === "/selected")!.files[0];
			if (mode === "untracked-deferred") file.countsUnavailable = "deferred";
			else { file.added = 3; file.diffRevision = "12:123"; }
		},
		retainRoots: () => {},
	} : undefined);
	const batched = makeTracker(true);
	const scan = async (root = "/selected", tracker = batched) => {
		const outcome = Promise.withResolvers<ChangesModel | undefined>();
		const model = await tracker.refresh({ root, maxBytes: limit, resolve: outcome.resolve });
		const pending = Symbol();
		const shared = await Promise.race([outcome.promise, Promise.resolve(pending)]);
		assert.notEqual(shared, pending, "scan settles its event outcome");
		return { model, shared: shared as ChangesModel | undefined };
	};
	const ready = await scan();
	assert.deepEqual(ready.model.files.map(file => file.path), ["/other/other.ts", "/selected/selected.ts"]);
	assert.deepEqual(ready.shared?.files.map(file => [file.path, file.added, file.deleted]), [["selected.ts", 2, 1]]);
	assert.equal((await scan("/unregistered")).shared, undefined);
	mode = "untracked-complete";
	const { shared } = await scan();
	assert.deepEqual(shared?.files, [{ path: "new.ts", status: "untracked", added: 3, deleted: 0, diffRevision: "12:123" }], "completed untracked counts and revision are shareable");
	assert.equal(shared?.added, 3);
	assert.equal((await scan("/selected", makeTracker(false))).shared, undefined, "no batch counter cannot certify untracked counts");
	for (mode of ["unborn", "rejected", "failed", "oversized", "partial", "untracked-deferred", "status-failed", "status-timeout"]) {
		assert.equal((await scan()).shared, undefined, mode);
	}
});

test("a concurrent turn cannot borrow an older event capture or a removed root", async () => {
	let roots = ["/selected"];
	const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
	const tracker = new WorktreeChangesTracker(async () => ({ code: 0, stdout: "worktree /selected\0\0" }), () => async args => {
		if (args[0] === "status") { entered.resolve(); await release.promise; }
		return { code: 0, stdout: args[0] === "status" ? " M old.ts\0" : "" };
	}, undefined, () => roots);
	const first = Promise.withResolvers<ChangesModel | undefined>(), later = Promise.withResolvers<ChangesModel | undefined>();
	const oldScan = tracker.refresh({ root: "/selected", maxBytes: 1024, resolve: first.resolve });
	await entered.promise;
	const newScan = tracker.refresh({ root: "/selected", maxBytes: 1024, resolve: later.resolve });
	const pending = Symbol();
	const overlapping = await Promise.race([later.promise, Promise.resolve(pending)]);
	roots = [];
	release.resolve();
	await Promise.all([oldScan, newScan]);
	assert.equal(overlapping, undefined, "fallback is not held behind the older scan");
	assert.equal(await Promise.race([first.promise, Promise.resolve(pending)]), undefined, "removed root cannot share a capture");
	assert.deepEqual(tracker.model.files, []);
});

test("registration during an in-flight status scan is included before refresh resolves", async () => {
	const roots = ["/used"];
	let release: () => void;
	let entered: () => void;
	const scanning = new Promise<void>((resolve) => { entered = resolve; });
	const gate = new Promise<void>((resolve) => { release = resolve; });
	let paused = false;
	const tracker = new WorktreeChangesTracker(async () => ({ code: 0, stdout: "" }), (root) => async (args) => {
		if (root === "/used" && args[0] === "status" && !paused) { paused = true; entered(); await gate; }
		return { code: 0, stdout: args[0] === "status" ? " M file.ts\0" : "1\t0\tfile.ts\n" };
	}, undefined, () => roots);
	const scan = tracker.refresh();
	await scanning;
	roots.push("/newly-used");
	const concurrent = tracker.refresh();
	release();
	await Promise.all([scan, concurrent]);
	assert.equal(tracker.model.files.length, 2);
});

test("worktree porcelain preserves unusual directory names and detached fallback", () => {
	assert.deepEqual(parseWorktrees("worktree /a\nbranch strange\0HEAD abc\0detached\0\0"), [{ root: "/a\nbranch strange" }]);
});

// A GitRunner that cannot even ask (root removed, git missing, the runner
// itself rejecting) must reject foreignRootBranch too -- never resolve to the
// same undefined a genuinely detached HEAD produces. Swallowing the two into
// one shape is exactly the bug: the caller has no way left to tell "asked and
// there is no branch" from "could not ask at all".
test("foreignRootBranch propagates a GitRunner failure instead of reporting detached", async () => {
	const failing = async (): Promise<GitResult> => { throw new Error("git unavailable"); };
	await assert.rejects(() => foreignRootBranch(failing), /git unavailable/);
});

test("foreignRootBranch still reports a genuine detached HEAD as undefined, not a failure", async () => {
	const detached = async (args: string[]): Promise<GitResult> => (args[0] === "symbolic-ref" ? { stdout: "", code: 1 } : { stdout: "deadbeef\n", code: 0 });
	assert.equal(await foreignRootBranch(detached), undefined);
});

// C3 (odd/tasks/usage-click-and-changes-attribution.md): a root registered by
// the session but absent from a single `git worktree list` scan -- because it
// belongs to a different Git clone entirely, e.g. an inner repository nested
// inside an outer one -- must not default to "detached". It must be asked
// directly, and "no commits yet" must read differently from a real branch.
test("a root missing from worktree list resolves its own branch instead of defaulting to detached", async (t) => {
	const scenarios: Array<{ name: string; symbolic: { stdout: string; code: number }; verify: { stdout: string; code: number }; expected: string | undefined }> = [
		{ name: "a normal branch on a foreign clone", symbolic: { stdout: "feature\n", code: 0 }, verify: { stdout: "deadbeef\n", code: 0 }, expected: "feature" },
		{ name: "a genuinely detached HEAD", symbolic: { stdout: "", code: 1 }, verify: { stdout: "deadbeef\n", code: 0 }, expected: undefined },
	];
	for (const scenario of scenarios) {
		await t.test(scenario.name, async () => {
			const calls: string[][] = [];
			const tracker = new WorktreeChangesTracker(
				async () => ({ stdout: "", code: 0 }), // /foreign never appears in this clone's own worktree list
				() => async (args) => {
					calls.push(args);
					if (args[0] === "status") return { stdout: "?? changed.ts\0", code: 0 };
					if (args[0] === "symbolic-ref") return scenario.symbolic;
					if (args[0] === "rev-parse") return scenario.verify;
					return { stdout: "", code: 0 };
				},
				undefined,
				() => ["/foreign"],
			);
			await tracker.start();
			assert.deepEqual(tracker.worktrees.map((tree) => [tree.root, tree.branch]), [["/foreign", scenario.expected]]);
			assert.ok(calls.some((args) => args[0] === "symbolic-ref"), "a root absent from worktree list must be asked directly");
		});
		// An unborn foreign root is a holder before it is a branch question: with
		// no commits there is no baseline to diff against, so it is skipped --
		// neither dirty nor failed -- before any branch lookup happens.
		await t.test("an unborn foreign root is skipped as a holder before the branch ask", async () => {
			const calls: string[][] = [];
			const tracker = new WorktreeChangesTracker(
				async () => ({ stdout: "", code: 0 }),
				() => async (args) => {
					calls.push(args);
					if (args[0] === "rev-parse") return { stdout: "", code: 1 };
					return { stdout: "", code: 0 };
				},
				undefined,
				() => ["/foreign"],
			);
			await tracker.start();
			assert.deepEqual(tracker.worktrees, []);
			assert.deepEqual(tracker.unbornRoots, ["/foreign"]);
			assert.deepEqual(tracker.failedRoots, []);
			assert.ok(!calls.some((args) => args[0] === "symbolic-ref"), "a skipped holder is never asked for a branch");
		});
	}
});

// A worktree-holder repository (no commits, only linked worktrees inside) has
// no baseline: `git diff HEAD` is meaningless and every file reports
// untracked, so scanning it floods Changes with thousands of phantom files.
// It is skipped as neither dirty nor failed, and its first commit starts
// tracking it on the next scan.
test("a root with no commits is skipped as a holder, neither dirty nor failed, and recovers on its first commit", async () => {
	let holderHasCommits = false;
	const tracker = new WorktreeChangesTracker(
		async () => ({ stdout: "worktree /real\0branch refs/heads/main\0\0", code: 0 }),
		(root) => async (args) => {
			if (args[0] === "rev-parse") return { stdout: "", code: root === "/holder" && !holderHasCommits ? 1 : 0 };
			return { stdout: args[0] === "status" && (root === "/real" || (root === "/holder" && holderHasCommits)) ? "?? a.ts\0" : "", code: 0 };
		},
		undefined,
		() => ["/holder", "/real"],
	);
	await tracker.start();
	assert.deepEqual(tracker.worktrees.map((tree) => tree.root), ["/real"], "an unborn root is skipped, not scanned");
	assert.deepEqual(tracker.unbornRoots, ["/holder"]);
	assert.deepEqual(tracker.failedRoots, [], "no commits is not a Git failure");
	assert.equal(tracker.scannedRootCount, 2);
	holderHasCommits = true;
	await tracker.refresh();
	assert.deepEqual(tracker.worktrees.map((tree) => tree.root), ["/holder", "/real"], "the first commit starts tracking");
	assert.deepEqual(tracker.unbornRoots, []);
});

// The direct per-root ask (for a root missing from worktree list) can fail on
// its own -- root gone, git unavailable -- independently of the change scan
// that already found real files. That failure must label the root
// UNKNOWN_BRANCH, distinct from "detached", and must never drop the
// already-captured changes.
test("a root missing from worktree list keeps its changes and reads UNKNOWN_BRANCH when the direct ask fails", async () => {
	const tracker = new WorktreeChangesTracker(
		async () => ({ stdout: "", code: 0 }),
		() => async (args) => {
			if (args[0] === "status") return { stdout: "?? changed.ts\0", code: 0 };
			if (args[0] === "diff") return { stdout: "", code: 0 };
			throw new Error("git unavailable"); // symbolic-ref / rev-parse: the direct branch ask
		},
		undefined,
		() => ["/foreign"],
	);
	await tracker.start();
	assert.deepEqual(tracker.worktrees.map((tree) => [tree.root, tree.branch]), [["/foreign", UNKNOWN_BRANCH]]);
	assert.equal(tracker.worktrees[0]!.model.files.length, 1, "a failed branch lookup must not drop the root's real changes");
});

// A root already described by the same clone's own worktree list is trusted
// as-is: a real "detached" marker there is already 100% accurate, so no
// redundant per-root call is needed (and none happens).
test("a root already described by worktree list is trusted without a redundant lookup", async () => {
	const calls: string[][] = [];
	const tracker = new WorktreeChangesTracker(
		async () => ({ stdout: "worktree /known\0detached\0\0", code: 0 }),
		() => async (args) => {
			calls.push(args);
			return { stdout: args[0] === "status" ? "?? changed.ts\0" : "", code: 0 };
		},
		undefined,
		() => ["/known"],
	);
	await tracker.start();
	assert.deepEqual(tracker.worktrees.map((tree) => [tree.root, tree.branch]), [["/known", undefined]]);
	assert.ok(!calls.some((args) => args[0] === "symbolic-ref"), "a known worktree-list entry must not trigger a fallback call");
});

// The live evidence: an outer repo (~/work, no commits) whose ONLY change is
// the embedded inner repository (~/work/NaN-builders) itself must never show
// up as a phantom tree once the embedded-repo marker is filtered out of its
// own file list -- it never had a real file to show in the first place.
test("an outer ancestor whose only change is the embedded inner repository is never a phantom tree", async () => {
	const tracker = new WorktreeChangesTracker(
		async () => ({ stdout: "", code: 0 }), // neither root belongs to the other's clone
		(root) => async (args) => {
			if (args[0] !== "status") return { stdout: "", code: 0 };
			// The outer root's only "change" is the nested repo directory marker;
			// the inner root has a real file of its own.
			return { stdout: root === "/outer" ? "?? NaN-builders/\0" : "?? jpg-png-converter.md\0", code: 0 };
		},
		undefined,
		() => ["/outer", "/outer/NaN-builders"],
	);
	await tracker.start();
	assert.deepEqual(tracker.worktrees.map((tree) => tree.root), ["/outer/NaN-builders"]);
});

test("registered roots remain scannable during metadata discovery failure", async () => {
	let code = 128;
	const tracker = new WorktreeChangesTracker(async () => ({ stdout: "worktree /repo\0\0", code }), () => async (args) => ({ stdout: args[0] === "status" ? "?? new.ts\0" : "", code: 0 }), undefined, () => ["/repo"]);
	await tracker.start();
	assert.equal(tracker.worktrees.length, 1);
	code = 0;
	await tracker.refresh();
	assert.equal(tracker.worktrees.length, 1);
});

test("isolated Git worktrees include preexisting dirty files only after root registration", async (t) => {
	const temporary = await mkdtemp(join(tmpdir(), "gentle-shell-worktrees-"));
	// Every repository, linked root and Git configuration belongs to this fixture.
	t.after(() => rm(temporary, { recursive: true, force: true }));
	const fixture = await realpath(temporary);
	const main = join(fixture, "main");
	const linked = join(fixture, "linked space");
	const clean = join(fixture, "clean");
	const untracked = join(fixture, "untracked");
	const empty = join(fixture, "empty");
	const config = join(fixture, "gitconfig");
	await mkdir(empty);
	await writeFile(config, "");
	const env = { ...process.env };
	for (const key of Object.keys(env)) {
		if (key.startsWith("GIT_")) delete env[key];
	}
	env.GIT_CONFIG_GLOBAL = config;
	env.GIT_CONFIG_NOSYSTEM = "1";
	env.GIT_ATTR_NOSYSTEM = "1";
	const exec = promisify(execFile);
	const gitAt = (root: string) => async (args: string[]) => {
		const { stdout } = await exec("git", [
			"--no-optional-locks", "-C", root,
			"-c", `core.hooksPath=${empty}`,
			"-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false",
			...args,
		], { env });
		return { stdout, code: 0 };
	};
	await gitAt(fixture)(["init", "--initial-branch=main", `--template=${empty}`, main]);
	await gitAt(main)(["config", "user.name", "Shell Test"]);
	await gitAt(main)(["config", "user.email", "shell-test@example.invalid"]);
	await writeFile(join(main, "same.ts"), "export const value = 1;\n");
	await gitAt(main)(["add", "same.ts"]);
	await gitAt(main)(["commit", "-m", "Initial fixture"]);
	await gitAt(main)(["worktree", "add", "-b", "linked", linked]);
	await gitAt(main)(["worktree", "add", "-b", "clean", clean]);

	// Discovery starts from a linked root, not the clone's primary worktree.
	const registered = [main, linked, clean];
	const tracker = new WorktreeChangesTracker(gitAt(linked), gitAt, undefined, () => registered);
	await tracker.start();
	assert.deepEqual(tracker.worktrees, [], "all clean roots are hidden");
	await writeFile(join(main, "same.ts"), "export const value = 2;\n");
	await writeFile(join(linked, "same.ts"), "export const value = 3;\n");
	await tracker.refresh();
	assert.deepEqual(new Set(tracker.worktrees.map((tree) => tree.root)), new Set([main, linked]));
	assert.deepEqual(tracker.worktrees.map((tree) => tree.model.files[0].path), ["same.ts", "same.ts"]);
	assert.equal(new Set(tracker.model.files.map((file) => file.path)).size, 2, "aggregate paths distinguish the two roots");

	await gitAt(main)(["worktree", "add", "-b", "untracked", untracked]);
	await writeFile(join(untracked, "notes.md"), "New worktree content\n");
	await tracker.refresh();
	assert.equal(tracker.worktrees.length, 2, "a new dirty sibling stays hidden until registered");
	registered.push(untracked);
	await tracker.refresh();
	assert.deepEqual(new Set(tracker.worktrees.map((tree) => tree.root)), new Set([main, linked, untracked]));
	assert.deepEqual(tracker.worktrees.find((tree) => tree.root === untracked)?.model.files, [file("notes.md", 0, 0, CHANGE_STATUS.UNTRACKED)]);
	assert.ok(!tracker.worktrees.some((tree) => tree.root === clean), "unchanged linked root remains hidden");
});

test("untracked-only unborn roots remain visible without a HEAD diff", async () => {
	const tracker = new ChangesTracker(async (args) => ({ stdout: args[0] === "status" ? "?? first.ts\0" : "", code: args[0] === "status" ? 0 : 128 }), async () => 2);
	await tracker.start();
	assert.deepEqual(tracker.model.files, [file("first.ts", 2, 0, CHANGE_STATUS.UNTRACKED)]);
});

test("ChangesTracker counts the lines of untracked files, which git numstat leaves out", async () => {
	const { git } = fakeGit(["", ""], ["", "?? notes.md\0?? empty.md\0"]);
	const counted: string[] = [];
	const tracker = new ChangesTracker(git, async (path) => {
		counted.push(path);
		return path === "notes.md" ? 3 : 0;
	});
	await tracker.start();
	const model = await tracker.refresh();
	assert.deepEqual(model.files, [file("empty.md", 0, 0, CHANGE_STATUS.UNTRACKED), file("notes.md", 3, 0, CHANGE_STATUS.UNTRACKED)]);
	assert.equal(model.added, 3);
	assert.deepEqual(counted, ["notes.md", "empty.md"]);
});

test("ChangesTracker counts lines and reads revisions for every file with bounded concurrency", async () => {
	const paths = Array.from({ length: 30 }, (_, index) => `file-${String(index).padStart(2, "0")}.ts`);
	const porcelain = [" M tracked.ts\0", ...paths.map((path) => `?? ${path}\0`)].join("");
	const git = async (args: string[]) => ({ stdout: args[0] === "status" ? porcelain : "4\t1\ttracked.ts\n", code: 0 });
	const pending = new Map<string, number>();
	const counted: string[] = [];
	let maxFiles = 0;
	let overlapped = false;
	// Every per-file call stays pending for a moment, so concurrent work overlaps.
	const work = async <T>(path: string, result: () => T): Promise<T> => {
		pending.set(path, (pending.get(path) ?? 0) + 1);
		if (pending.get(path)! > 1) overlapped = true;
		maxFiles = Math.max(maxFiles, pending.size);
		await new Promise((resolve) => setTimeout(resolve, 2));
		const left = pending.get(path)! - 1;
		if (left === 0) pending.delete(path); else pending.set(path, left);
		return result();
	};
	const tracker = new ChangesTracker(git, (path) => work(path, () => {
		counted.push(path);
		if (path === "file-07.ts") throw new Error("unreadable");
		return 2;
	}), (path) => work(path, () => {
		if (path === "file-07.ts") throw new Error("unreadable");
		return `rev:${path}`;
	}));
	await tracker.start();
	const files = new Map(tracker.model.files.map((entry) => [entry.path, entry]));
	assert.equal(maxFiles, FILE_WORK_CONCURRENCY, "files run concurrently up to the limit, never past it");
	assert.equal(FILE_WORK_CONCURRENCY, 8);
	assert.ok(overlapped, "a file's line count and revision lookup run together");
	assert.deepEqual([...counted].sort(), paths, "every untracked file is counted once; tracked files keep numstat counts");
	assert.equal(files.size, 31);
	assert.deepEqual(files.get("tracked.ts"), { ...file("tracked.ts", 4, 1), diffRevision: "rev:tracked.ts" });
	assert.deepEqual(files.get("file-07.ts"), file("file-07.ts", 0, 0, CHANGE_STATUS.UNTRACKED), "a failing lookup keeps its fallback");
	for (const path of paths.filter((path) => path !== "file-07.ts")) assert.deepEqual(files.get(path), { ...file(path, 2, 0, CHANGE_STATUS.UNTRACKED), diffRevision: `rev:${path}` });
});

// A HEAD verification that could not run (a closed or unusable Git reader) or
// that hit its deadline is not an answered "no": the root failed, it is not an
// unborn repository. Reading it as unborn showed a dirty repository as clean.
test("a HEAD verification that was not answered marks the root failed, never unborn", async () => {
	for (const unanswered of [{ code: 1, stdout: "", unavailable: true as const }, { code: 1, stdout: "", timedOut: true }]) {
		const calls: string[] = [];
		const tracker = new WorktreeChangesTracker(
			async () => ({ stdout: "worktree /repo\0branch refs/heads/main\0\0", code: 0 }),
			() => async (args) => {
				calls.push(args[0]);
				return args[0] === "rev-parse" ? unanswered : { stdout: args[0] === "status" ? " M a.ts\0" : "1\t0\ta.ts\n", code: 0 };
			},
			undefined,
			() => ["/repo"],
		);
		await tracker.start();
		assert.deepEqual(tracker.unbornRoots, [], JSON.stringify(unanswered));
		assert.deepEqual(tracker.failedRoots, ["/repo"], JSON.stringify(unanswered));
		assert.deepEqual(calls.filter((cmd) => cmd === "status"), [], "a root whose Git cannot answer is not scanned further");
	}
});

test("failed roots expose their specific last-scan reason, then clear it on recovery or removal", async () => {
	const failures: Array<[reason: string, command: string, outcome: GitResult | Error]> = [
		["head-unavailable", "rev-parse", { code: 1, stdout: "", unavailable: true }],
		["head-timeout", "rev-parse", { code: 1, stdout: "", timedOut: true }],
		["head-truncated", "rev-parse", { code: 1, stdout: "", truncated: true }],
		["status-failed", "status", { code: 128, stdout: "" }],
		["status-unavailable", "status", { code: 1, stdout: "", unavailable: true }],
		["status-timeout", "status", { code: 1, stdout: " M a.ts\0", timedOut: true }],
		["status-truncated", "status", { code: 1, stdout: " M a.ts\0", truncated: true }],
		["exception: Error", "status", new Error("Git status rejected")],
		["exception: Error", "diff", new Error("Git numstat rejected")],
	];
	const byRoot = new Map(failures.map((failure, index) => [`/bad-${index}`, failure]));
	let roots = ["/ok", "/unborn", ...byRoot.keys()];
	let broken = true;
	const tracker = new WorktreeChangesTracker(
		async () => ({ code: 0, stdout: roots.map((root) => `worktree ${root}\0\0`).join("") }),
		(root) => async ([cmd]) => {
			const fault = byRoot.get(root);
			if (broken && fault?.[1] === cmd) {
				if (fault[2] instanceof Error) throw fault[2];
				return fault[2];
			}
			return { code: root === "/unborn" && cmd === "rev-parse" ? 1 : 0, stdout: cmd === "status" ? " M a.ts\0" : cmd === "diff" ? "2\t1\ta.ts\n" : "" };
		}, undefined, () => roots,
	);
	await tracker.start();
	assert.deepEqual(tracker.failedRootReasons, new Map([...byRoot].map(([root, [reason]]) => [root, reason])));
	assert.deepEqual([...tracker.failedRoots].sort(), [...byRoot.keys()].sort());
	assert.deepEqual(tracker.unbornRoots, ["/unborn"]);
	assert.equal(tracker.scannedRootCount, roots.length);
	assert.deepEqual(tracker.model.files, [file("a.ts", 2, 1)]);
	broken = false;
	await tracker.refresh();
	assert.deepEqual(tracker.failedRootReasons, new Map());
	assert.deepEqual(tracker.failedRoots, []);
	assert.equal(tracker.model.files.length, roots.length - 1);
	broken = true;
	await tracker.refresh();
	assert.equal(tracker.failedRootReasons.size, byRoot.size);
	roots = [];
	await tracker.refresh();
	assert.deepEqual(tracker.failedRootReasons, new Map());
	assert.deepEqual(tracker.failedRoots, []);
	assert.equal(tracker.scannedRootCount, 0);
	assert.deepEqual(tracker.model, emptyChanges());
});

test("a HEAD verification answered with a non-zero exit still means unborn", async () => {
	const tracker = new WorktreeChangesTracker(
		async () => ({ stdout: "worktree /repo\0branch refs/heads/main\0\0", code: 0 }),
		() => async (args) => args[0] === "rev-parse" ? { code: 1, stdout: "" } : { stdout: "", code: 0 },
		undefined,
		() => ["/repo"],
	);
	await tracker.start();
	assert.deepEqual(tracker.unbornRoots, ["/repo"]);
	assert.deepEqual(tracker.failedRoots, []);
});

// Existing behaviour kept: status is the inventory. A numstat that exits
// non-zero, times out or is cut short leaves the root listed with its files.
test("a numstat that answers badly keeps the root and its files listed", async () => {
	for (const numstat of [{ code: 128, stdout: "" }, { code: 1, stdout: "", timedOut: true }, { code: 1, stdout: "", truncated: true }]) {
		const tracker = new WorktreeChangesTracker(
			async () => ({ stdout: "worktree /repo\0branch refs/heads/main\0\0", code: 0 }),
			() => async ([cmd]) => cmd === "diff" ? numstat : { code: 0, stdout: cmd === "status" ? " M a.ts\0" : "" },
			undefined,
			() => ["/repo"],
		);
		await tracker.start();
		assert.deepEqual(tracker.failedRoots, [], JSON.stringify(numstat));
		assert.deepEqual(tracker.model.files.map((f) => f.path), ["a.ts"], JSON.stringify(numstat));
	}
});

// Found by the independent verify: a reason is a short code, never a message
// that can carry a path from the user's machine.
test("an exception reason names its error code, not its message", async () => {
	const tracker = new WorktreeChangesTracker(
		async () => ({ stdout: "worktree /repo\0\0", code: 0 }),
		() => async ([cmd]) => {
			if (cmd === "status") throw Object.assign(new Error("ENOENT: no such file or directory, open '/Users/someone/private/file'"), { code: "ENOENT" });
			return { code: 0, stdout: "" };
		},
		undefined,
		() => ["/repo"],
	);
	await tracker.start();
	assert.deepEqual(tracker.failedRootReasons, new Map([["/repo", "exception: ENOENT"]]));
});

test("failed root exception reasons do not expose paths in the message", async () => {
	const posix = "/opt/private/git-helper";
	const windows = String.raw`C:\private\helper`;
	const tracker = new WorktreeChangesTracker(
		async () => ({ code: 0, stdout: "worktree /repo\0\0" }),
		() => async ([cmd]) => {
			if (cmd === "status") throw Error(`spawn ${posix} ENOENT\nopen '${windows}' failed\n${"x".repeat(1000)}`);
			return { code: 0, stdout: "" };
		},
		undefined, () => ["/repo"],
	);
	await tracker.refresh();
	assert.deepEqual(tracker.failedRoots, ["/repo"]);
	const reason = tracker.failedRootReasons.get("/repo");
	assert.ok(reason?.startsWith("exception: "));
	assert.ok(reason.length <= 211);
	assert.doesNotMatch(reason, /[\r\n]/);
	assert.ok(!reason.includes(posix) && !reason.includes(windows));
});
