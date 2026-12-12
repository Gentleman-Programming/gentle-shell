import assert from "node:assert/strict";
import test from "node:test";
import { boardsOf, click, findAll, flush, handoffDoc, loadCanvas, memoryStorage, read, texts, withClass, type FakeElement } from "./support/design-canvas-dom.ts";

// Canvas marker deletion (right-click pin context menu + panel card Delete) and top-bar Show/Hide All Markers toggle.

const COMMENTS_URL = "/t/api/designs/alpha/comments";
const LANGUAGE_KEY = "gentle-design:language";

type CommentRecord = {
	id: string;
	file: string;
	selector: string;
	excerpt: string;
	comment: string;
	status: "open" | "resolved";
	createdAt: string;
	sentAt: string | null;
};

const makeComment = (id: string, file: string, extra: Partial<CommentRecord> = {}): CommentRecord => ({
	id,
	file,
	selector: `#${id}`,
	excerpt: "",
	comment: `Text of ${id}`,
	status: "open",
	createdAt: "2026-10-26T10:00:00.000Z",
	sentAt: null,
	...extra,
});

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((res) => { resolve = res; });
	return { promise, resolve };
}

async function loadMarkers(options: { replies?: Record<string, unknown>; storedLanguage?: string; markup?: boolean; storage?: ReturnType<typeof memoryStorage> } = {}) {
	const storage = options.storage ?? memoryStorage(options.storedLanguage ? { [LANGUAGE_KEY]: options.storedLanguage } : {});
	const navigator = { languages: ["en-US"], language: "en-US" };
	const canvas = await loadCanvas(300, options.replies ?? {}, {}, { localStorage: storage.localStorage, navigator }, Boolean(options.markup));
	for (const id of ["gd-popover", "gd-menu", "gd-device-menu", "gd-inspector", "gd-quality"]) canvas.document.getElementById(id).hidden = true;
	return { ...canvas, storage };
}
type Canvas = Awaited<ReturnType<typeof loadMarkers>>;

const $ = (canvas: Canvas, id: string) => canvas.document.getElementById(id);
const settle = async () => { for (let i = 0; i < 10; i++) await flush(); };
const menuEl = (canvas: Canvas) => $(canvas, "gd-menu");
const menuItems = (canvas: Canvas) => findAll(menuEl(canvas), (element) => (element.getAttribute("role") ?? "").startsWith("menuitem"));
const menuLabels = (canvas: Canvas) => menuItems(canvas).map((item) => texts(item, "gd-menu-label")[0]);
const pinsOf = (canvas: Canvas, boardIndex = 0) => withClass(boardsOf(canvas)[boardIndex], "gd-pin");
const cardItems = (canvas: Canvas) => withClass($(canvas, "gd-comment-list"), "gd-comment-item");
const cardControls = (item: FakeElement) => withClass(item, "gd-comment-actions")[0];
const keyOn = (target: FakeElement, key: string) => target.dispatch("keydown", { key, shiftKey: false });

function reportPins(canvas: Canvas, boardIndex: number, rects: Array<{ id: string; rect: { x: number; y: number; width: number; height: number } | null }>) {
	canvas.message(canvas.boards[boardIndex].frame.contentWindow, { type: "gd:pin-rects", rects });
}

function chooseLanguage(canvas: Canvas, name: string) {
	$(canvas, "gd-rail-settings").dispatch("click");
	const item = findAll(menuEl(canvas), (element) => element.getAttribute("role") === "menuitemradio").find((candidate) => texts(candidate, "gd-menu-label")[0] === name)!;
	item.focus();
	keyOn(item, "Enter");
}

// ---- markup and CSS structure

