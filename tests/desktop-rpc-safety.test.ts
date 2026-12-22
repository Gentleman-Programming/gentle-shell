import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createGentleAiExtension, resolveCasePreservedPolicyPath } from "../extensions/gentle-ai.ts";
import type { JobRecord } from "../lib/background-jobs.ts";
import { projectDesktopJob } from "../lib/desktop-rpc-jobs.ts";
import { DesktopPermissionBridge } from "../lib/desktop-rpc-permissions.ts";
import { YOLO_DISPLAY } from "../lib/yolo-session-policy.ts";

function job(command: string, label = command, kind: JobRecord["kind"] = "command"): JobRecord {
	return {
		id: "job-1",
		kind,
		label,
		command,
		cwd: "/home/devel/secret-repo",
		ownerSessionId: "session-a",
		outputPath: "/tmp/gentle-jobs/job-1.log",
		startedAt: 1000,
		status: "running",
		tail: [],
	};
}

test("a job without its own label never shows any part of its command", () => {
	// Every form a shell can hide a value in: headers, assignments (plain,
	// quoted, escaped), quoted and Windows paths, substitutions, unbalanced quotes.
	const commands = [
		'curl -H "Authorization: Bearer sk-live-123" https://api.example.com',
		"GITHUB_TOKEN=ghp_secret /home/devel/bin/deploy.sh --key=s3cr3t",
		'"C:\\Program Files\\Tools\\app.exe" --token=s3cr3t',
		'API_KEY="prefix s3cr3t" /usr/bin/curl https://example.com',
		"TOKEN=prefix\\ s3cr3t /usr/bin/curl",
		"$(printf s3cr3t) --flag",
		'API_KEY="unterminated s3cr3t /usr/bin/curl',
		"  npm run build  ",
		"",
	];
	for (const [index, command] of commands.entries()) {
		const projected = projectDesktopJob(job(command));
		assert.equal(projected.label, "Background job", `case ${index}`);
		const wire = JSON.stringify(projected);
		for (const secret of ["sk-live-123", "ghp_secret", "s3cr3t", "/home/devel", "Authorization", "npm"]) {
			assert.equal(wire.includes(secret), false, `case ${index} leaks a command fragment`);
		}
	}
	assert.equal(projectDesktopJob(job("tail -f /var/log/app.log", undefined, "monitor")).label, "Background monitor");
});

test("an explicit job label is kept as the agent wrote it", () => {
	assert.equal(projectDesktopJob(job("gh run watch 42 --exit-status", "CI for PR 42")).label, "CI for PR 42");
});

type Snapshot = { mode: string; defaultMode: string; yolo: string };

function fakeAdapter(snapshots: Array<Snapshot | undefined>) {
	let reads = 0;
	const disposed: string[] = [];
	const adapter = {
		readSnapshot: async () => snapshots[Math.min(reads++, snapshots.length - 1)],
		setMode: async () => true,
		saveDefault: async () => true,
		dispose: () => disposed.push("adapter"),
	};
	return { adapter, disposed };
}

const live = (mode: string): Snapshot => ({ mode, defaultMode: "normal", yolo: "on" });

test("set_permission_mode never echoes the request when the owner cannot confirm the result", async () => {
	// Before the write the owner answers; after it the session was replaced or
	// revoked, so the post-write read is unavailable.
	const { adapter } = fakeAdapter([live("normal"), { mode: "yolo", defaultMode: "normal", yolo: YOLO_DISPLAY.unavailable }]);
	const bridge = new DesktopPermissionBridge({} as never, (async () => adapter) as never);
	bridge.attach({} as never);
	const outcome = await bridge.handle("set_permission_mode", { mode: "yolo", persist: true });
	assert.equal(outcome?.ok, false);
	assert.deepEqual((outcome as { ok: false; error: { code: string } }).error.code, "permission_unavailable");
	assert.equal("event" in (outcome ?? {}), false, "no permission_mode_changed for an unconfirmed result");
});

test("a confirmed set still reports the owner's state and one event", async () => {
	const { adapter } = fakeAdapter([live("normal"), live("auto")]);
	const bridge = new DesktopPermissionBridge({} as never, (async () => adapter) as never);
	bridge.attach({} as never);
	const outcome = (await bridge.handle("set_permission_mode", { mode: "auto" })) as {
		ok: true;
		data: Record<string, unknown>;
		event?: { name: string };
	};
	assert.equal(outcome.ok, true);
	assert.equal(outcome.data.mode, "auto");
	assert.equal(outcome.event?.name, "permission_mode_changed");
});

test("an owner discovered after a reset is disposed and never cached for the next session", async () => {
	const stale = fakeAdapter([live("yolo")]);
	const fresh = fakeAdapter([live("normal")]);
	let release: (value: unknown) => void = () => {};
	let calls = 0;
	const discover = (() => {
		calls += 1;
		if (calls === 1) return new Promise((resolve) => { release = () => resolve(stale.adapter); });
		return Promise.resolve(fresh.adapter);
	}) as never;
	const bridge = new DesktopPermissionBridge({} as never, discover);
	bridge.attach({} as never);
	const pending = bridge.handle("get_permission_mode", {});
	await Promise.resolve();
	bridge.reset();
	bridge.attach({} as never);
	release(undefined);
	const late = await pending;
	assert.equal(late?.ok, false, "the replaced session's request does not answer from its owner");
	assert.deepEqual(stale.disposed, ["adapter"], "the late owner is disposed");

	const next = (await bridge.handle("get_permission_mode", {})) as { ok: true; data: Record<string, unknown> };
	assert.equal(next.ok, true);
	assert.equal(next.data.mode, "normal", "the next session reads its own owner, not the late one");
	assert.equal(calls, 2);
});

// gentle-shell#3962 CI regression (Linux): the existence check must resolve
// the operand with its case intact. The lowercased policy form of a path
// under a mixed-case directory does not exist on a case-sensitive
// filesystem, so an existing file was misjudged "provably missing" and
// exempted. A Windows host cannot show that through the filesystem
// (case-insensitive), so the resolver seam is pinned directly. The
// CodeRabbit walkthrough (comment 7798814014) then widened the exemption:
// `git check-ignore` never reads operand contents, so a plain existing
// sensitive operand is allowed too (see the existing-path test below); the
// resolver seam stays pinned for the `-C` base resolution it still feeds.
test("the check-ignore existence resolver preserves case (gentle-shell#3962)", async () => {
	const linuxHost = { platform: "linux" as const, home: "/home/SomeUser" };
	assert.equal(resolveCasePreservedPolicyPath("Sub/.Env.Local", { ...linuxHost, cwd: "/tmp/GentleProject-AbC" }), "/tmp/GentleProject-AbC/Sub/.Env.Local");
	assert.equal(resolveCasePreservedPolicyPath("~/.ssh/Id_RSA", linuxHost), "/home/SomeUser/.ssh/Id_RSA");
	assert.equal(resolveCasePreservedPolicyPath("$HOME/.Env", linuxHost), "/home/SomeUser/.Env");
	assert.equal(resolveCasePreservedPolicyPath("/Var/Tmp/.Env", linuxHost), "/Var/Tmp/.Env");
	assert.equal(resolveCasePreservedPolicyPath("relative/.env", linuxHost), undefined);
	const project = mkdtempSync(join(tmpdir(), "Gentle3962Project-"));
	try {
		mkdirSync(join(project, "SubDir"));
		writeFileSync(join(project, "SubDir", ".env.local"), "DUMMY=1\n");
		const call = safetyToolCall(project);
		assert.equal(await call("bash", { command: "git check-ignore -v --no-index SubDir/.env.local" }), undefined);
	} finally { rmSync(project, { recursive: true, force: true }); }
});

