// Engram Vault in Gentle Shell (odd/tasks/engram-vault.md).
//
// The user unlocks the vault once in /gentle:vault (hidden passphrase input),
// Gentle Shell starts `engram vault serve --stdio` as a child, and the user
// switches entries on per session. The agent gets tools that use a
// switched-on entry without ever seeing a credential or the session token:
// vault_entries lists what is on, vault_ssh runs `engram vault ssh`,
// vault_http runs `engram vault http` and vault_login runs `engram vault
// login`, each with the token set only in that one child's environment.
//
// Honest limit (Engram docs/VAULT-DESIGN.md): the agent runs as the same OS
// user as the broker and Gentle Shell is not an OS sandbox. This keeps
// credentials out of the model's hands; it does not make theft impossible.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, truncateTail, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DEFAULT_VAULT_LAUNCHER, type VaultEntry, type VaultLauncher } from "../lib/vault-broker.ts";
import { openVaultPanel, vaultEntryDestination, visibleText } from "../lib/vault-panel.ts";
import { ensureVaultSession, lockVault, removeStaleVaultLoginDirectories, removeVaultLoginFiles, setVaultOwner, vaultBroker, vaultLoginDirectory, vaultLoginGeneration, vaultSessionNameFor, vaultSwitches } from "../lib/vault-state.ts";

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

// What vault_ssh and vault_http return stays within Pi's tool output limits.
// The status line, the two section headers and the notes get a fixed reserve;
// the two streams share the rest.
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
	/** After a cut: whether the kept tail starts right after a line break. */
	startsAtLine = false;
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
		this.startsAtLine = start > 0 && all[start - 1] === 0x0a;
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

type Section = { name: string; text: string; cut: boolean; startsAtLine?: boolean };

/**
 * Two sections (stdout and stderr, or headers and body) shown in full when
 * they fit, else the end of each within the shared budget, with a note for
 * each one that was cut.
 */
function boundedSections(first: Section, second: Section) {
	const [firstBytes, secondBytes] = splitBudget(Buffer.byteLength(first.text), Buffer.byteLength(second.text), VAULT_SSH_STREAM_MAX_BYTES);
	const [firstLines, secondLines] = splitBudget(first.text.split("\n").length, second.text.split("\n").length, STREAM_MAX_LINES);
	const shown = [
		truncateTail(first.text, { maxBytes: firstBytes, maxLines: firstLines }),
		truncateTail(second.text, { maxBytes: secondBytes, maxLines: secondLines }),
	] as const;
	const notes = [first, second]
		.map((section, index) => (section.cut || shown[index]!.truncated ? `[${section.name} cut: only its last ${shown[index]!.outputBytes} bytes are shown]` : undefined))
		.filter((note): note is string => note !== undefined);
	return { first: shown[0].content, second: shown[1].content, notes };
}

/** The vault_ssh result: exit status and both headers always, then the end of each stream within the budget. */
function formatSshResult(exitCode: number | null, stdout: Section, stderr: Section) {
	const shown = boundedSections(stdout, stderr);
	const body = [...shown.notes, `exit status: ${exitCode ?? "unknown"}`, "--- stdout ---", shown.first, "--- stderr ---", shown.second].join("\n");
	return text(body, { exitCode, truncated: shown.notes.length > 0 });
}

function startError(tool: string, error: NodeJS.ErrnoException, cwd: string | undefined): Error {
	// Node reports a missing working directory with the same ENOENT as a missing program.
	if (error.code === "ENOENT" && cwd !== undefined && !isDirectory(cwd)) return new Error(`${tool} could not start: the working directory ${JSON.stringify(cwd)} no longer exists.`);
	if (error.code === "ENOENT") return new Error("The engram program was not found on PATH.");
	return new Error(`${tool} could not start engram: ${error.message}`);
}

function isDirectory(path: string): boolean {
	try { return statSync(path).isDirectory(); } catch { return false; }
}

