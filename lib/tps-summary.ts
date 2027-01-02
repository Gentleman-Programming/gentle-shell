/**
 * The end-of-run TPS line: the token and latency summary the TPS extension
 * notifies, ending with the local date and time the run finished.
 */

export interface TpsSummary {
	tokensPerSecond: number;
	output: number;
	input: number;
	cacheRead: number;
	cacheWrite: number;
	totalTokens: number;
	elapsedSeconds: number;
	finishedAtMs: number;
}

const twoDigits = (value: number) => String(value).padStart(2, "0");

/** Local calendar date and 24-hour clock, `YYYY-MM-DD HH:MM`. */
export function formatFinishedAt(finishedAtMs: number): string {
	const at = new Date(finishedAtMs);
	return `${at.getFullYear()}-${twoDigits(at.getMonth() + 1)}-${twoDigits(at.getDate())} ${twoDigits(at.getHours())}:${twoDigits(at.getMinutes())}`;
}

export function formatTpsSummary(summary: TpsSummary): string {
	return `TPS ${summary.tokensPerSecond.toFixed(1)} tok/s. out ${summary.output.toLocaleString()}, in ${summary.input.toLocaleString()}, cache r/w ${summary.cacheRead.toLocaleString()}/${summary.cacheWrite.toLocaleString()}, total ${summary.totalTokens.toLocaleString()}, ${summary.elapsedSeconds.toFixed(1)}s · ${formatFinishedAt(summary.finishedAtMs)}`;
}
