import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

// path-consent-reads-and-children S4: the texts that describe the rules no longer state the old ones.
const read = (path: string) => readFileSync(join(import.meta.dirname, "..", path), "utf8");

test("docs and the primary prompt no longer state the pre-S1/S2 rules (S4)", () => {
	assert.doesNotMatch(read("docs/yolo-mode.md"), /Children never inherit Super Yolo/);
	assert.doesNotMatch(read("assets/orchestrator.md"), /ask before any read or write outside/);
});
