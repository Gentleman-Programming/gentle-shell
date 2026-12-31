import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import * as fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import test from "node:test";
import {
	CHANNEL_SCHEMA,
	GENTLE_AI_MODULE,
	MainChannelError,
	buildMainGentleAi,
	channelStatePath,
	installOwner,
	mainChannelAdapter,
	mainVersion,
	packMainShell,
	readChannel,
	resolveMainCommit,
	runUpgrade,
	writeChannel,
} from "../scripts/main-channel.mjs";
import { artifactFor } from "../scripts/installer-downloads.mjs";

const SHELL_SHA = "6e7e3a18f794223396527a54c7c36d19c7d236c6";
const AI_SHA = "1f9d5e6423e37f7d2316859045f379ba9b5d8c3a";
const PSEUDO = "v5.0.1-0.20261008202137-1f9d5e6423e3";
const LIST_FAILURE = "go: github.com/gentleman-programming/gentle-ai/v5@v5.0.1-0.20261008202137-1f9d5e6423e3: module lookup failed";
const posixOnly = { skip: process.platform === "win32" };

function sandbox() {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "main-channel-")));
	const home = join(root, "home");
	mkdirSync(home);
	return { root, home, ctx: { env: {}, home }, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}
type Call = { command: string; argv: string[]; options: { env?: Record<string, string>; cwd?: string } };

// Emulates the Go and binary invocations buildMainGentleAi makes, each driven by
// what `go list -m -json` resolves, what the binary embeds, and what it prints.
function gentleAiBuildRun(world: {
	commit: string;
	listVersion?: string;
	originHash?: string;
	embeddedVersion?: string;
	probeVersion?: string;
	listFails?: boolean;
}) {
	const { commit, listVersion = "v5.0.0", originHash = commit, embeddedVersion = listVersion, probeVersion = listVersion.replace(/^v/, ""), listFails = false } = world;
	const calls: Call[] = [];
	const run = async (command: string, argv: string[], options: Call["options"]) => {
		calls.push({ command, argv, options });
		if (argv[0] === "install") {
			mkdirSync(options.env!.GOBIN, { recursive: true });
			writeFileSync(join(options.env!.GOBIN, "gentle-ai"), "#!/bin/sh\n", { mode: 0o755 });
			// The win32 build path copies gentle-ai.exe; the extra file is inert elsewhere.
			writeFileSync(join(options.env!.GOBIN, "gentle-ai.exe"), "#!/bin/sh\n", { mode: 0o755 });
			return { code: 0, stdout: "" };
		}
		if (argv[0] === "list") {
			if (listFails) return { code: 1, stdout: "", stderrTail: `${LIST_FAILURE}\n` };
			return { code: 0, stdout: JSON.stringify({ Path: GENTLE_AI_MODULE, Version: listVersion,
				Origin: { VCS: "git", URL: "https://github.com/gentleman-programming/gentle-ai", Hash: originHash, Ref: "refs/tags/v5.0.0" } }) };
		}
		if (argv[0] === "version" && argv[1] === "-m") {
			return { code: 0, stdout: `${command} (binary)\n\tmod\t${GENTLE_AI_MODULE}\t${embeddedVersion}\th1:J8EluS7QrfM+m3vmQlF26B/shZRjD6rBfsKtrABL5mc=\n` };
		}
		return { code: 0, stdout: `gentle-ai ${probeVersion}\n` };
	};
	return { calls, run };
}

test("channel state defaults to release and round-trips a main record", async () => {
	const s = sandbox();
	try {
		assert.equal(channelStatePath(s.ctx), join(s.home, ".pi", "gentle-ai", "channel.json"));
		assert.equal(channelStatePath({ env: { GENTLE_PI_CONFIG_HOME: join(s.root, "cfg") }, home: s.home }), join(s.root, "cfg", "channel.json"));
		assert.deepEqual(await readChannel(s.ctx, fsPromises), { channel: "release" });
		await writeChannel(s.ctx, { channel: "main", shellCommit: SHELL_SHA, gentleAiCommit: AI_SHA }, fsPromises);
		assert.deepEqual(JSON.parse(readFileSync(channelStatePath(s.ctx), "utf8")),
			{ schema: CHANNEL_SCHEMA, channel: "main", shellCommit: SHELL_SHA, gentleAiCommit: AI_SHA });
		assert.deepEqual(await readChannel(s.ctx, fsPromises), { channel: "main", shellCommit: SHELL_SHA, gentleAiCommit: AI_SHA });
	} finally { s.cleanup(); }
});

test("a malformed channel state fails closed instead of falling back to release", async () => {
	const s = sandbox();
	try {
		mkdirSync(join(s.home, ".pi", "gentle-ai"), { recursive: true });
		for (const bad of ["not json", JSON.stringify({ schema: CHANNEL_SCHEMA, channel: "nightly" }),
			JSON.stringify({ schema: CHANNEL_SCHEMA, channel: "main", shellCommit: "abc", gentleAiCommit: AI_SHA })]) {
			writeFileSync(channelStatePath(s.ctx), bad);
			await assert.rejects(readChannel(s.ctx, fsPromises), (error: MainChannelError) => error.code === "channel-state-invalid");
		}
	} finally { s.cleanup(); }
});

