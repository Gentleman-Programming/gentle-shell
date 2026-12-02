#!/usr/bin/env node
// Thin process/fs/exec glue around lib/gentle-shell-launcher.ts (built to
// runtime/gentle-shell-launcher.mjs). All decision logic — argv parsing, home
// resolution, pi resolution order, the version gate, and the pi invocation —
// lives in that pure, unit-tested module; this file only wires it to the real
// process, filesystem, and child process.
import {
	accessSync,
	chmodSync,
	closeSync,
	constants as fsConstants,
	copyFileSync,
	existsSync,
	fstatSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { constants as osConstants, homedir, tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative, resolve as resolvePath } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	buildPiInvocation,
	checkPiVersion,
	decideTakeOver,
	describeSetupCheck,
	describeSetupCheckError,
	describeVersion,
	describeVersionJson,
	discoverLooseExtensionEntries,
	findGentlePiDeclaration,
	forceJsonFieldIfAbsentInOriginal,
	helpText,
	homeSelectorFlags,
	isSetupCapablePin,
	launcherConfigPath,
	MIN_SETUP_GENTLE_AI_VERSION,
	missingPiMessage,
	otherPackageInjections,
	parseLauncherArgs,
	parseLauncherConfig,
	parseTowerArgs,
	parseRawLauncherConfig,
	parseSetupCheckArgs,
	planSpawn,
	POST_INSTALL_REMOVAL_SOURCES,
	withLauncherPackagesExcluded,
	postInstallRemovals,
	provisionedEntry,
	migrateStandaloneConfig,
	recordProvisioned,
	resolveHome,
	resolvePiRuntime,
	restoreJsonField,
	separateHomeHint,
	setupCheck,
	setupCheckErrorMessage,
	SETUP_CHECK_ERROR_EXIT_CODE,
	shellQuote,
	standaloneConfigHome,
	userPiHome,
	HERDR_REPORTER_ENV,
} from "../runtime/gentle-shell-launcher.mjs";
import { formatImportPiReport, importPi } from "../runtime/gentle-shell-import-pi.mjs";
import {
	BUNDLED_VERIFY_ENV,
	classifyEngramStartup,
	ENGRAM_COMPANION_SOURCE,
	ENGRAM_DEFAULT_URL,
	ENGRAM_RECOVERY_NOTICE,
	ENGRAM_START_FAILED_NOTICE,
	GENTLE_SHELL_CONFIG_HOME_ENV,
	engramContractMismatchNotice,
	engramProbeAllowed,
	engramSupportsDaemonLifecycle,
	sharedEngramEnv,
	piVersionOrHelpRequested,
	probeEngramEndpoint,
	sqliteHeaderUserVersion,
	supportsEngramStartupPolicy,
	bundledChildEnv,
	bundledPi,
	bundledSetupEnv,
	bundledUpdateNext,
	bundledUpdatePlan,
	nodeBundledFs,
	parseBundledUpgradeArgs,
	parseEngramRuntimeContract,
	probeEngramRuntimeContract,
	resolveBundledInstall,
	withBundledNpmCommand,
	withoutMissingBundledNpmCommand,
} from "../runtime/gentle-shell-bundled.mjs";
import {
	parseResumeHandoff,
	planResumeHint,
	RESUME_HANDOFF_DIR_PREFIX,
	RESUME_HANDOFF_ENV,
	RESUME_HANDOFF_FILE,
} from "../runtime/gentle-shell-resume-hint.mjs";
import { bundledGentleAiPaths, GENTLE_AI_VERSION, gentleAiBinaryPath, gentleAiIsolationEnv, PackageLocalGentleAiBinaryMissingError } from "../runtime/gentle-ai-binary.mjs";
import { DEFAULT_THEME_NAME, installIsolatedTuiModeSetting } from "../scripts/install-tui-mode-setting.mjs";
import { artifactFor, engramPinVersion } from "../scripts/installer-downloads.mjs";
import { migrateBundledEngram, migrationPending, MIGRATION_PENDING_NOTICE, MIGRATION_USAGE } from "../scripts/bundled-engram-migration.mjs";
import { findStartupUpdate, parseStartupReleaseCache, shouldCheckStartupUpdate, writeStartupReleaseCache } from "../runtime/gentle-shell-startup-update.mjs";
import { promptStartupUpdate } from "../runtime/gentle-shell-update-panel.mjs";
import { applyStartupChoice, omitStartupVersion, resolveStartupRelaunch } from "../runtime/gentle-shell-startup-flow.mjs";

const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)));

function fail(message, code) {
	process.stderr.write(`${message}\n`);
	process.exit(code);
}

function readJsonIfExists(path) {
	try {
		return readFileSync(path, "utf8");
	} catch (error) {
		if (error.code === "ENOENT") return undefined;
		throw error;
	}
}

// Resolve the public ESM entry without importing the agent or reaching through
// its exports map. Only an absent optional peer permits PATH fallback; malformed
// installed metadata must not silently select a different runtime.
function resolveBundledCli() {
	let publicEntry;
	try {
		publicEntry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
	} catch (error) {
		if (error.code === "ERR_MODULE_NOT_FOUND") return undefined;
		throw error;
	}
	const entry = realpathSync(publicEntry);
	const root = dirname(dirname(entry));
	const expectedEntry = join(root, "dist", "index.js");
	const metadata = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
	if (entry !== expectedEntry || metadata.name !== "@earendil-works/pi-coding-agent" ||
		metadata.bin?.pi !== "dist/bundle/cli.js" || typeof metadata.version !== "string") {
		throw new Error("Unsupported adjacent Pi package entry/name/bin metadata");
	}
	const cliPath = join(root, metadata.bin.pi);
	if (realpathSync(cliPath) !== cliPath || !statSync(cliPath).isFile()) {
		throw new Error("Unsupported adjacent Pi CLI path");
	}
	return { path: cliPath, version: metadata.version };
}

function findOnPath(name) {
	const dirs = (process.env.PATH || "").split(delimiter).filter((entry) => entry.length > 0);
	const extensions = process.platform === "win32" ? (process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";") : [""];
	for (const dir of dirs) {
		for (const extension of extensions) {
			const candidate = join(dir, `${name}${extension}`);
			try {
				accessSync(candidate, fsConstants.X_OK);
				return candidate;
			} catch {
				// keep scanning
			}
		}
	}
	return undefined;
}

function signalExitCode(signal) {
	const number = osConstants.signals[signal];
	return 128 + (typeof number === "number" ? number : 0);
}

// A bundled install (S8): this package inside <prefix>/versions/<id> that
// `current` names (lib/gentle-shell-bundled.ts decides from these reads).
const bundledFs = nodeBundledFs;

// Set in a bundled install: the environment every child (Pi, setup, the version
// probe) starts from instead of process.env (the user's own plus Gentle Shell's
// variables), and the folders setup puts ahead of the user's PATH.
let bundledEnv;
let bundledSetupDirs;
// The bundled install and its Pi cli, for bundledProcessEnv and setup's Engram.
let bundledInstall;
let bundledCli;
let bundledMemory;
// The Shell-owned guard ENGRAM_BIN names when memory is disabled (bin/engram-guard).
const ENGRAM_GUARD = join(packageRoot, "bin", "engram-guard");

// The pinned core only as ensureEngram published it: its runtime marker for
// this release's archive and a regular file. Never a link or a PATH engram.
function verifiedBundledCore() {
	const core = bundledGentleAiPaths(bundledInstall.root, process.platform).engram;
	try {
		const marker = readFileSync(join(dirname(core), ".gentle-shell-runtime"), "utf8");
		if (marker === `${artifactFor("engram", process.platform, process.arch).url}\n` && lstatSync(core).isFile()) return core;
	} catch {
		// Missing, unmarked, or an unsupported target: no verified core.
	}
	return undefined;
}

