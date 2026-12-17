import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, beforeEach } from "node:test";
import { createProfile, emptyProfilesFile, profileDefinitionDigest, profilesFilePath, setActiveProfile, writeProfilesFileSync } from "../lib/agent-profiles.ts";
import { clearProfilePinSync, localProfilePinPath, repoProfileDeclarationPath, setProfilePinWorktreeResolverForTesting, writeProfilePinSync } from "../lib/agent-profile-pin.ts";
import type { AgentModelConfig } from "../lib/model-routing-authority.ts";
import { bindSessionProfile, readSessionProfileBinding, recordSessionProfileStartupNone, resetSessionProfileBindingsForTesting } from "../lib/session-profile-binding.ts";
import {
	PROFILE_FOLLOW_ENV,
	freezeSessionProfileAtOwnStart,
	freezeSessionProfileAtStartup,
	inheritedProfileDriftNotice,
	profileFollowEnabled,
	sessionProfileRoutingAt,
	readFrozenInheritedProfile,
	readFrozenDefaultOrchestrator,
	setFrozenDefaultOrchestrator,
	resetFrozenInheritedProfilesForTesting,
	readSessionProfileOwnStartup,
	resolveInheritedProfile,
	resolveSessionProfile,
	sessionProfileLabel,
	sessionProfileModelProfiles,
} from "../lib/session-profile-freeze.ts";
import type { WorktreeIdentity, WorktreeResolver } from "../lib/session-worktree-registry.ts";

// Inherited profile freeze (gentle-shell#1064 slice 3b-ii). A parent session that
// never pressed Enter resolves `p → P → G` once and keeps that snapshot; `follow`
// keeps the live resolution; children never freeze. The worktree identity is
// injected, so these tests never run Git.

const root = mkdtempSync(join(tmpdir(), "gentle-pi-profile-freeze-"));
after(() => rmSync(root, { recursive: true, force: true }));

const FRONTIER: AgentModelConfig = { worker: { model: "anthropic/claude-opus", thinking: "high" } };
const LOCAL: AgentModelConfig = { worker: { model: "ollama/qwen", thinking: "low" } };
const TEAM: AgentModelConfig = { worker: { model: "openai/gpt-5" }, orchestrator: { model: "openai/gpt-5" } };

let caseIndex = 0;
interface Fixture {
	configHome: string;
	identity: WorktreeIdentity;
	resolveWorktree: WorktreeResolver;
	cwd: string;
	setActive(name: string | undefined): void;
	pinLocal(name: string | undefined): void;
	declareRepo(name: string | undefined): void;
	editProfile(name: string, config: AgentModelConfig): void;
}

function fixture(profiles: Record<string, AgentModelConfig> = { frontier: FRONTIER, local: LOCAL, team: TEAM }): Fixture {
	const base = join(root, `case-${caseIndex++}`);
	const configHome = join(base, "config");
	const identity = { root: join(base, "worktree"), commonDir: join(base, "git-common") };
	mkdirSync(identity.root, { recursive: true });
	let current = profiles;
	let active: string | undefined;
	const write = () => {
		let file = Object.entries(current).reduce((acc, [name, config]) => createProfile(acc, name, config), emptyProfilesFile());
		if (active !== undefined) file = setActiveProfile(file, active);
		writeProfilesFileSync(profilesFilePath(configHome), file);
	};
	write();
	return {
		configHome,
		identity,
		resolveWorktree: () => identity,
		cwd: identity.root,
		setActive(name) { active = name; write(); },
		pinLocal(name) {
			const path = localProfilePinPath(identity.commonDir);
			if (name === undefined) clearProfilePinSync(path); else writeProfilePinSync(path, name);
		},
		declareRepo(name) {
			const path = repoProfileDeclarationPath(identity.root);
			if (name === undefined) clearProfilePinSync(path); else writeProfilePinSync(path, name);
		},
		editProfile(name, config) { current = { ...current, [name]: config }; write(); },
	};
}

function options(f: Fixture, sessionId: string | undefined, env: NodeJS.ProcessEnv = {}) {
	return { sessionId, cwd: f.cwd, configHome: f.configHome, resolveWorktree: f.resolveWorktree, env };
}

beforeEach(() => {
	resetFrozenInheritedProfilesForTesting();
	resetSessionProfileBindingsForTesting();
});

test("resolveInheritedProfile reports the local pin with its origin", () => {
	const f = fixture();
	f.pinLocal("frontier");
	f.declareRepo("team");
	f.setActive("local");
	assert.deepEqual(resolveInheritedProfile({ cwd: f.cwd, configHome: f.configHome, resolveWorktree: f.resolveWorktree }), {
		name: "frontier",
		origin: "local",
		modelProfiles: FRONTIER,
	});
});

test("resolveInheritedProfile falls to the repository declaration, without the orchestrator key", () => {
	const f = fixture();
	f.declareRepo("team");
	f.setActive("local");
	const profile = resolveInheritedProfile({ cwd: f.cwd, configHome: f.configHome, resolveWorktree: f.resolveWorktree });
	assert.deepEqual(JSON.parse(JSON.stringify(profile)), {
		name: "team",
		origin: "repo",
		modelProfiles: { worker: { model: "openai/gpt-5" } },
	});
});

test("resolveInheritedProfile falls to the global active profile in profiles.json", () => {
	const f = fixture();
	f.setActive("local");
	assert.deepEqual(resolveInheritedProfile({ cwd: f.cwd, configHome: f.configHome, resolveWorktree: f.resolveWorktree }), {
		name: "local",
		origin: "global",
		modelProfiles: LOCAL,
	});
});

