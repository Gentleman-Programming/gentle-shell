import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { __testing, applyModelConfig, applyModelConfigAsync, applySavedModelConfig } from "../extensions/gentle-ai.ts";

// gentle-ai#4946: the activation sweep re-applies saved routing without user
// consent. Persisted clear entries (an "inherit" saved from /gentle:profiles is
// `{}`) must not delete `model_profiles` entries the user authored in the
// agent-home `subagents.json`. Clearing stays owned by the consented flows
// that issue it: the panel save and a confirmed profile apply.
function preservedProfilesFixture(t: test.TestContext) {
	const root = mkdtempSync(join(tmpdir(), "gentle-pi-model-profiles-"));
	const configHome = join(root, "global");
	const agentHome = join(root, "agent-home");
	for (const dir of [configHome, join(agentHome, "agents")]) {
		mkdirSync(dir, { recursive: true });
	}
	const previousConfigHome = process.env.GENTLE_PI_CONFIG_HOME;
	const previousAgentHome = process.env.GENTLE_PI_AGENT_HOME;
	const previousHome = process.env.HOME;
	const previousUserProfile = process.env.USERPROFILE;
	const isolatedHome = join(root, "home");
	mkdirSync(isolatedHome, { recursive: true });
	process.env.HOME = isolatedHome;
	process.env.USERPROFILE = isolatedHome;
	process.env.GENTLE_PI_CONFIG_HOME = configHome;
	process.env.GENTLE_PI_AGENT_HOME = agentHome;
	t.after(() => {
		if (previousConfigHome === undefined) delete process.env.GENTLE_PI_CONFIG_HOME;
		else process.env.GENTLE_PI_CONFIG_HOME = previousConfigHome;
		if (previousAgentHome === undefined) delete process.env.GENTLE_PI_AGENT_HOME;
		else process.env.GENTLE_PI_AGENT_HOME = previousAgentHome;
		if (previousHome === undefined) delete process.env.HOME;
		else process.env.HOME = previousHome;
		if (previousUserProfile === undefined) delete process.env.USERPROFILE;
		else process.env.USERPROFILE = previousUserProfile;
		rmSync(root, { recursive: true, force: true });
	});

	// A discoverable user-source agent definition, as gentle-pi installs them.
	writeFileSync(
		join(agentHome, "agents", "worker.md"),
		"---\nname: worker\ndescription: Worker\n---\nbody\n",
	);
	const subagentsPath = join(agentHome, "subagents.json");
	const writeUserRouting = () => {
		writeFileSync(
			subagentsPath,
			JSON.stringify({
				max_concurrency: 3,
				model_profiles: {
					worker: { model: "openai/gpt-4o", effort: "high" },
					"my-custom-agent": { model: "anthropic/opus" },
				},
			}),
		);
	};
	writeUserRouting();
	const globalModelsPath = join(configHome, "models.json");
	const context = { cwd: root } as Parameters<typeof applySavedModelConfig>[0];
	return { root, configHome, agentHome, subagentsPath, globalModelsPath, context, writeUserRouting };
}

test("startup sweep keeps user model_profiles entries for persisted clears", async (t) => {
	const fixture = preservedProfilesFixture(t);
	// Saved routing as /gentle:profiles leaves it after pressing "inherit" on
	// worker: a persisted clear entry. The sweep must not delete the entries.
	writeFileSync(fixture.globalModelsPath, JSON.stringify({ worker: {} }));
	const result = await applySavedModelConfig(fixture.context);
	assert.equal(result.invalidPath, undefined);
	assert.ok(existsSync(fixture.subagentsPath));
	const stored = JSON.parse(readFileSync(fixture.subagentsPath, "utf8"));
	assert.equal(stored.max_concurrency, 3, "unrelated user keys survive");
	assert.equal(
		stored.model_profiles?.worker?.model,
		"openai/gpt-4o",
		"user-authored worker profile must survive a persisted clear entry",
	);
	assert.equal(
		stored.model_profiles?.["my-custom-agent"]?.model,
		"anthropic/opus",
		"user-authored profile for an agent absent from the store must survive",
	);
});

