import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { isInteractiveRpcHost } from "./rpc-host.ts";

export const SESSION_WORKTREE_ENTRY = "gentle-pi.session-worktree/v1";
export const SESSION_WORKTREE_CHANGED = "gentle-pi:session-worktree-changed";
// A session pins its Git clone at startup and never adopts a replacement in
// place (git init in a subdirectory, a moved .git). Reloading rebuilds that
// authority from the current cwd, so guards that fail closed on drift say so.
export const SESSION_GIT_DRIFT_RECOVERY = "If this session's Git repository was replaced (for example by git init in a subdirectory), run /reload to rebind the session to the current repository (it stops running subagents), or start a new session there.";
export interface WorktreeIdentity { root: string; commonDir: string }
export type WorktreeResolver = (path: string, cwd: string) => WorktreeIdentity | undefined;
interface SessionReader {
	getSessionId(): string;
	getEntries(): readonly { type: string; customType?: string; data?: unknown }[];
}
interface RegistryHost {
	appendEntry(type: string, data: unknown): void;
	events: { emit(name: string, data: unknown): void };
}
interface Registration { sessionId: string; root: string; evidence: string }

// Pass this as a complete child environment, not an overlay on inherited env.
export function worktreeGitEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	return Object.fromEntries(Object.entries(env).filter(([key]) => !key.toUpperCase().startsWith("GIT_")));
}

// Match Pi's ordinary path spelling; Git, not the argument, establishes identity.
function canonicalDirectory(path: string, cwd: string): string {
	let spelling = path.replace(/^@/, "").replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, " ");
	if (spelling === "~" || spelling.startsWith("~/")) spelling = homedir() + spelling.slice(1);
	const canonical = realpathSync(resolve(cwd, spelling));
	return statSync(canonical).isDirectory() ? canonical : dirname(canonical);
}

// Windows accepts `/` as its separator and Git prints roots that way, while
// realpath answers with `\`. Only the separator is translated, so any other
// non-canonical spelling (dot segments, trailing separators) still differs.
export function nativeRootSpelling(path: string, platform: NodeJS.Platform = process.platform): string {
	return platform === "win32" ? path.replaceAll("/", "\\") : path;
}

