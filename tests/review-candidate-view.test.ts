import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import childProcess from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import {
	BASE_REF_ACCEPTED_FORMS,
	CandidateViewRegistry,
	CandidateViewError,
	hasExpectedExecutableBits,
	type CandidateGitExecutor,
	createCandidateView,
	decodeCandidateContextManifest,
	deriveChangedPathManifest,
	digestChangedPathManifest,
	injectReviewCandidateView,
	readCandidateContextManifestPage,
	resolveCanonicalCandidateBase,
	type NativeCandidateProjectionDescriptor,
} from "../lib/review-candidate-view.ts";
import { assertCandidateOwnerParent, assertTrustedWindowsOwner, prepareCandidateOwnerParent, removeCandidateOwner, setWindowsAclAuthorityForTesting, sweepCandidateOwners, validatePrivateWindowsDacl, validatePrivateWindowsOwner, windowsChildEnvironment, WindowsDaclValidationError, WindowsOwnerValidationError, type CandidateViewOwner } from "../lib/review-candidate-view-owner.ts";

function git(cwd: string, ...arguments_: string[]): string {
	return execFileSync("git", arguments_, { cwd, encoding: "utf8" }).trim();
}

function repository(t: test.TestContext): string {
	const cwd = mkdtempSync(join(tmpdir(), "gentle-pi-candidate-view-"));
	t.after(() => {
		if (process.platform !== "win32") execFileSync("chmod", ["-R", "u+rwx", cwd]);
		rmSync(cwd, { recursive: true, force: true });
	});
	git(cwd, "init", "-b", "main");
	writeFileSync(join(cwd, "tracked.txt"), "base\n");
	git(cwd, "add", "tracked.txt");
	git(cwd, "-c", "user.name=Candidate Test", "-c", "user.email=candidate@example.invalid", "commit", "-m", "base");
	return cwd;
}

function ownerMarker(root: string): string { return `${root}.owner.json`; }

// The candidate root a view's isolated clone is created at, when `arguments_` is that clone.
function candidateRoot(arguments_: readonly string[]): string | undefined {
	return arguments_[0] === "clone" ? arguments_.at(-1) : undefined;
}

interface CandidateRemovalObserver { failing: boolean; noop: boolean; removals: string[]; after?: (path: string) => void }

// A candidate view is removed as a directory; observe (or fault) that removal without touching
// any other recursive removal, such as fixture teardown.
function observeCandidateRemoval(t: test.TestContext, initial: Partial<CandidateRemovalObserver> = {}): CandidateRemovalObserver {
	const state: CandidateRemovalObserver = { failing: false, noop: false, removals: [], ...initial };
	const original = fs.rmSync;
	t.mock.method(fs, "rmSync", (path: Parameters<typeof fs.rmSync>[0], options?: Parameters<typeof fs.rmSync>[1]) => {
		if (typeof path !== "string" || !/[\\/]candidate-views[\\/]/.test(path)) return original(path, options);
		state.removals.push(path);
		if (state.failing) throw Object.assign(new Error("fixture removal failure"), { code: "EBUSY" });
		if (state.noop) return;
		original(path, options);
		state.after?.(path);
	});
	syncBuiltinESMExports();
	t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
	return state;
}

// A candidate view as older versions created it: a linked worktree of the contributor repository.
function legacyCandidateView(cwd: string, owner: Partial<CandidateViewOwner> = {}): { root: string; marker: string; owner: CandidateViewOwner } {
	const commonDir = realpathSync(join(cwd, ".git"));
	const parent = join(commonDir, "gentle-ai", "candidate-views");
	mkdirSync(parent, { recursive: true, mode: 0o700 });
	if (process.platform !== "win32") { chmodSync(join(commonDir, "gentle-ai"), 0o700); chmodSync(parent, 0o700); }
	const uuid = randomUUID(), root = join(parent, uuid);
	git(cwd, "worktree", "add", "--detach", "--no-checkout", root, "HEAD");
	const record: CandidateViewOwner = { version: 1, uuid, token: randomUUID(), pid: process.pid, host: null, root, commonDir, ...owner };
	writeFileSync(ownerMarker(root), JSON.stringify(record), { mode: 0o600 });
	return { root, marker: ownerMarker(root), owner: record };
}

function mockWindowsAcl(t: test.TestContext): void {
	setWindowsAclAuthorityForTesting(() => {});
	t.after(() => setWindowsAclAuthorityForTesting());
}

function orphanFixture(t: test.TestContext) {
	const cwd = repository(t);
	const registry = new CandidateViewRegistry();
	const view = registry.create({ contributorRoot: cwd });
	const marker = ownerMarker(view.root);
	const owner = JSON.parse(readFileSync(marker, "utf8"));
	owner.pid = 2147483000;
	writeFileSync(marker, JSON.stringify(owner));
	return { cwd, registry, view, marker, owner };
}

function mockOwnerProbe(t: test.TestContext, code?: string): void {
	t.mock.method(process, "kill", () => {
		if (code) throw Object.assign(new Error("fixture probe"), { code });
		return true;
	});
}

test("windowsChildEnvironment removes every case-variant of SystemRoot and windir, keeping one canonical key each", () => {
	const base: NodeJS.ProcessEnv = { SYSTEMROOT: "spoofed", SystemRoot: "real-root", WINDIR: "spoofed-windir", windir: "real-windir", PATH: "preserved", GENTLE_PI_CANDIDATE_OWNER_PATH: "kept" };
	const result = windowsChildEnvironment(base, { SystemRoot: "C:\\WINDOWS" });
	assert.deepEqual(Object.keys(result).filter((key) => key.toLowerCase() === "systemroot"), ["SystemRoot"]);
	assert.equal(result.SystemRoot, "C:\\WINDOWS");
	assert.deepEqual(Object.keys(result).filter((key) => key.toLowerCase() === "windir"), ["windir"]);
	assert.equal(result.windir, "real-windir");
	assert.equal(result.PATH, "preserved");
	assert.equal(result.GENTLE_PI_CANDIDATE_OWNER_PATH, "kept");
	// The caller's environment object is never mutated.
	assert.deepEqual(base, { SYSTEMROOT: "spoofed", SystemRoot: "real-root", WINDIR: "spoofed-windir", windir: "real-windir", PATH: "preserved", GENTLE_PI_CANDIDATE_OWNER_PATH: "kept" });
});

test("windowsChildEnvironment preserves the canonical-cased value when only a variant is present, and is a no-op for empty input", () => {
	const canonicalPreferred = windowsChildEnvironment({ SYSTEMROOT: "spoofed", SystemRoot: "real-root" });
	assert.deepEqual(Object.keys(canonicalPreferred).filter((key) => key.toLowerCase() === "systemroot"), ["SystemRoot"]);
	assert.equal(canonicalPreferred.SystemRoot, "real-root");
	const variantOnly = windowsChildEnvironment({ SYSTEMROOT: "C:\\ONLY-UPPER", WINDIR: "C:\\ONLY-WINDIR" });
	assert.equal(variantOnly.SystemRoot, "C:\\ONLY-UPPER");
	assert.equal(variantOnly.windir, "C:\\ONLY-WINDIR");
	assert.equal(windowsChildEnvironment({ SYSTEMROOT: undefined, systemroot: "C:\\LOWER" }).SystemRoot, "C:\\LOWER");
	assert.deepEqual(windowsChildEnvironment({}), {});
	assert.deepEqual(windowsChildEnvironment({ PATH: "only-path" }), { PATH: "only-path" });
	const overriddenVariant = windowsChildEnvironment({ windir: "old" }, { WINDIR: "C:\\NEW" });
	assert.deepEqual(Object.keys(overriddenVariant).filter((key) => key.toLowerCase() === "windir"), ["windir"]);
	assert.equal(overriddenVariant.windir, "C:\\NEW");
});

test("candidate ownership is private and durable before the view is cloned; ordinary cleanup removes its marker", (t) => {
	const cwd = repository(t);
	let observed = false;
	let syncs = 0;
	const fsync = fs.fsyncSync;
	t.mock.method(fs, "fsyncSync", (fd: number) => { syncs++; fsync(fd); });
	syncBuiltinESMExports();
	t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
	const registry = new CandidateViewRegistry((file, args, options) => {
		const root = candidateRoot(args);
		if (root !== undefined) {
			const marker = ownerMarker(root);
			const owner = JSON.parse(readFileSync(marker, "utf8"));
			assert.equal(owner.root, root);
			assert.equal(owner.pid, process.pid);
			assert.match(owner.token, /^[0-9a-f-]{36}$/);
			if (process.platform !== "win32") assert.equal(lstatSync(marker).mode & 0o777, 0o600);
			assert.equal(existsSync(root), false);
			assert.ok(syncs >= (process.platform === "win32" ? 1 : 4), "marker and every newly created ancestor must be durable before add");
			observed = true;
		}
		return execFileSync(file, args, options);
	});
	const view = registry.create({ contributorRoot: cwd });
	assert.equal(observed, true);
	view.cleanup();
	assert.equal(existsSync(view.root), false);
	assert.equal(existsSync(ownerMarker(view.root)), false);
});

test("private candidate owner accepts safe Windows artifacts", (t) => {
	mockWindowsAcl(t);
	const view = new CandidateViewRegistry(undefined, "win32").create({ contributorRoot: repository(t) });
	try {
		assert.equal(lstatSync(ownerMarker(view.root)).isFile(), true);
		assert.doesNotThrow(() => view.verify());
	} finally {
		view.cleanup();
	}
});

test("private candidate owner rejects an untrusted conditional Windows allow ACE", () => {
	assert.throws(
		() => validatePrivateWindowsDacl("D:P(A;OICI;FA;;;S-1-5-21-1)(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(XA;OICI;FA;;;S-1-5-21-2)", "S-1-5-21-1", true),
		(error: unknown) => error instanceof WindowsDaclValidationError && error.reason === "ace-type" && !error.message.includes("S-1-5-21-2"),
	);
});

test("private candidate owner reports bounded Windows DACL mismatch reasons", () => {
	const dacl = "D:P(A;OICI;FA;;;S-1-5-21-1)(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)";
	for (const [reason, invalid] of [["ace-flags", dacl.replace("OICI", "OI")], ["ace-rights", dacl.replace("FA", "FR")], ["ace-reserved-fields", dacl.replace(";;;S-1-5-21-1", ";object;;S-1-5-21-1")], ["ace-trustee", dacl.replace("S-1-5-21-1", "S-1-5-21-2")], ["ace-duplicate", `${dacl}(A;OICI;FA;;;SY)`], ["ace-count", dacl.replace("(A;OICI;FA;;;BA)", "")]] as const) {
		assert.throws(() => validatePrivateWindowsDacl(invalid, "S-1-5-21-1", true), (error: unknown) => error instanceof WindowsDaclValidationError && error.reason === reason && error.message === `Windows DACL validation failed: ${reason}${reason === "ace-trustee" ? " (sid)" : ""}`);
	}
});

test("private candidate owner reports bounded Windows DACL mismatch reasons for trustees", () => {
	const dacl = "D:P(A;OICI;FA;;;S-1-5-21-1)(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)";
	for (const [trustee, classification] of [["OW", "OW"], ["CO", "CO"], ["BU", "BU"], ["AU", "AU"], ["WD", "WD"], ["LA", "LA"], ["S-1-5-21-999-888-777-666", "sid"], ["unknown", "other"], ["", "missing"]] as const) {
		assert.throws(() => validatePrivateWindowsDacl(dacl.replace("S-1-5-21-1", trustee), "S-1-5-21-1", true), (error: unknown) => error instanceof WindowsDaclValidationError && error.reason === "ace-trustee" && error.trustee === classification && error.message === `Windows DACL validation failed: ace-trustee (${classification})` && (trustee === classification || trustee === "" || !error.message.includes(trustee)));
	}
});

test("private candidate owner accepts LA for the exact local Administrator SID", () => {
	assert.doesNotThrow(() => validatePrivateWindowsDacl("D:P(A;OICI;FA;;;LA)(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)", "S-1-5-21-1-2-3-500", true, "S-1-5-21-1-2-3-500"));
});

test("private candidate owner rejects LA for a non-local RID-500 current user when the local Administrator differs", () => {
	assert.throws(() => validatePrivateWindowsDacl("D:P(A;OICI;FA;;;LA)(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)", "S-1-5-21-1-2-3-500", true, "S-1-5-21-4-5-6-500"), (error: unknown) => error instanceof WindowsDaclValidationError && error.reason === "ace-trustee" && error.trustee === "LA");
});

test("private candidate owner rejects raw and LA local Administrator grants as duplicates", () => {
	assert.throws(() => validatePrivateWindowsDacl("D:P(A;OICI;FA;;;S-1-5-21-1-2-3-500)(A;OICI;FA;;;LA)(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)", "S-1-5-21-1-2-3-500", true, "S-1-5-21-1-2-3-500"), (error: unknown) => error instanceof WindowsDaclValidationError && error.reason === "ace-duplicate");
});

test("private candidate owner fails closed when local Administrator resolution is unavailable", () => {
	assert.throws(() => validatePrivateWindowsDacl("D:P(A;OICI;FA;;;LA)(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)", "S-1-5-21-1-2-3-500", true), (error: unknown) => error instanceof WindowsDaclValidationError && error.reason === "ace-trustee" && error.trustee === "LA");
});

test("private candidate owner accepts only trusted Windows owners", () => {
	for (const owner of ["S-1-5-21-1-2-3-1001", "S-1-5-18", "S-1-5-32-544"]) assert.doesNotThrow(() => validatePrivateWindowsOwner(owner, "S-1-5-21-1-2-3-1001"));
	assert.throws(() => validatePrivateWindowsOwner("S-1-5-21-4-5-6-1002", "S-1-5-21-1-2-3-1001"), (error: unknown) => error instanceof WindowsOwnerValidationError && !error.message.includes("S-1-5-21-4-5-6-1002"));
});

test("private candidate owner fails closed when Windows owner resolution is unavailable", () => {
	assert.throws(() => validatePrivateWindowsOwner(undefined, "S-1-5-21-1-2-3-1001"), WindowsOwnerValidationError);
});

test("private candidate owner rejects a different Windows owner at the ancestor replacement boundary", (t) => {
	const cwd = repository(t), commonDir = join(cwd, ".git"), control = join(commonDir, "gentle-ai"), parent = join(control, "candidate-views");
	mkdirSync(parent, { recursive: true });
	setWindowsAclAuthorityForTesting((path) => {
		if (path === control) validatePrivateWindowsOwner("S-1-5-21-4-5-6-1002", "S-1-5-21-1-2-3-1001");
	});
	t.after(() => setWindowsAclAuthorityForTesting());
	assert.throws(() => prepareCandidateOwnerParent(commonDir, "win32"), (error: unknown) => error instanceof WindowsOwnerValidationError && error.owner === "sid");
});

test("private candidate owner revalidates every Windows ancestor replacement boundary", (t) => {
	const cwd = repository(t), commonDir = join(cwd, ".git"), control = join(commonDir, "gentle-ai"), parent = join(control, "candidate-views");
	mkdirSync(parent, { recursive: true });
	const checked: string[] = [];
	setWindowsAclAuthorityForTesting((path) => checked.push(path));
	t.after(() => setWindowsAclAuthorityForTesting());
	assert.equal(assertCandidateOwnerParent(commonDir, "win32"), parent);
	assert.deepEqual(checked, [commonDir, control, parent]);
});

test("private candidate owner rejects a controlled foreign Windows owner", { skip: process.platform !== "win32" }, (t) => {
	const path = mkdtempSync(join(tmpdir(), "gentle-pi-foreign-owner-"));
	t.after(() => rmSync(path, { recursive: true, force: true }));
	try {
		execFileSync(realpathSync.native("\\\\?\\GLOBALROOT\\SystemRoot\\System32\\icacls.exe"), [path, "/setowner", "*S-1-5-32-545"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
	} catch {
		if (process.env.GITHUB_ACTIONS === "true" || process.env.CI === "true") assert.fail("Windows CI could not assign BUILTIN\\Users as the controlled temporary directory owner");
		t.skip("Current Windows token cannot assign BUILTIN\\Users as the controlled temporary directory owner");
		return;
	}
	assert.throws(() => assertTrustedWindowsOwner(path, "directory"), (error: unknown) => error instanceof WindowsOwnerValidationError && error.owner === "sid");
});

test("private candidate owner reads trusted Windows directory and marker file owners", { skip: process.platform !== "win32" }, (t) => {
	const cwd = repository(t), commonDir = join(cwd, ".git"), parent = join(commonDir, "gentle-ai", "candidate-views");
	const view = new CandidateViewRegistry().create({ contributorRoot: cwd });
	try {
		assert.doesNotThrow(() => assertTrustedWindowsOwner(parent, "directory"));
		assert.doesNotThrow(() => assertTrustedWindowsOwner(ownerMarker(view.root), "file"));
		assert.doesNotThrow(() => view.verify());
	} finally {
		view.cleanup();
	}
});

test("private candidate owner removes unrelated explicit Windows grants during enforcement", { skip: process.platform !== "win32" }, (t) => {
	const cwd = repository(t), commonDir = join(cwd, ".git"), parent = join(commonDir, "gentle-ai", "candidate-views");
	const initial = new CandidateViewRegistry().create({ contributorRoot: cwd });
	initial.cleanup();
	const system = process.env.SystemRoot!;
	execFileSync(`${system}\\System32\\icacls.exe`, [parent, "/grant", "*S-1-5-32-545:(OI)(CI)F"], { encoding: "utf8" });
	const archive = ".candidate-owner-acl.txt";
	try {
		execFileSync(`${system}\\System32\\icacls.exe`, [parent, "/save", archive, "/c"], { cwd: parent, encoding: "utf8" });
		const before = readFileSync(join(parent, archive), "utf16le").match(/D:[^\r\n]+/)?.[0];
		assert.ok(before);
		assert.match(before, /;;;(?:BU|S-1-5-32-545)\)/i);
		assert.doesNotThrow(() => prepareCandidateOwnerParent(commonDir));
		execFileSync(`${system}\\System32\\icacls.exe`, [parent, "/save", archive, "/c"], { cwd: parent, encoding: "utf8" });
		const after = readFileSync(join(parent, archive), "utf16le").match(/D:[^\r\n]+/)?.[0];
		assert.ok(after);
		assert.doesNotMatch(after, /;;;(?:BU|S-1-5-32-545)\)/i);
	} finally {
		rmSync(join(parent, archive), { force: true });
	}
});

test("candidate contributor root accepts canonical Windows Git path spelling", { skip: process.platform !== "win32" }, (t) => {
	const contributorRoot = repository(t);
	let useCanonicalSpelling = false;
	const registry = new CandidateViewRegistry((file, arguments_, options) => {
		const output = execFileSync(file, arguments_, options);
		if (!useCanonicalSpelling || typeof output !== "string" || arguments_[0] !== "rev-parse") return output;
		if (arguments_[1] === "--show-toplevel") return output.toUpperCase();
		if (arguments_[1] === "--git-common-dir") return resolve(contributorRoot, output).toUpperCase();
		return output;
	}, "win32");
	mockWindowsAcl(t);
	const view = registry.create({ contributorRoot });
	try {
		useCanonicalSpelling = true;
		assert.doesNotThrow(() => view.verify());
	} finally {
		view.cleanup();
	}
});

test("private candidate owner ignores a spoofed SystemRoot when invoking Windows ACL tools", { skip: process.platform !== "win32" }, (t) => {
	const originalSystemRoot = process.env.SystemRoot;
	const spoofedSystemRoot = join(tmpdir(), "gentle-pi-spoofed-SystemRoot");
	process.env.SystemRoot = spoofedSystemRoot;
	t.after(() => {
		if (originalSystemRoot === undefined) delete process.env.SystemRoot;
		else process.env.SystemRoot = originalSystemRoot;
	});
	const execFile = childProcess.execFileSync;
	const aclExecutables: string[] = [];
	t.mock.method(childProcess, "execFileSync", (file, arguments_, options) => {
		if (typeof file === "string" && /\\(?:whoami|icacls|powershell)\.exe$/i.test(file)) {
			aclExecutables.push(file);
			assert.equal(file.toLowerCase().startsWith(spoofedSystemRoot.toLowerCase()), false);
		}
		return execFile(file, arguments_, options);
	});
	syncBuiltinESMExports();
	t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
	const view = new CandidateViewRegistry().create({ contributorRoot: repository(t) });
	try {
		view.verify();
		assert.ok(aclExecutables.length > 0);
	} finally {
		view.cleanup();
	}
});

test("private candidate owner reads back a restrictive Windows DACL before worktree materialization", { skip: process.platform !== "win32" }, (t) => {
	const system = process.env.SystemRoot!;
	const view = new CandidateViewRegistry().create({ contributorRoot: repository(t) });
	try {
		const parent = join(view.root, ".."), archive = ".candidate-owner-acl.txt";
		execFileSync(`${system}\\System32\\icacls.exe`, [parent, "/save", archive, "/c"], { cwd: parent, encoding: "utf8" });
		const sddl = readFileSync(join(parent, archive), "utf16le");
		rmSync(join(parent, archive));
		const dacl = sddl.match(/D:[^\r\n]+/)?.[0];
		assert.ok(dacl);
		assert.doesNotThrow(() => view.verify());
	} finally {
		view.cleanup();
	}
});

function publicationFailure(t: test.TestContext, phase: "write" | "fsync" | "directory"): void {
	mockWindowsAcl(t);
	if (phase === "directory") {
		const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
		Object.defineProperty(process, "platform", { configurable: true, value: "linux" });
		t.after(() => Object.defineProperty(process, "platform", descriptor));
	}
	const cwd = repository(t), parent = join(cwd, ".git", "gentle-ai", "candidate-views");
	let adds = 0;
	if (phase === "write") t.mock.method(fs, "writeFileSync", () => { throw new Error("fixture marker write failure"); });
	if (phase === "fsync") t.mock.method(fs, "fsyncSync", () => { throw new Error("fixture marker fsync failure"); });
	if (phase === "directory") {
		const fsync = fs.fsyncSync;
		let syncs = 0;
		t.mock.method(fs, "fsyncSync", (fd: number) => {
			if (++syncs === 1) return fsync(fd);
			throw new Error("fixture marker directory sync failure");
		});
	}
	syncBuiltinESMExports();
	t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
	const registry = new CandidateViewRegistry((file, args, options) => {
		if (candidateRoot(args) !== undefined) adds++;
		return execFileSync(file, args, options);
	}, "win32");
	assert.throws(
		() => registry.create({ contributorRoot: cwd }),
		(error: unknown) => error instanceof CandidateViewError && error.reason === "candidate-owner-preparation-failed",
	);
	assert.equal(adds, 0);
	assert.deepEqual(readdirSync(parent).filter((name) => name.endsWith(".owner.json") || name.endsWith(".reaper-lock")), []);
}

for (const [phase, label] of [["write", "marker write"], ["fsync", "marker fsync"], ["directory", "post-marker directory sync"]] as const) {
	test(`candidate owner publication rolls back after ${label} failure`, (t) => publicationFailure(t, phase));
}

