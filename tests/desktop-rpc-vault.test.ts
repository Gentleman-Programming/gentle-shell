import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import desktopRpc from "../extensions/gentle-desktop-rpc.ts";
import { createGentleVaultExtension } from "../extensions/gentle-vault.ts";
import { DESKTOP_ACTION_KINDS, DESKTOP_ACTION_SCHEMA, parseDesktopAction, runDesktopAction, type DesktopActionOwners } from "../lib/desktop-feed-actions.ts";
import { DESKTOP_RPC_SCHEMA, DESKTOP_RPC_WIDGET } from "../lib/desktop-rpc.ts";
import { DESKTOP_VAULT_EVENT, DESKTOP_VAULT_METHODS, DESKTOP_VAULT_PASSPHRASE_EVENT, VAULT_PASSPHRASE_INPUT_TITLE } from "../lib/desktop-rpc-vault.ts";
import type { VaultLauncher } from "../lib/vault-broker.ts";
import { INTERACTIVE_HOST_ENV } from "../lib/rpc-host.ts";
import { isVaultUnlocked, lockVault, setVaultOwner, vaultOwner, vaultSessionName } from "../lib/vault-state.ts";

const FAKE = fileURLToPath(new URL("./fixtures/fake-engram.mjs", import.meta.url));
const PASSPHRASE = "desktop pass phrase 9?";
const ENTRIES = [
	{ name: "prod", kind: "ssh-target", metadata: { host: "example.org", port: 2222, user: "deploy" }, has_secret: false },
	{ name: "api", kind: "http-credential", metadata: { allowed_hosts: ["api.example.org"] }, has_secret: true },
	{ name: "evil", kind: "ssh-target", metadata: { host: "bad\nhost", user: "x" }, has_secret: false },
];
const SESSION = "desktop-session-1";

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;
type Line = Record<string, any>;

