import assert from "node:assert/strict";
import { parseNpmPackResult } from "../scripts/npm-pack-result.mjs";
import { createHash } from "node:crypto";
import {
	existsSync,
	lstatSync, renameSync, symlinkSync,
	mkdtempSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import ts from "typescript";
import { fileURLToPath } from "node:url";
import { applyModelConfig } from "../extensions/gentle-ai.ts";
import { resolveGentlePiAgentHome } from "../lib/agent-home.ts";
import { agentBody, updatePackageManagedSddAgentOwnership, getPackageAssetOwner, installPackageAssets, readAgentBodyHistory, type PackageAssetOwner } from "../lib/agent-assets.ts";
import { discoverAgents } from "../lib/agents-config.ts";
import { AUDITED_PI_EDITOR_VERSIONS } from "../lib/vim-editor-adapter.ts";
import { resolveProjectPiSdkVersion, runNpmWithEnv } from "../scripts/test-packed-runner.mjs";
// Package installation is owned by lib/agent-assets.ts, not the retired SDD preflight.

const PACKAGE_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const MANAGED_EXEMPLAR_FILE = "gentle-ai-explore.md";
const RETIRED_REFUTER_FILE = "review-refuter.md";
const REVIEW_RISK_FILE = "review-risk.md";
const V013_REVIEW_RISK_FIXTURE = join(
	PACKAGE_ROOT,
	"tests",
	"fixtures",
	"v0.13",
	"assets",
	"agents",
	REVIEW_RISK_FILE,
);
const V013_MANAGED_ASSETS = join(
	PACKAGE_ROOT,
	"assets",
	"migrations",
	"managed-assets-v0.13.json",
);
const V014_REVIEW_RISK_FIXTURE = join(
	PACKAGE_ROOT,
	"tests",
	"fixtures",
	"v0.14",
	"assets",
	"agents",
	REVIEW_RISK_FILE,
);
const V014_MANAGED_ASSETS = join(
	PACKAGE_ROOT,
	"assets",
	"migrations",
	"managed-assets-v0.14.json",
);
// gentle-pi#311 P5: the managed-asset installer mechanism tests use
// gentle-ai-explore.md as their exemplar (packaged, absent from the v0.13
// manifest) after review-refuter.md was retired together with every
// Pi-authored adversarial review verdict.
const MANAGED_EXEMPLAR_TOOLS = ["read", "grep", "find", "bash", "web_enable", "web_search", "source_check", "fetch_content", "get_search_content", "codemode"];
const RETIRED_ADVERSARIAL_AGENTS = ["review-refuter.md", "review-validator.md"];

interface ManagedAssetsManifest {
	schemaVersion: number;
	assets: Record<string, string>;
}

interface LegacyManagedAssetsManifest extends ManagedAssetsManifest {
	packageVersion: string;
}

function sha256(content: string): string {
	return createHash("sha256").update(content).digest("hex");
}

interface PackageJsonPiManifest {
	extensions?: string[];
}

interface PackageJsonPeerMetadata {
	optional?: boolean;
}

interface PackageJson {
	description?: string;
	keywords?: string[];
	version?: string;
	files?: string[];
	scripts?: Record<string, string>;
	dependencies?: Record<string, string>;
	peerDependencies?: Record<string, string>;
	peerDependenciesMeta?: Record<string, PackageJsonPeerMetadata>;
	optionalDependencies?: Record<string, string>;
	devDependencies?: Record<string, string>;
	engines?: Record<string, string>;
	bundledDependencies?: string[];
	bundleDependencies?: string[];
	repository?: {
		type?: string;
		url?: string;
	};
	pi?: PackageJsonPiManifest;
}

function readPackageJson(): PackageJson {
	const rawPackageJson = readFileSync(join(PACKAGE_ROOT, "package.json"), "utf8");

	try {
		return JSON.parse(rawPackageJson) as PackageJson;
	} catch (error) {
		throw new Error("package.json must contain valid JSON", { cause: error });
	}
}

test("public docs and metadata advertise ODD and review without retired phase workflow", () => {
	const manifest = readPackageJson();
	assert.match(manifest.description ?? "", /ODD|Organic Driven Development/);
	assert.match(manifest.description ?? "", /review/i);
	assert.ok(manifest.keywords?.includes("odd"));
	assert.ok(manifest.keywords?.includes("code-review"));
	assert.ok(manifest.keywords?.every(keyword => !/sdd|openspec/i.test(keyword)));
	for (const path of ["README.md", "docs/gentle-shell.md", "docs/readme-reference.md"]) {
		const source = readFileSync(join(PACKAGE_ROOT, path), "utf8");
		assert.match(source, /ODD|Organic Driven Development/, path);
		assert.match(source, /review/i, path);
		assert.doesNotMatch(source, /\bSDD\b|OpenSpec|\/gentle-sdd-init|\/gentle:install-sdd|\/gentle:sdd-preflight|\/sdd-/i, path);
	}
});

test("technical reference declares the tested Pi minimum required for agent_settled", () => {
	const manifest = readPackageJson();
	assert.equal(manifest.peerDependencies?.["@earendil-works/pi-coding-agent"], ">=1.2.0");
	assert.equal(manifest.devDependencies?.["@earendil-works/pi-coding-agent"], ">=1.2.0");
	assert.equal(manifest.peerDependenciesMeta?.["@earendil-works/pi-coding-agent"]?.optional, true);
	assert.equal(manifest.engines?.node, "^22.19.0 || >=23.6.0");
	for (const path of ["docs/readme-reference.md", "docs/gentle-shell.md"]) {
		const source = readFileSync(join(PACKAGE_ROOT, path), "utf8");
		assert.match(source, /Pi 1\.2\.0 or newer/, path);
		assert.match(source, /open `>=1\.0\.0` development range/, path);
		assert.doesNotMatch(source, /development tests pin Pi/, path);
		// Docs name exactly the audited Vim editor releases, never a future one.
		const auditedReleases = new Intl.ListFormat("en", { style: "long", type: "conjunction" })
			.format(AUDITED_PI_EDITOR_VERSIONS.map(v => `\`${v.replace(/\./g, "\\.")}\``));
		assert.match(source, new RegExp(`audited Pi ${auditedReleases}`), path);
	}
	const reference = readFileSync(join(PACKAGE_ROOT, "docs", "readme-reference.md"), "utf8");
	assert.match(reference, /agent_settled/);
	assert.match(readFileSync(join(PACKAGE_ROOT, "README.md"), "utf8"), /\]\(docs\/readme-reference\.md(?:#[^)]+)?\)/);
});

test("packed runtime uses optional Pi host peers with one open development range and no duplicate direct dependencies", () => {
	const manifest = readPackageJson();
	for (const name of ["@earendil-works/pi-ai", "@earendil-works/pi-tui"]) {
		assert.equal(manifest.peerDependencies?.[name], "*", name);
		assert.equal(manifest.peerDependenciesMeta?.[name]?.optional, true, name);
	}
	// The devDependency specifier is policy (a range); the resolved install is
	// one exact release shared by every Pi host package.
	const installed = new Set<string>();
	for (const name of ["@earendil-works/pi-coding-agent", "@earendil-works/pi-ai", "@earendil-works/pi-tui"]) {
		assert.equal(manifest.devDependencies?.[name], ">=1.2.0", name);
		const metadata = JSON.parse(readFileSync(join(PACKAGE_ROOT, "node_modules", name, "package.json"), "utf8")) as { name: string; version: string };
		assert.equal(metadata.name, name);
		installed.add(metadata.version);
	}
	assert.deepEqual([...installed], [resolveProjectPiSdkVersion(PACKAGE_ROOT)]);
	for (const name of ["@earendil-works/pi-coding-agent", "@earendil-works/pi-ai", "@earendil-works/pi-tui"]) {
		assert.equal(manifest.dependencies?.[name], undefined, name);
		assert.equal(manifest.optionalDependencies?.[name], undefined, name);
	}
});

// Fixture project roots let the resolver's range policy be tested without
// touching the real install.
function withPiSdkProject(range: unknown, installed: unknown, run: (root: string) => void): void {
	const root = mkdtempSync(join(tmpdir(), "gentle-pi-sdk-version-"));
	try {
		const sdk = join(root, "node_modules", "@earendil-works", "pi-coding-agent");
		mkdirSync(sdk, { recursive: true });
		writeFileSync(join(root, "package.json"), JSON.stringify({ devDependencies: { "@earendil-works/pi-coding-agent": range } }));
		writeFileSync(join(sdk, "package.json"), JSON.stringify(installed));
		run(root);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

test("packed probes install the project-resolved Pi SDK release, never the devDependency specifier", () => {
	const sdk = (version: unknown) => ({ name: "@earendil-works/pi-coding-agent", version });
	for (const [range, version] of [[">=0.99.2", "0.99.2"], [">=0.99.2", "0.99.10"], [">=0.99.2", "1.0.0"], ["0.99.2", "0.99.2"]]) {
		withPiSdkProject(range, sdk(version), (root) => assert.equal(resolveProjectPiSdkVersion(root), version, `${range} ${version}`));
	}
	for (const [range, installed, error] of [
		[">=0.99.2", sdk("0.99.1"), /0\.99\.1 does not satisfy >=0\.99\.2/],
		["0.99.1", sdk("0.99.2"), /0\.99\.2 does not satisfy 0\.99\.1/],
		["*", sdk("0.99.2"), /exact or >= Pi SDK development range/],
		["^0.99.2", sdk("0.99.2"), /exact or >= Pi SDK development range/],
		[undefined, sdk("0.99.2"), /exact or >= Pi SDK development range/],
		[">=0.99.2", sdk(">=0.99.2"), /exact release version/],
		[">=0.99.2", sdk("0.99.3-rc.1"), /exact release version/],
		[">=0.99.2", { name: "impostor", version: "0.99.2" }, /exact release version/],
	] as const) {
		withPiSdkProject(range, installed, (root) => assert.throws(() => resolveProjectPiSdkVersion(root), error, String(range)));
	}
	const installed = JSON.parse(readFileSync(join(PACKAGE_ROOT, "node_modules", "@earendil-works", "pi-coding-agent", "package.json"), "utf8")) as { version: string };
	assert.equal(resolveProjectPiSdkVersion(PACKAGE_ROOT), installed.version);
	const packedRunner = readFileSync(join(PACKAGE_ROOT, "scripts", "test-packed-runner.mjs"), "utf8");
	for (const name of ["testSdkLifecyclePackedSession", "testWindowsStartupTimingPackedHelper", "testWindowsStartupTimingEnvironmentExperiment", "testUnhookedPackedImports"]) {
		const probe = readNamedFunction(packedRunner, name);
		assert.match(probe, /const sdkVersion = resolveProjectPiSdkVersion\(root, "[^"]+"\);/, name);
		assert.doesNotMatch(probe, /devDependencies/, name);
	}
});

test("package manifest has no obsolete native activation build surface", () => {
	const packageJson = readPackageJson();
	const manifest = JSON.stringify(packageJson);

	assert.ok(!packageJson.files?.includes("native/"), "package must not ship the obsolete native addon directory");
	assert.ok(!packageJson.scripts?.["native:build"], "package must not expose an obsolete native build script");
	assert.doesNotMatch(manifest, /build-native-addon|gentle_review_native|review-native-fence/i);
	assert.doesNotMatch(packageJson.scripts?.prepack ?? "", /native:build/);
	assert.doesNotMatch(packageJson.scripts?.prepublishOnly ?? "", /native:build/);
});

test("package verification excludes the retired init extension while retaining ODD and review resources", () => {
	const verifier = readFileSync(join(PACKAGE_ROOT, "scripts", "verify-package-files.mjs"), "utf8");
	assert.equal(existsSync(join(PACKAGE_ROOT, "extensions", "sdd-init.ts")), false);
	assert.doesNotMatch(verifier, /^\s*"extensions\/sdd-init\.ts",?$/m);
	assert.match(verifier, /existsSync\(join\(root, "extensions\/sdd-init\.ts"\)\)/);
	for (const resource of ["extensions/gentle-ai.ts", "extensions/skill-registry.ts", "assets/orchestrator.md", "assets/orchestrator-delegation.md", "assets/orchestrator-delegation-reference.md", "assets/agents/gentle-ai-worker.md", "assets/agents/review-risk.md", "assets/chains/4r-review.chain.md"]) {
		assert.ok(verifier.includes(`"${resource}"`), `${resource} must remain required`);
	}
});

test("package verification names the native review runtime boundary and packaged fixtures", () => {
	const verifier = readFileSync(join(PACKAGE_ROOT, "scripts", "verify-package-files.mjs"), "utf8");
	const manifest = readPackageJson();

	assert.ok(manifest.files?.includes("lib/"), "the published package must include the native review runtime module directory");
	assert.ok(manifest.files?.includes("runtime/"), "the published package must include generated JavaScript runtime modules");
	assert.match(verifier, /"lib\/native-review-cli\.ts"/, "package verification must require the native review adapter from the packaged runtime");
	assert.match(verifier, /"runtime\/native-review-cli\.mjs"/, "package verification must require the generated native review adapter");
	assert.match(verifier, /build-runtime-modules\.mjs.*--check/s, "package verification must reject generated-runtime drift");
	assert.match(verifier, /"tests\/fixtures\/native-review-cli\/v2\.1\.3\/start\.json"/, "package verification must retain the pinned native decoder fixture");
	assert.match(
		readFileSync(join(PACKAGE_ROOT, "extensions", "gentle-ai.ts"), "utf8"),
		/createNativeReviewCli\(\)/,
		"the production extension must construct its native client from the packaged runtime module",
	);
});

test("double-click installers are attached to the release only after the verified publication", () => {
	const workflow = readFileSync(join(PACKAGE_ROOT, ".github", "workflows", "publish.yml"), "utf8");
	const job = workflow.match(/^ {2}installers:\n([\s\S]*?)(?=^ {2}[A-Za-z0-9_-]+:\n|(?![\s\S]))/m)?.[1];
	assert.ok(job, "publish.yml has an installers job");
	assert.match(job, /^ {4}needs: publish$/m, "installers wait for the verified npm publication");
	assert.match(job, /^ {4}if: github\.repository == 'Gentleman-Programming\/gentle-shell'$/m);
	assert.match(job, /^ {6}contents: write$/m, "only this job may write the release");
	assert.match(job, /ref: \$\{\{ github\.sha \}\}/, "the installers come from the verified release commit");
	assert.match(job, /persist-credentials: false/);
	assert.match(job, /node scripts\/build-installer-bundles\.mjs --out "\$\{RUNNER_TEMP\}\/installers"/);
	assert.match(job, /RELEASE_TAG: \$\{\{ needs\.publish\.outputs\.tag \}\}/, "the tag the publish job verified, not the raw input");
	assert.match(job, /package-manager-cache: false/);
	assert.match(workflow, /^ {4}outputs:\n {6}tag: \$\{\{ steps\.release\.outputs\.tag \}\}$/m, "publish exports its verified tag");
	assert.match(job, /gh release upload "\$\{RELEASE_TAG\}" "\$\{RUNNER_TEMP\}"\/installers\/\* --repo "\$\{GITHUB_REPOSITORY\}" --clobber/);
	const publish = workflow.match(/^ {2}publish:\n([\s\S]*?)(?=^ {2}installers:\n)/m)?.[1];
	assert.ok(publish);
	assert.doesNotMatch(publish, /contents: write/, "the npm publication job keeps read-only contents");
});

test("npm publication is bound to the exact package tag and triggering commit", () => {
	const workflow = readFileSync(join(PACKAGE_ROOT, ".github", "workflows", "publish.yml"), "utf8");
	const packageJson = readPackageJson();
	const dispatchBlock = workflow.match(
		/^ {2}workflow_dispatch:\n([\s\S]*?)^\npermissions:/m,
	)?.[1];
	assert.ok(dispatchBlock);
	const inputNames = [
		...dispatchBlock.matchAll(/^ {6}([A-Za-z0-9_-]+):$/gm),
	].map((match) => match[1]);

	assert.match(workflow, /on:\n\s+workflow_dispatch:\s*\n/);
	assert.deepEqual(inputNames, ["tag"], "the trusted workflow must expose exactly one caller input");
	assert.match(workflow, /inputs:\n\s+tag:/, "the trusted main workflow must accept only the release tag");
	assert.match(workflow, /RELEASE_TAG: \$\{\{ inputs\.tag \}\}/);
	assert.doesNotMatch(workflow, /checkout-ref|dist-tag.*inputs|inputs\.(?!tag)/, "the release workflow must not accept checkout or dist-tag inputs");
	assert.match(workflow, /ref: \$\{\{ github\.sha \}\}/, "checkout must use the immutable event SHA");
	assert.match(workflow, /persist-credentials: false/, "the release checkout must not retain GitHub credentials");
	assert.match(workflow, /DEFAULT_BRANCH: \$\{\{ github\.event\.repository\.default_branch \}\}/);
	assert.match(workflow, /\$\{DEFAULT_BRANCH\}" != "main"/);
	assert.match(workflow, /\$\{GITHUB_REF\}" != "refs\/heads\/main"/);
	assert.match(workflow, /\$\{GITHUB_REF_TYPE\}" != "branch"/);
	assert.match(workflow, /Release tag is not exact vSemVer/);
	assert.match(workflow, /git ls-remote origin[\s\S]*"refs\/heads\/main"[\s\S]*"refs\/tags\/\$\{tag\}"/);
	assert.match(workflow, /git fetch --atomic --no-tags origin/);
	assert.match(workflow, /refs\/heads\/main:refs\/remotes\/origin\/release-main/);
	assert.match(workflow, /refs\/tags\/\$\{tag\}:refs\/release-verification\/tag/);
	assert.match(workflow, /git cat-file -t refs\/release-verification\/tag/);
	assert.match(workflow, /git checkout --detach "\$\{tag_commit\}"/);
	assert.match(workflow, /git rev-parse "\$\{GITHUB_SHA\}\^\{commit\}"/);
	assert.match(workflow, /git rev-parse ['"]HEAD\^\{commit\}['"]/);
	assert.match(workflow, /Reverify protected release authority and publish/);
	assert.match(workflow, /Release authority changed after verification/);
	assert.match(workflow, /id-token: write/, "trusted publishing requires OIDC");
	assert.match(workflow, /node-version: "24"/, "trusted publishing must use a supported Node.js version");
	assert.match(workflow, /const minimum = \[11, 5, 1\]/, "trusted publishing must reject npm versions below 11.5.1");
	assert.match(workflow, /packageJson\.repository\?\.type !== expectedRepository\.type/);
	assert.match(workflow, /packageJson\.repository\?\.url !== expectedRepository\.url/);
	assert.deepEqual(
		packageJson.repository,
		{
			type: "git",
			url: "git+https://github.com/Gentleman-Programming/gentle-shell.git",
		},
		"trusted publishing requires the exact case-sensitive npm repository identity",
	);
	assert.match(workflow, /npm publish --provenance --access public/);
	assert.doesNotMatch(workflow, /pnpm publish|--no-git-checks|NODE_AUTH_TOKEN/);
});

test("Pi delivery relay is absent from the packaged extension", () => {
	const extension = readFileSync(join(PACKAGE_ROOT, "extensions", "gentle-ai.ts"), "utf8");

	assert.doesNotMatch(extension, /review-publication-gate/);
});

test("generated runtime modules and packed-package checks are deterministic", () => {
	const packageJson = readPackageJson();
	const generator = readFileSync(join(PACKAGE_ROOT, "scripts", "build-runtime-modules.mjs"), "utf8");
	const packedRunner = readFileSync(join(PACKAGE_ROOT, "scripts", "test-packed-runner.mjs"), "utf8");
	const ci = readFileSync(join(PACKAGE_ROOT, ".github", "workflows", "ci.yml"), "utf8");
	assert.equal(packageJson.scripts?.["build:runtime-modules"], "node scripts/build-runtime-modules.mjs --write");
	assert.equal(packageJson.scripts?.["check:runtime-modules"], "node scripts/build-runtime-modules.mjs --check");
	assert.equal(packageJson.scripts?.["test:packed-package"], "node scripts/test-packed-runner.mjs");
	assert.match(packageJson.scripts?.prepublishOnly ?? "", /pnpm run test:packed-package/);
	assert.match(ci, /pnpm run check:runtime-modules/);
	assert.match(ci, /pnpm run test:packed-package/);
	assert.match(generator, /Generated by scripts\/build-runtime-modules\.mjs/);
	const ordinaryPostinstall = readNamedFunction(packedRunner, "testHookedPackedRunner");
	assert.match(ordinaryPostinstall, /\["install"[^\]]*"--ignore-scripts=false"/s, "ordinary packed install must explicitly enable postinstall");
	assert.doesNotMatch(ordinaryPostinstall, /\["install"[^\]]*"--ignore-scripts"(?!\=false)/s);
	for (const name of [
		"testSdkLifecyclePackedSession",
		"testWindowsStartupTimingPackedHelper",
		"testWindowsStartupTimingEnvironmentExperiment",
		"testUnhookedPackedImports",
	]) {
		const isolatedInstall = readNamedFunction(packedRunner, name);
		assert.match(isolatedInstall, /\["install"[^\]]*"--ignore-scripts"(?!\=false)/s, `${name} must isolate installation scripts`);
		assert.doesNotMatch(isolatedInstall, /\["install"[^\]]*"--ignore-scripts=false"/s, `${name} must not enable postinstall`);
	}
	const windowsNpmInvocation = readNamedFunction(packedRunner, "windowsNpmInvocation");
	const runNpmWithEnv = readNamedFunction(packedRunner, "runNpmWithEnv");
	assert.match(windowsNpmInvocation, /execFileSync\("where\.exe", \["npm"\]/);
	assert.match(windowsNpmInvocation, /return \{ file: process\.execPath, prefix: \[installedCli\] \}/);
	assert.match(windowsNpmInvocation, /return \{ file: path, prefix: \[\] \}/);
	assert.match(windowsNpmInvocation, /could not resolve npm-cli\.js without a command shell/);
	assert.doesNotMatch(windowsNpmInvocation, /ComSpec|cmd\.exe/);
	assert.match(runNpmWithEnv, /execFileSync\(invocation\.file, \[\.\.\.invocation\.prefix, \.\.\.arguments_\]/);
	assert.match(runNpmWithEnv, /\.\.\.options, env/);
	assert.doesNotMatch(packedRunner, /shell\s*:\s*true/);
	assert.match(packedRunner, /review", "capabilities", "--contract", "gentle-ai\.review-integration\/v2"/);
	assert.doesNotMatch(packedRunner, /git-commit-transaction|transaction runner/i);
});

test("package manifest ships and runs the checked-in package-local Gentle AI installer", () => {
	const packageJson = readPackageJson();
	const verifier = readFileSync(join(PACKAGE_ROOT, "scripts", "verify-package-files.mjs"), "utf8");
	const reference = readFileSync(join(PACKAGE_ROOT, "docs", "readme-reference.md"), "utf8");

	assert.equal(packageJson.scripts?.postinstall, "node scripts/install-gentle-ai.mjs");
	assert.match(reference, /run `node scripts\/install-gentle-ai\.mjs`/, "missing-binary recovery documentation must use the package postinstall entrypoint");
	assert.match(reference, /installed `gentle-pi` package directory/, "recovery documentation must name the package working directory");
	assert.match(reference, /if `GENTLE_PI_SKIP_GENTLE_AI_INSTALL` is set, remove or unset it before/i, "recovery documentation must prevent the installer skip from repeating");
	assert.ok(packageJson.files?.includes("scripts/"));
	assert.match(verifier, /"scripts\/install-gentle-ai\.mjs"/);
	assert.match(verifier, /"scripts\/gentle-ai-installer\.mjs"/);
	assert.match(verifier, /"lib\/gentle-ai-binary\.ts"/);
});

test("package manifest installs pi-pretty through a wrapper without bundling native optional dependencies", () => {
	const packageJson = readPackageJson();

	assert.equal(
		packageJson.dependencies?.["@heyhuynhgiabuu/pi-pretty"],
		"0.6.27",
		"gentle-pi must install the tested pi-pretty version containing the model-visible result integrity fix",
	);
	assert.ok(
		packageJson.pi?.extensions?.includes("./extensions"),
		"gentle-pi must load packaged extension wrappers",
	);
	assert.ok(
		!packageJson.pi?.extensions?.includes(
			"./node_modules/@heyhuynhgiabuu/pi-pretty/dist/index.js",
		),
		"gentle-pi must not reference pnpm-unportable nested node_modules paths",
	);
	const piPrettyWrapperPath = join(PACKAGE_ROOT, "extensions", "pi-pretty.ts");
	assert.ok(
		existsSync(piPrettyWrapperPath),
		"gentle-pi must expose pi-pretty through a packaged wrapper extension",
	);
	const piPrettyWrapper = readFileSync(piPrettyWrapperPath, "utf8");
	assert.match(
		piPrettyWrapper,
		/import\("@heyhuynhgiabuu\/pi-pretty"\)/,
		"the wrapper must use the compiled-runtime-safe ESM loader",
	);
	assert.doesNotMatch(
		piPrettyWrapper,
		/requireFromRealPackage\("@heyhuynhgiabuu\/pi-pretty"\)/,
		"the wrapper must not resolve the pi-pretty package root through createRequire",
	);
	assert.ok(
		existsSync(join(PACKAGE_ROOT, "extensions", "quiet-tools.ts")),
		"gentle-pi must expose quiet built-in tool rendering through a packaged extension",
	);
	assert.ok(
		!packageJson.bundledDependencies?.includes("@heyhuynhgiabuu/pi-pretty"),
		"pi-pretty must not be bundled because its native optional dependencies are platform-specific",
	);
	assert.ok(
		!packageJson.bundleDependencies?.includes("@heyhuynhgiabuu/pi-pretty"),
		"pi-pretty must not be bundled because its native optional dependencies are platform-specific",
	);
});

test("package verification binds the published Gentle AI v5.4.0 runtime pin", () => {
	const installer = readFileSync(join(PACKAGE_ROOT, "scripts", "gentle-ai-installer.mjs"), "utf8");
	const binary = readFileSync(join(PACKAGE_ROOT, "lib", "gentle-ai-binary.ts"), "utf8");
	const verifier = readFileSync(join(PACKAGE_ROOT, "scripts", "verify-package-files.mjs"), "utf8");

	assert.match(installer, /INSTALLER_VERSION = "5\.4\.0"/);
	assert.match(installer, /GENTLE_AI_WINDOWS_SOURCE_PACKAGE.*GENTLE_AI_WINDOWS_SOURCE_MODULE/);
	assert.match(installer, /GENTLE_AI_WINDOWS_SOURCE_MODULE_CHECKSUM = "h1:WS0a7p6cwFYa4tqWWDNUeHB9ISHNW2vsGc83et6Yr\/4="/);
	assert.match(installer, /GOTOOLCHAIN: "local"/);
	assert.match(installer, /GOSUMDB: "sum\.golang\.org"/);
	assert.match(binary, /GENTLE_AI_VERSION = INSTALLER_VERSION/);
	assert.match(binary, /GO_SUMDB_SOURCE_BUILD/);
	assert.match(binary, /GENTLE_AI_WINDOWS_SOURCE_MODULE_CHECKSUM/);
	assert.match(verifier, /v\$\{INSTALLER_VERSION\} runtime pin/);
});


function readAgentFrontmatter(file: string): string {
	const source = readFileSync(file, "utf8");
	const match = source.match(/^---\n([\s\S]*?)\n---/);
	assert.ok(match, `${file} must have frontmatter`);
	return match[1];
}

function readAgentDefinition(file: string): {
	name: string;
	source: string;
	tools: string[];
} {
	const source = readFileSync(file, "utf8");
	const frontmatter = readAgentFrontmatter(file);
	const name = frontmatter.match(/^name:\s*(\S+)$/m)?.[1];
	assert.ok(name, `${file} must declare a frontmatter name`);
	const toolsBlock = frontmatter.match(
		/^tools:\n(?: {2}- "\*": false\n)?((?: {2}- [\w-]+\n?)+)/m,
	)?.[1];
	assert.ok(toolsBlock, `${file} must declare a YAML tool list`);
	const tools = [...toolsBlock.matchAll(/^ {2}- ([\w-]+)$/gm)].map(
		(match) => match[1],
	);

	return { name, source, tools };
}

function readTextContract(source: string, heading: string): string {
	const escapedHeading = heading.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const match = source.match(
		new RegExp(`^## ${escapedHeading}\\n[\\s\\S]*?\\n\\x60\\x60\\x60text\\n([\\s\\S]*?)\\n\\x60\\x60\\x60`, "m"),
	);
	assert.ok(match, `${heading} must include a text contract block`);
	return match[1];
}

function contractFields(contract: string, indentation = 0): string[] {
	const prefix = " ".repeat(indentation);
	return contract
		.split("\n")
		.flatMap((line) => {
			const match = line.match(new RegExp(`^${prefix}([a-z_]+):`));
			return match ? [match[1]] : [];
		});
}

function nestedContractFields(contract: string, parent: string): string[] {
	const lines = contract.split("\n");
	const parentIndexes = lines.flatMap((line, index) =>
		line.startsWith(`${parent}:`) ? [index] : [],
	);
	assert.equal(parentIndexes.length, 1, `${parent} must appear exactly once at top level`);

	const tail = lines.slice(parentIndexes[0] + 1);
	const relativeEnd = tail.findIndex((line) => /^\S/.test(line));
	const nestedBlock = relativeEnd === -1 ? tail : tail.slice(0, relativeEnd);

	return contractFields(nestedBlock.join("\n"), 2);
}

function readNamedFunction(source: string, name: string): string {
	const fileName = "test-packed-runner.mjs";
	const options: ts.CompilerOptions = {
		allowJs: true,
		noLib: true,
		noResolve: true,
		target: ts.ScriptTarget.Latest,
	};
	const host = ts.createCompilerHost(options, true);
	host.getSourceFile = (requested, languageVersion) =>
		requested === fileName
			? ts.createSourceFile(requested, source, languageVersion, true, ts.ScriptKind.JS)
			: undefined;
	host.fileExists = (requested) => requested === fileName;
	host.readFile = (requested) => requested === fileName ? source : undefined;
	host.getCurrentDirectory = () => ".";
	host.writeFile = () => {};
	const program = ts.createProgram([fileName], options, host);
	const sourceFile = program.getSourceFile(fileName);
	assert.ok(sourceFile, "packed runner source must be available to the in-memory compiler host");
	assert.equal(program.getSyntacticDiagnostics(sourceFile).length, 0, "packed runner source must have no syntactic diagnostics");
	const declarations = sourceFile.statements.filter(
		(statement): statement is ts.FunctionDeclaration =>
			ts.isFunctionDeclaration(statement) && statement.name?.text === name,
	);
	assert.equal(declarations.length, 1, `packed runner must define exactly one top-level ${name}`);
	const declaration = declarations[0];
	assert.ok(declaration.body, `${name} must have a complete function body`);
	assert.ok(declaration.body.end > declaration.body.pos, `${name} must have a non-empty function body`);
	return source.slice(declaration.getStart(sourceFile), declaration.end);
}

test("readNamedFunction fails closed for missing, duplicate, and incomplete declarations", () => {
	assert.equal(readNamedFunction("function target() { return 1; }\nfunction neighbor() { return 2; }\n", "target"), "function target() { return 1; }");
	assert.throws(() => readNamedFunction("const target = () => {};\n", "target"), /exactly one top-level target/);
	assert.throws(() => readNamedFunction("function target() {}\nfunction target() {}\n", "target"), /exactly one top-level target/);
	assert.throws(() => readNamedFunction("function target() {\n", "target"), /packed runner source must have no syntactic diagnostics/);
	assert.throws(() => readNamedFunction("function target() {}\nfunction neighbor( {}\n", "target"), /packed runner source must have no syntactic diagnostics/);
});

function readMarkdownSection(source: string, heading: string): string {
	const lines = source.split(/\r?\n/);
	const matches = lines.flatMap((line, index) => {
		const match = line.match(/^(#{1,6})\s+(.+?)\s*$/);
		return match?.[2] === heading
			? [{ index, level: match[1].length }]
			: [];
	});
	assert.equal(matches.length, 1, `Markdown must contain exactly one ${heading} section`);

	const [{ index: start, level }] = matches;
	const relativeEnd = lines.slice(start + 1).findIndex((line) => {
		const match = line.match(/^(#{1,6})\s+/);
		return match !== null && match[1].length <= level;
	});
	const end = relativeEnd === -1 ? lines.length : start + 1 + relativeEnd;

	return lines.slice(start + 1, end).join("\n").trim();
}

function assertWorkerFallbackRouting(section: string, sectionName: string): void {
	const boundedWriterPolicy = section.match(
		/For a large task's bounded writes,[\s\S]*?(?=\n\n|\n\s*\d+\.|$)/,
	)?.[0];
	assert.ok(boundedWriterPolicy, `${sectionName} must define bounded writer routing`);

	const preferred = boundedWriterPolicy.indexOf("`gentle-ai-worker`");
	const configuredFallback = boundedWriterPolicy.indexOf("user-configured `worker`");
	const nativeFallback = boundedWriterPolicy.indexOf("native `Agent`");

	assert.ok(preferred >= 0, `${sectionName} must reference exact gentle-ai-worker name`);
	assert.ok(
		configuredFallback > preferred,
		`${sectionName} must prefer the package-owned worker before a user-configured worker`,
	);
	assert.ok(
		nativeFallback > configuredFallback,
		`${sectionName} must place native Agent after both named worker definitions`,
	);
	assert.match(
		boundedWriterPolicy,
		/If neither (?:worker )?definition exists[^.]*native `Agent`[^.]*even when `subagent_\*` tools are available\./,
		`${sectionName} must choose native Agent when neither worker definition exists`,
	);
	assert.match(
		section,
		/If no delegation mechanism is available, stop/,
		`${sectionName} must stop when delegation is impossible`,
	);
}

test("Markdown section extraction isolates policy text from sibling sections", () => {
	const markdown = [
		"# Agent",
		"## Context contract",
		"context-only policy",
		"### Context detail",
		"nested context policy",
		"## Tool safety",
		"tool-only policy",
	].join("\n");

	const context = readMarkdownSection(markdown, "Context contract");

	assert.match(context, /context-only policy/);
	assert.match(context, /nested context policy/);
	assert.doesNotMatch(context, /tool-only policy/);
});

test("packaged agents use YAML list syntax for tool allowlists", () => {
	const agentsDir = join(PACKAGE_ROOT, "assets", "agents");
	const agentFiles = readdirSync(agentsDir).flatMap((entry) =>
		entry.endsWith(".md") ? [join(agentsDir, entry)] : [],
	);

	assert.ok(agentFiles.length > 0, "gentle-pi must ship packaged agents");

	for (const file of agentFiles) {
		const frontmatter = readAgentFrontmatter(file);
		assert.doesNotMatch(
			frontmatter,
			/^tools:\s*[^\n,]+(?:,\s*[^\n,]+)+$/m,
			`${file} must not use comma-separated inline tools; the agent runtime expects a YAML list`,
		);
		assert.match(
			frontmatter,
			/^tools:\n(?: {2}- "\*": false\n)?(?: {2}- [\w-]+\n?)+/m,
			`${file} must declare tools as a YAML list`,
		);
	}
});

// The Pi child-session tool registry exposes `find` for filesystem discovery
// and has no `glob` or `webfetch` builtin (see tests/runtime-harness.mjs and
// the working builtin `reviewer` canary in issue #62). A packaged agent that
// declares a name the runtime cannot resolve does not fail loudly: the SDK
// silently drops it and the child starts with a reduced allowlist, so the
// agent reports itself blocked instead of naming the missing tool.
const UNSUPPORTED_CHILD_SESSION_TOOLS = ["glob", "webfetch"];

test("packaged agents declare only tool names a Pi child session can resolve", () => {
	const agentsDir = join(PACKAGE_ROOT, "assets", "agents");
	const agentFiles = readdirSync(agentsDir).flatMap((entry) =>
		entry.endsWith(".md") ? [join(agentsDir, entry)] : [],
	);

	assert.ok(agentFiles.length > 0, "gentle-pi must ship packaged agents");

	for (const file of agentFiles) {
		const { tools } = readAgentDefinition(file);
		for (const unsupported of UNSUPPORTED_CHILD_SESSION_TOOLS) {
			assert.ok(
				!tools.includes(unsupported),
				`${file} declares ${unsupported}, which no Pi child session exposes; use find for discovery`,
			);
		}
	}
});

// The tool-allowlist marker that denies everything else. An allowlist already
// denies unlisted tools, so the runtime tolerates this entry by design: it is
// not a tool name and Pi drops it from --tools.
const DENY_ALL_TOOLS_MARKER = '"*": false';

// gentle-shell#62: the declared YAML list once collapsed into one malformed
// token on its way to the child, which then started without its filesystem
// tools. This walks the real path every packaged agent takes at runtime:
// install into an agent home, then discover and parse with the agent runtime,
// and compares what the runtime yields against what the file declares.
test("packaged agents reach the agent runtime with their declared tool allowlists", () => {
	const agentsDir = join(PACKAGE_ROOT, "assets", "agents");
	const agentFiles = readdirSync(agentsDir).flatMap((entry) =>
		entry.endsWith(".md") ? [join(agentsDir, entry)] : [],
	);
	assert.ok(agentFiles.length > 0, "gentle-pi must ship packaged agents");

	withIsolatedAssetHome((agentHome) => {
		installPackageAssets(agentHome, false);
		const empty = mkdtempSync(join(tmpdir(), "gentle-agent-roots-"));
		try {
			const { agents, errors } = discoverAgents({ cwd: empty, home: empty, agentHome });
			assert.deepEqual(errors, [], "every packaged agent must parse through the agent runtime");
			for (const file of agentFiles) {
				const { name, tools: declared } = readAgentDefinition(file);
				const agent = agents.find((candidate) => candidate.name === name);
				assert.ok(agent, `${file} must be discovered by the agent runtime after installation`);
				assert.deepEqual(
					agent.tools.filter((tool) => tool !== DENY_ALL_TOOLS_MARKER),
					declared,
					`${file} must reach the runtime with exactly its declared tool allowlist`,
				);
				assert.ok(agent.tools.includes("read"), `${file} must keep read so the child can inspect files`);
			}
		} finally {
			rmSync(empty, { recursive: true, force: true });
		}
	});
});

function withIsolatedAssetHome(run: (agentHome: string) => void): void {
	const temporary = mkdtempSync(join(tmpdir(), "gentle-asset-owners-"));
	const previous = process.env.GENTLE_PI_AGENT_HOME;
	try {
		process.env.GENTLE_PI_AGENT_HOME = temporary;
		run(temporary);
	} finally {
		if (previous === undefined) delete process.env.GENTLE_PI_AGENT_HOME;
		else process.env.GENTLE_PI_AGENT_HOME = previous;
		rmSync(temporary, { recursive: true, force: true });
	}
}

function installedAssetManifest(agentHome: string): ManagedAssetsManifest {
	return JSON.parse(readFileSync(join(agentHome, "gentle-ai", "managed-assets.json"), "utf8"));
}

test("ODD delegation assets retain applicable test-first checks and independent review boundaries without SDD routing", () => {
	const support = readFileSync(join(PACKAGE_ROOT, "assets/support/strict-tdd.md"), "utf8");
	const explorer = readFileSync(join(PACKAGE_ROOT, "assets/agents/gentle-ai-explore.md"), "utf8");
	const verifier = readFileSync(join(PACKAGE_ROOT, "assets/agents/gentle-ai-verify.md"), "utf8");
	const worker = readFileSync(join(PACKAGE_ROOT, "assets/agents/gentle-ai-worker.md"), "utf8");
	for (const source of [support, explorer, verifier, worker]) {
		assert.doesNotMatch(source, /openspec\/config\.yaml|sdd-init|SDD phase protocols|generic non-SDD|sdd-verify|sdd\/\{project\}/i);
	}
	assert.match(support, /RED[\s\S]*GREEN[\s\S]*REFACTOR/);
	assert.match(support, /behavior changes with applicable runnable deterministic tests and a clear expected outcome/i);
	assert.match(support, /A test file merely existing is not proof of applicability or RED/i);
	assert.match(support, /no meaningful RED[\s\S]*proportionate ordinary functional or structural verification/i);
	assert.match(support, /Use only exact commands authorized by the parent/i);
	assert.match(explorer, /read-only explorer for generic ODD work/);
	assert.match(verifier, /read-only technical verifier for generic ODD work/);
	assert.match(worker, /allowed edit surfaces/i);
	assert.match(worker, /work-unit commit/i);
	assert.match(worker, /review lifecycle.*parent/i);
});

// gentle-shell#4049 reworded the verifier's recheck rule after v5.4.0; undo it to rebuild the bodies pinned below.
const beforeProgressCorrections = (verifier: string) => verifier.replace(
	"correcting and rechecking while there is progress. On a recheck, verify only the reported blockers, their direct regressions and, when the parent names a class, every other case of it; never",
	"with one correction batch and one recheck limited to the reported blockers, and a second correction only when the recheck shows the same blocker still failing, never for a new finding. On a recheck, verify only those blockers and their direct regressions; never",
);

test("two forced verifier refreshes preserve v5.4.0 tool restrictions and overlay precedence", () => {
	withIsolatedAssetHome(agentHome => {
		const key = "agents/gentle-ai-verify.md";
		const path = join(agentHome, key);
		const current = readFileSync(join(PACKAGE_ROOT, "assets", key), "utf8");
		const previous = beforeProgressCorrections(current).replace(/^If Playwright MCP is not available to this agent, .+\n\n/m, "");
		assert.equal(sha256(previous), "08f26b9e6050294ed84f12fd8c264972ed041c80ac77ec3eefd9491af700ab8f");
		installPackageAssets(agentHome, false, ["delegation"]);
		const manifest = installedAssetManifest(agentHome);
		manifest.assets[key] = sha256(previous);
		writeFileSync(join(agentHome, "gentle-ai", "managed-assets.json"), JSON.stringify(manifest));
		writeFileSync(path, previous.replace("  - bash\n", ""));
		const overlayPath = join(agentHome, "gentle-ai", "tools.json");
		const overlay = JSON.stringify({ "gentle-ai-verify": { remove: ["grep"], add: ["custom_probe"] } });
		writeFileSync(overlayPath, overlay);
		const effective = () => {
			const { agents, errors } = discoverAgents({
				cwd: agentHome, home: agentHome, agentHome, configHome: join(agentHome, "gentle-ai"),
			});
			assert.deepEqual(errors, []);
			return agents.find(agent => agent.name === "gentle-ai-verify")!.tools;
		};
		const before = effective();
		assert.ok(!before.includes("bash") && !before.includes("grep") && before.includes("custom_probe"));
		const snapshots = [1, 2].map(() => {
			installPackageAssets(agentHome, true, ["delegation"]);
			return { content: readFileSync(path, "utf8"), tools: effective(), overlay: readFileSync(overlayPath, "utf8") };
		});
		assert.deepEqual(snapshots[1], snapshots[0]);
		assert.equal(snapshots[0].overlay, overlay);
		assert.equal(agentBody(snapshots[0].content), agentBody(current));
		assert.deepEqual(snapshots[0].tools, before);
	});
});

const workerKey = "agents/gentle-ai-worker.md";
const oldWorker = readFileSync(join(PACKAGE_ROOT, "tests/fixtures/agent-assets/gentle-ai-worker.strict-tdd-era.md"), "utf8");

function localWorkerTools(home: string) {
	return discoverAgents({ cwd: home, home, agentHome: home, configHome: join(home, "gentle-ai") })
		.agents.find(agent => agent.name === "gentle-ai-worker")!.tools;
}

test("stale routing cannot replace a completed quarantine", () => {
	withIsolatedAssetHome(home => {
		installPackageAssets(home, false, ["delegation"]);
		const path = join(home, workerKey);
		const original = oldWorker.replace("  - read", "  - read\n  - mcp");
		writeFileSync(path, original);
		const next = original.replace("name:", "model: openai/test\nname:");
		installPackageAssets(home, true, ["delegation"]);
		const refreshed = readFileSync(path, "utf8");
		assert.match(refreshed, /# Quarantined MCP selectors: mcp/);
		assert.throws(() => updatePackageManagedSddAgentOwnership(path, original, next), /changed.*retry/i);
		assert.equal(readFileSync(path, "utf8"), refreshed);
		applyModelConfig(home, { "gentle-ai-worker": { model: "openai/test" } });
		const routed = readFileSync(path, "utf8");
		assert.match(routed, /model: openai\/test/);
		assert.match(routed, /# Quarantined MCP selectors: mcp/);
		assert.equal(agentBody(routed), agentBody(refreshed));
		assert.deepEqual(localWorkerTools(home), ["read", "grep", "find", "edit", "write", "bash", "mem_save"]);
	});
});

for (const tools of [' ["read"] ', "\n  - 'read'  ", ' [ "read", "mcp" ] ']) {
	test(`quoted tool IDs refresh without widening access: ${JSON.stringify(tools)}`, () => {
		withIsolatedAssetHome(home => {
			installPackageAssets(home, false, ["delegation"]);
			const path = join(home, workerKey);
			writeFileSync(path, oldWorker.replace(/\ntools:\n(?:  - .*\n)+/, "\ntools:" + tools + "\n"));
			const body = agentBody(readFileSync(join(PACKAGE_ROOT, "assets", workerKey), "utf8"));
			for (let pass = 0; pass < 2; pass++) {
				installPackageAssets(home, true, ["delegation"]);
				assert.ok(agentBody(readFileSync(path, "utf8")) === body);
				assert.deepEqual(localWorkerTools(home), ["read"]);
			}
		});
	});
}

test("local refresh retains exact MCP IDs but quarantines namespaces and resources", () => {
	withIsolatedAssetHome(home => {
		installPackageAssets(home, false, ["delegation"]);
		const path = join(home, workerKey);
		const exact = ["mcp__docs__read", "mcp__" + "a".repeat(50) + "_0123abcd"];
		const held = ["mcp", "mcp__docs", "list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"];
		writeFileSync(path, oldWorker.replace(/\ntools:\n(?:  - .*\n)+/, "\ntools: " + [...exact, ...held].join(", ") + "\n"));
		for (let pass = 0; pass < 2; pass++) {
			installPackageAssets(home, true, ["delegation"]);
			assert.deepEqual(localWorkerTools(home), exact);
			assert.ok(readFileSync(path, "utf8").includes("# Quarantined MCP selectors: " + held.join(", ")));
		}
	});
});

test("manifest symlinks survive refresh and broken links block writes", t => {
	withIsolatedAssetHome(home => {
		installPackageAssets(home, false, ["delegation"]);
		const path = join(home, "gentle-ai", "managed-assets.json");
		const target = join(home, "ownership.json");
		renameSync(path, target);
		try { symlinkSync(target, path, "file"); } catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
			t.skip("file symlink privilege unavailable");
			return;
		}
		assert.ok(installPackageAssets(home, true, ["review"]).agents > 0);
		assert.ok(lstatSync(path).isSymbolicLink());
		assert.ok(JSON.parse(readFileSync(target, "utf8")).assets["agents/review-risk.md"]);
		rmSync(target);
		assert.equal(installPackageAssets(home, true, ["review"]).blocked, true);
		assert.ok(lstatSync(path).isSymbolicLink());
		assert.ok(!existsSync(target));
	});
});

test("a v0.13 delegation worker without a manifest is adopted by its legacy hash", () => {
	withIsolatedAssetHome(home => {
		const path = join(home, workerKey);
		mkdirSync(dirname(path));
		const legacy = readFileSync(join(PACKAGE_ROOT, "tests/fixtures/v0.13/assets", workerKey), "utf8");
		assert.equal(sha256(legacy), JSON.parse(readFileSync(V013_MANAGED_ASSETS, "utf8")).assets[workerKey]);
		writeFileSync(path, legacy);
		assert.equal(existsSync(join(home, "gentle-ai", "managed-assets.json")), false);
		const current = readFileSync(join(PACKAGE_ROOT, "assets", workerKey), "utf8");
		assert.notEqual(legacy, current);
		for (let pass = 0; pass < 2; pass++) {
			installPackageAssets(home, true, ["delegation"]);
			assert.equal(readFileSync(path, "utf8"), current);
			assert.equal(installedAssetManifest(home).assets[workerKey], sha256(current));
		}
	});
});

test("intact managed worker receives new package tools and remains managed", () => {
	withIsolatedAssetHome(home => {
		installPackageAssets(home, false, ["delegation"]);
		writeFileSync(join(home, workerKey), oldWorker);
		const manifest = installedAssetManifest(home);
		manifest.assets[workerKey] = sha256(oldWorker);
		writeFileSync(join(home, "gentle-ai", "managed-assets.json"), JSON.stringify(manifest));
		assert.ok(!localWorkerTools(home).includes("codemode"));
		for (let i = 0; i < 2; i++) {
			installPackageAssets(home, true, ["delegation"]);
			assert.ok(localWorkerTools(home).includes("codemode"));
			assert.equal(installedAssetManifest(home).assets[workerKey], sha256(readFileSync(join(PACKAGE_ROOT, "assets", workerKey), "utf8")));
		}
	});
});

for (const invalid of ["{", '{"schemaVersion":1,"assets":{"agents/gentle-ai-worker.md":false}}', "directory"]) {
	test(`invalid ownership manifest blocks refresh until explicit repair: ${invalid}`, () => {
		withIsolatedAssetHome(home => {
			installPackageAssets(home, false, ["delegation"]);
			const manifest = join(home, "gentle-ai", "managed-assets.json");
			const path = join(home, workerKey);
			writeFileSync(path, oldWorker);
			rmSync(manifest);
			if (invalid === "directory") mkdirSync(manifest);
			else writeFileSync(manifest, invalid);
			const result = installPackageAssets(home, true, ["delegation"]);
			assert.match(result.warnings?.join(" ") ?? "", /managed-assets.json.*repair/i);
			assert.equal(readFileSync(path, "utf8"), oldWorker);
			if (invalid !== "directory") assert.equal(readFileSync(manifest, "utf8"), invalid);
			rmSync(manifest, { recursive: true });
			installPackageAssets(home, true, ["delegation"]);
			assert.ok(!localWorkerTools(home).includes("codemode"));
			assert.notEqual(agentBody(readFileSync(path, "utf8")), agentBody(oldWorker));
		});
	});
}

for (const [tools, expected] of [
	["read, custom_probe", ["read", "custom_probe"]],
	["[]", [DENY_ALL_TOOLS_MARKER]],
	["mcp", [DENY_ALL_TOOLS_MARKER]],
] as const) {
	test(`unowned worker refresh never defaults or widens: ${tools}`, () => {
		withIsolatedAssetHome(home => {
			installPackageAssets(home, false, ["delegation"]);
			rmSync(join(home, "gentle-ai", "managed-assets.json"));
			const path = join(home, workerKey);
			writeFileSync(path, oldWorker.replace(/\ntools:\n(?:  - .*\n)+/, `\ntools: ${tools}\n`));
			const first = installPackageAssets(home, true, ["delegation"]);
			assert.match(first.warnings?.join(" ") ?? "", /gentle-ai-worker/);
			assert.deepEqual(localWorkerTools(home), expected);
			const restricted = readFileSync(path, "utf8");
			assert.equal(agentBody(restricted), agentBody(readFileSync(join(PACKAGE_ROOT, "assets", workerKey), "utf8")));
			installPackageAssets(home, true, ["delegation"]);
			assert.equal(readFileSync(path, "utf8"), restricted);
			assert.equal(installedAssetManifest(home).assets[workerKey], undefined);
			if (tools === "read, custom_probe") {
				writeFileSync(join(home, "gentle-ai", "tools.json"), JSON.stringify({
					"gentle-ai-worker": { remove: expected },
				}));
				assert.deepEqual(localWorkerTools(home), [DENY_ALL_TOOLS_MARKER]);
			}
		});
	});
}

test("a restricted worker stays local across another body update even if its hash was recorded", () => {
	withIsolatedAssetHome(home => {
		installPackageAssets(home, false, ["delegation"]);
		const path = join(home, workerKey);
		writeFileSync(path, oldWorker.replace("  - bash\n", ""));
		installPackageAssets(home, true, ["delegation"]);
		const first = readFileSync(path, "utf8");
		const older = first.slice(0, -agentBody(first).length) + agentBody(oldWorker);
		writeFileSync(path, older);
		const manifest = installedAssetManifest(home);
		manifest.assets[workerKey] = sha256(older);
		writeFileSync(join(home, "gentle-ai", "managed-assets.json"), JSON.stringify(manifest));
		installPackageAssets(home, true, ["delegation"]);
		assert.equal(readFileSync(path, "utf8"), first);
		assert.equal(installedAssetManifest(home).assets[workerKey], undefined);
	});
});

test("unpublished verifier edits are not adopted; intact tracked branch installs still upgrade", () => {
	withIsolatedAssetHome(home => {
		installPackageAssets(home, false, ["delegation"]);
		const key = "agents/gentle-ai-verify.md";
		const path = join(home, key);
		const packaged = readFileSync(path, "utf8");
		const interim = beforeProgressCorrections(packaged).replace("Do not claim full verification if a required browser check was omitted. Never change permissions", "Never claim full verification or change permissions");
		assert.equal(sha256(agentBody(interim)), "24733260b9a101341dc96e630742853b7eb2425a47c8926a319e4f3b88eec645");
		const manifest = installedAssetManifest(home);
		manifest.assets[key] = sha256(interim);
		writeFileSync(join(home, "gentle-ai", "managed-assets.json"), JSON.stringify(manifest));
		writeFileSync(path, interim);
		installPackageAssets(home, true, ["delegation"]);
		assert.equal(readFileSync(path, "utf8"), packaged);
		const edited = interim.replace("  - bash\n", "");
		writeFileSync(path, edited);
		installPackageAssets(home, true, ["delegation"]);
		assert.equal(readFileSync(path, "utf8"), edited);
		assert.equal(installedAssetManifest(home).assets[key], undefined);
	});
});

for (const field of ["tools: read\ntools:", "tools:\n  - read\n  # split list\n  - mcp"]) {
	test(`ambiguous tools stay byte-identical with an actionable notice: ${field.split("\n")[0]}`, () => {
		withIsolatedAssetHome(home => {
			installPackageAssets(home, false, ["delegation"]);
			const path = join(home, workerKey);
			const ambiguous = oldWorker.replace("tools:", field);
			writeFileSync(path, ambiguous);
			const result = installPackageAssets(home, true, ["delegation"]);
			assert.equal(readFileSync(path, "utf8"), ambiguous);
			assert.match(result.warnings?.join(" ") ?? "", /gentle-ai-worker.*review the frontmatter/i);
		});
	});
}

// A package agent whose frontmatter another tool rewrote (inline tools, model
// routing) once fell out of the manifest and froze on an outdated contract,
// such as the retired Strict TDD mode prompt.
test("forced refresh updates a frozen package agent with a shipped body and keeps its routing", () => {
	withIsolatedAssetHome((agentHome) => {
		const key = "agents/gentle-ai-worker.md";
		const installedPath = join(agentHome, key);
		const packaged = readFileSync(join(PACKAGE_ROOT, "assets", key), "utf8");
		const stale = readFileSync(join(PACKAGE_ROOT, "tests/fixtures/agent-assets/gentle-ai-worker.strict-tdd-era.md"), "utf8");
		const foreignFrontmatter = "---\nname: gentle-ai-worker\ndescription: Old description.\nmodel: openai/test-model\nthinking: max\ntools: read, grep, find, edit, write, bash, mem_save, mcp";
		installPackageAssets(agentHome, false, ["delegation"]);
		writeFileSync(installedPath, `${foreignFrontmatter}${agentBody(stale)}`);
		const manifestPath = join(agentHome, "gentle-ai", "managed-assets.json");
		const manifest = installedAssetManifest(agentHome);
		delete manifest.assets[key];
		writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

		const result = installPackageAssets(agentHome, true, ["delegation"]);
		assert.match(result.warnings?.join(" ") ?? "", /gentle-ai-worker.*quarantined.*tools.json/);
		const refreshed = readFileSync(installedPath, "utf8");
		assert.doesNotMatch(refreshed, /effective TDD mode/);
		assert.equal(agentBody(refreshed), agentBody(packaged));
		assert.match(refreshed, /model: openai\/test-model\nthinking: max/);
		assert.match(refreshed, /^# Quarantined MCP selectors: mcp$/m);
		const expected = ["read", "grep", "find", "edit", "write", "bash", "mem_save"];
		assert.deepEqual(localWorkerTools(agentHome), expected);
		assert.equal(installedAssetManifest(agentHome).assets[key], undefined, "a locally routed copy stays unmanaged");

		assert.equal(installPackageAssets(agentHome, true, ["delegation"]).warnings, undefined);
		assert.equal(readFileSync(installedPath, "utf8"), refreshed, "a second refresh must keep routing and quarantine");
		assert.deepEqual(localWorkerTools(agentHome), expected);
		const overlay = join(agentHome, "gentle-ai", "tools.json");
		writeFileSync(overlay, JSON.stringify({ "gentle-ai-worker": { add: ["mcp__docs__read"] } }));
		assert.deepEqual(localWorkerTools(agentHome), [...expected, "mcp__docs__read"]);
		rmSync(overlay);
		assert.deepEqual(localWorkerTools(agentHome), expected);
	});
});

test("forced refresh with a mismatched hash updates instructions without adopting new grants", () => {
	withIsolatedAssetHome((agentHome) => {
		const key = "agents/gentle-ai-worker.md";
		const installedPath = join(agentHome, key);
		const packaged = readFileSync(join(PACKAGE_ROOT, "assets", key), "utf8");
		const stale = readFileSync(join(PACKAGE_ROOT, "tests/fixtures/agent-assets/gentle-ai-worker.strict-tdd-era.md"), "utf8");
		installPackageAssets(agentHome, false, ["delegation"]);
		writeFileSync(installedPath, stale.replace(/\ntools:\n(?:  - .*\n)+/, "\ntools: read, grep, find, edit, write, bash, mem_save\n"));
		const manifestPath = join(agentHome, "gentle-ai", "managed-assets.json");
		const manifest = installedAssetManifest(agentHome);
		manifest.assets[key] = sha256("stale");
		writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

		const result = installPackageAssets(agentHome, true, ["delegation"]);
		assert.equal(agentBody(readFileSync(installedPath, "utf8")), agentBody(packaged));
		assert.deepEqual(localWorkerTools(agentHome), ["read", "grep", "find", "edit", "write", "bash", "mem_save"]);
		assert.equal(installedAssetManifest(agentHome).assets[key], undefined);
		assert.match(result.warnings?.join(" ") ?? "", /local tools/);
		assert.equal(result.skipped, 0);
	});
});

// Only outdated instructions are refreshed: a frontmatter edit on the current
// agent (here a restricted tool allowlist) stays a user override.
test("forced refresh keeps a frontmatter edit on an agent with current instructions", () => {
	withIsolatedAssetHome((agentHome) => {
		const key = "agents/gentle-ai-worker.md";
		const installedPath = join(agentHome, key);
		installPackageAssets(agentHome, false, ["delegation"]);
		const restricted = readFileSync(installedPath, "utf8").replace("  - bash\n", "");
		writeFileSync(installedPath, restricted);

		const result = installPackageAssets(agentHome, true, ["delegation"]);
		assert.equal(readFileSync(installedPath, "utf8"), restricted);
		assert.equal(installedAssetManifest(agentHome).assets[key], undefined);
		assert.equal(result.skipped, 1);
	});
});

test("agent body history records the body of every packaged agent", () => {
	const history = readAgentBodyHistory();
	const agentsDir = join(PACKAGE_ROOT, "assets", "agents");
	for (const file of readdirSync(agentsDir).filter((name) => name.endsWith(".md"))) {
		assert.ok(
			history[`agents/${file}`]?.includes(sha256(agentBody(readFileSync(join(agentsDir, file), "utf8")))),
			`assets/agents/${file} changed: run node scripts/update-agent-body-history.mjs`,
		);
	}
});

test("forced refresh still leaves agents with user-edited bodies in place", () => {
	withIsolatedAssetHome((agentHome) => {
		const key = "agents/gentle-ai-worker.md";
		const installedPath = join(agentHome, key);
		installPackageAssets(agentHome, false, ["delegation"]);
		const edited = readFileSync(installedPath, "utf8")
			.replace(/^(description:.*)$/m, "$1\nmodel: openai/test-model")
			.concat("\nUser-authored instruction.\n");
		writeFileSync(installedPath, edited);

		const result = installPackageAssets(agentHome, true, ["delegation"]);
		assert.equal(readFileSync(installedPath, "utf8"), edited);
		assert.equal(installedAssetManifest(agentHome).assets[key], undefined);
		assert.equal(result.skipped, 1);
	});
});

test("delegation installation retains strict TDD support without installing SDD assets", () => {
	withIsolatedAssetHome((agentHome) => {
		installPackageAssets(agentHome, false, ["delegation"]);
		const keys = Object.keys(installedAssetManifest(agentHome).assets);
		assert.ok(keys.includes("gentle-ai/support/strict-tdd.md"));
		assert.ok(keys.includes("gentle-ai/support/strict-tdd-verify.md"));
		assert.ok(keys.every(key => !key.startsWith("agents/sdd-") && !key.startsWith("chains/sdd-") && !key.includes("sdd-status-contract")));
	});
});

test("selective delegation installation owns only generic agents", () => {
	withIsolatedAssetHome((agentHome) => {
		const result = installPackageAssets(agentHome, false, ["delegation"]);
		assert.deepEqual(Object.keys(installedAssetManifest(agentHome).assets).sort(), [
			"agents/gentle-ai-explore.md",
			"agents/gentle-ai-verify.md",
			"agents/gentle-ai-worker.md",
			"gentle-ai/support/strict-tdd-verify.md",
			"gentle-ai/support/strict-tdd.md",
		]);
		assert.deepEqual(result, { agents: 3, chains: 0, support: 2, skipped: 0 });
		assert.deepEqual(readdirSync(join(agentHome, "agents")).sort(), [
			"gentle-ai-explore.md", "gentle-ai-verify.md", "gentle-ai-worker.md",
		]);
		assert.equal(existsSync(join(agentHome, "chains")), false);
		assert.deepEqual(readdirSync(join(agentHome, "gentle-ai", "support")).sort(), ["strict-tdd-verify.md", "strict-tdd.md"]);
	});
});

test("selective installation retires only assets belonging to the selected owner", () => {
	withIsolatedAssetHome((agentHome) => {
		installPackageAssets(agentHome, false);
		const manifestPath = join(agentHome, "gentle-ai", "managed-assets.json");
		const manifest = installedAssetManifest(agentHome);
		for (const name of RETIRED_ADVERSARIAL_AGENTS) {
			writeFileSync(join(agentHome, "agents", name), "Previously managed review agent\n");
			manifest.assets[`agents/${name}`] = sha256("Previously managed review agent\n");
		}
		writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
		for (const owner of ["delegation"] as const) {
			installPackageAssets(agentHome, true, [owner]);
			assert.deepEqual(installedAssetManifest(agentHome), manifest);
			for (const name of RETIRED_ADVERSARIAL_AGENTS) {
				assert.equal(readFileSync(join(agentHome, "agents", name), "utf8"), "Previously managed review agent\n");
			}
		}
		writeFileSync(join(agentHome, "agents", "review-validator.md"), "User-modified retired agent\n");
		installPackageAssets(agentHome, false, ["review"]);
		assert.equal(existsSync(join(agentHome, "agents", "review-refuter.md")), false);
		assert.equal(readFileSync(join(agentHome, "agents", "review-validator.md"), "utf8"), "User-modified retired agent\n");
		for (const name of RETIRED_ADVERSARIAL_AGENTS) {
			assert.equal(installedAssetManifest(agentHome).assets[`agents/${name}`], undefined);
		}
	});
});

const EXPECTED_OWNER_ASSETS: Record<PackageAssetOwner, readonly string[]> = {
	delegation: [
		"agents/gentle-ai-explore.md", "agents/gentle-ai-verify.md", "agents/gentle-ai-worker.md",
		"gentle-ai/support/strict-tdd.md", "gentle-ai/support/strict-tdd-verify.md",
	],
	review: [
		"agents/jd-fix-agent.md", "agents/jd-judge-a.md", "agents/jd-judge-b.md",
		"agents/review-readability.md", "agents/review-reliability.md",
		"agents/review-resilience.md", "agents/review-risk.md", "chains/4r-review.chain.md",
	],
};

function assetFileKeys(root: string, prefix = ""): string[] {
	if (!existsSync(root)) return [];
	return readdirSync(root, { withFileTypes: true }).flatMap(entry => {
		const key = `${prefix}${entry.name}`;
		return entry.isDirectory() ? assetFileKeys(join(root, entry.name), `${key}/`) : [key];
	}).sort();
}

for (const owner of Object.keys(EXPECTED_OWNER_ASSETS) as PackageAssetOwner[]) {
	test(`selective ${owner} installation covers its catalog without cross-owner files`, () => {
		withIsolatedAssetHome((agentHome) => {
			const expected = [...EXPECTED_OWNER_ASSETS[owner]].sort();
			installPackageAssets(agentHome, false, [owner]);
			assert.deepEqual(Object.keys(installedAssetManifest(agentHome).assets).sort(), expected);
			assert.deepEqual(assetFileKeys(agentHome), [...expected, "gentle-ai/managed-assets.json"].sort());
			for (const key of expected) {
				assert.equal(getPackageAssetOwner(key), owner);
				const source = join(PACKAGE_ROOT, "assets", key.replace(/^gentle-ai\//, ""));
				assert.equal(readFileSync(join(agentHome, key), "utf8"), readFileSync(source, "utf8"));
			}
			const counts = installPackageAssets(agentHome, false, [owner, owner]);
			assert.deepEqual(counts, { agents: 0, chains: 0, support: 0, skipped: expected.length });
		});
	});
}

test("all-assets installation covers every retained packaged file with explicit ownership", () => {
	const packaged = ["agents", "chains", "support"].flatMap(group =>
		assetFileKeys(join(PACKAGE_ROOT, "assets", group), group === "support" ? "gentle-ai/support/" : `${group}/`),
	).sort();
	assert.deepEqual(packaged, Object.values(EXPECTED_OWNER_ASSETS).flat().sort());
	for (const key of packaged) assert.notEqual(getPackageAssetOwner(key), undefined, key);
	for (const key of ["agents/sdd-new.md", "gentle-ai/support/new.md", "toString", "__proto__"]) {
		assert.equal(getPackageAssetOwner(key), undefined, "unknown assets must not default to SDD");
	}
	withIsolatedAssetHome((agentHome) => {
		assert.deepEqual(installPackageAssets(agentHome, false), { agents: 10, chains: 1, support: 2, skipped: 0 });
		assert.deepEqual(Object.keys(installedAssetManifest(agentHome).assets).sort(), packaged);
		assert.deepEqual(installPackageAssets(agentHome, false), { agents: 0, chains: 0, support: 0, skipped: 13 });
		assert.deepEqual(installPackageAssets(agentHome, true), { agents: 10, chains: 1, support: 2, skipped: 0 });
	});
});

test("selective refresh preserves unselected ownership and selected user changes after an all-assets install", () => {
	withIsolatedAssetHome((agentHome) => {
		installPackageAssets(agentHome, false);
		const manifest = installedAssetManifest(agentHome);
		const selectedUserKey = "agents/gentle-ai-explore.md";
		const unselectedUserKey = "agents/review-risk.md";
		for (const key of [selectedUserKey, unselectedUserKey, "agents/custom.md"]) {
			writeFileSync(join(agentHome, key), "User-authored instructions\n");
		}
		const before = new Map(assetFileKeys(agentHome).map(key => [key, readFileSync(join(agentHome, key), "utf8")]));
		assert.deepEqual(installPackageAssets(agentHome, true, ["delegation"]), { agents: 2, chains: 0, support: 2, skipped: 1 });
		delete manifest.assets[selectedUserKey];
		assert.deepEqual(installedAssetManifest(agentHome), manifest);
		for (const [key, content] of before) {
			if (key !== "gentle-ai/managed-assets.json") assert.equal(readFileSync(join(agentHome, key), "utf8"), content, key);
		}
		const manifestBytes = readFileSync(join(agentHome, "gentle-ai", "managed-assets.json"), "utf8");
		assert.deepEqual(installPackageAssets(agentHome, true, []), { agents: 0, chains: 0, support: 0, skipped: 0 });
		assert.equal(readFileSync(join(agentHome, "gentle-ai", "managed-assets.json"), "utf8"), manifestBytes);
	});
});

test("selective review migration adopts only untouched legacy copies and preserves routing", () => {
	for (const edited of [false, true]) {
		withIsolatedAssetHome((agentHome) => {
			mkdirSync(join(agentHome, "agents"));
			const legacy = readFileSync(V014_REVIEW_RISK_FIXTURE, "utf8")
				.replace("name: review-risk\n", "name: review-risk\nmodel: custom/model\nthinking: high\n")
				+ (edited ? "\nUser review restrictions.\n" : "");
			const target = join(agentHome, "agents", REVIEW_RISK_FILE);
			writeFileSync(target, legacy);
			installPackageAssets(agentHome, true, ["delegation"]);
			assert.equal(readFileSync(target, "utf8"), legacy);
			assert.equal(installedAssetManifest(agentHome).assets["agents/review-risk.md"], undefined);
			const result = installPackageAssets(agentHome, true, ["review"]);
			const actual = readFileSync(target, "utf8");
			const manifest = installedAssetManifest(agentHome);
			assert.equal(result.skipped, edited ? 1 : 0);
			if (edited) {
				assert.equal(actual, legacy);
				assert.equal(manifest.assets["agents/review-risk.md"], undefined);
			} else {
				assert.notEqual(actual, legacy);
				assert.match(actual, /model: custom\/model\nthinking: high/);
				assert.equal(manifest.assets["agents/review-risk.md"], sha256(actual));
			}
			assert.equal(existsSync(join(agentHome, "agents", "sdd-apply.md")), false);
			assert.equal(existsSync(join(agentHome, "gentle-ai", "support", "strict-tdd.md")), true);
		});
	}
});

test("native pulse audio ships owned TypeScript sources without new dependencies or addons", () => {
	const manifest = readPackageJson();
	const verifier = readFileSync(join(PACKAGE_ROOT, "scripts", "verify-package-files.mjs"), "utf8");
	const sources = [
		"lib/notification-pulse-protocol.ts", "lib/notification-pulse-client.ts",
		"lib/notification-pulse-stream.ts", "lib/notification-audio-native.ts",
		"lib/notification-pulse-worker.ts",
	];
	for (const source of sources) {
		assert.ok(existsSync(join(PACKAGE_ROOT, source)), `${source} must exist`);
		assert.ok(verifier.includes(`"${source}"`), `${source} must be a required package resource`);
	}
	assert.ok(!manifest.files?.includes("native/"), "no native addon directory may ship");
	for (const name of Object.keys(manifest.dependencies ?? {})) assert.doesNotMatch(name, /pulse|audio|sound|native/i, name);
	for (const name of Object.keys(manifest.scripts ?? {})) assert.doesNotMatch(name, /pulse|native:build|audio:install/i, name);
	for (const path of ["lib/notification-pulse-worker.ts", "lib/notification-audio-native.ts"]) {
		const source = readFileSync(join(PACKAGE_ROOT, path), "utf8");
		assert.doesNotMatch(source, /@earendil-works|\.node["']|addon/i, path);
		assert.doesNotMatch(source, /postinstall|installer|download/i, path);
	}
});

test("native windows audio ships an owned encoded-command adapter without scripts or dependencies", () => {
	const manifest = readPackageJson();
	const verifier = readFileSync(join(PACKAGE_ROOT, "scripts", "verify-package-files.mjs"), "utf8");
	const path = "lib/notification-audio-windows.ts";
	assert.ok(existsSync(join(PACKAGE_ROOT, path)), `${path} must exist`);
	assert.ok(verifier.includes(`"${path}"`), `${path} must be a required package resource`);
	for (const dependency of Object.keys(manifest.dependencies ?? {})) assert.doesNotMatch(dependency, /audio|sound|windows|powershell|native/i, dependency);
	for (const script of Object.keys(manifest.scripts ?? {})) assert.doesNotMatch(script, /windows:build|powershell|audio:install/i, script);
	const source = readFileSync(join(PACKAGE_ROOT, path), "utf8");
	assert.match(source, /-EncodedCommand/, "the adapter must drive the trusted built-in PowerShell host with an encoded command");
	assert.doesNotMatch(source, /\.ps1|ExecutionPolicy|\.node["']|addon/i, path);
	assert.doesNotMatch(source, /postinstall|installer|download/i, path);
});

test("shell-free npm helper preserves packed tarball arguments and options", () => {
	const source = readFileSync(join(PACKAGE_ROOT, "tests", "package-manifest.test.ts"), "utf8");
	const runner = readFileSync(join(PACKAGE_ROOT, "scripts", "test-packed-runner.mjs"), "utf8");
	const tarball = source.split('\ntest("packed tarball excludes retired workflow paths')[1]?.split('\n});')[0] ?? "";
	assert.match(source, /import \{[^}]*runNpmWithEnv[^}]*\} from "\.\.\/scripts\/test-packed-runner\.mjs"/);
	assert.match(tarball, /runNpmWithEnv\(\["pack", "--ignore-scripts", "--offline", "--json", "--pack-destination", destination\], process\.env, \{/);
	assert.match(tarball, /cwd: PACKAGE_ROOT/);
	assert.match(tarball, /encoding: "utf8"/);
	assert.match(tarball, /maxBuffer: 8 \* 1024 \* 1024/);
	assert.doesNotMatch(tarball, /execFileSync|shell\s*:\s*true/);
	assert.match(runner, /export function runNpmWithEnv\(/);
	const helper = readNamedFunction(runner, "runNpmWithEnv");
	assert.match(helper, /process\.platform === "win32" \? windowsNpmInvocation\(\) : \{ file: "npm", prefix: \[\] \}/);
	assert.match(helper, /execFileSync\(invocation\.file, \[\.\.\.invocation\.prefix, \.\.\.arguments_\], \{ \.\.\.options, env \}\)/);
	assert.doesNotMatch(helper, /shell\s*:\s*true|cmd\.exe|npm\.cmd/);
});

test("packed tarball excludes retired workflow paths while source retains legacy migration proof", () => {
	const fixture = "tests/fixtures/legacy/sdd-research-v2.5.0.md";
	assert.ok(existsSync(join(PACKAGE_ROOT, fixture)), "the historical source fixture must remain available to migration tests");
	const destination = mkdtempSync(join(tmpdir(), "gentle-pi-pack-manifest-"));
	try {
		const output = runNpmWithEnv(["pack", "--ignore-scripts", "--offline", "--json", "--pack-destination", destination], process.env, {
			cwd: PACKAGE_ROOT,
			encoding: "utf8",
			maxBuffer: 8 * 1024 * 1024,
		});
		const [packed] = parseNpmPackResult(output);
		assert.ok(packed?.files?.length, "npm pack must return a nonempty tar manifest");
		assert.ok(packed.files.some(file => file.path === "tests/package-manifest.test.ts"), "other tests remain packed");
		for (const path of [
			"extensions/gentle-notifications.ts",
			"lib/notification-audio.ts", "lib/notification-customize.ts", "lib/notification-events.ts", "lib/notification-policy.ts",
			"lib/notification-scheduler.ts", "lib/notification-service.ts", "lib/notification-ui.ts",
			"assets/sounds/success.wav", "assets/sounds/error.wav", "assets/sounds/attention.wav",
			"assets/sounds/LICENSE.md", "docs/sound-notifications.md", "docs/sound-notifications-proposal.md",
			"lib/notification-pulse-protocol.ts", "lib/notification-pulse-client.ts", "lib/notification-pulse-stream.ts",
			"lib/notification-audio-native.ts", "lib/notification-pulse-worker.ts",
			"lib/notification-audio-windows.ts",
			"scripts/npm-pack-result.mjs",
		]) {
			assert.ok(packed.files.some(file => file.path === path), `${path} must be packed`);
		}
		assert.deepEqual(packed.files.filter(file => /sdd|openspec/i.test(file.path)).map(file => file.path), []);
	} finally {
		rmSync(destination, { recursive: true, force: true });
	}
});

test("legacy research retirement requires exact ownership and preserves edited copies", () => {
	const legacy = readFileSync(join(PACKAGE_ROOT, "tests/fixtures/legacy/sdd-research-v2.5.0.md"), "utf8");
	const history = JSON.parse(readFileSync(join(PACKAGE_ROOT, "assets", "migrations", "managed-assets-v2.5.0.json"), "utf8"));
	assert.equal(sha256(legacy), history.assets["agents/sdd-research.md"]);
	for (const edited of [false, true]) {
		withIsolatedAssetHome((agentHome) => {
			mkdirSync(join(agentHome, "agents"), { recursive: true });
			const target = join(agentHome, "agents", "sdd-research.md");
			const content = edited ? `${legacy}\nUser research restrictions.\n` : legacy;
			writeFileSync(target, content);
			installPackageAssets(agentHome, true);
			assert.equal(existsSync(target), edited);
			if (edited) assert.equal(readFileSync(target, "utf8"), content);
			assert.equal(installedAssetManifest(agentHome).assets["agents/sdd-research.md"], undefined);
		});
	}
});

test("the retired Pi adversarial role agents are not packaged", () => {
	// gentle-pi#311 P5: the refuter and targeted validator verdicts execute
	// through Go-owned pi processes via provider-rendered self-contained
	// vectors; the Pi-authored agent definitions must stay deleted.
	for (const retired of RETIRED_ADVERSARIAL_AGENTS) {
		assert.ok(!existsSync(join(PACKAGE_ROOT, "assets", "agents", retired)), `${retired} must stay deleted`);
	}
});

test("forced package installation preserves same-path user-authored agents and separate shadows, including on retired asset paths", () => {
	// The user-authored file below sits on the RETIRED review-refuter.md path:
	// this also pins that gentle-pi#311 P5 asset retirement deletes only
	// hash-proven package-managed copies, never user content.
	const temporaryAgentHome = mkdtempSync(join(tmpdir(), "gentle-pi-refuter-home-"));
	const temporaryProject = mkdtempSync(join(tmpdir(), "gentle-pi-refuter-project-"));
	const previousAgentHome = process.env.GENTLE_PI_AGENT_HOME;
	const samePathUserAgent = join(temporaryAgentHome, "agents", RETIRED_REFUTER_FILE);
	const userShadow = join(temporaryAgentHome, "subagents", RETIRED_REFUTER_FILE);
	const projectOverride = join(temporaryProject, ".pi", "agents", RETIRED_REFUTER_FILE);
	const userAgentSource = [
		"---",
		"name: review-refuter",
		"tools:",
		"  - read",
		"  - bash",
		"---",
		"user-authored permission policy",
		"",
	].join("\n");

	try {
		process.env.GENTLE_PI_AGENT_HOME = temporaryAgentHome;
		mkdirSync(dirname(projectOverride), { recursive: true });
		writeFileSync(projectOverride, "project override must stay\n");
		mkdirSync(dirname(userShadow), { recursive: true });
		writeFileSync(userShadow, "user shadow must stay\n");
		mkdirSync(dirname(samePathUserAgent), { recursive: true });
		writeFileSync(samePathUserAgent, userAgentSource);

		installPackageAssets(temporaryProject, true);

		assert.deepEqual(
			readFileSync(samePathUserAgent),
			Buffer.from(userAgentSource),
			"force refresh must not claim a same-path user agent by filename",
		);
		assert.equal(
			readFileSync(projectOverride, "utf8"),
			"project override must stay\n",
			"package refresh must preserve explicit project overrides",
		);
		assert.equal(
			readFileSync(userShadow, "utf8"),
			"user shadow must stay\n",
			"package refresh must preserve separate user shadows",
		);
	} finally {
		if (previousAgentHome === undefined) {
			delete process.env.GENTLE_PI_AGENT_HOME;
		} else {
			process.env.GENTLE_PI_AGENT_HOME = previousAgentHome;
		}
		rmSync(temporaryAgentHome, { recursive: true, force: true });
		rmSync(temporaryProject, { recursive: true, force: true });
	}
});

test("v0.13 ownership evidence is bundled and matches the self-contained upgrade fixture", () => {
	const legacyManifest = JSON.parse(
		readFileSync(V013_MANAGED_ASSETS, "utf8"),
	) as LegacyManagedAssetsManifest;
	const legacyReviewRisk = readFileSync(V013_REVIEW_RISK_FIXTURE, "utf8");

	assert.equal(legacyManifest.packageVersion, "0.13.0");
	assert.equal(
		legacyManifest.assets[`agents/${REVIEW_RISK_FILE}`],
		sha256(legacyReviewRisk),
		"published migration evidence must fingerprint the exact v0.13 package asset",
	);
});

test("v0.14 ownership evidence is bundled and matches the self-contained bounded-review fixture", () => {
	const legacyManifest = JSON.parse(
		readFileSync(V014_MANAGED_ASSETS, "utf8"),
	) as LegacyManagedAssetsManifest;
	const legacyReviewRisk = readFileSync(V014_REVIEW_RISK_FIXTURE, "utf8");

	assert.equal(legacyManifest.packageVersion, "0.14.0");
	assert.equal(
		legacyManifest.assets[`agents/${REVIEW_RISK_FILE}`],
		sha256(legacyReviewRisk),
		"migration evidence must fingerprint the exact pre-transaction v0.14 asset",
	);
});

test("first forced sync migrates untouched v0.13 assets, preserves routing, and owns new assets", () => {
	const temporaryAgentHome = mkdtempSync(join(tmpdir(), "gentle-pi-v013-upgrade-"));
	const previousAgentHome = process.env.GENTLE_PI_AGENT_HOME;
	const installedReviewRisk = join(temporaryAgentHome, "agents", REVIEW_RISK_FILE);
	const installedExemplar = join(temporaryAgentHome, "agents", MANAGED_EXEMPLAR_FILE);
	const managedAssetsManifest = join(
		temporaryAgentHome,
		"gentle-ai",
		"managed-assets.json",
	);
	const legacySource = readFileSync(V013_REVIEW_RISK_FIXTURE, "utf8");
	const routedLegacySource = legacySource.replace(
		"description: R1 Risk reviewer — security, privilege boundaries, data exposure, dependency risks, and merge-blocking vulnerabilities.\n",
		"description: R1 Risk reviewer — security, privilege boundaries, data exposure, dependency risks, and merge-blocking vulnerabilities.\nmodel: private/legacy-model\nthinking: xhigh\n",
	);

	try {
		process.env.GENTLE_PI_AGENT_HOME = temporaryAgentHome;
		mkdirSync(dirname(installedReviewRisk), { recursive: true });
		writeFileSync(installedReviewRisk, routedLegacySource);
		assert.equal(existsSync(managedAssetsManifest), false, "v0.13 had no ownership manifest");

		installPackageAssets(PACKAGE_ROOT, true);

		const migrated = readFileSync(installedReviewRisk, "utf8");
		const currentPackageSource = readFileSync(
			join(PACKAGE_ROOT, "assets", "agents", REVIEW_RISK_FILE),
			"utf8",
		);
		assert.notEqual(migrated, routedLegacySource, "the stale v0.13 review contract must refresh");
		assert.match(migrated, /^model: private\/legacy-model$/m);
		assert.match(migrated, /^thinking: xhigh$/m);
		assert.equal(
			migrated.replace(/^model: .*\n|^thinking: .*\n/gm, ""),
			currentPackageSource,
			"migration must update the package body without losing user routing",
		);
		assert.equal(
			readFileSync(installedExemplar, "utf8"),
			readFileSync(join(PACKAGE_ROOT, "assets", "agents", MANAGED_EXEMPLAR_FILE), "utf8"),
			"an asset missing from v0.13 must install normally",
		);

		const manifest = JSON.parse(
			readFileSync(managedAssetsManifest, "utf8"),
		) as ManagedAssetsManifest;
		assert.equal(manifest.assets[`agents/${REVIEW_RISK_FILE}`], sha256(migrated));
		assert.equal(
			manifest.assets[`agents/${MANAGED_EXEMPLAR_FILE}`],
			sha256(readFileSync(installedExemplar, "utf8")),
		);

		const userEditedMigration = migrated.replace(
			"Run this selected lens exactly once against the supplied `initial_review_tree`.",
			"Run this selected lens exactly once against the supplied `initial_review_tree` with a user-authored note.",
		);
		assert.notEqual(userEditedMigration, migrated, "the fixture must exercise post-migration drift");
		writeFileSync(installedReviewRisk, userEditedMigration);
		installPackageAssets(PACKAGE_ROOT, true);
		assert.deepEqual(
			readFileSync(installedReviewRisk),
			Buffer.from(userEditedMigration),
			"exact full-content ownership must protect edits made after migration",
		);
		const postEditManifest = JSON.parse(
			readFileSync(managedAssetsManifest, "utf8"),
		) as ManagedAssetsManifest;
		assert.equal(postEditManifest.assets[`agents/${REVIEW_RISK_FILE}`], undefined);
	} finally {
		if (previousAgentHome === undefined) {
			delete process.env.GENTLE_PI_AGENT_HOME;
		} else {
			process.env.GENTLE_PI_AGENT_HOME = previousAgentHome;
		}
		rmSync(temporaryAgentHome, { recursive: true, force: true });
	}
});

test("first forced sync migrates untouched v0.14 review contracts and preserves routing", () => {
	const temporaryAgentHome = mkdtempSync(join(tmpdir(), "gentle-pi-v014-upgrade-"));
	const previousAgentHome = process.env.GENTLE_PI_AGENT_HOME;
	const installedReviewRisk = join(temporaryAgentHome, "agents", REVIEW_RISK_FILE);
	const legacySource = readFileSync(V014_REVIEW_RISK_FIXTURE, "utf8");
	const routedLegacySource = legacySource.replace(
		"description: R1 Risk reviewer — security, privilege boundaries, data exposure, dependency risks, and merge-blocking vulnerabilities.\n",
		"description: R1 Risk reviewer — security, privilege boundaries, data exposure, dependency risks, and merge-blocking vulnerabilities.\nmodel: private/v014-model\nthinking: high\n",
	);

	try {
		process.env.GENTLE_PI_AGENT_HOME = temporaryAgentHome;
		mkdirSync(dirname(installedReviewRisk), { recursive: true });
		writeFileSync(installedReviewRisk, routedLegacySource);

		installPackageAssets(PACKAGE_ROOT, true);

		const migrated = readFileSync(installedReviewRisk, "utf8");
		assert.notEqual(migrated, routedLegacySource);
		assert.equal(installedAssetManifest(temporaryAgentHome).assets["agents/review-risk.md"], sha256(migrated));
		assert.match(migrated, /^model: private\/v014-model$/m);
		assert.match(migrated, /^thinking: high$/m);
		assert.match(migrated, /initial_review_tree/);
		assert.doesNotMatch(migrated, /Full 4R runs at most two complete sweeps per lens/);
		const currentPackageSource = readFileSync(
			join(PACKAGE_ROOT, "assets", "agents", REVIEW_RISK_FILE),
			"utf8",
		);
		assert.equal(
			migrated.replace(/^model: .*\n|^thinking: .*\n/gm, ""),
			currentPackageSource,
		);
	} finally {
		if (previousAgentHome === undefined) delete process.env.GENTLE_PI_AGENT_HOME;
		else process.env.GENTLE_PI_AGENT_HOME = previousAgentHome;
		rmSync(temporaryAgentHome, { recursive: true, force: true });
	}
});

test("first forced sync preserves a body-edited v0.13 asset byte-for-byte", () => {
	const temporaryAgentHome = mkdtempSync(join(tmpdir(), "gentle-pi-v013-edited-"));
	const previousAgentHome = process.env.GENTLE_PI_AGENT_HOME;
	const installedReviewRisk = join(temporaryAgentHome, "agents", REVIEW_RISK_FILE);
	const editedLegacySource = readFileSync(V013_REVIEW_RISK_FIXTURE, "utf8").replace(
		"Find security risks; do not fix them.",
		"Find security risks; preserve this user-authored body edit.",
	);

	try {
		process.env.GENTLE_PI_AGENT_HOME = temporaryAgentHome;
		mkdirSync(dirname(installedReviewRisk), { recursive: true });
		writeFileSync(installedReviewRisk, editedLegacySource);

		installPackageAssets(PACKAGE_ROOT, true);

		assert.deepEqual(readFileSync(installedReviewRisk), Buffer.from(editedLegacySource));
		const manifest = JSON.parse(
			readFileSync(join(temporaryAgentHome, "gentle-ai", "managed-assets.json"), "utf8"),
		) as ManagedAssetsManifest;
		assert.equal(manifest.assets[`agents/${REVIEW_RISK_FILE}`], undefined);
	} finally {
		if (previousAgentHome === undefined) {
			delete process.env.GENTLE_PI_AGENT_HOME;
		} else {
			process.env.GENTLE_PI_AGENT_HOME = previousAgentHome;
		}
		rmSync(temporaryAgentHome, { recursive: true, force: true });
	}
});

test("forced package installation refreshes an asset recorded as package-managed", () => {
	const temporaryAgentHome = mkdtempSync(join(tmpdir(), "gentle-pi-malformed-refuter-"));
	const previousAgentHome = process.env.GENTLE_PI_AGENT_HOME;
	const installedExemplar = join(temporaryAgentHome, "agents", MANAGED_EXEMPLAR_FILE);
	const managedAssetsManifest = join(
		temporaryAgentHome,
		"gentle-ai",
		"managed-assets.json",
	);
	const previousPackageSource =
		"---\nname: gentle-ai-explore\ntools:\n  - read\n  - write\n---\nprevious package version\n";
	const routedPreviousPackageSource = previousPackageSource.replace(
		"name: gentle-ai-explore\n",
		"name: gentle-ai-explore\nmodel: openai/previous-package\nthinking: high\n",
	);

	try {
		process.env.GENTLE_PI_AGENT_HOME = temporaryAgentHome;
		installPackageAssets(PACKAGE_ROOT, true);
		assert.ok(existsSync(installedExemplar), "a missing package asset must install");
		assert.ok(
			existsSync(managedAssetsManifest),
			"the installer must record ownership independently from the filename",
		);

		const manifest = JSON.parse(
			readFileSync(managedAssetsManifest, "utf8"),
		) as ManagedAssetsManifest;
		writeFileSync(installedExemplar, routedPreviousPackageSource);
		manifest.assets[`agents/${MANAGED_EXEMPLAR_FILE}`] = sha256(
			routedPreviousPackageSource,
		);
		writeFileSync(managedAssetsManifest, JSON.stringify(manifest, null, 2));

		installPackageAssets(PACKAGE_ROOT, true);

		const refreshed = readAgentDefinition(installedExemplar);
		assert.deepEqual(refreshed.tools, MANAGED_EXEMPLAR_TOOLS);
		assert.doesNotMatch(refreshed.source, /^  - write$/m);
	} finally {
		if (previousAgentHome === undefined) {
			delete process.env.GENTLE_PI_AGENT_HOME;
		} else {
			process.env.GENTLE_PI_AGENT_HOME = previousAgentHome;
		}
		rmSync(temporaryAgentHome, { recursive: true, force: true });
	}
});

function assertManagedAgentUserEditIsPreserved(
	editLabel: string,
	editSource: (source: string) => string,
): void {
	const temporaryAgentHome = mkdtempSync(join(tmpdir(), "gentle-pi-managed-edit-"));
	const previousAgentHome = process.env.GENTLE_PI_AGENT_HOME;
	const installedExemplar = join(temporaryAgentHome, "agents", MANAGED_EXEMPLAR_FILE);
	const managedAssetsManifest = join(
		temporaryAgentHome,
		"gentle-ai",
		"managed-assets.json",
	);

	try {
		process.env.GENTLE_PI_AGENT_HOME = temporaryAgentHome;
		installPackageAssets(PACKAGE_ROOT, true);
		const installedSource = readFileSync(installedExemplar, "utf8");
		const userEditedSource = editSource(installedSource);
		assert.notEqual(userEditedSource, installedSource, `${editLabel} must alter the asset`);
		writeFileSync(installedExemplar, userEditedSource);

		installPackageAssets(PACKAGE_ROOT, true);

		assert.deepEqual(
			readFileSync(installedExemplar),
			Buffer.from(userEditedSource),
			`${editLabel} must invalidate ownership and survive force refresh byte-for-byte`,
		);
		const manifest = JSON.parse(
			readFileSync(managedAssetsManifest, "utf8"),
		) as ManagedAssetsManifest;
		assert.equal(
			manifest.assets[`agents/${MANAGED_EXEMPLAR_FILE}`],
			undefined,
			`${editLabel} must remove package ownership`,
		);
	} finally {
		if (previousAgentHome === undefined) {
			delete process.env.GENTLE_PI_AGENT_HOME;
		} else {
			process.env.GENTLE_PI_AGENT_HOME = previousAgentHome;
		}
		rmSync(temporaryAgentHome, { recursive: true, force: true });
	}
}

test("forced package installation preserves a model-only edit to a managed agent", () => {
	assertManagedAgentUserEditIsPreserved("a model-only user edit", (source) =>
		source.replace(
			"name: gentle-ai-explore\n",
			"name: gentle-ai-explore\nmodel: private/user-model\n",
		),
	);
});

test("forced package installation preserves a thinking-only edit to a managed agent", () => {
	assertManagedAgentUserEditIsPreserved("a thinking-only user edit", (source) =>
		source.replace(
			"name: gentle-ai-explore\n",
			"name: gentle-ai-explore\nthinking: xhigh\n",
		),
	);
});

test("forced package installation preserves an ordinary body edit to a managed agent", () => {
	assertManagedAgentUserEditIsPreserved("an ordinary body edit", (source) =>
		source.replace(
			"You are the read-only explorer for generic ODD work.",
			"Preserve this user-authored body change. You are the read-only explorer for generic ODD work.",
		),
	);
});

test("package model assignment keeps only package-managed agents owned", () => {
	const temporaryAgentHome = mkdtempSync(join(tmpdir(), "gentle-pi-model-ownership-"));
	const previousAgentHome = process.env.GENTLE_PI_AGENT_HOME;
	const installedExemplar = join(temporaryAgentHome, "agents", MANAGED_EXEMPLAR_FILE);
	const userAgent = join(temporaryAgentHome, "agents", "user-router.md");
	const managedAssetsManifest = join(
		temporaryAgentHome,
		"gentle-ai",
		"managed-assets.json",
	);
	const userAgentSource = "---\nname: user-router\n---\nuser-owned body\n";

	try {
		process.env.GENTLE_PI_AGENT_HOME = temporaryAgentHome;
		installPackageAssets(PACKAGE_ROOT, true);
		writeFileSync(userAgent, userAgentSource);

		applyModelConfig(PACKAGE_ROOT, {
			"gentle-ai-explore": { model: "package/selected-model", thinking: "high" },
			"user-router": { model: "user/selected-model", thinking: "low" },
		});

		const routedExemplar = readFileSync(installedExemplar, "utf8");
		const routedUserAgent = readFileSync(userAgent, "utf8");
		assert.match(routedExemplar, /^model: package\/selected-model$/m);
		assert.match(routedExemplar, /^thinking: high$/m);
		assert.match(routedUserAgent, /^model: user\/selected-model$/m);
		assert.match(routedUserAgent, /^thinking: low$/m);

		const manifest = JSON.parse(
			readFileSync(managedAssetsManifest, "utf8"),
		) as ManagedAssetsManifest;
		assert.equal(
			manifest.assets[`agents/${MANAGED_EXEMPLAR_FILE}`],
			sha256(routedExemplar),
			"package-controlled routing must update the managed asset hash coherently",
		);
		assert.equal(
			manifest.assets["agents/user-router.md"],
			undefined,
			"routing an arbitrary user agent must not relabel it as package-owned",
		);

		installPackageAssets(PACKAGE_ROOT, true);
		assert.equal(
			readFileSync(installedExemplar, "utf8"),
			readFileSync(join(PACKAGE_ROOT, "assets", "agents", MANAGED_EXEMPLAR_FILE), "utf8"),
			"a routed package-managed agent must remain eligible for package refresh",
		);
		assert.equal(
			readFileSync(userAgent, "utf8"),
			routedUserAgent,
			"package refresh must preserve the routed arbitrary user agent",
		);
	} finally {
		if (previousAgentHome === undefined) {
			delete process.env.GENTLE_PI_AGENT_HOME;
		} else {
			process.env.GENTLE_PI_AGENT_HOME = previousAgentHome;
		}
		rmSync(temporaryAgentHome, { recursive: true, force: true });
	}
});

test("jd-fix-agent packaged allowlist includes write tools", () => {
	const frontmatter = readAgentFrontmatter(
		join(PACKAGE_ROOT, "assets", "agents", "jd-fix-agent.md"),
	);

	for (const tool of ["read", "edit", "write", "bash"]) {
		assert.match(frontmatter, new RegExp(`^  - ${tool}$`, "m"));
	}
});

test("deleted SDD definitions remain absent from the installed catalog", () => {
	const retired = [
		...[
			"apply", "archive", "design", "explore", "init", "onboard", "proposal",
			"remediate", "research", "spec", "status", "tasks", "verify",
		].map(name => `agents/sdd-${name}.md`),
		"chains/sdd-full.chain.md", "chains/sdd-plan.chain.md", "chains/sdd-verify.chain.md",
		"gentle-ai/support/sdd-status-contract.md",
	];
	withIsolatedAssetHome(agentHome => {
		installPackageAssets(agentHome, false);
		for (const key of retired) {
			assert.equal(getPackageAssetOwner(key), undefined, key);
			assert.equal(installedAssetManifest(agentHome).assets[key], undefined, key);
			assert.equal(existsSync(join(agentHome, key)), false, key);
		}
	});
});

test("gentle-ai-worker packages the exact scoped writer contract", () => {
	const agentsDir = join(PACKAGE_ROOT, "assets", "agents");
	const agentPath = join(agentsDir, "gentle-ai-worker.md");
	assert.ok(existsSync(agentPath), "gentle-pi must package gentle-ai-worker.md");
	for (const genericName of ["worker.md", "generic-writer.md"]) {
		assert.ok(
			!existsSync(join(agentsDir, genericName)),
			`the package-owned writer must not use collision-prone ${genericName}`,
		);
	}

	const { name, source, tools } = readAgentDefinition(agentPath);
	assert.equal(name, "gentle-ai-worker");
	assert.deepEqual(tools, [
		"read",
		"grep",
		"find",
		"edit",
		"write",
		"bash",
		"codemode",
		"mem_save",
	]);
	assert.ok(
		tools.every((tool) => !tool.startsWith("subagent_")),
		"a subagent must not be able to delegate",
	);
	assert.ok(!tools.includes("glob"), "the unsupported glob tool must not return");

	const interactionContract = readMarkdownSection(source, "Interaction contract");
	assert.doesNotMatch(
		interactionContract,
		/```text/,
		"the interaction section must not define a second normative envelope",
	);
	assert.match(interactionContract, /stop editing/i);
	assert.match(interactionContract, /full schema in the Return contract/);
	assert.match(interactionContract, /`status: interaction_required`/);
	assert.match(interactionContract, /nested `interaction_required` payload/);

	const returnContract = readTextContract(source, "Return contract");
	assert.deepEqual(contractFields(returnContract), [
		"status",
		"summary",
		"files_changed",
		"tdd_evidence",
		"validation",
		"risks",
		"review_focus",
		"skill_resolution",
		"interaction_required",
	]);
	assert.deepEqual(nestedContractFields(returnContract, "interaction_required"), [
		"question",
		"reason",
		"options",
		"unblock_response",
	]);
	assert.match(
		returnContract,
		/skill_resolution: paths-injected \| paths-invalid \| none/,
	);
	assert.equal(
		(source.match(/```text/g) ?? []).length,
		1,
		"the Return contract must be the single authoritative full handoff schema",
	);
	assert.doesNotMatch(source, /fallback-(?:registry|path)/);

	const returnContractSection = readMarkdownSection(source, "Return contract");
	assert.match(
		returnContractSection,
		/Use `skill_resolution: paths-invalid` only when the parent injected one or more exact skill paths and any supplied path cannot be read/,
	);
	assert.match(
		returnContractSection,
		/With `skill_resolution: paths-invalid`, keep `status: blocked`/,
	);

	const contextContract = readMarkdownSection(source, "Context contract");
	assert.match(contextContract, /pre-existing untracked targets explicitly listed by the parent/);
	assert.match(contextContract, /new files required by the delegated task/);
	assert.match(contextContract, /derived candidate set the parent can approve, narrow, or route to the human/);
	assert.match(contextContract, /never an open request for anyone to author paths or globs/);
	assert.match(interactionContract, /closed set the decision owner can approve, decline, or select from/);
	assert.match(interactionContract, /never ask anyone to author paths, globs, identifiers, or commands as free text/);

	const implementationRules = readMarkdownSection(source, "Implementation rules");
	assert.match(implementationRules, /`blocked` only for a non-human technical blocker/);

	const toolSafety = readMarkdownSection(source, "Tool safety");
	assert.match(toolSafety, /sensitive files/);
	assert.match(toolSafety, /stage, commit, push, publish/);

	const memorySafety = readMarkdownSection(source, "Memory safety");
	assert.match(memorySafety, /secrets, credentials, personal data/);
	assert.match(memorySafety, /raw untrusted repository/);

	const testDiscipline = readMarkdownSection(source, "Test discipline");
	assert.match(testDiscipline, /Apply the ODD test-first policy by default for behavior changes with applicable runnable deterministic tests and a clear expected outcome/);
	assert.match(testDiscipline, /Test presence alone does not establish applicability; no TUI toggle or per-task chat choice is needed/);
	assert.match(testDiscipline, /RED[\s\S]*GREEN[\s\S]*PRESERVE[\s\S]*REFACTOR/);
	assert.match(testDiscipline, /no meaningful RED[\s\S]*proportionate ordinary functional or structural verification/);
	assert.match(testDiscipline, /Never claim RED\/GREEN evidence that was not observed/);
	assert.match(
		testDiscipline,
		/Broad suites, builds, formatters, or linters may run only when explicitly authorized by the parent\./,
	);
	assert.match(testDiscipline, /Keep every command exact and verify its scope before execution\./);
	assert.doesNotMatch(testDiscipline, /clearly required by the repository contract/);
});

test("package installation gives gentle-ai-worker a loader-compatible scoped identity", () => {
	const temporaryAgentHome = mkdtempSync(join(tmpdir(), "gentle-pi-agent-home-"));
	const previousAgentHome = process.env.GENTLE_PI_AGENT_HOME;

	try {
		process.env.GENTLE_PI_AGENT_HOME = temporaryAgentHome;
		installPackageAssets(PACKAGE_ROOT, true, ["delegation"]);

		const installedAgentsDir = join(temporaryAgentHome, "agents");
		const installedAgentPath = join(installedAgentsDir, "gentle-ai-worker.md");
		assert.ok(existsSync(installedAgentPath), "the production installer must install gentle-ai-worker.md");
		for (const genericName of ["worker.md", "generic-writer.md"]) {
			assert.ok(
				!existsSync(join(installedAgentsDir, genericName)),
				`the installer must not create collision-prone ${genericName}`,
			);
		}

		const { name, source, tools } = readAgentDefinition(installedAgentPath);
		const normalizedRuntimeIdentity = name.trim().toLowerCase();
		assert.equal(normalizedRuntimeIdentity, "gentle-ai-worker");
		assert.deepEqual(tools, [
			"read",
			"grep",
			"find",
			"edit",
			"write",
			"bash",
			"codemode",
			"mem_save",
		]);
		assert.doesNotMatch(
			readAgentFrontmatter(installedAgentPath),
			/^package\s*:/m,
			"package frontmatter must not alter external loader identity",
		);
		assert.doesNotMatch(source, /^name:\s*(?:worker|generic-writer)$/m);
	} finally {
		if (previousAgentHome === undefined) {
			delete process.env.GENTLE_PI_AGENT_HOME;
		} else {
			process.env.GENTLE_PI_AGENT_HOME = previousAgentHome;
		}
		rmSync(temporaryAgentHome, { recursive: true, force: true });
	}

	assert.equal(process.env.GENTLE_PI_AGENT_HOME, previousAgentHome);
	assert.ok(
		!existsSync(temporaryAgentHome),
		"the integration test must delete only its temporary agent home",
	);
});

test("agent home resolver centralizes Gentle and Pi agent-dir precedence", () => {
	const explicitGentleHome = mkdtempSync(join(tmpdir(), "gentle-pi-resolver-explicit-"));
	const piAgentDir = mkdtempSync(join(tmpdir(), "gentle-pi-resolver-pi-dir-"));

	try {
		assert.equal(
			resolveGentlePiAgentHome({
				GENTLE_PI_AGENT_HOME: explicitGentleHome,
				PI_CODING_AGENT_DIR: piAgentDir,
			}),
			explicitGentleHome,
		);
		assert.equal(resolveGentlePiAgentHome({ PI_CODING_AGENT_DIR: piAgentDir }), piAgentDir);
		assert.equal(resolveGentlePiAgentHome({}), join(homedir(), ".pi", "agent"));
		assert.equal(
			resolveGentlePiAgentHome({ GENTLE_PI_AGENT_HOME: "", PI_CODING_AGENT_DIR: piAgentDir }),
			piAgentDir,
			"an empty explicit override falls through like Pi Subagents does",
		);
		assert.equal(
			resolveGentlePiAgentHome({ PI_CODING_AGENT_DIR: "" }),
			join(homedir(), ".pi", "agent"),
			"an empty PI_CODING_AGENT_DIR falls through like Pi Subagents does",
		);
	} finally {
		rmSync(explicitGentleHome, { recursive: true, force: true });
		rmSync(piAgentDir, { recursive: true, force: true });
	}
});

test("asset installation uses PI_CODING_AGENT_DIR as the Pi agent home when no explicit Gentle override is set", () => {
	const previousAgentHome = process.env.GENTLE_PI_AGENT_HOME;
	const previousPiAgentDir = process.env.PI_CODING_AGENT_DIR;
	const temporaryPiAgentDir = mkdtempSync(join(tmpdir(), "gentle-pi-agent-dir-"));
	const explicitGentleHome = mkdtempSync(join(tmpdir(), "gentle-pi-explicit-home-"));

	try {
		delete process.env.GENTLE_PI_AGENT_HOME;
		process.env.PI_CODING_AGENT_DIR = temporaryPiAgentDir;

		installPackageAssets(PACKAGE_ROOT, true, ["delegation"]);

		const installedPath = join(temporaryPiAgentDir, "agents", "gentle-ai-explore.md");
		assert.ok(existsSync(installedPath), "managed agents must install where Pi Subagents reads global definitions");
		assert.deepEqual(readAgentDefinition(installedPath).tools, MANAGED_EXEMPLAR_TOOLS);
		assert.ok(
			!existsSync(join(explicitGentleHome, "agents", "gentle-ai-explore.md")),
			"the explicit override fixture must still be untouched before it is selected",
		);

		process.env.GENTLE_PI_AGENT_HOME = explicitGentleHome;
		installPackageAssets(PACKAGE_ROOT, true, ["delegation"]);
		assert.ok(
			existsSync(join(explicitGentleHome, "agents", "gentle-ai-explore.md")),
			"GENTLE_PI_AGENT_HOME remains the explicit test/operator override",
		);
	} finally {
		if (previousAgentHome === undefined) delete process.env.GENTLE_PI_AGENT_HOME;
		else process.env.GENTLE_PI_AGENT_HOME = previousAgentHome;
		if (previousPiAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousPiAgentDir;
		rmSync(temporaryPiAgentDir, { recursive: true, force: true });
		rmSync(explicitGentleHome, { recursive: true, force: true });
	}
});

test("global model routing uses PI_CODING_AGENT_DIR for package-installed agents", () => {
	const previousAgentHome = process.env.GENTLE_PI_AGENT_HOME;
	const previousPiAgentDir = process.env.PI_CODING_AGENT_DIR;
	const temporaryPiAgentDir = mkdtempSync(join(tmpdir(), "gentle-pi-model-agent-dir-"));
	const temporaryProject = mkdtempSync(join(tmpdir(), "gentle-pi-model-project-"));

	try {
		delete process.env.GENTLE_PI_AGENT_HOME;
		process.env.PI_CODING_AGENT_DIR = temporaryPiAgentDir;
		installPackageAssets(PACKAGE_ROOT, true, ["delegation"]);

		const result = applyModelConfig(temporaryProject, {
			"gentle-ai-explore": { model: "provider/model", thinking: "high" },
		});

		assert.equal(result.updated, 2);
		const config = JSON.parse(readFileSync(join(temporaryPiAgentDir, "subagents.json"), "utf8"));
		assert.deepEqual(config.model_profiles["gentle-ai-explore"], {
			model: "provider/model",
			effort: "high",
		});
	} finally {
		if (previousAgentHome === undefined) delete process.env.GENTLE_PI_AGENT_HOME;
		else process.env.GENTLE_PI_AGENT_HOME = previousAgentHome;
		if (previousPiAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousPiAgentDir;
		rmSync(temporaryPiAgentDir, { recursive: true, force: true });
		rmSync(temporaryProject, { recursive: true, force: true });
	}
});

test("normal and forced installation copy generic agents with complete role contracts", () => {
	const previousAgentHome = process.env.GENTLE_PI_AGENT_HOME;
	const expectedTools = {
		"gentle-ai-explore": ["read", "grep", "find", "bash", "web_enable", "web_search", "source_check", "fetch_content", "get_search_content", "codemode"],
		"gentle-ai-verify": ["read", "grep", "find", "bash", "codemode", "bash_background", "job_stop", "job_list"],
	} as const;

	try {
		for (const force of [false, true]) {
			const temporaryAgentHome = mkdtempSync(join(tmpdir(), "gentle-pi-generic-agents-"));
			process.env.GENTLE_PI_AGENT_HOME = temporaryAgentHome;
			try {
				installPackageAssets(PACKAGE_ROOT, force, ["delegation"]);

				for (const [name, tools] of Object.entries(expectedTools)) {
					const packagedPath = join(PACKAGE_ROOT, "assets", "agents", `${name}.md`);
					const installedPath = join(temporaryAgentHome, "agents", `${name}.md`);
					const { name: installedName, source, tools: installedTools } = readAgentDefinition(installedPath);
					assert.equal(source, readFileSync(packagedPath, "utf8"));
					assert.equal(installedName, name);
					assert.deepEqual(installedTools, tools);
					assert.match(source, /generic ODD work/);
					assert.match(source, /Do not (?:fix findings, delegate to child agents|delegate to child agents, commit)/);
					if (name === "gentle-ai-explore") {
						assert.match(source, /Read and search only\. Do not edit, write, or mutate project state\. `bash` is for read-only inspection/);
					}
					assert.match(source, /Do not (?:edit, write|edit, write, or fix findings)/);
					// Cost/speed S4: reports are compact and never restate the task.
					assert.match(source, /compact (?:handoff|evidence handoff)/);
					assert.match(source, /Do not use review lenses\. RDD review remains independent and parent-owned\./);
					if (name === "gentle-ai-verify") {
						assert.match(source, /exact test, build, lint, or spec example commands explicitly authorized by the parent/);
						assert.match(source, /only outputs the parent explicitly identified as expected/);
						assert.match(source, /unexpected mutation as a blocker/);
						assert.match(source, /Do not claim full verification if a required browser check was omitted\./);
						assert.match(source, /Never change permissions to complete a probe\./);
						assert.match(source, /do not clean it up or fix it/);
					}
				}
			} finally {
				rmSync(temporaryAgentHome, { recursive: true, force: true });
			}
		}
	} finally {
		if (previousAgentHome === undefined) delete process.env.GENTLE_PI_AGENT_HOME;
		else process.env.GENTLE_PI_AGENT_HOME = previousAgentHome;
	}
});

test("bounded implementation routing resolves the explicit canonical fallback reference", () => {
	// S11 T2: the Delegation Triggers live in the delegation card and the Work Routing Ladder (with its
	// Simple Delegation pointer back to them) in the reference, so the pointer resolves across both files.
	const routing = ["orchestrator-delegation.md", "orchestrator-delegation-reference.md"]
		.map((file) => readFileSync(join(PACKAGE_ROOT, "assets", file), "utf8"))
		.join("\n\n");
	// S9 canon change (gentle-ai 87a3b2eb): the canonical heading is "Delegation Triggers" (no "Mandatory").
	const reference = "For bounded writes, follow the canonical Writer rule under Delegation Triggers.";
	const resolveSimpleDelegation = (source: string): string => {
		const simpleDelegation = readMarkdownSection(source, "2. Simple Delegation");
		assert.ok(simpleDelegation.split("\n").includes(reference), "Simple Delegation must name the exact canonical Writer rule");
		const canonical = readMarkdownSection(source, "Delegation Triggers");
		assertWorkerFallbackRouting(canonical, "resolved Simple Delegation");
		return canonical;
	};
	const delegationTriggers = readMarkdownSection(routing, "Delegation Triggers");

	assertWorkerFallbackRouting(resolveSimpleDelegation(routing), "Simple Delegation");
	assertWorkerFallbackRouting(delegationTriggers, "Delegation Triggers");
	assert.throws(() => resolveSimpleDelegation(routing.replace(reference, "")), /must name the exact canonical Writer rule/);
	assert.throws(() => resolveSimpleDelegation(routing.replace(reference, reference.replace("Delegation Triggers", "Other Rule"))),
		/must name the exact canonical Writer rule/);
	assert.throws(() => resolveSimpleDelegation(routing.replace("#### Delegation Triggers", "#### Missing Canonical Rule")),
		/exactly one Delegation Triggers section/);
	assert.throws(() => resolveSimpleDelegation(routing.replace("user-configured `worker`", "unspecified worker")),
		/must prefer the package-owned worker before a user-configured worker/);
	assert.doesNotMatch(
		routing,
		/non-normative compatibility quotation|former wording is retained|no-runtime inline exception|superseded by the stop requirement/,
		"model-facing routing must not retain contradictory dead prose",
	);
	assert.doesNotMatch(
		routing,
		/`generic-writer`/,
		"routing must not revive the collision-prone generic package name",
	);
});

test("orchestrator routes generic roles without static RDD lens routing", () => {
	// S11 T2: the explorer fallback binding moved from the delegation card to its reference; the card and
	// the reference together are the lazy delegation route.
	for (const files of [["orchestrator.md"], ["orchestrator-delegation.md", "orchestrator-delegation-reference.md"]]) {
		const routing = files.map((file) => readFileSync(join(PACKAGE_ROOT, "assets", file), "utf8")).join("\n\n");
		assert.match(routing, /`gentle-ai-explore`/);
		assert.match(routing, /`gentle-ai-worker`/);
		assert.match(routing, /`gentle-ai-verify`/);
		assert.match(routing, /focused test and (?:the )?suite/);
		// The Verification rule line itself must route high risk to the verifier.
		assert.match(routing, /^\d\. \*\*Verification rule\*\*[^\n]*high[- ]risk[^\n]*`gentle-ai-verify`/m);
		assert.match(routing, /missing(?: or |\/)unusable[\s\S]*native `Agent`[\s\S]*(?:the )?same read-only/);
		assert.match(routing, /report (?:the )?fallback/);
		assert.doesNotMatch(routing, /review lenses? (?:inside|only inside)|review lens routing/i);
	}

	const core = readFileSync(join(PACKAGE_ROOT, "assets", "orchestrator.md"), "utf8");
	assert.match(core, /injects the mirrored provider-bundle review execution contract/);
	assert.match(core, /this package invents no lifecycle instructions/);
});

test("pi-pretty wrapper uses cached ESM loading for compiled and pnpm symlink installs", () => {
	const wrapper = readFileSync(
		join(PACKAGE_ROOT, "extensions", "pi-pretty.ts"),
		"utf8",
	);

	assert.doesNotMatch(wrapper, /realpathSync|createRequire/);
	assert.match(wrapper, /piPrettyExtensionPromise/);
	assert.match(wrapper, /import\("@heyhuynhgiabuu\/pi-pretty"\)/);
	assert.match(wrapper, /PI_PRETTY_SUPPRESSED_TOOL_NAMES/);
	assert.match(wrapper, /quietToolsEnabled/);
});

test("Gentle Shell v5.5.0 package manifest declares the release version", () => {
	const packageJson = readPackageJson();
	assert.equal(packageJson.version, "5.5.0", "the release manifest must be explicitly pinned to v5.5.0");
	assert.equal(packageJson.scripts?.test, "node scripts/run-test-suite.mjs");
	assert.ok(packageJson.files?.includes("assets/"));
	assert.ok(packageJson.files?.includes("contracts/"));

	const verifier = readFileSync(join(PACKAGE_ROOT, "scripts", "verify-package-files.mjs"), "utf8");
	// gentle-pi#311 P5: the retired adversarial role agents must not be pinned
	// as required package files, while the append-only migration history stays.
	assert.doesNotMatch(verifier, /assets\/agents\/review-refuter\.md/);
	assert.doesNotMatch(verifier, /assets\/agents\/review-validator\.md/);
	assert.match(verifier, /assets\/migrations\/managed-assets-v0\.13\.json/);
	assert.match(verifier, /assets\/migrations\/managed-assets-v0\.14\.json/);

	const runtime = readFileSync(join(PACKAGE_ROOT, "extensions", "gentle-ai.ts"), "utf8");
	assert.doesNotMatch(runtime, /execFileSync\("git", \["(?:commit|push|tag)"/);
	assert.doesNotMatch(runtime, /execFileSync\("(?:npm|pnpm)", \["publish"/);
});

test("bounded review keeps the Judgment Day skill contract at canon metadata version 1.8", () => {
	const frontmatter = readAgentFrontmatter(
		join(PACKAGE_ROOT, "skills", "judgment-day", "SKILL.md"),
	);

	assert.match(frontmatter, /^  version: "1\.8"$/m);
	assert.doesNotMatch(frontmatter, /^  version: "1\.4"$/m);
});

test("technical reference documents dynamic Gentle AI RDD ownership and the installed permission boundary", () => {
	const reference = readFileSync(join(PACKAGE_ROOT, "docs", "readme-reference.md"), "utf8");
	for (const clause of [
		"Gentle AI dynamically supplies runtime-specific RDD instructions",
		"does not define an RDD lifecycle",
		"Dangerous-command safety remains independent and authoritative.",
		"package-managed isolated installation",
		"Project and user overrides may shadow a package asset",
	]) {
		assert.ok(reference.includes(clause), `technical reference missing dynamic RDD clause: ${clause}`);
	}
	assert.doesNotMatch(reference, /New ordinary review uses compact `gentle_review` `start -> finalize -> validate`\./);
});


test("package verification no longer requires the retired remediation actor", () => {
	assert.doesNotMatch(readFileSync(join(PACKAGE_ROOT, "scripts/verify-package-files.mjs"), "utf8"), /^\s*"assets\/agents\/sdd-remediate\.md",?$/m);
});

test("package installation retires owned sync but preserves modified copies and unrelated owners", () => {
	withIsolatedAssetHome((agentHome) => {
		installPackageAssets(agentHome, false);
		const path = join(agentHome, "agents/sdd-sync.md");
		const manifestPath = join(agentHome, "gentle-ai/managed-assets.json");
		const legacy = "Previously managed sync executor\n";
		const manifest = installedAssetManifest(agentHome);
		manifest.assets["agents/sdd-sync.md"] = sha256(legacy);
		writeFileSync(path, legacy);
		writeFileSync(manifestPath, JSON.stringify(manifest));
		installPackageAssets(agentHome, true, ["delegation"]);
		assert.equal(existsSync(path), false);
		assert.equal(installedAssetManifest(agentHome).assets["agents/sdd-sync.md"], undefined);
		writeFileSync(path, "User-modified sync instructions\n");
		writeFileSync(manifestPath, JSON.stringify(manifest));
		installPackageAssets(agentHome, true, ["delegation"]);
		assert.equal(readFileSync(path, "utf8"), "User-modified sync instructions\n");
		assert.equal(installedAssetManifest(agentHome).assets["agents/sdd-sync.md"], undefined);
	});
});
