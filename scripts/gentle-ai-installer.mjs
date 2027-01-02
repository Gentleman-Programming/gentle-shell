import { createHash, randomBytes } from "node:crypto";
import { createWriteStream, existsSync, readFileSync, readlinkSync } from "node:fs";
import {
	chmod,
	copyFile,
	lstat,
	mkdir,
	mkdtemp,
	readFile,
	readdir,
	rename,
	rm,
	unlink,
	writeFile,
} from "node:fs/promises";
import https from "node:https";
import { hostname, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, toNamespacedPath } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createProxyTunnelAgent, proxyTrustOptions, resolveProxyForTarget } from "./gentle-ai-proxy.mjs";

const execFileAsync = promisify(execFile);
const MAX_DOWNLOAD_BYTES = 100 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const DOWNLOAD_TIMEOUTS = { headers: 10_000, body: 30_000, attempts: 2, retryDelay: 100 };
const GO_COMMAND_TIMEOUT_MS = 120_000;
// `go install` compiles the pinned module from source on Windows. A clean
// build on a cold module cache measured about 232 s (#400), so the 120 s
// probe bound killed a healthy build; fifteen minutes leaves close to a 4x
// margin for slower disks and real-time scanners while still bounding a hung
// toolchain. The `go version` and `where.exe` probes keep the 120 s bound.
const GO_INSTALL_TIMEOUT_MS = 15 * 60_000;
const GO_COMMAND_MAX_BUFFER = 1024 * 1024;
const WINDOWS_SYSTEM_ROOT = "C:\\Windows";
// The one authoritative pinned Gentle AI version. Every other location in this
// module (the release download URL, the Windows source tag, and the reported
// version check below) derives from this constant instead of repeating the
// literal, so a pin bump cannot leave a stale copy behind. See
// scripts/install-gentle-ai.mjs for the incident that motivated this.
export const INSTALLER_VERSION = "5.6.0";
export const RELEASE_BASE_URL = `https://github.com/Gentleman-Programming/gentle-ai/releases/download/v${INSTALLER_VERSION}/`;
export const GENTLE_AI_INSTALL_METHOD = Object.freeze({
	SIGNED_RELEASE_ASSET: "signed-release-asset",
	GO_SUMDB_SOURCE_BUILD: "go-sumdb-source-build",
});
export const GENTLE_AI_WINDOWS_SOURCE_PACKAGE_PATH = "github.com/gentleman-programming/gentle-ai/v5/cmd/gentle-ai";
export const GENTLE_AI_WINDOWS_SOURCE_MODULE = "github.com/gentleman-programming/gentle-ai/v5";
export const GENTLE_AI_WINDOWS_SOURCE_TAG = `v${INSTALLER_VERSION}`;
// The public Go SumDB record for github.com/gentleman-programming/gentle-ai/v5@v5.6.0
// contains this module checksum. The proxy resolves the tag to the published
// v5.6.0 source commit 61e96017e291900c89bd3ba759f97faed2d09810.
export const GENTLE_AI_WINDOWS_SOURCE_MODULE_CHECKSUM = "h1:8oRp9wAfYMlt+xWUwUveqsKXCqWiT7aI5A3R15lou+c=";
export const GENTLE_AI_WINDOWS_SOURCE_PACKAGE = `${GENTLE_AI_WINDOWS_SOURCE_PACKAGE_PATH}@${GENTLE_AI_WINDOWS_SOURCE_TAG}`;
export const GENTLE_AI_WINDOWS_MINIMUM_GO_VERSION = "1.25.10";
export const GENTLE_AI_GO_TOOLCHAIN_UNAVAILABLE_CODE = "GENTLE_AI_GO_TOOLCHAIN_UNAVAILABLE";
export const GENTLE_AI_GO_TOOLCHAIN_TOO_OLD_CODE = "GENTLE_AI_GO_TOOLCHAIN_TOO_OLD";
export const GENTLE_AI_GO_INSTALL_FAILED_CODE = "GENTLE_AI_GO_INSTALL_FAILED";
export const GENTLE_AI_VERSION_MISMATCH_CODE = "GENTLE_AI_VERSION_MISMATCH";

export class GentleAiInstallerError extends Error {
	constructor(code, message, cause) {
		super(message, cause === undefined ? undefined : { cause });
		this.code = code;
		this.name = "GentleAiInstallerError";
	}
}

// Sentinel used while a re-pinned gentle-ai release is not yet published. A
// sentinel digest can never match a real SHA-256, so installation fails closed,
// and verify-package-files.mjs refuses to pack/publish while any digest below
// still holds it. The v5.6.0 digests are pinned from the published release:
// archive sha256 values verified against the minisign-signed checksums.txt and
// freshly computed hashes; binary sha256 values computed from the extracted
// executables.
export const GENTLE_AI_PENDING_DIGEST = "PENDING-GENTLE-AI-RELEASE-DIGEST";

// A raw prerelease asset is less durable than a signed stable archive, and the
// install path has no other Darwin/Linux source, so the gentle-pi repository
// hosts a byte-identical mirror of the pinned prerelease assets under its own
// release tag. The mirror is only a second download source: every byte from
// either source must still match the same pinned SHA-256 digests, and a
// checksum mismatch never falls through to the other source.
export const GENTLE_AI_MIRROR_RELEASE_BASE_URL = `https://github.com/Gentleman-Programming/gentle-pi/releases/download/gentle-ai-mirror-v${INSTALLER_VERSION}/`;
export const GENTLE_AI_ASSET_UNAVAILABLE_CODE = "GENTLE_AI_ASSET_UNAVAILABLE";

function asset(name, sha256, binarySha256, executable) {
	const mirrorUrl = INSTALLER_VERSION.includes("-") ? `${GENTLE_AI_MIRROR_RELEASE_BASE_URL}${name}` : undefined;
	return Object.freeze({ name, sha256, binarySha256, executable, url: `${RELEASE_BASE_URL}${name}`, ...(mirrorUrl === undefined ? {} : { mirrorUrl }) });
}

// Download failure (not integrity failure) is the only condition that falls
// through to the mirror; when both sources are unavailable the error names the
// documented recovery instead of leaving a dead end until the next repin.
async function downloadPinnedGentleAiAsset(asset, destination, options) {
	const download = options.download ?? downloadGentleAiAsset;
	// Progress is display-only: it never changes what is downloaded or verified.
	const progress = options.onProgress === undefined ? [] : [undefined, undefined, { onProgress: options.onProgress }];
	try {
		await download(asset.url, destination, ...progress);
	} catch (primaryError) {
		if (asset.mirrorUrl === undefined) throw primaryError;
		try {
			await download(asset.mirrorUrl, destination, ...progress);
		} catch (mirrorError) {
			throw new GentleAiInstallerError(
				GENTLE_AI_ASSET_UNAVAILABLE_CODE,
				`Gentle AI ${asset.name} is unavailable from the pinned release and its gentle-pi mirror. Retry later, or set GENTLE_PI_SKIP_GENTLE_AI_INSTALL=1 and register a locally built v${INSTALLER_VERSION} binary through ~/.pi/gentle-ai/dev-binary.json.`,
				mirrorError,
			);
		}
	}
}

