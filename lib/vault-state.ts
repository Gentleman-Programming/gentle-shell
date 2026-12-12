// Engram vault state of this Gentle Shell process.
//
// Several extension entries read it (the vault command and tools, the
// tool_call guard), and Pi may load each entry with its own module instance,
// so the state lives on globalThis under a Symbol, like
// lib/path-consent-fence.ts.
//
// Deliberately ephemeral, like lib/foreign-target-grants.ts: the broker,
// session names and tokens live only in memory. Nothing is written to session
// entries or disk. Grants themselves live in the broker's memory and end when
// it stops (lock, or this process exits and closes the broker's stdin).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdtempSync, readdirSync, rmdirSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { unlockVaultBroker, type VaultBroker, type VaultBrokerOptions, type VaultGrantSession, type VaultLauncher } from "./vault-broker.ts";

interface VaultSession {
	name: string;
	token?: Promise<string>;
}

interface VaultProcessState {
	broker?: VaultBroker;
	/** Resolves once the last broker exited (bounded); a new unlock waits for it. */
	stopped?: Promise<void>;
	/** Broker sessions by Gentle Shell session id, for the life of the broker. */
	sessions: Map<string, VaultSession>;
	/** The SSH agent variables removed from process.env while unlocked. */
	savedSshEnv?: Map<string, string>;
	/** The private directory holding vault_login session files, while it exists. */
	loginDir?: string;
	/** Counts removals of the login files; a login that started before one writes nothing. */
	loginGeneration?: number;
	/** Whether the process exit hook that removes the login files is registered. */
	loginExitHook?: boolean;
	/** The /gentle:vault extension of this process: how it starts the broker and where it looks for a vault. */
	owner?: VaultOwner;
	/** Told after every change of the lock state or of a switch, whoever made it. */
	observers?: Set<() => void>;
}

/** What the vault extension of this process (never a subagent's) registers for the desktop app's door. */
export interface VaultOwner {
	launcher: VaultLauncher;
	env: NodeJS.ProcessEnv;
}

const stateKey = Symbol.for("gentle-pi.vault.state");
const state: VaultProcessState = ((globalThis as typeof globalThis & { [stateKey]?: VaultProcessState })[stateKey] ??= { sessions: new Map() });

/** Registers this process's vault extension; without one, the desktop app's vault methods answer vault_unavailable. */
export function setVaultOwner(owner: VaultOwner): void {
	state.owner = owner;
}

export function vaultOwner(): VaultOwner | undefined {
	return state.owner;
}

/** Calls `listener` after every unlock, lock (any cause) and switch change; returns the unsubscribe. */
export function observeVaultChanges(listener: () => void): () => void {
	const observers = (state.observers ??= new Set());
	observers.add(listener);
	return () => { observers.delete(listener); };
}

function vaultChanged(): void {
	for (const listener of [...(state.observers ?? [])]) {
		try { listener(); } catch { /* an observer never breaks a vault change */ }
	}
}

export function isVaultUnlocked(): boolean {
	return state.broker !== undefined && !state.broker.locked;
}

/** The unlocked broker, or undefined while the vault is locked. */
export function vaultBroker(): VaultBroker | undefined {
	return isVaultUnlocked() ? state.broker : undefined;
}

/** The vault directory from the broker's ready line, only while unlocked. */
export function unlockedVaultDirectory(): string | undefined {
	return vaultBroker()?.dir;
}

/**
 * Engram's vault directory for an environment, by Engram's own rule
 * (cmd/engram/main.go, internal/store DefaultConfig): `<ENGRAM_DATA_DIR>/vault`
 * when that variable is not blank, else `<home>/.engram/vault`, home being
 * %USERPROFILE% on Windows and $HOME elsewhere (Go's os.UserHomeDir).
 * Undefined when there is no home directory, where Engram cannot run either.
 */
export function engramVaultDirectory(env: NodeJS.ProcessEnv): string | undefined {
	const dataDir = env.ENGRAM_DATA_DIR;
	if (dataDir !== undefined && dataDir.trim() !== "") return join(dataDir, "vault");
	const home = process.platform === "win32" ? env.USERPROFILE : env.HOME;
	return home ? join(home, ".engram", "vault") : undefined;
}

/**
 * The directory of an Engram vault that exists, locked or unlocked: the one
 * the broker reported while unlocked, otherwise Engram's vault directory when
 * its `vault.json` is present. Checked on every call; undefined when there is
 * no vault.
 */
export function existingVaultDirectory(env: NodeJS.ProcessEnv): string | undefined {
	const unlocked = unlockedVaultDirectory();
	if (unlocked !== undefined) return unlocked;
	const dir = engramVaultDirectory(env);
	return dir !== undefined && existsSync(join(dir, "vault.json")) ? dir : undefined;
}