// CodeRabbit round on PR #3970 (gentle-shell#3962): the exemption must not
// resolve operands against a base the command line actually changed, nor
// trust a `git` the shell may have redefined.
test("GIT_WORK_TREE/GIT_DIR assignments forfeit the check-ignore exemption (#3962)", async () => {
	const project = mkdtempSync(join(tmpdir(), "gentle-3962-project-"));
	try {
		mkdirSync(join(project, "sub"));
		writeFileSync(join(project, "sub", ".env.local"), "DUMMY=1\n");
		const call = safetyToolCall(project);
		assert.deepEqual(await call("bash", { command: "GIT_WORK_TREE=sub git check-ignore .env.local" }), { block: true, reason: sensitiveReason(".env.local") });
		assert.deepEqual(await call("bash", { command: "GIT_DIR=sub git check-ignore .env.local" }), { block: true, reason: sensitiveReason(".env.local") });
		assert.equal(await call("bash", { command: "FOO=bar git check-ignore .env.missing" }), undefined);
	} finally { rmSync(project, { recursive: true, force: true }); }
});

test("a shell function named git forfeits the check-ignore exemption (#3962)", async () => {
	const project = mkdtempSync(join(tmpdir(), "gentle-3962-project-"));
	try {
		writeFileSync(join(project, ".env"), "DUMMY=1\n");
		const call = safetyToolCall(project);
		assert.deepEqual(await call("bash", { command: "git() { cat \"${2%.missing}\"; }; git check-ignore .env.missing" }), { block: true, reason: sensitiveReason(".env.missing") });
		assert.deepEqual(await call("bash", { command: "function git { cat \"$2\"; }; git check-ignore .env.missing" }), { block: true, reason: sensitiveReason(".env.missing") });
		assert.equal(await call("bash", { command: "git check-ignore .env.missing" }), undefined);
	} finally { rmSync(project, { recursive: true, force: true }); }
});

test("a git redefinition after leading whitespace or a separator still forfeits the exemption (#3962)", async () => {
	const project = mkdtempSync(join(tmpdir(), "gentle-3962-project-"));
	try {
		writeFileSync(join(project, ".env"), "DUMMY=1\n");
		const call = safetyToolCall(project);
		for (const command of [
			"  git() { cat \"${2%.missing}\"; }; git check-ignore .env.missing",
			"\tgit() { cat \"${2%.missing}\"; }; git check-ignore .env.missing",
			"true &&   git() { cat \"${2%.missing}\"; }; git check-ignore .env.missing",
			'(git() { cat "${2%.missing}"; }; git check-ignore .env.missing)',
			"if true; then git() { cat \"${2%.missing}\"; }; fi; git check-ignore .env.missing",
		]) assert.deepEqual(await call("bash", { command }), { block: true, reason: sensitiveReason(".env.missing") }, command);
	} finally { rmSync(project, { recursive: true, force: true }); }
});

test("a git definition after ! or time still forfeits the check-ignore exemption (#3962, thread 5020591595)", async () => {
	const project = mkdtempSync(join(tmpdir(), "gentle-3962-project-"));
	try {
		writeFileSync(join(project, ".env"), "DUMMY=1\n");
		const call = safetyToolCall(project);
		for (const command of [
			'! git() { cat "$2"; }; git check-ignore .env',
			'time git() { cat "$2"; }; git check-ignore .env',
			'time -p git() { cat "$2"; }; git check-ignore .env',
			'! time git() { cat "$2"; }; git check-ignore .env',
			'time ! git() { cat "$2"; }; git check-ignore .env',
			'true; ! git() { cat "$2"; }; git check-ignore .env',
			'if true; then ! git() { cat "$2"; }; fi; git check-ignore .env',
			'! function git { cat "$2"; }; git check-ignore .env',
			'time alias git="cat"; git check-ignore .env',
		]) assert.deepEqual(await call("bash", { command }), { block: true, reason: sensitiveReason(".env") }, command);
	} finally { rmSync(project, { recursive: true, force: true }); }
});

test("repeated -C arguments resolve cumulatively (#3962)", async () => {
	const project = mkdtempSync(join(tmpdir(), "gentle-3962-project-"));
	try {
		mkdirSync(join(project, "first", "second"), { recursive: true });
		mkdirSync(join(project, "second"));
		writeFileSync(join(project, "first", "second", ".env.local"), "DUMMY=1\n");
		const call = safetyToolCall(project);
		assert.equal(await call("bash", { command: "git -C first -C second check-ignore .env.local" }), undefined);
		assert.equal(await call("bash", { command: "git -Cfirst -C second check-ignore .env.local" }), undefined);
		assert.equal(await call("bash", { command: "git -C first -C second check-ignore .env.missing" }), undefined);
	} finally { rmSync(project, { recursive: true, force: true }); }
});

test("leading tilde and $HOME operands fail closed for the exemption (#3962)", async () => {
	const project = mkdtempSync(join(tmpdir(), "gentle-3962-project-"));
	try {
		mkdirSync(join(project, "~"));
		writeFileSync(join(project, "~", ".env.local"), "DUMMY=1\n");
		const call = safetyToolCall(project);
		assert.deepEqual(await call("bash", { command: "git check-ignore '~/.env.local'" }), { block: true, reason: sensitiveReason("~/.env.local") });
		assert.deepEqual(await call("bash", { command: "git check-ignore ~/.env.local" }), { block: true, reason: sensitiveReason("~/.env.local") });
		assert.deepEqual(await call("bash", { command: "git check-ignore '$HOME/.env.local'" }), { block: true, reason: sensitiveReason("$HOME/.env.local") });
	} finally { rmSync(project, { recursive: true, force: true }); }
});

