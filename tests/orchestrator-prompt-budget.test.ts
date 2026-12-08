import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test, { after } from "node:test";
import {
	createBashToolDefinition, createEditToolDefinition, createReadToolDefinition, createWriteToolDefinition,
	getDocsPath, getExamplesPath, getReadmePath, loadSkillsFromDir,
} from "@earendil-works/pi-coding-agent";
import gentleAgents from "../extensions/gentle-agents.ts";
import { __testing } from "../extensions/gentle-ai.ts";
import { BACKGROUND_SUBAGENTS_FILE, BACKGROUND_SUBAGENTS_SCHEMA } from "../lib/background-subagents-policy.ts";
import { appendSystemPromptOnce } from "../lib/append-system-prompt.ts";

const root = join(import.meta.dirname, "..");
const assets = join(root, "assets");
const fixture = mkdtempSync(join(tmpdir(), "prompt-budget-"));
const policyDirectory = join(fixture, ".pi", "gentle-ai");
mkdirSync(policyDirectory, { recursive: true });
writeFileSync(join(policyDirectory, BACKGROUND_SUBAGENTS_FILE), JSON.stringify({ schema: BACKGROUND_SUBAGENTS_SCHEMA, policy: "off" }));
after(() => rmSync(fixture, { recursive: true, force: true }));
const core = __testing.renderOrchestratorPrompt(assets).replaceAll(assets, "/fixture/assets");

type Declaration = { name: string; description: string; parameters: unknown; promptSnippet?: string; promptGuidelines?: string[] };
const tools = new Map<string, Declaration>();
const pi = {
	on() {}, registerCommand() {}, registerShortcut() {}, registerMessageRenderer() {}, registerEntryRenderer() {},
	events: { on() {}, emit() {} },
	registerTool(tool: Declaration) { tools.set(tool.name, tool); },
};
gentleAgents(pi as never, { GENTLE_PI_CONFIG_HOME: fixture }, { home: fixture, agentHome: fixture });
const names = ["orchestrator_session_id", "orchestrator_list", "subagent_run"];
const selected = names.map(name => {
	const tool = tools.get(name);
	assert.ok(tool, `missing registered tool ${name}`);
	return { name: tool.name, description: tool.description, parameters: tool.parameters };
});
const declarationBytes = Buffer.byteLength(JSON.stringify(selected), "utf8");

function withoutDescriptions(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(withoutDescriptions);
	if (value && typeof value === "object") {
		return Object.fromEntries(Object.entries(value).filter(([key]) => key !== "description")
			.map(([key, entry]) => [key, withoutDescriptions(entry)]));
	}
	return value;
}

test("rendered orchestrator core and selected declarations fit the byte budget", t => {
	const prompt = Buffer.byteLength(core, "utf8");
	const total = prompt + declarationBytes;
	t.diagnostic(`rendered core ${prompt} B + declarations ${declarationBytes} B = ${total} B`);
	// Issue #2935 (user decision): 16,600 -> 16,700 B with the canonical core budget raise to 9,350 B,
	// so the resolved-skill-read exception keeps the full confinement wording.
	// cost-speed-painpoints S5 (T4): subagent_run states what admission rejects and the core dropped its duplicate
	// Identity Contract pointer; measured 16,674 -> 16,694 B: 16,700 -> 16,694 B.
	// cost-speed-painpoints S15 P7 (S7): the classified-work sentence of orchestrator_session_id became conditional; 16,694 -> 16,691 B.
	// cost-speed-painpoints S15 P5a: always-on verdicts C7, C9, C12, X1, X3 and C8; 16,691 -> 16,683 B.
	// cost-speed P14 (PD-81): the core's Evidence-budget lookup number matches the runtime; 16,683 -> 16,671 B.
	// #3188: orchestrator_session_id state also accepts a JSON string (same validation), +18 B structural anyOf
	// variant with no added description text; 16,671 -> 16,689 B.
	// fix/temp-dir-exemption (user decision 2026-11-16): the confinement clause exempts the OS temp directory; approved up to 16,864 B, measured 16,689 -> 16,859 B.
	assert.ok(total <= 16859, `rendered core ${prompt} B + declarations ${declarationBytes} B = ${total} B`);
});

