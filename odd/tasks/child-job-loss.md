# Child job loss diagnostics (#3947)
Branch: fix/recover-job-history · follow-up to #4189 · ask-on-risk · ~285 changed lines
Runner: Node test, pnpm typecheck, pnpm test

## Specs
S1. "The child is told that its jobs do not outlive its turn, or the drain is long enough to cover them." Preserve the bounded drain.
S2. "A job killed at settlement is reported on the task (job id, command, \"output not collected\"), so the parent does not read `completed` as a finished run." Use safe command families, never raw shell text.
S3. "A continuation is told which earlier jobs were lost."

S4. "Arreglá también esos dos casos límite" — missing IPC metadata: warn without inventing job IDs.
S5. "Arreglá también esos dos casos límite" — queued cancellation: preserve undelivered warnings, not stale warnings after success.

S6. "Implementá la máquina de estados que recomendás" — track execution through exit, notice delivery, consumption and loss independently of shutdown.
S7. "cubrí todos esos escenarios con tests" — cancellation during drain without IPC or with counts only, exit before settlement, timeout, exit during drain, successful notice processing, rejected starts and active-only cancellation.

S8. "Implementá la persistencia durable para cubrir esos dos escenarios restantes" — preserve child job loss warnings when neither RPC nor IPC job evidence arrives, and after parent process restart. No automatic command replay.
S9. "agregá los tests y seguí autónomamente hasta el merge, con RDD y la misma sesión de gh." Test both failure windows and prevent warnings after consumption or stop.

S10. "Implementá los tres niveles" — sync file and directory where supported, checksummed child job checkpoints with backup, explicit unknown status if neither is trustworthy.
S11. "agregá los tests de inyección de fallos y seguí autónomamente hasta el merge, con RDD y la misma sesión de gh." Inject sync, publication and corruption faults, verify recovery and no replay.

S12. "Ok" — accepted protection of task history with checksums and a durable mirror, including fault injection and retention.
S13. "Ok" — accepted orphan checkpoint recovery. Recover warnings for the owning session without reconstructing command or continuation authority.

## Tasks
T1 S1–S3 inline, verified locally with suite limitations; one lifecycle change; independent verification for IPC and ordering (items 3, 4).

T2 S4–S5 inline, verified locally. One continuation lifecycle, risk items 3 and 4 (task data and cancellation ordering). Base 718cf68.

T3 S6–S7 inline, verified locally. Single lifecycle with both endpoints; independent verification for item 4 (IPC and RPC ordering). Base c6d2331.

T4 S8–S9 inline, locally verified. Single coordinated checkpoint protocol; independent verification items 1, 2, 4 (persistent data, ownership and ordering). Base 0a1cd55.

T5 S10–S11 inline, locally verified. One persistence protocol. Risk: items 1, 3, 4 (format, shared history, publication ordering). Base d92eb71.

T6 S12–S13 inline, locally verified. Shared read/write and ownership path; mapping delegated for session boundaries. Risk: items 1–4 (persisted format, ownership, shared history, publication order). Base 4adb4ba.

