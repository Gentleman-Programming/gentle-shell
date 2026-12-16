// Agent-model profiles: named, switchable snapshots of the global
// `models.json` routing behind `/gentle:profiles`. The store lives at
// `<configHome>/profiles.json` and single-profile exports at
// `<configHome>/profiles.export.json`. Everything here is pure except the two
// path helpers and the thin read/write wrappers at the bottom; the extension
// panel owns all TUI and orchestration concerns.

import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
	unmatchedProfileKeys,
} from "./agents-config.ts";
import {
	normalizeModelConfig,
	type AgentModelConfig,
	type AgentRoutingEntry,
} from "./model-routing-authority.ts";

export const PROFILES_KIND = "gentle-pi.agent_model_profiles";
export const PROFILES_VERSION = 1;

/**
 * B1 (gentle-shell#3840): digest of a normalized profile definition, used only
 * as source-changed notice evidence for a private snapshot. Canonical key
 * order; it never routes and is never a lookup key.
 */
export function profileDefinitionDigest(config: AgentModelConfig): string {
	const normalized = normalizeModelConfig(config) ?? {};
	const canonical = Object.fromEntries(
		Object.keys(normalized)
			.sort()
			.map((name) => {
				const route = normalized[name] as Record<string, unknown>;
				return [name, Object.fromEntries(Object.keys(route).sort().map((key) => [key, route[key]]))];
			}),
	);
	return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}
export const PROFILE_EXPORT_KIND = "gentle-pi.agent_model_profile";
export const PROFILE_EXPORT_VERSION = 1;

// The orchestrator workflow a profile opts into (full-delegation-mode S1).
//
// This deliberately does NOT live inside a profile's routing map. A profile's
// value is an `AgentModelConfig` — `Record<string, AgentRoutingEntry>` — and
// `normalizeModelConfig` drops every key that is not a routing entry, reporting
// it as a broken role. A nested `workflow` key would therefore be destroyed on
// the first read of `<configHome>/profiles.json`, so the flag travels in a
// sibling map keyed by profile name instead: same profile, same file, same
// live-switch semantics, unchanged routing contract.
export const ORCHESTRATOR_MODES = ["organic", "full-delegation"] as const;
export type OrchestratorMode = (typeof ORCHESTRATOR_MODES)[number];
/** Today's behaviour: the orchestrator may implement inline under the usual rules. */
export const DEFAULT_ORCHESTRATOR_MODE: OrchestratorMode = "organic";

export interface ProfileWorkflow {
	orchestratorMode: OrchestratorMode;
	/**
	 * Controlled Engineering (controlled-engineering S1): authoring rules against
	 * unrequested machinery. Off by default and never written while off.
	 */
	controlledEngineering?: boolean;
}

export interface AgentProfilesFile {
	kind: typeof PROFILES_KIND;
	version: typeof PROFILES_VERSION;
	active?: string;
	profiles: Record<string, AgentModelConfig>;
	/** Per-profile workflow opt-ins; absent means every profile is organic. */
	workflow?: Record<string, ProfileWorkflow>;
}

export function isOrchestratorMode(value: unknown): value is OrchestratorMode {
	return typeof value === "string" && (ORCHESTRATOR_MODES as readonly string[]).includes(value);
}

export type AgentProfileErrorCode =
	| "invalid_name"
	| "duplicate_name"
	| "missing_profile"
	| "active_profile";

export class AgentProfileError extends Error {
	readonly code: AgentProfileErrorCode;

	constructor(code: AgentProfileErrorCode, message: string) {
		super(message);
		this.name = "AgentProfileError";
		this.code = code;
	}
}

const PROFILE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
// Names that pass the slug pattern would still collide with object prototype
// members when used as record keys, so they are rejected explicitly.
const RESERVED_PROFILE_NAMES = new Set(["__proto__", "constructor", "prototype"]);

const INHERIT_MODEL_LABEL = "inherit";

/**
 * Reserved routing key for the orchestrator selection.
 *
 * A profile is a complete snapshot of the routing, and the orchestrator is part
 * of it, but the orchestrator is not an agent: it is never written to
 * `subagents.json`, never has an agent file, and its model lives in Pi's global
 * `settings.json`. The key is reserved so the routing map can carry it while
 * every agent-facing path skips it.
 */
export const PROFILE_ORCHESTRATOR_KEY = "orchestrator";

