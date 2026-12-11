#!/usr/bin/env node
// End-to-end probe for #3856: does the child `--tools` value computed by the
// fork's own code let real Pi 1.9.1 reach exactly the intended MCP tool?
//
//   node --experimental-strip-types run-e2e.mjs [--root <code root>] [--only E1[,E2,E3]]
//
// --root  checkout whose lib/ computes --tools (default: this repository); E4
//         points it at the pre-fix base commit.
// --only  run just these cases.
// All scratch lives in mkdtemp directories under the OS temp dir.

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const options = parseArgs(process.argv.slice(2));
const root = resolve(options.root ?? join(here, "..", "..", ".."));
const only = options.only ? new Set(options.only.split(",")) : undefined;

const { discoverAgentsIn, AGENT_MODE } = await import(pathToFileURL(join(root, "lib", "agents-config.ts")).href);
const { childArguments } = await import(pathToFileURL(join(root, "lib", "agents-runner.ts")).href);

const MCP_TOOLS = ["mcp__fake__explore", "mcp__fake__delete_everything"];
const EXPLORE_TEXT = "FAKE_EXPLORE_RESULT";
const OVERLAY = { add: ["mcp__fake__explore"], remove: ["mcp", "codemode", "tool_search"] };

const CASES = {
	// direct exposure + exact entry: the tool is active, the sibling is never registered
	E1: { mcpConfig: "mcp.direct.json", overlay: OVERLAY, call: false, check: (d) => [
		["active contains mcp__fake__explore", d.dump.active.includes("mcp__fake__explore")],
		["mcp registry has no mcp__fake__delete_everything", !d.dump.mcp.includes("mcp__fake__delete_everything")],
	] },
	// default (codemode) exposure + exact entry: reachable through codemode, sibling absent
	E2: { mcpConfig: "mcp.default.json", overlay: OVERLAY, call: true, check: (d) => [
		["mcp__fake__explore is registered", d.dump.mcp.includes("mcp__fake__explore")],
		["codemode is active", d.dump.active.includes("codemode")],
		["mcp registry has no mcp__fake__delete_everything", !d.dump.mcp.includes("mcp__fake__delete_everything")],
		["codemode call succeeded", d.call !== undefined && d.call.isError === false],
		[`tools.mcp__fake__explore({}) returned ${EXPLORE_TEXT}`, d.script?.explore?.content?.[0]?.text === EXPLORE_TEXT],
		["ALL_TOOLS does not list delete_everything", d.script !== undefined && d.script.deleteListed === false && !d.script.allTools.some((n) => n.includes("delete_everything"))],
		["tools.mcp__fake__delete_everything does not exist in codemode", /^(undefined|absent)/.test(d.script?.deleteLookup ?? "present")],
	] },
	// `mcp` sentinel: both fake tools are registered
	E3: { mcpConfig: "mcp.default.json", overlay: undefined, call: false, check: (d) => [
		["mcp registry has mcp__fake__explore", d.dump.mcp.includes("mcp__fake__explore")],
		["mcp registry has mcp__fake__delete_everything", d.dump.mcp.includes("mcp__fake__delete_everything")],
	] },
};

const unknownCases = only ? [...only].filter((name) => !(name in CASES)) : [];
if (unknownCases.length > 0) {
	console.error(`unknown --only case(s): ${unknownCases.join(", ")}; known: ${Object.keys(CASES).join(", ")}`);
	process.exit(2);
}