interface VaultRun {
	stdout: StreamTail;
	stderr: StreamTail;
	/** The first line of stderr (at most STDERR_HEAD_BYTES), kept apart from the tail. */
	stderrHead: string;
	exitCode: number | null;
	aborted: boolean;
	/** The whole stdout, when the run captured it instead of keeping a tail. */
	captured?: Buffer;
	/** The captured stdout passed its cap and the child was stopped. */
	overflow: boolean;
}

interface VaultRunOptions {
	/** Written to the child's stdin, which is otherwise closed. */
	stdin?: string;
	/** Capture all of stdout up to this many bytes instead of a tail; past it the child is stopped. */
	captureStdout?: number;
}

// `engram vault http` starts stderr with `HTTP <status>`; it is kept apart so
// a large header block that overflows the tail cannot drop it.
const STDERR_HEAD_BYTES = 256;

/**
 * Runs one `engram vault ...` agent command (arguments as separate argv
 * elements, never a shell) with the session token on that child's standard
 * input, keeps a bounded tail of each output stream, and on abort kills
 * the child, forcefully if it does not exit.
 */
function runVaultCommand(tool: string, launcher: VaultLauncher, args: readonly string[], token: string, cwd: string | undefined, signal: AbortSignal | undefined, options: VaultRunOptions = {}) {
	const { stdin, captureStdout } = options;
	return new Promise<VaultRun>((resolve, reject) => {
		if (signal?.aborted) return reject(new Error(`${tool} was aborted.`));
		if (cwd !== undefined && !isDirectory(cwd)) return reject(startError(tool, Object.assign(new Error("missing cwd"), { code: "ENOENT" }), cwd));
		// The token is the first line of the child's standard input, never in
		// an environment, which other processes of the user can read. The rest
		// is this process's environment (without the SSH agent variables while
		// unlocked: the child talks to the broker, not to the agent).
		const child = spawn(launcher.command, [...launcher.args, ...args], {
			cwd,
			env: { ...process.env, ENGRAM_VAULT_SESSION: "-" },
			stdio: ["pipe", "pipe", "pipe"],
			windowsHide: true,
		});
		const stdout = new StreamTail(VAULT_SSH_STREAM_MAX_BYTES), stderr = new StreamTail(VAULT_SSH_STREAM_MAX_BYTES);
		let aborted = false, settled = false, stopping = false, overflow = false;
		const timers: NodeJS.Timeout[] = [];
		const captured: Buffer[] | undefined = captureStdout === undefined ? undefined : [];
		let capturedBytes = 0;
		const finish = (exitCode: number | null) => {
			if (settled) return;
			settled = true;
			signal?.removeEventListener("abort", onAbort);
			for (const timer of timers) clearTimeout(timer);
			resolve({ stdout, stderr, stderrHead: firstLine(Buffer.concat(head)), exitCode, aborted, overflow, captured: captured && Buffer.concat(captured) });
		};
		child.stdout!.on("data", (chunk: Buffer) => {
			if (captured === undefined) return stdout.push(chunk);
			if (overflow) return;
			capturedBytes += chunk.length;
			if (capturedBytes > captureStdout!) {
				overflow = true;
				captured.length = 0;
				stopChild();
				return;
			}
			captured.push(chunk);
		});
		const head: Buffer[] = [];
		let headBytes = 0;
		child.stderr!.on("data", (chunk: Buffer) => {
			if (headBytes < STDERR_HEAD_BYTES) {
				head.push(chunk.subarray(0, STDERR_HEAD_BYTES - headBytes));
				headBytes += head.at(-1)!.length;
			}
			stderr.push(chunk);
		});
		// A child that exits without reading reports through close; a broken pipe is not an error here.
		child.stdin!.on("error", () => {});
		child.stdin!.write(`${token}\n`);
		child.stdin!.end(stdin);
		const stopChild = () => {
			if (stopping) return;
			stopping = true;
			child.kill();
			// A child that ignores the first signal is killed forcefully (on
			// Windows the first kill already terminates it); the call settles as
			// aborted even if no exit is ever reported.
			timers.push(setTimeout(() => {
				if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
				timers.push(setTimeout(() => finish(null), ABORT_GRACE_MS));
			}, ABORT_GRACE_MS));
		};
		const onAbort = () => {
			aborted = true;
			stopChild();
		};
		signal?.addEventListener("abort", onAbort, { once: true });
		child.once("error", (error: NodeJS.ErrnoException) => {
			if (settled) return;
			settled = true;
			signal?.removeEventListener("abort", onAbort);
			for (const timer of timers) clearTimeout(timer);
			reject(startError(tool, error, cwd));
		});
		child.once("close", (exitCode) => finish(exitCode));
	});
}

