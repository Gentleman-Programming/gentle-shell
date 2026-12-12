import assert from "node:assert/strict";
import test from "node:test";
import { SidebarGitCards } from "../lib/git-cards.ts";
import { CHANGE_STATUS, WorktreeChangesTracker, changesModel, type ChangedFile, type ChangesModel, type GitRunner } from "../lib/shell-changes.ts";
import { shellUntrackedLines } from "../lib/shell-untracked-lines.ts";

// The GIT cards must paint the last good frame while a root switch is still
// loading, exactly like SidebarTree.setRoot: a switch never flashes a loading
// or error frame over the content the user was reading.

// Identity colors keep every row measurable: the assertions read the text the
// rail actually paints, not its role markup.
const theme = { fg: (_role: string, text: string) => text, bold: (text: string) => text };
const MAIN = "/main", WT = "/wt";

function fixture(settings = { history: true, diff: true }) {
	const holds = new Map<string, Promise<void>>();
	const releases = new Map<string, () => void>();
	const calls: Array<{ root: string; args: string[] }> = [];
	const extra = new Set<string>();
	const failures = new Set<string>();
	const rejections = new Set<string>();
	const historyHolds = new Map<string, Promise<void>>();
	let releaseHistory: (() => void) | undefined;
	const holdHistory = (root: string) => historyHolds.set(root, new Promise<void>(resolve => { releaseHistory = resolve; }));
	let publishes = 0;
	let delivered: string | undefined;
	let repaintError: Error | undefined;
	const failRepaint = () => repaintError = new Error("repaint failed");
	const hold = (root: string) => { holds.set(root, new Promise<void>(resolve => releases.set(root, resolve))); };
	const release = (root: string) => { const resolve = releases.get(root); holds.delete(root); releases.delete(root); resolve?.(); };
	const git = (root: string): GitRunner => async args => {
		calls.push({ root, args });
		const gate = holds.get(root);
		if (gate) await gate;
		if (args[0] === "symbolic-ref") await historyHolds.get(root);
		if (rejections.has(root)) throw new Error("reader failed");
		if (failures.has(root)) return { code: 128, stdout: "" };
		const name = root === MAIN ? "main" : "wt";
		if (args[0] === "symbolic-ref") return { code: 0, stdout: `${name}\n` };
		if (args[0] === "rev-parse") return { code: 0, stdout: "abc\n" };
		if (args[0] === "-c") return { code: 0, stdout: `* \x1eabc\x1f\x1f${name} history\x1e\n` };
		if (args[0] === "status") return { code: 0, stdout: ` M ${name}.ts\0${extra.has(root) ? "?? created.ts\0" : ""}` };
		if (args[0] === "diff") return { code: 0, stdout: `3\t1\t${name}.ts\n` };
		return { code: 0, stdout: "" };
	};
	const cards = new SidebarGitCards({
		git,
		untrackedLines: () => async () => 0,
		fileRevision: () => undefined,
		publish: () => {
			if (repaintError) {
				const error = repaintError;
				repaintError = undefined;
				throw error;
			}
			publishes++;
			delivered = cards.digest();
		},
	}, settings);
	const render = () => [...cards.historyRows(theme, 80, 4), ...cards.changesRows(theme, 80, 4)];
	const settle = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve)); };
	return { cards, calls, hold, release, render, settle, extra, failures, rejections, holdHistory, releaseHistory: () => releaseHistory?.(), publishes: () => publishes, failRepaint, delivered: () => delivered };
}

