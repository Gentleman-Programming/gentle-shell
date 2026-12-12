import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gentlePiConfigHome } from "./agent-home.ts";
import { applyToolOverlay, loadToolOverlays } from "./agent-tool-overlay.ts";
import type { AgentProfilesFile } from "./agent-profiles.ts";
import { DEFAULT_REPORT_MAX_BYTES } from "./agents-report-cap.ts";
import { THINKING_LEVELS as ROUTING_THINKING_LEVELS, isServiceTier, type AgentModelConfig, type ServiceTier, type ThinkingLevel as RoutingThinkingLevel } from "./model-routing-authority.ts";

// Gentle Agents configuration. Agent definitions are markdown files with YAML
// frontmatter (the format gentle-ai installs) and runtime settings come from
// subagents.json at the global and project level. Everything here is pure
// apart from the discovery helpers, which take their roots as arguments.

export const AGENT_MODE = {
	TASK: "task",
	BACKGROUND: "background",
} as const;

export type AgentMode = (typeof AGENT_MODE)[keyof typeof AGENT_MODE];

export type ThinkingLevel = RoutingThinkingLevel;

// Preserve the uppercase compatibility keys without maintaining a second level list.
export const THINKING_LEVEL = Object.fromEntries(
	ROUTING_THINKING_LEVELS.map((level) => [level.toUpperCase(), level]),
) as { readonly [Level in ThinkingLevel as Uppercase<Level>]: Level };

export const AGENT_SCOPE = {
	GLOBAL: "global",
	PROJECT: "project",
} as const;

export type AgentScope = (typeof AGENT_SCOPE)[keyof typeof AGENT_SCOPE];

export const PROFILE_SOURCE = {
	PROFILE: "profile",
	DEFINITION: "definition",
	DEFAULT: "default",
	UNRESOLVED: "unresolved",
} as const;

export type ProfileSource = (typeof PROFILE_SOURCE)[keyof typeof PROFILE_SOURCE];

export interface ModelRef {
	provider: string | undefined;
	id: string;
}

export interface AgentDefinition {
	name: string;
	description: string;
	filePath: string;
	scope: AgentScope;
	instructions: string;
	model: ModelRef | undefined;
	thinking: ThinkingLevel | undefined;
	mode: AgentMode | undefined;
	tools: string[];
}

export interface AgentDefinitionError {
	filePath: string;
	error: string;
}

export interface ModelProfile {
	model: ModelRef | undefined;
	thinking: ThinkingLevel | undefined;
	tier?: ServiceTier;
}

export interface AgentsConfig {
	defaultModel: ModelRef | undefined;
	defaultThinking: ThinkingLevel | undefined;
	defaultMode: AgentMode;
	modelProfiles: Record<string, ModelProfile>;
	stallTimeoutMs: number;
	toolStallTimeoutMs: number;
	/** Total run time of a `gentle-ai-verify` child before it is asked for its verdict (`verify_budget_minutes`). */
	verifyBudgetMs: number;
	maxConcurrency: number;
	historyMaxTasks: number;
	/** UTF-8 bytes of a child report delivered into the parent's context (`report_max_bytes`); subagent_result always returns the full text. */
	reportMaxBytes: number;
}

export interface ProfileSources {
	model: ProfileSource;
	thinking: ProfileSource;
}

export interface ResolvedProfile {
	model: ModelRef | undefined;
	thinking: ThinkingLevel | undefined;
	tier?: ServiceTier;
	source: ProfileSources;
}

export interface DiscoveryRoots {
	cwd: string;
	home: string;
	agentHome?: string;
	configHome?: string;
}

export interface DiscoveryResult {
	agents: AgentDefinition[];
	errors: string[];
	notices: string[];
}

export type FrontmatterValue = string | string[];

export interface Frontmatter {
	data: Record<string, FrontmatterValue>;
	body: string;
}

const DEFAULT_STALL_TIMEOUT_MS = 4 * 60_000;
const DEFAULT_TOOL_STALL_TIMEOUT_MS = 30 * 60_000;
const DEFAULT_VERIFY_BUDGET_MINUTES = 60;
const DEFAULT_MAX_CONCURRENCY = 5;
const DEFAULT_HISTORY_MAX_TASKS = 200;
const THINKING_LEVELS: readonly string[] = ROUTING_THINKING_LEVELS;
const AGENT_MODES = Object.values(AGENT_MODE) as string[];