test("index.html and canvas.css declare the Markers toggle, hidden-pins rule, and card action spacing", () => {
	const html = read("index.html");
	const bar = html.slice(html.indexOf('<header class="gd-bar"'), html.indexOf("</header>"));
	const expectedButton = '<button type="button" id="gd-pins-toggle" class="gd-toggle" aria-pressed="true" title="Hide markers" data-i18n-title="markersHideTitle" data-i18n="markers">Markers</button>';
	const markersIndex = bar.indexOf(expectedButton);
	const panelIndex = bar.indexOf('id="gd-panel-toggle"');
	assert.ok(markersIndex > 0, "index.html places #gd-pins-toggle in .gd-bar with expected attributes and text-only body");
	assert.ok(markersIndex < panelIndex, "#gd-pins-toggle sits right before #gd-panel-toggle");
	assert.equal(bar.slice(markersIndex + expectedButton.length, panelIndex).trim(), '<button type="button"', "no intervening controls between #gd-pins-toggle and #gd-panel-toggle");

	const css = read("canvas.css");
	assert.match(css, /\.gd-pins-hidden\s+\.gd-pins\s*\{\s*display:\s*none;\s*\}/, "independent .gd-pins-hidden rule hides .gd-pins");
	const actionsRule = /\.gd-comment-actions\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
	assert.match(actionsRule, /gap:\s*6px;/, ".gd-comment-actions spaces Resolve/Reopen and Delete");
});

// ---- right-click pin context menu + Delete

test("right-clicking a marker pin opens the context menu, cancels on Escape, and deletes via click or keyboard without refocusing the pin", async () => {
	const c1 = makeComment("c1", "01-a.html");
	const c2 = makeComment("c2", "01-a.html", { sentAt: "2026-10-26T11:00:00.000Z" });
	const canvas = await loadMarkers({
		replies: {
			[COMMENTS_URL]: { comments: [c1, c2] },
			[`${COMMENTS_URL}/c1/delete`]: { ok: true, id: "c1" },
			[`${COMMENTS_URL}/c2/delete`]: { ok: true, id: "c2" },
		},
	});
	reportPins(canvas, 0, [
		{ id: "c1", rect: { x: 20, y: 20, width: 30, height: 20 } },
		{ id: "c2", rect: { x: 80, y: 40, width: 30, height: 20 } },
	]);
	let viewportContextMenu = 0;
	canvas.viewport.addEventListener("contextmenu", () => { viewportContextMenu += 1; });

	const [pin1] = pinsOf(canvas, 0);
	const ev = pin1.dispatch("contextmenu");
	assert.equal(ev.defaultPrevented, true, "native context menu is suppressed");
	assert.equal(ev.propagationStopped, true, "contextmenu does not bubble past the pin");
	assert.equal(viewportContextMenu, 0);
	assert.equal(menuEl(canvas).hidden, false);
	assert.equal(menuEl(canvas).getAttribute("aria-label"), "Comment 1 actions");
	assert.deepEqual(menuLabels(canvas), ["Delete comment"]);
	assert.equal(pin1.getAttribute("aria-expanded"), "true");
	assert.equal(canvas.document.activeElement, menuItems(canvas)[0], "focus moves into the menu item");

	// Escape cancels and returns focus to the pin without sending any request.
	const esc = keyOn(menuItems(canvas)[0], "Escape");
	assert.equal(esc.defaultPrevented, true);
	assert.equal(menuEl(canvas).hidden, true);
	assert.equal(pin1.getAttribute("aria-expanded"), "false");
	assert.equal(canvas.document.activeElement, pin1);
	assert.deepEqual(canvas.posts, []);

	// Right-click again and choose Delete comment via click.
	const del1 = deferred<Record<string, unknown>>();
	canvas.replies[`${COMMENTS_URL}/c1/delete`] = del1.promise;
	pin1.dispatch("contextmenu");
	menuItems(canvas)[0].dispatch("click");
	assert.equal(menuEl(canvas).hidden, true, "menu closes immediately");
	assert.notEqual(canvas.document.activeElement, pin1, "choosing delete does not refocus the soon-deleted pin");
	assert.deepEqual(canvas.posts.at(-1), { url: `${COMMENTS_URL}/c1/delete`, body: {} });

	canvas.replies[COMMENTS_URL] = { comments: [c2] };
	del1.resolve({ ok: true, id: "c1" });
	await settle();
	assert.equal($(canvas, "gd-status").textContent, "Comment deleted");
	assert.equal($(canvas, "gd-status").classes.has("gd-error"), false);
	assert.equal(canvas.document.activeElement, canvas.viewport, "focus moves safely to the viewport");
	assert.deepEqual(canvas.boards[0].frame.contentWindow!.posted.at(-1), { type: "gd:pins", pins: [{ id: "c2", selector: "#c2" }] });
	assert.deepEqual(pinsOf(canvas, 0).map((pin) => [pin.dataset.id, pin.textContent]), [["c2", "1"]], "remaining pin is renumbered");
	assert.deepEqual(texts($(canvas, "gd-comment-list"), "gd-comment-number"), ["#1"]);
	assert.equal($(canvas, "gd-filter-open").textContent, "Open (1)");
	assert.equal($(canvas, "gd-send-all").textContent, "Send all (0)");

	// Delete the remaining pin via keyboard Enter in the context menu.
	const [remainingPin] = pinsOf(canvas, 0);
	remainingPin.dispatch("contextmenu");
	canvas.replies[COMMENTS_URL] = { comments: [] };
	keyOn(menuItems(canvas)[0], "Enter");
	assert.notEqual(canvas.document.activeElement, remainingPin);
	await settle();
	assert.deepEqual(canvas.posts.at(-1), { url: `${COMMENTS_URL}/c2/delete`, body: {} });
	assert.deepEqual(pinsOf(canvas, 0), []);
	assert.equal(cardItems(canvas).length, 0);
	assert.equal($(canvas, "gd-filter-open").textContent, "Open (0)");
	assert.equal(canvas.document.activeElement, canvas.viewport);
});

