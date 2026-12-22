import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, realpathSync, statSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isExactMcpId, hasLocalToolsPolicy, LOCAL_TOOLS_MARKER, parseAgentDefinition } from "./agents-config.ts";
import { resolveGentlePiAgentHome } from "./agent-home.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
 return typeof value === "object" && value !== null && !Array.isArray(value);
}

const PACKAGE_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const ASSETS_DIR = join(PACKAGE_ROOT, "assets");
const MANAGED_ASSETS_MANIFEST = "managed-assets.json";
const MANAGED_ASSETS_LOCK = "managed-assets.lock";
const MANAGED_ASSETS_SCHEMA_VERSION = 1;
const MANAGED_ASSETS_LOCK_TIMEOUT_MS = 5_000;
const MANAGED_ASSETS_LOCK_RETRY_MS = 25;
const LEGACY_MANAGED_ASSET_MANIFESTS = Object.freeze([
	{ path: join(ASSETS_DIR, "migrations", "managed-assets-v0.10.7.json"), version: "0.10.7" },
	{ path: join(ASSETS_DIR, "migrations", "managed-assets-v0.13.json"), version: "0.13.0" },
	{ path: join(ASSETS_DIR, "migrations", "managed-assets-v0.14.json"), version: "0.14.0" },
	{ path: join(ASSETS_DIR, "migrations", "managed-assets-v2.5.0.json"), version: "2.5.0" },
]);
// Hashes of every agent body (text after the frontmatter) the package has
// shipped. Regenerate with `node scripts/update-agent-body-history.mjs`.
const AGENT_BODY_HISTORY = join(ASSETS_DIR, "migrations", "agent-body-history.json");

const ASSET_OWNER_BY_KEY = Object.freeze({
	"agents/gentle-ai-explore.md": "delegation",
	"agents/gentle-ai-verify.md": "delegation",
	"agents/gentle-ai-worker.md": "delegation",
	"agents/jd-fix-agent.md": "review",
	"agents/jd-judge-a.md": "review",
	"agents/jd-judge-b.md": "review",
	"agents/review-readability.md": "review",
	"agents/review-reliability.md": "review",
	"agents/review-resilience.md": "review",
	"agents/review-risk.md": "review",
	"agents/review-refuter.md": "review",
	"agents/review-validator.md": "review",
	"chains/4r-review.chain.md": "review",
	"gentle-ai/support/strict-tdd.md": "delegation",
	"gentle-ai/support/strict-tdd-verify.md": "delegation",
} as const);

export type PackageAssetOwner = (typeof ASSET_OWNER_BY_KEY)[keyof typeof ASSET_OWNER_BY_KEY];

export function getPackageAssetOwner(ownershipKey: string): PackageAssetOwner | undefined {
	return Object.hasOwn(ASSET_OWNER_BY_KEY, ownershipKey)
		? ASSET_OWNER_BY_KEY[ownershipKey as keyof typeof ASSET_OWNER_BY_KEY]
		: undefined;
}

function gentlePiAgentHome(): string {
	return resolveGentlePiAgentHome();
}


/**
 * What `readManagedAssetsManifestResult` reports, and the shape the installer
 * writes. Exported so the Desktop config projection can name the type it filters
 * without redefining it.
 */
export interface ManagedAssetsManifest {
	schemaVersion: number;
	assets: Record<string, string>;
}

interface LegacyManagedAssetsManifest extends ManagedAssetsManifest {
	packageVersion: string;
}
interface ManagedAssetsLockOwner {
	schemaVersion: 1;
	token: string;
	pid: number;
	createdAtMs: number;
}

/** @internal The hold option exists only to make process-lock regression tests deterministic. */
interface PackageAssetInstallLockOptions {
	timeoutMs?: number;
	retryMs?: number;
	holdLockMs?: number;
}


function emptyManagedAssetsManifest(): ManagedAssetsManifest {
	return {
		schemaVersion: MANAGED_ASSETS_SCHEMA_VERSION,
		assets: {},
	};
}