function unquote(value: string): string {
	const trimmed = value.trim();
	const quoted = (trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"));
	return quoted && trimmed.length >= 2 ? trimmed.slice(1, -1) : trimmed;
}

function parseInlineList(value: string): string[] {
	return value.slice(1, -1).split(",").map(unquote).filter((item) => item.length > 0);
}

// Just enough YAML for agent frontmatter: `key: scalar`, `key: [a, b]`, and
// `key:` followed by `- item` lines. Anything else stays a plain string.
export function parseFrontmatter(text: string): Frontmatter {
	const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
	if (!match) return { data: {}, body: text.trim() };
	const data: Record<string, FrontmatterValue> = {};
	let listKey: string | undefined;
	for (const raw of match[1].split(/\r?\n/)) {
		const item = /^\s*-\s+(.*)$/.exec(raw);
		if (item && listKey) {
			(data[listKey] as string[]).push(unquote(item[1]));
			continue;
		}
		const pair = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(raw);
		if (!pair) continue;
		const [, key, value] = pair;
		const trimmed = value.trim();
		if (trimmed.length === 0) {
			data[key] = [];
			listKey = key;
			continue;
		}
		listKey = undefined;
		data[key] = trimmed.startsWith("[") && trimmed.endsWith("]") ? parseInlineList(trimmed) : unquote(trimmed);
	}
	return { data, body: match[2].trim() };
}

export function parseModelRef(value: unknown): ModelRef | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	if (trimmed.length === 0) return undefined;
	const slash = trimmed.indexOf("/");
	if (slash <= 0) return { provider: undefined, id: trimmed };
	return { provider: trimmed.slice(0, slash), id: trimmed.slice(slash + 1) };
}

function parseThinking(value: unknown): ThinkingLevel | undefined | string {
	if (value === undefined) return undefined;
	const normalized = String(value).trim().toLowerCase();
	return THINKING_LEVELS.includes(normalized) ? (normalized as ThinkingLevel) : `thinking "${value}" is not one of ${THINKING_LEVELS.join(", ")}`;
}

function parseMode(value: unknown): AgentMode | undefined | string {
	if (value === undefined) return undefined;
	const normalized = String(value).trim().toLowerCase();
	return AGENT_MODES.includes(normalized) ? (normalized as AgentMode) : `mode "${value}" is not one of ${AGENT_MODES.join(", ")}`;
}

function parseTools(value: FrontmatterValue | undefined): string[] {
	if (value === undefined) return [];
	const items = Array.isArray(value) ? value : value.split(",");
	return items.map((item) => item.trim()).filter((item) => item.length > 0);
}

function scalar(value: FrontmatterValue | undefined): string | undefined {
	return typeof value === "string" ? value : undefined;
}

const KNOWN_AGENT_FRONTMATTER_KEYS: readonly string[] = ["name", "description", "model", "thinking", "effort", "thinking_level", "subagent_mode", "mode", "tools"];

// gentle-shell#3386: a key nothing reads (for example `extensions:`) used to be dropped silently.
export function unknownFrontmatterKeys(text: string): string[] {
	return Object.keys(parseFrontmatter(text).data).filter((key) => !KNOWN_AGENT_FRONTMATTER_KEYS.includes(key));
}

export function parseAgentDefinition(text: string, filePath: string, scope: AgentScope): AgentDefinition | AgentDefinitionError {
	const { data, body } = parseFrontmatter(text);
	const thinking = parseThinking(scalar(data.thinking) ?? scalar(data.effort) ?? scalar(data.thinking_level));
	if (thinking !== undefined && !THINKING_LEVELS.includes(thinking)) return { filePath, error: thinking };
	const mode = parseMode(scalar(data.subagent_mode) ?? scalar(data.mode));
	if (mode !== undefined && !AGENT_MODES.includes(mode)) return { filePath, error: mode };
	if (body.length === 0) return { filePath, error: "no instructions after the frontmatter" };
	const name = scalar(data.name)?.trim() || basename(filePath).replace(/\.md$/i, "");
	return {
		name,
		description: scalar(data.description)?.trim() ?? "",
		filePath,
		scope,
		instructions: body,
		model: parseModelRef(data.model),
		thinking: thinking as ThinkingLevel | undefined,
		mode: mode as AgentMode | undefined,
		tools: parseTools(data.tools),
	};
}