test("concurrent deletes are guarded per comment id while in flight and allow deleting another comment", async () => {
	const c1 = makeComment("c1", "01-a.html");
	const c2 = makeComment("c2", "01-a.html");
	const del1 = deferred<Record<string, unknown>>();
	const del2 = deferred<Record<string, unknown>>();
	const canvas = await loadMarkers({
		replies: {
			[COMMENTS_URL]: { comments: [c1, c2] },
			[`${COMMENTS_URL}/c1/delete`]: del1.promise,
			[`${COMMENTS_URL}/c2/delete`]: del2.promise,
		},
	});
	reportPins(canvas, 0, [
		{ id: "c1", rect: { x: 20, y: 20, width: 30, height: 20 } },
		{ id: "c2", rect: { x: 80, y: 40, width: 30, height: 20 } },
	]);

	// Start deleting c1 from its panel card.
	cardControls(cardItems(canvas)[0]).children[1].dispatch("click");
	assert.equal(canvas.posts.filter((post) => post.url === `${COMMENTS_URL}/c1/delete`).length, 1);
	assert.equal(cardControls(cardItems(canvas)[0]).children[1].disabled, true, "panel Delete button for c1 disables while in flight");
	assert.equal(cardControls(cardItems(canvas)[1]).children[1].disabled, false, "panel Delete button for c2 stays enabled");

	// Right-clicking c1's pin while delete is in flight shows Delete disabled and ignores clicks.
	pinsOf(canvas, 0)[0].dispatch("contextmenu");
	assert.equal(menuItems(canvas)[0].getAttribute("aria-disabled"), "true");
	menuItems(canvas)[0].dispatch("click");
	assert.equal(menuEl(canvas).hidden, false, "disabled menu item does not close or fire");
	assert.equal(canvas.posts.filter((post) => post.url === `${COMMENTS_URL}/c1/delete`).length, 1, "no duplicate POST for c1");

	// Deleting c2 while c1 is still in flight succeeds independently.
	pinsOf(canvas, 0)[1].dispatch("contextmenu");
	assert.equal(menuItems(canvas)[0].getAttribute("aria-disabled"), null);
	menuItems(canvas)[0].dispatch("click");
	assert.equal(canvas.posts.filter((post) => post.url === `${COMMENTS_URL}/c2/delete`).length, 1);

	// User moves focus to another valid control while deletes settle: focus must not be stolen.
	const filterResolved = $(canvas, "gd-filter-resolved");
	filterResolved.focus();
	canvas.replies[COMMENTS_URL] = { comments: [] };
	del1.resolve({ ok: true, id: "c1" });
	del2.resolve({ ok: true, id: "c2" });
	await settle();
	assert.equal(canvas.document.activeElement, filterResolved, "valid focus is preserved");
});