test("shared Changes recounts a same-size untracked rewrite with restored mtime", async () => {
	let bytes = Buffer.from("aaaa\n");
	let ctimeNs = 2_000_001n;
	const reads: string[] = [];
	const io = {
		lstat: async () => ({ isFile: () => true, size: bytes.length, mtimeMs: 1, mtimeNs: 1_000_000n, ctimeNs, dev: 1n, ino: 1n }),
		read: async (path: string, length: number, offset: number) => {
			reads.push(path);
			return bytes.subarray(offset, offset + length);
		},
	};
	const gitCalls: string[] = [];
	const git: GitRunner = async ([cmd]) => {
		gitCalls.push(cmd);
		return { code: 0, stdout: cmd === "worktree" ? `worktree ${MAIN}\0\0` : cmd === "rev-parse" ? "abc\n" : cmd === "status" ? "?? created.ts\0" : "" };
	};
	const tracker = new WorktreeChangesTracker(git, () => git, undefined, () => [MAIN], undefined, shellUntrackedLines(io));
	const cards = new SidebarGitCards({
		git: () => git,
		untrackedLines: root => async path => {
			const file: ChangedFile = { path, status: CHANGE_STATUS.UNTRACKED, added: 0, deleted: 0 };
			await shellUntrackedLines(io).beginScan()([{ root, files: [file] }]);
			return file.added;
		},
		fileRevision: () => undefined,
		publish() {},
	}, { history: false, diff: true });
	const row = () => cards.changesRows(theme, 80, 8).find(line => line.includes("created.ts"));
	cards.enter(MAIN);
	await cards.refreshDiff();
	assert.match(row() ?? "", /created\.ts.*\+1 \[diff\]/);
	const sharedTurn = async () => {
		reads.length = gitCalls.length = 0;
		const capture = Promise.withResolvers<ChangesModel | undefined>();
		const refresh = tracker.refresh({ root: MAIN, maxBytes: 1_000_000, resolve: capture.resolve });
		await Promise.all([refresh, cards.refreshDiff(() => capture.promise)]);
		assert.deepEqual(gitCalls, ["worktree", "rev-parse", "diff", "status"]);
	};
	await sharedTurn();
	assert.match(row() ?? "", /created\.ts.*\+1 \[diff\]/);
	assert.deepEqual(reads, ["/main/created.ts"]);
	await sharedTurn();
	assert.deepEqual(reads, []);

	bytes = Buffer.from("a\na\n\n");
	ctimeNs++; // One nanosecond later; size, mtime and inode are identical.
	await sharedTurn();
	assert.match(row() ?? "", /created\.ts.*\+3 \[diff\]/);
	assert.deepEqual(reads, ["/main/created.ts"]);
	await sharedTurn();
	assert.deepEqual(reads, []);
	const sharedRow = row();
	await cards.refreshDiff();
	assert.equal(row(), sharedRow, "the isolated direct reader agrees with the grouped count");
	assert.deepEqual(reads, ["/main/created.ts"]);
});

test("a newer direct refresh wins over a held shared turn on the same root", async () => {
	const f = fixture({ history: false, diff: true });
	f.cards.enter(WT); await f.settle();
	const held = Promise.withResolvers<ChangesModel | undefined>();
	const started = Promise.withResolvers<string>();
	const stale = f.cards.refreshDiff(root => { started.resolve(root); return held.promise; });
	assert.equal(await Promise.race([started.promise, Promise.resolve(undefined)]), WT);
	f.extra.add(WT);
	await f.cards.refreshDiff();
	assert.match(f.render().join("\n"), /created\.ts/);
	const before = f.publishes();
	held.resolve(changesModel([]));
	await stale;
	assert.match(f.render().join("\n"), /created\.ts/);
	assert.equal(f.publishes(), before);
});

test("a failed bounded fallback keeps the shared last-good Changes frame", async () => {
	const f = fixture({ history: false, diff: true });
	f.cards.enter(WT); await f.settle();
	f.hold(WT); f.calls.length = 0;
	const oldDirect = f.cards.refreshDiff();
	await f.settle();
	assert.deepEqual(f.calls.map(call => call.args[0]), ["diff", "status"]);
	f.calls.length = 0;
	await f.cards.refreshDiff(() => Promise.resolve(changesModel([])));
	assert.deepEqual(f.calls, []);
	assert.match(f.render().join("\n"), /No changes\./);
	const before = f.publishes();
	f.release(WT); await oldDirect;
	assert.match(f.render().join("\n"), /No changes\./);
	f.failures.add(WT);
	await f.cards.refreshDiff(() => Promise.reject(new Error("MAIN scan rejected")));
	assert.deepEqual(f.calls.map(call => call.args[0]), ["diff", "status"]);
	assert.match(f.render().join("\n"), /Counts unavailable/);
	assert.doesNotMatch(f.render().join("\n"), /No changes\./);
	assert.equal(f.publishes(), before + 1);
});

test("initial pending is not an error or a reusable settled snapshot", async () => {
	const f = fixture();
	f.hold(WT);
	f.cards.enter(WT);
	assert.doesNotMatch(f.render().join("\n"), /unavailable/);
	assert.match(f.render().join("\n"), /Loading/);
	f.cards.select(MAIN);
	await f.settle();
	const main = f.render();
	f.cards.select(WT);
	assert.deepEqual(f.render(), main, "an initial placeholder is not a last-good cached frame");
	f.release(WT);
	await f.settle();
	assert.match(f.render().join("\n"), /wt history/);
});

