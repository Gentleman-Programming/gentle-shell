import assert from "node:assert/strict";
import test from "node:test";
import { click, finishReloads, flush, loadCanvas, withClass } from "./support/design-canvas-dom.ts";

// A live reload never blanks an artboard: the new page loads in a hidden frame and takes the old one's place once
// it has loaded, scrolled where the old one was. Assertions compare booleans and strings, never fake elements.

const CHANGE = { slug: "alpha", file: "01-a.html" };
const boxOf = (canvas: Awaited<ReturnType<typeof loadCanvas>>, index = 0) => withClass(canvas.world.children[index], "gd-frame-box")[0];
const framesIn = (canvas: Awaited<ReturnType<typeof loadCanvas>>, index = 0) => boxOf(canvas, index).children.filter((child) => child.localName === "iframe");

test("a changed artboard keeps showing the old page until the new one has loaded", async () => {
	const canvas = await loadCanvas();
	const old = canvas.boards[0].frame;
	const src = old.src;
	await canvas.serverEvent("change", CHANGE);
	const [shown, next] = framesIn(canvas);
	assert.ok(shown === old && old.src === src, "the old page stays, untouched");
	assert.match(next.src, /^\/t\/files\/alpha\/01-a\.html\?v=\d+$/);
	assert.ok(next.classes.has("gd-frame-next") && next.inert, "the new one loads hidden and takes no input");
	assert.equal(next.getAttribute("sandbox"), "allow-scripts");
	assert.equal(next.getAttribute("referrerpolicy"), "no-referrer");
	assert.deepEqual([next.style.width, next.style.height], ["400px", "300px"], "at the artboard's size, so its media queries apply");

	next.dispatch("load");
	assert.ok(framesIn(canvas).length === 2 && old.inert && !next.inert, "once loaded it is the artboard's page, over the old one until it paints");
	assert.ok(next.contentWindow!.posted.some((message) => message.type === "gd:shown"), "which it is asked to say");
	canvas.message(old.contentWindow, { type: "gd:painted" });
	assert.equal(framesIn(canvas).length, 2, "the old page cannot answer for it");
	canvas.message(next.contentWindow, { type: "gd:painted" });
	const after = framesIn(canvas);
	assert.ok(after.length === 1 && after[0] === next, "then it takes the old one's place");
	assert.equal(next.className, "gd-artboard-frame");
	assert.equal(next.inert, false);
	assert.equal(next.title, old.title);
	assert.ok(next.contentWindow!.posted.some((message) => message.type === "gd:mode"), "and is told the canvas state");
	assert.equal(framesIn(canvas, 1).length, 1, "the other artboard does not reload");
});

test("a second change while the first still loads shows only the latest", async () => {
	const canvas = await loadCanvas();
	await canvas.serverEvent("change", CHANGE);
	const first = framesIn(canvas)[1];
	await canvas.serverEvent("change", CHANGE);
	const frames = framesIn(canvas);
	assert.equal(frames.length, 2);
	assert.ok(frames[1] !== first);
	finishReloads(canvas);
	assert.ok(framesIn(canvas).length === 1 && framesIn(canvas)[0] === frames[1]);
});

test("a page replaced before it painted goes, and the last painted one stays under the newest", async () => {
	const canvas = await loadCanvas();
	const painted = canvas.boards[0].frame;
	await canvas.serverEvent("change", CHANGE);
	const second = framesIn(canvas)[1];
	second.dispatch("load");
	await canvas.serverEvent("change", CHANGE);
	const third = framesIn(canvas)[2];
	third.dispatch("load");
	assert.ok(framesIn(canvas).length === 2 && framesIn(canvas)[0] === painted && framesIn(canvas)[1] === third);
	canvas.message(third.contentWindow, { type: "gd:painted" });
	assert.ok(framesIn(canvas).length === 1 && framesIn(canvas)[0] === third);
});

test("the new page takes the size the frame has when it is shown", async () => {
	const canvas = await loadCanvas();
	await canvas.serverEvent("change", CHANGE);
	click(canvas.boards[0].shield!, 200, 200);
	const { width, height } = framesIn(canvas)[0].style;
	assert.notEqual(width, "400px", "focus resized the artboard meanwhile");
	finishReloads(canvas);
	assert.deepEqual([framesIn(canvas)[0].style.width, framesIn(canvas)[0].style.height], [width, height]);
});

test("the focused artboard keeps the keyboard through a reload", async () => {
	const canvas = await loadCanvas();
	click(canvas.boards[0].shield!, 200, 200);
	assert.ok(canvas.document.activeElement === canvas.boards[0].frame);
	await canvas.serverEvent("change", CHANGE);
	finishReloads(canvas);
	assert.ok(canvas.document.activeElement === framesIn(canvas)[0]);
	assert.match(canvas.navMode.textContent, /^Using: First/);
});

