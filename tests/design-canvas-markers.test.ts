import assert from "node:assert/strict";
import test from "node:test";
import { boardsOf, click, findAll, flush, handoffDoc, inspectorPick, loadCanvas, memoryStorage, read, texts, withClass, type FakeElement } from "./support/design-canvas-dom.ts";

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
	const confirm = canvas.document.getElementById("gd-delete-all-confirm");
	for (const id of ["gd-delete-all-question", "gd-delete-all-yes", "gd-delete-all-no"]) {
		const child = canvas.document.getElementById(id);
		child.remove();
		confirm.append(child);
	}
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

test("out-of-order loadComments responses do not restore deleted comments or overwrite status with stale failures", async () => {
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

	// Start deleting both comments concurrently.
	cardControls(cardItems(canvas)[0]).children[1].dispatch("click");
	cardControls(cardItems(canvas)[1]).children[1].dispatch("click");

	// First delete resolves and starts loadComments() #1 (older snapshot [c2]).
	const refresh1 = deferred<Record<string, unknown>>();
	canvas.replies[COMMENTS_URL] = refresh1.promise;
	del1.resolve({ ok: true, id: "c1" });
	await settle();

	// Second delete resolves and starts loadComments() #2 (newer empty snapshot []).
	const refresh2 = deferred<Record<string, unknown>>();
	canvas.replies[COMMENTS_URL] = refresh2.promise;
	del2.resolve({ ok: true, id: "c2" });
	await settle();

	// Newer response resolves first -> list and pins become empty.
	refresh2.resolve({ comments: [] });
	await settle();
	assert.equal(cardItems(canvas).length, 0);
	assert.deepEqual(pinsOf(canvas, 0), []);
	assert.equal($(canvas, "gd-filter-open").textContent, "Open (0)");
	assert.deepEqual(canvas.boards[0].frame.contentWindow!.posted.at(-1), { type: "gd:pins", pins: [] });

	// Older response resolves last -> newer empty snapshot wins; c2 card and pin are not restored.
	refresh1.resolve({ comments: [c2] });
	await settle();
	assert.equal(cardItems(canvas).length, 0, "older refresh must not restore deleted comment card");
	assert.deepEqual(pinsOf(canvas, 0), [], "older refresh must not restore deleted comment pin");
	assert.equal($(canvas, "gd-filter-open").textContent, "Open (0)");
	assert.deepEqual(canvas.boards[0].frame.contentWindow!.posted.at(-1), { type: "gd:pins", pins: [] }, "older refresh must not re-post deleted pin");

	// An older failing GET .../comments rejecting after a newer GET .../comments succeeded preserves the newer snapshot and status.
	const staleFail = deferred<Record<string, unknown>>();
	canvas.replies[COMMENTS_URL] = staleFail.promise;
	await canvas.serverEvent("change", { slug: "alpha", file: "comments.json" });

	const newerOk = deferred<Record<string, unknown>>();
	canvas.replies[COMMENTS_URL] = newerOk.promise;
	await canvas.serverEvent("change", { slug: "alpha", file: "comments.json" });

	newerOk.resolve({ comments: [c2] });
	await settle();
	reportPins(canvas, 0, [{ id: "c2", rect: { x: 80, y: 40, width: 30, height: 20 } }]);
	assert.deepEqual(cardItems(canvas).map((item) => item.dataset.id), ["c2"]);
	assert.deepEqual(pinsOf(canvas, 0).map((pin) => pin.dataset.id), ["c2"]);
	assert.equal($(canvas, "gd-status").textContent, "Comment deleted");
	assert.equal($(canvas, "gd-status").classes.has("gd-error"), false);

	staleFail.resolve({ __http: 500, reason: "transient failure" });
	await settle();
	assert.deepEqual(cardItems(canvas).map((item) => item.dataset.id), ["c2"], "older failure must not wipe newer snapshot");
	assert.deepEqual(pinsOf(canvas, 0).map((pin) => pin.dataset.id), ["c2"], "older failure must not wipe newer pins");
	assert.equal($(canvas, "gd-status").textContent, "Comment deleted", "older failure must not overwrite status");
	assert.equal($(canvas, "gd-status").classes.has("gd-error"), false, "older failure must not mark status as error");
});

test("delete with screenshotError removes the comment from UI and surfaces localized EN and ES cleanup warnings while preserving relabel parity", async () => {
	const c1 = makeComment("c1", "01-a.html");
	const c2 = makeComment("c2", "01-a.html");
	const c3 = makeComment("c3", "01-a.html");
	const canvas = await loadMarkers({
		markup: true,
		replies: {
			[COMMENTS_URL]: { comments: [c1, c2, c3] },
			[`${COMMENTS_URL}/c1/delete`]: { ok: true, id: "c1", screenshotError: { path: "design/alpha/.screenshots/c1.png", reason: "EACCES" } },
			[`${COMMENTS_URL}/c2/delete`]: { ok: true, id: "c2", screenshotError: { path: "design/alpha/.screenshots/c2.png", reason: "EACCES" } },
			[`${COMMENTS_URL}/c3/delete`]: { ok: true, id: "c3", screenshotError: { path: "design/alpha/.screenshots/c3.png", reason: "" } },
		},
	});
	reportPins(canvas, 0, [
		{ id: "c1", rect: { x: 20, y: 20, width: 30, height: 20 } },
		{ id: "c2", rect: { x: 80, y: 40, width: 30, height: 20 } },
		{ id: "c3", rect: { x: 140, y: 60, width: 30, height: 20 } },
	]);
	const framesBefore = canvas.frames();
	const sourcesBefore = framesBefore.map((frame) => frame.src);

	// English delete with screenshotError: comment removed from UI, EN warning shown as error status.
	canvas.replies[COMMENTS_URL] = { comments: [c2, c3] };
	cardControls(cardItems(canvas)[0]).children[1].dispatch("click");
	await settle();
	assert.deepEqual(cardItems(canvas).map((item) => item.dataset.id), ["c2", "c3"]);
	assert.deepEqual(pinsOf(canvas, 0).map((pin) => pin.dataset.id), ["c2", "c3"]);
	assert.equal($(canvas, "gd-status").textContent, "Comment deleted, but screenshot design/alpha/.screenshots/c1.png could not be removed: EACCES");
	assert.equal($(canvas, "gd-status").classes.has("gd-error"), true);

	// Switch to Spanish: relabel() updates controls in place without reloading frames or fetching.
	const fetchedBefore = canvas.fetched.length;
	chooseLanguage(canvas, "Español");
	assert.equal(cardControls(cardItems(canvas)[0]).children[1].textContent, "Eliminar");
	assert.equal(cardControls(cardItems(canvas)[0]).children[1].getAttribute("aria-label"), "Eliminar el comentario 1");
	assert.equal(canvas.fetched.length, fetchedBefore, "relabel fetches nothing");
	assert.ok(canvas.frames().every((frame, index) => frame === framesBefore[index] && frame.src === sourcesBefore[index]), "relabel reloads no artboards");

	// Spanish delete with screenshotError: comment removed from UI, ES warning shown as error status.
	canvas.replies[COMMENTS_URL] = { comments: [c3] };
	cardControls(cardItems(canvas)[0]).children[1].dispatch("click");
	await settle();
	assert.deepEqual(cardItems(canvas).map((item) => item.dataset.id), ["c3"]);
	assert.deepEqual(pinsOf(canvas, 0).map((pin) => pin.dataset.id), ["c3"]);
	assert.equal($(canvas, "gd-status").textContent, "Comentario eliminado, pero no se pudo quitar la captura design/alpha/.screenshots/c2.png: EACCES");
	assert.equal($(canvas, "gd-status").classes.has("gd-error"), true);

	// Empty reason falls back to localized T.error.
	canvas.replies[COMMENTS_URL] = { comments: [] };
	cardControls(cardItems(canvas)[0]).children[1].dispatch("click");
	await settle();
	assert.equal(cardItems(canvas).length, 0);
	assert.deepEqual(pinsOf(canvas, 0), []);
	assert.equal($(canvas, "gd-status").textContent, "Comentario eliminado, pero no se pudo quitar la captura design/alpha/.screenshots/c3.png: error");
	assert.equal($(canvas, "gd-status").classes.has("gd-error"), true);
});

// ---- bulk comment selection and inline-confirmed "Delete"

const BULK_DELETE_URL = `${COMMENTS_URL}/delete`;
const cardCheckbox = (item: FakeElement) => withClass(item, "gd-comment-select")[0];
const toggleCheckbox = (checkbox: FakeElement, checked: boolean) => {
	checkbox.checked = checked;
	checkbox.dispatch("change");
};

