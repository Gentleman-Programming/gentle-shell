# 3929 B3 PR1: stale snapshot check, Save and Save as…

First of two B3 PRs (#3929, Track B of #2716). This PR: check 1 (snapshot source changed before the editor opened) and check 2 (#3852, kept) on every save of the displayed copy, plus Save as…. Compare is PR2. Builds on B1 snapshot identity (#3840) and B2 (#3845).

## Specs

- S1 Save: "Update the current named definition from the displayed table, subject to both checks below. Keep the existing `s` action."
- S2 Save as…: "Create a new named definition from the displayed routing and workflow. Use existing name validation. Never replace an existing definition or another tab's draft. Leave the original definition intact."
- S3 "None of these library actions changes the session binding, repository pin or global default. **Use in this session** and **Make default** remain separate actions."
- S4 Check 1, before the editor opened: "When the displayed copy or its draft comes from a snapshot with a known source digest, compare that digest with the current saved source before replacing it. If the source changed, show the differences and offer explicit overwrite, Save as… or Cancel. If it disappeared, show that it is missing and require explicit recreation, Save as… or Cancel. Keep the copy accessible even if the source tab would otherwise disappear. Do not claim that an older record without a digest proves the source was unchanged. The digest identifies routing, not historical workflow settings."
- S5 Check 2, since the editor opened: "Preserve #3852's revision check, including workflow. A confirmation only covers the version shown. If it changes while the user decides, refuse the write, keep the user's edits and require a fresh decision. A concurrent creation must not be overwritten by Save as…."
- S6 "Cover every route that saves the displayed copy, including Save and make default. Its existing global diff confirmation still applies. Choosing the saved version does not publish the copy. A read failure is not permission to recreate a profile. Cancel leaves files, binding and drafts unchanged."
- S7 Acceptance (this PR's part): "Save a draft to its current profile. Save it under a fresh name. Try an existing name and a draft-only name. Verify which definitions changed and that neither operation rebinds the session." and "Bind a copy in A, close A, edit the source in B, resume A, then Save. Exercise overwrite, Save as… and Cancel. Repeat with the source deleted and with a legacy record lacking a digest. Verify the user is never told an unknown revision was verified." and "Change the saved definition again while confirmation is open. Verify refusal without overwriting B's change, including through Save and make default. Confirm that saved-only never writes the draft." Use the public panel, rendered values, session record and file bytes; cross-session cases with two real Pi processes and an isolated home.
- S8 README/help text for the new key and prompts.

## Tasks

- T1 [done] S1-S6, S8 route: one writer (gentle-ai-worker), test-first; risk item 1 (rewrites stored profile data) -> independent verify + native review. commit: 48e1617ca
- T2 [done] S7 route: gentle-ai-verify live two-process acceptance. commit: none

## Log

- L1 Juan (2026-12-18): "si dale" to adjusting #3929 (no Load, Compare reuses the B2 draft diff, two PRs), then "aprobado". Issue body is the source of the quoted specs.
- L2 Worker T1 decisions (parent accepted 1-5): legacy records without a digest ask with "cannot tell" wording; check 2 runs first; Save as… switches to the new tab and leaves the original draft; Save as… from Save and switch / Make default only saves; a deleted source keeps its snapshot tab; key `S` (shift+s), hint keep 7.75. Parent changed 6: no question when the saved source already equals the snapshot copy (nothing to lose), so Overwrite does not re-ask on every save.
- L3 Verify T2 (48e1617ca): PASS, S1-S8 met; live two-process A/B/C pass (evidence /tmp/b3live.zFII9s/ev). Advisories: saved-only Make default moves a snapshot-bound live session's model (pre-existing B2 path, says so in its dialog); global diff after a concurrent change shows the on-screen version (write refused correctly). Full suite 12750/0, types 0.
- L4 Juan dogfooding (2026-12-19): "el 3.1 no se cumple, me guarda los cambios". Reproduced in isolation (same process, no restart): an edit made before `u` stays as a draft without snapshot origin, so after the other session's save the second `s` overwrites with no question. Resume variant passes. Fix: tag the kept draft with the snapshot origin when `u` binds it; regression test for the same-process flow.
- L5 Fix a03f0af3b re-verified live: Juan's same-process flow, prompt-before-Use, resume, and same-process deleted source all PASS (question appears; Cancel keeps the other session's bytes; Overwrite/Recreate writes the copy).
