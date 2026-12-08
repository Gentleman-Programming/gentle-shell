import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import {
	AGENT_MODE,
	PROVIDER_REVIEW_ROLES,
	THINKING_LEVEL,
	agentDirectories,
	discoverAgents,
	findUnconfiguredModelProfiles,
	loadAgentsConfig,
	loadAgentsConfigLayers,
	parseAgentDefinition,
	parseAgentsConfig,
	parseFrontmatter,
	parseModelRef,
	resolveAgentProfile,
	resolveAgentProfileWithFallback,
	staleRoutingKeys,
	removeRoutingKeys,
	removeRoutingKeysFromProfilesFile,
	unmatchedProfileKeys,
	withPinnedModelProfiles,
} from "../lib/agents-config.ts";
import type { AgentProfilesFile } from "../lib/agent-profiles.ts";
import { THINKING_LEVELS } from "../lib/model-routing-authority.ts";

// Gentle Agents configuration: markdown agent definitions (the same files
// gentle-ai installs) and subagents.json, both parsed without touching pi.

const root = mkdtempSync(join(tmpdir(), "gentle-agents-config-"));
after(() => rmSync(root, { recursive: true, force: true }));

const EXPLORER = `---
name: gentle-ai-explore
description: Read-only exploration and mapping.
model: openai-codex/gpt-5.6-terra
thinking: high
tools:
  - read
  - grep
---

You are the read-only explorer.
Map files and return a compressed handoff.
`;

test("parseFrontmatter reads scalars, inline lists, and block lists, and keeps the body", () => {
	const { data, body } = parseFrontmatter("---\nname: a\ntools: [read, grep]\nlist:\n  - one\n  - two\nquoted: \"x: y\"\n---\nBody here\n");
	assert.deepEqual(data, { name: "a", tools: ["read", "grep"], list: ["one", "two"], quoted: "x: y" });
	assert.equal(body, "Body here");
	assert.deepEqual(parseFrontmatter("no frontmatter"), { data: {}, body: "no frontmatter" });
});

test("parseModelRef splits provider/id and accepts a bare id", () => {
	assert.deepEqual(parseModelRef("openai-codex/gpt-5.6-terra"), { provider: "openai-codex", id: "gpt-5.6-terra" });
	assert.deepEqual(parseModelRef("sonnet"), { provider: undefined, id: "sonnet" });
	assert.equal(parseModelRef("   "), undefined);
});

test("parseAgentDefinition builds a definition from the gentle-ai agent format", () => {
	const agent = parseAgentDefinition(EXPLORER, "/home/x/.pi/agent/agents/gentle-ai-explore.md", "global");
	assert.ok(!("error" in agent));
	assert.equal(agent.name, "gentle-ai-explore");
	assert.equal(agent.description, "Read-only exploration and mapping.");
	assert.deepEqual(agent.model, { provider: "openai-codex", id: "gpt-5.6-terra" });
	assert.equal(agent.thinking, "high");
	assert.deepEqual(agent.tools, ["read", "grep"]);
	assert.equal(agent.mode, undefined);
	assert.equal(agent.scope, "global");
	assert.match(agent.instructions, /^You are the read-only explorer\./);
});

test("parseAgentDefinition accepts effort and subagent_mode aliases, csv tools, and names from the file", () => {
	const agent = parseAgentDefinition("---\ndescription: d\neffort: low\nsubagent_mode: background\ntools: read, bash\n---\nbody", "/p/.pi/agents/worker.md", "project");
	assert.ok(!("error" in agent));
	assert.equal(agent.name, "worker");
	assert.equal(agent.thinking, "low");
	assert.equal(agent.mode, AGENT_MODE.BACKGROUND);
	assert.deepEqual(agent.tools, ["read", "bash"]);
});

test("parseAgentDefinition rejects unknown thinking levels, modes, and empty bodies", () => {
	assert.match((parseAgentDefinition("---\nname: a\nthinking: extreme\n---\nbody", "/a.md", "global") as { error: string }).error, /thinking "extreme"/);
	assert.match((parseAgentDefinition("---\nname: a\nsubagent_mode: forever\n---\nbody", "/a.md", "global") as { error: string }).error, /mode "forever"/);
	assert.match((parseAgentDefinition("---\nname: a\n---\n   \n", "/a.md", "global") as { error: string }).error, /no instructions/);
});

test("runtime thinking levels stay aligned with model routing authority", () => {
	assert.deepEqual(Object.values(THINKING_LEVEL), THINKING_LEVELS);
	assert.equal(THINKING_LEVEL.MAX, "max");
});

test("parseAgentDefinition accepts max through every thinking alias", () => {
	for (const field of ["thinking", "effort", "thinking_level"]) {
		const agent = parseAgentDefinition(`---\nname: worker\n${field}: max\n---\nbody`, "/worker.md", "global");
		assert.ok(!("error" in agent), `${field} must accept max`);
		assert.equal(agent.thinking, "max");
	}
});

