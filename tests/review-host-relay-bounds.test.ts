import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	REVIEW_HOST_RELAY_FAILURE,
	ReviewHostRelayError,
	runReviewHostRelaySlot,
	type ReviewHostRelayRequest,
} from "../lib/review-host-relay.ts";

// The relay's first argument is "review": use that as the Node entrypoint
// instead of relying on Unix shebang execution on Windows.
const FAKE_CLI = `
const fs = require("node:fs");
const stage = process.argv.includes("--materialize=true") ? "materialize" : "submit";
if (stage === "submit") fs.writeFileSync("submitted", process.argv.at(-1).slice("--input=".length));
if (stage === process.env.FLOOD_STAGE) {
	process[process.env.FLOOD_STREAM].write(Buffer.alloc(Number(process.env.FLOOD_BYTES), 0xff));
}
if (stage !== process.env.FLOOD_STAGE || process.env.FLOOD_STREAM === "stderr") {
	process.stdout.write(stage === "materialize" ? "prompt" : "accepted");
}
`;

function request(t: test.TestContext, stage: string, stream: string, bytes: number): ReviewHostRelayRequest {
	const targetCwd = mkdtempSync(join(tmpdir(), "relay-bounds-"));
	t.after(() => rmSync(targetCwd, { recursive: true, force: true }));
	writeFileSync(join(targetCwd, "review"), FAKE_CLI);
	return {
		targetCwd,
		gentleAiExecutable: process.execPath,
		environment: { ...process.env, FLOOD_STAGE: stage, FLOOD_STREAM: stream, FLOOD_BYTES: String(bytes) },
		captureArgumentTokens: ["--materialize=true"],
		submission: {
			operationToken: "capture-result",
			argumentTokens: ["--input={{value}}"],
			values: [{ slot: "reviewer_result", domain: "artifact_path_or_stdin", substitutionLocation: 0 }],
		},
		reviewerRegistry: {
			find: () => ({ id: "gpt-5", provider: "openai", reasoning: true }) as never,
			getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test" }),
		},
		selection: "openai/gpt-5",
		routingKey: "review-reliability",
	};
}

const LIMIT = 16 * 1024 * 1024;

test("a prompt exactly at the byte limit reaches the reviewer intact", async (t) => {
	const result = await runReviewHostRelaySlot(request(t, "materialize", "stdout", LIMIT), async ({ prompt }) => {
		assert.equal(prompt.length, LIMIT);
		assert.equal(prompt.at(-1), 0xff);
		return { kind: "text", text: "result", reviewerModel: "openai/gpt-5" };
	});
	assert.equal(result.submission, "accepted");
});

for (const stage of ["materialize", "submit"]) {
	for (const stream of ["stdout", "stderr"]) {
		test(`relay rejects oversized ${stage} ${stream} without accepting partial output`, async (t) => {
			const input = request(t, stage, stream, LIMIT + 1);
			let reviews = 0;
			await assert.rejects(runReviewHostRelaySlot(input, async () => {
				reviews++;
				return { kind: "text", text: "result", reviewerModel: "openai/gpt-5" };
			}), (error) => {
				assert.ok(error instanceof ReviewHostRelayError);
				assert.equal(error.stage, stage);
				assert.equal(error.kind, stage === "submit" ? REVIEW_HOST_RELAY_FAILURE.SUBMISSION_REFUSED : REVIEW_HOST_RELAY_FAILURE.MATERIALIZE_FAILED);
				assert.match(error.message, new RegExp(stream + " exceeded .*byte"));
				assert.equal(error.stderr, "");
				assert.equal(error.mutationOutcome, stage === "submit" ? "unknown" : "none");
				return true;
			});
			assert.equal(reviews, stage === "submit" ? 1 : 0);
			const marker = join(input.targetCwd!, "submitted");
			if (stage === "submit") assert.equal(existsSync(readFileSync(marker, "utf8")), false);
			else assert.equal(existsSync(marker), false);
		});
	}
}