function readManagedAssetsManifest(path: string): ManagedAssetsManifest {
	const read = readManagedAssetsManifestResult(path);
	return read.status === "valid" ? read.manifest : emptyManagedAssetsManifest();
}

/** Where the installer keeps its ownership manifest for one agent home. */
export function managedAssetsManifestPath(agentHome: string): string {
	return join(agentHome, "gentle-ai", MANAGED_ASSETS_MANIFEST);
}

/**
 * Read-side status of the manifest, kept apart from the installer's forgiving
 * reader so a caller can report an absent file separately from one this version
 * cannot understand. It never writes and never repairs the file.
 */
export type ManagedAssetsManifestReadResult =
	| { status: "missing" }
	| { status: "invalid" }
	| { status: "valid"; manifest: ManagedAssetsManifest };

function isAssetHashMap(value: unknown): value is Record<string, string> {
	return isRecord(value) && Object.values(value).every(hash => typeof hash === "string" && /^[a-f0-9]{64}$/i.test(hash));
}

export function readManagedAssetsManifestResult(path: string): ManagedAssetsManifestReadResult {
	try {
		const entry = lstatSync(path, { throwIfNoEntry: false });
		if (!entry) return { status: "missing" };
		if (!statSync(path).isFile()) return { status: "invalid" };
		const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
		if (
			!isRecord(parsed) ||
			parsed.schemaVersion !== MANAGED_ASSETS_SCHEMA_VERSION ||
			!isAssetHashMap(parsed.assets)
		) {
			return { status: "invalid" };
		}
		return { status: "valid", manifest: { schemaVersion: MANAGED_ASSETS_SCHEMA_VERSION, assets: parsed.assets } };
	} catch {
		return { status: "invalid" };
	}
}

function managedAssetHash(content: string): string {
	return createHash("sha256").update(content).digest("hex");
}

function readManagedAssetsLockOwner(lockPath: string): ManagedAssetsLockOwner | undefined {
	try {
		if (!lstatSync(lockPath).isFile()) return undefined;
		const parsed: unknown = JSON.parse(readFileSync(lockPath, "utf8"));
		if (!isRecord(parsed) || parsed.schemaVersion !== 1 || typeof parsed.token !== "string" || parsed.token.length === 0 || (typeof parsed.pid !== "number" || !Number.isInteger(parsed.pid) || parsed.pid <= 0) || typeof parsed.createdAtMs !== "number" || !Number.isFinite(parsed.createdAtMs)) return undefined;
		return parsed as unknown as ManagedAssetsLockOwner;
	} catch {
		return undefined;
	}
}