export function isProfileOrchestratorKey(key: string): boolean {
	return key === PROFILE_ORCHESTRATOR_KEY;
}

/** The profile's own orchestrator entry, when the profile defines one. */
export function readProfileOrchestrator(
	config: AgentModelConfig,
): AgentRoutingEntry | undefined {
	if (!Object.prototype.hasOwnProperty.call(config, PROFILE_ORCHESTRATOR_KEY)) return undefined;
	const entry = config[PROFILE_ORCHESTRATOR_KEY];
	return entry && Object.keys(entry).length > 0 ? entry : undefined;
}

/**
 * The routing map without its reserved orchestrator key, for every caller that
 * counts or lists roles: the orchestrator is not a role.
 */
export function profileRoleEntries(config: AgentModelConfig): Array<[string, AgentRoutingEntry]> {
	return Object.entries(config).filter(([agent]) => !isProfileOrchestratorKey(agent));
}

export function isValidProfileName(value: unknown): value is string {
	return (
		typeof value === "string" &&
		PROFILE_NAME_PATTERN.test(value) &&
		!RESERVED_PROFILE_NAMES.has(value)
	);
}

export function emptyProfilesFile(): AgentProfilesFile {
	return { kind: PROFILES_KIND, version: PROFILES_VERSION, active: undefined, profiles: {} };
}

// ---- Parse and normalize ----

export interface ProfilesParseDrops {
	droppedProfiles: string[];
	droppedAgents: Array<{ profile: string; agent: string }>;
	/** An `active` marker that did not name a normalized profile, when present. */
	droppedActive?: string;
	/**
	 * Workflow modes that named an unknown profile or an unknown mode, when any.
	 * Optional so the existing drops shape stays compatible for callers and tests
	 * that assert it without a workflow map.
	 */
	droppedWorkflow?: Array<{ profile: string; mode: string }>;
}

export interface NormalizedProfilesFile {
	file: AgentProfilesFile;
	drops: ProfilesParseDrops;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
	return Object.prototype.hasOwnProperty.call(record, key);
}

function requireValidName(name: string): string {
	if (!isValidProfileName(name)) {
		throw new AgentProfileError(
			"invalid_name",
			`Invalid profile name: ${JSON.stringify(name)}. Use 1-64 characters (letters, numbers, '.', '_', '-') starting with a letter or number.`,
		);
	}
	return name;
}

export function normalizeProfilesFile(value: unknown): NormalizedProfilesFile | undefined {
	if (!isRecord(value)) return undefined;
	if (value.kind !== PROFILES_KIND || value.version !== PROFILES_VERSION) return undefined;
	const rawProfiles = value.profiles;
	if (!isRecord(rawProfiles)) return undefined;
	const profiles: Record<string, AgentModelConfig> = {};
	const drops: ProfilesParseDrops = { droppedProfiles: [], droppedAgents: [] };
	for (const [name, rawConfig] of Object.entries(rawProfiles)) {
		if (!isValidProfileName(name)) {
			drops.droppedProfiles.push(name);
			continue;
		}
		const config = normalizeModelConfig(rawConfig);
		if (!config) {
			drops.droppedProfiles.push(name);
			continue;
		}
		for (const agent of Object.keys(isRecord(rawConfig) ? rawConfig : {})) {
			if (!hasOwn(config, agent)) drops.droppedAgents.push({ profile: name, agent });
		}
		profiles[name] = config;
	}
	let active: string | undefined;
	if (value.active !== undefined) {
		if (
			typeof value.active === "string" &&
			isValidProfileName(value.active) &&
			hasOwn(profiles, value.active)
		) {
			active = value.active;
		} else {
			// Never clear the marker silently: a stale `active` is exactly the state
			// an operator needs to see, not have disappear.
			drops.droppedActive =
				typeof value.active === "string" ? value.active : JSON.stringify(value.active);
		}
	}
	const workflow = normalizeWorkflowMap(value.workflow, profiles, drops);
	return {
		file: {
			kind: PROFILES_KIND,
			version: PROFILES_VERSION,
			active,
			profiles,
			...(workflow === undefined ? {} : { workflow }),
		},
		drops,
	};
}

/**
 * Keeps only workflow opt-ins that name a surviving profile and a declared
 * mode. Anything else is reported through `drops.droppedWorkflow` instead of
 * being honoured or silently erased (full-delegation-mode S6).
 */
