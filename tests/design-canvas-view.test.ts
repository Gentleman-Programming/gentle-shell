import assert from "node:assert/strict";
import test from "node:test";
import { click, inspectorPick, loadCanvas, read, texts, withClass, type CanvasFixture, type FakeElement } from "./support/design-canvas-dom.ts";

// The view transform: pan, zoom, Fit and refit (canvas-view.js).

// In Move mode a drag on an artboard moves it (tests/design-canvas-layout.test.ts); in Comment mode it pans, as before.
const commentMode = (canvas: CanvasFixture) => canvas.document.getElementById("gd-comment").dispatch("click");

test("in comment mode a drag over an artboard pans the canvas and a click is routed to the inspector as a pick", async () => {
	const canvas = await loadCanvas();
	const [first] = canvas.boards;
	first.frame.rect = { left: 100, top: 100, width: 200, height: 150 };
	const before = canvas.world.style.transform;
	commentMode(canvas);
	first.shield!.dispatch("pointerdown", { button: 0, pointerId: 1, clientX: 150, clientY: 150 });
	first.shield!.dispatch("pointermove", { pointerId: 1, clientX: 190, clientY: 170 });
	first.shield!.dispatch("pointerup", { button: 0, pointerId: 1, clientX: 190, clientY: 170 });
	assert.notEqual(canvas.world.style.transform, before, "the drag panned");
	assert.equal(canvas.navMode.textContent, "Navigating", "a drag never enters focus mode");

	click(first.shield!, 150, 130);
	assert.equal(canvas.navMode.textContent, "Navigating", "comment mode picks instead of focusing");
	// The frame shows a 400x300 artboard at half size: (150-100)/0.5, (130-100)/0.5.
	assert.deepEqual(first.frame.contentWindow!.posted.at(-1), { type: "gd:pick-at", x: 100, y: 60 });
});

// The third field: the target is part of an artboard, so it pans in Comment mode.
const panTargets: Array<[string, (canvas: CanvasFixture) => FakeElement, boolean]> = [
	["viewport", (canvas) => canvas.viewport, false],
	["gap between artboards", (canvas) => canvas.world, false],
	["artboard gap", (canvas) => canvas.boards[0].wrapper, true],
	["frame box", (canvas) => canvas.boards[0].frame.parentElement!, true],
	["artboard title", (canvas) => withClass(canvas.boards[0].wrapper, "gd-artboard-title")[0], true],
	["actions gap", (canvas) => withClass(canvas.boards[0].wrapper, "gd-board-actions")[0], true],
	["shield", (canvas) => canvas.boards[0].shield!, true],
];

for (const [name, targetOf, onArtboard] of panTargets) {
	test(`navigation pan starts on ${name}${onArtboard ? " in comment mode" : ""} without selecting`, async () => {
		const canvas = await loadCanvas();
		if (onArtboard) commentMode(canvas);
		const target = targetOf(canvas);
		const down = target.dispatch("pointerdown", { button: 0, pointerId: 7, clientX: 10, clientY: 10 });
		canvas.viewport.dispatch("pointermove", { pointerId: 7, clientX: 45, clientY: 30 });
		assert.equal(canvas.world.style.transform, "translate(83px, 68px) scale(1)");
		assert.equal(down.defaultPrevented, true, "only an accepted pan suppresses the pointer default");
		assert.deepEqual(canvas.viewport.capturedPointers, [7]);
		assert.equal(canvas.viewport.classes.has("gd-panning"), true);
		canvas.viewport.dispatch("pointerup", { button: 0, pointerId: 7, clientX: 45, clientY: 30 });
		assert.equal(canvas.viewport.classes.has("gd-panning"), false);
		assert.equal(canvas.navMode.textContent, "Navigating", "a drag does not focus a shield");
	});
}