// The database's raw SQLite header, read as a plain file (never through
// SQLite): a regular, unlinked engram.db whose opened identity is the one seen.
function readSqliteUserVersion(path) {
	let fd;
	try {
		const seen = lstatSync(path);
		if (!seen.isFile()) return undefined;
		fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
		const opened = fstatSync(fd);
		if (opened.ino !== seen.ino || opened.dev !== seen.dev) return undefined;
		const header = Buffer.alloc(100);
		return readSync(fd, header, 0, 100, 0) === 100 ? sqliteHeaderUserVersion(header, opened.size) : undefined;
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

// Evidence only: the default store's raw header and a bounded read-only probe
// of the default endpoint. No Engram executable, SQLite, or contact with an
// explicitly selected endpoint. A `spawn` decision starts nothing here.
async function classifyBundledMemory() {
	if (migrationPending(bundledInstall.root)) return { policy: "disabled", notice: MIGRATION_PENDING_NOTICE };
	const decision = { env: process.env, core: verifiedBundledCore() !== undefined, coreVersion: engramPinVersion };
	if (!engramProbeAllowed(process.env)) return classifyEngramStartup({ ...decision, endpoint: { kind: "unknown" } });
	const endpoint = await probeEngramEndpoint();
	const userVersion = endpoint.kind === "refused" ? readSqliteUserVersion(join(homedir(), ".engram", "engram.db")) : undefined;
	return classifyEngramStartup({ ...decision, endpoint, userVersion });
}

// Like other agents' hooks, Shell starts the shared server when nothing
// listens. Cores with the daemon lifecycle (>= 3.7.0) become a first-class
// daemon through `engram run -d`, so the standard engram verbs manage them;
// anything else (older cores, a failed daemon handoff) keeps the legacy
// detached plain `serve` on Engram's own default port and data directory, so it
// outlives Pi. Both paths' environment drops the user's Engram settings and
// GitHub tokens and skips the update check. Ready means the same
// /compatibility contract any reused server must answer, and a concurrent
// launch that wins the bind converges through it within the overall bounds.
const ENGRAM_START_TIMEOUT_MS = 10000;
const ENGRAM_START_EXIT_GRACE_MS = 2000;
// `engram run -d` itself waits up to 15 s for its daemon's readiness before the
// wrapper exits (engram cmd/engram/run.go), so the daemon wrapper await can run
// slightly longer than the serve-only start budget.
const ENGRAM_DAEMON_START_TIMEOUT_MS = 16000;

async function startSharedEngram() {
	const failed = { policy: "disabled", notice: ENGRAM_START_FAILED_NOTICE };
	const core = verifiedBundledCore();
	if (core === undefined) return failed;
	const env = sharedEngramEnv(process.env);
	// Cores with the daemon lifecycle (>= 3.7.0) start through `engram run -d`:
	// the pidfile it keeps is what `engram ps/stop/logs/restart` manage, so the
	// shared server becomes a first-class daemon (engram#2346). Anything short of
	// a compatible running server falls back to the legacy detached serve below,
	// which is the only option an older core would have had anyway.
	if (engramSupportsDaemonLifecycle(engramPinVersion) && (await startEngramDaemon(core, env))) {
		return { policy: "allow", url: ENGRAM_DEFAULT_URL };
	}
	let deadline = Date.now() + ENGRAM_START_TIMEOUT_MS;
	const exited = () => { deadline = Math.min(deadline, Date.now() + ENGRAM_START_EXIT_GRACE_MS); };
	try {
		const child = spawn(core, ["serve"], { cwd: homedir(), env, detached: true, stdio: "ignore", windowsHide: true });
		child.once("error", exited);
		child.once("exit", exited);
		child.unref();
	} catch {
		return failed;
	}
	while (Date.now() < deadline) {
		const endpoint = await probeEngramEndpoint({ timeoutMs: 500 });
		if (endpoint.kind === "listening" && endpoint.compatible) return { policy: "allow", url: ENGRAM_DEFAULT_URL };
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	return failed;
}

// Runs `engram run -d` to completion and reports whether a compatible server is
// listening: the wrapper exits 0 after the daemon reported readiness and exits
// non-zero on failure; a concurrent launch that wins the bind converges through
// the same probed contract as serve. Spawn errors and a wrapper that never ends
// are cut off at the start budget. Bounded either way.
async function startEngramDaemon(core, env) {
	try {
		const child = spawn(core, ["run", "-d"], { cwd: homedir(), env, stdio: "ignore", windowsHide: true });
		await Promise.race([
			new Promise((resolve, reject) => {
				child.once("error", reject);
				child.once("exit", (status) => resolve(typeof status === "number" ? status : -1));
			}),
			new Promise((_, reject) => setTimeout(() => reject(new Error("engram run -d start budget exceeded")), ENGRAM_DAEMON_START_TIMEOUT_MS)),
		]);
		const deadline = Date.now() + ENGRAM_START_EXIT_GRACE_MS;
		while (Date.now() < deadline) {
			const endpoint = await probeEngramEndpoint({ timeoutMs: 500 });
			if (endpoint.kind === "listening" && endpoint.compatible) return true;
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
	} catch {
		// Spawn error or the wrapper outlived the start budget: fall back to the
		// legacy detached serve.
	}
	return false;
}

const LEGACY_ENGRAM_COMPANION_SOURCE = "npm:gentle-engram@0.4.2";
const companionSource = (entry) => typeof entry === "string" ? entry : entry?.source;

function ownsCompanionHome(home, homeHadContentBeforeBootstrap) {
	if (home.mode === "link") return false;
	const previous = provisionedEntry(readRawConfig(resolveConfigPath()), safeRealpath(home.dir));
	return !homeIsForeign(home, previous, homeHadContentBeforeBootstrap);
}

// The old launcher itself registered this exact pin. In a Shell-owned home,
// migrate only that legacy selection, using the selected Pi's own package
// manager to keep source identity, filters, ordering and settings locking. This
// changes configuration only: Pi's normal startup notice and explicit update
// command remain responsible for discovering and installing newer packages.
async function migrateManagedEngramCompanion(home, homeHadContentBeforeBootstrap) {
	if (!ownsCompanionHome(home, homeHadContentBeforeBootstrap)) return { ok: true };
	try {
		const settingsPath = join(home.dir, "settings.json");
		const packages = JSON.parse(readJsonIfExists(settingsPath) ?? "{}").packages ?? [];
		if (!Array.isArray(packages)) return { ok: true };
		const npmSources = packages.map(companionSource).filter((source) => typeof source === "string" && /^npm:gentle-engram(?:@|$)/.test(source));
		if (npmSources.length !== 1 || npmSources[0] !== LEGACY_ENGRAM_COMPANION_SOURCE) return { ok: true };
		// Do not take over an explicitly selected local companion, or infer
		// ownership from a missing/unverified npm installation.
		if (packages.some((entry) => {
			const source = companionSource(entry);
			return typeof source === "string" && !source.startsWith("npm:") && readPackageName(resolvePath(home.dir, source)) === "gentle-engram";
		})) return { ok: true };
		const metadata = join(home.dir, "npm", "node_modules", "gentle-engram", "package.json");
		const metadataText = readJsonIfExists(metadata);
		if (!supportsEngramStartupPolicy(metadataText) || JSON.parse(metadataText).version !== "0.4.2") throw new Error("the legacy companion installation could not be verified");
		const piRoot = dirname(dirname(dirname(bundledCli)));
		const main = JSON.parse(readJsonIfExists(join(piRoot, "package.json")) ?? "{}").main;
		if (typeof main !== "string" || !main) throw new Error("the selected Pi does not expose its package manager");
		const sdkPath = resolvePath(piRoot, main);
		const sdkRelative = relative(piRoot, sdkPath);
		if (!sdkRelative || sdkRelative === ".." || sdkRelative.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) || isAbsolute(sdkRelative)) throw new Error("the selected Pi package manager is outside its package");
		const { DefaultPackageManager, SettingsManager } = await import(pathToFileURL(sdkPath).href);
		const settings = SettingsManager.create(process.cwd(), home.dir, { projectTrusted: false });
		const loadErrors = settings.drainErrors();
		if (loadErrors.length) throw loadErrors[0].error;
		const selected = settings.getGlobalSettings().packages ?? [];
		const currentNpmSources = selected.map(companionSource).filter((source) => typeof source === "string" && /^npm:gentle-engram(?:@|$)/.test(source));
		const localSelected = selected.some((entry) => {
			const source = companionSource(entry);
			return typeof source === "string" && !source.startsWith("npm:") && readPackageName(resolvePath(home.dir, source)) === "gentle-engram";
		});
		if (localSelected || currentNpmSources.length !== 1 || currentNpmSources[0] !== LEGACY_ENGRAM_COMPANION_SOURCE) throw new Error("companion selection changed");
		const manager = new DefaultPackageManager({ cwd: process.cwd(), agentDir: home.dir, settingsManager: settings });
		manager.addSourceToSettings(ENGRAM_COMPANION_SOURCE);
		await settings.flush();
		const errors = settings.drainErrors();
		if (errors.length) throw errors[0].error;
		const persisted = JSON.parse(readJsonIfExists(settingsPath) ?? "{}").packages;
		if (!Array.isArray(persisted) || !persisted.some((entry) => companionSource(entry) === ENGRAM_COMPANION_SOURCE)) throw new Error("companion selection was not saved");
		return { ok: true };
	} catch (error) {
		return { ok: false, exitCode: 1, message: `gentle-shell: could not prepare the managed gentle-engram package for updates (${error.message}); review its selection before retrying` };
	}
}

// A stderr write that resolves once the bytes are handed to the stream. When
// stderr is a pipe (a parent process, a test harness) Node writes
// asynchronously, so an immediate process.exit() truncates the message. Anything
// written right before the process exits must go through this.
function writeStderrAndFlush(text) {
	return new Promise((resolve) => { process.stderr.write(text, () => resolve()); });
}

// Companion-vs-core contract gate (S1, S3, S4), warn only: a companion whose
// runtime contract differs from the bundled core's is still installed and run,
// and the mismatch is only announced loudly — never a failure, never an exit
// code change, never a rewritten selection. A missing or malformed contract
// file is not an error: without a parsed digest there is nothing to compare.
function warnEngramContractMismatch(home) {
	try {
		const contract = parseEngramRuntimeContract(JSON.parse(readJsonIfExists(join(home.dir, "npm", "node_modules", "gentle-engram", "runtime-contract.json")) ?? "null"));
		const notice = engramContractMismatchNotice(contract?.digest, engramPinVersion);
		if (notice) process.stderr.write(`gentle-shell: ${notice}\n`);
	} catch {
		// Warn only: an unreadable contract file never blocks anything.
	}
}

// At launch, after the shared server is ready: compare the digest the running
// server answers on GET /runtime-contract with the companion's own contract
// file, and warn loudly on a mismatch. Warn only: a probe failure, an
// unparseable answer or a missing file never disables memory or changes the
// exit code, and the selection is never rewritten.
async function warnLiveEngramContractMismatch(home) {
	try {
		const companion = parseEngramRuntimeContract(JSON.parse(readJsonIfExists(join(home.dir, "npm", "node_modules", "gentle-engram", "runtime-contract.json")) ?? "null"));
		if (companion === undefined) return;
		const live = await probeEngramRuntimeContract();
		// Without a well-formed live answer the core side is unknown: the gate is
		// silent here, and the companion-vs-pinned check already warned above.
		if (live === undefined) return;
		const notice = engramContractMismatchNotice(companion.digest, engramPinVersion, live, "the running Engram server");
		if (notice) process.stderr.write(`gentle-shell: ${notice}\n`);
	} catch {
		// Warn only: an unreadable contract file never blocks anything.
	}
}

// Use Pi's install command, never an alternate extension loader. A user's
// selected companion stays selected; missing or unverified capability is only
// warned about, while the guard continues to protect unverified stores.
async function ensureEngramCompanion(home, runtime, stdio, timeoutMs, homeHadContentBeforeBootstrap) {
	// S1/S3/S4: warn on a companion whose contract does not match the bundled
	// core, but never fail, never change the exit code, never rewrite the selection.
	warnEngramContractMismatch(home);
	const metadata = join(home.dir, "npm", "node_modules", "gentle-engram", "package.json");
	let packages;
	try {
		packages = JSON.parse(readJsonIfExists(join(home.dir, "settings.json")) ?? "{}").packages ?? [];
	} catch {
		return { ok: false, exitCode: 1, message: "gentle-shell: cannot verify Engram startupPolicy from malformed settings; repair settings and recheck" };
	}
	if (!Array.isArray(packages)) return { ok: false, exitCode: 1, message: "gentle-shell: cannot verify Engram startupPolicy from non-array packages" };
	let local = false;
	const npmSelections = [];
	for (const entry of packages) {
		const source = companionSource(entry);
		if (typeof source === "string" && /^npm:gentle-engram(?:@|$)/.test(source)) npmSelections.push(source);
		if (typeof source !== "string" || source.startsWith("npm:")) continue;
		const selected = resolvePath(home.dir, source);
		if (readPackageName(selected) !== "gentle-engram") continue;
		if (!supportsEngramStartupPolicy(readJsonIfExists(join(selected, "package.json")))) {
			return { ok: false, exitCode: 1, message: `gentle-shell: selected companion ${source} lacks engram.startupPolicy=1; update it and recheck (selection preserved)` };
		}
		local = true;
	}
	if (npmSelections.length) {
		const metadataText = readJsonIfExists(metadata);
		if (supportsEngramStartupPolicy(metadataText)) {
			const installedVersion = JSON.parse(metadataText).version;
			const mismatch = npmSelections.some((source) => {
				const exact = /^npm:gentle-engram@v?((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/.exec(source);
				return exact && exact[1] !== installedVersion;
			});
			if (!mismatch) return { ok: true };
			return { ok: false, exitCode: 1, message: "gentle-shell: selected gentle-engram does not match its installed version; recheck its startupPolicy (selection preserved)" };
		}
		return { ok: false, exitCode: 1, message: "gentle-shell: selected gentle-engram lacks engram.startupPolicy=1; update it and recheck (selection preserved)" };
	}
	if (local || !ownsCompanionHome(home, homeHadContentBeforeBootstrap)) return { ok: true };
	process.stderr.write(`gentle-shell: installing policy-capable companion ${ENGRAM_COMPANION_SOURCE} through Pi\n`);
	const result = await spawnAndWait(runtime.command, [...runtime.args, "install", ENGRAM_COMPANION_SOURCE], buildSetupEnv(home, runtime), stdio, timeoutMs);
	let declared = false;
	try {
		declared = JSON.parse(readJsonIfExists(join(home.dir, "settings.json")) ?? "{}").packages?.some((entry) => companionSource(entry) === ENGRAM_COMPANION_SOURCE) === true;
	} catch { /* Missing or malformed readback cannot establish enforcement. */ }
	if (!result.ok || result.timedOut || !declared || !supportsEngramStartupPolicy(readJsonIfExists(metadata))) {
		return { ok: false, exitCode: 1, message: "gentle-shell: companion installation did not establish engram.startupPolicy=1; the Engram guard still keeps unverified stores closed. Repair gentle-engram, then restart Shell." };
	}
	return { ok: true };
}

// The bundled children's environment (bundledChildEnv), with the pinned Engram
// only once it is published: computed again right before Pi starts, so an
// Engram the automatic setup just published is used in the same launch.
function bundledProcessEnv() {
	return bundledChildEnv(process.env, { node: process.execPath, cli: bundledCli, prefix: bundledInstall.root, engram: verifiedBundledCore(),
		guard: ENGRAM_GUARD, memory: bundledMemory });
}

function ownPackageVersion() {
	const packageJson = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
	return packageJson.version;
}

// The real spawn, only ever needed for a runtime with no in-memory version
// (env override, PATH pi): kind "bundled" always has runtime.version set and
// skips this entirely (#2096).
function probePiVersion(runtime) {
	const versionProbePlan = planSpawn({ command: runtime.command, args: [...runtime.args, "--version"], platform: process.platform });
	const versionProbe = spawnSync(versionProbePlan.command, versionProbePlan.args, {
		stdio: ["ignore", "pipe", "pipe"],
		timeout: 15000,
		encoding: "utf8",
		shell: versionProbePlan.shell,
		env: bundledEnv ?? process.env,
	});
	if (versionProbe.error) fail(`Could not run the pi runtime at "${runtime.command}": ${versionProbe.error.message}`, 1);
	return checkPiVersion(versionProbe.stdout ?? "");
}

function emptyArgs() {
	return {
		link: false,
		isolated: false,
		home: undefined,
		packageRoot: undefined,
		help: false,
		version: false,
		command: undefined,
		commandArgs: [],
		passthrough: [],
		piSubcommand: undefined,
		error: undefined,
	};
}

// package.json "name" reader injected into findGentlePiDeclaration: a
// missing or unreadable package.json, or a non-string "name", is never an
// error here — it just means that path package is not gentle-pi.
function readPackageName(dir) {
	try {
		const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
		return typeof pkg.name === "string" ? pkg.name : undefined;
	} catch {
		return undefined;
	}
}

// Best-effort realpath: a directory that does not exist (yet, or ever)
// cannot be realpath'd, so the take-over decision falls back to comparing
// the raw path instead of failing.
function safeRealpath(path) {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
}

// Used to filter the loose extension dirs a take-over re-injects: a missing
// path, or one that is not a directory (for example a stray file named
// "extensions"), is silently excluded rather than passed to pi as -e.
function isDirectory(path) {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

const HERDR_BRIDGE_FILE = "herdr-agent-state.ts";

// Canonical file name check; an unreadable path is simply not a bridge.
function isHerdrBridge(path) {
	try {
		return basenameOf(realpathSync(path)) === HERDR_BRIDGE_FILE;
	} catch {
		return false;
	}
}

// First readable managed bridge among `homes`, as an explicit -e of its
// canonical path. Pi's package-manager.toResolvedPaths and
// resource-loader.mergePaths dedupe canonical files across discovery,
// explicit -e and manifests, so declaring it is harmless.
function managedBridgeArgs(homes) {
	for (const agentHome of homes) {
		if (!agentHome) continue;
		const bridge = join(agentHome, "extensions", HERDR_BRIDGE_FILE);
		try {
			if (!statSync(bridge).isFile()) continue;
			accessSync(bridge, fsConstants.R_OK);
			return ["-e", realpathSync(bridge)];
		} catch {
			// An absent/unreadable bridge never prevents the ordinary launch.
		}
	}
	return [];
}

// Herdr agent identity for an interactive isolated launch (#2705). Herdr's
// managed Pi bridge reports every pane as `pi`, so when this launcher loads
// its own package (`loadsOwnPackage`) Gentle Shell no longer loads the bridge
// and enables its own reporter (extensions/gentle-herdr-agent.ts) through
// HERDR_REPORTER_ENV. Exactly one reporter owns the pane: a bridge in the
// selected home is discovered by Pi anyway, and a bridge the user passes
// explicitly is theirs, so Gentle Shell does not compete with either. A home
// that loads its own declared gentle-pi may predate the reporter, so it keeps
// the managed bridge. Best-effort, and it never modifies either agent home.
function herdrLaunchPlan(home, args, loadsOwnPackage) {
	const none = { extensionArgs: [], reporter: false };
	const env = process.env;
	if (home.mode !== "isolated" || args.piSubcommand !== undefined || args.passthrough[0] === "mcp") return none;
	if (env.HERDR_ENV !== "1" || !env.HERDR_SOCKET_PATH?.trim() || !env.HERDR_PANE_ID?.trim()) return none;
	if (env.GENTLE_PI_AGENTS_CHILD === "1" || !process.stdin.isTTY || !process.stdout.isTTY) return none;
	// Only automatic interactive loading: a user opt-out must not become an
	// explicit -e (which Pi loads even under --no-extensions). Conservatively
	// skip ambiguous mode flags too; --mode text alone still allows a TUI.
	const forwarded = args.passthrough;
	if (forwarded.some((arg) => ["--no-extensions", "-ne", "--print", "-p", "--export", "--list-models", "-v"].includes(arg))) return none;
	if (forwarded.some((arg, i) => (arg === "--mode" && forwarded[i + 1] !== "text") || arg.startsWith("--mode="))) return none;
	try {
		if (!statSync(env.HERDR_SOCKET_PATH).isSocket()) return none;
	} catch {
		return none;
	}
	if (forwarded.some((arg, i) => (arg === "-e" || arg === "--extension") && isHerdrBridge(forwarded[i + 1] ?? ""))) return none;
	if (!loadsOwnPackage) {
		// Prefer the selected home, keep the incoming Pi home override, then
		// fall back to Herdr's usual home.
		return { extensionArgs: managedBridgeArgs([home.dir, env.PI_CODING_AGENT_DIR, join(homedir(), ".pi", "agent")]), reporter: false };
	}
	const selected = managedBridgeArgs([home.dir]);
	return selected.length > 0 ? { extensionArgs: selected, reporter: false } : { extensionArgs: [], reporter: true };
}

// Real-fs adapter for discoverLooseExtensionEntries (lib/gentle-shell-launcher.ts):
// statSync-based isFile/isDirectory (not readdirSync's Dirent, which uses
// lstat and so would treat a symlinked file or directory as neither) so a
// symlinked loose extension resolves the same way pi's own fs.existsSync-based
// checks would.
const looseExtensionFs = {
	readdir(dir) {
		let names;
		try {
			names = readdirSync(dir);
		} catch (error) {
			// resolveLooseExtensionEntries only calls this once isDirectory(dir)
			// has already confirmed the directory exists, so a failure here (for
			// example EACCES) is a real read failure, not a missing directory.
			// Warn instead of silently dropping every loose extension it would
			// have contributed (R4-loose-extension-enumeration-fails-silently).
			process.stderr.write(`gentle-shell: could not read loose extension directory ${dir}: ${error.message} (skipping)\n`);
			return [];
		}
		return names.map((name) => {
			const entryPath = join(dir, name);
			try {
				const entryStat = statSync(entryPath);
				return { name, isFile: entryStat.isFile(), isDirectory: entryStat.isDirectory() };
			} catch {
				return { name, isFile: false, isDirectory: false };
			}
		});
	},
	exists: existsSync,
};

// A loose extensions directory that is itself a self-contained extension —
// a package.json declaring a non-empty "pi.extensions" manifest — is passed
// through as a single -e <dir> instead of being broken into per-file
// entries: pi's own module loader (jiti) resolves that case directly,
// exactly as it would for any other explicitly configured package path. A
// root-level index.ts/index.js is deliberately NOT treated as that same
// marker: pi's own discovery loads it as just another loose file, so
// collapsing the whole directory on its presence silently dropped sibling
// loose files like extra.ts (R4-loose-index-collapses-sibling-extensions).
function readPiManifestExtensions(dir) {
	try {
		const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
		return Array.isArray(pkg?.pi?.extensions) ? pkg.pi.extensions : undefined;
	} catch {
		return undefined;
	}
}

function looseDirHasOwnEntryPoint(dir) {
	const manifestExtensions = readPiManifestExtensions(dir);
	return manifestExtensions !== undefined && manifestExtensions.length > 0;
}

// Resolves one candidate loose-extensions directory (<agentDir>/extensions or
// <cwd>/.pi/extensions) into the -e entries a take-over must re-inject: the
// directory itself when it is a self-contained extension, otherwise every
// loose file discoverLooseExtensionEntries finds inside it. A missing or
// non-directory candidate resolves to no entries.
function resolveLooseExtensionEntries(dir) {
	if (!isDirectory(dir)) return [];
	if (looseDirHasOwnEntryPoint(dir)) return [dir];
	return discoverLooseExtensionEntries(dir, looseExtensionFs);
}

// Test/development-only override for the launcher config.json path
// (normally launcherConfigPath(homedir())). Lets a test — or the
// packed-artifact E2E script, which also needs `--link` probes against the
// real pi home and so cannot just redirect HOME wholesale — read and write
// the `home` subcommand's and the auto-provisioning marker's config file
// without ever touching the real ~/.gentle-shell/config.json. Never
// consulted outside these two call sites; see docs/readme-reference.md.
function resolveConfigPath() {
	const override = process.env.GENTLE_SHELL_CONFIG;
	return override !== undefined && override.length > 0 ? override : launcherConfigPath(homedir());
}

// Raw config.json as a plain object (see RawLauncherConfig in
// lib/gentle-shell-launcher.ts): unlike parseLauncherConfig, this preserves
// every key, so a write (home persistence, or the provisioning marker below)
// never drops a key it does not itself understand.
function readRawConfig(configPath) {
	return parseRawLauncherConfig(readJsonIfExists(configPath));
}

// Atomic (temp file in the same directory, then rename): a crash or kill
// mid-write must never leave config.json truncated or partially written,
// since it also carries the S7 provisioning marker every plain launch reads.
function writeRawConfig(configPath, config) {
	const configDir = dirname(configPath);
	if (!existsSync(configDir)) mkdirSync(configDir, { recursive: true, mode: 0o700 });
	writeFileAtomically(configPath, `${JSON.stringify(config, null, 2)}\n`);
}

// The one atomic write every launcher-owned config/settings update goes
// through: a temp file next to the real target, then a rename onto it, so a
// crash or kill never leaves a partial file. When `path` is a symlink (Nix
// home-manager, stow, and similar dotfile managers ship settings.json and
// config.json that way), the write lands on the link's real target and the
// link itself stays in place; renaming onto `path` would replace the link
// with a regular file. A missing path or a dangling link has no real target
// to preserve, so it is written at `path` itself, exactly as before this
// helper existed, instead of creating a file wherever a dangling link points.
// The permission bits are `mode` when given, otherwise the real target's own
// (applied with chmod, so the umask cannot narrow them); a new file keeps
// the default creation mode. The temp file is removed when the write or
// rename throws, and the error propagates to the caller's own handling.
function writeFileAtomically(path, data, { mode } = {}) {
	let target = path;
	try {
		target = realpathSync(path);
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
	}
	let targetMode = mode;
	if (targetMode === undefined) {
		try {
			targetMode = statSync(target).mode & 0o777;
		} catch (error) {
			if (error.code !== "ENOENT") throw error;
		}
	}
	const tempPath = join(dirname(target), `.${basenameOf(target)}.gentle-shell-${process.pid}.tmp`);
	try {
		writeFileSync(tempPath, data);
		if (targetMode !== undefined) chmodSync(tempPath, targetMode);
		renameSync(tempPath, target);
	} catch (error) {
		rmSync(tempPath, { force: true });
		throw error;
	}
}

function loadConfig() {
	const text = readJsonIfExists(resolveConfigPath());
	return text === undefined ? undefined : parseLauncherConfig(text);
}

function handleHomeCommand(commandArgs) {
	if (commandArgs.length === 0) {
		const resolved = resolveHome({ args: emptyArgs(), env: process.env, homedir: homedir(), config: loadConfig() });
		process.stdout.write(`${resolved.mode} ${resolved.dir}\n`);
		process.exit(0);
	}
	if (commandArgs.length > 1) fail("gentle-shell home accepts at most one argument. Run 'gentle-shell --help'.", 2);
	const [value] = commandArgs;
	if (value.length === 0) fail("gentle-shell home requires a non-empty argument. Run 'gentle-shell --help'.", 2);

	const configPath = resolveConfigPath();
	const existing = readRawConfig(configPath);

	if (value === "link" || value === "isolated") {
		writeRawConfig(configPath, { ...existing, home: value });
		process.stdout.write(`Saved home: ${value}\n`);
		process.exit(0);
	}
	const dir = resolvePath(value);
	writeRawConfig(configPath, { ...existing, home: dir });
	process.stdout.write(`Saved home: path ${dir}\n`);
	process.exit(0);
}

// `gentle-shell [home selectors] home import-pi [--dry-run]`: copies the
// user's pi sign-ins, MCP servers and default model into the resolved
// separate home (lib/gentle-shell-import-pi.ts). A home that is new or empty
// is first bootstrapped exactly as a first launch would, so the files this
// adds never make it look foreign to auto-provisioning (homeIsForeign).
async function handleImportPiCommand(args) {
	const options = args.commandArgs.slice(1);
	if (options.some((option) => option !== "--dry-run")) fail("gentle-shell home import-pi accepts only --dry-run. Run 'gentle-shell --help'.", 2);
	const dryRun = options.includes("--dry-run");
	let home = resolveHome({ args, env: process.env, homedir: homedir(), config: loadConfig() });
	if (home.mode === "path") home = { ...home, dir: resolvePath(home.dir) };
	const source = resolvePath(userPiHome(process.env, homedir()));
	const refusal = "Choose a separate home with --isolated or --home <path>.";
	if (home.mode === "link") {
		fail(`gentle-shell home import-pi: the selected home is your pi home itself (--link), so there is nothing to import. ${refusal}`, 1);
	}
	if ([source, join(homedir(), ".pi", "agent")].some((piHome) => safeRealpath(piHome) === safeRealpath(home.dir))) {
		fail(`gentle-shell home import-pi: ${home.dir} is your pi home itself, so there is nothing to import. ${refusal}`, 1);
	}
	if (homeNeedsBootstrap(home.dir)) {
		if (dryRun) {
			process.stdout.write(`Would prepare ${home.dir} as a new Gentle Shell home\n`);
		} else {
			try {
				await bootstrapOwnedHome(home);
			} catch (error) {
				fail(`gentle-shell home import-pi: could not prepare ${home.dir} (${error.message}); nothing was imported`, 1);
			}
			process.stdout.write(`Prepared ${home.dir} as a new Gentle Shell home\n`);
		}
	}
	const result = importPi({ source, target: home.dir, dryRun });
	for (const line of formatImportPiReport(result, { source, target: home.dir, dryRun })) process.stdout.write(`${line}\n`);
	process.exitCode = result.failed ? 1 : 0;
}

// Test/development-only override for the setup subcommand's gentle-ai
// executable path. Lets a test point at a stub script (or a deliberately
// missing path) without touching the real pinned .gentle-ai/v<version>/gentle-ai
// install this package ships, and without needing to fake its release-asset
// integrity manifest. Never consulted outside `setup`; see docs/readme-reference.md.
function resolveSetupGentleAiBinary() {
	const override = process.env.GENTLE_SHELL_GENTLE_AI_BIN;
	return override !== undefined && override.length > 0 ? override : gentleAiBinaryPath();
}

// Test/development-only override for the setup subcommand's reported
// package-local gentle-ai pin. Lets a test simulate an older or newer pin
// without changing the real installed .gentle-ai/v<version> bundle. Never
// consulted outside `setup`; see docs/readme-reference.md.
function resolveSetupGentleAiPin() {
	const override = process.env.GENTLE_SHELL_GENTLE_AI_PIN;
	return override !== undefined && override.length > 0 ? override : GENTLE_AI_VERSION;
}

const SKIP_GENTLE_AI_INSTALL_ENV = "GENTLE_PI_SKIP_GENTLE_AI_INSTALL";

// Test/development-only override for the setup subcommand's self-heal
// installer script path. Lets a test point at a stub installer (one that
// creates the stub binary, or deliberately doesn't) instead of running the
// real node scripts/install-gentle-ai.mjs, whose supply-chain integrity
// checks (and real network download) a test cannot cheaply satisfy. Never
// consulted outside `setup`; see docs/readme-reference.md.
function resolveSetupGentleAiInstaller() {
	const override = process.env.GENTLE_SHELL_GENTLE_AI_INSTALLER;
	return override !== undefined && override.length > 0 ? override : join(packageRoot, "scripts", "install-gentle-ai.mjs");
}

// Spawns `command` and resolves once it exits, instead of exiting the
// process directly: the shared core the manual `setup` subcommand and the
// automatic first-run provisioning flow (S7) both drive, deciding for
// themselves whether to `process.exit` (setup) or warn and continue (auto
// mode). `stdio` lets a silent caller route the child's stdout/stderr to the
// launcher's own stderr (see runSetupFlow) while a manual `setup` keeps the
// child's stdio inherited. A `signal` on the result records that the child
// exited via signal for any reason; `interrupted: true` additionally marks
// that it happened because *this launcher itself* received
// SIGINT/SIGTERM/SIGHUP and forwarded it — as opposed to the child dying by a
// signal entirely on its own (a crash, an OOM kill, an external `kill`),
// which is an ordinary failure, not a request to stop (R3-002). Only
// `interrupted` lets a caller skip printing remediation advice and abort the
// whole launch; a plain `signal` with no `interrupted` is treated like any
// other failure. `timeoutMs`, when given, kills the child and resolves with
// `timedOut: true` instead of waiting forever on a hung gentle-ai/pi
// invocation; only the automatic first-run flow passes it (see
// AUTO_SETUP_CHILD_TIMEOUT_MS below) — manual `setup` never times out.
function spawnAndWait(command, args, env, stdio, timeoutMs) {
	return new Promise((resolve) => {
		const launchPlan = planSpawn({ command, args, platform: process.platform });
		const child = spawn(launchPlan.command, launchPlan.args, { stdio, env, shell: launchPlan.shell });
		let timedOut = false;
		let interrupted = false;
		const timer = timeoutMs !== undefined ? setTimeout(() => {
			timedOut = true;
			child.kill("SIGTERM");
		}, timeoutMs) : undefined;
		const signalHandlers = ["SIGINT", "SIGTERM", "SIGHUP"].map((signal) => {
			const handler = () => {
				interrupted = true;
				child.kill(signal);
			};
			process.on(signal, handler);
			return [signal, handler];
		});
		const cleanup = () => {
			for (const [signal, handler] of signalHandlers) process.removeListener(signal, handler);
			if (timer !== undefined) clearTimeout(timer);
		};
		child.on("error", (error) => {
			cleanup();
			resolve({ ok: false, exitCode: 1, error });
		});
		child.on("exit", (code, signal) => {
			cleanup();
			if (timedOut) {
				resolve({ ok: false, exitCode: 1, timedOut: true });
				return;
			}
			if (signal) {
				resolve(
					interrupted
						? { ok: false, exitCode: signalExitCode(signal), signal, interrupted: true }
						: { ok: false, exitCode: signalExitCode(signal), signal },
				);
				return;
			}
			const exitCode = code ?? 1;
			resolve({ ok: exitCode === 0, exitCode });
		});
	});
}

// Renders `ms` as a human ceiling for a "timed out after ..." message: whole
// minutes when `ms` is an exact multiple of 60000 (matching the production
// 15-minute default and any operator-chosen whole-minute override), seconds
// otherwise — including the sub-second overrides
// GENTLE_SHELL_AUTO_SETUP_TIMEOUT_MS sets in tests. Used at every "timed out
// after ..." call site instead of a hardcoded "15 minutes"
// (R2-timeout-message-hardcoded), so the message always reflects the ceiling
// that actually fired.
function formatTimeoutCeiling(ms) {
	if (ms % 60000 === 0) {
		const minutes = ms / 60000;
		return `${minutes} minute${minutes === 1 ? "" : "s"}`;
	}
	const seconds = ms / 1000;
	return `${seconds} second${seconds === 1 ? "" : "s"}`;
}

// Self-heals a missing package-local gentle-ai binary before the setup flow
// gives up on it. `npm install -g <tarball>` on a machine whose npm config
// disables lifecycle scripts (`ignore-scripts=true`, this maintainer's own
// machine included) never runs the package's own postinstall
// (scripts/install-gentle-ai.mjs), so .gentle-ai/v<pin>/gentle-ai is missing
// even though the package itself installed fine. Running that same
// installer here recovers it: it downloads the pinned, sha256-verified
// release asset, exactly as postinstall would have. Skipped when
// GENTLE_PI_SKIP_GENTLE_AI_INSTALL is "1" — the same variable that already
// controls whether real postinstall provisioning runs (see
// docs/readme-reference.md) — in which case today's plain missing-binary
// failure is kept, with the variable named in the message. Returns
// {ok, exitCode, message} instead of exiting the process, so the caller
// decides whether to exit (manual setup) or warn and continue (auto mode).
//
// Signal-contract note (R2-signal-contract-cleanup-gap): unlike the two
// children spawnAndWait drives during this flow (the package-local gentle-ai
// binary in runSetupFlow, and each `pi remove` in removePostInstallSources),
// this installer runs via a *synchronous* spawnSync with no timeout and no
// launcher-interrupt tracking. A SIGINT/SIGTERM/SIGHUP reaching the launcher
// while this specific call is blocking falls back to Node's default signal
// disposition (the launcher exits immediately) instead of the
// interrupted-vs-ordinary-failure distinction spawnAndWait's callers get. The
// installer script itself is small, fast, and non-interactive in practice, so
// this gap is accepted rather than converting it to the async, timeout-bound
// spawnAndWait path.
function ensurePackageLocalGentleAi(binaryPath, pinnedVersion, stdio) {
	if (existsSync(binaryPath)) return { ok: true };
	if (process.env[SKIP_GENTLE_AI_INSTALL_ENV] === "1") {
		return {
			ok: false,
			exitCode: 1,
			message: `${new PackageLocalGentleAiBinaryMissingError(binaryPath).message} (${SKIP_GENTLE_AI_INSTALL_ENV} is set; not installing it automatically)`,
		};
	}
	process.stderr.write(
		`gentle-shell: the package-local gentle-ai v${pinnedVersion} is missing (npm lifecycle scripts may be disabled); installing it now\n`,
	);
	const installerPath = resolveSetupGentleAiInstaller();
	const result = spawnSync(process.execPath, [installerPath], { stdio });
	if (result.error) {
		return { ok: false, exitCode: 1, message: `Could not run the gentle-ai installer at ${installerPath}: ${result.error.message}` };
	}
	if (!existsSync(binaryPath)) return { ok: false, exitCode: 1, message: new PackageLocalGentleAiBinaryMissingError(binaryPath).message };
	return { ok: true };
}

// Shared env for the gentle-ai install spawn and the pi remove cleanup spawn
// below: PI_CODING_AGENT_DIR/GENTLE_PI_AGENT_HOME point both at the resolved
// home, and the resolved pi runtime's directory is prepended to PATH so
// gentle-ai's (or pi's own) preflight finds `pi` even when it is bundled or
// given through GENTLE_SHELL_PI.
function buildSetupEnv(home, runtime, piLauncherDir) {
	// Bundled: our node, then the version's `pi`, ahead of the user's PATH, and
	// Gentle AI's state, persona and Engram inside the prefix (S9).
	if (bundledEnv) {
		const env = bundledSetupEnv({ ...bundledEnv, PI_CODING_AGENT_DIR: home.dir, GENTLE_PI_AGENT_HOME: home.dir }, { dirs: bundledSetupDirs, platform: process.platform });
		return gentleAiIsolationEnv(env, { packageRoot });
	}
	const env = {
		...process.env,
		PI_CODING_AGENT_DIR: home.dir,
		GENTLE_PI_AGENT_HOME: home.dir,
		PATH: [...(piLauncherDir ? [piLauncherDir] : []), dirname(runtime.command), process.env.PATH ?? ""].join(delimiter),
	};
	// #2201: the isolated home's own config folder, given to Gentle AI the
	// bundled way (gentleAiIsolationEnv); never an outer session's marker.
	const configHome = standaloneConfigHome(home);
	if (configHome === undefined) delete env[GENTLE_SHELL_CONFIG_HOME_ENV];
	else env[GENTLE_SHELL_CONFIG_HOME_ENV] = configHome;
	return gentleAiIsolationEnv(env, { packageRoot });
}

// Gentle AI requires a `pi` on its PATH and runs `pi install npm:gentle-pi`
// with it. A Pi gentle-shell resolved elsewhere (the adjacent package, run
// as `node <cli>`, or GENTLE_SHELL_PI) is not that `pi`, so a first launch
// from a terminal without one failed every time. This writes a private,
// temporary `pi` that runs exactly the resolved runtime; null when the
// runtime already is the `pi` on PATH (or for a bundled install, whose
// setup PATH already starts with the version's node_modules/.bin).
function writeSetupPiLauncher(runtime) {
	if (bundledEnv || runtime.kind === "path") return null;
	let dir;
	try {
		dir = mkdtempSync(join(tmpdir(), "gentle-shell-pi-"));
	} catch {
		// No usable temp folder: setup runs as it did before, without this `pi`.
		return null;
	}
	if (process.platform === "win32") {
		// Batch expands % even inside quotes; double it so a path stays literal.
		const quote = (value) => `"${value.replaceAll("%", "%%")}"`;
		// A batch runtime needs `call`, or control never returns for `exit /b`.
		const call = /\.(?:cmd|bat)$/i.test(runtime.command) ? "call " : "";
		writeFileSync(join(dir, "pi.cmd"), `@echo off\r\n${call}${[runtime.command, ...runtime.args].map(quote).join(" ")} %*\r\nexit /b %errorlevel%\r\n`);
	} else {
		const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
		writeFileSync(join(dir, "pi"), `#!/bin/sh\nexec ${[runtime.command, ...runtime.args].map(quote).join(" ")} "$@"\n`, { mode: 0o700 });
	}
	return dir;
}

// The shared Pi persona file gentle-ai writes on every install, regardless
// of the target home: its own PiPersonaConfigPath always resolves against
// the OS home, never PI_CODING_AGENT_DIR (gentle-ai internal/components/persona/inject.go),
// so a `setup` run for any home silently resets whatever persona mode the
// user already chose back to gentle-ai's default preset unless something
// snapshots and restores it. See snapshotFile/restoreFile below and
// docs/readme-reference.md's setup "Known limitation".
function sharedPersonaPath() {
	return join(homedir(), ".pi", "gentle-ai", "persona.json");
}

// The persona files a setup run may rewrite. Bundled (S9) and the standalone
// isolated home (#2201): its own config folder's, which a Gentle AI with
// GENTLE_AI_PI_CONFIG_DIR (gentle-ai #5462) writes, and still the user's,
// which a pinned Gentle AI without it writes; restoring an unchanged file
// does nothing.
function setupPersonaPaths(home) {
	if (bundledInstall) return [join(bundledGentleAiPaths(bundledInstall.root, process.platform).piConfig, "persona.json"), sharedPersonaPath()];
	const configHome = standaloneConfigHome(home);
	return configHome === undefined ? [sharedPersonaPath()] : [join(configHome, "persona.json"), sharedPersonaPath()];
}

// The real filesystem behind migrateStandaloneConfig (#2201).
const configMigrationFs = {
	kind: (path) => {
		try {
			const stat = lstatSync(path);
			return stat.isDirectory() ? "dir" : stat.isFile() ? "file" : "other";
		} catch {
			return "missing";
		}
	},
	list: (path) => readdirSync(path),
	mkdirPrivate: (path) => {
		mkdirSync(path, { recursive: true, mode: 0o700 });
	},
	copyNew: (from, to) => copyFileSync(from, to, fsConstants.COPYFILE_EXCL),
};

// Bundled setup (S9): the pinned Engram GENTLE_AI_ENGRAM_BIN names, published
// once in runtime/ (verified, never brew or the user's PATH). A failure stops
// setup rather than let Gentle AI acquire another Engram.
async function ensureBundledEngram() {
	const { ensureEngram, prefixLayout } = await import("../scripts/bundled-install.mjs");
	const layout = prefixLayout({ platform: process.platform, env: process.env, home: homedir(), root: bundledInstall.root });
	try {
		await ensureEngram({ layout, platform: process.platform, arch: process.arch, env: process.env });
		return { ok: true };
	} catch (error) {
		return { ok: false, exitCode: 1, message: `gentle-shell: could not install the pinned Engram in ${layout.engramDir} (${error.message})` };
	}
}

// Records `path`'s current state before a child process that might rewrite
// it runs: whether it exists, and if so its exact bytes and mode. Returns
// `{ path, existed: false }` for a missing file so restoreFile below knows
// to delete rather than rewrite it. Any error other than "does not exist"
// propagates — a snapshot that silently treats a permissions error as
// "missing" would then delete a file it never actually read.
function snapshotFile(path) {
	try {
		const bytes = readFileSync(path);
		const mode = statSync(path).mode & 0o777;
		return { path, existed: true, bytes, mode };
	} catch (error) {
		if (error.code === "ENOENT") return { path, existed: false };
		throw error;
	}
}

// Restores `snapshot` after the child that might have rewritten it exits,
// but only when its current state actually differs from what was recorded:
// a changed existing file is rewritten atomically (temp file in the same
// directory, then renamed, so a crash mid-restore never leaves a partial
// file) preserving the original mode; a file that did not exist before is
// removed if the child created one. Returns true when a restore/removal
// actually happened, so the caller prints exactly one notice.
function restoreFile(snapshot) {
	const { path, existed } = snapshot;
	if (!existed) {
		if (!existsSync(path)) return false;
		rmSync(path, { force: true });
		return true;
	}
	let currentBytes;
	try {
		currentBytes = readFileSync(path);
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
	}
	if (currentBytes !== undefined && currentBytes.equals(snapshot.bytes)) return false;
	mkdirSync(dirname(path), { recursive: true });
	writeFileAtomically(path, snapshot.bytes, { mode: snapshot.mode });
	return true;
}

function basenameOf(path) {
	const parts = path.split(/[\\/]/);
	return parts[parts.length - 1];
}

// gentle-ai records the running binary's managed-asset bundle digest in the
// shared `~/.gentle-ai/state.json`, field managed_asset_digest (gentle-ai
// internal/cli/run.go, internal/state/state.go), regardless of which home it
// was installing into — same shared-file-outside-PI_CODING_AGENT_DIR problem
// as sharedPersonaPath above. The pinned package-local gentle-ai this setup
// flow spawns writes its own digest there, so afterward the user's own
// (unrelated, on-PATH) gentle-ai reports its managed assets as outdated and
// demands `gentle-ai sync`, even though nothing about the user's install
// changed. Unlike persona.json, state.json also carries fields the pinned
// gentle-ai is supposed to update (for example installed_agents), so this
// restores only the managed_asset_digest field via restoreJsonField
// (lib/gentle-shell-launcher.ts) instead of snapshotting the whole file. See
// docs/readme-reference.md's setup "Known limitation".
function sharedGentleAiStatePath() {
	return join(homedir(), ".gentle-ai", "state.json");
}

const MANAGED_ASSET_DIGEST_FIELD = "managed_asset_digest";

// Reads state.json's raw text before the gentle-ai spawn that might rewrite
// it, tolerating a missing or unparsable file by returning undefined: unlike
// snapshotFile (persona.json above), there is nothing worth restoring later
// in that case, so the caller skips the restore step entirely rather than
// treating "missing" as its own snapshot state.
function readParsableJsonText(path) {
	const text = readJsonIfExists(path);
	if (text === undefined) return undefined;
	try {
		JSON.parse(text);
	} catch {
		return undefined;
	}
	return text;
}

// Restores managed_asset_digest in state.json after the gentle-ai spawn.
// Deliberately does NOT delete or otherwise touch a state.json the child
// created where none existed before (unlike restoreFile's whole-file
// persona.json handling): state.json is the user's own gentle-ai global
// state file, not something gentle-shell owns end-to-end, so removing one
// the tool just created would destroy state fields unrelated to this fix —
// `originalText` is undefined for that case (see readParsableJsonText
// above), and this returns early without reading or writing anything.
// Returns true when it actually wrote a restored file, so the caller prints
// exactly one notice.
function restoreManagedAssetDigestField(path, originalText) {
	if (originalText === undefined) return false;
	const currentText = readJsonIfExists(path);
	if (currentText === undefined) return false;
	const restoredText = restoreJsonField(originalText, currentText, MANAGED_ASSET_DIGEST_FIELD);
	if (restoredText === undefined) return false;
	writeFileAtomically(path, restoredText);
	return true;
}

// Restores the home's own settings.json "theme" field to whatever it was
// right before the gentle-ai spawn (`originalSettingsText`) — gentle-ai's
// managed install may write its own theme into settings.json, which would
// otherwise silently replace the theme Gentle Shell had going in. This is a
// field-level snapshot/restore around the spawn, not a "only act if there
// was no theme before" check: on a brand-new home, the isolated-home
// bootstrap (installIsolatedTuiModeSetting, withIsolatedHomeDefaults in
// scripts/install-tui-mode-setting.mjs) already wrote DEFAULT_THEME_NAME
// into settings.json before this snapshot is taken, so `originalSettingsText`
// already declares a theme there too — a check that skipped restoring
// whenever the original had a theme would never fire on a fresh home and let
// gentle-ai's own theme win. When the original truly declared a theme
// (either that bootstrap default, or the user's own earlier choice),
// whatever gentle-ai changed it to afterward is restored via the pure
// restoreJsonField (lib/gentle-shell-launcher.ts). When the original had no
// theme at all, there is nothing to restore, so DEFAULT_THEME_NAME is forced
// instead via forceJsonFieldIfAbsentInOriginal, so a home still ends up
// themed. Unlike the persona/state restores above, this is not a shared file
// outside the home — it is the home's own settings.json, so no whole-file
// snapshot/restore pairing is needed, only a before/after comparison.
// Returns "restored" or "forced" when it actually wrote the file (so the
// caller can print the matching notice), or false when nothing changed.
function enforceDefaultThemeField(settingsPath, originalSettingsText) {
	if (originalSettingsText === undefined) return false;
	const currentText = readJsonIfExists(settingsPath);
	if (currentText === undefined) return false;
	let originalHadTheme;
	try {
		const originalValue = JSON.parse(originalSettingsText);
		originalHadTheme = typeof originalValue === "object" && originalValue !== null && !Array.isArray(originalValue) && Object.prototype.hasOwnProperty.call(originalValue, "theme");
	} catch {
		return false;
	}
	const newText = originalHadTheme
		? restoreJsonField(originalSettingsText, currentText, "theme")
		: forceJsonFieldIfAbsentInOriginal(originalSettingsText, currentText, "theme", DEFAULT_THEME_NAME);
	if (newText === undefined) return false;
	writeFileAtomically(settingsPath, newText);
	return originalHadTheme ? "restored" : "forced";
}

// Never let a snapshot/restore step itself abort setup: a persona.json or
// state.json this launcher cannot read or write for an unexpected reason
// (EACCES, ENOSPC, a path that turned into a directory, ...) must not crash
// `gentle-shell setup` or block the automatic first-run flow from still
// launching pi — it only means that one file's shared-state protection did
// not apply this run. `label` and `path` identify what failed to the user;
// the caller decides what "safe" default to fall back to.
function safely(label, path, fallback, fn) {
	try {
		return fn();
	} catch (error) {
		process.stderr.write(`gentle-shell: could not ${label} at ${path} (${error.message}); continuing\n`);
		return fallback;
	}
}

// gentle-pi replaces Pi's replaceable builtin codemode with its own decorated
// codemode tool (extensions/quiet-tools.ts -> registerCompactCodemode in
// lib/codemode-renderer.ts), and Pi prints a startup warning whenever a
// builtin loses its tool to another extension. Pi's only per-builtin opt-out
// is a `-builtin:<name>` entry in the settings `extensions` array, so every
// normal launch ensures that entry in the settings.json of a home
// gentle-shell owns (see main, below).
const BUILTIN_CODEMODE_EXTENSION = "builtin:codemode";

// Pure: returns `settingsText` with `-<builtin>` appended to its `extensions`
// array (created when absent), or undefined when nothing should change — the
// text does not parse as a JSON object, `extensions` exists but is not an
// array, or the array already holds any explicit entry for the builtin
// (`+`, `-`, `!`, or bare), which is the user's own decision. Keeps every
// other key and entry in place, plus the text's own indentation and trailing
// newline (same detection as detectJsonFormatting in
// lib/gentle-shell-launcher.ts).
function withBuiltinExtensionExcluded(settingsText, builtin) {
	let settings;
	try {
		settings = JSON.parse(settingsText);
	} catch {
		return undefined;
	}
	if (typeof settings !== "object" || settings === null || Array.isArray(settings)) return undefined;
	const extensions = Object.prototype.hasOwnProperty.call(settings, "extensions") ? settings.extensions : [];
	if (!Array.isArray(extensions)) return undefined;
	if (extensions.some((entry) => typeof entry === "string" && entry.replace(/^[+!-]/, "") === builtin)) return undefined;
	const indent = settingsText.match(/\{\r?\n([ \t]+)/)?.[1];
	const serialized = JSON.stringify({ ...settings, extensions: [...extensions, `-${builtin}`] }, null, indent);
	return settingsText.endsWith("\n") ? `${serialized}\n` : serialized;
}

// Applies withBuiltinExtensionExcluded to an existing settings.json with the
// same atomic temp-file-then-rename write as the restores above. A missing
// settings.json is left missing: only the brand-new-home bootstrap
// (installIsolatedTuiModeSetting) seeds that file, and this launch-time step
// never takes over that role. Returns true when it actually wrote the file.
function ensureBuiltinCodemodeExcluded(settingsPath) {
	const currentText = readJsonIfExists(settingsPath);
	if (currentText === undefined) return false;
	const newText = withBuiltinExtensionExcluded(currentText, BUILTIN_CODEMODE_EXTENSION);
	if (newText === undefined) return false;
	writeFileAtomically(settingsPath, newText);
	return true;
}

// Provisions `home` with everything `gentle-ai install --agent pi` installs
// into a regular Pi, by spawning the package-local pinned gentle-ai binary
// (never a PATH `gentle-ai`) with PI_CODING_AGENT_DIR/GENTLE_PI_AGENT_HOME set
// to `home.dir` and the resolved pi runtime's directory prepended to PATH, so
// gentle-ai's own preflight finds `pi` even when it is bundled or given
// through GENTLE_SHELL_PI, then removes any conflicting package it declared
// (see runPostInstallCleanup below). `home` and `runtime` are resolved by
// the caller exactly as a normal run resolves them (including the
// isolated/--home bootstrap and the pi version gate). Precondition: the
// package-local gentle-ai pin must be at least MIN_SETUP_GENTLE_AI_VERSION —
// the first release that honors PI_CODING_AGENT_DIR here — or this refuses
// to spawn it, since an older pin would silently provision the caller's real
// ~/.pi/agent.
//
// Returns {ok, exitCode, message?} instead of exiting the process: the
// manual `setup` subcommand (handleSetupCommand) exits on the result, and
// the automatic first-run flow (maybeAutoProvisionHome, S7) warns and
// continues the launch on failure instead. `stdio` is threaded through to
// both child spawns unchanged (see spawnAndWait and
// ensurePackageLocalGentleAi above) — "inherit" for a manual `setup`, or
// `["ignore", 2, 2]` in auto mode so every child's stdout/stderr lands on
// this launcher's own stderr and its real stdout stays clean for `--mode
// rpc`/`-p` consumers. `timeoutMs` is threaded into every child this flow
// spawns (see spawnAndWait's own doc comment) — manual `setup` never passes
// it, so it never times out; the automatic flow does (S9).
async function runSetupFlow(home, runtime, { dryRun, stdio, timeoutMs, homeHadContentBeforeBootstrap }) {
	const pinnedVersion = resolveSetupGentleAiPin();
	if (!isSetupCapablePin(pinnedVersion)) {
		return {
			ok: false,
			exitCode: 1,
			message: `gentle-shell: setup needs the package-local gentle-ai v${MIN_SETUP_GENTLE_AI_VERSION} or newer (pinned: ${pinnedVersion}); this build cannot provision a home without touching ~/.pi/agent`,
		};
	}

	const binaryPath = resolveSetupGentleAiBinary();
	const ensured = ensurePackageLocalGentleAi(binaryPath, pinnedVersion, stdio);
	if (!ensured.ok) return ensured;

	process.stderr.write(`gentle-shell: provisioning ${home.dir} with the gentle-ai companion packages\n`);

	if (bundledInstall && !dryRun) {
		const engram = await ensureBundledEngram();
		if (!engram.ok) return engram;
	}
	// The memory decision never skips setup: it only selects the Engram
	// environment (guard, policy, ENGRAM_URL) setup's children and the
	// launched Pi get. Gentle AI's `install --agent pi` and `pi-engram init` open
	// no store. Reclassified now that the verified core may just be published.
	if (bundledInstall) {
		bundledMemory = await classifyBundledMemory();
		bundledEnv = bundledProcessEnv();
		if (bundledMemory.notice) process.stderr.write(`gentle-shell: ${bundledMemory.notice}\n`);
	}

	const setupArgs = ["install", "--agent", "pi", "--scope", "global", ...(dryRun ? ["--dry-run"] : [])];
	const piLauncherDir = writeSetupPiLauncher(runtime);
	// #2143: a Gentle AI with package exclusion never installs the launcher-owned
	// gentle-pi; an older one ignores this and runPostInstallCleanup removes it.
	const env = withLauncherPackagesExcluded(buildSetupEnv(home, runtime, piLauncherDir));
	const personaSnapshots = setupPersonaPaths(home).map((path) => [path, safely("snapshot your Pi persona file", path, undefined, () => snapshotFile(path))]);
	const statePath = sharedGentleAiStatePath();
	const originalStateText = safely("read your Gentle AI state file", statePath, undefined, () => readParsableJsonText(statePath));
	// Theme restore (never for --link — that home is the user's own
	// pre-existing pi agent home — and never for a --dry-run, which must
	// write nothing): snapshot the home's own settings.json theme right
	// before the spawn, so enforceDefaultThemeField can restore it
	// afterward if gentle-ai's managed install changed it — whether that
	// theme was the isolated-home bootstrap's own default or the user's own
	// earlier choice.
	const trackTheme = !dryRun && home.mode !== "link";
	const settingsPath = join(home.dir, "settings.json");
	const originalSettingsText = trackTheme ? safely("read your Pi settings file", settingsPath, undefined, () => readParsableJsonText(settingsPath)) : undefined;
	let installResult;
	try {
		installResult = await spawnAndWait(binaryPath, setupArgs, env, stdio, timeoutMs);
	} finally {
		if (piLauncherDir) rmSync(piLauncherDir, { recursive: true, force: true });
		for (const [personaPath, personaSnapshot] of personaSnapshots) {
			if (personaSnapshot !== undefined && safely("restore your Pi persona file", personaPath, false, () => restoreFile(personaSnapshot))) {
				process.stderr.write(`gentle-shell: kept your Pi persona unchanged (gentle-ai rewrote ${personaPath}; tracked upstream)\n`);
			}
		}
		if (safely("restore your Gentle AI managed-asset record", statePath, false, () => restoreManagedAssetDigestField(statePath, originalStateText))) {
			process.stderr.write(
				`gentle-shell: kept your Gentle AI managed-asset record unchanged (the pinned gentle-ai rewrote ${statePath}; tracked upstream)\n`,
			);
		}
		const themeOutcome = trackTheme ? safely("apply the default Gentle Shell theme", settingsPath, false, () => enforceDefaultThemeField(settingsPath, originalSettingsText)) : false;
		if (themeOutcome === "forced") {
			process.stderr.write(`gentle-shell: set the default ${DEFAULT_THEME_NAME} theme for ${home.dir} (no theme was set before this run)\n`);
		} else if (themeOutcome === "restored") {
			process.stderr.write(`gentle-shell: kept your Pi theme unchanged (gentle-ai rewrote ${settingsPath}; tracked upstream)\n`);
		}
	}
	if (installResult.error) {
		return { ok: false, exitCode: 1, message: `Could not start the gentle-ai binary: ${installResult.error.message}` };
	}
	if (!installResult.ok || installResult.timedOut) {
		// Run post-install cleanup even on failure or timeout so a failed setup
		// does not leave npm:gentle-pi declared in settings.json, which would make
		// subsequent launches silently run the published npm package instead of
		// the launcher's own package (#1647).
		if (!dryRun && !installResult.interrupted) {
			// A cleanup that throws (e.g. an unreadable settings.json) must not
			// replace the install's own failure; it only adds a diagnostic.
			let cleanupResult;
			try {
				cleanupResult = await runPostInstallCleanup(home, runtime, false, stdio, timeoutMs);
			} catch (error) {
				cleanupResult = { ok: false, exitCode: 1, message: `gentle-shell: post-install cleanup failed: ${error.message}` };
			}
			if (cleanupResult.interrupted) return cleanupResult;
			if (!cleanupResult.ok && cleanupResult.message !== undefined) {
				const baseMessage = installResult.timedOut
					? `gentle-shell: gentle-ai install timed out after ${formatTimeoutCeiling(timeoutMs)}`
					: installResult.message;
				const message = baseMessage ? `${baseMessage}\n${cleanupResult.message}` : cleanupResult.message;
				return { ok: false, exitCode: installResult.exitCode, message };
			}
		}
		if (installResult.timedOut) {
			return { ok: false, exitCode: 1, message: `gentle-shell: gentle-ai install timed out after ${formatTimeoutCeiling(timeoutMs)}` };
		}
		return installResult;
	}

	const cleanupResult = await runPostInstallCleanup(home, runtime, dryRun, stdio, timeoutMs);
	if (cleanupResult.ok && !dryRun) {
		warnDisabledMCP(home);
		// The guard and policy protect memory, so the companion check only warns.
		const companion = bundledInstall ? await ensureEngramCompanion(home, runtime, stdio, timeoutMs, homeHadContentBeforeBootstrap) : { ok: true };
		if (!companion.ok) process.stderr.write(`${companion.message}\n`);
	}
	return cleanupResult;
}

function mcpAdapterActivity(packages) {
	if (typeof packages === "string") return packages === "npm:pi-mcp-adapter" || packages.startsWith("npm:pi-mcp-adapter@") ? "active" : "inactive";
	if (Array.isArray(packages)) {
		const activities = packages.map(mcpAdapterActivity);
		return activities.includes("active") ? "active" : activities.includes("unknown") ? "unknown" : "inactive";
	}
	if (packages === null || typeof packages !== "object") return "inactive";
	if (typeof packages.source !== "string") return mcpAdapterActivity(Object.keys(packages));
	if (mcpAdapterActivity(packages.source) === "inactive") return "inactive";
	const patterns = packages.extensions;
	if (patterns === undefined) return packages.autoload === false ? "inactive" : "active";
	if (!Array.isArray(patterns)) return "unknown";
	if (patterns.length === 0) return "inactive";
	if (packages.autoload === false) {
		return patterns.some(pattern => typeof pattern === "string" && !pattern.startsWith("!") && !pattern.startsWith("-")) ? "unknown" : "inactive";
	}
	// Ordinary exclusions run after includes, but exact +path entries can
	// restore resources. Other filters need actual package files to resolve.
	if (patterns.includes("!**") && !patterns.some(pattern => typeof pattern === "string" && pattern.startsWith("+"))) return "inactive";
	return "unknown";
}

// Onboarding cannot prove who disabled MCP: diagnose, never re-enable servers.
// This also covers automatic provisioning because both routes share setup.
function warnDisabledMCP(home) {
	const settingsPath = join(home.dir, "settings.json");
	const mcpPath = join(home.dir, "mcp.json");
	let inspecting = settingsPath;
	try {
		const settingsText = readJsonIfExists(settingsPath);
		if (settingsText === undefined) return;
		const settings = JSON.parse(settingsText);
		if (!Array.isArray(settings?.extensions) || !settings.extensions.includes("-builtin:mcp")) return;
		const activity = mcpAdapterActivity(settings.packages);
		if (activity === "active") return;
		inspecting = mcpPath;
		const mcpText = readJsonIfExists(mcpPath);
		if (mcpText === undefined) return;
		const servers = JSON.parse(mcpText)?.mcpServers;
		if (servers === null || typeof servers !== "object" || Array.isArray(servers) || Object.keys(servers).length === 0) return;
		const diagnosis = activity === "unknown"
			? `pi-mcp-adapter activity cannot be confirmed from its extension filters, so servers in ${mcpPath} may not load`
			: `pi-mcp-adapter is absent or inactive, so servers in ${mcpPath} will not load`;
		process.stderr.write(`gentle-shell: WARNING: Pi built-in MCP is disabled in ${settingsPath}; ${diagnosis}. If you want these servers enabled, remove -builtin:mcp from extensions in ${settingsPath}, then restart Pi. If MCP is intentionally disabled, keep the setting.\n`);
	} catch (error) {
		process.stderr.write(`gentle-shell: WARNING: Pi MCP configuration could not be inspected in ${inspecting}: ${error.message}; inspect or repair it manually.\n`);
	}
}

// The stderr line printed once `source` is actually removed from `home`.
// npm:gentle-pi names the running launcher's own version, so it is
// self-evident which copy stays authoritative; every other source keeps its
// original gentle-ai #4820 wording unchanged.
function postInstallRemovingMessage(source, home) {
	if (source === "npm:gentle-pi") {
		return `gentle-shell: removing ${source} from ${home.dir}: this launcher loads its own gentle-pi ${ownPackageVersion()}, so the home always matches it`;
	}
	return `gentle-shell: removing ${source} from ${home.dir}: gentle-pi ships ask_user_question and Pi refuses two providers (gentle-ai #4820)`;
}

// The --dry-run stderr line for `source`, printed unconditionally (see
// runPostInstallCleanup below). Kept byte-identical to the pre-existing
// rpiv wording; npm:gentle-pi gets its own analogous "would remove" line.
function postInstallWouldRemoveMessage(source) {
	if (source === "npm:gentle-pi") {
		return `gentle-shell: setup would then remove ${source} if the install declares it: this launcher loads its own gentle-pi ${ownPackageVersion()}, so the home always matches it`;
	}
	return `gentle-shell: setup would then remove ${source} if the install declares it (gentle-ai #4820)`;
}

// Runs once the gentle-ai install spawned by runSetupFlow above has exited
// 0. gentle-ai's managed Pi stack always declares two packages this launcher
// must remove from the just-provisioned home itself, unless this is a
// --dry-run: npm:@juicesharp/rpiv-ask-user-question, which conflicts with
// gentle-pi's own first-party ask_user_question tool (Pi refuses two
// providers for the same tool name; gentle-ai #4820, gentle-shell #1277,
// fix pending upstream), and npm:gentle-pi itself, which must never survive
// setup — this launcher always loads its own gentle-pi, never the one
// gentle-ai's stack installs. A --dry-run gentle-ai install writes nothing,
// so settings.json read afterwards would only report whatever pre-existed
// the run (e.g. the isolated-home bootstrap), never what the skipped
// install would have declared; report every known removal source
// unconditionally instead of reading settings.json at all.
async function runPostInstallCleanup(home, runtime, dryRun, stdio, timeoutMs) {
	if (dryRun) {
		for (const source of POST_INSTALL_REMOVAL_SOURCES) {
			process.stderr.write(`${postInstallWouldRemoveMessage(source)}\n`);
		}
		return { ok: true, exitCode: 0 };
	}
	const settingsText = readJsonIfExists(join(home.dir, "settings.json"));
	const removals = postInstallRemovals(settingsText);
	if (removals.length === 0) return { ok: true, exitCode: 0 };
	return removePostInstallSources(removals, 0, home, runtime, stdio, timeoutMs);
}

// Removes each declared post-install source in turn via the resolved pi
// runtime itself (never gentle-ai), stopping at the first failure so its
// exit code and actionable message are not masked by a later removal.
async function removePostInstallSources(sources, index, home, runtime, stdio, timeoutMs) {
	if (index >= sources.length) return { ok: true, exitCode: 0 };
	const source = sources[index];
	process.stderr.write(`${postInstallRemovingMessage(source, home)}\n`);
	const env = buildSetupEnv(home, runtime);
	const result = await spawnAndWait(runtime.command, [...runtime.args, "remove", source], env, stdio, timeoutMs);
	if (result.timedOut) {
		return { ok: false, exitCode: 1, message: `gentle-shell: pi remove ${source} timed out after ${formatTimeoutCeiling(timeoutMs)}` };
	}
	if (result.error) {
		return { ok: false, exitCode: 1, message: `Could not run the pi runtime to remove ${source}: ${result.error.message}` };
	}
	if (!result.ok) {
		// Only a launcher-forwarded interrupt (R3-002) skips remediation and
		// bubbles straight up; a signal death the child caused on its own is an
		// ordinary failure and gets the same remediation message as any other.
		if (result.interrupted) return result;
		const remediation = [...homeSelectorFlags(home).map(shellQuote), "remove", source].join(" ");
		return { ok: false, exitCode: result.exitCode, message: `gentle-shell: could not remove ${source}; run \`gentle-shell ${remediation}\` before starting` };
	}
	return removePostInstallSources(sources, index + 1, home, runtime, stdio, timeoutMs);
}

// `gentle-shell [home selectors] setup --check [--json]`: whether the resolved
// home needs setup and why, from the same config marker, pin and gentle-pi
// version automatic setup compares (setupCheck). Only reads: no bootstrap,
// no config write, no download, no Pi. Exit 0 set up, 1 needs setup, 3 when
// the config or home cannot be read. It compares this running copy's pin and
// version, the ones automatic setup in this same copy uses; a bundled launch
// only moves to another copy after an update accepted at its interactive
// startup prompt, which never runs for a command.
function handleSetupCheck(args, json) {
	let home, result, foreign;
	try {
		home = resolveHome({ args, env: process.env, homedir: homedir(), config: loadConfig() });
		if (home.mode === "path") home = { ...home, dir: resolvePath(home.dir) };
		// A missing home just needs setup; one that exists but cannot be listed
		// is a read error (exit 3), not a home to report as empty.
		if (existsSync(home.dir)) readdirSync(home.dir);
		result = setupCheck(readRawConfig(resolveConfigPath()), safeRealpath(home.dir), resolveSetupGentleAiPin(), ownPackageVersion());
		// Automatic setup never touches a --link home, so it is foreign here too.
		foreign = home.mode === "link" || homeIsForeign(home, result.previous, homeHasContent(home.dir));
	} catch (error) {
		const report = describeSetupCheckError(setupCheckErrorMessage(error), json);
		(json ? process.stdout : process.stderr).write(`${report}\n`);
		return SETUP_CHECK_ERROR_EXIT_CODE;
	}
	process.stdout.write(`${describeSetupCheck(result, { home, foreign, json })}\n`);
	return result.needsSetup ? 1 : 0;
}

// CLI entry for `gentle-shell [home selectors] setup [--dry-run]`: parses
// --dry-run, runs the shared flow with the child's stdio inherited (today's
// behavior, unchanged), then exits with its result — this is the one place
// that keeps the pre-S7 exit semantics `handleSetupCommand` always had.
// A successful real run records the home exactly as auto-provisioning does
// (#2106: both installers finish with this command, and the first launch
// must not install the packages again), but only for a home auto-provisioning
// itself would own: never pi's own default home or an unrelated directory.
async function handleSetupCommand(commandArgs, home, runtime, { homeHadContentBeforeBootstrap }) {
	let dryRun = false;
	for (const arg of commandArgs) {
		if (arg === "--dry-run") {
			dryRun = true;
			continue;
		}
		fail(`Unrecognized argument for 'gentle-shell setup': ${arg}\nRun 'gentle-shell --help' for usage.`, 2);
	}

	const result = await runSetupFlow(home, runtime, { dryRun, stdio: "inherit", homeHadContentBeforeBootstrap });
	if (!result.ok && result.message !== undefined) process.stderr.write(`${result.message}\n`);
	if (result.ok && !dryRun && (home.mode === "isolated" || home.mode === "path")) {
		const configPath = resolveConfigPath();
		const homeKey = safeRealpath(home.dir);
		const config = readRawConfig(configPath);
		if (!homeIsForeign(home, provisionedEntry(config, homeKey), homeHadContentBeforeBootstrap)) {
			try {
				writeRawConfig(configPath, recordProvisioned(config, homeKey, resolveSetupGentleAiPin(), ownPackageVersion(), new Date().toISOString()));
			} catch (error) {
				// Setup itself succeeded; the next launch only sets the home up again.
				process.stderr.write(`gentle-shell: could not record the setup in ${configPath} (${error.message})\n`);
			}
		}
	}
	process.exit(result.exitCode);
}

const AUTO_SETUP_OPT_OUT_ENV = "GENTLE_SHELL_NO_AUTO_SETUP";
const SETUP_LOCK_STALE_MS = 15 * 60 * 1000;

// gentle-shell never auto-provisions a home it does not itself own: the
// dedicated isolated home is always owned outright, but a `--home <path>` (or
// a persisted `home <path>` config) can just as easily name the user's real
// pi agent directory, or any other pre-existing, unrelated directory. Only a
// path home that is new (does not exist yet) or empty — or one this launcher
// has already provisioned before, per the config marker — is fair game;
// everything else (R1-001) is left alone with a one-time hint instead.
function defaultPiAgentDir() {
	return process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

function printForeignHomeHint(home, reason) {
	const remediation = [...homeSelectorFlags(home).map(shellQuote), "setup"].join(" ");
	process.stderr.write(`gentle-shell: ${home.dir} ${reason}; run \`gentle-shell ${remediation}\` to provision it\n`);
}

// Ownership marker (R3-001): written into a home's own directory by the
// isolated/--home bootstrap (main, below) the moment gentle-shell creates
// that home — the same place it seeds settings.json with tuiMode. Lets
// homeIsForeign recognize a home gentle-shell itself created even when the
// config.json provisioning marker was never written because the *first*
// auto-provision attempt against it failed (a --home directory whose
// bootstrap already seeded settings.json otherwise looks identical to an
// unrelated non-empty directory on the next launch, and would be treated as
// foreign and never retried). Content is a one-line JSON object naming the
// launcher version that created it, purely informational — homeIsForeign
// only checks the file's existence.
const HOME_OWNERSHIP_MARKER_FILENAME = ".gentle-shell-home";

function homeOwnershipMarkerPath(home) {
	return join(home.dir, HOME_OWNERSHIP_MARKER_FILENAME);
}

function writeHomeOwnershipMarker(home) {
	const content = JSON.stringify({ createdBy: "gentle-shell", version: ownPackageVersion() });
	writeFileSync(homeOwnershipMarkerPath(home), `${content}\n`, "utf8");
}

// The isolated/--home bootstrap: the first launch's own (main, below) and
// `home import-pi`'s before it adds files to a new or empty home.
async function bootstrapOwnedHome(home) {
	// 0700: under umask 002 a default mode would leave ~/.gentle-shell group-writable,
	// which the bundled install's prefix claim must tighten or refuse.
	mkdirSync(home.dir, { recursive: true, mode: 0o700 });
	await installIsolatedTuiModeSetting(home.dir);
	writeHomeOwnershipMarker(home); // R3-001: lets a failed first auto-provision attempt still be retried later
}

// Whether `dir` exists with at least one entry; unreadable counts as empty.
// The ownership signal homeIsForeign takes, read before any bootstrap.
function homeHasContent(dir) {
	if (!existsSync(dir)) return false;
	try {
		return readdirSync(dir).length > 0;
	} catch {
		return false;
	}
}

function homeNeedsBootstrap(dir) {
	if (!existsSync(dir)) return true;
	try {
		return isDirectory(dir) && readdirSync(dir).length === 0;
	} catch {
		return false;
	}
}

// `homeHadContentBeforeBootstrap` must be read by the caller (main, below)
// before the isolated/--home bootstrap runs: that bootstrap itself creates
// and seeds a brand-new directory (settings.json with tuiMode, and now the
// ownership marker above), so checking directory contents from inside this
// function would always see that seeded content and wrongly call a genuinely
// fresh home "foreign".
function homeIsForeign(home, previousEntry, homeHadContentBeforeBootstrap) {
	if (home.mode !== "path") return false; // the isolated home is always owned
	if (previousEntry !== undefined) return false; // already provisioned by gentle-shell before; trust the marker
	if (safeRealpath(home.dir) === safeRealpath(defaultPiAgentDir())) return true; // never touch pi's own default home, even if empty
	if (existsSync(homeOwnershipMarkerPath(home))) return false; // gentle-shell's own bootstrap created this home (R3-001); retry it even after a failed first attempt
	return homeHadContentBeforeBootstrap;
}

// Guards concurrent first-run auto-provisioning of the same home: an
// exclusive create (`wx`) fails when the lock already exists. A lock file
// younger than SETUP_LOCK_STALE_MS means another gentle-shell process is (or
// very recently was) provisioning this home, so this run skips
// auto-provisioning entirely rather than racing gentle-ai's own installer;
// the existing lock is left untouched since this run never owned it. An
// older lock is stale — a previous run crashed or was killed before its
// `finally` released it — so it is removed here, but only after re-stating
// it immediately before the removal to confirm it is *still* stale at that
// exact moment: a concurrent process may have refreshed it (or removed and
// recreated it) between the first check and now, and a lock a racing process
// just legitimately acquired must never be deleted out from under it. If the
// post-removal retry `wx` create itself then fails (another process won the
// race to recreate it first), this run simply skips provisioning rather than
// looping. Any unexpected fs error (permissions, a vanished lock between the
// EEXIST and a stat, …) must never block the launch, so it resolves to
// "proceed" rather than failing closed.
function lockAgeMs(lockPath) {
	return Date.now() - statSync(lockPath).mtimeMs;
}

function acquireSetupLock(lockPath) {
	try {
		closeSync(openSync(lockPath, "wx"));
		return true;
	} catch (error) {
		if (error.code !== "EEXIST") return true;
		let age;
		try {
			age = lockAgeMs(lockPath);
		} catch {
			return true;
		}
		if (age < SETUP_LOCK_STALE_MS) {
			process.stderr.write(
				`gentle-shell: another gentle-shell process is already provisioning ${dirname(lockPath)}; skipping automatic setup for this run\n`,
			);
			return false;
		}
		let ageNow;
		try {
			ageNow = lockAgeMs(lockPath);
		} catch {
			return false;
		}
		if (ageNow < SETUP_LOCK_STALE_MS) return false;
		try {
			rmSync(lockPath, { force: true });
		} catch {
			return false;
		}
		try {
			closeSync(openSync(lockPath, "wx"));
			return true;
		} catch {
			return false;
		}
	}
}

function releaseSetupLock(lockPath) {
	try {
		rmSync(lockPath, { force: true });
	} catch {
		// Best-effort cleanup only: a missing or unremovable lock file must
		// never fail an otherwise-successful (or already-failed) run.
	}
}

// Ceiling for every child this flow spawns (S9): a hung pinned gentle-ai or
// pi invocation must never hang a plain `gentle-shell` launch forever.
// Test/development only: GENTLE_SHELL_AUTO_SETUP_TIMEOUT_MS overrides the
// 15-minute ceiling so a test can exercise it without actually waiting;
// documented as test/development-only in docs/readme-reference.md. Manual
// `setup` never passes a timeout at all (see handleSetupCommand).
const AUTO_SETUP_CHILD_TIMEOUT_MS = 15 * 60 * 1000;

function resolveAutoSetupTimeoutMs() {
	const override = process.env.GENTLE_SHELL_AUTO_SETUP_TIMEOUT_MS;
	const parsed = override !== undefined && override.length > 0 ? Number(override) : undefined;
	return parsed !== undefined && Number.isFinite(parsed) ? parsed : AUTO_SETUP_CHILD_TIMEOUT_MS;
}

// Runs the same flow as `gentle-shell setup` automatically before a plain
// launch, for an isolated or `--home <path>` home that was never provisioned
// or was provisioned with a different gentle-ai pin (S7). Never runs for
// `--link` (the caller only calls this for home.mode "isolated"/"path") or a
// pi subcommand (the caller only calls this when args.piSubcommand is
// undefined) — see main() below. Never blocks the launch: a failure (an
// older pin, a missing binary the self-heal could not recover, a non-zero
// gentle-ai or pi exit, a timeout, or a spawned child dying by a signal on
// its own — a crash, an OOM kill, an external `kill`, never something this
// launcher asked for) only warns and lets the plain launch continue with
// today's injection behavior, to retry automatically on a later run —
// except an interrupt (SIGINT/SIGTERM/SIGHUP) actually reaching *this
// launcher*, which forwards it to the spawned child and returns
// `{ exitCode }` instead (R3-002) so the caller (main, below) exits the
// whole launcher immediately without starting pi (S9): the user asked this
// process to stop, not to fall back to a plain launch. Returns undefined to
// mean "continue the launch normally".
async function maybeAutoProvisionHome(home, runtime, { homeHadContentBeforeBootstrap }) {
	if (process.env[AUTO_SETUP_OPT_OUT_ENV] === "1") return undefined;

	const configPath = resolveConfigPath();
	const homeKey = safeRealpath(home.dir);
	const pin = resolveSetupGentleAiPin();
	const gentlePiVersion = ownPackageVersion();
	const beforeConfig = readRawConfig(configPath);
	// The same comparison `setup --check` reports (setupCheck), so the two never drift.
	const check = setupCheck(beforeConfig, homeKey, pin, gentlePiVersion);
	if (!check.needsSetup) return undefined;

	const previous = check.previous;
	if (homeIsForeign(home, previous, homeHadContentBeforeBootstrap)) {
		const reason =
			safeRealpath(home.dir) === safeRealpath(defaultPiAgentDir())
				? "is pi's own default agent home; gentle-shell never auto-provisions it"
				: "already has content and was not set up by gentle-shell";
		printForeignHomeHint(home, reason);
		return undefined;
	}

	const lockPath = join(home.dir, ".gentle-shell-setup.lock");
	if (!acquireSetupLock(lockPath)) return undefined;

	try {
		if (previous === undefined) {
			process.stderr.write(
				`gentle-shell: first run in ${home.dir}: installing the Gentle AI companion packages (one time; set ${AUTO_SETUP_OPT_OUT_ENV}=1 to skip)\n`,
			);
		} else {
			// A marker written before gentle-pi version tracking existed (S8)
			// has no `gentlePi` field: setupCheck above already reports
			// that as changed, so this reports "unknown" as its prior value
			// instead of "undefined".
			const gentleAiChanged = check.reasons.includes("gentle-ai-changed");
			const gentlePiChanged = check.reasons.includes("gentle-pi-changed");
			if (gentleAiChanged && gentlePiChanged) {
				process.stderr.write(
					`gentle-shell: gentle-ai pin changed (${previous.gentleAi} -> ${pin}) and gentle-pi changed (${previous.gentlePi ?? "unknown"} -> ${gentlePiVersion}): updating ${home.dir}\n`,
				);
			} else if (gentlePiChanged) {
				process.stderr.write(`gentle-shell: gentle-pi changed (${previous.gentlePi ?? "unknown"} -> ${gentlePiVersion}): updating ${home.dir}\n`);
			} else {
				process.stderr.write(`gentle-shell: gentle-ai pin changed (${previous.gentleAi} -> ${pin}): updating ${home.dir}\n`);
			}
		}

		const result = await runSetupFlow(home, runtime, { dryRun: false, stdio: ["ignore", 2, 2], timeoutMs: resolveAutoSetupTimeoutMs(), homeHadContentBeforeBootstrap });
		// Abort the whole launch only for a launcher-forwarded interrupt
		// (R3-002); a child that exited via signal on its own (crash, OOM kill,
		// external kill) falls through to the ordinary-failure branch below,
		// which warns and still starts pi.
		if (result.interrupted) return { exitCode: result.exitCode };
		if (!result.ok) {
			const remediation = [...homeSelectorFlags(home).map(shellQuote), "setup"].join(" ");
			process.stderr.write(
				`gentle-shell: automatic setup failed (exit ${result.exitCode}); starting anyway and retrying next run. Run \`gentle-shell ${remediation}\` to see the full output.\n`,
			);
			if (result.message !== undefined) process.stderr.write(`${result.message}\n`);
			return undefined;
		}

		writeRawConfig(configPath, recordProvisioned(readRawConfig(configPath), homeKey, pin, gentlePiVersion, new Date().toISOString()));
		return undefined;
	} finally {
		releaseSetupLock(lockPath);
	}
}

// The adapters `upgrade` and `self-uninstall` run npm and pnpm with: { fs, which, run, invocation? }.
async function packageManagerAdapters() {
	const { hostAdapters } = await import("../scripts/installer-probes.mjs");
	const { upgradeInvocation } = await import("../scripts/installer-runner.mjs");
	const { run, fs: probeFs } = hostAdapters();
	// Windows: npm and pnpm are .cmd shims; run what they run, never through cmd.exe.
	const invocation = upgradeInvocation({ platform: process.platform, env: process.env, run, fs: probeFs });
	return {
		fs: await import("node:fs/promises"),
		which: async (name) => findOnPath(name) ?? null,
		...(invocation ? { invocation } : {}),
		// stderrTail: a caller that asks for it, such as a failed `update` install, gets the bounded stderr.
		run: (command, argv, options = {}) => run(command, argv, { env: options.env ?? process.env, cwd: options.cwd, deadlineMs: options.deadlineMs ?? 20 * 60_000,
			...(options.stderrTail === undefined ? {} : { stderrTail: options.stderrTail }) }),
	};
}

// `gentle-shell upgrade`: runs before any Pi runtime check, since it may replace this package.
// On release, a global pnpm or npm install moves to the bundled one when the
// latest release publishes its assets (S4), with one question about the old package.
async function handleUpgradeCommand(commandArgs) {
	const { MainChannelError, runUpgrade } = await import("../scripts/main-channel.mjs");
	const { fetchDistribution, migrateGlobalShell, windowsPathRegistry } = await import("../scripts/bundled-wizard.mjs");
	const { askLine } = await import("../runtime/gentle-shell-uninstall.mjs");
	const managers = await packageManagerAdapters();
	const out = (line) => process.stdout.write(`${line}\n`);
	const migrate = ({ latest, owner }) => migrateGlobalShell({
		latest,
		currentVersion: ownPackageVersion(),
		platform: process.platform,
		arch: process.arch,
		env: process.env,
		home: homedir(),
		interactive: process.stdin.isTTY === true && process.stdout.isTTY === true,
		// End of input or Ctrl+C answers No.
		ask: (question) => askLine(question, { input: process.stdin, output: process.stdout }).catch(() => ""),
		out,
		adapters: { owner, distribution: (version) => fetchDistribution({ version }), run: managers.run,
			...(process.platform === "win32" ? { registry: windowsPathRegistry(process.env) } : {}) },
	});
	try {
		process.exitCode = await runUpgrade({
			args: commandArgs,
			ctx: { env: process.env, home: homedir() },
			platform: process.platform,
			packageRoot,
			currentVersion: ownPackageVersion(),
			adapters: { fetch: globalThis.fetch, ...managers, migrate },
			progressStream: process.stdin.isTTY && process.stderr.isTTY && process.stdout.isTTY && !process.env.CI && process.env.TERM !== "dumb" ? process.stderr : undefined,
			out,
		});
	} catch (error) {
		if (error instanceof MainChannelError) fail(`gentle-shell upgrade: ${error.message}`, error.code === "upgrade-usage" ? 2 : 1);
		throw error;
	}
	if (process.exitCode === 0) await refreshDesktopAfterUpgrade(undefined);
}

// After a forward upgrade the new Gentle Shell refreshes Gentle Shell Desktop's
// gentle-* mods and layout, only when `gentle-shell desktop` installed them (its
// state file); a user who never ran desktop gets nothing installed. The old
// process cannot do it: the new mods ship with the new package. A target
// without the desktop command (an older release) would take `desktop` as a
// prompt for the model, so it is never launched. `upgrade --rollback` never
// calls this.
async function refreshDesktopAfterUpgrade(bundled) {
	let stateFile;
	let supportsDesktop;
	try {
		// After an npm upgrade this package folder holds the new version, which may not ship desktop.
		const desktop = await import("../runtime/gentle-shell-desktop.mjs");
		stateFile = desktop.desktopPaths(process.env, homedir()).stateFile;
		supportsDesktop = desktop.supportsDesktop;
	} catch {
		return;
	}
	if (!existsSync(stateFile)) return;
	const warn = (reason) => process.stderr.write(`gentle-shell upgrade: could not refresh Gentle Shell Desktop's mods (${reason}); run 'gentle-shell desktop'.\n`);
	try {
		const next = bundled
			? await resolveStartupRelaunch({ root: bundled.root, home: homedir(), platform: process.platform, env: process.env, argv: ["desktop", "--refresh"] })
			: { command: process.execPath, args: [join(packageRoot, "bin", "gentle-shell.mjs"), "desktop", "--refresh"], env: process.env };
		// next.args[0] is the target's bin/gentle-shell.mjs.
		if (!supportsDesktop(dirname(dirname(next.args[0])))) return;
		const result = spawnSync(next.command, next.args, { stdio: "inherit", env: next.env });
		if (result.error) warn(result.error.message);
		else if (result.status !== 0) warn(`exit ${result.status}`);
	} catch (error) {
		warn(error.message);
	}
}

// `gentle-shell desktop` (Gentle Shell Desktop): before any Pi runtime check,
// since it never runs Pi; lib/gentle-shell-desktop.ts owns the decisions.
async function handleDesktopCommand(commandArgs) {
	const { nodeDesktopIO, runDesktop } = await import("../runtime/gentle-shell-desktop.mjs");
	const { askLine } = await import("../runtime/gentle-shell-uninstall.mjs");
	return runDesktop({
		args: commandArgs,
		env: process.env,
		home: homedir(),
		platform: process.platform,
		arch: process.arch,
		cwd: process.cwd(),
		interactive: process.stdin.isTTY === true && process.stdout.isTTY === true,
		packageRoot,
		shellVersion: ownPackageVersion(),
		io: {
			...nodeDesktopIO(),
			// End of input or Ctrl+C answers No.
			ask: (question) => askLine(question, { input: process.stdin, output: process.stdout }).catch(() => ""),
			out: (line) => process.stdout.write(`${line}\n`),
			err: (line) => process.stderr.write(`${line}\n`),
		},
	});
}

// `gentle-shell upgrade` in a bundled install: the latest release installed
// beside the active version, verified, then `current` switched (two versions
// kept), or `--rollback` to the kept one. Returns the exit code (a failure is
// printed, not thrown, so `update --all` can go on); a failure leaves `current`
// as it was.
async function handleBundledUpgrade(bundled, commandArgs) {
	const parsed = parseBundledUpgradeArgs(commandArgs);
	if ("error" in parsed) fail(`gentle-shell upgrade: ${parsed.error}`, parsed.usage ? 2 : 1);
	const { prefixLayout, rollbackBundled, upgradeBundled } = await import("../scripts/bundled-install.mjs");
	const layout = prefixLayout({ platform: process.platform, env: process.env, home: homedir(), root: bundled.root });
	const out = (line) => process.stdout.write(`${line}\n`);
	try {
		if (parsed.action === "rollback") {
			const { from, to } = await rollbackBundled({ layout, home: homedir(), platform: process.platform, arch: process.arch, env: process.env });
			out(`Switched Gentle Shell from ${from} to ${to}.`);
			return 0;
		}
		const { fetchDistribution } = await import("../scripts/bundled-wizard.mjs");
		const { latestRelease } = await import("../scripts/main-channel.mjs");
		await upgradeBundled({
			layout,
			home: homedir(),
			platform: process.platform,
			arch: process.arch,
			env: process.env,
			adapters: { latest: () => latestRelease(globalThis.fetch), distribution: (version) => fetchDistribution({ version }) },
			out,
		});
	} catch (error) {
		process.stderr.write(`gentle-shell upgrade: ${error.message}${error.stderr ? `\n${error.stderr}` : ""}\n`);
		return 1;
	}
	await refreshDesktopAfterUpgrade(bundled);
	return 0;
}

// `gentle-shell update` in a bundled install: the newest published
// Pi installed with this Gentle Shell beside the active version, without the
// release's verified lockfile (after a warning), verified, then `current`
// switched. Returns the exit code like handleBundledUpgrade; a failure leaves
// `current` as it was.
async function handleBundledPiLatest(bundled) {
	const { prefixLayout, publishedPi, upgradePiLatest } = await import("../scripts/bundled-install.mjs");
	const layout = prefixLayout({ platform: process.platform, env: process.env, home: homedir(), root: bundled.root });
	try {
		await upgradePiLatest({
			layout,
			home: homedir(),
			shell: ownPackageVersion(),
			platform: process.platform,
			arch: process.arch,
			env: process.env,
			adapters: { latestPi: () => publishedPi(layout, { platform: process.platform, env: process.env }) },
			out: (line) => process.stdout.write(`${line}\n`),
		});
		return 0;
	} catch (error) {
		process.stderr.write(`gentle-shell update: ${error.message}${error.stderr ? `\n${error.stderr}` : ""}\n`);
		return 1;
	}
}

// The bundled npm as the `npmCommand` of a home Gentle Shell owns (the isolated
// home, or a --home it created or provisioned; never --link or a foreign home),
// so Pi installs packages with our npm while its tools keep the user's PATH.
// Only that key is written, and only when it differs.
async function ensureBundledNpmCommand(bundled, home, homeHadContentBeforeBootstrap) {
	if (home.mode === "link") return;
	const previous = provisionedEntry(readRawConfig(resolveConfigPath()), safeRealpath(home.dir));
	if (homeIsForeign(home, previous, homeHadContentBeforeBootstrap) || !isDirectory(home.dir)) return;
	const { bundledNpmCommand, ensureNpmShim, prefixLayout } = await import("../scripts/bundled-install.mjs");
	const layout = prefixLayout({ platform: process.platform, env: process.env, home: homedir(), root: bundled.root });
	// The entry npmCommand names, also for a runtime installed before it existed.
	ensureNpmShim(layout);
	const settingsPath = join(home.dir, "settings.json");
	const edit = withBundledNpmCommand(readJsonIfExists(settingsPath), bundledNpmCommand(layout));
	if (edit.status === "malformed") {
		process.stderr.write(`gentle-shell: ${settingsPath} is not a JSON object, so Pi's package installs use the npm on your PATH\n`);
	} else if (edit.status === "write") {
		writeFileAtomically(settingsPath, edit.text);
	}
}

// The npmCommand a bundled install wrote into a home it owns must not outlive
// it (#2469): Pi runs it for every package install, so a key naming a deleted
// node.exe fails them all with ENOENT. A main-channel bootstrap drops the key
// when it has the shape a bundled install writes and its node is gone; a
// command the user set is never touched, and neither are an existing
// executable, a link home and a foreign home.
async function removeMissingNpmCommand(home, homeHadContentBeforeBootstrap) {
	if (home.mode === "link") return;
	const previous = provisionedEntry(readRawConfig(resolveConfigPath()), safeRealpath(home.dir));
	if (homeIsForeign(home, previous, homeHadContentBeforeBootstrap) || !isDirectory(home.dir)) return;
	const settingsPath = join(home.dir, "settings.json");
	const edit = withoutMissingBundledNpmCommand(readJsonIfExists(settingsPath), (path) => existsSync(path));
	if (edit.status === "malformed") {
		process.stderr.write(`gentle-shell: ${settingsPath} is not a JSON object, so a stale npmCommand in it is not repaired\n`);
	} else if (edit.status === "removed") {
		writeFileAtomically(settingsPath, edit.text);
		process.stderr.write(`gentle-shell: removed the bundled npmCommand naming a missing executable from ${settingsPath}; Pi installs packages with the npm on your PATH\n`);
	}
}

// `gentle-shell self-uninstall` in a bundled install (S6, S7): the prefix's own
// folders and exactly the PATH entry its receipt records; on Windows the running
// node.exe and launcher are removed by a detached process after this one exits.
async function handleBundledSelfUninstall(bundled, commandArgs) {
	const { askLine, runBundledSelfUninstall } = await import("../runtime/gentle-shell-uninstall.mjs");
	const { describePathReceipt, prefixLayout, readPathReceipt, removePathEntry, scheduleWindowsRemoval } = await import("../scripts/bundled-install.mjs");
	const windows = process.platform === "win32";
	const layout = prefixLayout({ platform: process.platform, env: process.env, home: homedir(), root: bundled.root });
	// Trusted only for the link or startup file the PATH plan can choose for this user.
	const receipt = readPathReceipt(layout, { env: process.env, home: homedir() });
	let pathEntry = receipt;
	if (receipt.status === "recorded") {
		const registry = windows ? (await import("../scripts/bundled-wizard.mjs")).windowsPathRegistry(process.env) : undefined;
		pathEntry = { status: "recorded", description: describePathReceipt(receipt.receipt), remove: () => removePathEntry(receipt.receipt, { registry }) };
	}
	return runBundledSelfUninstall({
		args: commandArgs,
		env: process.env,
		homedir: homedir(),
		platform: process.platform,
		interactive: process.stdin.isTTY === true,
		root: bundled.root,
		pathEntry,
		process: { pid: process.pid, execPath: process.execPath },
		...(windows ? { deferRemoval: (request) => scheduleWindowsRemoval({ ...request, env: process.env }) } : {}),
		ask: (question) => askLine(question, { input: process.stdin, output: process.stdout }),
		out: (line) => process.stdout.write(`${line}\n`),
		err: (line) => process.stderr.write(`${line}\n`),
	});
}

// `gentle-shell self-uninstall`: like upgrade, runs before any Pi runtime check,
// so it also works when pi is missing.
async function handleSelfUninstallCommand(commandArgs) {
	const { askLine, runSelfUninstall } = await import("../runtime/gentle-shell-uninstall.mjs");
	const { ownerManager } = await import("../scripts/main-channel.mjs");
	const managers = await packageManagerAdapters();
	const ctx = { env: process.env, home: homedir() };
	process.exitCode = await runSelfUninstall({
		args: commandArgs,
		env: process.env,
		homedir: homedir(),
		platform: process.platform,
		interactive: process.stdin.isTTY === true,
		resolveOwner: () => ownerManager({ ctx, platform: process.platform, packageRoot, adapters: managers, command: "uninstall" }),
		run: (command, argv) => managers.run(command, argv),
		ask: (question) => askLine(question, { input: process.stdin, output: process.stdout }),
		out: (line) => process.stdout.write(`${line}\n`),
		err: (line) => process.stderr.write(`${line}\n`),
	});
}

// Before Pi exists: only the bundled interactive opening may offer an update.
async function startupUpdate(bundled, args, startupEnv) {
	if (!shouldCheckStartupUpdate({ args, env: startupEnv, bundled: Boolean(bundled),
		inputTTY: process.stdin.isTTY === true, outputTTY: process.stdout.isTTY === true })) return undefined;
	const configPath = resolveConfigPath();
	let skipped, cache;
	try {
		const raw = readRawConfig(configPath);
		skipped = raw.skippedStartupRelease;
		// The last recorded lookup answers today's check without the network; a
		// stale or malformed record just means this launch looks again.
		cache = parseStartupReleaseCache(raw.startupReleaseCheck);
	} catch { /* A notice must not prevent opening. */ }
	const { latestRelease } = await import("../scripts/main-channel.mjs");
	const offer = await findStartupUpdate({ current: ownPackageVersion(), skipped, cache,
		lookup: (signal) => latestRelease((url, options) => fetch(url, { ...options, signal })),
		// Only a live lookup reaches this: persisting it keeps the next launches
		// off the network. A failed write is retried by tomorrow's stale cache.
		cacheWrite: (latest) => {
			try {
				writeStartupReleaseCache(() => readJsonIfExists(configPath), (text) => {
					mkdirSync(dirname(configPath), { recursive: true, mode: 0o700 });
					writeFileAtomically(configPath, text, { mode: 0o600 });
				}, latest);
			} catch { /* A notice must not prevent opening. */ }
		}, });
	if (!offer) return undefined;
	let choice;
	try { choice = await promptStartupUpdate(offer, { color: process.stdout.hasColors?.() === true }); }
	catch { return undefined; }
	return applyStartupChoice(choice, {
		omit: () => omitStartupVersion(() => readJsonIfExists(configPath), (text) => {
			mkdirSync(dirname(configPath), { recursive: true, mode: 0o700 });
			writeFileAtomically(configPath, text, { mode: 0o600 });
		}, offer.latest),
		warn: (message) => process.stderr.write(`gentle-shell: ${message}\n`),
		upgrade: () => handleBundledUpgrade(bundled, []),
		relaunch: async () => {
			const next = await resolveStartupRelaunch({ root: bundled.root, home: homedir(), platform: process.platform,
				env: process.env, argv: process.argv.slice(2) });
			return new Promise((resolve, reject) => {
				const child = spawn(next.command, next.args, { stdio: "inherit", env: next.env, shell: false });
				const forwards = ["SIGINT", "SIGTERM", "SIGHUP"].map((signal) => {
					const handler = () => child.kill(signal);
					process.on(signal, handler);
					return [signal, handler];
				});
				const cleanup = () => { for (const [signal, handler] of forwards) process.off(signal, handler); };
				child.once("error", (error) => { cleanup(); reject(error); });
				child.once("exit", (code, signal) => { cleanup(); resolve(signal ? signalExitCode(signal) : (code ?? 1)); });
			});
		},
	});
}

// Tells `gentle-shell upgrade` that this process still runs from its version folder, so prune keeps it.
// A lease that cannot be written only means the version may be pruned early: never fatal.
async function holdBundledVersion(bundled) {
	if (!bundled) return;
	try {
		const { holdVersion, prefixLayout } = await import("../scripts/bundled-install.mjs");
		const release = holdVersion(prefixLayout({ platform: process.platform, env: process.env, home: homedir(), root: bundled.root }), bundled.id);
		process.once("exit", release);
	} catch {}
}

async function main() {
	// One launch only: never leak the update handoff opt-out into Pi or its tools.
	const startupEnv = { ...process.env };
	delete process.env.GENTLE_SHELL_SKIP_STARTUP_UPDATE;
	const args = parseLauncherArgs(process.argv.slice(2));
	if (args.error !== undefined) fail(`${args.error}\nRun 'gentle-shell --help' for usage.`, 2);
	if (args.help) {
		process.stdout.write("Pi updates: update resolves the newest published stable Pi and updates its verified supplier\n(a global Pi, or its Shell package at the same Shell version), then reads the Pi version back.\npnpm temporarily exempts only Pi and the @earendil-works packages it pins exactly (transitively) from\nminimumReleaseAge, merged into their existing exclusions; other exclusions and policy stay in force.\nA linked source Shell updates local Pi, and the directly declared @earendil-works packages (pi-ai, pi-tui)\nto the exact versions that Pi pins, with its project manager and one matching lockfile;\npnpm may be newer than the declared minimum; npm must match its pin. No manager is downloaded;\nGit roots only, no lifecycle scripts or manifest range changes. Root-only pnpm configuration is preserved;\nmulti-project/ancestor workspaces and conflicting lockfiles refuse before installation. Unknown ownership refuses; update --extensions-only stays Pi-only.\nPrefix-bundled update also selects the latest stable Pi; upgrade updates Shell.\n");
		process.stdout.write(`${helpText()}\nBundled Engram memory: Shell shares the global Engram server on 127.0.0.1:7437, like other agents' hooks.\nA running server is reused only with verified /compatibility evidence; when nothing listens, Shell starts the\nbundled core's engram serve (default ~/.engram) and waits for that evidence. Otherwise ENGRAM_BIN is Shell's\nguard and memory stays off for that launch. Matching versions or updating alone do not prove compatibility.\nBack up existing data before manual changes; do not delete it or bypass the safety check.\nShell rechecks on every launch and remains usable without memory.\nAn explicit ENGRAM_BIN or ENGRAM_URL is kept and bypasses the guard.\n`);
		process.exit(0);
	}
	if (args.command === "home") {
		if (args.commandArgs[0] === "import-pi") await handleImportPiCommand(args);
		else handleHomeCommand(args.commandArgs);
		return;
	}
	if (args.command === "desktop") {
		process.exitCode = await handleDesktopCommand(args.commandArgs);
		return;
	}
	// `gentle-shell tower`: the same local web view as /gentle:tower, without a
	// session or a Pi runtime; serves until SIGINT/SIGTERM.
	if (args.command === "tower") {
		const tower = parseTowerArgs(args.commandArgs);
		if (tower.error !== undefined) fail(`gentle-shell tower: ${tower.error}\nRun 'gentle-shell --help' for usage.`, 2);
		// The tower server is long-lived: keep its version folder from being pruned.
		await holdBundledVersion(resolveBundledInstall({ packageRoot, platform: process.platform, fs: bundledFs }));
		const { runTower } = await import("../runtime/tower-open.mjs");
		process.exitCode = await runTower({ env: process.env, open: tower.open, port: tower.port, json: tower.json === true,
			stdout: (text) => process.stdout.write(text), stderr: (text) => process.stderr.write(text) });
		return;
	}
	// `setup --check [--json]`: read-only, so it runs before the bundled-install
	// resolution, the startup update check, Pi resolution and the home bootstrap.
	if (args.command === "setup") {
		const setupArgs = parseSetupCheckArgs(args.commandArgs);
		if (setupArgs.check) {
			if (setupArgs.unrecognized !== undefined) fail(`Unrecognized argument for 'gentle-shell setup': ${setupArgs.unrecognized}\nRun 'gentle-shell --help' for usage.`, 2);
			process.exitCode = handleSetupCheck(args, setupArgs.json);
			return;
		}
	}
	// The verification input applies to `--version` only (scripts/bundled-install.mjs upgradeBundled).
	const verifying = args.version && args.command === undefined ? process.env[BUNDLED_VERIFY_ENV] : undefined;
	const bundled = resolveBundledInstall({ packageRoot, platform: process.platform, fs: bundledFs, verifying });
	await holdBundledVersion(bundled);
	if (args.command === "memory") {
		if (args.commandArgs.length !== 2 || args.commandArgs[0] !== "migrate" || args.commandArgs[1] !== "--confirm-quiescent") {
			process.stderr.write(MIGRATION_USAGE);
			process.exitCode = 2;
			return;
		}
		if (!bundled) fail("gentle-shell: memory migrate requires a prefix-bundled installation", 1);
		bundledInstall = bundled;
		const result = migrateBundledEngram({ prefix: bundled.root, core: verifiedBundledCore(), home: homedir(), env: process.env });
		process.stdout.write(result.stdout);
		process.stderr.write(result.stderr);
		process.exitCode = result.code;
		return;
	}
	if (args.command === "upgrade") {
		if (bundled) process.exitCode = await handleBundledUpgrade(bundled, args.commandArgs);
		else await handleUpgradeCommand(args.commandArgs);
		return;
	}
	if (args.command === "self-uninstall") {
		if (bundled) process.exitCode = await handleBundledSelfUninstall(bundled, args.commandArgs);
		else await handleSelfUninstallCommand(args.commandArgs);
		return;
	}
	// `gentle-shell [home selectors] serve`: one server per agent home that owns
	// `--mode rpc` sessions for remote clients (docs/serve.md). Its sessions are
	// this same launcher with the same home, so they resolve Pi like a plain launch.
	if (args.command === "serve") {
		const { parseServeArgs, runServeCommand } = await import("../runtime/serve-cli.mjs");
		const serve = parseServeArgs(args.commandArgs);
		if ("error" in serve) fail(`gentle-shell serve: ${serve.error}\nRun 'gentle-shell serve --help' for usage.`, 2);
		let home = resolveHome({ args, env: process.env, homedir: homedir(), config: loadConfig() });
		if (home.mode === "path") home = { ...home, dir: resolvePath(home.dir) };
		// The server file lives inside the home: create a new home the way a first
		// launch does, so its sessions still treat it as Gentle Shell's own.
		if ((serve.action === "start" || serve.action === "share") && (home.mode === "isolated" || home.mode === "path") && !existsSync(home.dir)) await bootstrapOwnedHome(home);
		const homeFlags = home.mode === "link" ? ["--link"] : home.mode === "isolated" ? ["--isolated"] : ["--home", home.dir];
		// After `POST /api/upgrade` the server restarts on the launcher of the installed version: this one
		// (npm and pnpm upgrade it in place), or the bundled version `current` names by then.
		const restartLauncher = bundled ? () => {
			const current = join(bundled.root, "current");
			const versionDir = process.platform === "win32" ? join(bundled.root, "versions", readFileSync(current, "utf8").trim()) : current;
			return join(versionDir, "node_modules", "gentle-pi", "bin", "gentle-shell.mjs");
		} : undefined;
		process.exitCode = await runServeCommand(serve, { agentHome: home.dir, homeFlags, launcher: fileURLToPath(import.meta.url), nodePath: process.execPath,
			version: ownPackageVersion(), env: process.env, stdout: (text) => process.stdout.write(text), stderr: (text) => process.stderr.write(text),
			...(restartLauncher ? { restartLauncher } : {}) });
		return;
	}
	// `gentle-shell [home selectors] relay`: the rendezvous that lets devices outside
	// a server's network reach it (docs/serve.md#relay). Its secret lives in the home.
	if (args.command === "relay") {
		const { parseRelayArgs, runRelayCommand } = await import("../runtime/serve-relay-cli.mjs");
		const relay = parseRelayArgs(args.commandArgs);
		if ("error" in relay) fail(`gentle-shell relay: ${relay.error}\nRun 'gentle-shell relay --help' for usage.`, 2);
		let home = resolveHome({ args, env: process.env, homedir: homedir(), config: loadConfig() });
		if (home.mode === "path") home = { ...home, dir: resolvePath(home.dir) };
		process.exitCode = await runRelayCommand(relay, { agentHome: home.dir, env: process.env, stdout: (text) => process.stdout.write(text), stderr: (text) => process.stderr.write(text) });
		return;
	}

	const startupCode = await startupUpdate(bundled, args, startupEnv);
	if (startupCode !== undefined) {
		process.exitCode = startupCode;
		return;
	}

	const config = loadConfig();
	let home = resolveHome({ args, env: process.env, homedir: homedir(), config });
	if (home.mode === "path") home = { ...home, dir: resolvePath(home.dir) };

	// Version and help runs (Shell's own or forwarded to Pi) never probe Engram,
	// ensure the companion, print memory notices or start a server.
	const engramQuiet = args.version || piVersionOrHelpRequested(args.passthrough);
	let runtime;
	if (bundled) {
		// S8: only the version's own Pi, never GENTLE_SHELL_PI, an adjacent fallback or PATH.
		const pi = bundledPi(bundled, { platform: process.platform, fs: bundledFs });
		if (!pi.ok) fail(pi.message, 1);
		runtime = { kind: "bundled", command: process.execPath, args: [pi.cli], version: pi.version };
		bundledInstall = bundled;
		bundledCli = pi.cli;
		bundledMemory = engramQuiet ? { policy: "disabled", notice: ENGRAM_RECOVERY_NOTICE } : await classifyBundledMemory();
		bundledEnv = bundledProcessEnv();
		bundledSetupDirs = [dirname(process.execPath), join(bundled.versionDir, "node_modules", ".bin")];
	} else {
		runtime = resolvePiRuntime({
			env: process.env,
			resolveBundledCli,
			findOnPath,
			nodeExecPath: process.execPath,
		});
		if (runtime === undefined) fail(missingPiMessage(), 1);
	}

	// Bundled runtimes already carry their version in memory (package.json /
	// the pinned dependency): spawning a whole process just to print it back
	// is the redundant cost issue #2096 reports, so only env/path runtimes
	// (which have no such in-memory source) still pay for a real probe.
	const versionCheck = runtime.version !== undefined ? checkPiVersion(runtime.version) : probePiVersion(runtime);
	// A managed self update is how an old Pi gets replaced, so the minimum-version
	// gate must not block it; everything else still requires the minimum.
	const managedSelfUpdate = !bundled && args.piSubcommand === "update" && versionCheck.version !== undefined
		&& (await import("../scripts/pi-update.mjs")).managedUpdatePlan(args.passthrough).self;
	if (!versionCheck.ok && !managedSelfUpdate) fail(versionCheck.message, 1);

	if (args.version) {
		const describe = args.json === true ? describeVersionJson : describeVersion;
		process.stdout.write(`${describe({ gentlePiVersion: ownPackageVersion(), piVersion: versionCheck.version, home })}\n`);
		process.exit(0);
	}

	// Self updates select the latest published Pi in a bundled prefix; package
	// updates still go to Pi. A self failure must survive a successful child.
	let passthrough = args.passthrough;
	let updateExitCode = 0;
	if (bundled && args.piSubcommand === "update") {
		const plan = bundledUpdatePlan(args.passthrough);
		if (plan.self) {
			if (args.passthrough.includes("--force")) fail("gentle-shell update: --force is not supported for managed Pi updates.", 2);
			updateExitCode = await handleBundledPiLatest(bundled);
			const next = bundledUpdateNext(plan, updateExitCode);
			if ("exitCode" in next) process.exit(next.exitCode);
			if (next.note) process.stderr.write(`${next.note}\n`);
		}
		passthrough = plan.piArgs;
	} else if (args.piSubcommand === "update") {
		const { managedUpdatePlan, updateSelectedPi } = await import("../scripts/pi-update.mjs");
		const plan = managedUpdatePlan(args.passthrough);
		if (plan.self) {
			if (args.passthrough.includes("--force")) fail("gentle-shell update: --force is not supported for managed Pi updates.", 2);
			updateExitCode = await updateSelectedPi({ runtime, packageRoot, platform: process.platform, currentVersion: versionCheck.version, cwd: tmpdir(), env: process.env, home: homedir(),
				adapters: await packageManagerAdapters(), out: (line) => process.stdout.write(`${line}\n`) });
			if (plan.piArgs === undefined) { process.exitCode = updateExitCode; return; }
		}
		passthrough = plan.piArgs;
	}

	// Home-ownership signal for auto-provisioning (S9, homeIsForeign): must be
	// read before the isolated-home bootstrap below creates and seeds a
	// brand-new --home directory with its own settings.json — after that
	// bootstrap runs, "did this home already have content" can no longer be
	// answered by looking at the directory.
	const homeHadContentBeforeBootstrap = homeHasContent(home.dir);

	// Isolated-home bootstrap: only on a home gentle-shell has not seen before
	// (link never bootstraps — it reuses the user's own pi agent home as-is).
	if ((home.mode === "isolated" || home.mode === "path") && !existsSync(home.dir)) {
		await bootstrapOwnedHome(home);
		const piSignIns = existsSync(join(userPiHome(process.env, homedir()), "auth.json"));
		process.stderr.write(`${separateHomeHint(home, { piSignIns })}\n`);
	}

	// #2201: the standalone isolated home's own config folder, seeded once from
	// the shared ~/.pi/gentle-ai. Not when an explicit GENTLE_PI_CONFIG_HOME
	// decides the config home; never blocks the launch.
	const configHome = bundled || process.env.GENTLE_PI_CONFIG_HOME ? undefined : standaloneConfigHome(home);
	if (configHome !== undefined) {
		try {
			const migration = migrateStandaloneConfig({ source: join(homedir(), ".pi", "gentle-ai"), target: configHome, fs: configMigrationFs });
			for (const line of migration.lines) process.stderr.write(`${line}\n`);
		} catch (error) {
			process.stderr.write(`gentle-shell: could not prepare ${configHome} (${error.message}); continuing\n`);
		}
	}

	if (bundled) {
		try {
			await ensureBundledNpmCommand(bundled, home, homeHadContentBeforeBootstrap);
		} catch (error) {
			process.stderr.write(`gentle-shell: could not give Pi the bundled npm in ${join(home.dir, "settings.json")} (${error.message}); continuing\n`);
		}
	} else {
		try {
			await removeMissingNpmCommand(home, homeHadContentBeforeBootstrap);
		} catch (error) {
			process.stderr.write(`gentle-shell: could not repair the npmCommand in ${join(home.dir, "settings.json")} (${error.message}); continuing\n`);
		}
	}

	// Only a valid extension-only update gets the configuration migration. All
	// rejected forms must reach Pi without changing a package selection.
	const extensionUpdate = args.piSubcommand === "update" && passthrough?.[0] === "update" && passthrough.includes("--extensions")
		&& passthrough.slice(1).every((arg) => ["--extensions", "--approve", "-a", "--no-approve", "-na", "--force"].includes(arg));
	if (bundled && extensionUpdate) {
		const migrated = await migrateManagedEngramCompanion(home, homeHadContentBeforeBootstrap);
		if (!migrated.ok) fail(migrated.message, migrated.exitCode);
	}

	if (args.command === "setup") {
		await handleSetupCommand(args.commandArgs, home, runtime, { homeHadContentBeforeBootstrap });
		return;
	}

	// Auto-provision (S7): a plain launch against an isolated or --home home
	// (never --link) runs the same flow as `gentle-shell setup` automatically
	// before pi starts, so the maintainer's own packages install without ever
	// needing to know `setup` exists. Skipped for a pi subcommand
	// (`gentle-shell install/remove/list/...`) — argv[0] must stay the bare
	// subcommand for pi to dispatch it, same reason the declaration/take-over
	// block below skips it. Must run before that block reads settings.json,
	// so that block sees settings.json exactly as this same auto-provision run
	// (if any) left it — notably with any npm:gentle-pi declaration already
	// removed again by runPostInstallCleanup, since the home never actually
	// keeps that declaration — instead of reading stale pre-setup content
	// within the same launch. Never lets an unexpected failure here (fs
	// errors, a lock, a malformed config) block the launch itself (R4): any
	// throw is caught and only warned about, exactly like an ordinary
	// setup-flow failure.
	if ((home.mode === "isolated" || home.mode === "path") && args.piSubcommand === undefined) {
		let autoProvisionResult;
		try {
			autoProvisionResult = await maybeAutoProvisionHome(home, runtime, { homeHadContentBeforeBootstrap });
		} catch (error) {
			process.stderr.write(`gentle-shell: automatic setup failed unexpectedly (${error.message}); starting anyway and retrying next run.\n`);
			autoProvisionResult = undefined;
		}
		// Only an interrupt reaching the spawned child (SIGINT/SIGTERM/SIGHUP)
		// returns a result here: the user asked this process to stop, so it
		// exits with the same signal-derived code instead of falling through
		// to launch pi.
		if (autoProvisionResult !== undefined) process.exit(autoProvisionResult.exitCode);

		// Runs after auto-provision, so it sees settings.json exactly as that
		// run left it. Only a home gentle-shell owns, by the same rule
		// auto-provisioning uses (homeIsForeign): never --link (excluded above),
		// a foreign --home, or pi's own default agent home, since plain pi may
		// share those and would lose its builtin codemode. `setup` (including
		// --dry-run) returned before this point.
		const settingsPath = join(home.dir, "settings.json");
		const excluded = safely("exclude Pi's builtin codemode in your Gentle Shell settings", settingsPath, false, () => {
			const previous = provisionedEntry(readRawConfig(resolveConfigPath()), safeRealpath(home.dir));
			return !homeIsForeign(home, previous, homeHadContentBeforeBootstrap) && ensureBuiltinCodemodeExcluded(settingsPath);
		});
		if (excluded) {
			process.stderr.write(`gentle-shell: disabled Pi's builtin codemode in ${settingsPath} (Gentle Shell ships its own codemode tool)\n`);
		}
	}

	const packageRootExplicit = args.packageRoot !== undefined;
	const effectivePackageRoot = packageRootExplicit ? resolvePath(args.packageRoot) : packageRoot;
	// R4-forced-package-root-unvalidated / R3-005: an unvalidated --package-root
	// forces a take-over (dropping normal extension discovery via
	// --no-extensions) and then hands pi -e/--theme/--skill/--prompt-template
	// flags pointing at directories that do not exist, turning an operator typo
	// into an obscure pi loader failure instead of a clear launcher error.
	if (packageRootExplicit && !isDirectory(effectivePackageRoot)) {
		fail(`--package-root ${args.packageRoot} does not exist or is not a directory.`, 2);
	}

	let declaration;
	let takeOver = false;
	let otherPackagePaths = [];
	let looseExtensionEntries = [];

	// Every mode consults the home's own settings.json for a gentle-pi
	// declaration, not just --link: `gentle-shell setup` installs
	// npm:gentle-pi into an isolated or --home home's settings.json, and once
	// that declaration exists the launcher must stop injecting its own copy
	// on top of it (buildPiInvocation skips injection whenever a declaration
	// is present and there is no take-over). A path declaration in a
	// non-link home follows the same take-over rules as --link. A home
	// without any declaration keeps the plain injection, unchanged.
	//
	// --package-root only forces a take-over in --link mode: an isolated or
	// --home target has no pre-existing pi installation to defer to, so
	// forcing --no-extensions there would just strip its own settings-driven
	// discovery for no benefit (see the "gated on link mode" bin test). A pi
	// subcommand skips this whole block: buildPiInvocation ignores
	// takeOver/declaration once piSubcommand is set, and running the
	// take-over/loose-dir discovery anyway would still print a misleading
	// "taking over gentle-pi..." message (and otherPackageInjections
	// warnings) for a plain `gentle-shell install npm:x` that never actually
	// takes anything over.
	if (args.piSubcommand === undefined) {
		const settingsText = readJsonIfExists(join(home.dir, "settings.json"));
		declaration = findGentlePiDeclaration(settingsText, { agentDir: home.dir, readPackageName });
		// --package-root only forces a take-over in --link mode (see below);
		// in every other mode a declared home silently keeps using its
		// declared gentle-pi and --package-root has no effect at all. Warn
		// once so an operator does not assume --package-root took effect.
		if (packageRootExplicit && home.mode !== "link" && declaration !== undefined) {
			process.stderr.write(
				`gentle-shell: --package-root only forces a take-over in --link mode; ${home.dir} declares gentle-pi, so the installed package is used and ${args.packageRoot} is ignored\n`,
			);
		}
		const realEffectivePackageRoot = safeRealpath(effectivePackageRoot);
		const realDeclaredDir = declaration?.kind === "path" ? safeRealpath(declaration.dir) : undefined;
		takeOver = decideTakeOver({
			declaration,
			realPackageRoot: realEffectivePackageRoot,
			realDeclaredDir,
			packageRootExplicit: home.mode === "link" && packageRootExplicit,
		});
		if (takeOver) {
			const skip = declaration ?? { kind: "path", dir: realEffectivePackageRoot };
			const injections = otherPackageInjections({ settingsText, agentDir: home.dir, skip, isDirectory, realpath: safeRealpath });
			otherPackagePaths = injections.paths;
			for (const warning of injections.warnings) process.stderr.write(`${warning}\n`);
			// --no-extensions drops pi's normal settings-driven extension
			// discovery, which also covers loose (non-package) extensions
			// under <agentDir>/extensions and the project-local
			// <cwd>/.pi/extensions. Re-injecting either directory wholesale
			// as `-e <dir>` does not work for a directory of loose files: pi's
			// -e flag hands the path straight to its module loader with no
			// directory-discovery pass, so a bare directory of loose files
			// fails with "Cannot find module ...". Resolve each candidate
			// into its actual loose file entries (or pass it through
			// unchanged when it is itself a self-contained extension) so a
			// take-over does not silently stop loading them.
			looseExtensionEntries = [join(home.dir, "extensions"), join(process.cwd(), ".pi", "extensions")].flatMap(resolveLooseExtensionEntries);
			const declaredFrom = declaration === undefined ? "the requested package root" : declaration.kind === "npm" ? "npm:gentle-pi" : declaration.dir;
			process.stderr.write(
				`gentle-shell: taking over gentle-pi from ${declaredFrom} for this run (settings unchanged; its skills, prompts, and themes still load alongside this launcher's).\n`,
			);
		}
	}

	if (bundled) {
		// Recheck after setup and before provider loading: never carry a stale
		// decision across an installer that could create data.
		if (args.piSubcommand === undefined && !engramQuiet) {
			bundledMemory = await classifyBundledMemory();
			bundledEnv = bundledProcessEnv();
			// The guard protects memory whatever provider loads, so a companion that
			// could not be verified is reported, never a reason to stop Shell.
			const migrated = await migrateManagedEngramCompanion(home, homeHadContentBeforeBootstrap);
			if (!migrated.ok) process.stderr.write(`${migrated.message}\n`);
			const companion = await ensureEngramCompanion(home, runtime, ["ignore", 2, 2], 10000, homeHadContentBeforeBootstrap);
			if (!companion.ok) process.stderr.write(`${companion.message}\n`);
			// Only this final decision starts the shared server, and Pi gets its
			// URL only once the server verified.
			if (bundledMemory.spawn) bundledMemory = await startSharedEngram();
			// S1/S4: with the shared server ready, the live GET /runtime-contract is
			// compared with the companion's file. Warn only.
			if (bundledMemory.policy === "allow") await warnLiveEngramContractMismatch(home);
			if (bundledMemory.notice) process.stderr.write(`gentle-shell: ${bundledMemory.notice}\n`);
		}
		bundledEnv = bundledProcessEnv();
	}
	// buildPiInvocation injects this package unless the home's own declared
	// gentle-pi is used as-is.
	const herdr = herdrLaunchPlan(home, args, takeOver || declaration === undefined);
	const invocation = buildPiInvocation({
		runtime,
		home,
		packageRoot: effectivePackageRoot,
		declaration,
		takeOver,
		otherPackagePaths,
		looseExtensionEntries,
		passthrough: [...herdr.extensionArgs, ...passthrough],
		piSubcommand: args.piSubcommand,
		baseEnv: bundledEnv ?? process.env,
		bundled: Boolean(bundled),
		homedir: homedir(),
		// The spawn below sets no cwd, so pi runs in the launcher's own.
		cwd: process.cwd(),
	});

	// Only an interactive session ends with pi's exit resume hint, which
	// gentle-shell completes with its own line; a pi subcommand gets no handoff.
	// A nested launch must not inherit a stale reporter handoff.
	if (herdr.reporter) invocation.env[HERDR_REPORTER_ENV] = "1";
	else delete invocation.env[HERDR_REPORTER_ENV];
	// A Desktop client's package install or removal runs this same CLI with this
	// same home (lib/desktop-packages-service.ts), wherever the session runs.
	const selfHomeFlags = home.mode === "path" ? ["--home", resolvePath(home.dir)] : homeSelectorFlags(home);
	invocation.env.GENTLE_SHELL_LAUNCH = JSON.stringify({ command: process.execPath, args: [fileURLToPath(import.meta.url), ...selfHomeFlags] });

	const resumeHandoff = args.piSubcommand === undefined ? createResumeHandoff() : undefined;
	const childEnv = resumeHandoff ? { ...invocation.env, [RESUME_HANDOFF_ENV]: resumeHandoff.path } : invocation.env;

	const launchPlan = planSpawn({ command: invocation.command, args: invocation.args, platform: process.platform });
	let child;
	try {
		child = spawn(launchPlan.command, launchPlan.args, { stdio: "inherit", env: childEnv, shell: launchPlan.shell });
	} catch (error) {
		resumeHandoff?.dispose();
		throw error;
	}
	// Only SIGHUP means the terminal is gone. pi may survive a forwarded
	// SIGINT and keep running, so other signals must not silence the hint.
	let terminalHungUp = false;
	for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
		process.on(signal, () => {
			if (signal === "SIGHUP") terminalHungUp = true;
			child.kill(signal);
		});
	}
	child.on("error", (error) => {
		resumeHandoff?.dispose();
		fail(`Could not start pi: ${error.message}`, 1);
	});
	child.on("exit", async (code, signal) => {
		const exitCode = signal ? signalExitCode(signal) : ((code ?? 1) || updateExitCode);
		if (resumeHandoff) {
			const hint = planResumeHint({
				handoff: resumeHandoff.read(),
				homeFlags: homeSelectorFlags(home),
				stdoutIsTTY: process.stdout.isTTY === true,
				terminalHungUp,
				platform: process.platform,
				color: process.stdout.hasColors?.() === true,
			});
			resumeHandoff.dispose();
			// TTY writes are asynchronous on Windows: exit only once the
			// hint is flushed, or it can be lost.
			if (hint) {
				// A write error (e.g. EIO on a closed terminal) must not turn
				// pi's exit into a launcher crash.
				process.stdout.once("error", () => process.exit(exitCode));
				process.stdout.write(hint, () => process.exit(exitCode));
				return;
			}
		}
		// T4 (S2, S5): after the `pi update --extensions` child completes for a
		// bundled, Shell-owned home, run the same companion verification that setup
		// and launch run, instead of skipping it because a piSubcommand is set: the
		// migration above un-pins the source, Pi replaces it with @latest, and
		// nothing else re-verifies the replaced companion. Warn only: a successful
		// update is never reported as failed because of this, the user's package
		// selection is never rewritten or deleted, and the version found after the
		// update is reported. A signal-killed child did not complete; the next
		// launch re-verifies as always.
		// `signal` is null, not undefined, on a normal exit; keep the truthiness the
		// exit code above already relies on.
		if (bundled && extensionUpdate && !signal && ownsCompanionHome(home, homeHadContentBeforeBootstrap)) {
			try {
				const companion = await ensureEngramCompanion(home, runtime, ["ignore", 2, 2], 10000, homeHadContentBeforeBootstrap);
				if (companion.ok) {
					const version = JSON.parse(readJsonIfExists(join(home.dir, "npm", "node_modules", "gentle-engram", "package.json")) ?? "null")?.version;
					if (typeof version === "string") await writeStderrAndFlush(`gentle-shell: gentle-engram ${version} verified after the extensions update\n`);
				} else {
					await writeStderrAndFlush(`${companion.message}\n`);
				}
			} catch (error) {
				await writeStderrAndFlush(`gentle-shell: could not verify the gentle-engram companion after the extensions update (${error.message}); continuing\n`);
			}
		}
		process.exit(exitCode);
	});
}

// Private temp dir for the resume-hint handoff (lib/gentle-shell-resume-hint.ts).
// Best effort: if it cannot be created, only pi's own hint is printed.
function createResumeHandoff() {
	let dir;
	try {
		dir = mkdtempSync(join(tmpdir(), RESUME_HANDOFF_DIR_PREFIX));
	} catch {
		return undefined;
	}
	const path = join(dir, RESUME_HANDOFF_FILE);
	return {
		path,
		read: () => {
			try {
				const text = readJsonIfExists(path);
				return text === undefined ? undefined : parseResumeHandoff(text);
			} catch {
				return undefined;
			}
		},
		// Never throws: it runs inside the exit handler, where an EPERM on
		// Windows would otherwise replace pi's exit code with a crash.
		dispose: () => {
			try {
				rmSync(dir, { recursive: true, force: true });
			} catch {
				// A leftover empty temp dir is harmless.
			}
		},
	};
}

main().catch((error) => {
	process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
	process.exit(1);
});
