import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { SessionManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import desktopRpc from "../extensions/gentle-desktop-rpc.ts";
import { createGentleAiExtension } from "../extensions/gentle-ai.ts";
import { PROFILES_KIND, PROFILES_VERSION } from "../lib/agent-profiles.ts";
import { PROFILE_PIN_KIND, PROFILE_PIN_VERSION, setProfilePinWorktreeResolverForTesting } from "../lib/agent-profile-pin.ts";
import { DESKTOP_RPC_SCHEMA } from "../lib/desktop-rpc.ts";
import {
	DESKTOP_PROFILES_METHODS,
	DESKTOP_PROFILES_SERVICE_CHANNEL,
	DESKTOP_PROFILES_SERVICE_SCHEMA,
	DesktopProfilesBridge,
	beginDesktopProfileApply,
	desktopConfirmationToken,
	endDesktopProfileApply,
	discoverDesktopProfilesService,
	type DesktopProfileApplyRequest,
	type DesktopProfileApplyResult,
	type DesktopProfileSaveRequest,
	type DesktopProfileSaveResult,
	type DesktopProfilesService,
} from "../lib/desktop-rpc-profiles.ts";
import { INTERACTIVE_HOST_ENV } from "../lib/rpc-host.ts";
import { readSessionProfileBinding, resetSessionProfileBindingsForTesting } from "../lib/session-profile-binding.ts";
import { resetFrozenInheritedProfilesForTesting } from "../lib/session-profile-freeze.ts";
import { createSessionProfileIntegration } from "../lib/session-profile-integration.ts";

const context = { cwd: "/repo" } as unknown as ExtensionContext;

function fakeService(result: DesktopProfileApplyResult, seen: DesktopProfileApplyRequest[] = []): DesktopProfilesService & { disposed: number } {
	const service = {
		schema: DESKTOP_PROFILES_SERVICE_SCHEMA as typeof DESKTOP_PROFILES_SERVICE_SCHEMA,
		disposed: 0,
		apply: async (request: DesktopProfileApplyRequest) => {
			seen.push(request);
			return result;
		},
		dispose() {
			service.disposed += 1;
		},
	};
	return service;
}

function bridgeWith(service: DesktopProfilesService | undefined): DesktopProfilesBridge {
	const bridge = new DesktopProfilesBridge({} as ExtensionAPI, async () => service);
	bridge.attach(context);
	return bridge;
}

test("apply_profile rejects malformed params before reaching the owner", async () => {
	const seen: DesktopProfileApplyRequest[] = [];
	const bridge = bridgeWith(fakeService({ status: "applied", notes: [] }, seen));
	const invalid = { ok: false, error: { code: "invalid_request", message: "Invalid apply_profile parameters" } };
	for (const params of [
		{},
		{ profile: "team" },
		{ profile: "", mode: "default" },
		{ profile: "x".repeat(129), mode: "default" },
		{ profile: "team", mode: "global" },
		{ profile: 1, mode: "default" },
		{ profile: "team", mode: "default", confirmation: 1 },
		{ profile: "team", mode: "default", confirmation: "x".repeat(129) },
		{ profile: "team", mode: "default", extra: true },
	]) {
		assert.deepEqual(await bridge.handle("apply_profile", params), invalid, JSON.stringify(params));
	}
	assert.equal(seen.length, 0);
});

test("apply_profile forwards exactly the request and maps each owner outcome", async () => {
	const seen: DesktopProfileApplyRequest[] = [];
	const confirm = fakeService({ status: "confirmation_required", title: "Apply profile \"team\"?", message: "diff", confirmation: "a".repeat(64) }, seen);
	assert.deepEqual(await bridgeWith(confirm).handle("apply_profile", { profile: "team", mode: "default" }), {
		ok: true,
		data: { profile: "team", mode: "default", status: "confirmation_required", confirmation: { title: "Apply profile \"team\"?", message: "diff", token: "a".repeat(64) } },
	});
	assert.deepEqual(seen, [{ profile: "team", mode: "default" }]);
	assert.equal(confirm.disposed, 1, "the owner service is disposed after each request");

	const notes = [{ level: "info" as const, text: "applied" }];
	const applied = fakeService({ status: "applied", notes }, seen);
	assert.deepEqual(await bridgeWith(applied).handle("apply_profile", { profile: "team", mode: "session", confirmation: "b".repeat(64) }), {
		ok: true,
		data: { profile: "team", mode: "session", status: "applied", notes },
		event: { name: "profile_applied", data: { profile: "team", mode: "session", source: "desktop" } },
	});
	assert.deepEqual(seen.at(-1), { profile: "team", mode: "session", confirmation: "b".repeat(64) });

	const failed = [{ level: "warning" as const, text: "could not apply" }];
	assert.deepEqual(await bridgeWith(fakeService({ status: "not_applied", notes: failed })).handle("apply_profile", { profile: "team", mode: "default" }), {
		ok: true,
		data: { profile: "team", mode: "default", status: "not_applied", notes: failed },
	});
	assert.deepEqual(await bridgeWith(fakeService({ status: "unknown_profile" })).handle("apply_profile", { profile: "team", mode: "default" }), {
		ok: false,
		error: { code: "unknown_profile", message: "No saved profile with that name" },
	});
	assert.deepEqual(await bridgeWith(fakeService({ status: "busy" })).handle("apply_profile", { profile: "team", mode: "default" }), {
		ok: false,
		error: { code: "profile_apply_busy", message: "Another profile apply is in progress" },
	});
});

test("apply_profile is unavailable without a host or an owner, and leaves other methods alone", async () => {
	const unavailable = { ok: false, error: { code: "profiles_unavailable", message: "Profiles owner unavailable for this session" } };
	assert.deepEqual(await bridgeWith(undefined).handle("apply_profile", { profile: "team", mode: "default" }), unavailable);
	const detached = new DesktopProfilesBridge({} as ExtensionAPI, async () => fakeService({ status: "applied", notes: [] }));
	assert.deepEqual(await detached.handle("apply_profile", { profile: "team", mode: "default" }), unavailable);
	const bridge = bridgeWith(fakeService({ status: "applied", notes: [] }));
	bridge.reset();
	assert.deepEqual(await bridge.handle("apply_profile", { profile: "team", mode: "default" }), unavailable, "a reset drops the host");
	assert.equal(await bridgeWith(fakeService({ status: "applied", notes: [] })).handle("get_config", { store: "profiles" }), undefined);
	const throwing = { schema: DESKTOP_PROFILES_SERVICE_SCHEMA, apply: async () => { throw new Error("boom"); }, dispose() {} } satisfies DesktopProfilesService;
	assert.deepEqual(await bridgeWith(throwing).handle("apply_profile", { profile: "team", mode: "default" }), unavailable);
});

test("discovery accepts only a schema-shaped owner", async () => {
	const listeners = new Map<string, Array<(payload: unknown) => void>>();
	const pi = {
		events: {
			on(channel: string, listener: (payload: unknown) => void) {
				listeners.set(channel, [...(listeners.get(channel) ?? []), listener]);
			},
			emit(channel: string, payload: unknown) {
				for (const listener of listeners.get(channel) ?? []) listener(payload);
			},
		},
	} as unknown as ExtensionAPI;
	assert.equal(await discoverDesktopProfilesService(pi, context), undefined, "no owner times out");
	const owner = fakeService({ status: "applied", notes: [] });
	pi.events.on(DESKTOP_PROFILES_SERVICE_CHANNEL, (payload) => {
		const request = payload as { context: unknown; respond(value: unknown): void };
		assert.equal(request.context, context);
		request.respond({ schema: "other/v1", apply: owner.apply, dispose: owner.dispose });
		request.respond(owner);
	});
	assert.equal(await discoverDesktopProfilesService(pi, context), owner);
});

test("the confirmation token binds the mode, profile, title, message and profile content", () => {
	const config = { worker: { model: "openai/alpha" } };
	const token = desktopConfirmationToken("default", "team", "Apply profile \"team\"?", "diff", config);
	assert.match(token, /^[0-9a-f]{64}$/);
	assert.equal(desktopConfirmationToken("default", "team", "Apply profile \"team\"?", "diff", { worker: { model: "openai/alpha" } }), token);
	for (const other of [
		desktopConfirmationToken("session", "team", "Apply profile \"team\"?", "diff", config),
		desktopConfirmationToken("default", "teams", "Apply profile \"team\"?", "diff", config),
		desktopConfirmationToken("default", "team", "Apply profile \"team\"?!", "diff", config),
		desktopConfirmationToken("default", "team", "Apply profile \"team\"?", "diff2", config),
		desktopConfirmationToken("default", "team", "Apply profile \"team\"?", "diff", { worker: { model: "openai/beta" } }),
	]) assert.notEqual(other, token);
});

// ---- gentle-shell#3983: B2 over RPC (draft, save_profile) ----

const team = { config: { worker: { model: "openai/alpha" } } };
const edited = { config: { worker: { model: "openai/beta" } } };

test("S1: apply_profile forwards a draft with its base and keeps the strict param shape", async () => {
	const seen: DesktopProfileApplyRequest[] = [];
	const bridge = bridgeWith(fakeService({ status: "applied", notes: [] }, seen));
	await bridge.handle("apply_profile", { profile: "team", mode: "session", draft: edited, base: team });
	await bridge.handle("apply_profile", { profile: "team", mode: "default", draft: { ...edited, orchestratorMode: "full-delegation", controlledEngineering: true }, base: null, save: "draft", confirmation: "c".repeat(64) });
	await bridge.handle("apply_profile", { profile: "team", mode: "default", draft: edited, base: { ...team, orchestratorMode: "organic", controlledEngineering: false }, save: "saved" });
	assert.deepEqual(seen, [
		{ profile: "team", mode: "session", draft: edited, base: team },
		{ profile: "team", mode: "default", confirmation: "c".repeat(64), draft: { ...edited, orchestratorMode: "full-delegation", controlledEngineering: true }, base: null, save: "draft" },
		{ profile: "team", mode: "default", draft: edited, base: { ...team, orchestratorMode: "organic", controlledEngineering: false }, save: "saved" },
	]);
	const invalid = { ok: false, error: { code: "invalid_request", message: "Invalid apply_profile parameters" } };
	for (const params of [
		{ profile: "team", mode: "session", draft: edited },
		{ profile: "team", mode: "session", base: team },
		{ profile: "team", mode: "session", save: "draft" },
		{ profile: "team", mode: "session", draft: edited, base: team, save: "draft" },
		{ profile: "team", mode: "default", draft: edited, base: team },
		{ profile: "team", mode: "default", draft: edited, base: team, save: "both" },
		{ profile: "team", mode: "default", save: "saved" },
		{ profile: "team", mode: "session", draft: { config: [] }, base: team },
		{ profile: "team", mode: "session", draft: { config: null }, base: team },
		{ profile: "team", mode: "session", draft: {}, base: team },
		{ profile: "team", mode: "session", draft: { config: { worker: { model: 5 } } }, base: team },
		{ profile: "team", mode: "session", draft: edited, base: { config: { worker: { thinking: "loud" } } } },
		{ profile: "team", mode: "session", draft: { ...edited, extra: 1 }, base: team },
		{ profile: "team", mode: "session", draft: { ...edited, orchestratorMode: "solo" }, base: team },
		{ profile: "team", mode: "session", draft: { ...edited, controlledEngineering: "yes" }, base: team },
		{ profile: "team", mode: "session", draft: edited, base: { ...team, extra: 1 } },
		{ profile: "team", mode: "session", draft: edited, base: "team" },
		{ profile: "team", mode: "session", draft: edited, base: team, extra: true },
	]) {
		assert.deepEqual(await bridge.handle("apply_profile", params), invalid, JSON.stringify(params));
	}
	assert.equal(seen.length, 3, "malformed drafts never reach the owner");
	const stale = [{ level: "warning" as const, text: "changed in another session" }];
	assert.deepEqual(await bridgeWith(fakeService({ status: "stale", notes: stale })).handle("apply_profile", { profile: "team", mode: "default", draft: edited, base: team, save: "draft" }), {
		ok: true,
		data: { profile: "team", mode: "default", status: "stale", notes: stale },
	});
});

test("S4: save_profile validates its params, forwards them, and maps each owner outcome", async () => {
	const seen: DesktopProfileSaveRequest[] = [];
	const notes = [{ level: "info" as const, text: "Saved \"team\"." }];
	const owner = (result: DesktopProfileSaveResult) => ({ ...fakeService({ status: "applied", notes: [] }), save: async (request: DesktopProfileSaveRequest) => { seen.push(request); return result; } });
	assert.deepEqual(await bridgeWith(owner({ status: "saved", notes })).handle("save_profile", { profile: "team", draft: edited, base: team }), {
		ok: true,
		data: { profile: "team", status: "saved", notes },
	});
	const refresh = { title: "Apply profile \"team\"?", message: "diff", confirmation: "d".repeat(64) };
	assert.deepEqual(await bridgeWith(owner({ status: "saved", notes, refresh })).handle("save_profile", { profile: "team", draft: edited, base: null, confirmation: "e".repeat(64) }), {
		ok: true,
		data: { profile: "team", status: "saved", notes, confirmation: { title: refresh.title, message: refresh.message, token: refresh.confirmation } },
	});
	assert.deepEqual(seen, [
		{ profile: "team", draft: edited, base: team },
		{ profile: "team", draft: edited, base: null, confirmation: "e".repeat(64) },
	]);
	for (const status of ["stale", "not_saved"] as const) {
		const failed = [{ level: "warning" as const, text: status }];
		assert.deepEqual(await bridgeWith(owner({ status, notes: failed })).handle("save_profile", { profile: "team", draft: edited, base: team }), {
			ok: true,
			data: { profile: "team", status, notes: failed },
		});
	}
	const invalid = { ok: false, error: { code: "invalid_request", message: "Invalid save_profile parameters" } };
	const before = seen.length;
	for (const params of [
		{},
		{ profile: "team" },
		{ profile: "team", draft: edited },
		{ profile: "team", base: team },
		{ profile: "", draft: edited, base: team },
		{ profile: "team", draft: { config: [] }, base: team },
		{ profile: "team", draft: edited, base: team, mode: "default" },
		{ profile: "team", draft: edited, base: team, save: "draft" },
		{ profile: "team", draft: edited, base: team, confirmation: 1 },
	]) {
		assert.deepEqual(await bridgeWith(owner({ status: "saved", notes })).handle("save_profile", params), invalid, JSON.stringify(params));
	}
	assert.equal(seen.length, before, "malformed params never reach the owner");
	const unavailable = { ok: false, error: { code: "profiles_unavailable", message: "Profiles owner unavailable for this session" } };
	assert.deepEqual(await bridgeWith(fakeService({ status: "applied", notes: [] })).handle("save_profile", { profile: "team", draft: edited, base: team }), unavailable, "an owner without save predates it");
});

// The real `/gentle:profiles` owner behind the bridge, discovered over the event bus.
function ownerHarness(t: test.TestContext) {
	const root = mkdtempSync(join(tmpdir(), "desktop-rpc-profiles-owner-"));
	const configHome = join(root, "global");
	const agentHome = join(root, "agent-home");
	const home = join(root, "home");
	const pinRoot = join(root, "worktree");
	const pinCommonDir = join(root, "git-common");
	for (const dir of [configHome, join(agentHome, "agents"), join(agentHome, "subagents"), join(root, ".pi", "agents"), join(root, ".pi", "gentle-ai"), home, pinRoot, pinCommonDir]) mkdirSync(dir, { recursive: true });
	writeFileSync(join(root, ".pi", "agents", "worker.md"), "---\nname: worker\ndescription: Worker\n---\nbody\n");
	const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, GENTLE_PI_CONFIG_HOME: process.env.GENTLE_PI_CONFIG_HOME, GENTLE_PI_AGENT_HOME: process.env.GENTLE_PI_AGENT_HOME };
	Object.assign(process.env, { HOME: home, USERPROFILE: home, GENTLE_PI_CONFIG_HOME: configHome, GENTLE_PI_AGENT_HOME: agentHome });
	resetFrozenInheritedProfilesForTesting();
	resetSessionProfileBindingsForTesting();
	setProfilePinWorktreeResolverForTesting(() => ({ root: pinRoot, commonDir: pinCommonDir }));
	t.after(() => {
		setProfilePinWorktreeResolverForTesting();
		resetSessionProfileBindingsForTesting();
		resetFrozenInheritedProfilesForTesting();
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		rmSync(root, { recursive: true, force: true });
	});
	const listeners = new Map<string, Array<(payload: unknown) => void>>();
	const pi = {
		on() {},
		registerTool() {},
		registerCommand() {},
		registerShortcut() {},
		setModel: async () => true,
		getThinkingLevel: () => "medium",
		setThinkingLevel() {},
		events: {
			on(channel: string, listener: (payload: unknown) => void) {
				listeners.set(channel, [...(listeners.get(channel) ?? []), listener]);
				return () => {};
			},
			emit(channel: string, payload: unknown) {
				for (const listener of listeners.get(channel) ?? []) listener(payload);
			},
		},
	} as unknown as ExtensionAPI;
	createGentleAiExtension({ nativeReviewCli: null })(pi);
	const manager = SessionManager.create(root, join(root, "sessions"));
	manager.appendMessage({ role: "user", content: "desktop profile actions", timestamp: 1 });
	createSessionProfileIntegration().start(manager, (type, data) => { manager.appendCustomEntry(type, data); }, { reason: "startup" });
	const bridge = new DesktopProfilesBridge(pi);
	bridge.attach({ cwd: root, hasUI: true, ui: {}, sessionManager: manager } as unknown as ExtensionContext);
	const storePath = join(configHome, "profiles.json");
	const modelsPath = join(configHome, "models.json");
	const settingsPath = join(agentHome, "settings.json");
	const localPinPath = join(pinCommonDir, "gentle-ai", "profile-pin.json");
	const writeStore = (profiles: Record<string, unknown>, active?: string, workflow?: Record<string, unknown>) => {
		writeFileSync(storePath, `${JSON.stringify({ kind: PROFILES_KIND, version: PROFILES_VERSION, profiles, ...(active === undefined ? {} : { active }), ...(workflow === undefined ? {} : { workflow }) }, null, 2)}\n`);
	};
	const writePin = (profile: string) => {
		mkdirSync(dirname(localPinPath), { recursive: true });
		writeFileSync(localPinPath, `${JSON.stringify({ kind: PROFILE_PIN_KIND, version: PROFILE_PIN_VERSION, profile }, null, 2)}\n`);
	};
	const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : undefined);
	const files = () => ({ store: read(storePath), models: read(modelsPath), settings: read(settingsPath), pin: read(localPinPath) });
	const store = () => JSON.parse(readFileSync(storePath, "utf8"));
	const binding = () => readSessionProfileBinding(manager.getSessionId());
	const call = async (method: string, params: Record<string, unknown>) => {
		const outcome = await bridge.handle(method, params);
		assert.ok(outcome, `${method} is handled`);
		return outcome as { ok: boolean; data?: any; error?: unknown; event?: unknown };
	};
	return { call, files, store, binding, writeStore, writePin, modelsPath };
}

