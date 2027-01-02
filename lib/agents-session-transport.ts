import { chmod, constants, link, lstat, mkdir, open, opendir, readdir, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";

const DIR_MODE = 0o700, FILE_MODE = 0o600, MAX_RECORD_BYTES = 8192, MAX_ENTRIES = 64, MAX_SOCKET_PATH_BYTES = 100;
// Over-cap debris collection bounds: a presence directory may hold at most
// this many schema-matching records before sweeping is refused, and each
// liveness probe gets a short bounded connect attempt. A genuine flood of
// live listeners stays over the cap and keeps failing busy, unchanged.
const SWEEP_MAX_FILES = 4096, SWEEP_PROBE_TIMEOUT_MS = 1_000, SWEEP_PROBE_CONCURRENCY = 8;
const RUNTIME_TMP = "/tmp", RUNTIME_PREFIX = "gentle-pi-", RUNTIME_PARENT_FILE = "runtime-parent", RUNTIME_PARENT_LOCK_FILE = `.${RUNTIME_PARENT_FILE}.lock`, PROFILE_HASH_HEX_LENGTH = 32, MIN_PROFILE_HASH_HEX_LENGTH = 16, SOCKET_NAME_BYTES = 27, ANDROID_SYSTEM_UID = 1000;
const PIN_LOCK_STALE_MS = 5_000, PIN_LOCK_TIMEOUT_MS = 6_000, PIN_LOCK_INITIAL_DELAY_MS = 5, PIN_LOCK_MAX_DELAY_MS = 50, PIN_LOCK_RECLAIM_MAX_GENERATIONS = 16;
const PIN_LOCK_TOKEN = /^[0-9a-f]{32}$/;
const PIN_LOCK_BUSY_GUIDANCE = "runtime parent pin is busy; wait for active sessions or remove stale .runtime-parent.lock if no session is starting";
const SCRATCH_DIR = /^(?:gp|ga)[A-Za-z0-9]{6}$/;
const SESSION = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/, TOKEN = /^[A-Za-z0-9_-]{22}$/;
const PRESENCE_FILE = /^([A-Za-z0-9][A-Za-z0-9_-]{0,127})\.([A-Za-z0-9_-]{22})\.json$/;
const OPEN_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
type Code = "invalid_session" | "not_found" | "invalid_presence" | "unsafe_path" | "io_error" | "busy";

export type PresenceRecord = Readonly<{ version: 1; sessionId: string; endpoint: string; createdAt: number }>;
export type SessionPresenceCandidate = Readonly<{ sessionId: string; reachability: "unknown" }>;
export type TransportPaths = Readonly<{ root: string; presence: string; sockets: string }>;

export class SessionPresenceError extends Error {
	readonly code: Code;
	constructor(code: Code, message: string) { super(message); this.code = code; this.name = "SessionPresenceError"; }
}

function fail(code: Code, message: string): never { throw new SessionPresenceError(code, message); }
const uid = () => typeof process.getuid === "function" ? process.getuid() : undefined;
const sameUser = (stat: { uid: number }) => uid() === undefined || stat.uid === uid();
function sessionId(value: unknown): string {
	if (typeof value !== "string" || !SESSION.test(value)) fail("invalid_session", "invalid session ID");
	return value;
}
function plainRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value) && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}
function boundary(error: unknown): never {
	if (error instanceof SessionPresenceError) throw error;
	const code = error && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : undefined;
	if (code === "ENOENT") fail("not_found", "presence not found");
	if (code === "ELOOP") fail("unsafe_path", "unsafe transport path");
	fail("io_error", "transport I/O failed");
}

// The agent profile and its shared Gentle Agents parent belong to the host
// runtime. Transport may validate them but must not tighten their permissions.
async function parentDirectory(path: string) {
	try {
		const stat = await lstat(path);
		if (stat.isSymbolicLink() || !stat.isDirectory() || !sameUser(stat)) fail("unsafe_path", "unsafe transport path");
	} catch (error) { boundary(error); }
}

async function privateDirectory(path: string, create = false) {
	try {
		if (create) await mkdir(path, { mode: DIR_MODE }).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
		const stat = await lstat(path);
		if (stat.isSymbolicLink() || !stat.isDirectory() || !sameUser(stat) || (stat.mode & 0o777) !== DIR_MODE) fail("unsafe_path", "unsafe transport path");
	} catch (error) { boundary(error); }
}

type RuntimeParent = Readonly<{ mode: number; uid: number; isSymbolicLink: () => boolean; isDirectory: () => boolean }>;

export const isSafeRuntimeParent = (stat: RuntimeParent) => {
	if (stat.isSymbolicLink() || !stat.isDirectory() || (!sameUser(stat) && stat.uid !== 0)) return false;
	const mode = stat.mode & 0o7777;
	return (sameUser(stat) && (mode & 0o022) === 0) || (mode & 0o1777) === 0o1777;
};

// An ancestor of a runtime parent must not let another unprivileged user rename
// or replace components along the path: it must be a non-symlink directory owned
// by the current user or root and either non-shared-writable or sticky. On
// Android (Termux), /data and /data/data are owned by AID_SYSTEM (1000) with
// 0771 (system-group writable, non-world-writable), which apps cannot write.
export const isSafeRuntimeAncestor = (stat: RuntimeParent, platform: NodeJS.Platform = process.platform) => {
	if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
	const mode = stat.mode & 0o7777;
	if (sameUser(stat) || stat.uid === 0) return (mode & 0o022) === 0 || (mode & 0o1000) !== 0;
	if (platform === "android" && stat.uid === ANDROID_SYSTEM_UID) return (mode & 0o002) === 0 || (mode & 0o1000) !== 0;
	return false;
};

// Session scratch (extensions/session-scratch.ts) rewrites TMPDIR to a per-session
// gpXXXXXX directory (and subagent runners nest gaXXXXXX under it), which both
// splits sessions across different socket roots and eats Unix sun_path budget.
// Peel those ephemeral scratch segments back to the shared temp root above them.
function stableRuntimeParent(candidate: string): string {
	let current = resolve(candidate);
	while (SCRATCH_DIR.test(basename(current))) {
		const parent = dirname(current);
		if (parent === current || parent === "/") break;
		current = parent;
	}
	return current;
}

// Prefer /tmp so desktop sessions share one socket root regardless of per-session
// TMPDIR; fall back to TMPDIR and os.tmpdir() only when /tmp is missing or unsafe
// (e.g. Termux's foreign-owned 0771 /tmp with writable $PREFIX/tmp).
export function runtimeParentCandidates(env: Readonly<Record<string, string | undefined>> = process.env, fallback: string = tmpdir()): readonly string[] {
	const seen = new Set<string>(), candidates: string[] = [];
	for (const candidate of [RUNTIME_TMP, env.TMPDIR, fallback]) {
		if (!candidate || !isAbsolute(candidate)) continue;
		const normalized = stableRuntimeParent(candidate);
		if (seen.has(normalized)) continue;
		seen.add(normalized);
		candidates.push(normalized);
	}
	return candidates;
}

async function safeRuntimeParent(candidate: string): Promise<string | undefined> {
	if (!candidate || !isAbsolute(candidate)) return undefined;
	try {
		const shared = await realpath(candidate), sharedStat = await lstat(shared);
		if (!isSafeRuntimeParent(sharedStat)) return undefined;
		for (let current = dirname(shared), previous = shared; current !== previous; previous = current, current = dirname(current)) {
			try {
				if (!isSafeRuntimeAncestor(await lstat(current))) return undefined;
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				// Android SELinux can deny getattr on /data or /data/data while allowing
				// traversal into the app's own sandbox.
				if (process.platform === "android" && (code === "EACCES" || code === "EPERM")) continue;
				return undefined;
			}
		}
		return shared;
	} catch { return undefined; }
}

export async function selectRuntimeParent(candidates: Iterable<string> = runtimeParentCandidates()): Promise<string> {
	// macOS resolves /tmp to /private/tmp. Every candidate is validated via
	// realpath + lstat as either owner-only writable or world-writable sticky tmp,
	// with every ancestor checked against component replacement.
	for (const candidate of candidates) {
		const shared = await safeRuntimeParent(candidate);
		if (shared) return shared;
	}
	fail("unsafe_path", "unsafe transport path");
}

// Long runtime parents (such as Termux's $PREFIX/tmp) can push a full 32-char
// profile hash past the conservative 100-byte Unix sun_path bound. Truncate the
// hash only when needed, keeping at least 16 hex chars (64-bit isolation) so
// profiles do not collide; skip any parent where even 16 chars cannot fit.
export function feasibleProfileHashLength(userRoot: string): number | undefined {
	const fixedBytes = Buffer.byteLength(join(userRoot, "x", `${"x".repeat(SOCKET_NAME_BYTES - 5)}.sock`)) - 1;
	const length = Math.min(PROFILE_HASH_HEX_LENGTH, MAX_SOCKET_PATH_BYTES - fixedBytes);
	return length >= MIN_PROFILE_HASH_HEX_LENGTH ? length : undefined;
}