// Discovery order is precedence order: a later directory replaces an earlier
// definition with the same name, so project beats global and `subagents/`
// beats `agents/` within each scope.
function profileRoot(roots: DiscoveryRoots): string {
	return roots.agentHome ?? join(roots.home, ".pi", "agent");
}

export function agentDirectories(roots: DiscoveryRoots): Array<{ dir: string; scope: AgentScope }> {
	const agentHome = profileRoot(roots);
	return [
		{ dir: join(agentHome, "agents"), scope: AGENT_SCOPE.GLOBAL },
		{ dir: join(agentHome, "subagents"), scope: AGENT_SCOPE.GLOBAL },
		{ dir: join(roots.cwd, ".pi", "agents"), scope: AGENT_SCOPE.PROJECT },
		{ dir: join(roots.cwd, ".pi", "subagents"), scope: AGENT_SCOPE.PROJECT },
	];
}

/** Where a discovered definition came from, in `/gentle:profiles` terms. */
export type AgentSource = "builtin" | "user" | "project";

export interface AgentDirectory {
	dir: string;
	scope: AgentScope;
	source: AgentSource;
}

const PACKAGE_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

/** The agent directories of the bundled pi-subagents package, in lookup order. */
export function builtinAgentDirectories(cwd: string, home: string, packageRoot = PACKAGE_ROOT): string[] {
	return [
		join(packageRoot, "..", "pi-subagents-j0k3r", "agents"),
		join(cwd, ".pi", "npm", "node_modules", "pi-subagents-j0k3r", "agents"),
		join(home, ".local", "lib", "node_modules", "pi-subagents-j0k3r", "agents"),
		join(packageRoot, "..", "pi-subagents", "agents"),
		join(cwd, ".pi", "npm", "node_modules", "pi-subagents", "agents"),
		join(home, ".local", "lib", "node_modules", "pi-subagents", "agents"),
	];
}

/**
 * Every root `/gentle:profiles` lists, lowest precedence first: the built-in package
 * agents, the agent home, `~/.agents`, `<cwd>/.agents`, then `<cwd>/.pi`.
 */
export function profileAgentDirectories(roots: DiscoveryRoots, builtinDirs: readonly string[] = builtinAgentDirectories(roots.cwd, roots.home)): AgentDirectory[] {
	const agentHome = profileRoot(roots);
	return [
		...builtinDirs.map((dir) => ({ dir, scope: AGENT_SCOPE.GLOBAL, source: "builtin" as const })),
		{ dir: join(agentHome, "agents"), scope: AGENT_SCOPE.GLOBAL, source: "user" },
		{ dir: join(agentHome, "subagents"), scope: AGENT_SCOPE.GLOBAL, source: "user" },
		{ dir: join(roots.home, ".agents"), scope: AGENT_SCOPE.GLOBAL, source: "user" },
		{ dir: join(roots.cwd, ".agents"), scope: AGENT_SCOPE.PROJECT, source: "project" },
		{ dir: join(roots.cwd, ".pi", "agents"), scope: AGENT_SCOPE.PROJECT, source: "project" },
		{ dir: join(roots.cwd, ".pi", "subagents"), scope: AGENT_SCOPE.PROJECT, source: "project" },
	];
}

export interface SourcedDiscoveryResult extends DiscoveryResult {
	/** The source of each returned agent, by name. */
	sources: Map<string, AgentSource>;
}