test("discoverAgents retains max definitions instead of falling back to medium", () => {
	const home = join(root, "max-home");
	const cwd = join(root, "max-project");
	const agentHome = join(home, ".pi", "agent");
	for (const dir of ["agents", "subagents"]) mkdirSync(join(agentHome, dir), { recursive: true });
	writeFileSync(join(agentHome, "agents", "worker.md"), "---\nname: worker\nthinking: medium\n---\nlegacy worker");
	writeFileSync(join(agentHome, "subagents", "worker.md"), "---\nname: worker\nthinking: max\n---\nselected worker");
	writeFileSync(join(agentHome, "subagents.json"), JSON.stringify({ model_profiles: { worker: { model: "openai-codex/gpt-5.6-luna", effort: "max" } } }));
	const { agents, errors } = discoverAgents({ cwd, home });
	assert.deepEqual(errors, []);
	assert.equal(agents.length, 1);
	assert.equal(agents[0].thinking, "max");
	assert.equal(agents[0].instructions, "selected worker");
	const resolved = resolveAgentProfile(agents[0], loadAgentsConfig({ cwd, home }));
	assert.equal(resolved.model?.id, "gpt-5.6-luna");
	assert.equal(resolved.thinking, "max");
	assert.equal(resolved.source.thinking, "profile");
});

test("max defaults and model profiles preserve routing precedence", () => {
	const bare = parseAgentDefinition("---\nname: worker\n---\nbody", "/worker.md", "global");
	const medium = parseAgentDefinition("---\nname: worker\nthinking: medium\n---\nbody", "/worker.md", "global");
	assert.ok(!("error" in bare));
	assert.ok(!("error" in medium));
	for (const field of ["default_effort", "default_thinking_level", "default_thinking"]) {
		const config = parseAgentsConfig({ [field]: "max" }, undefined);
		assert.equal(config.defaultThinking, "max");
		assert.equal(resolveAgentProfile(bare, config).thinking, "max");
		assert.equal(resolveAgentProfile(bare, config).source.thinking, "default");
		assert.equal(resolveAgentProfile(medium, config).thinking, "medium");
	}
	for (const field of ["effort", "thinking"]) {
		const global = { model_profiles: { worker: { [field]: "max" } } };
		const config = parseAgentsConfig(global, { model_profiles: { worker: { model: "openai-codex/gpt-5.6-luna" } } });
		assert.equal(config.modelProfiles.worker.thinking, "max");
		assert.equal(resolveAgentProfile(medium, config).thinking, "max");
		assert.equal(resolveAgentProfile(medium, config).source.thinking, "profile");
	}
	const override = parseAgentsConfig(
		{ model_profiles: { worker: { model: "openai-codex/gpt-5.6-luna", effort: "high" } } },
		{ model_profiles: { worker: { effort: "max" } } },
	);
	assert.equal(override.modelProfiles.worker.thinking, "max");
	assert.equal(resolveAgentProfile(medium, override).thinking, "max");
	assert.equal(resolveAgentProfile(medium, override).model?.id, "gpt-5.6-luna");
});

test("discoverAgents merges the four directories with project over global and subagents over agents", () => {
	const home = join(root, "home");
	const cwd = join(root, "project");
	for (const dir of [".pi/agent/agents", ".pi/agent/subagents"]) mkdirSync(join(home, dir), { recursive: true });
	for (const dir of [".pi/agents", ".pi/subagents"]) mkdirSync(join(cwd, dir), { recursive: true });
	writeFileSync(join(home, ".pi/agent/agents/explore.md"), EXPLORER);
	writeFileSync(join(home, ".pi/agent/agents/shared.md"), "---\ndescription: global agents\n---\nglobal");
	writeFileSync(join(home, ".pi/agent/subagents/shared.md"), "---\ndescription: global subagents\n---\nglobal sub");
	writeFileSync(join(cwd, ".pi/agents/shared.md"), "---\ndescription: project agents\n---\nproject");
	writeFileSync(join(cwd, ".pi/agents/broken.md"), "---\nthinking: nope\n---\nx");
	writeFileSync(join(cwd, ".pi/agents/notes.txt"), "ignored");
	const { agents, errors } = discoverAgents({ cwd, home });
	assert.deepEqual(agents.map((agent) => `${agent.name}:${agent.description}:${agent.scope}`), ["gentle-ai-explore:Read-only exploration and mapping.:global", "shared:project agents:project"]);
	assert.equal(errors.length, 1);
	assert.match(errors[0], /broken\.md/);
	assert.deepEqual(discoverAgents({ cwd: join(root, "empty"), home: join(root, "nohome") }), { agents: [], errors: [], notices: [] });
});

test("profile agent roots isolate global definitions and subagents.json while explicit homes keep their fallback", () => {
	const cwd = join(root, "profile-project");
	const principal = join(root, "pi-principal", "agent");
	const lab = join(root, "pi-lab", "agent");
	for (const [agentHome, name, model] of [[principal, "principal", "openai/principal"], [lab, "lab", "openai/lab"]] as const) {
		mkdirSync(join(agentHome, "agents"), { recursive: true });
		writeFileSync(join(agentHome, "agents", `${name}.md`), `---\ndescription: ${name}\n---\n${name}`);
		writeFileSync(join(agentHome, "subagents.json"), JSON.stringify({ default_model: model }));
	}
	assert.deepEqual(agentDirectories({ cwd, home: join(root, "legacy-home"), agentHome: principal }).slice(0, 2).map(({ dir }) => dir), [join(principal, "agents"), join(principal, "subagents")]);
	assert.deepEqual(discoverAgents({ cwd, home: join(root, "legacy-home"), agentHome: principal }).agents.map((agent) => agent.name), ["principal"]);
	assert.deepEqual(discoverAgents({ cwd, home: join(root, "legacy-home"), agentHome: lab }).agents.map((agent) => agent.name), ["lab"]);
	assert.equal(loadAgentsConfig({ cwd, home: join(root, "legacy-home"), agentHome: principal }).defaultModel?.id, "principal");
	assert.equal(loadAgentsConfig({ cwd, home: join(root, "legacy-home"), agentHome: lab }).defaultModel?.id, "lab");
	assert.equal(agentDirectories({ cwd, home: join(root, "legacy-home") })[0].dir, join(root, "legacy-home", ".pi", "agent", "agents"));
});