test("an answered initial failure is visible and history refresh can recover", async () => {
	const f = fixture();
	f.failures.add(WT);
	f.cards.enter(WT);
	await f.settle();
	assert.match(f.render().join("\n"), /history unavailable/);
	assert.match(f.render().join("\n"), /Counts unavailable/);
	assert.doesNotMatch(f.render().join("\n"), /Loading/);
	f.failures.delete(WT);
	await f.cards.refreshHistory();
	await f.cards.refreshDiff();
	assert.match(f.render().join("\n"), /wt history/);
	// A failed initial status read stays unavailable until a later change adds
	// a retry scan; refresh intentionally skips a failed initial start.
	assert.match(f.render().join("\n"), /Counts unavailable/);
});

test("Changes warns only for counts Git could not establish", async () => {
	let porcelain = " M text.ts\0";
	let numstat: Awaited<ReturnType<GitRunner>> = { code: 0, stdout: "0\t0\ttext.ts\n" };
	let renders = 0;
	const cards = new SidebarGitCards({
		git: () => async args => args[0] === "diff" ? numstat : { code: 0, stdout: porcelain },
		untrackedLines: () => async () => 25,
		fileRevision: () => undefined,
		publish: () => { renders++; },
	}, { history: false, diff: true });
	const rows = () => cards.changesRows(theme, 45, 8);
	const summary = () => rows()[1].trim();
	try {
		cards.enter(MAIN);
		await cards.refreshDiff();
		assert.equal(summary(), "+0 -0", "a numeric zero is a complete count");
		const complete = rows(), before = renders;
		numstat = { code: 0, stdout: "-\t-\ttext.ts\n" };
		await cards.refreshDiff();
		assert.equal(summary(), "Counts unavailable");
		assert.match(rows()[2], /text\.ts .*\[diff\]/);
		assert.notStrictEqual(rows(), complete, "count evidence invalidates a same-totals frame");
		assert.equal(renders, before + 1);
		porcelain += "?? notes.txt\0";
		await cards.refreshDiff();
		assert.equal(summary(), "+25 -0 · partial counts");
		for (numstat of [
			{ code: 1, stdout: "99\t9\ttext.ts\n" },
			{ code: 0, truncated: true, stdout: "99\t9\ttext.ts\n" },
			{ code: 0, stdout: "99\t9\tother.ts\n" },
		]) {
			await cards.refreshDiff();
			assert.equal(summary(), "+25 -0 · partial counts", "only complete matched numstat contributes to the summary");
			if (numstat.truncated) assert.equal(cards.model?.files.find(file => file.path === "text.ts")?.added, 99, "the file overlay seed still receives legacy counts");
		}
		porcelain = "?? notes.txt\0";
		await cards.refreshDiff();
		assert.equal(summary(), "+25 -0");
		porcelain = "";
		await cards.refreshDiff();
		assert.equal(summary(), "+0 -0");
		assert.match(rows()[2], /No changes\./);
	} finally { cards.dispose(); }
});

test("quoted Git paths contribute to direct and shared totals without changing legacy file counts", async () => {
	const run: GitRunner = async ([command]) => ({ code: 0, stdout: command === "diff"
		? '1\t0\t"caf\\303\\251.txt"\n2\t0\t"notes\\t=>.txt"\n'
		: command === "status" ? " M café.txt\0 M notes\t=>.txt\0" : command === "worktree" ? `worktree ${WT}\0\0` : "abc\n" });
	const tracker = new WorktreeChangesTracker(run, () => run, undefined, () => [WT]);
	const cards = new SidebarGitCards({ git: () => run, untrackedLines: () => async () => 0, fileRevision: () => undefined, publish() {} }, { history: false, diff: true });
	try {
		cards.enter(WT);
		await cards.refreshDiff();
		assert.equal(cards.changesRows(theme, 50, 6)[1].trim(), "+3 -0");
		assert.equal(cards.model?.added, 0, "the overlay seed still has legacy path matching");
		const capture = Promise.withResolvers<ChangesModel | undefined>();
		const update = cards.refreshDiff(() => capture.promise);
		await tracker.refresh({ root: WT, maxBytes: 1024, resolve: capture.resolve });
		await update;
		assert.equal(cards.changesRows(theme, 50, 6)[1].trim(), "+3 -0");
		assert.equal(tracker.model.added, 0, "MAIN totals retain legacy path matching");
	} finally { cards.dispose(); }
});

