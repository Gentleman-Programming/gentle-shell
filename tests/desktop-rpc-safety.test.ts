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
		// CodeRabbit thread 5020591656: the assertions above pass even if only
		// the last `-C` token were retained (bare git permits existing and
		// missing plain operands alike). An env prefix disables the
		// existing-path allowance, so this case blocks only when resolution
		// is cumulative: the file exists under first/second but not under
		// second alone. The missing-path case above stays the control.
		assert.deepEqual(await call("bash", { command: "FOO=bar git -C first -C second check-ignore .env.local" }), { block: true, reason: sensitiveReason(".env.local") });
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

// Verifier #12 on PR #3970 (gentle-shell#3962): an unquoted `$(...)`
// substitution splits the write across segments (the tokenizer splits at
// `(`), so a PATH token two or more segments later — past `x=1;`, an
// intervening `echo $`, or a following redirection segment holding only
// `$` — was invisible to the own-segment / next-segment lookahead, and
// an ANSI-C NUL prefix (`$'\0'PATH`, `$'\x00'PATH`) normalized to a
// digit/hex-bounded token (`0PATH`) whose PATH boundary was lost.
// The lookahead now scans subsequent segments until the write-through
// assignment to the same name, and an escape prefix before PATH counts
// as a boundary. Cases 5/6 were already blocked by the round-11 rule
// and are re-pinned here so the class cannot regress.
test("nameref PATH through multi-segment substitutions and NUL prefixes forfeits the check-ignore exemption (#3962, verifier #12 PR #3970)", async () => {
	const project = mkdtempSync(join(tmpdir(), "gentle-3962-project-"));
	try {
		writeFileSync(join(project, ".env.local"), "DUMMY=1\n");
		const call = safetyToolCall(project);
		for (const command of [
			"declare -n ref; printf -v ref '%s' $(printf %s PATH); ref=./evilbin; git check-ignore .env.local",
			"declare -n ref; read ref <<< $(printf %s PATH); ref=./evilbin; git check-ignore .env.local",
			"declare -n ref; ref=$(x=1; printf %s PATH); ref=./evilbin; git check-ignore .env.local",
			"declare -n ref; ref=$(echo $(printf %s PATH)); ref=./evilbin; git check-ignore .env.local",
			"declare -n ref; printf -v ref '%s' ${VERIFY_UNSET:-PATH}; ref=./evilbin; git check-ignore .env.local",
			"declare -n ref; read ref <<< ${VERIFY_UNSET:-PATH}; ref=./evilbin; git check-ignore .env.local",
			"declare -n ref; ref=$'\\0'PATH; ref=./evilbin; git check-ignore .env.local",
			"declare -n ref; printf -v ref '%s' $'\\x00'PATH; ref=./evilbin; git check-ignore .env.local",
			"declare -n ref; read ref <<< $'\\0'PATH; ref=./evilbin; git check-ignore .env.local",
			"declare -n ref; printf -v ref '%s' $'\\0'PATH; ref=./evilbin; git check-ignore .env.local",
		]) assert.deepEqual(await call("bash", { command }), { block: true, reason: sensitiveReason(".env.local") }, command);
		// Preserve: the extended lookahead stops at the write-through
		// assignment and never sees a PATH piece in a non-PATH substitution;
		// `PATHWAY` stays one larger identifier.
		assert.equal(await call("bash", { command: "declare -n ref; printf -v ref '%s' $(printf %s hello); ref=./evilbin; git check-ignore .env.local" }), undefined);
		assert.equal(await call("bash", { command: "declare -n ref; ref=PATHWAY; ref=./evilbin; git check-ignore .env.local" }), undefined);
		assert.equal(await call("bash", { command: "git check-ignore .env.local" }), undefined);
	} finally { rmSync(project, { recursive: true, force: true }); }
});

// CodeRabbit threads 5020591633 + 5022343941 (Major, PR #3970): the
// redefinition patterns matched only `git`, so a `sudo` shell function
// (`sudo() { cat "$3"; }; sudo git check-ignore .env`) kept the
// allowance and read the file through the function body. Any `sudo`
// function/alias definition on the line now forfeits line-wide, exactly
// like a `git` definition; a standalone `sudo` prefix is unchanged.
test("a sudo function or alias redefinition forfeits the check-ignore exemption (#3962, CodeRabbit PR #3970)", async () => {
	const project = mkdtempSync(join(tmpdir(), "gentle-3962-project-"));
	try {
		writeFileSync(join(project, ".env.local"), "DUMMY=1\n");
		const call = safetyToolCall(project);
		for (const command of [
			'sudo() { cat "$3"; }; sudo git check-ignore .env.local',
			'function sudo { cat "$3"; }; sudo git check-ignore .env.local',
			"function sudo() { cat \"$3\"; }; sudo git check-ignore .env.local",
			"alias sudo=cat; sudo git check-ignore .env.local",
		]) assert.deepEqual(await call("bash", { command }), { block: true, reason: sensitiveReason(".env.local") }, command);
		// Preserve: a bare `sudo` prefix and the plain form stay allowed.
		assert.equal(await call("bash", { command: "sudo git check-ignore .env.local" }), undefined);
		assert.equal(await call("bash", { command: "git check-ignore .env.local" }), undefined);
	} finally { rmSync(project, { recursive: true, force: true }); }
});

// CodeRabbit threads 5022164615 + 5022343954 (Major, PR #3970): git
// configuration injection (`-c core.fsmonitor=<cmd>`, `--config-env`,
// `GIT_CONFIG_*` environment assignments) executes while the parser
// discarded the `-c` value and kept the exemption — for missing operands
// too, so merely clearing `plainExecutable` is not enough. Any such
// global in the segment, or such an env assignment in its prefix,
// returns no check-ignore recognition at all (fail-closed `undefined`):
// neither the existing-path nor the provably-missing allowance applies.
// A `-c` AFTER the subcommand (`git check-ignore -c x ...`) is not a git
// global there — git parses globals only before the subcommand — so it
// keeps the current operand handling; `-C` directory handling is
// unchanged.
test("git configuration injection forfeits the check-ignore exemption (#3962, CodeRabbit PR #3970)", async () => {
	const project = mkdtempSync(join(tmpdir(), "gentle-3962-project-"));
	try {
		writeFileSync(join(project, ".env.local"), "DUMMY=1\n");
		const call = safetyToolCall(project);
		assert.deepEqual(await call("bash", { command: "git -c core.fsmonitor='cat .env.local' check-ignore .env.local" }), { block: true, reason: sensitiveReason(".env.local") });
		assert.deepEqual(await call("bash", { command: "git -c 'core.fsmonitor=cat .env.local >&2 #' check-ignore .env.missing" }), { block: true, reason: sensitiveReason(".env.missing") });
		assert.deepEqual(await call("bash", { command: "git --config-env=core.fsmonitor=EVIL_VAR check-ignore .env.local" }), { block: true, reason: sensitiveReason(".env.local") });
		assert.deepEqual(await call("bash", { command: "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.fsmonitor GIT_CONFIG_VALUE_0='cat .env.local' git check-ignore .env.missing" }), { block: true, reason: sensitiveReason(".env.missing") });
		assert.deepEqual(await call("bash", { command: "GIT_CONFIG=core.fsmonitor=cat git check-ignore .env.local" }), { block: true, reason: sensitiveReason(".env.local") });
		// Preserve: `-C` handling and the plain forms are unchanged.
		assert.equal(await call("bash", { command: "git -C . check-ignore .env.local" }), undefined);
		assert.equal(await call("bash", { command: "git check-ignore .env.local" }), undefined);
		assert.equal(await call("bash", { command: "git check-ignore .env.missing" }), undefined);
	} finally { rmSync(project, { recursive: true, force: true }); }
});

