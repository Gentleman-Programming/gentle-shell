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
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { unlockVaultBroker, type VaultBroker, type VaultBrokerOptions, type VaultGrantSession } from "./vault-broker.ts";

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
}

const stateKey = Symbol.for("gentle-pi.vault.state");
const state: VaultProcessState = ((globalThis as typeof globalThis & { [stateKey]?: VaultProcessState })[stateKey] ??= { sessions: new Map() });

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
	});
	if (!broker.locked) removeSshAgentVariables();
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
	if (broker) state.stopped = broker.stop();
	await state.stopped;
}

// vault_login session files hold live session cookies. They live in one
// private directory under the OS temp directory (never inside the vault
// directory, whose paths the guard blocks for the agent), created on first
// need, and are removed with it on lock, session shutdown and process exit.

/** The private login directory (mode 0o700), created on first need; synchronous so a removal cannot interleave. */
export function vaultLoginDirectory(): string {
	if (!state.loginExitHook) {
		state.loginExitHook = true;
		process.once("exit", removeVaultLoginFiles);
	}
	if (state.loginDir === undefined) {
		const dir = mkdtempSync(join(tmpdir(), "gentle-vault-login-"));
		chmodSync(dir, 0o700);
		state.loginDir = dir;
	}
	return state.loginDir;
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
 * The switches of one broker session: `on` are the entries granted and not
 * changed since (the only ones the agent may use), `changed` the granted ones
 * whose destination changed and that need switching on again.
 */
export function vaultSwitches(sessions: readonly VaultGrantSession[], name: string): { on: Set<string>; changed: Set<string> } {
	const session = sessions.find((item) => item.name === name);
	const changed = new Set(session?.changed ?? []);
	return { on: new Set((session?.entries ?? []).filter((entry) => !changed.has(entry))), changed };
}