/** git's smart HTTP ref advertisement (pkt-lines), as github.com answers `info/refs?service=git-upload-pack`. */
const pkt = (line: string) => (Buffer.byteLength(line) + 4).toString(16).padStart(4, "0") + line;
const CAPABILITIES = "\0multi_ack side-band-64k symref=HEAD:refs/heads/main object-format=sha1 agent=git/github";
const OTHER_SHA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const refsBody = (...lines: string[]) => `${pkt("# service=git-upload-pack\n")}0000${lines.map((line) => pkt(`${line}\n`)).join("")}0000`;
const mainRefs = (sha: string) => refsBody(`${sha} HEAD${CAPABILITIES}`, `${sha} refs/heads/main`);
const answer = (body: string, status = 200) => ({ ok: status === 200, status, arrayBuffer: async () => new TextEncoder().encode(body).buffer });

test("the latest main commit comes from the repository's git ref advertisement, not the rate-limited API", async () => {
	const urls: string[] = [];
	const fetch = async (url: string) => {
		urls.push(url);
		return answer(mainRefs(SHELL_SHA));
	};
	assert.equal(await resolveMainCommit("Gentleman-Programming/gentle-shell", { fetch }), SHELL_SHA);
	assert.deepEqual(urls, ["https://github.com/Gentleman-Programming/gentle-shell.git/info/refs?service=git-upload-pack"]);
});

test("only the exact refs/heads/main names the main commit", async () => {
	const resolve = (body: string) => resolveMainCommit("Gentleman-Programming/gentle-shell", { fetch: async () => answer(body) });
	assert.equal(await resolve(refsBody(`${OTHER_SHA} HEAD${CAPABILITIES}`, `${OTHER_SHA} refs/heads/fix/ñandú`, `${OTHER_SHA} refs/heads/feature/refs/heads/main`,
		`${SHELL_SHA} refs/heads/main`, `${OTHER_SHA} refs/heads/main2`, `${OTHER_SHA} refs/heads/x/main`, `${OTHER_SHA} refs/pull/1/head`, `${OTHER_SHA} refs/tags/main`)), SHELL_SHA);
	// The first ref carries the capabilities after a NUL, even when it is main itself.
	assert.equal(await resolve(refsBody(`${SHELL_SHA} refs/heads/main${CAPABILITIES}`, `${OTHER_SHA} refs/heads/main2`)), SHELL_SHA);
});

test("a ref advertisement without a trustworthy main fails closed and names the repository and HTTP status", async () => {
	const complete = mainRefs(SHELL_SHA);
	const missing = refsBody(`${OTHER_SHA} HEAD${CAPABILITIES}`, `${OTHER_SHA} refs/heads/main2`, `${OTHER_SHA} refs/heads/x/main`, `${OTHER_SHA} refs/pull/1/head`);
	for (const [name, response, status] of [
		["non-OK status", answer(complete, 403), 403],
		["missing main", answer(missing), 200],
		["cut inside a line", answer(complete.slice(0, -10)), 200],
		["cut between lines, after main", answer(complete.slice(0, -4)), 200],
		["cut after the service header", answer(`${pkt("# service=git-upload-pack\n")}0000`), 200],
		["main instead of the service header", answer(`${pkt(`${SHELL_SHA} refs/heads/main\n`)}00000000`), 200],
		["main before the ref section", answer(`${pkt("# service=git-upload-pack\n")}${pkt(`${OTHER_SHA} refs/heads/main\n`)}0000${pkt(`${SHELL_SHA} refs/heads/main\n`)}0000`), 200],
		["empty", answer(""), 200],
		["not pkt-lines", answer(`<html>${SHELL_SHA} refs/heads/main</html>`), 200],
		["invalid line length", answer(complete.replace(/0000$/, "00030000")), 200],
		["short SHA", answer(mainRefs("abc123")), 200],
		["oversized", { ok: true, status: 200, arrayBuffer: async () => Buffer.concat([Buffer.from(complete.slice(0, -4)), Buffer.from(pkt(`${OTHER_SHA} refs/tags/${"x".repeat(60_000)}\n`).repeat(200)), Buffer.from("0000")]) }, 200],
		["connection lost in the body", { ok: true, status: 200, arrayBuffer: async () => { throw new TypeError("terminated"); } }, 200],
	] as const) {
		await assert.rejects(resolveMainCommit("Gentleman-Programming/gentle-shell", { fetch: async () => response }), (error: MainChannelError) => {
			assert.equal(error.code, "main-commit-unavailable", name);
			assert.equal(error.message, `main-commit-unavailable: GitHub did not return the latest main commit of Gentleman-Programming/gentle-shell (HTTP ${status})`, name);
			return true;
		});
	}
	await assert.rejects(resolveMainCommit("Gentleman-Programming/gentle-shell", { fetch: async () => { throw new TypeError("fetch failed"); } }),
		{ message: "main-commit-unavailable: the latest main commit of Gentleman-Programming/gentle-shell could not be fetched" });
});

test("a main version marks the release version with the commit", () => {
	assert.equal(mainVersion("4.0.0", SHELL_SHA), "4.0.0-main.6e7e3a18f794");
});

