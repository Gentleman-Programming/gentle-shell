import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmod, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { createConnection, createServer, Socket, type Server } from "node:net";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import nodeTest, { type TestContext } from "node:test";
const test = process.platform === "win32" ? nodeTest.skip : nodeTest;
import { ActiveSessionClient, ActiveSessionClientError, PeerPausedError, ActiveSessionListener, FrameDecoder, MAX_FRAME_BYTES, SessionPresenceError, SessionPresenceRegistry, TransportProtocolError, encodeAckFrame, encodeNotificationFrame, feasibleProfileHashLength, isSafeRuntimeAncestor, isSafeRuntimeParent, runtimeParentCandidates, runtimeSocketDirectory, selectRuntimeParent, type PresenceRecord, type ReceivedNotification } from "../lib/agents-session-transport.ts";

async function registry(t: TestContext, beforeCandidateOpen?: () => Promise<void>) {
	const home = await mkdtemp(join(tmpdir(), "g-"));
	await chmod(home, 0o755);
	await mkdir(join(home, "gentle-agents"), { mode: 0o755 });
	t.after(() => rm(home, { recursive: true, force: true }));
	return SessionPresenceRegistry.create(home, beforeCandidateOpen);
}

const mode = async (path: string) => (await lstat(path)).mode & 0o777;
const boundedSubprocess = (command: string, args: string[], timeoutMs: number) => new Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string; timedOut: boolean }>((resolveChild, rejectChild) => {
	const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
	let stdout = "", stderr = "", timedOut = false;
	const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, timeoutMs);
	child.stdout.on("data", (chunk: Buffer) => { stdout += chunk; });
	child.stderr.on("data", (chunk: Buffer) => { stderr += chunk; });
	child.once("error", (error) => { clearTimeout(timer); rejectChild(error); });
	child.once("close", (code, signal) => { clearTimeout(timer); resolveChild({ code, signal, stdout, stderr, timedOut }); });
});
const exitedPid = async () => {
	const proc = spawn(process.execPath, ["--eval", ""], { stdio: "ignore" });
	const pid = proc.pid;
	assert.ok(typeof pid === "number" && pid > 0, "spawned child has a PID");
	await once(proc, "close");
	assert.throws(() => process.kill(pid, 0), { code: "ESRCH" }, "exited child PID is definitely dead");
	return pid;
};

const rejected = async (operation: Promise<unknown>, code: string, unsafe = "") => {
	await assert.rejects(operation, (error: unknown) => {
		assert.ok(error instanceof SessionPresenceError);
		assert.equal(error.code, code);
		assert.equal(unsafe ? error.message.includes(unsafe) : false, false);
		return true;
	});
};

test("preserves both shared parent modes while creating private transport directories", async (t) => {
	const transport = await registry(t);
	assert.equal(await mode(transport.paths.root), 0o700);
	assert.equal(await mode(transport.paths.presence), 0o700);
	assert.equal(await mode(transport.paths.sockets), 0o700);
	assert.equal(await mode(join(transport.paths.root, "..", "..")), 0o755, "agentHome remains host-owned");
	assert.equal(await mode(join(transport.paths.root, "..")), 0o755, "gentle-agents remains host-owned");
});

test("accepts only private-owned or sticky world-writable runtime parents", () => {
	const current = process.getuid!(), foreign = current === 1 ? 2 : 1;
	const parent = (mode: number, uid: number, directory = true, symlink = false) => ({ mode, uid, isDirectory: () => directory, isSymbolicLink: () => symlink });
	assert.equal(isSafeRuntimeParent(parent(0o700, current)), true, "private owned parent is safe");
	assert.equal(isSafeRuntimeParent(parent(0o777, current)), false, "non-sticky world-writable owned parent is unsafe");
	assert.equal(isSafeRuntimeParent(parent(0o770, current)), false, "group-writable owned parent is unsafe");
	assert.equal(isSafeRuntimeParent(parent(0o1777, current)), true, "current-user sticky parent is safe");
	assert.equal(isSafeRuntimeParent(parent(0o1777, 0)), true, "root-owned sticky parent is safe");
	assert.equal(isSafeRuntimeParent(parent(0o1777, foreign)), false, "foreign-owned sticky parent is unsafe");
	assert.equal(isSafeRuntimeParent(parent(0o755, foreign)), false, "foreign read-only parent is rejected conservatively");
	assert.equal(isSafeRuntimeParent(parent(0o1777, foreign, true, true)), false, "symlinked parent is unsafe");
	assert.equal(isSafeRuntimeParent(parent(0o1777, foreign, false)), false, "non-directory parent is unsafe");
});

test("accepts only non-replaceable runtime ancestors", () => {
	const current = process.getuid!(), foreign = current === 1 ? 2 : 1;
	const ancestor = (mode: number, uid: number, directory = true, symlink = false) => ({ mode, uid, isDirectory: () => directory, isSymbolicLink: () => symlink });
	assert.equal(isSafeRuntimeAncestor(ancestor(0o700, current), "linux"), true, "private owned ancestor is safe");
	assert.equal(isSafeRuntimeAncestor(ancestor(0o755, current), "linux"), true, "non-writable-by-others owned ancestor is safe");
	assert.equal(isSafeRuntimeAncestor(ancestor(0o755, 0), "linux"), true, "root-owned 0755 ancestor is safe");
	assert.equal(isSafeRuntimeAncestor(ancestor(0o1777, 0), "linux"), true, "root-owned sticky ancestor is safe");
	assert.equal(isSafeRuntimeAncestor(ancestor(0o1777, current), "linux"), true, "current-user sticky ancestor is safe");
	assert.equal(isSafeRuntimeAncestor(ancestor(0o1770, current), "linux"), true, "current-user sticky group-writable ancestor is safe");
	assert.equal(isSafeRuntimeAncestor(ancestor(0o777, current), "linux"), false, "non-sticky world-writable owned ancestor is unsafe");
	assert.equal(isSafeRuntimeAncestor(ancestor(0o777, 0), "linux"), false, "non-sticky world-writable root ancestor is unsafe");
	assert.equal(isSafeRuntimeAncestor(ancestor(0o770, current), "linux"), false, "non-sticky group-writable owned ancestor is unsafe");
	assert.equal(isSafeRuntimeAncestor(ancestor(0o775, 0), "linux"), false, "non-sticky group-writable root ancestor is unsafe");
	assert.equal(isSafeRuntimeAncestor(ancestor(0o755, foreign), "linux"), false, "foreign-owned ancestor is unsafe on Linux");
	assert.equal(isSafeRuntimeAncestor(ancestor(0o1777, foreign), "linux"), false, "foreign-owned sticky ancestor is unsafe on Linux");
	const originalGetuid = process.getuid;
	try {
		// Mock a non-system Android app UID so AID_SYSTEM (1000) exercises the
		// Android system-owner branch regardless of the host runner's UID.
		process.getuid = () => 10234;
		assert.equal(isSafeRuntimeAncestor(ancestor(0o771, 1000), "android"), true, "Android AID_SYSTEM 0771 ancestor (/data, /data/data) is safe for non-system app UID");
		assert.equal(isSafeRuntimeAncestor(ancestor(0o1777, 1000), "android"), true, "Android AID_SYSTEM sticky ancestor is safe for non-system app UID");
		assert.equal(isSafeRuntimeAncestor(ancestor(0o777, 1000), "android"), false, "Android AID_SYSTEM non-sticky world-writable ancestor is unsafe");
		assert.equal(isSafeRuntimeAncestor(ancestor(0o771, 1000), "linux"), false, "non-root uid 1000 0771 ancestor is rejected outside Android");
		assert.equal(isSafeRuntimeAncestor(ancestor(0o771, 10234), "android"), false, "current app user's own non-sticky group-writable 0771 ancestor stays rejected on Android");
		assert.equal(isSafeRuntimeAncestor(ancestor(0o700, 10234), "android"), true, "current app user's own private 0700 ancestor is safe on Android");
		process.getuid = () => 1000;
		assert.equal(isSafeRuntimeAncestor(ancestor(0o771, 1000), "android"), false, "uid 1000 current-user branch still rejects non-sticky group-writable 0771");
	} finally {
		process.getuid = originalGetuid;
	}
	assert.equal(isSafeRuntimeAncestor(ancestor(0o755, 0, true, true), "linux"), false, "symlinked ancestor is unsafe");
	assert.equal(isSafeRuntimeAncestor(ancestor(0o755, 0, false), "linux"), false, "non-directory ancestor is unsafe");
});

const parentFixture = async (t: TestContext, root = tmpdir()) => {
	const base = await realpath(await mkdtemp(join(root, "g-p-")));
	const dirs = [base];
	t.after(async () => {
		for (const dir of dirs) await chmod(dir, 0o700).catch(() => {});
		await rm(base, { recursive: true, force: true });
	});
	const child = async (name: string, permissions: number) => {
		const path = join(base, name);
		await mkdir(path);
		await chmod(path, permissions);
		dirs.push(path);
		return path;
	};
	return { base, child };
};

test("builds deduplicated absolute runtime parent candidates with /tmp preferred and session scratch unwrapped", () => {
	assert.deepEqual(runtimeParentCandidates({}, "/tmp"), ["/tmp"]);
	assert.deepEqual(runtimeParentCandidates({ TMPDIR: "/data/data/com.termux/files/usr/tmp" }, "/data/data/com.termux/files/usr/tmp"), ["/tmp", "/data/data/com.termux/files/usr/tmp"]);
	assert.deepEqual(runtimeParentCandidates({ TMPDIR: "/data/data/com.termux/files/usr/tmp/gp1234Ab" }, "/data/data/com.termux/files/usr/tmp/gp1234Ab"), ["/tmp", "/data/data/com.termux/files/usr/tmp"]);
	assert.deepEqual(runtimeParentCandidates({ TMPDIR: "/data/data/com.termux/files/usr/tmp/gp1234Ab/ga5678Cd/" }, "/data/data/com.termux/files/usr/tmp/gp1234Ab/ga5678Cd"), ["/tmp", "/data/data/com.termux/files/usr/tmp"]);
	assert.deepEqual(runtimeParentCandidates({ TMPDIR: "/tmp/gp1234Ab" }, "/tmp/gp1234Ab"), ["/tmp"]);
	assert.deepEqual(runtimeParentCandidates({ TMPDIR: "/gp1234Ab" }, "/gp1234Ab"), ["/tmp", "/gp1234Ab"]);
	assert.deepEqual(runtimeParentCandidates({ TMPDIR: "/custom/tmp" }, "/var/tmp"), ["/tmp", "/custom/tmp", "/var/tmp"]);
	assert.deepEqual(runtimeParentCandidates({ TMPDIR: "/tmp/" }, "/tmp"), ["/tmp"]);
	assert.deepEqual(runtimeParentCandidates({ TMPDIR: "/custom/tmp/" }, "/custom/tmp"), ["/tmp", "/custom/tmp"]);
	assert.deepEqual(runtimeParentCandidates({ TMPDIR: "relative/tmp" }, "/var/tmp"), ["/tmp", "/var/tmp"]);
	assert.deepEqual(runtimeParentCandidates({ TMPDIR: "" }, "also/relative"), ["/tmp"]);
	assert.deepEqual(runtimeParentCandidates({ TMPDIR: "./tmp" }, "./fallback"), ["/tmp"]);
});

test("computes exact profile hash lengths across desktop, Termux, and floor boundaries", () => {
	assert.equal(feasibleProfileHashLength("/tmp/gentle-pi-1000"), 32, "Linux /tmp fits the full 32-char hash");
	assert.equal(feasibleProfileHashLength("/private/tmp/gentle-pi-501"), 32, "macOS /private/tmp fits the full 32-char hash");
	assert.equal(feasibleProfileHashLength("/data/data/com.termux/files/usr/tmp/gentle-pi-10234"), 20, "Termux 35-byte $PREFIX/tmp with 5-digit UID truncates to 20 chars");
	const exactFloorUserRoot = `/${"u".repeat(54)}`;
	assert.equal(Buffer.byteLength(exactFloorUserRoot), 55);
	assert.equal(feasibleProfileHashLength(exactFloorUserRoot), 16, "exact 16-char floor fits 100 bytes");
	assert.equal(feasibleProfileHashLength(`${exactFloorUserRoot}x`), undefined, "one byte past the 16-char floor is rejected");
});

test("falls back to the next safe runtime parent when earlier candidates are unsafe or missing", async (t) => {
	const { base, child } = await parentFixture(t);
	const worldWritable = await child("unsafe-777", 0o777);
	const groupWritable = await child("unsafe-770", 0o770);
	const privateSafe = await child("safe-700", 0o700);
	const stickySafe = await child("safe-1777", 0o1777);
	const symlinkSafe = join(base, "link-safe");
	await symlink(privateSafe, symlinkSafe);
	const missing = join(base, "missing");
	assert.equal(await selectRuntimeParent([worldWritable, privateSafe]), await realpath(privateSafe), "falls back past non-sticky 0777 to private 0700 parent");
	assert.equal(await selectRuntimeParent([groupWritable, stickySafe]), await realpath(stickySafe), "falls back past group-writable 0770 to sticky 1777 parent");
	assert.equal(await selectRuntimeParent([missing, worldWritable, "relative/tmp", stickySafe]), await realpath(stickySafe), "skips missing, unsafe, and relative candidates");
	assert.equal(await selectRuntimeParent([worldWritable, symlinkSafe]), await realpath(privateSafe), "resolves a symlinked safe fallback to its realpath");
	const hostSafe = await selectRuntimeParent();
	const profile = join(base, "profile");
	const sockets = await runtimeSocketDirectory(profile, [worldWritable, hostSafe]);
	t.after(() => rm(sockets, { recursive: true, force: true }));
	const currentUid = String(process.getuid!());
	const expectedUserRoot = join(hostSafe, `gentle-pi-${currentUid}`);
	const expectedHashLength = feasibleProfileHashLength(expectedUserRoot);
	assert.ok(expectedHashLength !== undefined && expectedHashLength >= 16, "selected host parent fits at least the 16-char hash floor");
	assert.equal(sockets.startsWith(`${hostSafe}/`), true, "runtimeSocketDirectory uses the selected fallback parent");
	assert.equal(await mode(sockets), 0o700, "profile socket directory stays private 0700");
	assert.equal(basename(sockets).length, expectedHashLength, "selected fallback parent keeps the longest profile hash that fits");
	assert.equal(basename(sockets), createHash("sha256").update(profile).digest("hex").slice(0, expectedHashLength), "selected fallback parent uses a prefix of the profile SHA-256 hash");
});

test("rejects fallback runtime parents nested under non-sticky shared-writable ancestors", async (t) => {
	const { base, child } = await parentFixture(t);
	const unsafeWorld = await child("anc-777", 0o777);
	const nestedWorld = join(unsafeWorld, "safe-700");
	await mkdir(nestedWorld);
	await chmod(nestedWorld, 0o700);
	const unsafeGroup = await child("anc-770", 0o770);
	const nestedGroup = join(unsafeGroup, "safe-700");
	await mkdir(nestedGroup);
	await chmod(nestedGroup, 0o700);
	const linkToNested = join(base, "link-nested");
	await symlink(nestedWorld, linkToNested);
	const stickyAnc = await child("anc-1777", 0o1777);
	const nestedSticky = join(stickyAnc, "safe-700");
	await mkdir(nestedSticky);
	await chmod(nestedSticky, 0o700);
	assert.equal(await selectRuntimeParent([nestedWorld, nestedGroup, linkToNested, nestedSticky]), await realpath(nestedSticky), "rejects candidates under non-sticky 0777/0770 ancestors and accepts sticky ancestor");
	await rejected(selectRuntimeParent([nestedWorld]), "unsafe_path", nestedWorld);
	await rejected(selectRuntimeParent([nestedGroup]), "unsafe_path", nestedGroup);
	await rejected(selectRuntimeParent([linkToNested]), "unsafe_path", linkToNested);
	await rejected(runtimeSocketDirectory(join(base, "profile"), [nestedWorld, nestedGroup]), "unsafe_path", nestedWorld);
});