test("deleting the active comment clears activeId and sends gd:clear to every surface of its board, including All sizes frames", async () => {
	const c1 = makeComment("c1", "01-a.html");
	const c2 = makeComment("c2", "01-a.html");
	const canvas = await loadMarkers({
		replies: {
			[COMMENTS_URL]: { comments: [c1, c2] },
			[`${COMMENTS_URL}/c1/delete`]: { ok: true, id: "c1" },
		},
	});
	// Enter focus mode and switch to All sizes so board 0 has its own frame plus 3 size frames.
	click(canvas.boards[0].shield!, 200, 200);
	$(canvas, "gd-device").dispatch("click");
	const allItem = findAll($(canvas, "gd-device-menu"), (element) => element.dataset.size === "all")[0];
	allItem.dispatch("click");
	const sizeFrames = findAll(canvas.viewport, (element) => element.classes.has("gd-size-iframe"));
	assert.equal(sizeFrames.length, 3);

	reportPins(canvas, 0, [
		{ id: "c1", rect: { x: 20, y: 20, width: 30, height: 20 } },
		{ id: "c2", rect: { x: 80, y: 40, width: 30, height: 20 } },
	]);
	// Activate c1 by clicking its pin.
	pinsOf(canvas, 0)[0].dispatch("click");
	assert.equal(cardItems(canvas)[0].classes.has("gd-active"), true);
	assert.equal(pinsOf(canvas, 0)[0].classes.has("gd-pin-active"), true);

	const allFrames = [canvas.boards[0].frame, ...sizeFrames];
	const clearsBefore = allFrames.map((frame) => frame.contentWindow!.posted.filter((message) => message.type === "gd:clear").length);

	// Delete active comment c1.
	canvas.replies[COMMENTS_URL] = { comments: [c2] };
	pinsOf(canvas, 0)[0].dispatch("contextmenu");
	menuItems(canvas)[0].dispatch("click");
	await settle();

	const clearsAfter = allFrames.map((frame) => frame.contentWindow!.posted.filter((message) => message.type === "gd:clear").length);
	assert.deepEqual(clearsAfter, clearsBefore.map((count) => count + 1), "every surface of the board receives gd:clear");
	assert.equal(cardItems(canvas).every((item) => !item.classes.has("gd-active")), true, "activeId cleared");
	assert.equal(pinsOf(canvas, 0).every((pin) => !pin.classes.has("gd-pin-active")), true);
});

test("a failed delete reports an error status and re-enables delete controls cleanly", async () => {
	const c1 = makeComment("c1", "01-a.html");
	const canvas = await loadMarkers({
		replies: {
			[COMMENTS_URL]: { comments: [c1] },
			[`${COMMENTS_URL}/c1/delete`]: { __http: 500, reason: "disk full" },
		},
	});
	reportPins(canvas, 0, [{ id: "c1", rect: { x: 20, y: 20, width: 30, height: 20 } }]);

	cardControls(cardItems(canvas)[0]).children[1].dispatch("click");
	await settle();
	assert.equal($(canvas, "gd-status").textContent, "Comment not deleted: disk full");
	assert.equal($(canvas, "gd-status").classes.has("gd-error"), true);
	assert.equal(cardItems(canvas).length, 1, "comment remains listed");
	assert.equal(cardControls(cardItems(canvas)[0]).children[1].disabled, false, "panel Delete re-enables cleanly");
	pinsOf(canvas, 0)[0].dispatch("contextmenu");
	assert.equal(menuItems(canvas)[0].getAttribute("aria-disabled"), null, "context menu Delete re-enables cleanly");

	// Network throw failure also reports error and re-enables controls.
	canvas.replies[`${COMMENTS_URL}/c1/delete`] = { __throw: "network down" };
	menuItems(canvas)[0].dispatch("click");
	await settle();
	assert.equal($(canvas, "gd-status").textContent, "Comment not deleted: network down");
	assert.equal($(canvas, "gd-status").classes.has("gd-error"), true);
	assert.equal(cardControls(cardItems(canvas)[0]).children[1].disabled, false);
});

// ---- panel comment card Delete button across all comment states