export function resolveSessionWorktreeWithGit(path: string, cwd: string, run: typeof execFileSync = execFileSync): WorktreeIdentity | undefined {
	try {
		const directory = canonicalDirectory(path, cwd);
		// Ambient Git routing must not redirect a path into another repository.
		const env = worktreeGitEnvironment();
		const git = (...args: string[]) => String(run("git", ["--no-optional-locks", "-C", directory, "rev-parse", "--path-format=absolute", ...args], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"], shell: false, windowsHide: true, env })).replace(/\r?\n$/, "");
		// Windows paths cannot contain line breaks. Keep POSIX paths opaque.
		const mode = process.argv.indexOf("--mode", 2);
		if (process.platform === "win32" && mode >= 0 && isInteractiveRpcHost(process.argv[mode + 1] ?? "")) {
			const paths = git("--show-toplevel", "--git-common-dir").split(/\r?\n/);
			if (paths.length !== 2 || !paths.every(isAbsolute)) return undefined;
			return { root: realpathSync(paths[0]!), commonDir: realpathSync(paths[1]!) };
		}
		return { root: realpathSync(git("--show-toplevel")), commonDir: realpathSync(git("--git-common-dir")) };
	} catch {
		return undefined;
	}
}

// Git replaces a config file on every edit, so its stat tells edits apart.
function configFingerprint(path: string): string {
	const entry = statSync(path, { throwIfNoEntry: false });
	return entry ? `${entry.dev}:${entry.ino}:${entry.size}:${entry.mtimeMs}` : "none";
}

// Filesystem identity of everything Git used to answer: no `.git` between the
// directory and its root, and the same root, `.git` entry, common dir and
// repository config, where `core.worktree` can move the root.
// Undefined when any of it cannot be proven, so the answer is not memoized.
function worktreeFingerprint(directory: string, identity: WorktreeIdentity): string | undefined {
	const same = (a: string, b: string) => process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
	try {
		for (let current = directory; !same(current, identity.root); current = dirname(current)) {
			if (dirname(current) === current) return undefined;
			try { lstatSync(join(current, ".git")); return undefined; }
			catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined; }
		}
		const marker = lstatSync(join(identity.root, ".git"));
		const parts = [statSync(identity.root), marker, statSync(identity.commonDir)].map(entry => `${entry.dev}:${entry.ino}`);
		let gitDir = identity.commonDir;
		// A linked worktree's `.git` file can be rewritten in place to another clone.
		if (marker.isFile()) {
			parts.push(`${marker.size}:${marker.mtimeMs}`);
			gitDir = resolve(identity.root, readFileSync(join(identity.root, ".git"), "utf8").replace(/^gitdir:\s*/, "").replace(/\r?\n$/, ""));
		}
		parts.push(configFingerprint(join(identity.commonDir, "config")), configFingerprint(join(gitDir, "config.worktree")));
		return parts.join("|");
	} catch {
		return undefined;
	}
}

interface MemoEntry { identity: WorktreeIdentity; directory: string; fingerprint: string; expiresAt: number }
type WorktreeMemo = Map<string, MemoEntry>;
export interface WorktreeMemoOptions { ttlMs?: number; now?: () => number; memo?: WorktreeMemo }
const memoInvalidators = new Set<() => void>();

// Startup asks the same (cwd, cwd) question from several extensions; each
// answer costs two synchronous Git children. Only proven repositories are
// memoized, and every hit re-checks their filesystem identity, so removal,
// replacement, a nested `.git` and bootstrap (never cached) are seen at once.
// The TTL bounds what stat cannot see, such as edits to the user's Git config.
export function memoizeWorktreeResolver(resolver: WorktreeResolver, { ttlMs = 5000, now = Date.now, memo = new Map() }: WorktreeMemoOptions = {}): WorktreeResolver {
	memoInvalidators.add(() => memo.clear());
	return (path, cwd) => {
		const key = `${path}\u0000${cwd}`;
		const cached = memo.get(key);
		if (cached && cached.expiresAt > now()) {
			try {
				const directory = canonicalDirectory(path, cwd);
				if (directory === cached.directory && worktreeFingerprint(directory, cached.identity) === cached.fingerprint) return { ...cached.identity };
			} catch { /* Fall through to a fresh resolution. */ }
		}
		memo.delete(key);
		const identity = resolver(path, cwd);
		if (!identity) return undefined;
		try {
			const directory = canonicalDirectory(path, cwd);
			const fingerprint = worktreeFingerprint(directory, identity);
			if (fingerprint !== undefined) {
				if (memo.size >= 256) memo.clear();
				memo.set(key, { identity: { ...identity }, directory, fingerprint, expiresAt: now() + ttlMs });
			}
		} catch { /* Unprovable identity is returned but never memoized. */ }
		return identity;
	};
}

/** Drops every memoized worktree identity; the next lookup asks Git again. */
export function clearSessionWorktreeMemo(): void {
	for (const invalidate of memoInvalidators) invalidate();
}

/** One memo per process, whichever copy of this module an extension loaded. */
const SHARED_MEMO = Symbol.for("gentle-pi.session-worktree-memo/v1");
function sharedMemo(): WorktreeMemo {
	const global = globalThis as unknown as Record<symbol, WorktreeMemo | undefined>;
	return global[SHARED_MEMO] ??= new Map();
}

export const resolveSessionWorktree: WorktreeResolver = memoizeWorktreeResolver(resolveSessionWorktreeWithGit, { memo: sharedMemo() });

export function toolWorktreePath(name: string, input: Record<string, unknown>): string | undefined {
	if (!["read", "write", "edit", "grep", "find", "ls"].includes(name)) return undefined;
	if (typeof input.path === "string") return input.path;
	return input.path === undefined && ["grep", "find", "ls"].includes(name) ? "." : undefined;
}

// No global store: both extensions append through their bound Pi API. Reading
// all entries also catches a launch that happened while the shell was absent.
export class SessionWorktreeRegistry {
	readonly sessionId: string;
	private readonly host: RegistryHost;
	private readonly session: SessionReader;
	private readonly cwd: string;
	private readonly resolver: WorktreeResolver;
	private identity: WorktreeIdentity | undefined;
	private readonly recorded = new Set<string>();
	private active = true;

	constructor(host: RegistryHost, session: SessionReader, cwd: string, resolver: WorktreeResolver = resolveSessionWorktree) {
		this.host = host;
		this.session = session;
		this.cwd = cwd;
		this.resolver = resolver;
		this.sessionId = session.getSessionId();
		this.identity = resolver(cwd, cwd);
	}

	start(): void {
		// Register through the cwd Git just resolved, not through its root: with
		// `core.worktree` pointing elsewhere, discovery from that root finds no
		// repository, while the cwd still names this clone.
		if (this.identity) this.register(this.cwd, "session:cwd");
	}

	close(): void { this.active = false; }

	private isCurrent(): boolean {
		try { return this.active && this.sessionId.length > 0 && this.session.getSessionId() === this.sessionId; }
		catch { return false; }
	}

	validate(path: string): string {
		if (!this.isCurrent()) throw new Error("Cannot register a worktree for an inactive session.");
		const identity = this.refreshIdentity();
		const target = this.resolver(path, this.cwd);
		if (!target || !identity || target.commonDir !== identity.commonDir) throw new Error("Select an existing worktree in the same Git clone as this session. To work in an independent Git repository, delegate with subagent_run with repository_root instead; it asks for your consent first.");
		return target.root;
	}

	private refreshIdentity(): WorktreeIdentity | undefined {
		// Bootstrap can establish authority only at the original session cwd.
		// Never adopt a requested target, or replace an already established clone.
		const current = this.resolver(this.cwd, this.cwd);
		if (this.identity && (!current || current.root !== this.identity.root || current.commonDir !== this.identity.commonDir)) {
			throw new Error(`Session Git identity changed; cannot register a worktree. ${SESSION_GIT_DRIFT_RECOVERY}`);
		}
		if (!this.identity && current) this.identity = { ...current };
		return this.identity;
	}

	private restore(): void {
		for (const entry of this.session.getEntries()) {
			if (entry.type !== "custom" || entry.customType !== SESSION_WORKTREE_ENTRY || !entry.data || typeof entry.data !== "object") continue;
			const data = entry.data as Partial<Registration>;
			// Durable entries store canonical absolute roots, not tool path aliases.
			if (data.sessionId === this.sessionId && typeof data.root === "string" && isAbsolute(data.root)
				&& resolve(data.root) === data.root && typeof data.evidence === "string") this.recorded.add(data.root);
		}
	}

	register(path: string, evidence: string): string {
		const root = this.validate(path);
		this.restore();
		if (this.recorded.has(root)) return root;
		// appendEntry is synchronous, so concurrent tool completions dedupe before
		// yielding. Mark locally only after a successful durable append.
		this.host.appendEntry(SESSION_WORKTREE_ENTRY, { sessionId: this.sessionId, root, evidence } satisfies Registration);
		this.recorded.add(root);
		this.host.events.emit(SESSION_WORKTREE_CHANGED, { sessionId: this.sessionId });
		return root;
	}

	roots(): string[] {
		if (!this.isCurrent()) return [];
		this.restore();
		const roots = new Set<string>();
		for (const recorded of this.recorded) {
			try {
				if (this.validate(recorded) === recorded) roots.add(recorded);
			} catch { /* Missing/prunable roots remain durable but cannot be scanned. */ }
		}
		return [...roots];
	}
}