test("failed warm status invalidates the GIT summary but preserves rows and retries", async () => {
	let failure: Awaited<ReturnType<GitRunner>> | Error | undefined;
	const cards = new SidebarGitCards({
		git: () => async ([command]) => {
			if (command === "diff") return { code: 0, stdout: "1\t0\ta.txt\n" };
			if (failure instanceof Error) throw failure;
			return failure ?? { code: 0, stdout: " M a.txt\0" };
		},
		untrackedLines: () => async () => 0, fileRevision: () => undefined, publish() {},
	}, { history: false, diff: true });
	const rows = () => cards.changesRows(theme, 45, 8);
	try {
		cards.enter(WT);
		await cards.refreshDiff();
		assert.equal(rows()[1].trim(), "+1 -0");
		for (const outcome of [{ code: 1, stdout: "" }, { code: 0, truncated: true, stdout: " M phantom.txt\0" }, new Error("status read rejected")]) {
			failure = outcome;
			await cards.refreshDiff(async () => undefined);
			assert.equal(rows()[1].trim(), "Counts unavailable");
			assert.match(rows()[2], /a\.txt .*\[diff\]/, "last-good file actions remain available");
			failure = undefined;
			await cards.refreshDiff();
			assert.equal(rows()[1].trim(), "+1 -0", "retry restores the complete total");
		}
	} finally { cards.dispose(); }
});

test("an unchanged diff refresh retries an undelivered initial capture without losing its counts", async () => {
	const f = fixture({ history: false, diff: true });
	f.hold(WT);
	f.cards.enter(WT);
	const loading = f.delivered();
	assert.match(f.render().join("\n"), /Loading changes…/);
	f.failRepaint();
	f.release(WT);
	await f.settle();
	assert.strictEqual(f.delivered(), loading, "the host did not receive the settled frame");
	assert.equal(f.cards.statusRead, true, "a repaint failure is not a status read failure");
	assert.equal(f.cards.changesRows(theme, 80, 4)[1].trim(), "+3 -1");

	await assert.doesNotReject(f.cards.refreshDiff());
	assert.equal(f.delivered(), f.cards.digest());
	assert.equal(f.publishes(), 2);
	await f.cards.refreshDiff();
	assert.equal(f.publishes(), 2, "a delivered frame is not published again");
});

test("an unchanged history refresh retries an undelivered root switch", async () => {
	const f = fixture();
	f.cards.enter(WT);
	await f.settle();
	const lastGood = f.delivered();
	const published = f.publishes();
	f.holdHistory(MAIN);
	f.cards.select(MAIN);
	await f.settle();
	assert.equal(f.cards.paintedRoot, WT, "the diff alone cannot complete the root switch");
	assert.strictEqual(f.delivered(), lastGood);
	f.failRepaint();
	f.releaseHistory();
	await f.settle();
	assert.equal(f.cards.paintedRoot, MAIN);
	assert.match(f.render().join("\n"), /main history/);
	assert.strictEqual(f.delivered(), lastGood, "the host still has the previous root's frame");

	await assert.doesNotReject(f.cards.refreshHistory());
	assert.equal(f.delivered(), f.cards.digest());
	assert.match(f.render().join("\n"), /main\.ts/);
	assert.equal(f.publishes(), published + 1);
	await f.cards.refreshHistory();
	assert.equal(f.publishes(), published + 1);
});

test("synchronous repaint errors propagate and re-entry without readers retries delivery", () => {
	const f = fixture({ history: false, diff: false });
	const failure = f.failRepaint();
	assert.throws(() => f.cards.enter(WT), error => error === failure);
	assert.equal(f.publishes(), 0);
	assert.equal(f.delivered(), undefined);
	f.cards.leave();
	f.cards.enter(WT);
	assert.equal(f.delivered(), f.cards.digest());
	assert.deepEqual(f.calls, [], "repainting on re-entry doesn't need any new Git data");
	f.cards.leave();
	f.cards.enter(WT);
	assert.equal(f.publishes(), 1);
});