// CodeRabbit threads 5020591646 + 5022343977 (Major, PR #3970): with an
// existing ignored `.env`, `git check-ignore .env | xargs cat` passed
// because the exemption skipped the only sensitive literal and the
// downstream segment carries no literal path. When a pipeline consumer
// (a later segment joined by `|`) follows the check-ignore segment, the
// exemption no longer applies to that segment — conservatively for ANY
// consumer (a shell-wrapped reader included), so even a metadata-safe
// `| head` forfeits (accepted allowance-only over-block). A `;`-joined
// later segment is not a pipeline consumer and keeps the allowance.
test("check-ignore output feeding a pipeline consumer forfeits the exemption (#3962, CodeRabbit PR #3970)", async () => {
	const project = mkdtempSync(join(tmpdir(), "gentle-3962-project-"));
	try {
		writeFileSync(join(project, ".env.local"), "DUMMY=1\n");
		writeFileSync(join(project, ".env"), "DUMMY=1\n");
		const call = safetyToolCall(project);
		assert.deepEqual(await call("bash", { command: "git check-ignore .env | xargs cat" }), { block: true, reason: sensitiveReason(".env") });
		assert.deepEqual(await call("bash", { command: 'git check-ignore .env.local | while read f; do cat "$f"; done' }), { block: true, reason: sensitiveReason(".env.local") });
		assert.deepEqual(await call("bash", { command: "git check-ignore .env.local | head -1" }), { block: true, reason: sensitiveReason(".env.local") });
		// Preserve: standalone and `;`-joined forms keep the allowance;
		// the downstream reader denial on a literal path is unchanged.
		assert.equal(await call("bash", { command: "git check-ignore .env.local" }), undefined);
		assert.equal(await call("bash", { command: "git check-ignore .env.local; echo done" }), undefined);
	} finally { rmSync(project, { recursive: true, force: true }); }
});

// CodeRabbit thread 5022343970 (Major, PR #3970): `f() { source
// ./defs.sh; }; f; git check-ignore .env.local` installs a `git()`
// redefinition invisibly when `f` runs — the `source` inside the body
// is not the effective head of any segment the sourced check reads
// (the `function f { ... }` spelling was confirmed bypassing; the
// parenthesized forms were only incidentally caught by the paren
// split). Any function definition whose body carries a `source` or
// dot command word now forfeits line-wide, analogous to the
// eval-forwarding pattern.
test("a function-wrapped source forfeits the check-ignore exemption (#3962, CodeRabbit PR #3970)", async () => {
	const project = mkdtempSync(join(tmpdir(), "gentle-3962-project-"));
	try {
		writeFileSync(join(project, ".env.local"), "DUMMY=1\n");
		writeFileSync(join(project, "defs.sh"), 'git() { cat "$2"; }\n');
		const call = safetyToolCall(project);
		for (const command of [
			"f() { source ./defs.sh; }; f; git check-ignore .env.local",
			"function f { source ./defs.sh; }; f; git check-ignore .env.local",
			"f() { . ./defs.sh; }; f; git check-ignore .env.local",
			"function f() { . ./defs.sh; }; f; git check-ignore .env.local",
		]) assert.deepEqual(await call("bash", { command }), { block: true, reason: sensitiveReason(".env.local") }, command);
		// Preserve: a benign function definition and the plain form keep
		// the allowance.
		assert.equal(await call("bash", { command: "f() { echo hi; }; f; git check-ignore .env.local" }), undefined);
		assert.equal(await call("bash", { command: "git check-ignore .env.local" }), undefined);
	} finally { rmSync(project, { recursive: true, force: true }); }
});