test("candidate owner publication never removes a replaced marker", (t) => {
	mockWindowsAcl(t);
	const cwd = repository(t), parent = join(cwd, ".git", "gentle-ai", "candidate-views");
	const write = fs.writeFileSync;
	t.mock.method(fs, "fsyncSync", () => {
		const marker = readdirSync(parent).find((name) => name.endsWith(".owner.json"));
		assert.ok(marker);
		renameSync(join(parent, marker!), join(parent, `${marker}.saved`));
		write(join(parent, marker!), "replacement", { mode: 0o600 });
		throw new Error("fixture marker fsync failure after replacement");
	});
	syncBuiltinESMExports();
	t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
	let adds = 0;
	const registry = new CandidateViewRegistry((file, args, options) => {
		if (candidateRoot(args) !== undefined) adds++;
		return execFileSync(file, args, options);
	}, "win32");
	assert.throws(() => registry.create({ contributorRoot: cwd }), CandidateViewError);
	assert.equal(adds, 0);
	const marker = readdirSync(parent).find((name) => name.endsWith(".owner.json"));
	assert.ok(marker);
	assert.equal(readFileSync(join(parent, marker!), "utf8"), "replacement");
	assert.equal(readdirSync(parent).some((name) => name.endsWith(".reaper-lock")), false);
});

test("candidate owner publication preserves a replaced marker with 64-bit identity precision loss", (t) => {
	mockWindowsAcl(t);
	// The registry canonicalizes the contributor root natively (/var -> /private/var on macOS, 8.3 short names on Windows).
	const cwd = repository(t), parent = join(realpathSync.native(cwd), ".git", "gentle-ai", "candidate-views");
	const originalLstat = fs.lstatSync, fsync = fs.fsyncSync, write = fs.writeFileSync;
	// Modeled identities, not measured NTFS values: distinct 64-bit indices round to one Number.
	const high = 2n ** 53n;
	assert.notEqual(high, high + 1n);
	assert.equal(Number(high), Number(high + 1n));
	let marker: string | undefined, replaced = false, faults = 0, adds = 0;
	let savedContent: string | undefined;
	t.mock.method(fs, "lstatSync", (path: Parameters<typeof fs.lstatSync>[0], ...args: unknown[]) => {
		const stat = (originalLstat as (...arguments_: unknown[]) => ReturnType<typeof fs.lstatSync>)(path, ...args);
		if (marker === undefined && typeof path === "string" && path.endsWith(".owner.json") && path === join(parent, readdirSync(parent).find((name) => name.endsWith(".owner.json")) ?? "")) marker = path;
		if (path !== marker) return stat;
		const bigint = (args[0] as { bigint?: boolean } | undefined)?.bigint === true;
		const ino = replaced ? high + 1n : high;
		// Retain real metadata and Stats methods; only the identity pair is synthetic.
		return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
			dev: bigint ? high : Number(high), ino: bigint ? ino : Number(ino),
		});
	});
	t.mock.method(fs, "fsyncSync", (fd: number) => {
		// The reaper lock is synced before marker publication; it is not this fault's boundary.
		if (marker === undefined || replaced) return fsync(fd);
		assert.ok(marker, "owned marker identity must be captured before the fault");
		faults++;
		savedContent = readFileSync(marker, "utf8");
		renameSync(marker, `${marker}.saved`);
		write(marker, "replacement", { mode: 0o600 });
		replaced = true;
		throw new Error("fixture marker fsync failure after 64-bit identity replacement");
	});
	syncBuiltinESMExports();
	t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
	const registry = new CandidateViewRegistry((file, args, options) => {
		if (candidateRoot(args) !== undefined) adds++;
		return execFileSync(file, args, options);
	}, "win32");
	assert.throws(() => registry.create({ contributorRoot: cwd }), (error: unknown) => error instanceof CandidateViewError && error.reason === "candidate-owner-preparation-failed");
	assert.equal(faults, 1, "replacement fault must be reached exactly once");
	assert.equal(adds, 0);
	assert.ok(marker);
	assert.equal(readFileSync(`${marker}.saved`, "utf8"), savedContent);
	assert.equal(readdirSync(parent).some((name) => name.endsWith(".reaper-lock")), false);
	assert.equal(existsSync(marker), true, "publication rollback deleted the replacement after distinct 64-bit identities rounded to the same Number");
	assert.equal(readFileSync(marker, "utf8"), "replacement");
});

test("public POSIX candidate-views parent reports bounded privacy guidance without changing permissions or adding a worktree", { skip: process.platform === "win32" }, (t) => {
	const cwd = repository(t);
	const parent = join(cwd, ".git", "gentle-ai", "candidate-views");
	mkdirSync(parent, { recursive: true, mode: 0o700 });
	chmodSync(parent, 0o777);
	let adds = 0;
	const registry = new CandidateViewRegistry((file, args, options) => {
		if (candidateRoot(args) !== undefined) adds++;
		return execFileSync(file, args, options);
	});
	assert.throws(() => registry.create({ contributorRoot: cwd }), (error: unknown) => {
		assert.ok(error instanceof CandidateViewError);
		assert.equal(error.reason, "candidate-owner-preparation-failed");
		assert.deepEqual(error.diagnostics, {
			code: "candidate-owner-parent-privacy",
			message: "candidate-views parent must be owned by the current user and inaccessible to group and others; inspect its ownership and permissions, then correct them out of band before retrying START",
		});
		assert.doesNotMatch(JSON.stringify(error.diagnostics), new RegExp(cwd));
		return true;
	});
	assert.equal(lstatSync(parent).mode & 0o777, 0o777);
	assert.equal(adds, 0);
	chmodSync(parent, 0o700);
	const view = registry.create({ contributorRoot: cwd });
	view.cleanup();
});

test("POSIX chmod-ineffective parent reports filesystem capability guidance before worktree creation", { skip: process.platform === "win32" }, (t) => {
	const cwd = repository(t);
	const parent = join(cwd, ".git", "gentle-ai", "candidate-views");
	mkdirSync(parent, { recursive: true, mode: 0o700 });
	chmodSync(parent, 0o777);
	const originalLstat = fs.lstatSync;
	t.mock.method(fs, "lstatSync", (path: Parameters<typeof fs.lstatSync>[0], ...args: unknown[]) => {
		const stat = (originalLstat as (...arguments_: unknown[]) => ReturnType<typeof fs.lstatSync>)(path, ...args);
		return typeof path === "string" && path.includes(".gentle-ai-chmod-probe-")
			? Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { mode: (Number(stat.mode) & ~0o777) | 0o777, uid: process.getuid?.() })
			: stat;
	});
	syncBuiltinESMExports();
	t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
	let adds = 0;
	const registry = new CandidateViewRegistry((file, args, options) => {
		if (candidateRoot(args) !== undefined) adds++;
		return execFileSync(file, args, options);
	});
	assert.throws(() => registry.create({ contributorRoot: cwd }), (error: unknown) => {
		assert.ok(error instanceof CandidateViewError);
		assert.equal(error.reason, "candidate-owner-preparation-failed");
		assert.deepEqual(error.diagnostics, {
			code: "candidate-owner-parent-chmod-ineffective",
			message: "candidate-views parent filesystem does not honor POSIX permission changes; move this repository's Git common directory to a POSIX-metadata filesystem or enable metadata support before retrying START",
		});
		assert.doesNotMatch(JSON.stringify(error.diagnostics), new RegExp(cwd));
		return true;
	});
	assert.equal(adds, 0);
	assert.equal(readdirSync(parent).some((name) => name.includes(".gentle-ai-chmod-probe-")), false);
});

test("inconclusive private-mode probe keeps bounded privacy guidance instead of claiming ineffective chmod", { skip: process.platform === "win32" }, (t) => {
	const cwd = repository(t);
	const parent = join(cwd, ".git", "gentle-ai", "candidate-views");
	mkdirSync(parent, { recursive: true, mode: 0o700 });
	chmodSync(parent, 0o777);
	const originalMkdir = fs.mkdirSync;
	t.mock.method(fs, "mkdirSync", (path: Parameters<typeof fs.mkdirSync>[0], ...args: unknown[]) => {
		if (typeof path === "string" && path.includes(".gentle-ai-chmod-probe-")) throw Object.assign(new Error("probe creation refused"), { code: "EACCES" });
		return (originalMkdir as (...arguments_: unknown[]) => ReturnType<typeof fs.mkdirSync>)(path, ...args);
	});
	syncBuiltinESMExports();
	t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
	let adds = 0;
	const registry = new CandidateViewRegistry((file, args, options) => {
		if (candidateRoot(args) !== undefined) adds++;
		return execFileSync(file, args, options);
	});
	assert.throws(() => registry.create({ contributorRoot: cwd }), (error: unknown) => {
		assert.ok(error instanceof CandidateViewError);
		assert.equal(error.reason, "candidate-owner-preparation-failed");
		assert.deepEqual(error.diagnostics, {
			code: "candidate-owner-parent-privacy",
			message: "candidate-views parent must be owned by the current user and inaccessible to group and others; inspect its ownership and permissions, then correct them out of band before retrying START",
		});
		assert.doesNotMatch(JSON.stringify(error.diagnostics), new RegExp(cwd));
		return true;
	});
	assert.equal(adds, 0);
	assert.equal(readdirSync(parent).some((name) => name.includes(".gentle-ai-chmod-probe-")), false);
	chmodSync(parent, 0o700);
	const view = registry.create({ contributorRoot: cwd });
	view.cleanup();
});

test("POSIX parent privacy classification does not probe a replaced path after validating it", { skip: process.platform === "win32" }, (t) => {
	const cwd = repository(t);
	const commonDir = realpathSync(join(cwd, ".git"));
	const parent = join(commonDir, "gentle-ai", "candidate-views");
	mkdirSync(parent, { recursive: true, mode: 0o700 });
	const originalLstat = fs.lstatSync;
	let parentProbes = 0;
	t.mock.method(fs, "lstatSync", (path: Parameters<typeof fs.lstatSync>[0], ...args: unknown[]) => {
		if (path === parent && ++parentProbes === 2) {
			const moved = `${parent}-moved`;
			renameSync(parent, moved);
			symlinkSync(moved, parent, "dir");
		}
		return (originalLstat as (...args: unknown[]) => ReturnType<typeof fs.lstatSync>)(path, ...args);
	});
	syncBuiltinESMExports();
	t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
	let failure: unknown;
	try { assertCandidateOwnerParent(commonDir); } catch (error) { failure = error; }
	assert.equal(parentProbes, 1, "the privacy decision must share the checked directory probe");
	assert.equal(failure, undefined);
});

test("POSIX non-directory and symlink parents never receive privacy guidance", { skip: process.platform === "win32" }, (t) => {
	const cwd = repository(t);
	const commonDir = realpathSync(join(cwd, ".git"));
	const control = join(commonDir, "gentle-ai");
	const parent = join(control, "candidate-views");
	mkdirSync(control, { recursive: true, mode: 0o700 });
	for (const kind of ["file", "symlink"] as const) {
		if (kind === "file") writeFileSync(parent, "not a directory");
		else symlinkSync(control, parent, "dir");
		assert.throws(() => assertCandidateOwnerParent(commonDir), (error: unknown) => {
			assert.notEqual((error as Error).name, "PosixCandidateOwnerParentPrivacyError");
			return true;
		});
		rmSync(parent);
	}
});

test("owner privacy diagnostic sanitizer rejects injected text", () => {
	for (const code of ["candidate-owner-parent-privacy", "candidate-owner-parent-chmod-ineffective"] as const) {
		const forged = new CandidateViewError("rejected", "candidate-owner-preparation-failed", {
			code,
			message: "private-fixture-path-and-user",
		} as unknown as ConstructorParameters<typeof CandidateViewError>[2]);
		assert.equal(forged.diagnostics, undefined);
	}
});

test("unknown owner failures never expose arbitrary messages in diagnostics", (t) => {
	const cwd = repository(t);
	const secret = "private-fixture-path-and-user";
	t.mock.method(fs, "fsyncSync", () => { throw new Error(secret); });
	syncBuiltinESMExports();
	t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
	assert.throws(() => new CandidateViewRegistry().create({ contributorRoot: cwd }), (error: unknown) => {
		assert.ok(error instanceof CandidateViewError);
		assert.equal(error.diagnostics, undefined);
		assert.doesNotMatch(error.message, /private-fixture-path-and-user/);
		return true;
	});
});

test("candidate owner rejects an absent POSIX getuid before worktree creation", { skip: process.platform === "win32" }, (t) => {
	const originalGetuid = process.getuid;
	Object.defineProperty(process, "getuid", { configurable: true, value: undefined });
	t.after(() => Object.defineProperty(process, "getuid", { configurable: true, value: originalGetuid }));
	assert.throws(
		() => new CandidateViewRegistry().create({ contributorRoot: repository(t) }),
		(error: unknown) => error instanceof CandidateViewError && error.reason === "candidate-owner-preparation-failed",
	);
});

test("candidate owner rejects a POSIX UID mismatch before worktree creation", { skip: process.platform === "win32" }, (t) => {
	const uid = process.getuid?.();
	assert.equal(typeof uid, "number");
	const originalGetuid = process.getuid;
	Object.defineProperty(process, "getuid", { configurable: true, value: () => uid! + 1 });
	t.after(() => Object.defineProperty(process, "getuid", { configurable: true, value: originalGetuid }));
	assert.throws(
		() => new CandidateViewRegistry().create({ contributorRoot: repository(t) }),
		(error: unknown) => error instanceof CandidateViewError && error.reason === "candidate-owner-preparation-failed",
	);
});

test("marked registered definitively dead candidate is reclaimed before another materialization", (t) => {
	const { cwd, view, marker } = orphanFixture(t);
	mockOwnerProbe(t, "ESRCH");
	const next = new CandidateViewRegistry().create({ contributorRoot: cwd });
	assert.equal(existsSync(view.root), false);
	assert.equal(existsSync(marker), false);
	assert.ok(!git(cwd, "worktree", "list", "--porcelain").includes(view.root));
	next.cleanup();
});

for (const scenario of ["self", "live", "EPERM", "unknown", "malformed", "foreign-host", "unknown-host", "invalid-pid", "extra-key", "legacy", "unregistered", "root-symlink", "marker-symlink", "parent-symlink", "escape", "unknown-lock", "public-marker", "metadata-symlink", "foreign-gitdir", "missing-root"] as const) {
	test(`orphan sweep preserves ${scenario} ownership`, (t) => {
		const { cwd, view, marker, owner } = orphanFixture(t);
		mockOwnerProbe(t, scenario === "live" ? undefined : scenario === "EPERM" ? "EPERM" : scenario === "unknown" ? "EIO" : "ESRCH");
		if (scenario === "self") owner.pid = process.pid;
		if (scenario === "foreign-host") owner.host = "another-host";
		if (scenario === "unknown-host") owner.host = null;
		if (scenario === "invalid-pid") owner.pid = -1;
		if (scenario === "extra-key") owner.extra = true;
		if (scenario === "escape") owner.root = cwd;
		writeFileSync(marker, scenario === "malformed" ? "{" : JSON.stringify(owner));
		if (scenario === "legacy") rmSync(marker);
		if (scenario === "public-marker") chmodSync(marker, 0o644);
		if (scenario === "metadata-symlink" || scenario === "foreign-gitdir") {
			chmodSync(view.root, 0o755);
			renameSync(join(view.root, ".git"), join(view.root, ".git.saved"));
			if (scenario === "metadata-symlink") symlinkSync(join(view.root, ".git.saved"), join(view.root, ".git"));
			else writeFileSync(join(view.root, ".git"), `gitdir: ${join(cwd, ".git")}\n`);
		}
		if (scenario === "missing-root") renameSync(view.root, `${view.root}.saved`);
		if (scenario === "unknown-lock") writeFileSync(`${view.root}.reaper-lock`, "unknown");
		if (scenario === "unregistered") {
			// A root without Git metadata is not provably a view: an orphan sweep never deletes it.
			execFileSync("chmod", ["-R", "u+rwx", view.root]);
			rmSync(view.root, { recursive: true, force: true });
			mkdirSync(view.root);
			writeFileSync(join(view.root, "preserve.txt"), "unregistered");
		}
		if (scenario === "root-symlink") { renameSync(view.root, `${view.root}.saved`); symlinkSync(`${view.root}.saved`, view.root); }
		if (scenario === "marker-symlink") { renameSync(marker, `${marker}.saved`); symlinkSync(`${marker}.saved`, marker); }
		if (scenario === "parent-symlink") {
			const parent = join(view.root, "..");
			renameSync(parent, `${parent}.saved`);
			symlinkSync(`${parent}.saved`, parent);
		}
		new CandidateViewRegistry().sweepOrphans(cwd);
		assert.equal(existsSync(view.root), scenario !== "missing-root");
		assert.equal(existsSync(marker), scenario !== "legacy");
		assert.equal(readFileSync(join(cwd, "tracked.txt"), "utf8"), "base\n");
	});
}

test("reaper lock excludes concurrent sweeps and rechecks marker identity before removal", (t) => {
	const { cwd, view, marker, owner } = orphanFixture(t);
	mockOwnerProbe(t, "ESRCH");
	const commonDir = realpathSync(join(cwd, ".git"));
	const gitAt = (args: readonly string[]) => git(commonDir, ...args);
	let boundaries = 0;
	sweepCandidateOwners(commonDir, gitAt, () => {
		boundaries++;
		new CandidateViewRegistry().sweepOrphans(cwd);
		writeFileSync(marker, JSON.stringify({ ...owner, token: "00000000-0000-4000-8000-000000000000" }));
	});
	assert.equal(boundaries, 1);
	assert.equal(existsSync(view.root), true);
	assert.equal(existsSync(`${view.root}.reaper-lock`), false);
});

test("failed Git removal of an older worktree-backed view preserves it and its marker without recursive fallback", (t) => {
	const cwd = repository(t);
	const legacy = legacyCandidateView(cwd);
	const commonDir = realpathSync(join(cwd, ".git"));
	assert.throws(() => removeCandidateOwner(legacy.owner, (args) => {
		if (args.includes("remove")) throw new Error("fixture removal failure");
		return git(commonDir, ...args);
	}, () => {}), /fixture removal failure/);
	assert.equal(existsSync(legacy.root), true);
	assert.equal(existsSync(legacy.marker), true);
	removeCandidateOwner(legacy.owner, (args) => git(commonDir, ...args), () => {});
	assert.equal(existsSync(legacy.root), false);
	assert.equal(git(cwd, "worktree", "list", "--porcelain").includes(legacy.root), false);
});

test("failed directory removal preserves owned candidate and marker", (t) => {
	const cwd = repository(t);
	const registry = new CandidateViewRegistry();
	const view = registry.create({ contributorRoot: cwd });
	const removal = observeCandidateRemoval(t, { failing: true });
	assert.throws(() => view.cleanup(), /fixture removal failure/);
	assert.deepEqual(removal.removals, [view.root]);
	assert.equal(existsSync(view.root), true);
	assert.equal(existsSync(ownerMarker(view.root)), true);
	removal.failing = false;
	view.cleanup();
	assert.equal(existsSync(view.root), false);
});

test("failed removal during cleanupTerminal still drops the burned lineage binding and stays retryable (#3482)", (t) => {
	const rootA = repository(t);
	const rootB = repository(t);
	const removal = observeCandidateRemoval(t);
	const registry = new CandidateViewRegistry();
	let failRemove = true;
	t.after(() => { failRemove = false; removal.failing = false; registry.cleanupAll(); });
	const viewA = registry.create({ contributorRoot: rootA });
	const viewB = registry.create({ contributorRoot: rootB });
	registry.bindCurrent({ token: viewA.token, lineageId: "burned-lineage", selectedLenses: ["review-risk"] });
	removal.failing = failRemove;
	assert.throws(() => registry.cleanupTerminal("burned-lineage", "approved", rootA));
	assert.equal(registry.hasCurrentBinding(rootA), false);
	registry.bindCurrent({ token: viewB.token, lineageId: "next-lineage", selectedLenses: ["review-risk"] });
	assert.equal(registry.currentLineageId(), "next-lineage");
	failRemove = false;
	removal.failing = false;
	registry.cleanupTerminal("burned-lineage", "approved", rootA);
	assert.equal(existsSync(viewA.root), false);
	registry.cleanupTerminal("next-lineage", "approved", rootB);
});

test("cleanup of an older record does not drop a newer binding on the same root (#3482)", (t) => {
	const root = repository(t);
	const registry = new CandidateViewRegistry();
	t.after(() => registry.cleanupAll());
	const older = registry.create({ contributorRoot: root });
	registry.bindCurrent({ token: older.token, lineageId: "older-lineage", selectedLenses: ["review-risk"] });
	const newer = registry.create({ contributorRoot: root });
	registry.bindCurrent({ token: newer.token, lineageId: "newer-lineage", selectedLenses: ["review-risk"] });
	registry.cleanup(older.token);
	assert.equal(registry.currentLineageId(root), "newer-lineage");
	registry.cleanupTerminal("newer-lineage", "approved", root);
});

// #3482: reviews open in two roots leave two current bindings. The refusal named a field the
// dispatch rejected; subagent_run's own root selector now picks the binding and stays on the input.
test("review lens dispatch selects the current binding of its subagent_run root when several roots are bound (#3482)", (t) => {
	const rootA = repository(t), rootB = repository(t);
	const registry = new CandidateViewRegistry();
	t.after(() => registry.cleanupAll());
	const viewA = registry.create({ contributorRoot: rootA }), viewB = registry.create({ contributorRoot: rootB });
	registry.bindCurrent({ token: viewA.token, lineageId: "lineage-a", selectedLenses: ["review-risk"] });
	registry.bindCurrent({ token: viewB.token, lineageId: "lineage-b", selectedLenses: ["review-risk"] });
	const lens = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({ agent: "review-risk", task: "review", mode: "task", ...extra });
	assert.throws(() => injectReviewCandidateView(lens(), registry), (error: unknown) => error instanceof CandidateViewError && error.reason === "current-binding-root-ambiguous" &&
		error.message === "review subagent dispatch has multiple current lineage bindings across target roots; pass the target root as subagent_run workspace_root (repository_root for another clone)");
	const toB = lens({ repository_root: rootB });
	injectReviewCandidateView(toB, registry);
	assert.ok((toB.task as string).includes(`Controller-owned review lineage: \`lineage-b\`.\nAuthorized review actors: review-risk.\nRead ONLY the absolute frozen candidate view at \`${viewB.root}\`.`), toB.task as string);
	assert.equal(toB.repository_root, rootB, "subagent_run still validates the selected root");
	const toA = lens({ workspace_root: rootA });
	injectReviewCandidateView(toA, registry);
	assert.ok((toA.task as string).includes(`Controller-owned review lineage: \`lineage-a\`.\nAuthorized review actors: review-risk.\nRead ONLY the absolute frozen candidate view at \`${viewA.root}\`.`), toA.task as string);
	assert.throws(() => injectReviewCandidateView(lens({ workspace_root: rootA, repository_root: rootB }), registry), /one of workspace_root or repository_root/);
	assert.throws(() => injectReviewCandidateView(lens({ workspace_root: "relative/root" }), registry), /absolute path/);
	assert.throws(() => injectReviewCandidateView(lens({ cwd: rootA }), registry), /unsupported input field/);
});

test("failed creation retains a recoverable marker when the view removal also fails", (t) => {
	const cwd = repository(t);
	let root = "";
	const removal = observeCandidateRemoval(t, { failing: true });
	const registry = new CandidateViewRegistry((file, args, options) => {
		root = candidateRoot(args) ?? root;
		if (args[0] === "read-tree" && options.cwd === root) throw new Error("fixture failure");
		return execFileSync(file, args, options);
	});
	assert.throws(() => registry.create({ contributorRoot: cwd }));
	assert.equal(existsSync(root), true);
	assert.equal(existsSync(join(cwd, ".git", "worktrees")), false);
	removal.failing = false;
	const owner = JSON.parse(readFileSync(ownerMarker(root), "utf8"));
	writeFileSync(ownerMarker(root), JSON.stringify({ ...owner, pid: 2147483000 }));
	mockOwnerProbe(t, "ESRCH");
	new CandidateViewRegistry().sweepOrphans(cwd);
	assert.equal(existsSync(root), false);
	assert.equal(existsSync(ownerMarker(root)), false);
});