test("resolveInheritedProfile asks the default worktree resolver once when no resolver is passed", (t) => {
	const f = fixture();
	f.setActive("local");
	let lookups = 0;
	setProfilePinWorktreeResolverForTesting(() => { lookups++; return f.identity; });
	t.after(() => setProfilePinWorktreeResolverForTesting());
	assert.equal(resolveInheritedProfile({ cwd: f.cwd, configHome: f.configHome })?.name, "local");
	assert.equal(lookups, 1, "the no-pin path reuses one worktree lookup");
	f.pinLocal("frontier");
	assert.equal(resolveInheritedProfile({ cwd: f.cwd, configHome: f.configHome })?.origin, "local");
	assert.equal(lookups, 2);
});

test("resolveInheritedProfile returns undefined when no layer has a profile", () => {
	const f = fixture();
	assert.equal(resolveInheritedProfile({ cwd: f.cwd, configHome: f.configHome, resolveWorktree: f.resolveWorktree }), undefined);
});

test("resolveInheritedProfile reads the repository declaration of a non-Git project", () => {
	const f = fixture();
	f.declareRepo("team");
	f.setActive("local");
	const profile = resolveInheritedProfile({ cwd: f.cwd, configHome: f.configHome, resolveWorktree: () => undefined });
	assert.equal(profile?.name, "team");
	assert.equal(profile?.origin, "repo");
});

test("a session freezes the inherited profile once: later pin and active changes do not move it", () => {
	const f = fixture();
	f.pinLocal("frontier");
	const first = resolveSessionProfile(options(f, "session-a"));
	assert.equal(first.kind, "inherited");
	f.pinLocal("local");
	f.setActive("team");
	const second = resolveSessionProfile(options(f, "session-a"));
	assert.deepEqual(second, { kind: "inherited", profile: { name: "frontier", origin: "local", modelProfiles: FRONTIER } });
	assert.deepEqual(sessionProfileModelProfiles(second), FRONTIER);
});

test("a read-only profile lookup uses live defaults without freezing either profile or orchestrator", () => {
	const f = fixture();
	let orchestratorReads = 0;
	const opts = { ...options(f, "session-a"), readDefaultOrchestrator: () => {
		orchestratorReads++;
		return { model: "openai/gpt-5", tier: "fast" as const };
	} };
	assert.deepEqual(resolveSessionProfile(opts, "read-only"), { kind: "live", profile: undefined });
	f.setActive("frontier");
	assert.deepEqual(resolveSessionProfile(opts, "read-only"), { kind: "live", profile: { name: "frontier", origin: "global", modelProfiles: FRONTIER } });
	assert.equal(orchestratorReads, 0);
	f.setActive("local");
	assert.deepEqual(resolveSessionProfile(opts), { kind: "inherited", profile: { name: "local", origin: "global", modelProfiles: LOCAL } });
	assert.equal(orchestratorReads, 1);
	assert.deepEqual(readFrozenDefaultOrchestrator("session-a"), { model: "openai/gpt-5", tier: "fast" });
	f.setActive("frontier");
	assert.deepEqual(resolveSessionProfile(opts, "read-only"), { kind: "inherited", profile: { name: "local", origin: "global", modelProfiles: LOCAL } });
});

test("a read-only profile lookup keeps recorded authority and an existing empty freeze ahead of live defaults", () => {
	const f = fixture();
	const opts = options(f, "session-a");
	freezeSessionProfileAtStartup(opts);
	f.setActive("frontier");
	assert.deepEqual(resolveSessionProfile(opts, "read-only"), { kind: "inherited", profile: undefined });

	bindSessionProfile("session-a", "local", LOCAL, { origin: "repo" });
	assert.deepEqual(resolveSessionProfile(opts, "read-only"), { kind: "inherited", profile: { name: "local", origin: "repo", modelProfiles: LOCAL } });
	bindSessionProfile("session-a", "team", TEAM);
	assert.deepEqual(resolveSessionProfile(opts, "read-only"), { kind: "explicit", name: "team", modelProfiles: TEAM });

	recordSessionProfileStartupNone("session-b");
	assert.deepEqual(resolveSessionProfile(options(f, "session-b"), "read-only"), { kind: "inherited", profile: undefined });
});

test("editing the frozen profile in profiles.json does not change the frozen content", () => {
	const f = fixture();
	f.setActive("frontier");
	freezeSessionProfileAtStartup(options(f, "session-a"));
	f.editProfile("frontier", LOCAL);
	assert.deepEqual(sessionProfileModelProfiles(resolveSessionProfile(options(f, "session-a"))), FRONTIER);
});

test("a session started after the change freezes the new default; the open one keeps its own", () => {
	const f = fixture();
	f.pinLocal("frontier");
	freezeSessionProfileAtStartup(options(f, "session-a"));
	f.pinLocal("local");
	freezeSessionProfileAtStartup(options(f, "session-b"));
	assert.equal(readFrozenInheritedProfile("session-a")?.profile?.name, "frontier");
	assert.equal(readFrozenInheritedProfile("session-b")?.profile?.name, "local");
});

test("startup freeze is idempotent: a second call keeps the first snapshot", () => {
	const f = fixture();
	f.setActive("frontier");
	freezeSessionProfileAtStartup(options(f, "session-a"));
	f.setActive("local");
	freezeSessionProfileAtStartup(options(f, "session-a"));
	assert.equal(readFrozenInheritedProfile("session-a")?.profile?.name, "frontier");
});