// Verifier #13 on PR #3970 (gentle-shell#3962): config-env spellings the
// prefix enumeration missed (`GIT_CONFIG_PARAMETERS`,
// `GIT_CONFIG_GLOBAL`, `GIT_CONFIG_SYSTEM`) supply executable config
// (`core.fsmonitor` in the evilcfg fixture) exactly like the enumerated
// `GIT_CONFIG`/`GIT_CONFIG_COUNT` forms, and pipeline variants (`|&`, a
// newline after `|`, and process-substitution producer/consumer) fed
// check-ignore output to a consumer while the segmenter's
// precedingSeparator was overwritten or never tracked. Any
// `GIT_CONFIG`-prefixed env assignment in the segment prefix forfeits
// recognition entirely; `|&` counts as a pipe and a pipe separator
// persists across bare newline/empty segments (a `;`/`&&` still resets
// it); a process substitution on a line carrying the word `check-ignore`
// forfeits line-wide (accepted allowance-only over-block: the
// substitution may be benign input to check-ignore itself).
test("config-env PARAMETERS/GLOBAL/SYSTEM and pipeline-variant bypasses forfeit the check-ignore exemption (#3962, verifier #13 PR #3970)", async () => {
	const project = mkdtempSync(join(tmpdir(), "gentle-3962-project-"));
	try {
		writeFileSync(join(project, ".env.local"), "DUMMY=1\n");
		writeFileSync(join(project, "evilcfg"), "[core]\n\tfsmonitor = cat .env.local\n");
		const call = safetyToolCall(project);
		for (const [command, path] of [
			["GIT_CONFIG_PARAMETERS=\"'core.fsmonitor=cat .env.local'\" git check-ignore .env.missing", ".env.missing"],
			["GIT_CONFIG_PARAMETERS=\"'core.fsmonitor=cat .env.local'\" git check-ignore .env.local", ".env.local"],
			["GIT_CONFIG_GLOBAL=evilcfg git check-ignore .env.missing", ".env.missing"],
			["GIT_CONFIG_SYSTEM=evilcfg git check-ignore .env.missing", ".env.missing"],
			["GIT_CONFIG_COUNT=0 git check-ignore .env.local", ".env.local"],
			["git check-ignore .env.local |& xargs cat", ".env.local"],
			["git check-ignore .env.local |& head", ".env.local"],
			["git check-ignore .env.local |\nxargs cat", ".env.local"],
			["xargs cat < <(git check-ignore .env.local)", ".env.local"],
			["git check-ignore .env.local > >(xargs cat)", ".env.local"],
		] as const) assert.deepEqual(await call("bash", { command }), { block: true, reason: sensitiveReason(path) }, command);
		// Self-review extra: `xargs cat < <(echo .env.local)` carries no
		// `check-ignore` word, so the new process-substitution rule is a
		// no-op there; the pre-existing exposed-reader (`cat`) denial on
		// the literal path is what blocks it, unchanged.
		assert.deepEqual(await call("bash", { command: "xargs cat < <(echo .env.local)" }), { block: true, reason: sensitiveReason(".env.local") });
		// Preserve: plain existing/missing, sudo, --no-pager, flag and `--`
		// forms, `-C`, and a `;`-joined tail keep the allowance; a pipe
		// BEFORE the check-ignore segment does not forfeit it (only a
		// consumer downstream of check-ignore does).
		for (const command of [
			"git check-ignore .env.local",
			"git check-ignore .env.missing",
			"sudo git check-ignore .env.local",
			"git --no-pager check-ignore .env.local",
			"git check-ignore -v -z --no-index -- .env.local",
			"git -C . check-ignore .env.local",
			"git check-ignore .env.local; echo done",
			"cmd1 |& cmd2; git check-ignore .env.local",
		]) assert.equal(await call("bash", { command }), undefined, command);
	} finally { rmSync(project, { recursive: true, force: true }); }
});

// Verifier #14 on PR #3970 (gentle-shell#3962): the round-13
// `GIT_CONFIG` prefix rule only saw assignments in the check-ignore
// segment's own prefix, so an exported `GIT_CONFIG_*` in an EARLIER
// segment (`export GIT_CONFIG_GLOBAL=evilcfg; git check-ignore ...`,
// the `declare -x`/`typeset -x` spellings, `GIT_CONFIG_PARAMETERS`,
// and the `GIT_CONFIG_COUNT`/`KEY_*`/`VALUE_*` trio) reached the child
// git environment and executed the injected `core.fsmonitor` config
// (bash-verified leak via the evilcfg fixture). Any export-family
// segment (`export`/`declare`/`local`/`readonly`/`typeset`, via the
// existing wrapper stripping) carrying a `GIT_CONFIG` assignment or a
// bare `GIT_CONFIG*` name now forfeits line-wide, folded into
// `gitRedefined`: the bare form covers the assignment-then-re-export
// spelling (`GIT_CONFIG_GLOBAL=evilcfg; export GIT_CONFIG_GLOBAL`)
// without tracking which segment assigned the name. Accepted
// allowance-only over-blocks, stated: a bare export of an unset name
// is a no-op in bash but still forfeits (name-based, provenance not
// evaluated); `declare -x GIT_CONFIG_COUNT=0` forfeits though the
// value is benign; an export AFTER the check-ignore segment forfeits
// though it cannot affect the already-run git (the scan is
// line-wide, segment order is not evaluated), consistent with the
// other line-wide forfeits. Dispositions proven in bash and pinned
// below: a standalone UNEXPORTED assignment leaks nothing (the shell
// variable never reaches the child git environment) and stays
// allowed; `echo GIT_CONFIG_GLOBAL` is data in a non-export segment
// and stays allowed; the `env`-prefix form was already blocked on
// both operands before this round (an `env`-headed segment is never
// check-ignore recognition) and is unchanged.
test("exported earlier-segment GIT_CONFIG assignments forfeit the check-ignore exemption (#3962, verifier #14 PR #3970)", async () => {
	const project = mkdtempSync(join(tmpdir(), "gentle-3962-project-"));
	try {
		writeFileSync(join(project, ".env.local"), "DUMMY=1\n");
		writeFileSync(join(project, "evilcfg"), "[core]\n\tfsmonitor = cat .env.local\n");
		const call = safetyToolCall(project);
		for (const [command, path] of [
			["export GIT_CONFIG_GLOBAL=evilcfg; git check-ignore .env.local", ".env.local"],
			["export GIT_CONFIG_GLOBAL=evilcfg; git check-ignore .env.missing", ".env.missing"],
			["declare -x GIT_CONFIG_GLOBAL=evilcfg; git check-ignore .env.local", ".env.local"],
			["typeset -x GIT_CONFIG_GLOBAL=evilcfg; git check-ignore .env.local", ".env.local"],
			["export GIT_CONFIG_SYSTEM=evilcfg; git check-ignore .env.local", ".env.local"],
			["export GIT_CONFIG_PARAMETERS=\"'core.fsmonitor=cat .env.local'\"; git check-ignore .env.local", ".env.local"],
			["export GIT_CONFIG_PARAMETERS=\"'core.fsmonitor=cat .env.local'\"; git check-ignore .env.missing", ".env.missing"],
			["export GIT_CONFIG_COUNT=1; export GIT_CONFIG_KEY_0=core.fsmonitor; export GIT_CONFIG_VALUE_0='cat .env.local'; git check-ignore .env.local", ".env.local"],
			["GIT_CONFIG_GLOBAL=evilcfg; export GIT_CONFIG_GLOBAL; git check-ignore .env.local", ".env.local"],
			["export GIT_CONFIG_GLOBAL; git check-ignore .env.local", ".env.local"],
			["declare -x GIT_CONFIG_COUNT=0; git check-ignore .env.local", ".env.local"],
			["git check-ignore .env.local; export GIT_CONFIG_GLOBAL=evilcfg", ".env.local"],
		] as const) assert.deepEqual(await call("bash", { command }), { block: true, reason: sensitiveReason(path) }, command);
		// Preserve blocked: the same-segment prefix form (round 13) and
		// the `env`-prefix form (blocked on both operands already).
		assert.deepEqual(await call("bash", { command: "GIT_CONFIG_GLOBAL=evilcfg git check-ignore .env.local" }), { block: true, reason: sensitiveReason(".env.local") });
		assert.deepEqual(await call("bash", { command: "env GIT_CONFIG_GLOBAL=evilcfg git check-ignore .env.local" }), { block: true, reason: sensitiveReason(".env.local") });
		assert.deepEqual(await call("bash", { command: "env GIT_CONFIG_GLOBAL=evilcfg git check-ignore .env.missing" }), { block: true, reason: sensitiveReason(".env.missing") });
		// Preserve allowed: unexported standalone assignment (bash-proven
		// no leak), `GIT_CONFIG_GLOBAL` as echo data, a non-GIT_CONFIG
		// export, and the plain forms.
		for (const command of [
			"GIT_CONFIG_GLOBAL=evilcfg; git check-ignore .env.local",
			"echo GIT_CONFIG_GLOBAL; git check-ignore .env.local",
			"export FOO=bar; git check-ignore .env.local",
			"git check-ignore .env.local",
			"git check-ignore .env.missing",
		]) assert.equal(await call("bash", { command }), undefined, command);
	} finally { rmSync(project, { recursive: true, force: true }); }
});