// While the vault is unlocked this process has no SSH agent variables, so no
// shell it starts afterwards can use the user's SSH agent: Pi's bash tool
// (native and pi-pretty's), background jobs, subagents and the user's own `!`
// commands all build their environment from process.env when they start. The
// broker was started before the removal and keeps the variables; it is the
// process that uses the agent. On Windows the OpenSSH agent service is reached
// through a fixed named pipe, not these variables, so this changes nothing there.
const AMBIENT_SSH_VARIABLES = ["SSH_AUTH_SOCK", "SSH_AGENT_PID"];

function removeSshAgentVariables(): void {
	if (state.savedSshEnv) return;
	const saved = new Map<string, string>();
	for (const name of AMBIENT_SSH_VARIABLES) {
		const value = process.env[name];
		if (value === undefined) continue;
		saved.set(name, value);
		delete process.env[name];
	}
	state.savedSshEnv = saved;
}

function restoreSshAgentVariables(): void {
	const saved = state.savedSshEnv;
	state.savedSshEnv = undefined;
	// A variable set again while the vault was unlocked (by this process's own
	// code) is kept: only an absent one gets the saved value back.
	for (const [name, value] of saved ?? []) if (process.env[name] === undefined) process.env[name] = value;
}

export function setVaultBroker(broker: VaultBroker): void {
	if (state.broker && state.broker !== broker && !state.broker.locked) state.stopped = state.broker.stop();
	state.broker = broker;
	state.sessions.clear();
	// Whatever locks the broker (Lock, a broken channel, a stuck or exited
	// broker) ends every switch and gives the SSH agent variables back.
	broker.onLocked(() => {
		if (state.broker !== broker) return;
		state.broker = undefined;
		state.sessions.clear();
		state.stopped = broker.stop();
		restoreSshAgentVariables();
		removeVaultLoginFiles();
		vaultChanged();
	});
	if (!broker.locked) removeSshAgentVariables();
	vaultChanged();
}

/**
 * Unlocks the vault: waits until a previous broker has exited, then starts a
 * new one. The passphrase is only passed on; a failed unlock changes nothing.
 */
export async function unlockVault(passphrase: string, options: VaultBrokerOptions = {}): Promise<void> {
	await state.stopped;
	setVaultBroker(await unlockVaultBroker(passphrase, options));
}

/** Stops the broker and waits for it to exit (bounded): every switch of every session turns off. */
export async function lockVault(): Promise<void> {
	const broker = state.broker;
	state.broker = undefined;
	state.sessions.clear();
	restoreSshAgentVariables();
	removeVaultLoginFiles();
	if (broker) {
		state.stopped = broker.stop();
		vaultChanged();
	}
	await state.stopped;
}

// vault_login session files hold live session cookies. They live in one
// private directory under the OS temp directory (never inside the vault
// directory, whose paths the guard blocks for the agent), created on first
// need, and are removed with it on lock, session shutdown and process exit.
// A process that is killed emits no exit event, so the directory name carries
// the owning process id and the next start removes directories of processes
// that no longer run.
const LOGIN_DIR_PREFIX = "gentle-vault-login-";
// mkdtemp appends six characters.
const LOGIN_DIR_NAME = /^gentle-vault-login-(\d+)-[A-Za-z0-9]{6}$/;
const RESTRICT_FAILED = "vault_login: the session directory could not be restricted to the current user; nothing was kept.";

let icaclsOverride: string | undefined;
/** Test seam: the icacls program used on Windows; undefined restores %SystemRoot%\System32\icacls.exe. */
export function setVaultLoginIcaclsPath(path: string | undefined): void {
	icaclsOverride = path;
}

/**
 * On Windows modes do nothing and a new directory inherits the temp
 * directory's ACL; this replaces it with full control for the current user
 * only. icacls comes from System32, never from PATH.
 */
