import { CURSOR_MARKER, sliceByColumn, visibleWidth } from "@earendil-works/pi-tui";

// The push-to-talk meter drawn at the prompt cursor: lib/voice-command.ts
// updates it during a hold, extensions/gentle-shell.ts draws it. The footer
// status stays the accessible, text-only state.

export interface VoiceMeter {
	state: "recording" | "transcribing";
	startedAt: number;
	levels: number[];
}

const METER_CELLS = 20;
const RENDER_INTERVAL_MS = 100;
const BARS = "▁▂▃▄▅▆▇█";
const FAKE_CURSOR = /\x1b_pi:\/?fc\x07/g;

class VoiceMeterHolder {
	current: VoiceMeter | undefined;
	private requestRender: (() => void) | undefined;
	private renderedAt = 0;

	setRenderRequest(requestRender: (() => void) | undefined): void {
		this.requestRender = requestRender;
	}

	start(now = Date.now()): void {
		this.current = { state: "recording", startedAt: now, levels: [] };
		this.render(now);
	}

	push(rms: number, now = Date.now()): void {
		if (this.current?.state !== "recording") return;
		this.current.levels = [...this.current.levels, rms].slice(-METER_CELLS);
		if (now - this.renderedAt >= RENDER_INTERVAL_MS) this.render(now);
	}

	set(state: VoiceMeter["state"]): void {
		if (!this.current) return;
		this.current.state = state;
		this.render(Date.now());
	}

	clear(): void {
		if (!this.current) return;
		this.current = undefined;
		this.render(Date.now());
	}

	private render(now: number): void {
		this.renderedAt = now;
		try {
			this.requestRender?.();
		} catch {
			/* the meter is display only */
		}
	}
}

// Pi loads extensions with separate jiti loaders; the global symbol shares one
// meter between gentle-voice and gentle-shell (see lib/odd-phase.ts).
const VOICE_METER = Symbol.for("gentle-pi.voice-meter");
const processState = globalThis as typeof globalThis & { [VOICE_METER]?: VoiceMeterHolder };
export const voiceMeter = processState[VOICE_METER] ??= new VoiceMeterHolder();

// One bar per level, mapping -60..0 dBFS to ▁..█; potato draws no bars.
export function renderVoiceMeter(meter: VoiceMeter, now: number, potato: boolean, fg: (role: string, text: string) => string = (_role, text) => text): string {
	if (meter.state === "transcribing") return fg("dim", "… transcribing");
	const seconds = fg("dim", `${Math.floor(Math.max(0, now - meter.startedAt) / 1000)}s`);
	if (potato) return `${fg("error", "●")} REC ${seconds}`;
	const bars = meter.levels.map((rms) => BARS[Math.round(Math.min(1, Math.max(0, (20 * Math.log10(Math.max(rms, 1e-6)) + 60) / 60)) * 7)]).join("");
	return [fg("error", "●"), ...(bars ? [fg("accent", bars)] : []), seconds].join(" ");
}

// Draws `text` at the focused editor's cursor, over what follows it, keeping
// every row's width. Rows without a cursor, or without room, stay unchanged.
export function spliceVoiceMeter(lines: string[], text: string): string[] {
	const row = lines.findIndex((line) => line.includes(CURSOR_MARKER));
	if (row < 0) return lines;
	const [before, after = ""] = lines[row]!.split(CURSOR_MARKER, 2);
	const rest = after.replace(FAKE_CURSOR, "");
	const restWidth = visibleWidth(rest);
	if (restWidth < 4) return lines;
	const meter = visibleWidth(text) > restWidth ? `${sliceByColumn(text, 0, restWidth)}\x1b[0m` : text;
	const used = visibleWidth(meter);
	return lines.map((line, index) => (index === row ? before + meter + CURSOR_MARKER + sliceByColumn(rest, used, restWidth - used) : line));
}