test("truncates the profile hash to fit a Termux-length parent while preserving desktop paths", async (t) => {
	const writableRoot = await selectRuntimeParent();
	const { base, child } = await parentFixture(t, writableRoot);
	const unsafe = await child("u", 0o777);
	const pad = 36 - Buffer.byteLength(base) - 1;
	const termuxParent = pad > 0 ? await child("t".repeat(pad), 0o700) : writableRoot;
	if (pad > 0) assert.equal(Buffer.byteLength(termuxParent), 36, "synthetic Termux parent is exactly 36 bytes");
	const profile = join(base, "termux-profile");
	const sockets = await runtimeSocketDirectory(profile, [unsafe, termuxParent]);
	if (pad <= 0) t.after(() => rm(sockets, { recursive: true, force: true }));
	const currentUid = String(process.getuid!());
	const expectedUserRoot = join(termuxParent, `gentle-pi-${currentUid}`);
	const expectedHashLength = feasibleProfileHashLength(expectedUserRoot);
	assert.ok(expectedHashLength !== undefined && expectedHashLength >= 16, "selected parent fits at least the 16-char hash floor");
	if (pad > 0) assert.ok(expectedHashLength < 32, "Termux-length parent truncates within [16, 32)");
	assert.equal(sockets.startsWith(`${termuxParent}/`), true, "sockets dir is created under the Termux-length parent");
	assert.equal(await mode(expectedUserRoot), 0o700, "user root under Termux-length parent is private 0700");
	assert.equal(await mode(sockets), 0o700, "profile socket directory under Termux-length parent is private 0700");
	assert.equal(basename(sockets).length, expectedHashLength, "profile segment is truncated to the exact longest fit");
	assert.equal(basename(sockets), createHash("sha256").update(profile).digest("hex").slice(0, expectedHashLength), "truncated profile segment is a prefix of the profile SHA-256 hash");
	assert.ok(Buffer.byteLength(join(sockets, `${"a".repeat(22)}.sock`)) <= 100, "full socket endpoint stays within the 100-byte bound");
});

test("skips safe parents that cannot fit the 16-char hash floor without creating directories, and keeps privateDirectory failures hard", async (t) => {
	const writableRoot = await selectRuntimeParent();
	const { base, child } = await parentFixture(t, writableRoot);
	const currentUid = String(process.getuid!());
	const maxFeasibleParentBytes = 100 - (1 + "gentle-pi-".length + currentUid.length + 1 + 16 + 1 + 27);
	const exactFloorPad = maxFeasibleParentBytes - Buffer.byteLength(base) - 1;

	if (exactFloorPad > 0) {
		const exactFloor = await child("f".repeat(exactFloorPad), 0o700);
		const floorSockets = await runtimeSocketDirectory(join(base, "floor-profile"), [exactFloor]);
		assert.equal(basename(floorSockets).length, 16, "parent at the exact 16-char floor succeeds with a 16-char hash");
		assert.equal(Buffer.byteLength(join(floorSockets, `${"a".repeat(22)}.sock`)), 100, "exact-floor endpoint hits the 100-byte bound exactly");
	}

	const tooLongOneByte = await child("l".repeat(Math.max(1, exactFloorPad + 1)), 0o700);
	const shortSafe = exactFloorPad > 0 ? await child("s", 0o700) : writableRoot;
	const fallbackSockets = await runtimeSocketDirectory(join(base, "fallback-profile"), [tooLongOneByte, shortSafe]);
	if (exactFloorPad <= 0) t.after(() => rm(fallbackSockets, { recursive: true, force: true }));
	assert.equal(fallbackSockets.startsWith(`${shortSafe}/`), true, "falls through past a too-long safe parent to the next feasible safe parent");
	assert.equal(await mode(fallbackSockets), 0o700);
	assert.deepEqual(await readdir(tooLongOneByte), [], "infeasible parent is skipped before creating gentle-pi-<uid>");

	await rejected(runtimeSocketDirectory(join(base, "reject-profile"), [tooLongOneByte]), "unsafe_path", tooLongOneByte);
	assert.deepEqual(await readdir(tooLongOneByte), [], "rejected infeasible parent has no leftover directories");

	if (Buffer.byteLength(join(base, "b")) <= maxFeasibleParentBytes) {
		const badRootParent = await child("b", 0o700);
		const unusedFallback = await child("n", 0o700);
		const badUserRoot = join(badRootParent, `gentle-pi-${currentUid}`);
		await mkdir(badUserRoot, { mode: 0o755 });
		await chmod(badUserRoot, 0o755);
		await rejected(runtimeSocketDirectory(join(base, "bad-root-profile"), [badRootParent, unusedFallback]), "unsafe_path", badRootParent);
		assert.deepEqual(await readdir(unusedFallback), [], "privateDirectory validation failure stays hard and does not fall back");
	}
});

test("unwraps session and subagent scratch TMPDIRs so Termux sessions share one feasible socket directory", async (t) => {
	const writableRoot = await selectRuntimeParent();
	const { base, child } = await parentFixture(t, writableRoot);
	const home = join(base, "profile-home");
	await mkdir(join(home, "gentle-agents"), { recursive: true, mode: 0o755 });
	const unsafe = await child("u", 0o777);
	const pad = 36 - Buffer.byteLength(base) - 1;
	const sharedTmp = pad > 0 ? await child("t".repeat(pad), 0o700) : writableRoot;
	const scratchA = join(sharedTmp, "gp1111Aa");
	const scratchB = join(sharedTmp, "gp2222Bb");
	const subagentScratch = join(scratchA, "ga3333Cc");
	await mkdir(subagentScratch, { recursive: true, mode: 0o700 });
	await mkdir(scratchB, { mode: 0o700 });
	t.after(async () => {
		await rm(scratchA, { recursive: true, force: true });
		await rm(scratchB, { recursive: true, force: true });
	});
	// Simulate /tmp unavailable by replacing the leading /tmp candidate with an unsafe directory.
	const candidatesFor = (scratchDir: string) => [unsafe, ...runtimeParentCandidates({ TMPDIR: scratchDir }, scratchDir).slice(1)];
	const regA = await SessionPresenceRegistry.create(home, undefined, candidatesFor(scratchA));
	const regB = await SessionPresenceRegistry.create(home, undefined, candidatesFor(scratchB));
	const regSub = await SessionPresenceRegistry.create(home, undefined, candidatesFor(subagentScratch));
	if (pad <= 0) t.after(() => rm(regA.paths.sockets, { recursive: true, force: true }));
	assert.equal(regA.paths.sockets.startsWith(`${sharedTmp}/`), true, "session scratch unwraps to the shared parent");
	assert.equal(regB.paths.sockets, regA.paths.sockets, "second session with different gpXXXXXX scratch shares the exact socket directory");
	assert.equal(regSub.paths.sockets, regA.paths.sockets, "nested subagent gaXXXXXX scratch shares the exact socket directory");
	const received: ReceivedNotification[] = [];
	const listener = new ActiveSessionListener(regA, "session-a", async (notification) => { received.push(notification); });
	const client = new ActiveSessionClient(regB, "session-b");
	t.after(async () => { client.close(); await listener.close(); });
	await listener.start();
	assert.deepEqual(await regB.list("session-b"), [{ sessionId: "session-a", reachability: "unknown" }], "peer discovery succeeds across sessions with different scratch TMPDIRs");
	assert.deepEqual(await regB.resolve("session-a"), listener.record);
	assert.deepEqual(await client.sendNotification("session-a", "hello from scratch B", { id: "scratch-msg-1" }), { id: "scratch-msg-1", accepted: true });
	assert.deepEqual(received, [{ id: "scratch-msg-1", senderSessionId: "session-b", message: "hello from scratch B" }]);
});

test("shares a pinned runtime parent across registries with different session temp directories when /tmp is unavailable", async (t) => {
	const writableRoot = await selectRuntimeParent();
	const { base, child } = await parentFixture(t, writableRoot);
	const currentUid = String(process.getuid!());
	const maxFeasibleParentBytes = 100 - (1 + "gentle-pi-".length + currentUid.length + 1 + 16 + 1 + 27);
	if (Buffer.byteLength(join(base, "a")) > maxFeasibleParentBytes) {
		t.skip("host writable temp root cannot fit two distinct child runtime parents under the 100-byte socket bound");
		return;
	}
	const home = join(base, "shared-profile");
	await mkdir(join(home, "gentle-agents"), { recursive: true, mode: 0o755 });
	const unsafe = await child("u", 0o777);
	const sessionTmpA = await child("a", 0o700);
	const sessionTmpB = await child("b", 0o700);
	const regA = await SessionPresenceRegistry.create(home, undefined, [unsafe, sessionTmpA]);
	assert.equal(regA.paths.sockets.startsWith(`${sessionTmpA}/`), true, "first session selects its safe fallback parent");
	assert.equal(await mode(join(regA.paths.root, "runtime-parent")), 0o600, "pinned runtime-parent metadata stays private 0600");
	const regB = await SessionPresenceRegistry.create(home, undefined, [unsafe, sessionTmpB]);
	assert.equal(regB.paths.sockets, regA.paths.sockets, "second session with a different TMPDIR reuses the profile's pinned runtime parent");
	assert.equal(await runtimeSocketDirectory(home, [unsafe, sessionTmpB]), regA.paths.sockets, "runtimeSocketDirectory consumers (such as intercom) reuse the same pinned parent");
	const received: ReceivedNotification[] = [];
	const listener = new ActiveSessionListener(regA, "peer-a", async (notification) => { received.push(notification); });
	const client = new ActiveSessionClient(regB, "peer-b");
	t.after(async () => { client.close(); await listener.close(); });
	await listener.start();
	assert.deepEqual(await regB.list("peer-b"), [{ sessionId: "peer-a", reachability: "unknown" }], "peer discovery works across registries initialized with different session temp directories");
	assert.deepEqual(await regB.resolve("peer-a"), listener.record);
	assert.deepEqual(await client.sendNotification("peer-a", "cross-session ping", { id: "pinned-msg-1" }), { id: "pinned-msg-1", accepted: true });
	assert.deepEqual(received, [{ id: "pinned-msg-1", senderSessionId: "peer-b", message: "cross-session ping" }]);
	client.close();
	await listener.close();
	// If the pinned parent becomes unsafe or disappears, a new session falls back cleanly and replaces the pin.
	await chmod(sessionTmpA, 0o777);
	const regC = await SessionPresenceRegistry.create(home, undefined, [unsafe, sessionTmpB]);
	assert.equal(regC.paths.sockets.startsWith(`${sessionTmpB}/`), true, "unsafe pinned parent is ignored in favor of the next safe fallback");
	assert.equal(JSON.parse(await readFile(join(regC.paths.root, "runtime-parent"), "utf8")), await realpath(sessionTmpB), "stale pinned runtime-parent is atomically updated");
	// A symlinked or malformed runtime-parent file is ignored and atomically replaced.
	const pinFile = join(regC.paths.root, "runtime-parent");
	await rm(pinFile);
	await symlink(sessionTmpB, pinFile);
	const regD = await SessionPresenceRegistry.create(home, undefined, [unsafe, sessionTmpB]);
	assert.equal((await lstat(pinFile)).isSymbolicLink(), false, "symlinked runtime-parent is replaced with a regular file");
	assert.equal(regD.paths.sockets, regC.paths.sockets);
});

test("preserves trailing whitespace in a pinned runtime parent even when the trimmed sibling exists", async (t) => {
	const writableRoot = await selectRuntimeParent();
	const { base, child } = await parentFixture(t, writableRoot);
	const currentUid = String(process.getuid!());
	const maxFeasibleParentBytes = 100 - (1 + "gentle-pi-".length + currentUid.length + 1 + 16 + 1 + 27);
	if (Buffer.byteLength(join(base, "w ")) > maxFeasibleParentBytes) {
		t.skip("host writable temp root cannot fit trailing-whitespace child runtime parents under the 100-byte socket bound");
		return;
	}
	const home = join(base, "ws-profile");
	await mkdir(join(home, "gentle-agents"), { recursive: true, mode: 0o755 });
	const unsafe = await child("u", 0o777);
	const trimmedSibling = await child("w", 0o700);
	const trailingSpace = await child("w ", 0o700);
	const otherFallback = await child("o", 0o700);
	const regA = await SessionPresenceRegistry.create(home, undefined, [unsafe, trailingSpace]);
	const regB = await SessionPresenceRegistry.create(home, undefined, [unsafe, otherFallback]);
	assert.equal(regA.paths.sockets.startsWith(`${trailingSpace}/`), true, "first registry selects the trailing-whitespace parent");
	assert.equal(regB.paths.sockets, regA.paths.sockets, "second registry preserves trailing whitespace and does not adopt the trimmed sibling");
	assert.equal(await runtimeSocketDirectory(home, [unsafe, otherFallback]), regA.paths.sockets, "runtimeSocketDirectory preserves trailing whitespace in the pinned parent");
	assert.deepEqual(await readdir(trimmedSibling), [], "trimmed sibling directory is never adopted or created in");
	const listener = new ActiveSessionListener(regA, "ws-peer", async () => {});
	t.after(() => listener.close());
	await listener.start();
	assert.deepEqual(await regB.resolve("ws-peer"), listener.record);
});

test("coordinates concurrent stale-pin and malformed-pin replacement across creators and socket helpers", async (t) => {
	const writableRoot = await selectRuntimeParent();
	const { base, child } = await parentFixture(t, writableRoot);
	const currentUid = String(process.getuid!());
	const maxFeasibleParentBytes = 100 - (1 + "gentle-pi-".length + currentUid.length + 1 + 16 + 1 + 27);
	if (Buffer.byteLength(join(base, "c")) > maxFeasibleParentBytes) {
		t.skip("host writable temp root cannot fit distinct child runtime parents under the 100-byte socket bound");
		return;
	}
	const unsafe = await child("u", 0o777);
	const fallbackA = await child("a", 0o700);
	const fallbackB = await child("b", 0o700);
	const fallbackC = await child("c", 0o700);

	for (const [index, scenario] of (["stale", "malformed", "symlink"] as const).entries()) {
		const home = join(base, `race-${scenario}`);
		await mkdir(join(home, "gentle-agents"), { recursive: true, mode: 0o755 });
		const staleDir = await child(`s${index}`, 0o700);
		const seed = await SessionPresenceRegistry.create(home, undefined, [unsafe, staleDir]);
		const pinFile = join(seed.paths.root, "runtime-parent");
		if (scenario === "stale") {
			await chmod(staleDir, 0o777);
		} else if (scenario === "malformed") {
			await writeFile(pinFile, "{broken-json", { mode: 0o600 });
		} else {
			await rm(pinFile);
			await symlink(fallbackA, pinFile);
		}
		const [regA, regB, helperSockets] = await Promise.all([
			SessionPresenceRegistry.create(home, undefined, [unsafe, fallbackA]),
			SessionPresenceRegistry.create(home, undefined, [unsafe, fallbackB]),
			runtimeSocketDirectory(home, [unsafe, fallbackC]),
		]);
		assert.equal(regB.paths.sockets, regA.paths.sockets, `${scenario}: concurrent creators converge on the same socket root`);
		assert.equal(helperSockets, regA.paths.sockets, `${scenario}: concurrent runtimeSocketDirectory converges on the same socket root`);
		const publishedPin = JSON.parse(await readFile(pinFile, "utf8"));
		assert.equal(regA.paths.sockets.startsWith(`${publishedPin}/`), true, `${scenario}: all callers match the published pin`);
		const listener = new ActiveSessionListener(regA, `race-${scenario}-peer`, async () => {});
		await listener.start();
		try {
			assert.deepEqual(await regB.resolve(`race-${scenario}-peer`), listener.record, `${scenario}: peers resolve across concurrently created registries`);
		} finally {
			await listener.close();
		}
	}

	// Deterministic contention check: a waiter blocked on .runtime-parent.lock
	// re-reads and adopts the winner published before the lock is released.
	const waitHome = join(base, "race-lock-wait");
	await mkdir(join(waitHome, "gentle-agents"), { recursive: true, mode: 0o755 });
	const staleWait = await child("s-w", 0o700);
	const seeded = await SessionPresenceRegistry.create(waitHome, undefined, [unsafe, staleWait]);
	await chmod(staleWait, 0o777);
	const lockFile = join(seeded.paths.root, ".runtime-parent.lock");
	const pinFile = join(seeded.paths.root, "runtime-parent");
	await writeFile(lockFile, "", { mode: 0o600, flag: "wx" });
	const waiter = SessionPresenceRegistry.create(waitHome, undefined, [unsafe, fallbackB]);
	await new Promise((resolveTimer) => setTimeout(resolveTimer, 25));
	await writeFile(pinFile, `${JSON.stringify(await realpath(fallbackA))}\n`, { mode: 0o600 });
	await rm(lockFile);
	const adopted = await waiter;
	assert.equal(adopted.paths.sockets.startsWith(`${fallbackA}/`), true, "contender blocked on lock re-reads and adopts the published winner");

	// Stale lock recovery: an abandoned lock from a dead PID older than the stale threshold is evicted cleanly.
	const staleLockHome = join(base, "race-stale-lock");
	await mkdir(join(staleLockHome, "gentle-agents", "transport"), { recursive: true, mode: 0o700 });
	await chmod(join(staleLockHome, "gentle-agents", "transport"), 0o700);
	const abandonedLock = join(staleLockHome, "gentle-agents", "transport", ".runtime-parent.lock");
	const oldDate = new Date(Date.now() - 10_000);
	const deadPid = await exitedPid();
	await writeFile(abandonedLock, `${JSON.stringify({ version: 1, token: "a".repeat(32), pid: deadPid, createdAt: oldDate.getTime() })}\n`, { mode: 0o600, flag: "wx" });
	await utimes(abandonedLock, oldDate, oldDate);
	const recovered = await SessionPresenceRegistry.create(staleLockHome, undefined, [unsafe, fallbackA]);
	assert.equal(recovered.paths.sockets.startsWith(`${fallbackA}/`), true, "abandoned stale lock is evicted so fallback pinning proceeds");
	await assert.rejects(lstat(abandonedLock), { code: "ENOENT" }, "lock file is cleaned up after pin publication");
});