function waitForManagedAssetsLock(milliseconds: number): void {
	if (milliseconds <= 0) return;
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

function normalizedLockDuration(value: number | undefined, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0
		? Math.floor(value)
		: fallback;
}

function acquireManagedAssetsLock(
	agentHome: string,
	options: PackageAssetInstallLockOptions = {},
): { path: string; owner: ManagedAssetsLockOwner } {
	const lockParent = join(agentHome, "gentle-ai");
	const lockPath = join(lockParent, MANAGED_ASSETS_LOCK);
	const timeoutMs = normalizedLockDuration(options.timeoutMs, MANAGED_ASSETS_LOCK_TIMEOUT_MS);
	const retryMs = Math.max(1, normalizedLockDuration(options.retryMs, MANAGED_ASSETS_LOCK_RETRY_MS));
	const deadline = Date.now() + timeoutMs;
	mkdirSync(lockParent, { recursive: true });
	for (;;) {
		const owner: ManagedAssetsLockOwner = {
			schemaVersion: 1,
			token: randomUUID(),
			pid: process.pid,
			createdAtMs: Date.now(),
		};
		try {
			writeFileSync(lockPath, JSON.stringify(owner), { encoding: "utf8", flag: "wx" });
			return { path: lockPath, owner };
		} catch (error) {
			if (!isRecord(error) || error.code !== "EEXIST") throw error;
			try {
				if (!lstatSync(lockPath).isFile()) {
					throw new Error(`Managed-assets lock path is unsafe and must be a regular file: ${lockPath}`);
				}
			} catch (inspectionError) {
				if (isRecord(inspectionError) && inspectionError.code === "ENOENT") continue;
				throw inspectionError;
			}
			if (Date.now() >= deadline) {
				throw new Error(`Timed out acquiring managed-assets lock file ${lockPath}. Verify no installer is active before removing this exact lock file.`);
			}
			waitForManagedAssetsLock(retryMs);
		}
	}
}

function releaseManagedAssetsLock(lock: { path: string; owner: ManagedAssetsLockOwner }): void {
	if (readManagedAssetsLockOwner(lock.path)?.token !== lock.owner.token) return;
	try {
		unlinkSync(lock.path);
	} catch {
		// An unreadable or replaced lock remains for an operator to inspect.
	}
}

function withManagedAssetsLock<T>(
	agentHome: string,
	action: () => T,
	options: PackageAssetInstallLockOptions | undefined,
): T {
	const lock = acquireManagedAssetsLock(agentHome, options);
	try {
		waitForManagedAssetsLock(normalizedLockDuration(options?.holdLockMs, 0));
		return action();
	} finally {
		releaseManagedAssetsLock(lock);
	}
}

function readLegacyManagedAssets(
	path: string,
	version: string,
): LegacyManagedAssetsManifest | undefined {
	try {
		const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
		if (
			!isRecord(parsed) ||
			parsed.schemaVersion !== MANAGED_ASSETS_SCHEMA_VERSION ||
			parsed.packageVersion !== version ||
			!isRecord(parsed.assets)
		) {
			return undefined;
		}
		const assets = Object.fromEntries(
			Object.entries(parsed.assets).filter(
				(entry): entry is [string, string] => typeof entry[1] === "string",
			),
		);
		return {
			schemaVersion: MANAGED_ASSETS_SCHEMA_VERSION,
			packageVersion: version,
			assets,
		};
	} catch {
		return undefined;
	}
}

function readLegacyManagedAssetHashes(): Record<string, readonly string[]> {
	const hashes: Record<string, string[]> = {};
	for (const manifest of LEGACY_MANAGED_ASSET_MANIFESTS) {
		const assets = readLegacyManagedAssets(manifest.path, manifest.version)?.assets;
		if (!assets) continue;
		for (const [ownershipKey, hash] of Object.entries(assets)) {
			const known = hashes[ownershipKey] ?? [];
			if (!known.includes(hash)) known.push(hash);
			hashes[ownershipKey] = known;
		}
	}
	return hashes;
}

/** @internal Exported for the history generator and its freshness test. */
export function agentBody(content: string): string {
	if (!content.startsWith("---\n")) return content;
	const endIndex = content.indexOf("\n---", 4);
	return endIndex === -1 ? content : content.slice(endIndex);
}

/** @internal */
export function readAgentBodyHistory(): Record<string, readonly string[]> {
	try {
		const parsed: unknown = JSON.parse(readFileSync(AGENT_BODY_HISTORY, "utf8"));
		if (!isRecord(parsed) || parsed.schemaVersion !== 1 || !isRecord(parsed.bodies)) return {};
		return Object.fromEntries(
			Object.entries(parsed.bodies).filter(
				(entry): entry is [string, string[]] =>
					Array.isArray(entry[1]) && entry[1].every((hash) => typeof hash === "string"),
			),
		);
	} catch {
		return {};
	}
}

// A package agent whose body still matches a shipped version was only touched
// in its frontmatter (model routing, or a tool that reformatted it), so it
// stays package-owned instead of freezing on an outdated contract.
function hasShippedAgentBody(
	ownershipKey: string,
	installedContent: string,
	bodyHistory: () => Readonly<Record<string, readonly string[]>>,
): boolean {
	return (
		ownershipKey.startsWith("agents/") &&
		(bodyHistory()[ownershipKey] ?? []).includes(managedAssetHash(agentBody(installedContent)))
	);
}

function updateAgentFrontmatterRouting(
	content: string,
	routingLines: readonly string[],
): string {
	if (!content.startsWith("---\n")) return content;
	const endIndex = content.indexOf("\n---", 4);
	if (endIndex === -1) return content;
	const frontmatter = content.slice(4, endIndex);
	const body = content.slice(endIndex);
	const lines = frontmatter
		.split("\n")
		.filter((line) => !/^(?:model|thinking):/.test(line));
	if (routingLines.length > 0) {
		const descriptionIndex = lines.findIndex((line) =>
			line.startsWith("description:"),
		);
		const insertIndex =
			descriptionIndex >= 0 ? descriptionIndex + 1 : Math.min(1, lines.length);
		lines.splice(insertIndex, 0, ...routingLines);
	}
	return `---\n${lines.join("\n")}${body}`;
}

function legacyComparableAssetContent(
	ownershipKey: string,
	content: string,
): string {
	return ownershipKey.startsWith("agents/")
		? updateAgentFrontmatterRouting(content, [])
		: content;
}

function migrateLegacyAssetContent(
	ownershipKey: string,
	installedContent: string,
	packagedContent: string,
): string {
	if (!ownershipKey.startsWith("agents/")) return packagedContent;
	if (!installedContent.startsWith("---\n")) return packagedContent;
	const endIndex = installedContent.indexOf("\n---", 4);
	if (endIndex === -1) return packagedContent;
	const routingLines = installedContent
		.slice(4, endIndex)
		.split("\n")
		.filter((line) => /^(?:model|thinking):/.test(line));
	return updateAgentFrontmatterRouting(packagedContent, routingLines);
}

function simpleToolsField(field: string): boolean {
	const [first, ...items] = field.split("\n");
	const value = first.slice("tools:".length).trim();
	const simpleId = (id: string) => /^(?:[\w.-]+|"[\w.-]+"|'[\w.-]+')$/.test(id.trim());
	if (items.length) {
		return !value && items.every(line => {
			const item = line.replace(/^[ \t]*-[ \t]+/, "").trim();
			return item === '"*": false' || simpleId(item);
		});
	}
	if (value === "[]") return true;
	const list = value.startsWith("[") && value.endsWith("]") ? value.slice(1, -1) : value;
	return list.split(",").every(simpleId);
}

// A body hash proves provenance of the instructions, not the tool grants.
// Keep the local policy with the file so routing writes and missing manifests
// cannot turn it into a managed copy, even if a later package matches it.
function refreshLocalAgent(key: string, installed: string, packaged: string, warnings: string[]): string | undefined {
	const previous = parseAgentDefinition(installed, key, "global");
	const body = agentBody(installed);
	const header = installed.slice(0, -body.length);
	const fields = header.match(/^tools:.*(?:\n[ \t]*-[ \t].+)*/gm);
	if ("error" in previous || key !== `agents/${previous.name}.md` || fields?.length !== 1 ||
		!simpleToolsField(fields[0]) ||
		previous.tools.some(tool => tool !== '"*": false' && !/^[\w.-]+$/.test(tool))) {
		warnings.push(`${key}: cannot safely parse local tools. Instructions unchanged; review the frontmatter before updating.`);
		return undefined;
	}
	const held = new Set(previous.tools.filter(tool => !isExactMcpId(tool) && /^(?:mcp$|mcp__|list_mcp_resources$|list_mcp_resource_templates$|read_mcp_resource$)/.test(tool)));
	const kept = previous.tools.filter(tool => !held.has(tool));
	if (!kept.length) kept.push('"*": false');
	const lines = ["tools:", ...kept.map(tool => `  - ${tool}`)];
	if (!hasLocalToolsPolicy(installed)) lines.push(LOCAL_TOOLS_MARKER);
	if (held.size) lines.push(`# Quarantined MCP selectors: ${[...held].join(", ")}`);
	// A comment can split a YAML list without ending it in the runtime parser.
	// Never write a partial replacement that leaves a second active grant.
	const next = header.replace(fields[0], lines.join("\n")) + agentBody(packaged);
	const parsed = parseAgentDefinition(next, key, "global");
	if ("error" in parsed || parsed.tools.length !== kept.length || parsed.tools.some((tool, i) => tool !== kept[i])) {
		warnings.push(`${key}: ambiguous tools. Instructions unchanged; review the frontmatter before updating.`);
		return undefined;
	}
	warnings.push(`${key}: updated instructions with local tools only. ` + (held.size
		? "MCP selectors quarantined in the agent file. Review and restore approved IDs via tools.json."
		: "Review tools.json before granting new package tools."));
	return next;
}

function replaceManagedAssetFileAtomically(path: string, content: string): void {
	// Replace the linked file, not the dotfiles symlink itself.
	if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) path = realpathSync(path);
	const temporaryPath = join(dirname(path), `.${randomUUID()}.tmp`);
	let mode: number | undefined;
	try {
		const stat = lstatSync(path);
		if (stat.isFile()) mode = stat.mode & 0o777;
	} catch (error) {
		if (!isRecord(error) || error.code !== "ENOENT") throw error;
	}
	try {
		writeFileSync(temporaryPath, content, {
			encoding: "utf8",
			flag: "wx",
			...(mode === undefined ? {} : { mode }),
		});
		renameSync(temporaryPath, path);
	} finally {
		try {
			unlinkSync(temporaryPath);
		} catch {
			// A renamed or otherwise inaccessible temporary file needs no further action.
		}
	}
}