test("a session with no profile anywhere freezes 'no profile' and keeps today's routing", () => {
	const f = fixture();
	const first = resolveSessionProfile(options(f, "session-a"));
	assert.deepEqual(first, { kind: "inherited", profile: undefined });
	assert.equal(sessionProfileModelProfiles(first), undefined);
	f.pinLocal("frontier");
	const second = resolveSessionProfile(options(f, "session-a"));
	assert.deepEqual(second, { kind: "inherited", profile: undefined });
	assert.equal(sessionProfileModelProfiles(second), undefined);
	assert.equal(sessionProfileLabel(second), undefined);
});

test("an explicit Enter binding outranks the frozen inherited profile", () => {
	const f = fixture();
	f.pinLocal("frontier");
	freezeSessionProfileAtStartup(options(f, "session-a"));
	bindSessionProfile("session-a", "team", { worker: { model: "openai/gpt-5" } });
	const resolution = resolveSessionProfile(options(f, "session-a"));
	assert.deepEqual(resolution, { kind: "explicit", name: "team", modelProfiles: { worker: { model: "openai/gpt-5" } } });
	assert.equal(sessionProfileLabel(resolution), "team (session)");
});

test("follow mode re-resolves p → P → G on every call and never freezes", () => {
	const f = fixture();
	const env = { [PROFILE_FOLLOW_ENV]: "1" };
	f.pinLocal("frontier");
	freezeSessionProfileAtStartup(options(f, "session-a", env));
	assert.equal(readFrozenInheritedProfile("session-a"), undefined);
	assert.equal(resolveSessionProfile(options(f, "session-a", env)).kind, "follow");
	assert.deepEqual(sessionProfileModelProfiles(resolveSessionProfile(options(f, "session-a", env))), FRONTIER);
	f.pinLocal("local");
	assert.deepEqual(sessionProfileModelProfiles(resolveSessionProfile(options(f, "session-a", env))), LOCAL);
	assert.equal(readFrozenInheritedProfile("session-a"), undefined);
});

test("Enter in follow mode makes the binding explicit: later defaults no longer apply", () => {
	const f = fixture();
	const env = { [PROFILE_FOLLOW_ENV]: "1" };
	f.pinLocal("frontier");
	bindSessionProfile("session-a", "team", { worker: { model: "openai/gpt-5" } });
	f.pinLocal("local");
	const resolution = resolveSessionProfile(options(f, "session-a", env));
	assert.equal(resolution.kind, "explicit");
	assert.deepEqual(sessionProfileModelProfiles(resolution), { worker: { model: "openai/gpt-5" } });
});

test("profileFollowEnabled accepts only GENTLE_PI_PROFILE_FOLLOW=1", () => {
	assert.equal(PROFILE_FOLLOW_ENV, "GENTLE_PI_PROFILE_FOLLOW");
	assert.equal(profileFollowEnabled({ GENTLE_PI_PROFILE_FOLLOW: "1" }), true);
	assert.equal(profileFollowEnabled({ GENTLE_PI_PROFILE_FOLLOW: "0" }), false);
	assert.equal(profileFollowEnabled({ GENTLE_PI_PROFILE_FOLLOW: "" }), false);
	assert.equal(profileFollowEnabled({}), false);
});

test("subagent children never freeze: they resolve live", () => {
	const f = fixture();
	const env = { GENTLE_PI_AGENTS_CHILD: "1" };
	f.pinLocal("frontier");
	freezeSessionProfileAtStartup(options(f, "child-a", env));
	assert.equal(readFrozenInheritedProfile("child-a"), undefined);
	const resolution = resolveSessionProfile(options(f, "child-a", env));
	assert.equal(resolution.kind, "live");
	assert.equal(readFrozenInheritedProfile("child-a"), undefined);
	f.pinLocal("local");
	assert.deepEqual(sessionProfileModelProfiles(resolveSessionProfile(options(f, "child-a", env))), LOCAL);
});

test("without a session id the resolution is live and nothing is frozen", () => {
	const f = fixture();
	f.pinLocal("frontier");
	const resolution = resolveSessionProfile(options(f, undefined));
	assert.equal(resolution.kind, "live");
	assert.deepEqual(sessionProfileModelProfiles(resolution), FRONTIER);
});

test("labels keep today's spelling: (session), (local), (repo), bare global name", () => {
	const f = fixture();
	f.pinLocal("frontier");
	assert.equal(sessionProfileLabel(resolveSessionProfile(options(f, "s-local"))), "frontier (local)");
	f.pinLocal(undefined);
	f.declareRepo("team");
	assert.equal(sessionProfileLabel(resolveSessionProfile(options(f, "s-repo"))), "team (repo)");
	f.declareRepo(undefined);
	f.setActive("local");
	assert.equal(sessionProfileLabel(resolveSessionProfile(options(f, "s-global"))), "local");
});

test("drift notice: shown once per distinct change of the defaults", () => {
	const f = fixture();
	f.pinLocal("frontier");
	const opts = options(f, "session-a");
	freezeSessionProfileAtStartup(opts);
	assert.equal(inheritedProfileDriftNotice(opts), undefined, "no drift while the defaults match");
	f.pinLocal("local");
	assert.equal(
		inheritedProfileDriftNotice(opts),
		'el Gentleman: the default profile changed to "local" (local), this session keeps "frontier" (local). Open /gentle:profiles and choose Use in this session to adopt one.',
	);
	assert.equal(inheritedProfileDriftNotice(opts), undefined, "the same change is not repeated");
	f.pinLocal(undefined);
	f.setActive("team");
	assert.equal(
		inheritedProfileDriftNotice(opts),
		'el Gentleman: the default profile changed to "team" (global), this session keeps "frontier" (local). Open /gentle:profiles and choose Use in this session to adopt one.',
	);
	assert.equal(inheritedProfileDriftNotice(opts), undefined);
	assert.equal(readFrozenInheritedProfile("session-a")?.profile?.name, "frontier", "the notice never adopts the new default");
});