test("preserves exclusive pin publication across concurrent stale-lock reclaimers and delayed live holders", async (t) => {
	const writableRoot = await selectRuntimeParent();
	const { base, child } = await parentFixture(t, writableRoot);
	const currentUid = String(process.getuid!());
	const maxFeasibleParentBytes = 100 - (1 + "gentle-pi-".length + currentUid.length + 1 + 16 + 1 + 27);
	if (Buffer.byteLength(join(base, "b")) > maxFeasibleParentBytes) {
		t.skip("host writable temp root cannot fit distinct child runtime parents under the 100-byte socket bound");
		return;
	}
	const unsafe = await child("u", 0o777);
	const fallbackA = await child("a", 0o700);
	const fallbackB = await child("b", 0o700);

	// (a) Concurrent reclaimers: B inspects abandoned lock L, then pauses before
	// unlinking while A reclaims L and acquires fresh lock L_A. When B resumes,
	// B must NOT unlink A's replacement lock and both must converge on A's pin.
	{
		const home = join(base, "concurrent-reclaim");
		const transportDir = join(home, "gentle-agents", "transport");
		await mkdir(transportDir, { recursive: true, mode: 0o700 });
		await chmod(transportDir, 0o700);
		const lockFile = join(transportDir, ".runtime-parent.lock");
		const pinFile = join(transportDir, "runtime-parent");
		const oldDate = new Date(Date.now() - 10_000);
		const deadPid = await exitedPid();
		await writeFile(lockFile, `${JSON.stringify({ version: 1, token: "1".repeat(32), pid: deadPid, createdAt: oldDate.getTime() })}\n`, { mode: 0o600, flag: "wx" });
		await utimes(lockFile, oldDate, oldDate);

		const bAtUnlink = deferred<void>(), releaseB = deferred<void>();
		const aHoldingLock = deferred<void>(), releaseA = deferred<void>();
		let bHookCount = 0;

		const creatorB = SessionPresenceRegistry.create(home, undefined, [unsafe, fallbackB], {
			lockStaleMs: 50,
			lockTimeoutMs: 2_000,
			beforeStaleLockUnlink: async () => {
				if (++bHookCount === 1) {
					bAtUnlink.resolve();
					await releaseB.promise;
				}
			},
		});
		await wait("B reaches stale-lock reclaim", bAtUnlink.promise);

		const creatorA = SessionPresenceRegistry.create(home, undefined, [unsafe, fallbackA], {
			lockStaleMs: 50,
			lockTimeoutMs: 2_000,
			beforePinPublish: async () => {
				aHoldingLock.resolve();
				await releaseA.promise;
			},
		});
		await wait("A acquires fresh lock", aHoldingLock.promise);

		const freshLockStat = await lstat(lockFile);
		const freshLockContent = await readFile(lockFile, "utf8");

		// Release B while A is still holding its fresh lock; B must not unlink A's lock.
		releaseB.resolve();
		await new Promise((resolveTimer) => setTimeout(resolveTimer, 50));
		const afterBStat = await lstat(lockFile);
		assert.equal(afterBStat.dev, freshLockStat.dev, "B does not replace A's fresh lock device");
		assert.equal(afterBStat.ino, freshLockStat.ino, "B does not unlink A's fresh lock inode");
		assert.equal(await readFile(lockFile, "utf8"), freshLockContent, "A's ownership token remains intact");

		releaseA.resolve();
		const [regA, regB] = await Promise.all([creatorA, creatorB]);
		assert.equal(regA.paths.sockets.startsWith(`${fallbackA}/`), true, "A publishes fallbackA");
		assert.equal(regB.paths.sockets, regA.paths.sockets, "B converges on A's socket root instead of splitting");
		assert.equal(JSON.parse(await readFile(pinFile, "utf8")), await realpath(fallbackA), "pin file records A's winner");
	}

	// (b1) Delayed live holder: A holds a valid lock past lockStaleMs. B sees a
	// live PID, refuses to steal the lock, waits boundedly, and fails closed with
	// actionable cleanup guidance while A finishes cleanly.
	{
		const home = join(base, "delayed-live-holder");
		const transportDir = join(home, "gentle-agents", "transport");
		await mkdir(transportDir, { recursive: true, mode: 0o700 });
		await chmod(transportDir, 0o700);
		const lockFile = join(transportDir, ".runtime-parent.lock");
		const aHolding = deferred<void>(), releaseA = deferred<void>();

		const creatorA = SessionPresenceRegistry.create(home, undefined, [unsafe, fallbackA], {
			lockStaleMs: 40,
			lockTimeoutMs: 2_000,
			beforePinPublish: async () => {
				aHolding.resolve();
				await releaseA.promise;
			},
		});
		await wait("A holds live lock", aHolding.promise);
		const lockStatBefore = await lstat(lockFile);
		await new Promise((resolveTimer) => setTimeout(resolveTimer, 60));

		await assert.rejects(
			SessionPresenceRegistry.create(home, undefined, [unsafe, fallbackB], { lockStaleMs: 40, lockTimeoutMs: 80 }),
			(error: unknown) => {
				assert.ok(error instanceof SessionPresenceError);
				assert.equal(error.code, "busy");
				assert.match(error.message, /\.runtime-parent\.lock/, "busy error gives actionable lock cleanup guidance");
				return true;
			},
		);
		const lockStatAfter = await lstat(lockFile);
		assert.equal(lockStatAfter.ino, lockStatBefore.ino, "B did not steal live holder A's lock");

		releaseA.resolve();
		const regA = await creatorA;
		assert.equal(regA.paths.sockets.startsWith(`${fallbackA}/`), true, "A completes publication cleanly after pause");
	}

	// (b2) Lost lock before publication: if A's lock is removed externally while
	// A is paused and B publishes fallbackB, A detects lost ownership right before
	// publishing, does NOT overwrite B's pin, and adopts B's socket root.
	{
		const home = join(base, "lost-lock-adopt");
		const transportDir = join(home, "gentle-agents", "transport");
		await mkdir(transportDir, { recursive: true, mode: 0o700 });
		await chmod(transportDir, 0o700);
		const lockFile = join(transportDir, ".runtime-parent.lock");
		const pinFile = join(transportDir, "runtime-parent");
		const aPaused = deferred<void>(), releaseA = deferred<void>();

		const creatorA = SessionPresenceRegistry.create(home, undefined, [unsafe, fallbackA], {
			beforePinPublish: async () => {
				aPaused.resolve();
				await releaseA.promise;
			},
		});
		await wait("A pauses before publish", aPaused.promise);

		// Simulate external lock removal followed by B publishing fallbackB.
		await rm(lockFile);
		const regB = await SessionPresenceRegistry.create(home, undefined, [unsafe, fallbackB]);
		assert.equal(regB.paths.sockets.startsWith(`${fallbackB}/`), true);

		releaseA.resolve();
		const regA = await creatorA;
		assert.equal(regA.paths.sockets, regB.paths.sockets, "resumed holder adopts B's winner instead of splitting");
		assert.equal(JSON.parse(await readFile(pinFile, "utf8")), await realpath(fallbackB), "resumed holder does not overwrite B's pin");
	}

	// (b3) Ambiguous lock file (empty/malformed) older than lockStaleMs fails
	// closed with guidance instead of being stolen blindly.
	{
		const home = join(base, "ambiguous-lock");
		const transportDir = join(home, "gentle-agents", "transport");
		await mkdir(transportDir, { recursive: true, mode: 0o700 });
		await chmod(transportDir, 0o700);
		const lockFile = join(transportDir, ".runtime-parent.lock");
		await writeFile(lockFile, "", { mode: 0o600, flag: "wx" });
		const oldDate = new Date(Date.now() - 10_000);
		await utimes(lockFile, oldDate, oldDate);

		await assert.rejects(
			SessionPresenceRegistry.create(home, undefined, [unsafe, fallbackA], { lockStaleMs: 40, lockTimeoutMs: 80 }),
			(error: unknown) => {
				assert.ok(error instanceof SessionPresenceError);
				assert.equal(error.code, "busy");
				assert.match(error.message, /\.runtime-parent\.lock/, "ambiguous lock failure includes cleanup guidance");
				return true;
			},
		);
		assert.equal((await lstat(lockFile)).isFile(), true, "ambiguous lock file is preserved rather than stolen");
	}
});