test("failed creation removes the partial view and its marker", (t) => {
	const cwd = repository(t);
	let root = "";
	const registry = new CandidateViewRegistry((file, args, options) => {
		root = candidateRoot(args) ?? root;
		if (args[0] === "read-tree" && options.cwd === root) throw new Error("fixture failure");
		return execFileSync(file, args, options);
	});
	assert.throws(() => registry.create({ contributorRoot: cwd }));
	assert.notEqual(root, "");
	assert.equal(existsSync(root), false);
	assert.equal(existsSync(ownerMarker(root)), false);
});

test("materialization rejects a symlinked owner ancestor without creating an external store", (t) => {
	const cwd = repository(t);
	const outside = join(cwd, "outside");
	mkdirSync(outside);
	symlinkSync(outside, join(cwd, ".git", "gentle-ai"));
	assert.throws(() => new CandidateViewRegistry().create({ contributorRoot: cwd }));
	assert.equal(existsSync(join(outside, "candidate-views")), false);
});

test("owner fsync failure prevents the view clone", (t) => {
	const cwd = repository(t);
	let adds = 0;
	t.mock.method(fs, "fsyncSync", () => { throw new Error("fixture fsync failure"); });
	syncBuiltinESMExports();
	t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
	const registry = new CandidateViewRegistry((file, args, options) => {
		if (candidateRoot(args) !== undefined) adds++;
		return execFileSync(file, args, options);
	});
	assert.throws(
		() => registry.create({ contributorRoot: cwd }),
		(error: unknown) => error instanceof CandidateViewError && error.reason === "candidate-owner-preparation-failed" && error.cause instanceof Error && /fsync/.test(error.cause.message),
	);
	assert.equal(adds, 0);
});

test("owner preparation failure names the transient cause code in the wrapper message", (t) => {
	const cwd = repository(t);
	t.mock.method(fs, "fsyncSync", () => {
		const error = new Error("fixture probe timeout") as NodeJS.ErrnoException;
		error.code = "ETIMEDOUT";
		throw error;
	});
	syncBuiltinESMExports();
	t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
	assert.throws(
		() => new CandidateViewRegistry().create({ contributorRoot: cwd }),
		(error: unknown) => error instanceof CandidateViewError && error.reason === "candidate-owner-preparation-failed" && error.cause instanceof Error && (error.cause as NodeJS.ErrnoException).code === "ETIMEDOUT" && /candidate view owner preparation failed \(ETIMEDOUT\)$/.test(error.message),
	);
});

test("owner preparation failure surfaces a denial code and omits a code outside the bounded set", (t) => {
	const cwd = repository(t);
	let code = "EACCES";
	t.mock.method(fs, "fsyncSync", () => {
		const error = new Error("fixture denial") as NodeJS.ErrnoException;
		error.code = code;
		throw error;
	});
	syncBuiltinESMExports();
	t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
	const messageFor = (): string => {
		try {
			new CandidateViewRegistry().create({ contributorRoot: cwd });
		} catch (error) {
			assert.ok(error instanceof CandidateViewError);
			assert.equal(error.reason, "candidate-owner-preparation-failed");
			return error.message;
		}
		throw new Error("owner preparation was expected to fail");
	};
	assert.equal(messageFor(), "candidate view owner preparation failed (EACCES)");
	code = "ENOSPC";
	assert.equal(messageFor(), "candidate view owner preparation failed");
});

test("ordinary cleanup preserves mismatched owner and cleanupAll continues other records", (t) => {
	const cwd = repository(t);
	const registry = new CandidateViewRegistry();
	const first = registry.create({ contributorRoot: cwd });
	const second = registry.create({ contributorRoot: cwd });
	const marker = ownerMarker(first.root);
	const bytes = readFileSync(marker, "utf8");
	writeFileSync(marker, JSON.stringify({ ...JSON.parse(bytes), token: "00000000-0000-4000-8000-000000000000" }));
	registry.cleanupAll();
	assert.equal(existsSync(first.root), true);
	assert.equal(existsSync(marker), true);
	assert.equal(existsSync(second.root), false);
	writeFileSync(marker, bytes);
	registry.cleanupAll();
	assert.equal(existsSync(first.root), false);
});

for (const race of ["root", "lock"] as const) {
	test(`orphan reaper preserves a ${race} replacement at the removal race boundary`, (t) => {
		const { cwd, view, marker } = orphanFixture(t);
		mockOwnerProbe(t, "ESRCH");
		const commonDir = realpathSync(join(cwd, ".git"));
		const removal = observeCandidateRemoval(t);
		sweepCandidateOwners(commonDir, (args) => git(commonDir, ...args), () => {
			if (race === "root") { renameSync(view.root, `${view.root}.saved`); mkdirSync(view.root); }
			if (race === "lock") writeFileSync(`${view.root}.reaper-lock`, "replacement");
		});
		assert.deepEqual(removal.removals, []);
		assert.equal(existsSync(view.root), true);
		assert.equal(existsSync(marker), true);
		if (race === "lock") assert.equal(readFileSync(`${view.root}.reaper-lock`, "utf8"), "replacement");
	});
}

test("orphan reaper preserves an older worktree-backed view whose registration changes at the Git race boundary", (t) => {
	const { cwd, marker: currentMarker } = orphanFixture(t);
	const { host } = JSON.parse(readFileSync(currentMarker, "utf8")) as CandidateViewOwner;
	if (host === null) { t.skip("no local boot provenance; dead owners cannot be proven"); return; }
	const legacy = legacyCandidateView(cwd, { pid: 2147483001, host });
	mockOwnerProbe(t, "ESRCH");
	const commonDir = realpathSync(join(cwd, ".git"));
	let racing = false, removals = 0;
	sweepCandidateOwners(commonDir, (args) => {
		if (args.includes("remove")) removals++;
		const result = git(commonDir, ...args);
		return racing && args.includes("list") ? result.replace(`worktree ${legacy.root}`, `worktree ${legacy.root}.other`) : result;
	}, () => { racing = true; });
	assert.equal(racing, true);
	assert.equal(removals, 0);
	assert.equal(existsSync(legacy.root), true);
	assert.equal(existsSync(legacy.marker), true);
	git(cwd, "worktree", "remove", "--force", legacy.root);
});

test("ordinary cleanup preserves a replaced root with 64-bit identity precision loss", (t) => {
	mockWindowsAcl(t);
	const cwd = repository(t), high = 2n ** 53n;
	const originalLstat = fs.lstatSync;
	let root = "", replaced = false;
	const registry = new CandidateViewRegistry();
	const view = registry.create({ contributorRoot: cwd });
	root = view.root;
	const owner = JSON.parse(readFileSync(ownerMarker(root), "utf8")) as CandidateViewOwner;
	const commonDir = realpathSync(join(cwd, ".git"));
	t.mock.method(fs, "lstatSync", (path: Parameters<typeof fs.lstatSync>[0], ...args: unknown[]) => {
		const stat = (originalLstat as (...arguments_: unknown[]) => ReturnType<typeof fs.lstatSync>)(path, ...args);
		if (path !== root) return stat;
		const bigint = (args[0] as { bigint?: boolean } | undefined)?.bigint === true;
		const ino = replaced ? high + 1n : high;
		return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
			dev: bigint ? high : Number(high), ino: bigint ? ino : Number(ino),
		});
	});
	syncBuiltinESMExports();
	const removal = observeCandidateRemoval(t);
	assert.throws(() => removeCandidateOwner(owner, (args) => git(commonDir, ...args), () => {
		renameSync(root, `${root}.saved`);
		mkdirSync(root);
		mkdirSync(join(root, ".git"));
		writeFileSync(join(root, "replacement.txt"), "replacement");
		replaced = true;
	}), /identity changed/);
	assert.equal(replaced, true);
	assert.equal(readFileSync(join(root, "replacement.txt"), "utf8"), "replacement");
	assert.equal(existsSync(`${root}.saved`), true);
	assert.equal(existsSync(ownerMarker(root)), true);
	assert.equal(existsSync(`${root}.reaper-lock`), false);
	assert.deepEqual(removal.removals, [], "distinct 64-bit directory identities must stop cleanup before removal");
});

test("ordinary cleanup never unlinks a replaced sidecar after the view removal", (t) => {
	const cwd = repository(t);
	const registry = new CandidateViewRegistry();
	const view = registry.create({ contributorRoot: cwd });
	const marker = ownerMarker(view.root);
	observeCandidateRemoval(t, { after: () => {
		const bytes = readFileSync(marker);
		renameSync(marker, `${marker}.saved`);
		writeFileSync(marker, bytes, { mode: 0o600 });
	} });
	assert.throws(() => view.cleanup(), /ownership changed/i);
	assert.equal(existsSync(marker), true);
});

function compactCandidateContextManifest(task: string): { encoded: string; sha256: string } {
	const match = /Frozen changed scope manifest \(gzip\+base64url\): `([A-Za-z0-9_-]+)`\.\nFrozen changed scope manifest SHA-256: `([0-9a-f]{64})`\./.exec(task);
	assert.ok(match, "expected a compact candidate context manifest");
	return { encoded: match[1]!, sha256: match[2]! };
}

test("candidate view Git commands classify bounded timeouts and block materialization before worktree execution", (t) => {
	const calls: Array<{ arguments: readonly string[]; timeout: number | undefined; maxBuffer: number | undefined }> = [];
	const executor: CandidateGitExecutor = (_file, arguments_, options) => { calls.push({ arguments: arguments_, timeout: options.timeout, maxBuffer: options.maxBuffer }); throw Object.assign(new Error("timed out"), { code: "ETIMEDOUT", killed: true }); };
	let failure: unknown;
	try {
		new CandidateViewRegistry(executor).create({ contributorRoot: repository(t) });
	} catch (error) {
		failure = error;
	}
	assert.ok(failure instanceof CandidateViewError);
	assert.equal(failure.reason, "candidate-view-timeout");
	assert.deepEqual((failure as CandidateViewError & { diagnostics?: unknown }).diagnostics, {
		phase: "candidate-view",
		category: "timeout",
		git_subcommand: "rev-parse",
		timeout_ms: 10_000,
		max_buffer_bytes: 64 * 1024 * 1024,
		message: "candidate-view Git command rev-parse timed out after 10000ms; inspect the candidate state before any new START",
	});
	assert.deepEqual(calls, [{ arguments: ["rev-parse", "--git-common-dir"], timeout: 10_000, maxBuffer: 64 * 1024 * 1024 }]);
	assert.equal(calls.some((call) => call.arguments[0] === "worktree"), false);
});

test("candidate-view Git timeouts use a bounded strict-decimal override with safe fallback", (t) => {
	const withTimeout = <T>(value: string | undefined, callback: () => T): T => {
		const previous = process.env.GENTLE_PI_CANDIDATE_GIT_TIMEOUT_MS;
		try {
			if (value === undefined) delete process.env.GENTLE_PI_CANDIDATE_GIT_TIMEOUT_MS;
			else process.env.GENTLE_PI_CANDIDATE_GIT_TIMEOUT_MS = value;
			return callback();
		} finally {
			if (previous === undefined) delete process.env.GENTLE_PI_CANDIDATE_GIT_TIMEOUT_MS;
			else process.env.GENTLE_PI_CANDIDATE_GIT_TIMEOUT_MS = previous;
		}
	};
	for (const [name, value, expected] of [
		["default", undefined, 10_000],
		["valid override", "45000", 45_000],
		...(["", "0", "0010", "-1", "1.5", "not-a-number", "120001", "Infinity"] as const).map((value) => [`invalid override ${JSON.stringify(value)}`, value, 10_000] as const),
	] as const) {
		const timeouts: Array<number | undefined> = [];
		let failure: unknown;
		withTimeout(value, () => {
			try {
				new CandidateViewRegistry((_file, _arguments, options) => {
					timeouts.push(options.timeout);
					throw Object.assign(new Error("timed out"), { code: "ETIMEDOUT" });
				}).create({ contributorRoot: repository(t) });
			} catch (error) {
				failure = error;
			}
		});
		assert.ok(failure instanceof CandidateViewError, name);
		assert.equal(timeouts[0], expected, name);
		assert.equal((failure as CandidateViewError & { diagnostics?: { timeout_ms?: unknown } }).diagnostics?.timeout_ms, expected, name);
	}
});

test("explicit base resolution preserves structured for-each-ref output-limit diagnostics", (t) => {
	const contributorRoot = repository(t);
	const executor: CandidateGitExecutor = (file, arguments_, options) => {
		if (arguments_[0] === "for-each-ref") throw Object.assign(new Error("sensitive base-reference output"), { code: "ENOBUFS", killed: true, stderr: Buffer.from("sensitive base-reference output") });
		return execFileSync(file, arguments_, options);
	};
	let failure: unknown;
	try {
		new CandidateViewRegistry(executor).create({ contributorRoot, baseRef: "refs/heads/main", committedOnly: true });
	} catch (error) {
		failure = error;
	}
	assert.ok(failure instanceof CandidateViewError);
	assert.equal(failure.reason, "candidate-view-output-limit");
	assert.deepEqual(failure.diagnostics, {
		phase: "candidate-view",
		category: "output-limit",
		git_subcommand: "for-each-ref",
		timeout_ms: 10_000,
		max_buffer_bytes: 64 * 1024 * 1024,
		message: "candidate-view Git command for-each-ref exceeded the 67108864-byte output limit; inspect the candidate state before any new START",
	});
	assert.doesNotMatch(failure.message, /sensitive base-reference output/);
});

test("resolving an abbreviated commit id as an explicit base ref names the accepted forms", (t) => {
	const contributorRoot = repository(t);
	const fullId = git(contributorRoot, "rev-parse", "HEAD");
	const abbreviated = fullId.slice(0, 7);
	assert.throws(
		() => resolveCanonicalCandidateBase(contributorRoot, abbreviated),
		(error: unknown) => {
			assert.ok(error instanceof CandidateViewError);
			assert.equal(error.reason, "base-ref-unresolvable");
			assert.match(error.message, /accepted forms/);
			assert.ok(error.message.includes(BASE_REF_ACCEPTED_FORMS));
			assert.match(error.message, /abbreviated commit ids are not accepted/);
			return true;
		},
	);
});

test("resolving an ambiguous explicit base ref names the accepted forms", (t) => {
	const contributorRoot = repository(t);
	git(contributorRoot, "tag", "dupe");
	git(contributorRoot, "branch", "dupe");
	assert.throws(
		() => resolveCanonicalCandidateBase(contributorRoot, "dupe"),
		(error: unknown) => {
			assert.ok(error instanceof CandidateViewError);
			assert.equal(error.reason, "base-ref-ambiguous");
			assert.match(error.message, /accepted forms/);
			assert.ok(error.message.includes(BASE_REF_ACCEPTED_FORMS));
			return true;
		},
	);
});

test("resolving an explicit base ref that names a tree, not a commit, reports it as unresolvable with the accepted forms instead of a generic git failure", (t) => {
	const contributorRoot = repository(t);
	const treeId = "b".repeat(40);
	const executor: CandidateGitExecutor = (file, arguments_, options) => {
		if (arguments_.at(-1) === `${treeId}^{commit}`) throw Object.assign(new Error("fatal: not a commit"), { status: 128, stdout: Buffer.from("") });
		return execFileSync(file, arguments_, options);
	};
	let failure: unknown;
	try {
		new CandidateViewRegistry(executor).create({ contributorRoot, baseRef: treeId });
	} catch (error) {
		failure = error;
	}
	assert.ok(failure instanceof CandidateViewError);
	assert.equal(failure.reason, "base-ref-unresolvable");
	assert.match(failure.message, /it does not name a commit/);
	assert.match(failure.message, /accepted forms/);
	assert.ok(failure.message.includes(BASE_REF_ACCEPTED_FORMS));
});

test("every synchronous candidate-view Git command receives the explicit 64 MiB output limit", (t) => {
	const calls: Array<{ arguments: readonly string[]; maxBuffer: number | undefined }> = [];
	const executor: CandidateGitExecutor = (file, arguments_, options) => {
		calls.push({ arguments: arguments_, maxBuffer: options.maxBuffer });
		return execFileSync(file, arguments_, options);
	};
	const view = new CandidateViewRegistry(executor).create({ contributorRoot: repository(t) });
	try {
		assert.ok(calls.length > 1);
		assert.ok(calls.every((call) => call.maxBuffer === 64 * 1024 * 1024), JSON.stringify(calls));
	} finally {
		view.cleanup();
	}
});

test("candidate view classifies both Node synchronous-process output-limit errors ahead of killed state without exposing process output", (t) => {
	const attemptedOutputBytes = 64 * 1024 * 1024 + 1;
	for (const code of ["ENOBUFS", "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"]) {
		let failure: unknown;
		try {
			new CandidateViewRegistry((_file, _arguments, options) => {
				assert.ok((options.maxBuffer ?? 0) < attemptedOutputBytes, code);
				throw Object.assign(new Error("sensitive stderr and candidate bytes"), { code, killed: true, stderr: Buffer.from("sensitive stderr and candidate bytes") });
			}).create({ contributorRoot: repository(t) });
		} catch (error) {
			failure = error;
		}
		assert.ok(failure instanceof CandidateViewError, code);
		assert.equal(failure.reason, "candidate-view-output-limit", code);
		assert.deepEqual((failure as CandidateViewError & { diagnostics?: unknown }).diagnostics, {
			phase: "candidate-view",
			category: "output-limit",
			git_subcommand: "rev-parse",
			timeout_ms: 10_000,
			max_buffer_bytes: 64 * 1024 * 1024,
			message: "candidate-view Git command rev-parse exceeded the 67108864-byte output limit; inspect the candidate state before any new START",
		}, code);
		assert.doesNotMatch(failure.message, /sensitive stderr|candidate bytes/, code);
	}
});

test("candidate Git accepts deterministic output above 1 MiB up to its explicit bound", () => {
	const row = `:100644 100644 ${"a".repeat(40)} ${"b".repeat(40)} M\0tracked.txt\0`;
	const copies = Math.ceil((1024 * 1024 + 1) / Buffer.byteLength(row));
	const output = Buffer.from(row.repeat(copies));
	assert.ok(output.length > 1024 * 1024);
	assert.ok(output.length < 64 * 1024 * 1024);
	const calls: Array<{ maxBuffer: number | undefined }> = [];
	const manifest = deriveChangedPathManifest("/candidate", "a".repeat(40), "b".repeat(40), (_file, arguments_, options) => {
		assert.deepEqual(arguments_.slice(0, 2), ["diff", "--raw"]);
		calls.push({ maxBuffer: options.maxBuffer });
		return output;
	});
	assert.equal(manifest.length, copies);
	assert.ok(manifest.every((entry) => entry.path === "tracked.txt" && entry.status === "M"));
	assert.deepEqual(calls, [{ maxBuffer: 64 * 1024 * 1024 }]);
});

test("committed-only candidate views scope an explicit base to committed changes and exclude dirty worktree files", (t) => {
	const contributorRoot = repository(t);
	const baseCommit = git(contributorRoot, "rev-parse", "HEAD");
	writeFileSync(join(contributorRoot, "committed-after-base.txt"), "committed after base\n");
	git(contributorRoot, "add", "committed-after-base.txt");
	git(contributorRoot, "-c", "user.name=Candidate Test", "-c", "user.email=candidate@example.invalid", "commit", "-m", "committed after base");
	writeFileSync(join(contributorRoot, "tracked.txt"), "dirty after base\n");
	writeFileSync(join(contributorRoot, "untracked.txt"), "untracked after base\n");
	const view = new CandidateViewRegistry().create({ contributorRoot, baseRef: baseCommit, committedOnly: true });
	try {
		assert.deepEqual(view.paths, ["committed-after-base.txt"]);
		assert.equal(view.committedOnly, true);
		assert.equal(view.baseCommit, baseCommit);
		assert.equal(view.baseTree, git(contributorRoot, "rev-parse", `${baseCommit}^{tree}`));
		assert.equal(readFileSync(join(view.root, "tracked.txt"), "utf8"), "base\n");
		assert.equal(lstatSync(join(view.root, "untracked.txt"), { throwIfNoEntry: false }), undefined);
	} finally {
		view.cleanup();
	}
});

test("committed-only candidates include only explicitly selected untracked files", (t) => {
	mockWindowsAcl(t);
	const contributorRoot = repository(t);
	const baseCommit = git(contributorRoot, "rev-parse", "HEAD");
	const baseTree = git(contributorRoot, "rev-parse", "HEAD^{tree}");
	commitFileAfterBase(contributorRoot);
	writeFileSync(join(contributorRoot, "tracked.txt"), "staged noise\n");
	git(contributorRoot, "add", "tracked.txt");
	writeFileSync(join(contributorRoot, "tracked.txt"), "unstaged noise\n");
	writeFileSync(join(contributorRoot, "selected.txt"), "selected\n");
	writeFileSync(join(contributorRoot, "excluded.txt"), "excluded\n");
	const snapshot = () => ({ status: git(contributorRoot, "status", "--porcelain=v1"), tree: git(contributorRoot, "write-tree"), tracked: readFileSync(join(contributorRoot, "tracked.txt"), "utf8") });
	const before = snapshot();
	const oracleIndex = join(contributorRoot, ".git", "oracle-index");
	const oracle = (...args: string[]) => execFileSync("git", args, { cwd: contributorRoot, encoding: "utf8", env: { ...process.env, GIT_INDEX_FILE: oracleIndex } }).trim();
	oracle("read-tree", "HEAD");
	oracle("add", "--", "selected.txt");
	const expected = oracle("write-tree");
	for (const selector of [{ baseRef: baseCommit }, { providerBaseTree: baseTree }]) {
		for (const intendedUntracked of [["selected.txt"], []]) {
			const view = new CandidateViewRegistry().createOrReuse({ contributorRoot, committedOnly: true, ...selector, intendedUntracked });
			try {
				assert.equal(view.candidateTree, intendedUntracked.length ? expected : git(contributorRoot, "rev-parse", "HEAD^{tree}"));
				assert.equal(existsSync(join(view.root, "selected.txt")), intendedUntracked.length > 0);
				assert.equal(existsSync(join(view.root, "excluded.txt")), false);
				assert.equal(readFileSync(join(view.root, "tracked.txt"), "utf8"), "base\n");
				assert.equal(readFileSync(join(view.root, "committed-after-base.txt"), "utf8"), "committed after base\n");
				assert.deepEqual(view.intendedUntracked, intendedUntracked);
			} finally { view.cleanup(); }
		}
	}
	assert.deepEqual(snapshot(), before);
});