test("parseAgentsConfig applies defaults, validates values, and silently ignores the retired total-timeout key", () => {
	const config = parseAgentsConfig({ default_model: "openai-codex/gpt-6-astra", default_effort: "medium", max_concurrency: 3, timeout_ms: 1000, stall_timeout_ms: 12_000, model_profiles: { explore: { model: "openai-codex/gpt-5.6-terra", effort: "high" } } }, { max_concurrency: 2, timeout_ms: 500, model_profiles: { explore: { effort: "low" }, worker: { model: "anthropic/claude-sonnet-5" } } });
	assert.deepEqual(config.defaultModel, { provider: "openai-codex", id: "gpt-6-astra" });
	assert.equal(config.defaultThinking, "medium");
	assert.equal(config.maxConcurrency, 2);
	assert.equal(config.stallTimeoutMs, 12_000);
	assert.equal("timeoutMs" in config, false, "legacy timeout_ms must not become an active runtime setting");
	assert.deepEqual(config.modelProfiles.explore, { model: { provider: "openai-codex", id: "gpt-5.6-terra" }, thinking: "low" });
	assert.deepEqual(config.modelProfiles.worker, { model: { provider: "anthropic", id: "claude-sonnet-5" }, thinking: undefined });
	const defaults = parseAgentsConfig(undefined, undefined);
	assert.equal(defaults.maxConcurrency, 5);
	assert.equal("timeoutMs" in defaults, false);
	assert.equal(defaults.stallTimeoutMs, 4 * 60_000);
	assert.equal(defaults.defaultMode, AGENT_MODE.TASK);
	assert.equal(defaults.historyMaxTasks, 200);
	assert.equal(parseAgentsConfig({ max_concurrency: "many", default_effort: "wild", default_mode: "background" }, undefined).maxConcurrency, 5);
	assert.equal(parseAgentsConfig({ default_mode: "background" }, undefined).defaultMode, AGENT_MODE.BACKGROUND);
});

test("parseAgentsConfig resolves the tool-call stall ceiling above the idle silence budget", () => {
	const defaults = parseAgentsConfig(undefined, undefined);
	assert.equal(defaults.stallTimeoutMs, 4 * 60_000);
	assert.equal(defaults.toolStallTimeoutMs, 30 * 60_000);
	const explicit = parseAgentsConfig({ stall_timeout_ms: 12_000, tool_stall_timeout_ms: 20 * 60_000 }, undefined);
	assert.equal(explicit.stallTimeoutMs, 12_000);
	assert.equal(explicit.toolStallTimeoutMs, 20 * 60_000);
	const projectWins = parseAgentsConfig({ tool_stall_timeout_ms: 20 * 60_000 }, { tool_stall_timeout_ms: 15 * 60_000 });
	assert.equal(projectWins.toolStallTimeoutMs, 15 * 60_000);
	for (const invalid of ["forever", 0, -1, 12.5, null]) {
		assert.equal(parseAgentsConfig({ tool_stall_timeout_ms: invalid }, undefined).toolStallTimeoutMs, 30 * 60_000, `invalid tool_stall_timeout_ms ${String(invalid)} must fall back to the default`);
	}
	assert.equal(parseAgentsConfig({ stall_timeout_ms: 45 * 60_000, tool_stall_timeout_ms: 1_000 }, undefined).toolStallTimeoutMs, 45 * 60_000, "the tool ceiling must never fall below the idle budget");
});

test("S18: parseAgentsConfig reads the verifier's total budget in minutes, 60 by default", () => {
	assert.equal(parseAgentsConfig(undefined, undefined).verifyBudgetMs, 60 * 60_000);
	assert.equal(parseAgentsConfig({ verify_budget_minutes: 90 }, undefined).verifyBudgetMs, 90 * 60_000);
	assert.equal(parseAgentsConfig({ verify_budget_minutes: 90 }, { verify_budget_minutes: 20 }).verifyBudgetMs, 20 * 60_000, "the project wins");
	for (const invalid of ["long", 0, -5, 1.5, null]) {
		assert.equal(parseAgentsConfig({ verify_budget_minutes: invalid }, undefined).verifyBudgetMs, 60 * 60_000, `invalid verify_budget_minutes ${String(invalid)} must fall back to the default`);
	}
});