function restrictToCurrentUser(dir: string): void {
	if (process.platform !== "win32") {
		chmodSync(dir, 0o700);
		return;
	}
	const icacls = icaclsOverride ?? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "icacls.exe");
	const { username } = userInfo();
	const user = process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\${username}` : username;
	execFileSync(icacls, [dir, "/inheritance:r", "/grant:r", `${user}:(OI)(CI)F`], { stdio: "ignore", windowsHide: true });
}

/** The private login directory, created on first need; synchronous so a removal cannot interleave. */
export function vaultLoginDirectory(): string {
	if (!state.loginExitHook) {
		state.loginExitHook = true;
		process.once("exit", removeVaultLoginFiles);
	}
	if (state.loginDir === undefined) {
		const dir = mkdtempSync(join(tmpdir(), `${LOGIN_DIR_PREFIX}${process.pid}-`));
		try {
			restrictToCurrentUser(dir);
		} catch {
			rmSync(dir, { recursive: true, force: true });
			throw new Error(RESTRICT_FAILED);
		}
		state.loginDir = dir;
	}
	return state.loginDir;
}

function processIsAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

/**
 * Removes login directories left by Gentle Shell processes that no longer run
 * (killed before their exit hook). Only names of this scheme are touched; a
 * link or junction is removed as a link, never followed.
 */
export function removeStaleVaultLoginDirectories(): void {
	let names: string[];
	try { names = readdirSync(tmpdir()); } catch { return; }
	for (const name of names) {
		const match = LOGIN_DIR_NAME.exec(name);
		if (!match || processIsAlive(Number(match[1]))) continue;
		const path = join(tmpdir(), name);
		try {
			const stat = lstatSync(path);
			if (stat.isSymbolicLink()) {
				// A directory link or junction on Windows is removed with rmdir, elsewhere with unlink.
				try { unlinkSync(path); } catch { rmdirSync(path); }
			} else if (stat.isDirectory()) rmSync(path, { recursive: true, force: true });
		} catch { /* Another process may be removing it too. */ }
	}
}

/** Changes whenever the login files are removed; a login compares it before and after its run. */
export function vaultLoginGeneration(): number {
	return state.loginGeneration ?? 0;
}

/** Removes every vault_login session file and their directory. */
export function removeVaultLoginFiles(): void {
	state.loginGeneration = vaultLoginGeneration() + 1;
	const dir = state.loginDir;
	state.loginDir = undefined;
	if (dir !== undefined) {
		try { rmSync(dir, { recursive: true, force: true }); } catch { /* Best effort: nothing else can be done at lock or exit. */ }
	}
}

/**
 * A valid broker session name (1-64 of letters, digits, `.`, `_`, `-`, starting
 * with a letter or digit), stable for a Gentle Shell session id.
 */
export function vaultSessionName(sessionId: string): string {
	return `gs-${createHash("sha256").update(sessionId).digest("hex").slice(0, 32)}`;
}

// The broker refuses a second session under a name it already has, so the
// name and token are kept per session id for the life of the broker; Pi's
// /resume builds a new session manager for the same id. A switch turned on in
// one session id is never usable from another: the names differ.
function currentSession(ctx: Pick<ExtensionContext, "sessionManager">): VaultSession {
	const id = ctx.sessionManager.getSessionId();
	if (!id) throw new Error("The vault needs an active session.");
	let session = state.sessions.get(id);
	if (!session) {
		session = { name: vaultSessionName(id) };
		state.sessions.set(id, session);
	}
	return session;
}

/** This session's broker session name; no broker call. */
export function vaultSessionNameFor(ctx: Pick<ExtensionContext, "sessionManager">): string {
	return currentSession(ctx).name;
}

/**
 * This session's broker session, created on first need. The token stays in
 * this process's memory; only a `vault ssh` child receives it.
 */
export async function ensureVaultSession(ctx: Pick<ExtensionContext, "sessionManager">): Promise<{ name: string; token: string }> {
	const broker = vaultBroker();
	if (!broker) throw new Error("The Engram vault is locked.");
	const session = currentSession(ctx);
	const pending = session.token ??= broker.session(session.name);
	try {
		return { name: session.name, token: await pending };
	} catch (error) {
		if (session.token === pending) session.token = undefined;
		throw error;
	}
}

/**
 * Turns one entry on (grant, creating this session's broker session on first
 * need) or off (revoke) for the current session. The one way both the
 * terminal panel and the desktop app change a switch.
 */
export async function setVaultSwitch(ctx: Pick<ExtensionContext, "sessionManager">, entry: string, on: boolean): Promise<void> {
	const broker = vaultBroker();
	if (!broker) throw new Error("The Engram vault is locked.");
	try {
		if (on) {
			const { name } = await ensureVaultSession(ctx);
			await broker.grant(name, entry);
		} else await broker.revoke(vaultSessionNameFor(ctx), entry);
	} finally {
		vaultChanged();
	}
}

/**
 * The switches of one broker session: `on` are the entries granted and not
 * changed since (the only ones the agent may use), `changed` the granted ones
 * whose destination changed and that need switching on again.
 */
export function vaultSwitches(sessions: readonly VaultGrantSession[], name: string): { on: Set<string>; changed: Set<string> } {
	const session = sessions.find((item) => item.name === name);
	const changed = new Set(session?.changed ?? []);
	return { on: new Set((session?.entries ?? []).filter((entry) => !changed.has(entry))), changed };
}
