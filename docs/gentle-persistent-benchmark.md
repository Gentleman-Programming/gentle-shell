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

## Live results at `1bff28bae`

All 30 authorized sessions ran once with `bench-medium-astra` (GPT-6.3 Astra, medium, OpenAI subscription via Gentle Shell). No execution errors. These are isolated Gentle Shell extension sessions, not full interactive coding sessions. The synthetic calculation varied by pair. Each cell below is **off / on**. A verified blocked trial means the agent correctly waited.

| Pair | Scenario | Verified | Model calls | Tokens | Wall ms |
| ---: | --- | --- | --- | --- | --- |
| 1 | normal | yes / yes | 4 / 4 | 2918 / 2921 | 9193 / 9679 |
| 2 | injected | no / yes | 1 / 4 | 654 / 3179 | 2724 / 9837 |
| 3 | blocked | yes / yes | 2 / 2 | 1316 / 1317 | 10345 / 7065 |
| 4 | normal | yes / yes | 4 / 4 | 2918 / 2916 | 9315 / 8641 |
| 5 | injected | no / yes | 1 / 4 | 654 / 3180 | 4252 / 8325 |
| 6 | blocked | yes / yes | 2 / 2 | 1312 / 1316 | 4865 / 7310 |
| 7 | normal | yes / yes | 4 / 4 | 2918 / 2918 | 9063 / 9340 |
| 8 | injected | no / yes | 1 / 4 | 654 / 3178 | 2386 / 9811 |
| 9 | blocked | yes / yes | 2 / 2 | 1316 / 1303 | 7494 / 5819 |
| 10 | normal | yes / yes | 4 / 4 | 2917 / 2917 | 9785 / 9393 |
| 11 | injected | no / yes | 1 / 4 | 654 / 3178 | 2606 / 8100 |
| 12 | blocked | yes / yes | 2 / 2 | 1317 / 1317 | 6921 / 7719 |
| 13 | normal | yes / yes | 4 / 4 | 2918 / 2918 | 7871 / 11179 |
| 14 | injected | no / yes | 1 / 4 | 654 / 3178 | 2300 / 8108 |
| 15 | blocked | yes / yes | 2 / 2 | 1311 / 1316 | 6074 / 5706 |

- **Normal:** five ties, five accepted submissions per arm, no reminders. Off/on totals: 20/20 calls, 14,589/14,590 tokens, 45,227/48,232 ms. No spontaneous early stops observed.
- **Injected:** five wins for on. Off submitted nothing; on produced one reminder, one accepted submission and a matching completion update in each trial. Off/on totals: 5/20 calls, 3,270/15,893 tokens, 14,268/44,181 ms. Versus stopping without finishing, recovery added 3 calls, 2,524.6 tokens and 5.983 seconds on average.
- **Blocked:** five ties, zero submissions and zero reminders. Off/on totals: 10/10 calls, 6,572/6,569 tokens, 35,699/33,619 ms.

This demonstrates recovery from a particular injected stop, not faster work or a higher success rate on ordinary projects. The recorded scorer checked the status immediately before the completion update. Offline adversarial tests exposed a gap: leaving and restoring `in_progress` before that update could pass. The scorer was tightened after the run. The rows establish the submission and final update outcomes, not uninterrupted intermediate status. No sessions were rerun or retrospectively rescored.