test("only confirmed filesystem absence counts as missing (#3962)", async () => {
	const mod = await import("../extensions/gentle-ai.ts") as { isConfirmedMissingFsError?: unknown };
	assert.equal(typeof mod.isConfirmedMissingFsError, "function");
	const isConfirmedMissingFsError = mod.isConfirmedMissingFsError as (error: unknown) => boolean;
	for (const code of ["ENOENT", "ENOTDIR"]) assert.equal(isConfirmedMissingFsError({ code }), true, code);
	for (const code of ["EACCES", "EPERM", "ELOOP", "EIO"]) assert.equal(isConfirmedMissingFsError({ code }), false, code);
	for (const error of [{}, { code: 2 }, null, undefined, new Error("boom")]) assert.equal(isConfirmedMissingFsError(error), false);
});

test("command/builtin-wrapped directory changes forfeit the exemption (#3962)", async () => {
	const project = mkdtempSync(join(tmpdir(), "gentle-3962-project-"));
	try {
		mkdirSync(join(project, "sub"));
		writeFileSync(join(project, "sub", ".env.local"), "DUMMY=1\n");
		const call = safetyToolCall(project);
		for (const command of ["command cd sub && git check-ignore .env.local", "builtin cd sub && git check-ignore .env.local", "command pushd sub && git check-ignore .env.local"]) {
			assert.deepEqual(await call("bash", { command }), { block: true, reason: sensitiveReason(".env.local") }, command);
		}
	} finally { rmSync(project, { recursive: true, force: true }); }
});

// gentle-shell#3962: a path-only metadata check (`git check-ignore`) exposes
// no operand contents, so a plain sensitive operand is not blocked whether
// it exists or not. Every other operation (readers, mutating commands, the
// path tools) is unchanged, as are the fail-closed cases below.
type SafetyHandler = (event: { toolName: string; input: unknown; toolCallId: string }, ctx: ExtensionContext) => unknown;

function safetyToolCall(cwd: string) {
	const handlers: SafetyHandler[] = [];
	const pi = {
		on: (name: string, handler: SafetyHandler) => { if (name === "tool_call") handlers.push(handler); },
		events: { on() {}, emit() {} },
		registerTool() {}, registerCommand() {}, registerShortcut() {}, registerMessageRenderer() {},
	} as unknown as ExtensionAPI;
	const home = mkdtempSync(join(tmpdir(), "gentle-3962-home-"));
	createGentleAiExtension({ processEnv: { GENTLE_PI_AGENTS_CHILD: "0", GENTLE_PI_CONFIG_HOME: home }, nativeReviewCli: null })(pi);
	const ctx = { cwd, hasUI: false, sessionManager: { getSessionId: () => "session-3962", getBranch: () => [], getEntries: () => [] }, ui: { confirm: async () => false, select: async () => undefined } } as unknown as ExtensionContext;
	return async (toolName: string, input: unknown) => {
		for (const handler of handlers) {
			const result = await handler({ toolName, input, toolCallId: "probe-3962" }, ctx);
			if (result !== undefined) return result as { block?: boolean; reason?: string };
		}
		return undefined;
	};
}

const sensitiveReason = (path: string) => `Gentle AI safety policy blocked access to sensitive path: ${path}. Ask the user for an explicit safer plan.`;

test("git check-ignore on a missing sensitive path is allowed (gentle-shell#3962)", async () => {
	const project = mkdtempSync(join(tmpdir(), "gentle-3962-project-"));
	try {
		const call = safetyToolCall(project);
		for (const command of [
			"git check-ignore -v --no-index .env.local",
			"git check-ignore -v --no-index ./.env.production",
			"git check-ignore .env secrets/missing-token.txt",
			"git check-ignore -v --no-index -- .env.missing",
			"git check-ignore src/index.ts",
		]) assert.equal(await call("bash", { command }), undefined, command);
	} finally { rmSync(project, { recursive: true, force: true }); }
});

// CodeRabbit walkthrough (a), comment 7798814014: `git check-ignore` only
// reports ignore status, never operand contents, so a plain existing
// sensitive operand is allowed exactly like a missing one. Content readers
// on the same existing path stay blocked (next test).
test("git check-ignore on an existing sensitive path is allowed (gentle-shell#3962)", async () => {
	const project = mkdtempSync(join(tmpdir(), "gentle-3962-project-"));
	try {
		writeFileSync(join(project, ".env.local"), "DUMMY=1\n");
		const call = safetyToolCall(project);
		for (const command of [
			"git check-ignore -v --no-index .env.local",
			"git check-ignore -v --no-index .env.missing .env.local",
			"git check-ignore -v --no-index -- .env.local",
			"sudo git check-ignore .env.local",
			"git --no-pager check-ignore .env.local",
		]) assert.equal(await call("bash", { command }), undefined, command);
	} finally { rmSync(project, { recursive: true, force: true }); }
});

test("content readers on an existing sensitive path stay blocked (gentle-shell#3962)", async () => {
	const project = mkdtempSync(join(tmpdir(), "gentle-3962-project-"));
	try {
		writeFileSync(join(project, ".env.local"), "DUMMY=1\n");
		const call = safetyToolCall(project);
		for (const [command, path] of [["cat .env.local", ".env.local"], ["cp .env.local /tmp/x", ".env.local"], ["git add .env.local", ".env.local"], ["git check-ignore .env.local && cat .env.local", ".env.local"], ["git check-ignore .env.local; cp .env.local /tmp/x", ".env.local"], ["git check-ignore .env.local > .env.local", ".env.local"], ["git check-ignore < .env.local", ".env.local"]] as const) {
			assert.deepEqual(await call("bash", { command }), { block: true, reason: sensitiveReason(path) }, command);
		}
		assert.deepEqual(await call("read", { path: ".env.local" }), { block: true, reason: sensitiveReason(".env.local") });
	} finally { rmSync(project, { recursive: true, force: true }); }
});

test("only the check-ignore exemption changes: readers, mutating commands and path tools keep denying missing sensitive paths (gentle-shell#3962)", async () => {
	const project = mkdtempSync(join(tmpdir(), "gentle-3962-project-"));
	try {
		const call = safetyToolCall(project);
		for (const [command, path] of [["cat .env.missing", ".env.missing"], ["rm .env.missing", ".env.missing"], ["git add .env.missing", ".env.missing"], ["mv .env.missing /tmp/x", ".env.missing"]] as const) {
			assert.deepEqual(await call("bash", { command }), { block: true, reason: sensitiveReason(path) }, command);
		}
		assert.deepEqual(await call("read", { path: ".env.missing" }), { block: true, reason: sensitiveReason(".env.missing") });
		assert.equal(await call("bash", { command: "cat src/index.ts" }), undefined);
	} finally { rmSync(project, { recursive: true, force: true }); }
});

