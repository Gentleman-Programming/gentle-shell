import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { gentlePiConfigHome } from "./agent-home.ts";
import { assertManagedStorePathV1, resolveRepositoryAuthorityV1 } from "./review-repository.ts";

// ---------------------------------------------------------------------------
// Review consent policy — clone > global > default (manual)
//
// Maps the native risk level of a review consent envelope to what the host
// does with it: ask the human (today's behavior), approve, or decline. The
// policy only decides *who answers* the existing consent question. It never
// creates a parallel path: an automatic answer replays the same envelope
// digest through `answer-consent`, and it never authorizes delivery.
// Pure resolver: no pi imports belong in this file.
// ---------------------------------------------------------------------------

export type ReviewConsentAction = "ask" | "approve" | "decline";
export type ReviewConsentPreset = "manual" | "risk-based" | "unattended" | "custom";
export type ReviewConsentRisk = "medium" | "high";
export type ReviewConsentLevels = Readonly<Record<ReviewConsentRisk, ReviewConsentAction>>;
export type ReviewConsentPolicySource = "clone" | "global" | "default";
export type ReviewConsentPolicyScope = "clone" | "global";

export const REVIEW_CONSENT_POLICY_SCHEMA = "gentle-pi.review-consent-policy/v1";
export const REVIEW_CONSENT_POLICY_FILE = "review-consent-policy.json";

/** `manual` is today's behavior; `unattended` is the explicit opt-in. */
export const REVIEW_CONSENT_PRESET_LEVELS: Readonly<Record<Exclude<ReviewConsentPreset, "custom">, ReviewConsentLevels>> = {
	manual: { medium: "ask", high: "ask" },
	"risk-based": { medium: "approve", high: "ask" },
	unattended: { medium: "approve", high: "approve" },
};

const ACTIONS: readonly ReviewConsentAction[] = ["ask", "approve", "decline"];
const SAFE_LEVELS: ReviewConsentLevels = REVIEW_CONSENT_PRESET_LEVELS.manual;

export interface ReviewConsentPolicyResolution {
	preset: ReviewConsentPreset;
	levels: ReviewConsentLevels;
	source: ReviewConsentPolicySource;
	/** The deciding file was present but failed the strict decode (fails closed to ask). */
	malformed: boolean;
}

export interface ReviewConsentPolicyOptions {
	/** Override the config home directory (tests). */
	gentlePiConfigHome?: string;
}

interface StoredPolicy { preset: ReviewConsentPreset; levels: ReviewConsentLevels }

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isAction(value: unknown): value is ReviewConsentAction {
	return typeof value === "string" && (ACTIONS as readonly string[]).includes(value);
}

/**
 * Strict decode of `{"schema":…,"preset":"manual|risk-based|unattended"}` or
 * `{"schema":…,"preset":"custom","levels":{"medium":…,"high":…}}`. Anything
 * else returns undefined so the caller fails closed to asking.
 */
export function parseReviewConsentPolicyFile(raw: string): StoredPolicy | undefined {
	let parsed: unknown;
	try { parsed = JSON.parse(raw); } catch { return undefined; }
	if (!isRecord(parsed) || parsed.schema !== REVIEW_CONSENT_POLICY_SCHEMA) return undefined;
	const preset = parsed.preset;
	if (preset === "custom") {
		const levels = parsed.levels;
		if (Object.keys(parsed).length !== 3 || !isRecord(levels) || Object.keys(levels).length !== 2) return undefined;
		if (!isAction(levels.medium) || !isAction(levels.high)) return undefined;
		return { preset, levels: { medium: levels.medium, high: levels.high } };
	}
	if (preset !== "manual" && preset !== "risk-based" && preset !== "unattended") return undefined;
	if (Object.keys(parsed).length !== 2) return undefined;
	return { preset, levels: REVIEW_CONSENT_PRESET_LEVELS[preset] };
}

function globalPolicyPath(options: ReviewConsentPolicyOptions): string {
	return join(options.gentlePiConfigHome ?? gentlePiConfigHome(), REVIEW_CONSENT_POLICY_FILE);
}

/** Clone-local, Git-common-dir scoped: a grant never follows the user into another repository. */
function clonePolicyPath(cwd: string): string {
	const authority = resolveRepositoryAuthorityV1(cwd);
	return assertManagedStorePathV1(authority.common_directory, join(authority.common_directory, "gentle-pi", "review-consent", "policy.json"));
}

