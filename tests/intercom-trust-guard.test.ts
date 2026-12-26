import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { __testing } from "../extensions/gentle-ai.ts";

// S36: only the person grants trust. The agent's shell never runs `gentle-shell intercom trust`, whatever the
// permission mode or a standing "always allow" would otherwise let through, and nobody is asked for a yes.

const { classifyGuardedCommand, confirmCommand } = __testing as unknown as {
	classifyGuardedCommand(command: string, config: object): string;
	confirmCommand(command: string, ctx: unknown, events: unknown, lifecycle: unknown, yolo?: boolean, autoGate?: () => Promise<undefined>, superYolo?: boolean): Promise<{ block: true; reason: string } | undefined>;
};
const REASON = "Only the user can trust a linked machine: ask them to run `gentle-shell intercom trust <name>` in their own terminal, or to turn it on in the app.";
const FORMS = [
	"gentle-shell intercom trust tars",
	"gentle-shell 'intercom' trust tars --json",
	"gentle-shell \"intercom\" \"trust\" tars",
	"\"/opt/x/bin/gentle-shell\" intercom trust tars",
	"node /x/bin/gentle-shell.mjs intercom trust tars",
	"npx gentle-shell@latest intercom trust tars",
	"gentle-shell \\\n  intercom \\\n trust tars",
	"GENTLE_PI_AGENT_HOME=/tmp/x gentle-shell intercom trust tars",
	"env -u X gentle-shell intercom trust tars",
	"cd /tmp && gentle-shell intercom trust tars; true",
	"sh -c 'gentle-shell intercom trust tars'",
	"bash -lc \"gentle-shell intercom trust tars\"",
	"gentle-shell --home /tmp/x intercom trust tars",
	"gentle-shell --home=/tmp/x --isolated intercom trust tars",
	"gentle-shell --home \"/tmp/my home\" --package-root '/x y' 'intercom' trust tars",
	"sh -c 'gentle-shell --link intercom trust tars'",
];

test("the agent's shell is refused `intercom trust` in every permission mode, and nobody is asked", async (t) => {
	const home = mkdtempSync(join(tmpdir(), "gi-guard-"));
	const saved = process.env.GENTLE_PI_CONFIG_HOME;
	process.env.GENTLE_PI_CONFIG_HOME = home;
	t.after(() => { if (saved === undefined) delete process.env.GENTLE_PI_CONFIG_HOME; else process.env.GENTLE_PI_CONFIG_HOME = saved; rmSync(home, { recursive: true, force: true }); });
	let asked = 0;
	const ctx = { cwd: home, sessionManager: {}, hasUI: true, ui: { select: async () => { asked += 1; return "Allow once"; }, confirm: async () => { asked += 1; return true; }, notify() {} } };
	const lifecycle = { begin() {}, settle() {} }, events = { emit() {} };
	const allow = async () => undefined;
	const modes: Record<string, [boolean, (() => Promise<undefined>) | undefined, boolean]> = {
		normal: [false, undefined, false], auto: [false, allow, false], yolo: [true, undefined, false], "super-yolo": [false, undefined, true],
	};
	for (const [mode, [yolo, gate, superYolo]] of Object.entries(modes)) for (const command of FORMS) {
		assert.deepEqual(await confirmCommand(command, ctx, events, lifecycle, yolo, gate, superYolo), { block: true, reason: REASON }, `${mode}: ${command}`);
	}
	assert.equal(asked, 0);
	for (const autonomousMode of [true, false]) assert.equal(classifyGuardedCommand(FORMS[0]!, { autonomousMode, guardedCommands: { intercomCredential: "allow" } }), "block", "a standing always-allow for intercom commands does not cover it");
});

test("untrust asks like revoke, reading stays free, and prose about trust is not the command", () => {
	const config = { autonomousMode: false, guardedCommands: {} };
	for (const command of ["gentle-shell intercom untrust tars", "gentle-shell intercom revoke tars", "gentle-shell intercom link tars h:1 --token - --fingerprint x"]) assert.equal(classifyGuardedCommand(command, config), "confirm", command);
	for (const command of ["gentle-shell intercom devices", "gentle-shell intercom peers --json", "gentle-shell --home x intercom devices", "gentle-shell --home x; echo intercom trust", "echo 'gentle-shell intercom trust tars'"]) assert.equal(classifyGuardedCommand(command, config), "not-guarded", command);
});

test("the trust pattern stays fast on long hostile commands", { timeout: 5_000 }, () => {
	const config = { autonomousMode: false, guardedCommands: {} };
	for (const tail of [" -a".repeat(5_000), " -a \\\n\n".repeat(5_000), ' -a "b -c "d'.repeat(5_000), " -a \\x\\\n".repeat(5_000)]) assert.equal(classifyGuardedCommand(`gentle-shell${tail}`, config), "not-guarded");
});