function host(t: test.TestContext, options: { config?: Record<string, unknown>; vaultFile?: boolean; child?: boolean; interactive?: boolean } = {}) {
	const dir = mkdtempSync(join(tmpdir(), "gentle-desktop-vault-"));
	const previous = process.env[INTERACTIVE_HOST_ENV];
	if (options.interactive === false) delete process.env[INTERACTIVE_HOST_ENV];
	else process.env[INTERACTIVE_HOST_ENV] = "1";
	const log = join(dir, "log.jsonl");
	writeFileSync(log, "");
	const dataDir = join(dir, "data");
	const vaultDir = join(dataDir, "vault");
	mkdirSync(vaultDir, { recursive: true });
	if (options.vaultFile !== false) writeFileSync(join(vaultDir, "vault.json"), "{}");
	const configPath = join(dir, "config.json");
	writeFileSync(configPath, JSON.stringify({ log, passphrase: PASSPHRASE, socket: join(vaultDir, "broker.sock"), dir: vaultDir, entries: ENTRIES, ...options.config }));
	const launcher: VaultLauncher = { command: process.execPath, args: [FAKE, configPath] };

	const handlers = new Map<string, Handler[]>();
	const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
	const tools: string[] = [];
	const appended: unknown[] = [];
	const busEmits: string[] = [];
	const pi = {
		on(name: string, handler: Handler) { handlers.set(name, [...(handlers.get(name) ?? []), handler]); },
		registerCommand(name: string, command: { handler: (args: string, ctx: unknown) => Promise<void> }) { commands.set(name, command); },
		registerTool(tool: { name: string }) { tools.push(tool.name); },
		appendEntry(...args: unknown[]) { appended.push(args); },
		sendMessage(...args: unknown[]) { appended.push(args); },
		sendUserMessage(...args: unknown[]) { appended.push(args); },
		events: { on() { return () => {}; }, emit(name: string) { busEmits.push(name); } },
	} as unknown as ExtensionAPI;
	createGentleVaultExtension({ launcher, env: { ENGRAM_DATA_DIR: dataDir, ...(options.child ? { GENTLE_PI_AGENTS_CHILD: "1" } : {}) } })(pi);
	desktopRpc(pi, { telemetryStateDirectory: () => join(dir, "gentle-ai"), watch: () => () => {} });

	const widgets: string[][] = [];
	const otherWidgets: unknown[] = [];
	const notices: string[] = [];
	const statuses: unknown[] = [];
	const inputs: unknown[][] = [];
	let answer: () => Promise<string | undefined> = async () => PASSPHRASE;
	let idle: () => boolean = () => true;
	/** How many channel lines were published when each input request was made. */
	const inputAt: number[] = [];
	const ctx = {
		mode: "rpc",
		hasUI: true,
		cwd: dir,
		isIdle: () => idle(),
		sessionManager: { getSessionId: () => SESSION },
		ui: {
			setWidget(key: string, lines: string[]) { if (key === DESKTOP_RPC_WIDGET) widgets.push(lines); else otherWidgets.push([key, lines]); },
			setStatus(key: string, value?: string) { statuses.push([key, value]); },
			notify(message: string) { notices.push(message); },
			select: async () => undefined,
			input: async (...args: unknown[]) => { inputs.push(args); inputAt.push(widgets.length); return answer(); },
			getAllThemes: () => [],
		},
	} as unknown as ExtensionContext;
	const fire = (name: string, event: unknown = {}, context: unknown = ctx) => {
		for (const handler of handlers.get(name) ?? []) void handler(event, context as ExtensionContext);
	};
	t.after(async () => {
		fire("session_shutdown", { reason: "quit" });
		await lockVault();
		if (previous === undefined) delete process.env[INTERACTIVE_HOST_ENV];
		else process.env[INTERACTIVE_HOST_ENV] = previous;
		rmSync(dir, { recursive: true, force: true });
	});
	const lines = () => widgets.map((call) => JSON.parse(call[0]!) as Line);
	const records = () => readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
	return {
		ctx, tools, appended, busEmits, widgets, otherWidgets, notices, statuses, inputs, records, lines, fire, commands,
		setAnswer(fn: () => Promise<string | undefined>) { answer = fn; },
		setIdle(value: boolean | (() => boolean)) { idle = typeof value === "function" ? value : () => value; },
		inputAt,
		start() { fire("session_start"); },
		async call(method: string, params: Record<string, unknown> = {}, requestId = `r-${method}-${widgets.length}`): Promise<Line> {
			await commands.get("gentle:desktop")!.handler(JSON.stringify({ schema: DESKTOP_RPC_SCHEMA, requestId, method, params }), ctx);
			const response = lines().find((line) => line.kind === "response" && line.requestId === requestId);
			assert.ok(response, `a response to ${requestId}`);
			return response!;
		},
		events: () => lines().filter((line) => line.kind === "event" && line.event === DESKTOP_VAULT_EVENT),
		/** The terminal panel of the same session: choices in order, then Close. */
		async panel(...choices: ((options: string[]) => string | undefined)[]) {
			let index = 0;
			const tui = {
				mode: "tui", hasUI: true, cwd: dir, sessionManager: { getSessionId: () => SESSION },
				ui: {
					notify: (message: string) => notices.push(message),
					select: async (_title: string, items: string[]) => (index < choices.length ? choices[index++]!(items) : "Close"),
					custom: (factory: (tui: unknown, theme: unknown, keys: unknown, done: (value: unknown) => void) => { handleInput(data: string): void }) => new Promise((resolve) => {
						const component = factory({ requestRender() {} }, { fg: (_color: string, value: string) => value }, {}, resolve);
						for (const character of PASSPHRASE) component.handleInput(character);
						component.handleInput("\r");
					}),
				},
			};
			await commands.get("gentle:vault")!.handler("", tui);
		},
	};
}

