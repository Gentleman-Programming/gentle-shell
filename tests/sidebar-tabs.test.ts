import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { ScrollView, VStack, type Component, type TUI } from "@earendil-works/pi-tui";
import { renderLayoutFrame, type LayoutBox } from "@earendil-works/pi-tui/dist/layout.js";
import { installSidebar, type SidebarDestination } from "../lib/shell-sidebar-layout.ts";
import { sidebarPart, type SidebarRail } from "../lib/shell-sidebar.ts";

const theme = {
	fg: (role: string, text: string) => `\x1b[${role === "accent" ? 35 : 37}m${text}\x1b[39m`,
	bold: (text: string) => text,
	bg: (role: string, text: string) => `\x1b[48;5;${role === "toolSuccessBg" ? 53 : 22}m${text}\x1b[49m`,
};
const strip = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");
const boxes = (box: LayoutBox): LayoutBox[] => [box, ...box.children.flatMap(boxes)];

// Fake destinations only: counted rails, no Git code.
function fixture(t: TestContext, initial: (rail: SidebarRail) => SidebarDestination[] | undefined) {
	const root = new VStack([{ component: { render: () => ["TRANSCRIPT"], invalidate() {} }, basis: 0, grow: 1 }]);
	const requests: string[] = [];
	const host = { mode: "fullscreen", terminal: { columns: 160 }, layoutRoot: root, requestRender: () => requests.push("render") };
	const tui = host as unknown as TUI;
	const counts = { mainDigest: 0, mainRender: 0, fakeDigest: 0, fakeRender: 0 };
	let fakeText = "fake body";
	const main: SidebarRail = { digest: () => (counts.mainDigest++, "m"), render: () => (counts.mainRender++, ["▾ MAIN CARD", "  main body"]), invalidate() {} };
	const fake: SidebarRail = { digest: () => (counts.fakeDigest++, fakeText), render: () => (counts.fakeRender++, ["▾ FAKE", `  ${fakeText}`]), invalidate() {}, handleMouse: () => ({ handled: true }) };
	sidebarPart(tui, "todo", main);
	let items = initial(fake);
	const events: Array<string | undefined> = [];
	const viewports: Array<[string, number]> = [];
	const dispose = installSidebar(tui, theme, () => "auto", () => "split", () => "comfortable", () => items, (id) => events.push(id), (id, height) => viewports.push([id, height]));
	t.after(dispose);
	const frame = () => renderLayoutFrame(root, host.terminal.columns, 20, () => {});
	const nav = () => boxes(frame().root).find(box => box.children.length === 0 && /^ +MAIN +\S+ +$/.test(strip(box.component.render(box.rect.width)[0] ?? "")))?.component;
	const click = (component: Component, x: number, y = 0) => component.handleMouse?.({ type: "click", button: "left", x, y, screenX: 110 + x, screenY: y, width: 50, height: 16, shift: false, alt: false, ctrl: false });
	return { frame, nav, click, counts, events, viewports, host, requests, setItems: (next: SidebarDestination[] | undefined) => { items = next; }, setText: (text: string) => { fakeText = text; }, fake, dispose, root, tui };
}
const two = (rail: SidebarRail): SidebarDestination[] => [{ id: "main", label: "MAIN" }, { id: "fake", label: "FAKE", rail }];
const text = (f: ReturnType<typeof fixture>) => f.frame().lines.map(strip).join("\n");

test("one destination or none: no navigation row and MAIN output matches the no-provider rail", t => {
	const plain = fixture(t, () => undefined);
	const single = fixture(t, () => [{ id: "main", label: "MAIN" }]);
	assert.equal(plain.nav(), undefined);
	assert.equal(single.nav(), undefined);
	assert.deepEqual(single.frame().lines, plain.frame().lines);
	assert.match(text(plain), /MAIN CARD/);
});

test("a lone non-MAIN destination paints its rail without a navigation row", t => {
	const f = fixture(t, rail => [{ id: "fake", label: "FAKE", rail }]);
	assert.equal(f.nav(), undefined);
	const painted = text(f);
	assert.match(painted, /fake body/);
	assert.doesNotMatch(painted, /MAIN CARD/);
	assert.equal(f.events.at(-1), "fake");
	assert.equal(f.counts.mainRender, 0, "MAIN sections are not rendered behind it");
	f.setItems([]);
	assert.match(text(f), /MAIN CARD/, "no destination left falls back to MAIN");
	assert.equal(f.events.at(-1), "main");
});

test("without MAIN, two destinations keep the navigation row and start on the first", t => {
	const f = fixture(t, rail => [{ id: "fake", label: "FAKE", rail }, { id: "other", label: "OTHER", rail: { digest: () => "o", render: () => ["▾ OTHER"], invalidate() {} } }]);
	assert.match(f.frame().lines.map(strip)[0] ?? "", / {5,}FAKE {5,}OTHER {5,}/, "navigation row present");
	assert.match(text(f), /fake body/);
	assert.equal(f.events.at(-1), "fake");
});