test("S1: apply_profile without a draft keeps its confirmation, token and results unchanged", async (t) => {
	const h = ownerHarness(t);
	h.writeStore({ team: team.config, old: {} }, "old");
	writeFileSync(h.modelsPath, "{}\n");
	const before = h.files();
	const asked = await h.call("apply_profile", { profile: "team", mode: "default" });
	assert.equal(asked.ok, true);
	assert.deepEqual(Object.keys(asked.data), ["profile", "mode", "status", "confirmation"]);
	assert.equal(asked.data.status, "confirmation_required");
	const { title, message, token } = asked.data.confirmation;
	assert.equal(title, "Apply profile \"team\"?");
	assert.match(message, /worker: openai\/alpha \(added\)/);
	assert.doesNotMatch(message, /save the draft/);
	assert.equal(token, desktopConfirmationToken("default", "team", title, message, team.config), "the token binds the saved profile exactly as before");
	assert.deepEqual(h.files(), before, "asking writes nothing");
	const applied = await h.call("apply_profile", { profile: "team", mode: "default", confirmation: token });
	assert.equal(applied.data.status, "applied");
	assert.deepEqual(applied.event, { name: "profile_applied", data: { profile: "team", mode: "default", source: "desktop" } });
	assert.equal(h.store().active, "team");
	assert.deepEqual(h.store().profiles.team, team.config);
	const session = await h.call("apply_profile", { profile: "team", mode: "session" });
	assert.equal(session.data.status, "applied");
	assert.equal(h.binding()?.name, "team");
	assert.equal(h.binding()?.snapshot, undefined, "the saved profile binds as itself");
});