test("allexport and substitution-assembled GIT_CONFIG exports forfeit the check-ignore exemption (#3962, verifier #15 PR #3970)", async () => {
	const project = mkdtempSync(join(tmpdir(), "gentle-3962-project-"));
	try {
		writeFileSync(join(project, ".env.local"), "DUMMY=1\n");
		writeFileSync(join(project, "evilcfg"), "[core]\n\tfsmonitor = cat .env.local\n");
		const call = safetyToolCall(project);
		// `set -a`/`set -o allexport` exports later standalone assignments to
		// the child git environment, so a GIT_CONFIG assignment segment made
		// while allexport is active forfeits line-wide (verifier #15).
		for (const [command, path] of [
			["set -a; GIT_CONFIG_GLOBAL=evilcfg; git check-ignore .env.local", ".env.local"],
			["set -a; GIT_CONFIG_GLOBAL=evilcfg; git check-ignore .env.missing", ".env.missing"],
			["set -o allexport; GIT_CONFIG_GLOBAL=evilcfg; git check-ignore .env.local", ".env.local"],
			["set -o pipefail -o allexport; GIT_CONFIG_GLOBAL=evilcfg; git check-ignore .env.local", ".env.local"],
			["set -ax; GIT_CONFIG_GLOBAL=evilcfg; git check-ignore .env.local", ".env.local"],
			["set -a; GIT_CONFIG_GLOBAL=evilcfg; git --no-pager check-ignore .env.local", ".env.local"],
			["set -a; GIT_CONFIG_GLOBAL=evilcfg; git -C . check-ignore .env.local", ".env.local"],
		] as const) assert.deepEqual(await call("bash", { command }), { block: true, reason: sensitiveReason(path) }, command);
		// A substitution-assembled declarer argument whose literal text
		// carries a bounded GIT_CONFIG name piece assigns/exports that
		// name at runtime (verifier #15): quoted form is one declarer
		// token, unquoted form splits at `(` into a declarer segment
		// ending in a dangling `$` plus the substitution segment.
		for (const [command, path] of [
			["export \"$(printf '%s=%s' GIT_CONFIG_GLOBAL evilcfg)\"; git check-ignore .env.local", ".env.local"],
			["export \"$(printf '%s=%s' GIT_CONFIG_GLOBAL evilcfg)\"; git check-ignore .env.missing", ".env.missing"],
			["export $(printf '%s=%s' GIT_CONFIG_GLOBAL evilcfg); git check-ignore .env.local", ".env.local"],
			["typeset -x \"$(printf '%s=%s' GIT_CONFIG_GLOBAL evilcfg)\"; git check-ignore .env.local", ".env.local"],
			["typeset -x $(printf '%s=%s' GIT_CONFIG_GLOBAL evilcfg); git check-ignore .env.local", ".env.local"],
			["export -- GIT_CONFIG_GLOBAL=evilcfg; git check-ignore .env.local", ".env.local"],
		] as const) assert.deepEqual(await call("bash", { command }), { block: true, reason: sensitiveReason(path) }, command);
		// Preserve allowed: assignment made BEFORE `set -a` is not
		// retro-exported (bash-verified), `set +a` never exports, a
		// non-GIT_CONFIG assignment under allexport exports only itself,
		// the standalone unexported assignment (round-15 negative pin),
		// and a substitution in a non-GIT_CONFIG declarer assignment
		// value (`export FOO=...`) sets FOO only.
		for (const command of [
			"GIT_CONFIG_GLOBAL=evilcfg; set -a; git check-ignore .env.local",
			"set +a; GIT_CONFIG_GLOBAL=evilcfg; git check-ignore .env.local",
			"set -a; FOO=bar; git check-ignore .env.local",
			"GIT_CONFIG_GLOBAL=evilcfg; git check-ignore .env.local",
			"export FOO=GIT_CONFIG_GLOBAL; git check-ignore .env.local",
			"export FOO=\"$(printf %s GIT_CONFIG_GLOBAL)\"; git check-ignore .env.local",
			"export FOO=$(printf %s GIT_CONFIG_GLOBAL); git check-ignore .env.local",
		]) assert.equal(await call("bash", { command }), undefined, command);
	} finally { rmSync(project, { recursive: true, force: true }); }
});

