import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual, stripVTControlCharacters } from "node:util";
import { validRecordedScope, type RecordedScope } from "./orchestrator-scope.ts";
import { projectCatalog } from "./orchestrator-catalog.ts";
import { decodePublishedState, type PublishedState } from "./orchestrator-state.ts";
import { decodeTaskAliases, type TaskAliases } from "./orchestrator-alias.ts";

// Same-profile OS-user trust boundary, not an authorization channel. POSIX modes
// restrict newly created storage; Windows deployments must supply their own ACLs.
// Synchronous bounded I/O serializes publication/disposal without promise races.
export const ACTIVITY_LIMIT = 16 * 1024 * 1024;
const HEADER_LIMIT = 16 * 1024;
const HASH = /^[a-f0-9]{64}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const STATUSES = ["running", "queued", "waiting", "completed", "failed", "cancelled", "timed_out"];
type ObjectValue = Record<string, any>;
/** Remote records belong in a separate read-only store, never the local TaskStore.
 * Key them by (header.sessionHash, header.incarnation, summary.id), not bare task ID.
 * The header supplies parent identity; callers project only that session's tasks. */
export interface RemoteSummary {
	id: string; agent: string; label: string; status: string; model: string;
	createdAt: number; startedAt: number | null; endedAt: number | null; lastActivityAt: number;
}
export interface ActivityInput {
	task: RemoteSummary;
	thread: { version: number; dropped: number; items: readonly object[] };
}
export interface Activity { tasks: { summary: ActivityInput["task"]; thread: {
	version: number; dropped: number; items: ObjectValue[];
} }[] }
export interface Target { sessionHash: string; incarnation: string }
export interface DiscoveryMetadata {
	aliases?: TaskAliases;
	state?: PublishedState;
	scope?: RecordedScope;
	activation: string;
	workspace: string;
	tasks: { id: string; label: string; status: string; workspace: string }[];
	omitted: number;
}
export function sessionHash(sessionId: string) { return digest(sessionId); }
export function activationHash(peer: { sessionId: string; endpoint: string; createdAt: number }) {
	return digest(JSON.stringify([peer.sessionId, peer.endpoint, peer.createdAt]));
}
export interface Header extends Target {
	schema: 1; label: string; heartbeat: number; generation: number;
	counts: { running: number; queued: number; waiting: number; finished: number };
	digest: string | null; unavailable: "activity-too-large" | null;
}

const object = (v: unknown): v is ObjectValue => !!v && typeof v === "object" && !Array.isArray(v);
const integer = (v: unknown) => Number.isSafeInteger(v) && (v as number) >= 0;
const keys = (v: ObjectValue, names: string[]) => Object.keys(v).length === names.length && names.every((k) => Object.hasOwn(v, k));
const digest = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
function cleanLabel(text: string) {
	return stripVTControlCharacters(text).replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/g, " ").trim();
}
export function sanitizeDisplayLabel(text: string) {
	return Array.from(cleanLabel(text)).slice(0, 120).join("").trimEnd();
}

// Match a path omitted solely for display length. Bind to this activation so
// the sidecar does not expose a stable cross-session workspace identifier.
function longWorkspaceHash(path: string, activation: string) {
	if (!isAbsolute(path) || Array.from(path).length <= 120 || cleanLabel(path) !== path || /\p{Cs}/u.test(path)) return undefined;
	return digest(JSON.stringify([activation, path]));
}
const label = sanitizeDisplayLabel;
const pick = (v: ObjectValue, names: string[]) => Object.fromEntries(names.map((k) => [k, v[k]]));
const summaryTextKeys = ["id", "agent", "label", "status", "model"];
const summaryKeys = [...summaryTextKeys, "createdAt", "startedAt", "endedAt", "lastActivityAt"];
const toolKeys = ["kind", "callId", "name", "output", "running", "isError"];

/** Retains every item and every output character; no prompt fallback or invocation
 * args (which can embed subagent prompts), session metadata, or control handles.
 * This is a field whitelist, not content redaction: retained text can contain secrets. */
export function projectActivity(input: readonly ActivityInput[]): Activity {
	const activity = { tasks: input.map(({ task, thread }) => ({
		summary: pick(task, summaryKeys) as ActivityInput["task"],
		thread: { version: thread.version, dropped: thread.dropped,
			items: thread.items.map((item) => pick(item, (item as ObjectValue).kind === "tool" ? toolKeys : ["kind", "text"])) },
	})) };
	if (!validActivity(activity)) throw new Error("malformed-activity");
	return activity;
}

