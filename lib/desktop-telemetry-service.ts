// Gentle Desktop telemetry-consent bridge: answers `get_telemetry` and
// `set_telemetry` by running `gentle-ai telemetry ...` and projecting the
// result with `lib/desktop-rpc-telemetry.ts`.
//
// Constraints (Gentleman-Programming/gentle-shell#3586):
// - Reads use `telemetry policy --json` only, never `status` (it creates the
//   state file as a side effect).
// - `set_telemetry` runs `enable`/`disable --json`, discards that output (it
//   carries `install_id` and `endpoint`), then re-reads the policy.
// - The first-run notice and `notice_shown` stay owned by gentle-ai: nothing
//   here marks the notice as shown.
// - Real failures are typed errors; a policy is never fabricated.

import type { DesktopRpcOutcome } from "./desktop-rpc.ts";
import {
	decodeTelemetryPolicy,
	parseGetTelemetryParams,
	parseSetTelemetryParams,
	TELEMETRY_BINARY_MISSING,
	TELEMETRY_COMMAND_FAILED,
	TELEMETRY_OUTPUT_INVALID,
	TELEMETRY_POLICY_UNSUPPORTED,
	TELEMETRY_RPC_TIMEOUT_MS,
	TELEMETRY_TIMEOUT,
} from "./desktop-rpc-telemetry.ts";
import { DesktopTelemetryWatcher, type DesktopTelemetryEmit, type DesktopTelemetryWatchOptions } from "./desktop-telemetry-watcher.ts";
import { resolveGentleAiBinary } from "./gentle-ai-binary.ts";
import { createNodeExecFileAdapter, type ExecFileAdapter, type ExecFileResult } from "./native-review-cli.ts";

type Failure = { code: string; message: string };
type Step = { ok: true; stdout: string } | { ok: false; error: Failure };

const MAX_BUFFER_BYTES = 1024 * 1024;
/** v2.7.0 (telemetry group, no policy): `Error: unknown telemetry command "policy"`. */
const UNKNOWN_POLICY = /unknown telemetry (?:sub)?command "?policy"?/i;
/** v2.6.0 (before the telemetry group): `Error: unknown command "telemetry" — run 'gentle-ai help' ...`. Anchored on `telemetry`; any other unknown command is unrelated. */
const UNKNOWN_TELEMETRY_GROUP = /unknown command "telemetry"/i;

export interface DesktopTelemetryBridgeOptions {
	/** Test seam; production resolves the pinned gentle-ai binary. */
	resolveBinary?: () => string;
	/** Test seam; production runs the real process. */
	exec?: ExecFileAdapter;
	cwd?: () => string;
	/** Test seams for `telemetry_changed`; production watches gentle-ai's real state directory. */
	watch?: DesktopTelemetryWatchOptions;
}

export class DesktopTelemetryBridge {
	private readonly resolveBinary: () => string;
	private readonly exec: ExecFileAdapter;
	private readonly cwd: () => string;
	private readonly watcher: DesktopTelemetryWatcher;
	/** `set_telemetry` runs one write at a time: an overlapping call waits instead of interleaving. */
	private writes: Promise<unknown> = Promise.resolve();

	constructor(options: DesktopTelemetryBridgeOptions = {}) {
		this.resolveBinary = options.resolveBinary ?? resolveGentleAiBinary;
		this.exec = options.exec ?? createNodeExecFileAdapter();
		this.cwd = options.cwd ?? (() => process.cwd());
		this.watcher = new DesktopTelemetryWatcher(options.watch);
	}

	/** Whether `telemetry_changed` is backed by an open watcher. */
	get wired(): boolean {
		return this.watcher.wired;
	}

	/** Starts the debounced state-directory watcher; best effort, never throws. */
	wire(emit: DesktopTelemetryEmit): void {
		this.watcher.start(() => this.readPolicy(), emit);
	}

	/** Session start/shutdown: tears the watcher down. */
	reset(): void {
		this.watcher.stop();
	}

	async handle(method: string, params: Record<string, unknown>): Promise<DesktopRpcOutcome | undefined> {
		if (method === "get_telemetry") {
			const invalid = parseGetTelemetryParams(params);
			if (invalid) return { ok: false, error: invalid.error };
			const lifetime = this.watcher.lifetime;
			return this.observed(await this.readPolicy(), lifetime);
		}
		if (method === "set_telemetry") {
			// Parse first: a malformed request never runs gentle-ai.
			const request = parseSetTelemetryParams(params);
			if ("error" in request) return { ok: false, error: request.error };
			// Its own file change is not an external one: the answer is the baseline.
			const lifetime = this.watcher.lifetime;
			return this.serializeWrite(() => this.watcher.own(async () => {
				const written = await this.run([request.enabled ? "enable" : "disable", "--json"]);
				// The output carries install_id and endpoint: only success matters.
				if (written.ok === false) return { ok: false, error: written.error };
				return this.observed(await this.readPolicy(), lifetime);
			}));
		}
		return undefined;
	}

	/** Queues one write behind the previous one, whether it answered or failed. */
	private serializeWrite<T>(task: () => Promise<T>): Promise<T> {
		const queued = this.writes.then(task, task);
		this.writes = queued.catch(() => undefined);
		return queued;
	}

	/** The caller always gets its answer; only a result from the current session lifetime moves the baseline. */
	private observed(outcome: DesktopRpcOutcome, lifetime: number): DesktopRpcOutcome {
		this.watcher.observe(outcome, lifetime);
		return outcome;
	}

	private async readPolicy(): Promise<DesktopRpcOutcome> {
		const read = await this.run(["policy", "--json"]);
		if (read.ok === false) return { ok: false, error: read.error };
		const policy = decodeTelemetryPolicy(read.stdout);
		if (policy === undefined) return { ok: false, error: TELEMETRY_OUTPUT_INVALID };
		return { ok: true, data: policy };
	}

	private async run(args: readonly string[]): Promise<Step> {
		let file: string;
		try {
			file = this.resolveBinary();
		} catch {
			return { ok: false, error: TELEMETRY_BINARY_MISSING };
		}
		let result: ExecFileResult;
		try {
			result = await this.exec({
				file,
				arguments: ["telemetry", ...args],
				cwd: this.cwd(),
				timeoutMs: TELEMETRY_RPC_TIMEOUT_MS,
				maxBufferBytes: MAX_BUFFER_BYTES,
			});
		} catch (error) {
			const code = (error as { code?: unknown } | null)?.code;
			return { ok: false, error: code === "ENOENT" ? TELEMETRY_BINARY_MISSING : TELEMETRY_COMMAND_FAILED };
		}
		if (result.timedOut) return { ok: false, error: TELEMETRY_TIMEOUT };
		if (result.outputLimitExceeded) return { ok: false, error: TELEMETRY_OUTPUT_INVALID };
		if (result.exitCode !== 0) {
			const output = `${result.stderr}\n${result.stdout}`;
			if (UNKNOWN_TELEMETRY_GROUP.test(output) || (args[0] === "policy" && UNKNOWN_POLICY.test(output))) return { ok: false, error: TELEMETRY_POLICY_UNSUPPORTED };
			return { ok: false, error: TELEMETRY_COMMAND_FAILED };
		}
		return { ok: true, stdout: result.stdout };
	}
}