test("drift notice: an explicit binding learns its profile definition changed in profiles.json", () => {
	const f = fixture({ team: { worker: { model: "openai/old" } } });
	const opts = options(f, "session-a");
	bindSessionProfile("session-a", "team", { worker: { model: "openai/old" } });
	assert.equal(inheritedProfileDriftNotice(opts), undefined, "no drift while the definition matches the binding");

	f.editProfile("team", { worker: { model: "openai/new" } });
	const notice = inheritedProfileDriftNotice(opts);
	assert.match(notice ?? "", /the profile definition changed to "team"/);
	assert.match(notice ?? "", /this session keeps the binding from selection/);
	assert.match(notice ?? "", /Open \/gentle:profiles and choose Use in this session to adopt one\.$/, "the notice names the current adoption action");
	assert.doesNotMatch(notice ?? "", /Press Enter/, "the retired Enter instruction never comes back");
	assert.equal(inheritedProfileDriftNotice(opts), undefined, "the same change is not repeated");

	f.editProfile("team", { worker: { model: "openai/older" } });
	assert.match(inheritedProfileDriftNotice(opts) ?? "", /the profile definition changed to "team"/, "a different edit is a distinct change");
	assert.equal(inheritedProfileDriftNotice(opts), undefined);
	f.editProfile("team", { worker: { model: "openai/old" } });
	assert.equal(inheritedProfileDriftNotice(opts), undefined, "reverting to the bound content is not drift");

	const childOpts = options(f, "session-b", { GENTLE_PI_AGENTS_CHILD: "1" });
	bindSessionProfile("session-b", "team", { worker: { model: "openai/old" } });
	assert.equal(inheritedProfileDriftNotice(childOpts), undefined, "children never get the notice");
});

// B1 (gentle-shell#3840, section 5): a private snapshot is an explicit choice
// of the edited copy; the name is provenance, so the label spells it out.
test("an explicit snapshot resolves with its marker and digest, labelled name (snapshot)", () => {
	const f = fixture();
	const edited: AgentModelConfig = { worker: { model: "ollama/llama" } };
	bindSessionProfile("session-a", "local", edited, { snapshot: true, sourceDigest: profileDefinitionDigest(LOCAL) });
	const resolution = resolveSessionProfile(options(f, "session-a"));
	assert.deepEqual(resolution, { kind: "explicit", name: "local", modelProfiles: edited, snapshot: true, sourceDigest: profileDefinitionDigest(LOCAL) });
	assert.equal(sessionProfileLabel(resolution), "local (snapshot)");
	assert.deepEqual(sessionProfileModelProfiles(resolution), edited, "the edited copy routes");

	bindSessionProfile("session-b", "local", edited, { snapshot: true });
	assert.deepEqual(resolveSessionProfile(options(f, "session-b")), { kind: "explicit", name: "local", modelProfiles: edited, snapshot: true }, "an absent digest adds no field");
	assert.equal(sessionProfileLabel(resolveSessionProfile(options(f, "session-b"))), "local (snapshot)");

	bindSessionProfile("session-c", "local", edited);
	assert.deepEqual(resolveSessionProfile(options(f, "session-c")), { kind: "explicit", name: "local", modelProfiles: edited }, "a plain explicit binding keeps today's shape");
	assert.equal(sessionProfileLabel(resolveSessionProfile(options(f, "session-c"))), "local (session)");
});

// B1 real-session follow-up (gentle-shell#3840): once the saved profile holds
// the same definition as the snapshot's copy (Save or Make default of its own
// edits), nothing is unsaved, so it presents as a plain session binding. The
// record keeps its marker; differing again, or a deleted source, is a snapshot.
test("a snapshot whose copy equals its saved profile is labelled name (session), a differing one name (snapshot) (#3840)", () => {
	const f = fixture();
	const edited: AgentModelConfig = { worker: { thinking: "low", model: "ollama/llama" } };
	bindSessionProfile("session-a", "local", edited, { snapshot: true, sourceDigest: profileDefinitionDigest(LOCAL) });
	const opts = options(f, "session-a");
	assert.equal(sessionProfileLabel(resolveSessionProfile(opts)), "local (snapshot)", "a copy that differs from the saved profile is a snapshot");

	f.editProfile("local", { worker: { model: "ollama/llama", thinking: "low" } });
	assert.equal(sessionProfileLabel(resolveSessionProfile(opts)), "local (session)", "a copy equal to the saved profile, key order aside, is a plain session binding");
	assert.deepEqual(sessionProfileModelProfiles(resolveSessionProfile(opts)), edited, "the copy still routes");
	assert.equal(readSessionProfileBinding("session-a")?.snapshot, true, "the binding keeps its snapshot marker");

	f.editProfile("local", { worker: { model: "ollama/qwen2" } });
	assert.equal(sessionProfileLabel(resolveSessionProfile(opts)), "local (snapshot)", "differing again brings the snapshot back");

	writeProfilesFileSync(profilesFilePath(f.configHome), createProfile(emptyProfilesFile(), "frontier", FRONTIER));
	assert.equal(sessionProfileLabel(resolveSessionProfile(opts)), "local (snapshot)", "a deleted source stays a snapshot");
});