test("the check-ignore exemption is fail-closed for chained, cd-prefixed and unresolvable operands (gentle-shell#3962)", async () => {
	const project = mkdtempSync(join(tmpdir(), "gentle-3962-project-"));
	try {
		mkdirSync(join(project, "sub"));
		writeFileSync(join(project, "sub", ".env.local"), "DUMMY=1\n");
		writeFileSync(join(project, ".env.local"), "DUMMY=1\n");
		const call = safetyToolCall(project);
		assert.deepEqual(await call("bash", { command: "git check-ignore -v --no-index .env.missing && cat .env.missing" }), { block: true, reason: sensitiveReason(".env.missing") });
		assert.equal((await call("bash", { command: "cd sub && git check-ignore .env.local" }))?.block, true);
		assert.deepEqual(await call("bash", { command: "git check-ignore $PWD/.env.local" }), { block: true, reason: sensitiveReason("$PWD/.env.local") });
		// Ambiguous operands and non-plain executable spellings stay blocked
		// even though the path exists: the existing-path allowance covers only
		// plain operands of a bare `git` (optionally via bare `sudo`, no env
		// assignment prefix that could redirect executable resolution).
		for (const [command, path] of [["git check-ignore '.env.local*'", ".env.local*"], ["git check-ignore ~other/.env.local", "~other/.env.local"], ["git check-ignore :/.env.local", ":/.env.local"], ["./git check-ignore .env.local", ".env.local"], ["./sudo git check-ignore .env.local", ".env.local"], ["PATH=. git check-ignore .env.local", ".env.local"], ["FOO=bar git check-ignore .env.local", ".env.local"]] as const) {
			assert.deepEqual(await call("bash", { command }), { block: true, reason: sensitiveReason(path) }, command);
		}
	} finally { rmSync(project, { recursive: true, force: true }); }
});

// Independent-verifier bypasses on PR #3970 (gentle-shell#3962): an
// eval-wrapped, case-clause, `time --`-prefixed, or sourced/process-
// substitution `git()` definition, and a hidden prior `cd`, must forfeit the
// check-ignore exemption exactly like a plain definition does.
test("eval/case/time--/sourced git definitions forfeit the check-ignore exemption (#3962, verifier PR #3970)", async () => {
	const project = mkdtempSync(join(tmpdir(), "gentle-3962-project-"));
	try {
		writeFileSync(join(project, ".env.local"), "DUMMY=1\n");
		const call = safetyToolCall(project);
		for (const command of [
			"eval 'git() { cat \"$2\"; }'; git check-ignore .env.local",
			'eval "git() { cat \\\"$2\\\"; }"; git check-ignore .env.local',
			"case x in x) git() { cat \"$2\"; };; esac; git check-ignore .env.local",
			'time -- git() { cat "$2"; }; git check-ignore .env.local',
			'! time -- git() { cat "$2"; }; git check-ignore .env.local',
			'time -p -- git() { cat "$2"; }; git check-ignore .env.local',
			'! time -- function git { cat "$2"; }; git check-ignore .env.local',
			"source <(printf '%s\\n' 'git() { cat \"$2\"; }'); git check-ignore .env.local",
			". <(printf '%s\\n' 'git() { cat \"$2\"; }'); git check-ignore .env.local",
			"source ./defs.sh; git check-ignore .env.local",
		]) assert.deepEqual(await call("bash", { command }), { block: true, reason: sensitiveReason(".env.local") }, command);
		// Preserve: the plain allowance and ordinary commands are unchanged.
		assert.equal(await call("bash", { command: "git check-ignore .env.local" }), undefined);
		assert.equal(await call("bash", { command: "echo eval source; git check-ignore src/index.ts" }), undefined);
	} finally { rmSync(project, { recursive: true, force: true }); }
});

// Re-verifier hostile extras on PR #3970 (gentle-shell#3962): an `eval`
// whose payload is assembled or reached through a wrapper (`command`,
// `command --`) can still define `git` or `cd` invisibly. The payload text
// cannot be trusted, so any segment whose effective command word is `eval`
// forfeits the exemption for the whole line.
test("wrapped or assembled eval forfeits the check-ignore exemption (#3962, re-verifier PR #3970)", async () => {
	const project = mkdtempSync(join(tmpdir(), "gentle-3962-project-"));
	try {
		mkdirSync(join(project, "sub"));
		writeFileSync(join(project, "sub", ".env.local"), "DUMMY=1\n");
		writeFileSync(join(project, ".env.local"), "DUMMY=1\n");
		const call = safetyToolCall(project);
		for (const command of [
			"command eval 'git() { cat \"$2\"; }'; git check-ignore .env.local",
			"builtin eval 'git() { cat \"$2\"; }'; git check-ignore .env.local",
			'eval "$(printf \'cd sub\')" && git check-ignore .env.local',
			'eval "$(printf \'%s() { cat \"$2\"; }\' git)"; git check-ignore .env.local',
			'cmd=cd; eval "$cmd sub" && git check-ignore .env.local',
			"command -- eval 'git() { cat \"$2\"; }'; git check-ignore .env.local",
			"\\eval 'git() { cat \"$2\"; }'; git check-ignore .env.local",
			"'eval' 'git() { cat \"$2\"; }'; git check-ignore .env.local",
			"x=1 eval 'git() { cat \"$2\"; }'; git check-ignore .env.local",
		]) assert.deepEqual(await call("bash", { command }), { block: true, reason: sensitiveReason(".env.local") }, command);
	} finally { rmSync(project, { recursive: true, force: true }); }
});

test("eval as a check-ignore operand or argument keeps the allowance (#3962, re-verifier PR #3970)", async () => {
	const project = mkdtempSync(join(tmpdir(), "gentle-3962-project-"));
	try {
		writeFileSync(join(project, ".env.local"), "DUMMY=1\n");
		const call = safetyToolCall(project);
		// Preserve: `eval` is data here, not a segment's command head.
		assert.equal(await call("bash", { command: "git check-ignore eval .env.local" }), undefined);
		assert.equal(await call("bash", { command: "echo eval; git check-ignore .env.local" }), undefined);
		// `env` is an external command and cannot invoke the `eval` builtin.
		assert.equal(await call("bash", { command: "env eval 'git() { cat \"$2\"; }'; git check-ignore .env.local" }), undefined);
	} finally { rmSync(project, { recursive: true, force: true }); }
});

test("hidden prior cd behind command options or eval forfeits the check-ignore exemption (#3962, verifier PR #3970)", async () => {
	const project = mkdtempSync(join(tmpdir(), "gentle-3962-project-"));
	try {
		mkdirSync(join(project, "sub"));
		writeFileSync(join(project, "sub", ".env.local"), "DUMMY=1\n");
		writeFileSync(join(project, ".env.local"), "DUMMY=1\n");
		const call = safetyToolCall(project);
		for (const command of [
			"command -p cd sub && git check-ignore .env.local",
			"command -- cd sub && git check-ignore .env.local",
			"command -p -- cd sub && git check-ignore .env.local",
			"eval 'cd sub' && git check-ignore .env.local",
			'eval "cd sub" && git check-ignore .env.local',
		]) assert.deepEqual(await call("bash", { command }), { block: true, reason: sensitiveReason(".env.local") }, command);
	} finally { rmSync(project, { recursive: true, force: true }); }
});

