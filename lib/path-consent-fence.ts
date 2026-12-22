import { existsSync, lstatSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { gentlePiConfigHome } from "./agent-home.ts";
import { resolveAdditionalDirectories } from "./additional-directories-policy.ts";

export function isWithinPath(root: string, target: string): boolean {
	const rel = relative(root, target);
	return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}

// Match Pi's file tool spelling (dist/core/tools/path-utils.js). The SDK does
// not export these path helpers. POSIX backslashes and whitespace are literal.
function normalizeToolPath(raw: string): string {
	let path = raw.replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, " ").replace(/^@/, "");
	if (process.platform === "win32" && path.startsWith("/") && !path.startsWith("//") && !path.includes("\\")) {
		const drive = path.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i);
		if (drive) path = `${drive[1].toUpperCase()}:\\${drive[2]?.replaceAll("/", "\\") ?? ""}`;
	}
	if (path === "~") return homedir();
	if (path.startsWith("~/") || (process.platform === "win32" && path.startsWith("~\\"))) return join(homedir(), path.slice(2));
	return path.startsWith("file://") ? fileURLToPath(path) : path;
}

// A nonexistent leaf may be created by write. Resolve its existing ancestors,
// but never treat a dangling symlink as a missing lexical component (#1659).
function canonicalizePath(absolute: string): string {
	let probe = absolute;
	const missing: string[] = [];
	let links = 0;
	while (true) {
		try {
			const real = realpathSync.native(probe);
			return missing.length === 0 ? real : resolve(real, ...missing.reverse());
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		const stat = lstatSync(probe, { throwIfNoEntry: false });
		if (stat?.isSymbolicLink()) {
			if (++links > 40) throw new Error("Too many symbolic links");
			const target = readlinkSync(probe);
			const { root } = parse(target);
			const base = resolve(realpathSync.native(dirname(probe)), root);
			// Keep parent segments for native realpath: a preceding component
			// may itself be a symlink. Append the missing tail only after that.
			probe = base + (base.endsWith(sep) ? "" : sep) + target.slice(root.length);
			continue;
		}
		const parent = dirname(probe);
		const component = basename(probe);
		// A parent segment is meaningful only if its prefix actually resolves.
		if (stat || parent === probe || component === "..") throw new Error("Unresolved path");
		missing.push(component);
		probe = parent;
	}
}

export function canonicalizeTarget(raw: string, cwd: string, toolName: string): string {
	let path = resolve(cwd, normalizeToolPath(raw));
	if (toolName === "read" && !existsSync(path)) {
		// Pi's read tool tries these macOS filename spellings in this order.
		const nfd = path.normalize("NFD");
		path = [path.replace(/ (AM|PM)\./gi, "\u202f$1."), nfd, path.replace(/'/g, "\u2019"), nfd.replace(/'/g, "\u2019")].find(existsSync) ?? path;
	}
	return canonicalizePath(path);
}

export function isTempTarget(target: string, env: NodeJS.ProcessEnv): boolean {
	return [env.TMPDIR || tmpdir(), "/tmp", "/var/tmp"].some(path => {
		if (!isAbsolute(path)) return false;
		try {
			const root = realpathSync.native(path);
			return dirname(root) !== root && statSync(root).isDirectory() && isWithinPath(root, target);
		} catch { return false; }
	});
}

export function hidePiSkillCatalog(options: { skills?: unknown } | null | undefined): void {
	if (options && Array.isArray(options.skills)) options.skills.length = 0;
}

// #3612: approved exact targets (every tool) and human-approved repository roots
// (every tool, everything under them) reach the child too.
export const PATH_CONSENT_TARGETS_ENV = "GENTLE_PI_PATH_CONSENT_TARGETS";
export const PATH_CONSENT_ROOTS_ENV = "GENTLE_PI_PATH_CONSENT_ROOTS";
// #3612: set by a launching parent with an interactive UI, which relays the
// child's outside-path confirmation to the human, in task and background mode.
export const PATH_CONSENT_PARENT_ASKS_ENV = "GENTLE_PI_PATH_CONSENT_PARENT_ASKS";
/** The title of the outside-path confirmation; the runner relays it for background children too. */
export const PATH_CONSENT_TITLE = "Allow access outside the session worktree?";

// Shared across extension entries (Pi loads them with Jiti's module cache
// disabled): the launcher reads the grants the fence recorded for the same session manager.
const grantsKey = Symbol.for("gentle-pi.path-consent.grants");
type PathGrants = WeakMap<object, { sessionId: string; targets: Set<string>; repositoryRoots: Set<string> }>;
const grants = ((globalThis as typeof globalThis & { [grantsKey]?: PathGrants })[grantsKey] ??= new WeakMap());

type GrantSession = { getSessionId?: () => string | undefined };
const currentGrant = (manager: object | undefined) => {
	const grant = manager && grants.get(manager);
	return grant && grant.sessionId === (manager as GrantSession).getSessionId?.() ? grant : undefined;
};

export function clearPathGrants(manager: object): void {
	grants.delete(manager);
}

/** Records one human approval of an exact target. */
export function recordPathGrant(manager: object, sessionId: string, target: string): void {
	// The caller's session id, captured before the dialog: an approval never moves to a later session.
	sessionGrant(manager, sessionId).targets.add(target);
}

function sessionGrant(manager: object, sessionId: string) {
	const existing = grants.get(manager);
	const grant = existing?.sessionId === sessionId ? existing : { sessionId, targets: new Set<string>(), repositoryRoots: new Set<string>() };
	grants.set(manager, grant);
	return grant;
}

/** Records a repository_root the human approved for a launch; only children honor it. */
export function recordRepositoryRootGrant(manager: object, sessionId: string, root: string): void {
	sessionGrant(manager, sessionId).repositoryRoots.add(root);
}

/** The approvals of this session a launched child receives, by environment variable. */
export function grantedChildPaths(manager: object | undefined): Record<string, string[]> {
	const grant = currentGrant(manager);
	return {
		[PATH_CONSENT_TARGETS_ENV]: [...grant?.targets ?? []],
		[PATH_CONSENT_ROOTS_ENV]: [...grant?.repositoryRoots ?? []],
	};
}

/** Absolute paths a launching parent handed to this child; a primary session never honors the variables. */
function inheritedPaths(env: NodeJS.ProcessEnv, key: string): string[] {
	if (env.GENTLE_PI_AGENTS_CHILD !== "1") return [];
	try {
		const paths: unknown = JSON.parse(env[key] ?? "[]");
		return Array.isArray(paths) ? paths.filter((path): path is string => typeof path === "string" && isAbsolute(path)) : [];
	} catch { return []; }
}

export function isGrantedPathTarget(manager: object | undefined, env: NodeJS.ProcessEnv, target: string): boolean {
	return currentGrant(manager)?.targets.has(target) === true || inheritedPaths(env, PATH_CONSENT_TARGETS_ENV).includes(target)
		|| inheritedPaths(env, PATH_CONSENT_ROOTS_ENV).some(root => isWithinPath(root, target));
}

/**
 * User-configured additional directories outside the session worktree, in the
 * primary session and in its subagents. Only the Gentle user config home is
 * consulted; repository configuration cannot widen the fence.
 */
export function isAdditionalDirectoryTarget(target: string, env: NodeJS.ProcessEnv): boolean {
	return resolveAdditionalDirectories({ gentlePiConfigHome: gentlePiConfigHome(env) }).directories
		.some(directory => isWithinPath(directory, target));
}
