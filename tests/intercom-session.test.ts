import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { connectIntercomLocal, startIntercomLocalIpc } from "../lib/intercom-local-ipc.ts";
import { INTERCOM_INBOX_CUSTOM_TYPE, INTERCOM_INBOX_LABEL } from "../lib/intercom-inbox-read.ts";
import { createIntercomSession } from "../lib/intercom-session.ts";

// The /gentle:intercom command through the session's own surface, against the
// daemon's real local socket. Turn-time reads run in the Pi lifecycle tests.

const OFF = { level: "info", text: "Intercom is off. Run /gentle:intercom on <alias> to let linked machines reach this session." };
const USAGE = { level: "warning", text: "Usage: /gentle:intercom on <alias> | off | status" };

function socketIn(t: TestContext): string {
	const dir = mkdtempSync(join(tmpdir(), "gentle-intercom-session-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return join(dir, "intercom.sock");
}

describe("intercom session opt-in", { skip: process.platform === "win32" && "the intercom local socket is unix-only" }, () => {
	test("without a daemon, on names the serve command and the session stays off", async (t) => {
		const intercom = createIntercomSession(async () => socketIn(t));
		assert.deepEqual(await intercom.command("on Backend"), {
			level: "warning",
			text: "No intercom daemon is running for this agent home. Start one with `gentle-shell intercom serve --bind <host:port>`, then run /gentle:intercom on <alias> again.",
		});
		assert.deepEqual(await intercom.command("status"), OFF);
		assert.equal(await intercom.read(), undefined);
	});

	test("on registers a fresh activation, status reports it, and off ends it", async (t) => {
		const path = socketIn(t);
		const daemon = await startIntercomLocalIpc(path);
		t.after(() => daemon.close());
		const intercom = createIntercomSession(async () => path);
		t.after(() => intercom.close());
		for (const args of ["", "on", "on   ", "bogus", "off now"]) assert.deepEqual(await intercom.command(args), USAGE, args);
		assert.deepEqual(daemon.registrations(), []);

		const on = await intercom.command("  on Backend  ");
		const [first] = daemon.registrations();
		assert.equal(first?.alias, "Backend");
		assert.match(first!.activationId, /^[0-9a-f-]{36}$/);
		assert.deepEqual(on, { level: "info", text: `Intercom on as Backend (activation ${first!.activationId}). Linked machines can list and message this session; their messages are shown on your next turn, never sooner.` });
		assert.deepEqual(await intercom.command("status"), { level: "info", text: `Intercom is on as Backend (activation ${first!.activationId}).` });
		assert.deepEqual(await intercom.command("on Other"), { level: "warning", text: "Intercom is already on as Backend; run /gentle:intercom off first." });
		assert.deepEqual(daemon.registrations(), [first]);

		assert.deepEqual(await intercom.command("off"), { level: "info", text: "Intercom off: linked machines no longer see this session, and unread messages were discarded." });
		assert.deepEqual(daemon.registrations(), []);
		assert.deepEqual(await intercom.command("off"), { level: "info", text: "Intercom is already off." });
		await intercom.command("on Backend");
		assert.notEqual(daemon.registrations()[0]?.activationId, first!.activationId, "each opt-in gets a new activation id");
	});

	test("a read shows each message's sender beside its text, cleaned of control and bidi characters, also across a capped batch", async (t) => {
		const path = socketIn(t);
		const daemon = await startIntercomLocalIpc(path);
		t.after(() => daemon.close());
		const intercom = createIntercomSession(async () => path);
		t.after(() => intercom.close());
		await intercom.command("on Backend");
		const activationId = daemon.registrations()[0]!.activationId;
		const senders = [{ deviceId: "dev_a", name: "work\u202ebox\u0007" }, { deviceId: "dev_b", name: "tars" }];
		for (let index = 0; index < 10; index += 1) assert.equal(daemon.admit(activationId, `m${index}`, senders[index % 2]!), "admitted");
		const shown = (indexes: number[]) => JSON.stringify(indexes.map((index) => ({ from: index % 2 ? "tars" : "work box", text: `m${index}` })));
		assert.deepEqual(await intercom.read(), {
			customType: INTERCOM_INBOX_CUSTOM_TYPE,
			body: `${INTERCOM_INBOX_LABEL}\n${shown([0, 1, 2, 3, 4, 5, 6, 7])}\n… 2 more intercom messages are waiting; they will be shown on your next turn`,
		});
		assert.deepEqual(await intercom.read(), { customType: INTERCOM_INBOX_CUSTOM_TYPE, body: `${INTERCOM_INBOX_LABEL}\n${shown([8, 9])}` });
		assert.equal(await intercom.read(), undefined);
	});

	test("a refused registration reports the daemon's reason and leaves the session off", async (t) => {
		const path = socketIn(t);
		const daemon = await startIntercomLocalIpc(path);
		t.after(() => daemon.close());
		const holder = await connectIntercomLocal(path);
		t.after(() => holder.close());
		assert.deepEqual(await holder.register("someone-else", "Backend"), { ok: true });
		const intercom = createIntercomSession(async () => path);
		assert.deepEqual(await intercom.command("on Backend"), { level: "warning", text: "Intercom opt-in refused: alias is already registered" });
		assert.deepEqual(await intercom.command("status"), OFF);
		assert.deepEqual(daemon.registrations(), [{ activationId: "someone-else", alias: "Backend" }]);
	});
});