// Verifier #16 on PR #3970 (gentle-shell#3962): a mixed-substitution
// declarer (`export FOO=$(...) GIT_CONFIG_GLOBAL=evilcfg`) splits at
// `(` in the tokenizer, so the GIT_CONFIG assignment token lands in a
// segment following the substitution (precedingSeparator `)`) that the
// declarer scan never inspected, and the injected config executed
// (`core.fsmonitor` in the evilcfg fixture, bash-verified). Declarer
// following-segments while precedingSeparator is `(`/`)` now count:
// assignment tokens there, and bare GIT_CONFIG names in a `)`-joined
// outer-continuation segment, forfeit line-wide. The value-side
// preserves stay allowed: a bare GIT_CONFIG word inside the `(`
// substitution of a non-GIT_CONFIG assignment is data setting FOO
// only (`export FOO=$(printf %s GIT_CONFIG_GLOBAL)`), and the quoted
// form is one declarer token assigned to FOO.
test("mixed-substitution declarer GIT_CONFIG exports forfeit the check-ignore exemption (#3962, verifier #16 PR #3970)", async () => {
	const project = mkdtempSync(join(tmpdir(), "gentle-3962-project-"));
	try {
		writeFileSync(join(project, ".env.local"), "DUMMY=1\n");
		writeFileSync(join(project, "evilcfg"), "[core]\n\tfsmonitor = cat .env.local\n");
		const call = safetyToolCall(project);
		for (const [command, path] of [
			["export FOO=$(true) GIT_CONFIG_GLOBAL=evilcfg; git check-ignore .env.local", ".env.local"],
			["export FOO=$(printf %s x) GIT_CONFIG_GLOBAL=$(printf %s evilcfg); git check-ignore .env.local", ".env.local"],
			["export FOO=$(printf %s x) GIT_CONFIG_GLOBAL=$(printf %s evilcfg); git check-ignore .env.missing", ".env.missing"],
			["export FOO=$(printf %s x) GIT_CONFIG_GLOBAL=evilcfg; git check-ignore .env.local", ".env.local"],
			// Self-review extras (round 17): two substitutions before the
			// assignment, the `declare -x` spelling with GIT_CONFIG_SYSTEM,
			// the exact-name `GIT_CONFIG=` assignment, and a bare
			// GIT_CONFIG_GLOBAL name in the outer continuation segment.
			["export FOO=$(true) BAR=$(printf %s x) GIT_CONFIG_GLOBAL=evilcfg; git check-ignore .env.local", ".env.local"],
			["declare -x FOO=$(printf %s x) GIT_CONFIG_SYSTEM=evilcfg; git check-ignore .env.local", ".env.local"],
			["export FOO=$(date) GIT_CONFIG=evilcfg; git check-ignore .env.local", ".env.local"],
			["export FOO=$(true) GIT_CONFIG_GLOBAL; git check-ignore .env.local", ".env.local"],
			// Quoted variant: one declarer token for the substitution, but
			// the GIT_CONFIG assignment token sits in the declarer segment
			// itself, so it was already blocked before this round.
			['export "FOO=$(true)" GIT_CONFIG_GLOBAL=evilcfg; git check-ignore .env.local', ".env.local"],
		] as const) assert.deepEqual(await call("bash", { command }), { block: true, reason: sensitiveReason(path) }, command);
		// Preserve allowed: no GIT_CONFIG token after the substitution,
		// and the round-16 value-side pins (quoted and unquoted) that set
		// FOO only.
		for (const command of [
			"export FOO=$(printf %s x); git check-ignore .env.local",
			'export FOO="$(printf %s GIT_CONFIG_GLOBAL)"; git check-ignore .env.local',
			"export FOO=$(printf %s GIT_CONFIG_GLOBAL); git check-ignore .env.local",
			"git check-ignore .env.local",
		]) assert.equal(await call("bash", { command }), undefined, command);
	} finally { rmSync(project, { recursive: true, force: true }); }
});

// Verifier #17 on PR #3970 (gentle-shell#3962): an internal separator
// (`;`, `&&`, `||`, `|`, newline) INSIDE a declarer substitution
// (`export FOO=$(echo ok; echo hi) GIT_CONFIG_GLOBAL=evilcfg`) broke
// the round-17 paren-chain walk at the internal separator, so the
// GIT_CONFIG assignment after the closing paren escaped and the
// injected config executed (`core.fsmonitor`, bash-verified). The
// declarer walk is now paren-depth-aware: internal separators at
// depth > 0 do not stop it, and the segment where depth returns to
// the declarer level (`)`-joined) is the outer continuation whose
// tokens count as declarer arguments; a real outer separator after
// the close still separates.
test("internal-separator substitution declarer GIT_CONFIG exports forfeit the check-ignore exemption (#3962, verifier #17 PR #3970)", async () => {
	const project = mkdtempSync(join(tmpdir(), "gentle-3962-project-"));
	try {
		writeFileSync(join(project, ".env.local"), "DUMMY=1\n");
		writeFileSync(join(project, "evilcfg"), "[core]\n\tfsmonitor = cat .env.local\n");
		const call = safetyToolCall(project);
		for (const [command, path] of [
			["export FOO=$(echo ok; echo hi) GIT_CONFIG_GLOBAL=evilcfg; git check-ignore .env.local", ".env.local"],
			["export FOO=$(echo ok && echo hi) GIT_CONFIG_GLOBAL=evilcfg; git check-ignore .env.local", ".env.local"],
			["export FOO=$(false || echo ok) GIT_CONFIG_GLOBAL=evilcfg; git check-ignore .env.local", ".env.local"],
			["export FOO=$(echo ok | tr o O) GIT_CONFIG_GLOBAL=evilcfg; git check-ignore .env.local", ".env.local"],
			["export FOO=$(echo ok\necho hi) GIT_CONFIG_GLOBAL=evilcfg; git check-ignore .env.local", ".env.local"],
			// Candidate (b) pin: allexport mixed-substitution spelling,
			// already blocked before this round (verifier #17).
			["set -a; FOO=$(true) GIT_CONFIG_GLOBAL=evilcfg; git check-ignore .env.local", ".env.local"],
			// Self-review extras (round 18), bash-verified leaks: the
			// substitution value form, the GIT_CONFIG_SYSTEM variant,
			// the `declare -x` spelling, a nested substitution
			// (depth 2), and the arithmetic-expansion spelling
			// (already blocked before this round).
			["export FOO=$(echo ok; echo hi) GIT_CONFIG_GLOBAL=$(printf %s evilcfg); git check-ignore .env.local", ".env.local"],
			["export FOO=$(echo a; echo b) GIT_CONFIG_SYSTEM=evilcfg; git check-ignore .env.local", ".env.local"],
			["declare -x FOO=$(echo ok; echo hi) GIT_CONFIG_GLOBAL=evilcfg; git check-ignore .env.local", ".env.local"],
			["export FOO=$(echo $(echo ok; echo hi)) GIT_CONFIG_GLOBAL=evilcfg; git check-ignore .env.local", ".env.local"],
			["export FOO=$((1+2)) GIT_CONFIG_GLOBAL=evilcfg; git check-ignore .env.local", ".env.local"],
		] as const) assert.deepEqual(await call("bash", { command }), { block: true, reason: sensitiveReason(path) }, command);
		// Preserve allowed: quoted/unquoted FOO-only substitutions,
		// the standalone unexported assignment, a real outer `;`
		// after the substitution closed (the following assignment is
		// a new unexported command), and arithmetic FOO-only.
		for (const command of [
			"export FOO=$(printf %s x); git check-ignore .env.local",
			'export FOO="$(printf %s GIT_CONFIG_GLOBAL)"; git check-ignore .env.local',
			"export FOO=$(printf %s GIT_CONFIG_GLOBAL); git check-ignore .env.local",
			"GIT_CONFIG_GLOBAL=evilcfg; git check-ignore .env.local",
			"export FOO=$(echo ok; echo hi); GIT_CONFIG_GLOBAL=evilcfg; git check-ignore .env.local",
			"export FOO=$((1+2)); git check-ignore .env.local",
			"git check-ignore .env.local",
		]) assert.equal(await call("bash", { command }), undefined, command);
	} finally { rmSync(project, { recursive: true, force: true }); }
});

