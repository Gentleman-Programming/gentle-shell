import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import pretty from "../extensions/pi-pretty.ts";
import { setBundledInstallForTesting } from "../lib/gentle-shell-bundled.ts";

test("bundled pretty cannot replace or restore an editor owned by the host", async () => {
	const handlers = new Map<string, Function[]>();
	const pi = { on(name: string, handler: Function) { handlers.set(name, [...(handlers.get(name) ?? []), handler]); } };
	const owner = () => "custom";
	let editor: unknown = owner;
	let indicator: unknown;
	let message: unknown;
	let visible = true;
	const ctx = { mode: "tui", ui: {
		getEditorComponent: () => editor,
		setEditorComponent: (value: unknown) => { editor = value; },
		setWorkingIndicator: (value: unknown) => { indicator = value; },
		setWorkingMessage: (value: unknown) => { message = value; },
		setWorkingVisible(value: boolean) { visible = value; },
		theme: { fg: (role: string, text: string) => `<${role}>${text}</${role}>`, bold: (text: string) => text },
	} };
	const previousThinkingIndicator = process.env.PRETTY_THINKING_INDICATOR;
	let thinkingIndicatorDuringActivation: string | undefined;
	await pretty(pi, undefined, async (api: any) => {
		thinkingIndicatorDuringActivation = process.env.PRETTY_THINKING_INDICATOR;
		api.on("session_start", (_event: unknown, context: any) => {
			context.ui.setEditorComponent(() => "pretty");
			context.ui.setWorkingIndicator({ frames: ["foreign"] });
		});
		api.on("session_shutdown", (_event: unknown, context: any) => context.ui.setEditorComponent(undefined));
	}, {});
	assert.equal(thinkingIndicatorDuringActivation, "off", "Gentle Shell disables pi-pretty's global Thinking shimmer");
	assert.equal(process.env.PRETTY_THINKING_INDICATOR, previousThinkingIndicator, "activation must restore the caller's environment");
	for (const handler of handlers.get("session_start") ?? []) await handler({}, ctx);
	assert.equal(editor, owner);
	assert.equal(visible, false, "the prompt frame owns the live working state without a duplicate loader row");
	assert.equal(indicator, undefined);
	assert.equal(message, undefined);
	for (const handler of handlers.get("session_shutdown") ?? []) await handler({}, ctx);
	assert.equal(editor, owner);
	assert.equal(visible, true);
	assert.equal(indicator, undefined);
	assert.equal(message, undefined);
});

test("bundled pretty keeps Pi's native Working row inside Herdr", async () => {
	const handlers = new Map<string, Function[]>();
	const pi = { on(name: string, handler: Function) { handlers.set(name, [...(handlers.get(name) ?? []), handler]); } };
	let visible: boolean | undefined;
	const ctx = { mode: "tui", ui: { setWorkingVisible(value: boolean) { visible = value; } } };
	await pretty(pi, undefined, async () => {}, { HERDR_ENV: "1" });
	for (const handler of handlers.get("session_start") ?? []) await handler({}, ctx);
	assert.notEqual(visible, false, "Herdr's native Pi detection reads the standard Working row");
});

test("disabled shell leaves bundled editor behavior untouched", async () => {
	let received: unknown;
	const pi = {};
	await pretty(pi, undefined, async (api: unknown) => { received = api; }, { GENTLE_PI_SHELL: "0" });
	assert.equal(received, pi);
});

// gentle-shell#1690: a delegated child has no shell (shellEnabled is false),
// so the upstream fallback would start FFF indexing in every child.
test("delegated children never load upstream pi-pretty", async () => {
	let loaded = false;
	const pi = {};
	const result = await pretty(pi, undefined, async () => { loaded = true; }, { GENTLE_PI_AGENTS_CHILD: "1" });
	assert.equal(loaded, false);
	assert.equal(result, undefined);
});

// S9/#3771: outside a bundled install with no explicit agent home, Pi's deps
// reach pi-pretty unchanged, so its FFF store stays where it always was
// ($HOME/.pi/agent, or none without HOME).
test("outside a bundled install pi-pretty gets Pi's deps unchanged", async () => {
	const given = { TextComponent: "text" };
	for (const env of [{}, { GENTLE_SHELL_PREFIX: "/not-ours" }, { PI_CODING_AGENT_DIR: "" }]) {
		for (const deps of [undefined, given]) {
			let received: unknown = "unset";
			await pretty({ on() {} }, deps, async (_api: unknown, forwarded: unknown) => { received = forwarded; }, env);
			assert.equal(received, deps, JSON.stringify(env));
		}
	}
});