## Log
L1 Arregla esto autonomamente hasta el merge https://github.com/Gentleman-Programming/gentle-shell/issues/3947
L2 Sí y rdd tambien
L3 PR #4120 e88e085 already retains the child. GitHub restricts main updates to trusted mergers.
L4 RED: timeout and missing IPC summaries, then two extension assertions. GREEN: 48 focused cases including four verifier probes, both corrected extension cases, typecheck, provider contract and runtime harness. Independent verification passed S1–S3.
L5 Windows pnpm test timed out after 359s with 135 failure markers, not a clean run. Extended runner/extension run had 678 passing, one skip and the two subsequently corrected assertions. Pending: RDD and GitHub.
L6 T1 commit 2aa5815 (184 changed lines). High-risk RDD approved and acknowledged, two nonblocking reliability warnings. Existing PR #4120 is 358 lines. Await chain strategy before publishing; #3947 lacks status:approved and main is restricted to trusted mergers.
L7 Sí, hacé los dos PRs encadenados y seguí autónomamente hasta el merge.
L8 Stacked to main: #4120 through e88e085 (358 lines), then fix/child-job-loss starting at 2aa5815. Issue #3947 now has status:approved. Retarget the second PR after the first merges.
L9 Published #4177 at 0cfbf8a against fix/runtime3-jobs (187 lines, 13 checks passed, CodeRabbit skipped). #4120 passed eight required checks; policy refused merge and auto-merge is disabled. Requested trusted merger in #4120 comment 8258682780. Do not merge #4177 into its parent. After #4120 lands, verify the base and diff, retarget main and rerun CI before merge.
L10 Supersedes L9: the maintainer account has pull_requests_only access on the trusted merger rule. The standard PR merge API succeeded after CI: #4120 8352b51, then #4177 078968b (same patch on main, RDD acknowledged, 14 checks passed). #3947 closed as completed. Nonblocking limitations: missing IPC metadata and cancelling a queued continuation before launch can omit the resume warning.
L11 Arreglá también esos dos casos límite y seguí autónomamente hasta el merge, con RDD y la misma sesión de gh.
L12 RED: missing IPC and both queued cancellations failed. GREEN: 51 focused, 688 extended passed, one Unix socket skip, clean typecheck. Independent verification passed S1–S5. Empty job lists denote missing identities only in task history, never on IPC.
L13 T2 commit 4410666: RDD approved. PR #4182 review: reproduced two related failures, PID-less spawn dropping the warning and active-turn cancellation inventing one. Corrected both; 53 focused tests and typecheck passed, independent recheck passed.
L14 T2 complete: 4410666 and 27e2c35 both RDD approved and acknowledged. PR #4182 merged to main as c6d2331 after all 14 checks passed. Missing IPC on premature exit and cleared warnings after unrelated assistant failure also passed in isolated probes.
L15 Implementá la máquina de estados que recomendás, cubrí todos esos escenarios con tests y seguí autónomamente hasta el merge, con RDD y la misma sesión de gh.
L16 T3: RED on three lost warnings and one rejected start. GREEN: 60 focused, independent S1-S7 verification and typecheck. Extended Windows suites: 700 passed, two platform skips, one history assertion failed then passed in isolation.
L17 T3 c3f2c60 and 4d0f39c: RDD approved after targeted correction for active-only settlement. PR #4186 follow-up: reproduced stale warnings on fallback in both message orders and last intentional stop during drain. 64 focused tests, typecheck and independent probes passed.
L18 T3 complete: follow-up 80119a9 RDD approved. All 14 GitHub checks passed, PR #4186 merged to main as 0a1cd55. Isolated stale-clear probe retained the newer job ID. No recovery when both RPC and IPC evidence are absent or after parent restart.
L19 Implementá la persistencia durable para cubrir esos dos escenarios restantes, agregá los tests y seguí autónomamente hasta el merge, con RDD y la misma sesión de gh.
L20 RED: no pre-execution state in four cases and no warning after restart. GREEN: seven durable tests, extended 772 passed, two platform skips, typecheck and independent S1–S9 verification. Added regression probes for early exit and synchronous launch rejection.
L21 T4 complete: 318fa08, 27c2758 and 7db5d5f (391 changed lines). RDD high: stale disk vs IPC and restart admission/read errors reproduced and fixed. Targeted validation approved and acknowledged. Final 83 tests plus fresh-parent test passed, types clean, GitHub 14/14. PR #4188 squash merged to main as d92eb71. Process interruption recovery only; never replay commands.
L22 Implementá los tres niveles, agregá los tests de inyección de fallos y seguí autónomamente hasta el merge, con RDD y la misma sesión de gh.
L23 RED: six initial failures and missing-copy retry. GREEN: related suite 786 passed, 3 Windows skips, typecheck and independent probes passed; added ordering regression. Unix directory sync pending CI.
L24 T5 complete: 86c0065 and 1a935bc, 335 changed lines. Both RDD reviews approved and acknowledged. Injected terminal file and directory sync failures, retained both copies through retry. Linux logs confirmed these and publication directory fault. GitHub 14/14 checks passed. PR #4189 squash merged as 8f6ffb6 on main. Directory fsync unavailable via Node on Windows. Mirror is local and covers checkpoints only.
L25 Ok — accepted both protections, fault injection tests, RDD and merge with the same gh session.
L26 RED: six failures including silent history damage and restart after loss of both copies. GREEN: 793 passed, four Windows skips, typecheck clean and independent S1–S13 verification. Recovery is diagnostic only.
