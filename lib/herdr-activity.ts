import { execFile } from "node:child_process";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { parseChildPackageInjection } from "./child-package-injection.ts";
import { HERDR_INSTALLED_PACKAGE_ENV, HERDR_REPORTER_ENV } from "./gentle-shell-launcher.ts";

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

const FALLBACK_COLUMNS = 24;
const MAX_SNAPSHOT_BYTES = 256 * 1024;

/** Read only a bounded local snapshot, never poll Herdr's CLI/socket for geometry. */
export function createActivityColumns(socket: string, now: () => number = Date.now): () => number {
	const path = isAbsolute(socket) ? join(dirname(socket), "session.json") : undefined;
	let refreshAt = -Infinity;
	let columns = FALLBACK_COLUMNS;
	return () => {
		const time = now();
		if (time < refreshAt) return columns;
		refreshAt = time + 5000;
		columns = FALLBACK_COLUMNS;
		if (!path) return columns;
		let fd: number | undefined;
		try {
			// Reject FIFOs after opening without waiting for a writer; unsupported flags are omitted.
			fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
			const stat = fstatSync(fd);
			if (!stat.isFile() || stat.size > MAX_SNAPSHOT_BYTES) return columns;
			// One extra byte rejects files that grew after fstat, without unlimited reads.
			const buffer = Buffer.alloc(MAX_SNAPSHOT_BYTES + 1);
			const size = readSync(fd, buffer, 0, buffer.length, 0);
			if (size > MAX_SNAPSHOT_BYTES) return columns;
			const snapshot = JSON.parse(buffer.toString("utf8", 0, size));
			const width: unknown = snapshot?.sidebar_width;
			if (typeof width === "number" && Number.isInteger(width) && width >= 6 && width <= 512) {
				// Divider + possible scrollbar + three-space agent detail prefix.
				columns = width - 5;
			}
		} catch { /* Missing/malformed snapshots use conservative geometry. */ }
		finally {
			try { if (fd !== undefined) closeSync(fd); } catch { /* Best effort close. */ }
		}
		return columns;
	};
}

/** Fit whole graphemes within cell, UTF-8 byte and Unicode scalar budgets. */
function fit(parts: string[], columns: number, bytes: number, characters: number, preferWords = true): number {
	let cells = 0;
	let used = 0;
	let scalars = 0;
	let count = 0;
	let space = -1;
	for (const part of parts) {
		const width = visibleWidth(part);
		const size = Buffer.byteLength(part);
		const length = Array.from(part).length;
		if (cells + width > columns || used + size > bytes || scalars + length > characters) break;
		if (part === " ") space = count;
		cells += width;
		used += size;
		scalars += length;
		count++;
	}
	if (preferWords && count < parts.length && parts[count] !== " " && space > 0) return space;
	return count;
}

