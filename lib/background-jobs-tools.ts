// Model-facing surface of background jobs: the `bash_background`, `job_stop`,
// and `job_list` tools, the exit notice text, and its transcript card.
// Delivery of the notice belongs to the caller (Gentle Agents' parent
// delivery router), so this module never sends messages itself.

import { keyHint, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { BASH_BACKGROUND_TOOL, MAX_RUNNING_JOBS, MONITOR_TOOL, waitForJobStop, type JobRecord, type JobRegistry } from "./background-jobs.ts";
import { MONITOR_BATCH_MS, MONITOR_FLOOD_LINES, MONITOR_FLOOD_WINDOW_MS, MONITOR_LINES_PER_NOTICE, MONITOR_MAX_TIMEOUT_SECONDS, type MonitorBatch, type MonitorController, type MonitorStopReason } from "./background-monitor.ts";
import { CARD_TONE, cachedCard, renderCard } from "./shell-card.ts";
import { sanitizeTerminalText } from "./terminal-theme.ts";

export const JOB_NOTICE_TYPE = "gentle-jobs.notice";
export const JOB_GLYPH = "⧗";

export function formatJobDuration(ms: number): string {
	const seconds = Math.max(0, Math.round(ms / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
	return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

const quoted = (job: JobRecord) => `${job.id} ("${job.label}")`;
const noun = (job: JobRecord) => (job.kind === "monitor" ? "Monitor" : "Background job");
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
const JOB_WAIT_TEXT = "Continue independent in-scope work now; end the turn to wait only when none remains.";

/** Model-facing result of a foreground `bash` the user moved to the background. */
export function movedToBackgroundText(job: JobRecord, canStop: boolean): string {
	const output = job.logIncomplete === undefined ? "including everything printed so far" : `without part of what was printed before the move (${job.logIncomplete})`;
	return `The user moved this command to the background. It has not finished: it keeps running in the background as ${job.id}, and its timeout no longer applies.\nOutput, ${output}: ${job.outputPath}\nIts exit notice is pushed automatically, once. Do not run the command again. ${JOB_WAIT_TEXT} Resume dependent work on the exit notice.${canStop ? " Stop it with job_stop." : ""}`;
}

/** What changed on the registry, so a listener can ignore a no-op stop. */
export type BackgroundJobsChange =
	| { kind: "start"; job: JobRecord }
	| { kind: "stop"; job: JobRecord; changed: boolean };

/** One-line outcome, shared by the notice, the list, and the jobs view. */
export function jobOutcome(job: JobRecord): string {
	if (job.status === "running") return "running";
	if (job.status === "stopped") return "stopped";
	if (job.status === "failed") return `could not run: ${job.error ?? "unknown error"}`;
	return job.exitCode === null || job.exitCode === undefined ? "exited without an exit code" : `exited with code ${job.exitCode}`;
}

/** Model-facing exit notice: everything needed to act without polling. */
export function jobNoticeText(job: JobRecord): string {
	const duration = job.endedAt === undefined ? "" : ` after ${formatJobDuration(job.endedAt - job.startedAt)}`;
	// Only a human stops a job without the agent knowing (job_stop sends no notice).
	const outcome = job.status === "stopped" ? "was stopped by the user" : jobOutcome(job);
	const events = job.kind === "monitor" ? `, ${plural(job.events ?? 0, "event")}` : "";
	const lines = [`${noun(job)} ${quoted(job)} ${outcome}${duration}${events}.`, `Command: ${job.command}`];
	if (job.tail.length > 0) lines.push("Last output:", ...job.tail);
	else lines.push("No output.");
	lines.push(`${job.logIncomplete === undefined ? "Full output" : `Incomplete output (${job.logIncomplete})`}: ${job.outputPath} (read it with the read tool if you need more).`);
	const failed = job.status === "failed" || (job.status === "exited" && job.exitCode !== 0);
	// A human stop is an explicit limit on this job, never an obstacle to work around.
	lines.push(job.status === "stopped"
		? "The user stopped this job: that is an explicit limit on it. Do not restart it; continue only independent authorized work."
		: failed
			? "This failure is an obstacle, not the end of the task: read the result, diagnose the cause, and continue the authorized work that depended on this job."
			: "This result does not end the task: read it and continue the authorized work that depended on this job.");
	return lines.join("\n");
}

/** Model-facing notice for one batch of monitor lines. */
export function monitorEventsText(job: JobRecord, batch: MonitorBatch): string {
	const lines = [`Monitor ${quoted(job)} reported ${plural(batch.lines.length, "new line")}:`, ...batch.lines];
	if (batch.omitted > 0) lines.push(`(${plural(batch.omitted, "more line")} not shown; full output in ${job.outputPath})`);
	return lines.join("\n");
}

/** Model-facing notice for a monitor the harness stopped. */
export function monitorStoppedText(job: JobRecord, reason: MonitorStopReason): string {
	const events = plural(job.events ?? 0, "event");
	const output = `Full output: ${job.outputPath}`;
	if (reason === "timeout") {
		const limit = job.timeoutSeconds === undefined ? "its timeout" : `its ${job.timeoutSeconds}s timeout`;
		return `Monitor ${quoted(job)} reached ${limit} after ${events} and ended. This is the limit you set with timeout_seconds, not a failure or a user stop. Start a new monitor only if watching is still needed for authorized work and other limits allow it.\n${output}`;
	}
	return `Monitor ${quoted(job)} was stopped: it printed more than ${MONITOR_FLOOD_LINES} lines within ${MONITOR_FLOOD_WINDOW_MS / 1000}s (${events}). Narrow the command's filter before watching it again.\n${output}`;
}

function listLine(job: JobRecord, now: number, stopping: boolean): string {
	const ended = job.endedAt ?? now;
	const status = `${job.kind === "monitor" ? "monitor " : ""}${stopping ? "stopping" : job.status === "exited" ? `exited ${job.exitCode ?? "?"}` : job.status}`;
	return `${job.id} · ${status} · ${job.label} · ${formatJobDuration(ended - job.startedAt)} · ${job.outputPath}${job.logIncomplete === undefined ? "" : ` (incomplete: ${job.logIncomplete})`}`;
}

type ToolText = { content: Array<{ type: "text"; text: string }>; details: Record<string, unknown> };
const text = (value: string, details: Record<string, unknown> = {}): ToolText => ({ content: [{ type: "text", text: value }], details });
export const jobDetails = (job: JobRecord, event?: "events" | MonitorStopReason) => ({ gentleJobs: { jobId: job.id, kind: job.kind, label: job.label, status: job.status, exitCode: job.exitCode ?? null, outputPath: job.outputPath, ...(event ? { event } : {}) } });

export interface BackgroundJobToolsOptions {
	registry: JobRegistry;
	/** The session the tool call runs in; jobs belong to it. */
	sessionId(ctx: ExtensionContext): string;
	now(): number;
	/** Called after a job starts or stops, so views can refresh. */
	onChange?(change: BackgroundJobsChange): void;
	/** Starts and stops monitors; without it the monitor tool is not offered. */
	monitors?: MonitorController;
}

export function registerBackgroundJobTools(pi: ExtensionAPI, options: BackgroundJobToolsOptions): void {
	const { registry } = options;
	const owned = (ctx: ExtensionContext, id: string) => {
		const job = registry.get(id);
		return job && job.ownerSessionId === options.sessionId(ctx) ? job : undefined;
	};

	pi.registerTool({
		name: BASH_BACKGROUND_TOOL,
		label: "Bash (background)",
		description: [
			"Run a shell command in background; return a job id at once. One automatic exit notice gives the exit code, tail and log path. Do not poll, sleep, or delegate a subagent to wait.",
			"Use synchronous bash for local, finite, deterministic checks likely to finish within 30s (explicit timeout <= 30s, inclusive). Use bash_background for longer or unknown duration, external waits, CI, builds, servers, deploys, and long tests. Report synchronous timeouts as failures. Read output and diagnose the cause. Rerun with a fix within explicit limits, never the same timed-out invocation. If duration is the cause, say so; the same command may run in background. Preserve RED/GREEN and public-check exit codes, stdout, and stderr; do not defer or batch Engram bugfix saves and session summaries or bypass RDD. Guidance, not a performance guarantee.",
			"Put the wait condition in the command so exit notifies, e.g. `gh run watch <run-id> --exit-status` or `until curl -sf localhost:3000/health; do sleep 1; done`.",
			`Read the log with read. Stop with job_stop; list with job_list. Max ${MAX_RUNNING_JOBS} running jobs.`,
		].join(" "),
		parameters: {
			type: "object",
			additionalProperties: false,
			required: ["command"],
			properties: {
				command: { type: "string", description: "Shell command to run in the background, in the session working directory." },
				label: { type: "string", maxLength: 80, description: "Short human-readable label, e.g. 'CI for PR 1834'." },
			},
		} as never,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const input = params as { command?: unknown; label?: unknown };
			if (typeof input.command !== "string" || !input.command.trim()) throw new Error("bash_background requires a non-empty command");
			const job = registry.start({ command: input.command, cwd: ctx.cwd, ownerSessionId: options.sessionId(ctx), label: typeof input.label === "string" ? input.label : undefined });
			options.onChange?.({ kind: "start", job });
			return text(
				`Started background job ${quoted(job)}.\nOutput: ${job.outputPath}\nYou will be notified once when it exits. ${JOB_WAIT_TEXT} Resume dependent work on the exit notice. Stop it with job_stop.`,
				jobDetails(job),
			);
		},
	});

	const monitors = options.monitors;
	if (monitors) pi.registerTool({
		name: MONITOR_TOOL,
		label: "Monitor",
		description: [
			"Run a command in the background and receive each output line as an event while it runs, without waiting for it to exit. Do not poll or sleep between events.",
			"Use it to react as things happen: `tail -f app.log | grep --line-buffered ERROR`, or a loop that prints each CI check as it finishes. For a single result when a command ends, use bash_background instead.",
			`Lines within ${MONITOR_BATCH_MS} ms arrive as one notice of at most ${MONITOR_LINES_PER_NOTICE} lines. timeout_seconds is mandatory (1-${MONITOR_MAX_TIMEOUT_SECONDS}); the monitor is stopped when it expires, and also when it prints more than ${MONITOR_FLOOD_LINES} lines within ${MONITOR_FLOOD_WINDOW_MS / 1000}s, so filter the command's output.`,
			"Stop it with job_stop; list it with job_list.",
		].join(" "),
		parameters: {
			type: "object",
			additionalProperties: false,
			required: ["command", "timeout_seconds"],
			properties: {
				command: { type: "string", description: "Shell command whose output lines are events, run in the session working directory." },
				timeout_seconds: { type: "integer", minimum: 1, maximum: MONITOR_MAX_TIMEOUT_SECONDS, description: "Mandatory: stop the monitor after this many seconds." },
				label: { type: "string", maxLength: 80, description: "Short human-readable label, e.g. 'CI checks for PR 1842'." },
			},
		} as never,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const input = params as { command?: unknown; label?: unknown; timeout_seconds?: unknown };
			if (typeof input.command !== "string" || !input.command.trim()) throw new Error("monitor requires a non-empty command");
			const timeoutSeconds = typeof input.timeout_seconds === "number" ? input.timeout_seconds : Number.NaN;
			const job = monitors.start({ command: input.command, cwd: ctx.cwd, ownerSessionId: options.sessionId(ctx), label: typeof input.label === "string" ? input.label : undefined, timeoutSeconds });
			options.onChange?.({ kind: "start", job });
			return text(
				`Started monitor ${quoted(job)} for up to ${timeoutSeconds}s.\nOutput: ${job.outputPath}\nEach new output line reaches you as an event. ${JOB_WAIT_TEXT} Resume work on relevant events or the exit notice. Stop it with job_stop.`,
				jobDetails(job),
			);
		},
	});

	pi.registerTool({
		name: "job_stop",
		label: "Stop background job",
		description: "Request cancellation of this session's background job or monitor. Wait briefly for its shell runner to end; this does not verify descendant termination. A stopped job sends no exit notice.",
		parameters: { type: "object", additionalProperties: false, required: ["job_id"], properties: { job_id: { type: "string" } } } as never,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const id = (params as { job_id?: unknown }).job_id;
			const job = typeof id === "string" ? owned(ctx, id) : undefined;
			if (!job) throw new Error(`No background job ${String(id)} in this session. Use job_list to see this session's jobs.`);
			const stopping = registry.isStopping(job.id);
			if (job.status !== "running" && !stopping) {
				options.onChange?.({ kind: "stop", job, changed: false });
				const caveat = job.status === "stopped" ? " Process-tree termination is unconfirmed." : "";
				return text(`${quoted(job)} was already ${jobOutcome(job)}.${caveat}`, jobDetails(job));
			}
			options.monitors?.cancel(job.id);
			const run = registry.requestStop(job.id);
			if (run) {
				// Report the real settlement even if it happens after our deadline.
				await waitForJobStop(run.then(() => {
					if (!stopping) options.onChange?.({ kind: "stop", job, changed: true });
				}));
			}
			const details = jobDetails(job);
			if (registry.isStopping(job.id)) {
				return text(`Stop requested for ${quoted(job)}; the runner has not ended.`, { gentleJobs: { ...details.gentleJobs, status: "stopping" } });
			}
			return text(`Stop requested for ${quoted(job)}. The shell runner ended; process-tree termination is unconfirmed.`, details);
		},
	});

	pi.registerTool({
		name: "job_list",
		label: "List background jobs",
		description: "List this session's background jobs with status, label, elapsed time, and output file.",
		parameters: { type: "object", additionalProperties: false, properties: {} } as never,
		async execute(_id, _params, _signal, _onUpdate, ctx) {
			const jobs = registry.list(options.sessionId(ctx));
			if (jobs.length === 0) return text("No background jobs in this session.");
			const now = options.now();
			return text(jobs.map((job) => listLine(job, now, registry.isStopping(job.id))).join("\n"), { gentleJobs: { count: jobs.length } });
		},
	});

	pi.registerMessageRenderer(JOB_NOTICE_TYPE, (message, renderOptions, theme) => {
		const details = (message.details as { gentleJobs?: { label?: string; status?: string; exitCode?: number | null; kind?: string; event?: string } } | undefined)?.gentleJobs;
		const content = typeof message.content === "string" ? message.content : message.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
		const lines = sanitizeTerminalText(content).split("\n");
		const tone = details?.event === "events" ? CARD_TONE.INFO
			: details?.status === "exited" && details.exitCode === 0 ? CARD_TONE.SUCCESS : CARD_TONE.ERROR;
		const expanded = renderOptions.expanded;
		const card = { title: details?.kind === "monitor" ? "Monitor" : "Background job", subtitle: details?.label, body: lines, tone, glyph: JOB_GLYPH };
		return cachedCard((width) => {
			const action = expanded ? "collapse" : "expand";
			let hint: string;
			try { hint = keyHint("app.tools.expand", action); } catch { hint = action; }
			return renderCard(card, theme, width, { expanded, previewRows: 3, hint });
		});
	});
}
