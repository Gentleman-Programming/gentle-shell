# Reviewed targeted baseline qualification

No revision-specific outcome was observed in the authorized paired checks. This is not a full-suite green or release approval.

Baseline: `6291b9bcc3ee9480c2caba8676fc2f6cd321eaa9`. Candidate: `c8fb968ea8c5672e11217b02610a729a80cac881`.

## Results

| Group | Baseline / candidate | Outcome per revision |
|---|---|---|
| Chord | exit 1 / exit 1 | 7 failures, 3 passes, 1 unhandled EINVAL |
| Codemode (Bun) | exit 1 / exit 1 | 3 failures |
| Footer reftable watcher | exit 0 / exit 0 | 1 pass |
| Env | exit 1 / exit 1 | 6 matching missing-daemon suite-load failures; no tests executed |

All 14 named assertion cases ran once per revision. The 103 skips per revision were filtered non-target cases, not unavailable named cases.

Ten original assertion failures reproduced on both revisions: Chord frame-size close code, cross-root import path, three file-watcher timeouts, two socket-lock EINVAL cases, and three Bun worker-lifetime cases. Each Chord run also reproduced one unhandled EINVAL rejection. All six missing-daemon suite-load failures reproduced on both.

Four original failures passed on both and remain unreplicated, not fixed:

- Chord plugin server/worker rollout dirty state.
- Chord watcher discovery-mark state.
- Chord worker rollout/retry/list dirty state.
- Coding-agent footer reftable watcher timeout.

## Comparability and bounds

Node v24.14.1, libuv 1.52.1, Bun 1.3.13, Darwin 25.5.0 arm64. Both TMPDIRs matched the recorded 85 logical characters, nine components and eight-character logical/physical path difference. The original Bun/platform version was not recorded, and targeted checks do not reproduce full-suite load.

Scratch dependency hydration used `npm ci --ignore-scripts` (exit 0); only existing telemetry/schema JS prerequisites were built (exit 0 on both revisions). Per-copy workspace links resolved to their own source revision. The env daemon remained absent. No actual SSH, model or remote tests ran.

No full-suite run, retries, source fixes, unrelated cases or publishing occurred. The historical full-suite result remains exit 1; its lost raw logs are not reconstructed.

## Parent preservation disposition

Native original and both scratch source trees/manifests remained unchanged. Shell HEAD/tree remained unchanged during the run. The working-tree task delta was solely the primary orchestrator's expected T4 actor-label update and L35 launch log; S1-S8 and tested inputs did not change. The parent confirmed this against its own tool history and the exact recorded diff.

The verifier's confirmation request expired before the reply could be delivered (`query is unavailable`). The raw verifier report retains its original unconfirmed warning, but the parent resolves this known task-metadata delta as authorized—not a product or source-preservation defect. No verification was relaunched to resolve it.

## Evidence

`targeted-baseline-qualification.tar.gz` preserves the original summary, exact commands, raw stdout/stderr/exit files, source/manifest preservation records and checksum manifests. All 47 raw-log checksum entries passed before archival. It excludes source/dependency copies, caches and HOME data.

Overall verification remains partial: targeted qualification completed without a revision-specific difference, while the required full suite is still not green and four historical failures remain unreplicated. Any broader prerequisite/environment remediation is a separate scope decision.