test("parseAgentsConfig bounds the delivered child report at 16,384 bytes unless report_max_bytes says otherwise", () => {
	assert.equal(parseAgentsConfig(undefined, undefined).reportMaxBytes, 16_384);
	assert.equal(parseAgentsConfig({ report_max_bytes: 8_192 }, undefined).reportMaxBytes, 8_192);
	assert.equal(parseAgentsConfig({ report_max_bytes: 8_192 }, { report_max_bytes: 32_768 }).reportMaxBytes, 32_768);
	for (const invalid of ["big", 0, -1, 12.5, null]) {
		assert.equal(parseAgentsConfig({ report_max_bytes: invalid }, undefined).reportMaxBytes, 16_384, `invalid report_max_bytes ${String(invalid)} must fall back to the default`);
	}
});

test("resolveAgentProfile prefers the profile, then the definition, then the defaults", () => {
	const config = parseAgentsConfig({ default_model: "openai-codex/gpt-6-astra", default_effort: "medium", model_profiles: { "gentle-ai-explore": { effort: "high" } } }, undefined);
	const explore = parseAgentDefinition(EXPLORER, "/x/explore.md", "global");
	assert.ok(!("error" in explore));
	assert.deepEqual(resolveAgentProfile(explore, config), { model: { provider: "openai-codex", id: "gpt-5.6-terra" }, thinking: "high", source: { model: "definition", thinking: "profile" } });
	const bare = parseAgentDefinition("---\nname: bare\n---\nbody", "/x/bare.md", "global");
	assert.ok(!("error" in bare));
	assert.deepEqual(resolveAgentProfile(bare, config), { model: { provider: "openai-codex", id: "gpt-6-astra" }, thinking: "medium", source: { model: "default", thinking: "default" } });
	assert.deepEqual(resolveAgentProfile(bare, parseAgentsConfig(undefined, undefined)).source, { model: "unresolved", thinking: "unresolved" });
});

test("a pinned profile replaces subagent routing and leaves every other default alone", () => {
	const global = parseAgentsConfig(
		{
			default_model: "openai-codex/gpt-6-astra",
			default_effort: "medium",
			default_mode: "background",
			max_concurrency: 3,
			model_profiles: { explore: { model: "openai-codex/gpt-5.6-terra", effort: "low" } },
		},
		{ model_profiles: { worker: { model: "anthropic/claude-sonnet-5" } } },
	);
	const pinned = withPinnedModelProfiles(global, { worker: { model: "openai/alpha", thinking: "minimal" } });
	assert.deepEqual(pinned.modelProfiles, {
		worker: { model: { provider: "openai", id: "alpha" }, thinking: "minimal" },
	});
	// Materialized global routing must not survive into a pinned repository: that
	// leak is exactly the conflict a per-repository pin exists to remove.
	assert.equal("explore" in pinned.modelProfiles, false);
	// A pin redirects subagent routing only; the orchestrator routing and every
	// operational default stay global.
	assert.deepEqual({ ...pinned, modelProfiles: global.modelProfiles }, global);
	// No pin, and no pin-shaped input, mean today's routing by identity.
	assert.equal(withPinnedModelProfiles(global, undefined), global);
	// A pinned profile that mentions no role still replaces the routing, so a
	// repository can pin "everything inherits" without touching the global store.
	assert.deepEqual(withPinnedModelProfiles(global, {}).modelProfiles, {});
});

// Issue #2196 rework (PR #2233 maintainer decision): role keys that name no
// discovered agent must be reported, with a did-you-mean suggestion, instead of
// being silently ignored while the child inherits the orchestrator model.
test("unmatchedProfileKeys reports profile keys that match no discovered agent", () => {
	const worker = {
		name: "gentle-ai-worker",
		description: "",
		filePath: "/x/worker.md",
		scope: "global" as const,
		instructions: "",
		model: undefined,
		thinking: undefined,
		mode: undefined,
		tools: [],
	};
	const explore = { ...worker, name: "gentle-ai-explore" };
	const profiles = {
		worker: { model: { provider: "nan", id: "glm5.3" }, thinking: undefined },
		WORKER: { model: { provider: "nan", id: "glm5.3" }, thinking: undefined },
		review_risk: { model: undefined, thinking: "high" as const },
		explore: { model: undefined, thinking: undefined },
	};
	assert.deepEqual(unmatchedProfileKeys(profiles, [worker, explore]), [
		{ key: "worker", suggestion: "gentle-ai-worker" },
		{ key: "WORKER", suggestion: "gentle-ai-worker" },
		{ key: "review_risk", suggestion: undefined },
		{ key: "explore", suggestion: "gentle-ai-explore" },
	]);
	// A key that exactly matches an agent name never reports, and an empty
	// profile set reports nothing.
	assert.deepEqual(unmatchedProfileKeys({ "gentle-ai-worker": { model: undefined, thinking: undefined } }, [worker]), []);
	assert.deepEqual(unmatchedProfileKeys({}, [worker]), []);
});

test("staleRoutingKeys returns sorted unmatched keys with no suggestion", () => {
	const config = { zebra: {}, abandoned: {} };
	assert.deepEqual(staleRoutingKeys(config, []), ["abandoned", "zebra"]);
	assert.deepEqual(config, { zebra: {}, abandoned: {} });
	assert.deepEqual(staleRoutingKeys({}, []), []);
});

test("staleRoutingKeys excludes exact matches and near-miss suggestions", () => {
	const agents = [{ name: "gentle-ai-worker" }, { name: "gentle-ai-explore" }];
	assert.deepEqual(staleRoutingKeys({
		"gentle-ai-worker": {}, worker: {}, WORKER: {},
		"GENTLE-AI-WORKER": {}, explore: {}, review_risk: {},
	}, agents), ["review_risk"]);
});