test("committed-only untracked selections reject tracked collisions and directory expansion", (t) => {
	mockWindowsAcl(t);
	for (const collision of ["tracked", "removed-from-index", "directory", "staged", "ignored"]) {
		const contributorRoot = repository(t);
		const baseRef = git(contributorRoot, "rev-parse", "HEAD");
		writeFileSync(join(contributorRoot, "tracked.txt"), "dirty tracked input\n");
		let selection = "tracked.txt";
		if (collision === "removed-from-index") git(contributorRoot, "rm", "--cached", "tracked.txt");
		if (collision === "directory") {
			mkdirSync(join(contributorRoot, "folder"));
			writeFileSync(join(contributorRoot, "folder", "tracked.txt"), "committed\n");
			git(contributorRoot, "add", "folder/tracked.txt");
			git(contributorRoot, "-c", "user.name=Candidate Test", "-c", "user.email=candidate@example.invalid", "commit", "-m", "directory baseline");
			writeFileSync(join(contributorRoot, "folder", "tracked.txt"), "dirty directory input\n");
			writeFileSync(join(contributorRoot, "folder", "selected.txt"), "selected\n");
			selection = "folder";
		}
		if (collision === "staged" || collision === "ignored") {
			selection = "selected.txt";
			writeFileSync(join(contributorRoot, selection), "selected\n");
			if (collision === "staged") git(contributorRoot, "add", selection);
			else writeFileSync(join(contributorRoot, ".gitignore"), selection + "\n");
		}
		const before = git(contributorRoot, "write-tree");
		assert.throws(() => new CandidateViewRegistry().createOrReuse({ contributorRoot, baseRef, committedOnly: true, intendedUntracked: [selection] }),
			(error: unknown) => error instanceof CandidateViewError && error.reason === "candidate-untracked-selection-invalid");
		assert.equal(git(contributorRoot, "write-tree"), before);
		assert.equal(readFileSync(join(contributorRoot, "tracked.txt"), "utf8"), "dirty tracked input\n");
	}
});

test("explicit base refs reject ambiguous DWIM names even when they resolve identically, while full refs stay valid", (t) => {
	const contributorRoot = repository(t);
	const baseCommit = git(contributorRoot, "rev-parse", "HEAD");
	git(contributorRoot, "branch", "same-commit", baseCommit);
	git(contributorRoot, "tag", "same-commit", baseCommit);
	git(contributorRoot, "update-ref", "refs/remotes/origin/main", baseCommit);
	assert.throws(
		() => new CandidateViewRegistry().create({ contributorRoot, baseRef: "same-commit" }),
		(error: unknown) => error instanceof CandidateViewError && error.reason === "base-ref-ambiguous",
	);
	for (const [baseRef, expectedCommit] of [
		["refs/heads/same-commit", baseCommit],
		["refs/tags/same-commit", baseCommit],
		["origin/main", baseCommit],
		[baseCommit, baseCommit],
	] as const) {
		const view = new CandidateViewRegistry().create({ contributorRoot, baseRef });
		try {
			assert.equal(view.baseCommit, expectedCommit);
		} finally {
			view.cleanup();
		}
	}
	commitFileAfterBase(contributorRoot);
	const tipCommit = git(contributorRoot, "rev-parse", "HEAD");
	git(contributorRoot, "branch", "different-commit", baseCommit);
	git(contributorRoot, "tag", "different-commit", baseCommit);
	git(contributorRoot, "branch", "-f", "different-commit", tipCommit);
	assert.throws(
		() => new CandidateViewRegistry().create({ contributorRoot, baseRef: "different-commit" }),
		(error: unknown) => error instanceof CandidateViewError && error.reason === "base-ref-ambiguous",
	);
	for (const [baseRef, expectedCommit] of [
		["refs/heads/different-commit", tipCommit],
		["refs/tags/different-commit", baseCommit],
	] as const) {
		const view = new CandidateViewRegistry().create({ contributorRoot, baseRef });
		try {
			assert.equal(view.baseCommit, expectedCommit);
		} finally {
			view.cleanup();
		}
	}
});

test("candidate view defaults its frozen base identity to HEAD", (t) => {
	const contributorRoot = repository(t);
	commitFileAfterBase(contributorRoot);
	writeFileSync(join(contributorRoot, "tracked.txt"), "dirty after HEAD\n");
	const view = new CandidateViewRegistry().create({ contributorRoot });
	try {
		assert.equal(view.baseCommit, git(contributorRoot, "rev-parse", "HEAD"));
		assert.equal(view.baseTree, git(contributorRoot, "rev-parse", "HEAD^{tree}"));
		assert.deepEqual(view.paths, ["tracked.txt"]);
	} finally {
		view.cleanup();
	}
});

test("candidate view rejects invalid or moving base refs and restores the frozen base tree after reload", (t) => {
	const contributorRoot = repository(t);
	const baseCommit = git(contributorRoot, "rev-parse", "HEAD");
	commitFileAfterBase(contributorRoot);
	writeFileSync(join(contributorRoot, "tracked.txt"), "dirty after base\n");
	assert.throws(
		() => new CandidateViewRegistry().create({ contributorRoot, baseRef: "refs/heads/missing-base" }),
		(error: unknown) => error instanceof CandidateViewError && error.reason === "base-ref-unresolvable",
	);
	git(contributorRoot, "branch", "moving-base", baseCommit);
	let baseResolutions = 0;
	const movingExecutor: CandidateGitExecutor = (file, arguments_, options) => {
		if (arguments_.at(-1) === "moving-base^{commit}" && ++baseResolutions === 2) git(contributorRoot, "branch", "-f", "moving-base", "HEAD");
		return execFileSync(file, arguments_, options);
	};
	assert.throws(
		() => new CandidateViewRegistry(movingExecutor).create({ contributorRoot, baseRef: "moving-base" }),
		(error: unknown) => error instanceof CandidateViewError && error.reason === "base-ref-moved",
	);
	const source = new CandidateViewRegistry();
	const frozen = source.create({ contributorRoot, baseRef: baseCommit, committedOnly: true });
	const state = {
		lineageId: "restored-explicit-base",
		contributorRoot,
		baseCommit: frozen.baseCommit,
		baseTree: frozen.baseTree,
		candidateTree: frozen.candidateTree,
		committedOnly: true,
		paths: frozen.paths,
		modes: frozen.modes,
		deletedPaths: frozen.deletedPaths,
		selectedLenses: ["review-reliability"],
	};
	const restored = new CandidateViewRegistry();
	try {
		restored.restoreCurrentFromAuthoritativeReviewingStates(contributorRoot, [state]);
		const view = restored.resolveCurrentForLens("review-reliability");
		assert.equal(view.baseCommit, baseCommit);
		assert.equal(view.baseTree, git(contributorRoot, "rev-parse", `${baseCommit}^{tree}`));
		assert.equal(view.committedOnly, true);
		assert.deepEqual(view.paths, ["committed-after-base.txt"]);
	} finally {
		source.cleanup(frozen.token);
		const restoredView = restored.resolveCurrentForLens("review-reliability");
		restored.cleanup(restoredView.token);
	}
});

function commitFileAfterBase(cwd: string): void {
	writeFileSync(join(cwd, "committed-after-base.txt"), "committed after base\n");
	git(cwd, "add", "committed-after-base.txt");
	git(cwd, "-c", "user.name=Candidate Test", "-c", "user.email=candidate@example.invalid", "commit", "-m", "committed after base");
}

// An unborn repository has a symbolic HEAD pointing at a branch with no
// commits yet; its review base is Git's repository-native empty tree, not a
// missing or malformed commit. `mktree` with empty input derives that empty
// tree object-format-aware (sha1 or sha256) without hardcoding the SHA-1 id.
function emptyTreeOf(cwd: string): string {
	return execFileSync("git", ["-C", cwd, "mktree"], { encoding: "utf8", input: "" }).trim();
}