// Windows is absent from signed release archives on purpose. gentle-ai stopped
// distributing unsigned Windows builds in c4b764d0, so v5.6.0 publishes signed
// Darwin/Linux archives only. Windows x64/arm64 uses the separately verified
// exact-tag Go SumDB source-build path below; restore archive rows only when
// upstream ships signed Windows assets.
export const GENTLE_AI_RELEASE_ASSETS = Object.freeze({
	"darwin/amd64": asset("gentle-ai_5.6.0_darwin_amd64.tar.gz", "810efb9b37fa728bad9b4c7fccd9291595fc492d416e2b51e890b9fe10e62d41", "75037e8b6640ec0487f76465e9d7e27d0e6ffd9712332b3b52019095d179fd14", "gentle-ai"),
	"darwin/arm64": asset("gentle-ai_5.6.0_darwin_arm64.tar.gz", "0e69c833440e9a705014e8147464df6d6cbde38aaf9dc0ed879c6b32f64b971a", "083690a367caa939dfd147afa3e1adbf503cb927111d77e9942e6fae9094708b", "gentle-ai"),
	"linux/amd64": asset("gentle-ai_5.6.0_linux_amd64.tar.gz", "58b072d10cb6f06309c65d653bd7d434adcc7ee30dd4f706d6e4ebb9c20a6376", "ba1ed85f316980b3811eb0671c38236dfa8eaafe850d8a302320d09614ce2f10", "gentle-ai"),
	"linux/arm64": asset("gentle-ai_5.6.0_linux_arm64.tar.gz", "e88cf1a120d4a41ff8c99796eeb4d2e8564e58969a358dd32d6c5fc3e03adbc3", "c7dea8abc9ac13ec9216bd0e0a69759bd109d2b948dc382a26be581dd015b7c4", "gentle-ai"),
});

// A pinned asset is either a signed archive or, for a prerelease pin only,
// the raw executable itself: prereleases are hand-built and ship raw binaries,
// while every stable release publishes signed archives, so a raw asset under a
// stable pin means the pin itself is wrong. Anything else fails closed before
// a byte is downloaded.
export function gentleAiAssetForm(name, installerVersion = INSTALLER_VERSION) {
	if (name.endsWith(".tar.gz") || name.endsWith(".zip")) return "archive";
	if (/^gentle-ai_[0-9A-Za-z.+~-]+_(darwin|linux|windows)_(amd64|arm64)(\.exe)?$/.test(name)) {
		if (!installerVersion.includes("-")) throw new Error(`raw Gentle AI release asset ${name} is only admitted for a prerelease pin; stable pin ${installerVersion} requires a signed archive`);
		return "raw-binary";
	}
	throw new Error(`unsupported Gentle AI release asset form: ${name}`);
}

function upstreamArchitecture(architecture) {
	return architecture === "x64" ? "amd64" : architecture;
}

function upstreamPlatform(platform) {
	return platform === "win32" ? "windows" : platform;
}

export function isWindowsGoSumdbSourceTarget(platform = process.platform, architecture = process.arch) {
	return platform === "win32" && ["x64", "arm64"].includes(architecture);
}

export function resolveGentleAiReleaseAsset(platform = process.platform, architecture = process.arch, releaseAssets = GENTLE_AI_RELEASE_ASSETS) {
	const key = `${upstreamPlatform(platform)}/${upstreamArchitecture(architecture)}`;
	const resolved = releaseAssets[key];
	if (!resolved) {
		const windowsSource = isWindowsGoSumdbSourceTarget(platform, architecture)
			? "; Windows x64/arm64 use Go SumDB source installation because no signed Windows archive is published"
			: "";
		throw new Error(`unsupported Gentle AI platform/architecture: ${platform}/${architecture}; pinned release asset pairs are darwin/x64, darwin/arm64, linux/x64, and linux/arm64${windowsSource}`);
	}
	return resolved;
}

export function resolveGentleAiInstallerPackageRoot() {
	return dirname(dirname(fileURLToPath(import.meta.url)));
}

async function sha256File(path) {
	return createHash("sha256").update(await readFile(path)).digest("hex");
}

function downloadTimeoutError(stage) { return Object.assign(new Error(`Gentle AI download ${stage} timed out`), { code: "GENTLE_AI_DOWNLOAD_TIMEOUT" }); }
function isRetryableDownloadError(error) { return error && typeof error === "object" && ["GENTLE_AI_DOWNLOAD_TIMEOUT", "GENTLE_AI_DOWNLOAD_TRANSIENT_HTTP", "ECONNABORTED", "ECONNREFUSED", "ECONNRESET", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "ETIMEDOUT"].includes(error.code); }
function downloadHttpError(status) { return Object.assign(new Error(`Gentle AI download failed with HTTP ${status}`), { code: [429, 500, 502, 503, 504].includes(status) ? "GENTLE_AI_DOWNLOAD_TRANSIENT_HTTP" : "GENTLE_AI_DOWNLOAD_HTTP" }); }
/**
 * Downloads a release asset over HTTPS.
 *
 * The trust options in `options` reach both peers of the connection, the
 * proxy and the origin. An explicit `ca` replaces Node's default certificate
 * authority list rather than adding to it, so it has to include the
 * authorities of both peers the download is expected to reach. The client
 * credentials are used for the origin only and are never offered to the
 * proxy.
 */