test("recovers from crashed reclaimers while preserving live-reclaimer exclusion and failing closed on ambiguous markers", async (t) => {
	const writableRoot = await selectRuntimeParent();
	const { base, child } = await parentFixture(t, writableRoot);
	const currentUid = String(process.getuid!());
	const maxFeasibleParentBytes = 100 - (1 + "gentle-pi-".length + currentUid.length + 1 + 16 + 1 + 27);
	if (Buffer.byteLength(join(base, "b")) > maxFeasibleParentBytes) {
		t.skip("host writable temp root cannot fit distinct child runtime parents under the 100-byte socket bound");
		return;
	}
	const unsafe = await child("u", 0o777);
	const fallbackA = await child("a", 0o700);
	const fallbackB = await child("b", 0o700);

	const seedDeadStaleLock = async (name: string, tokenChar: string) => {
		const home = join(base, name);
		const transportDir = join(home, "gentle-agents", "transport");
		await mkdir(transportDir, { recursive: true, mode: 0o700 });
		await chmod(transportDir, 0o700);
		const lockFile = join(transportDir, ".runtime-parent.lock");
		const oldDate = new Date(Date.now() - 10_000);
		const deadPid = await exitedPid();
		const token = tokenChar.repeat(32);
		await writeFile(lockFile, `${JSON.stringify({ version: 1, token, pid: deadPid, createdAt: oldDate.getTime() })}\n`, { mode: 0o600, flag: "wx" });
		await utimes(lockFile, oldDate, oldDate);
		const lockStat = await lstat(lockFile);
		const markerBase = join(transportDir, `.runtime-parent.reclaim.${lockStat.dev.toString(36)}.${lockStat.ino.toString(36)}.${token}`);
		return { home, transportDir, lockFile, lockStat, markerBase, oldDate };
	};

	// (1) Crashed reclaimer: a real subprocess dies (SIGKILL) right after
	// creating the reclaim marker and before unlinking the dead lock. Later
	// concurrent starts detect the dead reclaimer PID, recover automatically,
	// converge on one fallback root, and clean up the dead lock and markers.
	{
		const { home, transportDir, lockFile, markerBase } = await seedDeadStaleLock("crashed-reclaimer-sigkill", "2");
		const moduleUrl = new URL("../lib/agents-session-transport.ts", import.meta.url).href;
		const script = `import { SessionPresenceRegistry } from ${JSON.stringify(moduleUrl)};
await SessionPresenceRegistry.create(${JSON.stringify(home)}, undefined, [${JSON.stringify(unsafe)}, ${JSON.stringify(fallbackA)}], {
	lockStaleMs: 40,
	lockTimeoutMs: 5_000,
	afterReclaimMarkerAcquire: async () => {
		process.stdout.write("acquired\\n");
		// A pending Promise alone holds no handle; keep the event loop alive so
		// the child only exits when the test SIGKILLs it.
		setInterval(() => {}, 1_000);
		await new Promise(() => {});
	},
});`;
		const reclaimer = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "--eval", script], { stdio: ["ignore", "pipe", "pipe"] });
		t.after(() => { if (reclaimer.exitCode === null && reclaimer.signalCode === null) reclaimer.kill("SIGKILL"); });
		const childPid = reclaimer.pid;
		assert.ok(typeof childPid === "number" && childPid > 0, "crashed reclaimer subprocess has a PID");
		let stderr = "";
		reclaimer.stderr.on("data", (chunk: Buffer) => { stderr += chunk; });
		let stdout = "";
		const acquired = deferred<void>();
		reclaimer.stdout.on("data", (chunk: Buffer) => {
			stdout += chunk;
			if (stdout.includes("acquired")) acquired.resolve();
		});
		reclaimer.once("exit", (code, signal) => {
			acquired.reject(new Error(`reclaimer exited early (code=${code}, signal=${signal}): ${stderr}`));
		});
		await wait("reclaimer acquires marker", acquired.promise);

		// Kill the reclaimer before it can unlink the dead lock or its marker.
		reclaimer.kill("SIGKILL");
		const [, exitSignal] = await wait("crashed reclaimer exit", once(reclaimer, "close"));
		assert.equal(exitSignal, "SIGKILL", "reclaimer was killed while it held the marker");
		assert.throws(() => process.kill(childPid, 0), { code: "ESRCH" }, "crashed reclaimer PID is dead");

		// Both the dead lock and the orphaned reclaim marker with the dead PID remain on disk.
		assert.equal((await lstat(lockFile)).isFile(), true, "dead lock survived crashed reclaimer");
		const orphanedMarker = JSON.parse(await readFile(markerBase, "utf8")) as { version: number; token: string; pid: number; createdAt: number };
		assert.equal(orphanedMarker.version, 1, "reclaim marker uses structured v1 record");
		assert.equal(orphanedMarker.pid, childPid, "reclaim marker records crashed reclaimer PID");
		assert.equal(typeof orphanedMarker.createdAt, "number", "reclaim marker records creation timestamp");

		const [regA, regB] = await Promise.all([
			SessionPresenceRegistry.create(home, undefined, [unsafe, fallbackA], { lockStaleMs: 40, lockTimeoutMs: 2_000 }),
			SessionPresenceRegistry.create(home, undefined, [unsafe, fallbackB], { lockStaleMs: 40, lockTimeoutMs: 2_000 }),
		]);
		assert.equal(regB.paths.sockets, regA.paths.sockets, "concurrent starters recovering after a crashed reclaimer converge on one root");
		assert.equal(
			regA.paths.sockets.startsWith(`${fallbackA}/`) || regA.paths.sockets.startsWith(`${fallbackB}/`),
			true,
			"recovered starter publishes one of the safe fallback parents",
		);
		const remaining = await readdir(transportDir);
		assert.deepEqual(
			remaining.filter((name) => name.startsWith(".runtime-parent.")),
			[],
			"recovery cleans up both the dead lock and all orphaned reclaim markers",
		);
	}

	// (2) Chained crashed reclaimers: multiple dead-PID marker generations are
	// recovered automatically and cleaned up once the dead lock is removed.
	{
		const { home, transportDir, markerBase } = await seedDeadStaleLock("crashed-reclaimer-chain", "3");
		for (const [generation, tokenChar] of [[0, "c"], [1, "d"]] as const) {
			const deadReclaimerPid = await exitedPid();
			const path = generation === 0 ? markerBase : `${markerBase}.${generation}`;
			await writeFile(
				path,
				`${JSON.stringify({ version: 1, token: tokenChar.repeat(32), pid: deadReclaimerPid, createdAt: Date.now() })}\n`,
				{ mode: 0o600, flag: "wx" },
			);
		}
		const recovered = await SessionPresenceRegistry.create(home, undefined, [unsafe, fallbackA], { lockStaleMs: 40, lockTimeoutMs: 2_000 });
		assert.equal(recovered.paths.sockets.startsWith(`${fallbackA}/`), true, "recovers past chained dead-PID markers");
		const remaining = await readdir(transportDir);
		assert.deepEqual(
			remaining.filter((name) => name.startsWith(".runtime-parent.")),
			[],
			"all chained dead markers and the dead lock are cleaned up",
		);
	}

	// (3a) Paused live reclaimer keeps exclusion even past lockStaleMs: another
	// starter sees a live PID in the marker, refuses to steal or unlink it, and
	// fails closed with busy while the live reclaimer completes cleanly on resume.
	{
		const { home, transportDir, lockFile, lockStat, markerBase } = await seedDeadStaleLock("paused-live-reclaimer", "4");
		const aHoldingMarker = deferred<void>(), releaseA = deferred<void>();

		const creatorA = SessionPresenceRegistry.create(home, undefined, [unsafe, fallbackA], {
			lockStaleMs: 40,
			lockTimeoutMs: 2_000,
			afterReclaimMarkerAcquire: async () => {
				aHoldingMarker.resolve();
				await releaseA.promise;
			},
		});
		await wait("A acquires reclaim marker", aHoldingMarker.promise);
		const markerStatBefore = await lstat(markerBase);
		// Age past lockStaleMs while A is paused to verify markers are never expired by age alone.
		await new Promise((resolveTimer) => setTimeout(resolveTimer, 60));

		await assert.rejects(
			SessionPresenceRegistry.create(home, undefined, [unsafe, fallbackB], { lockStaleMs: 40, lockTimeoutMs: 80 }),
			(error: unknown) => {
				assert.ok(error instanceof SessionPresenceError);
				assert.equal(error.code, "busy");
				assert.match(error.message, /\.runtime-parent\.lock/, "live-marker busy failure includes cleanup guidance");
				return true;
			},
		);
		assert.equal((await lstat(markerBase)).ino, markerStatBefore.ino, "live reclaimer's marker is preserved");
		assert.equal((await lstat(lockFile)).ino, lockStat.ino, "dead lock is not stolen while live reclaimer holds the marker");

		releaseA.resolve();
		const regA = await creatorA;
		assert.equal(regA.paths.sockets.startsWith(`${fallbackA}/`), true, "paused live reclaimer finishes cleanly on resume");
		assert.deepEqual((await readdir(transportDir)).filter((name) => name.startsWith(".runtime-parent.")), [], "clean finish leaves no lock or marker files");
	}

	// (3b) Backdated live-PID marker still blocks and fails closed (never expired by age alone).
	{
		const { home, lockFile, markerBase, oldDate } = await seedDeadStaleLock("aged-live-marker", "5");
		await writeFile(
			markerBase,
			`${JSON.stringify({ version: 1, token: "e".repeat(32), pid: process.pid, createdAt: oldDate.getTime() })}\n`,
			{ mode: 0o600, flag: "wx" },
		);
		await utimes(markerBase, oldDate, oldDate);
		const markerStatBefore = await lstat(markerBase);

		await assert.rejects(
			SessionPresenceRegistry.create(home, undefined, [unsafe, fallbackA], { lockStaleMs: 40, lockTimeoutMs: 80 }),
			(error: unknown) => {
				assert.ok(error instanceof SessionPresenceError);
				assert.equal(error.code, "busy");
				assert.match(error.message, /\.runtime-parent\.lock/, "aged live-PID marker fails closed with cleanup guidance");
				return true;
			},
		);
		assert.equal((await lstat(markerBase)).ino, markerStatBefore.ino, "aged live-PID marker is preserved");
		assert.equal((await lstat(lockFile)).isFile(), true, "dead lock is preserved while live-PID marker exists");
	}

	// (4) Malformed/ambiguous markers fail closed even when backdated past lockStaleMs.
	for (const [label, content, tokenChar] of [
		["empty-marker", "", "6"],
		["invalid-json-marker", "{broken", "7"],
		["missing-createdAt-marker", `${JSON.stringify({ version: 1, token: "f".repeat(32), pid: await exitedPid() })}\n`, "8"],
	] as const) {
		const { home, lockFile, markerBase, oldDate } = await seedDeadStaleLock(label, tokenChar);
		await writeFile(markerBase, content, { mode: 0o600, flag: "wx" });
		await utimes(markerBase, oldDate, oldDate);
		const markerStatBefore = await lstat(markerBase);

		await assert.rejects(
			SessionPresenceRegistry.create(home, undefined, [unsafe, fallbackA], { lockStaleMs: 40, lockTimeoutMs: 80 }),
			(error: unknown) => {
				assert.ok(error instanceof SessionPresenceError);
				assert.equal(error.code, "busy");
				assert.match(error.message, /\.runtime-parent\.lock/, `${label}: fails closed with cleanup guidance`);
				return true;
			},
		);
		assert.equal((await lstat(markerBase)).ino, markerStatBefore.ino, `${label}: ambiguous marker is preserved`);
		assert.equal((await lstat(lockFile)).isFile(), true, `${label}: dead lock is preserved`);
	}

	// (5) Unsafe reclaim marker (symlink) fails closed with unsafe_path.
	{
		const { home, lockFile, markerBase } = await seedDeadStaleLock("symlink-marker", "9");
		await symlink("missing", markerBase);
		await rejected(
			SessionPresenceRegistry.create(home, undefined, [unsafe, fallbackA], { lockStaleMs: 40, lockTimeoutMs: 80 }),
			"unsafe_path",
		);
		assert.equal((await lstat(markerBase)).isSymbolicLink(), true, "unsafe symlink marker is preserved");
		assert.equal((await lstat(lockFile)).isFile(), true, "dead lock is preserved when marker is unsafe");
	}

	// Simulates transient descriptor exhaustion (EMFILE) for lock/marker reads
	// once `armed()` is true, without touching any other file operation.
	const emfileOpen = (failPath: (path: string) => boolean, armed: () => boolean): typeof open => (async (...args: Parameters<typeof open>) => {
		if (armed() && failPath(String(args[0]))) throw Object.assign(new Error("EMFILE: too many open files"), { code: "EMFILE" });
		return open(...args);
	}) as typeof open;
	const reclaimEntries = async (transportDir: string) => (await readdir(transportDir)).filter((name) => name.startsWith(".runtime-parent.")).sort();

	// (6) Unreadable lock after acquiring a later-generation marker is NOT treated
	// as removed: earlier dead markers stay (generation 0 is never reopened while
	// the dead lock may still exist), the dead lock stays, and the reclaimer still
	// removes its own live-PID marker so the next start in this live process
	// recovers instead of failing busy.
	{
		const { home, transportDir, lockFile, lockStat, markerBase } = await seedDeadStaleLock("unreadable-lock-after-marker", "a");
		await writeFile(
			markerBase,
			`${JSON.stringify({ version: 1, token: "b".repeat(32), pid: await exitedPid(), createdAt: Date.now() })}\n`,
			{ mode: 0o600, flag: "wx" },
		);
		const deadMarkerStat = await lstat(markerBase);
		let armed = false;
		await assert.rejects(
			SessionPresenceRegistry.create(home, undefined, [unsafe, fallbackA], {
				lockStaleMs: 40,
				lockTimeoutMs: 150,
				afterReclaimMarkerAcquire: async () => {
					assert.equal((await lstat(`${markerBase}.1`)).isFile(), true, "reclaimer holds generation 1 behind the dead generation 0 marker");
					armed = true;
				},
				// The dead generation 0 marker stays readable, so only the lock-status
				// check decides whether it may be cleaned up.
				openPinLockFile: emfileOpen((path) => path === lockFile || path === `${markerBase}.1`, () => armed),
			}),
			(error: unknown) => {
				assert.ok(error instanceof SessionPresenceError);
				assert.equal(error.code, "busy", "unreadable lock fails closed");
				return true;
			},
		);
		const preservedDead = await lstat(markerBase);
		assert.equal(preservedDead.ino, deadMarkerStat.ino, "earlier dead marker is preserved when the lock is unreadable");
		assert.equal((await lstat(lockFile)).ino, lockStat.ino, "unreadable dead lock is not removed");
		await assert.rejects(lstat(`${markerBase}.1`), { code: "ENOENT" }, "reclaimer removes its own marker despite EMFILE on read");

		const recovered = await SessionPresenceRegistry.create(home, undefined, [unsafe, fallbackA], { lockStaleMs: 40, lockTimeoutMs: 2_000 });
		assert.equal(recovered.paths.sockets.startsWith(`${fallbackA}/`), true, "later start in the same live process recovers");
		assert.deepEqual(await reclaimEntries(transportDir), [], "recovery cleans up the dead lock and all markers");
	}

	// (7) Transient EMFILE while cleaning up the reclaimer's own marker after a
	// successful reclaim still removes that live-PID marker.
	{
		const { home, transportDir, markerBase } = await seedDeadStaleLock("emfile-own-marker-cleanup", "c");
		let armed = false;
		const reg = await SessionPresenceRegistry.create(home, undefined, [unsafe, fallbackA], {
			lockStaleMs: 40,
			lockTimeoutMs: 2_000,
			afterReclaimMarkerAcquire: async () => { armed = true; },
			openPinLockFile: emfileOpen((path) => path.startsWith(markerBase), () => armed),
		});
		assert.equal(reg.paths.sockets.startsWith(`${fallbackA}/`), true, "reclaim completes despite EMFILE on marker read");
		assert.deepEqual(await reclaimEntries(transportDir), [], "own live-PID marker is removed even when it cannot be read");
	}

	// (8) Own-marker cleanup never unlinks a marker that is no longer provably
	// ours: if the path was replaced by another inode and cannot be read, it is
	// left in place.
	{
		const { home, transportDir, markerBase } = await seedDeadStaleLock("replaced-own-marker", "d");
		const foreign = `${JSON.stringify({ version: 1, token: "e".repeat(32), pid: process.pid, createdAt: Date.now() })}\n`;
		let armed = false;
		let foreignIno: number | undefined;
		const reg = await SessionPresenceRegistry.create(home, undefined, [unsafe, fallbackA], {
			lockStaleMs: 40,
			lockTimeoutMs: 2_000,
			afterReclaimMarkerAcquire: async () => {
				// Allocate the replacement while the original still exists so the
				// inode numbers are guaranteed to differ, then swap atomically.
				const staged = join(transportDir, "staged-foreign-marker");
				await writeFile(staged, foreign, { mode: 0o600, flag: "wx" });
				foreignIno = (await lstat(staged)).ino;
				assert.notEqual(foreignIno, (await lstat(markerBase)).ino);
				await rename(staged, markerBase);
				armed = true;
			},
			openPinLockFile: emfileOpen((path) => path.startsWith(markerBase), () => armed),
		});
		assert.equal(reg.paths.sockets.startsWith(`${fallbackA}/`), true, "reclaim completes");
		assert.equal((await lstat(markerBase)).ino, foreignIno, "replaced marker that is not ours is preserved");
		assert.equal(await readFile(markerBase, "utf8"), foreign, "replaced marker content is untouched");
	}
});

test("preserves standalone safe-/tmp behavior when profile validation fails while keeping valid-pin precedence", async (t) => {
	let safeTmp: string;
	try {
		safeTmp = await selectRuntimeParent(["/tmp"]);
	} catch {
		t.skip("/tmp is not safe/feasible on this host");
		return;
	}
	const { base, child } = await parentFixture(t, safeTmp);
	const currentUid = String(process.getuid!());
	const maxFeasibleParentBytes = 100 - (1 + "gentle-pi-".length + currentUid.length + 1 + 16 + 1 + 27);
	if (Buffer.byteLength(join(base, "b")) > maxFeasibleParentBytes) {
		t.skip("host writable temp root cannot fit child fallback parents under the 100-byte socket bound");
		return;
	}
	const unsafe = await child("u", 0o777);
	const fallbackA = await child("a", 0o700);
	const fallbackB = await child("b", 0o700);

	// 1. Symlinked agentHome: standalone helper uses safe /tmp without following
	//    or touching the symlink target; registry creation and fallback still reject.
	const realTarget = join(base, "real-pinned-home");
	await mkdir(join(realTarget, "gentle-agents"), { recursive: true, mode: 0o755 });
	const pinnedReg = await SessionPresenceRegistry.create(realTarget, undefined, [unsafe, fallbackA]);
	const symlinkHome = join(base, "symlink-home");
	await symlink(realTarget, symlinkHome);
	const symlinkTmpSockets = await runtimeSocketDirectory(symlinkHome, ["/tmp", fallbackB]);
	t.after(() => rm(symlinkTmpSockets, { recursive: true, force: true }));
	assert.equal(symlinkTmpSockets.startsWith(`${safeTmp}/`), true, "standalone helper uses safe /tmp for symlinked agentHome");
	assert.notEqual(symlinkTmpSockets, pinnedReg.paths.sockets, "symlinked agentHome pin is never followed");
	await rejected(SessionPresenceRegistry.create(symlinkHome, undefined, ["/tmp", fallbackB]), "unsafe_path");
	await rejected(runtimeSocketDirectory(symlinkHome, [unsafe, fallbackB]), "unsafe_path");

	// 2. Rejected transport root (mode != 0700): standalone helper uses safe /tmp
	//    without touching the rejected transport directory; registry and fallback reject.
	const badRootHome = join(base, "bad-transport-root");
	const badTransport = join(badRootHome, "gentle-agents", "transport");
	await mkdir(badTransport, { recursive: true, mode: 0o755 });
	await chmod(badTransport, 0o755);
	const untrustedPin = join(badTransport, "runtime-parent");
	await writeFile(untrustedPin, `${JSON.stringify(await realpath(fallbackA))}\n`, { mode: 0o600 });
	const badRootTmpSockets = await runtimeSocketDirectory(badRootHome, ["/tmp", fallbackB]);
	t.after(() => rm(badRootTmpSockets, { recursive: true, force: true }));
	assert.equal(badRootTmpSockets.startsWith(`${safeTmp}/`), true, "standalone helper uses safe /tmp when transport root mode != 0700");
	assert.equal(await mode(badTransport), 0o755, "rejected transport root mode is untouched");
	assert.equal(JSON.parse(await readFile(untrustedPin, "utf8")), await realpath(fallbackA), "rejected transport root pin is untouched");
	await rejected(SessionPresenceRegistry.create(badRootHome, undefined, ["/tmp", fallbackB]), "unsafe_path");
	await rejected(runtimeSocketDirectory(badRootHome, [unsafe, fallbackB]), "unsafe_path");

	// 3. Valid profile with a valid pin still wins over safe /tmp.
	assert.equal(await runtimeSocketDirectory(realTarget, ["/tmp", fallbackB]), pinnedReg.paths.sockets, "valid pin still takes precedence over safe /tmp");
});

test("coordinates /tmp fast path with concurrent fallback publication while staying write-free on desktop", async (t) => {
	let safeTmp: string;
	try {
		safeTmp = await selectRuntimeParent(["/tmp"]);
	} catch {
		t.skip("/tmp is not safe/feasible on this host");
		return;
	}
	const { base, child } = await parentFixture(t, safeTmp);
	const currentUid = String(process.getuid!());
	const maxFeasibleParentBytes = 100 - (1 + "gentle-pi-".length + currentUid.length + 1 + 16 + 1 + 27);
	if (Buffer.byteLength(join(base, "b")) > maxFeasibleParentBytes) {
		t.skip("host writable temp root cannot fit child fallback parents under the 100-byte socket bound");
		return;
	}
	const unsafe = await child("u", 0o777);
	const fallbackA = await child("a", 0o700);
	const fallbackB = await child("b", 0o700);

	// 1. A fallback pin published after the /tmp caller's initial pin read is
	//    adopted before the fast path returns /tmp.
	{
		const home = join(base, "tmp-race-published");
		await mkdir(join(home, "gentle-agents"), { recursive: true, mode: 0o755 });
		let publishedSockets = "";
		const regA = await SessionPresenceRegistry.create(home, undefined, ["/tmp", fallbackB], {
			afterInitialPinRead: async () => {
				const regB = await SessionPresenceRegistry.create(home, undefined, [unsafe, fallbackA]);
				publishedSockets = regB.paths.sockets;
			},
		});
		assert.equal(regA.paths.sockets, publishedSockets, "/tmp caller adopts fallback pin published concurrently after initial pin read");
		assert.equal(regA.paths.sockets.startsWith(`${fallbackA}/`), true);
	}

	// 2. A /tmp caller observing an in-flight fallback lock waits read-only for
	//    the publisher and adopts its pin instead of splitting onto /tmp.
	{
		const home = join(base, "tmp-race-inflight-lock");
		await mkdir(join(home, "gentle-agents"), { recursive: true, mode: 0o755 });
		const bLocked = deferred<void>(), releaseB = deferred<void>();
		const creatorB = SessionPresenceRegistry.create(home, undefined, [unsafe, fallbackA], {
			beforePinPublish: async () => {
				bLocked.resolve();
				await releaseB.promise;
			},
		});
		await wait("fallback creator holds pin lock", bLocked.promise);

		let helperSettled = false;
		const helperPromise = runtimeSocketDirectory(home, ["/tmp", fallbackB]).finally(() => { helperSettled = true; });
		await new Promise((resolveTimer) => setTimeout(resolveTimer, 40));
		assert.equal(helperSettled, false, "/tmp fast path waits while fallback lock is active");

		releaseB.resolve();
		const [regB, helperSockets] = await Promise.all([creatorB, helperPromise]);
		assert.equal(helperSockets, regB.paths.sockets, "/tmp helper adopts the fallback pin once the active publisher finishes");
		assert.equal(helperSockets.startsWith(`${fallbackA}/`), true);
	}
});