test("navigation pan cancels a stale native drag and continues until pointerup", async () => {
	const canvas = await loadCanvas();
	commentMode(canvas);
	const title = canvas.boards[0].wrapper.children[0].children[0];
	assert.equal(title.dispatch("dragstart").defaultPrevented, true, "a native viewport drag is canceled even before a pan");
	const down = title.dispatch("pointerdown", { button: 0, pointerId: 2, clientX: 10, clientY: 10 });
	const dragstart = title.dispatch("dragstart");
	assert.equal(dragstart.defaultPrevented, true, "an old selection cannot start a native drag");
	assert.equal(down.defaultPrevented, true);
	canvas.viewport.dispatch("pointermove", { pointerId: 2, clientX: 40, clientY: 25 });
	assert.equal(canvas.world.style.transform, "translate(78px, 63px) scale(1)");
	canvas.viewport.dispatch("pointerup", { pointerId: 2, clientX: 40, clientY: 25 });
	assert.equal(canvas.viewport.classes.has("gd-panning"), false);
});

test("navigation pan leaves secondary buttons and interactive descendants to the browser", async () => {
	const canvas = await loadCanvas();
	commentMode(canvas);
	const label = canvas.boards[0].wrapper.children[0];
	const before = canvas.world.style.transform;
	const secondary = label.dispatch("pointerdown", { button: 2, pointerId: 1, clientX: 10, clientY: 10 });
	assert.equal(secondary.defaultPrevented, false);
	canvas.viewport.dispatch("pointermove", { pointerId: 1, clientX: 40, clientY: 25 });
	assert.equal(canvas.world.style.transform, before);
	for (const name of ["button", "a", "input", "select", "textarea", "iframe", "editable", "plaintext-only"]) {
		const control = canvas.document.createElement(name === "editable" || name === "plaintext-only" ? "div" : name);
		if (name === "editable" || name === "plaintext-only") control.setAttribute("contenteditable", name === "editable" ? "true" : name);
		const child = canvas.document.createElement("span");
		control.append(child);
		label.append(control);
		const down = child.dispatch("pointerdown", { button: 0, pointerId: 3, clientX: 10, clientY: 10 });
		assert.equal(down.defaultPrevented, false, `${name} pointer default`);
		assert.equal(child.dispatch("dragstart").defaultPrevented, false, `${name} native drag default`);
		canvas.viewport.dispatch("pointermove", { pointerId: 3, clientX: 40, clientY: 25 });
		canvas.viewport.dispatch("pointerup", { pointerId: 3, clientX: 40, clientY: 25 });
		assert.equal(canvas.world.style.transform, before, `${name} did not pan`);
		assert.equal(canvas.viewport.classes.has("gd-panning"), false);
	}
	assert.deepEqual(canvas.viewport.capturedPointers, []);
	const editable = canvas.document.createElement("div");
	editable.setAttribute("contenteditable", "true");
	const noneditable = canvas.document.createElement("div");
	noneditable.setAttribute("contenteditable", "false");
	editable.append(noneditable);
	label.append(editable);
	assert.equal(noneditable.dispatch("pointerdown", { button: 0, pointerId: 6, clientX: 10, clientY: 10 }).defaultPrevented, true);
	canvas.viewport.dispatch("pointermove", { pointerId: 6, clientX: 40, clientY: 25 });
	canvas.viewport.dispatch("pointerup", { pointerId: 6, clientX: 40, clientY: 25 });
	assert.equal(canvas.world.style.transform, "translate(78px, 63px) scale(1)", "noneditable descendants remain pannable");
});