test("the Gentle Shell main package is packed from the exact commit without prepack, after building Tower", async () => {
	const s = sandbox();
	try {
		const calls: Call[] = [];
		let downloaded = "";
		let packed: { version: string; scripts: Record<string, string | undefined> } | null = null;
		const fetch = async (url: string) => {
			downloaded = url;
			return { ok: true, status: 200, arrayBuffer: async () => new TextEncoder().encode("archive").buffer };
		};
		const run = async (command: string, argv: string[], options: Call["options"]) => {
			calls.push({ command, argv, options });
			if (argv[0] === "-xzf") {
				const target = argv[argv.indexOf("-C") + 1];
				writeFileSync(join(target, "package.json"), JSON.stringify({ name: "gentle-pi", version: "4.0.0",
					scripts: { prepack: "pnpm test", prepare: "x", postinstall: "node scripts/install-gentle-ai.mjs",
						"build:tower": "cd web/tower && pnpm build" } }));
			} else if (argv[0] === "run" && argv[1] === "build:tower") {
				const dist = join(options.cwd!, "web", "tower", "dist");
				mkdirSync(dist, { recursive: true });
				writeFileSync(join(dist, "index.html"), "<!doctype html><title>tower</title>");
			} else {
				packed = JSON.parse(readFileSync(join(options.cwd!, "package.json"), "utf8"));
				assert.ok(existsSync(join(options.cwd!, "web", "tower", "dist", "index.html")), "pack sees the Tower build");
				const destination = argv[argv.indexOf("--pack-destination") + 1];
				writeFileSync(join(destination, "gentle-pi-4.0.0-main.6e7e3a18f794.tgz"), "tgz");
			}
			return { code: 0, stdout: "" };
		};
		const tgz = await packMainShell({ commit: SHELL_SHA, ctx: s.ctx, fetch, run, pnpm: { command: "/bin/pnpm", prefix: [] }, fs: fsPromises });
		assert.equal(downloaded, `https://codeload.github.com/Gentleman-Programming/gentle-shell/tar.gz/${SHELL_SHA}`);
		assert.equal(tgz, join(s.home, ".pi", "gentle-ai", "main", "packages", "gentle-pi-4.0.0-main.6e7e3a18f794.tgz"));
		assert.ok(existsSync(tgz));
		const pnpmCalls = calls.filter((call) => call.command === "/bin/pnpm");
		assert.deepEqual(pnpmCalls.map((call) => call.argv.slice(0, 2)), [["run", "build:tower"], ["pack", "--pack-destination"]]);
		assert.ok(packed);
		assert.equal(packed.version, "4.0.0-main.6e7e3a18f794");
		assert.equal(packed.scripts.prepack, undefined);
		assert.equal(packed.scripts.prepare, undefined);
		assert.equal(packed.scripts.postinstall, "node scripts/install-gentle-ai.mjs");
		assert.equal(existsSync(join(s.home, ".pi", "gentle-ai", "main", ".source")), false, "the extracted source is removed");
	} finally { s.cleanup(); }
});

test("a failed or empty Gentle Tower build refuses to pack the main package", async () => {
	const s = sandbox();
	try {
		const fetch = async () => ({ ok: true, status: 200, arrayBuffer: async () => new TextEncoder().encode("archive").buffer });
		const writeManifest = (argv: string[]) => {
			writeFileSync(join(argv[argv.indexOf("-C") + 1], "package.json"), JSON.stringify({ name: "gentle-pi", version: "4.0.0",
				scripts: { "build:tower": "false" } }));
		};
		const failed = async (command: string, argv: string[], options: Call["options"]) => {
			if (argv[0] === "-xzf") {
				writeManifest(argv);
				return { code: 0, stdout: "" };
			}
			if (argv[0] === "run" && argv[1] === "build:tower") {
				return { code: 1, stdout: "", stderrTail: "vite: build failed\n" };
			}
			assert.fail(`pack must not run after a failed Tower build (${command} ${argv.join(" ")}; cwd=${options.cwd})`);
		};
		await assert.rejects(packMainShell({ commit: SHELL_SHA, ctx: s.ctx, fetch, run: failed, pnpm: { command: "/bin/pnpm", prefix: [] }, fs: fsPromises }),
			(error: MainChannelError) => error.code === "main-shell-tower-build-failed" && error.cause instanceof Error
				&& error.cause.message === "vite: build failed");
		const missing = async (command: string, argv: string[], options: Call["options"]) => {
			if (argv[0] === "-xzf") {
				writeManifest(argv);
				return { code: 0, stdout: "" };
			}
			if (argv[0] === "run" && argv[1] === "build:tower") return { code: 0, stdout: "ok" };
			assert.fail(`pack must not run without web/tower/dist (${command} ${argv.join(" ")}; cwd=${options.cwd})`);
		};
		await assert.rejects(packMainShell({ commit: SHELL_SHA, ctx: s.ctx, fetch, run: missing, pnpm: { command: "/bin/pnpm", prefix: [] }, fs: fsPromises }),
			(error: MainChannelError) => error.code === "main-shell-tower-build-failed"
				&& /web\/tower\/dist\/index\.html/.test(error.message));
	} finally { s.cleanup(); }
});