test("S2: apply_profile session with an edited routing draft binds a private snapshot and writes nothing", async (t) => {
	const h = ownerHarness(t);
	h.writeStore({ team: team.config, old: {} }, "old");
	writeFileSync(h.modelsPath, "{}\n");
	const before = h.files();
	const bound = await h.call("apply_profile", { profile: "team", mode: "session", draft: edited, base: team });
	assert.equal(bound.data.status, "applied");
	assert.equal(h.binding()?.name, "team");
	assert.equal(h.binding()?.snapshot, true, "the edited copy binds as a snapshot");
	assert.deepEqual(h.binding()?.modelProfiles, edited.config);
	assert.deepEqual(h.files(), before, "profiles.json, models.json and settings.json are untouched");
});

test("S2: a session draft that toggles the workflow persists it like terminal Use, revision-checked", async (t) => {
	const h = ownerHarness(t);
	h.writeStore({ team: team.config, old: {} }, "old");
	const staleBefore = h.files();
	const stale = await h.call("apply_profile", { profile: "team", mode: "session", draft: { ...edited, orchestratorMode: "full-delegation" }, base: { config: { worker: { model: "openai/gamma" } } } });
	assert.equal(stale.data.status, "stale");
	assert.match(stale.data.notes.at(-1).text, /"team" was changed in another session/);
	assert.deepEqual(h.files(), staleBefore, "a stale toggle writes nothing");
	assert.equal(h.binding(), undefined, "and binds nothing");
	const bound = await h.call("apply_profile", { profile: "team", mode: "session", draft: { ...edited, orchestratorMode: "full-delegation" }, base: team });
	assert.equal(bound.data.status, "applied");
	assert.deepEqual(h.store().profiles.team, team.config, "the routing edit is not saved");
	assert.deepEqual(h.store().workflow?.team, { orchestratorMode: "full-delegation" }, "the toggle is saved");
	assert.equal(h.store().active, "old");
	assert.equal(h.binding()?.snapshot, true);
	assert.deepEqual(h.binding()?.modelProfiles, edited.config);
	assert.equal(h.files().models, undefined, "no routing is written");
});

