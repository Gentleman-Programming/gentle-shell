# Review fixes for #4045
fix/agents-refresh-4031 | existing draft | Node native tests
## Specs
S1 "investigá los cuatro hallazgos de CodeRabbit en #4045, reproducilos y corregí los que correspondan con regresiones RED-GREEN."
S2 "Pedí otra revisión y verificá la CI en los tres sistemas. Sin mergear ninguno todavía."
S3 "continua hasta tener todo entregado y mergeado" (supersedes the S2 hold).
## Tasks
- T1 S1 inline: reject ambiguous ownership and stale routing under lock.
- T2 S1 inline: report unavailable freshness in CLI and Desktop.
- T3 S1 inline: refresh simple quoted tool IDs.
- T4 S2 independent verifier, review and CI. No merge.
- T5 S3 inline: preflight profile writes, verify, publish, merge both after review and CI.
- T6 S3 inline: guard rollback and identify pending restore routes on conflict.
- T7 S3 inline: report incomplete compensation on concurrent refresh.
## Log
L1 2026-12-22 Dale, investigá los cuatro hallazgos de CodeRabbit en #4045, reproducilos y corregí los que correspondan con regresiones RED-GREEN. Pedí otra revisión y verificá la CI en los tres sistemas. Sin mergear ninguno todavía.
L2 Base 4e81bcfcf. One bounded correction on overlapping surfaces. Risk: items 1, 2, 4, 5. Memory mirror unavailable.
L3 RED 8 failures on 4e81bcfcf, GREEN 11/11 including controls. T1-T3 implemented. T4 pending.
L4 T1-T3 complete in fix(agents): guard routing and status against unverifiable ownership. T4 independent verification: no new failures, five extra probes passed. Native suites: 733 passed, 4 skipped. Typecheck, runtime and package checks passed. Remote review and CI pending.
L5 2026-12-22 continua hasta tener todo entregado y mergeado
L6 T4 8c4bfc32c reviewed; macOS session transport cancelled without runner. Additional routing finding under test.
L7 T5: restore and default both changed state on invalid ownership before preflight (RED 2); GREEN both and three controls. Locked validation remains authoritative.
L8 T5 056d9a290: local 745/749 (4 skips); CI passed on all platforms. Review flagged mixed routes on concurrent refresh and a rollback-only ownership check.
L9 T6 RED 2/7 failed; GREEN 7/7 and 747/751 (4 skipped). Pending routes are reported for explicit retry; no automatic overwrite. Rollback requirements checked before claiming.
L10 T6 b46eb354e: review noted a rollback conflict needs the same recovery visibility as restore.
L11 T7 reproduced marker-only warning on b46eb354e; regression now passes through recovery with quarantine intact. 748 passed, 4 skipped; typecheck, runtime, package checks passed.