// Run 38061123855: with Git for Windows' usr\bin first on PATH, MSYS tar reads `D:\...` as a remote host.
test("on Windows the source archive is extracted by System32's tar.exe by absolute path; POSIX keeps tar from PATH", async () => {
	const windowsTar = win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
	for (const [platform, expected] of [["win32", windowsTar], ["linux", "tar"], ["darwin", "tar"]]) {
		const s = sandbox();
		try {
			const extracts: string[] = [];
			const fetch = async () => ({ ok: true, status: 200, arrayBuffer: async () => new TextEncoder().encode("archive").buffer });
			const run = async (command: string, argv: string[], options: Call["options"]) => {
				if (argv[0] === "-xzf") {
					extracts.push(command);
					writeFileSync(join(argv[argv.indexOf("-C") + 1], "package.json"), JSON.stringify({ name: "gentle-pi", version: "4.0.0" }));
				} else if (argv[0] === "run" && argv[1] === "build:tower") {
					const dist = join(options.cwd!, "web", "tower", "dist");
					mkdirSync(dist, { recursive: true });
					writeFileSync(join(dist, "index.html"), "<!doctype html><title>tower</title>");
				} else {
					writeFileSync(join(argv[argv.indexOf("--pack-destination") + 1], "gentle-pi-4.0.0-main.6e7e3a18f794.tgz"), "tgz");
					assert.ok(options.cwd);
				}
				return { code: 0, stdout: "" };
			};
			await packMainShell({ commit: SHELL_SHA, ctx: s.ctx, fetch, run, pnpm: { command: "/bin/pnpm", prefix: [] }, fs: fsPromises, platform });
			assert.deepEqual(extracts, [expected], platform);
		} finally { s.cleanup(); }
	}
});

test("a failed source extraction or Go build keeps the command's bounded stderr tail as the error's cause", async () => {
	const s = sandbox();
	try {
		const tail = "tar (child): Cannot connect to D: resolve failed\ntar: Error is not recoverable: exiting now\n";
		const requested: Array<number | undefined> = [];
		const fetch = async () => ({ ok: true, status: 200, arrayBuffer: async () => new TextEncoder().encode("archive").buffer });
		const tar = async (_command: string, _argv: string[], options: { stderrTail?: number }) => {
			requested.push(options.stderrTail);
			return { code: 2, stdout: "", stderrTail: tail };
		};
		await assert.rejects(packMainShell({ commit: SHELL_SHA, ctx: s.ctx, fetch, run: tar, pnpm: { command: "/bin/pnpm", prefix: [] }, fs: fsPromises, platform: "linux" }),
			(error: MainChannelError) => error.code === "main-shell-pack-failed" && error.cause instanceof Error && error.cause.message === tail.trim());
		const go = "go: downloading github.com/gentleman-programming/gentle-ai/v5\ngo: verifying module: checksum mismatch\n";
		const build = async (_command: string, _argv: string[], options: { stderrTail?: number }) => {
			requested.push(options.stderrTail);
			return { code: 1, stdout: "", stderrTail: go };
		};
		await assert.rejects(buildMainGentleAi({ commit: AI_SHA, ctx: s.ctx, platform: "linux", goPath: "/go/bin/go", run: build, fs: fsPromises }),
			(error: MainChannelError) => error.code === "main-gentle-ai-build-failed" && error.cause instanceof Error && error.cause.message === go.trim());
		assert.deepEqual(requested, [4096, 4096]);
		// Without any stderr the error has no cause, as before.
		await assert.rejects(buildMainGentleAi({ commit: AI_SHA, ctx: s.ctx, platform: "linux", goPath: "/go/bin/go", run: async () => ({ code: 1, stdout: "" }), fs: fsPromises }),
			(error: MainChannelError) => error.code === "main-gentle-ai-build-failed" && error.cause === undefined);
	} finally { s.cleanup(); }
});

test("Gentle AI main is built from the exact commit through Go's checksum database and registered as the override", posixOnly, async () => {
	const s = sandbox();
	try {
		const goPath = join(s.root, "go", "bin", "go");
		const { calls, run } = gentleAiBuildRun({ commit: AI_SHA, listVersion: PSEUDO });
		const built = await buildMainGentleAi({ commit: AI_SHA, ctx: s.ctx, platform: "darwin", goPath, run, fs: fsPromises });
		const install = calls[0];
		assert.equal(install.command, goPath);
		assert.deepEqual(install.argv, ["install", `github.com/gentleman-programming/gentle-ai/v5/cmd/gentle-ai@${AI_SHA}`]);
		assert.deepEqual(calls[1].argv, ["list", "-m", "-json", `github.com/gentleman-programming/gentle-ai/v5@${AI_SHA}`]);
		for (const [key, value] of Object.entries({ GOPROXY: "https://proxy.golang.org", GOSUMDB: "sum.golang.org", GOTOOLCHAIN: "local",
			GOFLAGS: "-modcacherw", GONOSUMDB: "", GOPRIVATE: "", GOINSECURE: "", GOENV: "off", GOWORK: "off" })) assert.equal(install.options.env![key], value, key);
		assert.equal(built.binaryPath, join(s.home, ".pi", "gentle-ai", "main", "gentle-ai", AI_SHA, "gentle-ai"));
		assert.equal(built.version, "5.0.1-0.20261008202137-1f9d5e6423e3");
		assert.deepEqual(JSON.parse(readFileSync(join(s.home, ".pi", "gentle-ai", "dev-binary.json"), "utf8")),
			{ schema: "gentle-pi.dev-binary/v1", path: built.binaryPath });
	} finally { s.cleanup(); }
});

// #2301: when main's HEAD is exactly a tag commit, Go stamps the tag (v5.0.0), not a
// pseudo-version, so the suffix check alone rejects every tagged release.
test("a main commit that is exactly a release tag is accepted when Go resolves that tag to the commit", posixOnly, async () => {
	const s = sandbox();
	try {
		const TAGGED = "4acaf4241beae1e0c977c92dfe406a270f8d40de";
		const { run } = gentleAiBuildRun({ commit: TAGGED, listVersion: "v5.0.0", originHash: TAGGED });
		const built = await buildMainGentleAi({ commit: TAGGED, ctx: s.ctx, platform: "darwin", goPath: "/go/bin/go", run, fs: fsPromises });
		assert.equal(built.binaryPath, join(s.home, ".pi", "gentle-ai", "main", "gentle-ai", TAGGED, "gentle-ai"));
		assert.equal(built.version, "5.0.0");
		assert.deepEqual(JSON.parse(readFileSync(join(s.home, ".pi", "gentle-ai", "dev-binary.json"), "utf8")),
			{ schema: "gentle-pi.dev-binary/v1", path: built.binaryPath });
	} finally { s.cleanup(); }
});