function agentOwnershipKey(installedPath: string): string | undefined {
	const relativePath = relative(join(gentlePiAgentHome(), "agents"), installedPath);
	if (
		relativePath.length === 0 ||
		relativePath === ".." ||
		relativePath.startsWith(`..${sep}`) ||
		isAbsolute(relativePath)
	) {
		return undefined;
	}
	return `agents/${relativePath.split(sep).join("/")}`;
}

export function isPackagedAgentPath(path: string): boolean {
	const key = agentOwnershipKey(path);
	return key !== undefined && getPackageAssetOwner(key) !== undefined;
}

export const INVALID_ROUTING_OWNERSHIP = "Cannot verify managed-assets.json. Repair or restore it before changing agent routing.";

export function updatePackageManagedSddAgentOwnership(
	installedPath: string,
	previousContent: string,
	nextContent: string,
	lockOptions?: PackageAssetInstallLockOptions,
): boolean {
	const agentHome = gentlePiAgentHome();
	const ownershipKey = agentOwnershipKey(installedPath);
	if (!ownershipKey) return false;
	return withManagedAssetsLock(agentHome, () => {
		const manifestPath = join(agentHome, "gentle-ai", MANAGED_ASSETS_MANIFEST);
		const read = readManagedAssetsManifestResult(manifestPath);
		const packaged = getPackageAssetOwner(ownershipKey) !== undefined;
		if (read.status === "invalid" && packaged) {
			throw new Error(INVALID_ROUTING_OWNERSHIP);
		}
		const manifest = read.status === "valid" ? read.manifest : emptyManagedAssetsManifest();
		const managed = !hasLocalToolsPolicy(previousContent) && manifest.assets[ownershipKey] === managedAssetHash(previousContent);
		if (!managed && !packaged) return false;

		// A completed refresh can have quarantined grants since the caller read
		// the file. Never hand a stale snapshot back to the unlocked fallback.
		const installedContent = readFileSync(installedPath, "utf8");
		if (installedContent !== nextContent && installedContent !== previousContent) {
			throw new Error("Agent changed during routing update. Reload the agent and retry.");
		}
		if (!managed) {
			// Local policy remains local; serialize this write with the installer too.
			if (installedContent !== nextContent) replaceManagedAssetFileAtomically(installedPath, nextContent);
			return true;
		}
		try {
			if (installedContent === previousContent) {
				replaceManagedAssetFileAtomically(installedPath, nextContent);
			}
			manifest.assets[ownershipKey] = managedAssetHash(nextContent);
			replaceManagedAssetFileAtomically(
				manifestPath,
				JSON.stringify(manifest, null, 2),
			);
		} catch (error) {
			try {
				replaceManagedAssetFileAtomically(installedPath, previousContent);
			} catch (rollbackError) {
				throw new Error(
					`Managed routing update failed and could not restore ${installedPath}: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`,
					{ cause: error },
				);
			}
			throw error;
		}
		return true;
	}, lockOptions);
}