function normalizeWorkflowMap(
	value: unknown,
	profiles: Record<string, AgentModelConfig>,
	drops: ProfilesParseDrops,
): Record<string, ProfileWorkflow> | undefined {
	if (value === undefined) return undefined;
	if (!isRecord(value)) return undefined;
	const workflow: Record<string, ProfileWorkflow> = {};
	const dropped: Array<{ profile: string; mode: string }> = [];
	for (const [name, rawEntry] of Object.entries(value)) {
		const rawMode = isRecord(rawEntry) ? rawEntry.orchestratorMode : undefined;
		const described = rawMode === undefined ? JSON.stringify(rawEntry ?? null) : String(rawMode);
		if (!hasOwn(profiles, name) || !isOrchestratorMode(rawMode)) {
			dropped.push({ profile: name, mode: described });
			continue;
		}
		// Only exactly `true` turns Controlled Engineering on; any other value reads as off.
		const controlledEngineering = isRecord(rawEntry) && rawEntry.controlledEngineering === true;
		workflow[name] = persistedWorkflow({ orchestratorMode: rawMode, controlledEngineering });
	}
	if (dropped.length > 0) drops.droppedWorkflow = dropped;
	// An all-default map carries no information: keep the file identical to the
	// pre-change shape so an opted-out file never grows a `workflow` key.
	const meaningful = Object.fromEntries(
		Object.entries(workflow).filter(([, entry]) => isMeaningfulWorkflow(entry)),
	);
	return Object.keys(meaningful).length === 0 ? undefined : meaningful;
}

export type ProfilesFileParseResult =
	| { status: "invalid" }
	| { status: "valid"; file: AgentProfilesFile };

export function parseProfilesFileText(text: string): ProfilesFileParseResult {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return { status: "invalid" };
	}
	const file = normalizeProfilesFile(value)?.file;
	return file ? { status: "valid", file } : { status: "invalid" };
}

function cloneProfileConfig(config: AgentModelConfig): AgentModelConfig {
	return Object.fromEntries(
		Object.entries(config).map(([agent, entry]) => [agent, { ...entry }]),
	);
}

function cloneProfiles(
	profiles: Record<string, AgentModelConfig>,
): Record<string, AgentModelConfig> {
	return Object.fromEntries(
		Object.entries(profiles).map(([name, config]) => [name, cloneProfileConfig(config)]),
	);
}

export function serializeProfilesFile(file: AgentProfilesFile): string {
	const payload: Record<string, unknown> = {
		kind: file.kind,
		version: file.version,
		profiles: cloneProfiles(file.profiles),
	};
	if (file.active !== undefined) payload.active = file.active;
	const workflow = meaningfulWorkflowMap(file.workflow, file.profiles);
	if (workflow !== undefined) payload.workflow = workflow;
	return `${JSON.stringify(payload, null, 2)}\n`;
}

/** The subset of a workflow map worth persisting: declared profiles with a non-default setting. */
function meaningfulWorkflowMap(
	workflow: Record<string, ProfileWorkflow> | undefined,
	profiles: Record<string, AgentModelConfig>,
): Record<string, ProfileWorkflow> | undefined {
	if (workflow === undefined) return undefined;
	const kept = Object.fromEntries(
		Object.entries(workflow)
			.filter(([name, entry]) => hasOwn(profiles, name) && isMeaningfulWorkflow(entry))
			.map(([name, entry]) => [name, persistedWorkflow(entry)]),
	);
	return Object.keys(kept).length === 0 ? undefined : kept;
}

/** Whether an entry differs from the defaults (organic, Controlled Engineering off). */
function isMeaningfulWorkflow(entry: ProfileWorkflow): boolean {
	return entry.orchestratorMode !== DEFAULT_ORCHESTRATOR_MODE || entry.controlledEngineering === true;
}

/** The stored shape of an entry: the mode always, the option only while on. */
function persistedWorkflow(entry: ProfileWorkflow): ProfileWorkflow {
	return entry.controlledEngineering === true
		? { orchestratorMode: entry.orchestratorMode, controlledEngineering: true }
		: { orchestratorMode: entry.orchestratorMode };
}

// ---- Store mutations (each returns a new file and never mutates the input) ----