// #3771: an explicitly host-set agent home reaches pi-pretty as deps.sdk
// outside a bundled install too, so its FFF store follows that home instead
// of $HOME/.pi/agent. GENTLE_PI_AGENT_HOME wins over PI_CODING_AGENT_DIR,
// as in the launcher/resolver precedence.
test("outside a bundled install an explicitly host-set agent home reaches pi-pretty as deps.sdk (#3771)", async () => {
	const given = { TextComponent: "text" };
	const cases = [
		{ env: { PI_CODING_AGENT_DIR: "/agent-home" }, home: "/agent-home" },
		{ env: { PI_CODING_AGENT_DIR: "/agent-home", GENTLE_PI_SHELL: "0" }, home: "/agent-home" },
		{ env: { GENTLE_PI_AGENT_HOME: "/host-agent" }, home: "/host-agent" },
		{ env: { GENTLE_PI_AGENT_HOME: "/host-agent", PI_CODING_AGENT_DIR: "/agent-home" }, home: "/host-agent" },
		// A tilde-spelled host home expands under the OS home (#3910).
		{ env: { PI_CODING_AGENT_DIR: "~/custom-agent" }, home: join(homedir(), "custom-agent") },
		{ env: { GENTLE_PI_AGENT_HOME: "~/host-agent" }, home: join(homedir(), "host-agent") },
	];
	for (const { env, home } of cases) {
		for (const deps of [undefined, given]) {
			let received: any = "unset";
			await pretty({ on() {} }, deps, async (_api: unknown, forwarded: unknown) => { received = forwarded; }, env);
			assert.equal(received.sdk.getAgentDir(), home, JSON.stringify(env));
			assert.equal(received.TextComponent, deps === given ? "text" : undefined, "the host's other deps are kept");
		}
	}
	// A host that already passes its own sdk keeps it.
	const sdk = { getAgentDir: () => "/host" };
	let kept: any;
	await pretty({ on() {} }, { sdk }, async (_api: unknown, deps: unknown) => { kept = deps; }, { PI_CODING_AGENT_DIR: "/agent-home" });
	assert.equal(kept.sdk, sdk);
});

// In a bundled install the FFF store follows the agent home. The testing
// overlay stands in for this package running from a prefix; the current
// folder serves as one because the prefix must exist.
test("in a bundled install pi-pretty gets the agent home and Pi's tool factories through deps.sdk", async (t) => {
	setBundledInstallForTesting({ root: process.cwd() });
	t.after(() => setBundledInstallForTesting(undefined));
	const factories = ["createReadToolDefinition", "createBashToolDefinition", "createLsToolDefinition", "createFindToolDefinition", "createGrepToolDefinition"];
	const bundledEnv = { GENTLE_SHELL_PREFIX: process.cwd(), PI_CODING_AGENT_DIR: "/agent-home" };
	for (const env of [bundledEnv, { ...bundledEnv, GENTLE_PI_SHELL: "0" }]) {
		let received: any;
		await pretty({ on() {} }, { TextComponent: "text" }, async (_api: unknown, deps: unknown) => { received = deps; }, env);
		assert.equal(received.TextComponent, "text", "the host's other deps are kept");
		assert.equal(received.sdk.getAgentDir(), "/agent-home");
		for (const name of factories) assert.equal(typeof received.sdk[name], "function", name);
	}
	// A host that already passes its own sdk keeps it.
	const sdk = { getAgentDir: () => "/host" };
	let kept: any;
	await pretty({ on() {} }, { sdk }, async (_api: unknown, deps: unknown) => { kept = deps; }, bundledEnv);
	assert.equal(kept.sdk, sdk);
});

// A fresh loader must not inherit the SDK imported by this test file.
for (const linked of [false, true]) test(`Desktop RPC keeps pi-pretty without loading a second Pi SDK${linked ? " when the CLI path is a link" : ""}`, (t) => {
	const cwd = mkdtempSync(join(tmpdir(), "pretty-rpc-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const probe = String.raw`
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
const [sdk, extension, linkedDist] = process.argv.slice(1);
process.argv = [process.execPath, linkedDist ? join(linkedDist, "bundle", "cli.js") : fileURLToPath(new URL("./bundle/cli.js", sdk)), "--mode", "rpc"];
const { DefaultResourceLoader, SettingsManager } = await import(new URL("./bundle/index.js", sdk));
let duplicate = false;
const observer = registerHooks({ load(url, context, next) {
	if (url === sdk) duplicate = true;
	return next(url, context);
} });
const loader = new DefaultResourceLoader({
	cwd: process.cwd(), agentDir: process.env.PI_CODING_AGENT_DIR,
	settingsManager: SettingsManager.inMemory({ packages: [] }),
	noExtensions: true, additionalExtensionPaths: [extension],
	noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
});
await loader.reload();
observer.deregister();
const { extensions, errors } = loader.getExtensions();
assert.deepEqual(errors, []);
assert.equal(extensions.length, 1);
const pretty = extensions[0];
assert.deepEqual([...pretty.tools.keys()].sort(), ["bash", "find", "grep", "ls", "read"]);
assert.deepEqual([...pretty.commands.keys()].sort(), ["fff-health", "fff-rescan"]);
assert.deepEqual([...pretty.flags.keys()].sort(), ["pretty-fff-home-scan", "pretty-fff-root-scan"]);
const path = join(process.cwd(), "sample.txt");
writeFileSync(path, "example");
const result = await pretty.tools.get("read").definition.execute("check", { path });
assert.deepEqual(result.content, [{ type: "text", text: "example" }]);
assert.equal(duplicate, false, "pi-pretty loaded the unbundled SDK again");
`;
	const sdk = import.meta.resolve("@earendil-works/pi-coding-agent");
	const links: string[] = [];
	if (linked) {
		// A directory link needs no privileges on Windows.
		links.push(join(cwd, "linked-dist"));
		symlinkSync(fileURLToPath(new URL(".", sdk)), links[0]!, "junction");
	}
	execFileSync(process.execPath, ["--input-type=module", "--eval", probe,
		sdk, fileURLToPath(new URL("../extensions/pi-pretty.ts", import.meta.url)), ...links], {
		cwd, env: { HOME: cwd, USERPROFILE: cwd, TEMP: cwd, TMP: cwd, PI_CODING_AGENT_DIR: join(cwd, "agent"),
			PI_OFFLINE: "1", GENTLE_SHELL_INTERACTIVE_HOST: "1", GENTLE_PI_QUIET_TOOLS: "0", PRETTY_ENABLE_TOOLS: "ls" },
	});
});