test("two destinations render the distributed, centered, accent reverse-video navigation row", t => {
	const f = fixture(t, two);
	const nav = f.nav()!;
	assert.ok(nav, "navigation leaf exists");
	const rows = nav.render(50);
	assert.deepEqual(rows.map(strip), [`${" ".repeat(10)}MAIN${" ".repeat(21)}FAKE${" ".repeat(11)}`, ""]);
	assert.equal(rows[0], `\x1b[48;5;53m\x1b[7m\x1b[35m${" ".repeat(10)}MAIN${" ".repeat(11)}\x1b[39m\x1b[27m\x1b[37m${" ".repeat(10)}FAKE${" ".repeat(11)}\x1b[39m\x1b[49m`);
	assert.match(text(f), /MAIN CARD/);
});

test("click hit ranges are contiguous: segment edges select their own tab", t => {
	const f = fixture(t, two);
	const nav = f.nav()!;
	assert.equal(f.click(nav, 24)?.handled, true, "last cell of MAIN");
	assert.match(text(f), /MAIN CARD/);
	assert.equal(f.click(nav, 25)?.handled, true, "first cell of FAKE");
	assert.match(text(f), /fake body/);
	assert.equal(f.click(nav, 24)?.handled, true);
	assert.match(text(f), /MAIN CARD/);
	assert.equal(f.click(nav, 49)?.handled, true, "right edge");
	assert.equal(f.click(nav, 50), undefined, "past the bar");
	assert.equal(f.click(nav, 10, 1), undefined, "spacer row is inert");
});

test("onDestination follows selection, falls back on narrow, provider shrink and disposal", t => {
	const f = fixture(t, two);
	f.frame();
	assert.equal(f.events.at(-1), "main");
	f.click(f.nav()!, 40); f.frame();
	assert.equal(f.events.at(-1), "fake");
	f.host.terminal.columns = 139; f.frame();
	assert.equal(f.events.at(-1), undefined, "narrow reports no destination");
	assert.match(text(f), /TRANSCRIPT/);
	f.host.terminal.columns = 160; f.frame();
	assert.equal(f.events.at(-1), "fake", "selection survives a resize");
	f.setItems([{ id: "main", label: "MAIN" }]);
	assert.match(text(f), /MAIN CARD/);
	assert.equal(f.events.at(-1), "main", "provider shrink falls back to MAIN");
	assert.equal(f.nav(), undefined);
	f.setItems(two(f.fake)); f.frame();
	assert.equal(f.events.at(-1), "main", "MAIN stays selected after the destination returns");
	f.dispose();
	assert.equal(f.events.at(-1), undefined, "disposer reports no destination");
	const count = f.events.length; f.frame();
	assert.equal(f.events.length, count);
});

test("switching resets the rail scroll", t => {
	const f = fixture(t, two);
	const nav = f.nav()!;
	const scroll = boxes(f.frame().root).find(box => box.component instanceof ScrollView)!.component as ScrollView;
	scroll.updateLayout(40, 1, () => {}); scroll.scrollBy(1);
	assert.ok(scroll.scrollTop > 0);
	f.click(nav, 40);
	assert.equal(scroll.scrollTop, 0);
});

test("onViewport reports the rows the destination rail can paint", t => {
	const f = fixture(t, two);
	f.frame();
	assert.deepEqual(f.viewports, [], "MAIN reports no viewport");
	f.click(f.nav()!, 40);
	const scroll = boxes(f.frame().root).find(box => box.component instanceof ScrollView)!.component as ScrollView;
	scroll.render(50);
	const [id, height] = f.viewports.at(-1)!;
	assert.equal(id, "fake");
	assert.ok(height >= 1 && height <= 18, `height ${height} leaves room for the nav and card chrome`);
});

test("a hidden destination and inactive MAIN sections cost no digest or render", t => {
	const f = fixture(t, two);
	f.frame(); f.frame();
	assert.deepEqual([f.counts.fakeDigest, f.counts.fakeRender], [0, 0], "hidden destination untouched");
	f.click(f.nav()!, 40); f.frame();
	const before = { ...f.counts };
	f.frame(); f.frame();
	assert.equal(f.counts.mainDigest, before.mainDigest, "inactive MAIN section not digested");
	assert.equal(f.counts.mainRender, before.mainRender);
	assert.equal(f.counts.fakeRender, before.fakeRender, "stable digest does not re-render");
});

test("the active destination repaints through digest and requestRender without invalidateSidebar", t => {
	const f = fixture(t, two);
	f.click(f.nav()!, 40);
	assert.match(text(f), /fake body/);
	f.setText("fake changed");
	f.tui.requestRender();
	assert.match(text(f), /fake changed/);
	assert.ok(f.requests.length > 0);
});