export function createProfile(
	file: AgentProfilesFile,
	name: string,
	config: AgentModelConfig,
): AgentProfilesFile {
	requireValidName(name);
	if (hasOwn(file.profiles, name)) {
		throw new AgentProfileError("duplicate_name", `Profile already exists: ${name}.`);
	}
	return { ...file, profiles: { ...file.profiles, [name]: cloneProfileConfig(config) } };
}

export function updateProfile(
	file: AgentProfilesFile,
	name: string,
	config: AgentModelConfig,
): AgentProfilesFile {
	requireValidName(name);
	if (!hasOwn(file.profiles, name)) {
		throw new AgentProfileError("missing_profile", `Profile does not exist: ${name}.`);
	}
	return { ...file, profiles: { ...file.profiles, [name]: cloneProfileConfig(config) } };
}

export function duplicateProfile(
	file: AgentProfilesFile,
	from: string,
	to: string,
): AgentProfilesFile {
	requireValidName(from);
	if (!hasOwn(file.profiles, from)) {
		throw new AgentProfileError("missing_profile", `Profile does not exist: ${from}.`);
	}
	requireValidName(to);
	if (hasOwn(file.profiles, to)) {
		throw new AgentProfileError("duplicate_name", `Profile already exists: ${to}.`);
	}
	const created = createProfile(file, to, file.profiles[from]);
	return withProfileWorkflow(created, to, readProfileWorkflow(file, from));
}

export function renameProfile(
	file: AgentProfilesFile,
	from: string,
	to: string,
): AgentProfilesFile {
	requireValidName(from);
	if (!hasOwn(file.profiles, from)) {
		throw new AgentProfileError("missing_profile", `Profile does not exist: ${from}.`);
	}
	requireValidName(to);
	if (hasOwn(file.profiles, to)) {
		throw new AgentProfileError("duplicate_name", `Profile already exists: ${to}.`);
	}
	const profiles = Object.fromEntries(
		Object.entries(file.profiles).map(([name, config]) => [
			name === from ? to : name,
			cloneProfileConfig(config),
		]),
	);
	return {
		...file,
		active: file.active === from ? to : file.active,
		profiles,
		...(renamedWorkflow(file.workflow, from, to) === undefined
			? {}
			: { workflow: renamedWorkflow(file.workflow, from, to) }),
	};
}

export function deleteProfile(file: AgentProfilesFile, name: string): AgentProfilesFile {
	requireValidName(name);
	if (!hasOwn(file.profiles, name)) {
		throw new AgentProfileError("missing_profile", `Profile does not exist: ${name}.`);
	}
	if (file.active === name) {
		throw new AgentProfileError(
			"active_profile",
			`Profile ${name} is active. Apply another profile before deleting it.`,
		);
	}
	return {
		...file,
		profiles: Object.fromEntries(
			Object.entries(file.profiles).filter(([profileName]) => profileName !== name),
		),
		...(workflowWithout(file.workflow, name) === undefined
			? {}
			: { workflow: workflowWithout(file.workflow, name) }),
	};
}

export function setActiveProfile(file: AgentProfilesFile, name: string): AgentProfilesFile {
	requireValidName(name);
	if (!hasOwn(file.profiles, name)) {
		throw new AgentProfileError("missing_profile", `Profile does not exist: ${name}.`);
	}
	return { ...file, active: name };
}

// ---- Per-profile orchestrator workflow (full-delegation-mode) ----

/**
 * The orchestrator mode a profile carries, defaulting to today's behaviour.
 *
 * Unknown names resolve to the default instead of throwing: this is read on
 * every prompt build, and a profile deleted or renamed between reads must not
 * be able to break the orchestrator prompt.
 */
export function readProfileWorkflow(file: AgentProfilesFile, name: string): ProfileWorkflow {
	const entry = file.workflow !== undefined && hasOwn(file.workflow, name) ? file.workflow[name] : undefined;
	return {
		orchestratorMode: entry?.orchestratorMode ?? DEFAULT_ORCHESTRATOR_MODE,
		controlledEngineering: entry?.controlledEngineering === true,
	};
}

/**
 * Opts one profile into a mode (S1). Selecting the default removes the entry
 * instead of persisting it, so an all-organic store keeps its pre-change shape.
 */
export function setProfileOrchestratorMode(
	file: AgentProfilesFile,
	name: string,
	mode: OrchestratorMode,
): AgentProfilesFile {
	return withProfileWorkflow(file, name, { ...readProfileWorkflow(file, name), orchestratorMode: mode });
}