test("a go list whose Origin.Hash names another commit is rejected, and the build is removed", posixOnly, async () => {
	const s = sandbox();
	try {
		const OTHER = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
		const { run } = gentleAiBuildRun({ commit: AI_SHA, listVersion: PSEUDO, originHash: OTHER });
		await assert.rejects(buildMainGentleAi({ commit: AI_SHA, ctx: s.ctx, platform: "darwin", goPath: "/go/bin/go", run, fs: fsPromises }),
			(error: MainChannelError) => error.code === "main-gentle-ai-unverified" && error.message.includes(OTHER) && error.message.includes(AI_SHA.slice(0, 12)));
		assert.equal(existsSync(join(s.home, ".pi", "gentle-ai", "dev-binary.json")), false);
		assert.equal(existsSync(join(s.home, ".pi", "gentle-ai", "main", "gentle-ai", AI_SHA)), false);
		assert.equal(existsSync(join(s.home, ".pi", "gentle-ai", "main", ".build")), false);
	} finally { s.cleanup(); }
});

test("a binary whose embedded module version differs from what Go resolved is rejected and never registered", posixOnly, async () => {
	const s = sandbox();
	try {
		const { run } = gentleAiBuildRun({ commit: AI_SHA, listVersion: PSEUDO, embeddedVersion: "v5.0.2" });
		await assert.rejects(buildMainGentleAi({ commit: AI_SHA, ctx: s.ctx, platform: "darwin", goPath: "/go/bin/go", run, fs: fsPromises }),
			(error: MainChannelError) => error.code === "main-gentle-ai-unverified");
		assert.equal(existsSync(join(s.home, ".pi", "gentle-ai", "dev-binary.json")), false);
		assert.equal(existsSync(join(s.home, ".pi", "gentle-ai", "main", "gentle-ai", AI_SHA)), false);
	} finally { s.cleanup(); }
});

test("a failed go list is rejected as unverified, with its stderr tail as the cause, and nothing is registered", posixOnly, async () => {
	const s = sandbox();
	try {
		const { run } = gentleAiBuildRun({ commit: AI_SHA, listVersion: PSEUDO, listFails: true });
		await assert.rejects(buildMainGentleAi({ commit: AI_SHA, ctx: s.ctx, platform: "darwin", goPath: "/go/bin/go", run, fs: fsPromises }),
			(error: MainChannelError) => error.code === "main-gentle-ai-unverified" && error.cause instanceof Error && error.cause.message === LIST_FAILURE);
		assert.equal(existsSync(join(s.home, ".pi", "gentle-ai", "dev-binary.json")), false);
		assert.equal(existsSync(join(s.home, ".pi", "gentle-ai", "main", "gentle-ai", AI_SHA)), false);
	} finally { s.cleanup(); }
});

// Rebuilding a commit that is already registered (a rerun wizard step, a lost
// channel record) must not delete the working override when verification fails.
for (const [name, failure] of Object.entries({
	"go list fails": { listFails: true },
	"the embedded version differs": { embeddedVersion: "v5.0.2" },
	"the reported version differs": { probeVersion: "5.0.1-0.20261008202137-aaaaaaaaaaaa" },
})) test(`a registered build of the same commit survives a rebuild whose verification fails because ${name}`, posixOnly, async () => {
	const s = sandbox();
	try {
		const directory = join(s.home, ".pi", "gentle-ai", "main", "gentle-ai", AI_SHA);
		const binary = join(directory, "gentle-ai");
		const registration = join(s.home, ".pi", "gentle-ai", "dev-binary.json");
		mkdirSync(directory, { recursive: true });
		writeFileSync(binary, "#!/bin/sh\n# registered\n", { mode: 0o755 });
		const record = JSON.stringify({ schema: "gentle-pi.dev-binary/v1", path: binary });
		writeFileSync(registration, record);
		const { run } = gentleAiBuildRun({ commit: AI_SHA, listVersion: PSEUDO, ...failure });
		await assert.rejects(buildMainGentleAi({ commit: AI_SHA, ctx: s.ctx, platform: "darwin", goPath: "/go/bin/go", run, fs: fsPromises }),
			(error: MainChannelError) => error.code === "main-gentle-ai-unverified");
		assert.equal(readFileSync(binary, "utf8"), "#!/bin/sh\n# registered\n");
		assert.equal(readFileSync(registration, "utf8"), record);
		assert.deepEqual(readdirSync(join(s.home, ".pi", "gentle-ai", "main", "gentle-ai")), [AI_SHA]);
		assert.equal(existsSync(join(s.home, ".pi", "gentle-ai", "main", ".build")), false);
	} finally { s.cleanup(); }
});