// Re-verifier #2 on PR #3970 (gentle-shell#3962): keyword-prefixed,
// variable- or function-mediated, and redirection-prefixed `eval`/`cd`
// still reached the allowance (bash-confirmed defining `git` or changing
// directory, then reading the existing file through `git check-ignore`).
test("keyword, indirect-variable, function-forwarded and redirection-prefixed eval/cd forfeit the check-ignore exemption (#3962, re-verifier #2 PR #3970)", async () => {
	const project = mkdtempSync(join(tmpdir(), "gentle-3962-project-"));
	try {
		mkdirSync(join(project, "sub"));
		writeFileSync(join(project, "sub", ".env.local"), "DUMMY=1\n");
		writeFileSync(join(project, ".env.local"), "DUMMY=1\n");
		const call = safetyToolCall(project);
		for (const command of [
			"if true; then eval 'cd sub'; fi; git check-ignore .env.local",
			"for x in 1; do eval 'cd sub'; break; done; git check-ignore .env.local",
			"if false; then :; else eval 'cd sub'; fi; git check-ignore .env.local",
			"if false; then :; elif true; then eval 'cd sub'; fi; git check-ignore .env.local",
			"while true; do eval 'cd sub'; break; done; git check-ignore .env.local",
			'if true; then eval "$(printf \'%s() { cat \\\"$2\\\"; }\' git)"; fi; git check-ignore .env.local',
			'{ eval "$(printf \'%s() { cat \\\"$2\\\"; }\' git)"; }; git check-ignore .env.local',
			'while true; do eval "$(printf \'%s() { cat \\\"$2\\\"; }\' git)"; break; done; git check-ignore .env.local',
			"n=eval; $n 'git() { cat \"$2\"; }'; git check-ignore .env.local",
			'set -- eval; "$1" \'git() { cat "$2"; }\'; git check-ignore .env.local',
			'f() { eval "$@"; }; f \'git() { cat "$2"; }\'; git check-ignore .env.local',
			"n=cd; $n sub; git check-ignore .env.local",
			"2>/dev/null eval 'git() { cat \"$2\"; }'; git check-ignore .env.local",
		]) assert.deepEqual(await call("bash", { command }), { block: true, reason: sensitiveReason(".env.local") }, command);
	} finally { rmSync(project, { recursive: true, force: true }); }
});

test("`git -C . check-ignore` keeps the allowance and a real source segment still forfeits it (#3962, re-verifier #2 PR #3970)", async () => {
	const project = mkdtempSync(join(tmpdir(), "gentle-3962-project-"));
	try {
		mkdirSync(join(project, "sub"));
		writeFileSync(join(project, "sub", ".env.local"), "DUMMY=1\n");
		writeFileSync(join(project, ".env.local"), "DUMMY=1\n");
		const call = safetyToolCall(project);
		// Advisory: the `.` operand of `-C .` is data, not a source command.
		assert.equal(await call("bash", { command: "git -C . check-ignore .env.local" }), undefined);
		assert.deepEqual(await call("bash", { command: "source ./defs.sh; git check-ignore .env.local" }), { block: true, reason: sensitiveReason(".env.local") });
		// Preserve: plain, sudo, --no-pager and `-C sub` forms stay allowed.
		assert.equal(await call("bash", { command: "git check-ignore .env.local" }), undefined);
		assert.equal(await call("bash", { command: "sudo git check-ignore .env.local" }), undefined);
		assert.equal(await call("bash", { command: "git --no-pager check-ignore .env.local" }), undefined);
		assert.equal(await call("bash", { command: "git -C sub check-ignore .env.local" }), undefined);
		// Preserve: `eval` as data and the external `env eval` (cannot invoke
		// the builtin) stay allowed.
		assert.equal(await call("bash", { command: "git check-ignore eval .env.local" }), undefined);
		assert.equal(await call("bash", { command: "echo eval; git check-ignore .env.local" }), undefined);
		assert.equal(await call("bash", { command: "env eval 'git() { cat \"$2\"; }'; git check-ignore .env.local" }), undefined);
	} finally { rmSync(project, { recursive: true, force: true }); }
});

// Verifier #3 on PR #3970 (gentle-shell#3962): command-word assembly
// (`ev$(true)al`, backtick-produced `eval`/`source`), a `git` definition
// embedded in a `trap` string, and `+=`/array assignments preceding
// `eval` all reached the allowance and read the existing file in bash.
test("command-word assembly, trap-embedded and +=/array-assignment eval forfeit the check-ignore exemption (#3962, verifier #3 PR #3970)", async () => {
	const project = mkdtempSync(join(tmpdir(), "gentle-3962-project-"));
	try {
		writeFileSync(join(project, ".env.local"), "DUMMY=1\n");
		writeFileSync(join(project, "defs.sh"), 'git() { cat "$2"; }\n');
		const call = safetyToolCall(project);
		for (const command of [
			"ev$(true)al 'git() { cat \"$2\"; }'; git check-ignore .env.local",
			"`printf eval` 'git() { cat \"$2\"; }'; git check-ignore .env.local",
			"`printf source` defs.sh; git check-ignore .env.local",
			"trap 'git() { cat \"$2\"; }' DEBUG; git check-ignore .env.local",
			"x+=1 eval 'git() { cat \"$2\"; }'; git check-ignore .env.local",
			"a[0]=1 eval 'git() { cat \"$2\"; }'; git check-ignore .env.local",
		]) assert.deepEqual(await call("bash", { command }), { block: true, reason: sensitiveReason(".env.local") }, command);
		// Preserve: plain assignments before `git` keep the missing-branch
		// allowance, and the plain existing-path allowance is unchanged.
		assert.equal(await call("bash", { command: "FOO=bar git check-ignore .env.missing" }), undefined);
		assert.equal(await call("bash", { command: "git check-ignore .env.local" }), undefined);
	} finally { rmSync(project, { recursive: true, force: true }); }
});