function validActivity(value: unknown): value is Activity {
	return object(value) && keys(value, ["tasks"]) && Array.isArray(value.tasks) && value.tasks.every((row: unknown) => {
		if (!object(row) || !keys(row, ["summary", "thread"])) return false;
		const { summary: s, thread: t } = row;
		return object(s) && keys(s, summaryKeys) && summaryTextKeys.every((k) => typeof s[k] === "string") && STATUSES.includes(s.status)
			&& integer(s.createdAt) && integer(s.lastActivityAt)
			&& [s.startedAt, s.endedAt].every((time) => time === null || integer(time))
			&& object(t) && keys(t, ["version", "dropped", "items"]) && integer(t.version) && integer(t.dropped)
			&& Array.isArray(t.items) && t.items.every((item: unknown) => object(item) && (item.kind === "tool"
				? keys(item, toolKeys) && ["callId", "name", "output"].every((k) => typeof item[k] === "string")
					&& typeof item.running === "boolean" && typeof item.isError === "boolean"
				: ["text", "thinking", "note"].includes(item.kind) && keys(item, ["kind", "text"]) && typeof item.text === "string"));
	});
}

function validTarget(value: Target) {
	return object(value) && typeof value.sessionHash === "string" && HASH.test(value.sessionHash)
		&& typeof value.incarnation === "string" && UUID.test(value.incarnation);
}
type StoredDiscovery = DiscoveryMetadata & { workspaceHash?: string };
function validDiscovery(d: unknown): d is StoredDiscovery {
	return object(d) && keys(d, ["activation", "workspace", "tasks", "omitted", ...["scope", "state", "aliases", "workspaceHash"].filter(k => Object.hasOwn(d, k))])
		&& (!Object.hasOwn(d, "workspaceHash") || (d.workspace === "" && typeof d.workspaceHash === "string" && HASH.test(d.workspaceHash)))
		&& typeof d.activation === "string" && HASH.test(d.activation)
		&& typeof d.workspace === "string" && d.workspace === label(d.workspace) && integer(d.omitted)
		&& Array.isArray(d.tasks) && d.tasks.length <= 8 && d.tasks.every((t: unknown) => object(t)
			&& keys(t, ["id", "label", "status", "workspace"])
			&& ["id", "label", "workspace"].every(k => typeof t[k] === "string" && t[k] === label(t[k]))
			&& STATUSES.includes(t.status));
}
function validHeader(h: unknown): h is Header {
	if (!object(h) || !keys(h, ["schema", "sessionHash", "incarnation", "label", "heartbeat", "generation", "counts", "digest", "unavailable"])) return false;
	return validTarget(h as Header) && h.schema === 1 && typeof h.label === "string" && h.label === label(h.label)
		&& integer(h.heartbeat) && integer(h.generation) && h.generation > 0
		&& object(h.counts) && keys(h.counts, ["running", "queued", "waiting", "finished"]) && Object.values(h.counts).every(integer)
		&& ((h.unavailable === null && typeof h.digest === "string" && HASH.test(h.digest))
			|| (h.unavailable === "activity-too-large" && h.digest === null));
}
function filename(target: Target, kind: "header" | "activity" | "discovery") {
	if (!validTarget(target)) throw new Error("malformed");
	return `${target.sessionHash}.${target.incarnation}.${kind}.json`;
}