const pick = (prefix: string) => (options: string[]) => options.find((option) => option.includes(prefix));
const until = async (done: () => boolean) => { for (let i = 0; i < 200 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 25)); return done(); };
const LOCKED_STATE = { exists: true, unlocked: false, entries: [] };
const offEntries = () => [
	{ name: "prod", kind: "ssh-target", destination: "deploy@example.org:2222", on: false, changed: false },
	{ name: "api", kind: "http-credential", destination: "api.example.org", on: false, changed: false },
	{ name: "evil", kind: "ssh-target", destination: "x@bad�host:22", on: false, changed: false },
];
const expectError = (response: Line, code: string) => {
	assert.equal(response.ok, false, JSON.stringify(response));
	assert.equal(response.error.code, code);
};

test("capabilities list the four vault methods and the event, and no agent tool is added", async (t) => {
	const app = host(t);
	app.start();
	const response = await app.call("capabilities");
	assert.deepEqual(response.data.methods.slice(-4), [...DESKTOP_VAULT_METHODS]);
	assert.deepEqual(DESKTOP_VAULT_METHODS, ["get_vault_state", "unlock_vault", "set_vault_grant", "lock_vault"]);
	assert.ok(response.data.events.includes(DESKTOP_VAULT_EVENT));
	assert.ok(response.data.events.includes(DESKTOP_VAULT_PASSPHRASE_EVENT));
	assert.deepEqual(app.tools, ["vault_entries", "vault_ssh", "vault_http", "vault_login"], "only the existing agent tools; none changes a switch");
	assert.ok(!app.busEmits.some((name) => /vault/i.test(name)), "nothing about the vault goes on pi.events");
});

test("get_vault_state: locked, missing and strict params", async (t) => {
	const app = host(t);
	app.start();
	assert.deepEqual((await app.call("get_vault_state")).data, LOCKED_STATE);
	expectError(await app.call("get_vault_state", { session: "x" }), "invalid_request");
	const missing = host(t, { vaultFile: false });
	missing.start();
	assert.deepEqual((await missing.call("get_vault_state")).data, { exists: false, unlocked: false, entries: [] });
	expectError(await missing.call("unlock_vault"), "vault_missing");
	assert.deepEqual(missing.inputs, [], "no passphrase is asked without a vault");
});

test("unlock_vault asks through the marked input request, unlocks with the panel's broker start and reports every entry OFF", async (t) => {
	const app = host(t);
	app.start();
	const response = await app.call("unlock_vault");
	assert.equal(response.ok, true, JSON.stringify(response));
	assert.deepEqual(response.data, { exists: true, unlocked: true, entries: offEntries() });
	const [requested] = app.lines().filter((line) => line.kind === "event" && line.event === DESKTOP_VAULT_PASSPHRASE_EVENT);
	assert.match(requested!.data.nonce, /^[0-9a-f]{32}$/);
	assert.deepEqual(Object.keys(requested!.data), ["nonce"]);
	assert.deepEqual(app.inputs, [[`${VAULT_PASSPHRASE_INPUT_TITLE}:${requested!.data.nonce}`, "Engram vault passphrase"]]);
	const requestedAt = app.lines().findIndex((line) => line.event === DESKTOP_VAULT_PASSPHRASE_EVENT);
	assert.ok(requestedAt < app.inputAt[0]!, "the nonce event is published before the input request");
	assert.ok(isVaultUnlocked());
	const stdin = app.records().filter((record) => record.kind === "stdin").map((record) => record.line);
	assert.equal(stdin[0], PASSPHRASE, "the answer goes to the broker's stdin");
	assert.deepEqual(app.events().map((line) => line.data), [response.data], "one event, after the response");
	const lines = app.lines();
	assert.ok(lines.findIndex((line) => line.event === DESKTOP_VAULT_EVENT) > lines.findIndex((line) => line.requestId === response.requestId), "the state event follows its response");
	const serialized = JSON.stringify(response);
	assert.ok(!serialized.includes(vaultSessionName(SESSION)) && !serialized.includes(join("data", "vault")), "no session name or vault path");
	expectError(await app.call("unlock_vault"), "vault_already_unlocked");
	assert.equal(app.inputs.length, 1, "no second passphrase request");
	assert.equal(app.events().length, 1, "a refusal changes nothing");
});

