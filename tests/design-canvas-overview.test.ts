import assert from "node:assert/strict";
import test from "node:test";
import { click, loadCanvas, withClass, type CanvasFixture } from "./support/design-canvas-dom.ts";

// The first look at a design: with no saved layout the artboards take the arrangement that shows them largest in
// the window, every label keeps its size on screen, and only what is needed is over the canvas.

const LAYOUT_URL = "/t/api/designs/alpha/layout";
const board = (number: number, size: Record<string, number> = {}) => ({ file: `0${number}.html`, title: `Board ${number}`, tradeoff: "", width: 1440, height: 900, ...size });
const manifest = (artboards: unknown[]) => ({ slug: "alpha", title: "Alpha", brief: "", artboards });
const $ = (canvas: CanvasFixture, id: string) => canvas.document.getElementById(id);
const pressed = (canvas: CanvasFixture) => ["row", "column", "grid"].filter((kind) => $(canvas, `gd-arrange-${kind}`).getAttribute("aria-pressed") === "true");
const property = (canvas: CanvasFixture, name: string) => Number.parseFloat(canvas.world.style[name]);

/** A canvas of `artboards` in a viewport of this size, whose world measures as big as the canvas made it. */
async function overview(artboards: unknown[], width: number, height: number, replies: Record<string, unknown> = {}) {
	const canvas = await loadCanvas(300, { "/t/api/designs/alpha": manifest(artboards), ...replies });
	$(canvas, "gd-popover").hidden = true;
	for (const side of ["Width", "Height"]) Object.defineProperty(canvas.world, `offset${side}`, { get: () => Number.parseFloat(canvas.world.style[side.toLowerCase()]) });
	// The world had no size in the fake DOM until now, so the first Fit had nothing to show.
	$(canvas, "gd-fit").dispatch("click");
	resize(canvas, width, height);
	return canvas;
}

function resize(canvas: CanvasFixture, width: number, height: number) {
	canvas.viewport.rect = { left: 0, top: 0, width, height };
	canvas.windowEvent("resize");
}

test("with no saved layout the artboards take the arrangement that shows them largest, and nothing is saved", async () => {
	const four = [1, 2, 3, 4].map((number) => board(number));
	const narrow = await overview(four, 600, 760);
	assert.deepEqual(pressed(narrow), ["grid"]);
	assert.deepEqual(pressed(await overview([1, 2].map((number) => board(number)), 600, 760)), ["column"]);
	assert.deepEqual(pressed(await overview([1, 2, 3].map((number) => board(number, { width: 390, height: 844 })), 1400, 800)), ["row"]);
	assert.deepEqual(narrow.posts, [], "the arrangement is the window's, not a choice of the user");
});

test("a saved layout is kept in any window", async () => {
	const canvas = await overview([1, 2, 3, 4].map((number) => board(number)), 600, 760, { [LAYOUT_URL]: { layout: { arrangement: "row", positions: {} } } });
	assert.deepEqual(pressed(canvas), ["row"]);
});

test("a resize changes the arrangement only for a clear gain, and never one the user chose", async () => {
	const two = [1, 2].map((number) => board(number));
	const canvas = await overview(two, 600, 760);
	assert.deepEqual(pressed(canvas), ["column"]);
	// A row would now be a little larger: not worth moving everything.
	resize(canvas, 1000, 700);
	assert.deepEqual(pressed(canvas), ["column"]);
	resize(canvas, 1800, 700);
	assert.deepEqual(pressed(canvas), ["row"]);
	$(canvas, "gd-arrange-column").dispatch("click");
	resize(canvas, 1900, 700);
	assert.deepEqual(pressed(canvas), ["column"], "the one chosen stays");
});

test("the arrangement a side panel changed comes back when the panel closes", async () => {
	const canvas = await overview([1, 2, 3].map((number) => board(number, { width: 1180, height: 820 })), 656, 770);
	assert.deepEqual(pressed(canvas), ["grid"]);
	resize(canvas, 392, 770);
	assert.deepEqual(pressed(canvas), ["column"]);
	resize(canvas, 656, 770);
	assert.deepEqual(pressed(canvas), ["grid"]);
});

test("the labels get room in the world for their size on screen at the fitted zoom", async () => {
	const canvas = await overview([board(1)], 600, 760);
	const zoom = 544 / 1440;
	assert.ok(Math.abs(property(canvas, "--gd-label-scale") - 1 / zoom) < 0.001);
	assert.equal(property(canvas, "--gd-label-room"), Math.ceil(44 / zoom));
	$(canvas, "gd-zoom-in").dispatch("click");
	assert.equal(property(canvas, "--gd-label-room"), Math.ceil(44 / zoom), "a zoom moves nothing");
});

test("an artboard too narrow on screen for its buttons keeps its title, and its buttons come on hover", async () => {
	const canvas = await overview([board(1, { width: 390 })], 1000, 400);
	const wrapper = canvas.world.children[0];
	assert.equal(wrapper.classes.has("gd-compact"), true);
	for (let step = 0; step < 6; step++) $(canvas, "gd-zoom-in").dispatch("click");
	assert.equal(wrapper.classes.has("gd-compact"), false);
	assert.equal(withClass(wrapper, "gd-artboard-text")[0].title, "Board 1", "the whole title, when it is cut");
});

test("an artboard the agent adds joins a fitted overview, and leaves a view of yours alone", async () => {
	const canvas = await overview([board(1)], 600, 760);
	const add = async (artboards: unknown[]) => {
		canvas.replies["/t/api/designs/alpha"] = manifest(artboards);
		await canvas.serverEvent("change", { slug: "alpha", file: "design.json" });
	};
	const one = canvas.zoomLevel.textContent;
	await add([board(1), board(2), board(3), board(4)]);
	assert.notEqual(canvas.zoomLevel.textContent, one);
	$(canvas, "gd-zoom-in").dispatch("click");
	const view = canvas.world.style.transform;
	await add([board(1)]);
	assert.equal(canvas.world.style.transform, view);
});

test("the minimap shows once an artboard is out of view", async () => {
	const canvas = await overview([board(1), board(2)], 600, 760);
	const minimap = $(canvas, "gd-minimap");
	assert.equal(minimap.hidden, true, "the fitted overview shows every artboard");
	for (let step = 0; step < 3; step++) $(canvas, "gd-zoom-in").dispatch("click");
	assert.equal(minimap.hidden, false);
	$(canvas, "gd-fit").dispatch("click");
	assert.equal(minimap.hidden, true);
});

test("buttons, keys and an opened artboard glide; the wheel takes over at once", async () => {
	const canvas = await loadCanvas();
	const gliding = () => canvas.world.classes.has("gd-gliding");
	assert.equal(gliding(), false, "the first view is simply there");
	$(canvas, "gd-zoom-in").dispatch("click");
	assert.equal(gliding(), true);
	canvas.viewport.dispatch("wheel", { deltaX: 0, deltaY: 10, deltaMode: 0, clientX: 5, clientY: 5 });
	assert.equal(gliding(), false);
	click(canvas.boards[0].shield!, 200, 200);
	assert.equal(gliding(), true);
});
