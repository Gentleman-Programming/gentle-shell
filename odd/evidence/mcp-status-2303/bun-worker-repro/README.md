# Standalone Bun worker termination reproducer

Diagnostic only: this is not a passing test, a fix or a replacement for the failed lifetime self-check. It uses plain `node:worker_threads`, with no codemode or MCP code.

## Method

`repro.mjs` starts one worker, waits for `started`, then after 100 ms calls `worker.terminate()` without awaiting it and calls `worker.unref()` — the same order used by codemode's `host.ts` stop path. A main-process `exit` handler writes a marker file. `harness.mjs` ran each runtime/variant **once** with `execFile` (20,000 ms deadline, default SIGTERM), sampling per-thread CPU from `/proc/<pid>/task/*/stat` every 250 ms.

Variants: `idle` (message listener only), `js-loop` (`for (;;) {}`) and `wasm-spin` (`(module (func (export "spin") (loop (br 0))))`).

Environment: retained isolated container `pi-2303-clean-4rcaia`, Node 22.23.4, Bun 1.3.13, Linux arm64. The codemode source index (2,950 files) was unchanged before and after.

## Results

| Runtime | Variant | Outcome | Wall time | Main exit handler |
|---|---|---|---:|---|
| Node | idle | exit 0 | 171 ms | ran (142 ms) |
| Bun | idle | exit 0 | 268 ms | **did not run** |
| Node | js-loop | exit 0 | 179 ms | ran (153 ms) |
| Bun | js-loop | exit 0 | 133 ms | **did not run** |
| Node | wasm-spin | exit 0 | 151 ms | ran (118 ms) |
| Bun | wasm-spin | **killed by SIGTERM at the deadline** | 20,009 ms | **did not run** |

In Bun `wasm-spin`, termination was requested at 116 ms, but no `worker-exit` followed. At the last sample (19,817 ms), the thread named `Worker` was runnable (`R`) with 19,580 ms of CPU. The process stayed alive despite `unref()` until `execFile` killed it (`killed: true`, signal SIGTERM). Bun's idle and JavaScript-loop workers terminated within ~4 ms of the request.

## Observed Bun 1.3.13 behaviors

1. `worker.terminate()` did not interrupt a worker executing a WebAssembly loop; Node's did.
2. While that worker kept running, `worker.unref()` did not let the main process exit.
3. The main-process `process.on('exit')` handler never ran in any of the three Bun runs, including clean exits.

## Relation to the codemode failures

Codemode runs its expensive `indexOf` inside a QuickJS WebAssembly worker. Behaviors 1–2 explain why Bun reports the cancelled result promptly but exits only after the WebAssembly computation finishes (observed ≈8 s, 17.9 s and 19.0 s). A run exceeding 20 s would produce exactly the earlier `execFile` rejection, `Command failed` at ≈20,023 ms. That earlier run did not retain its signal, so this is a strongly consistent explanation, not proof of that specific run. Behavior 3 explains why the original fixture's exit-hook JSON line was always missing on Bun.

Only one run per condition was made, and only Bun 1.3.13 was tested. Behavior 3 was observed only with a worker present; no worker-free control was run. The local codemode README cites the lifetime caveat for Bun 1.4.0; whether newer releases change these behaviors is untested.

## Files

`repro.mjs`, `repro-worker.mjs` and `harness.mjs` are the exact executed sources. `results.json.gz` is the complete raw output, including all thread samples.