test("preserves a shared pin file when pin reads fail with unreadable I/O errors", async (t) => {
	let safeTmp: string;
	try {
		safeTmp = await selectRuntimeParent(["/tmp"]);
	} catch {
		t.skip("/tmp is not safe/feasible on this host");
		return;
	}
	const { base, child } = await parentFixture(t, safeTmp);
	const currentUid = String(process.getuid!());
	const maxFeasibleParentBytes = 100 - (1 + "gentle-pi-".length + currentUid.length + 1 + 16 + 1 + 27);
	if (Buffer.byteLength(join(base, "b")) > maxFeasibleParentBytes) {
		t.skip("host writable temp root cannot fit child fallback parents under the 100-byte socket bound");
		return;
	}
	const unsafe = await child("u", 0o777);
	const fallbackA = await child("a", 0o700);
	const fallbackB = await child("b", 0o700);

	// 1. Both pin reads hit EIO while unlink/rename/lstat succeed: caller fails
	//    with io_error and never deletes the valid pin or splits onto /tmp.
	const home = join(base, "unreadable-pin");
	await mkdir(join(home, "gentle-agents"), { recursive: true, mode: 0o755 });
	const seeded = await SessionPresenceRegistry.create(home, undefined, [unsafe, fallbackA]);
	const pinFile = join(seeded.paths.root, "runtime-parent");
	const pinBefore = await readFile(pinFile, "utf8");
	const statBefore = await lstat(pinFile);

	const failingOpen = (async () => {
		throw Object.assign(new Error("simulated EIO"), { code: "EIO" });
	}) as unknown as typeof open;

	await rejected(SessionPresenceRegistry.create(home, undefined, ["/tmp", fallbackB], { openPinFile: failingOpen }), "io_error");
	await rejected(runtimeSocketDirectory(home, ["/tmp", fallbackB], { openPinFile: failingOpen }), "io_error");
	await rejected(SessionPresenceRegistry.create(home, undefined, [unsafe, fallbackB], { openPinFile: failingOpen }), "io_error");

	const statAfter = await lstat(pinFile);
	assert.equal(statAfter.dev, statBefore.dev, "pin device is unchanged after unreadable-file failure");
	assert.equal(statAfter.ino, statBefore.ino, "pin inode is untouched after unreadable-file failure");
	assert.equal(await readFile(pinFile, "utf8"), pinBefore, "pin contents remain intact");

	// 2. Locked re-read hitting EIO (after initial read saw a stale pin) also
	//    fails closed with io_error and preserves the pin file.
	await chmod(fallbackA, 0o777);
	let openCalls = 0;
	const failSecondOpen = (async (...args: Parameters<typeof open>) => {
		openCalls += 1;
		if (openCalls >= 2) throw Object.assign(new Error("simulated locked re-read EIO"), { code: "EIO" });
		return open(...args);
	}) as unknown as typeof open;

	await rejected(SessionPresenceRegistry.create(home, undefined, ["/tmp", fallbackB], { openPinFile: failSecondOpen }), "io_error");
	assert.equal(openCalls, 2, "locked re-read was reached and failed closed");
	const statAfterLocked = await lstat(pinFile);
	assert.equal(statAfterLocked.ino, statBefore.ino, "pin file is not removed when locked re-read is unreadable");
	assert.equal(await readFile(pinFile, "utf8"), pinBefore, "pin contents remain intact after locked re-read failure");
});

test("keeps a pinned fallback profile on one root if /tmp becomes safe, while unpinned desktop profiles stay on /tmp without writing a pin", async (t) => {
	let safeTmp: string;
	try {
		safeTmp = await selectRuntimeParent(["/tmp"]);
	} catch {
		t.skip("/tmp is not safe/feasible on this host");
		return;
	}
	const { base, child } = await parentFixture(t, safeTmp);
	const currentUid = String(process.getuid!());
	const maxFeasibleParentBytes = 100 - (1 + "gentle-pi-".length + currentUid.length + 1 + 16 + 1 + 27);
	if (Buffer.byteLength(join(base, "a")) > maxFeasibleParentBytes) {
		t.skip("host writable temp root cannot fit child fallback parents under the 100-byte socket bound");
		return;
	}
	const unsafe = await child("u", 0o777);
	const fallbackA = await child("a", 0o700);
	const fallbackB = await child("b", 0o700);

	// Desktop rule: with no pin file and safe /tmp, neither create() nor runtimeSocketDirectory() writes a pin.
	const desktopHome = join(base, "desktop-profile");
	await mkdir(join(desktopHome, "gentle-agents"), { recursive: true, mode: 0o755 });
	const desktopReg = await SessionPresenceRegistry.create(desktopHome, undefined, ["/tmp", fallbackA]);
	t.after(() => rm(desktopReg.paths.sockets, { recursive: true, force: true }));
	assert.equal(desktopReg.paths.sockets.startsWith(`${safeTmp}/`), true, "unpinned desktop profile uses /tmp directly");
	await assert.rejects(lstat(join(desktopReg.paths.root, "runtime-parent")), { code: "ENOENT" }, "unpinned desktop profile never writes a runtime-parent pin");
	const untouchedHome = join(base, "desktop-helper-only");
	const desktopHelperSockets = await runtimeSocketDirectory(untouchedHome, ["/tmp", fallbackA]);
	t.after(() => rm(desktopHelperSockets, { recursive: true, force: true }));
	assert.equal(desktopHelperSockets.startsWith(`${safeTmp}/`), true, "runtimeSocketDirectory keeps safe-/tmp fast path");
	await assert.rejects(lstat(untouchedHome), { code: "ENOENT" }, "safe-/tmp fast path does not create profile directories or pin files");

	// Transition rule: once a fallback is pinned, a subsequent creator seeing safe /tmp keeps the pinned root.
	const home = join(base, "transition-profile");
	await mkdir(join(home, "gentle-agents"), { recursive: true, mode: 0o755 });
	const regFallback = await SessionPresenceRegistry.create(home, undefined, [unsafe, fallbackA]);
	const listener = new ActiveSessionListener(regFallback, "fallback-peer", async () => {});
	t.after(() => listener.close());
	await listener.start();
	const regAfterTmpSafe = await SessionPresenceRegistry.create(home, undefined, ["/tmp", fallbackB]);
	assert.equal(regAfterTmpSafe.paths.sockets, regFallback.paths.sockets, "new session stays on the still-safe pinned fallback root even after /tmp becomes safe");
	assert.equal(await runtimeSocketDirectory(home, ["/tmp", fallbackB]), regFallback.paths.sockets, "runtimeSocketDirectory also stays on the still-safe pinned fallback root");
	assert.deepEqual(await regAfterTmpSafe.list(), [{ sessionId: "fallback-peer", reachability: "unknown" }]);
	assert.deepEqual(await regAfterTmpSafe.resolve("fallback-peer"), listener.record);
	await listener.close();

	// Once the pinned fallback becomes unsafe and /tmp is safe, return to /tmp and remove the stale pin.
	await chmod(fallbackA, 0o777);
	const regReturnedToTmp = await SessionPresenceRegistry.create(home, undefined, ["/tmp", fallbackB]);
	t.after(() => rm(regReturnedToTmp.paths.sockets, { recursive: true, force: true }));
	assert.equal(regReturnedToTmp.paths.sockets.startsWith(`${safeTmp}/`), true, "stale fallback returns to safe /tmp");
	await assert.rejects(lstat(join(regReturnedToTmp.paths.root, "runtime-parent")), { code: "ENOENT" }, "stale pin is removed when returning to /tmp");
});

test("establishes a shared fallback pin from runtimeSocketDirectory before a later registry starts", async (t) => {
	const writableRoot = await selectRuntimeParent();
	const { base, child } = await parentFixture(t, writableRoot);
	const currentUid = String(process.getuid!());
	const maxFeasibleParentBytes = 100 - (1 + "gentle-pi-".length + currentUid.length + 1 + 16 + 1 + 27);
	if (Buffer.byteLength(join(base, "a")) > maxFeasibleParentBytes) {
		t.skip("host writable temp root cannot fit distinct child runtime parents under the 100-byte socket bound");
		return;
	}
	const unsafe = await child("u", 0o777);
	const fallbackA = await child("a", 0o700);
	const fallbackB = await child("b", 0o700);

	// Standalone daemon starts before any Pi session creates agentHome/gentle-agents.
	const home = join(base, "daemon-first-profile");
	const daemonSockets = await runtimeSocketDirectory(home, [unsafe, fallbackA]);
	assert.equal(daemonSockets.startsWith(`${fallbackA}/`), true, "standalone socket helper binds its safe fallback parent");
	const pinFile = join(home, "gentle-agents", "transport", "runtime-parent");
	assert.equal(await mode(pinFile), 0o600, "runtimeSocketDirectory establishes a private 0600 fallback pin");
	assert.equal(JSON.parse(await readFile(pinFile, "utf8")), await realpath(fallbackA), "pin records the daemon's fallback parent");

	// A later Pi session with a different TMPDIR adopts the daemon's pinned parent,
	// and subsequent runtimeSocketDirectory calls keep resolving the daemon's socket dir.
	const sessionReg = await SessionPresenceRegistry.create(home, undefined, [unsafe, fallbackB]);
	assert.equal(sessionReg.paths.sockets, daemonSockets, "later session adopts the fallback parent pinned by runtimeSocketDirectory");
	assert.equal(await runtimeSocketDirectory(home, [unsafe, fallbackB]), daemonSockets, "subsequent runtimeSocketDirectory calls stay aligned with the running daemon");

	// Existing host-owned parent modes are preserved, and symlinked parents are rejected.
	const existingHome = join(base, "existing-daemon-home");
	await mkdir(existingHome);
	await chmod(existingHome, 0o755);
	await mkdir(join(existingHome, "gentle-agents"));
	await chmod(join(existingHome, "gentle-agents"), 0o755);
	await runtimeSocketDirectory(existingHome, [unsafe, fallbackA]);
	assert.equal(await mode(existingHome), 0o755, "runtimeSocketDirectory preserves existing agentHome mode");
	assert.equal(await mode(join(existingHome, "gentle-agents")), 0o755, "runtimeSocketDirectory preserves existing gentle-agents mode");
	const symlinkHome = join(base, "symlink-daemon-home");
	await symlink(existingHome, symlinkHome);
	await rejected(runtimeSocketDirectory(symlinkHome, [unsafe, fallbackA]), "unsafe_path");
});

test("prefers the first safe runtime parent over later safe TMPDIR candidates", async (t) => {
	const { child } = await parentFixture(t);
	const firstSticky = await child("first-1777", 0o1777);
	const secondPrivate = await child("second-700", 0o700);
	const firstPrivate = await child("first-700", 0o700);
	const secondSticky = await child("second-1777", 0o1777);
	assert.equal(await selectRuntimeParent([firstSticky, secondPrivate]), await realpath(firstSticky), "safe sticky first candidate wins over later safe TMPDIR");
	assert.equal(await selectRuntimeParent([firstPrivate, secondSticky]), await realpath(firstPrivate), "safe private first candidate wins over later safe TMPDIR");
});

test("rejects with unsafe_path when no runtime parent candidate is safe", async (t) => {
	const { base, child } = await parentFixture(t);
	const worldWritable = await child("unsafe-777", 0o777);
	const groupWritable = await child("unsafe-770", 0o770);
	const regularFile = join(base, "file");
	await writeFile(regularFile, "x", { mode: 0o700 });
	await chmod(regularFile, 0o700);
	const symlinkUnsafe = join(base, "link-unsafe");
	await symlink(worldWritable, symlinkUnsafe);
	const dangling = join(base, "dangling");
	await symlink("missing", dangling);
	const missing = join(base, "missing");
	await rejected(selectRuntimeParent([worldWritable, groupWritable]), "unsafe_path", worldWritable);
	await rejected(selectRuntimeParent([missing, "relative/tmp", regularFile, symlinkUnsafe, dangling]), "unsafe_path");
	await rejected(selectRuntimeParent([]), "unsafe_path");
	await rejected(runtimeSocketDirectory(join(base, "profile"), [worldWritable, missing]), "unsafe_path", worldWritable);
});

test("binds deep ASCII and Unicode profiles to isolated bounded socket paths", async (t) => {
	const base = await mkdtemp(join(tmpdir(), "g-deep-"));
	t.after(() => rm(base, { recursive: true, force: true }));
	const profile = async (name: string) => {
		const home = join(base, ...Array.from({ length: 4 }, () => name.repeat(32)));
		await mkdir(join(home, "gentle-agents"), { recursive: true, mode: 0o755 });
		return SessionPresenceRegistry.create(home);
	};
	const ascii = await profile("ascii-"), unicode = await profile("é-");
	const asciiRecord = await ascii.record("ascii"), unicodeRecord = await unicode.record("unicode");
	for (const record of [asciiRecord, unicodeRecord]) assert.ok(Buffer.byteLength(record.endpoint) <= 100, "socket endpoint stays within the conservative Unix limit");
	assert.notEqual(ascii.paths.sockets, unicode.paths.sockets, "profile hash isolates runtime socket partitions");
	assert.equal(ascii.paths.presence.includes(base), true, "presence records remain in the private profile transport directory");
	assert.equal(asciiRecord.endpoint.includes(base), false, "socket endpoint is independent of the profile path");
	const instance = new ActiveSessionListener(unicode, "unicode", async () => {});
	await instance.start();
	assert.equal((await lstat(instance.record!.endpoint)).isSocket(), true, "the bounded Unicode-profile endpoint is usable");
	await instance.close();
});

test("publishes immutable v1 activations with private modes and exact discovery", async (t) => {
	const transport = await registry(t);
	const record = await transport.record("123e4567-e89b-12d3-a456-426614174000", 1);
	assert.deepEqual(Reflect.ownKeys(record), ["version", "sessionId", "endpoint", "createdAt"]);
	assert.equal(record.version, 1);
	await transport.publish(record);
	await rejected(transport.publish(record), "busy");
	assert.deepEqual((await readdir(transport.paths.presence)).filter((name) => name.startsWith(".")), []);
	assert.deepEqual(await transport.resolve(record.sessionId), record);
	assert.equal(await mode(transport.paths.root), 0o700);
	assert.equal(await mode(transport.paths.presence), 0o700);
	assert.equal(await mode(transport.paths.sockets), 0o700);
	assert.equal(await mode(transport.presencePath(record)), 0o600);
	assert.equal(record.endpoint.startsWith(`${transport.paths.sockets}/`), true);
});