test("activation never deletes empty saved routes, including previously materialized and missing agents", async (t) => {
	for (const scenario of ["user-authored", "previously-materialized", "missing-definition"]) {
		await t.test(scenario, async (t) => {
			const fixture = preservedProfilesFixture(t);
			if (scenario === "previously-materialized") await applyModelConfigAsync(fixture.root, { worker: { model: "openai/alpha", thinking: "high" } });
			const target = scenario === "missing-definition" ? "my-custom-agent" : "worker";
			writeFileSync(fixture.globalModelsPath, `${JSON.stringify({ [target]: {} })}\n`);
			const files = [fixture.subagentsPath, join(fixture.agentHome, "agents", "worker.md"), fixture.globalModelsPath];
			const before = files.map((path) => readFileSync(path, "utf8"));
			for (const phase of ["startup", "reload"]) {
				const result = await applySavedModelConfig(fixture.context);
				assert.equal(result.invalidPath, undefined);
				assert.equal(result.updated, 0, `${phase} must not delete or rewrite routing`);
				assert.deepEqual(files.map((path) => readFileSync(path, "utf8")), before, `${phase} preserves routing, frontmatter, instructions and unrelated keys byte-identically`);
			}
		});
	}
});

test("startup sweep still materializes saved non-clear routing", async (t) => {
	const fixture = preservedProfilesFixture(t);
	writeFileSync(
		fixture.globalModelsPath,
		JSON.stringify({ worker: { model: "openai/alpha", thinking: "high" } }),
	);
	const result = await applySavedModelConfig(fixture.context);
	assert.equal(result.invalidPath, undefined);
	const stored = JSON.parse(readFileSync(fixture.subagentsPath, "utf8"));
	assert.deepEqual(
		stored.model_profiles?.worker,
		{ model: "openai/alpha", effort: "high" },
		"saved routing still materializes",
	);
	assert.equal(
		stored.model_profiles?.["my-custom-agent"]?.model,
		"anthropic/opus",
		"materializing one agent leaves other user entries alone",
	);
	assert.equal(stored.max_concurrency, 3);
});

// gentle-shell-gpui#1159 (TS twin): phase rows are routing keys with no
// agent file. Applying a profile must persist them to model_profiles
// instead of silently dropping every non-clear entry no agent claims,
// while clear entries still remove their profile and the documented
// orchestrator / provider-review-role exclusions stay excluded.
test("apply persists phase rows for keys no agent claims, both variants", async (t) => {
	for (const [name, apply] of [["sync", applyModelConfig], ["async", applyModelConfigAsync]] as const) {
		await t.test(name, async (t) => {
			const fixture = preservedProfilesFixture(t);
			// Seed a materialized phase profile a clear entry must remove.
			const seeded = JSON.parse(readFileSync(fixture.subagentsPath, "utf8"));
			seeded.model_profiles.checking = { model: "openai/old-check", effort: "low" };
			writeFileSync(fixture.subagentsPath, JSON.stringify(seeded));
			const result = await apply(fixture.root, {
				authorizing: { model: "openai/phase", thinking: "high" },
				implementing: { model: "openai/impl", thinking: "low" },
				orchestrator: { model: "openai/orchestrator" },
				"review-refuter": { model: "openai/refuter" },
				"my-custom-agent": {},
				checking: {},
			});
			const stored = JSON.parse(readFileSync(fixture.subagentsPath, "utf8"));
			assert.equal(stored.max_concurrency, 3, "unrelated user keys survive");
			assert.deepEqual(stored.model_profiles, {
				worker: { model: "openai/gpt-4o", effort: "high" },
				authorizing: { model: "openai/phase", effort: "high" },
				implementing: { model: "openai/impl", effort: "low" },
			}, "phase rows persist; clears remove; orchestrator and provider-review roles stay excluded");
			assert.equal(result.updated, 4, "two phase writes plus two clear removals");
		});
	}
});