/** Discovery over explicit directories; a later directory overrides an earlier one by name. */
export function discoverAgentsIn(roots: DiscoveryRoots, directories: readonly AgentDirectory[]): SourcedDiscoveryResult {
	const overlays = loadToolOverlays(roots.configHome ?? gentlePiConfigHome(), roots.cwd);
	const agents = new Map<string, AgentDefinition>();
	const sources = new Map<string, AgentSource>();
	const errors: string[] = [];
	for (const { dir, scope, source } of directories) {
		if (!existsSync(dir)) continue;
		for (const file of readdirSync(dir).filter((entry) => entry.toLowerCase().endsWith(".md")).sort()) {
			const filePath = join(dir, file);
			const text = readFileSync(filePath, "utf8");
			const parsed = parseAgentDefinition(text, filePath, scope);
			if ("error" in parsed) errors.push(`${filePath}: ${parsed.error}`);
			else {
				for (const key of unknownFrontmatterKeys(text)) overlays.notices.push(`${filePath}: unknown frontmatter key "${key}" is ignored`);
				const tools = applyToolOverlay(parsed.tools, overlays.entries[parsed.name]);
				agents.set(parsed.name, { ...parsed, tools });
				sources.set(parsed.name, source);
			}
		}
	}
	for (const name of Object.keys(overlays.entries).filter((name) => !agents.has(name))) {
		overlays.notices.push(`overlay names unknown agent "${name}"`);
	}
	return { agents: [...agents.values()].sort((a, b) => a.name.localeCompare(b.name)), errors, notices: overlays.notices, sources };
}

export function discoverAgents(roots: DiscoveryRoots): DiscoveryResult {
	const directories = agentDirectories(roots).map(({ dir, scope }) => ({ dir, scope, source: scope === AGENT_SCOPE.PROJECT ? "project" as const : "user" as const }));
	const { agents, errors, notices } = discoverAgentsIn(roots, directories);
	return { agents, errors, notices };
}

type RawConfig = Record<string, unknown> | undefined;

function positiveInteger(value: unknown, fallback: number): number {
	return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : fallback;
}

function parseProfiles(value: unknown): Record<string, ModelProfile> {
	const profiles: Record<string, ModelProfile> = {};
	if (!value || typeof value !== "object") return profiles;
	for (const [name, raw] of Object.entries(value as Record<string, unknown>)) {
		if (!raw || typeof raw !== "object") continue;
		const entry = raw as Record<string, unknown>;
		const thinking = parseThinking(entry.effort ?? entry.thinking);
		profiles[name] = { model: parseModelRef(entry.model), thinking: thinking !== undefined && THINKING_LEVELS.includes(thinking) ? (thinking as ThinkingLevel) : undefined, ...(isServiceTier(entry.tier) ? { tier: entry.tier } : {}) };
	}
	return profiles;
}

function mergeProfiles(base: Record<string, ModelProfile>, override: Record<string, ModelProfile>): Record<string, ModelProfile> {
	const merged = { ...base };
	for (const [name, profile] of Object.entries(override)) {
		merged[name] = { model: profile.model ?? base[name]?.model, thinking: profile.thinking ?? base[name]?.thinking };
	}
	return merged;
}

// Project settings override global ones field by field; model profiles merge
// per agent so a project can change one effort without repeating the model.
export function parseAgentsConfig(global: RawConfig, project: RawConfig): AgentsConfig {
	const merged: Record<string, unknown> = { ...(global ?? {}), ...(project ?? {}) };
	const thinking = parseThinking(merged.default_effort ?? merged.default_thinking_level ?? merged.default_thinking);
	const mode = parseMode(merged.default_mode);
	const stallTimeoutMs = positiveInteger(merged.stall_timeout_ms, DEFAULT_STALL_TIMEOUT_MS);
	return {
		defaultModel: parseModelRef(merged.default_model),
		defaultThinking: thinking !== undefined && THINKING_LEVELS.includes(thinking) ? (thinking as ThinkingLevel) : undefined,
		defaultMode: mode !== undefined && AGENT_MODES.includes(mode) ? (mode as AgentMode) : AGENT_MODE.TASK,
		modelProfiles: mergeProfiles(parseProfiles(global?.model_profiles), parseProfiles(project?.model_profiles)),
		// `timeout_ms` remains accepted as an inert legacy key so existing JSON
		// files load normally; only silence is bounded by `stall_timeout_ms`.
		stallTimeoutMs,
		// An announced tool call in flight is live work, not silence, so it gets a
		// longer ceiling; the idle budget still bounds a genuinely quiet child and
		// remains the hard floor for this one.
		toolStallTimeoutMs: Math.max(positiveInteger(merged.tool_stall_timeout_ms, DEFAULT_TOOL_STALL_TIMEOUT_MS), stallTimeoutMs),
		verifyBudgetMs: positiveInteger(merged.verify_budget_minutes, DEFAULT_VERIFY_BUDGET_MINUTES) * 60_000,
		maxConcurrency: positiveInteger(merged.max_concurrency, DEFAULT_MAX_CONCURRENCY),
		historyMaxTasks: positiveInteger(merged.history_max_tasks, DEFAULT_HISTORY_MAX_TASKS),
		reportMaxBytes: positiveInteger(merged.report_max_bytes, DEFAULT_REPORT_MAX_BYTES),
	};
}