test("navigation pan preserves implement controls, comment pins and toolbar zoom", async () => {
	const comment = { id: "abc123", file: "01-a.html", selector: "h1", excerpt: "First", comment: "Update", status: "open", sentAt: null };
	const canvas = await loadCanvas(300, { "/t/api/designs/alpha/comments": { comments: [comment] } });
	commentMode(canvas);
	const board = canvas.boards[0];
	const actions = withClass(board.wrapper, "gd-board-actions")[0];
	const implement = actions.children.find((child) => child.classes.has("gd-implement"))!;
	const start = implement.children.find((child) => child.classes.has("gd-implement-start"))!;
	const before = canvas.world.style.transform;
	assert.equal(start.dispatch("pointerdown", { button: 0, pointerId: 1, clientX: 10, clientY: 10 }).defaultPrevented, false);
	canvas.viewport.dispatch("pointermove", { pointerId: 1, clientX: 30, clientY: 30 });
	canvas.viewport.dispatch("pointerup", { pointerId: 1, clientX: 30, clientY: 30 });
	assert.equal(canvas.world.style.transform, before);
	start.dispatch("click");
	const confirm = implement.children.find((child) => child.classes.has("gd-implement-confirm"))!;
	assert.equal(confirm.hidden, false);
	assert.equal(canvas.document.activeElement, confirm.children[1]);
	// The text in the confirmation is not a control and can start a pan.
	const down = confirm.children[0].dispatch("pointerdown", { button: 0, pointerId: 2, clientX: 10, clientY: 10 });
	canvas.viewport.dispatch("pointermove", { pointerId: 2, clientX: 20, clientY: 20 });
	canvas.viewport.dispatch("pointerup", { pointerId: 2, clientX: 20, clientY: 20 });
	assert.equal(canvas.world.style.transform, "translate(58px, 58px) scale(1)");
	assert.equal(down.defaultPrevented, true);

	canvas.message(board.frame.contentWindow, { type: "gd:pin-rects", rects: [{ id: comment.id, rect: { x: 10, y: 10, width: 30, height: 20 } }] });
	const pins = board.frame.parentElement!.children.find((child) => child.classes.has("gd-pins"))!;
	const pin = pins.children[0];
	const beforePin = canvas.world.style.transform;
	assert.equal(pin.dispatch("pointerdown", { button: 0, pointerId: 3, clientX: 10, clientY: 10 }).defaultPrevented, false);
	canvas.viewport.dispatch("pointermove", { pointerId: 3, clientX: 40, clientY: 40 });
	canvas.viewport.dispatch("pointerup", { pointerId: 3, clientX: 40, clientY: 40 });
	assert.equal(canvas.world.style.transform, beforePin);
	pin.dispatch("click");
	assert.deepEqual(board.frame.contentWindow!.posted.at(-1), { type: "gd:highlight", id: comment.id });
	assert.equal(canvas.document.getElementById("gd-comment-list").children[0].classes.has("gd-active"), true);
	canvas.document.getElementById("gd-zoom-in").dispatch("click");
	assert.equal(canvas.zoomLevel.textContent, "125%");
});

test("navigation pan does not cancel defaults or move the canvas in focus mode", async () => {
	const canvas = await loadCanvas();
	const board = canvas.boards[0];
	click(board.shield!, 10, 10);
	assert.equal(canvas.document.activeElement, board.frame);
	const before = canvas.world.style.transform;
	const title = board.wrapper.children[0].children[0];
	const down = title.dispatch("pointerdown", { button: 0, pointerId: 5, clientX: 10, clientY: 10 });
	assert.equal(down.defaultPrevented, false);
	assert.equal(title.dispatch("dragstart").defaultPrevented, false);
	assert.equal(board.frame.dispatch("pointerdown", { button: 0, pointerId: 8, clientX: 10, clientY: 10 }).defaultPrevented, false);
	assert.equal(board.frame.dispatch("dragstart").defaultPrevented, false);
	canvas.viewport.dispatch("pointermove", { pointerId: 5, clientX: 40, clientY: 25 });
	canvas.viewport.dispatch("pointerup", { pointerId: 5, clientX: 40, clientY: 25 });
	assert.equal(canvas.world.style.transform, before);
	assert.equal(canvas.viewport.classes.has("gd-panning"), false);
	assert.equal(canvas.document.activeElement, board.frame);
});

test("navigation pan preserves keyboard activation of the artboard shield", async () => {
	const canvas = await loadCanvas();
	const board = canvas.boards[0];
	const key = board.shield!.dispatch("keydown", { key: "Enter" });
	assert.equal(key.defaultPrevented, true);
	assert.equal(canvas.document.activeElement, board.frame);
	assert.match(canvas.navMode.textContent, /^Using: First/);
	canvas.document.getElementById("gd-back").dispatch("click");
	assert.equal(canvas.document.activeElement, canvas.viewport);
	assert.equal(canvas.navMode.textContent, "Navigating");
});

