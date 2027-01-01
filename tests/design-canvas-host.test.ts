import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { type CanvasFixture, click, FakeElement, flush, inspectorPick, loadCanvas, read } from "./support/design-canvas-dom.ts";

// The host contract (canvas-host.js, design-native-view S1, S2, S4, S5): an app that shows the canvas in a web view
// puts `gentleDesignHost` in the page before it loads, draws the controls itself, and the page draws the artboards.

const comment = (id: string, over: Record<string, unknown> = {}) => ({ id, file: "01-a.html", selector: "h1", excerpt: "Hi", comment: `note ${id}`, status: "open", sentAt: null, ...over });

async function hosted(replies: Record<string, unknown> = {}, over: Record<string, unknown> = {}, extraWindow: Record<string, unknown> = {}) {
	const messages: any[] = [];
	const painted: unknown[] = [];
	const host: Record<string, any> = { version: 1, language: "en", send: (message: unknown) => messages.push(JSON.parse(JSON.stringify(message))), paint: (look: unknown) => painted.push(look), ...over };
	const canvas = await loadCanvas(300, replies, {}, { gentleDesignHost: host, ...extraWindow });
	await flush();
	const state = () => messages.filter((message) => message.type === "state").at(-1);
	const command = async (message: unknown) => {
		host.receive(message);
		for (let i = 0; i < 10; i++) await flush();
	};
	return { canvas, host, messages, painted, state, command };
}

const posted = (canvas: CanvasFixture, board = 0) => canvas.boards[board].frame.contentWindow!.posted;
const pick = (canvas: CanvasFixture, board = 0) => {
	const { frame } = canvas.boards[board];
	canvas.message(frame.contentWindow, inspectorPick(frame, { type: "gd:pick", selector: "main > button", excerpt: "Save", rect: { x: 1, y: 2, width: 3, height: 4 } }));
};

test("the page tells its host the design it shows, and only when something the host draws changed", async () => {
	const { canvas, host, messages, state, command } = await hosted({ "/t/api/designs/alpha/comments": { comments: [comment("a"), comment("b", { status: "resolved", sentAt: "2026-10-26T10:00:00.000Z" })] } });
	assert.equal(host.connected, true);
	const shown = state();
	assert.deepEqual(shown.designs, [{ slug: "alpha", title: "Alpha" }]);
	assert.deepEqual([shown.slug, shown.title, shown.tool, shown.focus, shown.size, shown.panel, shown.activeComment], ["alpha", "Alpha", "move", null, "desktop", false, null]);
	assert.deepEqual(shown.artboards, [{ file: "01-a.html", title: "First" }, { file: "02-b.html", title: "Second" }]);
	assert.deepEqual(shown.comments, [
		{ id: "a", number: 1, file: "01-a.html", text: "note a", open: true, sent: false },
		{ id: "b", number: 2, file: "01-a.html", text: "note b", open: false, sent: true },
	]);
	assert.equal(`${shown.zoom}%`, canvas.zoomLevel.textContent);
	const before = messages.length;
	canvas.viewport.dispatch("wheel", { deltaX: 5, deltaY: 5, deltaMode: 0, clientX: 0, clientY: 0 });
	await flush();
	assert.equal(messages.length, before, "a pan changes nothing the host draws");
	await command({ type: "zoom", to: "in" });
	assert.equal(messages.length, before + 1);
	assert.ok(state().zoom > shown.zoom);
	assert.equal(`${state().zoom}%`, canvas.zoomLevel.textContent);
});