test("S3: Save and make default confirms the draft, then saves it with the guarded global apply", async (t) => {
	const h = ownerHarness(t);
	h.writeStore({ team: team.config, old: {} }, "old");
	writeFileSync(h.modelsPath, "{}\n");
	const before = h.files();
	const plain = await h.call("apply_profile", { profile: "team", mode: "default" });
	const asked = await h.call("apply_profile", { profile: "team", mode: "default", draft: edited, base: team, save: "draft" });
	assert.equal(asked.data.status, "confirmation_required");
	assert.match(asked.data.confirmation.message, /worker: openai\/beta \(added\)/);
	assert.match(asked.data.confirmation.message, /This will save the draft to profiles\.json: worker: openai\/alpha → openai\/beta\./);
	assert.notEqual(asked.data.confirmation.token, plain.data.confirmation.token);
	assert.deepEqual(h.files(), before, "asking writes nothing");
	const other = await h.call("apply_profile", { profile: "team", mode: "default", draft: { config: { worker: { model: "openai/gamma" } } }, base: team, save: "draft", confirmation: asked.data.confirmation.token });
	assert.equal(other.data.status, "confirmation_required", "the token covers the draft");
	assert.deepEqual(h.files(), before);
	const applied = await h.call("apply_profile", { profile: "team", mode: "default", draft: edited, base: team, save: "draft", confirmation: asked.data.confirmation.token });
	assert.equal(applied.data.status, "applied");
	assert.equal(h.store().active, "team");
	assert.deepEqual(h.store().profiles.team, edited.config, "the draft is saved");
	assert.deepEqual(h.store().profiles.old, {});
	assert.match(h.files().models ?? "", /openai\/beta/);
	assert.equal(h.files().settings, undefined);
});

