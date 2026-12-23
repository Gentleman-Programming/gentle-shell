import { createHash } from "node:crypto";

const MAX_PERIOD = 4;
// Allow short retries and unchanged polls before treating a cycle as a runaway.
const REPETITIONS = 8;
const FAST_CYCLE_SECONDS = 10;
export const NO_PROGRESS_MINUTES = 15;

// Frame strings by UTF-16 length and hash in chunks, so neither large outputs
// nor lone surrogates require a second, escaped copy of the RPC message.
function fingerprint(...fields: unknown[]): string | undefined {
	const hash = createHash("sha256");
	function visit(value: unknown): void {
		if (typeof value === "string") {
			hash.update(`s${value.length}:`);
			for (let i = 0; i < value.length; i += 16384) hash.update(value.slice(i, i + 16384), "utf16le");
		} else if (Array.isArray(value)) {
			hash.update("[");
			value.forEach(visit);
			hash.update("]");
		} else if (value !== null && typeof value === "object") {
			hash.update("{");
			for (const key of Object.keys(value).sort()) {
				visit(key);
				visit((value as Record<string, unknown>)[key]);
			}
			hash.update("}");
		} else {
			hash.update(String(value) + ";");
		}
	}
	try {
		visit(fields);
		return hash.digest("hex");
	} catch {
		// Excessive nesting cannot establish a match.
		return undefined;
	}
}

/** Task-local history survives child context compaction, not child replacement. */
export class AgentToolCycles {
	// Reuse the runner's in-flight lifetime; never retain arguments or results.
	private readonly inputs = new WeakMap<object, string>();
	private readonly history: { call: string; at: number }[] = [];
	// A matching run can outlive the bounded fingerprint window.
	private readonly since = new Map<number, number>();

	start(tool: object, name: string, args: Record<string, unknown>): void {
		const input = fingerprint(name, args);
		if (input) this.inputs.set(tool, input);
	}

	complete(tool: object | undefined, result: unknown, isError: boolean, now: number): string | undefined {
		const input = tool && this.inputs.get(tool);
		const call = input && result !== undefined ? fingerprint(input, result, isError) : undefined;
		if (!call) {
			this.history.length = 0;
			this.since.clear();
			return;
		}

		const history = this.history;
		history.push({ call, at: now });
		if (history.length > MAX_PERIOD * REPETITIONS) history.shift();
		for (let period = 1; period <= MAX_PERIOD; period++) {
			const start = history.length - period * REPETITIONS;
			if (start < 0) break;
			if (!this.matchesPeriod(start, period)) {
				this.since.delete(period);
				continue;
			}
			const since = this.since.get(period) ?? history[start]!.at;
			this.since.set(period, since);
			// Compare corresponding cycle ends, not individual calls within a cycle.
			const firstEnd = history[start + period - 1]!.at;
			if (now - firstEnd < (REPETITIONS - 1) * FAST_CYCLE_SECONDS * 1_000) {
				return `Stopped a rapid tool-call loop (period ${period}): no progress across ${REPETITIONS} identical cycles averaging under ${FAST_CYCLE_SECONDS} s apart.`;
			}
			if (now - since >= NO_PROGRESS_MINUTES * 60_000) {
				return `Stopped repetitive tool polling (period ${period}): no progress for at least ${NO_PROGRESS_MINUTES} min (unchanged tool inputs and results).`;
			}
		}
		return undefined;
	}

	private matchesPeriod(start: number, period: number): boolean {
		for (let i = start + period; i < this.history.length; i++) {
			if (this.history[i]!.call !== this.history[i - period]!.call) return false;
		}
		return true;
	}
}