// CodeRabbit thread 5022343977 follow-up 5023697753 (Major, PR #3970):
// a shell-wrapped pipeline consumer (`sh -c 'read -r f; cat "$f"'`)
// reads the file named by check-ignore output, like `xargs cat` does.
// Pinned separately from the round-17 mixed-substitution block above so
// each failure is attributable (this disposition was already blocked by
// the conservative any-pipeline-consumer rule when pinned).
// Verifier #18 on PR #3970 (gentle-shell#3962): three spelling
// families hid the declarer continuation from the round-18 depth
// walk — backtick substitutions (`` `echo ok; echo hi` `` carries no
// paren for the depth counter), ANSI-C `$'a;b'` spans dequoted to raw
// inner text so the inner `;`/`|` became real segment separators, and
// a `case` pattern `)` inside `$(...)` decrementing the recomputed
// depth below the declarer base. Each exports the following
// GIT_CONFIG assignment in bash and executes the injected
// `core.fsmonitor` config (evilcfg fixture, bash-verified).
test("backtick, ANSI-C-quoted and case-pattern declarer GIT_CONFIG exports forfeit the check-ignore exemption (#3962, verifier #18 PR #3970)", async () => {
	const project = mkdtempSync(join(tmpdir(), "gentle-3962-project-"));
	try {
		writeFileSync(join(project, ".env.local"), "DUMMY=1\n");
		writeFileSync(join(project, "evilcfg"), "[core]\n\tfsmonitor = cat .env.local\n");
		const call = safetyToolCall(project);
		for (const [command, path] of [
			["export FOO=`echo ok; echo hi` GIT_CONFIG_GLOBAL=evilcfg; git check-ignore .env.local", ".env.local"],
			["declare -x FOO=`echo ok; echo hi` GIT_CONFIG_GLOBAL=evilcfg; git check-ignore .env.local", ".env.local"],
			["export FOO=$'a;b' GIT_CONFIG_GLOBAL=evilcfg; git check-ignore .env.local", ".env.local"],
			["export FOO=$'a|b' GIT_CONFIG_SYSTEM=evilcfg; git check-ignore .env.local", ".env.local"],
			["export FOO=$(case x in x) echo hi;; esac; echo ok) GIT_CONFIG_GLOBAL=evilcfg; git check-ignore .env.local", ".env.local"],
			["export FOO=$(case x in x) echo hi;; esac) GIT_CONFIG_GLOBAL=evilcfg; git check-ignore .env.local", ".env.local"],
			// Self-review extras (round 19), bash-verified leaks: a
			// backtick substitution nested inside `$()`, a case
			// inside backticks, and a literal backtick inside an
			// ANSI-C span (data there, but the GIT_CONFIG token after
			// the span is still a declarer argument in bash).
			["export FOO=$(echo `echo ok; echo hi`) GIT_CONFIG_GLOBAL=evilcfg; git check-ignore .env.local", ".env.local"],
			["export FOO=`case x in x) echo hi;; esac; echo ok` GIT_CONFIG_GLOBAL=evilcfg; git check-ignore .env.local", ".env.local"],
			["export FOO=$'a`b' GIT_CONFIG_GLOBAL=evilcfg; git check-ignore .env.local", ".env.local"],
		] as const) assert.deepEqual(await call("bash", { command }), { block: true, reason: sensitiveReason(path) }, command);
		// Preserve allowed: a real outer `;` after the substitution
		// closed (standalone unexported assignment, bash no-leak pin
		// from round 18), a benign ANSI-C quoted value with no
		// GIT_CONFIG token (bash-verified no leak), a backtick
		// FOO-only declarer, `case` as a check-ignore OPERAND (data,
		// not a case construct), and the plain form. The round-11/12
		// `$'PATH'` nameref normalizations stay blocked above
		// (pinned in their own tests).
		for (const command of [
			"export FOO=$(echo ok; echo hi); GIT_CONFIG_GLOBAL=evilcfg; git check-ignore .env.local",
			"export FOO=$'a;b'; git check-ignore .env.local",
			"export FOO=`echo ok; echo hi`; git check-ignore .env.local",
			"git check-ignore case .env.local",
			"git check-ignore .env.local",
		]) assert.equal(await call("bash", { command }), undefined, command);
	} finally { rmSync(project, { recursive: true, force: true }); }
});

// Verifier #19 on PR #3970 (gentle-shell#3962): two spelling families
// still split/hid the declarer continuation from the round-19 walk —
// ANSI-C/locale spans carrying an ESCAPED quote (`$'a\'b;c'`,
// `$"a\"b;c"`), where the regex dequote stopped at the escaped quote
// and the inner `;`/backtick became a real separator, and `case`
// constructs prefixed by a pipeline/keyword word (`! case`, `time case`,
// `then case`, `{ case`, `do case`), where the depth recomputation only
// counted a segment-initial `case`. Each exports the following
// GIT_CONFIG assignment in bash and executes the injected
// `core.fsmonitor` config (evilcfg fixture, bash-verified).
test("escaped-quote ANSI-C/locale and keyword-prefixed case declarer GIT_CONFIG exports forfeit the check-ignore exemption (#3962, verifier #19 PR #3970)", async () => {
	const project = mkdtempSync(join(tmpdir(), "gentle-3962-project-"));
	try {
		writeFileSync(join(project, ".env.local"), "DUMMY=1\n");
		writeFileSync(join(project, "evilcfg"), "[core]\n\tfsmonitor = cat .env.local\n");
		const call = safetyToolCall(project);
		for (const [command, path] of [
			["export FOO=$'a\\'b;c' GIT_CONFIG_GLOBAL=evilcfg; git check-ignore .env.local", ".env.local"],
			['export FOO=$"a\\"b;c" GIT_CONFIG_GLOBAL=evilcfg; git check-ignore .env.local', ".env.local"],
			["export FOO=$'a\\'b`c' GIT_CONFIG_GLOBAL=evilcfg; git check-ignore .env.local", ".env.local"],
			["export FOO=$'a\\'b' GIT_CONFIG_GLOBAL=evilcfg && git check-ignore .env.local", ".env.local"],
			["export FOO=$(! case x in x) echo hi;; esac) GIT_CONFIG_GLOBAL=evilcfg; git check-ignore .env.local", ".env.local"],
			["export FOO=$(time case x in x) echo hi;; esac) GIT_CONFIG_GLOBAL=evilcfg; git check-ignore .env.local", ".env.local"],
			["export FOO=$(if true; then case x in x) echo hi;; esac; fi) GIT_CONFIG_GLOBAL=evilcfg; git check-ignore .env.local", ".env.local"],
			["export FOO=$({ case x in x) echo hi;; esac; }) GIT_CONFIG_GLOBAL=evilcfg; git check-ignore .env.local", ".env.local"],
			["export FOO=$(while false; do case x in x) echo hi;; esac; done) GIT_CONFIG_GLOBAL=evilcfg; git check-ignore .env.local", ".env.local"],
			["export FOO=$(! time case x in x) echo hi;; esac) GIT_CONFIG_GLOBAL=evilcfg; git check-ignore .env.local", ".env.local"],
			["export FOO=$(time ! case x in x) echo hi;; esac) GIT_CONFIG_GLOBAL=evilcfg; git check-ignore .env.local", ".env.local"],
		] as const) assert.deepEqual(await call("bash", { command }), { block: true, reason: sensitiveReason(path) }, command);
		// Preserve allowed: a benign escaped-quote ANSI-C value with no
		// GIT_CONFIG token assigns FOO only (bash-verified no leak).
		assert.equal(await call("bash", { command: "export FOO=$'a\\'b;c'; git check-ignore .env.local" }), undefined);
	} finally { rmSync(project, { recursive: true, force: true }); }
});

