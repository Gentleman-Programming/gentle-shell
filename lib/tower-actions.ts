// Gentle Tower actions: the closed set of things the web view may ask a floor
// to do. The server only validates and queues; the session re-validates and
// executes with its own authority. Inbox: <hub>/../inbox/<sessionId>/, 0700/0600.

import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { TOWER_PATH_MAX } from "./tower-snapshot.ts";
import { dirname, join } from "node:path";

export const TOWER_ACTION_MAX_BYTES = 8 * 1024;
export const TOWER_MESSAGE_MAX_CHARS = 4000;
/** Modes the web may request. The session lowers at once; a raise needs approval in its own terminal. */
export const TOWER_PERMISSION_MODES = ["normal", "auto", "yolo", "super-yolo"] as const;
export type TowerPermissionMode = (typeof TOWER_PERMISSION_MODES)[number];

export type TowerAction =
	| { type: "message"; sessionId: string; text: string }
	| { type: "cancel-helper"; sessionId: string; helperId: string }
	| { type: "permission"; sessionId: string; mode: TowerPermissionMode }
	| { type: "review"; sessionId: string; enabled: boolean }
	| { type: "new-floor"; project: string; prompt?: string };

/** Actions the session executes; new-floor is handled by the tower server itself. */
export type TowerSessionAction = Exclude<TowerAction, { type: "new-floor" }>;

const ID = /^[A-Za-z0-9._-]{1,128}$/;
const okId = (v: unknown): v is string => typeof v === "string" && ID.test(v) && !v.startsWith(".");
const text = (v: unknown, max: number) => (typeof v === "string" && v.trim().length > 0 && v.length <= max ? v.trim() : undefined);
const exactKeys = (o: Record<string, unknown>, keys: string[]) => Object.keys(o).length === keys.length && keys.every((k) => k in o);
/** Absolute only: POSIX `/...`, a Windows drive `C:\...` / `C:/...`, or a UNC share `\\server\share...`. */
const ABSOLUTE = /^(?:\/|[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/;

export function parseTowerAction(value: unknown): TowerAction | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const o = value as Record<string, unknown>;
	if (o.type === "new-floor") {
		const project = o.project;
		if (typeof project !== "string" || !ABSOLUTE.test(project) || project.length > TOWER_PATH_MAX || /[\0\n\r]/.test(project)) return undefined;
		if (o.prompt === undefined) return exactKeys(o, ["type", "project"]) ? { type: "new-floor", project } : undefined;
		const prompt = text(o.prompt, TOWER_MESSAGE_MAX_CHARS);
		return prompt && exactKeys(o, ["type", "project", "prompt"]) ? { type: "new-floor", project, prompt } : undefined;
	}
	if (!okId(o.sessionId)) return undefined;
	const sessionId = o.sessionId;
	switch (o.type) {
		case "message": { const t = text(o.text, TOWER_MESSAGE_MAX_CHARS); return t && exactKeys(o, ["type", "sessionId", "text"]) ? { type: "message", sessionId, text: t } : undefined; }
		case "cancel-helper": return okId(o.helperId) && exactKeys(o, ["type", "sessionId", "helperId"]) ? { type: "cancel-helper", sessionId, helperId: o.helperId } : undefined;
		case "permission": return (TOWER_PERMISSION_MODES as readonly unknown[]).includes(o.mode) && exactKeys(o, ["type", "sessionId", "mode"]) ? { type: "permission", sessionId, mode: o.mode as TowerPermissionMode } : undefined;
		case "review": return typeof o.enabled === "boolean" && exactKeys(o, ["type", "sessionId", "enabled"]) ? { type: "review", sessionId, enabled: o.enabled } : undefined;
		default: return undefined;
	}
}

export function towerInboxDir(hubDir: string, sessionId: string): string {
	if (!okId(sessionId)) throw new Error(`Gentle Tower: unsafe session id ${JSON.stringify(sessionId)}`);
	return join(dirname(hubDir), "inbox", sessionId);
}

function privateDir(dir: string) {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const st = lstatSync(dir);
	if (!st.isDirectory() || st.isSymbolicLink()) throw new Error(`Gentle Tower: inbox is not a directory: ${dir}`);
	if ((st.mode & 0o077) !== 0) chmodSync(dir, 0o700);
}

let sequence = 0;
export function writeTowerAction(hubDir: string, action: TowerSessionAction): string {
	const checked = parseTowerAction(action);
	if (!checked || checked.type === "new-floor") throw new Error("Gentle Tower: invalid action");
	const body = JSON.stringify(checked);
	// The session drops a larger file unread, so it is refused here, before it is queued.
	if (Buffer.byteLength(body) > TOWER_ACTION_MAX_BYTES) throw new Error(`Gentle Tower: action too large (${Buffer.byteLength(body)} bytes)`);
	const dir = towerInboxDir(hubDir, checked.sessionId);
	privateDir(dir);
	const id = `${Date.now().toString().padStart(15, "0")}-${String(sequence++ % 1e6).padStart(6, "0")}-${randomBytes(6).toString("hex")}`;
	const temp = join(dir, `.${id}.tmp`);
	writeFileSync(temp, body, { mode: 0o600, flag: "wx" });
	renameSync(temp, join(dir, `${id}.json`));
	return id;
}

export interface PendingTowerAction {
	/** Inbox filename identifying this queued action. */
	name: string;
	action: TowerSessionAction;
	/** Removes this action's inbox file once handled. */
	ack(): void;
}

/** Valid actions addressed to this session, oldest first; malformed files are removed immediately, valid files on `ack()`. */
export function readTowerActions(hubDir: string, sessionId: string): PendingTowerAction[] {
	const dir = towerInboxDir(hubDir, sessionId);
	let names: string[];
	try { names = readdirSync(dir).filter((n) => n.endsWith(".json") && !n.startsWith(".")).sort(); } catch { return []; }
	const out: PendingTowerAction[] = [];
	for (const name of names) {
		const path = join(dir, name);
		let valid: TowerSessionAction | undefined;
		try {
			const st = lstatSync(path);
			if (st.isFile() && st.size <= TOWER_ACTION_MAX_BYTES) {
				const action = parseTowerAction(JSON.parse(readFileSync(path, "utf8")));
				if (action && action.type !== "new-floor" && action.sessionId === sessionId) valid = action;
			}
		} catch { /* dropped */ }
		if (valid) out.push({ name, action: valid, ack: () => rmSync(path, { force: true }) });
		else rmSync(path, { force: true });
	}
	return out;
}

/** Valid actions addressed to this session, oldest first; every file read is removed. */
export function consumeTowerActions(hubDir: string, sessionId: string): TowerSessionAction[] {
	return readTowerActions(hubDir, sessionId).map((item) => { item.ack(); return item.action; });
}
