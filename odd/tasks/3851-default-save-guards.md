# Default profile Save corrections (#3851, #3484)
Branch fix/3851-default-save-minimal from Nox's 89576b437d0c5fa100da1080065c42690c77ad5c (the rejected attempt stays on fix/3851-default-save-guards). Never modify the contributor's branch.
Local verification first. Show the complete PR draft before publication.

## Specs
S1. "Save and switch": "Reutilizar el mismo camino de guardado y actualización del default que implementó Nox." Cover tab switches and creation/duplication. Preserve ordinary Save, non-default saves, stale refusals, pin and live session isolation, and save-before-apply semantics.
S2. "Mensaje incorrecto cuando hay un pin": "Adaptar el mensaje de recuperación según el contexto del repositorio." Do not advise Make default in a pinned clone where it would repin instead of refreshing global routing. Cover decline, stale refusal, busy and failed refresh.
S3. "Rollback sin `models.json` previo": "Restaurar la ausencia del archivo en lugar de materializar una configuración que no existía." Preserve installed routing when present and the saved edit. Do not remove another writer's change.
S4. "Incorporar las tres reproducciones como tests de regresión y comprobar que fallen." "Repetir las pruebas con sesiones reales."
S6. KISS & TEAR: "con cortex usamos el paradigma KISS & TEAR no lo aplicaste". "habría que hacer una revisión nueva ... no creo que sea para tanto". Existing models.json keeps the exact #3851 (89576b437) write path and order: publish first, rollback rewrites the captured installed routing. Only an initially missing models.json defers publication until materialization and settings succeed, staged complete in a sibling temp file and published with a no-replace hard link, so failure or a concurrent creator leaves no file of ours. No new mechanism for existing files.
S5. "Abrir un PR de corrección encadenado al suyo, manteniendo su autoría y sin modificar su rama." Show Juan the complete draft for QC first. Merges require separate authorization.

## Tasks
- T1 [done] S1 S2 S4: worker, unify Save paths and correct recovery advice with public tests/docs. Commit: a78a39dcf, 55b8fe3de
- T2 [done] S3 S4: worker, restore missing routing on failed apply with public regression. Commit: a78a39dcf
- T3 [done] S4: parent, isolated real two-process Pi verification of all three cases. Commit: evidence only.
- T4 [done] S5: parent, draft reviewable delivery and check fork/base. Published as draft #3943 on base/3851-nox.
- T5 [done] S3 S4 S6: worker, minimal publication on fix/3851-default-save-minimal from d04ef9ed4. Commit: dc40ac51b, 6d8fe1914
- T7 [done] S3 S4 S6: parent, Cortex review follow-ups: replace staged hard link with `wx` create plus cleanup, add concurrent-creator regression, rename verifier test. Commit: the one after 0614771da; 370/370, types 0.

## Log
- L1 Juan: "no lo podemos resolver nosotros sin joderlo? como una corrección? o implica mucho trabajo esto?"
- L2 Juan: "ok dale"
- L3 Baseline real tmux evidence: Save and switch persisted medium leaving low installed without a prompt. After declining a default Save with fast pinned, following "Make default refreshes it." repinned team. On settings write failure with models.json initially absent, rollback created high. Normal stale refusal and rollback with installed low passed. Keep T1 and T2 separately reviewable, target 400 changed lines each.

- L4 Slice 89576b437..a78a39dcf (425 lines including tracking): S1 and S3 inseparable because switching would activate missing-file rollback. Native review-3cb42d23515d04a3 approved; 366 public and 7 independent passed. Typecheck clean, independent offline execution not established. S2 pending: stale pinned advice truncated at 80 columns.
- L5 a78a39dcf..55b8fe3de: pinned stale and busy failed at 80 columns before moving the condition first. All 366 tests passed, zero type diagnostics.
- L6 Live Pi at 55b8fe3de: two sessions, isolated HOME and loopback provider. Stale Yes and decline preserved installed low. Failed settings write kept installed low byte-identical. Switch applied medium then opened fast. First absent-file run matched settings and succeeded; forcing low vs medium confirmed EACCES, saved low, unchanged settings, models.json absent. Pinned decline preserved fast pin and binding bytes. Evidence: /tmp/guards3851.W6PTC4/ev.
- L7 76b5446c0 (staged rename for existing files) rejected terminally by review-ed75282dc4b8c444: final check/rename race, CV-001 parent-dir write needed, CV-002 unwritable file replaced; independent probe also found symlinked models.json no longer refreshed. Kept on fix/3851-default-save-guards as evidence. Root cause: a78a39dcf moved publication last for existing files too, worsening a baseline-safe path. New branch fix/3851-default-save-minimal from d04ef9ed4.
- L8 T5 worker: existing models.json back on the 89576b437 path, missing file deferred with temp file + linkSync. 367/368 before decision: "during confirmation" byte assertion fails because baseline restore rewrites content with its own formatting. Decision (parent, within S6): compare parsed JSON for that case only. Known pre-existing gap kept out of scope: a models.json replaced by another process at the exact moment of our write is overwritten; true at 89576b437 and d04ef9ed4 too, no interprocess lock. Verifier probe 1 not added. Symlinked models.json still refreshed (probe 2 passes).
- L9 Verifier on dc40ac51b: S3 S4 S6 met (368/368, 17/17 probes equal to 89576b437 for existing files). One change-caused case: a dangling models.json symlink was treated as missing and failed with EEXIST in linkSync, where 89576b437 wrote through it. Juan approved fixing it before publishing. deferRouting now also requires lstat to find no path. RED then GREEN, 369/369, types 0.
- L10 Native review-8adcec0ce09802c4 approved 89576b437..6d8fe1914. Advisory follow-ups, not in this PR: hard-link publish has no fallback on filesystems without hard links; no test forces EEXIST from a concurrent creator; rollback through a dangling symlink can create the target (same as 89576b437); createOnly flag could be a named helper.
- L11 cortex-maintainer-review/delivery on #3943: accept the solution, not merge-ready (draft, CI pending, #3851 unreviewed). Juan chose `wx` over the hard link: "1. wx". A failed `wx` create removes the file only when the error is not EEXIST, so another writer's file is never touched. Naive `wx` without cleanup failed the partial-write test (RED) before adding it.