function firstLine(bytes: Buffer): string {
	const end = bytes.indexOf(0x0a);
	return bytes.subarray(0, end < 0 ? bytes.length : end).toString("utf8").replace(/\r$/, "");
}

/** The switched-on entry of the given kind, or a tool error; never starts a process. */
async function switchedOnEntryOfKind(ctx: Pick<ExtensionContext, "sessionManager">, name: string, kind: string): Promise<VaultEntry> {
	const entries = await switchedOnEntries(ctx);
	if (entries === undefined) throw new Error(LOCKED);
	const entry = entries.find((item) => item.name === name);
	if (!entry) throw new Error(`Vault entry ${JSON.stringify(name)} is not switched on for this session. ${CONTROL}`);
	if (entry.kind !== kind) throw new Error(`Vault entry ${JSON.stringify(entry.name)} is a ${entry.kind}, not ${kind === "web-login" ? "a" : "an"} ${kind}.`);
	return entry;
}

/** Runs the command for a switched-on entry and returns both streams with the token redacted. */
async function runForEntry(tool: string, launcher: VaultLauncher, ctx: Pick<ExtensionContext, "sessionManager" | "cwd">, args: readonly string[], signal: AbortSignal | undefined, options: VaultRunOptions = {}) {
	const { token } = await ensureVaultSession(ctx);
	const result = await runVaultCommand(tool, launcher, args, token, ctx.cwd, signal, options);
	// A defensive redaction: nothing the remote side prints should know the token.
	const stdout = redactToken(result.stdout.text(), token, result.stdout.cut);
	const stderr = redactToken(result.stderr.text(), token, result.stderr.cut);
	if (result.aborted) throw new Error(`${tool} was aborted.`);
	return { exitCode: result.exitCode, stdout: { text: stdout, cut: result.stdout.cut }, stderr: { text: stderr, cut: result.stderr.cut, startsAtLine: result.stderr.startsAtLine }, stderrHead: redactToken(result.stderrHead, token, false), captured: result.captured, overflow: result.overflow };
}

/** The agent tool that uses each entry kind. */
const KIND_TOOLS: Record<string, string> = { "ssh-target": "vault_ssh", "http-credential": "vault_http", "web-login": "vault_login" };
const UNSAFE_HEADER_TEXT = /[\r\n\0]/;

/** The `engram vault http` arguments, checked before any process starts. */
function vaultHttpArgs(entry: string, input: { url?: unknown; method?: unknown; headers?: unknown; body?: unknown }): { args: string[]; body?: string } {
	if (typeof input.url !== "string" || input.url.trim() === "") throw new Error("vault_http requires a url.");
	// Engram's own parser has no `--`, so anything starting with "-" would be an option.
	if (input.url.startsWith("-")) throw new Error("vault_http: the url must not start with \"-\".");
	const method = input.method === undefined ? "GET" : input.method;
	if (typeof method !== "string" || !/^[A-Za-z]+$/.test(method)) throw new Error("vault_http: method must be a word such as GET or POST.");
	// Values go as `--name=value` in one argument, so a value starting with "-" stays a value.
	const args = ["vault", "http", entry, `--method=${method}`];
	if (input.headers !== undefined) {
		if (!Array.isArray(input.headers)) throw new Error("vault_http: headers must be a list of {name, value}.");
		for (const header of input.headers as { name?: unknown; value?: unknown }[]) {
			const name = header?.name, value = header?.value;
			if (typeof name !== "string" || typeof value !== "string" || name.trim() === "" || name.includes(":") || UNSAFE_HEADER_TEXT.test(name) || UNSAFE_HEADER_TEXT.test(value)) {
				throw new Error("vault_http: each header needs a name (no colon) and a value, without CR, LF or NUL characters.");
			}
			args.push(`--header=${name}: ${value}`);
		}
	}
	if (input.body !== undefined && typeof input.body !== "string") throw new Error("vault_http: body must be a string.");
	if (input.body !== undefined) args.push("--data-stdin");
	args.push(input.url);
	return { args, body: input.body as string | undefined };
}