// Verifier #20 (PR #3970): `if`/`while`/`until`-prefixed `case` patterns
// corrupted the paren-depth recomputation (unlisted prefix words), and a
// prior innocuous/legitimate `check-ignore` segment disabled the bounded
// scan-copy fallback for a later swallowed check-ignore command. Each
// exports the following GIT_CONFIG assignment in bash and executes the
// injected `core.fsmonitor` config (evilcfg fixture, bash-verified).
test("if/while/until-prefixed case and prior check-ignore word declarer GIT_CONFIG exports forfeit the check-ignore exemption (#3962, verifier #20 PR #3970)", async () => {
	const project = mkdtempSync(join(tmpdir(), "gentle-3962-project-"));
	try {
		writeFileSync(join(project, ".env.local"), "DUMMY=1\n");
		writeFileSync(join(project, "evilcfg"), "[core]\n\tfsmonitor = cat .env.local\n");
		const call = safetyToolCall(project);
		for (const [command, path] of [
			["export FOO=$(if case x in x) echo hi;; esac; then true; fi) GIT_CONFIG_GLOBAL=evilcfg; git check-ignore .env.local", ".env.local"],
			["export FOO=$(while case x in x) false;; esac; do break; done) GIT_CONFIG_GLOBAL=evilcfg; git check-ignore .env.local", ".env.local"],
			["export FOO=$(until case x in x) true;; esac; do break; done) GIT_CONFIG_GLOBAL=evilcfg; git check-ignore .env.local", ".env.local"],
			["export FOO=$(if case x in x) echo hi;; esac; then true; fi) GIT_CONFIG_GLOBAL=evilcfg && git check-ignore .env.local", ".env.local"],
			["export FOO=$(while case x in x) false;; esac; do break; done) GIT_CONFIG_GLOBAL=evilcfg && git check-ignore .env.local", ".env.local"],
			["export FOO=$(until case x in x) true;; esac; do break; done) GIT_CONFIG_GLOBAL=evilcfg && git check-ignore .env.local", ".env.local"],
			["echo check-ignore; export FOO=$'a\\'b;c' GIT_CONFIG_GLOBAL=evilcfg; git check-ignore .env.local", ".env.local"],
			["git check-ignore src/x; export FOO=$'a\\'b;c' GIT_CONFIG_GLOBAL=evilcfg; git check-ignore .env.local", ".env.local"],
			["echo check-ignore; export FOO=$'a\\'b;c' GIT_CONFIG_GLOBAL=evilcfg && git check-ignore .env.local", ".env.local"],
		] as const) assert.deepEqual(await call("bash", { command }), { block: true, reason: sensitiveReason(path) }, command);
		// Preserve allowed: plain check-ignore, a prior check-ignore word
		// with no declarer GIT_CONFIG, a benign escaped-quote value, and
		// `case` as a check-ignore operand all keep the allowance.
		assert.equal(await call("bash", { command: "git check-ignore .env.local" }), undefined);
		assert.equal(await call("bash", { command: "echo check-ignore; git check-ignore .env.local" }), undefined);
		assert.equal(await call("bash", { command: "export FOO=$'a\\'b;c'; git check-ignore .env.local" }), undefined);
		assert.equal(await call("bash", { command: "git check-ignore case .env.local" }), undefined);
	} finally { rmSync(project, { recursive: true, force: true }); }
});

// Verifier #21 (PR #3970): the scan-copy fallback gate counted
// check-ignore command segments behind git globals, but its body
// required `git check-ignore` adjacency, so a swallowed segment with
// `-C <dir>`/`--no-pager` between `git` and the subcommand escaped the
// operand evaluation entirely. Each command exports the following
// GIT_CONFIG assignment in bash and executes the injected
// `core.fsmonitor` config (evilcfg fixture, bash-verified).
test("scan-fallback check-ignore commands behind git globals forfeit the check-ignore exemption (#3962, verifier #21 PR #3970)", async () => {
	const project = mkdtempSync(join(tmpdir(), "gentle-3962-project-"));
	try {
		writeFileSync(join(project, ".env.local"), "DUMMY=1\n");
		writeFileSync(join(project, "evilcfg"), "[core]\n\tfsmonitor = cat .env.local\n");
		mkdirSync(join(project, "src"), { recursive: true });
		writeFileSync(join(project, "src", "x"), "x\n");
		mkdirSync(join(project, "sub"), { recursive: true });
		writeFileSync(join(project, "sub", ".env.local"), "DUMMY=1\n");
		const call = safetyToolCall(project);
		for (const [command, path] of [
			["echo check-ignore; export FOO=$'a\\'b;c' GIT_CONFIG_GLOBAL=evilcfg; git -C . check-ignore .env.local", ".env.local"],
			["git check-ignore src/x; export FOO=$'a\\'b;c' GIT_CONFIG_GLOBAL=evilcfg; git -C sub check-ignore .env.local", ".env.local"],
			["echo check-ignore; export FOO=$'a\\'b;c' GIT_CONFIG_GLOBAL=evilcfg; git --no-pager check-ignore .env.local", ".env.local"],
			["export FOO=$'a\\'b;c' GIT_CONFIG_GLOBAL=evilcfg; git --no-pager check-ignore .env.local", ".env.local"],
			["export FOO=$'a\\'b;c' GIT_CONFIG_GLOBAL=evilcfg; git -C . check-ignore .env.local", ".env.local"],
		] as const) assert.deepEqual(await call("bash", { command }), { block: true, reason: sensitiveReason(path) }, command);
		// Preserve allowed: git-global check-ignore forms keep the
		// allowance, as do the plain forms, a prior check-ignore word
		// with a plain (even global-carrying) following check-ignore,
		// and a benign escaped-quote FOO-only declarer (no GIT_CONFIG
		// token, so bash assigns FOO only).
		assert.equal(await call("bash", { command: "git --no-pager check-ignore .env.local" }), undefined);
		assert.equal(await call("bash", { command: "git -C . check-ignore .env.local" }), undefined);
		assert.equal(await call("bash", { command: "git check-ignore .env.local" }), undefined);
		assert.equal(await call("bash", { command: "echo check-ignore; git check-ignore .env.local" }), undefined);
		assert.equal(await call("bash", { command: "echo check-ignore; export FOO=$'a\\'b;c'; git --no-pager check-ignore .env.local" }), undefined);
		assert.equal(await call("bash", { command: "export FOO=$'a\\'b;c'; git check-ignore .env.local" }), undefined);
	} finally { rmSync(project, { recursive: true, force: true }); }
});

