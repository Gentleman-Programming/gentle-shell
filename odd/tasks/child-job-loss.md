# Child job loss diagnostics (#3947)
Branch: fix/runtime3-jobs · existing PR #4120 · ask-on-risk · 166 new changed lines
Runner: Node test, pnpm typecheck, pnpm test

## Specs
S1. "The child is told that its jobs do not outlive its turn, or the drain is long enough to cover them." Preserve the bounded drain.
S2. "A job killed at settlement is reported on the task (job id, command, \"output not collected\"), so the parent does not read `completed` as a finished run." Use safe command families, never raw shell text.
S3. "A continuation is told which earlier jobs were lost."

## Tasks
T1 S1–S3 inline, verified locally with suite limitations; one lifecycle change; independent verification for IPC and ordering (items 3, 4).

## Log
L1 Arregla esto autonomamente hasta el merge https://github.com/Gentleman-Programming/gentle-shell/issues/3947
L2 Sí y rdd tambien
L3 PR #4120 e88e085 already retains the child. GitHub restricts main updates to trusted mergers.
L4 RED: timeout and missing IPC summaries, then two extension assertions. GREEN: 48 focused cases including four verifier probes, both corrected extension cases, typecheck, provider contract and runtime harness. Independent verification passed S1–S3.
L5 Windows pnpm test timed out after 359s with 135 failure markers, not a clean run. Extended runner/extension run had 678 passing, one skip and the two subsequently corrected assertions. Pending: RDD and GitHub.