test("in select mode a clicked element goes to the host and opens no comment box; comment mode keeps the box", async () => {
	const { canvas, messages, state, command } = await hosted();
	const popover = canvas.document.getElementById("gd-popover");
	popover.hidden = true;
	await command({ type: "tool", tool: "select" });
	assert.equal(state().tool, "select");
	assert.equal(state().status.text, "", "nothing about comments: the element goes to the chat");
	assert.equal(posted(canvas).filter((message) => message.type === "gd:mode").at(-1).enabled, true);
	pick(canvas);
	assert.deepEqual(messages.filter((message) => message.type === "pick"), [{ type: "pick", slug: "alpha", file: "01-a.html", title: "First", selector: "main > button", excerpt: "Save", viewport: null }]);
	assert.equal(popover.hidden, true);
	// A pick in another artboard, or the host letting go of it, takes the outline away.
	pick(canvas, 1);
	assert.equal(posted(canvas).at(-1).type, "gd:clear");
	await command({ type: "clear" });
	assert.equal(posted(canvas, 1).at(-1).type, "gd:clear");

	await command({ type: "tool", tool: "comment" });
	assert.equal(state().tool, "comment");
	pick(canvas);
	assert.equal(popover.hidden, false, "the comment box opens beside the element");
	assert.equal(messages.filter((message) => message.type === "pick").length, 2);
	await command({ type: "tool", tool: "move" });
	assert.equal(state().tool, "move");
	assert.equal(popover.hidden, true);
});

test("a pick with no click or key of the user just before goes nowhere", async () => {
	const navigator = { userActivation: { isActive: false } };
	const { canvas, messages, command } = await hosted({}, {}, { navigator });
	const picks = () => messages.filter((message) => message.type === "pick").length;
	await command({ type: "tool", tool: "select" });
	pick(canvas);
	assert.equal(picks(), 0);
	assert.equal(canvas.document.getElementById("gd-popover").hidden, true, "nor the comment box");
	navigator.userActivation.isActive = true;
	pick(canvas);
	assert.equal(picks(), 1);
});

test("the host opens designs and artboards, and changes the size and the arrangement", async () => {
	const { canvas, state, command } = await hosted({ "/t/api/designs": { designs: [{ slug: "alpha", title: "Alpha", valid: true }, { slug: "beta", title: "Beta", valid: true }] } });
	await command({ type: "focus", file: "02-b.html" });
	assert.equal(state().focus, "02-b.html");
	await command({ type: "size", size: "phone" });
	assert.equal(state().size, "phone");
	await command({ type: "focus", file: null });
	assert.equal(state().focus, null);
	await command({ type: "arrange", arrangement: "column" });
	assert.equal(state().arrangement, "column");
	await command({ type: "open", slug: "beta" });
	assert.deepEqual([state().slug, state().artboards.length], ["beta", 1]);
	assert.equal(canvas.document.title.includes("Beta"), true);
});

test("the host implements an artboard, settles and sends comments, and shows the comments a pin opens", async () => {
	const { canvas, state, command } = await hosted({
		"/t/api/designs/alpha/comments": { comments: [comment("a")] },
		"/t/api/designs/alpha/implement": { ok: true, queued: false },
		"/t/api/designs/alpha/comments/a/status": { ok: true },
		"/t/api/designs/alpha/comments/send-all": { ok: true, sent: 1 },
	});
	await command({ type: "implement", file: "01-a.html" });
	await command({ type: "resolve", id: "a", open: false });
	await command({ type: "sendAll" });
	assert.deepEqual(canvas.posts, [
		{ url: "/t/api/designs/alpha/implement", body: { file: "01-a.html" } },
		{ url: "/t/api/designs/alpha/comments/a/status", body: { status: "resolved" } },
		{ url: "/t/api/designs/alpha/comments/send-all", body: {} },
	]);
	assert.deepEqual(state().status, { text: canvas.document.getElementById("gd-status").textContent, error: false });
	assert.equal(state().collect, false);
	await command({ type: "collect", on: true });
	assert.equal(state().collect, true);
	assert.equal(canvas.document.getElementById("gd-popover-send").textContent, "Save", "the comment box saves, and sends nothing");
	await command({ type: "collect", on: false });
	assert.equal(state().collect, false);
	await command({ type: "comment", id: "a" });
	assert.equal(state().activeComment, "a");
	await command({ type: "panel", open: true });
	assert.equal(state().panel, true);
	await command({ type: "focus", file: "01-a.html" });
	assert.equal(state().panel, false, "an open artboard takes the panel's room, as in a browser");
});