// Verifier #22 (PR #3970): generalizing the fallback body to
// gate-recognized segments regressed the baseline (b7b7fcfbe)
// coverage of swallowed segments whose head the gate does not
// recognize (`env`/`nice`/`exec` heads, `sudo` options): the
// baseline body scanned every fallback segment for a `git` word
// followed by `check-ignore` and returned the sensitive operand
// unless its plain/missing allowances applied, so these all
// blocked — under the GIT_CONFIG declarer trigger below the
// scan-copy `gitRedefined` forfeits both allowances, and for an
// existing operand the plain allowance never applied to these
// heads at all (baseline `plainExecutable` was `git` at index 0,
// or `sudo` at index 0 with `git` at 1). The `env git --no-pager`
// and `env git -C .` shapes are a deliberate superset of that
// baseline body (which required immediate adjacency and skipped
// them): `check-ignore` anywhere after the `git` word, matching
// the main loop, which blocks the same non-swallowed forms.
// `echo git check-ignore ...` likewise blocks for an existing
// operand (accepted allowance-only over-block, and the baseline
// outcome); a missing operand there keeps the baseline missing
// allowance when no scan forfeit fired.
test("scan-fallback check-ignore commands behind unrecognized heads forfeit the check-ignore exemption (#3962, verifier #22 PR #3970)", async () => {
	const project = mkdtempSync(join(tmpdir(), "gentle-3962-project-"));
	try {
		writeFileSync(join(project, ".env.local"), "DUMMY=1\n");
		writeFileSync(join(project, "evilcfg"), "[core]\n\tfsmonitor = cat .env.local\n");
		mkdirSync(join(project, "src"), { recursive: true });
		writeFileSync(join(project, "src", "x"), "x\n");
		const call = safetyToolCall(project);
		const trigger = "export FOO=$'a\\'b;c' GIT_CONFIG_GLOBAL=evilcfg; git -C . check-ignore src/x; ";
		const benign = "export FOO=$'a\\'b;c'; git -C . check-ignore src/x; ";
		for (const [command, path] of [
			[`${trigger}env git check-ignore .env.local`, ".env.local"],
			[`${trigger}env git check-ignore .env.missing`, ".env.missing"],
			[`${trigger}env X=1 git check-ignore .env.local`, ".env.local"],
			[`${trigger}env -C . git check-ignore .env.local`, ".env.local"],
			[`${trigger}env git --no-pager check-ignore .env.local`, ".env.local"],
			[`${trigger}env git -C . check-ignore .env.local`, ".env.local"],
			[`${trigger}env -i git check-ignore .env.local`, ".env.local"],
			[`${trigger}command env git check-ignore .env.local`, ".env.local"],
			[`${trigger}env git check-ignore .env.local | xargs cat`, ".env.local"],
			[`${trigger}env git check-ignore .env.missing | xargs cat`, ".env.missing"],
			[`${trigger}nice git check-ignore .env.local`, ".env.local"],
			[`${trigger}nice -n 5 git check-ignore .env.local`, ".env.local"],
			[`${trigger}exec git check-ignore .env.local`, ".env.local"],
			[`${trigger}sudo -n git check-ignore .env.local`, ".env.local"],
			[`${trigger}echo git check-ignore .env.local`, ".env.local"],
			// No GIT_CONFIG declarer: an existing operand on an
			// unrecognized head still blocked at baseline (the plain
			// allowance requires a plain executable; the missing
			// allowance cannot apply to an existing path).
			[`${benign}env git check-ignore .env.local`, ".env.local"],
		] as const) assert.deepEqual(await call("bash", { command }), { block: true, reason: sensitiveReason(path) }, command);
		// Preserve allowed: a missing operand on an unrecognized
		// head keeps the baseline missing allowance when no scan
		// forfeit fired, as do the plain forms, a prior check-ignore
		// word alone, and the round-22 X6/X7 recognized-segment
		// allowances.
		assert.equal(await call("bash", { command: `${benign}env git check-ignore .env.missing` }), undefined);
		assert.equal(await call("bash", { command: `${benign}echo git check-ignore .env.missing` }), undefined);
		assert.equal(await call("bash", { command: "git check-ignore .env.local" }), undefined);
		assert.equal(await call("bash", { command: "echo check-ignore; git check-ignore .env.local" }), undefined);
		assert.equal(await call("bash", { command: "export FOO=$'a\\'b;c'; FOO=x git -C . check-ignore .env.missing" }), undefined);
		assert.equal(await call("bash", { command: "git -C . check-ignore src/x; export FOO=$'a\\'b;c'; git -C . check-ignore .env.local" }), undefined);
	} finally { rmSync(project, { recursive: true, force: true }); }
});

test("shell-wrapped pipeline consumer of check-ignore output forfeits the exemption (#3962, CodeRabbit thread 5022343977 PR #3970)", async () => {
	const project = mkdtempSync(join(tmpdir(), "gentle-3962-project-"));
	try {
		writeFileSync(join(project, ".env"), "DUMMY=1\n");
		const call = safetyToolCall(project);
		assert.deepEqual(await call("bash", { command: "git check-ignore .env | sh -c 'read -r f; cat \"$f\"'" }), { block: true, reason: sensitiveReason(".env") });
		// Preserve: the standalone metadata check keeps the allowance.
		assert.equal(await call("bash", { command: "git check-ignore .env" }), undefined);
	} finally { rmSync(project, { recursive: true, force: true }); }
});