function activeTodo(tasks: unknown): { parts: string[]; clipped: boolean } | null {
	if (!Array.isArray(tasks)) return null;
	const title: unknown = tasks.find((task) => task?.status === "in_progress")?.title;
	if (typeof title !== "string") return null;
	const clipped = title.length > 4096;
	// Bound sanitization/segmentation work, preserve ZWJ emoji but strip bidi controls.
	/* eslint-disable no-control-regex */
	const clean = stripTerminalSequences(title.slice(0, 4096))
		.replace(/[\x00-\x1f\x7f-\x9f\u061c\u200b-\u200c\u200e-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, " ")
		.replace(/\s+/g, " ").trim();
	/* eslint-enable no-control-regex */
	if (!clean) return null;
	const parts = Array.from(graphemes.segment(clean), ({ segment }) => segment);
	// The bounded sample may end inside a grapheme; never publish that fragment.
	if (clipped) parts.pop();
	return { parts, clipped };
}

/** Sanitized active title, without Herdr icons, rows or ellipsis layout. */
export function activeTodoTitle(tasks: unknown): string | null {
	return activeTodo(tasks)?.parts.join("") || null;
}

/** Only the active Todo title is free text. LF is private framing, not a token. */
export function activitySummary(tasks: unknown, columns = FALLBACK_COLUMNS): string | null {
	const active = activeTodo(tasks);
	if (!active) return null;
	const { parts, clipped } = active;
	columns = Number.isFinite(columns) ? Math.max(1, Math.min(512, Math.floor(columns))) : FALLBACK_COLUMNS;
	if (columns <= 2) return columns === 1 ? "…" : "◐…";
	// Herdr caps each token at 80 scalars; count our icon/indent before its trim.
	const whole = fit(parts, columns - 2, 252, 78, false);
	if (!clipped && whole === parts.length) return `◐ ${parts.join("")}`;
	// Reserve the second-row indent and ellipsis; private LF framing is not a token byte.
	let firstCount = fit(parts, columns - 2, 247, 78);
	if (!firstCount) return columns === 3 ? "◐…" : "◐ …";
	const restFits = (count: number): boolean => {
		const first = `◐ ${parts.slice(0, count).join("").trimEnd()}`;
		const rest = parts.slice(count);
		while (rest[0] === " ") rest.shift();
		return fit(rest, columns - 2, 256 - Buffer.byteLength(first) - 2, 78, false) === rest.length;
	};
	// Prefer words unless splitting one would preserve the entire two-row title.
	if (!clipped && !restFits(firstCount)) {
		const hardCount = fit(parts, columns - 2, 247, 78, false);
		if (restFits(hardCount)) firstCount = hardCount;
	}
	const first = `◐ ${parts.slice(0, firstCount).join("").trimEnd()}`;
	const rest = parts.slice(firstCount);
	while (rest[0] === " ") rest.shift();
	const bytes = 256 - Buffer.byteLength(first) - 2; // Two-space indent.
	let count = fit(rest, columns - 2, bytes, 78, false);
	const overflow = clipped || count < rest.length;
	if (overflow) count = fit(rest, columns - 3, bytes - 3, 77);
	const second = rest.slice(0, count).join("").trimEnd();
	return `${first}\n  ${second}${overflow ? "…" : ""}`;
}

/** Herdr pane environment: HERDR_ENV=1 plus nonblank pane and socket variables. */
export function herdrDetected(env: NodeJS.ProcessEnv): boolean {
	return env.HERDR_ENV === "1" && !!env.HERDR_PANE_ID?.trim() && !!env.HERDR_SOCKET_PATH?.trim();
}

/** Read-only /gentle:doctor guidance; empty outside Herdr. Never touches Herdr config. */
export function herdrSetupHint(
	env: NodeJS.ProcessEnv,
	session: { interactive: boolean; isSocket: (path: string) => boolean },
): string[] {
	if (!herdrDetected(env)) return [];
	const inactive = env.GENTLE_PI_AGENTS_CHILD === "1" ? "Gentle Agents child session"
		: !session.interactive ? "requires the interactive Pi TUI"
		: !session.isSocket(env.HERDR_SOCKET_PATH!) ? "HERDR_SOCKET_PATH is not a Unix socket" : undefined;
	return [
		"Herdr",
		inactive ? `warn: Herdr task-summary publishing inactive: ${inactive}` : "pass: Herdr task-summary publishing active",
		"info: Herdr's default sidebar does not show task titles; add these two rows to the Agents sidebar rows in your Herdr config: ['$summary'], ['$summary2']",
		"info: Sidebar rows belong to the config of the Herdr client that displays the session, including when Pi runs over SSH",
		"info: After editing, reload or restart Herdr; Gentle Shell never changes Herdr config",
		"info: Details: https://github.com/Gentleman-Programming/gentle-shell/blob/main/docs/readme-reference.md#herdr-active-work-summary",
	];
}

/** Who owns agent reporting: Gentle Shell's launcher, or Herdr's Pi bridge / plain Pi. */
export function launcherAgentLabel(env: NodeJS.ProcessEnv): "gentle-shell" | "pi" {
	return env[HERDR_REPORTER_ENV] === "1" ? "gentle-shell" : "pi";
}

/**
 * The agent label every report to Herdr carries. Herdr drops a saved resume
 * whose agent differs from the process it detects (`pi`), so Gentle Shell
 * reports `pi` too. Return `launcherAgentLabel(env)` once herdrdev/herdr#5464 ships.
 */
export function herdrAgentLabel(): "pi" {
	return "pi";
}

// Pi options `gentle-shell --isolated --session <x>` does not need repeated: they
// only pick the conversation, are saved in it, or change how it is displayed.
const REPRODUCED_FLAGS = new Set(["--continue", "-c", "--resume", "-r", "--verbose"]);
const REPRODUCED_OPTIONS = new Set(["--session", "--session-id", "--fork", "--name", "-n", "--tui-mode", "--use-theme"]);

/**
 * Whether that command would open the conversation with the tools and resources
 * this launch gave it. `argv` is what the launcher passed to Pi. Fails closed:
 * any option not listed above (tool lists, extensions, skills, prompts, model,
 * trust, unknown flags) counts as not reproduced, and so does a launch the
 * launcher did not mark as loading the installed package (`--package-root`).
 */
export function resumeReproducesLaunch(argv: readonly string[], env: NodeJS.ProcessEnv): boolean {
	if (env[HERDR_INSTALLED_PACKAGE_ENV] !== "1") return false;
	const injected = parseChildPackageInjection(env);
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--") return true; // Only prompts follow, and they are in the conversation.
		if (!arg.startsWith("-") || REPRODUCED_FLAGS.has(arg)) continue;
		// The launcher injects its own resources again on every launch.
		if (arg === "--no-extensions" && injected?.noExtensions) continue;
		const value = argv[++i];
		if (value === undefined) return false;
		if (REPRODUCED_OPTIONS.has(arg) || (arg === "--mode" && value === "text")) continue;
		if (arg === "-e" && injected?.extensionPaths.includes(value)) continue;
		return false;
	}
	return true;
}

