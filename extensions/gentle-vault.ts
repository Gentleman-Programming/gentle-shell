// Engram Vault in Gentle Shell (odd/tasks/engram-vault.md).
//
// The user unlocks the vault once in /gentle:vault (hidden passphrase input),
// Gentle Shell starts `engram vault serve --stdio` as a child, and the user
// switches entries on per session. The agent gets two tools that use a
// switched-on entry without ever seeing a credential or the session token:
// vault_entries lists what is on, and vault_ssh runs `engram vault ssh` with
// the token set only in that one child's environment.
//
// Honest limit (Engram docs/VAULT-DESIGN.md): the agent runs as the same OS
// user as the broker and Gentle Shell is not an OS sandbox. This keeps
// credentials out of the model's hands; it does not make theft impossible.
import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, truncateTail, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DEFAULT_VAULT_LAUNCHER, type VaultEntry, type VaultLauncher } from "../lib/vault-broker.ts";
import { openVaultPanel, vaultEntryDestination } from "../lib/vault-panel.ts";
import { ensureVaultSession, lockVault, vaultBroker, vaultSessionNameFor, vaultSwitches } from "../lib/vault-state.ts";

export interface GentleVaultDeps {
	launcher?: VaultLauncher;
	env?: NodeJS.ProcessEnv;
}

const CONTROL = "The user switches vault entries on and off with /gentle:vault; do not ask the user for credentials, passwords, keys or tokens.";
const LOCKED = `The Engram vault is locked, so no vault entries are available. ${CONTROL}`;

function text(value: string, details: Record<string, unknown> = {}) {
	return { content: [{ type: "text" as const, text: value }], details };
}

/** The entries switched on for this session (granted and not changed since), with their metadata. */
async function switchedOnEntries(ctx: Pick<ExtensionContext, "sessionManager">): Promise<VaultEntry[] | undefined> {
	const broker = vaultBroker();
	if (!broker) return undefined;
	const { on } = vaultSwitches(await broker.grants(), vaultSessionNameFor(ctx));
	if (on.size === 0) return [];
	return (await broker.entries()).filter((entry) => on.has(entry.name));
}

// What vault_ssh returns stays within Pi's tool output limits. The exit status
// line, the two stream headers and the notes get a fixed reserve; the streams
// share the rest.
const RESERVED_BYTES = 512;
const RESERVED_LINES = 8;
/** Bytes both streams together may show; also the most one stream keeps while it runs. */
export const VAULT_SSH_STREAM_MAX_BYTES = DEFAULT_MAX_BYTES - RESERVED_BYTES;
const STREAM_MAX_LINES = DEFAULT_MAX_LINES - RESERVED_LINES;
// After an abort: wait this long for the child, then kill it forcefully, then
// settle as aborted at most this long after that.
const ABORT_GRACE_MS = 3_000;

/**
 * The last `cap` bytes of a stream, kept as it arrives so memory stays
 * bounded however much the remote command prints. Decoded as UTF-8 only at
 * the end, from a character boundary.
 */