/**
 * The vault_http result: `HTTP <status>`, the response headers, then the body
 * tail. `engram vault http` writes the status and headers to stderr, the body
 * to stdout, and `engram vault: <reason>` to stderr when it fails.
 */
function formatHttpResult(exitCode: number | null, body: Section, stderr: Section, stderrHead: string) {
	const lines = stderr.text.split("\n").filter((line) => line !== "");
	// The status comes from stderr's first line, kept apart from the bounded tail.
	const statusMatch = /^HTTP (\d{3})$/.exec(stderrHead);
	// While the tail is whole its first line is that status line; a cut tail
	// no longer has it and starts inside a header line, which is dropped.
	if (statusMatch && !stderr.cut && lines[0] === stderrHead) lines.shift();
	else if (stderr.cut && !stderr.startsAtLine) lines.shift();
	const failure = lines.filter((line) => line.startsWith("engram vault: ")).at(-1);
	// No response: a refusal, a failed request or a usage error is a tool error.
	if (!statusMatch) throw new Error(failure ?? (stderr.text.trim() || `engram vault http exited with status ${exitCode ?? "unknown"}.`));
	const headers = lines.filter((line) => !line.startsWith("engram vault: ")).join("\n");
	const shown = boundedSections({ name: "headers", text: headers, cut: stderr.cut }, body);
	const status = Number(statusMatch[1]);
	const parts = [`HTTP ${status}`, "--- headers ---", shown.first, "--- body ---", shown.second];
	if (exitCode !== 0) parts.push(`[the request did not finish: ${failure?.slice("engram vault: ".length) ?? `exit status ${exitCode ?? "unknown"}`}]`);
	parts.push(...shown.notes);
	return text(parts.join("\n"), { status, exitCode, truncated: shown.notes.length > 0 });
}

/** The most a login may hand back (Engram's own cap in cmd/engram/vault_login.go). */
export const VAULT_LOGIN_MAX_BYTES = 32 * 1024 * 1024;

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

/**
 * Writes the storage state `engram vault login` printed to a new file in the
 * private login directory (temporary name, mode 0o600, renamed when complete)
 * and returns what the model may see: the path, the origin and counts, never
 * anything from the file. A lock or session end during the login keeps nothing.
 */
function saveLoginSession(entry: VaultEntry, session: Buffer, generation: number) {
	let parsed: { cookies?: unknown; origins?: unknown };
	try { parsed = JSON.parse(session.toString("utf8")) as typeof parsed; } catch { parsed = {}; }
	if (!parsed || !Array.isArray(parsed.cookies) || !Array.isArray(parsed.origins)) throw new Error("vault_login: engram did not hand back a storage state; nothing was kept.");
	if (vaultLoginGeneration() !== generation) throw new Error("vault_login: the vault was locked or the session ended during the login; nothing was kept.");
	const dir = vaultLoginDirectory();
	// Only portable characters, at most 64 of them, so no name can leave the directory or reach a path limit.
	const base = `${entry.name.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64)}-${randomBytes(8).toString("hex")}.json`;
	const path = join(dir, base), temporary = join(dir, `${base}.tmp`);
	try {
		writeFileSync(temporary, session, { mode: 0o600, flag: "wx" });
		renameSync(temporary, path);
	} catch (error) {
		rmSync(temporary, { force: true });
		throw new Error(`vault_login could not save the session: ${error instanceof Error ? error.message : String(error)}`);
	}
	const origin = entry.metadata?.allowed_origin === undefined ? "its allowed origin" : visibleText(entry.metadata.allowed_origin);
	const body = [
		`Logged in with vault entry ${JSON.stringify(entry.name)} on ${origin}.`,
		`Session file: ${path}`,
		`It holds ${plural(parsed.cookies.length, "cookie")} and ${plural(parsed.origins.length, "origin")} with local storage.`,
		`Use it as Playwright storageState, for example browser.newContext({ storageState: ${JSON.stringify(path)} }).`,
		"The file is a live session: do not print it, read it into the conversation or copy it elsewhere. Gentle Shell deletes it when the vault is locked or the session ends.",
	].join("\n");
	return text(body, { path, origin, cookies: parsed.cookies.length, origins: parsed.origins.length });
}