function unbornRepository(t: test.TestContext, stage = true): string {
	const cwd = mkdtempSync(join(tmpdir(), "gentle-pi-candidate-view-unborn-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	git(cwd, "init", "-b", "main");
	git(cwd, "config", "user.name", "Candidate Test");
	git(cwd, "config", "user.email", "candidate@example.invalid");
	if (stage) {
		writeFileSync(join(cwd, "staged.txt"), "first staged\n");
		git(cwd, "add", "staged.txt");
	}
	return cwd;
}

test("candidate view materializes exact tracked and initially-untracked content while contributor diverges", (t) => {
	const contributorRoot = repository(t);
	writeFileSync(join(contributorRoot, "tracked.txt"), "frozen tracked\n");
	writeFileSync(join(contributorRoot, "new.txt"), "frozen new\n");
	const view = createCandidateView({ contributorRoot });
	t.after(() => view.cleanup());
	assert.equal(readFileSync(join(view.root, "tracked.txt"), "utf8"), "frozen tracked\n");
	assert.equal(readFileSync(join(view.root, "new.txt"), "utf8"), "frozen new\n");
	assert.deepEqual(view.paths, ["new.txt", "tracked.txt"]);
	assert.deepEqual(view.modes, { "new.txt": "100644", "tracked.txt": "100644" });
	assert.equal(lstatSync(view.root).isSymbolicLink(), false);
	writeFileSync(join(contributorRoot, "tracked.txt"), "live divergence\n");
	assert.equal(readFileSync(join(view.root, "tracked.txt"), "utf8"), "frozen tracked\n");
	view.verify();
	view.cleanup();
});

test("candidate view preserves staged additions with explicit intended-untracked selection in its private index", (t) => {
	const contributorRoot = repository(t);
	writeFileSync(join(contributorRoot, "tracked.txt"), "tracked selection\n");
	writeFileSync(join(contributorRoot, "staged-addition.txt"), "staged addition\n");
	git(contributorRoot, "add", "staged-addition.txt");
	git(contributorRoot, "update-index", "--split-index");
	writeFileSync(join(contributorRoot, "selected.txt"), "selected\n");
	writeFileSync(join(contributorRoot, "excluded.txt"), "excluded\n");
	const indexBefore = readFileSync(join(contributorRoot, ".git", "index"));
	const all = createCandidateView({ contributorRoot });
	const excluded = createCandidateView({ contributorRoot, intendedUntracked: [] });
	const selected = createCandidateView({ contributorRoot, intendedUntracked: ["selected.txt"] });
	try {
		assert.deepEqual(all.paths, ["excluded.txt", "selected.txt", "staged-addition.txt", "tracked.txt"]);
		assert.deepEqual(excluded.paths, ["staged-addition.txt", "tracked.txt"]);
		assert.deepEqual(selected.paths, ["selected.txt", "staged-addition.txt", "tracked.txt"]);
		assert.equal(readFileSync(join(selected.root, "staged-addition.txt"), "utf8"), "staged addition\n");
		assert.equal(lstatSync(join(selected.root, "excluded.txt"), { throwIfNoEntry: false }), undefined);
		assert.deepEqual(readFileSync(join(contributorRoot, ".git", "index")), indexBefore);
	} finally {
		all.cleanup();
		excluded.cleanup();
		selected.cleanup();
	}
});

test("candidate view detects a same-stat tracked rewrite with selected untracked content when trustctime is disabled", (t) => {
	const contributorRoot = repository(t);
	const tracked = join(contributorRoot, "tracked.txt");
	const index = join(contributorRoot, ".git", "index");
	// A fractional timestamp exposes Date-based timestamp restoration, which can
	// collapse the private index onto the live index's racy-clean boundary.
	const fixedTimestampSeconds = 946_684_800.654_321;
	git(contributorRoot, "config", "core.trustctime", "false");
	writeFileSync(tracked, "fixed\n");
	utimesSync(tracked, fixedTimestampSeconds, fixedTimestampSeconds);
	git(contributorRoot, "add", "tracked.txt");
	git(contributorRoot, "-c", "user.name=Candidate Test", "-c", "user.email=candidate@example.invalid", "commit", "-m", "fixed timestamp base");
	writeFileSync(tracked, "other\n");
	utimesSync(tracked, fixedTimestampSeconds, fixedTimestampSeconds);
	utimesSync(index, fixedTimestampSeconds, fixedTimestampSeconds);
	const liveIndexMtimeNs = lstatSync(index, { bigint: true }).mtimeNs;
	if (liveIndexMtimeNs % 1_000_000n === 0n) t.diagnostic("filesystem does not retain sub-millisecond index mtimes; retaining the same-stat rewrite assertion");
	else assert.notEqual(liveIndexMtimeNs % 1_000_000_000n, 0n, "sub-millisecond filesystem must retain the requested non-whole-second index mtime");
	writeFileSync(join(contributorRoot, "selected.txt"), "selected\n");

	let privateIndexMtimeNs: bigint | undefined;
	const registry = new CandidateViewRegistry((file, arguments_, options) => {
		if (arguments_[0] === "add" && privateIndexMtimeNs === undefined) {
			const privateIndexPath = options.env?.GIT_INDEX_FILE;
			assert.equal(typeof privateIndexPath, "string", "private candidate index must be set before Git refreshes tracked entries");
			privateIndexMtimeNs = lstatSync(privateIndexPath, { bigint: true }).mtimeNs;
		}
		return execFileSync(file, arguments_, options);
	});
	const view = registry.create({ contributorRoot, intendedUntracked: ["selected.txt"] });
	try {
		assert.notEqual(privateIndexMtimeNs, undefined, "private index timestamp must be observed before Git add");
		assert.ok(privateIndexMtimeNs! < liveIndexMtimeNs, "private index must be strictly earlier than the live index");
		assert.ok(liveIndexMtimeNs - privateIndexMtimeNs! >= 1_000_000_000n, "private index must leave a bounded racy-clean safety interval");
		assert.deepEqual(view.intendedUntracked, ["selected.txt"]);
		assert.deepEqual(view.paths, ["selected.txt", "tracked.txt"]);
		assert.notEqual(view.candidateTree, view.baseTree);
		assert.equal(readFileSync(join(view.root, "tracked.txt"), "utf8"), "other\n");
		assert.equal(readFileSync(join(view.root, "selected.txt"), "utf8"), "selected\n");
	} finally {
		view.cleanup();
	}
});

test("candidate view skips a shared index that disappears during stat or copy", (t) => {
	const contributorRoot = repository(t);
	writeFileSync(join(contributorRoot, "tracked.txt"), "tracked selection\n");
	writeFileSync(join(contributorRoot, "staged-addition.txt"), "staged addition\n");
	git(contributorRoot, "add", "staged-addition.txt");
	git(contributorRoot, "update-index", "--split-index");
	const sharedIndexName = readdirSync(join(contributorRoot, ".git")).find((name) => /^sharedindex\.[0-9a-f]+$/.test(name));
	assert.ok(sharedIndexName, "split index must create a shared index fixture");
	const sharedIndexPath = join(contributorRoot, ".git", sharedIndexName);
	for (const phase of ["stat", "copy"] as const) {
		const originalLstatSync = fs.lstatSync;
		const originalCopyFileSync = fs.copyFileSync;
		t.mock.method(fs, "lstatSync", (path: string | Buffer, options?: Parameters<typeof lstatSync>[1]) => {
			if (phase === "stat" && path === sharedIndexPath) throw Object.assign(new Error("shared index disappeared"), { code: "ENOENT" });
			return originalLstatSync(path, options);
		});
		t.mock.method(fs, "copyFileSync", (source: string | Buffer, destination: string | Buffer) => {
			if (phase === "copy" && source === sharedIndexPath) throw Object.assign(new Error("shared index disappeared"), { code: "ENOENT" });
			return originalCopyFileSync(source, destination);
		});
		syncBuiltinESMExports();
		let view: ReturnType<typeof createCandidateView> | undefined;
		try {
			view = createCandidateView({ contributorRoot, intendedUntracked: [] });
			assert.equal(view.paths.includes("staged-addition.txt"), true, phase);
		} finally {
			t.mock.restoreAll();
			syncBuiltinESMExports();
			view?.cleanup();
		}
	}
});

test("candidate view recursively protects nested content and worktree metadata, and rejects injected untracked entries", (t) => {
	const contributorRoot = repository(t);
	mkdirSync(join(contributorRoot, "nested", "deeper"), { recursive: true });
	writeFileSync(join(contributorRoot, "nested", "deeper", "candidate.txt"), "candidate\n");
	const view = createCandidateView({ contributorRoot });
	try {
		assert.equal(lstatSync(join(view.root, "nested")).mode & 0o222, 0);
		assert.equal(lstatSync(join(view.root, "nested", "deeper")).mode & 0o222, 0);
		assert.equal(lstatSync(join(view.root, ".git")).isDirectory(), true, "the view owns an isolated Git directory");
		assert.equal(existsSync(join(contributorRoot, ".git", "worktrees")), false);
		chmodSync(view.root, 0o755);
		chmodSync(join(view.root, "nested"), 0o755);
		chmodSync(join(view.root, "nested", "deeper"), 0o755);
		writeFileSync(join(view.root, "nested", "deeper", "injected.txt"), "injected\n");
		chmodSync(join(view.root, "nested", "deeper"), 0o555);
		chmodSync(join(view.root, "nested"), 0o555);
		chmodSync(view.root, 0o555);
		assert.throws(() => view.verify(), /untracked/);
	} finally {
		view.cleanup();
	}
});

// macOS File Provider (iCloud-synced Desktop/Documents) asynchronously resets
// directory modes to exactly 0700 while leaving file modes intact.
function simulateFileProviderDirectoryReset(root: string, directories: readonly string[]): void {
	for (const directory of directories) chmodSync(join(root, directory), 0o700);
}

test("candidate view repairs owner-only directories reset by macOS File Provider and stays verifiable", { skip: process.platform === "win32" }, (t) => {
	const contributorRoot = repository(t);
	mkdirSync(join(contributorRoot, "nested", "deeper"), { recursive: true });
	writeFileSync(join(contributorRoot, "nested", "deeper", "candidate.txt"), "candidate\n");
	const view = createCandidateView({ contributorRoot });
	try {
		simulateFileProviderDirectoryReset(view.root, ["nested/deeper", "nested", "."]);
		view.verify();
		for (const directory of [".", "nested", "nested/deeper"]) assert.equal(lstatSync(join(view.root, directory)).mode & 0o777, 0o555, directory);
		assert.equal(lstatSync(join(view.root, "nested", "deeper", "candidate.txt")).mode & 0o777, 0o444);
	} finally {
		view.cleanup();
	}
});

test("candidate view does not repair owner-only directories carrying special mode bits", { skip: process.platform === "win32" }, (t) => {
	const contributorRoot = repository(t);
	mkdirSync(join(contributorRoot, "nested"), { recursive: true });
	writeFileSync(join(contributorRoot, "nested", "candidate.txt"), "candidate\n");
	const view = createCandidateView({ contributorRoot });
	try {
		chmodSync(join(view.root, "nested"), 0o1700);
		assert.throws(() => view.verify(), /candidate view directory is unsafe or writable/);
	} finally {
		view.cleanup();
	}
});

test("candidate view refuses an ignored entry injected into an owner-only directory it would repair", { skip: process.platform === "win32" }, (t) => {
	const contributorRoot = repository(t);
	mkdirSync(join(contributorRoot, "nested"), { recursive: true });
	writeFileSync(join(contributorRoot, ".gitignore"), "*.log\n");
	writeFileSync(join(contributorRoot, "nested", "candidate.txt"), "candidate\n");
	const view = createCandidateView({ contributorRoot });
	try {
		simulateFileProviderDirectoryReset(view.root, ["nested"]);
		writeFileSync(join(view.root, "nested", "injected.log"), "injected\n");
		assert.throws(() => view.verify(), /candidate view directory contains unexpected entries/);
	} finally {
		view.cleanup();
	}
});

test("candidate view registry rejects unsafe, moved, writable, stale, and unselected lens contexts before dispatch", (t) => {
	const contributorRoot = repository(t);
	writeFileSync(join(contributorRoot, "tracked.txt"), "candidate\n");
	const registry = new CandidateViewRegistry();
	const view = registry.create({ contributorRoot });
	t.after(() => registry.cleanup(view.token));
	registry.bind({ token: view.token, lineageId: "lineage-1", selectedLenses: ["review-risk"] });
	assert.equal(registry.resolveForLens("lineage-1", "review-risk").root, view.root);
	for (const lens of ["review-resilience", "review-readability", "review-reliability"]) {
		assert.throws(() => registry.resolveForLens("lineage-1", lens), CandidateViewError);
	}
	chmodSync(view.root, 0o755);
	assert.throws(() => registry.resolveForLens("lineage-1", "review-risk"), CandidateViewError);
	chmodSync(view.root, 0o755);
	chmodSync(join(view.root, "tracked.txt"), 0o644);
	writeFileSync(join(view.root, "tracked.txt"), "corrupt\n");
	chmodSync(view.root, 0o555);
	chmodSync(join(view.root, "tracked.txt"), 0o444);
	assert.throws(() => registry.resolveForLens("lineage-1", "review-risk"), CandidateViewError);
	registry.cleanup(view.token);
});

test("candidate registry isolates replay, projection, current, and cleanup state by target root plus lineage", (t) => {
	const rootA = repository(t);
	const rootB = repository(t);
	writeFileSync(join(rootA, "tracked.txt"), "candidate A\n");
	writeFileSync(join(rootB, "tracked.txt"), "candidate B\n");
	const registry = new CandidateViewRegistry();
	t.after(() => registry.cleanupAll());
	const viewA = registry.createOrReuse({ contributorRoot: rootA, replayKey: "same-replay" });
	const viewB = registry.createOrReuse({ contributorRoot: rootB, replayKey: "same-replay" });
	assert.notEqual(viewA.token, viewB.token);
	registry.bindCurrent({ token: viewA.token, lineageId: "same-lineage", selectedLenses: ["review-reliability"] });
	registry.bindCurrent({ token: viewB.token, lineageId: "same-lineage", selectedLenses: ["review-reliability"] });
	assert.equal(registry.resolveForLens("same-lineage", "review-reliability", rootA).root, viewA.root);
	assert.equal(registry.resolveForLens("same-lineage", "review-reliability", rootB).root, viewB.root);
	assert.equal(registry.resolveForFinalize("same-lineage", rootA).root, viewA.root);
	assert.equal(registry.resolveForFinalize("same-lineage", rootB).root, viewB.root);
	writeFileSync(join(rootA, "tracked.txt"), "corrected A\n");
	writeFileSync(join(rootB, "tracked.txt"), "corrected B\n");
	const correctedA = registry.createCorrected("same-lineage", rootA, "same-correction-replay");
	const correctedB = registry.createCorrected("same-lineage", rootB, "same-correction-replay");
	assert.notEqual(correctedA.token, correctedB.token);
	registry.promoteCorrected("same-lineage", correctedA.token, rootA);
	registry.promoteCorrected("same-lineage", correctedB.token, rootB);
	assert.equal(registry.resolveForFinalize("same-lineage", rootA).root, correctedA.root);
	assert.equal(registry.resolveForFinalize("same-lineage", rootB).root, correctedB.root);
	assert.throws(() => registry.resolveForLens("same-lineage", "review-reliability"), /workspaceRoot/);
	assert.throws(() => registry.resolveWorkspaceRoot("same-lineage"), /workspaceRoot/);
	registry.cleanupTerminal("same-lineage", "approved", rootB);
	assert.equal(registry.resolveWorkspaceRoot("same-lineage"), realpathSync(rootA));
	assert.equal(registry.resolveForFinalize("same-lineage", rootA).root, correctedA.root);
	registry.cleanupTerminal("same-lineage", "approved", rootA);
});

// ga#4085 / ga#4050: after a valid `granted` consent, a retried native START
// for a lineage this controller already bound (native reports it "resumed")
// re-materializes a fresh, content-identical candidate view under a new
// token -- for example after a transport hiccup between START and the
// follow-up STATUS call. Rebinding that duplicate to the same lineage used to
// fail closed with "candidate view lineage binding is missing or ambiguous"
// even though nothing was actually ambiguous. It must reuse the already-bound
// view instead of failing the retry.
test("candidate registry rebinds a retried native START for an already-bound lineage instead of failing closed", (t) => {
	const contributorRoot = repository(t);
	writeFileSync(join(contributorRoot, "tracked.txt"), "candidate\n");
	const registry = new CandidateViewRegistry();
	t.after(() => registry.cleanupAll());
	const first = registry.create({ contributorRoot });
	registry.bindCurrent({ token: first.token, lineageId: "retry-lineage", selectedLenses: ["review-risk"] });
	assert.equal(registry.hasCurrentBinding(contributorRoot), true);

	const retry = registry.create({ contributorRoot });
	assert.notEqual(retry.token, first.token, "the retry must materialize a distinct physical worktree/token");
	assert.doesNotThrow(() => registry.bindCurrent({ token: retry.token, lineageId: "retry-lineage", selectedLenses: ["review-risk"] }));

	// The already-bound view stays current; the redundant duplicate is discarded.
	assert.equal(registry.resolveForLens("retry-lineage", "review-risk", contributorRoot).root, first.root);
	assert.equal(registry.resolveCurrentForLens("review-risk", contributorRoot).root, first.root);
	assert.equal(existsSync(retry.root), false, "the redundant duplicate candidate view must be cleaned up");
	registry.cleanupTerminal("retry-lineage", "approved", contributorRoot);
});

test("candidate registry still fails closed rebinding the same lineage to genuinely different content", (t) => {
	const contributorRoot = repository(t);
	const registry = new CandidateViewRegistry();
	t.after(() => registry.cleanupAll());
	const first = registry.create({ contributorRoot });
	registry.bindCurrent({ token: first.token, lineageId: "conflict-lineage", selectedLenses: ["review-risk"] });
	writeFileSync(join(contributorRoot, "tracked.txt"), "different content\n");
	const conflicting = registry.create({ contributorRoot });
	assert.notEqual(conflicting.candidateTree, first.candidateTree);
	assert.throws(
		() => registry.bindCurrent({ token: conflicting.token, lineageId: "conflict-lineage", selectedLenses: ["review-risk"] }),
		CandidateViewError,
	);
	registry.cleanup(conflicting.token);
	registry.cleanupTerminal("conflict-lineage", "approved", contributorRoot);
});

// gentle-pi#323: `createOrReuse` reuses whatever view a replay key maps to,
// with no awareness of live candidate content -- a content-independent key
// reuses a stale view even after the candidate content it was frozen from
// has changed. The fix lives at the START call site (extensions/gentle-ai.ts),
// which now folds the current candidate tree into the replay key; this test
// documents both the registry's plain-key reuse contract and that folding
// content identity into the key produces a fresh view once content changes.
test("candidate registry reuses a replay-keyed view verbatim regardless of live content, so callers must fold content identity into the key", (t) => {
	const registry = new CandidateViewRegistry();
	t.after(() => registry.cleanupAll());
	const contributorRoot = repository(t);
	const contentIndependentKey = "cwd-and-lineage-only";
	const first = registry.createOrReuse({ contributorRoot, replayKey: contentIndependentKey });
	writeFileSync(join(contributorRoot, "tracked.txt"), "candidate two\n");
	const staleReuse = registry.createOrReuse({ contributorRoot, replayKey: contentIndependentKey });
	assert.equal(staleReuse.token, first.token, "a content-independent replay key reuses the stale view");
	const freshForCurrentContent = registry.create({ contributorRoot });
	assert.notEqual(staleReuse.candidateTree, freshForCurrentContent.candidateTree, "the stale reused view no longer reflects live candidate content");
	const contentScopedKey = `${contentIndependentKey} ${freshForCurrentContent.candidateTree}`;
	const rekeyed = registry.createOrReuse({ contributorRoot, replayKey: contentScopedKey });
	assert.notEqual(rekeyed.token, staleReuse.token, "folding candidate content into the replay key mints a fresh view once content changes");
	assert.equal(rekeyed.candidateTree, freshForCurrentContent.candidateTree);
	registry.cleanup(freshForCurrentContent.token);
});

test("candidate registry rejects a lineage target whose authorized symlink was replaced", (t) => {
	const root = repository(t);
	const replacement = repository(t);
	const alias = join(tmpdir(), `gentle-pi-candidate-alias-${process.pid}-${Date.now()}`);
	t.after(() => rmSync(alias, { recursive: true, force: true }));
	symlinkSync(root, alias, "dir");
	const registry = new CandidateViewRegistry();
	t.after(() => registry.cleanupAll());
	const view = registry.create({ contributorRoot: root });
	registry.bindCurrent({ token: view.token, lineageId: "symlink-lineage", selectedLenses: ["review-reliability"] });
	assert.doesNotThrow(() => registry.assertWorkspaceRoot("symlink-lineage", alias));
	rmSync(alias, { recursive: true, force: true });
	symlinkSync(replacement, alias, "dir");
	assert.throws(() => registry.assertWorkspaceRoot("symlink-lineage", alias), /workspaceRoot|bound to/);
	registry.cleanupTerminal("symlink-lineage", "approved", root);
});

test("review subagent dispatch rejects missing candidate views and uses the explicitly current overlapping lens", (t) => {
	const missing = new CandidateViewRegistry();
	assert.throws(
		() => injectReviewCandidateView({ agent: "review-risk", task: "review", mode: "task" }, missing),
		CandidateViewError,
	);
	const contributorRoot = repository(t);
	writeFileSync(join(contributorRoot, "tracked.txt"), "candidate\n");
	const registry = new CandidateViewRegistry();
	const first = registry.create({ contributorRoot });
	registry.bind({ token: first.token, lineageId: "first", selectedLenses: ["review-risk"] });
	writeFileSync(join(contributorRoot, "tracked.txt"), "candidate two\n");
	const second = registry.create({ contributorRoot });
	registry.bindCurrent({ token: second.token, lineageId: "second", selectedLenses: ["review-risk"] });
	const dispatch = { agent: "review-risk", task: "review", mode: "task" };
	assert.doesNotThrow(() => injectReviewCandidateView(dispatch, registry));
	assert.match(dispatch.task, new RegExp(`Frozen candidate tree: \`${second.candidateTree}\``));
	registry.cleanup(first.token);
	registry.cleanup(second.token);
});

test("candidate view rejects control-character paths before prompt construction", (t) => {
	const contributorRoot = repository(t);
	writeFileSync(join(contributorRoot, "unsafe\npath.txt"), "candidate\n");
	assert.throws(() => createCandidateView({ contributorRoot }), CandidateViewError);
});

test("candidate view cleanup is confined and idempotent", (t) => {
	const contributorRoot = repository(t);
	const registry = new CandidateViewRegistry();
	const view = registry.create({ contributorRoot });
	const outside = join(contributorRoot, "outside.txt");
	writeFileSync(outside, "preserve\n");
	registry.cleanup(view.token);
	registry.cleanup(view.token);
	assert.equal(readFileSync(outside, "utf8"), "preserve\n");
	assert.equal(lstatSync(view.root, { throwIfNoEntry: false }), undefined);
});

test("candidate cleanup preserves a root when its removal reports success without deleting it", (t) => {
	const registry = new CandidateViewRegistry();
	const view = registry.create({ contributorRoot: repository(t) });
	observeCandidateRemoval(t, { noop: true });
	assert.equal(lstatSync(view.root).mode & 0o222, 0);
	assert.throws(() => view.cleanup(), /incomplete/);
	assert.throws(() => view.cleanup(), /incomplete/);
	assert.equal(existsSync(view.root), true);
	assert.equal(existsSync(ownerMarker(view.root)), true);
});

test("corrected views stay within frozen scope and replace projections only when promoted", (t) => {
	const contributorRoot = repository(t);
	writeFileSync(join(contributorRoot, "tracked.txt"), "reviewed\n");
	const registry = new CandidateViewRegistry();
	const initial = registry.create({ contributorRoot }); registry.bind({ token: initial.token, lineageId: "correction", selectedLenses: ["review-risk"] });
	writeFileSync(join(contributorRoot, "tracked.txt"), "corrected\n");
	const corrected = registry.createCorrected("correction", contributorRoot, "corrected-1");
	assert.notEqual(corrected.candidateTree, initial.candidateTree);
	assert.equal(registry.resolveProjection("correction", contributorRoot).candidateTree, initial.candidateTree);
	registry.promoteCorrected("correction", corrected.token);
	assert.equal(registry.resolveProjection("correction", contributorRoot).candidateTree, corrected.candidateTree);
	writeFileSync(join(contributorRoot, "escaped.txt"), "outside scope\n");
	assert.throws(() => registry.createCorrected("correction", contributorRoot, "escaped-2"), /escapes the frozen genesis paths/);
	registry.cleanupTerminal("correction", "approved");
});

test("projection-only correction promotion replaces the stale projection and rejects competing bindings", (t) => {
	const contributorRoot = repository(t);
	writeFileSync(join(contributorRoot, "tracked.txt"), "reviewed\n");
	const source = new CandidateViewRegistry();
	const original = source.create({ contributorRoot });
	const restored = new CandidateViewRegistry();
	try {
		restored.restoreProjection("projection-only", contributorRoot, original.baseCommit, original.baseTree, original.candidateTree, original.paths);
		source.cleanup(original.token);
		writeFileSync(join(contributorRoot, "tracked.txt"), "corrected\n");
		const corrected = restored.createCorrected("projection-only", contributorRoot, "corrected-replay");
		const competing = restored.create({ contributorRoot });
		restored.bindCurrent({ token: competing.token, lineageId: "competing", selectedLenses: ["review-reliability"] });
		assert.throws(() => restored.promoteCorrected("projection-only", corrected.token), /conflicts|ambiguous/);
		restored.cleanup(competing.token);
		assert.throws(() => restored.promoteCorrected("wrong-lineage", corrected.token), /missing|ambiguous/);
		assert.throws(() => restored.createCorrected("projection-only", repository(t), "wrong-root"), /different contributor root/);
		restored.promoteCorrected("projection-only", corrected.token);
		assert.equal(restored.resolveProjection("projection-only", contributorRoot).candidateTree, corrected.candidateTree);
		restored.cleanupTerminal("projection-only", "approved");
		assert.equal(restored.resolveProjection("projection-only", contributorRoot).candidateTree, corrected.candidateTree);
	} finally {
		source.cleanup(original.token);
		restored.cleanupTerminal("projection-only", "escalated");
	}
});

test("candidate view exposes a compact 45-path changed scope for a 293-entry candidate tree", (t) => {
	const contributorRoot = repository(t);
	for (let index = 0; index < 248; index += 1) {
		writeFileSync(join(contributorRoot, `unchanged-${String(index).padStart(3, "0")}.txt`), "base\n");
	}
	git(contributorRoot, "add", ".");
	git(contributorRoot, "-c", "user.name=Candidate Test", "-c", "user.email=candidate@example.invalid", "commit", "-m", "many unchanged entries");
	writeFileSync(join(contributorRoot, "tracked.txt"), "changed\n");
	for (let index = 0; index < 44; index += 1) {
		writeFileSync(join(contributorRoot, `added-${String(index).padStart(3, "0")}.txt`), "candidate\n");
	}
	const registry = new CandidateViewRegistry();
	const view = registry.create({ contributorRoot });
	registry.bind({ token: view.token, lineageId: "compact-scope", selectedLenses: ["review-risk"] });
	assert.equal(view.paths.length, 45);
	assert.equal(Object.keys(view.modes).length, 45);
	assert.equal(view.paths.includes("unchanged-000.txt"), false);
	const dispatch = { agent: "review-risk", task: "review", mode: "task" };
	assert.doesNotThrow(() => injectReviewCandidateView(dispatch, registry));
	assert.ok(dispatch.task.length <= 4_096);
	registry.cleanup(view.token);
});

test("candidate view derives deletion, rename, executable, and symlink scope from the frozen Git trees", (t) => {
	const contributorRoot = repository(t);
	writeFileSync(join(contributorRoot, "deleted.txt"), "delete me\n");
	writeFileSync(join(contributorRoot, "script.sh"), "#!/bin/sh\necho base\n");
	git(contributorRoot, "add", ".");
	git(contributorRoot, "-c", "user.name=Candidate Test", "-c", "user.email=candidate@example.invalid", "commit", "-m", "scope base");
	renameSync(join(contributorRoot, "tracked.txt"), join(contributorRoot, "renamed.txt"));
	rmSync(join(contributorRoot, "deleted.txt"));
	chmodSync(join(contributorRoot, "script.sh"), 0o755);
	try {
		symlinkSync("script.sh", join(contributorRoot, "linked.sh"));
	} catch {
		t.skip("platform does not support symlinks");
		return;
	}
	const registry = new CandidateViewRegistry();
	const view = registry.create({ contributorRoot });
	try {
		// The rename source (tracked.txt) is frozen as a deletion next to its
		// destination: native STATUS projects the rename as both paths
		// (gentle-pi#518), and the reviewer scope carries the same identity.
		assert.deepEqual(view.paths, ["deleted.txt", "linked.sh", "renamed.txt", "script.sh", "tracked.txt"]);
		assert.deepEqual(view.deletedPaths, ["deleted.txt", "tracked.txt"]);
		assert.deepEqual(view.modes, { "linked.sh": "120000", "renamed.txt": "100644", "script.sh": "100755" });
		registry.bind({ token: view.token, lineageId: "scope-kinds", selectedLenses: ["review-risk"] });
		const dispatch = { agent: "review-risk", task: "review", mode: "task" };
		injectReviewCandidateView(dispatch, registry);
		assert.match(dispatch.task, /Frozen changed scope by mode: .*"deleted":\["deleted\.txt","tracked\.txt"\]/);
		assert.doesNotMatch(dispatch.task, /Frozen paths:|Frozen modes:/);
		view.verify();
	} finally {
		registry.cleanup(view.token);
	}
});

// gentle-pi#518: native STATUS projects every path whose state changed between
// the frozen trees (Go diffs with --no-renames), so a staged exact rename is
// its source deletion plus its destination addition. The candidate view must
// project the same identity or ordinary START is rejected before native
// admission with candidate-target-projection-drift.
test("candidate view projects a staged exact rename as its source and destination, matching the native no-renames projection", (t) => {
	const contributorRoot = repository(t);
	mkdirSync(join(contributorRoot, "active"));
	writeFileSync(join(contributorRoot, "active", "document.md"), "line one\nline two\n");
	git(contributorRoot, "add", "active/document.md");
	git(contributorRoot, "-c", "user.name=Candidate Test", "-c", "user.email=candidate@example.invalid", "commit", "-m", "rename base");
	mkdirSync(join(contributorRoot, "archive"));
	git(contributorRoot, "mv", "active/document.md", "archive/document.md");
	writeFileSync(join(contributorRoot, "report.md"), "report\n");
	git(contributorRoot, "add", "-A");
	const view = createCandidateView({ contributorRoot });
	try {
		const nativeProjection = git(contributorRoot, "diff-tree", "--no-commit-id", "--name-only", "-r", "-z", "--no-renames", view.baseTree, view.candidateTree)
			.split("\0").filter((path) => path.length > 0).sort();
		assert.deepEqual(nativeProjection, ["active/document.md", "archive/document.md", "report.md"]);
		assert.deepEqual(view.paths, nativeProjection);
		assert.deepEqual(view.deletedPaths, ["active/document.md"]);
		assert.deepEqual(view.modes, { "archive/document.md": "100644", "report.md": "100644" });
		const manifest = deriveChangedPathManifest(contributorRoot, view.baseTree, view.candidateTree);
		assert.deepEqual(manifest.map((entry) => [entry.path, entry.status, entry.deleted]), [
			["active/document.md", "D", true],
			["archive/document.md", "A", false],
			["report.md", "A", false],
		]);
	} finally {
		view.cleanup();
	}
});

test("candidate view verifies unchanged tree entries even when they are absent from changed scope", (t) => {
	const contributorRoot = repository(t);
	writeFileSync(join(contributorRoot, "unchanged.txt"), "base\n");
	git(contributorRoot, "add", ".");
	git(contributorRoot, "-c", "user.name=Candidate Test", "-c", "user.email=candidate@example.invalid", "commit", "-m", "unchanged base");
	writeFileSync(join(contributorRoot, "tracked.txt"), "changed\n");
	const view = createCandidateView({ contributorRoot });
	try {
		assert.deepEqual(view.paths, ["tracked.txt"]);
		chmodSync(view.root, 0o755);
		chmodSync(join(view.root, "unchanged.txt"), 0o644);
		writeFileSync(join(view.root, "unchanged.txt"), "tampered\n");
		chmodSync(join(view.root, "unchanged.txt"), 0o444);
		chmodSync(view.root, 0o555);
		assert.throws(() => view.verify(), CandidateViewError);
	} finally {
		view.cleanup();
	}
});

test("candidate executable-mode validation accepts a readonly Git executable on Windows and rejects it on POSIX", () => {
	assert.equal(hasExpectedExecutableBits(0o444, "100755", "win32"), true);
	assert.equal(hasExpectedExecutableBits(0o444, "100755", "linux"), false);
	assert.equal(hasExpectedExecutableBits(0o555, "100755", "linux"), true);
	assert.equal(hasExpectedExecutableBits(0o555, "100644", "win32"), false);
});

test("candidate registry forwards explicit Windows mode validation to view verification", (t) => {
	mockWindowsAcl(t);
	const contributorRoot = repository(t);
	writeFileSync(join(contributorRoot, "unchanged-executable.sh"), "#!/bin/sh\necho base\n");
	git(contributorRoot, "add", "unchanged-executable.sh");
	git(contributorRoot, "update-index", "--chmod=+x", "unchanged-executable.sh");
	chmodSync(join(contributorRoot, "unchanged-executable.sh"), 0o755);
	git(contributorRoot, "-c", "user.name=Candidate Test", "-c", "user.email=candidate@example.invalid", "commit", "-m", "executable base");
	writeFileSync(join(contributorRoot, "tracked.txt"), "changed\n");
	const view = new CandidateViewRegistry(undefined, "win32").createOrReuse({ contributorRoot, baseRef: "HEAD" });
	try {
		assert.deepEqual(view.paths, ["tracked.txt"]);
		chmodSync(view.root, 0o755); chmodSync(join(view.root, "unchanged-executable.sh"), 0o444); chmodSync(view.root, 0o555);
		assert.doesNotThrow(() => view.verify());
	} finally {
		view.cleanup();
	}
});

test("candidate view compacts an oversized non-ASCII scope losslessly and deterministically", (t) => {
	const contributorRoot = repository(t);
	writeFileSync(join(contributorRoot, "deleted.txt"), "delete me\n");
	git(contributorRoot, "add", "deleted.txt");
	git(contributorRoot, "-c", "user.name=Candidate Test", "-c", "user.email=candidate@example.invalid", "commit", "-m", "deletion base");
	const baseCommit = git(contributorRoot, "rev-parse", "HEAD");
	const unicodePaths = Array.from({ length: 18 }, (_, index) => `changed-${String(index).padStart(2, "0")}-${"界".repeat(70)}.txt`);
	for (const path of unicodePaths) writeFileSync(join(contributorRoot, path), "candidate\n");
	const gitlinkCommit = "0123456789abcdef0123456789abcdef01234567";
	git(contributorRoot, "add", ...unicodePaths);
	git(contributorRoot, "update-index", "--add", "--cacheinfo", `160000,${gitlinkCommit},vendor/dependency`);
	git(contributorRoot, "-c", "user.name=Candidate Test", "-c", "user.email=candidate@example.invalid", "commit", "-m", "large scope");
	rmSync(join(contributorRoot, "deleted.txt"));
	git(contributorRoot, "add", "-u", "--", "deleted.txt");
	git(contributorRoot, "-c", "user.name=Candidate Test", "-c", "user.email=candidate@example.invalid", "commit", "-m", "delete scope path");
	const registry = new CandidateViewRegistry();
	const view = registry.create({ contributorRoot, baseRef: baseCommit, committedOnly: true });
	try {
		registry.bind({ token: view.token, lineageId: "oversized-scope", selectedLenses: ["review-risk"] });
		const first = { agent: "review-risk", task: "review", mode: "task" };
		const second = { agent: "review-risk", task: "review", mode: "task" };
		injectReviewCandidateView(first, registry);
		injectReviewCandidateView(second, registry);
		const compact = compactCandidateContextManifest(first.task);
		assert.deepEqual(compact, compactCandidateContextManifest(second.task));
		const decoded = decodeCandidateContextManifest(compact.encoded, compact.sha256);
		assert.deepEqual(decoded.manifest, {
			version: 1,
			scopeByMode: { "100644": unicodePaths, "160000": ["vendor/dependency"], deleted: ["deleted.txt"] },
			gitlinks: { "vendor/dependency": gitlinkCommit },
		});
		assert.equal(decoded.sha256, createHash("sha256").update(decoded.bytes).digest("hex"));
		assert.ok(JSON.stringify(decoded.manifest).length < 4_096, "UTF-16 code units alone must not decide the dispatch bound");
		assert.ok(decoded.bytes.length > 4_096, "the manifest must retain its full non-ASCII UTF-8 byte sequence");
		const actorEntries: Array<{ path: string; mode: string; gitlinkObjectId?: string }> = [];
		let cursor: number | undefined = 0;
		while (cursor !== undefined) {
			const page = readCandidateContextManifestPage(compact.encoded, compact.sha256, cursor);
			actorEntries.push(...page.entries);
			assert.ok(Buffer.byteLength(JSON.stringify(page), "utf8") <= 16 * 1024);
			cursor = page.nextCursor;
		}
		assert.deepEqual(actorEntries, [
			...unicodePaths.map((path) => ({ path, mode: "100644" })),
			{ path: "vendor/dependency", mode: "160000", gitlinkObjectId: gitlinkCommit },
			{ path: "deleted.txt", mode: "deleted" },
		]);
		assert.ok(Buffer.byteLength(first.task, "utf8") <= Buffer.byteLength("review", "utf8") + 4_096);
		assert.doesNotMatch(first.task, /Frozen changed scope by mode:/);
		assert.match(first.task, /Call `gentle_review_scope`/);
		assert.throws(() => decodeCandidateContextManifest(compact.encoded, `${compact.sha256.slice(0, -1)}0`), /integrity/);
		assert.throws(() => readCandidateContextManifestPage(compact.encoded, compact.sha256, actorEntries.length + 1), /cursor/);
		const nonCanonicalBytes = Buffer.from(JSON.stringify({ gitlinks: decoded.manifest.gitlinks, scopeByMode: decoded.manifest.scopeByMode, version: 1 }), "utf8");
		assert.throws(
			() => decodeCandidateContextManifest(gzipSync(nonCanonicalBytes).toString("base64url"), createHash("sha256").update(nonCanonicalBytes).digest("hex")),
			/canonical/,
		);
	} finally {
		registry.cleanup(view.token);
	}
});

test("candidate context manifest decoder accepts canonical numeric-looking gitlink paths", () => {
	const gitlinks = {
		"10": "0123456789abcdef0123456789abcdef01234567",
		"2": "89abcdef0123456789abcdef0123456789abcdef",
	};
	const bytes = Buffer.from(JSON.stringify({
		version: 1,
		scopeByMode: { "160000": ["10", "2"] },
		gitlinks,
	}), "utf8");
	const encoded = gzipSync(bytes).toString("base64url");
	assert.deepEqual(decodeCandidateContextManifest(encoded, createHash("sha256").update(bytes).digest("hex")).manifest, {
		version: 1,
		scopeByMode: { "160000": ["10", "2"] },
		gitlinks,
	});
});

test("candidate context manifest decoder rejects noncanonical nonnumeric gitlink ordering", () => {
	const gitlinks = {
		zeta: "0123456789abcdef0123456789abcdef01234567",
		alpha: "89abcdef0123456789abcdef0123456789abcdef",
	};
	const bytes = Buffer.from(JSON.stringify({
		version: 1,
		scopeByMode: { "160000": ["alpha", "zeta"] },
		gitlinks,
	}), "utf8");
	assert.throws(
		() => decodeCandidateContextManifest(gzipSync(bytes).toString("base64url"), createHash("sha256").update(bytes).digest("hex")),
		/canonical/,
	);
});

test("candidate context manifest decoder rejects noncanonical gzip transport for verified bytes", () => {
	const bytes = Buffer.from(JSON.stringify({ version: 1, scopeByMode: { "100644": ["file.ts"] }, gitlinks: {} }), "utf8");
	const sha256 = createHash("sha256").update(bytes).digest("hex");
	const canonical = gzipSync(bytes);
	const noncanonical = Buffer.from(canonical);
	noncanonical[4] = (noncanonical[4]! + 1) & 0xff;
	assert.throws(() => decodeCandidateContextManifest(noncanonical.toString("base64url"), sha256), /canonical/);
});

test("candidate view fails closed when an incompressible compact scope exceeds 4096 UTF-8 bytes", (t) => {
	const contributorRoot = repository(t);
	for (let index = 0; index < 80; index += 1) {
		const entropy = createHash("sha512").update(`candidate-scope-${index}`).digest("hex");
		writeFileSync(join(contributorRoot, `changed-${String(index).padStart(3, "0")}-${entropy}.txt`), "candidate\n");
	}
	const registry = new CandidateViewRegistry();
	const view = registry.create({ contributorRoot });
	try {
		registry.bind({ token: view.token, lineageId: "incompressible-scope", selectedLenses: ["review-risk"] });
		assert.throws(
			() => injectReviewCandidateView({ agent: "review-risk", task: "review", mode: "task" }, registry),
			/candidate view context exceeds the bounded dispatch contract/,
		);
	} finally {
		registry.cleanup(view.token);
	}
});

test("candidate view accepts internal relative symlink targets and rejects unsafe lexical targets", (t) => {
	const acceptedRoot = repository(t);
	const acceptedTarget = "../../.agents/skills/example";
	const acceptedLink = join(acceptedRoot, ".agent", "skills", "example");
	mkdirSync(join(acceptedRoot, ".agents", "skills", "example"), { recursive: true });
	mkdirSync(join(acceptedRoot, ".agent", "skills"), { recursive: true });
	writeFileSync(join(acceptedRoot, ".agents", "skills", "example", "SKILL.md"), "example\n");
	try {
		symlinkSync(acceptedTarget, acceptedLink);
	} catch {
		t.skip("platform does not support symlinks");
		return;
	}
	const accepted = createCandidateView({ contributorRoot: acceptedRoot });
	try {
		assert.equal(lstatSync(acceptedLink).isSymbolicLink(), true);
		assert.equal(readFileSync(join(accepted.root, ".agent", "skills", "example", "SKILL.md"), "utf8"), "example\n");
		accepted.verify();
	} finally {
		accepted.cleanup();
	}

	// Issue #1811: symlink targets with a single trailing slash pointing to directories are valid POSIX paths
	const trailingSlashRoot = repository(t);
	const trailingSlashTarget = "../../.agents/skills/example/";
	const trailingSlashLink = join(trailingSlashRoot, ".agent", "skills", "example");
	mkdirSync(join(trailingSlashRoot, ".agents", "skills", "example"), { recursive: true });
	mkdirSync(join(trailingSlashRoot, ".agent", "skills"), { recursive: true });
	writeFileSync(join(trailingSlashRoot, ".agents", "skills", "example", "SKILL.md"), "example\n");
	try {
		symlinkSync(trailingSlashTarget, trailingSlashLink);
	} catch {
		t.skip("platform does not support symlinks");
		return;
	}
	const trailingAccepted = createCandidateView({ contributorRoot: trailingSlashRoot });
	try {
		assert.equal(lstatSync(trailingSlashLink).isSymbolicLink(), true);
		assert.equal(readFileSync(join(trailingAccepted.root, ".agent", "skills", "example", "SKILL.md"), "utf8"), "example\n");
		trailingAccepted.verify();
	} finally {
		trailingAccepted.cleanup();
	}

	for (const [name, target] of [
		["escape", "../escape"],
		["escape with trailing slash", "../escape/"],
		["absolute", "/absolute-target"],
		["Windows drive absolute", "C:/absolute-target"],
		["lowercase Windows drive absolute", "c:/absolute-target"],
		["metadata", ".git"],
		["metadata with trailing slash", ".git/"],
		["control", "unsafe\ntarget"],
		["backslash", "unsafe\\target"],
		["empty segment", "unsafe//target"],
		["multiple trailing slashes", "unsafe//"],
		["current directory with trailing slash", "./"],
	] as const) {
		const contributorRoot = repository(t);
		try {
			symlinkSync(target, join(contributorRoot, "candidate-link"));
		} catch {
			t.skip("platform does not support symlinks");
			return;
		}
		assert.throws(() => createCandidateView({ contributorRoot }), (error: unknown) => error instanceof CandidateViewError, name);
	}
});

test("unchanged committed symlinks materialize as links with core.symlinks disabled or enabled", (t) => {
	const contributorRoot = repository(t);
	mkdirSync(join(contributorRoot, "nested"));
	mkdirSync(join(contributorRoot, "target-dir"));
	writeFileSync(join(contributorRoot, "target-dir", "file.txt"), "frozen target\n");
	try {
		symlinkSync("../target-dir/file.txt", join(contributorRoot, "nested", "link"));
		symlinkSync("../target-dir", join(contributorRoot, "nested", "directory-link"), "dir");
		symlinkSync("../missing-file", join(contributorRoot, "nested", "dangling-link"));
	}
	catch { t.skip("native symlink creation unavailable"); return; }
	git(contributorRoot, "add", "nested/link", "nested/directory-link", "nested/dangling-link", "target-dir/file.txt");
	git(contributorRoot, "-c", "user.name=Candidate Test", "-c", "user.email=candidate@example.invalid", "commit", "-m", "link base");
	for (const setting of ["false", "true"]) {
		git(contributorRoot, "config", "core.symlinks", setting);
		writeFileSync(join(contributorRoot, "tracked.txt"), `changed ${setting}\n`);
		const view = createCandidateView({ contributorRoot });
		try {
			assert.deepEqual(view.paths, ["tracked.txt"]);
			assert.equal(lstatSync(join(view.root, "nested", "link")).isSymbolicLink(), true);
			assert.equal(readFileSync(join(view.root, "nested", "link"), "utf8"), "frozen target\n");
			assert.equal(readFileSync(join(view.root, "nested", "directory-link", "file.txt"), "utf8"), "frozen target\n");
			assert.equal(lstatSync(join(view.root, "nested", "dangling-link")).isSymbolicLink(), true);
			assert.equal(readFileSync(join(view.root, "tracked.txt"), "utf8"), `changed ${setting}\n`);
			assert.equal(git(contributorRoot, "config", "core.symlinks"), setting);
			view.verify();
		} finally { view.cleanup(); }
	}
});

test("committed symlink to /dev/null materializes as an unfollowed link (#3626)", (t) => {
	const contributorRoot = repository(t);
	try { symlinkSync("/dev/null", join(contributorRoot, "mask.service")); }
	catch { t.skip("native symlink creation unavailable"); return; }
	git(contributorRoot, "add", "mask.service");
	git(contributorRoot, "-c", "user.name=Candidate Test", "-c", "user.email=candidate@example.invalid", "commit", "-m", "mask");
	writeFileSync(join(contributorRoot, "tracked.txt"), "changed\n");
	const view = createCandidateView({ contributorRoot });
	try {
		assert.equal(lstatSync(join(view.root, "mask.service")).isSymbolicLink(), true);
		assert.equal(readlinkSync(join(view.root, "mask.service")), "/dev/null");
		view.verify();
	} finally { view.cleanup(); }
});

test("only the exact /dev/null absolute symlink target is accepted (#3626)", (t) => {
	for (const target of ["/dev/zero", "/etc/passwd", "/dev/null/x", "//dev/null", "/dev/null/"]) {
		const contributorRoot = repository(t);
		try { symlinkSync(target, join(contributorRoot, "mask.service")); }
		catch { t.skip("native symlink creation unavailable"); return; }
		assert.throws(() => createCandidateView({ contributorRoot }), (error: unknown) => error instanceof CandidateViewError && error.message === "candidate view symlink target is unsafe", target);
	}
});

test("frozen symlink bytes survive disabled checkout, while replaced links and regular files fail verification", (t) => {
	const cwd = repository(t);
	try { symlinkSync("tracked.txt", join(cwd, "alias")); }
	catch { t.skip("native symlink creation unavailable"); return; }
	git(cwd, "add", "alias");
	git(cwd, "-c", "user.name=Candidate Test", "-c", "user.email=candidate@example.invalid", "commit", "-m", "link base");
	git(cwd, "config", "core.symlinks", "false");
	writeFileSync(join(cwd, "tracked.txt"), "changed\n");
	const view = createCandidateView({ contributorRoot: cwd });
	try {
		assert.deepEqual(readFileSync(join(view.root, "alias"), "utf8"), "changed\n");
		assert.equal(git(cwd, "cat-file", "blob", git(cwd, "rev-parse", "HEAD:alias")), "tracked.txt");
		for (const replacement of ["other.txt", "../escape", null]) {
			chmodSync(view.root, 0o755);
			rmSync(join(view.root, "alias"));
			if (replacement === null) writeFileSync(join(view.root, "alias"), "tracked.txt");
			else symlinkSync(replacement, join(view.root, "alias"));
			assert.throws(() => view.verify(), CandidateViewError);
		}
	} finally { view.cleanup(); }
});

test("unsafe frozen symlink blobs are rejected before any link is created with core.symlinks disabled", (t) => {
	for (const target of ["/absolute", "../escape", ".git/config", "bad\\\\target", "bad//target"]) {
		const cwd = repository(t);
		git(cwd, "config", "core.symlinks", "false");
		const safe = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd, input: "tracked.txt", encoding: "utf8" }).trim();
		const unsafe = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd, input: target, encoding: "utf8" }).trim();
		git(cwd, "update-index", "--add", "--cacheinfo", `120000,${safe},a-safe-link`);
		git(cwd, "update-index", "--add", "--cacheinfo", `120000,${unsafe},z-unsafe-link`);
		const base = git(cwd, "rev-parse", "HEAD");
		git(cwd, "-c", "user.name=Candidate Test", "-c", "user.email=candidate@example.invalid", "commit", "-m", "unsafe frozen link");
		let creations = 0;
		const original = fs.symlinkSync;
		t.mock.method(fs, "symlinkSync", (...args: Parameters<typeof fs.symlinkSync>) => { creations++; return original(...args); });
		syncBuiltinESMExports();
		try { assert.throws(() => createCandidateView({ contributorRoot: cwd, baseRef: base, committedOnly: true }), CandidateViewError, target); }
		finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
		assert.equal(creations, 0, target);
		assert.equal(git(cwd, "config", "core.symlinks"), "false");
	}
});