test("go list and go version -m run with the same sealed environment and cwd as go install", posixOnly, async () => {
	const s = sandbox();
	try {
		const goPath = join(s.root, "go", "bin", "go");
		const { calls, run } = gentleAiBuildRun({ commit: AI_SHA, listVersion: PSEUDO });
		await buildMainGentleAi({ commit: AI_SHA, ctx: s.ctx, platform: "darwin", goPath, run, fs: fsPromises });
		const sealed = { GOPROXY: "https://proxy.golang.org", GOSUMDB: "sum.golang.org", GOTOOLCHAIN: "local",
			GOFLAGS: "-modcacherw", GONOSUMDB: "", GOPRIVATE: "", GOINSECURE: "", GOENV: "off", GOWORK: "off" };
		const goCalls = calls.filter((call) => call.command === goPath);
		assert.deepEqual(goCalls.map((call) => call.argv[0]), ["install", "list", "version"]);
		for (const call of goCalls) {
			assert.equal(call.options.cwd, join(s.home, ".pi", "gentle-ai", "main", ".build"), call.argv.join(" "));
			for (const [key, value] of Object.entries(sealed)) assert.equal(call.options.env![key], value, `${key} for ${call.argv.join(" ")}`);
		}
	} finally { s.cleanup(); }
});

// #3645: exactly the six proxy names cross the seal, on every Go invocation
// (install, list, version -m share the one environment), and nothing else.
test("Gentle AI main build passes only the six proxy variables from the parent env to Go", async () => {
	const s = sandbox();
	try {
		const goPath = join(s.root, "go", "bin", "go");
		const { calls, run } = gentleAiBuildRun({ commit: AI_SHA, listVersion: PSEUDO });
		const ctx = { env: {
			HTTPS_PROXY: "http://proxy-upper.example:3128",
			HTTP_PROXY: "http://proxy-upper-http.example:3128",
			NO_PROXY: "localhost,proxy.golang.org",
			https_proxy: "http://proxy-lower.example:3128",
			http_proxy: "http://proxy-lower-http.example:3128",
			no_proxy: "localhost,example.com",
			UNRELATED_SECRET: "must-not-reach-go",
		}, home: s.home };
		// win32 on a Windows host so dev-binary registration skips the POSIX-exec check the mock cannot set there.
		const platform = process.platform === "win32" ? "win32" : "darwin";
		await buildMainGentleAi({ commit: AI_SHA, ctx, platform, goPath, run, fs: fsPromises });
		const goCalls = calls.filter((call) => call.command === goPath);
		assert.deepEqual(goCalls.map((call) => call.argv[0]), ["install", "list", "version"]);
		for (const call of goCalls) {
			assert.equal(call.options.env!.HTTPS_PROXY, "http://proxy-upper.example:3128", call.argv.join(" "));
			assert.equal(call.options.env!.HTTP_PROXY, "http://proxy-upper-http.example:3128", call.argv.join(" "));
			assert.equal(call.options.env!.NO_PROXY, "localhost,proxy.golang.org", call.argv.join(" "));
			assert.equal(call.options.env!.https_proxy, "http://proxy-lower.example:3128", call.argv.join(" "));
			assert.equal(call.options.env!.http_proxy, "http://proxy-lower-http.example:3128", call.argv.join(" "));
			assert.equal(call.options.env!.no_proxy, "localhost,example.com", call.argv.join(" "));
			assert.equal(call.options.env!.UNRELATED_SECRET, undefined, call.argv.join(" "));
			assert.equal(call.options.env!.GOPROXY, "https://proxy.golang.org", call.argv.join(" "));
			assert.equal(call.options.env!.GOSUMDB, "sum.golang.org", call.argv.join(" "));
		}
	} finally { s.cleanup(); }
});

test("Gentle AI main build leaves proxy variables absent when the parent env has none", async () => {
	const s = sandbox();
	try {
		const goPath = join(s.root, "go", "bin", "go");
		const { calls, run } = gentleAiBuildRun({ commit: AI_SHA, listVersion: PSEUDO });
		const platform = process.platform === "win32" ? "win32" : "darwin";
		await buildMainGentleAi({ commit: AI_SHA, ctx: s.ctx, platform, goPath, run, fs: fsPromises });
		const goCalls = calls.filter((call) => call.command === goPath);
		assert.ok(goCalls.length > 0);
		for (const call of goCalls) {
			for (const name of ["HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy"]) {
				assert.equal(call.options.env![name], undefined, `${name} stays absent for ${call.argv.join(" ")}`);
			}
			assert.equal(call.options.env!.GOPROXY, "https://proxy.golang.org", call.argv.join(" "));
		}
	} finally { s.cleanup(); }
});

test("a Gentle AI build whose reported version differs from the resolved module version is rejected and never registered", posixOnly, async () => {
	const s = sandbox();
	try {
		const { run } = gentleAiBuildRun({ commit: AI_SHA, listVersion: PSEUDO, probeVersion: "5.0.1-0.20261008202137-aaaaaaaaaaaa" });
		await assert.rejects(buildMainGentleAi({ commit: AI_SHA, ctx: s.ctx, platform: "darwin", goPath: "/go/bin/go", run, fs: fsPromises }),
			(error: MainChannelError) => error.code === "main-gentle-ai-unverified");
		assert.equal(existsSync(join(s.home, ".pi", "gentle-ai", "dev-binary.json")), false);
		assert.equal(existsSync(join(s.home, ".pi", "gentle-ai", "main", "gentle-ai", AI_SHA)), false);
	} finally { s.cleanup(); }
});