// Pi 1.4 does not export its pure system assembler from the package root.
// Deliberately use its installed internal module for this test; a missing or
// changed seam must fail rather than silently falling back to a proxy.
test("fixed primary host system assembly fits the byte budget", async t => {
	const dist = dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent")));
	const assembler = await import(pathToFileURL(join(dist, "core", "system-prompt.js")).href);
	assert.equal(typeof assembler.buildSystemPrompt, "function", "Pi system assembler unavailable");
	const activeTools = ["read", "bash", "edit", "write", ...names];
	const harness = __testing.buildGentlePrompt("gentleman", fixture, activeTools, undefined, "tui");
	assert.match(harness, /Background subagent policy: off/);
	assert.match(harness, /Receipt-driven development: unknown \(native status unavailable\)/);
	const review = __testing.readMirroredReviewContractFragment();
	assert.ok(review, "verified mirrored review fragment must be present");
	const { skills, diagnostics } = loadSkillsFromDir({ dir: join(root, "skills", "work-unit-commits"), source: "fixture" });
	assert.equal(diagnostics.length, 0);
	assert.equal(skills.length, 1);
	const builtins = [createReadToolDefinition(fixture), createBashToolDefinition(fixture), createEditToolDefinition(fixture), createWriteToolDefinition(fixture)];
	const registered = [...builtins, ...names.map(name => tools.get(name)!)];
	const toolSnippets = Object.fromEntries(registered.filter(tool => tool.promptSnippet).map(tool => [tool.name, tool.promptSnippet]));
	const toolGuidelines = Object.fromEntries(registered.filter(tool => tool.promptGuidelines).map(tool => [tool.name, tool.promptGuidelines]));
	const options = { appendSystemPrompt: "" };
	appendSystemPromptOnce(options, `\n\n${harness}`);
	appendSystemPromptOnce(options, `\n\n${review}`);
	const system: string = assembler.buildSystemPrompt({
		cwd: fixture, selectedTools: activeTools, toolSnippets, toolGuidelines,
		...options, skills,
	});
	for (const [label, fragment] of [["harness", harness], ["review contract", review]]) {
		assert.equal(system.split(fragment.replace(/^\n+/, "")).length - 1, 1, `complete ${label} must appear exactly once`);
	}
	const replacements: Array<[string, string]> = [
		[getReadmePath(), "/fixture/pi/README.md"], [getDocsPath(), "/fixture/pi/docs"],
		[getExamplesPath(), "/fixture/pi/examples"], [assets, "/fixture/assets"],
		[join(root, "skills"), "/fixture/skills"], [fixture, "/fixture/cwd"],
		[dirname(dist), "/fixture/pi"],
	];
	let normalized = system;
	for (const [path, replacement] of replacements) {
		normalized = normalized.replaceAll(path, replacement).replaceAll(path.replaceAll("\\", "/"), replacement);
	}
	const bytes = Buffer.byteLength(normalized, "utf8");
	t.diagnostic(`assembled system ${bytes} B; selected declarations ${declarationBytes} B`);
	assert.ok(bytes <= 40000, `assembled system: ${bytes} B`);
});

test("fixed harness is independent of ambient background policy", () => {
	const previous = process.env.GENTLE_PI_BACKGROUND_SUBAGENTS;
	const activeTools = ["read", "bash", "edit", "write", ...names];
	const rendered: string[] = [];
	try {
		for (const policy of ["off", "on"]) {
			process.env.GENTLE_PI_BACKGROUND_SUBAGENTS = policy;
			const harness = __testing.buildGentlePrompt("gentleman", fixture, activeTools, undefined, "tui");
			assert.match(harness, /Background subagent policy: off/);
			rendered.push(harness);
		}
		assert.equal(rendered[0], rendered[1]);
	} finally {
		if (previous === undefined) delete process.env.GENTLE_PI_BACKGROUND_SUBAGENTS;
		else process.env.GENTLE_PI_BACKGROUND_SUBAGENTS = previous;
	}
});