test("unavailable native symlink capability fails with bounded reason and cleans owned view", (t) => {
	const cwd = repository(t);
	try { symlinkSync("tracked.txt", join(cwd, "alias")); }
	catch { t.skip("native symlink creation unavailable for fixture"); return; }
	git(cwd, "add", "alias");
	git(cwd, "-c", "user.name=Candidate Test", "-c", "user.email=candidate@example.invalid", "commit", "-m", "link base");
	git(cwd, "config", "core.symlinks", "false");
	writeFileSync(join(cwd, "tracked.txt"), "changed\n");
	const original = fs.symlinkSync;
	t.mock.method(fs, "symlinkSync", (...args: Parameters<typeof fs.symlinkSync>) => {
		if (String(args[1]).includes("candidate-views")) throw Object.assign(new Error("private path and user"), { code: "EPERM" });
		return original(...args);
	});
	syncBuiltinESMExports();
	t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
	assert.throws(() => createCandidateView({ contributorRoot: cwd }), (error: unknown) => error instanceof CandidateViewError && error.reason === "symlink-materialization-failed" && !error.message.includes("private path and user"));
	const parent = join(cwd, ".git", "gentle-ai", "candidate-views");
	assert.deepEqual(readdirSync(parent), []);
	assert.equal(git(cwd, "worktree", "list", "--porcelain").includes("candidate-views"), false);
});

test("candidate view detects symlink target-byte tampering after materialization", (t) => {
	const contributorRoot = repository(t);
	const link = join(contributorRoot, "candidate-link");
	try {
		symlinkSync("safe-target", link);
	} catch {
		t.skip("platform does not support symlinks");
		return;
	}
	const view = createCandidateView({ contributorRoot });
	try {
		const frozenLink = join(view.root, "candidate-link");
		chmodSync(view.root, 0o755);
		rmSync(frozenLink);
		symlinkSync("other-target", frozenLink);
		chmodSync(view.root, 0o555);
		assert.throws(() => view.verify(), CandidateViewError);
	} finally {
		view.cleanup();
	}
});

test("candidate view retains a valid dangling symlink through bind and finalize resolution", (t) => {
	const contributorRoot = repository(t);
	try {
		symlinkSync("missing-target", join(contributorRoot, "dangling-link"));
	} catch {
		t.skip("platform does not support symlinks");
		return;
	}
	const registry = new CandidateViewRegistry();
	const view = registry.create({ contributorRoot });
	try {
		registry.bind({ token: view.token, lineageId: "dangling-link", selectedLenses: ["review-reliability"] });
		const finalized = registry.resolveForFinalize("dangling-link");
		const link = join(finalized.root, "dangling-link");
		assert.equal(lstatSync(link).isSymbolicLink(), true);
		finalized.verify();
		chmodSync(finalized.root, 0o755);
		for (const target of ["other-target", "../escape"]) {
			rmSync(link);
			symlinkSync(target, link);
			assert.throws(() => finalized.verify(), CandidateViewError);
		}
		rmSync(link);
		assert.throws(() => finalized.verify(), CandidateViewError);
	} finally {
		registry.cleanup(view.token);
	}
});

test("candidate view represents an all-deletion candidate without requiring a candidate-tree entry", (t) => {
	const contributorRoot = repository(t);
	rmSync(join(contributorRoot, "tracked.txt"));
	const view = createCandidateView({ contributorRoot });
	try {
		assert.deepEqual(view.paths, ["tracked.txt"]);
		assert.deepEqual(view.deletedPaths, ["tracked.txt"]);
		assert.deepEqual(view.modes, {});
		view.verify();
	} finally {
		view.cleanup();
	}
});

test("current lineage binding selects its exact frozen tree despite overlapping historical 4R records", (t) => {
	const contributorRoot = repository(t);
	const registry = new CandidateViewRegistry();
	const lenses = ["review-risk", "review-resilience", "review-readability", "review-reliability"] as const;
	const historical = [] as string[];
	for (let index = 0; index < 3; index += 1) {
		writeFileSync(join(contributorRoot, "tracked.txt"), `historical-${index}\n`);
		const view = registry.create({ contributorRoot });
		registry.bind({ token: view.token, lineageId: `historical-${index}`, selectedLenses: lenses });
		historical.push(view.token);
	}
	writeFileSync(join(contributorRoot, "tracked.txt"), "current\n");
	const current = registry.create({ contributorRoot });
	registry.bindCurrent({ token: current.token, lineageId: "current", selectedLenses: lenses });
	try {
		for (const lens of lenses) {
			assert.equal(registry.resolveCurrentForLens(lens).candidateTree, current.candidateTree);
		}
		const single = { agent: "review-risk", task: "review", mode: "task" };
		const parallel = { agents: [...lenses], task: "review", mode: "task" };
		injectReviewCandidateView(single, registry);
		injectReviewCandidateView(parallel, registry);
		assert.match(single.task, /Controller-owned review lineage: `current`/);
		assert.match(parallel.task, new RegExp(`Frozen candidate tree: \`${current.candidateTree}\``));
		assert.throws(() => registry.resolveCurrentForLens("review-unknown"), CandidateViewError);
	} finally {
		for (const token of [...historical, current.token]) registry.cleanup(token);
	}
});

test("candidate views freeze gitlinks as immutable metadata without materializing them", (t) => {
	const contributorRoot = repository(t);
	const baseCommit = git(contributorRoot, "rev-parse", "HEAD");
	const gitlinkCommit = "0123456789abcdef0123456789abcdef01234567";
	git(contributorRoot, "update-index", "--add", "--cacheinfo", `160000,${gitlinkCommit},vendor/dependency`);
	git(contributorRoot, "-c", "user.name=Candidate Test", "-c", "user.email=candidate@example.invalid", "commit", "-m", "add gitlink");
	const view = new CandidateViewRegistry().create({ contributorRoot, baseRef: baseCommit, committedOnly: true });
	try {
		assert.deepEqual(view.paths, ["vendor/dependency"]);
		assert.deepEqual(view.modes, { "vendor/dependency": "160000" });
		assert.deepEqual(view.gitlinks, { "vendor/dependency": gitlinkCommit });
		assert.equal(lstatSync(join(view.root, "vendor", "dependency"), { throwIfNoEntry: false }), undefined);
		view.verify();
	} finally {
		view.cleanup();
	}
});

test("native projection reconstruction retains its selected untracked subset", (t) => {
	const contributorRoot = repository(t);
	writeFileSync(join(contributorRoot, "tracked.txt"), "tracked selection\n");
	writeFileSync(join(contributorRoot, "selected.txt"), "selected\n");
	writeFileSync(join(contributorRoot, "excluded.txt"), "excluded\n");
	const source = new CandidateViewRegistry();
	const selected = source.create({ contributorRoot, intendedUntracked: ["selected.txt"] });
	const restored = new CandidateViewRegistry();
	try {
		const view = restored.restoreForFinalizeFromNative("selected-native", contributorRoot, {
			baseTree: selected.baseTree,
			currentCandidateTree: selected.candidateTree,
			paths: selected.paths,
			intendedUntracked: ["selected.txt"],
			projection: "workspace",
		});
		assert.deepEqual(view.paths, ["selected.txt", "tracked.txt"]);
		assert.equal(lstatSync(join(view.root, "excluded.txt"), { throwIfNoEntry: false }), undefined);
		view.cleanup();
	} finally {
		selected.cleanup();
	}
});

test("native projections reconstruct symlink, intended-untracked, and gitlink identity from Git objects", (t) => {
	const contributorRoot = repository(t);
	const baseTree = git(contributorRoot, "rev-parse", "HEAD^{tree}");
	writeFileSync(join(contributorRoot, "new.txt"), "new\n");
	symlinkSync("new.txt", join(contributorRoot, "alias.txt"));
	git(contributorRoot, "add", "new.txt", "alias.txt");
	const gitlinkCommit = "89abcdef0123456789abcdef0123456789abcdef";
	git(contributorRoot, "update-index", "--add", "--cacheinfo", `160000,${gitlinkCommit},vendor/dependency`);
	const candidateTree = git(contributorRoot, "write-tree");
	const registry = new CandidateViewRegistry();
	registry.restoreProjectionFromNative("native-projection", contributorRoot, {
		baseTree,
		currentCandidateTree: candidateTree,
		paths: ["alias.txt", "new.txt", "vendor/dependency"],
		intendedUntracked: ["alias.txt", "new.txt"],
		projection: "workspace",
	});
	const projection = registry.resolveProjection("native-projection", contributorRoot);
	assert.deepEqual(projection.modes, { "alias.txt": "120000", "new.txt": "100644", "vendor/dependency": "160000" });
	assert.deepEqual(projection.gitlinks, { "vendor/dependency": gitlinkCommit });
});

test("native staged projections restore the exact current index over HEAD", (t) => {
	const contributorRoot = repository(t);
	const baseTree = git(contributorRoot, "rev-parse", "HEAD^{tree}");
	writeFileSync(join(contributorRoot, "tracked.txt"), "staged candidate\n");
	git(contributorRoot, "add", "tracked.txt");
	const candidateTree = git(contributorRoot, "write-tree");
	const registry = new CandidateViewRegistry();

	registry.restoreProjectionFromNative("staged-index-projection", contributorRoot, {
		baseTree,
		currentCandidateTree: candidateTree,
		paths: ["tracked.txt"],
		intendedUntracked: [],
		projection: "staged",
	});

	const projection = registry.resolveProjection("staged-index-projection", contributorRoot);
	assert.equal(projection.baseTree, baseTree);
	assert.equal(projection.candidateTree, candidateTree);
	assert.equal(projection.committedOnly, false);
});

test("native staged projections reject a workspace snapshot that differs from the current index", (t) => {
	const contributorRoot = repository(t);
	const baseTree = git(contributorRoot, "rev-parse", "HEAD^{tree}");
	writeFileSync(join(contributorRoot, "tracked.txt"), "workspace candidate\n");
	const workspace = new CandidateViewRegistry().create({ contributorRoot });
	try {
		assert.throws(
			() => new CandidateViewRegistry().restoreProjectionFromNative("workspace-as-staged", contributorRoot, {
				baseTree,
				currentCandidateTree: workspace.candidateTree,
				paths: ["tracked.txt"],
				intendedUntracked: [],
				projection: "staged",
			}),
			(error: unknown) => error instanceof CandidateViewError && error.reason === "projection-kind-drift",
		);
	} finally {
		workspace.cleanup();
	}
});

test("native projections recover a committed range base from its frozen tree", (t) => {
	const contributorRoot = repository(t);
	const baseCommit = git(contributorRoot, "rev-parse", "HEAD");
	const baseTree = git(contributorRoot, "rev-parse", "HEAD^{tree}");
	writeFileSync(join(contributorRoot, "tracked.txt"), "committed candidate\n");
	git(contributorRoot, "add", "tracked.txt");
	git(contributorRoot, "-c", "user.name=Candidate Test", "-c", "user.email=candidate@example.invalid", "commit", "-m", "candidate");
	const candidateTree = git(contributorRoot, "rev-parse", "HEAD^{tree}");
	const registry = new CandidateViewRegistry();
	registry.restoreProjectionFromNative("committed-projection", contributorRoot, {
		baseTree,
		currentCandidateTree: candidateTree,
		paths: ["tracked.txt"],
		intendedUntracked: [],
		// A committed range: HEAD moved past base with no dirty overlay.
		projection: "staged",
	});
	const projection = registry.resolveProjection("committed-projection", contributorRoot);
	assert.equal(projection.baseCommit, baseCommit);
	assert.equal(projection.committedOnly, true);
});

