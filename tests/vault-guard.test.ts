import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createGentleAiExtension } from "../extensions/gentle-ai.ts";
import { unlockVaultBroker } from "../lib/vault-broker.ts";
import { lockVault, setVaultBroker } from "../lib/vault-state.ts";

// The vault guard (odd/tasks/engram-vault.md S5): while the vault is unlocked,
// path tools and shell words inside the vault directory are blocked, and so is
// a direct ssh/scp/sftp, in every permission mode. It is lexical and can be
// bypassed (`bash -c`, variables, interpreters); it steers a cooperating agent.

const FAKE = fileURLToPath(new URL("./fixtures/fake-engram.mjs", import.meta.url));
type Handler = (event: { toolName: string; input: unknown; toolCallId: string }, ctx: ExtensionContext) => unknown;

function toolCall(mode?: "yolo" | "super-yolo", onPrompt?: () => void) {
	const handlers: Handler[] = [];
	const pi = {
		on: (name: string, handler: Handler) => { if (name === "tool_call") handlers.push(handler); },
		events: { on() {}, emit() {} },
		registerTool() {}, registerCommand() {}, registerShortcut() {}, registerMessageRenderer() {},
	} as unknown as ExtensionAPI;
	const home = mkdtempSync(join(tmpdir(), "gentle-vault-guard-home-"));
	if (mode !== undefined) writeFileSync(join(home, "permission-mode.json"), `${JSON.stringify({ schema: "gentle-pi.permission-mode/v1", mode })}\n`);
	createGentleAiExtension({ processEnv: { GENTLE_PI_AGENTS_CHILD: "0", GENTLE_PI_CONFIG_HOME: home }, nativeReviewCli: null })(pi);
	const sessionManager = { getSessionId: () => "session-vault-guard", getBranch: () => [], getEntries: () => [] };
	const ctx = { cwd: process.cwd(), hasUI: false, sessionManager, ui: { confirm: async () => false, select: async () => { onPrompt?.(); return undefined; } } } as unknown as ExtensionContext;
	return async (toolName: string, input: unknown) => {
		for (const handler of handlers) {
			const result = await handler({ toolName, input, toolCallId: "probe" }, ctx);
			if (result !== undefined) return result as { block?: boolean; reason?: string };
		}
		return undefined;
	};
}

async function unlock(t: test.TestContext): Promise<string> {
	const root = mkdtempSync(join(tmpdir(), "gentle-vault-guard-"));
	const vaultDir = join(root, "Vault-Dir");
	mkdirSync(vaultDir);
	const log = join(root, "log.jsonl");
	const config = join(root, "config.json");
	writeFileSync(config, JSON.stringify({ log, passphrase: "p", socket: join(vaultDir, "broker.sock"), dir: vaultDir, entries: [] }));
	setVaultBroker(await unlockVaultBroker("p", { launcher: { command: process.execPath, args: [FAKE, config] } }));
	t.after(async () => { await lockVault(); rmSync(root, { recursive: true, force: true }); });
	return vaultDir;
}

const DIRECT_SSH = [
	"ssh deploy@example.org uptime",
	"scp file deploy@example.org:/tmp",
	"sftp deploy@example.org",
	"/usr/bin/ssh host",
	"ssh.exe host",
	"\"C:\\Windows\\System32\\OpenSSH\\ssh.exe\" host",
	"FOO=1 ssh host",
	"cd /tmp && ssh host ls",
	// Wrappers and shell keywords that keep command position.
	"env ssh h", "env -i FOO=1 ssh h", "env -u HOME ssh h", "command ssh h", "exec ssh h", "sudo ssh h", "sudo -u root ssh h",
	"time ssh h", "nohup ssh h", "nice ssh h", "nice -n 5 ssh h", "timeout 5 ssh h", "timeout -s KILL 5 ssh h", "xargs ssh < hosts",
	"{ ssh h; }", "if true; then ssh h; fi", "for i in 1; do ssh h; done", "if false; then :; else ssh h; fi", "! ssh h",
	"echo `ssh h`", "echo $(ssh h)", "(ssh h)", "true || ssh h", "echo x | ssh h", "\\ssh h", "'ssh' h",
	"slogin h", "SSH.EXE h",
];

// Documented bypasses: nested shells, variables, interpreters and programs
// that run ssh themselves are not recognized.
const DOCUMENTED_BYPASSES = ["bash -c 'ssh h'", "s=ssh; $s h", "python -c \"import os; os.system('ssh h')\"", "rsync -e ssh a h:b", "GIT_SSH_COMMAND=ssh git push"];

