import { CHILD_JOB_REPORT_LIMIT, childJobSummary, type ChildJobState } from "./agents-messaging.ts";

interface LocalJob {
	summary: string;
	phase: "running" | "exited" | "notice-delivered";
}

/** Child side. An exit is not consumed until its notice turn settles. */
export class ChildJobNotices {
	private readonly jobs = new Map<string, LocalJob>();

	start(id: string, command: string): void {
		this.jobs.set(id, { phase: "running", summary: childJobSummary(id, command) });
	}

	stop(id: string): void {
		this.jobs.delete(id);
	}

	exit(id: string): void {
		const job = this.jobs.get(id);
		if (job?.phase === "running") job.phase = "exited";
	}

	deliver(id: string): void {
		const job = this.jobs.get(id);
		if (job?.phase === "exited") job.phase = "notice-delivered";
	}

	settle(): void {
		for (const [id, job] of this.jobs) {
			if (job.phase === "notice-delivered") this.jobs.delete(id);
		}
	}

	get pending(): boolean {
		return this.jobs.size > 0;
	}

	summaries(): string[] {
		const summaries: string[] = [];
		for (const job of this.jobs.values()) {
			summaries.push(job.summary);
			if (summaries.length === CHILD_JOB_REPORT_LIMIT) break;
		}
		return summaries;
	}
}

type Phase = "idle" | "running" | "turn-only" | "awaiting-notice" | "consumed" | "lost";

/** Parent side. RPC proves a successful start even if no IPC snapshot arrives.
 * Only a matching settlement can publish a provisional result. */
export class ChildJobLifecycle {
	private phase: Phase = "idle";
	private report?: ChildJobState;
	private startedAfter?: number;
	private summaries?: string[];

	start(ordinal: number): void {
		this.startedAfter = ordinal;
		this.phase = "running";
	}

	observe(state: ChildJobState): void {
		// A failed disk write can leave a pending snapshot behind a live clear.
		// Conversely a delayed IPC frame must not overwrite a newer reservation.
		const latest = this.report?.generation;
		if (latest !== undefined && (state.generation ?? 0) <= latest) return;
		this.report = state;
		// A clear may arrive before its RPC settlement. Do not erase evidence yet.
		if (!state.running && !state.pending) return;
		this.summaries = state.jobs;
		if (state.running) this.phase = "running";
		else if (state.jobs) this.phase = "awaiting-notice";
		else this.phase = "turn-only";
	}

	settle(ordinal: number): boolean {
		const state = this.report;
		if (!state && this.startedAfter === undefined) return true;
		// A late clear from a fallback must not consume a newer RPC launch.
		if (this.startedAfter !== undefined && ordinal <= this.startedAfter) return false;
		const matches = state?.settled === undefined ? this.startedAfter === undefined : state.settled === ordinal;
		if (state && !state.running && !state.pending && matches) {
			this.phase = "consumed";
			this.summaries = undefined;
			return true;
		}
		// A delayed clear can require waiting even when only a turn was active.
		// Waiting is not evidence of a job: advance only confirmed work.
		if (this.phase === "running") this.phase = "awaiting-notice";
		return false;
	}

	terminate(): string[] | undefined {
		if (this.phase === "running" || this.phase === "awaiting-notice") this.phase = "lost";
		return this.phase === "lost" ? this.summaries ?? [] : undefined;
	}
}
