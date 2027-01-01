import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import {
 existsSync,
 mkdirSync,
 mkdtempSync,
 readFileSync,
 realpathSync,
 renameSync,
 rmSync,
 writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
 AgentSessionRuntime,
 createAgentSession,
 createEventBus,
 createExtensionRuntime,
 ModelRuntime,
 SessionManager,
 SettingsManager,
 type AgentSession,
 type ExtensionAPI,
 type ExtensionUIContext,
 type ResourceLoader,
} from "@earendil-works/pi-coding-agent";
import { loadExtensionFromFactory } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js";
import { getThemeByName } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { createGentleAiExtension } from "../extensions/gentle-ai.ts";
import fast from "../extensions/gentle-fast.ts";
import gentleAgents from "../extensions/gentle-agents.ts";
import { resolveSessionWorktree } from "../lib/session-worktree-registry.ts";
import { fakeChild } from "./agents-fake-child.ts";
import { PROFILE_TIER_EVENT } from "../lib/openai-fast-tier.ts";
import { readSessionProfileBinding, resetSessionProfileBindingsForTesting } from "../lib/session-profile-binding.ts";
import { readSessionProfileAuthority } from "../lib/session-profile-authority.ts";
import type { SessionProfileAppendOutcome } from "../lib/session-profile-append-controller.ts";
import { discoverDesktopProfilesService } from "../lib/desktop-rpc-profiles.ts";
import { SESSION_PROFILE_CUSTOM_TYPE } from "../lib/session-profile-persistence.ts";
import { localProfilePinPath, repoProfileDeclarationPath, setProfilePinWorktreeResolverForTesting, writeProfilePinSync } from "../lib/agent-profile-pin.ts";
import { readFrozenDefaultOrchestrator, readFrozenInheritedProfile, resetFrozenInheritedProfilesForTesting, resolveSessionProfile, sessionProfileRoutingAt } from "../lib/session-profile-freeze.ts";
import type { AgentRoutingEntry } from "../lib/model-routing-authority.ts";
import { replay, type Transcript } from "./fixtures/session-profile-v1/replay.ts";

// The custom payload of one session-profile entry, as a public record holds it.
const data = (entry: unknown) => (entry as { data?: unknown } | undefined)?.data;
type ProfilesPanel = { handleInput(data: string): void; render(width: number): string[] };

