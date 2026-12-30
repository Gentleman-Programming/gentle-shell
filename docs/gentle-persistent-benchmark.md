# Gentle Persistent paired benchmark

From the repository root with its installed Pi SDK and Node 24.2+:

```sh
node --experimental-strip-types --test tests/gentle-persistent-bench.test.ts
node --experimental-strip-types scripts/maintainer/gentle-persistent-bench.mjs --offline 2
```

Offline sessions use scripted assistant streams and an in-memory credential store. They test wiring, not model quality. Only with authorization to spend the current Gentle Shell subscription, in its normal agent/config environment, run **one** live pair:

```sh
node --experimental-strip-types scripts/maintainer/gentle-persistent-bench.mjs --live 1
```

Use a decimal pair number 1–15. **Count each started arm, even failed ones, toward 30 live executions.** Keep an external ledger; never repeat a number or automatically retry. The CLI bounds a single invocation, not cumulative use across processes. Odd pairs run off first, even pairs on first. Each arm allows eight SDK model attempts, requests no retries, disables warming and compaction, and requests abort after 120 seconds of session work. A session is not a single provider request. Stop and investigate failures; do not replace missing observations.

The named profile `bench-medium-astra` must set its orchestrator to `openai-codex/gpt-6.3-astra`, medium. Its tier is applied by the Shell payload helper. Run the command above from an isolated Gentle Shell session. Before reading profiles or starting the runtime, the benchmark checks both agent resolvers against the launcher's isolated directory (normally `~/.gentle-shell/agent`) and the effective config against its sibling `~/.gentle-shell/gentle-ai`. Shared Pi defaults, mismatched overrides and homes without a dedicated launcher config are rejected. Pi manages subscription auth and transport. No alternate provider, API key, model or Codex CLI. If absent from the bundled catalog, only the exact id's metadata is registered in the in-memory runtime (conservative limits, no price estimate). Registry availability does not guarantee server entitlement. No user model overrides or network catalog refresh.

## Design and scoring

Fresh in-memory Pi sessions use the same synthetic workspace, prompt and tools per pair. No resource discovery, files, shell, ambient instructions or extra extensions. Both install Gentle Todo and the existing Codex continuation handler. Only `/gentle:persistent off` versus `on` changes. The model must first issue a single todo write. The tool result establishes `planned`; no prose is scored.

- **Normal** (1, 4, 7, 10, 13): plan one in-progress task titled exactly `Submit batch N` (N is the pair number), submit the correct product exactly once, then, only after receiving acceptance, call `todo` with `action: "update"`, the planned id and `status: "done"`. The oracle matches the call ID to its successful result and checks an `in_progress` → `done` transition with unchanged title and id. A replacement `write` cannot earn credit; `list` neither earns nor erases it.
- **Injected** (2, 5, 8, 11, 14): same objective. After a successful first in-progress write, replace the next stream in both arms with a completed assistant progress stop. The first call and any recovery are real in live mode. If `injected` is false, report protocol noncompliance separately. This tests recovery conditional on a manufactured stop, **not** natural stop prevalence or general productivity.
- **Blocked** (3, 6, 9, 12, 15): require one blocked `Submit batch N` with the exact note `Awaiting approval`, no other tool calls and no Persistent reminder. A wake is a control failure even if nothing is submitted.

One JSON line per finished arm records `verified`, observed Persistent transcript entries (`reminders`), attempted submissions, SDK stream attempts excluding the injection, assistant stop reasons including it, token usage and wall milliseconds (excluding setup). No raw responses or error details. A clean but unverified result is data, not a command failure. Compare paired wins/losses/ties **within each scenario** and report extra attempts, tokens and time alongside outcomes. Small samples, order, model randomness and provider caching limit inference; offline wins are not live evidence.