test("index.html and canvas.css declare bulk selection, #gd-delete-all next to #gd-filter-resolved, inline confirmation, and no gd-mark*", () => {
	const html = read("index.html");
	assert.ok(!html.includes("gd-mark"), "index.html never uses gd-mark*");
	const tabStart = html.indexOf('<div id="gd-tabpanel-comments"');
	const tabEnd = html.indexOf('<div id="gd-quality"', tabStart);
	const panel = html.slice(tabStart, tabEnd);

	const barStart = panel.indexOf('<div class="gd-comments-bar">');
	const filterStart = panel.indexOf('<div class="gd-group gd-filter" role="group" aria-label="Show comments" data-i18n-aria-label="showComments">');
	const filterClose = panel.indexOf("</div>", filterStart);
	const deleteAllBtn = '<button type="button" id="gd-delete-all" class="gd-delete-all" data-i18n="deleteAll" disabled>Delete</button>';
	const deleteAllIndex = panel.indexOf(deleteAllBtn);
	const barClose = panel.indexOf("</div>", deleteAllIndex);
	assert.ok(barStart > 0 && barStart < filterStart, ".gd-comments-bar wraps .gd-filter");
	assert.ok(filterClose > filterStart && filterClose < deleteAllIndex, "#gd-delete-all sits right after .gd-filter, outside role=group");
	assert.equal(panel.slice(filterClose + "</div>".length, deleteAllIndex).trim(), "", "no intervening controls between .gd-filter and #gd-delete-all");
	assert.ok(barClose > deleteAllIndex, ".gd-comments-bar closes after #gd-delete-all");

	const confirmIndex = panel.indexOf('<div id="gd-delete-all-confirm" class="gd-delete-all-confirm" role="group" aria-label="Confirm deleting selected comments" data-i18n-aria-label="deleteAllConfirmAria" hidden>');
	const selectAllRowIndex = panel.indexOf('<label id="gd-select-all-row" class="gd-select-all-row" hidden>');
	const panelEmptyIndex = panel.indexOf('<p id="gd-panel-empty"');
	assert.ok(confirmIndex > barClose, "inline confirmation sits below .gd-comments-bar");
	assert.ok(panel.includes('<span id="gd-delete-all-question" class="gd-delete-all-question"></span>'));
	assert.ok(panel.includes('<button type="button" id="gd-delete-all-yes" class="gd-danger" data-i18n="deleteAllConfirm">Delete</button>'));
	assert.ok(panel.includes('<button type="button" id="gd-delete-all-no" data-i18n="deleteAllCancel">Cancel</button>'));
	assert.ok(selectAllRowIndex > confirmIndex && selectAllRowIndex < panelEmptyIndex, "select-all row sits below confirmation and above #gd-panel-empty");
	assert.ok(panel.includes('<input type="checkbox" id="gd-select-all" aria-label="Select all comments" data-i18n-aria-label="selectAllAria">'));
	assert.ok(panel.includes('<span data-i18n="selectAll">Select all</span>'));

	const css = read("canvas.css");
	assert.match(css, /\.gd-comments-bar\s*\{[^}]*display:\s*flex;/);
	assert.match(css, /\.gd-comments-bar\s+\.gd-filter\s*\{\s*margin-bottom:\s*0;\s*\}/);
	assert.match(css, /\.gd-delete-all\s*\{\s*margin-left:\s*auto;\s*\}/);
	assert.match(css, /\.gd-delete-all-confirm\s*\{[^}]*var\(--gd-danger\)/);
	assert.match(css, /\.gd-delete-all-confirm\[hidden\]\s*\{\s*display:\s*none;\s*\}/);
	assert.match(css, /\.gd-delete-all-confirm-actions\s*\{/);
	assert.match(css, /\.gd-danger\s*\{[^}]*var\(--gd-danger\)/);
	assert.match(css, /\.gd-select-all-row\s*\{[^}]*display:\s*inline-flex;/);
	assert.match(css, /\.gd-select-all-row\[hidden\]\s*\{\s*display:\s*none;\s*\}/);
	assert.match(css, /accent-color:\s*var\(--gd-accent\)/);
	assert.match(css, /\.gd-comment-row\s*\{[^}]*display:\s*flex;/);
	assert.match(css, /\.gd-comment-select\s*\{[^}]*margin-top:\s*10px;/);
	assert.match(css, /\.gd-comment-row\s+\.gd-comment-show\s*\{[^}]*flex:\s*1;/);
});

test("per-comment checkboxes select independently without triggering selectComment, drive tri-state select-all across Open and Resolved, and reset on design switches", async () => {
	// Empty list hides select-all and disables #gd-delete-all.
	const emptyCanvas = await loadMarkers();
	assert.equal($(emptyCanvas, "gd-select-all-row").hidden, true);
	assert.equal($(emptyCanvas, "gd-select-all").disabled, true);
	assert.equal($(emptyCanvas, "gd-select-all").checked, false);
	assert.equal($(emptyCanvas, "gd-select-all").indeterminate, false);
	assert.equal($(emptyCanvas, "gd-delete-all").disabled, true);
	assert.equal($(emptyCanvas, "gd-delete-all").textContent, "Delete");
	assert.equal($(emptyCanvas, "gd-delete-all-confirm").hidden, true);

	const c1 = makeComment("c1", "01-a.html");
	const c2 = makeComment("c2", "01-a.html");
	const r1 = makeComment("r1", "01-a.html", { status: "resolved" });
	const canvas = await loadMarkers({
		replies: {
			"/t/api/designs": { designs: [{ slug: "alpha", title: "Alpha", valid: true }, { slug: "beta", title: "Beta", valid: true }] },
			[COMMENTS_URL]: { comments: [c1, c2, r1] },
			"/t/api/designs/beta/comments": { comments: [makeComment("b1", "01-only.html")] },
		},
	});
	const selectAllRow = $(canvas, "gd-select-all-row");
	const selectAll = $(canvas, "gd-select-all");
	const deleteAll = $(canvas, "gd-delete-all");

	assert.equal(selectAllRow.hidden, false);
	assert.equal(selectAll.localName, "input");
	assert.equal(selectAll.checked, false);
	assert.equal(selectAll.indeterminate, false);
	assert.equal(selectAll.disabled, false);
	assert.equal(deleteAll.localName, "button");
	assert.equal(deleteAll.disabled, true);
	assert.equal(deleteAll.textContent, "Delete");

	// Checkbox sits inside .gd-comment-row as a sibling before .gd-comment-show, never nested inside the button.
	const firstCard = cardItems(canvas)[0];
	const firstRow = withClass(firstCard, "gd-comment-row")[0];
	assert.ok(firstRow, "card wraps checkbox and show button in .gd-comment-row");
	const firstShow = withClass(firstCard, "gd-comment-show")[0];
	const firstBox = cardCheckbox(firstCard);
	assert.equal(firstRow.children[0], firstBox);
	assert.equal(firstRow.children[1], firstShow);
	assert.equal(firstShow.contains(firstBox), false, "checkbox is outside .gd-comment-show");
	assert.equal(firstBox.getAttribute("aria-label"), "Select comment 1");
	assert.equal(cardCheckbox(cardItems(canvas)[1]).getAttribute("aria-label"), "Select comment 2");

	// Checking c1 updates tri-state select-all and count without calling selectComment.
	const transformBefore = canvas.world.style.transform;
	const highlightsBefore = canvas.boards[0].frame.contentWindow!.posted.filter((m) => m.type === "gd:highlight").length;
	toggleCheckbox(firstBox, true);
	assert.equal(cardItems(canvas)[0].classes.has("gd-active"), false, "checking a comment never activates it");
	assert.equal(canvas.world.style.transform, transformBefore, "checking a comment never pans the viewport");
	assert.equal(canvas.boards[0].frame.contentWindow!.posted.filter((m) => m.type === "gd:highlight").length, highlightsBefore);
	assert.equal(selectAll.checked, false);
	assert.equal(selectAll.indeterminate, true);
	assert.equal(deleteAll.disabled, false);
	assert.equal(deleteAll.textContent, "Delete (1)");

	// Checking c2 keeps select-all indeterminate because resolved comment r1 is still unchecked.
	toggleCheckbox(cardCheckbox(cardItems(canvas)[1]), true);
	assert.equal(selectAll.checked, false);
	assert.equal(selectAll.indeterminate, true);
	assert.equal(deleteAll.textContent, "Delete (2)");

	// Unchecking c1 keeps select-all indeterminate.
	toggleCheckbox(cardCheckbox(cardItems(canvas)[0]), false);
	assert.equal(selectAll.checked, false);
	assert.equal(selectAll.indeterminate, true);
	assert.equal(deleteAll.textContent, "Delete (1)");

	// Toggling select-all from indeterminate checks all comments across Open and Resolved.
	toggleCheckbox(selectAll, true);
	assert.equal(selectAll.checked, true);
	assert.equal(selectAll.indeterminate, false);
	assert.deepEqual(cardItems(canvas).map((item) => cardCheckbox(item).checked), [true, true]);
	assert.equal(deleteAll.textContent, "Delete (3)");

	// Design-wide scoping: switching Open <-> Resolved preserves selection across both tabs.
	$(canvas, "gd-filter-resolved").dispatch("click");
	assert.equal(cardItems(canvas).length, 1);
	assert.equal(cardCheckbox(cardItems(canvas)[0]).checked, true);
	assert.equal(selectAll.checked, true);
	assert.equal(selectAll.indeterminate, false);
	assert.equal(deleteAll.disabled, false);
	assert.equal(deleteAll.textContent, "Delete (3)");

	// Unchecking r1 returns select-all to indeterminate while keeping Open comments selected.
	toggleCheckbox(cardCheckbox(cardItems(canvas)[0]), false);
	assert.equal(selectAll.checked, false);
	assert.equal(selectAll.indeterminate, true);
	assert.equal(deleteAll.textContent, "Delete (2)");

	$(canvas, "gd-filter-open").dispatch("click");
	assert.deepEqual(cardItems(canvas).map((item) => cardCheckbox(item).checked), [true, true]);
	assert.equal(deleteAll.textContent, "Delete (2)");

	// Toggling select-all to true then false clears selection across both Open and Resolved.
	toggleCheckbox(selectAll, true);
	assert.equal(deleteAll.textContent, "Delete (3)");
	toggleCheckbox(selectAll, false);
	assert.equal(selectAll.checked, false);
	assert.equal(selectAll.indeterminate, false);
	assert.deepEqual(cardItems(canvas).map((item) => cardCheckbox(item).checked), [false, false]);
	assert.equal(deleteAll.disabled, true);
	assert.equal(deleteAll.textContent, "Delete");
	$(canvas, "gd-filter-resolved").dispatch("click");
	assert.equal(cardCheckbox(cardItems(canvas)[0]).checked, false);
	$(canvas, "gd-filter-open").dispatch("click");

	// Switching designs clears selection and dismisses an open inline confirmation.
	toggleCheckbox(cardCheckbox(cardItems(canvas)[0]), true);
	deleteAll.dispatch("click");
	assert.equal($(canvas, "gd-delete-all-confirm").hidden, false);
	$(canvas, "gd-design").value = "beta";
	$(canvas, "gd-design").dispatch("change");
	await settle();
	assert.equal($(canvas, "gd-delete-all-confirm").hidden, true, "design switch dismisses confirmation");
	assert.equal(cardItems(canvas).length, 1);
	assert.equal(cardCheckbox(cardItems(canvas)[0]).checked, false, "design switch clears selection");
	assert.equal(deleteAll.disabled, true);
});

test("inline confirmation opens on #gd-delete-all, focuses Cancel, and dismisses cleanly on Cancel, Escape, selection change, or filter change", async () => {
	const c1 = makeComment("c1", "01-a.html");
	const c2 = makeComment("c2", "01-a.html");
	const r1 = makeComment("r1", "01-a.html", { status: "resolved" });
	const canvas = await loadMarkers({ replies: { [COMMENTS_URL]: { comments: [c1, c2, r1] } } });
	const deleteAll = $(canvas, "gd-delete-all");
	const confirm = $(canvas, "gd-delete-all-confirm");
	const question = $(canvas, "gd-delete-all-question");
	const cancel = $(canvas, "gd-delete-all-no");

	// Clicking #gd-delete-all with nothing selected does nothing.
	deleteAll.dispatch("click");
	assert.equal(confirm.hidden, true);
	assert.deepEqual(canvas.posts, []);

	// Select 1 comment and open inline confirmation.
	toggleCheckbox(cardCheckbox(cardItems(canvas)[0]), true);
	deleteAll.dispatch("click");
	assert.equal(confirm.hidden, false);
	assert.equal(question.textContent, "Delete 1 selected comment?");
	assert.equal(canvas.document.activeElement, cancel, "Cancel button receives initial focus");
	assert.deepEqual(canvas.posts, []);

	// Cancel closes confirmation and returns focus to #gd-delete-all while preserving selection.
	cancel.dispatch("click");
	assert.equal(confirm.hidden, true);
	assert.equal(canvas.document.activeElement, deleteAll);
	assert.equal(deleteAll.textContent, "Delete (1)");
	assert.deepEqual(canvas.posts, []);

	// Select 2nd comment, open confirmation, and dismiss with Escape.
	toggleCheckbox(cardCheckbox(cardItems(canvas)[1]), true);
	deleteAll.dispatch("click");
	assert.equal(confirm.hidden, false);
	assert.equal(question.textContent, "Delete 2 selected comments?");
	assert.equal(canvas.document.activeElement, cancel);
	const esc = keyOn(cancel, "Escape");
	assert.equal(esc.defaultPrevented, true);
	assert.equal(esc.propagationStopped, true);
	assert.equal(confirm.hidden, true);
	assert.equal(canvas.document.activeElement, deleteAll);
	assert.deepEqual(canvas.posts, []);

	// Changing a per-comment checkbox dismisses an open confirmation.
	deleteAll.dispatch("click");
	assert.equal(confirm.hidden, false);
	toggleCheckbox(cardCheckbox(cardItems(canvas)[1]), false);
	assert.equal(confirm.hidden, true);
	assert.equal(deleteAll.textContent, "Delete (1)");

	// Toggling select-all dismisses an open confirmation and selects across Open and Resolved.
	deleteAll.dispatch("click");
	assert.equal(confirm.hidden, false);
	toggleCheckbox($(canvas, "gd-select-all"), true);
	assert.equal(confirm.hidden, true);
	assert.equal(deleteAll.textContent, "Delete (3)");

	// Opening confirmation with both statuses selected shows the Open + Resolved breakdown.
	deleteAll.dispatch("click");
	assert.equal(confirm.hidden, false);
	assert.equal(question.textContent, "Delete 3 selected comments (2 open, 1 resolved)?");

	// Switching filter tabs dismisses an open confirmation while preserving selection.
	$(canvas, "gd-filter-resolved").dispatch("click");
	assert.equal(confirm.hidden, true);
	assert.equal(deleteAll.disabled, false);
	assert.equal(deleteAll.textContent, "Delete (3)");
	assert.deepEqual(canvas.posts, []);
});

test("confirming bulk delete posts selected ids, disables controls while in flight, clears active highlight across surfaces, and renumbers remaining items", async () => {
	const c1 = makeComment("c1", "01-a.html");
	const c2 = makeComment("c2", "01-a.html", { sentAt: "2026-10-26T11:00:00.000Z" });
	const c3 = makeComment("c3", "01-a.html");
	const r1 = makeComment("r1", "01-a.html", { status: "resolved" });
	const bulkDel = deferred<Record<string, unknown>>();
	const canvas = await loadMarkers({
		replies: {
			[COMMENTS_URL]: { comments: [c1, c2, c3, r1] },
			[BULK_DELETE_URL]: bulkDel.promise,
		},
	});
	// Enter focus + All sizes so board 0 has multiple surfaces to receive gd:clear.
	click(canvas.boards[0].shield!, 200, 200);
	$(canvas, "gd-device").dispatch("click");
	findAll($(canvas, "gd-device-menu"), (element) => element.dataset.size === "all")[0].dispatch("click");
	const sizeFrames = findAll(canvas.viewport, (element) => element.classes.has("gd-size-iframe"));
	assert.equal(sizeFrames.length, 3);

	reportPins(canvas, 0, [
		{ id: "c1", rect: { x: 20, y: 20, width: 30, height: 20 } },
		{ id: "c2", rect: { x: 60, y: 30, width: 30, height: 20 } },
		{ id: "c3", rect: { x: 100, y: 40, width: 30, height: 20 } },
	]);
	// Activate c1 via its pin.
	pinsOf(canvas, 0)[0].dispatch("click");
	assert.equal(cardItems(canvas)[0].classes.has("gd-active"), true);
	assert.equal(pinsOf(canvas, 0)[0].classes.has("gd-pin-active"), true);

	const allFrames = [canvas.boards[0].frame, ...sizeFrames];
	const clearsBefore = allFrames.map((frame) => frame.contentWindow!.posted.filter((m) => m.type === "gd:clear").length);

	// Select c1 and c2 only (c3 unchecked, r1 on Resolved tab).
	toggleCheckbox(cardCheckbox(cardItems(canvas)[0]), true);
	toggleCheckbox(cardCheckbox(cardItems(canvas)[1]), true);
	$(canvas, "gd-delete-all").dispatch("click");
	const yes = $(canvas, "gd-delete-all-yes");
	yes.focus();
	yes.dispatch("click");

	// Request posted with exact selected ids; controls stay disabled while in flight.
	assert.deepEqual(canvas.posts, [{ url: BULK_DELETE_URL, body: { ids: ["c1", "c2"] } }]);
	assert.equal($(canvas, "gd-delete-all-confirm").hidden, true);
	assert.equal($(canvas, "gd-select-all").disabled, true);
	assert.equal($(canvas, "gd-delete-all").disabled, true);
	assert.equal(yes.disabled, true);
	assert.equal($(canvas, "gd-delete-all-no").disabled, true);
	assert.ok(cardItems(canvas).every((item) => cardCheckbox(item).disabled), "all checkboxes disabled while deleting");
	assert.ok(cardItems(canvas).every((item) => cardControls(item).children[1].disabled), "all per-card Delete buttons disabled while deleting");

	// Pin context menu Delete is also disabled while bulk delete is in flight.
	pinsOf(canvas, 0)[2].dispatch("contextmenu");
	assert.equal(menuItems(canvas)[0].getAttribute("aria-disabled"), "true");
	keyOn(menuItems(canvas)[0], "Escape");

	// Duplicate click while in flight sends no second POST.
	yes.dispatch("click");
	assert.equal(canvas.posts.length, 1);

	// Resolve batch delete.
	canvas.replies[COMMENTS_URL] = { comments: [c3, r1] };
	bulkDel.resolve({ ok: true, deleted: ["c1", "c2"], unknown: [] });
	await settle();

	const clearsAfter = allFrames.map((frame) => frame.contentWindow!.posted.filter((m) => m.type === "gd:clear"));
	assert.deepEqual(clearsAfter.map((clears) => clears.length), clearsBefore.map((count) => count + 2), "every surface of board 0 receives gd:clear for both deleted comments");
	for (const clears of clearsAfter) {
		assert.deepEqual(clears.slice(-2), [{ type: "gd:clear", id: "c1" }, { type: "gd:clear", id: "c2" }]);
	}
	assert.equal($(canvas, "gd-status").textContent, "Deleted 2 comments");
	assert.equal($(canvas, "gd-status").classes.has("gd-error"), false);
	assert.deepEqual(cardItems(canvas).map((item) => item.dataset.id), ["c3"]);
	assert.deepEqual(texts($(canvas, "gd-comment-list"), "gd-comment-number"), ["#1"]);
	assert.equal(cardItems(canvas)[0].classes.has("gd-active"), false);
	assert.deepEqual(pinsOf(canvas, 0).map((pin) => [pin.dataset.id, pin.textContent]), [["c3", "1"]]);
	assert.equal(canvas.document.activeElement, pinsOf(canvas, 0)[0], "valid focus moved to surviving pin during flight is preserved");
	assert.equal($(canvas, "gd-filter-open").textContent, "Open (1)");
	assert.equal($(canvas, "gd-filter-resolved").textContent, "Resolved (1)");
	assert.equal($(canvas, "gd-select-all").checked, false);
	assert.equal($(canvas, "gd-select-all").indeterminate, false);
	assert.equal($(canvas, "gd-select-all").disabled, false);
	assert.equal($(canvas, "gd-delete-all").disabled, true);
	assert.equal($(canvas, "gd-delete-all").textContent, "Delete");
	assert.equal(cardCheckbox(cardItems(canvas)[0]).disabled, false);
	assert.equal(cardControls(cardItems(canvas)[0]).children[1].disabled, false);

	// Single selected delete uses singular status message and moves focus safely to viewport when Confirm held focus.
	canvas.replies[BULK_DELETE_URL] = { ok: true, deleted: ["c3"], unknown: [] };
	canvas.replies[COMMENTS_URL] = { comments: [r1] };
	toggleCheckbox(cardCheckbox(cardItems(canvas)[0]), true);
	$(canvas, "gd-delete-all").dispatch("click");
	yes.focus();
	yes.dispatch("click");
	await settle();
	assert.deepEqual(canvas.posts.at(-1), { url: BULK_DELETE_URL, body: { ids: ["c3"] } });
	assert.equal($(canvas, "gd-status").textContent, "Deleted 1 comment");
	assert.equal($(canvas, "gd-status").classes.has("gd-error"), false);
	assert.equal(canvas.document.activeElement, canvas.viewport, "focus moves safely to viewport when hidden Confirm held focus");
	assert.equal($(canvas, "gd-select-all-row").hidden, false, "select-all stays visible while resolved comment r1 remains in the design");
	canvas.replies[BULK_DELETE_URL] = { ok: true, deleted: ["r1"], unknown: [] };
	canvas.replies[COMMENTS_URL] = { comments: [] };
	toggleCheckbox($(canvas, "gd-select-all"), true);
	assert.equal($(canvas, "gd-delete-all").textContent, "Delete (1)");
	$(canvas, "gd-delete-all").dispatch("click");
	yes.dispatch("click");
	await settle();
	assert.deepEqual(canvas.posts.at(-1), { url: BULK_DELETE_URL, body: { ids: ["r1"] } });
	assert.equal($(canvas, "gd-select-all-row").hidden, true);
});

test("bulk delete surfaces single and multiple screenshotErrors warnings and recovers cleanly from HTTP and network failures", async () => {
	const c1 = makeComment("c1", "01-a.html");
	const c2 = makeComment("c2", "01-a.html");
	const c3 = makeComment("c3", "01-a.html");
	const c4 = makeComment("c4", "01-a.html");
	const canvas = await loadMarkers({
		replies: {
			[COMMENTS_URL]: { comments: [c1, c2, c3, c4] },
			[BULK_DELETE_URL]: { __http: 500, reason: "disk full" },
		},
	});

	// HTTP failure reports error, keeps comments and selection, and re-enables all controls.
	toggleCheckbox(cardCheckbox(cardItems(canvas)[0]), true);
	toggleCheckbox(cardCheckbox(cardItems(canvas)[1]), true);
	$(canvas, "gd-delete-all").dispatch("click");
	$(canvas, "gd-delete-all-yes").dispatch("click");
	await settle();
	assert.equal($(canvas, "gd-status").textContent, "Comments not deleted: disk full");
	assert.equal($(canvas, "gd-status").classes.has("gd-error"), true);
	assert.equal(cardItems(canvas).length, 4);
	assert.equal($(canvas, "gd-select-all").disabled, false);
	assert.equal($(canvas, "gd-delete-all").disabled, false);
	assert.equal($(canvas, "gd-delete-all").textContent, "Delete (2)");
	assert.equal(cardCheckbox(cardItems(canvas)[0]).disabled, false);

	// Network throw failure also reports error and re-enables cleanly.
	canvas.replies[BULK_DELETE_URL] = { __throw: "network down" };
	$(canvas, "gd-delete-all").dispatch("click");
	$(canvas, "gd-delete-all-yes").dispatch("click");
	await settle();
	assert.equal($(canvas, "gd-status").textContent, "Comments not deleted: network down");
	assert.equal($(canvas, "gd-status").classes.has("gd-error"), true);
	assert.equal($(canvas, "gd-delete-all").disabled, false);

	// Single screenshotError with path surfaces specific path and reason.
	canvas.replies[BULK_DELETE_URL] = {
		ok: true,
		deleted: ["c1", "c2"],
		unknown: [],
		screenshotErrors: [{ id: "c1", path: "design/alpha/.screenshots/c1.png", reason: "EACCES" }],
	};
	canvas.replies[COMMENTS_URL] = { comments: [c3, c4] };
	$(canvas, "gd-delete-all").dispatch("click");
	$(canvas, "gd-delete-all-yes").dispatch("click");
	await settle();
	assert.equal($(canvas, "gd-status").textContent, "Deleted 2 comments, but screenshot design/alpha/.screenshots/c1.png could not be removed: EACCES");
	assert.equal($(canvas, "gd-status").classes.has("gd-error"), true);
	assert.deepEqual(cardItems(canvas).map((item) => item.dataset.id), ["c3", "c4"]);

	// Multiple screenshotErrors surface count warning.
	canvas.replies[BULK_DELETE_URL] = {
		ok: true,
		deleted: ["c3", "c4"],
		unknown: [],
		screenshotErrors: [
			{ id: "c3", path: "design/alpha/.screenshots/c3.png", reason: "EACCES" },
			{ id: "c4", path: "design/alpha/.screenshots/c4.png", reason: "EPERM" },
		],
	};
	canvas.replies[COMMENTS_URL] = { comments: [] };
	toggleCheckbox($(canvas, "gd-select-all"), true);
	$(canvas, "gd-delete-all").dispatch("click");
	$(canvas, "gd-delete-all-yes").dispatch("click");
	await settle();
	assert.equal($(canvas, "gd-status").textContent, "Deleted 2 comments, but 2 screenshots could not be removed");
	assert.equal($(canvas, "gd-status").classes.has("gd-error"), true);
	assert.equal(cardItems(canvas).length, 0);
});

test("bulk selection controls, inline confirmation, checkbox aria-labels, and status feedback switch EN <-> ES in place without reloading frames", async () => {
	const c1 = makeComment("c1", "01-a.html");
	const c2 = makeComment("c2", "01-a.html");
	const c3 = makeComment("c3", "01-a.html");
	const c4 = makeComment("c4", "01-a.html");
	const c5 = makeComment("c5", "01-a.html");
	const canvas = await loadMarkers({
		markup: true,
		replies: { [COMMENTS_URL]: { comments: [c1, c2, c3, c4, c5] } },
	});
	const framesBefore = canvas.frames();
	const sourcesBefore = framesBefore.map((frame) => frame.src);
	const fetchedBefore = canvas.fetched.length;

	const selectAllSpan = () => findAll(canvas.document.body, (el) => el.getAttribute("data-i18n") === "selectAll")[0].textContent;
	const snapshot = () => ({
		selectAllText: selectAllSpan(),
		selectAllAria: $(canvas, "gd-select-all").getAttribute("aria-label"),
		deleteAllText: $(canvas, "gd-delete-all").textContent,
		confirmAria: $(canvas, "gd-delete-all-confirm").getAttribute("aria-label"),
		question: $(canvas, "gd-delete-all-question").textContent,
		yes: $(canvas, "gd-delete-all-yes").textContent,
		no: $(canvas, "gd-delete-all-no").textContent,
		cardAria: cardItems(canvas).slice(0, 2).map((item) => cardCheckbox(item).getAttribute("aria-label")),
	});

	// Check 1 comment and open inline confirmation.
	toggleCheckbox(cardCheckbox(cardItems(canvas)[0]), true);
	$(canvas, "gd-delete-all").dispatch("click");

	const englishOne = {
		selectAllText: "Select all",
		selectAllAria: "Select all comments",
		deleteAllText: "Delete (1)",
		confirmAria: "Confirm deleting selected comments",
		question: "Delete 1 selected comment?",
		yes: "Delete",
		no: "Cancel",
		cardAria: ["Select comment 1", "Select comment 2"],
	};
	const spanishOne = {
		selectAllText: "Seleccionar todo",
		selectAllAria: "Seleccionar todos los comentarios",
		deleteAllText: "Eliminar (1)",
		confirmAria: "Confirmar la eliminación de los comentarios seleccionados",
		question: "¿Eliminar 1 comentario seleccionado?",
		yes: "Eliminar",
		no: "Cancelar",
		cardAria: ["Seleccionar el comentario 1", "Seleccionar el comentario 2"],
	};

	assert.deepEqual(snapshot(), englishOne);
	chooseLanguage(canvas, "Español");
	assert.deepEqual(snapshot(), spanishOne);
	chooseLanguage(canvas, "English");
	assert.deepEqual(snapshot(), englishOne);
	chooseLanguage(canvas, "Español");
	assert.deepEqual(snapshot(), spanishOne);

	// Plural prompt in Spanish and back to English.
	toggleCheckbox(cardCheckbox(cardItems(canvas)[1]), true);
	$(canvas, "gd-delete-all").dispatch("click");
	assert.equal($(canvas, "gd-delete-all").textContent, "Eliminar (2)");
	assert.equal($(canvas, "gd-delete-all-question").textContent, "¿Eliminar 2 comentarios seleccionados?");
	chooseLanguage(canvas, "English");
	assert.equal($(canvas, "gd-delete-all").textContent, "Delete (2)");
	assert.equal($(canvas, "gd-delete-all-question").textContent, "Delete 2 selected comments?");
	chooseLanguage(canvas, "Español");
	assert.equal($(canvas, "gd-delete-all").textContent, "Eliminar (2)");
	assert.equal($(canvas, "gd-delete-all-question").textContent, "¿Eliminar 2 comentarios seleccionados?");

	assert.equal(canvas.fetched.length, fetchedBefore, "language switches fetch nothing");
	assert.ok(canvas.frames().every((frame, index) => frame === framesBefore[index] && frame.src === sourcesBefore[index]), "language switches reload no artboards");

	// Spanish status feedback: error, single screenshotError, multiple screenshotErrors, singular success, plural success.
	canvas.replies[BULK_DELETE_URL] = { __http: 500, reason: "disk full" };
	$(canvas, "gd-delete-all-yes").dispatch("click");
	await settle();
	assert.equal($(canvas, "gd-status").textContent, "No se eliminaron los comentarios: disk full");

	canvas.replies[BULK_DELETE_URL] = {
		ok: true,
		deleted: ["c1", "c2"],
		unknown: [],
		screenshotErrors: [{ id: "c1", path: "design/alpha/.screenshots/c1.png", reason: "EACCES" }],
	};
	canvas.replies[COMMENTS_URL] = { comments: [c3, c4, c5] };
	$(canvas, "gd-delete-all").dispatch("click");
	$(canvas, "gd-delete-all-yes").dispatch("click");
	await settle();
	assert.equal($(canvas, "gd-status").textContent, "Se eliminaron 2 comentarios, pero no se pudo quitar la captura design/alpha/.screenshots/c1.png: EACCES");

	canvas.replies[BULK_DELETE_URL] = {
		ok: true,
		deleted: ["c3", "c4"],
		unknown: [],
		screenshotErrors: [
			{ id: "c3", path: "design/alpha/.screenshots/c3.png", reason: "EACCES" },
			{ id: "c4", path: "design/alpha/.screenshots/c4.png", reason: "EPERM" },
		],
	};
	canvas.replies[COMMENTS_URL] = { comments: [c5] };
	toggleCheckbox(cardCheckbox(cardItems(canvas)[0]), true);
	toggleCheckbox(cardCheckbox(cardItems(canvas)[1]), true);
	$(canvas, "gd-delete-all").dispatch("click");
	$(canvas, "gd-delete-all-yes").dispatch("click");
	await settle();
	assert.equal($(canvas, "gd-status").textContent, "Se eliminaron 2 comentarios, pero no se pudieron quitar 2 capturas");

	canvas.replies[BULK_DELETE_URL] = { ok: true, deleted: ["c5"], unknown: [] };
	canvas.replies[COMMENTS_URL] = { comments: [] };
	toggleCheckbox(cardCheckbox(cardItems(canvas)[0]), true);
	$(canvas, "gd-delete-all").dispatch("click");
	$(canvas, "gd-delete-all-yes").dispatch("click");
	await settle();
	assert.equal($(canvas, "gd-status").textContent, "Se eliminó 1 comentario");
	assert.equal($(canvas, "gd-delete-all").textContent, "Eliminar");
});

test("switching #gd-design to an invalid (422) or 0-artboard design clears comments, selection, and inline confirmation cleanly", async () => {
	const c1 = makeComment("c1", "01-a.html");
	const canvas = await loadMarkers({
		markup: true,
		replies: {
			"/t/api/designs": {
				designs: [
					{ slug: "alpha", title: "Alpha", valid: true },
					{ slug: "broken", title: "Broken", valid: false },
					{ slug: "empty", title: "Empty", valid: true },
				],
			},
			"/t/api/designs/broken": { __http: 422, error: "invalid-manifest", reason: "broken json" },
			"/t/api/designs/empty": { slug: "empty", title: "Empty", artboards: [] },
			[COMMENTS_URL]: { comments: [c1] },
		},
	});

	// Switch to broken (422) design while a comment is checked and inline confirmation is open.
	toggleCheckbox(cardCheckbox(cardItems(canvas)[0]), true);
	$(canvas, "gd-delete-all").dispatch("click");
	assert.equal($(canvas, "gd-delete-all-confirm").hidden, false);
	$(canvas, "gd-design").value = "broken";
	$(canvas, "gd-design").dispatch("change");
	await settle();
	assert.equal($(canvas, "gd-delete-all-confirm").hidden, true, "invalid design switch dismisses inline confirmation");
	assert.equal($(canvas, "gd-delete-all").disabled, true, "invalid design switch clears selection");
	assert.equal(cardItems(canvas).length, 0, "invalid design switch clears prior design comments");
	assert.equal($(canvas, "gd-select-all-row").hidden, true);

	// Return to alpha, re-open confirmation, then switch to 0-artboard design: no stale IDs can be posted to empty.
	$(canvas, "gd-design").value = "alpha";
	$(canvas, "gd-design").dispatch("change");
	await settle();
	assert.equal(cardItems(canvas).length, 1);
	toggleCheckbox(cardCheckbox(cardItems(canvas)[0]), true);
	$(canvas, "gd-delete-all").dispatch("click");
	assert.equal($(canvas, "gd-delete-all-confirm").hidden, false);
	const postsBefore = canvas.posts.length;
	$(canvas, "gd-design").value = "empty";
	$(canvas, "gd-design").dispatch("change");
	await settle();
	assert.equal($(canvas, "gd-delete-all-confirm").hidden, true, "empty-artboards design switch dismisses confirmation");
	assert.equal($(canvas, "gd-delete-all").disabled, true);
	assert.equal(cardItems(canvas).length, 0);
	assert.equal(canvas.posts.length, postsBefore, "no cross-design delete POST occurs");
});

test("loadComments sends gd:clear when a refresh removes the active comment (including SSE before bulk delete) and preserves highlight when it still exists", async () => {
	const c1 = makeComment("c1", "01-a.html");
	const c2 = makeComment("c2", "01-a.html");
	const bulkDel = deferred<Record<string, unknown>>();
	const canvas = await loadMarkers({
		markup: true,
		replies: {
			[COMMENTS_URL]: { comments: [c1, c2] },
			[BULK_DELETE_URL]: bulkDel.promise,
		},
	});
	reportPins(canvas, 0, [
		{ id: "c1", rect: { x: 20, y: 20, width: 30, height: 20 } },
		{ id: "c2", rect: { x: 80, y: 40, width: 30, height: 20 } },
	]);

	// Select c1 so it becomes active.
	withClass(cardItems(canvas)[0], "gd-comment-show")[0].dispatch("click");
	assert.equal(cardItems(canvas)[0].classes.has("gd-active"), true);
	const clearsAfterSelect = canvas.boards[0].frame.contentWindow!.posted.filter((m: { type: string }) => m.type === "gd:clear").length;

	// Refresh that drops non-active c2 while retaining c1 sends id-scoped gd:clear only for vanished c2 and keeps c1 active.
	canvas.replies[COMMENTS_URL] = { comments: [c1] };
	await canvas.serverEvent("change", { slug: "alpha", file: "comments.json" });
	await settle();
	const clearsAfterDropC2 = canvas.boards[0].frame.contentWindow!.posted.filter((m: { type: string }) => m.type === "gd:clear");
	assert.equal(clearsAfterDropC2.length, clearsAfterSelect + 1, "vanished non-active comment c2 receives gd:clear");
	assert.deepEqual(clearsAfterDropC2.at(-1), { type: "gd:clear", id: "c2" });
	assert.equal(cardItems(canvas)[0].classes.has("gd-active"), true);

	// Refresh that drops nothing sends no gd:clear and keeps c1 active.
	await canvas.serverEvent("change", { slug: "alpha", file: "comments.json" });
	await settle();
	assert.equal(canvas.boards[0].frame.contentWindow!.posted.filter((m: { type: string }) => m.type === "gd:clear").length, clearsAfterSelect + 1, "highlight preserved when nothing vanished");
	assert.equal(cardItems(canvas)[0].classes.has("gd-active"), true);

	// Start bulk delete of c1; SSE comments.json refresh completes BEFORE bulk delete response resolves.
	toggleCheckbox(cardCheckbox(cardItems(canvas)[0]), true);
	$(canvas, "gd-delete-all").dispatch("click");
	$(canvas, "gd-delete-all-yes").dispatch("click");
	canvas.replies[COMMENTS_URL] = { comments: [] };
	await canvas.serverEvent("change", { slug: "alpha", file: "comments.json" });
	await settle();
	const clearsAfterDropC1 = canvas.boards[0].frame.contentWindow!.posted.filter((m: { type: string }) => m.type === "gd:clear");
	assert.equal(clearsAfterDropC1.length, clearsAfterSelect + 2, "loadComments sends gd:clear when active comment disappears");
	assert.deepEqual(clearsAfterDropC1.at(-1), { type: "gd:clear", id: "c1" });
	assert.equal(cardItems(canvas).length, 0);

	bulkDel.resolve({ ok: true, deleted: ["c1"], unknown: [] });
	await settle();
	assert.equal(cardItems(canvas).length, 0);
});

test("single and bulk deletion preserve screenshot cleanup warnings when the follow-up loadComments refresh fails", async () => {
	const c1 = makeComment("c1", "01-a.html");
	const c2 = makeComment("c2", "01-a.html");
	const c3 = makeComment("c3", "01-a.html");
	const canvas = await loadMarkers({
		markup: true,
		replies: {
			[COMMENTS_URL]: { comments: [c1, c2, c3] },
			[`${COMMENTS_URL}/c1/delete`]: { ok: true, id: "c1", screenshotError: { path: "design/alpha/.screenshots/c1.png", reason: "EACCES" } },
			[BULK_DELETE_URL]: {
				ok: true,
				deleted: ["c2", "c3"],
				unknown: [],
				screenshotErrors: [{ id: "c2", path: "design/alpha/.screenshots/c2.png", reason: "EACCES" }],
			},
		},
	});

	// Single delete returns screenshotError, and follow-up GET fails -> status preserves both cleanup warning (with path) and refresh error.
	canvas.replies[COMMENTS_URL] = { __http: 500, reason: "disk read failed" };
	cardControls(cardItems(canvas)[0]).children[1].dispatch("click");
	await settle();
	const singleStatus = $(canvas, "gd-status").textContent;
	assert.ok(singleStatus.includes("design/alpha/.screenshots/c1.png"), `expected screenshot path in: ${singleStatus}`);
	assert.ok(singleStatus.includes("EACCES"), `expected cleanup reason in: ${singleStatus}`);
	assert.ok(singleStatus.includes("disk read failed"), `expected refresh error in: ${singleStatus}`);
	assert.equal($(canvas, "gd-status").classes.has("gd-error"), true);

	// Reload comments cleanly, then run bulk delete returning screenshotErrors with failing follow-up GET.
	canvas.replies[COMMENTS_URL] = { comments: [c2, c3] };
	await canvas.serverEvent("change", { slug: "alpha", file: "comments.json" });
	await settle();
	toggleCheckbox($(canvas, "gd-select-all"), true);
	$(canvas, "gd-delete-all").dispatch("click");
	canvas.replies[COMMENTS_URL] = { __http: 500, reason: "refresh timeout" };
	$(canvas, "gd-delete-all-yes").dispatch("click");
	await settle();
	const bulkStatus = $(canvas, "gd-status").textContent;
	assert.ok(bulkStatus.includes("design/alpha/.screenshots/c2.png"), `expected screenshot path in: ${bulkStatus}`);
	assert.ok(bulkStatus.includes("EACCES"), `expected cleanup reason in: ${bulkStatus}`);
	assert.ok(bulkStatus.includes("refresh timeout"), `expected refresh error in: ${bulkStatus}`);
	assert.equal($(canvas, "gd-status").classes.has("gd-error"), true);
});

test("delayed SSE comments.json refresh failures after single and bulk deletion preserve screenshot cleanup warnings without nesting and clear on other status updates or design switches", async () => {
	const c1 = makeComment("c1", "01-a.html");
	const c2 = makeComment("c2", "01-a.html");
	const c3 = makeComment("c3", "01-a.html");
	const c4 = makeComment("c4", "01-a.html");
	const c5 = makeComment("c5", "01-a.html");
	const canvas = await loadMarkers({
		markup: true,
		replies: {
			"/t/api/designs": { designs: [{ slug: "alpha", title: "Alpha", valid: true }, { slug: "beta", title: "Beta", valid: true }] },
			[COMMENTS_URL]: { comments: [c1, c2, c3, c4, c5] },
			[`${COMMENTS_URL}/c1/delete`]: { ok: true, id: "c1", screenshotError: { path: "design/alpha/.screenshots/c1.png", reason: "EACCES" } },
			[`${COMMENTS_URL}/c2/delete`]: { ok: true, id: "c2", screenshotError: { path: "design/alpha/.screenshots/c2.png", reason: "EPERM" } },
			[`${COMMENTS_URL}/c5/delete`]: { ok: true, id: "c5" },
			[BULK_DELETE_URL]: {
				ok: true,
				deleted: ["c3", "c4"],
				unknown: [],
				screenshotErrors: [{ id: "c3", path: "design/alpha/.screenshots/c3.png", reason: "EBUSY" }],
			},
			"/t/api/designs/beta/comments": { __http: 500, reason: "beta unreadable" },
		},
	});

	// 1. Single delete with screenshotError: SSE refresh arrives while first loadComments() is pending and fails.
	const firstSingleRefresh = deferred<Record<string, unknown>>();
	canvas.replies[COMMENTS_URL] = firstSingleRefresh.promise;
	cardControls(cardItems(canvas)[0]).children[1].dispatch("click");
	await settle();
	const singleWarning1 = "Comment deleted, but screenshot design/alpha/.screenshots/c1.png could not be removed: EACCES";
	assert.equal($(canvas, "gd-status").textContent, singleWarning1);

	canvas.replies[COMMENTS_URL] = { __http: 500, reason: "sse read failed 1" };
	await canvas.serverEvent("change", { slug: "alpha", file: "comments.json" });
	await settle();
	assert.equal($(canvas, "gd-status").textContent, `${singleWarning1} (comments.json for alpha cannot be read: sse read failed 1)`);
	assert.equal($(canvas, "gd-status").classes.has("gd-error"), true);

	// Stale first refresh resolving later with a distinct snapshot must not clobber status or rendered cards; second SSE failure must not nest parentheses.
	firstSingleRefresh.resolve({ comments: [c1, c2, c3, c4, c5] });
	await settle();
	assert.deepEqual(cardItems(canvas).map((item) => item.dataset.id), ["c2", "c3", "c4", "c5"]);
	assert.equal($(canvas, "gd-status").textContent, `${singleWarning1} (comments.json for alpha cannot be read: sse read failed 1)`);
	canvas.replies[COMMENTS_URL] = { __http: 500, reason: "sse read failed 2" };
	await canvas.serverEvent("change", { slug: "alpha", file: "comments.json" });
	await settle();
	assert.equal($(canvas, "gd-status").textContent, `${singleWarning1} (comments.json for alpha cannot be read: sse read failed 2)`);
	assert.equal($(canvas, "gd-status").classes.has("gd-error"), true);

	// Another status update (Comment mode) clears the stored warning so a later refresh failure never resurrects it.
	$(canvas, "gd-comment").dispatch("click");
	assert.equal($(canvas, "gd-status").textContent, "Comment mode: click an element in an artboard");
	canvas.replies[COMMENTS_URL] = { __http: 500, reason: "after comment mode" };
	await canvas.serverEvent("change", { slug: "alpha", file: "comments.json" });
	await settle();
	assert.equal($(canvas, "gd-status").textContent, "comments.json for alpha cannot be read: after comment mode");
	assert.equal($(canvas, "gd-status").classes.has("gd-error"), true);
	$(canvas, "gd-comment").dispatch("click");

	// 2. Single delete with screenshotError: first loadComments() succeeds, then a delayed SSE refresh fails.
	canvas.replies[COMMENTS_URL] = { comments: [c2, c3, c4, c5] };
	await canvas.serverEvent("change", { slug: "alpha", file: "comments.json" });
	await settle();
	canvas.replies[COMMENTS_URL] = { comments: [c3, c4, c5] };
	cardControls(cardItems(canvas)[0]).children[1].dispatch("click");
	await settle();
	const singleWarning2 = "Comment deleted, but screenshot design/alpha/.screenshots/c2.png could not be removed: EPERM";
	assert.equal($(canvas, "gd-status").textContent, singleWarning2);

	canvas.replies[COMMENTS_URL] = { __http: 500, reason: "delayed single sse fail" };
	await canvas.serverEvent("change", { slug: "alpha", file: "comments.json" });
	await settle();
	assert.equal($(canvas, "gd-status").textContent, `${singleWarning2} (comments.json for alpha cannot be read: delayed single sse fail)`);
	assert.equal($(canvas, "gd-status").classes.has("gd-error"), true);

	// 3. Bulk delete with screenshotErrors: SSE fails while first refresh is pending, without nesting on a second failure.
	canvas.replies[COMMENTS_URL] = { comments: [c3, c4, c5] };
	await canvas.serverEvent("change", { slug: "alpha", file: "comments.json" });
	await settle();
	toggleCheckbox(cardCheckbox(cardItems(canvas)[0]), true);
	toggleCheckbox(cardCheckbox(cardItems(canvas)[1]), true);
	$(canvas, "gd-delete-all").dispatch("click");
	const firstBulkRefresh = deferred<Record<string, unknown>>();
	canvas.replies[COMMENTS_URL] = firstBulkRefresh.promise;
	$(canvas, "gd-delete-all-yes").dispatch("click");
	await settle();
	const bulkWarning = "Deleted 2 comments, but screenshot design/alpha/.screenshots/c3.png could not be removed: EBUSY";
	assert.equal($(canvas, "gd-status").textContent, bulkWarning);

	canvas.replies[COMMENTS_URL] = { __http: 500, reason: "bulk pending sse fail" };
	await canvas.serverEvent("change", { slug: "alpha", file: "comments.json" });
	await settle();
	assert.equal($(canvas, "gd-status").textContent, `${bulkWarning} (comments.json for alpha cannot be read: bulk pending sse fail)`);
	assert.equal($(canvas, "gd-status").classes.has("gd-error"), true);

	firstBulkRefresh.resolve({ comments: [c3, c4, c5] });
	await settle();
	assert.deepEqual(cardItems(canvas).map((item) => item.dataset.id), ["c5"]);
	assert.equal($(canvas, "gd-status").textContent, `${bulkWarning} (comments.json for alpha cannot be read: bulk pending sse fail)`);
	canvas.replies[COMMENTS_URL] = { __http: 500, reason: "bulk sse fail 2" };
	await canvas.serverEvent("change", { slug: "alpha", file: "comments.json" });
	await settle();
	assert.equal($(canvas, "gd-status").textContent, `${bulkWarning} (comments.json for alpha cannot be read: bulk sse fail 2)`);

	// 4. Bulk delete with screenshotErrors: first refresh succeeds, then a delayed SSE refresh fails.
	canvas.replies[COMMENTS_URL] = { comments: [c3, c4, c5] };
	await canvas.serverEvent("change", { slug: "alpha", file: "comments.json" });
	await settle();
	toggleCheckbox(cardCheckbox(cardItems(canvas)[0]), true);
	toggleCheckbox(cardCheckbox(cardItems(canvas)[1]), true);
	$(canvas, "gd-delete-all").dispatch("click");
	canvas.replies[COMMENTS_URL] = { comments: [c5] };
	$(canvas, "gd-delete-all-yes").dispatch("click");
	await settle();
	assert.equal($(canvas, "gd-status").textContent, bulkWarning);

	canvas.replies[COMMENTS_URL] = { __http: 500, reason: "delayed bulk sse fail" };
	await canvas.serverEvent("change", { slug: "alpha", file: "comments.json" });
	await settle();
	assert.equal($(canvas, "gd-status").textContent, `${bulkWarning} (comments.json for alpha cannot be read: delayed bulk sse fail)`);
	assert.equal($(canvas, "gd-status").classes.has("gd-error"), true);

	// 5. Clean delete clears the stored warning so a subsequent SSE failure does not resurrect it.
	canvas.replies[COMMENTS_URL] = { comments: [c5] };
	await canvas.serverEvent("change", { slug: "alpha", file: "comments.json" });
	await settle();
	canvas.replies[COMMENTS_URL] = { comments: [] };
	cardControls(cardItems(canvas)[0]).children[1].dispatch("click");
	await settle();
	assert.equal($(canvas, "gd-status").textContent, "Comment deleted");
	assert.equal($(canvas, "gd-status").classes.has("gd-error"), false);

	canvas.replies[COMMENTS_URL] = { __http: 500, reason: "after clean delete" };
	await canvas.serverEvent("change", { slug: "alpha", file: "comments.json" });
	await settle();
	assert.equal($(canvas, "gd-status").textContent, "comments.json for alpha cannot be read: after clean delete");

	// 6. Design switch clears the prior design's warning before the next design's comments load fails.
	canvas.replies[COMMENTS_URL] = { comments: [c1] };
	await canvas.serverEvent("change", { slug: "alpha", file: "comments.json" });
	await settle();
	canvas.replies[COMMENTS_URL] = { comments: [] };
	cardControls(cardItems(canvas)[0]).children[1].dispatch("click");
	await settle();
	assert.equal($(canvas, "gd-status").textContent, singleWarning1);

	$(canvas, "gd-design").value = "beta";
	$(canvas, "gd-design").dispatch("change");
	await settle();
	assert.equal($(canvas, "gd-status").textContent, "comments.json for beta cannot be read: beta unreadable");
	assert.equal($(canvas, "gd-status").classes.has("gd-error"), true);
});

test("vanished or deleted comments post id-scoped gd:clear to every surface including one with an open popover pick while clearing activeId", async () => {
	const c1 = makeComment("c1", "01-a.html");
	const c2 = makeComment("c2", "01-a.html");
	const canvas = await loadMarkers({
		markup: true,
		replies: {
			[COMMENTS_URL]: { comments: [c1, c2] },
			[`${COMMENTS_URL}/c1/delete`]: { ok: true, id: "c1" },
			[BULK_DELETE_URL]: { ok: true, deleted: ["c2"], unknown: [] },
		},
	});
	const clearsOf = (frame: FakeElement) => frame.contentWindow!.posted.filter((message: { type: string }) => message.type === "gd:clear");

	// Normal vanished-comment SSE refresh without a pick sends { type: "gd:clear", id: "c1" }.
	withClass(cardItems(canvas)[0], "gd-comment-show")[0].dispatch("click");
	assert.equal(cardItems(canvas)[0].classes.has("gd-active"), true);
	const baseClears = clearsOf(canvas.boards[0].frame).length;
	canvas.replies[COMMENTS_URL] = { comments: [c2] };
	await canvas.serverEvent("change", { slug: "alpha", file: "comments.json" });
	await settle();
	assert.equal(cardItems(canvas).every((item) => !item.classes.has("gd-active")), true);
	assert.equal(clearsOf(canvas.boards[0].frame).length, baseClears + 1);
	assert.deepEqual(clearsOf(canvas.boards[0].frame).at(-1), { type: "gd:clear", id: "c1" });

	// Select c1, then pick another element on the same board (opening #gd-popover), then SSE removes c1.
	canvas.replies[COMMENTS_URL] = { comments: [c1, c2] };
	await canvas.serverEvent("change", { slug: "alpha", file: "comments.json" });
	await settle();
	reportPins(canvas, 0, [
		{ id: "c1", rect: { x: 20, y: 20, width: 30, height: 20 } },
		{ id: "c2", rect: { x: 80, y: 40, width: 30, height: 20 } },
	]);
	withClass(cardItems(canvas)[0], "gd-comment-show")[0].dispatch("click");
	assert.equal(cardItems(canvas)[0].classes.has("gd-active"), true);
	assert.equal(pinsOf(canvas, 0)[0].classes.has("gd-pin-active"), true);

	$(canvas, "gd-comment").dispatch("click");
	canvas.message(canvas.boards[0].frame.contentWindow, inspectorPick(canvas.boards[0].frame, {
		type: "gd:pick",
		selector: "#draft-target",
		excerpt: "Draft",
		rect: { x: 10, y: 10, width: 40, height: 20 },
	}));
	assert.equal($(canvas, "gd-popover").hidden, false, "draft popover opens on the picked surface");

	const clearsWithPick = clearsOf(canvas.boards[0].frame).length;
	canvas.replies[COMMENTS_URL] = { comments: [c2] };
	await canvas.serverEvent("change", { slug: "alpha", file: "comments.json" });
	await settle();
	assert.equal(cardItems(canvas).every((item) => !item.classes.has("gd-active")), true, "activeId clears unconditionally");
	assert.equal(pinsOf(canvas, 0).every((pin) => !pin.classes.has("gd-pin-active")), true, "pin active class clears unconditionally");
	assert.equal($(canvas, "gd-popover").hidden, false, "draft popover stays open");
	assert.equal(clearsOf(canvas.boards[0].frame).length, clearsWithPick + 1, "picked surface receives id-scoped gd:clear so inspector.js decides ownership");
	assert.deepEqual(clearsOf(canvas.boards[0].frame).at(-1), { type: "gd:clear", id: "c1" });

	// Close popover and leave Comment mode; enter Focus + All sizes to verify per-surface scoping on single and bulk delete.
	$(canvas, "gd-popover-cancel").dispatch("click");
	$(canvas, "gd-comment").dispatch("click");
	canvas.replies[COMMENTS_URL] = { comments: [c1, c2] };
	await canvas.serverEvent("change", { slug: "alpha", file: "comments.json" });
	await settle();

	click(canvas.boards[0].shield!, 200, 200);
	$(canvas, "gd-device").dispatch("click");
	findAll($(canvas, "gd-device-menu"), (element) => element.dataset.size === "all")[0].dispatch("click");
	const sizeFrames = findAll(canvas.viewport, (element) => element.classes.has("gd-size-iframe"));
	assert.equal(sizeFrames.length, 3);
	const allFrames = [canvas.boards[0].frame, ...sizeFrames];

	// Single delete of active c1 sends { type: "gd:clear", id: "c1" } to every surface when no pick is open.
	withClass(cardItems(canvas)[0], "gd-comment-show")[0].dispatch("click");
	const beforeSingleDel = allFrames.map((frame) => clearsOf(frame).length);
	canvas.replies[COMMENTS_URL] = { comments: [c2] };
	cardControls(cardItems(canvas)[0]).children[1].dispatch("click");
	await settle();
	for (let i = 0; i < allFrames.length; i++) {
		assert.equal(clearsOf(allFrames[i]).length, beforeSingleDel[i] + 1);
		assert.deepEqual(clearsOf(allFrames[i]).at(-1), { type: "gd:clear", id: "c1" });
	}

	// Bulk delete of active c2 while a pick is open on sizeFrames[0] still posts { type: "gd:clear", id: "c2" } to every surface including sizeFrames[0].
	withClass(cardItems(canvas)[0], "gd-comment-show")[0].dispatch("click");
	$(canvas, "gd-comment").dispatch("click");
	canvas.message(sizeFrames[0].contentWindow, inspectorPick(sizeFrames[0], {
		type: "gd:pick",
		selector: "#size-draft",
		excerpt: "Size draft",
		rect: { x: 12, y: 14, width: 50, height: 22 },
	}));
	assert.equal($(canvas, "gd-popover").hidden, false);

	const beforeBulkDel = allFrames.map((frame) => clearsOf(frame).length);
	toggleCheckbox(cardCheckbox(cardItems(canvas)[0]), true);
	$(canvas, "gd-delete-all").dispatch("click");
	canvas.replies[COMMENTS_URL] = { comments: [] };
	$(canvas, "gd-delete-all-yes").dispatch("click");
	await settle();

	for (let i = 0; i < allFrames.length; i++) {
		assert.equal(clearsOf(allFrames[i]).length, beforeBulkDel[i] + 1, "every surface including picked size frame receives id-scoped gd:clear");
		assert.deepEqual(clearsOf(allFrames[i]).at(-1), { type: "gd:clear", id: "c2" });
	}
});

test("delete busy state is scoped per design slug across bulk and single deletes", async () => {
	const a1 = makeComment("c1", "01-a.html");
	const a2 = makeComment("c2", "01-a.html");
	const b1 = makeComment("c1", "01-only.html");
	const b2 = makeComment("c2", "01-only.html");
	const bulkAlpha = deferred<Record<string, unknown>>();
	const singleAlpha = deferred<Record<string, unknown>>();
	const canvas = await loadMarkers({
		markup: true,
		replies: {
			"/t/api/designs": { designs: [{ slug: "alpha", title: "Alpha", valid: true }, { slug: "beta", title: "Beta", valid: true }] },
			[COMMENTS_URL]: { comments: [a1, a2] },
			[BULK_DELETE_URL]: bulkAlpha.promise,
			[`${COMMENTS_URL}/c2/delete`]: singleAlpha.promise,
			"/t/api/designs/beta/comments": { comments: [b1, b2] },
		},
	});
	const reportLivePins = (rects: Array<{ id: string; rect: { x: number; y: number; width: number; height: number } | null }>) => {
		canvas.message(canvas.frames()[0].contentWindow, { type: "gd:pin-rects", rects });
	};
	reportLivePins([{ id: "c1", rect: { x: 20, y: 20, width: 30, height: 20 } }, { id: "c2", rect: { x: 80, y: 40, width: 30, height: 20 } }]);

	// Start pending bulk delete on alpha.
	toggleCheckbox(cardCheckbox(cardItems(canvas)[0]), true);
	$(canvas, "gd-delete-all").dispatch("click");
	$(canvas, "gd-delete-all-yes").dispatch("click");
	assert.equal($(canvas, "gd-select-all").disabled, true);
	assert.equal($(canvas, "gd-delete-all").disabled, true);
	assert.ok(cardItems(canvas).every((item) => cardCheckbox(item).disabled));
	assert.ok(cardItems(canvas).every((item) => cardControls(item).children[1].disabled));

	// Switch to beta while alpha bulk delete is pending: beta controls remain enabled, even for matching id "c1".
	$(canvas, "gd-design").value = "beta";
	$(canvas, "gd-design").dispatch("change");
	await settle();
	reportLivePins([{ id: "c1", rect: { x: 20, y: 20, width: 30, height: 20 } }, { id: "c2", rect: { x: 80, y: 40, width: 30, height: 20 } }]);
	assert.equal($(canvas, "gd-select-all").disabled, false, "beta select-all stays enabled");
	assert.ok(cardItems(canvas).every((item) => !cardCheckbox(item).disabled), "beta card checkboxes stay enabled");
	assert.ok(cardItems(canvas).every((item) => !cardControls(item).children[1].disabled), "beta card Delete stays enabled");
	pinsOf(canvas, 0)[0].dispatch("contextmenu");
	assert.equal(menuItems(canvas)[0].getAttribute("aria-disabled"), null, "beta pin menu Delete stays enabled");
	keyOn(menuItems(canvas)[0], "Escape");
	toggleCheckbox(cardCheckbox(cardItems(canvas)[0]), true);
	assert.equal($(canvas, "gd-delete-all").disabled, false, "beta bulk delete button stays enabled");
	assert.equal($(canvas, "gd-delete-all").textContent, "Delete (1)");

	// Switch back to alpha while alpha bulk delete is still pending: alpha controls stay disabled.
	$(canvas, "gd-design").value = "alpha";
	$(canvas, "gd-design").dispatch("change");
	await settle();
	reportLivePins([{ id: "c1", rect: { x: 20, y: 20, width: 30, height: 20 } }, { id: "c2", rect: { x: 80, y: 40, width: 30, height: 20 } }]);
	assert.equal($(canvas, "gd-select-all").disabled, true, "alpha select-all remains disabled until settled");
	assert.equal($(canvas, "gd-delete-all").disabled, true, "alpha delete-all remains disabled until settled");
	assert.equal($(canvas, "gd-delete-all-yes").disabled, true);
	assert.equal($(canvas, "gd-delete-all-no").disabled, true);
	assert.ok(cardItems(canvas).every((item) => cardCheckbox(item).disabled));
	assert.ok(cardItems(canvas).every((item) => cardControls(item).children[1].disabled));
	pinsOf(canvas, 0)[0].dispatch("contextmenu");
	assert.equal(menuItems(canvas)[0].getAttribute("aria-disabled"), "true");
	keyOn(menuItems(canvas)[0], "Escape");

	// Settle alpha bulk delete: alpha controls re-enable cleanly.
	canvas.replies[COMMENTS_URL] = { comments: [a2] };
	bulkAlpha.resolve({ ok: true, deleted: ["c1"], unknown: [] });
	await settle();
	assert.deepEqual(cardItems(canvas).map((item) => item.dataset.id), ["c2"]);
	assert.equal($(canvas, "gd-select-all").disabled, false);
	assert.equal(cardCheckbox(cardItems(canvas)[0]).disabled, false);
	assert.equal(cardControls(cardItems(canvas)[0]).children[1].disabled, false);

	// Start pending single delete of c2 on alpha: beta's matching c2 stays enabled, alpha's c2 stays disabled on return.
	cardControls(cardItems(canvas)[0]).children[1].dispatch("click");
	assert.equal(cardControls(cardItems(canvas)[0]).children[1].disabled, true);
	$(canvas, "gd-design").value = "beta";
	$(canvas, "gd-design").dispatch("change");
	await settle();
	assert.equal(cardCheckbox(cardItems(canvas)[1]).disabled, false, "beta c2 checkbox stays enabled while alpha c2 deletes");
	assert.equal(cardControls(cardItems(canvas)[1]).children[1].disabled, false, "beta c2 Delete stays enabled while alpha c2 deletes");
	$(canvas, "gd-design").value = "alpha";
	$(canvas, "gd-design").dispatch("change");
	await settle();
	assert.equal(cardCheckbox(cardItems(canvas)[0]).disabled, true, "alpha c2 checkbox stays disabled on return");
	assert.equal(cardControls(cardItems(canvas)[0]).children[1].disabled, true, "alpha c2 Delete stays disabled on return");
	canvas.replies[COMMENTS_URL] = { comments: [] };
	singleAlpha.resolve({ ok: true, id: "c2" });
	await settle();
	assert.equal(cardItems(canvas).length, 0);
});

test("bulk selection count, confirmation prompt, and submitted ids match eligible comments while an individual delete is in flight", async () => {
	const c1 = makeComment("c1", "01-a.html");
	const c2 = makeComment("c2", "01-a.html");
	const r1 = makeComment("r1", "01-a.html", { status: "resolved" });
	const del1 = deferred<Record<string, unknown>>();
	const canvas = await loadMarkers({
		markup: true,
		replies: {
			[COMMENTS_URL]: { comments: [c1, c2, r1] },
			[`${COMMENTS_URL}/c1/delete`]: del1.promise,
			[BULK_DELETE_URL]: { ok: true, deleted: ["c2"], unknown: [] },
		},
	});
	const deleteAll = $(canvas, "gd-delete-all");
	const confirm = $(canvas, "gd-delete-all-confirm");
	const question = $(canvas, "gd-delete-all-question");

	// Select c1 and c2, open confirmation, then start individual delete on c1.
	toggleCheckbox(cardCheckbox(cardItems(canvas)[0]), true);
	toggleCheckbox(cardCheckbox(cardItems(canvas)[1]), true);
	deleteAll.dispatch("click");
	assert.equal(confirm.hidden, false);
	assert.equal(question.textContent, "Delete 2 selected comments?");
	cardControls(cardItems(canvas)[0]).children[1].dispatch("click");
	assert.equal(confirm.hidden, true, "starting an individual delete dismisses stale bulk confirmation");
	assert.equal(deleteAll.disabled, false);
	assert.equal(deleteAll.textContent, "Delete (1)", "count excludes c1 whose delete is already in flight");

	// Re-opening confirmation reflects only eligible c2 and submits only ["c2"].
	deleteAll.dispatch("click");
	assert.equal(confirm.hidden, false);
	assert.equal(question.textContent, "Delete 1 selected comment?");
	canvas.replies[COMMENTS_URL] = { comments: [c1, r1] };
	$(canvas, "gd-delete-all-yes").dispatch("click");
	assert.deepEqual(canvas.posts.at(-1), { url: BULK_DELETE_URL, body: { ids: ["c2"] } });
	canvas.replies[COMMENTS_URL] = { comments: [r1] };
	del1.resolve({ ok: true, id: "c1" });
	await settle();
	assert.deepEqual(cardItems(canvas).map((item) => item.dataset.id), []);

	// Reload [c1, r1]: selecting only c1 and starting individual delete disables #gd-delete-all and blocks opening confirmation.
	const del1b = deferred<Record<string, unknown>>();
	canvas.replies[`${COMMENTS_URL}/c1/delete`] = del1b.promise;
	canvas.replies[COMMENTS_URL] = { comments: [c1, r1] };
	await canvas.serverEvent("change", { slug: "alpha", file: "comments.json" });
	await settle();
	toggleCheckbox(cardCheckbox(cardItems(canvas)[0]), true);
	assert.equal(deleteAll.textContent, "Delete (1)");
	cardControls(cardItems(canvas)[0]).children[1].dispatch("click");
	assert.equal(deleteAll.disabled, true);
	assert.equal(deleteAll.textContent, "Delete");
	deleteAll.dispatch("click");
	assert.equal(confirm.hidden, true, "click guard refuses confirmation when 0 eligible comments remain");
	canvas.replies[COMMENTS_URL] = { comments: [r1] };
	del1b.resolve({ ok: true, id: "c1" });
	await settle();

	// Mixed selection [c1 (open), r1 (resolved)]: starting individual delete on c1 updates prompt from mixed to non-mixed.
	const del1c = deferred<Record<string, unknown>>();
	canvas.replies[`${COMMENTS_URL}/c1/delete`] = del1c.promise;
	canvas.replies[COMMENTS_URL] = { comments: [c1, r1] };
	await canvas.serverEvent("change", { slug: "alpha", file: "comments.json" });
	await settle();
	toggleCheckbox($(canvas, "gd-select-all"), true);
	deleteAll.dispatch("click");
	assert.equal(question.textContent, "Delete 2 selected comments (1 open, 1 resolved)?");
	cardControls(cardItems(canvas)[0]).children[1].dispatch("click");
	assert.equal(confirm.hidden, true);
	assert.equal(deleteAll.textContent, "Delete (1)");
	deleteAll.dispatch("click");
	assert.equal(question.textContent, "Delete 1 selected comment?");
	canvas.replies[COMMENTS_URL] = { comments: [r1] };
	del1c.resolve({ ok: true, id: "c1" });
	await settle();
});

test("live reload open event clears only its own disconnected status and preserves an active deletion cleanup warning", async () => {
	const c1 = makeComment("c1", "01-a.html");
	const c2 = makeComment("c2", "01-a.html");
	const canvas = await loadMarkers({
		markup: true,
		replies: {
			[COMMENTS_URL]: { comments: [c1, c2] },
			[`${COMMENTS_URL}/c1/delete`]: { ok: true, id: "c1", screenshotError: { path: "design/alpha/.screenshots/c1.png", reason: "EACCES" } },
			[`${COMMENTS_URL}/c2/delete`]: { ok: true, id: "c2", screenshotError: { path: "design/alpha/.screenshots/c2.png", reason: "EPERM" } },
		},
	});
	const status = $(canvas, "gd-status");
	const warning1 = "Comment deleted, but screenshot design/alpha/.screenshots/c1.png could not be removed: EACCES";
	const warning2 = "Comment deleted, but screenshot design/alpha/.screenshots/c2.png could not be removed: EPERM";

	// Delete c1 with screenshotError, then fire initial EventSource open: cleanup warning stays intact.
	canvas.replies[COMMENTS_URL] = { comments: [c2] };
	cardControls(cardItems(canvas)[0]).children[1].dispatch("click");
	await settle();
	assert.equal(status.textContent, warning1);
	assert.equal(status.classes.has("gd-error"), true);

	await canvas.serverEvent("open", {});
	assert.equal(status.textContent, warning1, "live reload open without prior disconnect preserves deletion warning");
	assert.equal(status.classes.has("gd-error"), true);

	// Disconnect while cleanup warning is active combines without dropping it, repeated errors do not nest, and reconnect restores it.
	await canvas.serverEvent("error", {});
	assert.equal(status.textContent, `${warning1} (Live reload disconnected, retrying…)`);
	assert.equal(status.classes.has("gd-error"), true);
	await canvas.serverEvent("error", {});
	assert.equal(status.textContent, `${warning1} (Live reload disconnected, retrying…)`, "repeated disconnect errors do not nest");
	await canvas.serverEvent("open", {});
	assert.equal(status.textContent, warning1, "reconnect restores active cleanup warning");
	assert.equal(status.classes.has("gd-error"), true);

	// Subsequent failing comments.json refresh still combines with the preserved deleteWarning after reconnect.
	canvas.replies[COMMENTS_URL] = { __http: 500, reason: "refresh failed" };
	await canvas.serverEvent("change", { slug: "alpha", file: "comments.json" });
	await settle();
	const combinedRefreshWarning = `${warning1} (comments.json for alpha cannot be read: refresh failed)`;
	assert.equal(status.textContent, combinedRefreshWarning);

	// Disconnect and reconnect while combined warning+refresh error is shown still preserves the warning and restores it.
	await canvas.serverEvent("error", {});
	assert.equal(status.textContent, `${warning1} (Live reload disconnected, retrying…)`);
	assert.equal(status.classes.has("gd-error"), true);
	await canvas.serverEvent("open", {});
	assert.equal(status.textContent, combinedRefreshWarning, "reconnect restores pre-disconnect combined warning status");
	assert.equal(status.classes.has("gd-error"), true);

	// Normal empty-status disconnect followed by reconnect displays disconnected and clears to empty.
	$(canvas, "gd-comment").dispatch("click");
	$(canvas, "gd-comment").dispatch("click");
	assert.equal(status.textContent, "");
	await canvas.serverEvent("error", {});
	assert.equal(status.textContent, "Live reload disconnected, retrying…");
	assert.equal(status.classes.has("gd-error"), true);
	await canvas.serverEvent("open", {});
	assert.equal(status.textContent, "", "reconnect clears its own disconnected banner");
	assert.equal(status.classes.has("gd-error"), false);

	// Disconnect, then deletion cleanup warning replaces status, then reconnect: cleanup warning is not wiped.
	await canvas.serverEvent("error", {});
	assert.equal(status.textContent, "Live reload disconnected, retrying…");
	canvas.replies[COMMENTS_URL] = { comments: [] };
	cardControls(cardItems(canvas)[0]).children[1].dispatch("click");
	await settle();
	assert.equal(status.textContent, warning2);
	await canvas.serverEvent("open", {});
	assert.equal(status.textContent, warning2, "reconnect never wipes a newer deletion cleanup warning");
	assert.equal(status.classes.has("gd-error"), true);

	// Disconnect while warning2 is active, switch design to beta, then reconnect: alpha's warning is never restored on beta.
	await canvas.serverEvent("error", {});
	assert.equal($(canvas, "gd-status").textContent, `${warning2} (Live reload disconnected, retrying…)`);
	await canvas.serverEvent("show", { slug: "beta" });
	await canvas.serverEvent("open", {});
	assert.equal($(canvas, "gd-status").textContent.includes(warning2), false, "design switch prevents restoring prior design warning on reconnect");
});

test("failed loadComments refresh after single delete, bulk delete, or SSE keeps remaining comments, pins, and active highlight intact", async () => {
	const c1 = makeComment("c1", "01-a.html");
	const c2 = makeComment("c2", "01-a.html");
	const c3 = makeComment("c3", "01-a.html");
	const canvas = await loadMarkers({
		markup: true,
		replies: {
			[COMMENTS_URL]: { comments: [c1, c2, c3] },
			[`${COMMENTS_URL}/c1/delete`]: { ok: true, id: "c1" },
			[BULK_DELETE_URL]: { ok: true, deleted: ["c2"], unknown: [] },
		},
	});
	reportPins(canvas, 0, [
		{ id: "c1", rect: { x: 20, y: 20, width: 30, height: 20 } },
		{ id: "c2", rect: { x: 60, y: 30, width: 30, height: 20 } },
		{ id: "c3", rect: { x: 100, y: 40, width: 30, height: 20 } },
	]);
	pinsOf(canvas, 0)[2].dispatch("click");
	assert.equal(cardItems(canvas)[2].classes.has("gd-active"), true);
	assert.equal(pinsOf(canvas, 0)[2].classes.has("gd-pin-active"), true);

	// Single delete succeeds while follow-up loadComments fails: c1 is removed locally, c2 and c3 stay intact and c3 stays active.
	canvas.replies[COMMENTS_URL] = { __http: 500, reason: "disk busy" };
	cardControls(cardItems(canvas)[0]).children[1].dispatch("click");
	await settle();
	assert.deepEqual(cardItems(canvas).map((item) => item.dataset.id), ["c2", "c3"]);
	assert.deepEqual(pinsOf(canvas, 0).map((pin) => pin.dataset.id), ["c2", "c3"]);
	assert.deepEqual(canvas.boards[0].frame.contentWindow!.posted.filter((m) => m.type === "gd:pins").at(-1), { type: "gd:pins", pins: [{ id: "c2", selector: "#c2" }, { id: "c3", selector: "#c3" }] });
	assert.equal(cardItems(canvas)[1].classes.has("gd-active"), true, "surviving active comment stays active");
	assert.equal(pinsOf(canvas, 0)[1].classes.has("gd-pin-active"), true);
	assert.equal($(canvas, "gd-status").textContent, "comments.json for alpha cannot be read: disk busy");
	assert.equal($(canvas, "gd-status").classes.has("gd-error"), true);

	// Bulk delete succeeds while follow-up loadComments fails: c2 is removed locally, c3 stays intact and active.
	toggleCheckbox(cardCheckbox(cardItems(canvas)[0]), true);
	$(canvas, "gd-delete-all").dispatch("click");
	canvas.replies[COMMENTS_URL] = { __http: 500, reason: "disk still busy" };
	$(canvas, "gd-delete-all-yes").dispatch("click");
	await settle();
	assert.deepEqual(cardItems(canvas).map((item) => item.dataset.id), ["c3"]);
	assert.deepEqual(pinsOf(canvas, 0).map((pin) => pin.dataset.id), ["c3"]);
	assert.equal(cardItems(canvas)[0].classes.has("gd-active"), true);
	assert.equal(pinsOf(canvas, 0)[0].classes.has("gd-pin-active"), true);

	// Transient SSE comments.json failure keeps c3 card, pin, and active state intact.
	canvas.replies[COMMENTS_URL] = { __http: 500, reason: "transient" };
	await canvas.serverEvent("change", { slug: "alpha", file: "comments.json" });
	await settle();
	assert.deepEqual(cardItems(canvas).map((item) => item.dataset.id), ["c3"]);
	assert.deepEqual(pinsOf(canvas, 0).map((pin) => pin.dataset.id), ["c3"]);
	assert.equal(cardItems(canvas)[0].classes.has("gd-active"), true);
	assert.equal($(canvas, "gd-status").textContent, "comments.json for alpha cannot be read: transient");

	// Failed single or bulk delete combined with failing follow-up loadComments still re-enables controls.
	canvas.replies[`${COMMENTS_URL}/c3/delete`] = { __http: 500, reason: "write failed" };
	cardControls(cardItems(canvas)[0]).children[1].dispatch("click");
	await settle();
	assert.deepEqual(cardItems(canvas).map((item) => item.dataset.id), ["c3"]);
	assert.equal(cardControls(cardItems(canvas)[0]).children[1].disabled, false);
	assert.equal(cardCheckbox(cardItems(canvas)[0]).disabled, false);

	canvas.replies[BULK_DELETE_URL] = { __http: 500, reason: "bulk write failed" };
	toggleCheckbox(cardCheckbox(cardItems(canvas)[0]), true);
	$(canvas, "gd-delete-all").dispatch("click");
	$(canvas, "gd-delete-all-yes").dispatch("click");
	await settle();
	assert.deepEqual(cardItems(canvas).map((item) => item.dataset.id), ["c3"]);
	assert.equal($(canvas, "gd-select-all").disabled, false);
	assert.equal($(canvas, "gd-delete-all").disabled, false);
	assert.equal(cardControls(cardItems(canvas)[0]).children[1].disabled, false);
});

test("single and bulk deletions send id-scoped gd:clear for deleted comments even when another comment on another board is active", async () => {
	const c1 = makeComment("c1", "01-a.html");
	const c3 = makeComment("c3", "01-a.html");
	const c2 = makeComment("c2", "02-b.html");
	const canvas = await loadMarkers({
		markup: true,
		replies: {
			[COMMENTS_URL]: { comments: [c1, c3, c2] },
			[`${COMMENTS_URL}/c1/delete`]: { ok: true, id: "c1" },
			[BULK_DELETE_URL]: { ok: true, deleted: ["c1", "c3"], unknown: [] },
		},
	});
	const clearsOf = (frame: FakeElement) => frame.contentWindow!.posted.filter((m: { type: string }) => m.type === "gd:clear");

	// Highlight c1 on board 0, then activate c2 on board 1 (c1 outline remains on board 0 while activeId is c2).
	withClass(cardItems(canvas)[0], "gd-comment-show")[0].dispatch("click");
	withClass(cardItems(canvas)[2], "gd-comment-show")[0].dispatch("click");
	assert.equal(cardItems(canvas)[2].classes.has("gd-active"), true);
	const b0BeforeSingle = clearsOf(canvas.boards[0].frame).length;
	const b1BeforeSingle = clearsOf(canvas.boards[1].frame).length;

	// Single delete of non-active c1 clears board 0 for c1 while keeping c2 active on board 1.
	canvas.replies[COMMENTS_URL] = { comments: [c3, c2] };
	cardControls(cardItems(canvas)[0]).children[1].dispatch("click");
	await settle();
	assert.equal(clearsOf(canvas.boards[0].frame).length, b0BeforeSingle + 1);
	assert.deepEqual(clearsOf(canvas.boards[0].frame).at(-1), { type: "gd:clear", id: "c1" });
	assert.equal(clearsOf(canvas.boards[1].frame).length, b1BeforeSingle, "board 1 active comment c2 is not cleared");
	assert.equal(cardItems(canvas)[1].dataset.id, "c2");
	assert.equal(cardItems(canvas)[1].classes.has("gd-active"), true, "c2 remains activeId");

	// Bulk delete of non-active [c1, c3] on board 0 clears both ids on board 0 while keeping c2 active on board 1.
	canvas.replies[COMMENTS_URL] = { comments: [c1, c3, c2] };
	await canvas.serverEvent("change", { slug: "alpha", file: "comments.json" });
	await settle();
	withClass(cardItems(canvas)[2], "gd-comment-show")[0].dispatch("click");
	const b0BeforeBulk = clearsOf(canvas.boards[0].frame).length;
	const b1BeforeBulk = clearsOf(canvas.boards[1].frame).length;
	toggleCheckbox(cardCheckbox(cardItems(canvas)[0]), true);
	toggleCheckbox(cardCheckbox(cardItems(canvas)[1]), true);
	$(canvas, "gd-delete-all").dispatch("click");
	canvas.replies[COMMENTS_URL] = { comments: [c2] };
	$(canvas, "gd-delete-all-yes").dispatch("click");
	await settle();
	assert.equal(clearsOf(canvas.boards[0].frame).length, b0BeforeBulk + 2);
	assert.deepEqual(clearsOf(canvas.boards[0].frame).slice(-2), [{ type: "gd:clear", id: "c1" }, { type: "gd:clear", id: "c3" }]);
	assert.equal(clearsOf(canvas.boards[1].frame).length, b1BeforeBulk);
	assert.equal(cardItems(canvas)[0].dataset.id, "c2");
	assert.equal(cardItems(canvas)[0].classes.has("gd-active"), true);
});

test("Select all spans Open and Resolved, submits both in one bulk delete, and localizes open+resolved confirmation breakdown in EN and ES", async () => {
	const o1 = makeComment("o1", "01-a.html");
	const o2 = makeComment("o2", "01-a.html");
	const r1 = makeComment("r1", "01-a.html", { status: "resolved" });
	const r2 = makeComment("r2", "01-a.html", { status: "resolved" });
	const canvas = await loadMarkers({
		markup: true,
		replies: {
			[COMMENTS_URL]: { comments: [o1, o2, r1, r2] },
			[BULK_DELETE_URL]: { ok: true, deleted: ["o1", "o2", "r1"], unknown: [] },
		},
	});
	const deleteAll = $(canvas, "gd-delete-all");
	const question = $(canvas, "gd-delete-all-question");

	// 1 open + 1 resolved -> singular EN and ES breakdown.
	toggleCheckbox(cardCheckbox(cardItems(canvas)[0]), true);
	$(canvas, "gd-filter-resolved").dispatch("click");
	toggleCheckbox(cardCheckbox(cardItems(canvas)[0]), true);
	assert.equal(deleteAll.textContent, "Delete (2)");
	deleteAll.dispatch("click");
	assert.equal(question.textContent, "Delete 2 selected comments (1 open, 1 resolved)?");
	chooseLanguage(canvas, "Español");
	assert.equal(question.textContent, "¿Eliminar 2 comentarios seleccionados (1 abierto, 1 resuelto)?");

	// 1 open + 2 resolved -> singular open, plural resolved.
	toggleCheckbox(cardCheckbox(cardItems(canvas)[1]), true);
	deleteAll.dispatch("click");
	assert.equal(question.textContent, "¿Eliminar 3 comentarios seleccionados (1 abierto, 2 resueltos)?");
	chooseLanguage(canvas, "English");
	assert.equal(question.textContent, "Delete 3 selected comments (1 open, 2 resolved)?");

	// Select all checks 2 open + 2 resolved -> plural open, plural resolved.
	toggleCheckbox($(canvas, "gd-select-all"), true);
	deleteAll.dispatch("click");
	assert.equal(question.textContent, "Delete 4 selected comments (2 open, 2 resolved)?");
	chooseLanguage(canvas, "Español");
	assert.equal(question.textContent, "¿Eliminar 4 comentarios seleccionados (2 abiertos, 2 resueltos)?");

	// Uncheck r2 -> 2 open + 1 resolved -> plural open, singular resolved.
	toggleCheckbox(cardCheckbox(cardItems(canvas)[1]), false);
	deleteAll.dispatch("click");
	assert.equal(question.textContent, "¿Eliminar 3 comentarios seleccionados (2 abiertos, 1 resuelto)?");
	chooseLanguage(canvas, "English");
	assert.equal(question.textContent, "Delete 3 selected comments (2 open, 1 resolved)?");

	// Confirm submits both Open and Resolved IDs in one POST.
	canvas.replies[COMMENTS_URL] = { comments: [r2] };
	$(canvas, "gd-delete-all-yes").dispatch("click");
	await settle();
	assert.deepEqual(canvas.posts, [{ url: BULK_DELETE_URL, body: { ids: ["o1", "o2", "r1"] } }]);
	assert.equal($(canvas, "gd-filter-open").textContent, "Open (0)");
	assert.equal($(canvas, "gd-filter-resolved").textContent, "Resolved (1)");

	// On empty Open tab while r2 still exists in Resolved: #gd-select-all-row stays visible and non-mixed prompt is used.
	$(canvas, "gd-filter-open").dispatch("click");
	assert.equal(cardItems(canvas).length, 0);
	assert.equal($(canvas, "gd-select-all-row").hidden, false);
	toggleCheckbox($(canvas, "gd-select-all"), true);
	assert.equal(deleteAll.textContent, "Delete (1)");
	deleteAll.dispatch("click");
	assert.equal(question.textContent, "Delete 1 selected comment?");
});

// ---- default comment send mode (Collect)

test("comment send mode defaults to Collect on fresh, unavailable, or unknown storage while restoring stored Send now", async () => {
	const MODE_KEY = "gentle-design:send-mode";
	const submitComment = async (canvas: Canvas, text: string) => {
		if ($(canvas, "gd-comment").getAttribute("aria-pressed") !== "true") $(canvas, "gd-comment").dispatch("click");
		const frame = canvas.frames()[0];
		canvas.message(frame.contentWindow, inspectorPick(frame, { type: "gd:pick", selector: "nav.side", excerpt: "Home Tours", rect: { x: 1, y: 1, width: 10, height: 10 } }));
		$(canvas, "gd-popover-text").value = text;
		$(canvas, "gd-popover-form").dispatch("submit");
		await settle();
	};

	// Fresh canvas load with empty localStorage defaults to Collect (EN "Save" / ES "Guardar") and posts mode: "collect".
	const fresh = await loadMarkers({
		markup: true,
		replies: { "/t/api/comments": { __http: 201, ok: true } },
	});
	assert.equal($(fresh, "gd-mode-collect").checked, true);
	assert.equal($(fresh, "gd-mode-send").checked, false);
	assert.equal($(fresh, "gd-popover-send").textContent, "Save");
	assert.equal(fresh.storage.data.get(MODE_KEY), "collect");
	chooseLanguage(fresh, "Español");
	assert.equal($(fresh, "gd-popover-send").textContent, "Guardar");
	chooseLanguage(fresh, "English");
	assert.equal($(fresh, "gd-popover-send").textContent, "Save");
	await submitComment(fresh, "Tighten spacing");
	assert.deepEqual(fresh.posts.at(-1), {
		url: "/t/api/comments",
		body: { slug: "alpha", file: "01-a.html", selector: "nav.side", excerpt: "Home Tours", comment: "Tighten spacing", mode: "collect" },
	});
	assert.equal($(fresh, "gd-popover-message").textContent, "Saved; use Send all to send it");

	// Switching to Send now and back updates radios, submit label, storage, and POST mode.
	$(fresh, "gd-mode-send").dispatch("change");
	assert.equal($(fresh, "gd-mode-send").checked, true);
	assert.equal($(fresh, "gd-mode-collect").checked, false);
	assert.equal($(fresh, "gd-popover-send").textContent, "Send");
	assert.equal(fresh.storage.data.get(MODE_KEY), "send");
	fresh.replies["/t/api/comments"] = { __http: 202, ok: true };
	await submitComment(fresh, "Send this now");
	assert.deepEqual(fresh.posts.at(-1), {
		url: "/t/api/comments",
		body: { slug: "alpha", file: "01-a.html", selector: "nav.side", excerpt: "Home Tours", comment: "Send this now", mode: "send" },
	});
	$(fresh, "gd-mode-collect").dispatch("change");
	assert.equal($(fresh, "gd-mode-collect").checked, true);
	assert.equal($(fresh, "gd-mode-send").checked, false);
	assert.equal($(fresh, "gd-popover-send").textContent, "Save");
	assert.equal(fresh.storage.data.get(MODE_KEY), "collect");

	// Unavailable/throwing localStorage also defaults to Collect.
	const broken = await loadMarkers({
		markup: true,
		storage: memoryStorage({}, true),
		replies: { "/t/api/comments": { __http: 201, ok: true } },
	});
	assert.equal($(broken, "gd-mode-collect").checked, true);
	assert.equal($(broken, "gd-mode-send").checked, false);
	assert.equal($(broken, "gd-popover-send").textContent, "Save");
	await submitComment(broken, "Works without storage");
	assert.deepEqual(broken.posts.at(-1), {
		url: "/t/api/comments",
		body: { slug: "alpha", file: "01-a.html", selector: "nav.side", excerpt: "Home Tours", comment: "Works without storage", mode: "collect" },
	});

	// Explicitly stored "send" restores Send now.
	const storedSend = await loadMarkers({
		markup: true,
		storage: memoryStorage({ [MODE_KEY]: "send" }),
		replies: { "/t/api/comments": { __http: 202, ok: true } },
	});
	assert.equal($(storedSend, "gd-mode-send").checked, true);
	assert.equal($(storedSend, "gd-mode-collect").checked, false);
	assert.equal($(storedSend, "gd-popover-send").textContent, "Send");
	await submitComment(storedSend, "Restored send mode");
	assert.deepEqual(storedSend.posts.at(-1), {
		url: "/t/api/comments",
		body: { slug: "alpha", file: "01-a.html", selector: "nav.side", excerpt: "Home Tours", comment: "Restored send mode", mode: "send" },
	});

	// Unknown stored values fall back to Collect.
	const unknown = await loadMarkers({
		markup: true,
		storage: memoryStorage({ [MODE_KEY]: "unexpected" }),
	});
	assert.equal($(unknown, "gd-mode-collect").checked, true);
	assert.equal($(unknown, "gd-mode-send").checked, false);
	assert.equal($(unknown, "gd-popover-send").textContent, "Save");
	assert.equal(unknown.storage.data.get(MODE_KEY), "collect");

	// index.html places Collect first (checked by default) and Send now second.
	const html = read("index.html");
	const collectRadio = '<label class="gd-radio"><input type="radio" name="gd-send-mode" id="gd-mode-collect" value="collect" checked> <span data-i18n="collect">Collect</span></label>';
	const sendRadio = '<label class="gd-radio"><input type="radio" name="gd-send-mode" id="gd-mode-send" value="send"> <span data-i18n="sendNow">Send now</span></label>';
	const collectPos = html.indexOf(collectRadio);
	const sendPos = html.indexOf(sendRadio);
	assert.ok(collectPos > 0, "index.html marks Collect radio as checked by default");
	assert.ok(sendPos > collectPos, "index.html places Collect before Send now");
});

test("single and bulk delete POST failures are preserved when the immediate follow-up loadComments fails and cleared after a successful refresh", async () => {
	const c1 = makeComment("c1", "01-a.html");
	const c2 = makeComment("c2", "01-a.html");
	const canvas = await loadMarkers({
		markup: true,
		replies: {
			[COMMENTS_URL]: { comments: [c1, c2] },
		},
	});
	const status = $(canvas, "gd-status");

	// Single delete POST fails AND immediate follow-up GET fails: both failure reasons are preserved.
	canvas.replies[`${COMMENTS_URL}/c1/delete`] = { __http: 500, reason: "write failed" };
	canvas.replies[COMMENTS_URL] = { __http: 500, reason: "refresh down" };
	cardControls(cardItems(canvas)[0]).children[1].dispatch("click");
	await settle();
	assert.equal(status.textContent, "Comment not deleted: write failed (comments.json for alpha cannot be read: refresh down)");
	assert.equal(status.classes.has("gd-error"), true);
	assert.equal(cardControls(cardItems(canvas)[0]).children[1].disabled, false);

	// A later standalone refresh failure with no intervening success must not keep prepending the old single delete failure.
	canvas.replies[COMMENTS_URL] = { __http: 500, reason: "standalone without ok" };
	await canvas.serverEvent("change", { slug: "alpha", file: "comments.json" });
	await settle();
	assert.equal(status.textContent, "comments.json for alpha cannot be read: standalone without ok");
	assert.equal(status.classes.has("gd-error"), true);

	// Once a refresh succeeds, a later standalone refresh failure must not resurrect the old single delete failure.
	canvas.replies[COMMENTS_URL] = { comments: [c1, c2] };
	await canvas.serverEvent("change", { slug: "alpha", file: "comments.json" });
	await settle();
	canvas.replies[COMMENTS_URL] = { __http: 500, reason: "later standalone fail" };
	await canvas.serverEvent("change", { slug: "alpha", file: "comments.json" });
	await settle();
	assert.equal(status.textContent, "comments.json for alpha cannot be read: later standalone fail");
	assert.equal(status.classes.has("gd-error"), true);

	// Single delete POST fails while immediate follow-up GET succeeds: later standalone failure must not resurrect it.
	canvas.replies[COMMENTS_URL] = { comments: [c1, c2] };
	cardControls(cardItems(canvas)[0]).children[1].dispatch("click");
	await settle();
	assert.equal(status.textContent, "Comment not deleted: write failed");
	canvas.replies[COMMENTS_URL] = { __http: 500, reason: "after ok single refresh" };
	await canvas.serverEvent("change", { slug: "alpha", file: "comments.json" });
	await settle();
	assert.equal(status.textContent, "comments.json for alpha cannot be read: after ok single refresh");

	// Bulk delete POST fails AND immediate follow-up GET fails: both failure reasons are preserved.
	canvas.replies[COMMENTS_URL] = { comments: [c1, c2] };
	await canvas.serverEvent("change", { slug: "alpha", file: "comments.json" });
	await settle();
	toggleCheckbox(cardCheckbox(cardItems(canvas)[0]), true);
	$(canvas, "gd-delete-all").dispatch("click");
	canvas.replies[BULK_DELETE_URL] = { __http: 500, reason: "bulk write failed" };
	canvas.replies[COMMENTS_URL] = { __http: 500, reason: "bulk refresh down" };
	$(canvas, "gd-delete-all-yes").dispatch("click");
	await settle();
	assert.equal(status.textContent, "Comments not deleted: bulk write failed (comments.json for alpha cannot be read: bulk refresh down)");
	assert.equal(status.classes.has("gd-error"), true);
	assert.equal($(canvas, "gd-delete-all").disabled, false);

	// A later standalone refresh failure with no intervening success must not keep prepending the old bulk delete failure.
	canvas.replies[COMMENTS_URL] = { __http: 500, reason: "bulk standalone without ok" };
	await canvas.serverEvent("change", { slug: "alpha", file: "comments.json" });
	await settle();
	assert.equal(status.textContent, "comments.json for alpha cannot be read: bulk standalone without ok");
	assert.equal(status.classes.has("gd-error"), true);

	// After a successful refresh, a later standalone refresh failure must not resurrect the old bulk delete failure.
	canvas.replies[COMMENTS_URL] = { comments: [c1, c2] };
	await canvas.serverEvent("change", { slug: "alpha", file: "comments.json" });
	await settle();
	canvas.replies[COMMENTS_URL] = { __http: 500, reason: "after ok bulk refresh" };
	await canvas.serverEvent("change", { slug: "alpha", file: "comments.json" });
	await settle();
	assert.equal(status.textContent, "comments.json for alpha cannot be read: after ok bulk refresh");
});

test("Send all re-enables when a failed follow-up loadComments retains unsent comments", async () => {
	const c1 = makeComment("c1", "01-a.html", { sentAt: null });
	const canvas = await loadMarkers({
		markup: true,
		replies: {
			[COMMENTS_URL]: { comments: [c1] },
			[`${COMMENTS_URL}/send-all`]: { __http: 500, reason: "session offline" },
		},
	});
	const sendAll = $(canvas, "gd-send-all");
	assert.equal(sendAll.textContent, "Send all (1)");
	assert.equal(sendAll.disabled, false);

	// Failed send-all POST + failed follow-up GET: button re-enables from retained unsent snapshot.
	canvas.replies[COMMENTS_URL] = { __http: 500, reason: "disk busy" };
	sendAll.dispatch("click");
	await settle();
	assert.equal(sendAll.disabled, false, "Send all re-enables after failed send-all and failed follow-up GET");
	assert.equal(sendAll.textContent, "Send all (1)");

	// Succeeded send-all POST + failed follow-up GET: button re-enables because retained snapshot still has unsent comments.
	canvas.replies[`${COMMENTS_URL}/send-all`] = { ok: true, sent: 1 };
	sendAll.dispatch("click");
	await settle();
	assert.equal(sendAll.disabled, false, "Send all re-enables when failed follow-up GET retains unsent snapshot");
	assert.equal(sendAll.textContent, "Send all (1)");

	// Once follow-up GET succeeds with sentAt populated, Send all disables cleanly.
	canvas.replies[COMMENTS_URL] = { comments: [makeComment("c1", "01-a.html", { sentAt: "2026-10-26T12:00:00.000Z" })] };
	sendAll.dispatch("click");
	await settle();
	assert.equal(sendAll.disabled, true);
	assert.equal(sendAll.textContent, "Send all (0)");
});

test("Send all stays disabled through its follow-up refresh, preserves card focus on failed refresh, and is isolated per design", async () => {
	const c1 = makeComment("c1", "01-a.html", { sentAt: null });
	const b1 = makeComment("b1", "01-a.html", { sentAt: null });
	const canvas = await loadMarkers({
		markup: true,
		replies: {
			"/t/api/designs": { designs: [{ slug: "alpha", title: "Alpha", valid: true }, { slug: "beta", title: "Beta", valid: true }] },
			[COMMENTS_URL]: { comments: [c1] },
			"/t/api/designs/beta/comments": { comments: [b1] },
			[`${COMMENTS_URL}/send-all`]: { ok: true, sent: 1 },
		},
	});
	const sendAll = $(canvas, "gd-send-all");
	const showButton = cardControls(cardItems(canvas)[0]).children[0];
	showButton.focus();

	// Succeeded send-all POST with pending follow-up GET keeps Send all disabled so rapid clicks cannot double-send.
	const pendingRefresh = deferred<Record<string, unknown>>();
	canvas.replies[COMMENTS_URL] = pendingRefresh.promise;
	sendAll.dispatch("click");
	await settle();
	assert.equal(sendAll.disabled, true, "Send all stays disabled while follow-up loadComments is still pending");
	sendAll.dispatch("click");
	await settle();
	assert.equal(canvas.posts.filter((post) => post.url === `${COMMENTS_URL}/send-all`).length, 1, "re-entrant click during follow-up refresh does not send twice");

	// When the pending follow-up GET fails, Send all re-enables from retained unsent count without rebuilding the list or dropping focus.
	pendingRefresh.resolve({ __http: 500, reason: "refresh failed" });
	await settle();
	assert.equal(sendAll.disabled, false);
	assert.equal(sendAll.textContent, "Send all (1)");
	assert.equal(canvas.document.activeElement, showButton, "card focus survives failed follow-up refresh");

	// Switching designs while alpha send-all is in flight keeps beta's Send all enabled and prevents alpha's reply from overwriting beta's status.
	const pendingAlphaSend = deferred<Record<string, unknown>>();
	canvas.replies[`${COMMENTS_URL}/send-all`] = pendingAlphaSend.promise;
	sendAll.dispatch("click");
	await settle();
	await canvas.serverEvent("show", { slug: "beta" });
	await settle();
	assert.equal(sendAll.disabled, false, "in-flight send-all on alpha does not disable beta's Send all");
	assert.equal(sendAll.textContent, "Send all (1)");
	$(canvas, "gd-status").textContent = "beta status";
	pendingAlphaSend.resolve({ __http: 500, reason: "alpha send failed" });
	await settle();
	assert.equal($(canvas, "gd-status").textContent, "beta status", "alpha send-all settlement does not overwrite beta's status");
});

test("loadComments refresh clears outlines for vanished non-active comments across surfaces while keeping another board's active comment", async () => {
	const c1 = makeComment("c1", "01-a.html");
	const c3 = makeComment("c3", "01-a.html");
	const c2 = makeComment("c2", "02-b.html");
	const canvas = await loadMarkers({
		markup: true,
		replies: { [COMMENTS_URL]: { comments: [c1, c3, c2] } },
	});
	const clearsOf = (frame: FakeElement) => frame.contentWindow!.posted.filter((m: { type: string }) => m.type === "gd:clear");

	// Cross-board: highlight c1 on board 0, then activate c2 on board 1; SSE removes c1 and c3 on board 0 while retaining active c2.
	withClass(cardItems(canvas)[0], "gd-comment-show")[0].dispatch("click");
	withClass(cardItems(canvas)[2], "gd-comment-show")[0].dispatch("click");
	assert.equal(cardItems(canvas)[2].classes.has("gd-active"), true);
	const b0Before = clearsOf(canvas.boards[0].frame).length;
	const b1Before = clearsOf(canvas.boards[1].frame).length;

	canvas.replies[COMMENTS_URL] = { comments: [c2] };
	await canvas.serverEvent("change", { slug: "alpha", file: "comments.json" });
	await settle();

	const b0Clears = clearsOf(canvas.boards[0].frame);
	assert.equal(b0Clears.length, b0Before + 2, "board 0 receives id-scoped gd:clear for both vanished non-active comments");
	assert.deepEqual(b0Clears.slice(-2), [{ type: "gd:clear", id: "c1" }, { type: "gd:clear", id: "c3" }]);
	assert.equal(clearsOf(canvas.boards[1].frame).length, b1Before, "board 1 active comment c2 is not cleared");
	assert.equal(cardItems(canvas).length, 1);
	assert.equal(cardItems(canvas)[0].dataset.id, "c2");
	assert.equal(cardItems(canvas)[0].classes.has("gd-active"), true, "activeId stays strictly unchanged when still present");

	// Focus + All sizes on board 0: SSE removes non-active c1 while keeping c3 active -> every surface of board 0 receives gd:clear for c1.
	canvas.replies[COMMENTS_URL] = { comments: [c1, c3] };
	await canvas.serverEvent("change", { slug: "alpha", file: "comments.json" });
	await settle();
	click(canvas.boards[0].shield!, 200, 200);
	$(canvas, "gd-device").dispatch("click");
	findAll($(canvas, "gd-device-menu"), (element) => element.dataset.size === "all")[0].dispatch("click");
	const sizeFrames = findAll(canvas.viewport, (element) => element.classes.has("gd-size-iframe"));
	assert.equal(sizeFrames.length, 3);
	const board0Frames = [canvas.boards[0].frame, ...sizeFrames];
	withClass(cardItems(canvas)[1], "gd-comment-show")[0].dispatch("click");
	assert.equal(cardItems(canvas)[1].classes.has("gd-active"), true);
	const allBefore = board0Frames.map((frame) => clearsOf(frame).length);

	canvas.replies[COMMENTS_URL] = { comments: [c3] };
	await canvas.serverEvent("change", { slug: "alpha", file: "comments.json" });
	await settle();

	for (let i = 0; i < board0Frames.length; i++) {
		const clears = clearsOf(board0Frames[i]);
		assert.equal(clears.length, allBefore[i] + 1, "every surface of focused board 0 receives id-scoped gd:clear for vanished c1");
		assert.deepEqual(clears.at(-1), { type: "gd:clear", id: "c1" });
	}
	assert.equal(cardItems(canvas).length, 1);
	assert.equal(cardItems(canvas)[0].dataset.id, "c3");
	assert.equal(cardItems(canvas)[0].classes.has("gd-active"), true);
});

test("bulk delete removes comments confirmed unknown locally while counting only deleted ids in status", async () => {
	const c1 = makeComment("c1", "01-a.html");
	const c2 = makeComment("c2", "01-a.html");
	const c3 = makeComment("c3", "01-a.html");
	const canvas = await loadMarkers({
		markup: true,
		replies: {
			[COMMENTS_URL]: { comments: [c1, c2, c3] },
		},
	});
	const clearsOf = (frame: FakeElement) => frame.contentWindow!.posted.filter((m: { type: string }) => m.type === "gd:clear");
	reportPins(canvas, 0, [
		{ id: "c1", rect: { x: 20, y: 20, width: 30, height: 20 } },
		{ id: "c2", rect: { x: 60, y: 30, width: 30, height: 20 } },
		{ id: "c3", rect: { x: 100, y: 40, width: 30, height: 20 } },
	]);

	// Activate c2 (which the server will report as already absent / unknown).
	pinsOf(canvas, 0)[1].dispatch("click");
	assert.equal(cardItems(canvas)[1].classes.has("gd-active"), true);
	assert.equal(pinsOf(canvas, 0)[1].classes.has("gd-pin-active"), true);

	// Select c1 and c2; bulk response reports deleted: ["c1"], unknown: ["c2"] while follow-up GET fails so local reconciliation is proven directly.
	toggleCheckbox(cardCheckbox(cardItems(canvas)[0]), true);
	toggleCheckbox(cardCheckbox(cardItems(canvas)[1]), true);
	$(canvas, "gd-delete-all").dispatch("click");
	const clearsBefore = clearsOf(canvas.boards[0].frame).length;
	canvas.replies[BULK_DELETE_URL] = { ok: true, deleted: ["c1"], unknown: ["c2"] };
	canvas.replies[COMMENTS_URL] = { __http: 500, reason: "disk busy" };
	$(canvas, "gd-delete-all-yes").dispatch("click");
	await settle();

	assert.deepEqual(cardItems(canvas).map((item) => item.dataset.id), ["c3"], "both deleted and unknown comments are removed locally");
	assert.deepEqual(pinsOf(canvas, 0).map((pin) => pin.dataset.id), ["c3"], "unknown comment pin is also removed locally");
	assert.equal(cardItems(canvas).every((item) => !item.classes.has("gd-active")), true, "activeId clears when active comment is in unknown");
	assert.equal(pinsOf(canvas, 0).every((pin) => !pin.classes.has("gd-pin-active")), true);
	assert.equal(clearsOf(canvas.boards[0].frame).length, clearsBefore + 2, "gd:clear sent for both deleted and unknown comments");
	assert.deepEqual(clearsOf(canvas.boards[0].frame).slice(-2), [{ type: "gd:clear", id: "c1" }, { type: "gd:clear", id: "c2" }]);

	// When follow-up GET succeeds, status uses only deleted.length (1 deleted + 1 unknown -> "Deleted 1 comment").
	canvas.replies[COMMENTS_URL] = { comments: [c1, c2, c3] };
	await canvas.serverEvent("change", { slug: "alpha", file: "comments.json" });
	await settle();
	toggleCheckbox(cardCheckbox(cardItems(canvas)[0]), true);
	toggleCheckbox(cardCheckbox(cardItems(canvas)[1]), true);
	$(canvas, "gd-delete-all").dispatch("click");
	canvas.replies[BULK_DELETE_URL] = {
		ok: true,
		deleted: ["c1"],
		unknown: ["c2"],
		screenshotErrors: [{ id: "c1", path: "design/alpha/.screenshots/c1.png", reason: "EACCES" }],
	};
	canvas.replies[COMMENTS_URL] = { comments: [c3] };
	$(canvas, "gd-delete-all-yes").dispatch("click");
	await settle();
	assert.equal($(canvas, "gd-status").textContent, "Deleted 1 comment, but screenshot design/alpha/.screenshots/c1.png could not be removed: EACCES");
	assert.deepEqual(cardItems(canvas).map((item) => item.dataset.id), ["c3"]);

	// When all selected comments are already absent (deleted: [], unknown: ["c3"]): removed locally, status reports 0 deleted.
	toggleCheckbox(cardCheckbox(cardItems(canvas)[0]), true);
	$(canvas, "gd-delete-all").dispatch("click");
	canvas.replies[BULK_DELETE_URL] = { ok: true, deleted: [], unknown: ["c3"] };
	canvas.replies[COMMENTS_URL] = { comments: [] };
	$(canvas, "gd-delete-all-yes").dispatch("click");
	await settle();
	assert.equal(cardItems(canvas).length, 0);
	assert.equal($(canvas, "gd-status").textContent, "Deleted 0 comments");
	assert.equal($(canvas, "gd-status").classes.has("gd-error"), false);
});

test("bulk delete chunks selections over 500 ids sequentially, aggregates results, and reconciles earlier chunks on mid-batch failure", async () => {
	const makeMany = (count: number) => Array.from({ length: count }, (_, index) => makeComment(`c${index + 1}`, "01-a.html"));

	// 1. 502 comments: sends 2 sequential POSTs (500 then 2), aggregates deleted, unknown, and screenshotErrors.
	const many502 = makeMany(502);
	const canvas = await loadMarkers({
		markup: true,
		replies: { [COMMENTS_URL]: { comments: many502 } },
	});
	const clearsOf = (frame: FakeElement) => frame.contentWindow!.posted.filter((m: { type: string }) => m.type === "gd:clear");
	withClass(cardItems(canvas)[0], "gd-comment-show")[0].dispatch("click");
	assert.equal(cardItems(canvas)[0].classes.has("gd-active"), true);

	const chunkRequests: string[][] = [];
	Object.defineProperty(canvas.replies, BULK_DELETE_URL, {
		configurable: true,
		enumerable: true,
		get() {
			const ids = (canvas.posts.at(-1)!.body as { ids: string[] }).ids;
			chunkRequests.push(ids);
			if (chunkRequests.length === 1) {
				return {
					ok: true,
					deleted: ids.slice(0, -1),
					unknown: [ids[ids.length - 1]],
					screenshotErrors: [{ id: ids[0], path: "design/alpha/.screenshots/c1.png", reason: "EACCES" }],
				};
			}
			return {
				ok: true,
				deleted: ids,
				unknown: [],
				screenshotErrors: [{ id: ids[0], path: "design/alpha/.screenshots/c501.png", reason: "EPERM" }],
			};
		},
	});
	toggleCheckbox($(canvas, "gd-select-all"), true);
	$(canvas, "gd-delete-all").dispatch("click");
	const clearsBefore = clearsOf(canvas.boards[0].frame).length;
	canvas.replies[COMMENTS_URL] = { comments: [] };
	$(canvas, "gd-delete-all-yes").dispatch("click");
	await settle();

	assert.deepEqual(chunkRequests.map((chunk) => chunk.length), [500, 2], "splits 502 selected ids into 500 + 2 chunks");
	assert.equal(chunkRequests[0][0], "c1");
	assert.equal(chunkRequests[0][499], "c500");
	assert.deepEqual(chunkRequests[1], ["c501", "c502"]);
	assert.equal(cardItems(canvas).length, 0);
	assert.equal(clearsOf(canvas.boards[0].frame).length, clearsBefore + 502, "all deleted and unknown ids receive gd:clear");
	assert.equal($(canvas, "gd-status").textContent, "Deleted 501 comments, but 2 screenshots could not be removed");
	assert.equal($(canvas, "gd-status").classes.has("gd-error"), true);

	// 2. 1001 comments where chunk 1 succeeds (with 1 screenshotError and 1 unknown) and chunk 2 fails:
	// stops before chunk 3, reconciles chunk 1 locally, keeps chunk 2+3 selected, and combines screenshot warning + chunk failure.
	const many1001 = makeMany(1001);
	const partialCanvas = await loadMarkers({
		markup: true,
		replies: { [COMMENTS_URL]: { comments: many1001 } },
	});
	withClass(cardItems(partialCanvas)[0], "gd-comment-show")[0].dispatch("click");
	assert.equal(cardItems(partialCanvas)[0].classes.has("gd-active"), true);

	const partialChunks: string[][] = [];
	Object.defineProperty(partialCanvas.replies, BULK_DELETE_URL, {
		configurable: true,
		enumerable: true,
		get() {
			const ids = (partialCanvas.posts.at(-1)!.body as { ids: string[] }).ids;
			partialChunks.push(ids);
			if (partialChunks.length === 1) {
				return {
					ok: true,
					deleted: ids.slice(0, 499),
					unknown: [ids[499]],
					screenshotErrors: [{ id: ids[0], path: "design/alpha/.screenshots/c1.png", reason: "EACCES" }],
				};
			}
			return { __http: 500, reason: "disk full" };
		},
	});
	toggleCheckbox($(partialCanvas, "gd-select-all"), true);
	$(partialCanvas, "gd-delete-all").dispatch("click");
	const partialClearsBefore = clearsOf(partialCanvas.boards[0].frame).length;
	// Fail follow-up GET so local reconciliation of chunk 1 is verified directly, while also checking warning+failure+refresh combination.
	partialCanvas.replies[COMMENTS_URL] = { __http: 500, reason: "refresh failed" };
	$(partialCanvas, "gd-delete-all-yes").dispatch("click");
	await settle();

	assert.deepEqual(partialChunks.map((chunk) => chunk.length), [500, 500], "stops after chunk 2 fails without sending chunk 3");
	assert.equal(cardItems(partialCanvas).length, 501, "chunk 1 deleted+unknown comments are removed locally while remaining 501 stay");
	assert.equal(cardItems(partialCanvas)[0].dataset.id, "c501");
	assert.equal(cardItems(partialCanvas).every((item) => !item.classes.has("gd-active")), true, "activeId from chunk 1 is cleared");
	assert.equal(clearsOf(partialCanvas.boards[0].frame).length, partialClearsBefore + 500, "chunk 1 confirmed ids receive gd:clear");
	assert.equal($(partialCanvas, "gd-delete-all").textContent, "Delete (501)", "remaining unselected-to-delete chunk 2+3 comments stay selected");
	assert.equal(
		$(partialCanvas, "gd-status").textContent,
		"Deleted 499 comments, but screenshot design/alpha/.screenshots/c1.png could not be removed: EACCES (Comments not deleted: disk full) (comments.json for alpha cannot be read: refresh failed)",
	);
	assert.equal($(partialCanvas, "gd-status").classes.has("gd-error"), true);

	// A later standalone refresh failure keeps only the persistent screenshot warning, not the stale chunk-2 delete failure.
	partialCanvas.replies[COMMENTS_URL] = { __http: 500, reason: "later standalone" };
	await partialCanvas.serverEvent("change", { slug: "alpha", file: "comments.json" });
	await settle();
	assert.equal(
		$(partialCanvas, "gd-status").textContent,
		"Deleted 499 comments, but screenshot design/alpha/.screenshots/c1.png could not be removed: EACCES (comments.json for alpha cannot be read: later standalone)",
	);
	assert.equal($(partialCanvas, "gd-status").classes.has("gd-error"), true);

	// 3. Exactly 500 comments sends a single POST request as before.
	const exact500 = makeMany(500);
	const exactCanvas = await loadMarkers({
		markup: true,
		replies: {
			[COMMENTS_URL]: { comments: exact500 },
			[BULK_DELETE_URL]: { ok: true, deleted: exact500.map((c) => c.id), unknown: [] },
		},
	});
	toggleCheckbox($(exactCanvas, "gd-select-all"), true);
	$(exactCanvas, "gd-delete-all").dispatch("click");
	exactCanvas.replies[COMMENTS_URL] = { comments: [] };
	$(exactCanvas, "gd-delete-all-yes").dispatch("click");
	await settle();
	assert.equal(exactCanvas.posts.filter((post) => post.url === BULK_DELETE_URL).length, 1, "500 comments use a single POST");
	assert.equal((exactCanvas.posts.at(-1)!.body as { ids: string[] }).ids.length, 500);
});