test("below 140 columns MAIN is unchanged and the navigation row is absent", t => {
	const plain = fixture(t, () => undefined);
	const tabbed = fixture(t, two);
	plain.host.terminal.columns = 139; tabbed.host.terminal.columns = 139;
	assert.deepEqual(tabbed.frame().lines, plain.frame().lines);
	assert.equal(tabbed.nav(), undefined);
});

test("an empty selected rail keeps navigation back to MAIN", t => {
	const f = fixture(t, rail => two({ ...rail, render: () => [] }));
	f.click(f.nav()!, 40);
	f.frame();
	const nav = f.nav();
	assert.ok(nav, "empty destination must not strand the selection");
	f.click(nav, 10);
	assert.match(text(f), /MAIN CARD/);
});

test("a disposed selected destination ignores stale wheel input", t => {
	const wheels: unknown[] = [];
	const f = fixture(t, rail => two({ ...rail, handleMouse: event => { if (event.type === "wheel") wheels.push(event); return { handled: true }; } }));
	f.click(f.nav()!, 40);
	const scroll = boxes(f.frame().root).find(box => box.component instanceof ScrollView)!.component as ScrollView;
	const wheel = { type: "wheel", button: "none", wheelDelta: 3, x: 1, y: 0, screenX: 111, screenY: 0, width: 50, height: 10, shift: false, alt: false, ctrl: false } as const;
	assert.equal(scroll.handleMouse(wheel)?.handled, true);
	assert.equal(wheels.length, 1, "live destination receives the wheel");
	f.dispose();
	scroll.handleMouse(wheel);
	assert.equal(wheels.length, 1, "disposed sidebar delivers no part event");
});

test("malformed provider entries are ignored", t => {
	const bad = [{ id: "x", label: "X", rail: {} }, { id: "y", label: 7, rail: { render: () => [] } }, { id: "z", label: "Z", rail: { render: 1 } }] as unknown as SidebarDestination[];
	for (const entry of bad) {
		const f = fixture(t, () => [{ id: "main", label: "MAIN" }, entry]);
		assert.match(text(f), /MAIN CARD/);
		assert.equal(f.frame().lines.some(line => /\bMAIN\b.*\b[XZ7]\b/.test(strip(line))), false, "no navigation row for a malformed entry");
		assert.equal(f.nav(), undefined);
		assert.equal(f.events.at(-1), "main");
	}
});

test("C1: a descriptor mutated before repaint is stale, so a click is inert", t => {
	const items = two(undefined as never);
	const f = fixture(t, rail => { items[1]!.rail = rail; return items; });
	const nav = f.nav()!;
	items[1]!.label = "A MUCH LONGER LABEL";
	assert.equal(f.click(nav, 40), undefined, "click must not resolve against geometry that was never painted");
});

test("C2: labels that cannot fit fall back to MAIN instead of stranding the selection", t => {
	const f = fixture(t, two);
	f.click(f.nav()!, 40); f.frame();
	assert.equal(f.events.at(-1), "fake");
	f.setItems([{ id: "main", label: "MAIN" }, { id: "fake", label: "L".repeat(60), rail: f.fake }]);
	assert.match(text(f), /MAIN CARD/);
	assert.equal(f.events.at(-1), "main");
	assert.equal(f.nav(), undefined);
});

test("C3: destination wheel is validated, delivered once, and consumed when declined", t => {
	const wheels: unknown[] = [];
	let reply: ReturnType<NonNullable<SidebarRail["handleMouse"]>> = { handled: false, render: true };
	const f = fixture(t, rail => two({ ...rail, handleMouse: event => { if (event.type === "wheel") wheels.push(event); return reply; } }));
	f.click(f.nav()!, 40);
	const scroll = boxes(f.frame().root).find(box => box.component instanceof ScrollView)!.component as ScrollView;
	const wheel = (y: number) => ({ type: "wheel", button: "none", wheelDelta: 3, x: 1, y, screenX: 111, screenY: y, width: 50, height: 16, shift: false, alt: false, ctrl: false }) as const;
	for (const y of [0, 2, 12]) {
		wheels.length = 0;
		const result = scroll.handleMouse(wheel(y));
		assert.equal(result?.handled, true, "declined wheel is consumed");
		assert.equal(result?.render, true, "its render request survives");
		assert.equal(wheels.length, 1, `delivered once at y=${y}`);
	}
	reply = undefined as never;
	assert.equal(scroll.handleMouse(wheel(2))?.handled, true);
	wheels.length = 0;
	f.host.terminal.columns = 150;
	assert.equal(scroll.handleMouse(wheel(2))?.handled, true);
	assert.equal(wheels.length, 0, "stale layout width never reaches the destination");
});

test("C4: onDestination reports undefined when the destination render throws", t => {
	const f = fixture(t, rail => two({ ...rail, render: () => { throw new Error("boom"); } }));
	f.frame();
	assert.equal(f.events.at(-1), "main");
	f.click(f.nav()!, 40); f.frame();
	assert.equal(f.events.at(-1), undefined);
});