test("panel comment cards keep Resolve/Reopen first and delete open unsent, open sent, resolved, and detached comments", async () => {
	const openUnsent = makeComment("u1", "01-a.html", { sentAt: null });
	const openSent = makeComment("s1", "01-a.html", { sentAt: "2026-10-26T11:00:00.000Z" });
	const resolved = makeComment("r1", "01-a.html", { status: "resolved", sentAt: "2026-10-26T11:00:00.000Z" });
	const detached = makeComment("d1", "99-gone.html", { sentAt: null });
	let current: CommentRecord[] = [openUnsent, openSent, resolved, detached];
	const canvas = await loadMarkers({
		replies: {
			[COMMENTS_URL]: { comments: current },
			[`${COMMENTS_URL}/u1/delete`]: { ok: true, id: "u1" },
			[`${COMMENTS_URL}/s1/delete`]: { ok: true, id: "s1" },
			[`${COMMENTS_URL}/r1/delete`]: { ok: true, id: "r1" },
			[`${COMMENTS_URL}/d1/delete`]: { ok: true, id: "d1" },
		},
	});

	// Verify open card button ordering and attributes.
	const openCards = cardItems(canvas);
	assert.equal(openCards.length, 3);
	const firstControls = cardControls(openCards[0]);
	assert.equal(firstControls.children[0].textContent, "Resolve", "Resolve stays at controls.children[0]");
	const firstDelete = firstControls.children[1];
	assert.equal(firstDelete.localName, "button");
	assert.equal(firstDelete.classes.has("gd-comment-delete"), true);
	assert.equal(firstDelete.textContent, "Delete");
	assert.equal(firstDelete.getAttribute("aria-label"), "Delete comment 1");
	assert.equal($(canvas, "gd-send-all").textContent, "Send all (2)");

	// Delete open unsent comment via panel card while the delete button holds focus.
	firstDelete.focus();
	current = current.filter((comment) => comment.id !== "u1");
	canvas.replies[COMMENTS_URL] = { comments: current };
	firstDelete.dispatch("click");
	await settle();
	assert.deepEqual(canvas.posts.at(-1), { url: `${COMMENTS_URL}/u1/delete`, body: {} });
	assert.equal($(canvas, "gd-filter-open").textContent, "Open (2)");
	assert.equal($(canvas, "gd-send-all").textContent, "Send all (1)");
	assert.equal(canvas.document.activeElement, canvas.viewport, "focus falls back safely to viewport after focused Delete button is removed");

	// Delete open sent comment via panel card.
	current = current.filter((comment) => comment.id !== "s1");
	canvas.replies[COMMENTS_URL] = { comments: current };
	cardControls(cardItems(canvas)[0]).children[1].dispatch("click");
	await settle();
	assert.deepEqual(canvas.posts.at(-1), { url: `${COMMENTS_URL}/s1/delete`, body: {} });
	assert.equal($(canvas, "gd-filter-open").textContent, "Open (1)");

	// Select and delete the active detached comment (missing artboard) via panel card without crashing.
	withClass(cardItems(canvas)[0], "gd-comment-show")[0].dispatch("click");
	assert.equal(cardItems(canvas)[0].classes.has("gd-active"), true);
	assert.deepEqual(texts(cardItems(canvas)[0], "gd-badge-detached"), ["Detached"]);
	current = current.filter((comment) => comment.id !== "d1");
	canvas.replies[COMMENTS_URL] = { comments: current };
	cardControls(cardItems(canvas)[0]).children[1].dispatch("click");
	await settle();
	assert.deepEqual(canvas.posts.at(-1), { url: `${COMMENTS_URL}/d1/delete`, body: {} });
	assert.equal($(canvas, "gd-filter-open").textContent, "Open (0)");

	// Switch to Resolved filter: Reopen stays at controls.children[0], Delete at controls.children[1].
	$(canvas, "gd-filter-resolved").dispatch("click");
	const resolvedCards = cardItems(canvas);
	assert.equal(resolvedCards.length, 1);
	assert.equal(cardControls(resolvedCards[0]).children[0].textContent, "Reopen");
	assert.equal(cardControls(resolvedCards[0]).children[1].textContent, "Delete");
	assert.equal(cardControls(resolvedCards[0]).children[1].getAttribute("aria-label"), "Delete comment 1");
	canvas.replies[COMMENTS_URL] = { comments: [] };
	cardControls(resolvedCards[0]).children[1].dispatch("click");
	await settle();
	assert.deepEqual(canvas.posts.at(-1), { url: `${COMMENTS_URL}/r1/delete`, body: {} });
	assert.equal($(canvas, "gd-filter-resolved").textContent, "Resolved (0)");
});

// ---- existing menu refocus preservation + stale pin menu cleanup

