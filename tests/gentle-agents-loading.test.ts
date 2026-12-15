import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

// Keep this test in a fresh module graph: the TUI tests import the views themselves.
test("loading gentle-agents does not load terminal-only overlays", async () => {
	const loaded: string[] = [];
	const observer = registerHooks({
		load(url, context, next) {
			if (/\/lib\/(agents|jobs)-view\.ts$/.test(url)) loaded.push(url);
			return next(url, context);
		},
	});
	try {
		const extension = await import("../extensions/gentle-agents.ts");
		assert.equal(typeof extension.default, "function");
		assert.deepEqual(loaded, []);
	} finally {
		observer.deregister();
	}
});