test("lists only advertised peer IDs without mutating the private registry", async (t) => {
	let candidateOpens = 0;
	const transport = await registry(t, async () => { candidateOpens += 1; });
	const snapshot = async () => {
		const entries = await readdir(transport.paths.presence);
		const files = await Promise.all(entries.map(async (name) => {
			const path = join(transport.paths.presence, name), stat = await lstat(path);
			return [name, stat.mode & 0o777, createHash("sha256").update(await readFile(path)).digest("hex")];
		}));
		return JSON.stringify({ root: await mode(transport.paths.root), presence: await mode(transport.paths.presence), sockets: await mode(transport.paths.sockets), files: files.sort() });
	};
	assert.deepEqual(await transport.list("self"), []);
	const self = await raw(t, transport, "self");
	assert.deepEqual(await transport.list(self.sessionId), [], "the one active record is excluded when it belongs to this host");
	assert.deepEqual(await transport.list(), [{ sessionId: "self", reachability: "unknown" }], "one peer exposes only its public ID and unknown reachability");
	const alphaOld = await raw(t, transport, "alpha");
	const alphaNew = await raw(t, transport, "alpha");
	const missing = await transport.record("missing", 10); await transport.publish(missing);
	const malformed = await transport.record("malformed", 11); await writeFile(transport.presencePath(malformed), "{");
	const symlinked = await transport.record("symlinked", 12); await symlink("missing", symlinked.endpoint); await transport.publish(symlinked);
	const before = await snapshot();
	assert.deepEqual(await transport.list(self.sessionId), [
		{ sessionId: "alpha", reachability: "unknown" },
	]);
	assert.equal(candidateOpens, 8, "listing reads candidate records but never connects or repairs them");
	assert.equal(await snapshot(), before, "listing leaves presence files, directory modes, and socket entries unchanged");
	assert.equal(alphaNew.createdAt >= alphaOld.createdAt, true);
	for (let index = 0; index < 65; index++) await transport.publish(await transport.record(`overflow-${index}`, index));
	// The over-cap scan sweeps provably dead records once instead of failing
	// busy: the overflow endpoints were never bound, and the missing/malformed/
	// symlinked fixtures are debris too. Live peers stay listed.
	assert.deepEqual(await transport.list(self.sessionId), [{ sessionId: "alpha", reachability: "unknown" }]);
	const remaining = (await readdir(transport.paths.presence)).sort();
	assert.equal(remaining.length, 3, "only the live records (self, alpha twice) survive the sweep");
});

// gentle-shell#1443: inode existence does not imply liveness. A session that
// dies without unlinking its socket leaves an advertises()-passing record that
// must be purged from the list itself — not only after a refused send or an
// over-cap sweep. The probe is refusal-only: ambiguous outcomes keep records.
// Real reproduction: a subprocess binds the endpoint, then SIGKILL leaves the
// socket file behind (net.Server.close() never runs), exactly the liveness lie
// that advertises() cannot detect with lstat alone.
const orphanSocket = async (path: string) => {
	const child = spawn(process.execPath, ["--input-type=module", "--eval", `import { createServer } from "node:net"; const server = createServer(() => {}); server.listen(${JSON.stringify(path)}, () => console.log("ready"));`], { stdio: ["ignore", "pipe", "pipe"] });
	await Promise.race([once(child.stdout, "data"), once(child, "error").then(([error]) => { throw error; })]);
	child.kill("SIGKILL");
	await once(child, "close");
	assert.equal((await lstat(path)).isSocket(), true, "the orphaned socket file survives the killed listener");
};

test("lists only peers whose surviving socket still accepts connections (#1443)", async (t) => {
	const transport = await registry(t);
	const live = await raw(t, transport, "live");
	const dead = await transport.record("dead", 2);
	await orphanSocket(dead.endpoint);
	await transport.publish(dead);
	assert.deepEqual(await transport.list(), [{ sessionId: "live", reachability: "unknown" }], "a record whose socket file survives a dead listener is not advertised");
	assert.deepEqual((await readdir(transport.paths.presence)).sort(), [transport.presencePath(live).split("/").pop()], "only the live record remains; the provably dead one was purged");
	assert.equal((await lstat(dead.endpoint)).isSocket(), true, "socket files belong to their owning session and are never removed by the scan");
});

test("a live listener keeps being listed and its record survives the scan", async (t) => {
	const transport = await registry(t);
	await raw(t, transport, "self");
	const peer = await raw(t, transport, "peer");
	assert.deepEqual(await transport.list("self"), [{ sessionId: "peer", reachability: "unknown" }]);
	assert.deepEqual(await transport.resolve(peer.sessionId), peer, "the live record is untouched by the scan");
});

test("keeps same-session activations distinct and old cleanup preserves the newest", async (t) => {
	const transport = await registry(t);
	const old = await transport.record("same-session", 1);
	const newest = await transport.record("same-session", 2);
	await transport.publish(old);
	await transport.publish(newest);
	assert.equal((await readdir(transport.paths.presence)).length, 2);
	assert.deepEqual(await transport.resolve(old.sessionId), newest, "stale activation remains until later liveness cleanup");
	const concurrent = await transport.record("same-session", 3);
	await Promise.all([transport.publish(concurrent), ...Array.from({ length: 12 }, () => transport.removeOwn(old))]);
	assert.deepEqual(await transport.resolve(old.sessionId), concurrent);
	await transport.removeOwn(newest);
	assert.deepEqual(await transport.resolve(old.sessionId), concurrent);
	await transport.removeOwn(concurrent);
	await transport.removeOwn(concurrent);
	await rejected(transport.resolve(old.sessionId), "not_found");
});

test("breaks equal activation timestamps deterministically by capability token", async (t) => {
	const transport = await registry(t);
	const first = await transport.record("tie", 3);
	const second = await transport.record("tie", 3);
	await Promise.all([transport.publish(first), transport.publish(second)]);
	assert.deepEqual(await transport.resolve("tie"), first.endpoint > second.endpoint ? first : second);
});

test("isolates two sessions and bounds registry discovery at 65 entries", async (t) => {
	const transport = await registry(t);
	const left = await transport.record("left", 1);
	const right = await transport.record("right", 2);
	await Promise.all([transport.publish(left), transport.publish(right)]);
	assert.deepEqual(await transport.resolve("left"), left);
	assert.deepEqual(await transport.resolve("right"), right);
	for (let index = 0; index < 65; index++) await transport.publish(await transport.record("capped", index));
	// The dead-endpoint overflow is swept on the first over-cap scan, so the
	// retry resolves the truth (nothing left) instead of failing busy.
	await rejected(transport.resolve("capped"), "not_found");
	assert.equal((await readdir(transport.paths.presence)).length, 0, "dead overflow records are swept, never retained");
});

test("foreign-schema presence files never count toward the activation cap", async (t) => {
	const transport = await registry(t);
	// The orchestrator publisher shares this directory with a different naming
	// schema (<sessionHash>.<incarnation>.<kind>.json, three files per peer),
	// and long-lived profiles accumulate hundreds of those records. They are
	// never transport activations, so they must not trip the spam guard.
	const incarnation = (index: number) => `00000000-0000-4000-8000-${index.toString().padStart(12, "0")}`;
	for (let index = 0; index < 80; index++) {
		for (const kind of ["header", "activity", "discovery"]) {
			await writeFile(join(transport.paths.presence, `${"b".repeat(64)}.${incarnation(index)}.${kind}.json`), "{}");
		}
	}
	const self = await raw(t, transport, "self", null);
	const peer = await raw(t, transport, "peer", null);
	assert.deepEqual(await transport.list(self.sessionId), [{ sessionId: "peer", reachability: "unknown" }], "listing survives a foreign-schema flood and still sees real activations");
	assert.deepEqual(await transport.resolve("peer"), peer);
	// The cap still bounds real transport activations exactly as before: the
	// 65 advertised dead-endpoint records overflow the guard, the sweep removes
	// them, and the live peers remain discoverable afterwards.
	for (let index = 0; index < 65; index++) await transport.publish(await transport.record("capped", index + 10));
	assert.deepEqual(await transport.list(self.sessionId), [{ sessionId: "peer", reachability: "unknown" }], "dead overflow is swept once and the live peer stays discoverable");
	await rejected(transport.resolve("capped"), "not_found");
});

// The sweep must never trade the spam guard for liveness probing: a genuine
// flood of records backed by real listening sockets stays over the cap, keeps
// failing busy, and its records are never removed.
test("a flood of live listeners stays over the cap and keeps failing busy", async (t) => {
	const transport = await registry(t);
	const servers: Server[] = [];
	t.after(() => { for (const server of servers) server.close(); });
	for (let index = 0; index < 66; index++) {
		const record = await transport.record(`flood-${index}`, index);
		const server = createServer(() => {});
		await new Promise<void>((resolveListen, rejectListen) => { server.once("error", rejectListen); server.listen(record.endpoint, resolveListen); });
		servers.push(server);
		await transport.publish(record);
	}
	await rejected(transport.list(), "busy");
	assert.equal((await readdir(transport.paths.presence)).length, 66, "live records are never swept");
});

test("rejects unsafe IDs, v1 schema violations, prototypes, and content-leaking errors", async (t) => {
	const transport = await registry(t);
	for (const id of ["", "/absolute", "a/b", "line\nbreak", "x".repeat(129)]) await rejected(transport.record(id), "invalid_session", id);
	const record = await transport.record("schema", 1);
	const values: unknown[] = [
		{ ...record, version: 2 }, { sessionId: record.sessionId, endpoint: record.endpoint, createdAt: 1 },
		Object.assign(Object.create({ inherited: true }), record),
	];
	const nullRecord = Object.assign(Object.create(null), record) as PresenceRecord;
	await transport.publish(nullRecord);
	await transport.removeOwn(nullRecord);
	const symbol = { ...record } as Record<PropertyKey, unknown>;
	symbol[Symbol("extra")] = true;
	Object.defineProperty(symbol, "hidden", { value: true });
	values.push(symbol);
	for (const value of values) await rejected(transport.publish(value as PresenceRecord), "invalid_presence");
	await rejected(transport.publish({ ...record, endpoint: join(transport.paths.root, "forged.sock") }), "unsafe_path", "forged.sock");
});

test("continues past malformed matching activations in either entry order", async (t) => {
	for (const malformedFirst of [true, false]) {
		const transport = await registry(t);
		const old = await transport.record("mixed", 1);
		const newest = await transport.record("mixed", 2);
		const malformed = await transport.record("mixed", 3);
		if (malformedFirst) await writeFile(transport.presencePath(malformed), "{");
		await transport.publish(old);
		await transport.publish(newest);
		if (!malformedFirst) await writeFile(transport.presencePath(malformed), "{");
		assert.deepEqual(await transport.resolve("mixed"), newest);
	}
});

test("continues past a matching activation that vanishes after directory enumeration", async (t) => {
	let vanished = "";
	const transport = await registry(t, async () => { await rm(vanished, { force: true }); });
	const valid = await transport.record("vanishing", 1);
	const missing = await transport.record("vanishing", 2);
	vanished = transport.presencePath(missing);
	await transport.publish(valid);
	await transport.publish(missing);
	assert.deepEqual(await transport.resolve("vanishing"), valid);
});

test("maps hook exceptions to a fixed I/O error even with a valid activation", async (t) => {
	for (const error of [new SessionPresenceError("invalid_presence", "SECRET/PATH"), new Error("OTHER/SECRET")]) {
		const transport = await registry(t, async () => { throw error; });
		const valid = await transport.record("hook-error", 1);
		await transport.publish(valid);
		await rejected(transport.resolve("hook-error"), "io_error", "SECRET");
	}
});

test("retains a fixed candidate error when no valid activation exists", async (t) => {
	const transport = await registry(t);
	const malformed = await transport.record("broken", 1);
	await writeFile(transport.presencePath(malformed), "{");
	await rejected(transport.resolve("broken"), "invalid_presence", malformed.endpoint);
});

test("retains unsafe-path priority over malformed candidates independent of entry order", async (t) => {
	for (const malformedFirst of [true, false]) {
		const transport = await registry(t);
		const malformed = await transport.record("priority", 1);
		const unsafe = await transport.record("priority", 2);
		if (malformedFirst) await writeFile(transport.presencePath(malformed), "{");
		await symlink("missing", transport.presencePath(unsafe));
		if (!malformedFirst) await writeFile(transport.presencePath(malformed), "{");
		await rejected(transport.resolve("priority"), "unsafe_path");
	}
});

test("descriptor reads reject symlinks, malformed or oversized candidates, and fixed errors", async (t) => {
	const transport = await registry(t);
	const record = await transport.record("recipient", 1);
	const file = transport.presencePath(record);
	for (const text of ["{", JSON.stringify({ ...record, extra: true }), JSON.stringify({ ...record, sessionId: "other" }), "x".repeat(8193)]) {
		await writeFile(file, text, { mode: 0o600 });
		await rejected(transport.resolve(record.sessionId), "invalid_presence");
		await rm(file, { force: true });
	}
	await symlink("missing", file);
	await rejected(transport.resolve(record.sessionId), "unsafe_path");
});

test("a matching FIFO cannot block presence discovery", async (t) => {
	const transport = await registry(t);
	const record = await transport.record("fifo");
	const fifo = transport.presencePath(record);
	const created = await boundedSubprocess("mkfifo", [fifo], 1000);
	assert.equal(created.timedOut, false, `mkfifo timed out: ${created.stderr}`);
	assert.equal(created.code, 0, `mkfifo failed: ${created.stderr}`);
	const moduleUrl = new URL("../lib/agents-session-transport.ts", import.meta.url).href;
	const script = `import { SessionPresenceRegistry } from ${JSON.stringify(moduleUrl)};\nconst registry = await SessionPresenceRegistry.create(${JSON.stringify(join(transport.paths.root, "..", ".."))});\ntry { await registry.resolve("fifo"); console.log("resolved"); } catch (error) { console.log(\`rejected:\${error.code}\`); }`;
	const child = await boundedSubprocess(process.execPath, ["--experimental-strip-types", "--input-type=module", "--eval", script], 1000);
	assert.equal(child.timedOut, false, `presence discovery blocked: ${child.stderr}`);
	assert.equal(child.signal, null, `presence discovery was killed: ${child.stderr}`);
	assert.equal(child.code, 0, `presence discovery failed: ${child.stderr}`);
	assert.match(child.stdout, /^rejected:invalid_presence\s*$/);
});

test("rejects a symlinked dedicated transport directory", async (t) => {
	const home = await mkdtemp(join(tmpdir(), "g-"));
	t.after(() => rm(home, { recursive: true, force: true }));
	await symlink("missing", join(home, "gentle-agents"));
	await rejected(SessionPresenceRegistry.create(home), "unsafe_path");
});

const protocolRejected = (operation: () => unknown, code: string) => assert.throws(operation, (error: unknown) => error instanceof TransportProtocolError && error.code === code);
const notification = (message = "hello") => ({ version: 1 as const, kind: "notification" as const, id: "message-1", senderSessionId: "sender", recipientSessionId: "recipient", message });
const decode = (bytes: Buffer, split = bytes.length) => {
	const decoder = new FrameDecoder();
	decoder.push(bytes.subarray(0, split));
	decoder.push(bytes.subarray(split));
	return decoder.finish();
};

test("encodes and incrementally decodes every notification and ack split boundary", () => {
	const frame = notification();
	const bytes = encodeNotificationFrame(frame);
	for (let split = 0; split <= bytes.length; split++) assert.deepEqual(decode(bytes, split), frame);
	const ack = { version: 1 as const, kind: "ack" as const, id: frame.id, accepted: false, error: "rejected" as const };
	const encodedAck = encodeAckFrame(ack);
	for (let split = 0; split <= encodedAck.length; split++) assert.deepEqual(decode(encodedAck, split), ack);
	const accepted = { version: 1 as const, kind: "ack" as const, id: frame.id, accepted: true };
	assert.deepEqual(decode(encodeAckFrame(accepted)), accepted);
});

test("enforces payload and bounded escaped raw-frame limits", () => {
	for (const message of ["a".repeat(8192), "é".repeat(4096), "\0".repeat(8192)]) assert.deepEqual(decode(encodeNotificationFrame(notification(message))), notification(message));
	protocolRejected(() => encodeNotificationFrame(notification("a".repeat(8193))), "invalid_frame");
	const decoder = new FrameDecoder();
	protocolRejected(() => decoder.push(Buffer.alloc(MAX_FRAME_BYTES + 1)), "oversized");
});

test("rejects malformed, trailing, incomplete, invalid UTF8, and terminal protocol input", () => {
	for (const [value, code] of [[Buffer.from("{\n"), "invalid_frame"], [Buffer.from("{}\n"), "invalid_frame"], [Buffer.from(`${JSON.stringify(notification())}\nextra`), "trailing_frame"], [Buffer.from(`${JSON.stringify(notification())}\n{}\n`), "trailing_frame"], [Buffer.from([0xff, 10]), "invalid_utf8"]] as const) {
		const decoder = new FrameDecoder();
		protocolRejected(() => decoder.push(value), code);
	}
	const incomplete = new FrameDecoder();
	incomplete.push(Buffer.from(JSON.stringify(notification())));
	protocolRejected(() => incomplete.finish(), "malformed");
	const complete = new FrameDecoder();
	complete.push(encodeNotificationFrame(notification()));
	complete.finish();
	protocolRejected(() => complete.finish(), "trailing_frame");
	protocolRejected(() => complete.push(Buffer.from("x")), "trailing_frame");
});

