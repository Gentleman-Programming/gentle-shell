# 3929 B3 PR2: Compare

Second and last B3 PR (#3929, Track B of #2716). PR1 (#3989) shipped the stale-snapshot check and Save as…; follow-ups in #4006. This PR adds Compare and closes #3929.

## Specs

- S1 Compare: "Show the current table against the latest saved definition of the same name. Show saved → displayed values for added, removed and changed routes, including model, effort and tier, plus orchestrator mode and Controlled Engineering. Show when there are no differences or no saved definition. Do not apply, save, drop drafts or reset the write guard. Reuse the draft diff that Make default already shows (B2) instead of building a second one."
- S2 "None of these library actions changes the session binding, repository pin or global default."
- S3 Acceptance: "Compare a clean table, an edited snapshot, a workflow-only draft and a draft with added and removed routes. Verify direction and values, no writes and no change to the stale baseline." Use the public panel, rendered values, session record and file bytes.
- S4 README/help text for the new key.

## Tasks

- T1 [done] S1-S4 route: one writer, test-first. Read-only feature (no writes): verify inline + native review if due. commit: see PR

## Log

- L1 Juan (2026-12-19): "te doy el ok. Arranca luego el cierre del b3". Spec quoted from the approved #3929 body.
- L2 Juan (2026-12-20): K1+D1. Key `v`, hint `v compare` (keep 7.9). Differences: one `ctx.ui.select` titled `Compare "<name>": saved → displayed` plus one `profileDraftChanges` line each, single `Close`. Footer `"<name>" matches its saved definition.` / `"<name>" has no saved definition to compare with.` / `"<name>" was not compared: <error>` for an unreadable profiles.json. Compare never assigns `file` (#3852 baseline).
- L2 Juan (2026-12-20) chose key `v` (hint `v compare`) and a dialog only when there are differences: `Compare "<name>": saved → displayed`, one line per difference, `Close`; footer `"<name>" matches its saved definition.` / `"<name>" has no saved definition to compare with.`; unreadable store: `"<name>" was not compared: <error>`.