/**
 * A policy that can approve reviews must be a regular file owned by the current user
 * that nobody else can write. Another account owning the file could rewrite it even
 * when its mode has no group or other write bits.
 */
export function isTrustedPolicyFileStat(info: { isFile(): boolean; mode: number; uid: number }, currentUid: number | undefined): boolean {
	if (!info.isFile()) return false;
	if ((info.mode & 0o022) !== 0) return false;
	return currentUid === undefined || info.uid === currentUid;
}

function trustedPolicyFile(path: string): boolean {
	try {
		if (process.platform === "win32") return lstatSync(path).isFile();
		return isTrustedPolicyFileStat(lstatSync(path), typeof process.getuid === "function" ? process.getuid() : undefined);
	} catch { return false; }
}

function decide(source: ReviewConsentPolicySource, path: string): ReviewConsentPolicyResolution {
	let stored: StoredPolicy | undefined;
	try { stored = trustedPolicyFile(path) ? parseReviewConsentPolicyFile(readFileSync(path, "utf8")) : undefined; } catch { stored = undefined; }
	return stored === undefined
		? { preset: "manual", levels: SAFE_LEVELS, source, malformed: true }
		: { preset: stored.preset, levels: stored.levels, source, malformed: false };
}

function repositoryResolves(cwd: string): boolean {
	try { resolveRepositoryAuthorityV1(cwd); return true; } catch { return false; }
}

function lstatExists(path: string): boolean {
	return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}

/**
 * Resolve the effective policy and the source that decided it: a clone file
 * beats the global file, which beats the default (`manual`, i.e. always ask).
 * A present-but-malformed file fails closed to asking and stays attributed to
 * itself rather than falling through to a more permissive lower source.
 */
export function resolveReviewConsentPolicy(cwd: string, options: ReviewConsentPolicyOptions = {}): ReviewConsentPolicyResolution {
	try {
		let clonePath: string | undefined;
		try {
			clonePath = clonePolicyPath(cwd);
		} catch {
			// Not a usable Git clone: no clone source. A resolvable clone whose managed store is unsafe (for example a symlinked
			// directory) fails closed on the clone instead of falling to a looser global.
			if (repositoryResolves(cwd)) return { preset: "manual", levels: SAFE_LEVELS, source: "clone", malformed: true };
		}
		if (clonePath !== undefined && lstatExists(clonePath)) return decide("clone", clonePath);
		const globalPath = globalPolicyPath(options);
		if (lstatExists(globalPath)) return decide("global", globalPath);
	} catch {
		// Unresolvable stores behave like no configuration: ask.
	}
	return { preset: "manual", levels: SAFE_LEVELS, source: "default", malformed: false };
}

/**
 * What to do with a consent envelope of this risk level. Anything that is not
 * exactly a known risk level (unknown, unassessable, missing) always asks.
 */
export function reviewConsentActionForRisk(resolution: ReviewConsentPolicyResolution, riskLevel: unknown): ReviewConsentAction {
	if (riskLevel !== "medium" && riskLevel !== "high") return "ask";
	return resolution.levels[riskLevel];
}

function writePath(scope: ReviewConsentPolicyScope, cwd: string, options: ReviewConsentPolicyOptions): string {
	return scope === "clone" ? clonePolicyPath(cwd) : globalPolicyPath(options);
}

/** User-initiated write only (the `/gentle:rdd` selector). Atomic, mode 0600. */
export function writeReviewConsentPolicy(
	scope: ReviewConsentPolicyScope,
	cwd: string,
	preset: Exclude<ReviewConsentPreset, "custom">,
	options: ReviewConsentPolicyOptions = {},
): void {
	const path = writePath(scope, cwd, options);
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	// Exclusive create with an unpredictable name: a planted symlink is never followed.
	const temp = `${path}.${randomBytes(8).toString("hex")}.tmp`;
	writeFileSync(temp, `${JSON.stringify({ schema: REVIEW_CONSENT_POLICY_SCHEMA, preset })}\n`, { mode: 0o600, flag: "wx" });
	renameSync(temp, path);
	chmodSync(path, 0o600);
}

/** Remove one scope's setting so resolution falls through to the next source. */
export function clearReviewConsentPolicy(scope: ReviewConsentPolicyScope, cwd: string, options: ReviewConsentPolicyOptions = {}): void {
	rmSync(writePath(scope, cwd, options), { force: true });
}