type SelectedRuntimeParent = Readonly<{ shared: string; userRoot: string; hashLength: number }>;
type PinFileStat = Readonly<{ dev: number; ino: number }>;
type PinnedRuntimeParentState =
	| Readonly<{ status: "missing" }>
	| Readonly<{ status: "invalid"; stat: PinFileStat }>
	| Readonly<{ status: "unreadable" }>
	| Readonly<{ status: "unsafe_profile" }>
	| Readonly<{ status: "pinned"; path: string; stat: PinFileStat }>;
type PinLockRecord = Readonly<{ version: 1; token: string; pid: number; createdAt: number }>;
type PinLockIdentity = Readonly<{ dev: number; ino: number; token: string; pid: number; createdAt: number }>;
type PinLockState =
	| Readonly<{ status: "missing" }>
	| Readonly<{ status: "unsafe" }>
	| Readonly<{ status: "ambiguous" }>
	| Readonly<{ status: "owned"; record: PinLockRecord; stat: Readonly<{ dev: number; ino: number; mtimeMs: number }> }>;

export type RuntimeParentResolutionOptions = Readonly<{
	lockStaleMs?: number;
	lockTimeoutMs?: number;
	beforeStaleLockUnlink?: () => Promise<void>;
	afterReclaimMarkerAcquire?: () => Promise<void>;
	beforePinPublish?: () => Promise<void>;
	afterInitialPinRead?: () => Promise<void>;
	openPinFile?: typeof open;
	openPinLockFile?: typeof open;
}>;

function transportRoot(agentHome: string) {
	return join(resolve(agentHome), "gentle-agents", "transport");
}

const delay = (ms: number) => new Promise<void>((resolveDelay) => setTimeout(resolveDelay, ms));

function isProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

async function matchesPinStat(pinPath: string, expected: PinFileStat): Promise<boolean> {
	try {
		const stat = await lstat(pinPath);
		return stat.dev === expected.dev && stat.ino === expected.ino;
	} catch {
		return false;
	}
}

// Read the profile's pinned runtime parent as a JSON string so paths with
// trailing whitespace or other legal POSIX characters round-trip losslessly.
// Validate home, gentle-agents, and transport without following symlinks so a
// symlinked or tampered profile directory can never redirect pin lookup.
// Distinguish profile-validation failure ("unsafe_profile"), unreadable I/O
// errors ("unreadable"), and positively invalid pin entries ("invalid") so
// callers never delete an unreadable pin or break standalone safe-/tmp callers.
async function readPinnedRuntimeParent(home: string, options?: RuntimeParentResolutionOptions): Promise<PinnedRuntimeParentState> {
	const gentleAgents = join(home, "gentle-agents");
	const root = join(gentleAgents, "transport");
	for (const parent of [home, gentleAgents]) {
		try {
			const stat = await lstat(parent);
			if (stat.isSymbolicLink() || !stat.isDirectory() || !sameUser(stat)) return { status: "unsafe_profile" };
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "ENOENT" || code === "ENOTDIR") return { status: "missing" };
			boundary(error);
		}
	}
	try {
		const rootStat = await lstat(root);
		if (rootStat.isSymbolicLink() || !rootStat.isDirectory() || !sameUser(rootStat) || (rootStat.mode & 0o777) !== DIR_MODE) {
			return { status: "unsafe_profile" };
		}
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") return { status: "missing" };
		boundary(error);
	}
	const pinPath = join(root, RUNTIME_PARENT_FILE);
	const openFile = options?.openPinFile ?? open;
	let handle: Awaited<ReturnType<typeof open>> | undefined;
	try {
		handle = await openFile(pinPath, OPEN_FLAGS);
		const stat = await handle.stat();
		const pinStat: PinFileStat = { dev: stat.dev, ino: stat.ino };
		if (!stat.isFile() || !sameUser(stat) || stat.size === 0 || stat.size > MAX_RECORD_BYTES) return { status: "invalid", stat: pinStat };
		const buffer = Buffer.alloc(MAX_RECORD_BYTES + 1), { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
		if (bytesRead === 0 || bytesRead > MAX_RECORD_BYTES) return { status: "invalid", stat: pinStat };
		let value: unknown;
		try { value = JSON.parse(buffer.subarray(0, bytesRead).toString("utf8")); } catch { return { status: "invalid", stat: pinStat }; }
		if (typeof value !== "string" || !value || !isAbsolute(value) || value.includes("\0")) return { status: "invalid", stat: pinStat };
		return { status: "pinned", path: value, stat: pinStat };
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") return { status: "missing" };
		if (code === "ELOOP" || code === "EISDIR" || code === "ENXIO" || code === "EOPNOTSUPP") {
			try {
				const entry = await lstat(pinPath);
				return { status: "invalid", stat: { dev: entry.dev, ino: entry.ino } };
			} catch (lstatError) {
				if ((lstatError as NodeJS.ErrnoException).code === "ENOENT") return { status: "missing" };
				return { status: "unreadable" };
			}
		}
		return { status: "unreadable" };
	} finally { await handle?.close().catch(() => {}); }
}

async function readPinLock(lockPath: string, openFile: typeof open = open): Promise<PinLockState> {
	let handle: Awaited<ReturnType<typeof open>> | undefined;
	try {
		handle = await openFile(lockPath, OPEN_FLAGS);
		const stat = await handle.stat();
		if (!stat.isFile() || !sameUser(stat)) return { status: "unsafe" };
		if (stat.size === 0 || stat.size > MAX_RECORD_BYTES) return { status: "ambiguous" };
		const buffer = Buffer.alloc(MAX_RECORD_BYTES + 1), { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
		if (bytesRead === 0 || bytesRead > MAX_RECORD_BYTES) return { status: "ambiguous" };
		let value: unknown;
		try { value = JSON.parse(buffer.subarray(0, bytesRead).toString("utf8")); } catch { return { status: "ambiguous" }; }
		if (!plainRecord(value)) return { status: "ambiguous" };
		const keys = Reflect.ownKeys(value);
		if (keys.length !== 4 || !["version", "token", "pid", "createdAt"].every((key) => keys.includes(key))) return { status: "ambiguous" };
		if (
			value.version !== 1
			|| typeof value.token !== "string" || !PIN_LOCK_TOKEN.test(value.token)
			|| typeof value.pid !== "number" || !Number.isSafeInteger(value.pid) || value.pid <= 0
			|| typeof value.createdAt !== "number" || !Number.isSafeInteger(value.createdAt) || value.createdAt < 0
		) return { status: "ambiguous" };
		return {
			status: "owned",
			record: { version: 1, token: value.token, pid: value.pid, createdAt: value.createdAt },
			stat: { dev: stat.dev, ino: stat.ino, mtimeMs: stat.mtimeMs },
		};
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") return { status: "missing" };
		if (code === "ELOOP" || code === "EISDIR" || code === "ENXIO" || code === "EOPNOTSUPP") return { status: "unsafe" };
		return { status: "ambiguous" };
	} finally { await handle?.close().catch(() => {}); }
}

function pinLockIdentity(owned: Extract<PinLockState, { status: "owned" }>): PinLockIdentity {
	return {
		dev: owned.stat.dev,
		ino: owned.stat.ino,
		token: owned.record.token,
		pid: owned.record.pid,
		createdAt: owned.record.createdAt,
	};
}

function matchesPinLockIdentity(state: PinLockState, expected: PinLockIdentity): boolean {
	return state.status === "owned"
		&& state.stat.dev === expected.dev
		&& state.stat.ino === expected.ino
		&& state.record.token === expected.token
		&& state.record.pid === expected.pid
		&& state.record.createdAt === expected.createdAt;
}

async function unlinkVerifiedPinLock(path: string, expected: PinLockIdentity, openFile: typeof open = open): Promise<void> {
	const current = await readPinLock(path, openFile);
	if (!matchesPinLockIdentity(current, expected)) return;
	await unlink(path).catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "ENOENT") throw error;
	});
}

// Remove the reclaimer's own marker. It carries this live PID, so no other
// starter may remove it, and leaving it behind would block every later start
// for the profile until this process exits. Verify the full record when it is
// readable; when the read is only ambiguous (a transient error such as EMFILE,
// or a damaged record), fall back to fd-free lstat dev/ino identity so the
// marker is still removed, but never unlink a path whose inode is not ours.
async function unlinkOwnReclaimMarker(path: string, expected: PinLockIdentity, openFile: typeof open): Promise<void> {
	const current = await readPinLock(path, openFile);
	const ours = current.status === "owned"
		? matchesPinLockIdentity(current, expected)
		: current.status === "ambiguous" && await matchesPinStat(path, expected);
	if (!ours) return;
	await unlink(path).catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "ENOENT") throw error;
	});
}

function reclaimMarkerPath(root: string, lock: Extract<PinLockState, { status: "owned" }>, generation: number): string {
	const base = join(
		root,
		`.${RUNTIME_PARENT_FILE}.reclaim.${lock.stat.dev.toString(36)}.${lock.stat.ino.toString(36)}.${lock.record.token}`,
	);
	return generation === 0 ? base : `${base}.${generation}`;
}