test("S3: Make the saved version default applies the saved definition and writes no draft", async (t) => {
	const h = ownerHarness(t);
	h.writeStore({ team: team.config, old: {} }, "old");
	writeFileSync(h.modelsPath, "{}\n");
	const asked = await h.call("apply_profile", { profile: "team", mode: "default", draft: edited, base: team, save: "saved" });
	assert.equal(asked.data.status, "confirmation_required");
	assert.match(asked.data.confirmation.message, /worker: openai\/alpha \(added\)/);
	assert.doesNotMatch(asked.data.confirmation.message, /save the draft/);
	const applied = await h.call("apply_profile", { profile: "team", mode: "default", draft: edited, base: team, save: "saved", confirmation: asked.data.confirmation.token });
	assert.equal(applied.data.status, "applied");
	assert.equal(h.store().active, "team");
	assert.deepEqual(h.store().profiles.team, team.config, "the saved definition stays");
	assert.match(h.files().models ?? "", /openai\/alpha/);
});

test("S3: a draft edited against a profile changed elsewhere is refused stale and writes nothing", async (t) => {
	const h = ownerHarness(t);
	h.writeStore({ team: team.config, old: {} }, "old");
	writeFileSync(h.modelsPath, "{}\n");
	const before = h.files();
	for (const save of ["draft", "saved"]) {
		const refused = await h.call("apply_profile", { profile: "team", mode: "default", draft: edited, base: { config: { worker: { model: "openai/gamma" } } }, save });
		assert.equal(refused.data.status, "stale", save);
		assert.match(refused.data.notes.at(-1).text, /"team" was changed in another session/);
		assert.equal(refused.event, undefined);
		assert.deepEqual(h.files(), before, `${save}: nothing is written`);
	}
});