// CodeRabbit on PR #3967 (finding 1): with phase rows now reaching the
// profile writers, a config naming only a phase row must not discard a
// corrupt existing subagents.json. The writer fails and leaves the file
// byte-identical; a merely missing file is still created.
test("a corrupt existing subagents.json fails the apply without modifying it, both variants", async (t) => {
	for (const [name, apply] of [["sync", applyModelConfig], ["async", applyModelConfigAsync]] as const) {
		await t.test(name, async (t) => {
			const fixture = preservedProfilesFixture(t);
			const corrupt = "{\n  \"max_concurrency\": 3,\n  \"model_profiles\": { \"worker\": { \"model\": \"openai/gpt-4o\" } },\n}\n";
			writeFileSync(fixture.subagentsPath, corrupt);
			const config = { authorizing: { model: "openai/phase", thinking: "high" as const } };
			if (name === "sync") {
				assert.throws(() => apply(fixture.root, config), /subagents\.json/);
			} else {
				await assert.rejects(apply(fixture.root, config), /subagents\.json/);
			}
			assert.equal(readFileSync(fixture.subagentsPath, "utf8"), corrupt, "corrupt file bytes are unchanged");
		});
	}
});

test("a missing subagents.json is created by a phase-row apply, both variants", async (t) => {
	for (const [name, apply] of [["sync", applyModelConfig], ["async", applyModelConfigAsync]] as const) {
		await t.test(name, async (t) => {
			const fixture = preservedProfilesFixture(t);
			rmSync(fixture.subagentsPath);
			const result = await apply(fixture.root, { authorizing: { model: "openai/phase", thinking: "high" } });
			assert.equal(result.updated, 1);
			assert.deepEqual(JSON.parse(readFileSync(fixture.subagentsPath, "utf8")), {
				model_profiles: { authorizing: { model: "openai/phase", effort: "high" } },
			});
		});
	}
});

// CodeRabbit on PR #3967 (tier follow-up): a routing entry may carry a
// service tier, and the profile reader accepts it, so materializing an
// entry must preserve tier in model_profiles for phase rows and agents
// alike, and read it back — without inventing one for tier-less entries.
test("apply preserves tier in stored model_profiles and reads it back, both variants", async (t) => {
	for (const [name, apply] of [["sync", applyModelConfig], ["async", applyModelConfigAsync]] as const) {
		await t.test(name, async (t) => {
			const fixture = preservedProfilesFixture(t);
			await apply(fixture.root, {
				authorizing: { model: "openai/phase", thinking: "high", tier: "fast" },
				checking: { tier: "standard" },
				implementing: { model: "openai/impl" },
				worker: { model: "openai/worker-model", tier: "fast" },
			});
			const stored = JSON.parse(readFileSync(fixture.subagentsPath, "utf8"));
			assert.deepEqual(stored.model_profiles, {
				worker: { model: "openai/worker-model", tier: "fast" },
				"my-custom-agent": { model: "anthropic/opus" },
				authorizing: { model: "openai/phase", effort: "high", tier: "fast" },
				checking: { tier: "standard" },
				implementing: { model: "openai/impl" },
			}, "tier is preserved for agents and phase rows; no tier key is invented");
			const effective = __testing.readEffectiveModelConfig(fixture.root);
			assert.equal(effective.worker?.tier, "fast", "the materialized tier reads back through the effective routing");
			assert.equal(effective.worker?.model, "openai/worker-model");
		});
	}
});