// Coordinate stale-lock unlinking through generation-chained reclaim markers
// that carry the same structured ownership record as .runtime-parent.lock.
// A live (including paused) reclaimer keeps exclusion indefinitely — markers
// are never expired by age alone. If a reclaimer crashes after publishing its
// marker and before unlinking the dead lock, a later starter verifies the
// prior reclaimer's PID is dead (ESRCH) and claims the next generation slot
// atomically via link(), then unlinks the dead lock and cleans up only exact
// verified marker identities once the dead lock is gone.
async function tryReclaimDeadLock(
	root: string,
	lockPath: string,
	existing: Extract<PinLockState, { status: "owned" }>,
	options?: RuntimeParentResolutionOptions,
): Promise<boolean> {
	await options?.beforeStaleLockUnlink?.();
	const openLockFile = options?.openPinLockFile ?? open;
	const targetLock = pinLockIdentity(existing);
	const markerToken = randomBytes(16).toString("hex");
	const markerRecord: PinLockRecord = { version: 1, token: markerToken, pid: process.pid, createdAt: Date.now() };
	const markerTempPath = join(root, `.${RUNTIME_PARENT_FILE}.reclaim.${markerToken}.tmp`);
	const deadMarkers: Array<Readonly<{ path: string; identity: PinLockIdentity }>> = [];
	let acquiredMarker: Readonly<{ path: string; identity: PinLockIdentity }> | undefined;

	try {
		await writeFile(markerTempPath, `${JSON.stringify(markerRecord)}\n`, { encoding: "utf8", mode: FILE_MODE, flag: "wx" });
		await chmod(markerTempPath, FILE_MODE);
		const tempStat = await lstat(markerTempPath);
		const ownIdentity: PinLockIdentity = {
			dev: tempStat.dev,
			ino: tempStat.ino,
			token: markerRecord.token,
			pid: markerRecord.pid,
			createdAt: markerRecord.createdAt,
		};

		for (let generation = 0; generation < PIN_LOCK_RECLAIM_MAX_GENERATIONS; generation += 1) {
			const markerPath = reclaimMarkerPath(root, existing, generation);
			try {
				await link(markerTempPath, markerPath);
				acquiredMarker = { path: markerPath, identity: ownIdentity };
				break;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
				const marker = await readPinLock(markerPath, openLockFile);
				if (marker.status === "missing") {
					if (!matchesPinLockIdentity(await readPinLock(lockPath, openLockFile), targetLock)) return true;
					return false;
				}
				if (marker.status === "unsafe") fail("unsafe_path", "unsafe transport path");
				if (marker.status === "ambiguous") return false;
				if (isProcessAlive(marker.record.pid)) return false;
				deadMarkers.push({ path: markerPath, identity: pinLockIdentity(marker) });
			}
		}
	} finally {
		await unlink(markerTempPath).catch(() => {});
	}

	if (!acquiredMarker) return false;

	let lockGone = false;
	try {
		await options?.afterReclaimMarkerAcquire?.();
		const current = await readPinLock(lockPath, openLockFile);
		if (!matchesPinLockIdentity(current, targetLock)) {
			// Only a missing lock or a provably different owner means the dead lock
			// is gone. An unreadable ("ambiguous", e.g. EIO/EMFILE) or "unsafe" lock
			// may still be the dead lock, so keep earlier dead markers and fail closed.
			lockGone = current.status === "missing" || current.status === "owned";
			return false;
		}
		await unlink(lockPath).catch((unlinkError: NodeJS.ErrnoException) => {
			if (unlinkError.code !== "ENOENT") throw unlinkError;
		});
		lockGone = true;
		return true;
	} finally {
		if (lockGone) {
			for (let index = deadMarkers.length - 1; index >= 0; index -= 1) {
				const dead = deadMarkers[index];
				await unlinkVerifiedPinLock(dead.path, dead.identity, openLockFile).catch(() => {});
			}
		}
		await unlinkOwnReclaimMarker(acquiredMarker.path, acquiredMarker.identity, openLockFile).catch(() => {});
	}
}

async function writePinnedRuntimeParent(
	root: string,
	parent: string,
	replaceStat: PinFileStat | undefined,
	verifyLock: () => Promise<boolean>,
): Promise<boolean> {
	const target = join(root, RUNTIME_PARENT_FILE);
	const temporary = join(root, `.${RUNTIME_PARENT_FILE}.${randomBytes(16).toString("hex")}.tmp`);
	try {
		await writeFile(temporary, `${JSON.stringify(parent)}\n`, { encoding: "utf8", mode: FILE_MODE, flag: "wx" });
		await chmod(temporary, FILE_MODE);
		if (!await verifyLock()) return false;
		if (!replaceStat) {
			try {
				await link(temporary, target);
				return true;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
				throw error;
			}
		}
		if (!await matchesPinStat(target, replaceStat)) return false;
		await rename(temporary, target);
		return true;
	} finally {
		await unlink(temporary).catch(() => {});
	}
}