test("S3: a winning pin keeps Save and make default repo-scoped", async (t) => {
	const h = ownerHarness(t);
	h.writeStore({ team: team.config, old: {} }, "old");
	writeFileSync(h.modelsPath, "{}\n");
	h.writePin("old");
	const applied = await h.call("apply_profile", { profile: "team", mode: "default", draft: edited, base: team, save: "draft" });
	assert.equal(applied.data.status, "applied");
	assert.deepEqual(h.store().profiles.team, edited.config, "the draft is saved");
	assert.equal(h.store().active, "old", "the global default is not claimed");
	assert.match(h.files().pin ?? "", /"profile": "team"/);
	assert.equal(h.files().models, "{}\n", "no global routing is written");
});

test("S4: save_profile saves one profile with the per-profile merge and refuses a stale base", async (t) => {
	const h = ownerHarness(t);
	h.writeStore({ team: team.config, other: { worker: { model: "openai/gamma" } } }, "other");
	writeFileSync(h.modelsPath, "{}\n");
	const staleBefore = h.files();
	const stale = await h.call("save_profile", { profile: "team", draft: edited, base: { config: { worker: { model: "openai/gamma" } } } });
	assert.deepEqual(Object.keys(stale.data), ["profile", "status", "notes"]);
	assert.equal(stale.data.status, "stale");
	assert.match(stale.data.notes.at(-1).text, /"team" was changed in another session/);
	assert.deepEqual(h.files(), staleBefore, "a stale save writes nothing");
	// Another session changed a different profile meanwhile: it is kept.
	h.writeStore({ team: team.config, other: { worker: { model: "openai/delta" } } }, "other");
	const saved = await h.call("save_profile", { profile: "team", draft: { ...edited, controlledEngineering: true }, base: team });
	assert.deepEqual(saved.data, { profile: "team", status: "saved", notes: [{ level: "info", text: "Saved \"team\"." }] });
	assert.deepEqual(h.store().profiles, { team: edited.config, other: { worker: { model: "openai/delta" } } });
	assert.deepEqual(h.store().workflow?.team, { orchestratorMode: "organic", controlledEngineering: true });
	assert.equal(h.store().active, "other");
	assert.equal(h.files().models, "{}\n", "a non-default save refreshes no routing");
});