export function hasPackageAssetOwnerInstallation(owner: PackageAssetOwner): boolean {
	const agentHome = gentlePiAgentHome();
	const manifest = readManagedAssetsManifest(join(agentHome, "gentle-ai", MANAGED_ASSETS_MANIFEST));
	return Object.keys(manifest.assets).some((key) => getPackageAssetOwner(key) === owner) ||
		Object.entries(ASSET_OWNER_BY_KEY).some(([key, candidate]) =>
			candidate === owner && existsSync(join(agentHome, key)),
		);
}

export function readPackageOwnership(): ManagedAssetsManifestReadResult {
	return readManagedAssetsManifestResult(join(gentlePiAgentHome(), "gentle-ai", MANAGED_ASSETS_MANIFEST));
}

export function isPackageManagedSddAsset(
	installedPath: string,
	ownershipKey: string,
	ownership = readPackageOwnership(),
): boolean {
	if (ownership.status !== "valid") return false;
	const manifest = ownership.manifest;
	const expectedHash = manifest.assets[ownershipKey];
	if (expectedHash === undefined || !existsSync(installedPath)) return false;
	try {
		const content = readFileSync(installedPath, "utf8");
		return !hasLocalToolsPolicy(content) && managedAssetHash(content) === expectedHash;
	} catch {
		return false;
	}
}