test("normal menu actions still refocus their button while Delete opts out via refocus: false", async () => {
	const canvas = await loadMarkers();
	const settings = $(canvas, "gd-rail-settings");
	settings.dispatch("click");
	const technical = menuItems(canvas).find((item) => texts(item, "gd-menu-label")[0] === "Technical details")!;
	technical.dispatch("click");
	assert.equal(menuEl(canvas).hidden, true);
	assert.equal(canvas.document.activeElement, settings, "existing menu actions keep closeMenu(true) refocus behavior");

	// Outside pointerdown while focus is inside the menu still returns focus to its button.
	settings.dispatch("click");
	assert.equal(menuEl(canvas).contains(canvas.document.activeElement), true);
	for (const listener of canvas.document.listeners.get("pointerdown") ?? []) listener({ target: canvas.viewport });
	assert.equal(menuEl(canvas).hidden, true);
	assert.equal(canvas.document.activeElement, settings, "outside click preserves inside-menu refocus");
});

test("an open pin context menu closes on pan, zoom, hiding markers, or pin re-render for that surface", async () => {
	const c1 = makeComment("c1", "01-a.html");
	const canvas = await loadMarkers({ replies: { [COMMENTS_URL]: { comments: [c1] } } });
	reportPins(canvas, 0, [{ id: "c1", rect: { x: 20, y: 20, width: 30, height: 20 } }]);

	const openPinMenu = () => {
		const [pin] = pinsOf(canvas, 0);
		pin.dispatch("contextmenu");
		assert.equal(menuEl(canvas).hidden, false);
		return pin;
	};

	// Pan closes the pin menu.
	openPinMenu();
	canvas.viewport.dispatch("wheel", { deltaX: 0, deltaY: 40, deltaMode: 0, ctrlKey: false, metaKey: false, shiftKey: false, clientX: 300, clientY: 300 });
	assert.equal(menuEl(canvas).hidden, true, "panning closes an open pin context menu");

	// Zoom closes the pin menu.
	openPinMenu();
	canvas.viewport.dispatch("keydown", { key: "+" });
	assert.equal(menuEl(canvas).hidden, true, "zooming closes an open pin context menu");

	// Hiding markers closes the pin menu without refocusing the hidden pin.
	const hiddenPin = openPinMenu();
	$(canvas, "gd-pins-toggle").dispatch("click");
	assert.equal(menuEl(canvas).hidden, true, "setMarkers(false) closes an open pin context menu");
	assert.notEqual(canvas.document.activeElement, hiddenPin, "hidden pin is not refocused");
	$(canvas, "gd-pins-toggle").dispatch("click");

	// Re-rendering pins for that surface closes an open pin menu belonging to that surface.
	openPinMenu();
	reportPins(canvas, 0, [{ id: "c1", rect: { x: 25, y: 25, width: 30, height: 20 } }]);
	assert.equal(menuEl(canvas).hidden, true, "renderPins closes an open menu belonging to a pin on that surface");

	// Settings menu stays open across pan/zoom (closePinMenu only targets .gd-pin menus).
	$(canvas, "gd-rail-settings").dispatch("click");
	assert.equal(menuEl(canvas).hidden, false);
	canvas.viewport.dispatch("keydown", { key: "+" });
	assert.equal(menuEl(canvas).hidden, false);
});

// ---- top-bar Show/Hide All Markers toggle

test("the top-bar Markers toggle hides and shows .gd-pins for the session only without hiding the panel or touching localStorage", async () => {
	const storage = memoryStorage();
	const canvas = await loadMarkers({ storage, markup: true });
	const toggle = $(canvas, "gd-pins-toggle");
	assert.equal(toggle.localName, "button");
	assert.equal(toggle.getAttribute("aria-pressed"), "true");
	assert.equal(toggle.title, "Hide markers");
	assert.equal(canvas.viewport.classes.has("gd-pins-hidden"), false);
	assert.equal(toggle.disabled, false);

	// Hide markers.
	const writesBefore = storage.writes.length;
	toggle.dispatch("click");
	assert.equal(toggle.getAttribute("aria-pressed"), "false");
	assert.equal(toggle.title, "Show markers");
	assert.equal(canvas.viewport.classes.has("gd-pins-hidden"), true);
	assert.equal($(canvas, "gd-panel").hidden, false, "hiding markers hides pins only, never the comments panel");
	assert.equal(storage.writes.length, writesBefore, "session state only: nothing written to localStorage");

	// Show markers again.
	toggle.dispatch("click");
	assert.equal(toggle.getAttribute("aria-pressed"), "true");
	assert.equal(toggle.title, "Hide markers");
	assert.equal(canvas.viewport.classes.has("gd-pins-hidden"), false);
	assert.equal(storage.writes.length, writesBefore);

	// Reloading resets to shown.
	toggle.dispatch("click");
	assert.equal(canvas.viewport.classes.has("gd-pins-hidden"), true);
	const reloaded = await loadMarkers({ storage, markup: true });
	assert.equal($(reloaded, "gd-pins-toggle").getAttribute("aria-pressed"), "true", "reloading resets markers to shown");
	assert.equal(reloaded.viewport.classes.has("gd-pins-hidden"), false);
});