// CodeRabbit on PR #3967 (counterpart-failure follow-up): a clear's
// counterpart-store sweep must not abort cleanup in valid stores. A corrupt
// project store is left byte-identical and reported after the user-store
// rows are cleared, instead of throwing mid-sweep and stranding them.
test("a corrupt counterpart store does not stop cleanup in the valid store, both variants", async (t) => {
	for (const [name, apply] of [["sync", applyModelConfig], ["async", applyModelConfigAsync]] as const) {
		await t.test(name, async (t) => {
			const fixture = preservedProfilesFixture(t);
			const seeded = JSON.parse(readFileSync(fixture.subagentsPath, "utf8"));
			seeded.model_profiles.authorizing = { model: "openai/phase", effort: "high" };
			writeFileSync(fixture.subagentsPath, JSON.stringify(seeded));
			const projectStorePath = join(fixture.root, ".pi", "subagents.json");
			mkdirSync(join(fixture.root, ".pi"), { recursive: true });
			const corruptProject = "{ not json\n";
			writeFileSync(projectStorePath, corruptProject);
			const config = { worker: {}, authorizing: {} };
			if (name === "sync") assert.throws(() => apply(fixture.root, config), /subagents\.json/);
			else await assert.rejects(apply(fixture.root, config), /subagents\.json/);
			const stored = JSON.parse(readFileSync(fixture.subagentsPath, "utf8"));
			assert.deepEqual(stored.model_profiles, { "my-custom-agent": { model: "anthropic/opus" } }, "reachable cleanup in the valid store completed despite the corrupt counterpart");
			assert.equal(readFileSync(projectStorePath, "utf8"), corruptProject, "the invalid project store is unchanged");
		});
	}
});

// CodeRabbit on PR #3967 (startup scope follow-up): with no profile target,
// startup merges the legacy project routing file. A non-clear key no agent
// in this checkout claims must not be published to the shared user store at
// startup; global-scope phase rows still materialize, and legacy entries
// for discovered agents still apply.
test("startup sweep does not publish legacy-project-only phase rows to the shared store", async (t) => {
	const fixture = preservedProfilesFixture(t);
	const legacyPath = join(fixture.root, ".pi", "gentle-ai", "models.json");
	mkdirSync(join(fixture.root, ".pi", "gentle-ai"), { recursive: true });
	writeFileSync(legacyPath, JSON.stringify({ authorizing: { model: "openai/legacy-phase" }, worker: { model: "openai/legacy-worker" } }));
	const first = await applySavedModelConfig(fixture.context);
	assert.equal(first.invalidPath, undefined);
	let stored = JSON.parse(readFileSync(fixture.subagentsPath, "utf8"));
	assert.equal("authorizing" in stored.model_profiles, false, "legacy-project-only phase row stays scoped to this checkout");
	assert.equal(stored.model_profiles?.worker?.model, "openai/legacy-worker", "a legacy entry for a discovered agent still materializes");

	writeFileSync(fixture.globalModelsPath, JSON.stringify({ implementing: { model: "openai/global-phase" } }));
	const second = await applySavedModelConfig(fixture.context);
	assert.equal(second.invalidPath, undefined);
	stored = JSON.parse(readFileSync(fixture.subagentsPath, "utf8"));
	assert.deepEqual(stored.model_profiles?.implementing, { model: "openai/global-phase" }, "a global-scope phase row still materializes at startup");
	assert.equal("authorizing" in stored.model_profiles, false, "the legacy-only row is still not published");
});