const schemaDigests: Record<string, string> = {
	// #3188: intentional structural change — state also accepts a JSON string
	// (parsed and validated with the same rules as the object form).
	// #3488: intentional structural change — drop `uniqueItems: true` from
	// workDescriptorSchema (`tags`/`refs`) for OpenAI Responses / Copilot
	// compatibility; lib/orchestrator-work.ts still enforces uniqueness at runtime.
	orchestrator_session_id: "d261a9cf5cdf0306b63532c1afb98311499877411cafa0e4293c8e39e45ab49b",
	orchestrator_list: "fe50d306a023bfaf20fddeb8696a3e62b84534b02efb6d699f9991b129a709fa",
	subagent_run: "9ca24df487776bf12ed6c29f20755bbc6383702397209c914ac8ff1f70f374d0",
};
for (const tool of selected) {
	test(`${tool.name} schema retains its non-description contract`, () => {
		const digest = createHash("sha256").update(JSON.stringify(withoutDescriptions(tool.parameters))).digest("hex");
		assert.equal(digest, schemaDigests[tool.name]);
	});
}

function findSchemaKeyPaths(value: unknown, targetKey: string, path: string): string[] {
	if (Array.isArray(value)) {
		return value.flatMap((item, index) => findSchemaKeyPaths(item, targetKey, `${path}[${index}]`));
	}
	if (!value || typeof value !== "object") return [];
	const matches: string[] = [];
	for (const [key, entry] of Object.entries(value)) {
		const nextPath = `${path}.${key}`;
		if (key === targetKey) matches.push(nextPath);
		matches.push(...findSchemaKeyPaths(entry, targetKey, nextPath));
	}
	return matches;
}

// #3488: OpenAI Responses / GitHub Copilot reject tool schemas containing `uniqueItems`
// (`Unimplemented keys: ["uniqueItems"]`); runtime validation in lib/orchestrator-work.ts
// enforces uniqueness on `tags` and `refs` instead.
test("registered gentle-agents tool schemas omit uniqueItems while preserving array bounds (#3488)", () => {
	assert.ok(tools.has("subagent_run"), "subagent_run must be registered");
	assert.ok(tools.has("orchestrator_session_id"), "orchestrator_session_id must be registered");
	const uniqueItemPaths = [...tools.values()].flatMap(tool =>
		findSchemaKeyPaths(tool.parameters, "uniqueItems", `${tool.name}.parameters`),
	);
	assert.deepEqual(uniqueItemPaths, []);

	type ArrayProp = { type?: unknown; maxItems?: unknown; items?: unknown };
	type WorkProps = { tags?: ArrayProp; refs?: ArrayProp };
	const subagentWork = (tools.get("subagent_run")!.parameters as { properties: { work: { properties: WorkProps } } }).properties.work.properties;
	const stateVariants = (tools.get("orchestrator_session_id")!.parameters as { properties: { state: { anyOf: Array<{ properties?: { work?: { properties: WorkProps & { tasks: { additionalProperties: { properties: WorkProps } } } } } }> } } }).properties.state.anyOf;
	const sessionWork = stateVariants.find(variant => variant.properties?.work)?.properties?.work?.properties;
	assert.ok(sessionWork, "orchestrator_session_id must expose state.work schema");
	for (const [label, props] of [
		["subagent_run.work", subagentWork],
		["orchestrator_session_id.state.work", sessionWork],
		["orchestrator_session_id.state.work.tasks", sessionWork.tasks.additionalProperties.properties],
	] as const) {
		assert.equal(props.tags?.type, "array", `${label}.tags type`);
		assert.equal(props.tags?.maxItems, 8, `${label}.tags maxItems`);
		assert.deepEqual(props.tags?.items, { type: "string", maxLength: 64 }, `${label}.tags items`);
		assert.equal(props.refs?.type, "array", `${label}.refs type`);
		assert.equal(props.refs?.maxItems, 8, `${label}.refs maxItems`);
		assert.equal((props.refs?.items as { type?: unknown })?.type, "object", `${label}.refs items type`);
	}
});
