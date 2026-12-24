import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEventBus, createExtensionRuntime, ExtensionRunner, SessionManager, type ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { loadExtensionFromFactory } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js";
import { createGentleAiExtension } from "../extensions/gentle-ai.ts";
import { writePermissionModePolicy } from "../lib/permission-mode-policy.ts";
import { discoverYoloUiAdapter, MODE_STATUS_KEY } from "../lib/yolo-session-policy.ts";

type Adapter = NonNullable<Awaited<ReturnType<typeof discoverYoloUiAdapter>>>;

/** The real extension, plus one that reads the mode from its own session_start hook, as the tower does. */
async function harness(t: test.TestContext, readerFirst: boolean) {
	const home = mkdtempSync(join(tmpdir(), "yolo-start-order-"));
	// Startup also reads these from the process, to migrate settings and install assets.
	const isolated = { GENTLE_PI_CONFIG_HOME: home, GENTLE_PI_AGENT_HOME: join(home, "agent") };
	const previous = Object.keys(isolated).map(key => [key, process.env[key]] as const);
	Object.assign(process.env, isolated);
	t.after(() => {
		for (const [key, value] of previous) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		rmSync(home, { recursive: true, force: true });
	});
	writePermissionModePolicy("super-yolo", { gentlePiConfigHome: home });
	const cwd = process.cwd(), bus = createEventBus(), runtime = createExtensionRuntime();
	let adapter: Adapter | undefined;
	const ai = await loadExtensionFromFactory(createGentleAiExtension({ nativeReviewCli: null, candidateViews: null, processEnv: { GENTLE_PI_CONFIG_HOME: home } }), cwd, bus, runtime);
	const reader = await loadExtensionFromFactory(pi => {
		pi.on("session_start", async (_event, ctx) => {
			adapter = await discoverYoloUiAdapter(pi, ctx);
			await adapter?.readSnapshot?.();
		});
	}, cwd, bus, runtime);
	const runner = new ExtensionRunner(readerFirst ? [reader, ai] : [ai, reader], runtime, cwd, SessionManager.inMemory(cwd), {} as never);
	t.after(() => runner.invalidate());
	const statuses = new Map<string, string | undefined>();
	runner.setUIContext({ notify() {}, setStatus: (key: string, text?: string) => statuses.set(key, text), setWidget() {}, getAllThemes: () => [{ name: "test" }] } as unknown as ExtensionUIContext, "tui");
	runner.bindCommandContext();
	const start = (reason: "startup" | "reload") => runner.emit({ type: "session_start", reason });
	const status = async () => {
		await runner.getCommand("gentle:yolo")?.handler("status", runner.createCommandContext());
		return statuses.get(MODE_STATUS_KEY);
	};
	const read = async () => (await adapter?.readSnapshot?.())?.mode;
	return { runner, start, status, read };
}

for (const readerFirst of [false, true]) {
	const order = readerFirst ? "before" : "after";
	test(`a new session gets the saved default when the mode is read ${order} the policy starts (#4044)`, async t => {
		const { start, status, read } = await harness(t, readerFirst);
		await start("startup");
		assert.equal(await status(), "Permissions: SUPER-YOLO");
		assert.equal(await read(), "super-yolo", "the reader reports the mode the session is in");
	});

	test(`a reload does not replay the saved default when the mode is read ${order} the policy starts`, async t => {
		const { runner, start, status, read } = await harness(t, readerFirst);
		await start("startup");
		await runner.emit({ type: "session_shutdown", reason: "reload" });
		await start("reload");
		assert.equal(await status(), "Permissions: NORMAL");
		assert.equal(await read(), "normal");
	});

	test(`a start without a shutdown still revokes when the mode is read ${order} the policy starts`, async t => {
		const { start, status } = await harness(t, readerFirst);
		await start("startup");
		await start("startup");
		assert.equal(await status(), "Permissions: NORMAL");
	});
}

test("a mode a person chose before the policy starts is revoked, not kept", async t => {
	const { runner, start, status } = await harness(t, true);
	await runner.getCommand("gentle:yolo")?.handler("enable", runner.createCommandContext());
	assert.equal(await status(), "Permissions: YOLO");
	await start("startup");
	assert.equal(await status(), "Permissions: NORMAL");
});
