# Qualification of the five full-suite failures

The independent verifier's single `./test.sh` run on tree `d3a5ca8` exited 1 with five failures outside the changed code. The container's PID 1 is `sleep infinity` and it has no init. After the run, 82 zombie processes had parent PID 1. A zombie still answers `process.kill(pid, 0)`, so tests that check that a descendant died can see it as alive.

Each failing case ran **once per condition** in the same isolated container. The baseline is a node-owned copy of the candidate with only the 13 changed paths reverted to `6291b9b`, verified as tree `ef9d073c4163924b794a407b77527319620cf460`. The candidate is `d3a5ca877ef366fb92942ea3ecfd0931097275bd`. Rows marked "subreaper" ran under `tini -s --` (tini 0.19.0, installed only in the container).

| Case | Baseline | Baseline + subreaper | Candidate | Candidate + subreaper |
|---|---|---|---|---|
| chord `manager.test.ts`: graceful exit takes descendants | fail | pass | fail | pass |
| chord `manager.test.ts`: kills tree past grace period | fail | pass | fail | pass |
| chord `next-node/workers/process.test.ts`: pipes its output… | fail (`until: timed out`) | pass | fail | pass |
| mcp `stdio.test.ts`: kills a server … including its children | fail | pass | fail | pass |
| coding-agent `auth-storage.test.ts`: coalesced reload | pass | pass | pass | pass |

Without a subreaper, the zombie count grew during the process-tree runs, for example 83 → 86. With a subreaper it stayed constant.

## Conclusion

The four process-tree failures are caused by the runner, which has no init. They are not caused by this change: they fail identically on the baseline and pass on both trees once orphans are reaped.

The `auth-storage` failure from the full suite is **not replicated** in isolation, on either tree. It is not declared fixed or pre-existing.

The baseline copy kept candidate-built `dist` outputs. None of these five tests depend on the changed coding-agent files: the parent verified that `auth-storage` imports none of them. The first preparation attempt failed only because `cp -a` leaves stale Git index stat data. The single correction refreshes the index before comparing; content and tree identity were verified.

`reaper-qualification.tar.gz` contains the scripts, inputs, every command, stream and exit, and checksums.