test("rejects strict programmatic fields and ack conditional violations", () => {
	const bad: unknown[] = [{ ...notification(), version: 2 }, { ...notification(), kind: "unknown" }, { ...notification(), extra: true }, { ...notification(), id: 3 }, Object.assign(Object.create({ inherited: true }), notification())];
	const symbol = { ...notification() } as Record<PropertyKey, unknown>;
	symbol[Symbol("x")] = true;
	Object.defineProperty(symbol, "hidden", { value: true });
	bad.push(symbol);
	for (const value of bad) protocolRejected(() => encodeNotificationFrame(value as never), "invalid_frame");
	for (const ack of [{ version: 1, kind: "ack", id: "message-1", accepted: true, error: "rejected" }, { version: 1, kind: "ack", id: "message-1", accepted: false }, { version: 1, kind: "ack", id: "message-1", accepted: false, error: "forged" }]) protocolRejected(() => encodeAckFrame(ack as never), "invalid_frame");
});

async function listener(t: TestContext, callback: (value: ReceivedNotification) => Promise<void> = async (_value: ReceivedNotification) => {}, options?: object) {
	const instance = new ActiveSessionListener(await registry(t), "recipient", callback, options as never);
	assert.equal(instance.record, undefined);
	await instance.start();
	return instance;
}

async function request(path: string, frame: Buffer) {
	const socket = createConnection(path), chunks: Buffer[] = [];
	socket.on("data", (chunk) => chunks.push(chunk));
	await once(socket, "connect");
	socket.write(frame.subarray(0, 3));
	socket.write(frame.subarray(3));
	await once(socket, "end");
	return chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
}