function copyDirectoryFiles(
	sourceDir: string,
	targetDir: string,
	ownershipPrefix: string,
	force: boolean,
	manifest: ManagedAssetsManifest,
	legacyAssetHashes: (() => Readonly<Record<string, readonly string[]>>) | undefined,
	selected: ReadonlySet<string> | undefined,
	warnings: string[],
): { copied: number; skipped: number } {
	if (!existsSync(sourceDir)) return { copied: 0, skipped: 0 };
	let cachedBodyHistory: Record<string, readonly string[]> | undefined;
	const bodyHistory = () => (cachedBodyHistory ??= readAgentBodyHistory());
	if (selected && ![...selected].some(key => key.startsWith(`${ownershipPrefix}/`))) {
		return { copied: 0, skipped: 0 };
	}
	mkdirSync(targetDir, { recursive: true });
	let copied = 0;
	let skipped = 0;
	for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
		const sourcePath = join(sourceDir, entry.name);
		const targetPath = join(targetDir, entry.name);
		const ownershipKey = `${ownershipPrefix}/${entry.name}`;
		if (entry.isDirectory()) {
			const child = copyDirectoryFiles(
				sourcePath,
				targetPath,
				ownershipKey,
				force,
				manifest,
				legacyAssetHashes,
				selected,
				warnings,
			);
			copied += child.copied;
			skipped += child.skipped;
			continue;
		}
		if (!entry.isFile() || (selected && !selected.has(ownershipKey))) continue;
		const source = readFileSync(sourcePath, "utf8");
		let nextSource = source;
		let keepsLocalPolicy = false;
		if (existsSync(targetPath)) {
			if (!force) {
				skipped += 1;
				continue;
			}
			const managedHash = manifest.assets[ownershipKey];
			let installedContent: string | undefined;
			try {
				installedContent = readFileSync(targetPath, "utf8");
			} catch {
				installedContent = undefined;
			}
			// Local policy is sticky even when a routing writer has re-hashed it.
			const restricted = ownershipKey.startsWith("agents/") && installedContent !== undefined && hasLocalToolsPolicy(installedContent);
			const installedHash = installedContent === undefined
				? undefined
				: managedAssetHash(installedContent);
			const comparableHash = installedContent === undefined
				? undefined
				: managedAssetHash(
						legacyComparableAssetContent(ownershipKey, installedContent),
					);
			const legacyHashes = !restricted && managedHash === undefined
				? legacyAssetHashes?.()[ownershipKey]
				: undefined;
			if (
				managedHash === undefined &&
				comparableHash !== undefined &&
				legacyHashes?.includes(comparableHash) === true
			) {
				nextSource = migrateLegacyAssetContent(
					ownershipKey,
					installedContent,
					source,
				);
			} else if (
				installedContent !== undefined &&
				(restricted || installedHash !== managedHash) &&
				// Only outdated instructions are refreshed; a frontmatter edit on the
				// current agent (routing, tool allowlist) keeps the local-edit rules below.
				agentBody(installedContent) !== agentBody(source) &&
				hasShippedAgentBody(ownershipKey, installedContent, bodyHistory)
			) {
				const refreshed = refreshLocalAgent(ownershipKey, installedContent, source, warnings);
				delete manifest.assets[ownershipKey];
				if (!refreshed) {
					skipped += 1;
					continue;
				}
				nextSource = refreshed;
				keepsLocalPolicy = true;
			} else if (restricted || managedHash === undefined) {
				delete manifest.assets[ownershipKey];
				skipped += 1;
				continue;
			} else if (installedHash !== managedHash) {
				delete manifest.assets[ownershipKey];
				skipped += 1;
				continue;
			} else if (ownershipKey === "agents/sdd-research.md" && installedContent !== undefined) {
				// Keep routing adopted by the legacy migration on subsequent refreshes.
				nextSource = migrateLegacyAssetContent(ownershipKey, installedContent, source);
			}
		}
		if (keepsLocalPolicy) replaceManagedAssetFileAtomically(targetPath, nextSource);
		else writeFileSync(targetPath, nextSource);
		if (keepsLocalPolicy) delete manifest.assets[ownershipKey];
		else manifest.assets[ownershipKey] = managedAssetHash(nextSource);
		copied += 1;
	}
	return { copied, skipped };
}