test("a failed diff load and its failed repaint do not reject a waiting refresh", async () => {
	const f = fixture({ history: false, diff: true });
	f.hold(WT);
	f.cards.enter(WT);
	const waiting = f.cards.refreshDiff();
	f.failRepaint();
	f.rejections.add(WT);
	f.release(WT);
	await assert.doesNotReject(waiting);
	assert.equal(f.cards.statusRead, false);
	assert.equal(f.delivered(), f.cards.digest());
	assert.match(f.render().join("\n"), /Counts unavailable/);
	assert.equal(f.publishes(), 2, "the waiting refresh retries the failed settled repaint");
});

test("refreshDiff contains repaint failure and retries on an identical scan", async () => {
	const f = fixture({ history: false, diff: true });
	f.cards.enter(WT);
	await f.settle();
	const before = f.delivered();
	const published = f.publishes();
	f.extra.add(WT);
	f.failRepaint();
	await assert.doesNotReject(f.cards.refreshDiff());
	assert.strictEqual(f.delivered(), before);
	assert.match(f.render().join("\n"), /created\.ts/);
	await assert.doesNotReject(f.cards.refreshDiff());
	assert.equal(f.delivered(), f.cards.digest());
	assert.equal(f.publishes(), published + 1);
});

test("disabling an unanswered card settles the selected root barrier", async () => {
	const f = fixture();
	f.cards.enter(WT);
	await f.settle();
	f.holdHistory(MAIN);
	f.cards.select(MAIN);
	await f.settle();
	assert.equal(f.cards.paintedRoot, WT);
	f.cards.configure({ history: false, diff: true });
	assert.equal(f.cards.paintedRoot, MAIN);
	assert.match(f.cards.changesRows(theme, 80, 4).join("\n"), /main\.ts/);
	const published = f.publishes();
	f.releaseHistory();
	await f.settle();
	assert.equal(f.publishes(), published, "disabled history cannot publish a stale completion");
});

test("A to B to A and disposal discard pending completions", async () => {
	const f = fixture();
	f.cards.enter(WT);
	await f.settle();
	const good = f.render();
	f.hold(MAIN);
	f.cards.select(MAIN);
	await f.settle();
	f.cards.select(WT);
	await f.settle();
	const published = f.publishes();
	f.release(MAIN);
	await f.settle();
	assert.deepEqual(f.render(), good);
	assert.equal(f.publishes(), published);
	f.hold(MAIN);
	f.cards.select(MAIN);
	await f.settle();
	f.cards.dispose();
	const disposed = f.publishes();
	f.release(MAIN);
	await f.settle();
	assert.equal(f.publishes(), disposed);
});

test("a root switch keeps painting the last good cards until the new root answers", async () => {
	const f = fixture();
	f.cards.enter(WT);
	await f.settle();
	const lastGood = f.render();
	assert.match(lastGood.join("\n"), /wt history/);
	assert.match(lastGood.join("\n"), /wt\.ts/);
	assert.doesNotMatch(lastGood.join("\n"), /unavailable/);
	const published = f.publishes();

	f.hold(MAIN);
	f.cards.select(MAIN);
	assert.equal(f.cards.selectedRoot, MAIN);
	assert.deepEqual(f.render(), lastGood, "the intermediate frame is the last good frame");
	await f.settle();
	assert.deepEqual(f.render(), lastGood, "every frame while the new root loads is the last good frame");
	assert.doesNotMatch(f.render().join("\n"), /history unavailable|Counts unavailable/);
	assert.equal(f.publishes(), published, "a deferred switch paints no intermediate content frame");

	f.release(MAIN);
	await f.settle();
	const swapped = f.render();
	assert.notDeepEqual(swapped, lastGood);
	assert.match(swapped.join("\n"), /main history/);
	assert.match(swapped.join("\n"), /main\.ts/);
	assert.doesNotMatch(swapped.join("\n"), /wt history|wt\.ts|unavailable/);
	assert.equal(f.publishes(), published + 1, "both loads coalesce into one content-changing frame");
	assert.equal(f.cards.paintedRoot, MAIN);
});

test("switching back to a visited root paints its cached cards at once", async () => {
	const f = fixture();
	f.cards.enter(WT);
	await f.settle();
	f.cards.select(MAIN);
	await f.settle();
	const mainRows = f.render();
	assert.match(mainRows.join("\n"), /main history/);
	f.hold(WT);
	f.cards.select(WT);
	const painted = f.render();
	assert.match(painted.join("\n"), /wt history/, "a visited root paints its cached frame without waiting");
	assert.doesNotMatch(painted.join("\n"), /main history|unavailable/);
	f.release(WT);
	await f.settle();
});