test("staleRoutingKeys protects reserved routing targets without discovered definitions", () => {
	const config = {
		"review-refuter": { model: "refuter" },
		"review-validator": { model: "validator" },
		orchestrator: { model: "main" },
		abandoned: { model: "old" },
	};
	const before = structuredClone(config);
	for (const agents of [[], [{ name: "unrelated" }]]) {
		assert.deepEqual(staleRoutingKeys(config, agents), ["abandoned"]);
		assert.deepEqual(config, before);
	}
});

test("staleRoutingKeys excludes every provider review role without discovered agents", () => {
	const config = Object.fromEntries(PROVIDER_REVIEW_ROLES.map((role) => [role, { model: "provider/model" }]));
	const before = structuredClone(config);
	assert.deepEqual(staleRoutingKeys(config, []), []);
	assert.deepEqual(config, before);
});

test("staleRoutingKeys protects provider review roles supplied by the caller", () => {
	assert.deepEqual(staleRoutingKeys({
		"review-refuter": {}, "review-validator": {}, abandoned: {},
	}, [{ name: "review-refuter" }, { name: "review-validator" }]), ["abandoned"]);
});

test("removeRoutingKeys removes only selected own keys without cloning retained values", () => {
	const config = { stale: { model: "old" }, keep: { model: "live" }, other: {} };
	const result = removeRoutingKeys(config, ["stale", "missing", "stale"]);
	assert.notEqual(result, config);
	assert.deepEqual(result, { keep: config.keep, other: config.other });
	assert.equal(result.keep, config.keep);
	assert.equal(result.other, config.other);
	assert.deepEqual(config, { stale: { model: "old" }, keep: { model: "live" }, other: {} });
});

test("removeRoutingKeys preserves identity for empty or absent selections", () => {
	const config = { keep: {} };
	assert.equal(removeRoutingKeys(config, []), config);
	assert.equal(removeRoutingKeys(config, ["missing", "toString"]), config);
});

test("removeRoutingKeysFromProfilesFile changes only affected profiles and preserves metadata", () => {
	const file: AgentProfilesFile = {
		kind: "gentle-pi.agent_model_profiles", version: 1, active: "primary",
		profiles: {
			primary: { stale: { model: "old" }, keep: { model: "live" } },
			secondary: { stale: {}, another: {} },
			untouched: { keep: {} },
		},
	};
	const result = removeRoutingKeysFromProfilesFile(file, ["stale", "missing"]);
	assert.notEqual(result, file);
	assert.notEqual(result.profiles, file.profiles);
	assert.deepEqual(result, { ...file, profiles: {
		primary: { keep: file.profiles.primary.keep },
		secondary: { another: file.profiles.secondary.another },
		untouched: file.profiles.untouched,
	} });
	assert.equal(result.profiles.untouched, file.profiles.untouched);
	assert.equal(result.profiles.primary.keep, file.profiles.primary.keep);
	assert.equal(result.active, file.active);
	assert.ok(Object.hasOwn(file.profiles.primary, "stale"));
	assert.ok(Object.hasOwn(file.profiles.secondary, "stale"));
});

test("removeRoutingKeysFromProfilesFile preserves identity when no profile changes", () => {
	const file: AgentProfilesFile = {
		kind: "gentle-pi.agent_model_profiles", version: 1, profiles: { main: { keep: {} } },
	};
	assert.equal(removeRoutingKeysFromProfilesFile(file, []), file);
	assert.equal(removeRoutingKeysFromProfilesFile(file, ["missing"]), file);
	assert.equal(removeRoutingKeysFromProfilesFile({ ...file, profiles: {} }, []).active, undefined);
});

// Cortex QA adversarial follow-up (R5 pin): the did-you-mean mapping exists to
// make a misconfiguration visible, never to resolve; a short key must keep
// yielding an unresolved profile so the role inherits frontmatter and default
// routing exactly as before the fix.
test("resolveAgentProfile never resolves through the suggestion mapping", () => {
	const worker = {
		name: "gentle-ai-worker",
		description: "",
		filePath: "/x/worker.md",
		scope: "global" as const,
		instructions: "",
		model: { provider: "openai-codex", id: "gpt-5.6-terra" },
		thinking: undefined,
		mode: undefined,
		tools: [],
	};
	const config = parseAgentsConfig(
		{ model_profiles: { worker: { model: "nan/glm5.3", effort: "high" } } },
		undefined,
	);
	const resolved = resolveAgentProfile(worker, config);
	assert.equal(resolved.model?.provider, "openai-codex", "the short key must not route; the agent frontmatter model wins");
	assert.equal(resolved.source.model, "definition");
	assert.ok(unmatchedProfileKeys(config.modelProfiles, [worker]).some((entry) => entry.key === "worker" && entry.suggestion === "gentle-ai-worker"), "the same short key is still reported with its suggestion");
});

