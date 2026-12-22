import assert from "node:assert/strict";
import test from "node:test";
import { createPassiveIntercomInbox, PASSIVE_INTERCOM_MESSAGE_BYTES } from "../lib/passive-intercom-inbox.ts";

const ACTIVATION = "receiving-activation-1";

test("admission acknowledges queueing only; a local drain returns verbatim messages in order once", () => {
	const inbox = createPassiveIntercomInbox(ACTIVATION);
	assert.deepEqual(inbox.drainLocal(), []);

	assert.equal(inbox.admit(ACTIVATION, " First message\n"), "admitted");
	assert.equal(inbox.admit(ACTIVATION, "Second message"), "admitted");

	assert.deepEqual(inbox.drainLocal(), [" First message\n", "Second message"]);
	assert.deepEqual(inbox.drainLocal(), []);
});

// F1 T3 (D2): text up to 64 KiB is inline; above that the daemon makes it an attachment first.
test("admission bounds UTF-8 bytes at 64 KiB, rejects non-text and blank input, and keeps only valid messages", () => {
	const inbox = createPassiveIntercomInbox(ACTIVATION);
	assert.equal(PASSIVE_INTERCOM_MESSAGE_BYTES, 64 * 1024);
	const limit = "🙂".repeat(16 * 1024);
	assert.equal(inbox.admit(ACTIVATION, { text: "not a string" }), "invalid-message");
	assert.equal(inbox.admit(ACTIVATION, ""), "invalid-message");
	assert.equal(inbox.admit(ACTIVATION, " \t\n"), "invalid-message");
	assert.equal(inbox.admit(ACTIVATION, limit + "x"), "invalid-message");
	assert.equal(inbox.admit(ACTIVATION, limit), "admitted");
	assert.deepEqual(inbox.drainLocal(), [limit]);
});

test("a full inbox rejects new messages without eviction and draining restores capacity", () => {
	const inbox = createPassiveIntercomInbox(ACTIVATION);
	const firstBatch = Array.from({ length: 32 }, (_, i) => `message ${i}`);
	for (const message of firstBatch) assert.equal(inbox.admit(ACTIVATION, message), "admitted");
	assert.equal(inbox.admit(ACTIVATION, "overflow"), "full");
	assert.deepEqual(inbox.drainLocal(), firstBatch);
	assert.equal(inbox.admit(ACTIVATION, "after drain"), "admitted");
	assert.deepEqual(inbox.drainLocal(), ["after drain"]);
});

test("closing an activation discards unread messages and prevents delivery to it or via a replacement", () => {
	const first = createPassiveIntercomInbox(ACTIVATION);
	const replacementActivation = "receiving-activation-2";
	assert.equal(first.admit(replacementActivation, "wrong activation"), "inactive");
	assert.equal(first.admit(ACTIVATION, "unread before close"), "admitted");
	first.close();
	first.close();
	assert.equal(first.admit(ACTIVATION, "late delivery"), "inactive");
	assert.deepEqual(first.drainLocal(), []);

	const replacement = createPassiveIntercomInbox(replacementActivation);
	assert.equal(replacement.admit(ACTIVATION, "stale delivery"), "inactive");
	assert.equal(replacement.admit(replacementActivation, "fresh delivery"), "admitted");
	assert.deepEqual(replacement.drainLocal(), ["fresh delivery"]);
});
