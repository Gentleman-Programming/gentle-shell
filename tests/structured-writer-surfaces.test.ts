import assert from "node:assert/strict";
import test from "node:test";
import { rejectUndocumentedWriterLaunch, rejectUnscopedBoundedWriterDispatch } from "../lib/bounded-writer-admission.ts";

test("structured writer surfaces admit only path entries and never override Markdown", () => {
	const writer = { agent: "worker", task: "Write the app.", allowed_edit_surfaces: ["src/*.ts", "`docs/a b.md`"] };
	assert.equal(rejectUnscopedBoundedWriterDispatch(writer), undefined);
	for (const invalid of [null, [], "src/a", [7], [""], ["../a"], ["C:\\a"], ["."], ["**/*"], ["- src/a"], ["src/a (generated)"], ["src/a\n## Return"], ["src/a\u2028other"]]) {
		assert.match(rejectUnscopedBoundedWriterDispatch({ ...writer, allowed_edit_surfaces: invalid })?.reason ?? "", /allowed_edit_surfaces/);
	}
	for (const key of ["task", "context"]) {
		assert.ok(rejectUnscopedBoundedWriterDispatch({ ...writer, [key]: "Write\n## Allowed edit surfaces\nother/a" }));
	}
});

test("parallel admission compares structured writer claims against Markdown and rejects malformed batches", () => {
	const writer = { agent: "gentle-ai-worker", task: "Write", allowed_edit_surfaces: ["src/*.ts"] };
	const denied = (other: object) => rejectUndocumentedWriterLaunch(writer, {
		root: ".", contextUsage: undefined,
		sameMessageCalls: [writer, { agent: "worker", ...other }].map(args => ({ name: "subagent_run", arguments: args })),
	});
	assert.equal(denied({ task: "Write\n## Allowed edit surfaces\ndocs/index.md" }), undefined);
	assert.ok(denied({ task: "Write\n## Allowed edit surfaces\nsrc/app.ts" }));
	assert.ok(denied({ task: "Write", allowed_edit_surfaces: ["docs/a (only)"] }));
});
