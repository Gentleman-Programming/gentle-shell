# Review fixes for #4045
fix/agents-refresh-4031 | existing draft | Node native tests
## Specs
S1 "investigá los cuatro hallazgos de CodeRabbit en #4045, reproducilos y corregí los que correspondan con regresiones RED-GREEN."
S2 "Pedí otra revisión y verificá la CI en los tres sistemas. Sin mergear ninguno todavía."
## Tasks
- T1 S1 inline: reject ambiguous ownership and stale routing under lock.
- T2 S1 inline: report unavailable freshness in CLI and Desktop.
- T3 S1 inline: refresh simple quoted tool IDs.
- T4 S2 independent verifier, review and CI. No merge.
## Log
L1 2026-12-22 Dale, investigá los cuatro hallazgos de CodeRabbit en #4045, reproducilos y corregí los que correspondan con regresiones RED-GREEN. Pedí otra revisión y verificá la CI en los tres sistemas. Sin mergear ninguno todavía.
L2 Base 4e81bcfcf. One bounded correction on overlapping surfaces. Risk: items 1, 2, 4, 5. Memory mirror unavailable.
L3 RED 8 failures on 4e81bcfcf, GREEN 11/11 including controls. T1-T3 implemented. T4 pending.
L4 T1-T3 complete in fix(agents): guard routing and status against unverifiable ownership. T4 independent verification: no new failures, five extra probes passed. Native suites: 733 passed, 4 skipped. Typecheck, runtime and package checks passed. Remote review and CI pending.
