# Default profile Save corrections (#3851, #3484)
Branch fix/3851-default-save-guards from Nox's 89576b437d0c5fa100da1080065c42690c77ad5c. Never modify the contributor's branch.
Local verification first. Show the complete PR draft before publication.

## Specs
S1. "Save and switch": "Reutilizar el mismo camino de guardado y actualización del default que implementó Nox." Cover tab switches and creation/duplication. Preserve ordinary Save, non-default saves, stale refusals, pin and live session isolation, and save-before-apply semantics.
S2. "Mensaje incorrecto cuando hay un pin": "Adaptar el mensaje de recuperación según el contexto del repositorio." Do not advise Make default in a pinned clone where it would repin instead of refreshing global routing. Cover decline, stale refusal, busy and failed refresh.
S3. "Rollback sin `models.json` previo": "Restaurar la ausencia del archivo en lugar de materializar una configuración que no existía." Preserve installed routing when present and the saved edit. Do not remove another writer's change.
S4. "Incorporar las tres reproducciones como tests de regresión y comprobar que fallen." "Repetir las pruebas con sesiones reales."
S5. "Abrir un PR de corrección encadenado al suyo, manteniendo su autoría y sin modificar su rama." Show Juan the complete draft for QC first. Merges require separate authorization.

## Tasks
- T1 [in progress] S1 S2 S4: worker, unify Save paths and correct recovery advice with public tests/docs. Commit: —
- T2 [done] S3 S4: worker, restore missing routing on failed apply with public regression. Commit: a78a39dcf
- T3 S4: parent, isolated real two-process Pi verification of all three cases. Commit: evidence only.
- T4 S5: parent, draft reviewable delivery and check fork/base. Commit: none.

## Log
- L1 Juan: "no lo podemos resolver nosotros sin joderlo? como una corrección? o implica mucho trabajo esto?"
- L2 Juan: "ok dale"
- L3 Baseline real tmux evidence: Save and switch persisted medium leaving low installed without a prompt. After declining a default Save with fast pinned, following "Make default refreshes it." repinned team. On settings write failure with models.json initially absent, rollback created high. Normal stale refusal and rollback with installed low passed. Keep T1 and T2 separately reviewable, target 400 changed lines each.

- L4 Slice 89576b437..a78a39dcf (425 lines including tracking): S1 and S3 inseparable because switching would activate missing-file rollback. Native review-3cb42d23515d04a3 approved; 366 public and 7 independent passed. Typecheck clean, independent offline execution not established. S2 pending: stale pinned advice truncated at 80 columns.