// B1 (gentle-shell#3840, section 6): the copy diverging from the store is the
// snapshot's purpose, so #2231's definition-drift comparison says nothing.
test("drift notice: a snapshot never gets the #2231 definition-drift notice", () => {
	const f = fixture();
	const edited: AgentModelConfig = { worker: { model: "ollama/llama" } };
	bindSessionProfile("session-a", "local", edited, { snapshot: true, sourceDigest: profileDefinitionDigest(LOCAL) });
	const opts = options(f, "session-a");
	assert.equal(inheritedProfileDriftNotice(opts), undefined, "the copy differs from the store on purpose");
	assert.equal(inheritedProfileDriftNotice(opts), undefined);

	bindSessionProfile("session-b", "local", edited);
	assert.match(inheritedProfileDriftNotice(options(f, "session-b")) ?? "", /the profile definition changed to "local"/, "the same divergence still notifies a plain binding");
});

// B1 (gentle-shell#3840, section 6): the source of a snapshot changing is
// worth one informational notice per distinct change, and never an adoption.
test("drift notice: a snapshot learns its source changed once per distinct change", () => {
	const f = fixture();
	const edited: AgentModelConfig = { worker: { model: "ollama/llama" } };
	bindSessionProfile("session-a", "local", edited, { snapshot: true, sourceDigest: profileDefinitionDigest(LOCAL) });
	const opts = options(f, "session-a");
	assert.equal(inheritedProfileDriftNotice(opts), undefined, "no notice while the source still matches the snapshot digest");

	f.editProfile("local", { worker: { model: "ollama/qwen2" } });
	assert.equal(
		inheritedProfileDriftNotice(opts),
		'el Gentleman: the saved profile "local" changed since this session\'s snapshot; this session keeps its edited copy. Open /gentle:profiles to review or save it.',
	);
	assert.equal(inheritedProfileDriftNotice(opts), undefined, "the same change is not repeated");

	f.editProfile("local", { worker: { model: "ollama/qwen3" } });
	assert.match(inheritedProfileDriftNotice(opts) ?? "", /the saved profile "local" changed since this session's snapshot/);
	assert.equal(inheritedProfileDriftNotice(opts), undefined);

	f.editProfile("local", LOCAL);
	assert.equal(inheritedProfileDriftNotice(opts), undefined, "a source back at the snapshot's own digest is not a change");
	assert.deepEqual(sessionProfileModelProfiles(resolveSessionProfile(opts)), edited, "the notice never adopts the store definition");
});

test("drift notice: a snapshot whose saved profile is gone stays silent", () => {
	const f = fixture();
	bindSessionProfile("session-a", "local", { worker: { model: "ollama/llama" } }, { snapshot: true, sourceDigest: profileDefinitionDigest(LOCAL) });
	writeProfilesFileSync(profilesFilePath(f.configHome), createProfile(emptyProfilesFile(), "frontier", FRONTIER));
	assert.equal(inheritedProfileDriftNotice(options(f, "session-a")), undefined, "a deleted source is silent");
});

// R2-002 (gentle-shell#3840): the source-changed notice keys its once-per-change
// memory by session id; without one (undefined, or the empty id the freeze also
// treats as absent) there is nothing to key, so it stays silent and never throws.
test("drift notice: a snapshot without a session id stays silent and never throws", () => {
	const f = fixture();
	bindSessionProfile("", "local", { worker: { model: "ollama/llama" } }, { snapshot: true, sourceDigest: profileDefinitionDigest(LOCAL) });
	f.editProfile("local", { worker: { model: "ollama/qwen2" } });
	assert.equal(resolveSessionProfile(options(f, "")).kind, "explicit", "the empty id still resolves the snapshot");
	for (const sessionId of ["", undefined]) {
		let notice: string | undefined;
		assert.doesNotThrow(() => { notice = inheritedProfileDriftNotice(options(f, sessionId)); });
		assert.equal(notice, undefined, `session id ${JSON.stringify(sessionId)} gets no notice`);
	}
});

test("drift notice: a snapshot without a source digest stays silent", () => {
	const f = fixture();
	bindSessionProfile("session-a", "local", { worker: { model: "ollama/llama" } }, { snapshot: true });
	f.editProfile("local", { worker: { model: "ollama/qwen2" } });
	assert.equal(inheritedProfileDriftNotice(options(f, "session-a")), undefined, "without a digest there is nothing to compare");
});

// B1 maintainer review (gentle-shell#3840): saving the snapshot's own edits
// makes the store match the session's copy; that is not a source change.
test("drift notice: saving the snapshot's own copy is not a source change (#3840)", () => {
	const f = fixture();
	const edited: AgentModelConfig = { worker: { model: "ollama/llama" } };
	bindSessionProfile("session-a", "local", edited, { snapshot: true, sourceDigest: profileDefinitionDigest(LOCAL) });
	f.editProfile("local", edited);
	assert.equal(inheritedProfileDriftNotice(options(f, "session-a")), undefined);
});

test("drift notice: an edit of the default profile's content counts as a change", () => {
	const f = fixture();
	f.setActive("frontier");
	const opts = options(f, "session-a");
	freezeSessionProfileAtStartup(opts);
	f.editProfile("frontier", LOCAL);
	assert.match(inheritedProfileDriftNotice(opts) ?? "", /changed to "frontier" \(global\), this session keeps "frontier" \(global\)/);
});

test("drift notice: memory is per session", () => {
	const f = fixture();
	f.pinLocal("frontier");
	freezeSessionProfileAtStartup(options(f, "session-a"));
	freezeSessionProfileAtStartup(options(f, "session-b"));
	f.pinLocal("local");
	assert.notEqual(inheritedProfileDriftNotice(options(f, "session-a")), undefined);
	assert.notEqual(inheritedProfileDriftNotice(options(f, "session-b")), undefined);
});

test("drift notice covers a session frozen without a profile and a default that disappears", () => {
	const f = fixture();
	const none = options(f, "session-none");
	freezeSessionProfileAtStartup(none);
	f.pinLocal("frontier");
	assert.equal(
		inheritedProfileDriftNotice(none),
		'el Gentleman: the default profile changed to "frontier" (local), this session keeps no profile. Open /gentle:profiles and choose Use in this session to adopt one.',
	);
	const kept = options(f, "session-kept");
	freezeSessionProfileAtStartup(kept);
	f.pinLocal(undefined);
	assert.equal(
		inheritedProfileDriftNotice(kept),
		'el Gentleman: the default profile changed to no profile, this session keeps "frontier" (local). Open /gentle:profiles and choose Use in this session to adopt one.',
	);
});

test("drift notice is never shown after an explicit Enter, in follow mode, or in a child", () => {
	const f = fixture();
	f.pinLocal("frontier");
	const explicit = options(f, "session-explicit");
	freezeSessionProfileAtStartup(explicit);
	bindSessionProfile("session-explicit", "team", TEAM);
	const follow = options(f, "session-follow", { [PROFILE_FOLLOW_ENV]: "1" });
	const child = options(f, "session-child", { GENTLE_PI_AGENTS_CHILD: "1" });
	f.pinLocal("local");
	assert.equal(inheritedProfileDriftNotice(explicit), undefined);
	assert.equal(inheritedProfileDriftNotice(follow), undefined);
	assert.equal(inheritedProfileDriftNotice(child), undefined);
});

test("drift comparison on a session not frozen yet freezes the current default and reports nothing", () => {
	const f = fixture();
	f.pinLocal("frontier");
	assert.equal(inheritedProfileDriftNotice(options(f, "session-a")), undefined);
	assert.equal(readFrozenInheritedProfile("session-a")?.profile?.name, "frontier");
});

test("sessionProfileRoutingAt: explicit and frozen profiles apply to any target, a foreign repository included", () => {
	const session = fixture();
	session.pinLocal("frontier");
	const foreign = fixture();
	foreign.pinLocal("local");
	const target = { cwd: foreign.cwd, configHome: foreign.configHome, resolveWorktree: foreign.resolveWorktree, foreignRepository: true };
	assert.deepEqual(sessionProfileRoutingAt(resolveSessionProfile(options(session, "session-a")), target), FRONTIER);
	bindSessionProfile("session-b", "team", TEAM);
	// The binding keeps the whole profile; routing carries its role keys, never the reserved orchestrator key.
	assert.deepEqual(sessionProfileRoutingAt(resolveSessionProfile(options(session, "session-b")), target), { worker: TEAM.worker });
});

test("sessionProfileRoutingAt: a session frozen without a profile keeps a foreign repository's own defaults", () => {
	const session = fixture();
	const foreign = fixture();
	foreign.pinLocal("local");
	const resolution = resolveSessionProfile(options(session, "session-a"));
	session.pinLocal("frontier");
	assert.deepEqual(sessionProfileRoutingAt(resolution, { cwd: foreign.cwd, configHome: foreign.configHome, resolveWorktree: foreign.resolveWorktree, foreignRepository: true }), LOCAL);
	assert.equal(sessionProfileRoutingAt(resolution, { cwd: session.cwd, configHome: session.configHome, resolveWorktree: session.resolveWorktree }), undefined, "its own clone keeps no profile");
});

test("sessionProfileRoutingAt: a session frozen without a profile never picks up the global active profile in a foreign repository", () => {
	const session = fixture();
	const resolution = resolveSessionProfile(options(session, "session-a"));
	const foreign = fixture();
	foreign.setActive("team");
	assert.equal(sessionProfileRoutingAt(resolution, { cwd: foreign.cwd, configHome: foreign.configHome, resolveWorktree: foreign.resolveWorktree, foreignRepository: true }), undefined);
	foreign.declareRepo("local");
	assert.deepEqual(sessionProfileRoutingAt(resolution, { cwd: foreign.cwd, configHome: foreign.configHome, resolveWorktree: foreign.resolveWorktree, foreignRepository: true }), LOCAL, "the foreign repository's own declaration still applies");
});

test("sessionProfileRoutingAt: follow reads the defaults of the target", () => {
	const session = fixture();
	session.pinLocal("frontier");
	const other = fixture();
	other.pinLocal("local");
	const resolution = resolveSessionProfile(options(session, "session-a", { [PROFILE_FOLLOW_ENV]: "1" }));
	assert.deepEqual(sessionProfileRoutingAt(resolution, { cwd: other.cwd, configHome: other.configHome, resolveWorktree: other.resolveWorktree }), LOCAL);
});

// A2 (gentle-shell#2742, section 4): a published startup record is the
// session's inherited profile, taken as recorded instead of freezing again.
test("a startup record resolves as the inherited profile with its origin and label, without a new freeze", () => {
	const f = fixture();
	f.setActive("frontier");
	const records = [["local", "local", "local (local)", LOCAL, LOCAL], ["repo", "frontier", "frontier (repo)", FRONTIER, FRONTIER], ["global", "team", "team", TEAM, { worker: TEAM.worker }]] as const;
	for (const [origin, name, label, definition, roles] of records) {
		bindSessionProfile(`s-${origin}`, name, definition, { origin });
		const resolution = resolveSessionProfile(options(f, `s-${origin}`));
		assert.deepEqual(resolution, { kind: "inherited", profile: { name, origin, modelProfiles: roles } }, "launch routing drops the orchestrator key");
		assert.equal(sessionProfileLabel(resolution), label);
		assert.equal(readFrozenInheritedProfile(`s-${origin}`), undefined);
	}
	const foreign = fixture();
	foreign.pinLocal("local");
	const target = { cwd: foreign.cwd, configHome: foreign.configHome, resolveWorktree: foreign.resolveWorktree, foreignRepository: true };
	assert.deepEqual(sessionProfileRoutingAt(resolveSessionProfile(options(f, "s-repo")), target), FRONTIER, "the recorded profile applies in a foreign repository");
});

test("an explicit choice stays explicit with or without a recorded startup state", () => {
	const f = fixture();
	bindSessionProfile("s-known", "local", LOCAL, { startup: { origin: "global", name: "team", modelProfiles: TEAM } });
	bindSessionProfile("s-none", "local", LOCAL, { startup: "none" });
	for (const id of ["s-known", "s-none"]) {
		assert.deepEqual(resolveSessionProfile(options(f, id)), { kind: "explicit", name: "local", modelProfiles: LOCAL });
		assert.equal(sessionProfileLabel(resolveSessionProfile(options(f, id))), "local (session)");
	}
});

test("a startup-none record resolves no session profile without freezing the current defaults", () => {
	const f = fixture();
	f.setActive("frontier");
	recordSessionProfileStartupNone("session-a");
	freezeSessionProfileAtStartup(options(f, "session-a"));
	const resolution = resolveSessionProfile(options(f, "session-a"));
	assert.deepEqual(resolution, { kind: "inherited", profile: undefined });
	assert.equal(sessionProfileLabel(resolution), undefined);
	const foreign = fixture();
	foreign.pinLocal("local");
	const target = { cwd: foreign.cwd, configHome: foreign.configHome, resolveWorktree: foreign.resolveWorktree, foreignRepository: true };
	assert.deepEqual(sessionProfileRoutingAt(resolution, target), LOCAL, "a foreign repository uses its own pins");
});

// A3 S4 (gentle-shell#1064), changed on purpose: follow ignores a recorded
// startup profile and resolves the current defaults; a startup-none record
// resolves those same defaults.
test("follow mode ignores a recorded startup profile and resolves the current defaults after a startup-none record", () => {
	const f = fixture();
	const env = { [PROFILE_FOLLOW_ENV]: "1" };
	f.pinLocal("frontier");
	bindSessionProfile("s-bind", "team", TEAM, { origin: "global" });
	assert.deepEqual(resolveSessionProfile(options(f, "s-bind", env)), { kind: "follow", profile: { name: "frontier", origin: "local", modelProfiles: FRONTIER } }, "follow never reads the startup bind");
	recordSessionProfileStartupNone("s-none");
	assert.deepEqual(resolveSessionProfile(options(f, "s-none", env)), { kind: "follow", profile: { name: "frontier", origin: "local", modelProfiles: FRONTIER } });
});

// A3 S4 (gentle-shell#1064): reading side. A `follow` session ignores a startup
// bind from the record, from any origin, and resolves the current defaults; it
// never freezes and the inherited drift notice never applies.
test("follow mode ignores a recorded startup profile from every origin and routes the current defaults", () => {
	const f = fixture();
	const env = { [PROFILE_FOLLOW_ENV]: "1" };
	f.pinLocal("frontier");
	for (const origin of ["local", "repo", "global"] as const) {
		const id = `s-${origin}`;
		bindSessionProfile(id, "team", TEAM, { origin });
		const resolution = resolveSessionProfile(options(f, id, env));
		assert.deepEqual(resolution, { kind: "follow", profile: { name: "frontier", origin: "local", modelProfiles: FRONTIER } }, `a ${origin} startup bind does not outrank the current defaults`);
		assert.deepEqual(sessionProfileRoutingAt(resolution, options(f, id)), FRONTIER, "a launch reads the current defaults too");
		assert.equal(readFrozenInheritedProfile(id), undefined, "follow never freezes");
		assert.equal(inheritedProfileDriftNotice(options(f, id, env)), undefined, "follow sessions are never compared");
	}
	const foreign = fixture();
	foreign.declareRepo("team");
	foreign.setActive("local");
	const target = { cwd: foreign.cwd, configHome: foreign.configHome, resolveWorktree: foreign.resolveWorktree, foreignRepository: true };
	assert.deepEqual(
		JSON.parse(JSON.stringify(sessionProfileRoutingAt(resolveSessionProfile(options(f, "s-global", env)), target))),
		{ worker: TEAM.worker },
		"a foreign launch reads that repository's own defaults",
	);
});

// A3 S4 (gentle-shell#1064): the explicit choice still wins over follow, with or
// without the startup state its record carries.
test("follow mode keeps an explicit choice that carried a startup state", () => {
	const f = fixture();
	const env = { [PROFILE_FOLLOW_ENV]: "1" };
	f.pinLocal("frontier");
	bindSessionProfile("s-known", "local", LOCAL, { startup: { origin: "global", name: "team", modelProfiles: TEAM } });
	bindSessionProfile("s-none", "local", LOCAL, { startup: "none" });
	for (const id of ["s-known", "s-none"]) {
		const resolution = resolveSessionProfile(options(f, id, env));
		assert.deepEqual(resolution, { kind: "explicit", name: "local", modelProfiles: LOCAL }, `${id} keeps its explicit choice`);
		assert.equal(sessionProfileLabel(resolution), "local (session)");
	}
	f.pinLocal("team");
	assert.deepEqual(sessionProfileModelProfiles(resolveSessionProfile(options(f, "s-known", env))), LOCAL, "later defaults never move an explicit choice");
});

// B1 (gentle-shell#3840, section 4): follow mode routes a snapshot bind as v1
// routes any explicit choice: the edited copy, never the current defaults.
test("follow mode keeps an explicit snapshot with its edited copy, labelled name (snapshot)", () => {
	const f = fixture();
	const env = { [PROFILE_FOLLOW_ENV]: "1" };
	f.pinLocal("frontier");
	const edited: AgentModelConfig = { worker: { model: "ollama/llama" } };
	bindSessionProfile("s-snap", "local", edited, { snapshot: true, sourceDigest: profileDefinitionDigest(LOCAL) });
	const resolution = resolveSessionProfile(options(f, "s-snap", env));
	assert.deepEqual(resolution, { kind: "explicit", name: "local", modelProfiles: edited, snapshot: true, sourceDigest: profileDefinitionDigest(LOCAL) });
	assert.equal(sessionProfileLabel(resolution), "local (snapshot)");
});

// A2 (gentle-shell#2742, section 3): only a freeze at the session's own start
// knows the startup state, with the profile's full definition.
test("own start captures the startup profile with its full definition, orchestrator included", () => {
	const f = fixture();
	f.setActive("team");
	freezeSessionProfileAtOwnStart(options(f, "session-a"));
	assert.deepEqual(JSON.parse(JSON.stringify(readSessionProfileOwnStartup("session-a"))), { origin: "global", name: "team", modelProfiles: TEAM });
});

test("own start freezes the full orchestrator without requiring a tier, independently of role routing", () => {
	const f = fixture({ team: { ...TEAM, orchestrator: { model: "openai/gpt-5", thinking: "high" } } });
	f.setActive("team");
	const opts = options(f, "session-a");
	freezeSessionProfileAtOwnStart(opts);
	const entry = readFrozenDefaultOrchestrator("session-a");
	assert.deepEqual(entry, { model: "openai/gpt-5", thinking: "high" });
	entry!.model = "mutated";
	f.editProfile("team", LOCAL);
	freezeSessionProfileAtOwnStart(opts);
	assert.deepEqual(readFrozenDefaultOrchestrator("session-a"), { model: "openai/gpt-5", thinking: "high" }, "first startup wins and readers cannot mutate it");
	assert.deepEqual(JSON.parse(JSON.stringify(sessionProfileModelProfiles(resolveSessionProfile(opts)))), { worker: TEAM.worker });
});

test("Make default still updates only its applying session's frozen orchestrator", () => {
	const entry = { model: "openai/gpt-5", tier: "fast" as const };
	setFrozenDefaultOrchestrator("session-a", entry);
	entry.model = "mutated";
	assert.deepEqual(readFrozenDefaultOrchestrator("session-a"), { model: "openai/gpt-5", tier: "fast" });
	assert.equal(readFrozenDefaultOrchestrator("session-b"), undefined);
	setFrozenDefaultOrchestrator("session-a", undefined);
	assert.equal(readFrozenDefaultOrchestrator("session-a"), undefined);
});

test("a session frozen by a plain resume has no known startup state", () => {
	const f = fixture();
	f.setActive("team");
	freezeSessionProfileAtStartup(options(f, "session-a"));
	assert.equal(readFrozenInheritedProfile("session-a")?.profile?.name, "team", "the resume froze the default");
	assert.equal(readSessionProfileOwnStartup("session-a"), undefined);
});

test("own start with no profile anywhere records the startup state as none", () => {
	const f = fixture();
	freezeSessionProfileAtOwnStart(options(f, "session-a"));
	assert.equal(readSessionProfileOwnStartup("session-a"), "none");
});

test("own start leaves the startup state unknown when the stored definition no longer matches the frozen routing", () => {
	const f = fixture();
	f.setActive("team");
	const edited = fixture({ team: { worker: { model: "ollama/qwen" }, orchestrator: { model: "openai/gpt-5" } } });
	// The freeze reads profiles.json twice: once to resolve the default, once for
	// its definition. A configHome that moves to an edited store between the two
	// reads stands in for an edit landing in between, without racing a writer.
	let reads = 0;
	const opts = { ...options(f, "session-a"), readDefaultOrchestrator: () => undefined };
	Object.defineProperty(opts, "configHome", { get: () => (reads++ < 2 ? f.configHome : edited.configHome) });
	freezeSessionProfileAtOwnStart(opts);
	assert.equal(reads, 3, "two reads resolve the default, the third reads its definition");
	assert.deepEqual(JSON.parse(JSON.stringify(readFrozenInheritedProfile("session-a")?.profile)), { name: "team", origin: "global", modelProfiles: { worker: TEAM.worker } });
	assert.equal(readSessionProfileOwnStartup("session-a"), undefined);
});

test("drift notice after a resume that took a startup record is the inherited notice", () => {
	const f = fixture();
	f.setActive("team");
	const opts = options(f, "session-a");
	bindSessionProfile("session-a", "team", TEAM, { origin: "global" });
	assert.equal(inheritedProfileDriftNotice(opts), undefined, "the recorded definition, orchestrator included, matches the default");
	f.setActive("frontier");
	assert.equal(
		inheritedProfileDriftNotice(opts),
		'el Gentleman: the default profile changed to "frontier" (global), this session keeps "team" (global). Open /gentle:profiles and choose Use in this session to adopt one.',
	);
});