let failures = 0;
for (const [name, spec] of Object.entries(CASES)) {
	if (only && !only.has(name)) continue;
	const scratch = mkdtempSync(join(tmpdir(), `gentle-e2e-${name}-`));
	try {
		const tools = computeTools(scratch, spec.overlay);
		console.log(`\n=== ${name}: --tools "${tools}"`);
		const observed = runPi(scratch, tools, spec);
		console.log(observed.dumpLine ?? "(no TOOLDUMP line)");
		if (spec.call) console.log(observed.callLine ?? "(no TOOLCALL line)");
		if (observed.script) console.log(`script result: ${JSON.stringify(observed.script)}`);
		if (!observed.dump) {
			failures++;
			console.log(`FAIL ${name}: no TOOLDUMP line; pi exit ${observed.status}\n${observed.stderr.slice(-1500)}`);
			continue;
		}
		for (const [label, ok] of spec.check(observed)) {
			console.log(`${ok ? "PASS" : "FAIL"} ${name}: ${label}`);
			if (!ok) failures++;
		}
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}
if (failures > 0) {
	console.error(`\n${failures} assertion(s) failed`);
	process.exit(1);
}
console.log("\nall assertions passed");

// --tools value from the fork's real discovery + overlay + childArguments.
function computeTools(scratch, overlay) {
	const agentsDir = join(scratch, "agents");
	const configHome = join(scratch, "config");
	const cwd = join(scratch, "cwd");
	for (const dir of [agentsDir, configHome, cwd]) mkdirSync(dir, { recursive: true });
	writeFileSync(join(agentsDir, "mapper.md"), "---\nname: mapper\ntools:\n  - read\n  - mcp\n---\nbody");
	if (overlay) writeFileSync(join(configHome, "tools.json"), JSON.stringify({ mapper: overlay }));
	const { agents, errors } = discoverAgentsIn({ cwd, home: join(scratch, "home"), configHome }, [{ dir: agentsDir, scope: "global", source: "user" }]);
	if (errors.length > 0) throw new Error(`agent discovery failed: ${JSON.stringify(errors)}`);
	const agent = agents.find((candidate) => candidate.name === "mapper");
	if (!agent) throw new Error("fixture agent mapper not discovered");
	const args = childArguments({
		agent, prompt: "probe", label: undefined, context: undefined, mode: AGENT_MODE.TASK, cwd, parentSessionId: "e2e",
		model: undefined, thinking: undefined, sessionDir: join(scratch, "sessions"), resumeSessionPath: undefined, env: {},
		mcpTools: MCP_TOOLS,
	});
	const index = args.indexOf("--tools");
	if (index < 0) throw new Error(`childArguments produced no --tools: ${JSON.stringify(args)}`);
	return args[index + 1];
}

function runPi(scratch, tools, spec) {
	const agentDir = join(scratch, "pi-agent");
	const home = join(scratch, "home");
	const work = join(scratch, "work");
	for (const dir of [agentDir, home, work]) mkdirSync(dir, { recursive: true });
	// The agent dir holds only mcp.json (server path made absolute): no auth.json, no settings.
	const template = readFileSync(join(here, spec.mcpConfig), "utf8");
	writeFileSync(join(agentDir, "mcp.json"), template.replaceAll("__FAKE_SERVER__", join(here, "fake-mcp-server.mjs")));
	const result = spawnSync("pi", [
		"--mode", "json", "-p", "--no-session", "--tools", tools,
		"--extension", join(here, "dump-tools.ts"), "--model", "fake/probe", "probe",
	], {
		cwd: work,
		encoding: "utf8",
		timeout: 90_000,
		env: { PATH: process.env.PATH, HOME: home, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1", DUMP_TOOLS_CALL: spec.call ? "1" : "0" },
	});
	const stderr = result.stderr ?? "";
	const dumpLine = stderr.split("\n").find((line) => line.startsWith("TOOLDUMP "));
	const callLine = stderr.split("\n").find((line) => line.startsWith("TOOLCALL "));
	const call = callLine ? JSON.parse(callLine.slice("TOOLCALL ".length)) : undefined;
	let script;
	if (call && !call.isError) {
		// codemode wraps the script's return value: "Script completed ... Output:\n<value>".
		const output = call.text.slice(call.text.indexOf("Output:\n") + "Output:\n".length);
		try { script = JSON.parse(output); } catch { script = undefined; }
	}
	return { status: result.status, stderr, dumpLine, callLine, dump: dumpLine ? JSON.parse(dumpLine.slice("TOOLDUMP ".length)) : undefined, call, script };
}

function parseArgs(argv) {
	const out = {};
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === "--root") out.root = argv[++i];
		else if (argv[i] === "--only") out.only = argv[++i];
		else throw new Error(`unknown argument ${argv[i]}`);
	}
	return out;
}