test("each unlock attempt gets its own nonce, published before its input request and carried by its title", async (t) => {
	const app = host(t);
	app.start();
	app.setAnswer(async () => undefined);
	expectError(await app.call("unlock_vault"), "vault_cancelled");
	expectError(await app.call("unlock_vault"), "vault_cancelled");
	const nonces = app.lines().filter((line) => line.event === DESKTOP_VAULT_PASSPHRASE_EVENT).map((line) => line.data.nonce as string);
	assert.equal(nonces.length, 2);
	assert.notEqual(nonces[0], nonces[1]);
	assert.deepEqual(app.inputs.map((args) => args[0]), nonces.map((nonce) => `${VAULT_PASSPHRASE_INPUT_TITLE}:${nonce}`));
	const lines = app.lines();
	nonces.forEach((nonce, index) => {
		assert.ok(lines.findIndex((line) => line.data?.nonce === nonce) < app.inputAt[index]!);
	});
	// A refused request publishes no nonce.
	expectError(await app.call("unlock_vault", { passphrase: "x" }), "invalid_request");
	assert.equal(app.lines().filter((line) => line.event === DESKTOP_VAULT_PASSPHRASE_EVENT).length, 2);
});

test("busy turning true while the passphrase input is open refuses the unlock and starts no broker", async (t) => {
	const app = host(t);
	app.start();
	app.setAnswer(async () => {
		app.setIdle(false);
		app.fire("agent_start");
		return PASSPHRASE;
	});
	expectError(await app.call("unlock_vault"), "vault_busy_refused");
	assert.equal(app.inputs.length, 1);
	assert.deepEqual(app.records().filter((record) => record.kind === "serve"), [], "no broker started");
	assert.equal(isVaultUnlocked(), false);
	assert.ok(!JSON.stringify(app.widgets).includes(PASSPHRASE));
});

test("set_vault_grant re-checks busy right before the grant", async (t) => {
	const app = host(t);
	app.start();
	await app.call("unlock_vault");
	// Idle for the first check, busy from the second on.
	let checks = 0;
	app.setIdle(() => {
		checks += 1;
		return checks <= 1;
	});
	expectError(await app.call("set_vault_grant", { entry: "prod", on: true }), "vault_busy_refused");
	assert.ok(checks >= 2);
	const grants = app.records().filter((record) => record.kind === "request").map((record) => JSON.parse(String(record.json))).filter((request) => request.op === "grant");
	assert.deepEqual(grants, [], "no grant was sent");
});

test("state entries: a non-string name or kind is left out, kind is shown with visible text, name stays raw", async (t) => {
	const app = host(t, { config: { entries: [
		{ name: "prod", kind: "ssh\u0007target", metadata: { host: "example.org" }, has_secret: false },
		{ name: 7, kind: "ssh-target", metadata: {}, has_secret: false },
		{ name: "nokind", kind: null, metadata: {}, has_secret: false },
		{ name: "raw\u0001name", kind: "web-login", metadata: { allowed_origin: "https://x.example" }, has_secret: true },
	] } });
	app.start();
	const unlocked = await app.call("unlock_vault");
	assert.deepEqual(unlocked.data.entries, [
		{ name: "prod", kind: "ssh\uFFFDtarget", destination: "", on: false, changed: false },
		{ name: "raw\u0001name", kind: "web-login", destination: "https://x.example", on: false, changed: false },
	]);
});

test("unlock_vault refuses any parameter, a passphrase above all, without asking", async (t) => {
	const app = host(t);
	app.start();
	expectError(await app.call("unlock_vault", { passphrase: PASSPHRASE }), "invalid_request");
	expectError(await app.call("unlock_vault", { other: 1 }), "invalid_request");
	assert.deepEqual(app.inputs, []);
	assert.equal(isVaultUnlocked(), false);
	assert.deepEqual(app.records().filter((record) => record.kind === "serve"), [], "no broker started");
});