async function ensureHostDirectory(path: string, recursive = false) {
	try {
		await lstat(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") boundary(error);
		await mkdir(path, { recursive }).catch((mkdirError: NodeJS.ErrnoException) => {
			if (mkdirError.code !== "EEXIST") boundary(mkdirError);
		});
	}
	await parentDirectory(path);
}

async function ensureTransportRoot(home: string, createRootParents: boolean): Promise<string> {
	const gentleAgents = join(home, "gentle-agents");
	const root = join(gentleAgents, "transport");
	if (createRootParents) {
		await ensureHostDirectory(home, true);
		await ensureHostDirectory(gentleAgents);
	} else {
		await parentDirectory(home);
		await parentDirectory(gentleAgents);
	}
	await privateDirectory(root, true);
	return root;
}

async function withRuntimeParentLock<T>(
	root: string,
	action: (verifyLock: () => Promise<boolean>) => Promise<T>,
	options?: RuntimeParentResolutionOptions,
): Promise<T> {
	const lockPath = join(root, RUNTIME_PARENT_LOCK_FILE);
	const lockStaleMs = options?.lockStaleMs ?? PIN_LOCK_STALE_MS;
	const lockTimeoutMs = options?.lockTimeoutMs ?? PIN_LOCK_TIMEOUT_MS;
	const deadline = Date.now() + lockTimeoutMs;
	let waitMs = PIN_LOCK_INITIAL_DELAY_MS;
	let lockIdentity: PinLockIdentity | undefined;
	for (;;) {
		const token = randomBytes(16).toString("hex");
		const tempPath = join(root, `.${RUNTIME_PARENT_FILE}.lock.${token}.tmp`);
		let acquired = false;
		try {
			const payload: PinLockRecord = { version: 1, token, pid: process.pid, createdAt: Date.now() };
			await writeFile(tempPath, `${JSON.stringify(payload)}\n`, { encoding: "utf8", mode: FILE_MODE, flag: "wx" });
			await chmod(tempPath, FILE_MODE);
			const tempStat = await lstat(tempPath);
			await link(tempPath, lockPath);
			lockIdentity = { dev: tempStat.dev, ino: tempStat.ino, token: payload.token, pid: payload.pid, createdAt: payload.createdAt };
			acquired = true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		} finally {
			await unlink(tempPath).catch(() => {});
		}
		if (acquired) break;
		const existing = await readPinLock(lockPath, options?.openPinLockFile);
		if (existing.status === "missing") continue;
		if (existing.status === "unsafe") fail("unsafe_path", "unsafe transport path");
		if (
			existing.status === "owned"
			&& !isProcessAlive(existing.record.pid)
			&& Date.now() - existing.stat.mtimeMs >= lockStaleMs
		) {
			if (await tryReclaimDeadLock(root, lockPath, existing, options)) continue;
		}
		if (Date.now() >= deadline) fail("busy", PIN_LOCK_BUSY_GUIDANCE);
		await delay(waitMs);
		waitMs = Math.min(PIN_LOCK_MAX_DELAY_MS, waitMs * 2);
	}
	const verifyLock = async (): Promise<boolean> => {
		if (!lockIdentity) return false;
		return matchesPinLockIdentity(await readPinLock(lockPath, options?.openPinLockFile), lockIdentity);
	};
	try {
		return await action(verifyLock);
	} finally {
		try {
			if (await verifyLock()) await unlink(lockPath);
		} catch {}
	}
}

async function adoptAfterLostLock(
	home: string,
	userSegment: string,
	options?: RuntimeParentResolutionOptions,
): Promise<string> {
	const latest = await readPinnedRuntimeParent(home, options);
	if (latest.status === "unreadable") fail("io_error", "transport I/O failed");
	if (latest.status === "unsafe_profile") fail("unsafe_path", "unsafe transport path");
	if (latest.status === "pinned") {
		const winner = await selectFeasibleRuntimeParent(userSegment, [latest.path]);
		if (winner) return prepareSocketsDirectory(home, winner);
	}
	fail("busy", PIN_LOCK_BUSY_GUIDANCE);
}

// Keep the desktop /tmp fast path write-free (no pin file, no lock file, no
// profile directory creation) while still observing pins or in-flight fallback
// locks published concurrently before returning /tmp.
async function settleTmpFastPath(
	home: string,
	root: string,
	userSegment: string,
	preferredTmp: SelectedRuntimeParent,
	standalone: boolean,
	options?: RuntimeParentResolutionOptions,
): Promise<string | undefined> {
	const lockPath = join(root, RUNTIME_PARENT_LOCK_FILE);
	const lockStaleMs = options?.lockStaleMs ?? PIN_LOCK_STALE_MS;
	const lockTimeoutMs = options?.lockTimeoutMs ?? PIN_LOCK_TIMEOUT_MS;
	const deadline = Date.now() + lockTimeoutMs;
	let waitMs = PIN_LOCK_INITIAL_DELAY_MS;
	let preparedTmpSockets: string | undefined;

	for (;;) {
		const pin = await readPinnedRuntimeParent(home, options);
		if (pin.status === "unreadable") fail("io_error", "transport I/O failed");
		if (pin.status === "unsafe_profile") {
			if (standalone) return preparedTmpSockets ?? prepareSocketsDirectory(home, preferredTmp);
			fail("unsafe_path", "unsafe transport path");
		}
		if (pin.status === "pinned") {
			const reused = await selectFeasibleRuntimeParent(userSegment, [pin.path]);
			if (reused) return prepareSocketsDirectory(home, reused);
			return undefined;
		}
		if (pin.status === "invalid") return undefined;

		const lock = await readPinLock(lockPath, options?.openPinLockFile);
		if (lock.status === "missing") {
			if (!preparedTmpSockets) {
				preparedTmpSockets = await prepareSocketsDirectory(home, preferredTmp);
				continue;
			}
			return preparedTmpSockets;
		}
		if (lock.status === "unsafe") fail("unsafe_path", "unsafe transport path");
		if (
			lock.status === "owned"
			&& !isProcessAlive(lock.record.pid)
			&& Date.now() - lock.stat.mtimeMs >= lockStaleMs
		) {
			return undefined;
		}
		if (Date.now() >= deadline) fail("busy", PIN_LOCK_BUSY_GUIDANCE);
		await delay(waitMs);
		waitMs = Math.min(PIN_LOCK_MAX_DELAY_MS, waitMs * 2);
	}
}

async function selectFeasibleRuntimeParent(userSegment: string, candidates: Iterable<string>): Promise<SelectedRuntimeParent | undefined> {
	for (const candidate of candidates) {
		const shared = await safeRuntimeParent(candidate);
		if (!shared) continue;
		const userRoot = join(shared, userSegment);
		const hashLength = feasibleProfileHashLength(userRoot);
		if (hashLength === undefined) continue;
		return { shared, userRoot, hashLength };
	}
	return undefined;
}

async function prepareSocketsDirectory(agentHome: string, selected: SelectedRuntimeParent): Promise<string> {
	const profile = createHash("sha256").update(agentHome).digest("hex").slice(0, selected.hashLength);
	const sockets = join(selected.userRoot, profile);
	if (Buffer.byteLength(join(sockets, `${"x".repeat(SOCKET_NAME_BYTES - 5)}.sock`)) > MAX_SOCKET_PATH_BYTES) fail("unsafe_path", "unsafe transport path");
	await privateDirectory(selected.userRoot, true);
	await privateDirectory(sockets, true);
	return sockets;
}

// Runtime-parent resolution policy:
// 1. If the profile already has a valid, still-safe pinned fallback parent,
//    reuse it even if /tmp later becomes safe so live peers stay on one root.
// 2. Otherwise, when /tmp is the leading candidate and safe/feasible (standard
//    desktop), use /tmp directly without creating or writing a pin file, while
//    re-checking read-only for a concurrently published pin or in-flight lock.
//    For the standalone helper (runtimeSocketDirectory), profile-validation
//    failures still fall back to safe /tmp without touching rejected profile
//    state. If a stale or malformed pin existed, clear it under the pin lock.
// 3. Otherwise, coordinate fallback selection and pin replacement under an
//    exclusive lock so concurrent creators and standalone socket helpers
//    (such as the intercom daemon) converge on one shared fallback parent.
async function resolveSocketsDirectory(
	home: string,
	candidates: Iterable<string>,
	standalone: boolean,
	options?: RuntimeParentResolutionOptions,
): Promise<string> {
	const userSegment = `${RUNTIME_PREFIX}${uid() ?? "unknown"}`;
	const list = [...candidates];
	const prefersTmp = list[0] === RUNTIME_TMP;
	const fallbackCandidates = prefersTmp ? list.slice(1) : list;
	const root = transportRoot(home);

	const initialPin = await readPinnedRuntimeParent(home, options);
	if (initialPin.status === "unreadable") fail("io_error", "transport I/O failed");
	if (initialPin.status === "unsafe_profile") {
		if (standalone && prefersTmp) {
			const preferredTmp = await selectFeasibleRuntimeParent(userSegment, [RUNTIME_TMP]);
			if (preferredTmp) return prepareSocketsDirectory(home, preferredTmp);
		}
		fail("unsafe_path", "unsafe transport path");
	}
	if (initialPin.status === "pinned") {
		const reused = await selectFeasibleRuntimeParent(userSegment, [initialPin.path]);
		if (reused) return prepareSocketsDirectory(home, reused);
	}

	const preferredTmp = prefersTmp ? await selectFeasibleRuntimeParent(userSegment, [RUNTIME_TMP]) : undefined;
	if (preferredTmp && initialPin.status === "missing") {
		await options?.afterInitialPinRead?.();
		const settled = await settleTmpFastPath(home, root, userSegment, preferredTmp, standalone, options);
		if (settled) return settled;
	}

	if (!preferredTmp && !await selectFeasibleRuntimeParent(userSegment, fallbackCandidates)) {
		fail("unsafe_path", "unsafe transport path");
	}

	await ensureTransportRoot(home, standalone);
	return withRuntimeParentLock(root, async (verifyLock) => {
		const pinPath = join(root, RUNTIME_PARENT_FILE);
		const currentPin = await readPinnedRuntimeParent(home, options);
		if (currentPin.status === "unreadable") fail("io_error", "transport I/O failed");
		if (currentPin.status === "unsafe_profile") fail("unsafe_path", "unsafe transport path");
		if (currentPin.status === "pinned") {
			const adopted = await selectFeasibleRuntimeParent(userSegment, [currentPin.path]);
			if (adopted) return prepareSocketsDirectory(home, adopted);
		}
		if (prefersTmp) {
			const latestTmp = await selectFeasibleRuntimeParent(userSegment, [RUNTIME_TMP]);
			if (latestTmp) {
				const sockets = await prepareSocketsDirectory(home, latestTmp);
				if (currentPin.status !== "missing") {
					await options?.beforePinPublish?.();
					if (!await verifyLock() || !await matchesPinStat(pinPath, currentPin.stat)) {
						return adoptAfterLostLock(home, userSegment, options);
					}
					await unlink(pinPath).catch((error: NodeJS.ErrnoException) => {
						if (error.code !== "ENOENT") throw error;
					});
				}
				return sockets;
			}
		}
		const chosen = await selectFeasibleRuntimeParent(userSegment, fallbackCandidates);
		if (!chosen) fail("unsafe_path", "unsafe transport path");
		const sockets = await prepareSocketsDirectory(home, chosen);
		await options?.beforePinPublish?.();
		const published = await writePinnedRuntimeParent(
			root,
			chosen.shared,
			currentPin.status === "missing" ? undefined : currentPin.stat,
			verifyLock,
		);
		if (!published) return adoptAfterLostLock(home, userSegment, options);
		return sockets;
	}, options);
}

export async function runtimeSocketDirectory(
	agentHome: string,
	candidates: Iterable<string> = runtimeParentCandidates(),
	options?: RuntimeParentResolutionOptions,
) {
	try {
		return await resolveSocketsDirectory(resolve(agentHome), candidates, true, options);
	} catch (error) { boundary(error); }
}

export class SessionPresenceRegistry {
	readonly paths: TransportPaths;

	private readonly beforeCandidateOpen?: () => Promise<void>;

	private constructor(agentHome: string, sockets: string, beforeCandidateOpen?: () => Promise<void>) {
		const root = join(agentHome, "gentle-agents", "transport");
		this.paths = Object.freeze({ root, presence: join(root, "presence"), sockets });
		this.beforeCandidateOpen = beforeCandidateOpen;
	}

	static async create(
		agentHome: string,
		beforeCandidateOpen?: () => Promise<void>,
		candidates: Iterable<string> = runtimeParentCandidates(),
		options?: RuntimeParentResolutionOptions,
	) {
		if (process.platform === "win32") fail("io_error", "transport I/O failed");
		const home = resolve(agentHome);
		await parentDirectory(home);
		await parentDirectory(join(home, "gentle-agents"));
		const root = join(home, "gentle-agents", "transport");
		const presence = join(root, "presence");
		const sockets = await resolveSocketsDirectory(home, candidates, false, options).catch(boundary);
		await privateDirectory(root, true);
		await privateDirectory(presence, true);
		return new SessionPresenceRegistry(home, sockets, beforeCandidateOpen);
	}

	async record(id: string, createdAt = Date.now()): Promise<PresenceRecord> {
		id = sessionId(id);
		if (!Number.isSafeInteger(createdAt) || createdAt < 0) fail("invalid_presence", "invalid presence record");
		const endpoint = join(this.paths.sockets, `${randomBytes(16).toString("base64url")}.sock`);
		if (Buffer.byteLength(endpoint) > MAX_SOCKET_PATH_BYTES) fail("unsafe_path", "unsafe transport path");
		return Object.freeze({ version: 1, sessionId: id, endpoint, createdAt });
	}

	presencePath(record: PresenceRecord) { return join(this.paths.presence, `${sessionId(record.sessionId)}.${this.token(record.endpoint)}.json`); }

	async publish(record: PresenceRecord) {
		this.validate(record);
		const target = this.presencePath(record), temporary = join(this.paths.presence, `.${randomBytes(16).toString("hex")}.tmp`);
		try {
			await writeFile(temporary, JSON.stringify(record), { encoding: "utf8", mode: FILE_MODE, flag: "wx" });
			await chmod(temporary, FILE_MODE);
			await link(temporary, target);
			await unlink(temporary);
		} catch (error) {
			await unlink(temporary).catch(() => {});
			if ((error as NodeJS.ErrnoException).code === "EEXIST") fail("busy", "activation already exists");
			boundary(error);
		}
	}

	// The public list deliberately serializes only an ID and unknown reachability.
	// Callers that must bind a later send can keep this private activation snapshot.
	async list(excludeSessionId?: string): Promise<readonly SessionPresenceCandidate[]> {
		return (await this.listActivations(excludeSessionId)).map(({ sessionId }) => Object.freeze({ sessionId, reachability: "unknown" as const }));
	}

	// An over-cap failure is stale debris until proven otherwise: sessions that
	// exit uncleanly never remove their record, so a long-lived profile accrues
	// them until every scan fails busy (gentle-shell#2501: 133 records, oldest
	// four weeks old, 126 provably dead). Sweep once — bounded, liveness-based —
	// and retry; a flood of live listeners stays over the cap and still fails.
	private async withStaleSweep<T>(scan: () => Promise<T>): Promise<T> {
		try { return await scan(); }
		catch (error) {
			if (!(error instanceof SessionPresenceError) || error.code !== "busy") throw error;
			if (!await this.sweepStaleRecords().catch(() => false)) throw error;
			return scan();
		}
	}

	listActivations(excludeSessionId?: string): Promise<readonly PresenceRecord[]> {
		return this.withStaleSweep(() => this.scanActivations(excludeSessionId));
	}

	private async scanActivations(excludeSessionId?: string): Promise<readonly PresenceRecord[]> {
		const excluded = excludeSessionId === undefined ? undefined : sessionId(excludeSessionId);
		await privateDirectory(this.paths.root);
		await privateDirectory(this.paths.presence);
		await privateDirectory(this.paths.sockets);
		const newest = new Map<string, PresenceRecord>();
		let count = 0;
		let dir;
		try {
			dir = await opendir(this.paths.presence);
			for await (const entry of dir) {
				const match = PRESENCE_FILE.exec(entry.name);
				// Foreign-schema records (orchestrator headers, activity, and discovery
				// sidecars) share this directory without ever being activations, so
				// only schema-matching entries count toward the spam guard.
				if (!match) continue;
				if (++count > MAX_ENTRIES) fail("busy", "presence registry is busy");
				try { await this.beforeCandidateOpen?.(); } catch { fail("io_error", "transport I/O failed"); }
				try {
					const loaded = await this.read(join(this.paths.presence, entry.name), match[1], match[2]);
					const candidate = loaded?.record;
					if (!candidate || candidate.sessionId === excluded || !await this.advertises(candidate)) continue;
					const prior = newest.get(candidate.sessionId);
					if (!prior || candidate.createdAt > prior.createdAt || (candidate.createdAt === prior.createdAt && this.token(candidate.endpoint) > this.token(prior.endpoint))) newest.set(candidate.sessionId, candidate);
				} catch (error) {
					if (!(error instanceof SessionPresenceError) || !["invalid_presence", "unsafe_path", "not_found"].includes(error.code)) throw error;
				}
			}
		} catch (error) { boundary(error); }
		// gentle-shell#1443: advertises() only proves the socket file exists, not
	// that its listener is alive — a session killed without unlinking would
	// stay advertised forever otherwise. Probe each candidate once, bounded,
	// with the sweep's own refusal-only liveness: provably dead records are
	// excluded and purged; ambiguous outcomes stay advertised.
	const advertised = [...newest.values()];
	const live = new Set<string>();
	let next = 0;
	const worker = async () => {
		while (next < advertised.length) {
			const record = advertised[next++];
			if (await this.liveness(record.endpoint) !== "dead") live.add(record.sessionId);
			else await this.removeOwn(record).catch(() => {});
		}
	};
	await Promise.all(Array.from({ length: Math.min(SWEEP_PROBE_CONCURRENCY, advertised.length) }, worker));
	return advertised.filter((record) => live.has(record.sessionId)).sort((left, right) => left.sessionId.localeCompare(right.sessionId));
	}

	resolve(id: string): Promise<PresenceRecord> {
		return this.withStaleSweep(() => this.scanResolve(id));
	}

	private async scanResolve(id: string): Promise<PresenceRecord> {
		id = sessionId(id);
		await privateDirectory(this.paths.root);
		await privateDirectory(this.paths.presence);
		await privateDirectory(this.paths.sockets);
		let count = 0, newest: PresenceRecord | undefined, retained: SessionPresenceError | undefined;
		let dir;
		try {
			dir = await opendir(this.paths.presence);
			for await (const entry of dir) {
				const match = new RegExp(`^${id}\\.([A-Za-z0-9_-]{22})\\.json$`).exec(entry.name);
				// Same shared-directory rule as listActivations: foreign-schema
				// records are skipped before counting toward the cap.
				if (!match) continue;
				if (++count > MAX_ENTRIES) fail("busy", "presence registry is busy");
				try { await this.beforeCandidateOpen?.(); } catch { fail("io_error", "transport I/O failed"); }
				try {
					const loaded = await this.read(join(this.paths.presence, entry.name), id, match[1]);
					const candidate = loaded?.record;
					if (candidate && (!newest || candidate.createdAt > newest.createdAt || (candidate.createdAt === newest.createdAt && this.token(candidate.endpoint) > this.token(newest.endpoint)))) newest = candidate;
				} catch (error) {
					if (!(error instanceof SessionPresenceError) || !["invalid_presence", "unsafe_path", "not_found"].includes(error.code)) throw error;
					if (error.code !== "not_found" && (!retained || (error.code === "unsafe_path" && retained.code !== "unsafe_path"))) retained = error;
				}
			}
		} catch (error) { boundary(error); }
		if (!newest && retained) throw retained;
		if (!newest) fail("not_found", "presence not found");
		return newest;
	}

	async removeOwn(record: PresenceRecord) {
		this.validate(record);
		const file = this.presencePath(record);
		let result;
		try { result = await this.read(file, record.sessionId, this.token(record.endpoint)); } catch (error) {
			if (error instanceof SessionPresenceError && error.code === "not_found") return;
			throw error;
		}
		if (!result || JSON.stringify(result.record) !== JSON.stringify(record)) return;
		try {
			const stat = await lstat(file);
			if (!stat.isSymbolicLink() && stat.dev === result.stat.dev && stat.ino === result.stat.ino) await unlink(file);
		} catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") boundary(error); }
	}

	private async advertises(record: PresenceRecord) {
		try {
			const stat = await lstat(record.endpoint);
			return !stat.isSymbolicLink() && stat.isSocket() && sameUser(stat);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "ENOENT" || code === "ELOOP") return false;
			throw error;
		}
	}

	// One bounded connect attempt against a candidate's own socket endpoint.
	// Endpoints reaching this probe were validated into this registry's sockets
	// directory and lstat-verified as same-user sockets by advertises(), so the
	// probe cannot reach foreign services. Only an active refusal proves the
	// record dead: an ambiguous outcome (timeout, unexpected error) keeps it.
	private liveness(endpoint: string): Promise<"live" | "dead" | "unclear"> {
		return new Promise((resolveProbe) => {
			const socket = createConnection(endpoint);
			const settle = (verdict: "live" | "dead" | "unclear") => {
				clearTimeout(timer);
				socket.destroy();
				resolveProbe(verdict);
			};
			const timer = setTimeout(() => settle("unclear"), SWEEP_PROBE_TIMEOUT_MS);
			socket.once("connect", () => settle("live"));
			socket.once("error", (error: NodeJS.ErrnoException) => settle(error.code === "ETIMEDOUT" ? "unclear" : "dead"));
		});
	}

	// Garbage-collects provably dead records once the directory is over cap:
	// no live endpoint (advertises false, i.e. the socket is gone) or a refused
	// connect. Removes the record files only — socket files belong to their
	// owning session. Returns whether anything was removed, so the caller
	// retries the scan exactly once; nothing here runs on a healthy directory.
	private async sweepStaleRecords(): Promise<boolean> {
		const names = (await readdir(this.paths.presence)).filter((name) => PRESENCE_FILE.test(name));
		if (names.length === 0 || names.length > SWEEP_MAX_FILES) return false;
		let removed = 0;
		const remove = async (file: string) => {
			try { await unlink(file); removed += 1; }
			catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") removed += 1; }
		};
		const live: PresenceRecord[] = [];
		for (const name of names) {
			const match = PRESENCE_FILE.exec(name);
			if (!match) continue;
			try {
				const loaded = await this.read(join(this.paths.presence, name), match[1], match[2]);
				const record = loaded?.record;
				// A record that no longer validates (malformed, pruned endpoint) is
				// debris; an unsafe_path one is left for its owner, never touched.
				if (!record) { await remove(join(this.paths.presence, name)); continue; }
				if (await this.advertises(record)) live.push(record);
				else await remove(join(this.paths.presence, name));
			} catch (error) {
				// Malformed content is debris from an interrupted write and is
				// collected; unsafe-path records are left for their owner, never
				// touched by the sweep.
				if (error instanceof SessionPresenceError && error.code === "invalid_presence") await remove(join(this.paths.presence, name));
			}
		}
		let next = 0;
		const worker = async () => {
			while (next < live.length) {
				const record = live[next++];
				if (await this.liveness(record.endpoint) === "dead") await remove(this.presencePath(record));
			}
		};
		await Promise.all(Array.from({ length: Math.min(SWEEP_PROBE_CONCURRENCY, live.length) }, worker));
		return removed > 0;
	}

	private token(endpoint: unknown) {
		if (typeof endpoint !== "string" || dirname(endpoint) !== this.paths.sockets || resolve(endpoint) !== endpoint || Buffer.byteLength(endpoint) > MAX_SOCKET_PATH_BYTES) fail("unsafe_path", "unsafe transport path");
		const name = basename(endpoint), token = name.endsWith(".sock") ? name.slice(0, -5) : "";
		if (!TOKEN.test(token)) fail("unsafe_path", "unsafe transport path");
		return token;
	}

	private validate(value: unknown, expectedId?: string, expectedToken?: string): asserts value is PresenceRecord {
		if (!plainRecord(value)) fail("invalid_presence", "invalid presence record");
		const keys = Reflect.ownKeys(value);
		if (keys.length !== 4 || !["version", "sessionId", "endpoint", "createdAt"].every((key) => keys.includes(key))) fail("invalid_presence", "invalid presence record");
		if (value.version !== 1 || typeof value.sessionId !== "string" || typeof value.endpoint !== "string" || typeof value.createdAt !== "number") fail("invalid_presence", "invalid presence record");
		const record: PresenceRecord = { version: 1, sessionId: value.sessionId, endpoint: value.endpoint, createdAt: value.createdAt };
		if (record.version !== 1 || !Number.isSafeInteger(record.createdAt) || record.createdAt < 0) fail("invalid_presence", "invalid presence record");
		const id = sessionId(record.sessionId), token = this.token(record.endpoint);
		if ((expectedId && id !== expectedId) || (expectedToken && token !== expectedToken)) fail("invalid_presence", "invalid presence record");
	}

	private async read(file: string, id: string, token: string) {
		let handle;
		try {
			handle = await open(file, OPEN_FLAGS);
			const stat = await handle.stat();
			if (!stat.isFile() || !sameUser(stat) || stat.size > MAX_RECORD_BYTES) fail("invalid_presence", "invalid presence record");
			const buffer = Buffer.alloc(MAX_RECORD_BYTES + 1), { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
			if (bytesRead > MAX_RECORD_BYTES) fail("invalid_presence", "invalid presence record");
			let value: unknown;
			try { value = JSON.parse(buffer.subarray(0, bytesRead).toString("utf8")); } catch { fail("invalid_presence", "invalid presence record"); }
			this.validate(value, id, token);
			return { record: Object.freeze({ ...value }), stat };
		} catch (error) { boundary(error); } finally { await handle?.close().catch(() => {}); }
	}
}

// An 8 KiB control-character payload expands to about 48 KiB in JSON escapes.
export const MAX_FRAME_BYTES = 65536;
type ProtocolCode = "malformed" | "oversized" | "invalid_utf8" | "invalid_frame" | "trailing_frame";
export type NotificationFrame = Readonly<{ version: 1; kind: "notification"; id: string; senderSessionId: string; recipientSessionId: string; message: string }>;
export type AckFrame = Readonly<{ version: 1; kind: "ack"; id: string; accepted: boolean; error?: "rejected" | "duplicate" | "busy" | "timeout" }>;
export type WireFrame = NotificationFrame | AckFrame;

export class TransportProtocolError extends Error {
	readonly code: ProtocolCode;
	constructor(code: ProtocolCode) { super("invalid transport frame"); this.code = code; this.name = "TransportProtocolError"; }
}
function protocol(code: ProtocolCode): never { throw new TransportProtocolError(code); }
const own = (value: unknown, fields: string[]) => {
	if (!value || typeof value !== "object" || (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) protocol("invalid_frame");
	const keys = Reflect.ownKeys(value);
	if (keys.length !== fields.length || !fields.every((field) => keys.includes(field))) protocol("invalid_frame");
	return value as Record<string, unknown>;
};
const wireId = (value: unknown) => typeof value === "string" && SESSION.test(value) ? value : protocol("invalid_frame");
const message = (value: unknown) => {
	if (typeof value !== "string" || Buffer.byteLength(value) > 8192) protocol("invalid_frame");
	return value;
};
type AckError = NonNullable<AckFrame["error"]>;
const ackError = (value: unknown): value is AckError => value === "rejected" || value === "duplicate" || value === "busy" || value === "timeout";
function frame(value: unknown): WireFrame {
	if (!value || typeof value !== "object") protocol("invalid_frame");
	const basic = value as Record<string, unknown>;
	if (basic.kind === "ack") {
		const fields = basic.accepted === true ? ["version", "kind", "id", "accepted"] : ["version", "kind", "id", "accepted", "error"];
		const ack = own(value, fields);
		if (ack.version !== 1 || typeof ack.accepted !== "boolean") protocol("invalid_frame");
		if (ack.accepted) return Object.freeze({ version: 1, kind: "ack", id: wireId(ack.id), accepted: true });
		const error = ack.error;
		if (!ackError(error)) protocol("invalid_frame");
		return Object.freeze({ version: 1, kind: "ack", id: wireId(ack.id), accepted: false, error });
	}
	const notification = own(value, ["version", "kind", "id", "senderSessionId", "recipientSessionId", "message"]);
	if (notification.version !== 1 || notification.kind !== "notification") protocol("invalid_frame");
	return Object.freeze({ version: 1, kind: "notification", id: wireId(notification.id), senderSessionId: wireId(notification.senderSessionId), recipientSessionId: wireId(notification.recipientSessionId), message: message(notification.message) });
}
const encode = (value: unknown, kind: WireFrame["kind"]) => {
	const parsed = frame(value);
	if (parsed.kind !== kind) protocol("invalid_frame");
	const bytes = Buffer.from(`${JSON.stringify(parsed)}\n`);
	if (bytes.length > MAX_FRAME_BYTES) protocol("oversized");
	return bytes;
};
export const encodeNotificationFrame = (value: NotificationFrame) => encode(value, "notification");
export const encodeAckFrame = (value: AckFrame) => encode(value, "ack");

export class FrameDecoder {
	private readonly buffer = Buffer.alloc(MAX_FRAME_BYTES);
	private bytes = 0;
	private parsed?: WireFrame;
	private finished = false;

	push(chunk: Buffer) {
		if (!Buffer.isBuffer(chunk)) protocol("invalid_frame");
		if (!chunk.length) return;
		if (this.parsed || this.finished) protocol("trailing_frame");
		if (this.bytes + chunk.length > MAX_FRAME_BYTES) protocol("oversized");
		chunk.copy(this.buffer, this.bytes);
		this.bytes += chunk.length;
		const newline = this.buffer.subarray(0, this.bytes).indexOf(10);
		if (newline < 0) return;
		if (newline !== this.bytes - 1) protocol("trailing_frame");
		let text: string, value: unknown;
		try { text = new TextDecoder("utf-8", { fatal: true }).decode(this.buffer.subarray(0, newline)); } catch { protocol("invalid_utf8"); }
		try { value = JSON.parse(text!); } catch { protocol("invalid_frame"); }
		this.parsed = frame(value!);
	}

	get complete() { return Boolean(this.parsed); }

	finish(): WireFrame {
		if (this.finished) protocol("trailing_frame");
		this.finished = true;
		if (!this.parsed) protocol("malformed");
		return this.parsed;
	}
}

export type ReceivedNotification = Readonly<{ id: string; senderSessionId: string; message: string }>;
type ListenerState = "idle" | "starting" | "accepting" | "active" | "failed" | "closed";
type ListenerFailure = Readonly<{ code: "io_error"; message: "listener failed" }>;
type ListenerScheduler = Readonly<{ setTimeout: (callback: () => void, delay: number) => unknown; clearTimeout: (handle: unknown) => void }>;
export type ActiveSessionListenerOptions = Readonly<{ callbackDeadlineMs?: number; scheduler?: ListenerScheduler; beforeEndpointCleanup?: () => Promise<void> }>;
const CALLBACK_DEADLINE_MS = 2000, MAX_CALLBACKS = 8, MAX_SEEN_NOTIFICATIONS = 64;

export class ActiveSessionListener {
	readonly registry: SessionPresenceRegistry;
	readonly sessionID: string;
	readonly onNotification: (notification: ReceivedNotification, signal?: AbortSignal) => Promise<void>;
	readonly sockets = new Set<Socket>();
	readonly closed: Promise<void>;
	record?: PresenceRecord;
	failure?: ListenerFailure;
	private server?: Server;
	private state: ListenerState = "idle";
	private generation = 0;
	private startPromise?: Promise<void>;
	private closePromise?: Promise<void>;
	private cleanupPromise?: Promise<void>;
	private readonly settleSockets = new Map<Socket, () => void>();
	private readonly seen = new Map<string, true>();
	private readonly callbackDeadlineMs: number;
	private readonly scheduler: ListenerScheduler;
	private readonly beforeEndpointCleanup?: () => Promise<void>;
	private resolveClosed!: () => void;

	constructor(registry: SessionPresenceRegistry, sessionID: string, onNotification: ActiveSessionListener["onNotification"], options: ActiveSessionListenerOptions = {}) {
		const deadline = options.callbackDeadlineMs ?? CALLBACK_DEADLINE_MS;
		if (!Number.isInteger(deadline) || deadline < 1 || deadline > CALLBACK_DEADLINE_MS) throw new RangeError("invalid callback deadline");
		this.registry = registry;
		this.sessionID = sessionId(sessionID);
		this.onNotification = onNotification;
		this.callbackDeadlineMs = deadline;
		this.scheduler = options.scheduler ?? { setTimeout, clearTimeout };
		this.beforeEndpointCleanup = options.beforeEndpointCleanup;
		this.closed = new Promise<void>((resolveClosed) => { this.resolveClosed = resolveClosed; });
	}

	get activeConnections() { return this.sockets.size; }
	get status() { return this.state; }

	start(): Promise<void> {
		if (this.state === "active") return Promise.resolve();
		if (this.state === "closed" || this.state === "failed") return Promise.reject(new SessionPresenceError("io_error", "listener is closed"));
		if (this.startPromise) return this.startPromise;
		const generation = ++this.generation;
		this.state = "starting";
		let operation!: Promise<void>;
		operation = this.doStart(generation).finally(() => { if (this.startPromise === operation) this.startPromise = undefined; });
		this.startPromise = operation;
		return operation;
	}

	close(): Promise<void> {
		if (this.closePromise) return this.closePromise;
		if (this.state === "closed") return Promise.resolve();
		if (this.state === "failed") return this.beginClose(this.record);
		this.generation++;
		this.state = "closed";
		return this.beginClose(this.record);
	}

	private beginClose(record: PresenceRecord | undefined): Promise<void> {
		if (this.closePromise) return this.closePromise;
		const startup = this.startPromise;
		let resolve!: () => void, reject!: (error: unknown) => void;
		const completion = new Promise<void>((done, failClose) => { resolve = done; reject = failClose; });
		this.closePromise = completion;
		void this.finishClose(startup, record).then(resolve, reject);
		return completion;
	}

	private async finishClose(startup: Promise<void> | undefined, record: PresenceRecord | undefined) {
		try {
			await this.cleanup(record);
			await startup?.catch(() => {});
			await this.cleanup(this.record ?? record);
			if (record) await this.registry.removeOwn(record).catch(() => {});
		} finally { this.resolveClosed(); }
	}

	private ownsStartup(generation: number) {
		return this.generation === generation && (this.state === "starting" || this.state === "accepting");
	}

	private assertStartup(generation: number) {
		if (!this.ownsStartup(generation)) fail("io_error", "listener is closed");
	}

	private async doStart(generation: number) {
		let record: PresenceRecord | undefined;
		try {
			record = await this.registry.record(this.sessionID);
			this.assertStartup(generation);
			await lstat(record.endpoint).then(() => fail("unsafe_path", "unsafe transport path")).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
			this.assertStartup(generation);
			const server = createServer((socket) => this.accept(socket));
			this.server = server;
			server.on("error", () => this.fail(record!));
			await new Promise<void>((resolveListen, rejectListen) => { server.once("error", rejectListen); server.listen(record.endpoint, () => { server.off("error", rejectListen); resolveListen(); }); });
			this.assertStartup(generation);
			const stat = await lstat(record.endpoint);
			this.assertStartup(generation);
			if (stat.isSymbolicLink() || !stat.isSocket() || !sameUser(stat)) fail("unsafe_path", "unsafe transport path");
			await chmod(record.endpoint, FILE_MODE);
			this.assertStartup(generation);
			this.state = "accepting";
			await this.registry.publish(record);
			this.assertStartup(generation);
			this.record = record;
			this.state = "active";
		} catch (error) {
			await this.cleanup(record);
			if (record) await this.registry.removeOwn(record).catch(() => {});
			if (this.generation === generation && this.state !== "failed" && this.state !== "closed") {
				this.state = "idle";
				this.cleanupPromise = undefined;
			}
			boundary(error);
		}
	}

	private accept(socket: Socket) {
		if ((this.state !== "accepting" && this.state !== "active") || this.sockets.size >= MAX_CALLBACKS) { socket.destroy(); return; }
		this.sockets.add(socket);
		const decoder = new FrameDecoder();
		let settled = false, processing = false, cancelDelivery: (() => void) | undefined;
		const settle = (frame?: AckFrame) => {
			if (settled) return;
			settled = true;
			cancelDelivery?.();
			cancelDelivery = undefined;
			this.settleSockets.delete(socket);
			this.sockets.delete(socket);
			if (socket.destroyed) return;
			if (frame) socket.end(encodeAckFrame(frame)); else socket.end();
		};
		this.settleSockets.set(socket, settle);
		socket.on("data", (chunk: Buffer) => {
			if (settled || processing) return;
			try {
				decoder.push(chunk);
				if (!decoder.complete) return;
				const incoming = decoder.finish();
				if (incoming.kind !== "notification" || incoming.recipientSessionId !== this.sessionID) { settle({ version: 1, kind: "ack", id: incoming.id, accepted: false, error: "rejected" }); return; }
				if (this.remember(incoming)) { settle({ version: 1, kind: "ack", id: incoming.id, accepted: false, error: "duplicate" }); return; }
				processing = true;
				this.deliver(incoming, settle, (cancel) => { cancelDelivery = cancel; });
			} catch { settle(); }
		});
		socket.on("end", () => {
			if (settled) return;
			if (processing) { settle(); return; }
			try { decoder.finish(); } catch { settle(); }
		});
		socket.on("error", () => settle());
		socket.on("close", () => settle());
	}

	private remember(incoming: NotificationFrame) {
		const key = `${incoming.senderSessionId}\0${incoming.id}`;
		if (this.seen.has(key)) {
			this.seen.delete(key);
			this.seen.set(key, true);
			return true;
		}
		if (this.seen.size === MAX_SEEN_NOTIFICATIONS) this.seen.delete(this.seen.keys().next().value!);
		this.seen.set(key, true);
		return false;
	}

	private deliver(incoming: NotificationFrame, settle: (frame?: AckFrame) => void, setCancel: (cancel: () => void) => void) {
		const payload = Object.freeze({ id: incoming.id, senderSessionId: incoming.senderSessionId, message: incoming.message });
		const deadline = new AbortController();
		let timer: unknown;
		const cancel = () => {
			if (timer === undefined) return;
			const handle = timer;
			timer = undefined;
			try { this.scheduler.clearTimeout(handle); } catch { /* a test seam cannot interrupt settlement */ }
		};
		setCancel(() => {
			if (timer !== undefined) deadline.abort();
			cancel();
		});
		try {
			timer = this.scheduler.setTimeout(() => {
				timer = undefined;
				deadline.abort();
				settle({ version: 1, kind: "ack", id: incoming.id, accepted: false, error: "timeout" });
			}, this.callbackDeadlineMs);
		} catch { settle({ version: 1, kind: "ack", id: incoming.id, accepted: false, error: "timeout" }); return; }
		void Promise.resolve().then(() => this.onNotification(payload, deadline.signal)).then(
			() => { cancel(); settle({ version: 1, kind: "ack", id: incoming.id, accepted: true }); },
			(error: unknown) => { cancel(); settle({ version: 1, kind: "ack", id: incoming.id, accepted: false, error: error instanceof PeerPausedError ? "busy" : "rejected" }); },
		);
	}

	private fail(record: PresenceRecord) {
		if (this.failure || this.state === "closed") return;
		this.generation++;
		this.failure = Object.freeze({ code: "io_error", message: "listener failed" });
		this.state = "failed";
		void this.beginClose(this.record ?? record);
	}

	private cleanup(record?: PresenceRecord) {
		if (this.cleanupPromise) return this.cleanupPromise;
		const server = this.server;
		this.cleanupPromise = (async () => {
			const sockets = [...this.sockets];
			for (const settle of this.settleSockets.values()) settle();
			for (const socket of sockets) socket.destroy();
			if (server) await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
			if (record) {
				await this.registry.removeOwn(record).catch(() => {});
				try { await this.beforeEndpointCleanup?.(); } catch { /* a test seam cannot leak through cleanup */ }
			}
			if (this.server === server) this.server = undefined;
		})();
		return this.cleanupPromise;
	}
}

/** A listener callback throws this when the sender wrote too many messages in a row: acked `busy`, read by the sender's client as `remote_paused`. */
export class PeerPausedError extends Error {}

type ClientCode = "remote_paused" | "self" | "busy" | "closed" | "aborted" | "stale" | "not_found" | "connect_timeout" | "ack_timeout" | "remote_rejected" | "invalid_ack" | "io_error";
type ClientScheduler = Readonly<{ setTimeout: (callback: () => void, delay: number) => unknown; clearTimeout: (handle: unknown) => void }>;
type ClientSocketFactory = (endpoint: string) => Socket;
export type ActiveSessionClientOptions = Readonly<{ signal?: AbortSignal; id?: string; expectedActivation?: PresenceRecord; beforeConnect?: () => boolean | Promise<boolean> }>;
export type ActiveSessionClientConfig = Readonly<{ connectDeadlineMs?: number; ackDeadlineMs?: number; scheduler?: ClientScheduler; connect?: ClientSocketFactory }>;
export type SentNotification = Readonly<{ id: string; accepted: true }>;

export class ActiveSessionClientError extends Error {
	readonly code: ClientCode;
	constructor(code: ClientCode) { super("outbound session notification failed"); this.name = "ActiveSessionClientError"; this.code = code; }
}
const clientError = (code: ClientCode) => new ActiveSessionClientError(code);
const sameActivation = (left: PresenceRecord, right: PresenceRecord) => left.version === right.version && left.sessionId === right.sessionId && left.endpoint === right.endpoint && left.createdAt === right.createdAt;
const CLIENT_CONNECT_DEADLINE_MS = 500, CLIENT_ACK_DEADLINE_MS = 2000, MAX_OUTBOUND = 8;
const clientDeadline = (value: number | undefined, fallback: number, maximum: number) => {
	const deadline = value ?? fallback;
	if (!Number.isInteger(deadline) || deadline < 1 || deadline > maximum) throw new RangeError("invalid outbound deadline");
	return deadline;
};
type PendingOutbound = { settled: boolean; socket?: Socket; connectTimer?: unknown; ackTimer?: unknown; abort?: () => void; settle: (error?: ActiveSessionClientError, result?: SentNotification) => void };

export class ActiveSessionClient {
	readonly registry: SessionPresenceRegistry;
	readonly senderSessionId: string;
	private readonly scheduler: ClientScheduler;
	private readonly connectDeadlineMs: number;
	private readonly ackDeadlineMs: number;
	private readonly connect: ClientSocketFactory;
	private readonly pending = new Set<PendingOutbound>();
	private stopped = false;

	constructor(registry: SessionPresenceRegistry, senderSessionId: string, config: ActiveSessionClientConfig = {}) {
		this.registry = registry;
		this.senderSessionId = sessionId(senderSessionId);
		this.scheduler = config.scheduler ?? { setTimeout, clearTimeout };
		this.connectDeadlineMs = clientDeadline(config.connectDeadlineMs, CLIENT_CONNECT_DEADLINE_MS, CLIENT_CONNECT_DEADLINE_MS);
		this.ackDeadlineMs = clientDeadline(config.ackDeadlineMs, CLIENT_ACK_DEADLINE_MS, CLIENT_ACK_DEADLINE_MS);
		this.connect = config.connect ?? createConnection;
	}

	get pendingCount() { return this.pending.size; }
	get closed() { return this.stopped; }

	sendNotification(recipientSessionId: string, text: string, options: ActiveSessionClientOptions = {}): Promise<SentNotification> {
		let recipient: string, id: string;
		try { recipient = sessionId(recipientSessionId); id = options.id === undefined ? randomBytes(16).toString("hex") : sessionId(options.id); }
		catch (error) { return Promise.reject(error); }
		if (recipient === this.senderSessionId) return Promise.reject(clientError("self"));
		if (this.stopped) return Promise.reject(clientError("closed"));
		if (this.pending.size >= MAX_OUTBOUND) return Promise.reject(clientError("busy"));
		if (options.signal?.aborted) return Promise.reject(clientError("aborted"));
		let pending!: PendingOutbound;
		const operation = new Promise<SentNotification>((resolve, reject) => {
			pending = { settled: false, settle: (error, result) => {
				if (pending.settled) return;
				pending.settled = true;
				for (const timer of [pending.connectTimer, pending.ackTimer]) if (timer !== undefined) try { this.scheduler.clearTimeout(timer); } catch { /* test seams cannot disrupt cleanup */ }
				pending.connectTimer = pending.ackTimer = undefined;
				if (pending.abort) options.signal?.removeEventListener("abort", pending.abort);
				this.pending.delete(pending);
				pending.socket?.destroy();
				if (error) reject(error); else resolve(result!);
			} };
			this.pending.add(pending);
			pending.abort = () => pending.settle(clientError(this.stopped ? "closed" : "aborted"));
			options.signal?.addEventListener("abort", pending.abort, { once: true });
			void this.begin(pending, recipient, text, id, options.expectedActivation, options.beforeConnect);
		});
		return operation;
	}

	close() {
		if (this.stopped) return;
		this.stopped = true;
		for (const pending of [...this.pending]) pending.settle(clientError("closed"));
	}

	private async begin(pending: PendingOutbound, recipient: string, text: string, id: string, expectedActivation: PresenceRecord | undefined, beforeConnect: (() => boolean | Promise<boolean>) | undefined) {
		let record: PresenceRecord;
		try { record = await this.registry.resolve(recipient); }
		catch (error) {
			pending.settle(clientError(expectedActivation !== undefined ? "stale" : error instanceof SessionPresenceError && error.code === "not_found" ? "not_found" : "io_error"));
			return;
		}
		if (pending.settled || this.stopped) { pending.settle(clientError("closed")); return; }
		if (expectedActivation !== undefined && !sameActivation(record, expectedActivation)) { pending.settle(clientError("stale")); return; }
		try {
			if (beforeConnect !== undefined && !await beforeConnect()) { pending.settle(clientError("stale")); return; }
		} catch { pending.settle(clientError("stale")); return; }
		if (pending.settled || this.stopped) { pending.settle(clientError("closed")); return; }
		let bytes: Buffer;
		try { bytes = encodeNotificationFrame(Object.freeze({ version: 1, kind: "notification", id, senderSessionId: this.senderSessionId, recipientSessionId: recipient, message: text })); }
		catch { pending.settle(clientError("io_error")); return; }
		let socket: Socket;
		try { socket = this.connect(record.endpoint); }
		catch { pending.settle(clientError("io_error")); return; }
		pending.socket = socket;
		const decoder = new FrameDecoder();
		let connected = false, staleCleanup: Promise<void> | undefined;
		const cancelConnect = () => {
			if (pending.connectTimer === undefined) return;
			try { this.scheduler.clearTimeout(pending.connectTimer); } catch {}
			pending.connectTimer = undefined;
		};
		const stale = (error: NodeJS.ErrnoException) => {
			if (pending.settled || staleCleanup) return;
			if (!connected && (error.code === "ENOENT" || error.code === "ECONNREFUSED")) {
				cancelConnect();
				staleCleanup = this.registry.removeOwn(record).catch(() => {}).then(() => { if (!pending.settled) pending.settle(clientError("io_error")); });
				socket.destroy();
			} else pending.settle(clientError("io_error"));
		};
		socket.on("error", stale);
		socket.once("connect", () => {
			if (pending.settled || staleCleanup) return;
			connected = true;
			cancelConnect();
			try { socket.write(bytes); } catch { pending.settle(clientError("io_error")); return; }
			try { pending.ackTimer = this.scheduler.setTimeout(() => pending.settle(clientError("ack_timeout")), this.ackDeadlineMs); }
			catch { pending.settle(clientError("ack_timeout")); }
		});
		const reply = () => {
			if (pending.settled || staleCleanup) return;
			try {
				const ack = decoder.finish();
				if (ack.kind !== "ack" || ack.id !== id) pending.settle(clientError("invalid_ack"));
				else if (!ack.accepted) pending.settle(clientError(ack.error === "busy" ? "remote_paused" : "remote_rejected"));
				else pending.settle(undefined, Object.freeze({ id, accepted: true }));
			} catch { pending.settle(clientError("invalid_ack")); }
		};
		socket.on("data", (chunk: Buffer) => { if (!pending.settled && !staleCleanup) try { decoder.push(chunk); } catch { pending.settle(clientError("invalid_ack")); } });
		socket.on("end", reply);
		socket.on("close", () => { if (!pending.settled && !staleCleanup) decoder.complete ? reply() : pending.settle(clientError("io_error")); });
		try { pending.connectTimer = this.scheduler.setTimeout(() => pending.settle(clientError("connect_timeout")), this.connectDeadlineMs); }
		catch { pending.settle(clientError("connect_timeout")); }
	}
}
