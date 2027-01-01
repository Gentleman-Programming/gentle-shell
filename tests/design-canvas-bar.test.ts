import assert from "node:assert/strict";
import test from "node:test";
import { loadCanvas, withClass } from "./support/design-canvas-dom.ts";

test("the Comments button counts the open comments, and a pin opens the closed panel", async () => {
	const comment = { id: "abc123", file: "01-a.html", selector: "h1", excerpt: "First", comment: "Update", status: "open", sentAt: null };
	const canvas = await loadCanvas(300, { "/t/api/designs/alpha/comments": { comments: [comment] } });
	const panel = canvas.document.getElementById("gd-panel");
	panel.hidden = true;
	assert.deepEqual([canvas.document.getElementById("gd-toggle-count").textContent, canvas.document.getElementById("gd-toggle-count").hidden], ["1", false]);
	canvas.message(canvas.frames()[0].contentWindow, { type: "gd:pin-rects", rects: [{ id: "abc123", rect: { x: 1, y: 1, width: 5, height: 5 } }] });
	withClass(canvas.world, "gd-pin")[0].dispatch("click");
	assert.equal(panel.hidden, false);
});
