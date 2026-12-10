// Client for `engram vault serve --stdio`, protocol version 2: the Engram
// vault broker started as a child process (Engram docs/VAULT.md, "Driving the
// broker from a harness").
//
// Stdin line 1 is the passphrase, line 2 a channel key this client generates
// per start (32 random bytes as 64 lowercase hex). Every later line in both
// directions is `<mac> <json>`, mac = HMAC-SHA256(key bytes, label + json)
// with the label `engram-vault-stdio req\n` for requests and
// `engram-vault-stdio resp\n` for answers. The pipe is not private (another
// process of the same user may reach it), so a line that does not verify is
// never acted on: the channel counts as broken and the vault is locked. Only
// an error before the broker read the key is a bare `{"error":...}` line.
// Request ids strictly increase from 1. Session tokens never travel on the
// pipe: this client generates each token and sends only its SHA-256.
// End of file on its stdin stops the broker. No Pi imports: unit-testable.
//
// Secrets: the passphrase is written once and kept in no field; the channel
// key and tokens stay in memory only. No error message ever carries the
// passphrase, the key or a token (errors carry the broker's own `error` text
// or a fixed message).
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createInterface } from "node:readline";

export interface VaultLauncher {
	/** Program to run; `engram` on PATH by default. */
	command: string;
	/** Arguments placed before the `vault ...` arguments (a test seam). */
	args: readonly string[];
}

export const DEFAULT_VAULT_LAUNCHER: VaultLauncher = Object.freeze({ command: "engram", args: Object.freeze([]) as readonly string[] });

export type VaultEntryKind = "ssh-target" | "http-credential" | "web-login";

export interface VaultEntry {
	name: string;
	kind: VaultEntryKind | string;
	metadata?: {
		host?: string;
		port?: number;
		user?: string;
		allowed_hosts?: string[];
		allowed_origin?: string;
		header_template?: string;
	};
	has_secret?: boolean;
}

export interface VaultGrantSession {
	name: string;
	entries: string[];
	/** Granted entries whose destination changed since the grant; they no longer work until granted again. */
	changed?: string[];
}

export interface VaultBrokerOptions {
	launcher?: VaultLauncher;
	readyTimeoutMs?: number;
	requestTimeoutMs?: number;
}

// Bounded waits, so a dead or stuck broker cannot hang the UI or a tool call.
// The ready wait covers the key derivation (PBKDF2, 600,000 iterations) on a
// slow machine; a request is a local in-memory operation.
const DEFAULT_READY_TIMEOUT_MS = 30_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
// After stdin closes the broker exits by itself; a kill follows only if it does not.
const STOP_GRACE_MS = 3_000;
// After a kill the exit is normally immediate; stop() does not wait longer than this for it.
const KILL_WAIT_MS = 2_000;

const REQUEST_LABEL = "engram-vault-stdio req\n";
const REPLY_LABEL = "engram-vault-stdio resp\n";
const BROKEN_CHANNEL = "The vault broker channel failed authentication; the vault was locked.";

function mac(key: Buffer, label: string, json: string): Buffer {
	return createHmac("sha256", key).update(label).update(json, "utf8").digest();
}

/** The JSON of a `<mac> <json>` broker line, or undefined when it does not verify. */
function openReply(key: Buffer, line: string): string | undefined {
	const match = /^([0-9a-f]{64}) (.*)$/s.exec(line.endsWith("\r") ? line.slice(0, -1) : line);
	if (!match) return undefined;
	const got = Buffer.from(match[1]!, "hex");
	return timingSafeEqual(got, mac(key, REPLY_LABEL, match[2]!)) ? match[2] : undefined;
}

type Pending = { resolve(value: Record<string, unknown>): void; reject(error: Error): void; timer: NodeJS.Timeout };

export class VaultBroker {
	readonly socket: string;
	readonly dir: string;
	readonly #child: ChildProcess;
	readonly #pending = new Map<number, Pending>();
	readonly #lockedListeners = new Set<() => void>();
	readonly #requestTimeoutMs: number;
	readonly #exited: Promise<void>;
	readonly #key: Buffer;
	#nextId = 1;
	#lockedReason: string | undefined;