test("hiding markers keeps gd:pins and Detached badges accurate and falls back to the artboard frame when centering a comment", async () => {
	const c1 = makeComment("c1", "01-a.html");
	const canvas = await loadMarkers({ replies: { [COMMENTS_URL]: { comments: [c1] } } });
	canvas.boards[0].frame.rect = { left: 600, top: 300, width: 400, height: 300 };
	// Simulate browser layout: pins have a real screen rect when shown, and a 0x0 rect when .gd-pins-hidden hides .gd-pins.
	const origCreate = canvas.document.createElement.bind(canvas.document);
	canvas.document.createElement = (tag: string) => {
		const el = origCreate(tag);
		el.getBoundingClientRect = () => (el.classes.has("gd-pin") ? (canvas.viewport.classes.has("gd-pins-hidden") ? { left: 0, top: 0, width: 0, height: 0 } : { left: 100, top: 100, width: 26, height: 26 }) : el.rect);
		return el;
	};
	reportPins(canvas, 0, [{ id: "c1", rect: { x: 20, y: 20, width: 30, height: 20 } }]);

	// While markers are shown, selecting the comment centers on the pin rect (center 113, 113) vs viewport center (500, 400).
	const beforeShown = canvas.world.style.transform;
	withClass(cardItems(canvas)[0], "gd-comment-show")[0].dispatch("click");
	const afterShown = canvas.world.style.transform;
	assert.notEqual(afterShown, beforeShown);
	assert.equal(afterShown, "translate(435px, 335px) scale(1)", "with markers shown, centering uses the pin's rect");

	// Hide markers: selecting the same comment ignores the hidden 0x0 pin and centers on board.frame (center 800, 450).
	$(canvas, "gd-pins-toggle").dispatch("click");
	withClass(cardItems(canvas)[0], "gd-comment-show")[0].dispatch("click");
	assert.equal(canvas.world.style.transform, "translate(135px, 285px) scale(1)", "with markers hidden, centering falls back to board.frame");

	// While hidden, gd:pins and gd:pin-rects continue updating Detached badges accurately.
	const pinsSentBefore = canvas.boards[0].frame.contentWindow!.posted.filter((message) => message.type === "gd:pins").length;
	await canvas.serverEvent("change", { slug: "alpha", file: "comments.json" });
	assert.equal(canvas.boards[0].frame.contentWindow!.posted.filter((message) => message.type === "gd:pins").length, pinsSentBefore + 1, "sendPins still runs while markers are hidden");
	reportPins(canvas, 0, [{ id: "c1", rect: null }]);
	assert.deepEqual(texts(cardItems(canvas)[0], "gd-badge-detached"), ["Detached"], "Detached badge stays accurate while hidden");
});

test("Markers toggle stays enabled in Focus mode, disables in Compare mode, and re-enables on exit preserving visibility", async () => {
	const canvas = await loadMarkers({
		replies: {
			"/t/api/designs/alpha/handoffs": handoffDoc("01-a.html", { "01-a.html": { status: "implemented", previewUrl: "http://localhost:5173/app" } }),
		},
	});
	const toggle = $(canvas, "gd-pins-toggle");

	// Focus mode keeps Markers toggle enabled and interactive.
	click(canvas.boards[0].shield!, 200, 200);
	assert.equal(toggle.disabled, false, "Focus mode keeps Markers enabled");
	toggle.dispatch("click");
	assert.equal(canvas.viewport.classes.has("gd-pins-hidden"), true);
	$(canvas, "gd-back").dispatch("click");
	assert.equal(toggle.disabled, false);

	// Compare mode disables Markers toggle, even across a reload, and exiting restores it while preserving hidden state.
	withClass(boardsOf(canvas)[0], "gd-compare-start")[0].dispatch("click");
	assert.equal(toggle.disabled, true, "Compare disables Markers toggle");
	await canvas.serverEvent("change", { slug: "alpha", file: "design.json" });
	assert.equal(toggle.disabled, true, "reload during Compare keeps Markers disabled");
	$(canvas, "gd-compare-back").dispatch("click");
	assert.equal(toggle.disabled, false, "exiting Compare re-enables Markers toggle");
	assert.equal(toggle.getAttribute("aria-pressed"), "false", "hidden state is preserved across Compare");
	assert.equal(canvas.viewport.classes.has("gd-pins-hidden"), true);
});

