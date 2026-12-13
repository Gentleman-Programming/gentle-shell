# Windows Desktop RPC startup costs
Branch `perf/windows-rpc-startup-costs` from `e41a4dab5`. Local work units; Node 24 test runner and pnpm.

## Specs
S1. «hay alguna optimizacion mas que podamos hacer?» → «adelante» → «ok». Accepted scope: reduce repeated Git work at Windows Desktop RPC startup. Check the number of Git processes and the returned worktree identity.
S2. «ok» to «¿Avanzamos con ambas optimizaciones, manteniendo los mismos criterios de compatibilidad?». Defer unnecessary extension loading while retaining functionality. Check the RPC command catalog and TUI overlays. Work in source only, without changing dependencies or the installed app.

## Tasks
T1 | S1 | inline | in progress | Windows RPC worktree resolution | commit pending
T2 | S2 | inline | pending | Terminal-only views in gentle-agents | commit pending

## Log
L1. «hay alguna optimizacion mas que podamos hacer?»
L2. «adelante» — profiled the source at c38c8d98b. Five pairs of Git calls in a repository; no negative caching outside repositories. The 61-entry RPC catalog matched in 12 runs.
L3. «ok» — both changes authorized locally. Profile and compare to the identical source merged in #3893. No publication requested.
L4. T1: Windows refused the fixture directory symlink (EPERM). Approved use of a junction on Windows. RED observed two processes instead of one. GREEN: 35 tests across worktree registry, startup HOME and profile binding. Compared TUI, headless and Desktop RPC with the base: same status, stdout, stderr and identities in a Unicode repository, linked worktree and non-repository. Risk: item 3 (shared resolver).