function readJson(path: string): RawConfig {
	const read = readSubagentsFileResult(path);
	return read.status === "valid" ? read.value : undefined;
}

/** The two stores `subagents.json` is assembled from, global first. */
export function subagentsConfigPaths(roots: DiscoveryRoots): { global: string; project: string } {
	return {
		global: join(profileRoot(roots), "subagents.json"),
		project: join(roots.cwd, ".pi", "subagents.json"),
	};
}

/**
 * Read-side status of one `subagents.json`, kept apart from `loadAgentsConfig`'s
 * forgiving merge so a caller can report a missing layer separately from a
 * malformed one. It never writes and never repairs the file.
 */
export type SubagentsFileReadResult =
	| { status: "missing" }
	| { status: "invalid" }
	| { status: "valid"; value: Record<string, unknown> };

export function readSubagentsFileResult(path: string): SubagentsFileReadResult {
	if (!existsSync(path)) return { status: "missing" };
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? { status: "valid", value: parsed as Record<string, unknown> }
			: { status: "invalid" };
	} catch {
		return { status: "invalid" };
	}
}

export interface AgentsConfigLayers {
	global: AgentsConfig;
	project: AgentsConfig;
	merged: AgentsConfig;
	paths: { global: string; project: string };
}

export function loadAgentsConfigLayers(roots: DiscoveryRoots): AgentsConfigLayers {
	const paths = subagentsConfigPaths(roots);
	const globalRaw = readJson(paths.global);
	const projectRaw = readJson(paths.project);
	return {
		global: parseAgentsConfig(globalRaw, undefined),
		project: parseAgentsConfig(undefined, projectRaw),
		merged: parseAgentsConfig(globalRaw, projectRaw),
		paths,
	};
}

export function loadAgentsConfig(roots: DiscoveryRoots): AgentsConfig {
	return loadAgentsConfigLayers(roots).merged;
}

export interface UnconfiguredProfileEntry {
	/** Absolute path to the `subagents.json` file containing the offending entry. */
	filePath: string;
	/** Scope of the file ("global" or "project"). */
	scope: AgentScope;
	/** Role key under `model_profiles`. */
	role: string;
	/** Model reference whose provider has no configured credential. */
	model: ModelRef;
	/** Unconfigured provider id. */
	provider: string;
}

/**
 * Effective `model_profiles` entries across global and project `subagents.json`
 * whose winning model names a provider with no configured credential.
 * Project overrides global per role (matching `parseAgentsConfig`), so an
 * overridden global entry is not reported when the project supplies a
 * configured provider.
 */
export function findUnconfiguredModelProfiles(
	roots: DiscoveryRoots,
	isProviderConfigured: (provider: string) => boolean,
): UnconfiguredProfileEntry[] {
	const paths = subagentsConfigPaths(roots);
	const winning = new Map<string, { filePath: string; scope: AgentScope; model: ModelRef }>();
	for (const { filePath, scope } of [
		{ filePath: paths.global, scope: AGENT_SCOPE.GLOBAL },
		{ filePath: paths.project, scope: AGENT_SCOPE.PROJECT },
	]) {
		const read = readSubagentsFileResult(filePath);
		if (read.status !== "valid") continue;
		const profiles = parseProfiles(read.value.model_profiles);
		for (const [role, profile] of Object.entries(profiles)) {
			if (profile.model !== undefined) {
				winning.set(role, { filePath, scope, model: profile.model });
			}
		}
	}
	const unconfigured: UnconfiguredProfileEntry[] = [];
	for (const [role, entry] of winning) {
		const provider = entry.model.provider;
		if (provider !== undefined && !isProviderConfigured(provider)) {
			unconfigured.push({
				filePath: entry.filePath,
				scope: entry.scope,
				role,
				model: entry.model,
				provider,
			});
		}
	}
	return unconfigured;
}