// Assets retired by gentle-pi#311 P5: the Pi-owned adversarial review actors.
// The refuter and validator verdicts now execute through Go-owned pi
// processes via provider-rendered self-contained vectors, so these agent
// definitions have no runtime consumer. The migration manifests under
// assets/migrations are append-only legacy-hash HISTORY (adoption evidence
// for force-installs) with no removal semantics, so history stays untouched
// and retirement happens here: an installed copy is deleted only when its
// content hash proves package ownership (current manifest or legacy
// history); user-modified copies are left in place and only lose managed
// ownership.
const RETIRED_MANAGED_ASSETS = Object.freeze([
	// Canonical spec composition now belongs to archive (gentle-pi#1051).
	"agents/sdd-sync.md",
	...[
		"apply", "archive", "design", "explore", "init", "onboard", "proposal",
		"remediate", "research", "spec", "status", "tasks", "verify",
	].map(name => `agents/sdd-${name}.md`),
	"chains/sdd-full.chain.md",
	"chains/sdd-plan.chain.md",
	"chains/sdd-verify.chain.md",
	"gentle-ai/support/sdd-status-contract.md",
	"agents/review-refuter.md",
	"agents/review-validator.md",
]);

function removeRetiredManagedAssets(
	agentHome: string,
	manifest: ManagedAssetsManifest,
	selected?: ReadonlySet<string>,
): void {
	let legacyHashes: Record<string, readonly string[]> | undefined;
	for (const ownershipKey of RETIRED_MANAGED_ASSETS) {
		if (selected && !selected.has(ownershipKey) && !(ownershipKey.includes("sdd-") && selected.has("gentle-ai/support/strict-tdd.md"))) continue;
		const installedPath = join(agentHome, ...ownershipKey.split("/"));
		if (!existsSync(installedPath)) {
			delete manifest.assets[ownershipKey];
			continue;
		}
		let installedContent: string | undefined;
		try {
			installedContent = readFileSync(installedPath, "utf8");
		} catch {
			installedContent = undefined;
		}
		if (installedContent === undefined) continue;
		const installedHash = managedAssetHash(installedContent);
		const managed = manifest.assets[ownershipKey] === installedHash;
		const legacy = (legacyHashes ??= readLegacyManagedAssetHashes())[ownershipKey]?.includes(
			managedAssetHash(legacyComparableAssetContent(ownershipKey, installedContent)),
		) === true;
		if (managed || legacy) {
			try {
				rmSync(installedPath);
			} catch {
				continue;
			}
		}
		// Managed copies are gone; user-modified copies stay but stop being
		// package-managed either way.
		delete manifest.assets[ownershipKey];
	}
}