test("provider-owned tree remains the exact base across reuse, correction and native dispatch restoration", (t) => {
	const contributorRoot = repository(t);
	const baseTree = git(contributorRoot, "rev-parse", "HEAD^{tree}");
	writeFileSync(join(contributorRoot, "tracked.txt"), "tree-backed candidate\n");
	git(contributorRoot, "add", "tracked.txt");
	git(contributorRoot, "-c", "user.name=Candidate Test", "-c", "user.email=candidate@example.invalid", "commit", "-m", "candidate");
	const head = git(contributorRoot, "rev-parse", "HEAD");
	const candidateTree = git(contributorRoot, "rev-parse", "HEAD^{tree}");
	const registry = new CandidateViewRegistry();
	const first = registry.createOrReuse({ contributorRoot, providerBaseTree: baseTree, committedOnly: true, replayKey: "provider-tree" });
	try {
		const reused = registry.createOrReuse({ contributorRoot, providerBaseTree: baseTree, committedOnly: true, replayKey: "provider-tree" });
		assert.equal(reused.token, first.token);
		assert.equal(first.baseTree, baseTree);
		assert.equal(first.baseCommit, head, "HEAD anchors the worktree, not the diff base");
		registry.retain(first.token, "tree-lineage");
		const corrected = registry.createCorrected("tree-lineage", contributorRoot, "tree-correction");
		assert.equal(corrected.baseTree, baseTree);
		registry.promoteCorrected("tree-lineage", corrected.token, contributorRoot);
		assert.equal(registry.resolveProjection("tree-lineage", contributorRoot).providerBaseTree, baseTree);
		const restored = new CandidateViewRegistry();
		try {
			restored.restoreCurrentForDispatchFromNative("restored-tree", contributorRoot, { baseTree, currentCandidateTree: candidateTree, paths: ["tracked.txt"], intendedUntracked: [], projection: "staged" }, ["review-reliability"], baseTree);
			const view = restored.resolveCurrentForLens("review-reliability", contributorRoot);
			assert.equal(view.baseTree, baseTree);
			assert.equal(restored.resolveProjection("restored-tree", contributorRoot).providerBaseTree, baseTree);
		} finally { restored.cleanupAll(); }
		const finalized = new CandidateViewRegistry();
		try {
			const view = finalized.restoreForFinalizeFromNative("finalized-tree", contributorRoot, { baseTree, currentCandidateTree: candidateTree, paths: ["tracked.txt"], intendedUntracked: [], projection: "staged" }, baseTree);
			assert.equal(view.baseTree, baseTree);
			assert.equal(finalized.resolveProjection("finalized-tree", contributorRoot).providerBaseTree, baseTree);
		} finally { finalized.cleanupAll(); }
	} finally { registry.cleanupAll(); }
});

test("provider tree materialization and restoration reject wrong objects and mismatched frozen bases", (t) => {
	const contributorRoot = repository(t);
	const head = git(contributorRoot, "rev-parse", "HEAD");
	const baseTree = git(contributorRoot, "rev-parse", "HEAD^{tree}");
	assert.throws(() => new CandidateViewRegistry().create({ contributorRoot, providerBaseTree: head, committedOnly: true }), (error: unknown) => error instanceof CandidateViewError && error.reason === "provider-base-tree-invalid");
	assert.throws(() => new CandidateViewRegistry().create({ contributorRoot, baseRef: head, providerBaseTree: baseTree, committedOnly: true }), (error: unknown) => error instanceof CandidateViewError && error.reason === "provider-base-tree-invalid");
	const registry = new CandidateViewRegistry();
	assert.throws(() => registry.restoreProjectionFromNative("wrong-tree", contributorRoot, { baseTree, currentCandidateTree: baseTree, paths: [], intendedUntracked: [], projection: "workspace" }, head), (error: unknown) => error instanceof CandidateViewError && error.reason === "provider-base-tree-invalid");
});

test("fresh registries restore only one exact authoritative reviewing candidate and reject zero or multiple matches", (t) => {
	const contributorRoot = repository(t);
	writeFileSync(join(contributorRoot, "tracked.txt"), "reviewing\n");
	const source = new CandidateViewRegistry();
	const frozen = source.create({ contributorRoot });
	const state = {
		lineageId: "reloaded-current",
		contributorRoot,
		baseCommit: frozen.baseCommit,
		baseTree: frozen.baseTree,
		candidateTree: frozen.candidateTree,
		paths: frozen.paths,
		modes: frozen.modes,
		deletedPaths: frozen.deletedPaths,
		selectedLenses: ["review-reliability"],
	};
	const restored = new CandidateViewRegistry();
	try {
		restored.restoreCurrentFromAuthoritativeReviewingStates(contributorRoot, [state]);
		const dispatch = { agent: "review-reliability", task: "review", mode: "task" };
		injectReviewCandidateView(dispatch, restored);
		assert.match(dispatch.task, /Controller-owned review lineage: `reloaded-current`/);
		assert.throws(() => restored.resolveCurrentForLens("review-risk"), (error: unknown) => error instanceof CandidateViewError && error.reason === "current-binding-lens-unselected");
		for (const candidates of [[], [state, { ...state, lineageId: "duplicate" }]]) {
			const rejected = new CandidateViewRegistry();
			let error: unknown;
			try {
				rejected.restoreCurrentFromAuthoritativeReviewingStates(contributorRoot, candidates);
			} catch (value) {
				error = value;
			}
			assert.ok(error instanceof CandidateViewError);
			assert.match(error.reason, /authoritative-current-match-(missing|ambiguous)/);
		}
	} finally {
		source.cleanup(frozen.token);
		const resolved = restored.resolveCurrentForLens("review-reliability");
		restored.cleanup(resolved.token);
	}
});

interface CandidateViewRegistryInternals {
	records: Map<string, unknown>;
	bindRecord: (token: string, lineageId: string, selectedLenses: readonly unknown[]) => unknown;
}

function bindingFailureRegistry(t: test.TestContext): { registry: CandidateViewRegistry; materializedRoot: () => string | undefined; internals: CandidateViewRegistryInternals } {
	let root: string | undefined;
	const registry = new CandidateViewRegistry((file, arguments_, options) => {
		root = candidateRoot(arguments_) ?? root;
		return execFileSync(file, arguments_, options);
	});
	t.after(() => registry.cleanupAll());
	return { registry, materializedRoot: () => root, internals: registry as unknown as CandidateViewRegistryInternals };
}

test("failed authoritative restores remove the inserted registry record and readonly worktree", (t) => {
	const contributorRoot = repository(t);
	writeFileSync(join(contributorRoot, "tracked.txt"), "reviewing\n");
	const source = new CandidateViewRegistry();
	const frozen = source.create({ contributorRoot });
	const state = {
		lineageId: "restore-bind-failure",
		contributorRoot,
		baseCommit: frozen.baseCommit,
		baseTree: frozen.baseTree,
		candidateTree: frozen.candidateTree,
		paths: frozen.paths,
		modes: frozen.modes,
		deletedPaths: frozen.deletedPaths,
		selectedLenses: ["review-reliability"],
	};
	const { registry, materializedRoot, internals } = bindingFailureRegistry(t);
	const originalBindRecord = internals.bindRecord;
	internals.bindRecord = (token) => {
		assert.equal(internals.records.has(token), true, "the failure must occur after insertion");
		throw new CandidateViewError("test-only bind failure");
	};
	try {
		assert.throws(
			() => registry.restoreCurrentFromAuthoritativeReviewingStates(contributorRoot, [state]),
			CandidateViewError,
		);
	} finally {
		internals.bindRecord = originalBindRecord;
		source.cleanup(frozen.token);
	}
	assert.equal(internals.records.size, 0);
	assert.ok(materializedRoot(), "the restore must have created a candidate worktree");
	assert.equal(existsSync(materializedRoot()!), false);
});

test("failed finalize restores remove the inserted registry record and readonly worktree", (t) => {
	const contributorRoot = repository(t);
	writeFileSync(join(contributorRoot, "tracked.txt"), "candidate\n");
	const source = new CandidateViewRegistry();
	const frozen = source.create({ contributorRoot });
	const { registry, materializedRoot, internals } = bindingFailureRegistry(t);
	const originalBindRecord = internals.bindRecord;
	internals.bindRecord = (token) => {
		assert.equal(internals.records.has(token), true, "the failure must occur after insertion");
		throw new CandidateViewError("test-only bind failure");
	};
	try {
		assert.throws(
			() => registry.restoreForFinalizeFromNative("finalize-bind-failure", contributorRoot, {
				baseTree: frozen.baseTree,
				currentCandidateTree: frozen.candidateTree,
				paths: frozen.paths,
				intendedUntracked: [],
				projection: "workspace",
			}),
			CandidateViewError,
		);
	} finally {
		internals.bindRecord = originalBindRecord;
		source.cleanup(frozen.token);
	}
	assert.equal(internals.records.size, 0);
	assert.ok(materializedRoot(), "the restore must have created a candidate worktree");
	assert.equal(existsSync(materializedRoot()!), false);
});

function materializationFailureRegistry(t: test.TestContext, failureAt: number): { registry: CandidateViewRegistry; roots: () => readonly string[]; removalAttempts: (root: string) => number; internals: CandidateViewRegistryInternals } {
	const roots: string[] = [];
	const removalAttempts = new Map<string, number>();
	let materializations = 0;
	let failPending = true;
	observeCandidateRemoval(t, { after: (root) => removalAttempts.set(root, (removalAttempts.get(root) ?? 0) + 1) });
	const registry = new CandidateViewRegistry((file, arguments_, options) => {
		const root = candidateRoot(arguments_);
		if (root !== undefined) {
			roots.push(root);
			materializations += 1;
		}
		if (failPending && materializations === failureAt && options.cwd === roots.at(-1) && arguments_[0] === "read-tree") {
			failPending = false;
			throw Object.assign(new Error("test-only materialization failure"), { status: 1 });
		}
		return execFileSync(file, arguments_, options);
	});
	t.after(() => registry.cleanupAll());
	return { registry, roots: () => roots, removalAttempts: (root) => removalAttempts.get(root) ?? 0, internals: registry as unknown as CandidateViewRegistryInternals };
}

test("finalize restore removes a registered projection when its first materialization fails and retries cleanly", (t) => {
	const contributorRoot = repository(t);
	writeFileSync(join(contributorRoot, "tracked.txt"), "candidate\n");
	const source = new CandidateViewRegistry();
	const frozen = source.create({ contributorRoot });
	const lineageId = "finalize-materialization-failure";
	const descriptor = {
		baseTree: frozen.baseTree,
		currentCandidateTree: frozen.candidateTree,
		paths: frozen.paths,
		intendedUntracked: [],
		projection: "workspace" as const,
	};
	const baselineWorktrees = git(contributorRoot, "worktree", "list", "--porcelain");
	const { registry, roots, internals } = materializationFailureRegistry(t, 1);
	try {
		assert.throws(() => registry.restoreForFinalizeFromNative(lineageId, contributorRoot, descriptor), CandidateViewError);
		assert.equal(registry.hasProjection(lineageId, contributorRoot), false);
		assert.equal(internals.records.size, 0);
		assert.equal(git(contributorRoot, "worktree", "list", "--porcelain"), baselineWorktrees);
		assert.equal(existsSync(roots()[0]!), false);

		const restored = registry.restoreForFinalizeFromNative(lineageId, contributorRoot, descriptor);
		assert.equal(registry.resolveForFinalize(lineageId, contributorRoot).token, restored.token);
		registry.cleanup(restored.token);
	} finally {
		source.cleanup(frozen.token);
	}
});

test("finalize restore does not re-remove its first fallback record when the empty-untracked retry materialization fails", (t) => {
	const contributorRoot = repository(t);
	writeFileSync(join(contributorRoot, "tracked.txt"), "candidate\n");
	writeFileSync(join(contributorRoot, "excluded.txt"), "excluded\n");
	const source = new CandidateViewRegistry();
	const frozen = source.create({ contributorRoot, intendedUntracked: [] });
	const lineageId = "finalize-fallback-materialization-failure";
	const descriptor = {
		baseTree: frozen.baseTree,
		currentCandidateTree: frozen.candidateTree,
		paths: frozen.paths,
		intendedUntracked: [],
		projection: "workspace" as const,
	};
	const baselineWorktrees = git(contributorRoot, "worktree", "list", "--porcelain");
	const { registry, roots, removalAttempts, internals } = materializationFailureRegistry(t, 2);
	try {
		assert.throws(() => registry.restoreForFinalizeFromNative(lineageId, contributorRoot, descriptor), CandidateViewError);
		assert.equal(removalAttempts(roots()[0]!), 1, "the first mismatched record must receive exactly one physical worktree removal");
		assert.equal(registry.hasProjection(lineageId, contributorRoot), false);
		assert.equal(internals.records.size, 0);
		assert.equal(git(contributorRoot, "worktree", "list", "--porcelain"), baselineWorktrees);
		assert.equal(existsSync(roots()[0]!), false);
		assert.equal(existsSync(roots()[1]!), false);

		const restored = registry.restoreForFinalizeFromNative(lineageId, contributorRoot, descriptor);
		assert.equal(registry.resolveForFinalize(lineageId, contributorRoot).token, restored.token);
		registry.cleanup(restored.token);
	} finally {
		source.cleanup(frozen.token);
	}
});

test("dispatch restore removes a registered projection when materialization fails and records the hydration failure before retrying", (t) => {
	const contributorRoot = repository(t);
	writeFileSync(join(contributorRoot, "tracked.txt"), "candidate\n");
	const source = new CandidateViewRegistry();
	const frozen = source.create({ contributorRoot });
	const lineageId = "dispatch-materialization-failure";
	const descriptor = {
		baseTree: frozen.baseTree,
		currentCandidateTree: frozen.candidateTree,
		paths: frozen.paths,
		intendedUntracked: [],
		projection: "workspace" as const,
	};
	const baselineWorktrees = git(contributorRoot, "worktree", "list", "--porcelain");
	const { registry, roots, internals } = materializationFailureRegistry(t, 1);
	try {
		let failure: unknown;
		try {
			registry.restoreCurrentForDispatchFromNative(lineageId, contributorRoot, descriptor, ["review-reliability"]);
		} catch (error) {
			failure = error;
		}
		assert.ok(failure instanceof CandidateViewError);
		assert.equal(registry.hasProjection(lineageId, contributorRoot), false);
		assert.equal(registry.hasCurrentBinding(contributorRoot), false);
		assert.equal(internals.records.size, 0);
		assert.equal(git(contributorRoot, "worktree", "list", "--porcelain"), baselineWorktrees);
		assert.equal(existsSync(roots()[0]!), false);
		assert.deepEqual(registry.lastDispatchHydrationFailure(contributorRoot), {
			lineageId,
			reason: failure.reason,
			message: failure.message,
		});

		registry.restoreCurrentForDispatchFromNative(lineageId, contributorRoot, descriptor, ["review-reliability"]);
		const restored = registry.resolveCurrentForLens("review-reliability", contributorRoot);
		assert.equal(registry.lastDispatchHydrationFailure(contributorRoot), undefined);
		registry.cleanup(restored.token);
	} finally {
		source.cleanup(frozen.token);
	}
});

test("candidate root resolution drift is exposed as a typed candidate-view error", () => {
	const missingRoot = join(tmpdir(), `gentle-pi-missing-root-${process.pid}-${Date.now()}`);
	assert.throws(
		() => new CandidateViewRegistry().hasCurrentBinding(missingRoot),
		(error: unknown) => error instanceof CandidateViewError && error.reason === "contributor-root-unresolvable",
	);
});

test("live candidate drift blocks dispatch before candidate text can be injected", (t) => {
	const contributorRoot = repository(t);
	writeFileSync(join(contributorRoot, "tracked.txt"), "reviewed\n");
	const registry = new CandidateViewRegistry();
	const view = registry.create({ contributorRoot });
	registry.bindCurrent({ token: view.token, lineageId: "drifted", selectedLenses: ["review-reliability"] });
	try {
		writeFileSync(join(contributorRoot, "tracked.txt"), "drifted\n");
		const input = { agent: "review-reliability", task: "review", mode: "task" };
		let error: unknown;
		try {
			injectReviewCandidateView(input, registry);
		} catch (value) {
			error = value;
		}
		assert.ok(error instanceof CandidateViewError);
		assert.equal(error.reason, "current-binding-live-candidate-drift");
		assert.equal(input.task, "review");
	} finally {
		registry.cleanup(view.token);
	}
});

// --- Phase 3: field-wise changed-path manifest binding -----------------------
//
// The sorted-path-set check these tests replace could not see a mode-only or a
// type change: a file turning executable between START and dispatch produced an
// identical path set, so the candidate Pi materialized could diverge from the
// provider's frozen one and the comparison still passed. `--name-status` never
// carried old_mode, which is why the manifest needs its own derivation.

function treeOf(cwd: string): string {
	git(cwd, "add", "-A");
	return git(cwd, "write-tree");
}

function baseTreeOf(cwd: string): string {
	return git(cwd, "rev-parse", "HEAD^{tree}");
}

test("deriveChangedPathManifest reports old and new mode, and flags a mode-only change", (t) => {
	const cwd = repository(t);
	chmodSync(join(cwd, "tracked.txt"), 0o755);
	const candidate = treeOf(cwd);

	const manifest = deriveChangedPathManifest(cwd, baseTreeOf(cwd), candidate);

	assert.deepEqual(manifest, [{
		path: "tracked.txt",
		status: "M",
		oldMode: "100644",
		newMode: "100755",
		deleted: false,
		typeChanged: false,
		modeOnly: true,
	}]);
});

test("deriveChangedPathManifest distinguishes content change from mode-only", (t) => {
	const cwd = repository(t);
	writeFileSync(join(cwd, "tracked.txt"), "changed\n");
	const manifest = deriveChangedPathManifest(cwd, baseTreeOf(cwd), treeOf(cwd));

	assert.equal(manifest.length, 1);
	assert.equal(manifest[0]?.modeOnly, false);
	assert.equal(manifest[0]?.oldMode, "100644");
	assert.equal(manifest[0]?.newMode, "100644");
});

test("deriveChangedPathManifest marks an added path and a deleted path", (t) => {
	const cwd = repository(t);
	writeFileSync(join(cwd, "added.txt"), "new\n");
	rmSync(join(cwd, "tracked.txt"));
	const manifest = deriveChangedPathManifest(cwd, baseTreeOf(cwd), treeOf(cwd));

	const byPath = new Map(manifest.map((entry) => [entry.path, entry]));
	assert.equal(byPath.get("added.txt")?.status, "A");
	assert.equal(byPath.get("added.txt")?.deleted, false);
	assert.equal(byPath.get("tracked.txt")?.status, "D");
	assert.equal(byPath.get("tracked.txt")?.deleted, true);
});

test("a mode-only divergence is rejected even though the sorted path set matches", (t) => {
	const cwd = repository(t);
	chmodSync(join(cwd, "tracked.txt"), 0o755);
	const candidate = treeOf(cwd);
	const base = baseTreeOf(cwd);

	// The provider froze the path as non-executable; Git now reports 100755.
	// The old check compared only sorted paths and would accept this.
	assert.throws(
		() => new CandidateViewRegistry().restoreProjectionFromNative("review-mode-drift", cwd, {
			baseTree: base,
			currentCandidateTree: candidate,
			paths: ["tracked.txt"],
			intendedUntracked: [],
			projection: "workspace",
			manifest: [{ path: "tracked.txt", status: "M", oldMode: "100644", newMode: "100644", deleted: false, typeChanged: false, modeOnly: false }],
		}),
		(error: unknown) => error instanceof CandidateViewError && error.reason === "manifest-mode-drift",
	);
});

test("a manifest whose path set differs from Git content is rejected as path-set drift", (t) => {
	const cwd = repository(t);
	writeFileSync(join(cwd, "tracked.txt"), "changed\n");
	const candidate = treeOf(cwd);
	const base = baseTreeOf(cwd);

	assert.throws(
		() => new CandidateViewRegistry().restoreProjectionFromNative("review-path-drift", cwd, {
			baseTree: base,
			currentCandidateTree: candidate,
			paths: ["tracked.txt", "ghost.txt"],
			intendedUntracked: [],
			projection: "workspace",
			manifest: [
				{ path: "ghost.txt", status: "M", oldMode: "100644", newMode: "100644", deleted: false, typeChanged: false, modeOnly: false },
				{ path: "tracked.txt", status: "M", oldMode: "100644", newMode: "100644", deleted: false, typeChanged: false, modeOnly: false },
			],
		}),
		(error: unknown) => error instanceof CandidateViewError && error.reason === "manifest-path-set-drift",
	);
});

test("a manifest whose status disagrees with Git is rejected as status drift", (t) => {
	const cwd = repository(t);
	writeFileSync(join(cwd, "tracked.txt"), "changed\n");
	const candidate = treeOf(cwd);
	const base = baseTreeOf(cwd);

	assert.throws(
		() => new CandidateViewRegistry().restoreProjectionFromNative("review-status-drift", cwd, {
			baseTree: base,
			currentCandidateTree: candidate,
			paths: ["tracked.txt"],
			intendedUntracked: [],
			projection: "workspace",
			manifest: [{ path: "tracked.txt", status: "A", oldMode: "100644", newMode: "100644", deleted: false, typeChanged: false, modeOnly: false }],
		}),
		(error: unknown) => error instanceof CandidateViewError && error.reason === "manifest-status-drift",
	);
});

test("intended-untracked outside the manifest path set is rejected as a subset violation", (t) => {
	const cwd = repository(t);
	writeFileSync(join(cwd, "tracked.txt"), "changed\n");
	const candidate = treeOf(cwd);
	const base = baseTreeOf(cwd);

	// intended_untracked is provider-only knowledge no Git command reproduces,
	// so it is checked structurally as a subset rather than compared field-wise.
	// That is a deliberate, documented deviation from the spec's field list.
	assert.throws(
		() => new CandidateViewRegistry().restoreProjectionFromNative("review-untracked-drift", cwd, {
			baseTree: base,
			currentCandidateTree: candidate,
			paths: ["tracked.txt"],
			intendedUntracked: ["not-in-manifest.txt"],
			projection: "workspace",
			manifest: [{ path: "tracked.txt", status: "M", oldMode: "100644", newMode: "100644", deleted: false, typeChanged: false, modeOnly: false }],
		}),
		(error: unknown) => error instanceof CandidateViewError,
	);
});

test("a manifest that disagrees with the descriptor's own paths is rejected as input divergence", (t) => {
	const cwd = repository(t);
	writeFileSync(join(cwd, "tracked.txt"), "changed\n");
	const candidate = treeOf(cwd);
	const base = baseTreeOf(cwd);

	assert.throws(
		() => new CandidateViewRegistry().restoreProjectionFromNative("review-input-drift", cwd, {
			baseTree: base,
			currentCandidateTree: candidate,
			paths: ["tracked.txt"],
			intendedUntracked: [],
			projection: "workspace",
			manifest: [{ path: "other.txt", status: "M", oldMode: "100644", newMode: "100644", deleted: false, typeChanged: false, modeOnly: false }],
		}),
		(error: unknown) => error instanceof CandidateViewError && error.reason === "manifest-input-divergence",
	);
});

test("a manifest matching Git field-wise restores the projection", (t) => {
	const cwd = repository(t);
	writeFileSync(join(cwd, "tracked.txt"), "changed\n");
	const candidate = treeOf(cwd);
	const base = baseTreeOf(cwd);

	assert.doesNotThrow(() => new CandidateViewRegistry().restoreProjectionFromNative("review-manifest-ok", cwd, {
		baseTree: base,
		currentCandidateTree: candidate,
		paths: ["tracked.txt"],
		intendedUntracked: [],
		projection: "workspace",
		manifest: [{ path: "tracked.txt", status: "M", oldMode: "100644", newMode: "100644", deleted: false, typeChanged: false, modeOnly: false }],
	}));
});

test("a descriptor without a manifest keeps the legacy path-set behavior", (t) => {
	const cwd = repository(t);
	writeFileSync(join(cwd, "tracked.txt"), "changed\n");
	const candidate = treeOf(cwd);
	const base = baseTreeOf(cwd);

	// Phase 3 is additive: the manifest is optional, and its absence must not
	// change how existing callers behave.
	assert.doesNotThrow(() => new CandidateViewRegistry().restoreProjectionFromNative("review-no-manifest", cwd, {
		baseTree: base,
		currentCandidateTree: candidate,
		paths: ["tracked.txt"],
		intendedUntracked: [],
		projection: "workspace",
	}));
});