test("the runner adapter resolves commits and records the channel through the given network and files", async () => {
	const s = sandbox();
	try {
		const urls: string[] = [];
		const adapter = mainChannelAdapter({ fs: fsPromises, fetch: async (url: string) => {
			urls.push(url);
			return answer(mainRefs(AI_SHA));
		} });
		assert.equal(await adapter.resolveCommit("Gentleman-Programming/gentle-ai"), AI_SHA);
		assert.deepEqual(urls, ["https://github.com/Gentleman-Programming/gentle-ai.git/info/refs?service=git-upload-pack"]);
		await adapter.writeChannel(s.ctx, { channel: "main", shellCommit: SHELL_SHA, gentleAiCommit: AI_SHA });
		assert.deepEqual(await readChannel(s.ctx, fsPromises), { channel: "main", shellCommit: SHELL_SHA, gentleAiCommit: AI_SHA });
	} finally { s.cleanup(); }
});

test("the owner of an installation is pnpm under PNPM_HOME, npm only inside npm's global root, otherwise unknown", () => {
	const roots = { pnpmHome: "/u/Library/pnpm", npmRoot: "/u/.local/lib/node_modules" };
	assert.equal(installOwner({ ...roots, packageRoot: "/u/Library/pnpm/global/v11/x/node_modules/gentle-pi" }), "pnpm");
	assert.equal(installOwner({ ...roots, packageRoot: "/u/.local/lib/node_modules/gentle-pi" }), "npm");
	for (const packageRoot of ["/u/work/gentle-pi", "/u/.local/lib/node_modules", "/u/.local/lib/node_modules/other/gentle-pi"]) {
		assert.equal(installOwner({ ...roots, packageRoot }), null, packageRoot);
	}
	assert.equal(installOwner({ pnpmHome: null, npmRoot: null, packageRoot: "/u/.local/lib/node_modules/gentle-pi" }), null);
});

test("installOwner attributes another named package, such as the scoped Pi, the same way", () => {
	const roots = { pnpmHome: "/u/Library/pnpm", npmRoot: "/u/.local/lib/node_modules", name: "@earendil-works/pi-coding-agent" };
	assert.equal(installOwner({ ...roots, packageRoot: "/u/.local/lib/node_modules/@earendil-works/pi-coding-agent" }), "npm");
	assert.equal(installOwner({ ...roots, packageRoot: "/u/Library/pnpm/global/v11/x/node_modules/@earendil-works/pi-coding-agent" }), "pnpm");
	for (const packageRoot of ["/u/.local/lib/node_modules/gentle-pi", "/u/.local/lib/node_modules/@earendil-works",
		"/u/.local/share/mise/installs/pi/lib/node_modules/@earendil-works/pi-coding-agent"]) {
		assert.equal(installOwner({ ...roots, packageRoot }), null, packageRoot);
	}
});

test("installOwner follows Windows paths on any host: backslashes and case-insensitive roots", () => {
	const roots = { pnpmHome: "C:\\Users\\u\\AppData\\Local\\pnpm", npmRoot: "C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules",
		name: "@earendil-works/pi-coding-agent", platform: "win32" };
	assert.equal(installOwner({ ...roots, packageRoot: "C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\@earendil-works\\pi-coding-agent" }), "npm");
	assert.equal(installOwner({ ...roots, packageRoot: "c:\\users\\U\\appdata\\roaming\\NPM\\Node_Modules\\@Earendil-Works\\Pi-Coding-Agent" }), "npm");
	assert.equal(installOwner({ ...roots, packageRoot: "C:\\Users\\u\\AppData\\Local\\PNPM\\global\\v11\\x\\node_modules\\@earendil-works\\pi-coding-agent" }), "pnpm");
	for (const packageRoot of ["C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\other\\@earendil-works\\pi-coding-agent",
		"C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules", "D:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\@earendil-works\\pi-coding-agent",
		"C:\\Users\\u\\AppData\\Local\\pnpm"]) {
		assert.equal(installOwner({ ...roots, packageRoot }), null, packageRoot);
	}
	// POSIX paths keep their exact case.
	assert.equal(installOwner({ pnpmHome: null, npmRoot: "/u/lib/node_modules", packageRoot: "/u/lib/node_modules/Gentle-Pi", platform: "linux" }), null);
});