	constructor(child: ChildProcess, key: Buffer, ready: { socket: string; dir: string }, lines: ReturnType<typeof createInterface>, exited: Promise<void>, requestTimeoutMs: number) {
		this.#child = child;
		this.#key = key;
		this.socket = ready.socket;
		this.dir = ready.dir;
		this.#requestTimeoutMs = requestTimeoutMs;
		this.#exited = exited;
		lines.on("line", (line) => this.#answer(line));
		void exited.then(() => this.#lock("The vault broker stopped; the vault is locked."));
	}

	get locked(): boolean {
		return this.#lockedReason !== undefined;
	}

	/** Called once when the broker stops or fails; every switch is off from then on. */
	onLocked(listener: () => void): () => void {
		if (this.locked) {
			listener();
			return () => {};
		}
		this.#lockedListeners.add(listener);
		return () => this.#lockedListeners.delete(listener);
	}

	/**
	 * Creates a broker session and returns its token, generated here (32 random
	 * bytes as 64 lowercase hex). Only the token's SHA-256 is sent to the broker.
	 */
	async session(name: string): Promise<string> {
		const token = randomBytes(32).toString("hex");
		await this.#request({ op: "session", name, token_sha256: createHash("sha256").update(token).digest("hex") });
		return token;
	}

	async grant(session: string, entry: string): Promise<void> {
		await this.#request({ op: "grant", session, entry });
	}

	async revoke(session: string, entry: string): Promise<void> {
		await this.#request({ op: "revoke", session, entry });
	}

	async grants(): Promise<VaultGrantSession[]> {
		const answer = await this.#request({ op: "grants" });
		if (!Array.isArray(answer.sessions)) throw new Error("Vault broker returned a malformed grants answer.");
		return answer.sessions as VaultGrantSession[];
	}

	async entries(): Promise<VaultEntry[]> {
		const answer = await this.#request({ op: "entries" });
		if (!Array.isArray(answer.entries)) throw new Error("Vault broker returned a malformed entries answer.");
		return answer.entries as VaultEntry[];
	}

	/**
	 * Locks the vault: closes the broker's stdin, kills it if it does not exit
	 * within the grace period, and resolves once it exited (bounded), so a new
	 * unlock right after does not meet the old broker still holding the vault.
	 */
	async stop(): Promise<void> {
		this.#lock("The vault is locked.");
		this.#child.stdin?.end();
		const kill = setTimeout(() => this.#child.kill(), STOP_GRACE_MS);
		let giveUp: NodeJS.Timeout | undefined;
		await Promise.race([this.#exited, new Promise<void>((done) => { giveUp = setTimeout(done, STOP_GRACE_MS + KILL_WAIT_MS); })]);
		clearTimeout(kill);
		clearTimeout(giveUp);
	}

	#request(body: Record<string, unknown>): Promise<Record<string, unknown>> {
		if (this.#lockedReason !== undefined) return Promise.reject(new Error(this.#lockedReason));
		const id = this.#nextId++;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				// Answers arrive in request order; a missing one means the broker is
				// stuck, so it is stopped rather than left half-working.
				this.#pending.delete(id);
				reject(new Error("The vault broker did not answer in time; the vault was locked."));
				void this.stop();
			}, this.#requestTimeoutMs);
			this.#pending.set(id, { resolve, reject, timer });
			const json = JSON.stringify({ id, ...body });
			this.#child.stdin?.write(`${mac(this.#key, REQUEST_LABEL, json).toString("hex")} ${json}\n`);
		});
	}

	#answer(line: string): void {
		if (this.#lockedReason !== undefined) return;
		const json = openReply(this.#key, line);
		let answer: Record<string, unknown> | undefined;
		try { answer = json === undefined ? undefined : JSON.parse(json) as Record<string, unknown>; }
		catch { answer = undefined; }
		// An unverified line, or a verified one that answers no request of ours
		// (the broker's id 0 refusals), means someone else is on the channel.
		const id = answer?.id;
		const pending = typeof id === "number" ? this.#pending.get(id) : undefined;
		if (!answer || !pending) {
			this.#lock(BROKEN_CHANNEL);
			this.#child.stdin?.end();
			this.#child.kill();
			return;
		}
		this.#pending.delete(id as number);
		clearTimeout(pending.timer);
		if (answer.ok === true) pending.resolve(answer);
		else pending.reject(new Error(`Vault broker: ${typeof answer.error === "string" ? answer.error : "request failed"}`));
	}

	#lock(reason: string): void {
		if (this.#lockedReason !== undefined) return;
		this.#lockedReason = reason;
		for (const [id, pending] of this.#pending) {
			clearTimeout(pending.timer);
			pending.reject(new Error(reason));
			this.#pending.delete(id);
		}
		for (const listener of this.#lockedListeners) {
			try { listener(); } catch { /* A listener failure must not keep the vault open. */ }
		}
		this.#lockedListeners.clear();
	}
}

/**
 * Starts the broker and unlocks the vault. The child inherits this process's
 * environment as it is at this moment (the user's SSH agent variables
 * included): the broker is the process that uses the user's SSH agent. The
 * passphrase is written as the first stdin line and not kept.
 *
 * This function creates no closure: every listener lives in awaitReady, so
 * nothing that outlives this call (the broker's listeners last as long as the
 * broker) can reach the passphrase.
 */
export function unlockVaultBroker(passphrase: string, options: VaultBrokerOptions = {}): Promise<VaultBroker> {
	const launcher = options.launcher ?? DEFAULT_VAULT_LAUNCHER;
	let child: ChildProcess;
	try {
		child = spawn(launcher.command, [...launcher.args, "vault", "serve", "--stdio"], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
	} catch (error) {
		return Promise.reject(spawnError(error));
	}
	const key = randomBytes(32);
	const ready = awaitReady(child, key, options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS, options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
	child.stdin?.write(`${passphrase}\n${key.toString("hex")}\n`);
	return ready;
}

/** Waits for the broker's ready line; never sees the passphrase. */
function awaitReady(child: ChildProcess, key: Buffer, readyTimeoutMs: number, requestTimeoutMs: number): Promise<VaultBroker> {
	return new Promise((resolve, reject) => {
		let settled = false;
		const exited = new Promise<void>((done) => {
			child.once("exit", () => done());
			child.once("error", () => done());
		});
		const lines = createInterface({ input: child.stdout! });
		const fail = (error: Error) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			lines.close();
			child.stdin?.destroy();
			child.kill();
			reject(error);
		};
		const timer = setTimeout(() => fail(new Error("The vault broker did not answer the unlock in time.")), readyTimeoutMs);
		const onError = (error: Error) => fail(spawnError(error));
		const onExit = (code: number | null) => fail(new Error(`The vault broker exited before it was ready (exit code ${code ?? "unknown"}).`));
		child.once("error", onError);
		child.once("exit", onExit);
		// A broker that exits early closes the pipe; the exit event reports it.
		child.stdin?.on("error", () => {});
		const onFirstLine = (line: string) => {
			let answer: Record<string, unknown>;
			// A bare line is an error from before the broker read the key: a failed start.
			if (line.startsWith("{")) {
				try { answer = JSON.parse(line) as Record<string, unknown>; }
				catch { return fail(new Error("The vault broker sent an unreadable answer to the unlock.")); }
				return fail(new Error(`Vault unlock failed: ${typeof answer.error === "string" ? answer.error : "the broker did not start"}`));
			}
			const json = openReply(key, line);
			if (json === undefined) return fail(new Error("The vault broker's answer to the unlock failed authentication; the vault stays locked."));
			try { answer = JSON.parse(json) as Record<string, unknown>; }
			catch { return fail(new Error("The vault broker sent an unreadable answer to the unlock.")); }
			if (typeof answer.error === "string") return fail(new Error(`Vault unlock failed: ${answer.error}`));
			if (answer.ready !== true || typeof answer.socket !== "string" || typeof answer.dir !== "string") return fail(new Error("The vault broker sent a malformed ready answer."));
			settled = true;
			clearTimeout(timer);
			child.off("exit", onExit);
			child.off("error", onError);
			child.on("error", () => {});
			// Pi keeps the event loop alive; the broker must not keep an exiting shell alive.
			child.unref();
			for (const stream of [child.stdin, child.stdout] as const) (stream as unknown as { unref?(): void } | null)?.unref?.();
			resolve(new VaultBroker(child, key, { socket: answer.socket, dir: answer.dir }, lines, exited, requestTimeoutMs));
		};
		lines.once("line", onFirstLine);
	});
}

function spawnError(error: unknown): Error {
	if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return new Error("The engram program was not found. Install Engram and make sure `engram` is on PATH.");
	return new Error(`The vault broker could not start: ${error instanceof Error ? error.message : String(error)}`);
}