test("a message the host should never send changes nothing", async () => {
	const { canvas, messages, command } = await hosted();
	const before = messages.length;
	for (const message of [null, "zoom", {}, { type: "__proto__" }, { type: "constructor" }, { type: "open", slug: "nope" }, { type: "focus", file: "nope.html" }, { type: "implement", file: "nope.html" }, { type: "arrange", arrangement: "pile" }, { type: "size", size: "phone" }]) await command(message);
	assert.equal(messages.length, before);
	assert.deepEqual(canvas.posts, []);
});

test("a new look reaches the page and the outlines inside every artboard", async () => {
	const { canvas, painted, command } = await hosted({}, {});
	const look = { scheme: "light", colors: { accent: "#112233" } };
	await command({ type: "look", look });
	assert.deepEqual(painted, [look]);
	assert.equal(canvas.boards.length, 2);
});

test("the page speaks the host's language, and follows it when it changes", async () => {
	const { canvas, command } = await hosted({}, { language: "es" });
	const language = () => canvas.document.documentElement.getAttribute("lang");
	assert.equal(language(), "es");
	await command({ type: "language", language: "en" });
	assert.equal(language(), "en");
	await command({ type: "language", language: "xx" });
	assert.equal(language(), "en");
});

test("with no host, or one of another version, the canvas keeps its own controls", async () => {
	for (const host of [undefined, { version: 2, send() { throw new Error("sent"); } }]) {
		const canvas = await loadCanvas(300, {}, {}, { gentleDesignHost: host });
		canvas.document.getElementById("gd-comment").dispatch("click");
		const popover = canvas.document.getElementById("gd-popover");
		popover.hidden = true;
		pick(canvas);
		assert.equal(popover.hidden, false);
	}
});

// theme-early.js: the host's look is there before the first frame, so its page never shows the canvas's own controls.
function early(host: unknown) {
	const root = new FakeElement("html", { } as any);
	vm.runInNewContext(read("theme-early.js"), { document: { documentElement: root }, localStorage: { getItem: () => null }, gentleDesignHost: host });
	return root;
}

test("theme-early.js marks a hosted page and paints the host's colors, and nothing but colors", () => {
	const host: Record<string, any> = { version: 1, look: { scheme: "light", colors: { bg: "#101112", "accent-wash": "#11223344", danger: "red;}", "x:y": "#000000", unknown: "#000000" } } };
	const root = early(host);
	assert.equal(root.getAttribute("data-host"), "");
	assert.deepEqual([root.style["--gd-bg"], root.style["--gd-accent-wash"], root.style["--gd-danger"], root.style["--gd-unknown"], root.style["--gd-x:y"]], ["#101112", "#11223344", undefined, undefined, undefined]);
	assert.equal(root.style.colorScheme, "light");
	host.paint({ scheme: "dark", colors: { bg: "#202122" } });
	assert.deepEqual([root.style["--gd-bg"], root.style.colorScheme], ["#202122", "dark"]);
	for (const other of [undefined, { version: 2 }]) assert.equal(early(other).hasAttribute("data-host"), false);
});