test("S4: save_profile on the current default saves, then offers the routing refresh", async (t) => {
	const h = ownerHarness(t);
	h.writeStore({ team: team.config }, "team");
	writeFileSync(h.modelsPath, "{}\n");
	const declined = await h.call("save_profile", { profile: "team", draft: edited, base: team });
	assert.equal(declined.data.status, "saved");
	assert.equal(declined.data.notes.at(-1).text, "Saved \"team\". The global routing was not refreshed; Make default refreshes it.");
	assert.equal(declined.data.confirmation.title, "Apply profile \"team\"?");
	assert.match(declined.data.confirmation.message, /worker: openai\/beta \(added\)/);
	assert.match(declined.data.confirmation.token, /^[0-9a-f]{64}$/);
	assert.deepEqual(h.store().profiles.team, edited.config, "declining keeps the save");
	assert.equal(h.files().models, "{}\n", "and refreshes no routing");
	const approved = await h.call("save_profile", { profile: "team", draft: edited, base: edited, confirmation: declined.data.confirmation.token });
	assert.deepEqual(Object.keys(approved.data), ["profile", "status", "notes"]);
	assert.equal(approved.data.status, "saved");
	assert.equal(approved.data.notes.at(-1).text, "Saved \"team\". New sessions use the updated default.");
	assert.deepEqual(h.store().profiles.team, edited.config);
	assert.equal(h.store().active, "team");
	assert.match(h.files().models ?? "", /openai\/beta/, "approval refreshes the global routing");
});

test("S4: the save_profile refresh token is the apply_profile default token of the saved version", async (t) => {
	const h = ownerHarness(t);
	h.writeStore({ team: team.config }, "team");
	writeFileSync(h.modelsPath, "{}\n");
	const declined = await h.call("save_profile", { profile: "team", draft: edited, base: team });
	assert.equal(declined.data.status, "saved");
	const applied = await h.call("apply_profile", { profile: "team", mode: "default" });
	assert.equal(applied.data.status, "confirmation_required");
	assert.equal(applied.data.confirmation.title, declined.data.confirmation.title);
	assert.equal(applied.data.confirmation.message, declined.data.confirmation.message);
	assert.equal(applied.data.confirmation.token, declined.data.confirmation.token, "both dialogs approve the same global apply");
	assert.equal(h.files().models, "{}\n", "asking writes nothing");
	const approved = await h.call("save_profile", { profile: "team", draft: edited, base: edited, confirmation: applied.data.confirmation.token });
	assert.equal(approved.data.notes.at(-1).text, "Saved \"team\". New sessions use the updated default.");
	assert.match(h.files().models ?? "", /openai\/beta/, "the apply_profile token approves the refresh");
});

test("S5: the Desktop transport advertises save_profile once", async (t) => {
	assert.deepEqual([...DESKTOP_PROFILES_METHODS], ["apply_profile", "save_profile"]);
	const previous = process.env[INTERACTIVE_HOST_ENV];
	process.env[INTERACTIVE_HOST_ENV] = "1";
	t.after(() => {
		if (previous === undefined) delete process.env[INTERACTIVE_HOST_ENV];
		else process.env[INTERACTIVE_HOST_ENV] = previous;
	});
	const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> }>();
	const handlers = new Map<string, Array<(event: unknown, ctx: any) => unknown>>();
	const pi = {
		registerCommand(name: string, command: any) { commands.set(name, command); },
		registerShortcut() {},
		on(name: string, handler: any) { handlers.set(name, [...(handlers.get(name) ?? []), handler]); },
		events: { on() { return () => {}; }, emit() {} },
	} as unknown as ExtensionAPI;
	desktopRpc(pi);
	const widgets: string[] = [];
	const host = { mode: "rpc", cwd: "/x", sessionManager: { getCwd: () => "/x", getSessionId: () => "s", getEntries: () => [] }, ui: { setWidget(_k: string, lines: string[]) { widgets.push(...lines); } } };
	for (const handler of handlers.get("session_start") ?? []) handler({}, host);
	await commands.get("gentle:desktop")!.handler(JSON.stringify({ schema: DESKTOP_RPC_SCHEMA, requestId: "cap", method: "capabilities", params: {} }), host);
	const data = JSON.parse(widgets.at(-1)!).data;
	assert.equal(data.methods.filter((name: string) => name === "save_profile").length, 1);
	assert.equal(data.methods.filter((name: string) => name === "apply_profile").length, 1);
});

// ---- gentle-shell#3983 verifier follow-ups ----

