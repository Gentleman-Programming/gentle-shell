import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { gentlePiConfigHome } from "./agent-home.ts";

export type SidebarTabsPolicy = "on" | "off";
const SCHEMA = "gentle-pi.sidebar-tabs/v1";
const DESTINATIONS = ["main", "git", "gitHistory", "diff"] as const;
type Destination = typeof DESTINATIONS[number];
type Options = { gentlePiConfigHome?: string };
type Destinations = { main: SidebarTabsPolicy; git: SidebarTabsPolicy; gitHistory?: SidebarTabsPolicy; diff?: SidebarTabsPolicy };
export type SidebarTabsState = { policy: SidebarTabsPolicy; malformed: boolean; globalFile: string } & Record<Destination, SidebarTabsPolicy>;

const isChoice = (value: unknown): value is SidebarTabsPolicy => value === "on" || value === "off";

/**
 * Reads the file and validates only the keys this release knows. Keys from a
 * newer release are ignored here and preserved by the writer, so an older
 * binary can still read and change a file a newer one wrote.
 */
function readTabs(globalFile: string): { record?: Record<string, unknown>; missing: boolean } {
	try {
		const value: unknown = JSON.parse(readFileSync(globalFile, "utf8"));
		if (typeof value !== "object" || value === null || Array.isArray(value)) return { missing: false };
		const record = value as Record<string, unknown>;
		if (record.schema !== SCHEMA || !isChoice(record.policy)) return { missing: false };
		if (DESTINATIONS.some(key => key in record && !isChoice(record[key]))) return { missing: false };
		return { record, missing: false };
	} catch (error) {
		return { missing: typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT" };
	}
}

export function resolveSidebarTabs(options: Options = {}): SidebarTabsState {
	const globalFile = join(options.gentlePiConfigHome ?? gentlePiConfigHome(), "sidebar-tabs.json");
	const { record, missing } = readTabs(globalFile);
	// Destinations shipped in this release default on; a destination added
	// later must default off so older files keep their current layout.
	const destination = (key: Destination): SidebarTabsPolicy => record?.[key] === "off" ? "off" : "on";
	return {
		policy: record ? record.policy as SidebarTabsPolicy : "off",
		main: destination("main"),
		git: destination("git"),
		gitHistory: destination("gitHistory"),
		diff: destination("diff"),
		malformed: !record && !missing,
		globalFile,
	};
}

export function writeSidebarTabs(policy: SidebarTabsPolicy, options: Options = {}, destinations?: Destinations): string {
	const home = options.gentlePiConfigHome ?? gentlePiConfigHome();
	const current = resolveSidebarTabs(options);
	if (current.malformed) throw new Error(`Cannot update malformed or unreadable Tabs policy: ${current.globalFile}`);
	const preserved = readTabs(current.globalFile).record ?? {};
	const temporary = `${current.globalFile}.${randomUUID()}.tmp`;
	mkdirSync(home, { recursive: true });
	try {
		const selected = Object.fromEntries(DESTINATIONS.map(key => [key, destinations?.[key] ?? current[key]]));
		writeFileSync(temporary, `${JSON.stringify({ ...preserved, schema: SCHEMA, policy, ...selected })}\n`, { flag: "wx", mode: 0o600 });
		renameSync(temporary, current.globalFile);
	} finally {
		try { unlinkSync(temporary); } catch { /* Rename consumed the temporary file. */ }
	}
	return current.globalFile;
}
