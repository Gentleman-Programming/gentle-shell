import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gentlePiConfigHome } from "./agent-home.ts";

// ---------------------------------------------------------------------------
// Background subagents policy — project > global > env > default on
//
// Pure resolver, extracted from extensions/gentle-ai.ts so the runtime side
// (extensions/gentle-agents.ts) can read the effective policy without
// importing the pi extension surface. No pi imports belong in this file.
// ---------------------------------------------------------------------------

export type BackgroundSubagentsPolicy = "on" | "off";

/** Which of the four sources decided the effective policy. */
export type BackgroundSubagentsSource =
	| "project_file"
	| "global_file"
	| "environment"
	| "default";

export interface BackgroundSubagentsResolution {
	policy: BackgroundSubagentsPolicy;
	source: BackgroundSubagentsSource;
	/** The deciding file was present but failed the strict decode. */
	malformed: boolean;
	projectFile: string;
	globalFile: string;
	projectFileExists: boolean;
	globalFileExists: boolean;
	/** The raw env value, reported even when it is unrecognized and inert. */
	envValue: string | undefined;
}

export interface LoadBackgroundSubagentsOptions {
	/** Override the config home directory (used in tests to avoid touching ~/.pi). */
	gentlePiConfigHome?: string;
	/** Override the environment lookup (used in tests). */
	env?: Record<string, string | undefined>;
}

export const BACKGROUND_SUBAGENTS_SCHEMA = "gentle-pi.background-subagents/v1";
export const BACKGROUND_SUBAGENTS_FILE = "background-subagents.json";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Strict decode of {"schema":"gentle-pi.background-subagents/v1","policy":"on"|"off"}.
 * Any malformed shape (bad JSON, wrong schema, unknown keys, invalid policy)
 * returns undefined so the caller fails closed to "off".
 */
export function parseBackgroundSubagentsPolicyFile(
	raw: string,
): BackgroundSubagentsPolicy | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return undefined;
	}
	if (!isRecord(parsed)) return undefined;
	if (parsed.schema !== BACKGROUND_SUBAGENTS_SCHEMA) return undefined;
	if (parsed.policy !== "on" && parsed.policy !== "off") return undefined;
	if (Object.keys(parsed).length !== 2) return undefined;
	return parsed.policy;
}

/**
 * Resolve the background-subagents policy AND the source that decided it.
 *
 * Resolution order (first hit wins, mirroring loadRuntimeGuardrailsConfig):
 *   1. Project file `${cwd}/.pi/gentle-ai/background-subagents.json`
 *   2. Global file `${configHome}/background-subagents.json`
 *      (configHome honors GENTLE_PI_CONFIG_HOME, default ~/.pi/gentle-ai)
 *   3. Env var GENTLE_PI_BACKGROUND_SUBAGENTS ("on" | "off")
 *   4. Default "on"
 *
 * A present-but-malformed file fails closed to "off" instead of falling
 * through to a lower-priority source, and it stays attributed to that file:
 * "off decided by a broken project file" and "off by default" are different
 * situations, and only the first one is a mistake to fix.
 *
 * Four sources with first-hit-wins is exactly the shape that makes an edit
 * look like it did nothing, so the deciding source is part of the result
 * rather than something a caller has to re-derive.
 */
export function resolveBackgroundSubagentsPolicy(
	cwd: string,
	options: LoadBackgroundSubagentsOptions = {},
): BackgroundSubagentsResolution {
	const env = options.env ?? process.env;
	const envValue = env.GENTLE_PI_BACKGROUND_SUBAGENTS;
	let projectFile = "";
	let globalFile = "";
	try {
		const configHome = options.gentlePiConfigHome ?? gentlePiConfigHome();
		projectFile = join(cwd, ".pi", "gentle-ai", BACKGROUND_SUBAGENTS_FILE);
		globalFile = join(configHome, BACKGROUND_SUBAGENTS_FILE);
		const projectFileExists = existsSync(projectFile);
		const globalFileExists = existsSync(globalFile);
		const locations = { projectFile, globalFile, projectFileExists, globalFileExists, envValue };
		for (const [source, path, present] of [
			["project_file", projectFile, projectFileExists],
			["global_file", globalFile, globalFileExists],
		] as const) {
			if (!present) continue;
			let decoded: BackgroundSubagentsPolicy | undefined;
			try {
				decoded = parseBackgroundSubagentsPolicyFile(readFileSync(path, "utf8"));
			} catch {
				// Unreadable is indistinguishable from unusable at this layer, and
				// both must fail closed on the file that claimed the decision.
				decoded = undefined;
			}
			return decoded === undefined
				? { policy: "off", source, malformed: true, ...locations }
				: { policy: decoded, source, malformed: false, ...locations };
		}
		if (envValue === "on" || envValue === "off") {
			return { policy: envValue, source: "environment", malformed: false, ...locations };
		}
		return { policy: "on", source: "default", malformed: false, ...locations };
	} catch {
		// The paths could not even be resolved, so a file that says "off" may
		// exist unseen: fail closed rather than apply the default over it.
		return {
			policy: "off",
			source: "default",
			malformed: false,
			projectFile,
			globalFile,
			projectFileExists: false,
			globalFileExists: false,
			envValue,
		};
	}
}

