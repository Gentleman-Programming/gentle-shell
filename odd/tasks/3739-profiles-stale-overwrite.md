# #3739: a profiles screen overwrites another session's saved change

Issue: #3739 (status:approved, type:bug), root cause tracked in #2710. Branch: fix/3739-profiles-stale-overwrite off main 5216dcd92.
Worktree: /home/jbarbat/dev/worktrees/gentle-shell-3739-repro (node_modules symlinked).

## Specs

- S1 (#3739 verbatim): "the configured Orchestrator model and effort remain selected until explicitly changed or cleared."
- S2: when a `/gentle:profiles` screen writes profiles.json (Save, Make default, rename, delete, duplicate, create, import, workflow toggle), it re-reads the current store and applies only the profiles it changed. Changes another session made to other profiles, or to fields this screen did not touch, survive.
- S3: Make default never writes profiles.json before its confirmation is answered Yes. "No" leaves the store byte-identical.
- S4: when the profile this screen is saving was itself changed on disk since the screen loaded it, the save does not silently discard the other change. Either refuse with a clear message and reload, or apply the field-level difference. The behavior is pinned by a test.
- S5: single-session behavior is unchanged (save, reopen and relaunch keep values).
- S6: a real Pi test with two live sessions reproduces the original R1a, R1c and R1d scenarios and shows no loss.

## Tasks

- T1 (S2, S3, S4, S5): fix and tests. Route: gentle-ai-worker. Commit: —
- T2 (S6): real Pi test with two tmux sessions. Route: gentle-ai-verify. Commit: —

## Log

- L1 (Juan): scope A, the overwrite only. ctrl+c discard is covered by B2 (#3845); the effort-dropped wrinkle is out of scope. Use #3739 as the issue; labels status:approved and type:bug applied.
- L2: Reproduced in real Pi on 5216dcd92 (/tmp/r3739.Z4tv/ev).
  - R1a: B's Save reverts A's saved team orchestrator.
  - R1c: B's Make default writes the stale file before the confirm.
  - R1d: no previous orchestrator, so it shows "leave untouched".
  - R2: single session holds.
  - Root cause: openProfilesPanelLoop keeps `file` loaded at open; writers build `next` from it; writeProfilesFileSync swaps the whole file.