test("explicit clears and equal-value writes retain sync and async behavior", async (t) => {
	for (const [name, apply] of [["sync", applyModelConfig], ["async", applyModelConfigAsync]] as const) {
		await t.test(name, async (t) => {
			const fixture = preservedProfilesFixture(t);
			const agentPath = join(fixture.agentHome, "agents", "worker.md");
			writeFileSync(agentPath, "---\nname: worker\ndescription: Worker\nmodel: openai/gpt-4o\nthinking: high\n---\nUser instructions.\n");
			const original = readFileSync(fixture.subagentsPath, "utf8");
			const markdown = readFileSync(agentPath, "utf8");
			const unchanged = await apply(fixture.root, { worker: { model: "openai/gpt-4o", thinking: "high" } });
			assert.equal(unchanged.updated, 0);
			assert.equal(readFileSync(fixture.subagentsPath, "utf8"), original);
			assert.equal(readFileSync(agentPath, "utf8"), markdown);
			const cleared = await apply(fixture.root, { worker: {} });
			assert.equal(cleared.updated, 2, "explicit clear updates both routing surfaces");
			assert.deepEqual(JSON.parse(readFileSync(fixture.subagentsPath, "utf8")), {
				max_concurrency: 3, model_profiles: { "my-custom-agent": { model: "anthropic/opus" } },
			});
			const stored = readFileSync(agentPath, "utf8");
			assert.doesNotMatch(stored, /^model:/m);
			assert.doesNotMatch(stored, /^thinking:/m);
			assert.ok(stored.endsWith("User instructions.\n"));
		});
	}
});

// CodeRabbit on PR #3967 (finding 4): a primary-store clear failure (a
// corrupt store the clear itself targets) must be deferred like counterpart
// failures, so reachable clears in the valid store still run before the
// error is reported and the corrupt file stays byte-identical.
test("a corrupt primary store does not stop clear cleanup in reachable stores, both variants", async (t) => {
	for (const [name, apply] of [["sync", applyModelConfig], ["async", applyModelConfigAsync]] as const) {
		await t.test(name, async (t) => {
			{
				const fixture = preservedProfilesFixture(t);
				const helperPath = join(fixture.root, ".pi", "agents", "helper.md");
				mkdirSync(join(fixture.root, ".pi", "agents"), { recursive: true });
				writeFileSync(helperPath, "---\nname: helper\ndescription: Helper\n---\nbody\n");
				const seeded = JSON.parse(readFileSync(fixture.subagentsPath, "utf8"));
				seeded.model_profiles.authorizing = { model: "openai/phase", effort: "high" };
				writeFileSync(fixture.subagentsPath, JSON.stringify(seeded));
				const projectStorePath = join(fixture.root, ".pi", "subagents.json");
				const corruptProject = "{ not json\n";
				writeFileSync(projectStorePath, corruptProject);
				const config = { helper: {}, authorizing: {} };
				if (name === "sync") assert.throws(() => apply(fixture.root, config), /subagents\.json/);
				else await assert.rejects(apply(fixture.root, config), /subagents\.json/);
				const stored = JSON.parse(readFileSync(fixture.subagentsPath, "utf8"));
				assert.equal("authorizing" in (stored.model_profiles ?? {}), false, "the later user-store clear still runs when the discovered project clear's primary store is corrupt");
				assert.equal(readFileSync(projectStorePath, "utf8"), corruptProject, "the corrupt primary store is unchanged");
			}
			{
				const fixture = preservedProfilesFixture(t);
				const corruptUser = "{ not json\n";
				writeFileSync(fixture.subagentsPath, corruptUser);
				const projectStorePath = join(fixture.root, ".pi", "subagents.json");
				mkdirSync(join(fixture.root, ".pi"), { recursive: true });
				writeFileSync(projectStorePath, JSON.stringify({ model_profiles: { authorizing: { model: "openai/phase", effort: "high" }, checking: { model: "openai/check", effort: "low" } } }));
				const config = { authorizing: {}, checking: {} };
				if (name === "sync") assert.throws(() => apply(fixture.root, config), /subagents\.json/);
				else await assert.rejects(apply(fixture.root, config), /subagents\.json/);
				assert.deepEqual(JSON.parse(readFileSync(projectStorePath, "utf8")), {}, "counterpart clears still run when the undiscovered primary (user) store is corrupt");
				assert.equal(readFileSync(fixture.subagentsPath, "utf8"), corruptUser, "the corrupt primary store is unchanged");
			}
		});
	}
});