/** Turns Controlled Engineering on or off for one profile, keeping its mode. */
export function setProfileControlledEngineering(
	file: AgentProfilesFile,
	name: string,
	enabled: boolean,
): AgentProfilesFile {
	return withProfileWorkflow(file, name, { ...readProfileWorkflow(file, name), controlledEngineering: enabled });
}

/** Stores one profile's workflow, removing the entry when it holds only defaults. */
function withProfileWorkflow(
	file: AgentProfilesFile,
	name: string,
	workflow: ProfileWorkflow,
): AgentProfilesFile {
	requireValidName(name);
	if (!hasOwn(file.profiles, name)) {
		throw new AgentProfileError("missing_profile", `Profile does not exist: ${name}.`);
	}
	if (!isMeaningfulWorkflow(workflow)) return { ...file, workflow: workflowWithout(file.workflow, name) };
	return { ...file, workflow: { ...file.workflow, [name]: persistedWorkflow(workflow) } };
}

/** The mode the focused profile would get from one key press (panel `d`). */
export function toggleProfileOrchestratorMode(
	file: AgentProfilesFile,
	name: string,
): AgentProfilesFile {
	const current = readProfileWorkflow(file, name).orchestratorMode;
	const next = ORCHESTRATOR_MODES[(ORCHESTRATOR_MODES.indexOf(current) + 1) % ORCHESTRATOR_MODES.length];
	return setProfileOrchestratorMode(file, name, next);
}

/** Drops one profile's workflow entry, and the map itself once it is empty. */
function workflowWithout(
	workflow: Record<string, ProfileWorkflow> | undefined,
	name: string,
): Record<string, ProfileWorkflow> | undefined {
	if (workflow === undefined) return undefined;
	const kept = Object.fromEntries(Object.entries(workflow).filter(([key]) => key !== name));
	return Object.keys(kept).length === 0 ? undefined : kept;
}

function renamedWorkflow(
	workflow: Record<string, ProfileWorkflow> | undefined,
	from: string,
	to: string,
): Record<string, ProfileWorkflow> | undefined {
	if (workflow === undefined) return undefined;
	const remapped = Object.fromEntries(
		Object.entries(workflow).map(([key, entry]) => [key === from ? to : key, entry]),
	);
	return Object.keys(remapped).length === 0 ? undefined : remapped;
}

// ---- Summaries and panel decision helpers ----

export interface ProfileModelSummary {
	model: string;
	count: number;
	roles: string[];
}

export interface ProfileSummary {
	models: ProfileModelSummary[];
	total: number;
}

export function summarizeProfile(config: AgentModelConfig): ProfileSummary {
	const byModel = new Map<string, string[]>();
	for (const [agent, entry] of profileRoleEntries(config)) {
		const model = entry?.model ?? INHERIT_MODEL_LABEL;
		const roles = byModel.get(model);
		if (roles) roles.push(agent);
		else byModel.set(model, [agent]);
	}
	const models = [...byModel.entries()]
		.map(([model, roles]) => ({
			model,
			count: roles.length,
			roles: [...roles].sort((left, right) => left.localeCompare(right)),
		}))
		.sort(
			(left, right) =>
				right.count - left.count || left.model.localeCompare(right.model),
		);
	return { models, total: models.reduce((sum, model) => sum + model.count, 0) };
}

export function formatProfileSummaryLines(summary: ProfileSummary): string[] {
	if (summary.total === 0) {
		return ["No routing entries — every agent inherits its default model."];
	}
	return summary.models.map(
		(model) =>
			`${model.count} ${model.count === 1 ? "agent" : "agents"} → ${model.model}: ${model.roles.join(", ")}`,
	);
}

export interface ProfileRoutingRow {
	agent: string;
	model: string;
	thinking: string;
}

/**
 * One row per agent, in a stable alphabetical order so the profile's routing and
 * the effective routing can be compared line by line, and with the reserved
 * orchestrator key excluded because it is rendered on its own line.
 */
export function profileRoutingRows(config: AgentModelConfig): ProfileRoutingRow[] {
	return profileRoleEntries(config)
		.map(([agent, entry]) => ({
			agent,
			model: entry?.model ?? INHERIT_MODEL_LABEL,
			thinking: entry?.thinking ?? INHERIT_MODEL_LABEL,
		}))
		.sort((left, right) => left.agent.localeCompare(right.agent));
}