test("navigation pan ends on pointercancel without focusing the shield", async () => {
	const canvas = await loadCanvas();
	const shield = canvas.boards[0].shield!;
	const down = shield.dispatch("pointerdown", { button: 0, pointerId: 4, clientX: 10, clientY: 10 });
	assert.equal(down.defaultPrevented, true);
	canvas.viewport.dispatch("pointercancel", { pointerId: 4, clientX: 10, clientY: 10 });
	canvas.viewport.dispatch("pointermove", { pointerId: 4, clientX: 40, clientY: 25 });
	assert.equal(canvas.world.style.transform, "translate(48px, 48px) scale(1)");
	assert.equal(canvas.viewport.classes.has("gd-panning"), false);
	assert.equal(canvas.navMode.textContent, "Navigating");
});

test("navigation pan declares selection suppression without disabling editable text", () => {
	const css = read("canvas.css");
	const viewport = /\.gd-viewport\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
	assert.match(viewport, /(?:^|;)\s*-webkit-user-select:\s*none\s*;/);
	assert.match(viewport, /(?:^|;)\s*user-select:\s*none\s*;/);
	const editable = /\.gd-viewport input,\s*\.gd-viewport textarea,\s*\.gd-viewport \[contenteditable\]:not\(\[contenteditable="false"\]\)\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
	assert.match(editable, /(?:^|;)\s*-webkit-user-select:\s*text\s*;/);
	assert.match(editable, /(?:^|;)\s*user-select:\s*text\s*;/);
	const focused = /\.gd-viewport\.gd-focused\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
	assert.match(focused, /(?:^|;)\s*-webkit-user-select:\s*auto\s*;/);
	assert.match(focused, /(?:^|;)\s*user-select:\s*auto\s*;/);
});

test("the overview fits again when the window settles at another size, until you zoom or pan yourself", async () => {
	const canvas = await loadCanvas();
	Object.defineProperty(canvas.world, "offsetWidth", { get: () => 9000 });
	Object.defineProperty(canvas.world, "offsetHeight", { get: () => 1000 });
	// A browser window that opens small and is then given its size (a tiling window manager, a restored window).
	canvas.viewport.rect = { left: 0, top: 50, width: 400, height: 300 };
	canvas.document.getElementById("gd-fit").dispatch("click");
	assert.equal(canvas.zoomLevel.textContent, "5%");
	canvas.viewport.rect = { left: 0, top: 50, width: 1800, height: 900 };
	canvas.windowEvent("resize");
	const settled = canvas.zoomLevel.textContent;
	canvas.document.getElementById("gd-fit").dispatch("click");
	assert.deepEqual([settled, canvas.zoomLevel.textContent], ["19%", "19%"], "the same view Fit gives at the new size");
	// Once you zoom, a resize leaves your view alone.
	canvas.viewport.dispatch("wheel", { deltaX: 0, deltaY: -40, deltaMode: 0, ctrlKey: true, metaKey: false, shiftKey: false, clientX: 300, clientY: 300 });
	const zoomed = canvas.world.style.transform;
	canvas.viewport.rect = { left: 0, top: 50, width: 400, height: 300 };
	canvas.windowEvent("resize");
	assert.equal(canvas.world.style.transform, zoomed);
	// Fit starts following the viewport again; a pan of yours ends it too.
	canvas.document.getElementById("gd-fit").dispatch("click");
	canvas.viewport.dispatch("wheel", { deltaX: 0, deltaY: 40, deltaMode: 0, ctrlKey: false, metaKey: false, shiftKey: false, clientX: 300, clientY: 300 });
	const panned = canvas.world.style.transform;
	canvas.viewport.rect = { left: 0, top: 50, width: 1800, height: 900 };
	canvas.windowEvent("resize");
	assert.equal(canvas.world.style.transform, panned);
	assert.equal(canvas.zoomLevel.textContent, "5%");
});

