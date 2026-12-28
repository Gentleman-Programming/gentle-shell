// A foreground `bash` the user can move to the background.
//
// Pi's own definition runs every call; only its shell operations are wrapped,
// so output, truncation, rendering and errors stay Pi's. A release ends the
// call and hands the live process to the jobs registry: nothing is restarted.

import { AsyncLocalStorage } from "node:async_hooks";
import type { ChildProcess } from "node:child_process";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { createReadStream } from "node:fs";
import { constants } from "node:os";
import { createBashToolDefinition, createLocalBashOperations, DEFAULT_MAX_BYTES, type BashOperations, type BashToolDetails, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { JobRecord, JobStartRequest } from "./background-jobs.ts";
import { jobDetails, movedToBackgroundText } from "./background-jobs-tools.ts";

/** Node announces every new child process here, synchronously, in the spawner's async context. */
const CHILD_PROCESS_CHANNEL = "child_process";
/** Tells whose child was spawned. One for the process: without AsyncContextFrame (Node 22) each one used stays enabled. */
const spawner = new AsyncLocalStorage<object>();
/** The longest delay a timer takes; Pi rejects a longer timeout. */
const MAX_TIMEOUT_SECONDS = 2_147_483_647 / 1000;
/** Pi's id for a call another tool made, such as codemode: `<parent id>/<n>`. */
const NESTED_CALL_ID = /\/\d+$/;

const reasonOf = (error: unknown) => error instanceof Error ? error.message : String(error);

export interface ReleasableBashOptions {
	/** The effective settings Pi's own bash uses. */
	shellPath?: string;
	commandPrefix?: string;
	now(): number;
	/** Tracks a running call until the returned function is called. `release` returns false when the call has ended, and the reason when its command cannot become a job. */
	track(ctx: ExtensionContext, release: () => boolean | { refused: string }): () => void;
	/** Registers the running command as a job; throws when it cannot. */
	startJob(ctx: ExtensionContext, request: Omit<JobStartRequest, "ownerSessionId">): JobRecord;
	/** Whether the session has job_stop. */
	canStopJobs(): boolean;
}

export function createReleasableBash(cwd: string, options: ReleasableBashOptions) {
	const { shellPath, commandPrefix } = options;
	const native = createBashToolDefinition(cwd, { shellPath, commandPrefix });
	const local = createLocalBashOperations({ shellPath });

	const execute: typeof native.execute = async (id, params, signal, onUpdate, ctx) => {
		if (NESTED_CALL_ID.test(id)) return native.execute(id, params, signal, onUpdate, ctx);
		let moved: { job: JobRecord; kept: Buffer[] | undefined; drain(fullOutputPath: string | undefined, shown: string, missing: unknown): Promise<void> } | undefined;
		let untrack: (() => void) | undefined;
		let shellExit: string | undefined;

		const exec: BashOperations["exec"] = (command, directory, { onData, signal: turn, timeout, env }) => new Promise((resolve, reject) => {
			const startedAt = options.now();
			const own = new AbortController();
			const follow = () => own.abort();
			if (turn?.aborted) follow();
			else turn?.addEventListener("abort", follow, { once: true });

			// Pi drops its own copy of the output into a file past this size.
			let kept: Buffer[] | undefined = [];
			let keptBytes = 0;
			let sink = (data: Buffer) => {
				keptBytes += data.length;
				if (keptBytes > DEFAULT_MAX_BYTES) kept = undefined;
				kept?.push(data);
				onData(data);
			};

			// Pi's timer cannot be cancelled, so a valid timeout is kept here, from the
			// spawn on as Pi does; a shell that cannot start fails at once. The shell's own
			// exit is noted because Pi reports it when only background processes were left
			// at the deadline.
			const timed = timeout !== undefined && timeout > 0 && timeout <= MAX_TIMEOUT_SECONDS;
			let timer: ReturnType<typeof setTimeout> | undefined;
			let timedOut = false;
			let exited: string | undefined;
			const arm = () => {
				if (moved || own.signal.aborted) return;
				timer = setTimeout(() => {
					timedOut = true;
					shellExit = exited;
					own.abort();
				}, timeout * 1000);
			};
			const onSpawn = (message: unknown) => {
				if (spawner.getStore() !== own) return;
				unsubscribe(CHILD_PROCESS_CHANNEL, onSpawn);
				const { process: child } = message as { process: ChildProcess };
				let spawnedAt = performance.now();
				child.once("spawn", () => { spawnedAt = performance.now(); arm(); });
				child.once("exit", (code, killed) => {
					const seconds = Math.round((performance.now() - spawnedAt) / 100) / 10;
					exited = `. The shell exited with code ${code ?? 128 + (killed ? constants.signals[killed] : 0)} after ${seconds} seconds, but background processes it started kept writing output until the timeout.`;
				});
			};
			if (timed) subscribe(CHILD_PROCESS_CHANNEL, onSpawn);

			let settled = false;
			const settle = () => {
				settled = true;
				clearTimeout(timer);
				unsubscribe(CHILD_PROCESS_CHANNEL, onSpawn);
				turn?.removeEventListener("abort", follow);
			};
			const run = spawner.run(own, () => local.exec(command, directory, { onData: (data) => sink(data), signal: own.signal, timeout: timed ? undefined : timeout, env }));
			run.then(
				(result) => { settle(); resolve(result); },
				(error: unknown) => {
					settle();
					if (timedOut && !turn?.aborted) return reject(new Error(`timeout:${timeout}`));
					shellExit = undefined; // It explains a timeout only, not the abort of a call still ending after one.
					reject(error);
				},
			);

			untrack = options.track(ctx, () => {
				// An exit, abort or timeout that came first owns the result.
				if (moved || settled || own.signal.aborted) return false;
				let write!: (data: Buffer) => void;
				let drained!: () => void;
				const logged = new Promise<void>((done) => { drained = done; });
				let job: JobRecord;
				try {
					job = options.startJob(ctx, { command: params.command, cwd: directory, adopt: { startedAt, exec: (jobOptions) => {
						write = jobOptions.onData;
						jobOptions.signal.addEventListener("abort", () => own.abort(), { once: true });
						return logged.then(() => run);
					} } });
				} catch (error) { return { refused: reasonOf(error) }; }
				clearTimeout(timer);
				turn?.removeEventListener("abort", follow);
				const later: Buffer[] = [];
				sink = (data) => { later.push(data); };
				moved = { job, kept, drain: async (fullOutputPath, shown, missing) => {
					try {
						for await (const data of kept ?? (fullOutputPath ? createReadStream(fullOutputPath) : [Buffer.from(shown)])) write(data as Buffer);
						if (missing) throw missing;
					} catch (error) {
						job.logIncomplete ??= reasonOf(error);
						write(Buffer.from(`\n[Output from before the move is missing here: ${reasonOf(error)}]\n`));
					}
					for (const data of later) write(data);
					sink = write;
					drained();
				} };
				// Ends Pi's call, which closes its output file; its result is replaced below.
				resolve({ exitCode: 0 });
				return true;
			});
		});

		let result: Awaited<ReturnType<typeof native.execute>> | undefined;
		let failure: unknown;
		try {
			result = await createBashToolDefinition(cwd, { operations: { exec }, commandPrefix }).execute(id, params, signal, onUpdate, ctx);
		} catch (error) {
			if (!moved) throw shellExit && error instanceof Error ? new Error(error.message + shellExit) : error;
			// Pi reads its own copy of a long output once the call ends, which can fail too.
			failure = error;
		} finally {
			untrack?.();
		}
		if (!moved) return result!;
		const shown = result?.content[0];
		const fullOutputPath = result?.details?.fullOutputPath;
		// Without a file, what Pi shows is everything unless Pi cut it.
		const missing = moved.kept ? undefined : failure ?? (result?.details?.truncation && !fullOutputPath ? new Error("only the end could be kept") : undefined);
		if (missing) moved.job.logIncomplete ??= reasonOf(missing);
		void moved.drain(fullOutputPath, shown?.type === "text" ? shown.text : "", missing);
		return { content: [{ type: "text", text: movedToBackgroundText(moved.job, options.canStopJobs()) }], details: jobDetails(moved.job) as BashToolDetails };
	};
	return { ...native, execute };
}