// Actual SDK factory loader, AgentSession and replacement runtime. Only resource,
// auth and UI boundaries are fixture-owned. No prompts, provider streams or Git.
async function fixture(t: test.TestContext, memory = false, flushed = true, active?: string, startup?: {
 env?: NodeJS.ProcessEnv;
 layer?: "local" | "repo";
 orchestrator?: AgentRoutingEntry;
 noAuth?: boolean;
 reason?: "startup" | "new" | "resume" | "fork";
 fastOrder?: "ai-first" | "fast-first";
 agents?: boolean;
 routing?: Record<string, AgentRoutingEntry>;
 headless?: boolean;
 name?: string;
}) {
 const root = mkdtempSync(join(tmpdir(), "u3-public-"));
 const config = join(root, "config"),
  agentDir = join(root, "agent");
 mkdirSync(config);
 mkdirSync(agentDir);
 const environment = {
  GENTLE_PI_CONFIG_HOME: config,
  GENTLE_PI_AGENT_HOME: agentDir,
  PI_CODING_AGENT_DIR: agentDir,
  GENTLE_PI_AGENTS_CHILD: startup?.env?.GENTLE_PI_AGENTS_CHILD,
  GENTLE_PI_PROFILE_FOLLOW: startup?.env?.GENTLE_PI_PROFILE_FOLLOW,
 };
 const originals = Object.fromEntries(Object.keys(environment).map((key) => [key, process.env[key]]));
 for (const [key, value] of Object.entries(environment)) {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
 }
 t.after(() => {
  for (const [key, value] of Object.entries(originals)) {
   if (value === undefined) delete process.env[key];
   else process.env[key] = value;
  }
  setProfilePinWorktreeResolverForTesting();
 });
 const profilesPath = join(config, "profiles.json");
 const profiles = {
  team: { worker: { model: "openai/gpt-4o" } },
  empty: {},
  live: { ...startup?.routing, orchestrator: startup?.orchestrator ?? { model: "openai/gpt-5.2", thinking: "high" } },
 };
 const saveProfiles = () =>
  writeFileSync(
   profilesPath,
   JSON.stringify({
    kind: "gentle-pi.agent_model_profiles",
    version: 1,
    profiles,
    ...(active === undefined ? {} : { active }),
   }),
  );
 saveProfiles();
 const spawned: Array<{ args: string[]; cwd: string }> = [];
 if (startup?.agents) {
  const template = join(root, "git-template");
  mkdirSync(template);
  execFileSync("git", ["init", "--quiet", `--template=${template}`, root]);
  mkdirSync(join(agentDir, "agents"));
  writeFileSync(join(agentDir, "agents", "explore.md"), "---\ndescription: Offline launch probe\n---\nMap the target.");
 }
 const identity = { root, commonDir: join(root, "git-common") };
 setProfilePinWorktreeResolverForTesting(() => identity);
 if (startup?.layer) {
  writeProfilePinSync(repoProfileDeclarationPath(root), startup.layer === "local" ? "team" : "live");
  if (startup.layer === "local") writeProfilePinSync(localProfilePinPath(identity.commonDir), "live");
 }
 const settingsPath = join(agentDir, "settings.json");
 const settings = '{"defaultProvider":"openai","defaultModel":"gpt-4o","defaultThinkingLevel":"off"}\n';
 if (startup) writeFileSync(settingsPath, settings);
 const modelRuntime = await ModelRuntime.create({
  authPath: join(agentDir, "auth.json"),
  modelsPath: null,
  refreshOnCreate: false,
  allowModelNetwork: false,
 });
 const baseModel = modelRuntime.getModel("openai", "gpt-4o");
 assert.ok(baseModel, "fixture model catalog prerequisite");
 assert.ok(
  modelRuntime.getModel("openai", "gpt-5.2"),
  "fixture live model catalog prerequisite",
 );
 let authCalls = 0,
  providerCalls = 0;
 let auth: () => Promise<unknown> = async () => ({ type: "api-key" });
 modelRuntime.hasConfiguredAuth = () => !startup?.noAuth;
 modelRuntime.checkAuth = (async () => {
  authCalls++;
  return auth();
 }) as typeof modelRuntime.checkAuth;
 modelRuntime.streamSimple = () => {
  providerCalls++;
  assert.fail("no provider requests");
 };
 const notices: Array<{ text: string; severity?: string }> = [],
  errors: string[] = [],
  events: string[] = [],
  tierEvents: unknown[] = [];
 // A headless session has no notify surface; the extension reports through
 // stderr, so the fixture captures console.error for assertions.
 const headlessNotes: string[] = [];
 const boundConsoleError = console.error;
 if (startup?.headless) console.error = (...args: unknown[]) => void headlessNotes.push(args.map(String).join(" "));
 t.after(() => {
  if (startup?.headless) console.error = boundConsoleError;
 });
 let selection: keyof typeof profiles | undefined;
 let driveProfiles: ((panel: ProfilesPanel) => void) | undefined;
 let currentApi: ExtensionAPI | undefined;
 let cancel = false;
 const ui = {
  theme: getThemeByName("dark")!,
  getAllThemes: () => [{ name: "dark" }],
  notify: (text: string, severity?: string) => notices.push({ text, severity }),
  confirm: async () => true,
  setStatus() {},
  setWidget() {},
  custom(factory: Parameters<ExtensionUIContext["custom"]>[0]) {
   return new Promise((resolve) => {
    void Promise.resolve(
     factory(
      {
       terminal: { rows: 24 },
       requestRender() {},
       stop() {},
       start() {},
      } as never,
      getThemeByName("dark")!,
      {} as never,
      resolve as never,
     ),
    ).then((panel) => {
     if (driveProfiles) {
      assert.ok(panel.handleInput);
      driveProfiles({ handleInput: panel.handleInput.bind(panel), render: (width) => [...panel.render(width)] });
     }
     else if (selection === undefined) panel.handleInput?.("\x1b");
     else {
      // Profiles are tabs in store order: left/right move one tab (a move may
      // reopen the screen), and u uses the shown profile in this session.
      const names = Object.keys(profiles);
      const shown = () => {
       const line = (panel.render?.(120) ?? [])[3] ?? "";
       // eslint-disable-next-line no-control-regex
       return line.replace(/\x1b\[[0-9;]*m/g, "").replace(/^│\s*/, "").split(/\s{3}|\s*│/)[0]?.trim() ?? "";
      };
      for (let step = 0; step < names.length && shown() !== selection; step++)
       panel.handleInput?.(names.indexOf(selection) < names.indexOf(shown()) ? "\x1b[D" : "\x1b[C");
      if (shown() === selection) {
       selection = undefined;
       panel.handleInput?.("u");
      }
     }
    });
   });
  },
 } as unknown as ExtensionUIContext;
 const make = async (
  manager: SessionManager,
  startEvent: {
   type: "session_start";
   reason: "startup" | "new" | "resume" | "fork";
   previousSessionFile?: string;
  },
  // A resumed process passes no model (`null`), so Pi restores the session's
  // own model from its model_change entries; a new session starts on the fixture model.
  startModel: typeof baseModel | null = baseModel,
 ) => {
  let extensionRuntime = createExtensionRuntime();
  let loaded: Awaited<ReturnType<typeof loadExtensionFromFactory>>[] = [];
  const reload = async () => {
   extensionRuntime = createExtensionRuntime();
   const bus = createEventBus();
   bus.on(PROFILE_TIER_EVENT, (event) => tierEvents.push(event));
   const fastFirst = startup?.fastOrder === "fast-first"
    ? await loadExtensionFromFactory(fast, root, bus, extensionRuntime) : undefined;
   loaded = [
    await loadExtensionFromFactory(
     (pi) => {
      currentApi = pi;
      createGentleAiExtension({
       nativeReviewCli: null,
       candidateViews: null,
       processEnv: startup?.env ?? { GENTLE_PI_AGENTS_CHILD: "1" },
       resolveTelemetryTriggerBinary: () => {
        throw Error("disabled fixture telemetry");
       },
      })(pi);
     },
     root,
     bus,
     extensionRuntime,
    ),
    await loadExtensionFromFactory(
     (pi) => {
      pi.on("session_before_fork", () =>
       cancel ? { cancel: true } : undefined,
      );
      pi.on("session_before_tree", () =>
       cancel ? { cancel: true } : undefined,
      );
      pi.on("session_before_switch", () =>
       cancel ? { cancel: true } : undefined,
      );
      pi.on("session_start", (e) => {
       events.push(`start:${e.reason}`);
      });
      pi.on("session_shutdown", (e) => {
       events.push(`shutdown:${e.reason}`);
      });
      pi.on("session_tree", () => {
       events.push("tree");
      });
     },
     root,
     bus,
     extensionRuntime,
    ),
   ];
   if (startup?.agents) loaded.push(await loadExtensionFromFactory(
    (pi) => gentleAgents(pi, environment, {
     home: root,
     agentHome: agentDir,
     env: environment,
     resolveWorktree: resolveSessionWorktree,
     pi: { command: "pi", args: [] },
     spawn: (_command, args, options) => {
      spawned.push({ args: [...args], cwd: options.cwd });
      return fakeChild().child;
     },
     schedule: () => () => {},
     sessionTransport: {
      createRegistry: async () => ({ list: async () => [], listActivations: async () => [] }),
      createListener: (registry) => ({ registry, start: async () => {}, close: async () => {} }),
      createClient: () => ({ close() {}, sendNotification: async () => assert.fail("no peer messages") }),
     },
    }), root, bus, extensionRuntime,
   ));
   if (fastFirst) loaded.unshift(fastFirst);
   else if (startup?.fastOrder === "ai-first") loaded.push(await loadExtensionFromFactory(fast, root, bus, extensionRuntime));
  };
  const loader: ResourceLoader = {
   getExtensions: () => ({
    extensions: loaded,
    errors: [],
    runtime: extensionRuntime,
   }),
   getSkills: () => ({ skills: [], diagnostics: [] }),
   getPrompts: () => ({ prompts: [], diagnostics: [] }),
   getThemes: () => ({ themes: [], diagnostics: [] }),
   getAgentsFiles: () => ({ agentsFiles: [] }),
   getSystemPrompt: () => "Offline U3 fixture",
   getSystemPromptSource: () => undefined,
   getAppendSystemPrompt: () => [],
   getAppendSystemPromptSources: () => [],
   extendResources() {},
   reload,
  };
  await reload();
  const created = await createAgentSession({
   cwd: manager.getCwd(),
   agentDir,
   modelRuntime,
   model: startModel ?? undefined,
   thinkingLevel: "off",
   tools: [],
   resourceLoader: loader,
   settingsManager: SettingsManager.inMemory({
    compaction: { enabled: false },
    retry: { enabled: false },
    cacheWarming: "off",
   }),
   sessionManager: manager,
   sessionStartEvent: startEvent,
  });
  return { ...created, loader };
 };
 const manager = memory
  ? SessionManager.inMemory(root)
  : SessionManager.create(root, join(root, "sessions"));
 if (startup?.name) manager.appendSessionInfo(startup.name);
 if (flushed)
  manager.appendMessage({ role: "user", content: "fixture", timestamp: 1 });
 const first = await make(manager, {
  type: "session_start",
  reason: startup?.reason ?? "startup",
 });
 const bind = (session: AgentSession) =>
  session.bindExtensions(
   startup?.headless
    ? { mode: "print", onError: (e) => errors.push(JSON.stringify(e)) }
    : { uiContext: ui, mode: "tui", onError: (e) => errors.push(JSON.stringify(e)) },
  );
 await bind(first.session);
 const runtime = new AgentSessionRuntime(
  first.session,
  { cwd: root, agentDir, modelRuntime } as never,
  async (options) => {
   const next = await make(
    options.sessionManager,
    options.sessionStartEvent! as never,
   );
   return {
    ...next,
    services: { cwd: root, agentDir, modelRuntime } as never,
    diagnostics: [],
   };
  },
 );
 runtime.setRebindSession(bind);
 t.after(async () => {
  await runtime.dispose();
  rmSync(root, { recursive: true, force: true });
  assert.equal(providerCalls, 0);
  assert.deepEqual(errors, []);
 });
 const enter = async (
  name: keyof typeof profiles = "team",
  session: AgentSession = runtime.session,
 ) => {
  selection = name;
  const command = session.extensionRunner.getCommand("gentle:profiles");
  assert.ok(command);
  await command.handler("", session.extensionRunner.createCommandContext());
 };
 const clear = () =>
  runtime.session.extensionRunner
   .getCommand("gentle:profiles")!
   .handler("clear", runtime.session.extensionRunner.createCommandContext());
 const binding = () =>
  readSessionProfileBinding(runtime.session.sessionManager.getSessionId());
 const family = () =>
  runtime.session.sessionManager
   .getBranch()
   .filter(
    (e) => e.type === "custom" && e.customType === SESSION_PROFILE_CUSTOM_TYPE,
   );
 const protectedBytes = () => [
  readFileSync(profilesPath, "utf8"),
  existsSync(join(config, "models.json")),
  existsSync(join(agentDir, "settings.json")),
  existsSync(join(root, ".pi", "subagents.json")),
 ];
 return {
  root,
  config,
  spawned,
  runtime,
  manager,
  settingsUnchanged: () => assert.equal(readFileSync(settingsPath, "utf8"), settings),
  async startAt(cwd: string) {
   const next = await make(SessionManager.inMemory(cwd), { type: "session_start", reason: "startup" });
   await bind(next.session);
   t.after(() => next.session.dispose());
   return next.session;
  },
  async openAtWithBranchReads(file: string) {
   const manager = SessionManager.open(file);
   const getBranch = manager.getBranch.bind(manager);
   let reads = 0;
   manager.getBranch = (...args) => { reads++; return getBranch(...args); };
   const next = await make(manager, { type: "session_start", reason: "startup" }, null);
   await bind(next.session);
   t.after(() => next.session.dispose());
   return { session: next.session, reads };
  },
  /** Open an existing session file, as a later process does. */
  async openAt(file: string) {
   const next = await make(SessionManager.open(file), { type: "session_start", reason: "startup" }, null);
   await bind(next.session);
   t.after(() => next.session.dispose());
   return next.session;
  },
  notices,
  headlessNotes,
  events,
  tierEvents,
  errors,
  profiles,
  saveProfiles,
  enter,
  async editProfiles(drive: NonNullable<typeof driveProfiles>) {
   driveProfiles = drive;
   try {
    const runner = runtime.session.extensionRunner;
    await runner.getCommand("gentle:profiles")!.handler("", runner.createCommandContext());
   } finally {
    driveProfiles = undefined;
   }
  },
  clear,
  binding,
  family,
  protectedBytes,
  api: () => currentApi!,
  authCalls: () => authCalls,
  setAuth: (fn: typeof auth) => {
   auth = fn;
  },
  cancel: (value: boolean) => {
   cancel = value;
  },
 };
}

for (const memory of [false, true])
 for (const flushed of [false, true])
  test(`U3 Enter public component persists or explicitly reports preflush (${memory}, ${flushed})`, async (t) => {
   const f = await fixture(t, memory, flushed),
    before = f.protectedBytes();
   await f.enter();
   assert.equal(
    f.family().length,
    1,
    "Enter appends one public profile record before publication",
   );
   assert.equal(f.authCalls(), 0);
   assert.deepEqual(f.protectedBytes(), before);
   // A flushed in-memory session never corroborates its append (published
   // append controller: append-not-corroborated), so Enter adopts nothing.
   if (memory && flushed) {
    assert.equal(f.binding(), undefined);
    assert.match(f.notices.at(-1)?.text ?? "", /Session profile authority is unavailable/);
   } else {
    assert.equal(f.binding()?.name, "team");
    assert.deepEqual(f.binding()?.modelProfiles, f.profiles.team);
    assert.match(
     f.notices.at(-1)?.text ?? "",
     memory || !flushed ? /not yet persisted/ : /persisted/,
    );
   }
   await f.runtime.session.reload();
   assert.equal(
    f.binding()?.name,
    memory || !flushed ? undefined : "team",
    "reload restores only disk-corroborated state",
   );
   assert.equal(
    f.authCalls(),
    0,
    "no restoration-time orchestrator application",
   );
  });

test("U3 Enter composes append, exact publication and existing live controls without shared writes", async (t) => {
 const f = await fixture(t),
  before = f.protectedBytes();
 f.setAuth(async () => {
  assert.equal(f.binding()?.name, "live", "publication precedes live effects");
  assert.equal(f.family().length, 1);
  assert.ok(
   readFileSync(f.runtime.session.sessionFile!, "utf8").includes(
    SESSION_PROFILE_CUSTOM_TYPE,
   ),
  );
  return { type: "api-key" };
 });
 await f.enter("live");
 assert.equal(f.runtime.session.model?.id, "gpt-5.2");
 assert.equal(f.runtime.session.thinkingLevel, "high");
 assert.equal(f.authCalls(), 1);
 assert.deepEqual(f.protectedBytes(), before);
 await f.enter("empty");
 assert.deepEqual(f.binding()?.modelProfiles, {});
 assert.equal(f.authCalls(), 1, "empty profile does not switch model");
});

test("Use in this session says when the profile sets no agent models (#2304)", async (t) => {
 const f = await fixture(t);
 const note = /This profile sets no agent models: each agent uses the model in its own definition, or else the default model\./;
 for (const name of ["empty", "live"] as const) {
  await f.enter(name);
  assert.equal(f.binding()?.name, name);
  assert.equal(f.notices.at(-1)?.severity, "info");
  assert.match(f.notices.at(-1)?.text ?? "", note);
 }
 await f.enter("team");
 assert.equal(f.binding()?.name, "team");
 assert.doesNotMatch(f.notices.at(-1)?.text ?? "", note);
});

for (const failure of ["before-append", "EISDIR"] as const)
 test(`U3 failed Enter ${failure} adopts nothing and applies no live effects`, async (t) => {
  const f = await fixture(t);
  await f.enter();
  const file = f.manager.getSessionFile()!,
   disk = readFileSync(file, "utf8"),
   before = f.protectedBytes();
  const append = f.manager.appendCustomEntry.bind(f.manager);
  if (failure === "EISDIR") {
   renameSync(file, `${file}.saved`);
   mkdirSync(file);
  } else
   f.manager.appendCustomEntry = () => {
    throw Error("fixture rejected append");
   };
  await f.enter("live");
  assert.equal(f.authCalls(), 0);
  assert.equal(f.runtime.session.model?.id, "gpt-4o");
  assert.equal(f.binding()?.name, failure === "EISDIR" ? undefined : "team");
  assert.equal(f.notices.at(-1)?.severity, "warning");
  assert.doesNotMatch(f.notices.at(-1)?.text ?? "", /bound profile "live"/);
  assert.deepEqual(f.protectedBytes(), before);
  f.manager.appendCustomEntry = append;
  if (failure === "EISDIR") {
   rmSync(file, { recursive: true });
   renameSync(`${file}.saved`, file);
  }
  assert.equal(
   readFileSync(file, "utf8"),
   disk,
   "rejected entry did not reach disk",
  );
  await f.runtime.session.reload();
  assert.equal(
   f.binding()?.name,
   "team",
   "quarantine survives module replacement",
  );
  assert.equal(f.authCalls(), 0);
 });

for (const customType of [
 SESSION_PROFILE_CUSTOM_TYPE,
 "gentle-pi.session-profile/v99",
])
 test(`U3 terminal invalid/future selection ${customType} blocks until explicit recovery`, async (t) => {
  const f = await fixture(t);
  await f.enter();
  f.manager.appendCustomEntry(customType, { invalid: true });
  await f.runtime.session.reload();
  assert.equal(f.binding(), undefined);
  await f.enter();
  assert.equal(f.binding()?.name, "team");
  assert.equal(f.authCalls(), 0);
 });

for (const memory of [false, true])
 for (const cut of ["before", "at", "root", "label"] as const)
  test(`U3 actual runtime fork retained cut ${cut} (${memory})`, async (t) => {
   const f = await fixture(t, memory);
   const root = f.manager.getBranch()[0].id;
   await f.enter();
   const profile = f.manager.getLeafId()!;
   const user = f.manager.appendMessage({
    role: "user",
    content: "cut",
    timestamp: 2,
   });
   f.manager.appendLabelChange(profile, "profile-label");
   const before = readSessionProfileBinding(f.manager.getSessionId());
   const target =
    cut === "root" ? root : cut === "at" || cut === "label" ? profile : user;
   const result = await f.runtime.fork(target, {
    position: cut === "root" || cut === "before" ? "before" : "at",
   });
   assert.equal(result.cancelled, false);
   assert.equal(
    f.binding()?.name,
    cut === "root" || memory ? undefined : "team",
    "only retained corroborated records restore",
   );
   assert.equal(f.authCalls(), 0);
   // In memory the flushed append is never corroborated, so nothing was bound.
   assert.deepEqual(before?.modelProfiles, memory ? undefined : f.profiles.team);
   assert.ok(f.events.includes("shutdown:fork"));
   assert.ok(f.events.includes("start:fork"));
  });

test("U3 public runtime cancellation and unsaved rejection preserve explicit authority", async (t) => {
 const f = await fixture(t, false, false);
 await f.enter();
 const leaf = f.manager.getLeafId()!;
 const branch = f.manager.getBranch(),
  before = f.binding();
 f.cancel(true);
 assert.equal((await f.runtime.fork(leaf, { position: "at" })).cancelled, true);
 assert.equal((await f.runtime.newSession()).cancelled, true);
 assert.deepEqual(f.manager.getBranch(), branch);
 assert.deepEqual(f.binding(), before);
 f.cancel(false);
 await assert.rejects(
  f.runtime.fork(leaf, { position: "at" }),
  /has not been saved/,
 );
 assert.deepEqual(f.binding(), before);
 assert.equal(
  f.events.some((e) => e.startsWith("shutdown")),
  false,
 );
});

test("U3 actual new/resume/tree/reload revoke stale public contexts without restoration effects", async (t) => {
 const f = await fixture(t);
 await f.enter();
 const file = f.manager.getSessionFile()!,
  old = f.runtime.session;
 const profile = f.manager.getLeafId()!;
 const later = f.manager.appendCustomEntry("ordinary", {});
 await old.navigateTree(profile);
 assert.equal(f.binding()?.name, "team");
 await old.navigateTree(later);
 assert.equal(f.binding()?.name, "team");
 await f.runtime.newSession();
 assert.equal(f.binding(), undefined);
 await assert.rejects(f.enter("live", old));
 assert.equal(f.authCalls(), 0);
 await f.runtime.switchSession(file);
 assert.equal(f.binding()?.name, "team");
 await f.runtime.session.reload();
 assert.equal(f.binding()?.name, "team");
 assert.equal(f.authCalls(), 0);
 assert.ok(f.events.includes("start:new"));
 assert.ok(f.events.includes("start:resume"));
});

test("profile drafts survive editor close and extension reload, but a resume starts clean", async (t) => {
 const f = await fixture(t, false, true, "live");
 const file = f.manager.getSessionFile()!;
 const before = [readFileSync(file, "utf8"), ...f.protectedBytes()];
 const frames: string[] = [];
 await f.editProfiles((panel) => {
  panel.handleInput("e");
  panel.handleInput("\x1b[C");
  panel.handleInput("\r");
  panel.handleInput("w");
  panel.handleInput("c");
  frames.push(panel.render(120).join("\n"));
  panel.handleInput("\x03");
 });
 assert.match(frames[0]!, /● 3 unsaved/);
 await f.runtime.session.reload();
 const readFrame = async () => f.editProfiles((panel) => {
  frames.push(panel.render(120).join("\n"));
  panel.handleInput("\x1b");
 });
 await readFrame();
 assert.match(frames[1]!, /● 3 unsaved/);
 assert.deepEqual([readFileSync(file, "utf8"), ...f.protectedBytes()], before);
 await f.runtime.newSession();
 await readFrame();
 assert.doesNotMatch(frames[2]!, /unsaved/);
 await f.runtime.switchSession(file);
 await readFrame();
 assert.doesNotMatch(frames[3]!, /unsaved/);
 assert.deepEqual([readFileSync(file, "utf8"), ...f.protectedBytes()], before);
});

test("a resumed profile editor shows and saves the recorded copy, not a later draft (#3845)", async (t) => {
 const f = await fixture(t, false, true, "live");
 const file = f.manager.getSessionFile()!;
 const sharedBefore = f.protectedBytes();
 const editEffort = (panel: ProfilesPanel) => {
  for (const key of ["e", "\x1b[D", "\r"]) panel.handleInput(key);
 };
 const frames: string[] = [];
 const drive = async (key: string, edit = false) => {
  let acted = false;
  await f.editProfiles((panel) => {
   if (edit && !acted) editEffort(panel);
   frames.push(panel.render(120).join("\n").replace(/\x1b\[[0-9;]*m/g, ""));
   panel.handleInput(acted ? "\x1b" : key);
   acted = true;
  });
 };
 const entriesBefore = f.family().length;
 await drive("u", true);
 const copy = { orchestrator: { model: "openai/gpt-5.2", thinking: "medium" } };
 assert.equal(f.family().length, entriesBefore + 1);
 const { sourceDigest, ...selection } = data(f.family().at(-1)) as Record<string, unknown>;
 assert.match(String(sourceDigest), /^[0-9a-f]{64}$/);
 assert.deepEqual(selection, { kind: "bind", origin: "user", name: "live", modelProfiles: copy, snapshot: true });
 assert.deepEqual(f.protectedBytes(), sharedBefore, "Use does not publish the copy");
 const recorded = readFileSync(file, "utf8");
 const medium = /Orchestrator\s+openai\/gpt-5\.2\s+medium/;
 assert.match(frames.at(-1)!, medium);
 await drive("\x1b", true);
 await drive("\x1b");
 assert.match(frames.at(-1)!, /Orchestrator\s+openai\/gpt-5\.2\s+low/, "the process draft takes precedence");
 assert.deepEqual([readFileSync(file, "utf8"), ...f.protectedBytes()], [recorded, ...sharedBefore]);

 await f.runtime.newSession();
 resetSessionProfileBindingsForTesting();
 await f.runtime.switchSession(file);
 await drive("\x1b");
 const resumed = frames.at(-1)!;
 assert.match(resumed, /live ◉/);
 assert.match(resumed, medium, "resume uses the disk record rather than the saved high or drafted low effort");
 assert.match(resumed, /Used in this session as an edited snapshot \(not saved\)\./);
 assert.deepEqual([readFileSync(file, "utf8"), ...f.protectedBytes()], [recorded, ...sharedBefore]);

 await drive("s");
 const [saved, ...otherShared] = f.protectedBytes();
 assert.deepEqual(JSON.parse(saved as string).profiles.live, copy);
 // "live" is the default, so Save refreshes global routing after the fixture's Yes (#3851):
 // models.json and settings.json appear; no subagent routes are materialized.
 assert.deepEqual(sharedBefore.slice(1), [false, false, false]);
 assert.deepEqual(otherShared, [true, true, false]);
 assert.equal(readFileSync(file, "utf8"), recorded, "Save publishes without rewriting the binding");
 const plain = frames.at(-1)!;
 assert.match(plain, medium);
 assert.match(plain, /Used in this session\./);
 assert.doesNotMatch(plain, /edited snapshot|unsaved/);
});

test("r shows saved routing without changing a snapshot binding until Use (#3845)", async (t) => {
 const f = await fixture(t, false, true, "live");
 const file = f.manager.getSessionFile()!;
 let edited = false;
 await f.editProfiles((panel) => {
  if (edited) return panel.handleInput("\x1b");
  edited = true;
  for (const key of ["e", "\x1b[D", "\r", "u"]) panel.handleInput(key);
 });
 const snapshot = f.binding();
 assert.equal(snapshot?.snapshot, true);
 assert.equal(f.runtime.session.thinkingLevel, "medium");
 const before = [readFileSync(file, "utf8"), ...f.protectedBytes()];
 const entries = f.family().length;
 const authCalls = f.authCalls();
 let initial = "", reverted = "", applied = false;
 let afterRevert: unknown;
 await f.editProfiles((panel) => {
  if (applied) return panel.handleInput("\x1b");
  const frame = () => panel.render(120).join("\n").replace(/\x1b\[[0-9;]*m/g, "");
  initial = frame();
  panel.handleInput("r");
  reverted = frame();
  afterRevert = {
   bytes: [readFileSync(file, "utf8"), ...f.protectedBytes()],
   binding: f.binding(), entries: f.family().length, authCalls: f.authCalls(),
   thinking: f.runtime.session.thinkingLevel,
  };
  applied = true;
  panel.handleInput("u");
 });
 assert.match(initial, /Orchestrator\s+openai\/gpt-5\.2\s+medium/);
 assert.match(reverted, /Orchestrator\s+openai\/gpt-5\.2\s+high/);
 assert.match(initial, /r revert/);
 assert.match(reverted, /Used in this session as an edited snapshot \(not saved\)\./);
 assert.doesNotMatch(reverted, /● \d+ unsaved|r revert/);
 assert.deepEqual(afterRevert, { bytes: before, binding: snapshot, entries, authCalls, thinking: "medium" });
 assert.equal(f.family().length, entries + 1);
 assert.deepEqual(data(f.family().at(-1)), { kind: "bind", origin: "user", name: "live", modelProfiles: f.profiles.live });
 assert.equal(f.binding()?.snapshot, undefined);
 assert.equal(f.runtime.session.thinkingLevel, "high");
 assert.deepEqual(f.protectedBytes(), before.slice(1));
});

test("r reads the saved profile changed while the SDK editor is open (#3845)", async (t) => {
 const f = await fixture(t, false, true, "live");
 const file = f.manager.getSessionFile()!;
 const sessionBefore = readFileSync(file, "utf8");
 const binding = f.binding();
 const authCalls = f.authCalls();
 let edited = "", reverted = "", applied = false;
 let sharedAfterExternalSave: ReturnType<typeof f.protectedBytes>;
 let afterRevert: unknown;
 await f.editProfiles((panel) => {
  if (applied) return panel.handleInput("\x1b");
  const frame = () => panel.render(120).join("\n").replace(/\x1b\[[0-9;]*m/g, "");
  for (const key of ["e", "\x1b[D", "\r"]) panel.handleInput(key);
  edited = frame();
  f.profiles.live.orchestrator = { model: "openai/gpt-5.2", thinking: "low" };
  f.saveProfiles();
  sharedAfterExternalSave = f.protectedBytes();
  panel.handleInput("r");
  reverted = frame();
  afterRevert = { binding: f.binding(), authCalls: f.authCalls(), session: readFileSync(file, "utf8"), shared: f.protectedBytes() };
  applied = true;
  panel.handleInput("u");
 });
 assert.match(edited, /Orchestrator\s+openai\/gpt-5\.2\s+medium/);
 assert.match(edited, /r revert/);
 assert.match(reverted, /Orchestrator\s+openai\/gpt-5\.2\s+low/);
 assert.doesNotMatch(reverted, /unsaved|r revert/);
 assert.deepEqual(afterRevert, { binding, authCalls, session: sessionBefore, shared: sharedAfterExternalSave });
 assert.equal(f.runtime.session.thinkingLevel, "low");
 assert.deepEqual(data(f.family().at(-1)), { kind: "bind", origin: "user", name: "live", modelProfiles: f.profiles.live });
 assert.equal(f.binding()?.snapshot, undefined);
 assert.deepEqual(f.protectedBytes(), sharedAfterExternalSave);
});

const droppedProfileNotice = /applied only to the previous session/;

test("#3639 /new says the session profile stayed with the previous session", async (t) => {
 const f = await fixture(t, false, false, "live", { env: {} });
 await f.enter("team");
 const before = f.notices.length;
 await f.runtime.newSession();
 assert.deepEqual([f.binding()?.name, f.binding()?.origin], ["live", "global"], "/new still starts from the shared profile, not the previous session's choice");
 assert.deepEqual(
  f.notices.slice(before).filter((n) => droppedProfileNotice.test(n.text)),
  [{
   text: 'Session profile "team" applied only to the previous session; this new session uses "live". To use "team" here, open /gentle:profiles and choose Use in this session.',
   severity: "info",
  }],
 );
});

test("#3639 reload, /new without a choice, and a choice equal to the new start add no dropped-profile notice", async (t) => {
 const f = await fixture(t, false, true, "live", { env: {} });
 await f.enter("team");
 await f.runtime.session.reload();
 assert.equal(f.binding()?.name, "team", "reload keeps the session profile");
 await f.runtime.newSession();
 await f.runtime.newSession();
 await f.enter("live");
 await f.runtime.newSession();
 assert.equal(f.notices.filter((n) => droppedProfileNotice.test(n.text)).length, 1, "only the /new that left team behind");
});

test("#3639 in follow mode /new compares the dropped profile with the current defaults", async (t) => {
 const f = await fixture(t, false, true, "live", { env: { GENTLE_PI_PROFILE_FOLLOW: "1" } });
 await f.enter("live");
 await f.runtime.newSession();
 assert.equal(f.notices.some((n) => droppedProfileNotice.test(n.text)), false, "the new session follows live, the profile it left");
 await f.enter("team");
 await f.runtime.newSession();
 assert.deepEqual(f.notices.filter((n) => droppedProfileNotice.test(n.text)).map((n) => n.text), [
  'Session profile "team" applied only to the previous session; this new session uses "live". To use "team" here, open /gentle:profiles and choose Use in this session.',
 ]);
});

for (const transition of ["fork", "tree", "reload", "new"] as const)
 test(`U3 pending Enter serializes before ${transition} on actual public SDK`, async (t) => {
  const f = await fixture(t);
  const leaf = f.manager.getLeafId()!;
  // Tree navigation to the current leaf is a no-op, so move the leaf away first.
  if (transition === "tree") f.manager.appendCustomEntry("ordinary", {});
  let release!: () => void, started!: () => void;
  const ready = new Promise<void>((resolve) => {
   started = resolve;
  });
  f.setAuth(() => {
   started();
   return new Promise((resolve) => {
    release = () => resolve({ type: "api-key" });
   });
  });
  const enter = f.enter("live");
  // RED must fail an assertion, not hang waiting for a nonexistent live call.
  await Promise.race([ready, enter]);
  assert.equal(f.authCalls(), 1, "Enter reaches the existing live control");
  const branch = JSON.stringify(f.manager.getBranch()),
   before = f.binding();
  let transitioned = false;
  const move = (
   transition === "fork"
    ? f.runtime.fork(leaf, { position: "at" })
    : transition === "tree"
      ? f.runtime.session.navigateTree(leaf)
      : transition === "reload"
        ? f.runtime.session.reload()
        : f.runtime.newSession()
  ).then(() => {
   transitioned = true;
  });
  // Fork/tree/reload/new take several ticks unserialized; sample well after that.
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(
   f.events.some((e) => e.startsWith("shutdown")),
   false,
   "no owner shutdown while Enter awaits authentication",
  );
  assert.equal(f.events.includes("tree"), false, "no tree navigation yet");
  assert.equal(transitioned, false, "transition waits for Enter to settle");
  if (transition !== "reload") {
   assert.equal(
    JSON.stringify(f.manager.getBranch()),
    branch,
    "branch is not copied or moved while Enter is pending",
   );
   assert.deepEqual(f.binding(), before);
  }
  release();
  await Promise.all([enter, move]);
  assert.equal(transitioned, true);
  assert.equal(
   transition === "tree"
    ? f.events.includes("tree")
    : f.events.includes(`shutdown:${transition}`),
   true,
   "transition completes once Enter settles",
  );
  assert.equal(f.authCalls(), 1);
 });

// A3: startup model selection through the real SDK, never the panel action.
for (const fastOrder of ["ai-first", "fast-first"] as const) {
 test(`A3 startup notifies Fast and keeps its tier (${fastOrder})`, async (t) => {
  const orchestrator = { model: "openai/gpt-6.1-sol", tier: "fast" as const };
  const f = await fixture(t, false, false, "live", { env: {}, orchestrator, fastOrder });
  assert.equal(f.runtime.session.model?.id, "gpt-6.1-sol");
  assert.equal(f.authCalls(), 1);
  assert.deepEqual(f.tierEvents, [{ sessionId: f.manager.getSessionId(), ...orchestrator }]);
  const payload = { input: "fixture", service_tier: "flex" };
  assert.deepEqual(await f.runtime.session.extensionRunner.emitBeforeProviderRequest(payload), { ...payload, service_tier: "priority" });
  assert.deepEqual(payload, { input: "fixture", service_tier: "flex" });
  assert.equal(f.family().length, 1, "startup records the profile it started with, never a selection");
  assert.deepEqual(data(f.family()[0]), { kind: "bind", origin: "global", name: "live", modelProfiles: f.profiles.live });
  f.settingsUnchanged();
 });

 test(`A3 Fast startup notification leaves settings.json byte-for-byte unchanged (${fastOrder})`, async (t) => {
  const f = await fixture(t, false, false, "live", {
   env: {}, orchestrator: { model: "openai/gpt-6.1-sol", tier: "fast" }, fastOrder,
  });
  assert.equal(f.tierEvents.length, 1, "startup sends the live-only notification");
  f.settingsUnchanged();
  await f.runtime.session.extensionRunner.emitBeforeProviderRequest({ input: "fixture" });
  f.settingsUnchanged();
 });

 test(`A3 Use in this session preserves Fast notification after startup (${fastOrder})`, async (t) => {
  const f = await fixture(t, false, false, undefined, {
   env: {}, orchestrator: { model: "openai/gpt-6.1-sol", tier: "fast" }, fastOrder,
  });
  assert.deepEqual(await f.runtime.session.extensionRunner.emitBeforeProviderRequest({}), {});
  await f.enter("live");
  assert.equal(f.runtime.session.model?.id, "gpt-6.1-sol");
  assert.deepEqual(f.tierEvents, [{ sessionId: f.manager.getSessionId(), ...f.profiles.live.orchestrator }]);
  assert.deepEqual(await f.runtime.session.extensionRunner.emitBeforeProviderRequest({}), { service_tier: "priority" });
  f.settingsUnchanged();
 });
}

for (const layer of ["local", "repo", "global"] as const)
 test(`A3 own start switches the ${layer} profile's orchestrator without settings writes`, async (t) => {
  const f = await fixture(t, false, false, layer === "global" ? "live" : "team", { env: {}, ...(layer === "global" ? {} : { layer }) });
  assert.equal(f.runtime.session.model?.id, "gpt-5.2");
  assert.equal(f.runtime.session.thinkingLevel, "high");
  assert.equal(f.authCalls(), 1);
  assert.deepEqual(readFrozenDefaultOrchestrator(f.manager.getSessionId()), f.profiles.live.orchestrator);
  // A3 S1: the own start records the startup bind it froze, full definition and
  // orchestrator included, through the ordinary append controller.
  assert.equal(f.family().length, 1, "the own start appends exactly one record");
  assert.deepEqual(data(f.family()[0]), { kind: "bind", origin: layer, name: "live", modelProfiles: f.profiles.live });
  assert.equal(f.binding()?.origin, layer, "the record publishes the startup origin, not an explicit choice");
  assert.ok(f.notices.some((n) => n.text.includes('profile "live"') && n.text.includes("This session now runs on openai/gpt-5.2 · high.")));
  f.settingsUnchanged();
  const before = f.protectedBytes();
  await f.runtime.session.reload();
  assert.equal(f.authCalls(), 1, "reload must not reapply the startup orchestrator");
  assert.equal(f.family().length, 1, "A3 S2: a reload is not the session's own start");
  assert.deepEqual(f.protectedBytes(), before);
 });

for (const layer of ["local", "repo", "global"] as const)
 test(`#4035 --model wins over the ${layer} profile's orchestrator at own start; roles keep the profile`, async (t) => {
  const argv = process.argv;
  t.after(() => { process.argv = argv; });
  process.argv = [...argv.slice(0, 2), "--model", "openai/gpt-4o"];
  const f = await fixture(t, false, false, layer === "global" ? "live" : "team", {
   env: {}, routing: { worker: { model: "openai/gpt-5.2", thinking: "low" } }, ...(layer === "global" ? {} : { layer }),
  });
  assert.equal(f.runtime.session.model?.id, "gpt-4o");
  assert.equal(f.runtime.session.thinkingLevel, "off");
  assert.equal(f.authCalls(), 0);
  // The startup state is still the full profile, so launches route by it.
  assert.deepEqual(readFrozenInheritedProfile(f.manager.getSessionId())?.profile?.modelProfiles, { worker: { model: "openai/gpt-5.2", thinking: "low" } });
  assert.deepEqual(data(f.family()[0]), { kind: "bind", origin: layer, name: "live", modelProfiles: f.profiles.live });
  assert.ok(f.notices.some((n) => n.text === 'el Gentleman started with profile "live".\n--model was given, so this session keeps that model instead of the profile\'s orchestrator.'), JSON.stringify(f.notices));
  f.settingsUnchanged();
 });

for (const active of [undefined, "team"] as const)
 test(`A3 own start keeps the model with ${active ?? "no profile"}`, async (t) => {
  const f = await fixture(t, false, false, active, { env: {} });
  assert.equal(f.runtime.session.model?.id, "gpt-4o");
  assert.equal(f.runtime.session.thinkingLevel, "off");
  assert.equal(f.authCalls(), 0);
  // A3 S1: no profile in any layer still records the startup state.
  assert.equal(f.family().length, 1);
  assert.deepEqual(data(f.family()[0]), active === undefined
   ? { kind: "clear", startup: "none" }
   : { kind: "bind", origin: "global", name: active, modelProfiles: f.profiles[active] });
  if (active) assert.ok(f.notices.some((n) => n.text.includes('profile "team" has no orchestrator model; this session keeps its current model.')));
  else assert.equal(f.notices.some((n) => /orchestrator|current model|now runs/.test(n.text)), false);
  f.settingsUnchanged();
 });

for (const failure of ["model", "credentials"] as const)
 test(`A3 missing ${failure} keeps the current model and notifies`, async (t) => {
  const f = await fixture(t, false, false, "live", {
   env: {},
   ...(failure === "model" ? { orchestrator: { model: "openai/not-in-catalog", thinking: "high" as const } } : { noAuth: true }),
  });
  assert.equal(f.runtime.session.model?.id, "gpt-4o");
  assert.equal(f.runtime.session.thinkingLevel, "off");
  assert.equal(f.authCalls(), 0);
  // The record describes the frozen startup state, whatever the switch did.
  assert.equal(f.family().length, 1);
  assert.deepEqual(data(f.family()[0]), { kind: "bind", origin: "global", name: "live", modelProfiles: f.profiles.live });
  assert.equal(f.binding()?.origin, "global");
  const text = failure === "model"
   ? "openai/not-in-catalog is not in the model catalog; this session keeps its current model."
   : "no authentication is configured for openai; this session keeps its current model.";
  assert.ok(f.notices.some((n) => n.text.includes(text)), JSON.stringify(f.notices));
  f.settingsUnchanged();
 });

test(`A3 headless own start reports the switch outcome on stderr`, async (t) => {
 const f = await fixture(t, false, false, "live", {
  env: {},
  orchestrator: { model: "openai/not-in-catalog", thinking: "high" as const },
  headless: true,
 });
 assert.equal(f.runtime.session.model?.id, "gpt-4o");
 assert.equal(f.authCalls(), 0);
 assert.deepEqual(data(f.family()[0]), { kind: "bind", origin: "global", name: "live", modelProfiles: f.profiles.live });
 assert.ok(
  f.headlessNotes.some((line) =>
   line.includes('profile "live"') &&
   line.includes("openai/not-in-catalog is not in the model catalog; this session keeps its current model")),
  JSON.stringify(f.headlessNotes),
 );
 assert.equal(f.notices.length, 0, "a headless session has no UI notifications");
 f.settingsUnchanged();
});

for (const env of [{ GENTLE_PI_PROFILE_FOLLOW: "1" }, { GENTLE_PI_AGENTS_CHILD: "1" }])
 test(`A3 ${Object.keys(env)[0]} skips startup switching and freezing`, async (t) => {
  const f = await fixture(t, false, false, "live", { env });
  assert.equal(f.runtime.session.model?.id, "gpt-4o");
  assert.equal(f.runtime.session.thinkingLevel, "off");
  assert.equal(f.authCalls(), 0);
  assert.equal(readFrozenInheritedProfile(f.manager.getSessionId()), undefined);
  assert.equal(f.family().length, 0, "A3 S2/S4: follow sessions and children never record a startup state");
  assert.equal(f.notices.some((n) => /orchestrator|current model|now runs/.test(n.text)), false);
  f.settingsUnchanged();
 });

for (const reason of ["new", "resume", "fork"] as const)
 test(`A3 ${reason} respects the own-start reason guard`, async (t) => {
  const f = await fixture(t, false, false, "live", { env: {}, reason });
  assert.equal(f.runtime.session.model?.id, reason === "new" ? "gpt-5.2" : "gpt-4o");
  assert.equal(f.authCalls(), reason === "new" ? 1 : 0);
  assert.equal(f.family().length, reason === "new" ? 1 : 0, "A3 S2: only an own start records it");
  f.settingsUnchanged();
 });

test("#3417 a fresh named session applies and announces its worktree profile", async (t) => {
 const f = await fixture(t, false, false, "team", { env: {}, layer: "repo", name: "test" });
 assert.deepEqual({
  model: f.runtime.session.model?.id,
  thinking: f.runtime.session.thinkingLevel,
  announced: f.notices.some((n) => n.text.includes('profile "live"') && n.text.includes("This session now runs on openai/gpt-5.2 · high.")),
 }, { model: "gpt-5.2", thinking: "high", announced: true });
});

test("A3 an existing conversation does not switch at process startup", async (t) => {
 const f = await fixture(t, false, true, "live", { env: {}, name: "test" });
 assert.equal(f.runtime.session.model?.id, "gpt-4o");
 assert.equal(f.authCalls(), 0);
 assert.equal(f.family().length, 0, "A3 S3: a session from before A2 writes nothing");
 f.settingsUnchanged();
});

// A3 S2/S3: a later process opening the recorded session is a resume, not a start.
test("A3 opening the recorded session writes no second record and never re-switches", async (t) => {
 const f = await fixture(t, false, false, "live", { env: {} });
 const recorded = { kind: "bind", origin: "global", name: "live", modelProfiles: f.profiles.live };
 assert.deepEqual(data(f.family().at(-1)), recorded);
 f.manager.appendMessage({ role: "user", content: "first", timestamp: 2 });
 const file = f.manager.getSessionFile()!;
 assert.ok(readFileSync(file, "utf8").includes(SESSION_PROFILE_CUSTOM_TYPE), "the record reached the session file");
 const auth = f.authCalls();
 const resumed = await f.openAt(file);
 const family = resumed.sessionManager.getBranch().filter((e) => e.type === "custom" && e.customType === SESSION_PROFILE_CUSTOM_TYPE);
 assert.equal(family.length, 1, "the resumed session keeps the one record it started with");
 assert.deepEqual(data(family[0]), recorded);
 assert.equal(f.authCalls(), auth, "S6: a resume never applies the orchestrator again");
 assert.equal(readSessionProfileBinding(resumed.sessionManager.getSessionId())?.origin, "global", "the record still resolves the profile");
 f.settingsUnchanged();
});

test("resuming a saved profile avoids redundant authority and warning refreshes", async (t) => {
 const f = await fixture(t, false, false, "live", { env: {} });
 f.manager.appendMessage({ role: "user", content: "first", timestamp: 2 });
 const file = f.manager.getSessionFile()!;
 const { session, reads } = await f.openAtWithBranchReads(file);
 // Behavior: the resumed session still resolves its recorded profile and a
 // readable record raises no unreadable-record warning.
 assert.deepEqual(readSessionProfileAuthority(session.sessionManager), {
  available: true,
  binding: readSessionProfileBinding(session.sessionManager.getSessionId()),
 });
 assert.equal(readSessionProfileBinding(session.sessionManager.getSessionId())?.name, "live");
 assert.equal(f.notices.some((n) => unreadableRecordNotice.test(n.text)), false);
 // Internal budget guard, not a behavior contract: the startup authority read
 // and its warning share one refresh (15 branch reads before the reuse). Raise
 // it only with evidence that a new read is required for correctness.
 assert.ok(reads <= 11, `expected at most 11 branch reads on resume, got ${reads}`);
});

const unreadableRecordNotice = /^el Gentleman: the session profile record at /;

/** The exact startup warning for the newest profile record of `file`, located by
 * its branch offset and its line in the saved session file. */
function unreadableRecordWarning(file: string, branch: readonly { type: string; customType?: string; id: string }[], kind: string) {
 const entry = branch.findLastIndex((e) => e.type === "custom" && e.customType?.startsWith("gentle-pi.session-profile/"));
 const line = readFileSync(file, "utf8").split("\n").findIndex((text) => text.includes(`"id":"${branch[entry].id}"`)) + 1;
 assert.ok(entry >= 0 && line > 0, "the unreadable record is on the branch and in the file");
 return {
  text: `el Gentleman: the session profile record at ${file} entry ${entry} (line ${line}) is ${kind}. Subagent launches are blocked until it is replaced. Select a profile with Enter or run /gentle:profiles clear.`,
  severity: "warning",
 };
}

// T4/S3 (R3-warning-reuse-unproved): the startup warning reads the outcome the
// authority read captured; an unreadable record must still warn exactly once.
for (const [customType, status, kind] of [
 [SESSION_PROFILE_CUSTOM_TYPE, "invalid", "invalid"],
 ["gentle-pi.session-profile/v99", "unsupported", "from a newer version"],
] as const)
 test(`resuming a saved session with an ${status} profile record still warns through the reused outcome`, async (t) => {
  const f = await fixture(t, false, false, "live", { env: {} });
  f.manager.appendMessage({ role: "user", content: "first", timestamp: 2 });
  f.manager.appendCustomEntry(customType, { invalid: true });
  const file = f.manager.getSessionFile()!;
  const before = f.notices.length;
  const { session } = await f.openAtWithBranchReads(file);
  const manager = session.sessionManager;
  assert.deepEqual(
   f.notices.slice(before).filter((n) => unreadableRecordNotice.test(n.text)),
   [unreadableRecordWarning(file, manager.getBranch(), kind)],
  );
  // The authority read that feeds the warning captures this record's outcome.
  const observed: { outcome?: SessionProfileAppendOutcome } = {};
  assert.deepEqual(readSessionProfileAuthority(manager, observed), { available: false });
  assert.equal(observed.outcome?.state.status, status);
  assert.equal(readSessionProfileBinding(manager.getSessionId()), undefined, "no fallback profile is published");
 });

// T4/S3: session_tree reads authority without capturing an outcome, so its
// warning can only come from the `outcome ?? readCurrentSessionProfileOutcome`
// fallback re-read.
test("tree navigation onto an invalid profile record still warns through the fallback re-read", async (t) => {
 const f = await fixture(t, false, false, "live", { env: {} });
 f.manager.appendMessage({ role: "user", content: "first", timestamp: 2 });
 const invalid = f.manager.appendCustomEntry(SESSION_PROFILE_CUSTOM_TYPE, { invalid: true });
 f.manager.appendCustomEntry("ordinary", {});
 const file = f.manager.getSessionFile()!;
 const before = f.notices.length;
 await f.runtime.session.navigateTree(invalid);
 assert.ok(f.events.includes("tree"), "the tree navigation ran");
 assert.deepEqual(
  f.notices.slice(before).filter((n) => unreadableRecordNotice.test(n.text)),
  [unreadableRecordWarning(file, f.manager.getBranch(), "invalid")],
 );
 assert.deepEqual(readSessionProfileAuthority(f.manager), { available: false });
});

// A3 S5/S6: the record is what a resumed process reads for the Fast tier, while
// the live model is never switched again (Pi restores it from model_change).
test("A3 a resumed session keeps the record's Fast tier without switching the model again", async (t) => {
 const f = await fixture(t, false, false, "live", { env: {}, orchestrator: { model: "openai/gpt-6.1-sol", thinking: "high", tier: "fast" }, fastOrder: "fast-first" });
 assert.deepEqual(await f.runtime.session.extensionRunner.emitBeforeProviderRequest({}), { service_tier: "priority" });
 f.manager.appendMessage({ role: "user", content: "first", timestamp: 2 });
 const file = f.manager.getSessionFile()!;
 const auth = f.authCalls();
 // The shared default now says Standard: only the record can still say Fast.
 Object.assign(f.profiles.live, { orchestrator: { model: "openai/gpt-6.1-sol", thinking: "high", tier: "standard" } });
 f.saveProfiles();
 // A later process holds nothing from the first one.
 resetSessionProfileBindingsForTesting();
 resetFrozenInheritedProfilesForTesting();
 const resumed = await f.openAt(file);
 assert.equal(f.authCalls(), auth, "S6: a resume never applies the orchestrator again");
 assert.equal(resumed.model?.id, "gpt-6.1-sol", "Pi restores the session's own model");
 assert.equal(f.tierEvents.length, 1, "a resume sends no second tier notification");
 assert.deepEqual(await resumed.extensionRunner.emitBeforeProviderRequest({ input: "fixture" }), { input: "fixture", service_tier: "priority" }, "S5: the record still feeds the Fast tier");
 f.settingsUnchanged();
});

test("A3 a foreign repository session resolves its own profile, not the parent's frozen orchestrator", async (t) => {
 const f = await fixture(t, false, false, "live", { env: {} });
 assert.equal(f.runtime.session.model?.id, "gpt-5.2");
 const foreign = join(f.root, "foreign");
 mkdirSync(foreign);
 const identity = { root: foreign, commonDir: join(foreign, "git-common") };
 setProfilePinWorktreeResolverForTesting(() => identity);
 writeProfilePinSync(localProfilePinPath(identity.commonDir), "team");
 const child = await f.startAt(foreign);
 assert.equal(child.model?.id, "gpt-4o", "the foreign profile has no orchestrator");
 assert.equal(f.authCalls(), 1, "the parent switch is not repeated for the foreign session");
 assert.equal(f.runtime.session.model?.id, "gpt-5.2", "the parent's model stays independent");
 // Existing inherited ROLE routing still belongs to its session across targets.
 const resolution = resolveSessionProfile({ sessionId: f.manager.getSessionId(), cwd: f.root, configHome: f.config });
 assert.deepEqual(sessionProfileRoutingAt(resolution, { cwd: foreign, configHome: f.config, foreignRepository: true }), {});
 assert.equal(readFrozenDefaultOrchestrator(child.sessionManager.getSessionId()), undefined);
 f.settingsUnchanged();
});

for (const active of ["live", undefined] as const)
 test(`A3 foreign launch from the started session preserves its model and frozen routing (${active ?? "no profile"})`, async (t) => {
  const routing = { explore: { model: "openai/gpt-5.2", thinking: "low" as const } };
  const f = await fixture(t, false, false, active, { env: {}, agents: true, routing });
  const session = f.runtime.session;
  assert.equal(session.model?.id, active ? "gpt-5.2" : "gpt-4o");
  assert.equal(session.thinkingLevel, active ? "high" : "off");
  assert.equal(f.authCalls(), active ? 1 : 0, "only the profiled own start switches");
  const frozen = readFrozenInheritedProfile(f.manager.getSessionId());
  assert.ok(frozen, "own start froze the session's inherited routing");
  assert.equal(frozen.profile?.name, active);
  f.settingsUnchanged();
  // repository_root must be canonical; macOS tmpdir() is a symlink (/var -> /private/var).
  const foreign = join(realpathSync(f.root), "foreign");
  execFileSync("git", ["init", "--quiet", `--template=${join(f.root, "git-template")}`, foreign]);
  const foreignIdentity = resolveSessionWorktree(foreign, f.root)!;
  assert.ok(foreignIdentity);
  // A competing orchestrator makes any accidental target-start switch observable.
  Object.assign(f.profiles.team, {
   orchestrator: { model: "openai/gpt-4o", thinking: "minimal" },
   explore: { model: "openai/gpt-4o", thinking: "minimal" },
  });
  f.saveProfiles();
  writeProfilePinSync(localProfilePinPath(foreignIdentity.commonDir), "team");
  const runner = session.extensionRunner;
  const launch = runner.getToolDefinition("subagent_run");
  assert.ok(launch);
  const ctx = runner.createContext() as unknown as Parameters<typeof launch.execute>[4];
  const setModel = t.mock.method(session, "setModel");
  const before = { model: session.model, thinking: session.thinkingLevel, auth: f.authCalls(), events: [...f.events] };
  const result = await launch.execute("a3-foreign", {
   agent: "explore", task: "Map the foreign target without provider requests.", repository_root: foreign, mode: "background",
  }, undefined, undefined, ctx);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(result.isError, undefined);
  assert.equal(f.spawned.length, 1, "the launch reaches the offline child spawn");
  assert.equal(f.spawned[0].cwd, foreign);
  const args = f.spawned[0].args;
  assert.ok(args.includes("--model"));
  assert.equal(args[args.indexOf("--model") + 1], active ? "openai/gpt-5.2:low" : "openai/gpt-4o:minimal",
   active ? "the frozen profile wins over the foreign pin" : "a session frozen without a profile uses the foreign pin");
  assert.equal(f.runtime.session, session, "launch uses the already-started parent");
  assert.equal(session.model, before.model);
  assert.equal(session.thinkingLevel, before.thinking);
  assert.equal(f.authCalls(), before.auth, "foreign launch does not authenticate another own-start switch");
  assert.equal(setModel.mock.callCount(), 0, "foreign launch never switches the live parent model");
  assert.deepEqual(f.events, before.events, "launch does not emit another session start");
  f.settingsUnchanged();
 });

// gentle-shell#2742, section 3: a new session knows the startup state it froze.
for (const active of ["live", undefined] as const)
 test(`A2 clear in a new session goes back to the startup ${active ?? "no profile"} and v1 replays it the same`, async (t) => {
  const f = await fixture(t, false, false, active);
  f.manager.appendMessage({ role: "user", content: "first", timestamp: 2 });
  await f.enter("team");
  const startup = active === undefined ? "none" : { origin: "global", name: active, modelProfiles: f.profiles[active] };
  assert.deepEqual(data(f.family().at(-1)), { kind: "bind", origin: "user", name: "team", modelProfiles: f.profiles.team, startup });
  await f.clear();
  assert.deepEqual(data(f.family().at(-1)), startup === "none" ? { kind: "clear", startup } : { kind: "bind", ...startup }, "the orchestrator key travels with the startup bind");
  assert.match(f.notices.at(-1)?.text ?? "", active === undefined ? /go back to no profile, as this session started/ : /go back to the profile this session started with, "live", and use it/);
  assert.equal(f.runtime.session.model?.id, "gpt-4o", "the live orchestrator is unchanged");
  const transcript: Transcript = { records: f.family().map(data), defaults: { profiles: f.profiles as Transcript["defaults"]["profiles"], ...(active ? { active } : {}) } };
  const [current, v1] = [replay("current", transcript), replay("v1", transcript)];
  assert.equal(v1.notice, undefined, "v1 finds no definition drift");
  assert.deepEqual([current.routing, current.foreignRouting], [v1.routing, v1.foreignRouting].map((r) => r && Object.fromEntries(Object.entries(r).filter(([k]) => k !== "orchestrator"))));
 });

test("A2 clear in a resumed session without a recorded startup state writes a legacy clear", async (t) => {
 const f = await fixture(t, false, true, "live");
 await f.enter("team");
 assert.equal(Object.hasOwn(data(f.family().at(-1)) as object, "startup"), false);
 await f.clear();
 assert.deepEqual(data(f.family().at(-1)), { kind: "clear" });
 assert.match(f.notices.at(-1)?.text ?? "", /New launches use the routing without a session profile/);
});

test("A2 clear of an invalid newest entry in a new session writes the startup profile", async (t) => {
 const f = await fixture(t, false, false, "live");
 f.manager.appendMessage({ role: "user", content: "first", timestamp: 2 });
 f.manager.appendCustomEntry(SESSION_PROFILE_CUSTOM_TYPE, { invalid: true });
 await f.clear();
 assert.deepEqual(data(f.family().at(-1)), { kind: "bind", origin: "global", name: "live", modelProfiles: f.profiles.live });
 assert.match(f.notices.at(-1)?.text ?? "", /cleared the unreadable session profile record \(persisted in this session\)\. New launches go back to the profile this session started with, "live"/);
 assert.equal(f.binding()?.origin, "global");
});

// A3: once the own start records the startup state, clear reads it from the record.
test("A2 clear after the own-start record returns to the recorded startup profile", async (t) => {
 const f = await fixture(t, false, false, "live", { env: {} });
 const recorded = { kind: "bind", origin: "global", name: "live", modelProfiles: f.profiles.live };
 f.manager.appendMessage({ role: "user", content: "first", timestamp: 2 });
 await f.enter("team");
 assert.equal(f.family().length, 2, "the explicit choice follows the startup record");
 assert.deepEqual((data(f.family().at(-1)) as { startup?: unknown }).startup, { origin: "global", name: "live", modelProfiles: f.profiles.live });
 await f.clear();
 assert.deepEqual(data(f.family().at(-1)), recorded, "clear goes back to the recorded startup state");
 assert.match(f.notices.at(-1)?.text ?? "", /go back to the profile this session started with, "live"/);
});

// Desktop clear_profile_binding through the real owner (gentle-shell-gpui parity, T1, L32).
for (const active of ["live", undefined] as const)
	test(`Desktop clear through the real owner matches the terminal clear (${active ?? "none"})`, async (t) => {
		const f = await fixture(t, false, false, active);
		f.manager.appendMessage({ role: "user", content: "first", timestamp: 2 });
		await f.enter("team");
		const notices = f.notices.length;
		const svc = await discoverDesktopProfilesService(f.api(), f.runtime.session.extensionRunner.createCommandContext());
		assert.ok(svc && typeof svc.clear === "function");
		assert.deepEqual(await svc.clear!(), { status: "cleared" });
		const startup = active === undefined ? "none" : { origin: "global", name: active, modelProfiles: f.profiles[active] };
		assert.deepEqual(data(f.family().at(-1)), startup === "none" ? { kind: "clear", startup } : { kind: "bind", ...startup });
		assert.equal(f.notices.length, notices, "no notice forwarded");
		assert.deepEqual(await svc.clear!(), { status: "unchanged" });
		svc.dispose();
		assert.deepEqual(await svc.clear!(), { status: "not_cleared" });
	});