test("the overview fits again when the review panel opens or closes, also where ResizeObserver is missing", async () => {
	const canvas = await loadCanvas();
	Object.defineProperty(canvas.world, "offsetWidth", { get: () => 9000 });
	Object.defineProperty(canvas.world, "offsetHeight", { get: () => 1000 });
	canvas.viewport.rect = { left: 0, top: 50, width: 400, height: 300 };
	canvas.document.getElementById("gd-fit").dispatch("click");
	assert.equal(canvas.zoomLevel.textContent, "5%");
	// Closing the panel gives the viewport its width; no window resize event fires.
	canvas.viewport.rect = { left: 0, top: 50, width: 1800, height: 900 };
	canvas.document.getElementById("gd-panel-toggle").dispatch("click");
	assert.equal(canvas.zoomLevel.textContent, "19%");
});

test("a comment being written keeps its element and view when the panel toggles on a fitted overview", async () => {
	const canvas = await loadCanvas();
	const [first] = canvas.boards;
	Object.defineProperty(canvas.world, "offsetWidth", { get: () => 9000 });
	Object.defineProperty(canvas.world, "offsetHeight", { get: () => 1000 });
	canvas.viewport.rect = { left: 0, top: 50, width: 400, height: 300 };
	canvas.document.getElementById("gd-fit").dispatch("click");
	canvas.document.getElementById("gd-comment").dispatch("click");
	canvas.message(first.frame.contentWindow, inspectorPick(first.frame, { type: "gd:pick", selector: "#cta", excerpt: "Buy now", rect: { x: 4, y: 8, width: 60, height: 20 } }));
	const popover = canvas.document.getElementById("gd-popover");
	assert.equal(popover.hidden, false);
	const view = canvas.world.style.transform;
	canvas.viewport.rect = { left: 0, top: 50, width: 1800, height: 900 };
	canvas.document.getElementById("gd-panel-toggle").dispatch("click");
	assert.equal(popover.hidden, false, "the comment box stays open");
	assert.equal(canvas.document.getElementById("gd-popover-target").textContent, "01-a.html · Buy now", "named by its text");
	assert.equal(canvas.document.getElementById("gd-popover-target").title, "01-a.html · #cta", "the selector in the tooltip");
	assert.equal(canvas.world.style.transform, view, "the view waits until the comment box closes");
	// Once it closes, the next size change fits again.
	canvas.document.getElementById("gd-popover-cancel").dispatch("click");
	canvas.windowEvent("resize");
	assert.equal(canvas.zoomLevel.textContent, "19%");
});

test("a pick on another artboard clears the previous artboard's pick; a new pick on the same artboard does not", async () => {
	const canvas = await loadCanvas();
	const [first, second] = canvas.boards;
	commentMode(canvas);
	const pick = { type: "gd:pick", selector: "#cta", excerpt: "Buy now", rect: { x: 4, y: 8, width: 60, height: 20 } };
	const clears = (board: typeof first) => board.frame.contentWindow!.posted.filter((message) => message.type === "gd:clear").length;
	canvas.message(first.frame.contentWindow, inspectorPick(first.frame, pick));
	canvas.message(first.frame.contentWindow, inspectorPick(first.frame, { ...pick, selector: "#title" }));
	assert.equal(clears(first), 0, "the same artboard replaces its own pick");
	canvas.message(second.frame.contentWindow, inspectorPick(second.frame, pick));
	assert.equal(clears(first), 1, "the first artboard's highlight is cleared");
	assert.equal(clears(second), 0);
	assert.equal(canvas.document.getElementById("gd-popover-target").textContent, "02-b.html · Buy now");
});

test("a comment whose element reports a 0x0 rect (hidden or not rendered) gets no pin", async () => {
	const comments = [
		{ id: "hidden1", file: "01-a.html", selector: "#gone", excerpt: "", comment: "Hidden", status: "open", sentAt: null },
		{ id: "shown01", file: "01-a.html", selector: "h1", excerpt: "First", comment: "Shown", status: "open", sentAt: null },
	];
	const canvas = await loadCanvas(300, { "/t/api/designs/alpha/comments": { comments } });
	const board = canvas.boards[0];
	canvas.message(board.frame.contentWindow, { type: "gd:pin-rects", rects: [
		{ id: "hidden1", rect: { x: 0, y: 0, width: 0, height: 0 } },
		{ id: "shown01", rect: { x: 10, y: 10, width: 30, height: 20 } },
	] });
	const pins = board.frame.parentElement!.children.find((child) => child.classes.has("gd-pins"))!;
	assert.deepEqual(pins.children.map((pin) => pin.dataset.id), ["shown01"], "no pin at the artboard's corner for the hidden element");
	const items = canvas.document.getElementById("gd-comment-list").children;
	assert.equal(items.length, 2, "the hidden element's comment stays in the list");
	assert.ok(items.every((item) => texts(item, "gd-badge-detached").length === 0), "a hidden element is not a detached comment");
});

