import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createBashToolDefinition, createLocalBashOperations } from "@earendil-works/pi-coding-agent";
import pretty from "../extensions/pi-pretty.ts";
import { setBundledInstallForTesting } from "../lib/gentle-shell-bundled.ts";
import { lockVault, unlockVault, vaultBroker } from "../lib/vault-state.ts";

// odd/tasks/engram-vault.md S6: while the vault is unlocked this process has no
// SSH_AUTH_SOCK or SSH_AGENT_PID, so every shell it starts (Pi's bash, the
// bundled pi-pretty bash, background jobs, subagents, `!` commands) has none;
// whatever locks the vault gives them back. The broker starts before the
// removal and keeps them.

const FAKE = fileURLToPath(new URL("./fixtures/fake-engram.mjs", import.meta.url));
const PROBE = "printf '%s|%s' \"${SSH_AUTH_SOCK-unset}\" \"${SSH_AGENT_PID-unset}\"";
const AGENT = "/tmp/scrub-probe.sock|4242";

function withAgentVariables(t: test.TestContext): void {
	const previous = { sock: process.env.SSH_AUTH_SOCK, pid: process.env.SSH_AGENT_PID };
	process.env.SSH_AUTH_SOCK = "/tmp/scrub-probe.sock";
	process.env.SSH_AGENT_PID = "4242";
	t.after(async () => {
		await lockVault();
		if (previous.sock === undefined) delete process.env.SSH_AUTH_SOCK; else process.env.SSH_AUTH_SOCK = previous.sock;
		if (previous.pid === undefined) delete process.env.SSH_AGENT_PID; else process.env.SSH_AGENT_PID = previous.pid;
	});
}

function fakeConfig(t: test.TestContext, overrides: Record<string, unknown> = {}): string {
	const root = mkdtempSync(join(tmpdir(), "gentle-vault-scrub-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const vaultDir = join(root, "vault");
	mkdirSync(vaultDir);
	const config = join(root, "config.json");
	writeFileSync(config, JSON.stringify({ log: join(root, "log.jsonl"), passphrase: "p", socket: join(vaultDir, "broker.sock"), dir: vaultDir, entries: [], ...overrides }));
	return config;
}

async function unlock(t: test.TestContext, overrides: Record<string, unknown> = {}): Promise<void> {
	await unlockVault("p", { launcher: { command: process.execPath, args: [FAKE, fakeConfig(t, overrides)] } });
}

// Pi's own bash tool, the default `bash` (also what the bundled pi-pretty wraps).
async function runNativeBash(): Promise<string> {
	const result = await createBashToolDefinition(process.cwd()).execute("probe", { command: PROBE }, undefined, undefined, undefined as never);
	return result.content.map((part) => ("text" in part ? part.text : "")).join("");
}

// The operations extensions/gentle-agents.ts gives bash_background and monitor.
async function runJobShell(): Promise<string> {
	let output = "";
	await createLocalBashOperations().exec(PROBE, process.cwd(), { onData: (data: Buffer) => { output += data.toString(); } });
	return output;
}

async function runPrettyBash(t: test.TestContext): Promise<string> {
	setBundledInstallForTesting({ root: process.cwd() });
	t.after(() => setBundledInstallForTesting(undefined));
	let sdk: { createBashToolDefinition(cwd: string): { execute(...args: unknown[]): Promise<{ content: { text: string }[] }> } } | undefined;
	await pretty({ on() {} }, {}, async (_api: unknown, deps: unknown) => { sdk = (deps as { sdk: typeof sdk }).sdk; }, { GENTLE_SHELL_PREFIX: process.cwd(), PI_CODING_AGENT_DIR: join(tmpdir(), "scrub-agent-home") });
	const result = await sdk!.createBashToolDefinition(process.cwd()).execute("probe", { command: PROBE }, undefined, undefined, undefined);
	return result.content.map((part) => part.text).join("");
}

test("locked vault: Pi's bash, background jobs and the bundled pi-pretty bash keep the SSH agent variables", async (t) => {
	withAgentVariables(t);
	assert.equal(await runNativeBash(), AGENT);
	assert.equal(await runJobShell(), AGENT);
	assert.match(await runPrettyBash(t), /\/tmp\/scrub-probe\.sock\|4242/);
});

test("unlocked vault: none of them gets the SSH agent variables; Lock gives them back", async (t) => {
	withAgentVariables(t);
	await unlock(t);
	assert.equal(await runNativeBash(), "unset|unset");
	assert.equal(await runJobShell(), "unset|unset");
	assert.match(await runPrettyBash(t), /unset\|unset/);
	await lockVault();
	assert.equal(await runNativeBash(), AGENT);
	assert.equal(process.env.SSH_AUTH_SOCK, "/tmp/scrub-probe.sock");
	assert.equal(process.env.SSH_AGENT_PID, "4242");
});

test("a broker that exits on its own gives the SSH agent variables back", async (t) => {
	withAgentVariables(t);
	await unlock(t, { exitOnOp: "entries" });
	await assert.rejects(vaultBroker()!.entries(), /stopped/);
	assert.equal(await runNativeBash(), AGENT);
});

test("a broken channel locks the vault and gives the SSH agent variables back", async (t) => {
	withAgentVariables(t);
	await unlock(t, { tamper: { entries: "badmac" } });
	await assert.rejects(vaultBroker()!.entries(), /failed authentication/);
	assert.equal(await runNativeBash(), AGENT);
});

test("a failed unlock leaves the SSH agent variables alone", async (t) => {
	withAgentVariables(t);
	await assert.rejects(unlockVault("wrong", { launcher: { command: process.execPath, args: [FAKE, fakeConfig(t)] } }), /wrong passphrase/);
	assert.equal(await runNativeBash(), AGENT);
});

test("Lock does not overwrite an SSH agent variable set again while unlocked", async (t) => {
	withAgentVariables(t);
	await unlock(t);
	process.env.SSH_AUTH_SOCK = "/tmp/set-meanwhile.sock";
	await lockVault();
	assert.equal(process.env.SSH_AUTH_SOCK, "/tmp/set-meanwhile.sock");
	assert.equal(process.env.SSH_AGENT_PID, "4242");
});
