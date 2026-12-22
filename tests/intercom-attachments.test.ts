import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { createIntercomAttachments, INTERCOM_ATTACHMENTS, intercomAttachmentsDir } from "../lib/intercom-daemon.ts";

// F1 T3 (S3, D3): a message over 64 KiB lands as a quarantined file under the agent
// home, `intercom/inbox/`. The store through its public surface; the clock is injected.

const KIB = 1024;
const HOUR = 60 * 60_000;

function home(t: TestContext): string {
	const root = mkdtempSync(join(tmpdir(), "gentle-intercom-attachments-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	return join(root, "agent");
}

const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

describe("intercom attachments", { skip: process.platform === "win32" && "POSIX modes are not enforced on Windows" }, () => {
	test("an attachment is a 0600 file with a random name in a 0700 folder under the agent home, and its reference states size and sha256", (t) => {
		const agentHome = home(t);
		const dir = intercomAttachmentsDir(agentHome);
		assert.equal(dir, join(agentHome, "intercom", "inbox"));
		const attachments = createIntercomAttachments({ dir, now: () => 1_000_000 });
		const bytes = Buffer.from("log line\n".repeat(200 * KIB / 9));
		const first = attachments.store(bytes, "dev_a");
		const second = attachments.store(bytes, "dev_a");
		assert.ok(typeof first === "object" && typeof second === "object");
		assert.deepEqual(first, { path: first.path, bytes: bytes.length, sha256: sha(bytes) });
		assert.equal(dirname(first.path), dir);
		assert.match(basename(first.path), /^[0-9a-f]{32}\.txt$/);
		assert.notEqual(first.path, second.path, "each attachment gets its own random name");
		assert.deepEqual(readFileSync(first.path), bytes);
		assert.equal(statSync(first.path).mode & 0o777, 0o600);
		assert.equal(statSync(dir).mode & 0o777, 0o700);
		assert.equal(statSync(dirname(dir)).mode & 0o777, 0o700);
		attachments.discard(second);
		assert.deepEqual(readdirSync(dir), [basename(first.path)]);
	});

	test("the folder must be a real directory: a symlink in its place refuses every attachment and writes nothing", (t) => {
		const agentHome = home(t);
		const elsewhere = join(dirname(agentHome), "elsewhere");
		mkdirSync(elsewhere, { recursive: true });
		mkdirSync(join(agentHome, "intercom"), { recursive: true });
		symlinkSync(elsewhere, intercomAttachmentsDir(agentHome));
		const attachments = createIntercomAttachments({ dir: intercomAttachmentsDir(agentHome) });
		assert.throws(() => attachments.store(Buffer.from("x".repeat(100 * KIB)), "dev_a"), /must be a real directory only its owner can access/);
		assert.deepEqual(readdirSync(elsewhere), []);
	});

	test("the retention sweep removes attachments 24 hours old and leaves newer ones and files it did not write", (t) => {
		const agentHome = home(t);
		const dir = intercomAttachmentsDir(agentHome);
		const clock = { now: 10 * 24 * HOUR };
		const attachments = createIntercomAttachments({ dir, now: () => clock.now });
		assert.equal(INTERCOM_ATTACHMENTS.retentionMs, 24 * HOUR);
		const old = attachments.store(Buffer.from("old"), "dev_a");
		clock.now += 12 * HOUR;
		const newer = attachments.store(Buffer.from("newer"), "dev_a");
		assert.ok(typeof old === "object" && typeof newer === "object");
		// A file the owner put there by hand, as old as can be: never the sweep's to remove.
		const own = join(dir, "notes.txt");
		writeFileSync(own, "mine");
		utimesSync(own, 0, 0);
		clock.now += 12 * HOUR - 1;
		attachments.sweep();
		assert.ok(existsSync(old.path), "one millisecond before 24 hours it stays");
		clock.now += 1;
		attachments.sweep();
		assert.equal(existsSync(old.path), false, "at 24 hours it is removed");
		assert.ok(existsSync(newer.path));
		assert.ok(existsSync(own));
		clock.now += 12 * HOUR;
		attachments.sweep();
		assert.deepEqual(readdirSync(dir), ["notes.txt"]);
	});

	test("the disk cap and the per-sender bound refuse a new attachment as attachments-full and write nothing, until older ones expire", (t) => {
		const agentHome = home(t);
		const dir = intercomAttachmentsDir(agentHome);
		assert.deepEqual([INTERCOM_ATTACHMENTS.maxTotalBytes, INTERCOM_ATTACHMENTS.maxSenderBytes], [256 * 1024 * KIB, 64 * 1024 * KIB]);
		const clock = { now: 1_000_000 };
		const attachments = createIntercomAttachments({ dir, now: () => clock.now, maxTotalBytes: 300 * KIB, maxSenderBytes: 150 * KIB });
		const payload = Buffer.alloc(100 * KIB, "a");
		assert.equal(typeof attachments.store(payload, "dev_a"), "object");
		assert.equal(attachments.store(payload, "dev_a"), "attachments-full", "dev_a would hold 200 KiB, past its 150 KiB");
		assert.equal(typeof attachments.store(payload, "dev_b"), "object");
		assert.equal(typeof attachments.store(payload, "dev_c"), "object");
		assert.equal(attachments.store(Buffer.from("x"), "dev_d"), "attachments-full", "300 KiB are held: one more byte is past the cap");
		assert.equal(readdirSync(dir).length, 3, "a refusal writes nothing");
		clock.now += INTERCOM_ATTACHMENTS.retentionMs;
		assert.equal(typeof attachments.store(payload, "dev_d"), "object", "expired attachments free their space");
		assert.equal(readdirSync(dir).length, 1);
	});
});