export function installPackageAssets(
	_cwd: string,
	force: boolean,
	owners?: readonly PackageAssetOwner[],
	lockOptions?: PackageAssetInstallLockOptions,
): { agents: number; chains: number; support: number; skipped: number; warnings?: string[]; blocked?: boolean } {
	const agentHome = gentlePiAgentHome();
	return withManagedAssetsLock(agentHome, () => {
		const selected = owners === undefined ? undefined : new Set(
			Object.entries(ASSET_OWNER_BY_KEY).filter(([, owner]) => owners.includes(owner)).map(([key]) => key),
		);
		const manifestPath = join(agentHome, "gentle-ai", MANAGED_ASSETS_MANIFEST);
		let legacyAssetHashes: (() => Readonly<Record<string, readonly string[]>>) | undefined;
		if (force) {
			let cachedLegacyAssetHashes: Record<string, readonly string[]> | undefined;
			legacyAssetHashes = () =>
				(cachedLegacyAssetHashes ??= readLegacyManagedAssetHashes());
		}
		const read = readManagedAssetsManifestResult(manifestPath);
		if (read.status === "invalid") {
			return { agents: 0, chains: 0, support: 0, skipped: 0, blocked: true,
				warnings: ["Cannot read gentle-ai/managed-assets.json safely. No assets updated. Back up the file and repair or restore it."] };
		}
		const warnings: string[] = [];
		const manifest = read.status === "valid" ? read.manifest : emptyManagedAssetsManifest();
		removeRetiredManagedAssets(agentHome, manifest, selected);
		const agents = copyDirectoryFiles(
			join(ASSETS_DIR, "agents"),
			join(agentHome, "agents"),
			"agents",
			force,
			manifest,
			legacyAssetHashes,
			selected,
			warnings,
		);
		const chains = copyDirectoryFiles(
			join(ASSETS_DIR, "chains"),
			join(agentHome, "chains"),
			"chains",
			force,
			manifest,
			legacyAssetHashes,
			selected,
			warnings,
		);
		const support = copyDirectoryFiles(
			join(ASSETS_DIR, "support"),
			join(agentHome, "gentle-ai", "support"),
			"gentle-ai/support",
			force,
			manifest,
			legacyAssetHashes,
			selected,
			warnings,
		);
		mkdirSync(dirname(manifestPath), { recursive: true });
		replaceManagedAssetFileAtomically(manifestPath, JSON.stringify(manifest, null, 2));
		return {
			...(warnings.length ? { warnings } : {}),
			agents: agents.copied,
			chains: chains.copied,
			support: support.copied,
			skipped: agents.skipped + chains.skipped + support.skipped,
		};
	}, lockOptions);
}