test("unlock_vault: cancelled, empty, wrong passphrase and engram missing", async (t) => {
	const app = host(t);
	app.start();
	app.setAnswer(async () => undefined);
	expectError(await app.call("unlock_vault"), "vault_cancelled");
	app.setAnswer(async () => "");
	expectError(await app.call("unlock_vault"), "vault_cancelled");
	app.setAnswer(async () => "not it");
	const wrong = await app.call("unlock_vault");
	expectError(wrong, "vault_wrong_passphrase");
	assert.ok(!JSON.stringify(wrong).includes("not it"));
	assert.equal(isVaultUnlocked(), false);
	assert.deepEqual(app.events(), []);

	// Engram not found: the owner's launcher points at a program that does not exist.
	const owner = vaultOwner()!;
	setVaultOwner({ ...owner, launcher: { command: join(tmpdir(), "no-such-engram-program"), args: [] } });
	t.after(() => setVaultOwner(owner));
	app.setAnswer(async () => PASSPHRASE);
	const unavailable = await app.call("unlock_vault");
	expectError(unavailable, "vault_unavailable");
	assert.ok(!JSON.stringify(unavailable).includes(PASSPHRASE));
	assert.equal(isVaultUnlocked(), false);
});

test("set_vault_grant switches entries with the panel's grant and revoke, strictly typed", async (t) => {
	const app = host(t);
	app.start();
	expectError(await app.call("set_vault_grant", { entry: "prod", on: true }), "vault_locked");
	await app.call("unlock_vault");
	const on = await app.call("set_vault_grant", { entry: "prod", on: true });
	assert.equal(on.ok, true, JSON.stringify(on));
	assert.deepEqual(on.data.entries[0], { name: "prod", kind: "ssh-target", destination: "deploy@example.org:2222", on: true, changed: false });
	const requests = app.records().filter((record) => record.kind === "request").map((record) => JSON.parse(String(record.json)));
	assert.deepEqual(requests.filter((request) => request.op === "grant").map(({ session, entry }) => ({ session, entry })), [{ session: vaultSessionName(SESSION), entry: "prod" }]);
	assert.deepEqual(app.events().at(-1)!.data, on.data);
	const again = await app.call("set_vault_grant", { entry: "prod", on: true });
	assert.equal(again.ok, true);
	const eventsBefore = app.events().length;
	const off = await app.call("set_vault_grant", { entry: "prod", on: false });
	assert.equal(off.data.entries[0].on, false);
	assert.equal(app.events().length, eventsBefore + 1);
	expectError(await app.call("set_vault_grant", { entry: "nope", on: true }), "vault_entry_unknown");
	expectError(await app.call("set_vault_grant", { entry: "prod", on: "true" }), "invalid_request");
	expectError(await app.call("set_vault_grant", { entry: "prod" }), "invalid_request");
	expectError(await app.call("set_vault_grant", { entry: 1, on: true }), "invalid_request");
	expectError(await app.call("set_vault_grant", { entry: "prod", on: true, session: "other" }), "invalid_request");
});

test("a changed entry is reported OFF with changed: true and can be switched on again", async (t) => {
	const app = host(t, { config: { changed: ["prod"] } });
	app.start();
	await app.call("unlock_vault");
	const first = await app.call("set_vault_grant", { entry: "prod", on: true });
	assert.deepEqual(first.data.entries[0], { name: "prod", kind: "ssh-target", destination: "deploy@example.org:2222", on: false, changed: true });
	const again = await app.call("set_vault_grant", { entry: "prod", on: true });
	assert.equal(again.ok, true);
	const grants = app.records().filter((record) => record.kind === "request").map((record) => JSON.parse(String(record.json))).filter((request) => request.op === "grant");
	assert.equal(grants.length, 2, "switching a changed entry on sends a new grant, as the panel does");
});

