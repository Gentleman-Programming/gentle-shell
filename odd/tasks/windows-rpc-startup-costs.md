# Windows Desktop RPC startup costs
Branch `perf/windows-rpc-startup-costs` from `e41a4dab5`. Local work units; Node 24 test runner and pnpm.

## Specs
S1. «hay alguna optimizacion mas que podamos hacer?» → «adelante» → «ok». Accepted scope: reduce repeated Git work at Windows Desktop RPC startup. Check the number of Git processes and the returned worktree identity.
S2. «ok» to «¿Avanzamos con ambas optimizaciones, manteniendo los mismos criterios de compatibilidad?». Defer unnecessary extension loading while retaining functionality. Check the RPC command catalog and TUI overlays. Work in source only, without changing dependencies or the installed app.

S3. «dale hacelo» — accepted follow-up to «Primero resolvería las pruebas de Windows y aislaría la variabilidad del rendimiento.» Check the eight Windows failures and compare isolated RPC startup phases.

## Tasks
T1 | S1 | inline | done | Windows RPC worktree resolution | 41ee3ec99
T2 | S2 | inline | done | Terminal-only views in gentle-agents | e99026024
T3 | S3 | inline | done | Windows path fixtures | 3e7f3aa42
T4 | S3 | inline | done | Startup variability in isolated runs | L12–L13 on 3e7f3aa42

## Log
L1. «hay alguna optimizacion mas que podamos hacer?»
L2. «adelante» — profiled the source at c38c8d98b. Five pairs of Git calls in a repository; no negative caching outside repositories. The 61-entry RPC catalog matched in 12 runs.
L3. «ok» — both changes authorized locally. Profile and compare to the identical source merged in #3893. No publication requested.
L4. T1: Windows refused the fixture directory symlink (EPERM). Approved use of a junction on Windows. RED observed two processes instead of one. GREEN: 35 tests across worktree registry, startup HOME and profile binding. Compared TUI, headless and Desktop RPC with the base: same status, stdout, stderr and identities in a Unicode repository, linked worktree and non-repository. Risk: item 3 (shared resolver).
L5. T1 verified: 30 independent checks, typecheck and 28 runtime modules passed; native review review-e674004ecf8f9a44 closed approved. No cross-platform run.
L6. T2 RED: both view imports observed. GREEN: isolated loading test passed. Compared three Jobs and five Agents UI cases to the previous source; both passed. Typecheck, 28 generated modules and package files passed. Risk: item 3 (shared TUI handlers).
L7. Broader suite: 533/541 passed, all eight failures reproduced at the same assertions with both original main sources. Seven fake worktree resolvers use POSIX separators on Windows; the workspace display case passed with a 103-character temp path. No test exclusions or out-of-scope fixes.
L8. Approved comparison with earlier traces (not a paired benchmark). All 12 runs matched the 61-entry catalog. Git processes in a repository: 11 to 6; outside: 14 unchanged. Median get_state across eight runs without custom instrumentation: 3567.5 to 4281 ms. No demonstrated end-to-end speedup.
L9. T2: 131 targeted tests passed independently and on parent readback. Review review-997024cd1e2681b7 closed approved. R3-001 is a separate suggestion for deterministic session switch/shutdown tests during import. The wider Windows suite still has the pre-existing fixture failures in L7. No installation or dependency changes.
L10. «dale hacelo» — address the Windows test fixtures and isolate startup variation, without publishing.
L11. T3: reproduced eight failures in runStage before editing. Reused containsResolvedPath and shortened the isolated temporary directory prefix. Same assertions: 8/8 focused and 541/541 across the five original test files passed without skips on Windows.
L12. T4: Node 24.18.0, Windows interactive RPC, PI_TIMING, same empty Git repository, fresh profiles, no parallel test suite. For four fresh temporary roots vs eight repeats, median spawn to successful get_state was 12469 vs 3400 ms; extension intervals were 10819 vs 1927.5 ms. Each new root acquired 345 jiti entries.
L13. Held the temp root fixed, alternating empty and populated jiti directories in the experiment only. Three pairs (ms): get_state 11797/3386, 12265/8268, 30022/7344; extensions 10305/1915, 10815/3886, 25074/3830. Time after the timing report reached 3698 ms even with the cache restored. All 18 catalogs matched 61 entries. Cache state materially affects startup but does not explain all variation. This comparison is within one revision, not evidence of a branch speedup.
