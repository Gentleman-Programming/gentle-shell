#!/usr/bin/env node
// Sequential test-suite runner for `pnpm test` (gentle-pi#1285).
//
// `pnpm test` used to chain its three stages with `&&`, so any stage-1
// failure — including a known-flaky unit test — silently suppressed the
// provider-contract check and the runtime harness while reporting a plain
// "test failed". This runner executes every stage unconditionally, prints a
// per-stage header and a final summary, and exits non-zero when any stage
// fails. Stages are plain shell commands, so behavior stays identical on
// POSIX and Windows CI.

import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// `node --test` runs one file per CPU by default. On a 32-core host that is 32 processes loading the
// whole runtime at once, and the session job the shell ships (3 GiB committed, 64 processes) kills the
// run with `Zone Allocation failed` before the first hundred tests. The stage states its own bound.
// GENTLE_SHELL_TEST_CONCURRENCY raises it for a host or a larger job budget.
export const UNIT_TEST_CONCURRENCY_CEILING = 4;

export function unitTestConcurrency(env = process.env, parallelism = availableParallelism()) {
	const host = Number.isFinite(parallelism) && parallelism > 0 ? Math.floor(parallelism) : 1;
	const requested = Number.parseInt(env.GENTLE_SHELL_TEST_CONCURRENCY ?? "", 10);
	const wanted = Number.isFinite(requested) && requested > 0 ? requested : UNIT_TEST_CONCURRENCY_CEILING;
	return Math.max(1, Math.min(wanted, host));
}

export function unitTestStageCommand(concurrency = unitTestConcurrency(), shard = undefined) {
	return `node --experimental-strip-types --test --test-concurrency=${concurrency}${shard ? ` --test-shard=${shard}` : ""} tests/*.test.ts`;
}

export const DEFAULT_STAGES = Object.freeze([
	{ name: "unit-tests", command: unitTestStageCommand() },
	{ name: "provider-contract", command: "pnpm run check:provider-contract" },
	{ name: "runtime-harness", command: "pnpm run test:harness" },
]);

// `pnpm test --shard=<index>/<total>` splits the unit tests between CI jobs with
// Node's own sharding. The first shard also runs the later stages, once.
function shardStages(index, total) {
	const unitTests = { name: "unit-tests", command: unitTestStageCommand(undefined, `${index}/${total}`) };
	return Number(index) === 1 ? [unitTests, ...DEFAULT_STAGES.slice(1)] : [unitTests];
}