// gentle-shell#3386: an unknown frontmatter key was silently dropped.
test("S5: an unknown frontmatter key warns with the key and the file, and the agent still loads", () => {
	const home = join(root, "unknown-key-home");
	const cwd = join(root, "unknown-key-project");
	mkdirSync(join(cwd, ".pi/agents"), { recursive: true });
	const file = join(cwd, ".pi/agents/picky.md");
	writeFileSync(file, "---\nname: picky\ndescription: Picky\nmodel: some/model\nextensions: [pi-btw]\n---\nDo the work");
	const { agents, errors, notices } = discoverAgents({ cwd, home });
	assert.deepEqual(agents.map((agent) => agent.name), ["picky"]);
	assert.deepEqual(errors, []);
	assert.deepEqual(notices, [`${file}: unknown frontmatter key "extensions" is ignored`]);
});

test("S5: known frontmatter keys produce no notice", () => {
	const home = join(root, "known-keys-home");
	const cwd = join(root, "known-keys-project");
	mkdirSync(join(cwd, ".pi/agents"), { recursive: true });
	writeFileSync(join(cwd, ".pi/agents/ok.md"), "---\nname: ok\ndescription: d\nmodel: a/b\nthinking: high\nmode: read\ntools: [read]\n---\nBody");
	assert.deepEqual(discoverAgents({ cwd, home }).notices, []);
});

// gentle-shell#3563: unconfigured provider detection and fallback resolution.
test("findUnconfiguredModelProfiles names the offending subagents.json file and role", () => {
	const home = join(root, "unconfigured-home");
	const cwd = join(root, "unconfigured-project");
	const agentHome = join(home, ".pi", "agent");
	mkdirSync(agentHome, { recursive: true });
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	const globalPath = join(agentHome, "subagents.json");
	const projectPath = join(cwd, ".pi", "subagents.json");
	writeFileSync(globalPath, JSON.stringify({
		model_profiles: {
			"gentle-ai-explore": { model: "openai/gpt-5.4" },
			"gentle-ai-worker": { model: "nan/glm5.3" },
			"gentle-ai-verify": { model: "nan/glm5.3-flash" },
		},
	}));
	writeFileSync(projectPath, JSON.stringify({
		model_profiles: {
			"gentle-ai-explore": { model: "nan/glm5.3-flash" },
			"gentle-ai-worker": { effort: "high" },
			"gentle-ai-verify": { model: "anthropic/claude-sonnet-4" },
		},
	}));

	const configured = new Set(["anthropic", "openai"]);
	const issues = findUnconfiguredModelProfiles({ cwd, home, agentHome }, (provider) => configured.has(provider));
	assert.deepEqual(issues, [
		{
			filePath: projectPath,
			scope: "project",
			role: "gentle-ai-explore",
			model: { provider: "nan", id: "glm5.3-flash" },
			provider: "nan",
		},
		{
			filePath: globalPath,
			scope: "global",
			role: "gentle-ai-worker",
			model: { provider: "nan", id: "glm5.3" },
			provider: "nan",
		},
	]);

	// When nan IS configured, nothing is reported.
	assert.deepEqual(findUnconfiguredModelProfiles({ cwd, home, agentHome }, () => true), []);
});