export interface UnconfiguredModelFallback {
	/** The configured model that could not be used because its provider has no credential or could not be resolved to a configured provider. */
	rejectedModel: ModelRef;
	/** Provider name of `rejectedModel`, or `undefined` when `rejectedModel` was providerless. */
	provider: string | undefined;
	/** Offending config file path or profile source label, when known. */
	sourcePath: string | undefined;
	/** The configured fallback model, or `undefined` when inheriting Pi's default model. */
	fallbackModel: ModelRef | undefined;
	/** Source layer of the chosen fallback model. */
	fallbackSource: ProfileSource;
}

export interface ResolvedProfileWithFallback {
	profile: ResolvedProfile;
	fallback: UnconfiguredModelFallback | undefined;
}

export interface ProfileFallbackContext {
	/** Returns true when `provider` has configured credentials. */
	isProviderConfigured: (provider: string) => boolean;
	/**
	 * Resolves a providerless model id to a configured `ModelRef` matching child
	 * resolution, or `undefined` when no configured provider uniquely serves it.
	 * Providerless primary and fallback candidates are skipped when this cannot
	 * confirm a configured provider.
	 */
	resolveBareModel?: (id: string) => ModelRef | undefined;
	/** Global-only `subagents.json` config, used when a project override or pin fails. */
	globalConfig?: AgentsConfig;
	/** Project-only `subagents.json` config, used to attribute the offending config file. */
	projectConfig?: AgentsConfig;
	/** Paths to global and project `subagents.json`, used to name the offending config file. */
	configPaths?: { global: string; project: string };
	/** Label describing an explicit/pinned profile replacing `subagents.json`, when active. */
	pinnedProfileSource?: string;
	/** Session default models in priority order (e.g. live session model, then `settings.json` default). */
	sessionDefaultModels?: ReadonlyArray<ModelRef | undefined>;
}

export function withPinnedModelProfiles(
	config: AgentsConfig,
	pinned: AgentModelConfig | undefined,
): AgentsConfig {
	// No pin, and no pin-shaped input, both mean today's routing: a repository that
	// never opted in must not observe any difference.
	if (pinned === undefined) return config;
	// The profile replaces subagent routing wholesale. Merging would let routing
	// materialised in `subagents.json` by a previous global profile leak into a
	// repository that pinned a different one, which is the exact conflict a pin
	// exists to remove. Only `modelProfiles` moves: the orchestrator routing and
	// every operational default stay global.
	return { ...config, modelProfiles: parseProfiles(pinned) };
}

function pick<T>(candidates: Array<[T | undefined, ProfileSource]>): [T | undefined, ProfileSource] {
	return candidates.find(([value]) => value !== undefined) ?? [undefined, PROFILE_SOURCE.UNRESOLVED];
}

export interface UnmatchedProfileKey {
	key: string;
	suggestion: string | undefined;
}

// Issue #2196: a role key that names no discovered agent was silently ignored,
// so the child inherited the orchestrator model with no warning anywhere. The
// alias approach (PR #2233) was rejected because applying a bundled agent's
// profile to a user-owned same-short-name agent is the exact silence the
// prefix exists to prevent; reporting the unmatched key keeps resolution
// exact-match and makes the misconfiguration visible instead.
/**
 * Provider review roles (gentle-pi#2271): routed by key for the in-process
 * reviewer, never installed as agent files, so a model_profiles entry for them
 * is always matched.
 */
export const PROVIDER_REVIEW_ROLES = ["review-refuter", "review-validator"] as const;