export async function runStage(stage) {
	let configHome;
	let unitTmp;
	try {
		// Unit fixtures must not inherit the terminal's Git overrides, child-session
		// identity, launcher marker, or guardrails. Later stages retain their env.
		configHome = stage.name === "unit-tests" ? mkdtempSync(join(tmpdir(), "gentle-pi-unit-config-")) : undefined;
		const env = configHome ? Object.fromEntries(Object.entries(process.env).filter(([key]) => {
			const normalizedKey = key.toUpperCase();
			return !normalizedKey.startsWith("GIT_") && !normalizedKey.startsWith("GENTLE_PI_AGENTS_") &&
				normalizedKey !== "GENTLE_PI_CONFIG_HOME" && normalizedKey !== "GENTLE_SHELL_CONFIG_HOME";
		})) : process.env;
		if (configHome) env.GENTLE_PI_CONFIG_HOME = configHome;
		// Unix sockets have short path limits; an inherited TMPDIR can already be
		// too long. Use the short system temp root on POSIX and a private directory
		// on every platform, removed even when stage setup or execution fails.
		unitTmp = configHome ? mkdtempSync(join(process.platform === "win32" ? tmpdir() : "/tmp", "gentle-pi-unit-tmp-")) : undefined;
		if (unitTmp) {
			env.TMPDIR = unitTmp;
			// Node's Windows tmpdir() uses TEMP/TMP, not TMPDIR.
			if (process.platform === "win32") {
				for (const key of Object.keys(env)) if (["TEMP", "TMP"].includes(key.toUpperCase())) delete env[key];
				env.TEMP = unitTmp;
				env.TMP = unitTmp;
			}
		}
		// Stripping GIT_* environment still leaves Git's config files, which it reads
		// by path: a host-level global ignore (e.g. ".agents/" in ~/.gitconfig or the
		// XDG ignore file) made `git add -A` inside fixtures drop an untracked
		// symlink target, so the candidate view materialized a dangling link and the
		// suite saw an ENOENT (gentle-shell#2552). Pin every remaining config source
		// to an empty file for the stage; fixtures that need identity pass -c flags.
		if (configHome) {
			const emptyGitConfig = join(configHome, "empty.gitconfig");
			writeFileSync(emptyGitConfig, "");
			env.GIT_CONFIG_GLOBAL = emptyGitConfig;
			env.GIT_CONFIG_NOSYSTEM = "1";
			// An empty GIT_CONFIG_GLOBAL does not disable Git's default ignore file:
			// it still reads $XDG_CONFIG_HOME/git/ignore, so a host ignore (e.g.
			// ".agents/") would keep dropping fixture files from `git add -A`.
			env.XDG_CONFIG_HOME = configHome;
		}
		return await new Promise((resolve) => {
			const child = spawn(stage.command, { shell: true, stdio: "inherit", env });
			child.on("close", (code) => resolve({ name: stage.name, code: code ?? 1 }));
			child.on("error", (error) => {
				console.error(`\n[${stage.name}] spawn failed: ${error.message}`);
				resolve({ name: stage.name, code: 1 });
			});
		});
	} finally {
		if (configHome) rmSync(configHome, { recursive: true, force: true });
		if (unitTmp) rmSync(unitTmp, { recursive: true, force: true });
	}
}

export async function runTestSuite(stages = DEFAULT_STAGES, { runStageImpl = runStage, write = (line) => console.log(line) } = {}) {
	const results = [];
	for (const stage of stages) {
		write(`\n=== [${stage.name}] ${stage.command} ===`);
		results.push(await runStageImpl(stage));
	}
	write("\n=== test suite summary ===");
	for (const result of results) write(`${result.code === 0 ? "PASS" : "FAIL"}  ${result.name}`);
	const failures = results.filter((result) => result.code !== 0);
	write(failures.length === 0 ? "all stages passed" : `${failures.length} stage(s) failed: ${failures.map((f) => f.name).join(", ")}`);
	return results;
}

function readStagesFromJsonPath(jsonPath) {
	const stages = JSON.parse(readFileSync(jsonPath, "utf8"));
	if (!Array.isArray(stages) || stages.some((stage) => typeof stage?.name !== "string" || typeof stage?.command !== "string")) {
		throw new Error(`stages file must be an array of { name, command } objects: ${jsonPath}`);
	}
	return stages;
}

// Direct-invocation detection must survive symlinks: Node real-paths
// `import.meta.url` but keeps `process.argv[1]` logical, so a plain equality
// check silently no-ops the whole runner (zero stages run, exit 0) when the
// script is reached through a file symlink.
function isDirectRun(argv1) {
	if (!argv1) return false;
	try {
		return realpathSync(argv1) === realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return false;
	}
}

if (isDirectRun(process.argv[1])) {
	try {
		const shard = /^--shard=(\d+)\/(\d+)$/.exec(process.argv[2] ?? "");
		const stages = shard ? shardStages(shard[1], shard[2]) : process.argv[2] ? readStagesFromJsonPath(process.argv[2]) : DEFAULT_STAGES;
		const results = await runTestSuite(stages);
		process.exitCode = results.some((result) => result.code !== 0) ? 1 : 0;
	} catch (error) {
		console.error(error instanceof Error ? error.message : error);
		process.exitCode = 1;
	}
}