test("resolveAgentProfileWithFallback walks global profile, definition, default_model, session defaults, and unresolved", () => {
	const home = join(root, "fallback-home");
	const cwd = join(root, "fallback-project");
	const agentHome = join(home, ".pi", "agent");
	mkdirSync(agentHome, { recursive: true });
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	const projectPath = join(cwd, ".pi", "subagents.json");
	const globalPath = join(agentHome, "subagents.json");

	const bareAgent = parseAgentDefinition("---\nname: gentle-ai-explore\n---\nMap files.", "/x/gentle-ai-explore.md", "global");
	const defAgent = parseAgentDefinition("---\nname: gentle-ai-explore\nmodel: anthropic/claude-haiku-4-5\n---\nMap files.", "/x/gentle-ai-explore.md", "global");
	assert.ok(!("error" in bareAgent) && !("error" in defAgent));

	// 1. Project pin unconfigured -> falls back to configured global subagents.json profile.
	writeFileSync(globalPath, JSON.stringify({ model_profiles: { "gentle-ai-explore": { model: "openai/gpt-5.4", effort: "low" } } }));
	writeFileSync(projectPath, JSON.stringify({ model_profiles: { "gentle-ai-explore": { model: "nan/glm5.3-flash", effort: "medium" } } }));
	let layers = loadAgentsConfigLayers({ cwd, home, agentHome });
	const configured = new Set(["anthropic", "openai"]);
	const toGlobal = resolveAgentProfileWithFallback(bareAgent, layers.merged, {
		isProviderConfigured: (provider) => configured.has(provider),
		globalConfig: layers.global,
		projectConfig: layers.project,
		configPaths: layers.paths,
		sessionDefaultModels: [{ provider: "anthropic", id: "claude-sonnet-4" }],
	});
	assert.deepEqual(toGlobal.profile.model, { provider: "openai", id: "gpt-5.4" });
	assert.equal(toGlobal.profile.thinking, "medium");
	assert.equal(toGlobal.profile.source.model, "profile");
	assert.deepEqual(toGlobal.fallback, {
		rejectedModel: { provider: "nan", id: "glm5.3-flash" },
		provider: "nan",
		sourcePath: projectPath,
		fallbackModel: { provider: "openai", id: "gpt-5.4" },
		fallbackSource: "profile",
	});

	// 2. Global profile absent -> falls back to agent definition model when configured.
	writeFileSync(globalPath, JSON.stringify({}));
	layers = loadAgentsConfigLayers({ cwd, home, agentHome });
	const toDef = resolveAgentProfileWithFallback(defAgent, layers.merged, {
		isProviderConfigured: (provider) => configured.has(provider),
		globalConfig: layers.global,
		projectConfig: layers.project,
		configPaths: layers.paths,
		sessionDefaultModels: [{ provider: "openai", id: "gpt-5.4" }],
	});
	assert.deepEqual(toDef.profile.model, { provider: "anthropic", id: "claude-haiku-4-5" });
	assert.equal(toDef.profile.source.model, "definition");
	assert.equal(toDef.fallback?.sourcePath, projectPath);

	// 3. No global profile, no definition model -> falls back to session default model.
	const toSession = resolveAgentProfileWithFallback(bareAgent, layers.merged, {
		isProviderConfigured: (provider) => configured.has(provider),
		globalConfig: layers.global,
		projectConfig: layers.project,
		configPaths: layers.paths,
		sessionDefaultModels: [{ provider: "nan", id: "also-unconfigured" }, { provider: "anthropic", id: "claude-sonnet-4" }],
	});
	assert.deepEqual(toSession.profile.model, { provider: "anthropic", id: "claude-sonnet-4" });
	assert.equal(toSession.profile.source.model, "default");

	// 4. No configured fallback anywhere -> falls back to undefined (inherit Pi default) and drops tier.
	const withTier = parseAgentsConfig(undefined, { model_profiles: { "gentle-ai-explore": { model: "nan/glm5.3-flash" } } });
	withTier.modelProfiles["gentle-ai-explore"]!.tier = "fast";
	assert.equal(withTier.modelProfiles["gentle-ai-explore"]?.tier, "fast");
	const toUnresolved = resolveAgentProfileWithFallback(bareAgent, withTier, {
		isProviderConfigured: (provider) => configured.has(provider),
		projectConfig: withTier,
		configPaths: layers.paths,
	});
	assert.equal(toUnresolved.profile.model, undefined);
	assert.equal(toUnresolved.profile.tier, undefined);
	assert.equal(toUnresolved.profile.source.model, "unresolved");
	assert.equal(toUnresolved.fallback?.fallbackModel, undefined);

	// 5. Configured provider -> untouched with no fallback.
	const unchanged = resolveAgentProfileWithFallback(bareAgent, layers.merged, {
		isProviderConfigured: () => true,
		globalConfig: layers.global,
		projectConfig: layers.project,
		configPaths: layers.paths,
	});
	assert.deepEqual(unchanged.profile.model, { provider: "nan", id: "glm5.3-flash" });
	assert.equal(unchanged.fallback, undefined);
});