/**
 * The effective policy alone, for callers that do not report a source.
 * It delegates so the loader and the resolver can never disagree.
 */
export function loadBackgroundSubagentsPolicy(
	cwd: string,
	options: LoadBackgroundSubagentsOptions = {},
): BackgroundSubagentsPolicy {
	return resolveBackgroundSubagentsPolicy(cwd, options).policy;
}

/**
 * Records that the one-time default-on switch no longer applies to this config
 * home. A separate file, because the strict two-key decode above would treat an
 * extra field in the policy file as malformed (fail-closed off) in older versions.
 */
export const BACKGROUND_SUBAGENTS_DEFAULT_ON_MARKER = "background-subagents-default-on.json";
const DEFAULT_ON_MARKER_BODY = `${JSON.stringify({ schema: "gentle-pi.background-subagents-default-on/v1" })}\n`;

function writePolicyFile(configHome: string, policy: BackgroundSubagentsPolicy): string {
	const path = join(configHome, BACKGROUND_SUBAGENTS_FILE);
	mkdirSync(configHome, { recursive: true });
	writeFileSync(path, `${JSON.stringify({ schema: BACKGROUND_SUBAGENTS_SCHEMA, policy }, null, 2)}\n`);
	return path;
}

/**
 * Writes the global policy file for an explicit user choice (the
 * `/gentle:background-subagents` command and the Desktop service) together with
 * the one-time-switch marker. The marker is recorded first, so a choice made
 * under the default-on era (an explicit `off` included) is never re-flipped by
 * `migrateBackgroundSubagentsDefaultOn`, the only other writer, even from a
 * concurrent startup.
 */
export function writeGlobalBackgroundSubagentsPolicy(policy: BackgroundSubagentsPolicy, configHome: string): string {
	mkdirSync(configHome, { recursive: true });
	writeFileSync(join(configHome, BACKGROUND_SUBAGENTS_DEFAULT_ON_MARKER), DEFAULT_ON_MARKER_BODY);
	return writePolicyFile(configHome, policy);
}

/**
 * One-time switch for users whose global file still says "off" from the old
 * opt-in default: rewrite it to "on" once and record the marker. It writes
 * nothing when the marker exists, the global file is absent, malformed or
 * already "on". Project files and the environment variable are explicit
 * per-project or per-run choices and are never touched. The marker is claimed
 * exclusively before the rewrite, so concurrent startups switch at most once;
 * a failed rewrite releases that marker and rethrows, so a later start retries.
 * Returns whether it switched the file.
 */
export function migrateBackgroundSubagentsDefaultOn(configHome: string): boolean {
	const marker = join(configHome, BACKGROUND_SUBAGENTS_DEFAULT_ON_MARKER);
	if (existsSync(marker)) return false;
	let raw: string;
	try {
		raw = readFileSync(join(configHome, BACKGROUND_SUBAGENTS_FILE), "utf8");
	} catch {
		return false;
	}
	if (parseBackgroundSubagentsPolicyFile(raw) !== "off") return false;
	try {
		writeFileSync(marker, DEFAULT_ON_MARKER_BODY, { flag: "wx" });
	} catch {
		return false;
	}
	try {
		writePolicyFile(configHome, "on");
	} catch (error) {
		// Release only the marker this call claimed, so a later start retries.
		try { unlinkSync(marker); } catch { /* A leftover marker only skips the retry. */ }
		throw error;
	}
	return true;
}