// Before this change these commands were admitted by the default harness; with
// the vault locked they still are.
for (const command of DIRECT_SSH) {
	test(`locked vault: ${command} behaves as before (admitted)`, async () => {
		assert.equal(await toolCall()("bash", { command }), undefined);
	});
}

test("locked vault: a path that would be the vault directory is admitted as before", async () => {
	const call = toolCall();
	assert.equal(await call("read", { path: join(tmpdir(), "gentle-vault-guard-x", "Vault-Dir", "vault.json") }), undefined);
	assert.equal(await call("vault_ssh", { entry: "prod", command: "uptime" }), undefined);
});

for (const mode of [undefined, "yolo", "super-yolo"] as const) {
	test(`unlocked vault (${mode ?? "default"} mode): direct ssh, scp and sftp are blocked toward vault_ssh`, async (t) => {
		await unlock(t);
		let prompts = 0;
		const call = toolCall(mode, () => { prompts += 1; });
		for (const command of DIRECT_SSH) {
			const result = await call("bash", { command });
			assert.equal(result?.block, true, command);
			assert.match(result!.reason!, /vault_ssh/, command);
			assert.match(result!.reason!, /\/gentle:vault/, command);
		}
		for (const toolName of ["bash_background", "monitor"]) assert.equal((await call(toolName, { command: "ssh host" }))?.block, true, toolName);
		assert.equal(prompts, 0);
	});
}

test("unlocked vault: words that only mention ssh are not blocked", async (t) => {
	await unlock(t);
	const call = toolCall();
	for (const command of ["echo ssh", "git commit -m \"ssh fix\"", "grep -rn ssh src", "sshd -t", "ssh-keygen -l -f k", "time make"]) assert.equal(await call("bash", { command }), undefined, command);
});

test("unlocked vault: the documented bypasses stay unrecognized", async (t) => {
	await unlock(t);
	const call = toolCall("super-yolo");
	for (const command of DOCUMENTED_BYPASSES) assert.notEqual((await call("bash", { command }))?.reason?.includes("vault_ssh"), true, command);
});

test("unlocked vault: path tools and shell words inside the vault directory are blocked", async (t) => {
	const vaultDir = await unlock(t);
	const call = toolCall("super-yolo");
	const forward = vaultDir.replace(/\\/g, "/");
	const spellings = [vaultDir, join(vaultDir, "vault.json"), `${forward}/vault.json`, `${forward.toUpperCase()}/AUDIT.LOG`];
	if (process.platform === "win32") {
		const msys = forward.replace(/^([A-Za-z]):/, (_match, drive: string) => `/${drive.toLowerCase()}`);
		spellings.push(`${msys}/vault.json`, `//?/${forward}/vault.json`, `${vaultDir.toLowerCase()}\\vault.json`);
	}
	for (const path of spellings) {
		for (const [toolName, input] of [["read", { path }], ["grep", { pattern: "x", path }], ["ls", { path }], ["find", { pattern: "*", path }], ["write", { path, content: "x" }], ["edit", { path, edits: [] }]] as const) {
			const result = await call(toolName, input);
			assert.equal(result?.block, true, `${toolName} ${path}`);
			assert.match(result!.reason!, /vault/i);
			assert.match(result!.reason!, /\/gentle:vault/);
		}
		const quoted = JSON.stringify(path);
		for (const command of [`cat ${quoted}`, `cp ${quoted} /tmp/x`, `ls --dir=${quoted}`]) {
			const result = await call("bash", { command });
			assert.equal(result?.block, true, command);
			assert.match(result!.reason!, /\/gentle:vault/);
		}
	}
	assert.equal(await call("read", { path: join(tmpdir(), "elsewhere.txt") }), undefined);
	assert.equal(await call("bash", { command: "cat src/index.ts" }), undefined);
});

test("unlocked vault: vault_ssh and vault_entries are not blocked or asked about in the default mode", async (t) => {
	await unlock(t);
	let prompts = 0;
	const call = toolCall(undefined, () => { prompts += 1; });
	assert.equal(await call("vault_ssh", { entry: "prod", command: "ssh other-host; cat ~/.ssh/config" }), undefined);
	assert.equal(await call("vault_entries", {}), undefined);
	assert.equal(prompts, 0);
});