// --- 3.1 completion: manifest-subject-drift ---------------------------------
//
// The v2 artifact-subject schema (contracts/review-integration/v2/schemas/
// artifact-subject.schema.json) requires `changed_path_manifest_sha256` on
// every subject. That is the provider's own claim about what the manifest it
// handed the dispatch digests to. A manifest that does not digest to that
// claim is a self-consistency failure Pi can catch without touching Git at
// all: the descriptor disagrees with itself before any content comparison.

test("a manifest whose digest disagrees with the subject's claim is rejected as subject drift", (t) => {
	const cwd = repository(t);
	writeFileSync(join(cwd, "tracked.txt"), "changed\n");
	const candidate = treeOf(cwd);
	const base = baseTreeOf(cwd);
	const manifest = [{ path: "tracked.txt", status: "M", oldMode: "100644", newMode: "100644", deleted: false, typeChanged: false, modeOnly: false }];

	assert.throws(
		() => new CandidateViewRegistry().restoreProjectionFromNative("review-subject-drift", cwd, {
			baseTree: base,
			currentCandidateTree: candidate,
			paths: ["tracked.txt"],
			intendedUntracked: [],
			projection: "workspace",
			manifest,
			// A subject claim that cannot possibly match any real digest.
			manifestSha256: `sha256:${"0".repeat(64)}`,
		}),
		(error: unknown) => error instanceof CandidateViewError && error.reason === "manifest-subject-drift",
	);
});

test("a manifest digest matching the subject's claim restores the projection", (t) => {
	const cwd = repository(t);
	writeFileSync(join(cwd, "tracked.txt"), "changed\n");
	const candidate = treeOf(cwd);
	const base = baseTreeOf(cwd);
	const manifest = [{ path: "tracked.txt", status: "M", oldMode: "100644", newMode: "100644", deleted: false, typeChanged: false, modeOnly: false }];

	assert.doesNotThrow(() => new CandidateViewRegistry().restoreProjectionFromNative("review-subject-ok", cwd, {
		baseTree: base,
		currentCandidateTree: candidate,
		paths: ["tracked.txt"],
		intendedUntracked: [],
		projection: "workspace",
		manifest,
		manifestSha256: digestChangedPathManifest(manifest),
	}));
});

test("a descriptor without a subject digest keeps validating the manifest without a subject-drift check", (t) => {
	const cwd = repository(t);
	writeFileSync(join(cwd, "tracked.txt"), "changed\n");
	const candidate = treeOf(cwd);
	const base = baseTreeOf(cwd);
	const manifest = [{ path: "tracked.txt", status: "M", oldMode: "100644", newMode: "100644", deleted: false, typeChanged: false, modeOnly: false }];

	// `manifestSha256` is additive, mirroring `manifest` itself: its absence
	// must not change existing manifest-bound behavior.
	assert.doesNotThrow(() => new CandidateViewRegistry().restoreProjectionFromNative("review-no-subject-digest", cwd, {
		baseTree: base,
		currentCandidateTree: candidate,
		paths: ["tracked.txt"],
		intendedUntracked: [],
		projection: "workspace",
		manifest,
	}));
});

// --- 3.4 threat matrix: Git repository selection ----------------------------
//
// A manifest binding must never widen the existing root-scoping guarantee:
// a projection frozen against one contributor root stays rejected when
// resolved against a different one, exactly as it was before manifests
// existed.

test("a manifest-bound projection is rejected when resolved against a different contributor root", (t) => {
	const cwd = repository(t);
	writeFileSync(join(cwd, "tracked.txt"), "changed\n");
	const candidate = treeOf(cwd);
	const base = baseTreeOf(cwd);
	const manifest = [{ path: "tracked.txt", status: "M", oldMode: "100644", newMode: "100644", deleted: false, typeChanged: false, modeOnly: false }];
	const registry = new CandidateViewRegistry();
	registry.restoreProjectionFromNative("review-root-scope", cwd, {
		baseTree: base,
		currentCandidateTree: candidate,
		paths: ["tracked.txt"],
		intendedUntracked: [],
		projection: "workspace",
		manifest,
	});

	const otherRoot = repository(t);
	assert.throws(
		() => registry.resolveProjection("review-root-scope", otherRoot),
		(error: unknown) => error instanceof CandidateViewError && /different contributor root/.test(error.message),
	);
	// The root guard still resolves correctly against the true root.
	assert.equal(registry.resolveProjection("review-root-scope", cwd).candidateTree, candidate);
});

// --- 3.5 threat matrix: Commit state ----------------------------------------
//
// `projection` on the descriptor claims "staged" (a committed range) or
// "workspace" (dirty-inclusive). `restoreProjectionFromNative` independently
// derives `committedOnly` from the descriptor's own base/candidate
// relationship to HEAD; the claimed label must agree with that derivation, or
// the request is rejected rather than silently trusting — or silently
// overriding — a mislabeled projection kind.

test("a projection labeled workspace but derived as a genuinely committed range is rejected as a projection-kind mismatch", (t) => {
	const cwd = repository(t);
	const baseTree = baseTreeOf(cwd);
	writeFileSync(join(cwd, "tracked.txt"), "committed candidate\n");
	git(cwd, "add", "tracked.txt");
	git(cwd, "-c", "user.name=Candidate Test", "-c", "user.email=candidate@example.invalid", "commit", "-m", "candidate");
	const candidateTree = git(cwd, "rev-parse", "HEAD^{tree}");

	assert.throws(
		() => new CandidateViewRegistry().restoreProjectionFromNative("review-projection-kind-drift", cwd, {
			baseTree,
			currentCandidateTree: candidateTree,
			paths: ["tracked.txt"],
			intendedUntracked: [],
			// Git facts derive committedOnly=true (HEAD moved past base with no
			// dirty overlay), but the descriptor mislabels it as a workspace
			// snapshot.
			projection: "workspace",
		}),
		(error: unknown) => error instanceof CandidateViewError && error.reason === "projection-kind-drift",
	);
});

test("candidate view treats an unborn staged repository base as Git's empty tree without needing HEAD^{commit}", (t) => {
	const contributorRoot = unbornRepository(t);
	const view = createCandidateView({ contributorRoot });
	try {
		const emptyTree = emptyTreeOf(contributorRoot);
		assert.equal(view.baseTree, emptyTree);
		assert.equal(view.baseCommit, "HEAD");
		assert.equal(view.committedOnly, false);
		assert.notEqual(view.candidateTree, emptyTree);
		assert.deepEqual(view.paths, ["staged.txt"]);
		assert.deepEqual(view.deletedPaths, []);
	} finally {
		view.cleanup();
	}
});

test("candidate view of an unborn repository with no content yields an empty candidate scope instead of a misleading base-ref failure", (t) => {
	const contributorRoot = unbornRepository(t, false);
	const view = createCandidateView({ contributorRoot });
	try {
		const emptyTree = emptyTreeOf(contributorRoot);
		assert.equal(view.baseTree, emptyTree);
		assert.equal(view.candidateTree, emptyTree);
		assert.equal(view.baseCommit, "HEAD");
		assert.deepEqual(view.paths, []);
		assert.deepEqual(view.deletedPaths, []);
	} finally {
		view.cleanup();
	}
});

test("candidate view materializes an unborn staged repository without mutating the contributor index or creating a phantom commit", (t) => {
	const contributorRoot = unbornRepository(t);
	const indexBefore = readFileSync(join(contributorRoot, ".git", "index"));
	const view = createCandidateView({ contributorRoot });
	try {
		// No phantom commit: HEAD stays unborn and no refs exist.
		assert.throws(() => git(contributorRoot, "rev-parse", "--verify", "HEAD"), /fatal/i);
		assert.equal(git(contributorRoot, "rev-list", "--all").length, 0);
		// Contributor's real index is untouched; materialization uses a private index file.
		assert.deepEqual(readFileSync(join(contributorRoot, ".git", "index")), indexBefore);
		// The materialized candidate carries the staged content, isolated from the contributor tree.
		assert.equal(readFileSync(join(view.root, "staged.txt"), "utf8"), "first staged\n");
		assert.deepEqual(view.paths, ["staged.txt"]);
	} finally {
		view.cleanup();
	}
	// The view never registered anything in the source; no commit or ref appeared.
	assert.equal(existsSync(join(contributorRoot, ".git", "worktrees")), false);
	assert.equal(git(contributorRoot, "for-each-ref"), "");
	assert.equal(git(contributorRoot, "rev-list", "--all").length, 0);
});

test("candidate view fails closed for a detached HEAD pointing at a missing commit, not an unborn empty tree", (t) => {
	const contributorRoot = unbornRepository(t);
	// Detach HEAD to a non-existent object id. This is a corrupt/missing-object
	// existing HEAD state, not a valid unborn symbolic HEAD, so it must fail
	// closed rather than producing an empty-tree unborn candidate.
	writeFileSync(join(contributorRoot, ".git", "HEAD"), "0".repeat(40));
	let failure: unknown;
	try {
		createCandidateView({ contributorRoot });
	} catch (error) {
		failure = error;
	}
	assert.ok(failure instanceof CandidateViewError, "a detached missing HEAD must fail closed");
	assert.notEqual((failure as CandidateViewError).reason, undefined);
	assert.ok((failure as CandidateViewError).reason !== "base-ref-moved");
});

test("candidate view fails closed when symbolic HEAD target ref exists but points to a missing object, not unborn", (t) => {
	const contributorRoot = repository(t);
	// Break the main ref: it exists (show-ref --exists returns 0) but points to
	// a missing object. This is a broken symbolic HEAD, not a valid unborn repo.
	writeFileSync(join(contributorRoot, ".git", "refs", "heads", "main"), `${"0".repeat(40)}\n`);
	let failure: unknown;
	try {
		createCandidateView({ contributorRoot });
	} catch (error) {
		failure = error;
	}
	assert.ok(failure instanceof CandidateViewError, "a broken symbolic HEAD must fail closed, not unborn");
});

test("candidate view probe does not convert a ref-existence probe timeout into an unborn empty-tree base", (t) => {
	const contributorRoot = unbornRepository(t);
	const executor: CandidateGitExecutor = (file, args, options) => {
		if (args[0] === "rev-parse" && args.includes("--quiet")) throw Object.assign(new Error("timed out"), { code: "ETIMEDOUT", killed: true });
		return execFileSync(file, args, options);
	};
	let failure: unknown;
	try {
		new CandidateViewRegistry(executor).create({ contributorRoot });
	} catch (error) {
		failure = error;
	}
	assert.ok(failure instanceof CandidateViewError, "ref-existence probe timeout must fail closed");
	assert.equal((failure as CandidateViewError).reason, "candidate-view-timeout");
});

test("candidate view fails closed when the unborn ref probe exits with an unexpected status instead of treating it as unborn", (t) => {
	const contributorRoot = unbornRepository(t);
	// Only status 1 means "ref absent" (valid unborn). Any other nonzero status
	// (128, etc.) signals corruption or an I/O failure and must fail closed,
	// never masquerade as an unborn empty-tree base.
	const executor: CandidateGitExecutor = (file, args, options) => {
		if (args[0] === "rev-parse" && args.includes("--quiet")) throw Object.assign(new Error("fatal: probe failed"), { status: 128 });
		return execFileSync(file, args, options);
	};
	let failure: unknown;
	try {
		new CandidateViewRegistry(executor).create({ contributorRoot });
	} catch (error) {
		failure = error;
	}
	assert.ok(failure instanceof CandidateViewError, "an unexpected unborn probe status must fail closed, not unborn");
	assert.equal((failure as CandidateViewError).reason, "candidate-view-git-failure");
});

test("candidate view treats an unborn sha256 repository base as the repository-native sha256 empty tree", (t) => {
	const contributorRoot = mkdtempSync(join(tmpdir(), "gentle-pi-candidate-view-unborn-sha256-"));
	t.after(() => rmSync(contributorRoot, { recursive: true, force: true }));
	try {
		git(contributorRoot, "init", "--object-format=sha256", "-b", "main");
	} catch {
		t.skip("installed git does not support `git init --object-format=sha256`");
		return;
	}
	git(contributorRoot, "config", "user.name", "Candidate Test");
	git(contributorRoot, "config", "user.email", "candidate@example.invalid");
	writeFileSync(join(contributorRoot, "staged.txt"), "first staged\n");
	git(contributorRoot, "add", "staged.txt");
	const view = createCandidateView({ contributorRoot });
	try {
		const emptyTree = emptyTreeOf(contributorRoot);
		assert.equal(emptyTree.length, 64, "a sha256 repository must derive a 64-hex empty tree, not the hardcoded SHA-1 id");
		assert.equal(view.baseTree, emptyTree);
		assert.equal(view.baseCommit, "HEAD");
		assert.equal(view.committedOnly, false);
		assert.notEqual(view.candidateTree, emptyTree);
		assert.deepEqual(view.paths, ["staged.txt"]);
		assert.deepEqual(view.deletedPaths, []);
	} finally {
		view.cleanup();
	}
});

test("candidate view clone failure propagates a sanitized git-failure and creates nothing in the source", (t) => {
	const contributorRoot = unbornRepository(t);
	const calls: string[][] = [];
	const executor: CandidateGitExecutor = (file, args, options) => {
		calls.push([...args]);
		if (candidateRoot(args) !== undefined) throw Object.assign(new Error("genuine failure"), { status: 128, stderr: Buffer.from(`fatal: could not read ${realpathSync(contributorRoot)}\n`) });
		return execFileSync(file, args, options);
	};
	let failure: unknown;
	try { new CandidateViewRegistry(executor).create({ contributorRoot }); } catch (error) { failure = error; }
	assert.ok(failure instanceof CandidateViewError, "a clone failure must propagate");
	assert.equal((failure as CandidateViewError).reason, "candidate-view-git-failure");
	const diagnostics = (failure as CandidateViewError).diagnostics as { git_subcommand?: string; stderr?: string };
	assert.equal(diagnostics.git_subcommand, "clone");
	assert.equal(diagnostics.stderr, "fatal: could not read <candidate-view>");
	assert.ok(!calls.some((args) => args[0] === "commit-tree" || (args[0] === "worktree" && args[1] === "add")), "materialization never creates a commit or a worktree");
	assert.equal(existsSync(join(contributorRoot, ".git", "worktrees")), false);
	assert.equal(git(contributorRoot, "rev-list", "--all").length, 0);
});

test("candidate view removes a partially materialized unborn view when a later step fails", (t) => {
	const contributorRoot = unbornRepository(t);
	// The clone exists when read-tree fails inside it; the cleanup boundary must remove it.
	let root = "";
	const executor: CandidateGitExecutor = (file, args, options) => {
		root = candidateRoot(args) ?? root;
		if (args[0] === "read-tree" && options.cwd === root) throw Object.assign(new Error("read-tree failed"), { status: 1 });
		return execFileSync(file, args, options);
	};
	let failure: unknown;
	try { new CandidateViewRegistry(executor).create({ contributorRoot }); } catch (error) { failure = error; }
	assert.ok(failure instanceof CandidateViewError, "the read-tree failure must propagate");
	assert.equal((failure as CandidateViewError).reason, "candidate-view-git-failure");
	assert.notEqual(root, "");
	assert.equal(existsSync(join(contributorRoot, ".git", "worktrees")), false);
	// No candidate directory remains under the candidate-view parent.
	const parent = join(realpathSync(git(contributorRoot, "rev-parse", "--path-format=absolute", "--git-common-dir")), "gentle-ai", "candidate-views");
	const leftover = existsSync(parent) ? readdirSync(parent).filter((entry) => lstatSync(join(parent, entry)).isDirectory()) : [];
	assert.deepEqual(leftover, [], "no candidate directory remains after a partial unborn fallback failure");
});

function stagedFinalizeDescriptor(cwd: string, path: string, content: string): NativeCandidateProjectionDescriptor {
	writeFileSync(join(cwd, path), content);
	git(cwd, "add", path);
	const baseTree = git(cwd, "rev-parse", "HEAD^{tree}");
	const currentCandidateTree = git(cwd, "write-tree");
	return { baseTree, currentCandidateTree, paths: [path], intendedUntracked: [], projection: "staged" };
}

function candidateViewWorktreeCount(cwd: string): number {
	// Views are isolated clones under the candidate-views parent; none is ever a registered worktree.
	assert.equal(git(cwd, "worktree", "list").includes("candidate-views"), false);
	const parent = join(cwd, ".git", "gentle-ai", "candidate-views");
	return existsSync(parent) ? readdirSync(parent).filter((name) => lstatSync(join(parent, name)).isDirectory()).length : 0;
}

test("gentle-pi#185: a forecast-restored FINALIZE worktree does not leak across the next restore for the same lineage", (t) => {
	// gentle-pi#185: `restoreForFinalizeFromNative` materializes a real Git
	// worktree to restore a lineage's FINALIZE binding from the native frozen
	// projection. A forecast-only FINALIZE after a process restart uses this
	// exact path, but its outcome is non-terminal, so `cleanupTerminal` (which
	// only fires for "approved"/"escalated") never runs for it. Before the fix,
	// `restoreForFinalizeFromNative` never cleared the stale binding it had
	// just created, so restoring the same lineage's FINALIZE binding again
	// (the lineage's later approved FINALIZE, or another restart-time
	// forecast) threw "native frozen projection is invalid or already
	// restored" from `restoreProjectionFromNative` — leaving the first
	// worktree registered forever and breaking the very finalize that should
	// have succeeded.
	const cwd = repository(t);
	const registry = new CandidateViewRegistry();
	const lineageId = "forecast-lineage-185";
	const descriptor = stagedFinalizeDescriptor(cwd, "tracked.txt", "forecast change\n");

	assert.equal(candidateViewWorktreeCount(cwd), 0, "no candidate worktree exists before any restore");

	// Reproduces the leak symptom: a forecast-only FINALIZE restore
	// materializes a worktree that is still registered with Git once the
	// (non-terminal) forecast finalize returns.
	registry.restoreForFinalizeFromNative(lineageId, cwd, descriptor);
	assert.equal(candidateViewWorktreeCount(cwd), 1, "the forecast restore leaves its worktree registered with Git after it returns");

	// A later restore for the same lineage (its approved FINALIZE, or another
	// restart-time forecast) must clean up the stale worktree and replace it
	// deterministically instead of throwing or leaking a parallel sibling.
	assert.doesNotThrow(
		() => registry.restoreForFinalizeFromNative(lineageId, cwd, descriptor),
		"restoring the same lineage's FINALIZE binding again must not fail on the stale binding it left behind",
	);
	assert.equal(candidateViewWorktreeCount(cwd), 1, "the second restore must replace the first worktree, never accumulate a parallel sibling");

	// The subsequent approved FINALIZE's terminal cleanup must still work for
	// the worktree that is actually registered after the restore.
	registry.cleanupTerminal(lineageId, "approved", cwd);
	assert.equal(candidateViewWorktreeCount(cwd), 0, "approved cleanup removes the restored worktree, leaving no candidate worktree registered");
});

test("gentle-pi#185 review correction: a restore whose materialization fails leaves the previous binding intact", (t) => {
	const cwd = repository(t);
	const lineageId = "forecast-lineage-185-rollback";
	const descriptor = stagedFinalizeDescriptor(cwd, "tracked.txt", "forecast change\n");
	let clones = 0;
	const executor: CandidateGitExecutor = (file, args, options) => {
		if (candidateRoot(args) !== undefined && ++clones === 2) throw Object.assign(new Error("simulated clone failure"), { status: 128 });
		return execFileSync(file, args, options);
	};
	const registry = new CandidateViewRegistry(executor);
	const first = registry.restoreForFinalizeFromNative(lineageId, cwd, descriptor);
	assert.equal(candidateViewWorktreeCount(cwd), 1);
	let failure: unknown;
	try { registry.restoreForFinalizeFromNative(lineageId, cwd, descriptor); } catch (error) { failure = error; }
	assert.equal((failure as CandidateViewError)?.reason, "candidate-view-git-failure", "a failed materialization must propagate, not silently succeed");
	assert.equal(candidateViewWorktreeCount(cwd), 1, "the previously registered worktree must survive the failed restore");
	assert.equal(registry.resolveForFinalize(lineageId, cwd).token, first.token, "the lineage must still resolve to its original worktree");
	registry.cleanupTerminal(lineageId, "approved", cwd);
});

test("checkout-index failure carries bounded, sanitized Git stderr without changing the message", (t) => {
	const contributorRoot = repository(t);
	const stderr = `error: unable to create file ${"deep/".repeat(300)}file.txt: Filename too long\nfatal: cannot checkout in \u0007${"X"}`;
	const executor: CandidateGitExecutor = (file, arguments_, options) => {
		if (arguments_[0] === "checkout-index") throw Object.assign(new Error("Command failed"), { status: 128, stderr: Buffer.from(`${options.cwd}\n${stderr}`) });
		return execFileSync(file, arguments_, options);
	};
	let failure: unknown;
	try {
		new CandidateViewRegistry(executor).create({ contributorRoot });
	} catch (error) {
		failure = error;
	}
	assert.ok(failure instanceof CandidateViewError);
	assert.equal(failure.reason, "candidate-view-git-failure");
	assert.equal(failure.message, "candidate-view Git command checkout-index failed; inspect the candidate state before any new START");
	const diagnostics = failure.diagnostics as { stderr?: string; category?: string; git_subcommand?: string };
	assert.equal(diagnostics.category, "git-failure");
	assert.equal(diagnostics.git_subcommand, "checkout-index");
	assert.ok(diagnostics.stderr?.startsWith("<candidate-view>\nerror: unable to create file deep/"));
	assert.ok(diagnostics.stderr.length <= 1024 + 3);
	assert.doesNotMatch(diagnostics.stderr, /\u0007/);
	assert.equal(diagnostics.stderr.includes(contributorRoot), false);
});

test("Windows candidate checkout-index enables long paths and succeeds where MAX_PATH would fail", (t) => {
	mockWindowsAcl(t);
	const calls: string[][] = [];
	const executor: CandidateGitExecutor = (file, arguments_, options) => {
		if (arguments_.includes("checkout-index")) {
			calls.push([...arguments_]);
			if (!(arguments_[0] === "-c" && arguments_[1] === "core.longpaths=true")) throw Object.assign(new Error("Command failed"), { status: 128, stderr: Buffer.from("error: unable to create file: Filename too long\n") });
		}
		return execFileSync(file, arguments_, options);
	};
	const view = new CandidateViewRegistry(executor, "win32").create({ contributorRoot: repository(t) });
	try {
		assert.ok(calls.length > 0);
		assert.deepEqual(calls[0].slice(0, 4), ["-c", "core.longpaths=true", "checkout-index", "-f"]);
	} finally {
		view.cleanup();
	}
});

test("non-Windows candidate checkout-index invocation is unchanged", (t) => {
	const calls: string[][] = [];
	const executor: CandidateGitExecutor = (file, arguments_, options) => {
		if (arguments_.includes("checkout-index")) calls.push([...arguments_]);
		return execFileSync(file, arguments_, options);
	};
	const view = new CandidateViewRegistry(executor, "linux").create({ contributorRoot: repository(t) });
	try {
		assert.ok(calls.length > 0);
		assert.deepEqual(calls[0].slice(0, 3), ["checkout-index", "-f", "--"]);
	} finally {
		view.cleanup();
	}
});