/**
 * Issue #2196 (PR #2233 maintainer decision): a routing row whose key names no
 * discovered agent was rendered as a valid-looking row while its setting was
 * silently ignored at launch. Each unmatched row gets one note: a did-you-mean
 * suggestion when the packaged short name maps to a discovered agent, and a
 * plain "no matching agent" otherwise. Matched rows get no note.
 */
export function unmatchedRoutingNotes(
	rows: ProfileRoutingRow[],
	agentNames: string[],
): Map<string, string> {
	const unmatched = unmatchedProfileKeys(
		Object.fromEntries(rows.map((row) => [row.agent, { model: undefined, thinking: undefined }])),
		agentNames.map((name) => ({ name })),
	);
	return new Map(
		unmatched.map(({ key, suggestion }) => [
			key,
			suggestion === undefined ? "no matching agent" : `did you mean ${suggestion}?`,
		]),
	);
}

/**
 * Column widths shared by every routing table in one panel, so the profile's
 * routing and the effective routing align column for column instead of each
 * section sizing itself.
 */
export function routingColumnWidths(
	...groups: ProfileRoutingRow[][]
): { agent: number; model: number } {
	const rows = groups.flat();
	return {
		agent: rows.reduce((width, row) => Math.max(width, row.agent.length), 0),
		model: rows.reduce((width, row) => Math.max(width, row.model.length), 0),
	};
}

export function formatRoutingRow(
	row: ProfileRoutingRow,
	widths: { agent: number; model: number },
): string {
	return `${row.agent.padEnd(widths.agent)}  ${row.model.padEnd(widths.model)}  ${row.thinking}`;
}

/**
 * A single line describing an orchestrator selection, for the panel header. The
 * label distinguishes "this profile sets nothing" from "settings.json cannot be
 * read", which are different operator states.
 */
export function formatOrchestratorSelection(entry: AgentRoutingEntry | undefined): string {
	if (entry?.model === undefined) {
		return entry?.thinking === undefined
			? INHERIT_MODEL_LABEL
			: `${INHERIT_MODEL_LABEL} · ${entry.thinking}`;
	}
	return [entry.model, entry.thinking, entry.tier === "fast" ? "Fast" : entry.tier === "standard" ? "Standard" : undefined].filter(Boolean).join(" · ");
}

export interface ProfileListItem {
	id: string;
	label: string;
	description: string;
}

/** One list item per saved profile, named with the markers that explain what a launch would use: the global `(active)` claim, plus `(pinned)` for the pin winner or `(session)` for this session's binding when either applies. */
export function buildProfileListItems(
	file: AgentProfilesFile,
	pinned?: string,
	sessionBound?: string,
): ProfileListItem[] {
	return Object.entries(file.profiles).map(([name, config]) => {
		const roles = profileRoleEntries(config).length;
		const active = name === file.active ? `${name} (active)` : name;
		// A pinned profile is the one this repository launches with, which is not the
		// same thing as the globally active profile, so both are named. A session
		// binding outranks the pin in this list (slice 1 stores it; slice 2,
		// gentle-shell#1558, makes launches resolve it), so its marker wins on the
		// same profile.
		const label = name === sessionBound
			? `${active} (session)`
			: name === pinned
				? `${active} (pinned)`
				: active;
		return {
			id: name,
			label,
			description: `${roles} ${roles === 1 ? "role" : "roles"}`,
		};
	});
}

export function bootstrapProfilesFile(currentConfig: AgentModelConfig): AgentProfilesFile {
	const config = normalizeModelConfig(currentConfig) ?? {};
	const file = createProfile(emptyProfilesFile(), "current", config);
	return Object.keys(config).length > 0 ? setActiveProfile(file, "current") : file;
}

// ---- Single-profile export ----

export interface ProfileExport {
	name: string;
	config: AgentModelConfig;
}

export interface ProfileExportParseResult extends ProfileExport {
	droppedAgents: string[];
}

export function serializeProfileExport(name: string, config: AgentModelConfig): string {
	requireValidName(name);
	return `${JSON.stringify(
		{
			kind: PROFILE_EXPORT_KIND,
			version: PROFILE_EXPORT_VERSION,
			name,
			config: cloneProfileConfig(config),
		},
		null,
		2,
	)}\n`;
}