test("the comment box's message sits beside Attach screenshot, never among the buttons", () => {
	const html = read("index.html");
	const at = html.indexOf('id="gd-popover-message"');
	assert.ok(html.indexOf('<div class="gd-shot">') < at && at < html.indexOf('<div class="gd-popover-actions">'));
	assert.match(read("canvas.css"), /\n\.gd-popover-message \{[^}]*flex: 1;[^}]*min-width: 0;/);
});

const openComment = async (canvas: CanvasFixture) => {
	commentMode(canvas);
	const { frame } = canvas.boards[0];
	canvas.message(frame.contentWindow, inspectorPick(frame, { type: "gd:pick", selector: "header > button", excerpt: "Add a bike", rect: { x: 1, y: 1, width: 2, height: 2 } }));
	assert.equal(canvas.document.getElementById("gd-popover").hidden, false);
};

/** A key pressed on a control of the comment box: the fake page does not nest them, so it is given to the box. */
const pressIn = (canvas: CanvasFixture, id: string, init: Record<string, unknown>) => canvas.document.getElementById("gd-popover").dispatch("keydown", { target: canvas.document.getElementById(id), ...init });

test("Ctrl+Enter and Cmd+Enter send the comment being written, once; Enter alone is a new line", async () => {
	const canvas = await loadCanvas();
	await openComment(canvas);
	let submitted = 0;
	(canvas.document.getElementById("gd-popover-form") as FakeElement & { requestSubmit(): void }).requestSubmit = () => { submitted += 1; };
	assert.equal(pressIn(canvas, "gd-popover-text", { key: "Enter" }).defaultPrevented, false);
	assert.equal(submitted, 0);
	assert.equal(pressIn(canvas, "gd-popover-text", { key: "Enter", ctrlKey: true }).defaultPrevented, true);
	assert.equal(pressIn(canvas, "gd-popover-text", { key: "Enter", metaKey: true }).defaultPrevented, true);
	assert.equal(submitted, 2);
	// A held key, a word still being composed, or a comment already on its way sends nothing more.
	pressIn(canvas, "gd-popover-text", { key: "Enter", ctrlKey: true, repeat: true });
	pressIn(canvas, "gd-popover-text", { key: "Enter", ctrlKey: true, isComposing: true });
	canvas.document.getElementById("gd-popover-send").disabled = true;
	pressIn(canvas, "gd-popover-text", { key: "Enter", ctrlKey: true });
	assert.equal(submitted, 2);
});

test("Tab goes around the open comment box instead of to the designs behind it", async () => {
	const canvas = await loadCanvas();
	await openComment(canvas);
	const at = (id: string) => canvas.document.getElementById(id);
	at("gd-shot-preview").hidden = true;
	at("gd-popover-text").focus();
	assert.equal(pressIn(canvas, "gd-popover-text", { key: "Tab" }).defaultPrevented, false, "inside the box the browser moves on");
	assert.equal(pressIn(canvas, "gd-popover-text", { key: "Tab", shiftKey: true }).defaultPrevented, true);
	assert.equal(canvas.document.activeElement, at("gd-popover-send"));
	assert.equal(pressIn(canvas, "gd-popover-send", { key: "Tab" }).defaultPrevented, true);
	assert.equal(canvas.document.activeElement, at("gd-popover-text"));
	// While a comment is on its way the last button is off: the one before it is the end.
	at("gd-popover-send").disabled = true;
	at("gd-popover-part").disabled = true;
	pressIn(canvas, "gd-popover-text", { key: "Tab", shiftKey: true });
	assert.equal(canvas.document.activeElement, at("gd-popover-cancel"));
});