test("canvas.css hides the canvas's own bar, rail, panel and Implement only under a host", () => {
	const css = read("canvas.css");
	assert.match(css, /:root\[data-host\] :is\(\.gd-bar, \.gd-rail, \.gd-panel, \.gd-implement\) \{\s*display: none;/);
});

test("a comment of another artboard lands in the middle of the view, also from an open artboard that glides away", async () => {
	const { canvas, state, command } = await hosted({ "/t/api/designs/alpha/comments": { comments: [comment("a", { file: "02-b.html" })] } });
	canvas.viewport.rect = { left: 0, top: 0, width: 600, height: 400 };
	// Where the second artboard is for the world's transform; while the world glides, the browser answers with where it was.
	const placed = () => {
		const [x, y, zoom] = canvas.world.style.transform.match(/-?[\d.]+(?:e-?\d+)?/g)!.map(Number);
		return { left: x + 1000 * zoom, top: y + 200 * zoom, width: 400 * zoom, height: 300 * zoom };
	};
	canvas.boards[1].frame.getBoundingClientRect = () => (canvas.world.classes.has("gd-gliding") ? { left: 9000, top: 9000, width: 400, height: 300 } : placed());
	await command({ type: "focus", file: "01-a.html" });
	await command({ type: "comment", id: "a" });
	assert.equal(state().focus, null);
	const { left, top, width, height } = placed();
	assert.ok(Math.abs(left + width / 2 - 300) < 1 && Math.abs(top + height / 2 - 200) < 1, JSON.stringify(placed()));
});

test("an open artboard has one way back: the host's, whose room the artboard takes", async () => {
	const openArtboard = async (canvas: CanvasFixture) => {
		canvas.viewport.rect = { left: 0, top: 0, width: 600, height: 200 };
		click(canvas.boards[0].shield!, 20, 20);
		await flush();
		return Number.parseFloat(canvas.boards[0].frame.style.height);
	};
	const browser = await loadCanvas();
	const alone = await openArtboard(browser);
	assert.equal(browser.document.getElementById("gd-back").hidden, false);
	const { canvas, state, command } = await hosted();
	await command({ type: "focus", file: "01-a.html" });
	await command({ type: "focus", file: null });
	const inHost = await openArtboard(canvas);
	assert.equal(state().focus, "01-a.html");
	assert.equal(canvas.document.getElementById("gd-back").hidden, true);
	assert.ok(inHost > alone, `${inHost} > ${alone}`);
});

test("a comment of a fitted overview leaves it fitting, so a wider canvas shows every artboard again", async () => {
	const { canvas, command } = await hosted({ "/t/api/designs/alpha/comments": { comments: [comment("a", { file: "02-b.html" })] } });
	canvas.document.getElementById("gd-popover").hidden = true;
	for (const side of ["Width", "Height"]) Object.defineProperty(canvas.world, `offset${side}`, { get: () => Number.parseFloat(canvas.world.style[side.toLowerCase()]) });
	canvas.document.getElementById("gd-fit").dispatch("click");
	const zoom = () => Number.parseFloat(canvas.zoomLevel.textContent);
	const resize = (width: number, height: number) => {
		canvas.viewport.rect = { left: 0, top: 0, width, height };
		canvas.windowEvent("resize");
	};
	resize(400, 300);
	const small = zoom();
	await command({ type: "comment", id: "a" });
	resize(1000, 700);
	assert.ok(zoom() > small, `${zoom()} > ${small}`);
	// A pan of yours still stays.
	canvas.viewport.dispatch("wheel", { deltaX: 40, deltaY: 0, deltaMode: 0, clientX: 10, clientY: 10 });
	const yours = zoom();
	await command({ type: "comment", id: "a" });
	resize(400, 300);
	assert.equal(zoom(), yours);
});

test("an empty comment is refused in the box's own words, which go once there is text", async () => {
	const { canvas, command } = await hosted();
	await command({ type: "tool", tool: "comment" });
	const $ = (id: string) => canvas.document.getElementById(id);
	assert.match(read("index.html"), /<form id="gd-popover-form" novalidate>/, "no bubble of the browser's");
	pick(canvas);
	$("gd-popover-text").value = "";
	$("gd-popover-form").dispatch("submit");
	await flush();
	assert.equal($("gd-popover-message").textContent, "Write a comment of 1 to 2000 characters.");
	$("gd-popover-text").value = "B";
	$("gd-popover-text").dispatch("input");
	assert.equal($("gd-popover-message").textContent, "");
});

test("in All sizes the artboard's title and its menu stay inside the canvas, however wide the artboard is", async () => {
	const { canvas, command } = await hosted();
	canvas.viewport.rect = { left: 0, top: 0, width: 316, height: 400 };
	await command({ type: "focus", file: "01-a.html" });
	await command({ type: "size", kind: "all" });
	assert.equal(canvas.world.style["--gd-focus-room"], "300px");
	assert.match(read("canvas.css"), /\.gd-all-sizes \.gd-artboard-head \{ max-width: var\(--gd-focus-room\); \}/);
});

test("in a canvas shorter than the comment box, the box starts at the top, whole or scrolling", async () => {
	const { canvas, command } = await hosted({}, {}, { innerHeight: 185 });
	const box = canvas.document.getElementById("gd-popover");
	Object.defineProperty(box, "offsetHeight", { get: () => 232 });
	await command({ type: "tool", tool: "comment" });
	pick(canvas);
	assert.equal(box.style.top, "12px");
	const css = read("canvas.css");
	assert.match(css, /\n\.gd-popover \{[^}]*max-height: calc\(100vh - 24px\);[^}]*overflow-y: auto;[^}]*\}/);
	assert.match(css, /@media \(max-height: 260px\) \{\n\t\.gd-popover \{/);
});