class StreamTail {
	cut = false;
	readonly #cap: number;
	#chunks: Buffer[] = [];
	#bytes = 0;
	constructor(cap: number) {
		this.#cap = cap;
	}
	push(chunk: Buffer): void {
		this.#chunks.push(chunk);
		this.#bytes += chunk.length;
		if (this.#bytes > 2 * this.#cap) this.#compact();
	}
	text(): string {
		this.#compact();
		return Buffer.concat(this.#chunks).toString("utf8");
	}
	#compact(): void {
		if (this.#bytes <= this.#cap) return;
		const all = Buffer.concat(this.#chunks);
		let start = all.length - this.#cap;
		// Never start inside a UTF-8 character (continuation bytes are 10xxxxxx).
		while (start < all.length && (all[start]! & 0xc0) === 0x80) start += 1;
		const kept = Buffer.from(all.subarray(start));
		this.#chunks = [kept];
		this.#bytes = kept.length;
		this.cut = true;
	}
}

// A cut tail that starts with fewer characters of the token than this reveals
// too little to matter, and matching shorter fragments would corrupt ordinary
// output (one hex digit matches often).
const MIN_REDACTED_FRAGMENT = 16;

/**
 * Replaces the token in kept output. When the kept tail was cut it may start
 * inside the token; a leading fragment of at least 16 of its last characters
 * is redacted too.
 */
export function redactToken(text: string, token: string, cut: boolean): string {
	let clean = text.split(token).join("[redacted]");
	if (cut) {
		for (let length = token.length - 1; length >= MIN_REDACTED_FRAGMENT; length -= 1) {
			if (clean.startsWith(token.slice(-length))) {
				clean = `[redacted]${clean.slice(length)}`;
				break;
			}
		}
	}
	return clean;
}

/** Splits `total` between two needs: each gets what it needs if it fits, else at least half. */
function splitBudget(first: number, second: number, total: number): [number, number] {
	if (first + second <= total) return [first, second];
	const half = Math.floor(total / 2);
	if (first <= half) return [first, total - first];
	if (second <= half) return [total - second, second];
	return [half, total - half];
}

/** The tool result: exit status and both headers always, then the end of each stream within the budget. */
function formatSshResult(exitCode: number | null, streams: { stdout: { text: string; cut: boolean }; stderr: { text: string; cut: boolean } }) {
	const { stdout, stderr } = streams;
	const [stdoutBytes, stderrBytes] = splitBudget(Buffer.byteLength(stdout.text), Buffer.byteLength(stderr.text), VAULT_SSH_STREAM_MAX_BYTES);
	const [stdoutLines, stderrLines] = splitBudget(stdout.text.split("\n").length, stderr.text.split("\n").length, STREAM_MAX_LINES);
	const shown = {
		stdout: truncateTail(stdout.text, { maxBytes: stdoutBytes, maxLines: stdoutLines }),
		stderr: truncateTail(stderr.text, { maxBytes: stderrBytes, maxLines: stderrLines }),
	};
	const notes = (["stdout", "stderr"] as const)
		.filter((name) => streams[name].cut || shown[name].truncated)
		.map((name) => `[${name} cut: only its last ${shown[name].outputBytes} bytes are shown]`);
	const truncated = notes.length > 0;
	const body = [...notes, `exit status: ${exitCode ?? "unknown"}`, "--- stdout ---", shown.stdout.content, "--- stderr ---", shown.stderr.content].join("\n");
	return text(body, { exitCode, truncated });
}

function startError(error: NodeJS.ErrnoException, cwd: string | undefined): Error {
	// Node reports a missing working directory with the same ENOENT as a missing program.
	if (error.code === "ENOENT" && cwd !== undefined && !isDirectory(cwd)) return new Error(`vault_ssh could not start: the working directory ${JSON.stringify(cwd)} no longer exists.`);
	if (error.code === "ENOENT") return new Error("The engram program was not found on PATH.");
	return new Error(`vault_ssh could not start engram: ${error.message}`);
}

function isDirectory(path: string): boolean {
	try { return statSync(path).isDirectory(); } catch { return false; }
}

function runVaultSsh(launcher: VaultLauncher, entry: string, command: string, token: string, cwd: string | undefined, signal: AbortSignal | undefined) {
	return new Promise<{ stdout: StreamTail; stderr: StreamTail; exitCode: number | null; aborted: boolean }>((resolve, reject) => {
		if (signal?.aborted) return reject(new Error("vault_ssh was aborted."));
		if (cwd !== undefined && !isDirectory(cwd)) return reject(startError(Object.assign(new Error("missing cwd"), { code: "ENOENT" }), cwd));
		// The token goes only into this child's environment; the rest is this
		// process's environment (without the SSH agent variables while unlocked:
		// the child talks to the broker, not to the agent).
		const child = spawn(launcher.command, [...launcher.args, "vault", "ssh", entry, "--", command], {
			cwd,
			env: { ...process.env, ENGRAM_VAULT_SESSION: token },
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
		});
		const stdout = new StreamTail(VAULT_SSH_STREAM_MAX_BYTES), stderr = new StreamTail(VAULT_SSH_STREAM_MAX_BYTES);
		let aborted = false, settled = false;
		const timers: NodeJS.Timeout[] = [];
		const finish = (exitCode: number | null) => {
			if (settled) return;
			settled = true;
			signal?.removeEventListener("abort", onAbort);
			for (const timer of timers) clearTimeout(timer);
			resolve({ stdout, stderr, exitCode, aborted });
		};
		child.stdout!.on("data", (chunk: Buffer) => stdout.push(chunk));
		child.stderr!.on("data", (chunk: Buffer) => stderr.push(chunk));
		const onAbort = () => {
			aborted = true;
			child.kill();
			// A child that ignores the first signal is killed forcefully (on
			// Windows the first kill already terminates it); the call settles as
			// aborted even if no exit is ever reported.
			timers.push(setTimeout(() => {
				if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
				timers.push(setTimeout(() => finish(null), ABORT_GRACE_MS));
			}, ABORT_GRACE_MS));
		};
		signal?.addEventListener("abort", onAbort, { once: true });
		child.once("error", (error: NodeJS.ErrnoException) => {
			if (settled) return;
			settled = true;
			signal?.removeEventListener("abort", onAbort);
			for (const timer of timers) clearTimeout(timer);
			reject(startError(error, cwd));
		});
		child.once("close", (exitCode) => finish(exitCode));
	});
}

export function createGentleVaultExtension(deps: GentleVaultDeps = {}) {
	const launcher = deps.launcher ?? DEFAULT_VAULT_LAUNCHER;
	const env = deps.env ?? process.env;
	return function gentleVault(pi: ExtensionAPI): void {
		// Subagents get no vault tools: the vault and its switches belong to the
		// primary session the user drives.
		if (env.GENTLE_PI_AGENTS_CHILD === "1") return;

		pi.registerCommand("gentle:vault", {
			description: "Engram vault: unlock it once (hidden passphrase input) and switch entries on or off for this session.",
			handler: async (args, ctx) => {
				// Never echo arguments: someone may have typed the passphrase there.
				if (typeof args === "string" && args.trim() !== "" && ctx.hasUI) ctx.ui.notify("/gentle:vault takes no arguments and ignored them. The passphrase is asked separately, with hidden input.", "warning");
				await openVaultPanel(ctx, { launcher });
			},
		});

		pi.registerTool({
			name: "vault_entries",
			label: "Vault entries",
			description: `List the Engram vault entries the user switched on for this session (name, kind, destination). Credentials are never available to you; you can only use an entry through tools such as vault_ssh. ${CONTROL}`,
			parameters: { type: "object", additionalProperties: false, properties: {} } as never,
			async execute(_id, _params, _signal, _onUpdate, ctx) {
				const entries = await switchedOnEntries(ctx);
				if (entries === undefined) return text(LOCKED);
				if (entries.length === 0) return text(`No vault entries are switched on for this session. ${CONTROL}`);
				const lines = entries.map((entry) => {
					const destination = vaultEntryDestination(entry);
					return `- ${entry.name} · ${entry.kind}${destination ? ` · ${destination}` : ""}`;
				});
				return text(`Vault entries switched on for this session:\n${lines.join("\n")}\nUse ssh-target entries with vault_ssh.`, { entries: entries.map((entry) => ({ name: entry.name, kind: entry.kind, destination: vaultEntryDestination(entry) })) });
			},
		});

		pi.registerTool({
			name: "vault_ssh",
			label: "Vault SSH",
			description: `Run one command on an SSH target from the Engram vault that the user switched on for this session. The vault broker connects with the user's credentials; you never see them. Direct ssh, scp, sftp and slogin are blocked whenever an Engram vault exists; use this tool instead. ${CONTROL}`,
			parameters: {
				type: "object",
				additionalProperties: false,
				required: ["entry", "command"],
				properties: {
					entry: { type: "string", description: "Name of a switched-on ssh-target entry (see vault_entries)." },
					command: { type: "string", description: "The command line to run on the remote host." },
				},
			} as never,
			async execute(_id, params, signal, _onUpdate, ctx) {
				const input = params as { entry?: unknown; command?: unknown };
				if (typeof input.entry !== "string" || input.entry.trim() === "") throw new Error("vault_ssh requires an entry name.");
				if (typeof input.command !== "string" || input.command.trim() === "") throw new Error("vault_ssh requires a command.");
				const entries = await switchedOnEntries(ctx);
				if (entries === undefined) throw new Error(LOCKED);
				const entry = entries.find((item) => item.name === input.entry);
				if (!entry) throw new Error(`Vault entry ${JSON.stringify(input.entry)} is not switched on for this session. ${CONTROL}`);
				if (entry.kind !== "ssh-target") throw new Error(`Vault entry ${JSON.stringify(entry.name)} is a ${entry.kind}, not an ssh-target.`);
				const { token } = await ensureVaultSession(ctx);
				const result = await runVaultSsh(launcher, entry.name, input.command, token, ctx.cwd, signal);
				// A defensive redaction: nothing the remote side prints should know the token.
				const stdout = redactToken(result.stdout.text(), token, result.stdout.cut);
				const stderr = redactToken(result.stderr.text(), token, result.stderr.cut);
				if (result.aborted) throw new Error("vault_ssh was aborted.");
				// `engram vault ssh` refuses with exit status 1 and one `engram vault:` line.
				if (result.exitCode === 1 && stdout === "" && /^engram vault: /.test(stderr)) throw new Error(stderr.trim());
				return formatSshResult(result.exitCode, { stdout: { text: stdout, cut: result.stdout.cut }, stderr: { text: stderr, cut: result.stderr.cut } });
			},
		});

		// The broker also stops when this process exits (its stdin closes).
		pi.on("session_shutdown", async (event) => {
			if ((event as { reason?: string }).reason === "quit") await lockVault();
		});
	};
}

export default function gentleVaultExtension(pi: ExtensionAPI): void {
	createGentleVaultExtension()(pi);
}