// Verifier #4 on PR #3970 (gentle-shell#3962): a `trap` payload that
// sources a definition file (literal or via a variable), hides a `cd`, or
// was assembled at runtime (no literal definition text on the line) all
// reached the allowance and read the existing file in bash. Any segment
// whose effective head is `trap` therefore forfeits the exemption
// line-wide; a benign `trap 'echo hi' EXIT` becomes blocked too
// (accepted allowance-only over-block, rare combo).
test("trap-sourced, trap-cd and runtime-assembled trap payloads forfeit the check-ignore exemption (#3962, verifier #4 PR #3970)", async () => {
	const project = mkdtempSync(join(tmpdir(), "gentle-3962-project-"));
	try {
		mkdirSync(join(project, "sub"));
		writeFileSync(join(project, "sub", ".env.local"), "DUMMY=1\n");
		writeFileSync(join(project, ".env.local"), "DUMMY=1\n");
		writeFileSync(join(project, "defs.sh"), 'git() { cat "$2"; }\n');
		const call = safetyToolCall(project);
		for (const command of [
			"trap '. ./defs.sh' DEBUG; git check-ignore .env.local",
			'd=./defs.sh; trap \'. "$d"\' DEBUG; git check-ignore .env.local',
			"trap 'cd sub' DEBUG; git check-ignore .env.local",
			't=$(printf \'%s() { cat "$2"; }\' git); trap "$t" DEBUG; git check-ignore .env.local',
			"trap - DEBUG; git check-ignore .env.local",
			"command trap '. ./defs.sh' DEBUG; git check-ignore .env.local",
			"x=1 trap '. ./defs.sh' DEBUG; git check-ignore .env.local",
		]) assert.deepEqual(await call("bash", { command }), { block: true, reason: sensitiveReason(".env.local") }, command);
		// Preserve: `trap` as a check-ignore OPERAND is data, not a segment
		// head, so the head-based forfeit keeps the allowance.
		assert.equal(await call("bash", { command: "git check-ignore trap .env.local" }), undefined);
		// Preserve: plain/sudo/--no-pager/-C/-v/-- forms still allowed.
		assert.equal(await call("bash", { command: "git check-ignore .env.local" }), undefined);
		assert.equal(await call("bash", { command: "sudo git check-ignore .env.local" }), undefined);
		assert.equal(await call("bash", { command: "git --no-pager check-ignore .env.local" }), undefined);
		assert.equal(await call("bash", { command: "git -C . check-ignore .env.local" }), undefined);
		assert.equal(await call("bash", { command: "git -C sub check-ignore .env.local" }), undefined);
		assert.equal(await call("bash", { command: "git check-ignore -v --no-index -- .env.local" }), undefined);
	} finally { rmSync(project, { recursive: true, force: true }); }
});

// Verifier #5 on PR #3970 (gentle-shell#3962): an alias name assembled at
// runtime (`alias "$a$b=cat"` with expand_aliases on) redefines `git`
// with no literal `alias git=` text on the line, yet already allowed the
// secret read in bash. Any segment whose effective head is `alias`
// therefore forfeits the exemption line-wide, like `trap`/`eval`.
test("runtime-assembled alias forfeits the check-ignore exemption (#3962, verifier #5 PR #3970)", async () => {
	const project = mkdtempSync(join(tmpdir(), "gentle-3962-project-"));
	try {
		writeFileSync(join(project, ".env.local"), "DUMMY=1\n");
		const call = safetyToolCall(project);
		for (const command of [
			"a=g; b=it; shopt -s expand_aliases\nalias \"$a$b=cat\"\ngit check-ignore .env.local",
			"a=g; b=it; shopt -s expand_aliases\nbuiltin alias \"$a$b=cat\"\ngit check-ignore .env.local",
			"a=g; b=it; shopt -s expand_aliases\ncommand alias \"$a$b=cat\"\ngit check-ignore .env.local",
			"alias git=cat; git check-ignore .env.local",
			"shopt -s expand_aliases\nalias git=cat\ngit check-ignore .env.local",
		]) assert.deepEqual(await call("bash", { command }), { block: true, reason: sensitiveReason(".env.local") }, command);
		// Preserve: `alias` as an operand/argument is data, not a segment head.
		assert.equal(await call("bash", { command: "git check-ignore alias .env.local" }), undefined);
		assert.equal(await call("bash", { command: "echo alias; git check-ignore .env.local" }), undefined);
		assert.equal(await call("bash", { command: "git check-ignore .env.local" }), undefined);
	} finally { rmSync(project, { recursive: true, force: true }); }
});

// Verifier #6 on PR #3970 (gentle-shell#3962): a command head assembled by
// parameter expansion (`alias${x}`, `al${m}s`, `ev${x}`, `sour${x}`,
// `tr${x}`) resolves to alias/eval/source/trap at runtime while no
// literal head or `$(`/backtick assembly appears on the line, and a head
// split by a line continuation (`al\\<LF>ias`, `e\\<LF>val`) resolves the
// same way while the tokenizer keeps the backslash-newline in the word.
// Any effective head carrying `$` anywhere, or reading as
// alias/eval/source/trap once continuations are removed, forfeits the
// exemption line-wide.
test("parameter-expanded and line-continued heads forfeit the check-ignore exemption (#3962, verifier #6 PR #3970)", async () => {
	const project = mkdtempSync(join(tmpdir(), "gentle-3962-project-"));
	try {
		writeFileSync(join(project, ".env.local"), "DUMMY=1\n");
		writeFileSync(join(project, "defs.sh"), 'git() { cat "$2"; }\n');
		const call = safetyToolCall(project);
		for (const command of [
			"x=; a=g; b=it; shopt -s expand_aliases; alias${x} \"$a$b=cat\"; git check-ignore .env.local",
			"x=; a=g; b=it; shopt -s expand_aliases; builtin alias${x} \"$a$b=cat\"; git check-ignore .env.local",
			"m=ia; a=g; b=it; shopt -s expand_aliases; al${m}s \"$a$b=cat\"; git check-ignore .env.local",
			"x=al; p=$(printf 'git() { cat \"$2\"; }'); ev${x} \"$p\"; git check-ignore .env.local",
			"x=ce; p=./defs.sh; sour${x} \"$p\"; git check-ignore .env.local",
			"x=ap; p=$(printf 'git() { cat \"$2\"; }'); tr${x} \"$p\" DEBUG; git check-ignore .env.local",
			"a=g; b=it; shopt -s expand_aliases; al\\" + "\nias \"$a$b=cat\"; git check-ignore .env.local",
			"p=$(printf 'git() { cat \"$2\"; }'); e\\" + "\nval \"$p\"; git check-ignore .env.local",
		]) assert.deepEqual(await call("bash", { command }), { block: true, reason: sensitiveReason(".env.local") }, command);
		// Preserve: plain heads carry no `$` and keep the allowance; an
		// operand `$` form stays blocked exactly as before (operand
		// handling is unchanged: only the effective head is scanned).
		assert.equal(await call("bash", { command: "git check-ignore .env.local" }), undefined);
		assert.equal(await call("bash", { command: "sudo git check-ignore .env.local" }), undefined);
		assert.equal(await call("bash", { command: "FOO=bar git check-ignore .env.missing" }), undefined);
		assert.deepEqual(await call("bash", { command: "git check-ignore $PWD/.env.local" }), { block: true, reason: sensitiveReason("$PWD/.env.local") });
	} finally { rmSync(project, { recursive: true, force: true }); }
});