test("resolveAgentProfileWithFallback skips providerless candidates unless they resolve to a configured provider", () => {
	const configured = new Set(["anthropic", "openai"]);
	const catalog = [
		{ provider: "nan", id: "glm5.3-flash" },
		{ provider: "anthropic", id: "claude-haiku-4-5" },
		{ provider: "anthropic", id: "claude-sonnet-4" },
	];
	const resolveBareModel = (id: string) => {
		const lower = id.toLowerCase();
		const matches = catalog.filter((m) => m.id.toLowerCase() === lower && configured.has(m.provider));
		return new Set(matches.map((m) => m.provider)).size === 1 ? matches[0] : undefined;
	};

	const bareUnconfiguredDef = parseAgentDefinition("---\nname: gentle-ai-explore\nmodel: glm5.3-flash\n---\nMap files.", "/x/gentle-ai-explore.md", "global");
	const bareConfiguredDef = parseAgentDefinition("---\nname: gentle-ai-explore\nmodel: claude-haiku-4-5\n---\nMap files.", "/x/gentle-ai-explore.md", "global");
	const bareAgent = parseAgentDefinition("---\nname: gentle-ai-explore\n---\nMap files.", "/x/gentle-ai-explore.md", "global");
	assert.ok(!("error" in bareUnconfiguredDef) && !("error" in bareConfiguredDef) && !("error" in bareAgent));

	// Providerless definition model whose id matches only unconfigured `nan` must be skipped in favor of session default.
	const projectOnly = parseAgentsConfig(undefined, { model_profiles: { "gentle-ai-explore": { model: "nan/glm5.3-flash" } } });
	const skipBareDef = resolveAgentProfileWithFallback(bareUnconfiguredDef, projectOnly, {
		isProviderConfigured: (provider) => configured.has(provider),
		resolveBareModel,
		projectConfig: projectOnly,
		sessionDefaultModels: [{ provider: "anthropic", id: "claude-sonnet-4" }],
	});
	assert.deepEqual(skipBareDef.profile.model, { provider: "anthropic", id: "claude-sonnet-4" });
	assert.equal(skipBareDef.profile.source.model, "default");

	// Same guard applies to providerless `default_model` (merged and global).
	const globalBareDefault = parseAgentsConfig({ default_model: "glm5.3-flash" }, undefined);
	const mergedBareDefault = parseAgentsConfig({ default_model: "glm5.3-flash" }, { default_model: "glm5.3-flash", model_profiles: { "gentle-ai-explore": { model: "nan/glm5.3-flash" } } });
	const skipBareDefault = resolveAgentProfileWithFallback(bareAgent, mergedBareDefault, {
		isProviderConfigured: (provider) => configured.has(provider),
		resolveBareModel,
		globalConfig: globalBareDefault,
		projectConfig: projectOnly,
		sessionDefaultModels: [{ provider: "anthropic", id: "claude-sonnet-4" }],
	});
	assert.deepEqual(skipBareDefault.profile.model, { provider: "anthropic", id: "claude-sonnet-4" });
	assert.equal(skipBareDefault.profile.source.model, "default");

	// Providerless definition model matching a configured provider is accepted and qualified with that provider.
	const qualifiedDef = resolveAgentProfileWithFallback(bareConfiguredDef, projectOnly, {
		isProviderConfigured: (provider) => configured.has(provider),
		resolveBareModel,
		projectConfig: projectOnly,
		sessionDefaultModels: [{ provider: "anthropic", id: "claude-sonnet-4" }],
	});
	assert.deepEqual(qualifiedDef.profile.model, { provider: "anthropic", id: "claude-haiku-4-5" });
	assert.equal(qualifiedDef.profile.source.model, "definition");

	// Without `resolveBareModel`, providerless candidates cannot be verified and are skipped.
	const unverifiedBare = resolveAgentProfileWithFallback(bareConfiguredDef, projectOnly, {
		isProviderConfigured: (provider) => configured.has(provider),
		projectConfig: projectOnly,
		sessionDefaultModels: [{ provider: "anthropic", id: "claude-sonnet-4" }],
	});
	assert.deepEqual(unverifiedBare.profile.model, { provider: "anthropic", id: "claude-sonnet-4" });
	assert.equal(unverifiedBare.profile.source.model, "default");

	// Providerless primary pin matching only unconfigured `nan` must be rejected and fall back
	// without re-selecting the same bare unconfigured model from definition/default layers.
	const projectPath = "/proj/.pi/subagents.json";
	const globalPath = "/home/.pi/agent/subagents.json";
	const barePrimaryUnconfigured = parseAgentsConfig(
		{ default_model: "glm5.3-flash" },
		{ model_profiles: { "gentle-ai-explore": { model: "glm5.3-flash", effort: "medium" } } },
	);
	const barePrimaryFallback = resolveAgentProfileWithFallback(bareUnconfiguredDef, barePrimaryUnconfigured, {
		isProviderConfigured: (provider) => configured.has(provider),
		resolveBareModel,
		projectConfig: barePrimaryUnconfigured,
		configPaths: { global: globalPath, project: projectPath },
		sessionDefaultModels: [{ provider: "anthropic", id: "claude-sonnet-4" }],
	});
	assert.deepEqual(barePrimaryFallback.profile.model, { provider: "anthropic", id: "claude-sonnet-4" });
	assert.equal(barePrimaryFallback.profile.thinking, "medium");
	assert.equal(barePrimaryFallback.profile.source.model, "default");
	assert.deepEqual(barePrimaryFallback.fallback, {
		rejectedModel: { provider: undefined, id: "glm5.3-flash" },
		provider: undefined,
		sourcePath: projectPath,
		fallbackModel: { provider: "anthropic", id: "claude-sonnet-4" },
		fallbackSource: "default",
	});

	// Providerless primary pin uniquely matching a configured provider is preserved/qualified with no fallback.
	const barePrimaryConfigured = parseAgentsConfig(
		undefined,
		{ model_profiles: { "gentle-ai-explore": { model: "claude-haiku-4-5", effort: "low" } } },
	);
	barePrimaryConfigured.modelProfiles["gentle-ai-explore"]!.tier = "fast";
	const barePrimaryPreserved = resolveAgentProfileWithFallback(bareAgent, barePrimaryConfigured, {
		isProviderConfigured: (provider) => configured.has(provider),
		resolveBareModel,
		projectConfig: barePrimaryConfigured,
		configPaths: { global: globalPath, project: projectPath },
		sessionDefaultModels: [{ provider: "anthropic", id: "claude-sonnet-4" }],
	});
	assert.deepEqual(barePrimaryPreserved.profile.model, { provider: "anthropic", id: "claude-haiku-4-5" });
	assert.equal(barePrimaryPreserved.profile.thinking, "low");
	assert.equal(barePrimaryPreserved.profile.tier, "fast");
	assert.equal(barePrimaryPreserved.profile.source.model, "profile");
	assert.equal(barePrimaryPreserved.fallback, undefined);

	// Without `resolveBareModel`, a providerless primary cannot be verified as configured and falls back.
	const barePrimaryWithoutResolver = resolveAgentProfileWithFallback(bareAgent, barePrimaryConfigured, {
		isProviderConfigured: (provider) => configured.has(provider),
		projectConfig: barePrimaryConfigured,
		configPaths: { global: globalPath, project: projectPath },
		sessionDefaultModels: [{ provider: "anthropic", id: "claude-sonnet-4" }],
	});
	assert.deepEqual(barePrimaryWithoutResolver.profile.model, { provider: "anthropic", id: "claude-sonnet-4" });
	assert.equal(barePrimaryWithoutResolver.fallback?.provider, undefined);
	assert.equal(barePrimaryWithoutResolver.fallback?.sourcePath, projectPath);
});