test("repeated cached-root reversals keep last-good eligibility during a held reload", async () => {
	const f = fixture();
	f.cards.enter(WT);
	await f.settle();
	const cached = f.render();
	f.cards.select(MAIN);
	await f.settle();
	f.hold(WT);
	f.cards.select(WT);
	assert.deepEqual(f.render(), cached);
	await f.settle();
	f.cards.select(MAIN);
	await f.settle();
	f.cards.select(WT);
	assert.equal(f.cards.paintedRoot, WT);
	assert.deepEqual(f.render(), cached, "an interrupted reload never revokes the settled cache");
	f.release(WT);
	await f.settle();
	assert.deepEqual(f.render(), cached);
});

test("re-entering the GIT tab paints the cached cards and publishes nothing when unchanged", async () => {
	const f = fixture();
	f.cards.enter(WT);
	await f.settle();
	f.cards.select(MAIN);
	await f.settle();
	const mainRows = f.render();
	f.cards.leave();
	const published = f.publishes();
	f.cards.enter(MAIN);
	assert.equal(f.cards.selectedRoot, MAIN, "re-entry keeps the selected root");
	assert.deepEqual(f.render(), mainRows, "no placeholder frame on re-entry");
	await f.settle();
	assert.deepEqual(f.render(), mainRows);
	assert.equal(f.publishes(), published, "an unchanged re-entry requests no repaint");
	assert.doesNotMatch(f.render().join("\n"), /unavailable/);
});

test("steady-state refreshes publish once and keep the painted root", async () => {
	const f = fixture();
	f.cards.enter(WT);
	await f.settle();
	const rows = f.render();
	const published = f.publishes();
	await f.cards.refreshHistory();
	assert.equal(f.publishes(), published, "an unchanged history capture requests no repaint");
	assert.deepEqual(f.render(), rows);
	// A new Git status while idle still refreshes the painted card, once.
	f.extra.add(WT);
	await f.cards.refreshDiff();
	assert.equal(f.publishes(), published + 1, "a changed scan repaints exactly one frame");
	assert.match(f.render().join("\n"), /created\.ts/);
	await f.cards.refreshDiff();
	assert.equal(f.publishes(), published + 1, "a repeated identical scan repaints nothing");
	f.cards.leave();
	const callsBefore = f.calls.length;
	await f.cards.refreshHistory();
	await f.cards.refreshDiff();
	assert.equal(f.calls.length, callsBefore, "a hidden GIT tab starts no reads");
});
import { visibleWidth } from "@earendil-works/pi-tui";

test("GIT card rows fill the rail width so the tinted surface has no bare notches", async () => {
	const f = fixture();
	f.cards.enter(MAIN);
	await f.settle();
	const rows = f.render();
	assert.ok(rows.length >= 5, `both cards are populated: ${rows.join(" | ")}`);
	for (const row of rows) assert.equal(visibleWidth(row), 80, JSON.stringify(row));
	// The Changes header keeps the exact-width, glyph-first shape every card
	// header needs: no panel indent, count intact at the right edge.
	const header = rows.find(row => row.includes("▾ CHANGES"))!;
	assert.ok(header, "the changes header row is painted");
	assert.ok(!header.startsWith("  "), "the header carries no panel indent");
	assert.match(header, /\d\s*$/, "the count survives at the right edge");
});