export function unmatchedProfileKeys(
	modelProfiles: Record<string, ModelProfile>,
	agents: ReadonlyArray<{ name: string }>,
): UnmatchedProfileKey[] {
	const names = new Set(agents.map((agent) => agent.name));
	const lowerNames = new Set(agents.map((agent) => agent.name.toLowerCase()));
	const suggestionFor = (key: string): string | undefined => {
		const lowered = key.toLowerCase();
		if (lowerNames.has(lowered)) return agents.find((agent) => agent.name.toLowerCase() === lowered)?.name;
		const stripped = lowered.replace(/^gentle-ai-/, "");
		for (const candidate of [lowered, stripped]) {
			for (const name of lowerNames) {
				if (name === candidate || name === `gentle-ai-${candidate}`) {
					return agents.find((agent) => agent.name.toLowerCase() === name)?.name;
				}
			}
		}
		return undefined;
	};
	return Object.keys(modelProfiles)
		.filter((key) => !names.has(key))
		.map((key) => ({ key, suggestion: suggestionFor(key) }));
}

// Live routing targets without agent definition files; keep local to avoid a runtime import cycle.
const RESERVED_ROUTING_KEYS = new Set([...PROVIDER_REVIEW_ROLES, "orchestrator"]);

/** Removable keys exclude reserved targets, exact matches, and likely typos in the caller's full agent list. */
export function staleRoutingKeys(
	config: Record<string, { model?: unknown; thinking?: unknown }>,
	agents: ReadonlyArray<{ name: string }>,
): string[] {
	// Matching uses keys only; adapt the three stores without interpreting their values.
	const profiles = Object.fromEntries(
		Object.keys(config).map((key) => [key, { model: undefined, thinking: undefined }]),
	);
	return unmatchedProfileKeys(profiles, agents)
		.filter(({ key, suggestion }) => suggestion === undefined && !RESERVED_ROUTING_KEYS.has(key))
		.map(({ key }) => key)
		.sort();
}

/** Preserve identity on a no-op so callers can skip unnecessary store writes. */
export function removeRoutingKeys<T extends Record<string, unknown>>(
	config: T,
	keys: ReadonlyArray<string>,
): T {
	const present = keys.filter((key) => Object.prototype.hasOwnProperty.call(config, key));
	if (present.length === 0) return config;
	const updated = { ...config };
	for (const key of present) delete updated[key];
	return updated;
}

/** Remove selected routing keys without cloning unaffected profiles or metadata. */
export function removeRoutingKeysFromProfilesFile(
	file: AgentProfilesFile,
	keys: ReadonlyArray<string>,
): AgentProfilesFile {
	let profiles = file.profiles;
	for (const [name, config] of Object.entries(file.profiles)) {
		const updated: AgentModelConfig = removeRoutingKeys(config, keys);
		if (updated === config) continue;
		if (profiles === file.profiles) profiles = { ...file.profiles };
		profiles[name] = updated;
	}
	return profiles === file.profiles ? file : { ...file, profiles };
}

export function resolveAgentProfile(agent: AgentDefinition, config: AgentsConfig): ResolvedProfile {
	const profile = config.modelProfiles[agent.name];
	const [model, modelSource] = pick<ModelRef>([
		[profile?.model, PROFILE_SOURCE.PROFILE],
		[agent.model, PROFILE_SOURCE.DEFINITION],
		[config.defaultModel, PROFILE_SOURCE.DEFAULT],
	]);
	const [thinking, thinkingSource] = pick<ThinkingLevel>([
		[profile?.thinking, PROFILE_SOURCE.PROFILE],
		[agent.thinking, PROFILE_SOURCE.DEFINITION],
		[config.defaultThinking, PROFILE_SOURCE.DEFAULT],
	]);
	return { model, thinking, ...(profile?.tier === undefined ? {} : { tier: profile.tier }), source: { model: modelSource, thinking: thinkingSource } };
}

/**
 * Resolve an agent profile, falling back to a configured model when the winning
 * model's provider has no registered credentials (gentle-shell#3563).
 *
 * Fallback order:
 * 1. Global `subagents.json` `model_profiles[agent.name]` (when a project override or pin failed)
 * 2. Agent definition frontmatter `model`
 * 3. `subagents.json` `default_model` (merged, then global)
 * 4. Session default model candidates (live session model, `settings.json` default)
 * 5. `undefined` (inherit Pi's default model without `--model`)
 */