export function parseProfileExportTextWithDrops(
	text: string,
): ProfileExportParseResult | undefined {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return undefined;
	}
	if (!isRecord(value)) return undefined;
	if (value.kind !== PROFILE_EXPORT_KIND || value.version !== PROFILE_EXPORT_VERSION) {
		return undefined;
	}
	if (!isValidProfileName(value.name) || !isRecord(value.config)) return undefined;
	const config = normalizeModelConfig(value.config);
	if (!config) return undefined;
	const droppedAgents = Object.keys(value.config).filter(
		(agent) => !hasOwn(config, agent),
	);
	return { name: value.name, config, droppedAgents };
}

export function parseProfileExportText(text: string): ProfileExport | undefined {
	const result = parseProfileExportTextWithDrops(text);
	return result ? { name: result.name, config: result.config } : undefined;
}

// ---- Path helpers and file wrappers ----

export type ProfilesFileReadResult =
	| { status: "missing" }
	| { status: "invalid" }
	| { status: "valid"; file: AgentProfilesFile; drops: ProfilesParseDrops };

export function profilesFilePath(configHome: string): string {
	return join(configHome, "profiles.json");
}

export function profileExportPath(configHome: string): string {
	return join(configHome, "profiles.export.json");
}

export function readProfilesFileResult(path: string): ProfilesFileReadResult {
	if (!existsSync(path)) return { status: "missing" };
	let value: unknown;
	try {
		value = JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return { status: "invalid" };
	}
	// Parse through normalizeProfilesFile so the caller can name every entry
	// dropped by normalization instead of losing it silently.
	const normalized = normalizeProfilesFile(value);
	if (!normalized) return { status: "invalid" };
	return { status: "valid", file: normalized.file, drops: normalized.drops };
}

/**
 * Replace a JSON store through a sibling temp file and a rename. A direct write
 * that is interrupted leaves truncated JSON, which the readers must then reject as
 * unreadable, so the destination is only ever swapped for a complete file and the
 * temp file is removed on every failure path. Shared by the profiles store and the
 * per-repository profile pin so both stores keep the same atomicity guarantee.
 */
export function writeJsonFileAtomicallySync(path: string, text: string): void {
	// Replacing a file with identical bytes is not a change, so it is skipped instead
	// of churning the mtime. Pin writes are the reason this matters: re-applying the
	// profile a repository already pins must not touch the pin file. An unreadable or
	// missing destination simply falls through to the atomic write below.
	try {
		if (readFileSync(path, "utf8") === text) return;
	} catch {
		// Fall through: the file is absent or not readable as text.
	}
	mkdirSync(dirname(path), { recursive: true });
	const temporary = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
	const descriptor = openSync(
		temporary,
		constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
		0o600,
	);
	// Every step records its own failure and cleanup never throws, so the error
	// that actually broke the write is the one reported: a failing close or unlink
	// must not mask a failed write or rename, and the temp file is removed on every
	// path.
	const failures: unknown[] = [];
	try {
		writeFileSync(descriptor, text);
	} catch (error) {
		failures.push(error);
	}
	try {
		closeSync(descriptor);
	} catch (error) {
		failures.push(error);
	}
	if (failures.length === 0) {
		try {
			renameSync(temporary, path);
		} catch (error) {
			failures.push(error);
		}
	}
	try {
		unlinkSync(temporary);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") failures.push(error);
	}
	if (failures.length > 0) throw failures[0];
}

export function writeProfilesFileSync(path: string, file: AgentProfilesFile): void {
	writeJsonFileAtomicallySync(path, serializeProfilesFile(file));
}

/**
 * Read-merge-write (#3739): applies `mutate` to the store as it is on disk right
 * now, not to a copy loaded earlier, so changes another session saved to other
 * profiles survive. A missing store reads as empty; an invalid one is never
 * overwritten. A mutation that throws writes nothing. Returns the written file.
 */
export function updateProfilesFile(
	path: string,
	mutate: (current: AgentProfilesFile) => AgentProfilesFile,
): AgentProfilesFile {
	const read = readProfilesFileResult(path);
	if (read.status === "invalid") {
		throw new Error(`${path} is invalid JSON or not a profiles file; it was left unchanged.`);
	}
	const next = mutate(read.status === "valid" ? read.file : emptyProfilesFile());
	writeProfilesFileSync(path, next);
	return next;
}