test("Changes rows never show a zero count; the header keeps the full totals", async () => {
	// One file of each kind: an added-only (+34 / no deletions), a deleted-only
	// (-5 / no additions), a mixed (+2 -1) and an untracked file (0 0). File
	// rows must never carry a zero part; the header keeps the full totals.
	const porcelain = ["A  dir/a-only.ts", "D  dir/d-only.ts", " M dir/mixed.ts", "?? dir/new.ts"].join("\x00") + "\x00";
	const numstat = ["34\t0\tdir/a-only.ts", "0\t5\tdir/d-only.ts", "2\t1\tdir/mixed.ts"].join("\n");
	const cards = new SidebarGitCards({
		git: () => async args => ({ code: 0, stdout: args[0] === "symbolic-ref" ? "main" : args[0] === "rev-parse" ? "abc" : args[0] === "-c" ? "* \x1eabc\x1f\x1ffeat: history\x1e" : args[0] === "status" ? porcelain : args[0] === "diff" ? numstat : "" }),
		untrackedLines: () => async () => 0,
		fileRevision: () => undefined,
		publish: () => {},
	}, { history: true, diff: true });
	cards.enter(MAIN);
	for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
	const text = [...cards.historyRows(theme, 80, 2), ...cards.changesRows(theme, 80, 8)].join("\n");
	assert.doesNotMatch(text, /[-+]0\b/, "no zero part in any file row");
	for (const row of text.split("\n")) {
		if (!row.includes("[diff]") || row.includes("▾")) continue;
		assert.ok(row.endsWith("[diff]"), `the diff tag sits flush on the right margin of every row: ${JSON.stringify(row)}`);
	}
	assert.match(text, /\+34 \[diff\]/, "added only shows its +");
	assert.match(text, /-5 \[diff\]/, "deleted only shows its -");
	assert.match(text, /\+2 -1 \[diff\]/, "mixed keeps both");
	assert.match(text, /new\.ts\s+\[diff\]/, "the untracked row shows no numbers");
	assert.equal(cards.changesRows(theme, 40, 9)[1].trim(), "+36 -6", "the header keeps the full totals");
});