export function resolveAgentProfileWithFallback(
	agent: AgentDefinition,
	config: AgentsConfig,
	options: ProfileFallbackContext,
): ResolvedProfileWithFallback {
	const primary = resolveAgentProfile(agent, config);
	const rejected = primary.model;
	if (rejected === undefined) {
		return { profile: primary, fallback: undefined };
	}

	const resolveCandidate = (candidate: ModelRef | undefined): ModelRef | undefined => {
		if (candidate === undefined) return undefined;
		if (candidate.provider !== undefined) {
			return options.isProviderConfigured(candidate.provider) ? candidate : undefined;
		}
		const resolved = options.resolveBareModel?.(candidate.id);
		if (resolved?.provider === undefined) return undefined;
		return options.isProviderConfigured(resolved.provider) ? resolved : undefined;
	};

	const resolvedPrimary = resolveCandidate(rejected);
	if (resolvedPrimary !== undefined) {
		return {
			profile: resolvedPrimary === rejected ? primary : { ...primary, model: resolvedPrimary },
			fallback: undefined,
		};
	}

	let sourcePath: string | undefined;
	if (primary.source.model === PROFILE_SOURCE.PROFILE) {
		if (options.pinnedProfileSource !== undefined) sourcePath = options.pinnedProfileSource;
		else if (options.projectConfig?.modelProfiles[agent.name]?.model !== undefined) sourcePath = options.configPaths?.project;
		else if (options.globalConfig?.modelProfiles[agent.name]?.model !== undefined) sourcePath = options.configPaths?.global;
	} else if (primary.source.model === PROFILE_SOURCE.DEFINITION) {
		sourcePath = agent.filePath;
	} else if (primary.source.model === PROFILE_SOURCE.DEFAULT) {
		sourcePath = options.projectConfig?.defaultModel !== undefined ? options.configPaths?.project : options.configPaths?.global;
	}

	let chosenModel: ModelRef | undefined;
	let chosenSource: ProfileSource = PROFILE_SOURCE.UNRESOLVED;
	let chosenTier: ServiceTier | undefined;

	const globalRoleProfile = primary.source.model === PROFILE_SOURCE.PROFILE ? options.globalConfig?.modelProfiles[agent.name] : undefined;
	const resolvedGlobalRole = resolveCandidate(globalRoleProfile?.model);
	const resolvedDefinition = resolvedGlobalRole === undefined ? resolveCandidate(agent.model) : undefined;
	const resolvedDefault = resolvedGlobalRole === undefined && resolvedDefinition === undefined ? resolveCandidate(config.defaultModel) : undefined;
	const resolvedGlobalDefault = resolvedGlobalRole === undefined && resolvedDefinition === undefined && resolvedDefault === undefined
		? resolveCandidate(options.globalConfig?.defaultModel)
		: undefined;

	if (resolvedGlobalRole !== undefined) {
		chosenModel = resolvedGlobalRole;
		chosenSource = PROFILE_SOURCE.PROFILE;
		chosenTier = globalRoleProfile?.tier;
	} else if (resolvedDefinition !== undefined) {
		chosenModel = resolvedDefinition;
		chosenSource = PROFILE_SOURCE.DEFINITION;
	} else if (resolvedDefault !== undefined) {
		chosenModel = resolvedDefault;
		chosenSource = PROFILE_SOURCE.DEFAULT;
	} else if (resolvedGlobalDefault !== undefined) {
		chosenModel = resolvedGlobalDefault;
		chosenSource = PROFILE_SOURCE.DEFAULT;
	} else {
		for (const sessionModel of options.sessionDefaultModels ?? []) {
			const resolvedSession = resolveCandidate(sessionModel);
			if (resolvedSession !== undefined) {
				chosenModel = resolvedSession;
				chosenSource = PROFILE_SOURCE.DEFAULT;
				break;
			}
		}
	}

	const profile: ResolvedProfile = {
		model: chosenModel,
		thinking: primary.thinking,
		...(chosenTier === undefined ? {} : { tier: chosenTier }),
		source: { model: chosenSource, thinking: primary.source.thinking },
	};
	return {
		profile,
		fallback: {
			rejectedModel: rejected,
			provider: rejected.provider,
			sourcePath,
			fallbackModel: chosenModel,
			fallbackSource: chosenSource,
		},
	};
}

export function formatModelRef(model: ModelRef | undefined): string {
	if (!model) return "default";
	return model.provider ? `${model.provider}/${model.id}` : model.id;
}