test("the new page is given where the old one was scrolled, and only from that artboard's own frame", async () => {
	const canvas = await loadCanvas();
	const frame = canvas.boards[0].frame;
	const positions = [{ selector: "", x: 0, y: 640 }, { selector: "main", x: 0, y: 90 }];
	canvas.message(frame.contentWindow, { type: "gd:scroll", positions });
	for (const bad of [undefined, "x", [{ selector: 3, x: 0, y: 0 }], [{ selector: "", x: 0, y: "9" }], Array(21).fill(positions[0])]) canvas.message(frame.contentWindow, { type: "gd:scroll", positions: bad });
	await canvas.serverEvent("change", CHANGE);
	assert.equal(framesIn(canvas)[1].name, `gd-scroll:${JSON.stringify(positions)}`);
	await canvas.serverEvent("change", { slug: "alpha", file: "02-b.html" });
	assert.equal(framesIn(canvas, 1)[1].name, "", "the other artboard was never scrolled");
});

test("a design.json change keeps the artboards it did not change, without reloading them", async () => {
	const canvas = await loadCanvas();
	const before = canvas.frames();
	const sources = before.map((frame) => frame.src);
	const { artboards } = canvas.replies["/t/api/designs/alpha"] as { artboards: Array<Record<string, unknown>> };
	artboards.unshift({ file: "00-new.html", title: "New", tradeoff: "", width: 400, height: 300 });
	artboards[2] = { ...artboards[2], title: "Renamed" };
	await canvas.serverEvent("change", { slug: "alpha", file: "design.json" });
	const after = canvas.frames();
	assert.deepEqual(after.map((frame) => frame.title), ["New artboard", "First artboard", "Renamed artboard"], "in the manifest's order");
	assert.ok(after[1] === before[0] && after[1].src === sources[0], "the unchanged artboard keeps its page");
	assert.equal(framesIn(canvas, 1).length, 1, "and loads nothing");
	assert.ok(after[2] !== before[1], "the changed one is built again");
	artboards.splice(1, 1);
	await canvas.serverEvent("change", { slug: "alpha", file: "design.json" });
	assert.deepEqual(canvas.frames().map((frame) => frame.title), ["New artboard", "Renamed artboard"], "a removed one goes");
});

test("an entry listed twice keeps an artboard for each", async () => {
	const canvas = await loadCanvas();
	const { artboards } = canvas.replies["/t/api/designs/alpha"] as { artboards: Array<Record<string, unknown>> };
	artboards.push({ ...artboards[0] });
	await canvas.serverEvent("change", { slug: "alpha", file: "design.json" });
	assert.deepEqual(canvas.frames().map((frame) => frame.title), ["First artboard", "Second artboard", "First artboard"]);
});

test("a show event for the same design reloads its artboards behind the pages that show", async () => {
	const canvas = await loadCanvas();
	const before = canvas.frames();
	await canvas.serverEvent("show", { slug: "alpha" });
	assert.ok(canvas.frames().every((frame, index) => frame === before[index]), "nothing blanks");
	finishReloads(canvas);
	assert.ok(canvas.frames().every((frame, index) => frame !== before[index] && /\?v=\d+$/.test(frame.src)), "every artboard is fresh");
});

test("a design.json change while a show is being read keeps the show's reload", async () => {
	const canvas = await loadCanvas();
	const url = "/t/api/designs/alpha";
	const manifest = canvas.replies[url];
	let answer!: (value: unknown) => void;
	canvas.replies[url] = new Promise((resolve) => { answer = resolve; });
	await canvas.serverEvent("show", { slug: "alpha" });
	await canvas.serverEvent("change", { slug: "alpha", file: "design.json" });
	answer(manifest);
	for (let turn = 0; turn < 20; turn++) await flush();
	assert.deepEqual([framesIn(canvas).length, framesIn(canvas, 1).length], [2, 2], "every artboard loads again");
	finishReloads(canvas);
	await canvas.serverEvent("change", { slug: "alpha", file: "design.json" });
	assert.equal(framesIn(canvas).length, 1, "once");
});

test("a new order moves the artboards it keeps without reloading them, where the browser can", async () => {
	const canvas = await loadCanvas();
	const before = canvas.frames();
	const world = canvas.world as typeof canvas.world & { moveBefore?: typeof canvas.world.insertBefore };
	const insert = world.insertBefore.bind(world);
	let reloaded = 0;
	world.insertBefore = (node, next) => {
		if (node.parentElement === world) reloaded += 1;
		insert(node, next);
	};
	world.moveBefore = insert;
	const manifest = canvas.replies["/t/api/designs/alpha"] as { artboards: unknown[] };
	manifest.artboards.reverse();
	await canvas.serverEvent("change", { slug: "alpha", file: "design.json" });
	assert.ok(canvas.frames()[0] === before[1] && canvas.frames()[1] === before[0]);
	assert.equal(reloaded, 0);
});

test("a page that never says it painted, such as a missing file's, takes the old one's place anyway", async (t) => {
	const canvas = await loadCanvas();
	await canvas.serverEvent("change", CHANGE);
	const next = framesIn(canvas)[1];
	t.mock.timers.enable({ apis: ["setTimeout"] });
	next.dispatch("load");
	t.mock.timers.tick(999);
	assert.equal(framesIn(canvas).length, 2, "it is given a moment to paint");
	t.mock.timers.tick(1);
	assert.ok(framesIn(canvas).length === 1 && framesIn(canvas)[0] === next);
	assert.equal(next.className, "gd-artboard-frame", "opaque again");
});