export function createGentleVaultExtension(deps: GentleVaultDeps = {}) {
	const launcher = deps.launcher ?? DEFAULT_VAULT_LAUNCHER;
	const env = deps.env ?? process.env;
	return function gentleVault(pi: ExtensionAPI): void {
		// Subagents get no vault tools: the vault and its switches belong to the
		// primary session the user drives.
		if (env.GENTLE_PI_AGENTS_CHILD === "1") return;
		// The standalone desktop app's vault methods (lib/desktop-rpc-vault.ts)
		// start the broker exactly as /gentle:vault does, and work only where
		// this extension runs (elsewhere they answer vault_unavailable).
		setVaultOwner({ launcher, env });
		// Session files of a Gentle Shell process that was killed before its exit hook ran.
		removeStaleVaultLoginDirectories();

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
			description: `List the Engram vault entries the user switched on for this session (name, kind, destination). Credentials are never available to you; you can only use an entry through vault_ssh (ssh-target), vault_http (http-credential) or vault_login (web-login). ${CONTROL}`,
			parameters: { type: "object", additionalProperties: false, properties: {} } as never,
			async execute(_id, _params, _signal, _onUpdate, ctx) {
				const entries = await switchedOnEntries(ctx);
				if (entries === undefined) return text(LOCKED);
				if (entries.length === 0) return text(`No vault entries are switched on for this session. ${CONTROL}`);
				const lines = entries.map((entry) => {
					const destination = vaultEntryDestination(entry);
					const tool = KIND_TOOLS[entry.kind];
					return `- ${visibleText(entry.name)} · ${visibleText(entry.kind)}${destination ? ` · ${destination}` : ""}${tool ? ` · use ${tool}` : " · no tool uses this kind yet"}`;
				});
				return text(`Vault entries switched on for this session:\n${lines.join("\n")}\nUse ssh-target entries with vault_ssh and http-credential entries with vault_http.`, { entries: entries.map((entry) => ({ name: entry.name, kind: entry.kind, destination: vaultEntryDestination(entry) })) });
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
				const entry = await switchedOnEntryOfKind(ctx, input.entry, "ssh-target");
				const result = await runForEntry("vault_ssh", launcher, ctx, ["vault", "ssh", entry.name, "--", input.command], signal);
				// `engram vault ssh` refuses with exit status 1 and one `engram vault:` line.
				if (result.exitCode === 1 && result.stdout.text === "" && /^engram vault: /.test(result.stderr.text)) throw new Error(result.stderr.text.trim());
				return formatSshResult(result.exitCode, { name: "stdout", ...result.stdout }, { name: "stderr", ...result.stderr });
			},
		});

		pi.registerTool({
			name: "vault_http",
			label: "Vault HTTP",
			description: `Make one HTTPS request with an http-credential from the Engram vault that the user switched on for this session. The vault broker adds the credential, allows only https to the entry's allowed hosts, follows no redirect and removes the credential from the response; you never see it. The result is HTTP <status>, the response headers and the response body (its end when large). ${CONTROL}`,
			parameters: {
				type: "object",
				additionalProperties: false,
				required: ["entry", "url"],
				properties: {
					entry: { type: "string", description: "Name of a switched-on http-credential entry (see vault_entries)." },
					url: { type: "string", description: "The https URL to request; its host must be one the entry allows." },
					method: { type: "string", description: "HTTP method: GET (default), HEAD, POST, PUT, PATCH, DELETE or OPTIONS." },
					headers: {
						type: "array",
						description: "Extra request headers; the broker adds the credential header itself.",
						items: { type: "object", additionalProperties: false, required: ["name", "value"], properties: { name: { type: "string" }, value: { type: "string" } } },
					},
					body: { type: "string", description: "Request body (at most 1 MiB), sent on standard input." },
				},
			} as never,
			async execute(_id, params, signal, _onUpdate, ctx) {
				const input = params as { entry?: unknown; url?: unknown; method?: unknown; headers?: unknown; body?: unknown };
				if (typeof input.entry !== "string" || input.entry.trim() === "") throw new Error("vault_http requires an entry name.");
				const entry = await switchedOnEntryOfKind(ctx, input.entry, "http-credential");
				const request = vaultHttpArgs(entry.name, input);
				const result = await runForEntry("vault_http", launcher, ctx, request.args, signal, { stdin: request.body });
				return formatHttpResult(result.exitCode, { name: "body", ...result.stdout }, { name: "headers", ...result.stderr }, result.stderrHead);
			},
		});

		pi.registerTool({
			name: "vault_login",
			label: "Vault login",
			description: `Sign in to a web app with a stored account: a web-login entry from the Engram vault that the user switched on for this session. The vault broker logs in inside its own browser with the entry's user name and password; you are never given the password. The result names a file with the signed-in session as Playwright storage state (cookies and local storage of the entry's origin); load it with browser.newContext({ storageState: <file> }). The file holds a live session: do not print it, read it into the conversation or copy it elsewhere. A login takes up to 60 seconds; second factors, captchas and multi-step logins are not supported. ${CONTROL}`,
			parameters: {
				type: "object",
				additionalProperties: false,
				required: ["entry"],
				properties: {
					entry: { type: "string", description: "Name of a switched-on web-login entry (see vault_entries)." },
					show: { type: "boolean", description: "Show the vault's browser window while it logs in (default: headless). Use it for sites that behave differently headless." },
				},
			} as never,
			async execute(_id, params, signal, _onUpdate, ctx) {
				const input = params as { entry?: unknown; show?: unknown };
				if (typeof input.entry !== "string" || input.entry.trim() === "") throw new Error("vault_login requires an entry name.");
				if (input.show !== undefined && typeof input.show !== "boolean") throw new Error("vault_login: show must be true or false.");
				const entry = await switchedOnEntryOfKind(ctx, input.entry, "web-login");
				const generation = vaultLoginGeneration();
				const args = ["vault", "login", entry.name, ...(input.show === true ? ["--show"] : [])];
				const result = await runForEntry("vault_login", launcher, ctx, args, signal, { captureStdout: VAULT_LOGIN_MAX_BYTES });
				if (result.overflow) throw new Error("vault_login: the session engram handed back was larger than 32 MiB; the login was stopped and nothing was kept.");
				if (result.exitCode !== 0) {
					// Only Engram's own reason line is passed on; anything else the child printed is not.
					const failure = result.stderr.text.split("\n").filter((line) => line.startsWith("engram vault: ")).at(-1);
					throw new Error(failure?.replace(/\r$/, "") ?? `vault_login: engram failed without giving a reason (exit status ${result.exitCode ?? "unknown"}).`);
				}
				return saveLoginSession(entry, result.captured ?? Buffer.alloc(0), generation);
			},
		});

		// The broker also stops when this process exits (its stdin closes).
		pi.on("session_shutdown", async (event) => {
			// Login session files end with the session, whatever comes next.
			removeVaultLoginFiles();
			if ((event as { reason?: string }).reason === "quit") await lockVault();
		});
	};
}

export default function gentleVaultExtension(pi: ExtensionAPI): void {
	createGentleVaultExtension()(pi);
}
