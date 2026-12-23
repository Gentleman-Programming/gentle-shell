import assert from "node:assert/strict";
import test from "node:test";
import { CURSOR_MARKER, visibleWidth } from "@earendil-works/pi-tui";
import { renderVoiceMeter, spliceVoiceMeter, voiceMeter } from "../lib/voice-meter.ts";

// The push-to-talk meter: a process-wide holder plus a pure renderer.

const recording = (levels: number[], startedAt = 0) => ({ state: "recording" as const, startedAt, levels });

test("silence draws the lowest bar and full scale the highest, with elapsed seconds", () => {
	assert.equal(renderVoiceMeter(recording([0, 1]), 3_400, false), "● ▁█ 3s");
	assert.equal(renderVoiceMeter(recording([0.001, 0.03]), 0, false), "● ▁▄ 0s");
});

test("potato shows REC without bars, and transcribing shows a static label", () => {
	assert.equal(renderVoiceMeter(recording([1, 1]), 12_000, true), "● REC 12s");
	assert.equal(renderVoiceMeter({ state: "transcribing", startedAt: 0, levels: [1] }, 5_000, false), "… transcribing");
});

test("the holder keeps the last 20 levels and requests a render at most every 100 ms", (t) => {
	let renders = 0;
	voiceMeter.setRenderRequest(() => renders++);
	t.after(() => {
		voiceMeter.clear();
		voiceMeter.setRenderRequest(undefined);
	});
	voiceMeter.start(1_000);
	assert.deepEqual(voiceMeter.current, { state: "recording", startedAt: 1_000, levels: [] });
	assert.equal(renders, 1);
	for (let i = 0; i < 25; i++) voiceMeter.push(i / 100, 1_000 + i * 10);
	assert.deepEqual(voiceMeter.current!.levels, Array.from({ length: 20 }, (_, i) => (i + 5) / 100));
	assert.equal(renders, 3, "pushes over 240 ms render again at 100 and 200 ms");
	assert.equal(visibleWidth(renderVoiceMeter(voiceMeter.current!, 1_000, false)), 25, "at most 20 cells");
	voiceMeter.set("transcribing");
	voiceMeter.push(1, 9_000);
	assert.equal(voiceMeter.current!.state, "transcribing");
	assert.equal(voiceMeter.current!.levels.length, 20, "no levels after recording");
	voiceMeter.clear();
	assert.equal(voiceMeter.current, undefined);
	assert.equal(renders, 5);
});

test("the meter is spliced at the cursor without changing the row width", () => {
	const row = `  hi${CURSOR_MARKER}\x1b_pi:fc\x07 \x1b_pi:/fc\x07${" ".repeat(20)}  `;
	const [spliced] = spliceVoiceMeter([row], "● ▁█ 3s");
	assert.equal(visibleWidth(spliced!), visibleWidth(row));
	assert.ok(spliced!.startsWith(`  hi● ▁█ 3s${CURSOR_MARKER}`));
	const narrow = `ab${CURSOR_MARKER}\x1b_pi:fc\x07 \x1b_pi:/fc\x07  `;
	assert.deepEqual(spliceVoiceMeter([narrow], "● ▁█ 3s"), [narrow], "too little room leaves the row unchanged");
	assert.deepEqual(spliceVoiceMeter(["no cursor"], "● 1s"), ["no cursor"]);
});

test("a wide character cut at the meter's edge is padded so the following text keeps its column", () => {
	const row = `${CURSOR_MARKER}界界界界X     `;
	const [spliced] = spliceVoiceMeter([row], "● ▁█ 3s");
	assert.equal(visibleWidth(spliced!), visibleWidth(row));
	assert.equal(spliced, `● ▁█ 3s${CURSOR_MARKER} X     `);
});

test("clearing with an old meter leaves a newer meter in place", (t) => {
	t.after(() => voiceMeter.clear());
	const old = voiceMeter.start(1_000);
	const fresh = voiceMeter.start(2_000);
	voiceMeter.clear(old);
	assert.equal(voiceMeter.current, fresh);
	voiceMeter.clear(fresh);
	assert.equal(voiceMeter.current, undefined);
});