test("lock_vault stops the broker; locking a locked vault succeeds without an event", async (t) => {
	const app = host(t);
	app.start();
	const idle = await app.call("lock_vault");
	assert.deepEqual(idle.data, LOCKED_STATE);
	assert.deepEqual(app.events(), []);
	expectError(await app.call("lock_vault", { force: true }), "invalid_request");
	await app.call("unlock_vault");
	await app.call("set_vault_grant", { entry: "api", on: true });
	const locked = await app.call("lock_vault");
	assert.deepEqual(locked.data, LOCKED_STATE);
	assert.equal(isVaultUnlocked(), false);
	assert.deepEqual(app.events().at(-1)!.data, LOCKED_STATE);
	assert.ok(await until(() => app.records().some((record) => record.kind === "eof")), "the broker's stdin was closed");
});

test("changes made in the terminal panel and a broker exit become vault_state_changed events", async (t) => {
	const app = host(t);
	app.start();
	await app.call("get_vault_state");
	await app.panel(pick("OFF  prod"));
	assert.ok(await until(() => app.events().some((line) => line.data.entries[0]?.on === true)), "the panel's unlock and switch reached the app");
	assert.ok(app.events().some((line) => line.data.unlocked === true && line.data.entries.every((entry: { on: boolean }) => !entry.on)), "the unlock itself");
	const count = app.events().length;
	await app.panel(pick("Lock vault"));
	assert.ok(await until(() => app.events().length > count && app.events().at(-1)!.data.unlocked === false));

	await app.call("unlock_vault");
	const before = app.events().length;
	const pid = app.records().filter((record) => record.kind === "serve").at(-1)!.pid as number;
	process.kill(pid);
	assert.ok(await until(() => app.events().length > before && app.events().at(-1)!.data.unlocked === false), "a broker that exits locks and reports it");
	assert.equal(isVaultUnlocked(), false);
});

test("the passphrase is in no reply, event, widget, status, notification or session entry", async (t) => {
	const app = host(t);
	app.start();
	await app.call("unlock_vault");
	await app.call("set_vault_grant", { entry: "prod", on: true });
	await app.call("get_vault_state");
	await app.call("lock_vault");
	app.setAnswer(async () => `${PASSPHRASE}x`);
	await app.call("unlock_vault");
	const captured = JSON.stringify([app.widgets, app.otherWidgets, app.statuses, app.notices, app.appended, app.inputs, app.busEmits]);
	assert.ok(!captured.includes(PASSPHRASE), "the passphrase never leaves for anything but the broker");
	const brokerOnly = app.records().filter((record) => JSON.stringify(record).includes(PASSPHRASE));
	assert.ok(brokerOnly.every((record) => record.kind === "stdin"), "only the broker's stdin carries it");
});

test("refused outside the interactive RPC host: TUI mode and RPC without the host variable answer nothing", async (t) => {
	const app = host(t, { interactive: false });
	app.start();
	await app.commands.get("gentle:desktop")!.handler(JSON.stringify({ schema: DESKTOP_RPC_SCHEMA, requestId: "x", method: "unlock_vault", params: {} }), app.ctx);
	const tui = { ...app.ctx, mode: "tui" };
	process.env[INTERACTIVE_HOST_ENV] = "1";
	await app.commands.get("gentle:desktop")!.handler(JSON.stringify({ schema: DESKTOP_RPC_SCHEMA, requestId: "y", method: "unlock_vault", params: {} }), tui);
	assert.deepEqual(app.widgets, []);
	assert.deepEqual(app.inputs, []);
	assert.equal(isVaultUnlocked(), false);
});

