import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createGentleAiExtension } from "../extensions/gentle-ai.ts";
import { unlockVaultBroker } from "../lib/vault-broker.ts";
import { engramVaultDirectory, lockVault, setVaultBroker } from "../lib/vault-state.ts";

// The vault guard (odd/tasks/engram-vault.md S5): whenever an Engram vault
// exists (locked or unlocked), path tools and shell words inside the vault
// directory are blocked, and so is a direct ssh/scp/sftp/slogin, in every
// permission mode. With no vault nothing changes. It is lexical and can be
// bypassed (`bash -c`, variables, interpreters); it steers a cooperating agent.
//
// Every harness points ENGRAM_DATA_DIR at its own temporary directory, so a
// real ~/.engram/vault on the machine running the tests changes nothing.

const FAKE = fileURLToPath(new URL("./fixtures/fake-engram.mjs", import.meta.url));
type Handler = (event: { toolName: string; input: unknown; toolCallId: string }, ctx: ExtensionContext) => unknown;

function toolCall(t: test.TestContext, mode?: "yolo" | "super-yolo", onPrompt?: () => void, dataDir?: string) {
	// Each harness gets its own empty Engram data directory unless a test passes one.
	const engramDataDir = dataDir ?? mkdtempSync(join(tmpdir(), "gentle-vault-guard-data-"));
	const handlers: Handler[] = [];
	const pi = {
		on: (name: string, handler: Handler) => { if (name === "tool_call") handlers.push(handler); },
		events: { on() {}, emit() {} },
		registerTool() {}, registerCommand() {}, registerShortcut() {}, registerMessageRenderer() {},
	} as unknown as ExtensionAPI;
	const home = mkdtempSync(join(tmpdir(), "gentle-vault-guard-home-"));
	t.after(() => {
		rmSync(home, { recursive: true, force: true });
		if (dataDir === undefined) rmSync(engramDataDir, { recursive: true, force: true });
	});
	if (mode !== undefined) writeFileSync(join(home, "permission-mode.json"), `${JSON.stringify({ schema: "gentle-pi.permission-mode/v1", mode })}\n`);
	createGentleAiExtension({ processEnv: { GENTLE_PI_AGENTS_CHILD: "0", GENTLE_PI_CONFIG_HOME: home, ENGRAM_DATA_DIR: engramDataDir }, nativeReviewCli: null })(pi);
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

// Before this change these commands were admitted by the default harness;
// with no vault (no vault.json in the Engram data directory) they still are.
for (const command of DIRECT_SSH) {
	test(`no vault: ${command} behaves as before (admitted)`, async (t) => {
		assert.equal(await toolCall(t)("bash", { command }), undefined);
	});
}

test("no vault: a path that would be the vault directory is admitted as before", async (t) => {
	const call = toolCall(t);
	assert.equal(await call("read", { path: join(tmpdir(), "gentle-vault-guard-x", "Vault-Dir", "vault.json") }), undefined);
	assert.equal(await call("vault_ssh", { entry: "prod", command: "uptime" }), undefined);
});

for (const mode of [undefined, "yolo", "super-yolo"] as const) {
	test(`unlocked vault (${mode ?? "default"} mode): direct ssh, scp and sftp are blocked toward vault_ssh`, async (t) => {
		await unlock(t);
		let prompts = 0;
		const call = toolCall(t, mode, () => { prompts += 1; });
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
	const call = toolCall(t);
	for (const command of ["echo ssh", "git commit -m \"ssh fix\"", "grep -rn ssh src", "sshd -t", "ssh-keygen -l -f k", "time make"]) assert.equal(await call("bash", { command }), undefined, command);
});

test("unlocked vault: the documented bypasses stay unrecognized", async (t) => {
	await unlock(t);
	const call = toolCall(t, "super-yolo");
	for (const command of DOCUMENTED_BYPASSES) assert.notEqual((await call("bash", { command }))?.reason?.includes("vault_ssh"), true, command);
});

test("unlocked vault: path tools and shell words inside the vault directory are blocked", async (t) => {
	const vaultDir = await unlock(t);
	const call = toolCall(t, "super-yolo");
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

test("unlocked vault: vault_ssh, vault_http and vault_entries are not blocked or asked about in the default mode", async (t) => {
	await unlock(t);
	let prompts = 0;
	const call = toolCall(t, undefined, () => { prompts += 1; });
	assert.equal(await call("vault_ssh", { entry: "prod", command: "ssh other-host; cat ~/.ssh/config" }), undefined);
	assert.equal(await call("vault_entries", {}), undefined);
	assert.equal(await call("vault_http", { entry: "api", url: "https://api.example.org/", method: "POST", body: "ssh other-host" }), undefined);
	assert.equal(prompts, 0);
});

/** An Engram data directory whose vault exists (vault.json present) and is locked. */
function lockedVault(t: test.TestContext): { dataDir: string; vaultDir: string } {
	const dataDir = mkdtempSync(join(tmpdir(), "gentle-vault-guard-locked-"));
	t.after(() => rmSync(dataDir, { recursive: true, force: true }));
	const vaultDir = join(dataDir, "vault");
	mkdirSync(vaultDir);
	writeFileSync(join(vaultDir, "vault.json"), "{}");
	return { dataDir, vaultDir };
}

for (const mode of [undefined, "yolo", "super-yolo"] as const) {
	test(`locked vault that exists (${mode ?? "default"} mode): direct ssh, scp, sftp and slogin are blocked with the locked reason`, async (t) => {
		const { dataDir } = lockedVault(t);
		let prompts = 0;
		const call = toolCall(t, mode, () => { prompts += 1; }, dataDir);
		for (const command of ["ssh user@host uptime", "scp f host:/tmp", "sftp host", "slogin host", "env FOO=1 ssh host", "sudo ssh host"]) {
			const result = await call("bash", { command });
			assert.equal(result?.block, true, command);
			assert.match(result!.reason!, /vault is locked/, command);
			assert.match(result!.reason!, /\/gentle:vault/, command);
			assert.match(result!.reason!, /vault_ssh/, command);
			assert.match(result!.reason!, /do not ask the user for credentials/, command);
		}
		assert.equal(prompts, 0);
	});
}

test("locked vault that exists: the vault directory is blocked for path tools and shell commands", async (t) => {
	const { dataDir, vaultDir } = lockedVault(t);
	const call = toolCall(t, "super-yolo", undefined, dataDir);
	const file = join(vaultDir, "vault.json");
	for (const result of [await call("read", { path: file }), await call("bash", { command: `cat ${JSON.stringify(file)}` })]) {
		assert.equal(result?.block, true);
		assert.match(result!.reason!, /Engram vault directory/);
	}
	assert.equal(await call("bash", { command: "echo ssh" }), undefined);
});

test("a vault directory without vault.json is no vault: nothing is blocked", async (t) => {
	const dataDir = mkdtempSync(join(tmpdir(), "gentle-vault-guard-empty-"));
	t.after(() => rmSync(dataDir, { recursive: true, force: true }));
	mkdirSync(join(dataDir, "vault"));
	const call = toolCall(t, undefined, undefined, dataDir);
	assert.equal(await call("bash", { command: "ssh host uptime" }), undefined);
	assert.equal(await call("read", { path: join(dataDir, "vault", "other.json") }), undefined);
});

test("the vault directory follows Engram's rule: ENGRAM_DATA_DIR when not blank, else <home>/.engram", () => {
	const home = join(tmpdir(), "some-home");
	const homeKey = process.platform === "win32" ? "USERPROFILE" : "HOME";
	assert.equal(engramVaultDirectory({ ENGRAM_DATA_DIR: join(tmpdir(), "data"), [homeKey]: home }), join(tmpdir(), "data", "vault"));
	assert.equal(engramVaultDirectory({ ENGRAM_DATA_DIR: "  ", [homeKey]: home }), join(home, ".engram", "vault"));
	assert.equal(engramVaultDirectory({ [homeKey]: home }), join(home, ".engram", "vault"));
	assert.equal(engramVaultDirectory({}), undefined, "no home directory, no vault");
});