function directory(path: string, privateMode = false, owned = privateMode) {
	const stat = fs.lstatSync(path);
	if (!stat.isDirectory() || stat.isSymbolicLink() || (owned && process.platform !== "win32"
		&& ((stat.mode & (privateMode ? 0o077 : 0o022)) !== 0 || stat.uid !== process.getuid?.()))) throw new Error("unsafe-directory");
}
export function rootFor(profile: string, create = false, catalog = false) {
	const absolute = resolve(profile);
	// Reject symlink ancestors too. The caller supplies an existing profile root.
	for (let path = absolute;; path = dirname(path)) {
		directory(path);
		if (dirname(path) === path) break;
	}
	const shared = join(absolute, "gentle-agents");
	const root = join(shared, catalog ? "catalog" : "presence");
	// History may already own a 0755 shared root. Never change its permissions.
	for (const path of [shared, root]) {
		if (create) {
			try { fs.mkdirSync(path, { mode: 0o700 }); }
			catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
		}
		directory(path, path === root, true);
	}
	return root;
}
function regular(stat: fs.Stats) {
	if (!stat.isFile() || stat.nlink !== 1 || (process.platform !== "win32" && stat.uid !== process.getuid?.())) throw new Error("unsafe-file");
}
export function boundedRead(path: string, limit: number) {
	const before = fs.lstatSync(path);
	regular(before);
	if (before.size > limit) throw new Error("oversized");
	const fd = fs.openSync(path, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
	try {
		const stat = fs.fstatSync(fd);
		regular(stat);
		if (stat.ino !== before.ino || stat.dev !== before.dev) throw new Error("unsafe-file");
		if (stat.size > limit) throw new Error("oversized");
		const bytes = Buffer.alloc(stat.size + 1);
		let used = 0;
		while (used < bytes.length) {
			const count = fs.readSync(fd, bytes, used, bytes.length - used, null);
			if (!count) break;
			used += count;
		}
		if (used !== stat.size) throw new Error("changed-file");
		return bytes.subarray(0, used);
	} finally { fs.closeSync(fd); }
}
function reason(error: unknown) {
	const code = (error as NodeJS.ErrnoException).code;
	return code === "ENOENT" ? "missing" : code ? "io-error" : error instanceof SyntaxError ? "malformed" : (error as Error).message;
}
function atomicWrite(root: string, name: string, bytes: string) {
	// Ancestor validation is the heartbeat's cached responsibility; the destination
	// identity check remains per-write so a replaced or linked file is never overwritten.
	const destination = join(root, name);
	try { regular(fs.lstatSync(destination)); }
	catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
	const temp = join(root, `.${name}.${randomUUID()}.tmp`);
	const fd = fs.openSync(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
	let identity: { dev: number; ino: number };
	try {
		fs.writeFileSync(fd, bytes);
		const stat = fs.fstatSync(fd);
		identity = { dev: stat.dev, ino: stat.ino };
	} finally { fs.closeSync(fd); }
	try {
		fs.renameSync(temp, destination);
	} finally {
		try { fs.unlinkSync(temp); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
	}
	return identity;
}

export interface PresencePage {
	entries: (Header & { recent: boolean })[];
	scanned: number; rejected: number; overflow: boolean; unavailable?: string;
}
function emptyPage(): PresencePage {
	return { entries: [], scanned: 0, rejected: 0, overflow: false };
}

/** A bounded, process-local continuation: each next() examines at most 128 entries.
 * Exhaustion closes automatically; callers abandoning traversal must close in finally.
 * Overflow means the page budget was exhausted; the next page may be empty.
 * A stable directory is traversed once in OS order. Concurrent mutations can cause
 * misses/duplicates: deduplicate activation keys and open a fresh cursor on refresh.
 * This is not a snapshot or a liveness guarantee. No stale files are deleted. */
export class PresenceCursor {
	private dir?: fs.Dir;
	private readonly profile: string;
	private readonly identity: fs.Stats;
	constructor(profile: string) {
		this.profile = resolve(profile);
		const root = rootFor(this.profile);
		this.identity = fs.lstatSync(root);
		this.dir = fs.opendirSync(root);
	}
	next(now = Date.now()): PresencePage {
		const result = emptyPage();
		if (!this.dir) return { ...result, unavailable: "closed" };
		try {
			const stat = fs.lstatSync(rootFor(this.profile));
			if (stat.dev !== this.identity.dev || stat.ino !== this.identity.ino) throw new Error("changed-directory");
			while (result.scanned < 128) {
				const entry = this.dir.readSync();
				if (!entry) { this.close(); return result; }
				result.scanned++;
				if (!entry.name.endsWith(".header.json") || entry.name.startsWith(".")) continue;
				try {
					const h = JSON.parse(boundedRead(join(this.dir.path, entry.name), HEADER_LIMIT).toString("utf8"));
					if (!validHeader(h) || filename(h, "header") !== entry.name) throw new Error("malformed");
					result.entries.push({ ...h, recent: now >= h.heartbeat && now - h.heartbeat <= 15_000 });
				} catch { result.rejected++; }
			}
			result.overflow = true;
		} catch (error) { result.unavailable = reason(error); this.close(); }
		return result;
	}
	close() {
		const dir = this.dir;
		this.dir = undefined;
		dir?.closeSync();
	}
}

/** First-page convenience only. Use PresenceCursor when overflow is visible. */
export function listPresence(profile: string, now = Date.now()): PresencePage {
	try {
		const cursor = new PresenceCursor(profile);
		try { return cursor.next(now); } finally { cursor.close(); }
	} catch (error) { return { ...emptyPage(), unavailable: reason(error) }; }
}

/** The selection pins both activation and generation; never fall back to another session. */
export function readActivity(profile: string, selection: Header): { activity?: Activity; unavailable?: string } {
	try {
		// Directory list adds only this reader-owned display hint.
		const { recent: _recent, ...h } = selection as Header & { recent?: boolean };
		if (!validHeader(h)) throw new Error("malformed");
		if (h.unavailable) return { unavailable: h.unavailable };
		const bytes = boundedRead(join(rootFor(profile), filename(h, "activity")), ACTIVITY_LIMIT);
		const value = JSON.parse(bytes.toString("utf8"));
		if (object(value) && integer(value.generation) && value.generation !== h.generation) throw new Error("generation-mismatch");
		if (digest(bytes) !== h.digest) throw new Error("digest-mismatch");
		if (!object(value) || !keys(value, ["schema", "sessionHash", "incarnation", "generation", "activity"])
			|| value.schema !== 1 || value.generation !== h.generation || value.sessionHash !== h.sessionHash
			|| value.incarnation !== h.incarnation || !validActivity(value.activity)) throw new Error("malformed");
		return { activity: value.activity };
	} catch (error) { return { unavailable: reason(error) }; }
}

/** True only when no discovery sidecar exists for this header: the publisher
 * predates discovery publication. A present but unreadable sidecar is not absent. */
export function discoveryAbsent(profile: string, h: Header): boolean {
	try {
		fs.lstatSync(join(rootFor(profile), filename(h, "discovery")));
		return false;
	} catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT"; }
}

/** Optional derived sidecar; failures never invalidate the schema-1 header. */
export function readDiscovery(profile: string, h: Header, requiredWorkspace?: string): DiscoveryMetadata | undefined {
	try {
		const value = JSON.parse(boundedRead(join(rootFor(profile), filename(h, "discovery")), HEADER_LIMIT).toString("utf8"));
		if (!object(value) || !keys(value, ["schema", "sessionHash", "incarnation", "generation", "metadata"])
			|| value.schema !== 1 || value.sessionHash !== h.sessionHash || value.incarnation !== h.incarnation
			|| value.generation !== h.generation || !validDiscovery(value.metadata)) return undefined;
		const { scope, state, aliases: rawAliases, workspaceHash, ...legacy } = value.metadata;
		if (requiredWorkspace !== undefined) {
			if (legacy.workspace ? legacy.workspace !== requiredWorkspace
				: !workspaceHash || workspaceHash !== longWorkspaceHash(requiredWorkspace, legacy.activation)) return undefined;
		}
		const decoded = decodePublishedState(state);
		const aliases = decodeTaskAliases(rawAliases);
		return { ...legacy, ...(aliases ? { aliases } : {}), ...(validRecordedScope(scope) ? { scope } : {}), ...(decoded ? { state: decoded } : {}) };
	} catch { return undefined; }
}

type Snapshot = { counts: Header["counts"]; activity?: Activity };

// Additional bytes beyond one per UTF-16 code unit, excluding surrounding quotes.
function escapeOverhead(text: string, budget: number) {
	let extra = 0;
	for (let i = 0; i < text.length && extra <= budget; i++) {
		const c = text.charCodeAt(i);
		if (c === 34 || c === 92) extra++;
		else if (c < 32) extra += c === 8 || c === 9 || c === 10 || c === 12 || c === 13 ? 1 : 5;
		else if (c < 128) continue;
		else if (c < 0x800) extra++;
		else if (c >= 0xd800 && c <= 0xdfff) {
			const next = text.charCodeAt(i + 1);
			if (c <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
				extra += 2; // Four UTF-8 bytes for two code units.
				i++;
			} else extra += 5; // Lone surrogate: \uXXXX.
		} else extra += 2;
	}
	return extra;
}

// Only validated activity envelopes reach this counter: plain objects with
// ASCII identifier keys, dense arrays and JSON scalar values. During a burst
// use UTF-16 length as a cheap lower bound; scan retained text once at flush.
function fitsActivity(value: unknown, exact: boolean) {
	let remaining = ACTIVITY_LIMIT;
	function consume(part: unknown): boolean {
		if (typeof part === "string") {
			remaining -= part.length + 2;
			if (exact && remaining >= 0) remaining -= escapeOverhead(part, remaining);
		} else if (part === null || typeof part !== "object") {
			remaining -= String(part).length;
		} else if (Array.isArray(part)) {
			remaining -= 2 + Math.max(0, part.length - 1);
			if (remaining < 0) return false;
			for (const item of part) if (!consume(item)) return false;
		} else {
			const names = Object.keys(part);
			remaining -= 2 + Math.max(0, names.length - 1);
			for (const key of names) {
				remaining -= key.length + 3;
				if (!consume((part as ObjectValue)[key])) return false;
			}
		}
		return remaining >= 0;
	}
	return consume(value);
}

function snapshot(input: readonly ActivityInput[]): Snapshot {
	const activity = projectActivity(input);
	const counts = { running: 0, queued: 0, waiting: 0, finished: 0 };
	for (const { summary: { status } } of activity.tasks) {
		if (status === "running" || status === "queued" || status === "waiting") counts[status]++;
		else counts.finished++;
	}
	return fitsActivity(activity, false) ? { counts, activity } : { counts };
}

export class PresencePublisher {
	readonly target: Readonly<Target>;
	private readonly profile: string;
	private readonly displayLabel: string;
	private readonly labelSource?: () => string;
	private header!: Header;
	private discovery?: StoredDiscovery;
	private catalog?: ReturnType<typeof projectCatalog>;
	private catalogTokens: string[] = [];
	private published?: Snapshot;
	private pending?: Snapshot;
	private timer?: ReturnType<typeof setTimeout>;
	private heartbeat?: ReturnType<typeof setInterval>;
	private disposed = false;
	private owned = new Map<string, { dev: number; ino: number }>();
	/** Root paths whose ancestor chain was validated for this session identity.
	 * Seeded by the one synchronous rootFor() in start(); refreshed asynchronously
	 * by the heartbeat so writes never probe directories on the caller's thread. */
	private readonly validRoots = new Set<string>();
	private validating = false;
	/** Timer I/O failures stop publication; consumers still apply the recent TTL. */
	error?: string;

	private constructor(options: { profile: string; sessionId: string; label: string; labelSource?: () => string }) {
		this.profile = options.profile;
		this.displayLabel = label(options.label);
		this.labelSource = options.labelSource;
		this.target = Object.freeze({ sessionHash: digest(options.sessionId), incarnation: randomUUID() });
	}
	static start(options: { profile: string; sessionId: string; label: string; labelSource?: () => string; activity: readonly ActivityInput[] }) {
		const publisher = new PresencePublisher(options);
		try {
			publisher.validRoots.add(rootFor(options.profile, true));
			publisher.pending = snapshot(options.activity);
			publisher.flush();
			publisher.heartbeat = setInterval(() => publisher.pulse(), 5000);
			publisher.heartbeat.unref();
			return publisher;
		} catch (error) { publisher.dispose(); throw error; }
	}
	/** Refresh through the existing publication path, without changing activity generation.
	 * The source must be a cheap canonical-name getter; throw when its session is stale. */
	refreshLabel() {
		this.guarded(() => this.publishHeader());
	}
	/** Metadata-only projection; never reads task prompts, results, or threads.
	 * Binding to the listener activation prevents reused session IDs from joining. */
	updateDiscovery(peer: { sessionId: string; endpoint: string; createdAt: number }, input: {
		workspace: string; tasks: readonly { id: string; label: string; status: string; cwd: string }[]; scope?: RecordedScope; registered?: readonly string[]; state?: PublishedState;
	}) {
		if (this.disposed) throw new Error("disposed");
		if (sessionHash(peer.sessionId) !== this.target.sessionHash) throw new Error("malformed-discovery");
		// A shortened path could denote a different workspace; do not advertise it.
		const workspace = (path: string) => Array.from(path).length <= 120 && label(path) === path ? path : "";
		const discovery: StoredDiscovery = { activation: activationHash(peer), workspace: workspace(input.workspace),
			tasks: input.tasks.slice(0, 8).map(t => ({ id: label(t.id), label: label(t.label), status: t.status, workspace: workspace(t.cwd) })),
			omitted: Math.max(0, input.tasks.length - 8) };
		if (!discovery.workspace) {
			const hash = longWorkspaceHash(input.workspace, discovery.activation);
			if (hash) discovery.workspaceHash = hash;
		}
		const state = decodePublishedState(input.state);
		if (state?.sessionId === peer.sessionId) {
			discovery.state = state;
			if (state.aliases) discovery.aliases = structuredClone(state.aliases);
		}
		if (input.scope && validRecordedScope(input.scope)) {
			discovery.scope = structuredClone(input.scope);
			// Leave explicit gaps instead of publishing a sidecar readers cannot fit.
			if (Buffer.byteLength(JSON.stringify(discovery)) > HEADER_LIMIT - 1024) {
				const scope = discovery.scope;
				discovery.scope = { ...scope, tasks: [], registered: [],
					omittedTasks: scope.tasks.length + scope.omittedTasks,
					omittedRegistered: scope.registered.length + scope.omittedRegistered, complete: false };
			}
		}
		if (Buffer.byteLength(JSON.stringify(discovery)) > HEADER_LIMIT - 1024) delete discovery.state;
		if (!validDiscovery(discovery)) throw new Error("malformed-discovery");
		const catalog = projectCatalog(input.tasks, input.registered ?? []);
		if (JSON.stringify(discovery) === JSON.stringify(this.discovery) && JSON.stringify(catalog) === JSON.stringify(this.catalog)) return;
		// Only catalog or routing-activation changes rotate page tokens; private
		// activity generations and unrelated legacy metadata do not invalidate them.
		if (JSON.stringify(catalog) !== JSON.stringify(this.catalog) || discovery.activation !== this.discovery?.activation)
			this.catalogTokens = Array.from({ length: 7 }, () => randomUUID());
		this.catalog = catalog;
		this.discovery = discovery;
		this.writeDiscovery();
	}
	/** Detach caller-owned data now, but serialize only the latest update. */
	update(input: readonly ActivityInput[]) {
		if (this.disposed) throw new Error("disposed");
		this.pending = snapshot(input);
		if (!this.timer) {
			this.timer = setTimeout(() => {
				this.timer = undefined;
				this.guarded(() => this.flush());
			}, 400);
			this.timer.unref();
		}
	}
	private guarded(action: () => void) {
		if (this.disposed) return;
		try { action(); } catch (error) { this.error = reason(error); this.dispose(); }
	}
	private rootPath(kind: "header" | "activity" | "discovery" | "catalog") {
		return join(resolve(this.profile), "gentle-agents", kind === "catalog" ? "catalog" : "presence");
	}
	/** Publishes from the warm cache synchronously, then refreshes the validated
	 * ancestor chain asynchronously without ever overlapping itself. */
	private pulse() {
		this.guarded(() => this.publishHeader());
		if (this.validating) return;
		this.validating = true;
		void this.revalidate().finally(() => { this.validating = false; }).catch(() => { /* revalidate never rejects */ });
	}
	/** Async mirror of rootFor(): same ancestor chain, modes, and ownership, so the
	 * sync write path stays cache-only. A failed validation only cools the cache. */
	private async revalidate() {
		const absolute = resolve(this.profile);
		const shared = join(absolute, "gentle-agents");
		const chains: { root: string; create: boolean }[] = [{ root: join(shared, "presence"), create: false }];
		if (this.catalog) chains.push({ root: join(shared, "catalog"), create: true });
		for (const { root, create } of chains) {
			try {
				for (let path = absolute;; path = dirname(path)) {
					const stat = await fs.promises.lstat(path);
					if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("unsafe-directory");
					if (dirname(path) === path) break;
				}
				if (create) {
					try { await fs.promises.mkdir(root, { mode: 0o700 }); }
					catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
				}
				await this.checkedDirectory(shared, false);
				await this.checkedDirectory(root, true);
				this.validRoots.add(root);
			} catch { this.validRoots.delete(root); }
		}
	}
	private async checkedDirectory(path: string, privateMode: boolean) {
		const stat = await fs.promises.lstat(path);
		if (!stat.isDirectory() || stat.isSymbolicLink() || (process.platform !== "win32"
			&& ((stat.mode & (privateMode ? 0o077 : 0o022)) !== 0 || stat.uid !== process.getuid?.()))) throw new Error("unsafe-directory");
	}
	private write(kind: "header" | "activity" | "discovery" | "catalog", bytes: string) {
		// A cold cache validates synchronously exactly once for that path — the same
		// rootFor() validation the old per-write path performed — then caches and
		// writes, so the first publication after a cold start is never deferred to a
		// heartbeat. A failed validation (vanished or unsafe tree) is the only skip
		// path; the heartbeat's async refresh re-warms the cache once the tree returns.
		const root = this.rootPath(kind);
		if (!this.validRoots.has(root)) {
			try { rootFor(this.profile, kind === "catalog", kind === "catalog"); }
			catch { return; }
			this.validRoots.add(root);
		}
		const name = kind === "catalog" ? `${this.target.sessionHash}.${this.target.incarnation}.json` : filename(this.target, kind);
		let identity: { dev: number; ino: number };
		try { identity = atomicWrite(root, name, bytes); }
		catch (error) {
			// A tree that vanished mid-flight is skipped, not fatal; other failures stay fatal.
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			this.validRoots.delete(root);
			return;
		}
		this.owned.set(join(root, name), identity);
	}
	private writeDiscovery() {
		if (!this.discovery) return;
		try {
			if (this.catalog) this.write("catalog", JSON.stringify({ schema: 1, ...this.target,
				generation: this.header.generation, activation: this.discovery.activation, tokens: this.catalogTokens, catalog: this.catalog }));
		} catch { /* Optional catalog failure must not suppress other metadata. */ }
		try {
			this.write("discovery", JSON.stringify({ schema: 1, ...this.target, generation: this.header.generation, metadata: this.discovery }));
		} catch { /* Metadata failure must not withdraw an existing activity peer. */ }
	}
	private publishHeader() {
		if (!this.validRoots.has(this.rootPath("header"))) return;
		const header = { ...this.header, label: label(this.labelSource?.() ?? this.displayLabel), heartbeat: Date.now() };
		if (!validHeader(header)) throw new Error("malformed-header");
		this.write("header", JSON.stringify(header));
		this.header = header;
		this.writeDiscovery();
	}
	private flush() {
		if (!this.pending || !this.validRoots.has(this.rootPath("activity"))) return;
		const pending = this.pending;
		this.pending = undefined;
		if (isDeepStrictEqual(pending, this.published)) return;
		const { activity, counts } = pending;
		const generation = (this.header?.generation ?? 0) + 1;
		const envelope = { schema: 1, ...this.target, generation, activity };
		const oversized = !activity || !fitsActivity(envelope, true);
		if (oversized && this.header?.unavailable && isDeepStrictEqual(counts, this.header.counts)) return;
		const bytes = oversized ? "" : JSON.stringify(envelope);
		if (!oversized) this.write("activity", bytes);
		this.header = { schema: 1, ...this.target, label: this.displayLabel, heartbeat: Date.now(), generation,
			counts, digest: oversized ? null : digest(bytes), unavailable: oversized ? "activity-too-large" : null };
		this.publishHeader();
		this.published = oversized ? { counts } : pending;
	}
	/** Idempotent, non-recursive cleanup, limited to files this activation published.
	 * Replaced or linked files are deliberately left for their owner to handle. */
	dispose() {
		if (this.disposed) return;
		this.disposed = true;
		clearTimeout(this.timer);
		clearInterval(this.heartbeat);
		this.pending = this.published = undefined;
		for (const [path, identity] of this.owned) {
			try {
				rootFor(this.profile, false, dirname(path) === join(resolve(this.profile), "gentle-agents", "catalog"));
				const stat = fs.lstatSync(path);
				regular(stat);
				if (stat.dev === identity.dev && stat.ino === identity.ino) fs.unlinkSync(path);
			} catch { /* Never follow or remove a replacement when storage becomes unsafe. */ }
		}
		this.owned.clear();
	}
}