test("the comment box stays whole in the window when a screenshot or a message makes it taller", async () => {
	const grown = new Map<unknown, () => void>();
	const ResizeObserver = class {
		done: () => void;
		constructor(done: () => void) { this.done = done; }
		observe(element: unknown) { grown.set(element, this.done); }
	};
	const { canvas, command } = await hosted({}, {}, { innerHeight: 600, ResizeObserver });
	const box = canvas.document.getElementById("gd-popover");
	let height = 232;
	Object.defineProperty(box, "offsetHeight", { get: () => height });
	await command({ type: "tool", tool: "comment" });
	pick(canvas);
	box.style.top = "356px";
	height = 330;
	grown.get(box)!();
	assert.equal(box.style.top, "258px", "12 px over the window's end");
	height = 200;
	grown.get(box)!();
	assert.equal(box.style.top, "258px", "it doesn't jump back");
	box.hidden = true;
	height = 0;
	grown.get(box)!();
	assert.equal(box.style.top, "258px");
});

test("the comment box names an element without text by what it is, not by its whole path", async () => {
	const { canvas, command } = await hosted();
	await command({ type: "tool", tool: "comment" });
	const { frame } = canvas.boards[0];
	canvas.message(frame.contentWindow, inspectorPick(frame, { type: "gd:pick", selector: "body > main > svg.bike", excerpt: "", rect: { x: 1, y: 2, width: 3, height: 4 } }));
	const target = canvas.document.getElementById("gd-popover-target");
	assert.deepEqual([target.textContent, target.title], ["First · svg.bike", "01-a.html · body > main > svg.bike"]);
});

test("+, - and 0 zoom with the focus on anything of the canvas, but not while typing; the arrows stay the canvas's own", async () => {
	const { canvas } = await hosted();
	const scale = () => canvas.world.style.transform;
	const press = (key: string, target: unknown, ctrlKey = false) => {
		const event = { key, target, ctrlKey, shiftKey: false, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
		for (const listener of canvas.viewport.listeners.get("keydown") ?? []) listener(event);
		return event.defaultPrevented;
	};
	const { shield } = canvas.boards[0];
	Object.defineProperty(canvas.world, "offsetWidth", { get: () => 800 });
	Object.defineProperty(canvas.world, "offsetHeight", { get: () => 600 });
	press("0", canvas.viewport);
	const fitted = scale();
	assert.equal(press("+", shield), true);
	assert.notEqual(scale(), fitted);
	assert.equal(press("0", shield), true);
	assert.equal(scale(), fitted);
	assert.equal(press("-", canvas.document.createElement("textarea")), false);
	assert.equal(press("ArrowLeft", shield), false);
	for (const key of ["+", "-", "0"]) assert.equal(press(key, shield, true), false, `Ctrl and ${key} stays the browser's zoom`);
	assert.equal(scale(), fitted);
});
