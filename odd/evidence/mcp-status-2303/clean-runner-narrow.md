# Approved narrow clean-runner results

Setup and executed groups passed; codemode coverage is incomplete because the original filter selected no tests. This is not full-suite approval.

## Runner and source

Retained container `pi-2303-clean-4rcaia` (`a429ddb194960f4b4b7b4a723d44ba1f59a6cc5ed2b6c75565f07353290cd20d`), workspace `/home/node/source`, node-owned source and tool state. Explicit local Docker socket and owned client config; no host mounts/binds, published ports, privilege, added capabilities or security override. The earlier rejected command was not replayed.

Node 22.23.4, npm 10.9.9, Bun 1.3.13, Rust/Cargo 1.96.0, Git 2.47.3. Reftable capability, snapshot validation, prerequisites, locked installs, JS and daemon builds all exited 0. Sources retain all 2,950 files/modes and tree `d93ae646651ca5050e23faf52230003f1aaaf14f` (native API commit `c8fb968ea8c5672e11217b02610a729a80cac881`).

## Once-only targeted results

| Log | Group | Actual coverage | Exit |
|---|---|---|---:|
| 20 | Chord | 10 named passes; 85 unrelated filtered | 0 |
| 21 | Codemode | **0 executed**, all 14 filtered; six intended cases NOT RUN | 0 |
| 27–29 | First codemode invocation correction and preservation | **0 executed**, all 14 filtered; source unchanged | 0 |
| 22 | Footer reftable directory change | 1 pass; 7 unrelated filtered | 0 |
| 23 | Env six files | 87 passes; 1 expected external-host-gated skip | 0 |

Env: 58 conformance, 4 differential, 10 remote, 8 generated-key localhost SSH and 7 terminal cases passed. No external SSH target or real account material was used. Chord passes include frame close, copied prefix, rollout/discovery/watchers and both socket cases; these are Linux results, not claims that macOS/BSD failures are fixed.

Log 21's anchored expression selected nothing. The first correction also selected nothing because the generated groups contain literal single quotes around `'Node'` and `'Bun'`. Neither exit 0 is coverage. The parent parsed the actual JSON names and validated `process lifetime` against exactly three Node plus three Bun cases, no unrelated cases. Only the allowed second/final correction for this same zero-selection blocker is proceeding; do not rerun passed groups or alter source/assertions/timeouts. Its actual execution result is not part of this snapshot.

`clean-runner-narrow.tar.gz` preserves exact commands, merged output and exits from logs 10–29 (19 was not produced), including the invalid filter invocation, source preservation and isolation evidence. It excludes source copies, dependencies, toolchains, caches, HOME and generated fixture keys.

No source edits, full-suite execution, release, publication, activation or approval occurred. T7 remains in progress and T4 pending until the six missing cases and subsequent required verification are resolved.