const wait = async <T>(label: string, operation: Promise<T>) => {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([operation, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), 1000); })]);
	} finally { if (timer) clearTimeout(timer); }
};
const poll = async (label: string, condition: () => boolean) => {
	const deadline = Date.now() + 1000;
	while (!condition()) {
		if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
};
const deferred = <T = void>() => {
	let resolve!: (value: T | PromiseLike<T>) => void, reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((next, fail) => { resolve = next; reject = fail; });
	return { promise, resolve, reject };
};
const fakeScheduler = () => {
	let next = 0;
	const tasks = new Map<number, () => void>();
	const delays: number[] = [];
	return {
		scheduler: { setTimeout: (task: () => void, delay: number) => { const handle = next++; delays.push(delay); tasks.set(handle, task); return handle; }, clearTimeout: (handle: number) => tasks.delete(handle) },
		get size() { return tasks.size; },
		get delays() { return delays; },
		runAll() { for (const [handle, task] of [...tasks]) { tasks.delete(handle); task(); } },
	};
};

test("listens before publishing presence and acknowledges one valid chunked notification", async (t) => {
	const received: unknown[] = [];
	const instance = await listener(t, async (value) => { received.push(value); });
	assert.ok(instance.record);
	assert.deepEqual(await instance.registry.resolve("recipient"), instance.record);
	assert.equal(await mode(instance.record.endpoint), 0o600);
	const frame = { ...notification("ready"), recipientSessionId: "recipient" };
	assert.deepEqual(await request(instance.record.endpoint, encodeNotificationFrame(frame)), { version: 1, kind: "ack", id: frame.id, accepted: true });
	assert.deepEqual(received, [{ id: frame.id, senderSessionId: frame.senderSessionId, message: frame.message }]);
	await instance.close();
});

test("rejects malformed or foreign notifications without invoking the callback", async (t) => {
	let calls = 0;
	const instance = await listener(t, async () => { calls++; });
	const foreign = { ...notification(), recipientSessionId: "other" };
	assert.equal((await request(instance.record!.endpoint, encodeNotificationFrame(foreign))).accepted, false);
	assert.equal(await request(instance.record!.endpoint, Buffer.from("{\n")), undefined);
	assert.equal(calls, 0);
	await instance.close();
});

test("caps held partial connections and rejects callback failures", async (t) => {
	const instance = await listener(t, async () => { throw new Error("no"); });
	t.after(() => instance.close());
	const held = await Promise.all(Array.from({ length: 8 }, async () => { const socket = createConnection(instance.record!.endpoint); await once(socket, "connect"); return socket; }));
	await poll("held connections", () => instance.activeConnections === 8);
	assert.equal(instance.activeConnections, 8);
	const ninth = createConnection(instance.record!.endpoint);
	await once(ninth, "close");
	assert.equal(instance.activeConnections, 8);
	await Promise.all(held.map(async (socket) => { socket.destroy(); await once(socket, "close"); }));
	const reply = await request(instance.record!.endpoint, encodeNotificationFrame({ ...notification(), recipientSessionId: "recipient" }));
	assert.equal(reply.accepted, false);
	await instance.close();
});

test("accepts during publication and becomes active only after presence succeeds", async (t) => {
	const transport = await registry(t);
	let callbackStarted!: () => void, release: (() => void) | undefined, socket: ReturnType<typeof createConnection> | undefined;
	let instance: ActiveSessionListener | undefined;
	const callbackReady = new Promise<void>((resolve) => { callbackStarted = resolve; });
	const callbackRelease = new Promise<void>((resolve) => { release = resolve; });
	t.after(async () => {
		release?.();
		socket?.destroy();
		if (instance) await wait("listener close", instance.close());
	});
	instance = new ActiveSessionListener(transport, "recipient", async () => { callbackStarted(); await callbackRelease; });
	const original = transport.publish.bind(transport);
	(transport as unknown as { publish: (record: PresenceRecord) => Promise<void> }).publish = async (record) => {
		socket = createConnection(record.endpoint);
		const chunks: Buffer[] = [];
		socket.on("data", (chunk) => chunks.push(chunk));
		socket.on("error", () => {});
		await wait("publication connection", once(socket, "connect"));
		socket.end(encodeNotificationFrame({ ...notification(), recipientSessionId: "recipient" }));
		const outcome = await wait("publication callback", Promise.race([callbackReady.then(() => "callback"), once(socket, "close").then(() => "closed")]));
		assert.equal(outcome, "callback");
		assert.equal(instance!.status, "accepting");
		assert.equal(instance!.activeConnections, 1);
		release!();
		await wait("publication response", once(socket, "end"));
		assert.equal(JSON.parse(Buffer.concat(chunks).toString()).accepted, true);
		await original(record);
	};
	await wait("listener start", instance.start());
	assert.equal(instance.status, "active");
});

test("rolls back publication failures without listener residue", async (t) => {
	const transport = await registry(t);
	let attempted: PresenceRecord | undefined;
	const failed = new ActiveSessionListener(transport, "failed", async () => {});
	t.after(async () => { await wait("failed listener close", failed.close()); });
	(transport as unknown as { publish: (record: PresenceRecord) => Promise<void> }).publish = async (record) => { attempted = record; throw new Error("fail"); };
	await wait("failed listener start", assert.rejects(failed.start()));
	assert.ok(attempted);
	assert.equal(failed.status, "idle");
	assert.equal(failed.record, undefined);
	assert.equal(failed.activeConnections, 0);
	await assert.rejects(lstat(attempted.endpoint));
});

test("contains runtime server errors in one fixed cleanup", async (t) => {
	const instance = await listener(t);
	t.after(async () => { await wait("failed listener close", instance.close()); });
	const endpoint = instance.record!.endpoint;
	const controlled = instance as unknown as { server: { close: (callback?: () => void) => unknown; emit: (event: string, error: unknown) => boolean; on: (event: string, listener: () => void) => unknown } };
	const close = controlled.server.close.bind(controlled.server);
	let closes = 0;
	controlled.server.close = (callback) => { closes++; return close(callback); };
	controlled.server.on("error", () => {});
	controlled.server.emit("error", new Error("SECRET server error"));
	controlled.server.emit("error", new Error("SECOND error"));
	await poll("listener failure", () => Boolean(instance.failure));
	await wait("server cleanup", instance.closed);
	assert.equal(instance.failure?.code, "io_error");
	assert.equal(instance.failure?.message, "listener failed");
	assert.equal(instance.status, "failed");
	assert.equal(closes, 1);
	assert.equal(instance.activeConnections, 0);
	await assert.rejects(lstat(endpoint));
	await rejected(instance.registry.resolve("recipient"), "not_found");
});

const clientRejected = (operation: Promise<unknown>, code: string) => assert.rejects(operation, (error: unknown) => error instanceof ActiveSessionClientError && error.code === code);
async function raw(t: TestContext, transport: SessionPresenceRegistry, id: string, reply?: Buffer | null, createdAt?: number) {
	const record = await transport.record(id, createdAt), server = createServer((socket) => { socket.on("error", () => {}); socket.on("data", () => { if (reply !== null) socket.end(reply); }); });
	await new Promise<void>((resolveListen, rejectListen) => { server.once("error", rejectListen); server.listen(record.endpoint, resolveListen); });
	await transport.publish(record);
	t.after(async () => { await transport.removeOwn(record); await new Promise<void>((resolveClose) => server.close(() => resolveClose())); });
	return record;
}

test("client delivers one exact notification from its fixed active sender", async (t) => {
	const transport = await registry(t), received: unknown[] = [];
	const sender = new ActiveSessionListener(transport, "sender", async () => {}), recipient = new ActiveSessionListener(transport, "recipient", async (value) => { received.push(value); });
	t.after(() => Promise.all([sender.close(), recipient.close()]));
	await Promise.all([sender.start(), recipient.start()]);
	const client = new ActiveSessionClient(transport, "sender");
	assert.deepEqual(await wait("client accepted", client.sendNotification("recipient", "exact", { id: "outbound-1" })), { id: "outbound-1", accepted: true });
	assert.deepEqual(received, [{ id: "outbound-1", senderSessionId: "sender", message: "exact" }]);
	await clientRejected(client.sendNotification("sender", "self"), "self");
});

test("client pins a selected activation and never connects to its replacement", async (t) => {
	const transport = await registry(t);
	const old = await raw(t, transport, "recipient", undefined, 1);
	const replacement = await raw(t, transport, "recipient", undefined, 2);
	let connects = 0;
	const client = new ActiveSessionClient(transport, "sender", {
		connect: (endpoint) => {
			connects += 1;
			return createConnection(endpoint);
		},
	});
	await clientRejected(client.sendNotification("recipient", "selected", { expectedActivation: old } as never), "stale");
	assert.equal(connects, 0, "a changed registry activation is rejected before opening a socket");
	await clientRejected(client.sendNotification("recipient", "host changed", { expectedActivation: replacement, beforeConnect: () => false }), "stale");
	assert.equal(connects, 0, "a stale host guard is checked after resolution and before connecting");
	assert.deepEqual(await transport.resolve("recipient"), replacement, "the replacement remains intact for a later explicit send");
});

test("client bounds admission and aborts or closes each pending send once", async (t) => {
	const transport = await registry(t), record = await raw(t, transport, "held", null);
	const client = new ActiveSessionClient(transport, "sender"), pre = new AbortController(); pre.abort();
	await clientRejected(client.sendNotification("missing", "x"), "not_found");
	await clientRejected(client.sendNotification("held", "x", { signal: pre.signal }), "aborted");
	const pending = Array.from({ length: 8 }, (_, index) => client.sendNotification(record.sessionId, "x", { id: `held-${index}` }));
	await poll("client admission", () => client.pendingCount === 8);
	await clientRejected(client.sendNotification(record.sessionId, "x"), "busy");
	client.close();
	await Promise.all(pending.map((operation) => clientRejected(operation, "closed")));
	assert.equal(client.pendingCount, 0); assert.equal(client.closed, true);
	await clientRejected(client.sendNotification(record.sessionId, "x"), "closed");
});

test("client enforces bounded deadlines, aborts awaiting ack, and rejects hostile replies", async (t) => {
	const transport = await registry(t), record = await transport.record("seam"); await transport.publish(record);
	t.after(() => transport.removeOwn(record));
	const clock = fakeScheduler(), socket = new Socket(); (socket as unknown as { write: () => boolean }).write = () => true;
	const timeout = new ActiveSessionClient(transport, "sender", { scheduler: clock.scheduler, connect: () => socket, connectDeadlineMs: 1, ackDeadlineMs: 1 });
	const connecting = timeout.sendNotification("seam", "x"); await poll("connect timer", () => clock.size === 1); clock.runAll(); await clientRejected(connecting, "connect_timeout");
	const ackSocket = new Socket(); (ackSocket as unknown as { write: () => boolean }).write = () => true;
	const awaiting = new ActiveSessionClient(transport, "sender", { scheduler: clock.scheduler, connect: () => ackSocket, connectDeadlineMs: 1, ackDeadlineMs: 1 });
	const ack = awaiting.sendNotification("seam", "x"); await poll("ack connect", () => clock.size === 1); ackSocket.emit("connect"); await poll("ack timer", () => clock.size === 1); clock.runAll(); await clientRejected(ack, "ack_timeout");
	const abortSocket = new Socket(); (abortSocket as unknown as { write: () => boolean }).write = () => true;
	const abort = new AbortController(), aborting = new ActiveSessionClient(transport, "sender", { connect: () => abortSocket });
	const aborted = aborting.sendNotification("seam", "x", { signal: abort.signal }); await poll("abort socket", () => abortSocket.listenerCount("error") > 0); abortSocket.emit("connect"); abort.abort(); await clientRejected(aborted, "aborted"); abortSocket.emit("error", new Error("late"));
	for (const [id, reply, code] of [["wrong", encodeAckFrame({ version: 1, kind: "ack", id: "other", accepted: true }), "invalid_ack"], ["malformed", Buffer.from("{\n"), "invalid_ack"], ["trailing", Buffer.concat([encodeAckFrame({ version: 1, kind: "ack", id: "trailing", accepted: true }), Buffer.from("x")]), "invalid_ack"], ["drop", undefined, "invalid_ack"], ["negative", encodeAckFrame({ version: 1, kind: "ack", id: "negative", accepted: false, error: "rejected" }), "remote_rejected"]] as const) {
		await raw(t, transport, id, reply); await clientRejected(new ActiveSessionClient(transport, "sender").sendNotification(id, "x", { id }), code);
	}
});

test("a listener whose callback pauses the sender answers busy, an ack older clients already read as a rejection; any other failure stays rejected", async (t) => {
	const transport = await registry(t);
	let calls = 0;
	const listener = new ActiveSessionListener(transport, "recipient", async ({ message }) => { calls += 1; throw message === "burst" ? new PeerPausedError() : new Error("stale session transport"); });
	await listener.start();
	t.after(() => listener.close());
	const client = new ActiveSessionClient(transport, "sender");
	await clientRejected(client.sendNotification("recipient", "burst"), "remote_paused");
	await clientRejected(client.sendNotification("recipient", "stale"), "remote_rejected");
	assert.equal(calls, 2, "nothing is sent again by itself");
	const socket = createConnection(listener.record!.endpoint);
	const chunks: Buffer[] = [];
	socket.on("data", (chunk: Buffer) => chunks.push(chunk));
	socket.write(encodeNotificationFrame({ version: 1, kind: "notification", id: "wire", senderSessionId: "sender", recipientSessionId: "recipient", message: "burst" }));
	await once(socket, "end");
	// The v1 ack fields and error names from before this code: such a client checks `accepted`, never the name.
	assert.equal(Buffer.concat(chunks).toString(), `{"version":1,"kind":"ack","id":"wire","accepted":false,"error":"busy"}\n`);
});

test("client removes only definitively stale presence and leaves timeout or replacement records", async (t) => {
	const transport = await registry(t), stale = await transport.record("stale", 1); await transport.publish(stale);
	await clientRejected(new ActiveSessionClient(transport, "sender").sendNotification("stale", "x"), "io_error"); await rejected(transport.resolve("stale"), "not_found");
	const old = await transport.record("replaced", 1), newer = await transport.record("replaced", 2); await transport.publish(old);
	const socket = new Socket(), client = new ActiveSessionClient(transport, "sender", { connect: () => socket }), resolve = transport.resolve.bind(transport);
	(transport as unknown as { resolve: () => Promise<PresenceRecord> }).resolve = async () => old;
	const replacing = client.sendNotification("replaced", "x"); await poll("replacement connect", () => socket.listenerCount("error") > 0); await transport.publish(newer); socket.emit("error", Object.assign(new Error("refused"), { code: "ECONNREFUSED" }));
	await clientRejected(replacing, "io_error"); (transport as unknown as { resolve: typeof resolve }).resolve = resolve; assert.deepEqual(await transport.resolve("replaced"), newer);
	const held = await raw(t, transport, "timeout", null), clock = fakeScheduler();
	const timed = new ActiveSessionClient(transport, "sender", { scheduler: clock.scheduler, ackDeadlineMs: 1 }).sendNotification("timeout", "x"); await poll("timeout timer", () => clock.delays.length === 2); clock.runAll(); await clientRejected(timed, "ack_timeout"); assert.deepEqual(await transport.resolve(held.sessionId), held);
});

test("client serializes definitive stale cleanup before its result", async (t) => {
	const transport = await registry(t), record = await transport.record("stale-race"); await transport.publish(record);
	const gate = deferred<void>(), clock = fakeScheduler(), socket = new Socket(); let removals = 0, settled = false;
	(transport as unknown as { removeOwn: () => Promise<void> }).removeOwn = async () => { removals++; await gate.promise; };
	const pending = new ActiveSessionClient(transport, "sender", { scheduler: clock.scheduler, connect: () => socket }).sendNotification("stale-race", "x").finally(() => { settled = true; });
	await poll("stale listener", () => socket.listenerCount("error") > 0 && clock.size === 1);
	socket.emit("error", Object.assign(new Error("missing"), { code: "ENOENT" })); socket.emit("error", Object.assign(new Error("again"), { code: "ECONNREFUSED" }));
	assert.equal(removals, 1); assert.equal(clock.size, 0); await new Promise<void>((resolve) => setImmediate(resolve)); assert.equal(settled, false);
	gate.resolve(); await clientRejected(pending, "io_error");
});

test("client ignores coded stale errors after abort or close", async (t) => {
	const transport = await registry(t), record = await transport.record("late-stale"); await transport.publish(record);
	let removals = 0; (transport as unknown as { removeOwn: () => Promise<void> }).removeOwn = async () => { removals++; };
	for (const action of ["abort", "close"] as const) {
		const socket = new Socket(), controller = new AbortController(), client = new ActiveSessionClient(transport, "sender", { connect: () => socket });
		const pending = client.sendNotification("late-stale", "x", { signal: controller.signal }); await poll(`${action} listener`, () => socket.listenerCount("error") > 0);
		if (action === "abort") controller.abort(); else client.close(); await clientRejected(pending, action === "abort" ? "aborted" : "closed"); socket.emit("error", Object.assign(new Error("late"), { code: "ENOENT" }));
	}
	assert.equal(removals, 0);
});

test("settles partial EOF, socket error, and listener close without leaking admission", async (t) => {
	let calls = 0;
	const instance = await listener(t, async () => { calls++; });
	const clients: ReturnType<typeof createConnection>[] = [];
	t.after(async () => {
		for (const socket of clients) socket.destroy();
		await wait("listener close", instance.close());
	});
	const partial = createConnection(instance.record!.endpoint);
	clients.push(partial);
	partial.on("error", () => {});
	await wait("partial connection", once(partial, "connect"));
	partial.end(Buffer.from('{"version":1'));
	await wait("partial close", once(partial, "close"));
	assert.equal(instance.activeConnections, 0);
	const errored = createConnection(instance.record!.endpoint);
	clients.push(errored);
	errored.on("error", () => {});
	await wait("error connection", once(errored, "connect"));
	const serverSocket = [...instance.sockets][0];
	serverSocket.destroy(new Error("socket failure"));
	await wait("error close", once(errored, "close"));
	assert.equal(instance.activeConnections, 0);
	const held = await Promise.all(Array.from({ length: 2 }, async () => {
		const socket = createConnection(instance.record!.endpoint);
		clients.push(socket);
		socket.on("error", () => {});
		await wait("held connection", once(socket, "connect"));
		return socket;
	}));
	await poll("held connections", () => instance.activeConnections === 2);
	const heldCloses = held.map((socket) => wait("held close", once(socket, "close")));
	await wait("listener close", instance.close());
	await Promise.all(heldCloses);
	assert.equal(instance.activeConnections, 0);
	assert.equal(calls, 0);
});

test("bounds callback deadlines and ignores late settlement", async (t) => {
	const clock = fakeScheduler(), pending = new Map<string, ReturnType<typeof deferred<void>>>(), unhandled: unknown[] = [];
	const onUnhandled = (error: unknown) => unhandled.push(error);
	process.on("unhandledRejection", onUnhandled);
	t.after(() => process.off("unhandledRejection", onUnhandled));
	const instance = await listener(t, async (value) => {
		assert.equal(Object.isFrozen(value), true);
		const next = deferred();
		pending.set(value.id, next);
		await next.promise;
	}, { callbackDeadlineMs: 1, scheduler: clock.scheduler });
	t.after(() => instance.close());
	const replies = ["late-resolve", "late-reject"].map((id) => request(instance.record!.endpoint, encodeNotificationFrame({ ...notification(), id, recipientSessionId: "recipient" })));
	await poll("callbacks", () => pending.size === 2);
	assert.deepEqual(clock.delays, [1, 1]);
	clock.runAll();
	assert.deepEqual(await Promise.all(replies.map((reply) => wait("timeout reply", reply))), [
		{ version: 1, kind: "ack", id: "late-resolve", accepted: false, error: "timeout" },
		{ version: 1, kind: "ack", id: "late-reject", accepted: false, error: "timeout" },
	]);
	pending.get("late-resolve")!.resolve();
	pending.get("late-reject")!.reject(new Error("late"));
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(instance.activeConnections, 0);
	assert.deepEqual(unhandled, []);
	for (const deadline of [0, 2001, 1.5]) assert.throws(() => new ActiveSessionListener(instance.registry, "recipient", async () => {}, { callbackDeadlineMs: deadline } as never));
});

test("rejects active close and concurrent duplicates without a second callback", async (t) => {
	let calls = 0;
	const gate = deferred(), instance = await listener(t, async () => { calls++; await gate.promise; });
	t.after(() => instance.close());
	const frame = encodeNotificationFrame({ ...notification(), id: "duplicate", recipientSessionId: "recipient" });
	const first = request(instance.record!.endpoint, frame);
	await poll("first callback", () => instance.activeConnections === 1);
	assert.deepEqual(await wait("duplicate reply", request(instance.record!.endpoint, frame)), { version: 1, kind: "ack", id: "duplicate", accepted: false, error: "duplicate" });
	assert.equal(calls, 1);
	assert.equal(instance.activeConnections, 1);
	await instance.close();
	assert.equal(await wait("closed request", first), undefined);
	assert.equal(instance.activeConnections, 0);
	gate.resolve();
});

test("retains rejected and timed-out IDs and evicts only the oldest of 64", async (t) => {
	let calls = 0;
	const clock = fakeScheduler(), timeout = deferred();
	const instance = await listener(t, async (value) => { calls++; if (value.id === "reject") throw new Error("no"); if (value.id === "timeout") await timeout.promise; }, { callbackDeadlineMs: 1, scheduler: clock.scheduler });
	t.after(() => instance.close());
	for (const id of ["reject", "timeout"]) {
		const reply = request(instance.record!.endpoint, encodeNotificationFrame({ ...notification(), id, recipientSessionId: "recipient" }));
		if (id === "timeout") { await poll("timeout callback", () => clock.size === 1); clock.runAll(); assert.equal((await reply).error, "timeout"); } else assert.equal((await reply).error, "rejected");
		assert.equal((await request(instance.record!.endpoint, encodeNotificationFrame({ ...notification(), id, recipientSessionId: "recipient" }))).error, "duplicate");
	}
	const lru = await listener(t, async () => { calls++; });
	t.after(() => lru.close());
	for (let id = 0; id < 65; id++) assert.equal((await request(lru.record!.endpoint, encodeNotificationFrame({ ...notification(), id: `evict-${id}`, recipientSessionId: "recipient" }))).accepted, true);
	assert.equal((await request(lru.record!.endpoint, encodeNotificationFrame({ ...notification(), id: "evict-1", recipientSessionId: "recipient" }))).error, "duplicate");
	assert.equal((await request(lru.record!.endpoint, encodeNotificationFrame({ ...notification(), id: "evict-0", recipientSessionId: "recipient" }))).accepted, true);
	assert.equal(calls, 68);
});

type EndpointStat = Pick<Awaited<ReturnType<typeof lstat>>, "dev" | "ino" | "uid">;
const sameEndpointIdentity = (left: EndpointStat | undefined, right: EndpointStat | undefined) => Boolean(left && right && left.dev === right.dev && left.ino === right.ino && left.uid === right.uid);
const endpointCleanupDiagnostic = (kind: "socket" | "file" | "symlink", original: EndpointStat, replacement: EndpointStat | undefined, after: EndpointStat | undefined, endpointAbsentBeforeReplacement: boolean) => JSON.stringify({
	kind,
	originalIdentityEqualsReplacement: sameEndpointIdentity(original, replacement),
	endpointAbsentBeforeReplacement,
	replacementSurvived: after !== undefined,
	afterIdentityMatchesReplacement: sameEndpointIdentity(after, replacement),
});
async function preservesReplacementEndpoint(t: TestContext, kind: "socket" | "file" | "symlink") {
	let replacement: ReturnType<typeof createServer> | undefined;
	let endpoint = "", replacementStat: Awaited<ReturnType<typeof lstat>> | undefined;
	let endpointAbsentBeforeReplacement = false, closeFailed = false;
	const instance = await listener(t, async () => {}, { beforeEndpointCleanup: async () => {
		try { await lstat(endpoint); } catch (error) { endpointAbsentBeforeReplacement = (error as NodeJS.ErrnoException).code === "ENOENT"; }
		if (kind === "socket") {
			const candidate = createServer();
			try {
				await new Promise<void>((resolve, reject) => { candidate.once("error", reject); candidate.listen(endpoint, resolve); });
				candidate.unref();
				replacement = candidate;
				replacementStat = await lstat(endpoint);
			} catch { /* diagnostics below retain only fixed fields */ }
		} else {
			try {
				if (kind === "file") await writeFile(endpoint, "replacement"); else await symlink("replacement", endpoint);
				replacementStat = await lstat(endpoint);
			} catch { /* diagnostics below retain only fixed fields */ }
		}
	} });
	endpoint = instance.record!.endpoint;
	const original = await lstat(endpoint);
	try { await instance.close(); } catch { closeFailed = true; }
	let after: Awaited<ReturnType<typeof lstat>> | undefined;
	try { after = await lstat(endpoint); } catch { /* replacementSurvived remains false */ }
	t.diagnostic(endpointCleanupDiagnostic(kind, original, replacementStat, after, endpointAbsentBeforeReplacement));
	try {
		assert.equal(closeFailed, false);
		assert.equal(original.isSocket(), true, "the listener's original endpoint is a socket");
		assert.ok(replacementStat, "the cleanup seam created a replacement");
		assert.ok(after, "the replacement survives listener cleanup");
		assert.equal(kind === "socket" ? after.isSocket() : kind === "file" ? after.isFile() : after.isSymbolicLink(), true);
		await rejected(instance.registry.resolve("recipient"), "not_found");
	} finally {
		if (replacement) await new Promise<void>((resolve) => replacement!.close(() => resolve()));
	}
}

test("preserves a replacement socket endpoint through listener cleanup", (t) => preservesReplacementEndpoint(t, "socket"));
test("preserves a replacement file endpoint through listener cleanup", (t) => preservesReplacementEndpoint(t, "file"));
test("preserves a replacement symlink endpoint through listener cleanup", (t) => preservesReplacementEndpoint(t, "symlink"));
test("removes an untouched own socket endpoint", async (t) => {
	const instance = await listener(t);
	const endpoint = instance.record!.endpoint;
	await instance.close();
	await assert.rejects(lstat(endpoint));
	await rejected(instance.registry.resolve("recipient"), "not_found");
});

test("waits for an invalidated delayed startup before closing", async (t) => {
	const transport = await registry(t), candidate = await transport.record("recipient"), gate = deferred<PresenceRecord>();
	let records = 0, closed = false;
	(transport as unknown as { record: (sessionID: string) => Promise<PresenceRecord> }).record = async () => { records++; return gate.promise; };
	const instance = new ActiveSessionListener(transport, "recipient", async () => {});
	const start = instance.start(), closing = instance.close().then(() => { closed = true; });
	t.after(async () => { gate.resolve(candidate); await Promise.allSettled([start, closing]); await instance.close(); });
	await poll("delayed record", () => records === 1);
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(closed, false);
	gate.resolve(candidate);
	await assert.rejects(wait("invalidated start", start), (error: unknown) => error instanceof SessionPresenceError && error.code === "io_error");
	await wait("delayed close", closing);
	assert.equal(instance.status, "closed");
	assert.equal(instance.record, undefined);
	await assert.rejects(lstat(candidate.endpoint));
	await rejected(transport.resolve("recipient"), "not_found");
});

test("rolls back a delayed publish after a runtime server failure", async (t) => {
	const transport = await registry(t), gate = deferred<void>();
	const publish = transport.publish.bind(transport);
	let attempted: PresenceRecord | undefined, publishes = 0;
	(transport as unknown as { publish: (record: PresenceRecord) => Promise<void> }).publish = async (record) => { attempted = record; publishes++; await gate.promise; await publish(record); };
	const instance = new ActiveSessionListener(transport, "recipient", async () => {});
	const start = instance.start();
	t.after(async () => { gate.resolve(); await Promise.allSettled([start]); await instance.close(); });
	await poll("delayed publish", () => Boolean(attempted));
	const controlled = instance as unknown as { server: { emit: (event: string, error: unknown) => boolean } };
	controlled.server.emit("error", new Error("server failed"));
	await poll("startup failure", () => Boolean(instance.failure));
	gate.resolve();
	await assert.rejects(wait("failed delayed publish", start), (error: unknown) => error instanceof SessionPresenceError && error.code === "io_error");
	await wait("failed cleanup", instance.closed);
	assert.equal(publishes, 1);
	assert.equal(instance.status, "failed");
	assert.equal(instance.record, undefined);
	await assert.rejects(lstat(attempted!.endpoint));
	await rejected(transport.resolve("recipient"), "not_found");
});

test("shares concurrent starts through one record, listen, and publish", async (t) => {
	const transport = await registry(t);
	const record = transport.record.bind(transport), publish = transport.publish.bind(transport);
	let records = 0, publishes = 0;
	(transport as unknown as { record: (sessionID: string) => Promise<PresenceRecord> }).record = async (sessionID) => { records++; return record(sessionID); };
	(transport as unknown as { publish: (value: PresenceRecord) => Promise<void> }).publish = async (value) => { publishes++; await publish(value); };
	const instance = new ActiveSessionListener(transport, "recipient", async () => {});
	t.after(() => instance.close());
	await wait("concurrent starts", Promise.all([instance.start(), instance.start()]));
	assert.equal(records, 1);
	assert.equal(publishes, 1);
	assert.equal(instance.status, "active");
	const endpoint = instance.record!.endpoint;
	await instance.close();
	await assert.rejects(lstat(endpoint));
	await rejected(transport.resolve("recipient"), "not_found");
});

test("shares concurrent close through delayed final cleanup", async (t) => {
	const gate = deferred<void>();
	let cleanupCalls = 0, firstDone = false, secondDone = false;
	const instance = await listener(t, async () => {}, { beforeEndpointCleanup: async () => { cleanupCalls++; await gate.promise; } });
	const held = createConnection(instance.record!.endpoint);
	held.on("error", () => {});
	await wait("held connection", once(held, "connect"));
	t.after(async () => { gate.resolve(); held.destroy(); await instance.close(); });
	const endpoint = instance.record!.endpoint;
	const first = instance.close().then(() => { firstDone = true; });
	const second = instance.close().then(() => { secondDone = true; });
	await poll("delayed cleanup", () => cleanupCalls === 1);
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(firstDone, false);
	assert.equal(secondDone, false);
	assert.equal(instance.activeConnections, 0);
	gate.resolve();
	await Promise.all([wait("first close", first), wait("second close", second)]);
	assert.equal(cleanupCalls, 1);
	assert.equal(instance.status, "closed");
	await assert.rejects(lstat(endpoint));
	await rejected(instance.registry.resolve("recipient"), "not_found");
});