for (const role of ["accent", "muted", "text", "success", "error", "warning", "bold"]) test(`changes cache follows mutable ${role} styles behind the same functions`, async () => {
	const f = fixture();
	f.cards.enter(MAIN);
	await f.settle();
	const palette: Record<string, number> = {};
	const paint = {
		fg: (role: string, text: string) => `\x1b[${palette[role] ?? 32}m${text}\x1b[0m`,
		bold: (text: string) => `\x1b[${palette.bold ?? 1}m${text}\x1b[0m`,
	};
	const draw = () => f.cards.changesRows(paint, 80, 4, 0, false, role === "warning");
	const before = draw();
	assert.strictEqual(draw(), before);
	palette[role] = role === "bold" ? 4 : 35;
	const after = draw();
	assert.notStrictEqual(after, before);
	assert.notDeepEqual(after, before, "the returned rows carry the changed style");
	assert.match(after.join("\n"), role === "bold" ? /\x1b\[4m/ : /\x1b\[35m/);
	assert.ok(after.every(row => visibleWidth(row) === 80), "style changes preserve layout");
	assert.strictEqual(draw(), after, "stable current styles reuse the rebuilt frame");
	f.cards.dispose();
});

test("changes style signatures preserve role boundaries", async () => {
	const f = fixture();
	f.cards.enter(MAIN);
	await f.settle();
	let changed = false;
	const paint = { fg: (role: string, text: string) => (role === "accent" ? changed ? "ab" : "a" : role === "muted" ? changed ? "c" : "bc" : "") + (text === "·" ? "" : text) };
	const draw = () => f.cards.changesRows(paint, 100, 4);
	const before = draw();
	changed = true;
	const after = draw();
	assert.notDeepEqual(after, before);
	assert.strictEqual(draw(), after);
	f.cards.dispose();
});

test("changes frames cache with bounded style probes and invalidate every render input", async () => {
	const f = fixture();
	f.cards.enter(MAIN);
	await f.settle();
	let colors = 0;
	let bolds = 0;
	const counted = { fg: (_role: string, text: string) => { colors++; return text; }, bold: (text: string) => { bolds++; return text; } };
	const draw = (width = 80, viewport = 4, offset = 0, collapsed = false, hovered = false, paint = counted) => f.cards.changesRows(paint, width, viewport, offset, collapsed, hovered);
	const hit = (render: () => string[]) => {
		const first = render();
		const before = [colors, bolds];
		assert.strictEqual(render(), first, "a hit reuses the single frame");
		assert.deepEqual([colors - before[0], bolds - before[1]], [6, 1], "a hit probes styles only, without reconstructing rows");
		return first;
	};
	const original = hit(() => draw());
	for (const render of [() => draw(60), () => draw(60, 3), () => draw(60, 3, 1), () => draw(60, 3, 1, true), () => draw(60, 3, 1, true, true), () => draw(60, 3, 1, true, true, { ...counted })]) {
		const before = colors;
		render();
		assert.ok(colors > before, "each changed key repaints");
	}
	assert.notStrictEqual(draw(), original, "only the most recent frame is retained");
	f.extra.add(MAIN);
	await f.cards.refreshDiff();
	assert.match(hit(() => draw()).join("\n"), /created\.ts/, "digest invalidates the frame");
	const main = draw();
	f.cards.select(WT);
	await f.settle();
	const wt = hit(() => draw());
	assert.notStrictEqual(wt, main, "roots do not share frames");
	assert.match(wt.join("\n"), /wt\.ts/);
	assert.doesNotMatch(wt.join("\n"), /main\.ts|created\.ts/);
	f.hold(MAIN);
	f.cards.select(MAIN);
	assert.strictEqual(draw(), main, "each root retains its own single frame");
	f.release(MAIN);
	await f.settle();
	f.cards.dispose();
});

test("changes cache follows placeholder settlement even without a model", async () => {
	let fail: (() => void) | undefined;
	const gate = new Promise<void>((_resolve, reject) => { fail = () => reject(new Error("runner failed")); });
	const cards = new SidebarGitCards({
		git: () => async () => { await gate; return { code: 0, stdout: "" }; },
		untrackedLines: () => async () => 0,
		fileRevision: () => undefined,
		publish: () => {},
	}, { history: false, diff: true });
	cards.enter(MAIN);
	const loading = cards.changesRows(theme, 80, 4);
	assert.match(loading.join("\n"), /Loading changes…/);
	assert.strictEqual(cards.changesRows(theme, 80, 4), loading);
	fail!();
	// Let the load settle without starting a second refresh, which can supply an empty model.
	await new Promise(resolve => setImmediate(resolve));
	const failed = cards.changesRows(theme, 80, 4);
	assert.equal(cards.model, undefined);
	assert.equal(cards.statusRead, false);
	assert.notStrictEqual(failed, loading, "settlement invalidates unchanged digest and status");
	assert.match(failed.join("\n"), /Counts unavailable/);
	assert.strictEqual(cards.changesRows(theme, 80, 4), failed);
	cards.leave();
	cards.enter(MAIN);
	assert.strictEqual(cards.changesRows(theme, 80, 4), failed, "a painted root stays settled during reload");
	await cards.refreshDiff();
	cards.dispose();
});

test("changes cache invalidates status independently of an unchanged empty digest", async () => {
	let unavailable = true;
	const cards = new SidebarGitCards({
		git: () => async () => ({ code: unavailable ? 128 : 0, stdout: "" }),
		untrackedLines: () => async () => 0,
		fileRevision: () => undefined,
		publish: () => {},
	}, { history: false, diff: true });
	cards.enter(MAIN);
	await cards.refreshDiff();
	const digest = cards.model?.digest;
	const failed = cards.changesRows(theme, 80, 4);
	assert.match(failed.join("\n"), /Counts unavailable/);
	assert.strictEqual(cards.changesRows(theme, 80, 4), failed);
	unavailable = false;
	// An unread initial status is retried on re-entry, not by the existing refresh path.
	cards.leave();
	cards.enter(MAIN);
	await cards.refreshDiff();
	assert.equal(cards.model?.digest, digest);
	assert.equal(cards.statusRead, true);
	const empty = cards.changesRows(theme, 80, 4);
	assert.notStrictEqual(empty, failed);
	assert.match(empty.join("\n"), /No changes\./);
	assert.strictEqual(cards.changesRows(theme, 80, 4), empty);
	cards.dispose();
});

test("digest-less changes models stay uncached and preserve sanitized exact-width rows", async () => {
	const f = fixture();
	f.cards.enter(MAIN);
	await f.settle();
	const model = f.cards.model!;
	const cached = f.cards.changesRows(theme, 40, 4);
	delete model.digest;
	model.files[0].path = "dir/unsafe\x1b[31m\n\tname.ts";
	model.files[0].added = 7;
	model.added = 7;
	model.gitCounts!.added = 7;
	const rows = f.cards.changesRows(theme, 40, 4);
	assert.notStrictEqual(rows, cached);
	assert.notStrictEqual(f.cards.changesRows(theme, 40, 4), rows, "no digest means no frame reuse");
	assert.equal(rows[1].trim(), "+7 -1");
	assert.match(rows[2], /unsafe  name\.ts/);
	assert.doesNotMatch(rows[2], /\x1b|\n|\t/);
	assert.ok(rows[2].endsWith("+7 -1 [diff]"));
	for (const row of rows) assert.equal(visibleWidth(row), 40);
	model.files[0].path = "renamed.ts";
	assert.match(f.cards.changesRows(theme, 40, 4).join("\n"), /renamed\.ts/);
	f.cards.dispose();
});