export async function downloadGentleAiAsset(url, destination, maxBytes = MAX_DOWNLOAD_BYTES, redirects = MAX_REDIRECTS, options = {}) {
	const { request = https.get, env = process.env, headerTimeoutMs = DOWNLOAD_TIMEOUTS.headers, bodyTimeoutMs = DOWNLOAD_TIMEOUTS.body, maxAttempts = DOWNLOAD_TIMEOUTS.attempts, retryDelayMs = DOWNLOAD_TIMEOUTS.retryDelay, onProgress } = options;
	// `onProgress({ received, total })` is display-only: `total` is undefined
	// without a content-length. A reporter failure must never fail or alter the
	// download itself, so it is swallowed here and reported per chunk below.
	const report = (received, total) => { try { onProgress?.({ received, total }); } catch { /* display only */ } };
	const trust = proxyTrustOptions(options);
	if (![headerTimeoutMs, bodyTimeoutMs, retryDelayMs, maxAttempts].every((value) => Number.isSafeInteger(value) && value >= 0) || maxAttempts < 1) throw new TypeError("Gentle AI download timeout and retry options must be safe non-negative integers");
	const responseFor = async (currentUrl, remainingRedirects) => {
		const parsed = new URL(currentUrl);
		if (parsed.protocol !== "https:") throw new Error("Gentle AI installer requires HTTPS downloads");
		// The proxy is resolved per URL rather than once per download, because a
		// redirect may land on a host that NO_PROXY exempts.
		const proxy = resolveProxyForTarget(parsed, env);
		const requestOptions = { headers: { "user-agent": "gentle-pi-installer" }, ...trust };
		if (proxy !== undefined) requestOptions.agent = createProxyTunnelAgent(proxy, headerTimeoutMs, trust);
		return new Promise((resolve, reject) => {
			let pending;
			const timer = setTimeout(() => pending?.destroy(downloadTimeoutError("headers")), headerTimeoutMs);
			const fail = (error) => { clearTimeout(timer); reject(error); };
			pending = request(parsed, requestOptions, (response) => {
				clearTimeout(timer);
				const status = response.statusCode ?? 0, location = response.headers.location;
				if (status >= 300 && status < 400 && location) { response.resume(); return remainingRedirects <= 0 ? fail(new Error("Gentle AI download exceeded redirect limit")) : responseFor(new URL(location, parsed).toString(), remainingRedirects - 1).then(resolve, reject); }
				if (status !== 200) { response.resume(); return fail(downloadHttpError(status)); }
				resolve(response);
			});
			pending.on("error", fail);
			pending.setTimeout?.(headerTimeoutMs, () => pending.destroy(downloadTimeoutError("headers")));
		});
	};
	const downloadOnce = async () => {
		const response = await responseFor(url, redirects), contentLength = Number(response.headers["content-length"] ?? "0");
		if (!Number.isSafeInteger(contentLength) || contentLength < 0 || contentLength > maxBytes) { response.resume(); throw new Error("Gentle AI download exceeds the maximum allowed size"); }
		let created = false;
		try {
			await new Promise((resolve, reject) => {
				const output = createWriteStream(destination, { flags: "wx", mode: 0o600 }); let received = 0, settled = false;
				output.on("open", () => { created = true; });
				let timer = setTimeout(() => response.destroy(downloadTimeoutError("body")), bodyTimeoutMs);
				// The exclusive open is asynchronous, so a failed attempt may settle the
				// download before its destination stream finished with the filesystem. Wait
				// for that stream to close first: otherwise a late creation outlives the
				// retry's removal of the destination and the next exclusive open fails with
				// EEXIST instead of reporting the timeout that caused the retry.
				const closed = () => new Promise((done) => { if (output.closed) done(); else output.on("close", done); });
				const finish = (callback, value) => { if (settled) return; settled = true; clearTimeout(timer); void closed().then(() => callback(value)); };
				const fail = (error) => { response.destroy(); output.destroy(); finish(reject, error); };
				const reset = () => { clearTimeout(timer); timer = setTimeout(() => response.destroy(downloadTimeoutError("body")), bodyTimeoutMs); };
				response.on("data", (chunk) => { reset(); received += chunk.length; if (received > maxBytes) response.destroy(new Error("Gentle AI download exceeds the maximum allowed size")); else report(received, contentLength > 0 ? contentLength : undefined); });
				response.on("error", fail); response.setTimeout?.(bodyTimeoutMs, () => response.destroy(downloadTimeoutError("body")));
				output.on("error", fail); output.on("finish", () => finish(resolve)); response.pipe(output);
			});
		} catch (error) {
			// A failed attempt removes only the file it created, once its stream closed, so
			// the retry starts from a free destination path. A path this download never
			// owned is left alone instead of being deleted with it.
			if (created) await rm(destination, { force: true });
			throw error;
		}
	};
	for (let attempt = 1; attempt <= maxAttempts; attempt += 1) try { if (attempt > 1) await rm(destination, { force: true }); await downloadOnce(); return; } catch (error) {
		if (attempt === maxAttempts || !isRetryableDownloadError(error)) throw error;
		if (retryDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
	}
}

export function trustedSystemExtractor(archive, platform = process.platform, exists = existsSync) {
	if (platform === "win32") {
		const command = "C:\\Windows\\System32\\tar.exe";
		if (exists(command)) return { command, arguments_: ["-xf", archive, "-C"] };
		throw new Error("Gentle AI installer requires the System32 tar.exe extractor");
	}
	const name = archive.endsWith(".zip") ? "unzip" : "tar";
	const command = [join("/usr/bin", name), join("/bin", name)].find((path) => exists(path));
	if (!command) throw new Error(`Gentle AI installer requires a trusted system ${name} extractor`);
	return { command, arguments_: archive.endsWith(".zip") ? ["-q", archive, "-d"] : ["-xzf", archive, "-C"] };
}

export async function extractGentleAiArchive(archive, destination) {
	await mkdir(destination, { recursive: true, mode: 0o700 });
	const extractor = trustedSystemExtractor(archive);
	try {
		await execFileAsync(extractor.command, [...extractor.arguments_, destination], { shell: false, windowsHide: true, maxBuffer: 1024 * 1024 });
	} catch (error) {
		throw new Error(`Unable to extract ${archive} with trusted system extractor ${extractor.command}.`, { cause: error });
	}
}

async function expectedRegularFile(directory, executable) {
	const candidates = [];
	async function visit(current) {
		for (const entry of await readdir(current, { withFileTypes: true })) {
			const path = join(current, entry.name);
			if (entry.name === executable) {
				const details = await lstat(path);
				if (!details.isFile()) throw new Error(`Gentle AI archive contains a non-regular ${executable}`);
				candidates.push(path);
			} else if (entry.isDirectory()) await visit(path);
		}
	}
	await visit(directory);
	if (candidates.length !== 1) throw new Error(`Gentle AI archive must contain exactly one regular ${executable}`);
	return candidates[0];
}

async function assertRuntimeDirectory(path) {
	try {
		const details = await lstat(path);
		if (!details.isDirectory() || details.isSymbolicLink()) throw new Error("Gentle AI package-local runtime directory must be a real directory");
	} catch (error) {
		if (error && typeof error === "object" && error.code === "ENOENT") return;
		throw error;
	}
}

function isConfined(path, directory) {
	const value = relative(directory, path);
	return value !== "" && !value.startsWith("..") && !isAbsolute(value);
}

function signedReleaseManifest(asset, binarySha256) {
	return { version: INSTALLER_VERSION, asset: asset.name, assetSha256: asset.sha256, binarySha256 };
}

function windowsSourceManifest(metadata, binarySha256, architecture) {
	return {
		version: INSTALLER_VERSION,
		method: GENTLE_AI_INSTALL_METHOD.GO_SUMDB_SOURCE_BUILD,
		package: GENTLE_AI_WINDOWS_SOURCE_PACKAGE_PATH,
		module: GENTLE_AI_WINDOWS_SOURCE_MODULE,
		tag: GENTLE_AI_WINDOWS_SOURCE_TAG,
		architecture,
		binarySha256,
		moduleChecksum: GENTLE_AI_WINDOWS_SOURCE_MODULE_CHECKSUM,
		goVersion: metadata.goVersion,
		goos: metadata.goos,
		goarch: metadata.goarch,
		buildMode: metadata.buildMode,
		compiler: metadata.compiler,
		cgoEnabled: metadata.cgoEnabled,
	};
}

function canonicalManifest(manifest) { return `${JSON.stringify(manifest)}\n`; }

function isCanonicalManifest(contents, parsed, expected) {
	return contents === canonicalManifest(expected)
		&& typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
		&& Object.keys(parsed).length === Object.keys(expected).length
		&& Object.entries(expected).every(([key, value]) => parsed[key] === value);
}

function commandOutput(result) { return typeof result?.stdout === "string" ? result.stdout : ""; }

function commandOptions(env, cwd, timeout = GO_COMMAND_TIMEOUT_MS) {
	return { cwd, env, shell: false, windowsHide: true, timeout, maxBuffer: GO_COMMAND_MAX_BUFFER };
}

function outputVersion(output) {
	const match = /^go version go(\d+)\.(\d+)\.(\d+)(?:\s|$)/.exec(output);
	return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}

function isVersionAtLeast(actual, minimum) {
	return actual[0] > minimum[0] || (actual[0] === minimum[0] && (actual[1] > minimum[1] || (actual[1] === minimum[1] && actual[2] >= minimum[2])));
}

export function isGentleAiWindowsGoVersionSupported(goVersion) {
	const match = /^go(\d+)\.(\d+)\.(\d+)$/.exec(goVersion);
	return match !== null && isVersionAtLeast(match.slice(1).map(Number), GENTLE_AI_WINDOWS_MINIMUM_GO_VERSION.split(".").map(Number));
}

function expectedGoArchitecture(architecture) { return architecture === "x64" ? "amd64" : "arm64"; }

function sealedGoEnvironment(goPath, buildDirectory, architecture) {
	const goDirectory = dirname(goPath);
	const tempDirectory = join(buildDirectory, "tmp");
	return {
		GOENV: "off", GOFLAGS: "", GOWORK: "off", GOTOOLCHAIN: "local", GOSUMDB: "sum.golang.org",
		GONOSUMDB: "", GOPRIVATE: "", GONOPROXY: "", GOINSECURE: "", GOPROXY: "https://proxy.golang.org",
		GOOS: "windows", GOARCH: expectedGoArchitecture(architecture), CGO_ENABLED: "0",
		GOBIN: join(buildDirectory, "gobin"), GOPATH: join(buildDirectory, "gopath"), GOMODCACHE: join(buildDirectory, "gomodcache"), GOCACHE: join(buildDirectory, "gocache"),
		SystemRoot: WINDOWS_SYSTEM_ROOT, WINDIR: WINDOWS_SYSTEM_ROOT, ComSpec: join(WINDOWS_SYSTEM_ROOT, "System32", "cmd.exe"),
		TEMP: tempDirectory, TMP: tempDirectory, PATHEXT: ".COM;.EXE;.BAT;.CMD",
		PATH: [goDirectory, join(WINDOWS_SYSTEM_ROOT, "System32"), WINDOWS_SYSTEM_ROOT].join(";"),
	};
}

async function runCommand(execute, file, arguments_, options) { return execute(file, arguments_, options); }

async function resolveWindowsGoExecutable(options) {
	let resolved;
	if (options.resolveGoExecutable) resolved = await options.resolveGoExecutable();
	else {
		try {
			const result = await execFileAsync(join(WINDOWS_SYSTEM_ROOT, "System32", "where.exe"), ["go.exe"], { shell: false, windowsHide: true, timeout: GO_COMMAND_TIMEOUT_MS, maxBuffer: GO_COMMAND_MAX_BUFFER });
			resolved = commandOutput(result).split(/\r?\n/).find((value) => isAbsolute(value));
		} catch (error) {
			throw new GentleAiInstallerError(GENTLE_AI_GO_TOOLCHAIN_UNAVAILABLE_CODE, `Windows source installation requires local Go ${GENTLE_AI_WINDOWS_MINIMUM_GO_VERSION} or newer; install Go and retry (automatic Go toolchain download is disabled).`, error);
		}
	}
	if (typeof resolved !== "string" || !isAbsolute(resolved)) throw new GentleAiInstallerError(GENTLE_AI_GO_TOOLCHAIN_UNAVAILABLE_CODE, "Windows source installation could not resolve an absolute local Go executable.");
	try {
		const details = await lstat(resolved);
		if (!details.isFile() || details.isSymbolicLink()) throw new Error("not a regular non-symlink file");
	} catch (error) {
		throw new GentleAiInstallerError(GENTLE_AI_GO_TOOLCHAIN_UNAVAILABLE_CODE, "Windows source installation requires a regular non-symlink local Go executable.", error);
	}
	return resolved;
}

async function assertGoToolchain(execute, goPath, environment, cwd) {
	let result;
	try { result = await runCommand(execute, goPath, ["version"], commandOptions(environment, cwd)); }
	catch (error) { throw new GentleAiInstallerError(GENTLE_AI_GO_TOOLCHAIN_UNAVAILABLE_CODE, `Windows source installation requires local Go ${GENTLE_AI_WINDOWS_MINIMUM_GO_VERSION} or newer; install Go and retry (automatic Go toolchain download is disabled).`, error); }
	const version = outputVersion(commandOutput(result));
	const minimum = GENTLE_AI_WINDOWS_MINIMUM_GO_VERSION.split(".").map(Number);
	if (!version || !isVersionAtLeast(version, minimum)) throw new GentleAiInstallerError(GENTLE_AI_GO_TOOLCHAIN_TOO_OLD_CODE, `Windows source installation requires local Go ${GENTLE_AI_WINDOWS_MINIMUM_GO_VERSION} or newer; found ${commandOutput(result).trim() || "an unrecognized Go version"}.`);
}

function parseGoBuildMetadata(output, architecture) {
	const fields = new Map();
	const lines = output.split(/\r?\n/).filter(Boolean);
	const goVersion = /:\s+(go\d+\.\d+\.\d+)$/.exec(lines[0] ?? "")?.[1];
	for (const line of lines.slice(1)) {
		const [kind, ...values] = line.trimStart().split(/\s+/);
		if (kind === "path") fields.set("path", values[0]);
		else if (kind === "mod") { fields.set("module", values[0]); fields.set("tag", values[1]); fields.set("moduleChecksum", values[2]); }
		else if (kind === "build") { const [key, value] = (values[0] ?? "").split("="); fields.set(key, value); }
	}
	const metadata = {
		goVersion, path: fields.get("path"), module: fields.get("module"), tag: fields.get("tag"), moduleChecksum: fields.get("moduleChecksum"),
		goos: fields.get("GOOS"), goarch: fields.get("GOARCH"), buildMode: fields.get("-buildmode"), compiler: fields.get("-compiler"), cgoEnabled: fields.get("CGO_ENABLED"),
	};
	if (metadata.path !== GENTLE_AI_WINDOWS_SOURCE_PACKAGE_PATH || metadata.module !== GENTLE_AI_WINDOWS_SOURCE_MODULE || metadata.tag !== GENTLE_AI_WINDOWS_SOURCE_TAG || metadata.moduleChecksum !== GENTLE_AI_WINDOWS_SOURCE_MODULE_CHECKSUM || !isGentleAiWindowsGoVersionSupported(metadata.goVersion ?? "") || metadata.goos !== "windows" || metadata.goarch !== expectedGoArchitecture(architecture) || metadata.buildMode !== "exe" || metadata.compiler !== "gc" || metadata.cgoEnabled !== "0") throw new GentleAiInstallerError(GENTLE_AI_GO_INSTALL_FAILED_CODE, "Gentle AI source build metadata does not match the pinned Windows provenance.");
	return metadata;
}

async function verifyGoBuildMetadata(execute, goPath, binaryPath, environment, cwd, architecture) {
	try { return parseGoBuildMetadata(commandOutput(await runCommand(execute, goPath, ["version", "-m", binaryPath], commandOptions(environment, cwd))), architecture); }
	catch (error) { if (error instanceof GentleAiInstallerError) throw error; throw new GentleAiInstallerError(GENTLE_AI_GO_INSTALL_FAILED_CODE, "Gentle AI source build metadata could not be verified.", error); }
}

function escapeRegExp(value) { return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

async function assertExactGentleAiVersion(execute, binaryPath, environment, cwd) {
	let result;
	try { result = await runCommand(execute, binaryPath, ["version"], commandOptions(environment, cwd)); }
	catch (error) { throw new GentleAiInstallerError(GENTLE_AI_VERSION_MISMATCH_CODE, `Gentle AI source build at ${binaryPath} could not report its version.`, error); }
	if (!new RegExp(`^gentle-ai ${escapeRegExp(INSTALLER_VERSION)}\\r?\\n?$`).test(commandOutput(result))) throw new GentleAiInstallerError(GENTLE_AI_VERSION_MISMATCH_CODE, `Gentle AI source build reported ${JSON.stringify(commandOutput(result).trim())}; expected gentle-ai ${INSTALLER_VERSION}.`);
}

function sameFile(before, after) { return before.dev === after.dev && before.ino === after.ino && before.size === after.size && before.mtimeMs === after.mtimeMs; }

async function safeRemoveDirectory(path) {
	try {
		const details = await lstat(path);
		if (!details.isDirectory() || details.isSymbolicLink()) throw new Error("not a real directory");
		await rm(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
	} catch (error) { if (!(error && typeof error === "object" && error.code === "ENOENT")) throw error; }
}

async function existingSignedBundleMatches(directory, asset, platform) {
	try {
		const binaryPath = join(directory, asset.executable), manifestPath = join(directory, "integrity.json");
		const [bundle, binary, manifestFile, contents] = await Promise.all([lstat(directory), lstat(binaryPath), lstat(manifestPath), readFile(manifestPath, "utf8")]);
		const binarySha256 = await sha256File(binaryPath);
		return bundle.isDirectory() && !bundle.isSymbolicLink() && binary.isFile() && !binary.isSymbolicLink() && (platform === "win32" || (binary.mode & 0o111) !== 0) && manifestFile.isFile() && !manifestFile.isSymbolicLink() && (!asset.binarySha256 || asset.binarySha256 === binarySha256) && isCanonicalManifest(contents, JSON.parse(contents), signedReleaseManifest(asset, binarySha256));
	} catch { return false; }
}

async function existingWindowsSourceBundleMatches(directory, execute, goPath, environment, architecture) {
	try {
		const binaryPath = join(directory, "gentle-ai.exe"), manifestPath = join(directory, "integrity.json");
		const [bundle, binary, manifestFile, contents] = await Promise.all([lstat(directory), lstat(binaryPath), lstat(manifestPath), readFile(manifestPath, "utf8")]);
		if (!bundle.isDirectory() || bundle.isSymbolicLink() || !binary.isFile() || binary.isSymbolicLink() || !manifestFile.isFile() || manifestFile.isSymbolicLink()) return false;
		const parsed = JSON.parse(contents);
		if (typeof parsed?.binarySha256 !== "string" || !/^[0-9a-f]{64}$/.test(parsed.binarySha256)) return false;
		const beforeBinary = await lstat(binaryPath), beforeManifest = await lstat(manifestPath);
		const metadata = await verifyGoBuildMetadata(execute, goPath, binaryPath, environment, directory, architecture);
		if ((await sha256File(binaryPath)) !== parsed.binarySha256 || !isCanonicalManifest(contents, parsed, windowsSourceManifest(metadata, parsed.binarySha256, architecture))) return false;
		await assertExactGentleAiVersion(execute, binaryPath, environment, directory);
		return sameFile(beforeBinary, await lstat(binaryPath)) && sameFile(beforeManifest, await lstat(manifestPath));
	} catch { return false; }
}

function lockIdentity(details) { return `${details.dev}:${details.ino}`; }

function validInstallLockOwner(owner) {
	return typeof owner === "object" && owner !== null
		&& Number.isSafeInteger(owner.createdAt)
		&& typeof owner.nonce === "string"
		&& /^[0-9a-f]{64}$/.test(owner.nonce);
}

function lockOwnerHostname(options) {
	return options.hostname ?? hostname();
}

let cachedPidNamespace;
let cachedPidNamespaceKnown = false;

// Containers in one Kubernetes pod can share a hostname without sharing a PID
// namespace, so a dead recorded PID on the same hostname only proves the owner
// is gone when both processes see the same PID namespace. On Linux the
// namespace inode behind /proc/self/ns/pid names it. Non-Linux hosts have no
// PID namespaces and record no namespace (undefined in both places).
function currentPidNamespace() {
	if (cachedPidNamespaceKnown) return cachedPidNamespace;
	cachedPidNamespaceKnown = true;
	if (process.platform !== "linux") return cachedPidNamespace;
	try {
		cachedPidNamespace = readlinkSync("/proc/self/ns/pid");
	} catch {
		// Without a readable namespace no owner can be proved to share this
		// process list: a per-process sentinel never matches another process.
		cachedPidNamespace = `unavailable:${randomBytes(8).toString("hex")}`;
	}
	return cachedPidNamespace;
}

function lockOwnerPidNamespace(options) {
	return options.pidNamespace ?? currentPidNamespace();
}

let cachedBootId;
let cachedBootIdKnown = false;

// Two hosts can share a hostname and the initial PID namespace
// (pid:[4026531836]) when they share the package directory over a network
// volume, so matching hostname and namespace only proves the same process list
// on the same running kernel. The kernel boot id is shared by containers on one
// host and differs across hosts and reboots. A lock left from before a reboot
// then needs the manual step. Non-Linux hosts have no boot id and record
// undefined in both places.
function currentBootId() {
	if (cachedBootIdKnown) return cachedBootId;
	cachedBootIdKnown = true;
	if (process.platform !== "linux") return cachedBootId;
	try {
		cachedBootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() || `unavailable:${randomBytes(8).toString("hex")}`;
	} catch {
		cachedBootId = `unavailable:${randomBytes(8).toString("hex")}`;
	}
	return cachedBootId;
}

function lockOwnerBootId(options) {
	return options.bootId ?? currentBootId();
}

function defaultIsProcessAlive(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// ESRCH is the only proof the process is gone. EPERM (or any unexpected
		// error) leaves liveness unproven, so the lock stays fail-closed.
		return !(error && typeof error === "object" && error.code === "ESRCH");
	}
}

// Only a same-host owner that also shares our PID namespace and kernel boot and
// whose recorded PID is no longer alive is provably gone. Age alone never
// proves it: a slow but live installer can hold an old lock. Legacy owner
// records (no pid/hostname/pidNamespace/bootId) or another host's lock are
// always treated as active and stay fail-closed.
function installLockOwnerIsProvablyGone(owner, options) {
	if (typeof owner !== "object" || owner === null) return false;
	if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0) return false;
	if (typeof owner.hostname !== "string" || owner.hostname.length === 0) return false;
	if (owner.hostname !== lockOwnerHostname(options)) return false;
	if (owner.pidNamespace !== lockOwnerPidNamespace(options)) return false;
	if (owner.bootId !== lockOwnerBootId(options)) return false;
	return !(options.isProcessAlive ?? defaultIsProcessAlive)(owner.pid);
}

async function readValidInstallLockOwnerFile(path) {
	try {
		const details = await lstat(path);
		if (!details.isFile() || details.isSymbolicLink()) return undefined;
		const parsed = JSON.parse(await readFile(path, "utf8"));
		return validInstallLockOwner(parsed) ? parsed : undefined;
	} catch (error) {
		if (error && typeof error === "object" && (error.code === "ENOENT" || error instanceof SyntaxError)) return undefined;
		throw error;
	}
}

async function inspectInstallLock(lockPath) {
	const details = await lstat(lockPath);
	if (!details.isDirectory() || details.isSymbolicLink()) throw new Error("Gentle AI install lock is not a real directory");
	const owner = await readValidInstallLockOwnerFile(join(lockPath, "owner.json"));
	return { details, identity: lockIdentity(details), owner };
}

function installLockBlockedError(path) {
	return new Error(`Gentle AI package-private installation lock or tombstone exists at ${path}. Confirm no installer is active, then remove this package-private path manually before retrying. Remove any abandoned ${bundleStagingPrefix()}* staging directories under ${dirname(path)} together with it.`);
}

function installTombstonePrefix() { return `.v${INSTALLER_VERSION}.install.tombstone-`; }

function installTombstonePath(runtimeRoot, nonce) {
	const path = join(runtimeRoot, `${installTombstonePrefix()}${nonce}`);
	if (!isConfined(path, runtimeRoot)) throw new Error("Gentle AI install tombstone escaped the package-private runtime directory");
	return path;
}

async function existingInstallTombstone(runtimeRoot) {
	for (const entry of await readdir(runtimeRoot, { withFileTypes: true })) {
		if (!entry.name.startsWith(installTombstonePrefix())) continue;
		const path = join(runtimeRoot, entry.name);
		const details = await lstat(path);
		if (!details.isDirectory() || details.isSymbolicLink()) throw installLockBlockedError(path);
		return path;
	}
	return undefined;
}

async function assertNoInstallTombstones(runtimeRoot) {
	const tombstone = await existingInstallTombstone(runtimeRoot);
	if (tombstone) throw installLockBlockedError(tombstone);
}

async function releaseInstallLock(runtimeRoot, lockPath, owner, options) {
	try {
		const observed = await inspectInstallLock(lockPath);
		if (observed.identity !== owner.identity || observed.owner?.nonce !== owner.owner?.nonce) return;
		await options.beforeInstallLockReleaseRename?.(lockPath);
		const tombstonePath = installTombstonePath(runtimeRoot, randomBytes(32).toString("hex"));
		await (options.rename ?? rename)(lockPath, tombstonePath);
		const tombstone = await inspectInstallLock(tombstonePath);
		if (tombstone.identity !== owner.identity || tombstone.owner?.nonce !== owner.owner?.nonce) throw installLockBlockedError(tombstonePath);
		await safeRemoveDirectory(tombstonePath);
	} catch (error) {
		if (!(error && typeof error === "object" && error.code === "ENOENT")) throw error;
	}
}

function installReclaimClaimPath(lockPath) { return join(lockPath, "reclaim.json"); }

async function removeOwnReclaimClaim(claimPath, claimNonce) {
	try {
		const parsed = JSON.parse(await readFile(claimPath, "utf8"));
		if (parsed?.nonce !== claimNonce) return;
		await unlink(claimPath);
	} catch (error) {
		if (error && typeof error === "object" && (error.code === "ENOENT" || error instanceof SyntaxError)) return;
		throw error;
	}
}

// Reclaim a lock only when its recorded owner is provably gone. The exclusive
// claim file inside the abandoned lock makes two racing retries pick a single
// reclaimer; a claim left by an interrupted reclaim keeps the lock
// fail-closed for manual recovery. After claiming, the lock identity and owner
// nonce are re-checked so a replacement lock that took ownership in the
// meantime is left untouched. Returns false when the lock vanished before it
// could be claimed (caller retries acquisition); throws
// installLockBlockedError when the lock must stay.
async function reclaimAbandonedInstallLock(runtimeRoot, lockPath, options) {
	let observed;
	try {
		observed = await inspectInstallLock(lockPath);
	} catch (error) {
		if (error && typeof error === "object" && error.code === "ENOENT") return false;
		throw installLockBlockedError(lockPath);
	}
	if (observed.owner === undefined || !installLockOwnerIsProvablyGone(observed.owner, options)) throw installLockBlockedError(lockPath);
	await options.beforeInstallLockReclaimClaim?.(lockPath);
	const claimPath = installReclaimClaimPath(lockPath);
	const claimNonce = randomBytes(32).toString("hex");
	const claimContents = canonicalManifest({
		createdAt: (options.now ?? Date.now)(),
		nonce: claimNonce,
		pid: process.pid,
		hostname: lockOwnerHostname(options),
		pidNamespace: lockOwnerPidNamespace(options),
		bootId: lockOwnerBootId(options),
	});
	try {
		await writeFile(claimPath, claimContents, { mode: 0o600, flag: "wx" });
	} catch (error) {
		if (error && typeof error === "object" && error.code === "ENOENT") return false;
		if (error && typeof error === "object" && error.code === "EEXIST") throw installLockBlockedError(lockPath);
		throw error;
	}
	let current;
	try {
		current = await inspectInstallLock(lockPath);
	} catch (error) {
		await removeOwnReclaimClaim(claimPath, claimNonce);
		if (error && typeof error === "object" && error.code === "ENOENT") return false;
		throw installLockBlockedError(lockPath);
	}
	if (current.identity !== observed.identity || current.owner?.nonce !== observed.owner?.nonce) {
		// A replacement lock took ownership while we observed the abandoned one:
		// drop only our own claim file and leave the replacement untouched.
		await removeOwnReclaimClaim(claimPath, claimNonce);
		throw installLockBlockedError(lockPath);
	}
	const tombstonePath = installTombstonePath(runtimeRoot, randomBytes(32).toString("hex"));
	try {
		await (options.rename ?? rename)(lockPath, tombstonePath);
	} catch (error) {
		// The lock stayed in place when the rename failed, so remove only our own
		// claim; otherwise every later retry would stay locked out after a
		// transient filesystem error clears. A claim left by an interrupted
		// process is not ours and still keeps the lock fail-closed.
		await removeOwnReclaimClaim(claimPath, claimNonce);
		throw error;
	}
	const tombstone = await inspectInstallLock(tombstonePath);
	if (tombstone.identity !== observed.identity || tombstone.owner?.nonce !== observed.owner?.nonce) throw installLockBlockedError(tombstonePath);
	await safeRemoveDirectory(tombstonePath);
	return true;
}

// This coordinates cooperative installers only. A malicious same-user package
// writer can already replace package code, binaries, or manifests; Node has no
// pathname-delete CAS. Tombstones make rename auditable: only a matching owned
// tombstone is deleted automatically. Any other tombstone requires a maintainer
// to confirm no installer is active before manual package-private cleanup.
async function acquireInstallLock(runtimeRoot, options) {
	const lockPath = join(runtimeRoot, `.v${INSTALLER_VERSION}.install.lock`);
	await assertNoInstallTombstones(runtimeRoot);
	await options.afterInstallLockFirstTombstoneScan?.(runtimeRoot);
	const nonce = randomBytes(32).toString("hex");
	for (let attempt = 0; ; attempt += 1) {
		try {
			await mkdir(lockPath, { mode: 0o700 });
			break;
		} catch (error) {
			if (!(error && typeof error === "object" && error.code === "EEXIST")) throw error;
			if (attempt > 0) throw installLockBlockedError(lockPath);
			await reclaimAbandonedInstallLock(runtimeRoot, lockPath, options);
		}
	}
	await writeFile(join(lockPath, "owner.json"), canonicalManifest({ createdAt: (options.now ?? Date.now)(), nonce, pid: process.pid, hostname: lockOwnerHostname(options), pidNamespace: lockOwnerPidNamespace(options), bootId: lockOwnerBootId(options) }), { mode: 0o600, flag: "wx" });
	const owner = await inspectInstallLock(lockPath);
	if (owner.owner?.nonce !== nonce) throw installLockBlockedError(lockPath);
	try {
		await assertNoInstallTombstones(runtimeRoot);
	} catch (error) {
		await releaseInstallLock(runtimeRoot, lockPath, owner, options);
		throw error;
	}
	return async () => releaseInstallLock(runtimeRoot, lockPath, owner, options);
}

function bundleRecoveryError(runtimeRoot, reason) {
	return new Error(`Gentle AI package-local bundle recovery requires manual intervention in ${runtimeRoot}: ${reason}. Confirm no installer is active before changing package-private bundle paths.`);
}

function versionBundlePath(runtimeRoot) { return join(runtimeRoot, `v${INSTALLER_VERSION}`); }
function bundleBackupPrefix() { return `.v${INSTALLER_VERSION}.backup-`; }
function bundleStagingPrefix() { return `.v${INSTALLER_VERSION}.staging-`; }

async function realBundleDirectory(path, runtimeRoot, label) {
	if (!isConfined(path, runtimeRoot)) throw bundleRecoveryError(runtimeRoot, `${label} escaped the version parent`);
	try {
		const details = await lstat(path);
		if (!details.isDirectory() || details.isSymbolicLink()) throw bundleRecoveryError(runtimeRoot, `${label} is not a real directory at ${path}`);
		return true;
	} catch (error) {
		if (error && typeof error === "object" && error.code === "ENOENT") return false;
		throw error;
	}
}

async function backupBundlePaths(runtimeRoot) {
	const backups = [];
	for (const entry of await readdir(runtimeRoot, { withFileTypes: true })) {
		if (!entry.name.startsWith(bundleBackupPrefix())) continue;
		const path = join(runtimeRoot, entry.name);
		if (!await realBundleDirectory(path, runtimeRoot, "backup bundle")) throw bundleRecoveryError(runtimeRoot, `backup bundle disappeared at ${path}`);
		backups.push(path);
	}
	return backups;
}

async function recoverInterruptedPublication(runtimeRoot, bundleIsValid, options) {
	const backups = await backupBundlePaths(runtimeRoot);
	if (backups.length === 0) return;
	if (backups.length !== 1) throw bundleRecoveryError(runtimeRoot, `found ${backups.length} backup bundle candidates`);
	const [backup] = backups;
	if (!await bundleIsValid(backup)) throw bundleRecoveryError(runtimeRoot, `backup bundle is invalid at ${backup}`);
	const live = versionBundlePath(runtimeRoot);
	const liveExists = await realBundleDirectory(live, runtimeRoot, "live bundle");
	if (!liveExists) {
		try { await renameWithWindowsPublicationRetry(backup, live, options); }
		catch (error) { throw bundleRecoveryError(runtimeRoot, `could not restore valid backup ${backup}: ${error instanceof Error ? error.message : String(error)}`); }
		return;
	}
	if (!await bundleIsValid(live)) throw bundleRecoveryError(runtimeRoot, `live bundle is invalid while valid backup remains at ${backup}`);
	await safeRemoveDirectory(backup);
}

async function cleanupStaleStagingBundles(runtimeRoot) {
	for (const entry of await readdir(runtimeRoot, { withFileTypes: true })) {
		if (!entry.name.startsWith(bundleStagingPrefix())) continue;
		const path = join(runtimeRoot, entry.name);
		if (!await realBundleDirectory(path, runtimeRoot, "staging bundle")) throw bundleRecoveryError(runtimeRoot, `staging bundle disappeared at ${path}`);
		await safeRemoveDirectory(path);
	}
}

// Windows publication can lose a race with the just-executed gentle-ai.exe or a
// real-time scanner still holding the staging directory. Retry only those lock
// codes, and only on the effective win32 platform, so a permanent failure still
// surfaces as the original error instead of a successful install.
const WINDOWS_PUBLICATION_RETRY_DELAYS_MS = [200, 400, 800, 1600];

function isRetryableWindowsPublicationLock(error) {
	return Boolean(error && typeof error === "object" && ["EPERM", "EBUSY", "EACCES"].includes(error.code));
}

async function renameWithWindowsPublicationRetry(from, to, options) {
	const renameFile = options.rename ?? rename;
	if ((options.platform ?? process.platform) !== "win32") return renameFile(from, to);
	for (let attempt = 0; attempt <= WINDOWS_PUBLICATION_RETRY_DELAYS_MS.length; attempt += 1) {
		try { return await renameFile(from, to); }
		catch (error) {
			if (attempt === WINDOWS_PUBLICATION_RETRY_DELAYS_MS.length || !isRetryableWindowsPublicationLock(error)) throw error;
			await new Promise((resolve) => setTimeout(resolve, WINDOWS_PUBLICATION_RETRY_DELAYS_MS[attempt]));
		}
	}
}

async function publishBundle(runtimeRoot, stagingDirectory, options) {
	const versionDirectory = join(runtimeRoot, `v${INSTALLER_VERSION}`);
	const backupDirectory = join(runtimeRoot, `.v${INSTALLER_VERSION}.backup-${process.pid}-${Date.now()}`);
	let movedPrior = false;
	try {
		try {
			const current = await lstat(versionDirectory);
			if (!current.isDirectory() || current.isSymbolicLink()) throw new Error("Gentle AI package-local version directory must be a real directory");
			await renameWithWindowsPublicationRetry(versionDirectory, backupDirectory, options);
			movedPrior = true;
		} catch (error) { if (!(error && typeof error === "object" && error.code === "ENOENT")) throw error; }
		await renameWithWindowsPublicationRetry(stagingDirectory, versionDirectory, options);
	} catch (error) {
		if (movedPrior) {
			try { await renameWithWindowsPublicationRetry(backupDirectory, versionDirectory, options); }
			catch (rollbackError) { throw new Error("Gentle AI bundle publication failed and rollback could not restore the prior bundle", { cause: rollbackError }); }
		}
		throw error;
	}
	if (movedPrior) await safeRemoveDirectory(backupDirectory);
	return versionDirectory;
}

async function withInstallLock(packageRoot, options, install) {
	const runtimeRoot = join(packageRoot, ".gentle-ai");
	await mkdir(packageRoot, { recursive: true });
	await mkdir(runtimeRoot, { recursive: true, mode: 0o700 });
	await assertRuntimeDirectory(runtimeRoot);
	const release = await acquireInstallLock(runtimeRoot, options);
	try { return await install(runtimeRoot); }
	finally { await release(); }
}

async function installWindowsGentleAiFromGoSumdb(options, packageRoot, architecture) {
	const execute = options.execFile ?? execFileAsync;
	return withInstallLock(packageRoot, options, async (runtimeRoot) => {
		await cleanupStaleStagingBundles(runtimeRoot);
		const stagingDirectory = await mkdtemp(toNamespacedPath(join(runtimeRoot, `.v${INSTALLER_VERSION}.staging-`)));
		// Go builds in a short private directory under the system temp directory, never inside
		// the package: from a deep pnpm store path (179 characters, run 38063142924) the
		// working directories Go gives asm.exe inside GOMODCACHE exceed MAX_PATH and
		// CreateProcess fails with "The directory name is invalid."
		let buildDirectory = null;
		try {
			await chmod(stagingDirectory, 0o700);
			buildDirectory = await mkdtemp(join(options.temporaryDirectory ?? tmpdir(), "gai-"));
			await chmod(buildDirectory, 0o700);
			const goPath = await resolveWindowsGoExecutable(options);
			const environment = sealedGoEnvironment(goPath, buildDirectory, architecture);
			for (const directory of [environment.GOBIN, environment.GOPATH, environment.GOMODCACHE, environment.GOCACHE, environment.TEMP]) await mkdir(directory, { recursive: true, mode: 0o700 });
			await recoverInterruptedPublication(runtimeRoot, (directory) => existingWindowsSourceBundleMatches(directory, execute, goPath, environment, architecture), options);
			const existing = versionBundlePath(runtimeRoot);
			if (await existingWindowsSourceBundleMatches(existing, execute, goPath, environment, architecture)) return { installed: false, binaryPath: join(existing, "gentle-ai.exe"), method: GENTLE_AI_INSTALL_METHOD.GO_SUMDB_SOURCE_BUILD };
			await assertGoToolchain(execute, goPath, environment, buildDirectory);
			try { await runCommand(execute, goPath, ["install", GENTLE_AI_WINDOWS_SOURCE_PACKAGE], commandOptions(environment, buildDirectory, GO_INSTALL_TIMEOUT_MS)); }
			catch (error) { throw new GentleAiInstallerError(GENTLE_AI_GO_INSTALL_FAILED_CODE, `Gentle AI Go SumDB source installation failed for ${GENTLE_AI_WINDOWS_SOURCE_PACKAGE}.`, error); }
			const builtBinary = join(environment.GOBIN, "gentle-ai.exe"), binaryPath = join(stagingDirectory, "gentle-ai.exe");
			const details = await lstat(builtBinary);
			if (!details.isFile() || details.isSymbolicLink()) throw new GentleAiInstallerError(GENTLE_AI_GO_INSTALL_FAILED_CODE, "Gentle AI Go installation produced a non-regular gentle-ai.exe.");
			await copyFile(builtBinary, binaryPath);
			const metadata = await verifyGoBuildMetadata(execute, goPath, binaryPath, environment, buildDirectory, architecture);
			await assertExactGentleAiVersion(execute, binaryPath, environment, buildDirectory);
			const binarySha256 = await sha256File(binaryPath);
			await writeFile(join(stagingDirectory, "integrity.json"), canonicalManifest(windowsSourceManifest(metadata, binarySha256, architecture)), { mode: 0o600 });
			await safeRemoveDirectory(buildDirectory);
			const published = await publishBundle(runtimeRoot, stagingDirectory, options);
			return { installed: true, binaryPath: join(published, "gentle-ai.exe"), method: GENTLE_AI_INSTALL_METHOD.GO_SUMDB_SOURCE_BUILD };
		} finally {
			try { if (buildDirectory !== null) await safeRemoveDirectory(buildDirectory); }
			finally { await safeRemoveDirectory(stagingDirectory); }
		}
	});
}

async function installSignedRelease(options, packageRoot, platform, arch, asset) {
	return withInstallLock(packageRoot, options, async (runtimeRoot) => {
		await recoverInterruptedPublication(runtimeRoot, (directory) => existingSignedBundleMatches(directory, asset, platform), options);
		await cleanupStaleStagingBundles(runtimeRoot);
		const existing = versionBundlePath(runtimeRoot);
		if (await existingSignedBundleMatches(existing, asset, platform)) return { installed: false, binaryPath: join(existing, asset.executable), asset };
		const stagingDirectory = await mkdtemp(toNamespacedPath(join(runtimeRoot, `.v${INSTALLER_VERSION}.staging-`)));
		try {
			const form = gentleAiAssetForm(asset.name);
			const archive = join(stagingDirectory, asset.name);
			await downloadPinnedGentleAiAsset(asset, archive, options);
			if ((await sha256File(archive)) !== asset.sha256) throw new Error(`Gentle AI archive checksum mismatch for ${asset.name}`);
			let source = archive;
			const extracted = join(stagingDirectory, "extracted");
			if (form === "archive") {
				await (options.extractArchive ?? extractGentleAiArchive)(archive, extracted);
				source = await expectedRegularFile(extracted, asset.executable);
			}
			if (asset.binarySha256 && (await sha256File(source)) !== asset.binarySha256) throw new Error(`Gentle AI binary checksum mismatch for ${asset.name}`);
			const binaryPath = join(stagingDirectory, asset.executable);
			await copyFile(source, binaryPath);
			if (platform !== "win32") await chmod(binaryPath, 0o700);
			await writeFile(join(stagingDirectory, "integrity.json"), canonicalManifest(signedReleaseManifest(asset, await sha256File(binaryPath))), { mode: 0o600 });
			if (form === "archive") await safeRemoveDirectory(extracted);
			await rm(archive, { force: true });
			const published = await publishBundle(runtimeRoot, stagingDirectory, options);
			return { installed: true, binaryPath: join(published, asset.executable), asset };
		} finally { await safeRemoveDirectory(stagingDirectory); }
	});
}

export async function installGentleAi(options = {}) {
	const packageRoot = options.packageRoot ?? resolveGentleAiInstallerPackageRoot();
	const platform = options.platform ?? process.platform, arch = options.arch ?? process.arch;
	if (isWindowsGoSumdbSourceTarget(platform, arch)) return installWindowsGentleAiFromGoSumdb(options, packageRoot, arch);
	const asset = resolveGentleAiReleaseAsset(platform, arch, options.releaseAssets ?? GENTLE_AI_RELEASE_ASSETS);
	return installSignedRelease(options, packageRoot, platform, arch, asset);
}