test("a subagent process has no working vault method: each answers vault_unavailable and starts nothing", async (t) => {
	const state = (globalThis as Record<symbol, { owner?: unknown }>)[Symbol.for("gentle-pi.vault.state")]!;
	const saved = state.owner;
	state.owner = undefined;
	t.after(() => { state.owner = saved; });
	const app = host(t, { child: true });
	app.start();
	assert.equal(state.owner, undefined, "the vault extension registers no owner in a subagent process");
	for (const [method, params] of [["get_vault_state", {}], ["unlock_vault", {}], ["set_vault_grant", { entry: "prod", on: true }], ["lock_vault", {}]] as const) {
		expectError(await app.call(method, params), "vault_unavailable");
	}
	assert.deepEqual(app.inputs, []);
	assert.deepEqual(app.records().filter((record) => record.kind === "serve"), [], "no broker started");
	assert.equal(isVaultUnlocked(), false);
});

test("while the agent works and within 2 s after, unlock and switching on are refused; reading, switching off and locking are accepted", async (t) => {
	const app = host(t);
	app.start();
	await app.call("unlock_vault");
	await app.call("set_vault_grant", { entry: "prod", on: true });
	await app.call("lock_vault");
	app.setIdle(false);
	app.fire("agent_start");
	expectError(await app.call("unlock_vault"), "vault_busy_refused");
	assert.equal(app.inputs.length, 1, "no passphrase is asked while busy");
	assert.equal((await app.call("get_vault_state")).ok, true);
	assert.equal((await app.call("lock_vault")).ok, true);
	// Unlocked again while idle, then busy: switching on is refused, off accepted.
	app.setIdle(true);
	app.fire("agent_settled");
	await new Promise((resolve) => setTimeout(resolve, 2_200));
	assert.equal((await app.call("unlock_vault")).ok, true, "accepted after the quiet window");
	await app.call("set_vault_grant", { entry: "prod", on: true });
	app.setIdle(false);
	app.fire("agent_start");
	expectError(await app.call("set_vault_grant", { entry: "api", on: true }), "vault_busy_refused");
	app.setIdle(true);
	app.fire("agent_settled");
	expectError(await app.call("set_vault_grant", { entry: "api", on: true }), "vault_busy_refused");
	const off = await app.call("set_vault_grant", { entry: "prod", on: false });
	assert.equal(off.ok, true);
	assert.equal(off.data.entries[0].on, false);
	assert.equal((await app.call("lock_vault")).ok, true);
});

test("the Herdr desktop feed has no vault action: none in its kinds, an inbox file for one is an unknown kind", () => {
	assert.ok(!(DESKTOP_ACTION_KINDS as readonly string[]).some((kind) => kind.includes("vault")));
	for (const kind of [...DESKTOP_VAULT_METHODS]) {
		const file = JSON.stringify({ schema: DESKTOP_ACTION_SCHEMA, id: "a-1", sessionId: "s", kind, args: { entry: "prod", on: true }, createdAt: new Date().toISOString() });
		const parsed = parseDesktopAction(file, "s", Date.now());
		assert.ok("error" in parsed && parsed.error.code === "unknown_kind", kind);
	}
});

test("the feed's send_prompt keeps /gentle:desktop in the terminal: an extension command never runs from the inbox", async () => {
	const sent: string[] = [];
	const owners = {
		sendPrompt: (text: string) => { sent.push(text); return { queued: false }; },
		questionOpen: () => false,
		commandSource: (name: string) => (name === "gentle:desktop" ? "extension" : undefined),
	} as unknown as DesktopActionOwners;
	for (const text of [
		`/gentle:desktop {"schema":"${DESKTOP_RPC_SCHEMA}","requestId":"x","method":"set_vault_grant","params":{"entry":"prod","on":true}}`,
		`  /gentle:desktop {"method":"unlock_vault"}`,
		`/gentle:desktop\t{"method":"unlock_vault"}`,
	]) {
		const outcome = await runDesktopAction({ id: "a-1", sessionId: "s", kind: "send_prompt", args: { text }, createdAt: Date.now() } as never, owners);
		assert.ok("error" in outcome && outcome.error.code === "terminal_command", text);
	}
	assert.deepEqual(sent, []);
});
