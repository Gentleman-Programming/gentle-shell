# Lifetime harness self-check: partial

Candidate `85a0576e35696a14d66aa4fdcd4b4dbe2e4b50cb` is not verified green. The corrected fail-fast script ran once and exited **1**.

## Executed steps

Checksum, C8 index/working-byte verification, public two-file copy/application and expected new tree verification all exited 0. The expected candidate tree `4cc11be8202a5743e0e33b91743021f82a569cc5` was verified **before** tests.

| Case | Actual result | Test duration |
|---|---|---:|
| Node abort | passed | 363 ms |
| Node timeout | passed | 402 ms |
| Node close | passed | 340 ms |
| Bun abort | passed | 18,993 ms |
| Bun timeout | passed | 338 ms |
| Bun close | failed | 20,023 ms |

Focused CLI exited 1: five passed, one failed, eight unrelated filtered; all six targets executed. Bun close rejected from `execFile` with `Command failed: bun …/worker-process-exit.ts close`, before stdout assertions could complete. The JSON and raw CLI streams do not retain the rejection's exit code, signal, killed flag or partial child streams. The duration alone does not establish the cause; it must not be relabeled as a proven timeout.

## Unverified work

The fail-fast script stopped before its count/package/final-preservation steps. **Package suite, post-test source preservation, independent verification and full-suite qualification are not complete.** The actual focused failure remains; an eventual diagnostic success must not replace it as a pass.

No retry, fixture probe, runtime change, assertion weakening, larger timeout, cleanup, release, publishing or activation occurred. The five genuine passes remain evidence, not overall approval. Production MCP code remains separate at C8; the host harness candidate is retained.

## Evidence and next decision

`harness-self-check.tar.gz` preserves the parent-authored script, actual top-level/step streams and exits, original incorrect-preparation evidence, copied focused JSON, and normalization/typecheck output. It excludes HOME, caches, credentials, source/dependency trees and toolchains.

Missing proof requires an explicit next disposition. One narrowly scoped Bun-close diagnostic could capture exit/signal/killed/partial streams under the unchanged 20-second deadline, in the same owned isolated container, without changing source or declaring a new pass. That is not yet authorized or executed. Alternatively, retain the local code with partial verification. T7 is blocked and T4 pending; no full-suite green is claimed.