// `gentle-shell upgrade --channel main` after the installer provided its own pinned Go.
const NEW_AI = "2222222222222222222222222222222222222222";
/** A main install whose Gentle Shell is current, so only Gentle AI is rebuilt with Go. */
async function upgradeWorld({ userGo = null as string | null, pinned = false, acquireFails = false }) {
	const s = sandbox();
	const goDirectory = join(s.home, ".pi", "gentle-ai", "tools", "go", "1.25.14");
	const pinnedGo = join(goDirectory, "go", "bin", "go");
	if (pinned) {
		mkdirSync(join(goDirectory, "go", "bin"), { recursive: true, mode: 0o700 });
		chmodSync(goDirectory, 0o700);
		writeFileSync(pinnedGo, "#!/bin/sh\n", { mode: 0o755 });
		writeFileSync(join(goDirectory, ".gentle-shell-go"), `${artifactFor("go", "darwin", "arm64").url}\n`);
	}
	await writeChannel(s.ctx, { channel: "main", shellCommit: SHELL_SHA, gentleAiCommit: AI_SHA }, fsPromises);
	const calls: Call[] = [];
	const fetch = async (url: string) => answer(mainRefs(url.includes("/gentle-ai.git/info/refs") ? NEW_AI : SHELL_SHA));
	const run = async (command: string, argv: string[], options: Call["options"]) => {
		calls.push({ command, argv, options });
		const isGo = command === "/usr/bin/go" || command === pinnedGo;
		const pseudo = (commit: string) => `v5.0.1-0.20261008202137-${commit.slice(0, 12)}`;
		if (isGo && argv[0] === "version" && argv[1] === "-m") return { code: 0, stdout: `${command} (binary)\n\tmod\t${GENTLE_AI_MODULE}\t${pseudo(NEW_AI)}\th1:J8EluS7QrfM+m3vmQlF26B/shZRjD6rBfsKtrABL5mc=\n` };
		if (isGo && argv[0] === "list") {
			const requested = argv[3].slice(`${GENTLE_AI_MODULE}@`.length);
			return { code: 0, stdout: JSON.stringify({ Path: GENTLE_AI_MODULE, Version: pseudo(requested), Origin: { VCS: "git", URL: "https://github.com/gentleman-programming/gentle-ai", Hash: requested } }) };
		}
		if (command === "/usr/bin/go" && argv[0] === "version") return { code: 0, stdout: `go version ${userGo === "devel" ? "devel go1.26-abc" : `go${userGo}`} darwin/arm64\n` };
		if (argv[0] === "install") {
			mkdirSync(options.env!.GOBIN, { recursive: true });
			writeFileSync(join(options.env!.GOBIN, "gentle-ai"), "#!/bin/sh\n", { mode: 0o755 });
			return { code: 0, stdout: "" };
		}
		return { code: 0, stdout: `gentle-ai 5.0.1-0.20261008202137-${NEW_AI.slice(0, 12)}\n` };
	};
	const which = async (name: string) => (name === "pnpm" || (name === "go" && userGo !== null) ? `/usr/bin/${name}` : null);
	// The verified download itself is acquireGo's (installer-downloads tests); here it only publishes the pinned path.
	const acquired: string[] = [];
	const acquireGo = async () => {
		acquired.push(pinnedGo);
		// As acquireGo fails: wrapped, with the reason as its cause.
		if (acquireFails) throw new Error("Go verified acquisition failed; nothing was published", { cause: new Error("Conflicting Go destination: /x") });
		return { goPath: pinnedGo, version: "1.25.14", acquired: true };
	};
	const upgrade = (progressStream?: { write: (chunk: string) => void }) => runUpgrade({ progressStream, args: ["--channel", "main"], ctx: s.ctx, platform: "darwin", arch: "arm64", packageRoot: join(s.root, "pkg"),
		currentVersion: "4.0.0-main.6e7e3a18f794", adapters: { fetch, run, fs: fsPromises, which, acquireGo }, out: () => {} });
	const builtWith = () => calls.find((call) => call.argv[0] === "install")?.command;
	return { ...s, calls, pinnedGo, upgrade, builtWith, acquired };
}

test("main upgrade shows active stages and clears progress before a build error", posixOnly, async () => {
	const w = await upgradeWorld({ acquireFails: true });
	const frames: string[] = [];
	try {
		await assert.rejects(w.upgrade({ write: chunk => frames.push(chunk) }), /getting the pinned Go/);
		assert.match(frames.join(""), /Checking main revisions/);
		assert.match(frames.join(""), /Building Gentle AI/);
		assert.equal(frames.at(-1), "\r\x1b[2K");
	} finally { w.cleanup(); }
});

test("upgrading main uses the installer's pinned Go when the user's Go is missing, older or cannot be checked, and leaves the user's Go as it is", posixOnly, async () => {
	for (const userGo of [null, "1.24.0", "devel"]) {
		const w = await upgradeWorld({ userGo, pinned: true });
		try {
			assert.equal(await w.upgrade(), 0);
			assert.equal(w.builtWith(), w.pinnedGo, String(userGo));
			// The user's Go only reported its version.
			assert.deepEqual(w.calls.filter((call) => call.command === "/usr/bin/go").map((call) => call.argv), userGo ? [["version"]] : []);
			assert.deepEqual(w.acquired, [], "an already published pinned Go is reused");
		} finally { w.cleanup(); }
	}
});

test("upgrading main keeps using a user's Go that meets the requirement, even next to the pinned Go", posixOnly, async () => {
	const w = await upgradeWorld({ userGo: "1.26.0", pinned: true });
	try {
		assert.equal(await w.upgrade(), 0);
		assert.equal(w.builtWith(), "/usr/bin/go");
	} finally { w.cleanup(); }
});

test("upgrading main without a usable Go downloads the installer's pinned Go once, only to build", posixOnly, async () => {
	for (const userGo of [null, "1.24.0", "devel"]) {
		const w = await upgradeWorld({ userGo });
		try {
			assert.equal(await w.upgrade(), 0);
			assert.deepEqual(w.acquired, [w.pinnedGo], String(userGo));
			assert.equal(w.builtWith(), w.pinnedGo, String(userGo));
			assert.deepEqual(w.calls.filter((call) => call.command === "/usr/bin/go").map((call) => call.argv), userGo ? [["version"]] : []);
		} finally { w.cleanup(); }
	}
});

test("upgrading main stops before building when the pinned Go cannot be downloaded", posixOnly, async () => {
	const w = await upgradeWorld({ userGo: "devel", acquireFails: true });
	try {
		await assert.rejects(w.upgrade(), (error: MainChannelError) => error.code === "main-requires-tools" &&
			error.message.includes("Go 1.25.14") && error.message.includes("Conflicting Go destination: /x") && !error.message.includes("network"));
		assert.equal(w.builtWith(), undefined);
	} finally { w.cleanup(); }
});