test("S4: save_profile answers profile_apply_busy and writes nothing while a profile apply runs", async (t) => {
	const h = ownerHarness(t);
	h.writeStore({ team: team.config }, "team");
	writeFileSync(h.modelsPath, "{}\n");
	const before = h.files();
	assert.equal(beginDesktopProfileApply(), true);
	t.after(() => endDesktopProfileApply());
	assert.deepEqual(await h.call("save_profile", { profile: "team", draft: edited, base: team }), {
		ok: false,
		error: { code: "profile_apply_busy", message: "Another profile apply is in progress" },
	});
	assert.deepEqual(h.files(), before, "nothing is written while the gate is held");
	endDesktopProfileApply();
	assert.equal((await h.call("save_profile", { profile: "team", draft: edited, base: team })).data.status, "saved", "the gate reopens");
});

test("S2: a routing-only session draft binds its snapshot without a base check, like terminal Use", async (t) => {
	const h = ownerHarness(t);
	h.writeStore({ team: team.config, old: {} }, "old");
	writeFileSync(h.modelsPath, "{}\n");
	const before = h.files();
	const bound = await h.call("apply_profile", { profile: "team", mode: "session", draft: edited, base: { config: { worker: { model: "openai/gamma" } } } });
	assert.equal(bound.data.status, "applied");
	assert.equal(h.binding()?.snapshot, true);
	assert.deepEqual(h.binding()?.modelProfiles, edited.config);
	assert.deepEqual(h.files(), before);
});

test("S3: a Save and make default token does not approve another choice, base, or a request without a draft", async (t) => {
	const h = ownerHarness(t);
	h.writeStore({ team: team.config, old: {} }, "old");
	writeFileSync(h.modelsPath, "{}\n");
	const before = h.files();
	const asked = await h.call("apply_profile", { profile: "team", mode: "default", draft: edited, base: team, save: "draft" });
	const confirmation = asked.data.confirmation.token;
	for (const params of [
		{ profile: "team", mode: "default", draft: edited, base: team, save: "saved", confirmation },
		{ profile: "team", mode: "default", draft: edited, base: { ...team, controlledEngineering: false }, save: "draft", confirmation },
		{ profile: "team", mode: "default", confirmation },
	]) {
		const reused = await h.call("apply_profile", params);
		assert.equal(reused.data.status, "confirmation_required", JSON.stringify(params));
		assert.deepEqual(h.files(), before, JSON.stringify(params));
	}
});

test("S4: save_profile refuses a base that does not describe the stored profile and an invalid name", async (t) => {
	const h = ownerHarness(t);
	h.writeStore({ team: team.config }, "team");
	writeFileSync(h.modelsPath, "{}\n");
	const before = h.files();
	const existing = await h.call("save_profile", { profile: "team", draft: edited, base: null });
	assert.equal(existing.data.status, "stale", "base null on an existing profile");
	const deleted = await h.call("save_profile", { profile: "ghost", draft: edited, base: team });
	assert.equal(deleted.data.status, "stale", "a base for a profile deleted elsewhere");
	assert.match(deleted.data.notes.at(-1).text, /"ghost" was deleted in another session/);
	const invalid = await h.call("save_profile", { profile: "__proto__", draft: edited, base: null });
	assert.equal(invalid.data.status, "not_saved");
	assert.match(invalid.data.notes.at(-1).text, /^"__proto__" was not saved: /);
	assert.deepEqual(h.files(), before, "nothing is written");
});

test("S4: an omitted draft option keeps the stored one; an omitted base option means the default", async (t) => {
	const h = ownerHarness(t);
	h.writeStore({ team: team.config }, undefined, { team: { orchestratorMode: "full-delegation" } });
	const before = h.files();
	const stale = await h.call("save_profile", { profile: "team", draft: edited, base: team });
	assert.equal(stale.data.status, "stale", "a base without the stored full-delegation is another revision");
	assert.deepEqual(h.files(), before);
	const saved = await h.call("save_profile", { profile: "team", draft: edited, base: { ...team, orchestratorMode: "full-delegation" } });
	assert.equal(saved.data.status, "saved");
	assert.deepEqual(h.store().profiles.team, edited.config);
	assert.equal(h.store().workflow?.team?.orchestratorMode, "full-delegation", "the draft left the mode unchanged");
});

test("S3: a profile changed after the confirmation was issued answers stale to its token (#4036)", async (t) => {
	const h = ownerHarness(t);
	for (const save of ["draft", "saved"]) {
		h.writeStore({ team: team.config, old: {} }, "old");
		const params = { profile: "team", mode: "default", draft: edited, base: team, save };
		const asked = await h.call("apply_profile", params);
		h.writeStore({ team: { worker: { model: "openai/delta" } }, old: {} }, "old");
		const before = h.files();
		const refused = await h.call("apply_profile", { ...params, confirmation: asked.data.confirmation.token });
		assert.equal(refused.data.status, "stale", save);
		assert.equal(refused.event, undefined);
		assert.deepEqual(h.files(), before);
	}
});