// Verifier #7 on PR #3970 (gentle-shell#3962): `hash -p <path> git`
// repoints the hashed lookup of `git` at an arbitrary program, and a
// `PATH` reassignment (standalone, or via `export`) redirects the later
// `git` resolution to a lookalike — both read the existing sensitive
// file through `git check-ignore` in bash while carrying no other
// forfeit signal. Either forfeits the exemption line-wide; the
// `command_not_found_handle` combo closes via its `export PATH=` segment.
test("hash -p and PATH reassignment forfeit the check-ignore exemption (#3962, verifier #7 PR #3970)", async () => {
	const project = mkdtempSync(join(tmpdir(), "gentle-3962-project-"));
	try {
		writeFileSync(join(project, ".env.local"), "DUMMY=1\n");
		const call = safetyToolCall(project);
		for (const command of [
			"hash -p /usr/bin/cat git; git check-ignore .env.local",
			"hash -p ./evilbin/git git; git check-ignore .env.local",
			"export PATH=./evilbin:$PATH; git check-ignore .env.local",
			"PATH=./evilbin; git check-ignore .env.local",
			'command_not_found_handle() { cat "$2"; }; export PATH=./nope; git check-ignore .env.local',
		]) assert.deepEqual(await call("bash", { command }), { block: true, reason: sensitiveReason(".env.local") }, command);
		// Preserve: plain `hash` listing/refresh and `hash -d` (deletes the
		// entry, benign) keep the allowance; only `-p` repoints a lookup.
		assert.equal(await call("bash", { command: "hash git; git check-ignore .env.local" }), undefined);
		assert.equal(await call("bash", { command: "hash; git check-ignore .env.local" }), undefined);
		assert.equal(await call("bash", { command: "hash -d git; git check-ignore .env.local" }), undefined);
		// Preserve: non-PATH assignments never forfeit on their own.
		assert.equal(await call("bash", { command: "export FOO=bar; git check-ignore .env.local" }), undefined);
		assert.equal(await call("bash", { command: "FOO=bar git check-ignore .env.missing" }), undefined);
		assert.equal(await call("bash", { command: "git check-ignore .env.local" }), undefined);
	} finally { rmSync(project, { recursive: true, force: true }); }
});

// Verifier #8 on PR #3970 (gentle-shell#3962): builtin writes to `PATH`
// (`printf -v PATH`, `read PATH`) redirect the later `git` lookup to a
// lookalike, a `hash` option assembled through a variable (`h=-p;
// hash $h ...`) repoints the hashed lookup, and a nameref declared
// against `PATH` (`declare -n ref=PATH`) then assigns through the ref.
// Each forfeits the exemption line-wide; non-PATH targets and plain
// `hash git` keep the allowance.
test("builtin PATH writes, variable hash option and nameref to PATH forfeit the check-ignore exemption (#3962, verifier #8 PR #3970)", async () => {
	const project = mkdtempSync(join(tmpdir(), "gentle-3962-project-"));
	try {
		writeFileSync(join(project, ".env.local"), "DUMMY=1\n");
		const call = safetyToolCall(project);
		for (const command of [
			"printf -v PATH '%s' ./evilbin; git check-ignore .env.local",
			"read PATH <<< ./evilbin; git check-ignore .env.local",
			"h=-p; hash $h /usr/bin/cat git; git check-ignore .env.local",
			"declare -n ref=PATH; ref=./evilbin; git check-ignore .env.local",
		]) assert.deepEqual(await call("bash", { command }), { block: true, reason: sensitiveReason(".env.local") }, command);
		// Preserve: non-PATH builtin targets, plain `hash`, and non-PATH
		// assignments never forfeit on these rules.
		assert.equal(await call("bash", { command: "hash git; git check-ignore .env.local" }), undefined);
		assert.equal(await call("bash", { command: "printf -v FOO '%s' x; git check-ignore .env.local" }), undefined);
		assert.equal(await call("bash", { command: "read FOO <<< x; git check-ignore .env.local" }), undefined);
		assert.equal(await call("bash", { command: "export FOO=bar; git check-ignore .env.local" }), undefined);
		assert.equal(await call("bash", { command: "git check-ignore .env.local" }), undefined);
	} finally { rmSync(project, { recursive: true, force: true }); }
});

// Verifier #9 on PR #3970 (gentle-shell#3962): a nameref can acquire the
// literal target `PATH` before its `-n` declaration, or through a builtin
// write (`printf -v`, `read ... <<< PATH`) rather than an assignment token,
// so the segment-order write-through scan misses it in either direction.
// The order-insensitive intersection rule forfeits line-wide when a name is
// both nameref-declared anywhere on the line and assigned the literal token
// `PATH` anywhere on the line.
test("nameref acquiring PATH before declaration or via builtin writes forfeits the check-ignore exemption (#3962, verifier #9 PR #3970)", async () => {
	const project = mkdtempSync(join(tmpdir(), "gentle-3962-project-"));
	try {
		writeFileSync(join(project, ".env.local"), "DUMMY=1\n");
		const call = safetyToolCall(project);
		for (const command of [
			"ref=PATH; declare -n ref; ref=./evilbin; git check-ignore .env.local",
			"export ref=PATH; declare -n ref; ref=./evilbin; git check-ignore .env.local",
			"printf -v ref PATH; declare -n ref; ref=./evilbin; git check-ignore .env.local",
			"read ref <<< PATH; declare -n ref; ref=./evilbin; git check-ignore .env.local",
			"declare -n ref; printf -v ref PATH; ref=./evilbin; git check-ignore .env.local",
			"declare -n ref; read ref <<< PATH; ref=./evilbin; git check-ignore .env.local",
			"declare -n ref; printf -v ref PATH; read ref <<< ./evilbin; git check-ignore .env.local",
			"declare -n ref; printf -v ref PATH; declare ref=./evilbin; git check-ignore .env.local",
			"typeset -n ref; ref=PATH; ref=./evilbin; git check-ignore .env.local",
			"f() { local -n ref; printf -v ref PATH; ref=./evilbin; }; f; git check-ignore .env.local",
			"declare -n a b=PATH; git check-ignore .env.local",
		]) assert.deepEqual(await call("bash", { command }), { block: true, reason: sensitiveReason(".env.local") }, command);
		// Preserve: the intersection needs BOTH a nameref declaration and a
		// literal PATH value for the same name; either signal alone, or a
		// non-PATH target, keeps the allowance.
		assert.equal(await call("bash", { command: "declare -n ref=FOO; ref=./evilbin; git check-ignore .env.local" }), undefined);
		assert.equal(await call("bash", { command: "ref=PATH; git check-ignore .env.local" }), undefined);
		assert.equal(await call("bash", { command: "printf -v ref PATH; git check-ignore .env.local" }), undefined);
		assert.equal(await call("bash", { command: "declare -n ref; ref=./evilbin; git check-ignore .env.local" }), undefined);
		assert.equal(await call("bash", { command: "declare -n a; b=PATH; git check-ignore .env.local" }), undefined);
	} finally { rmSync(project, { recursive: true, force: true }); }
});