// ---- i18n (EN <-> ES in place without reloading frames)

test("marker deletion controls, context menu, status feedback, and Markers toggle switch EN <-> ES in place without reloading frames", async () => {
	const c1 = makeComment("c1", "01-a.html");
	const canvas = await loadMarkers({
		markup: true,
		replies: {
			[COMMENTS_URL]: { comments: [c1] },
			[`${COMMENTS_URL}/c1/delete`]: { ok: true, id: "c1" },
		},
	});
	reportPins(canvas, 0, [{ id: "c1", rect: { x: 20, y: 20, width: 30, height: 20 } }]);

	const framesBefore = canvas.frames();
	const sourcesBefore = framesBefore.map((frame) => frame.src);
	const fetchedBefore = canvas.fetched.length;
	const toggle = $(canvas, "gd-pins-toggle");

	const snapshot = () => {
		const delBtn = cardControls(cardItems(canvas)[0]).children[1];
		pinsOf(canvas, 0)[0].dispatch("contextmenu");
		const menu = [menuEl(canvas).getAttribute("aria-label"), ...menuLabels(canvas)];
		keyOn(menuItems(canvas)[0], "Escape");
		return {
			toggleText: toggle.textContent,
			toggleTitle: toggle.title,
			deleteText: delBtn.textContent,
			deleteAria: delBtn.getAttribute("aria-label"),
			menu,
		};
	};

	const englishShown = {
		toggleText: "Markers",
		toggleTitle: "Hide markers",
		deleteText: "Delete",
		deleteAria: "Delete comment 1",
		menu: ["Comment 1 actions", "Delete comment"],
	};
	const spanishShown = {
		toggleText: "Marcadores",
		toggleTitle: "Ocultar marcadores",
		deleteText: "Eliminar",
		deleteAria: "Eliminar el comentario 1",
		menu: ["Acciones del comentario 1", "Eliminar comentario"],
	};

	assert.deepEqual(snapshot(), englishShown);
	chooseLanguage(canvas, "Español");
	assert.deepEqual(snapshot(), spanishShown);

	// Hide markers while in Spanish and switch back to English and Spanish again: tooltip follows state.markers.
	toggle.dispatch("click");
	assert.equal(toggle.title, "Mostrar marcadores");
	chooseLanguage(canvas, "English");
	assert.equal(toggle.textContent, "Markers");
	assert.equal(toggle.title, "Show markers");
	chooseLanguage(canvas, "Español");
	assert.equal(toggle.textContent, "Marcadores");
	assert.equal(toggle.title, "Mostrar marcadores");
	toggle.dispatch("click");
	assert.equal(toggle.title, "Ocultar marcadores");

	assert.equal(canvas.fetched.length, fetchedBefore, "language switches fetch nothing");
	assert.ok(canvas.frames().every((frame, index) => frame === framesBefore[index] && frame.src === sourcesBefore[index]), "language switches reload no artboards");

	// Status lines in Spanish for failure and success.
	canvas.replies[`${COMMENTS_URL}/c1/delete`] = { __http: 500, reason: "disk full" };
	cardControls(cardItems(canvas)[0]).children[1].dispatch("click");
	await settle();
	assert.equal($(canvas, "gd-status").textContent, "No se eliminó el comentario: disk full");

	canvas.replies[`${COMMENTS_URL}/c1/delete`] = { ok: true, id: "c1" };
	canvas.replies[COMMENTS_URL] = { comments: [] };
	cardControls(cardItems(canvas)[0]).children[1].dispatch("click");
	await settle();
	assert.equal($(canvas, "gd-status").textContent, "Comentario eliminado");
});