export function metadataArgs(pane: string, summary: string | null, seq: number, agent = "pi"): string[] {
	const rows = summary?.split("\n") ?? [];
	const tokens = ["summary", "summary2"].flatMap((token, index) => rows[index]
		? ["--token", `${token}=${rows[index]}`] : ["--clear-token", token]);
	return ["pane", "report-metadata", pane, "--source", "gentle:activity", "--agent", agent,
		"--seq", String(seq), "--ttl-ms", "30000", ...tokens];
}

export function metadataTransport(env: NodeJS.ProcessEnv): (summary: string | null, seq: number) => Promise<void> {
	return (summary, seq) => new Promise((resolve) => {
		// No shell, bounded output/time, and failure never blocks Pi's handlers.
		execFile(env.HERDR_BIN_PATH ?? "herdr", metadataArgs(env.HERDR_PANE_ID!, summary, seq, herdrAgentLabel()), {
			env, timeout: 1500, maxBuffer: 4096, windowsHide: true,
		}, () => resolve());
	});
}

/** One in flight, one pending value; a clear supersedes queued active work. */
export class ActivityPublisher {
	private pending: string | null | undefined;
	private last: string | null | undefined;
	private running = false;
	private closed = false;
	private cancel: (() => void) | undefined;
	private seq = Date.now();
	private readonly send: (summary: string | null, seq: number) => Promise<void>;
	private readonly schedule: (fn: () => void) => () => void;
	constructor(send: (summary: string | null, seq: number) => Promise<void>,
		schedule: (fn: () => void) => () => void = (fn) => {
			const timer = setTimeout(fn, 150);
			timer.unref();
			return () => clearTimeout(timer);
		}) {
		this.send = send;
		this.schedule = schedule;
	}

	update(summary: string | null, force = false): void {
		if (this.closed || (!force && (this.pending !== undefined
			? summary === this.pending : !this.running && summary === this.last))) return;
		this.pending = summary;
		if (summary === null) {
			this.cancel?.();
			this.cancel = undefined;
			if (!this.running) void this.flush();
			return;
		}
		this.enqueue();
	}
	private enqueue(): void {
		if (this.running || this.cancel || this.pending === undefined) return;
		this.cancel = this.schedule(() => { this.cancel = undefined; void this.flush(); });
	}
	private async flush(): Promise<void> {
		if (this.pending === undefined) return;
		const summary = this.pending;
		this.pending = undefined;
		this.running = true;
		try { await this.send(summary, ++this.seq); this.last = summary; }
		catch { /* Best effort; a refresh retries active state. */ }
		finally { this.running = false; this.enqueue(); }
	}
	close(): void {
		if (this.closed) return;
		this.update(null, true);
		this.closed = true;
		this.cancel?.(); this.cancel = undefined;
		if (!this.running) void this.flush();
	}
}