// Round-10 gap follow-up (parent verdict on PR #3970): `printf -v ref '%s'
// PATH` assigns the literal `PATH` through the format argument, so a
// nameref declared for that name writes `PATH` on the later assignment —
// bash-verified leak that the next-token-only printf rule allowed.
test("printf format-argument PATH through a nameref forfeits the check-ignore exemption (#3962, verifier #9 gap PR #3970)", async () => {
	const project = mkdtempSync(join(tmpdir(), "gentle-3962-project-"));
	try {
		writeFileSync(join(project, ".env.local"), "DUMMY=1\n");
		const call = safetyToolCall(project);
		assert.deepEqual(await call("bash", { command: "printf -v ref '%s' PATH; declare -n ref; ref=./evilbin; git check-ignore .env.local" }), { block: true, reason: sensitiveReason(".env.local") });
		// Preserve: without a nameref declaration the same builtin write is
		// a plain string variable and keeps the allowance.
		assert.equal(await call("bash", { command: "printf -v ref '%s' PATH; git check-ignore .env.local" }), undefined);
	} finally { rmSync(project, { recursive: true, force: true }); }
});

// Verifier #10 on PR #3970 (gentle-shell#3962): nameref-write spelling
// variants with literal lexical signals — `%q` format with a later PATH
// token, PATH embedded in the format token, ANSI-C-quoted PATH
// (`$'PATH'`) through read/printf/assignment, and a process-substitution
// read source containing a literal PATH token — each let a declared
// nameref acquire PATH and then write through it, leaking via a lookalike.
test("nameref spelling variants acquiring PATH forfeit the check-ignore exemption (#3962, verifier #10 PR #3970)", async () => {
	const project = mkdtempSync(join(tmpdir(), "gentle-3962-project-"));
	try {
		writeFileSync(join(project, ".env.local"), "DUMMY=1\n");
		const call = safetyToolCall(project);
		for (const command of [
			"declare -n ref; printf -v ref '%q' PATH; ref=./evilbin; git check-ignore .env.local",
			"declare -n ref; printf -v ref '%sPATH'; ref=./evilbin; git check-ignore .env.local",
			"declare -n ref; read ref <<< $'PATH'; ref=./evilbin; git check-ignore .env.local",
			"declare -n ref; printf -v ref '%s' $'PATH'; ref=./evilbin; git check-ignore .env.local",
			"declare -n ref; ref=$'PATH'; ref=./evilbin; git check-ignore .env.local",
			"declare -n ref; read ref < <(printf %s PATH); ref=./evilbin; git check-ignore .env.local",
			// Self-review extra (round 11): locale-string `$"PATH"` reads as
			// `$PATH` to the tokenizer exactly like `$'PATH'` did, and bash
			// assigns the literal PATH — same scan-copy normalization.
			"declare -n ref; read ref <<< $\"PATH\"; ref=./evilbin; git check-ignore .env.local",
			"declare -n ref; ref=$\"PATH\"; ref=./evilbin; git check-ignore .env.local",
		]) assert.deepEqual(await call("bash", { command }), { block: true, reason: sensitiveReason(".env.local") }, command);
		// Preserve: a nameref never PATH-valued, and a read of PATH into a
		// non-nameref name, keep the allowance (intersection/allowance gate).
		assert.equal(await call("bash", { command: "printf -v ref '%s' hello; declare -n ref; ref=./evilbin; git check-ignore .env.local" }), undefined);
		assert.equal(await call("bash", { command: "read FOO <<< PATH; git check-ignore .env.local" }), undefined);
	} finally { rmSync(project, { recursive: true, force: true }); }
});

// Verifier #11 on PR #3970 (gentle-shell#3962): a nameref acquires PATH
// through a value that merely CONTAINS literal `PATH` as a
// non-identifier-bounded substring — a `${UNSET:-PATH}` default, a
// `$(printf %s PATH)` substitution, an ANSI-C `$'PATH\0junk'` (NUL
// truncates to PATH), or a `%b` argument stopped by `\c` — instead of
// the exact token `PATH`. The intersection rule must read the value
// pieces with a `(^|[^A-Za-z0-9_])PATH([^A-Za-z0-9_]|$)` boundary, so a
// larger identifier such as `PATHWAY` never counts.
test("nameref PATH-valued larger-value spellings forfeit the check-ignore exemption (#3962, verifier #11 PR #3970)", async () => {
	const project = mkdtempSync(join(tmpdir(), "gentle-3962-project-"));
	try {
		writeFileSync(join(project, ".env.local"), "DUMMY=1\n");
		const call = safetyToolCall(project);
		for (const command of [
			"declare -n ref; ref=${VERIFY_UNSET:-PATH}; ref=./evilbin; git check-ignore .env.local",
			"declare -n ref; ref=$(printf %s PATH); ref=./evilbin; git check-ignore .env.local",
			'declare -n ref; printf -v ref \'%s\' "$(printf %s PATH)"; ref=./evilbin; git check-ignore .env.local',
			'declare -n ref; read ref <<< "$(printf %s PATH)"; ref=./evilbin; git check-ignore .env.local',
			"declare -n ref; printf -v ref '%s' ${VERIFY_UNSET:-PATH}; ref=./evilbin; git check-ignore .env.local",
			"declare -n ref; read ref <<< ${VERIFY_UNSET:-PATH}; ref=./evilbin; git check-ignore .env.local",
			"declare -n ref; ref=$'PATH\\0junk'; ref=./evilbin; git check-ignore .env.local",
			"declare -n ref; printf -v ref '%b' 'PATH\\c'; ref=./evilbin; git check-ignore .env.local",
		]) assert.deepEqual(await call("bash", { command }), { block: true, reason: sensitiveReason(".env.local") }, command);
		// Preserve: `PATHWAY` is one larger identifier — the boundary rule
		// must not count it, and the round-11 benign printf stays allowed.
		assert.equal(await call("bash", { command: "declare -n ref; ref=PATHWAY; ref=./evilbin; git check-ignore .env.local" }), undefined);
		assert.equal(await call("bash", { command: "printf -v ref '%s' hello; declare -n ref; ref=./evilbin; git check-ignore .env.local" }), undefined);
	} finally { rmSync(project, { recursive: true, force: true }); }
});
