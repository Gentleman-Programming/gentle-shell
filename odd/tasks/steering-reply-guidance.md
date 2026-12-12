# Steering reply guidance

Feature: clarify best-effort child replies using the existing notification channel.
Risk: item 3 (the successful tool response is a consumed contract).

## Specs

- S1: "dale hazlo. No abriremos PR hasta comprobar que funciona"
- S2: "1. Explique en `subagent_send_message` que el envío es unidireccional y que, para recibir una respuesta intermedia, hay que pedirle al hijo que use `subagent_parent_message`."
- S3: "2. Documente un ejemplo y aclare que la notificación es **de mejor esfuerzo**, no una entrega garantizada."
- S4: "3. Agregue pruebas para la descripción y el comportamiento existente, sin modificar silenciosamente el mensaje que recibe el hijo."
- S5: "4. Verifique que la herramienta esté efectivamente activa en una ejecución representativa, no solo incluida en la lista solicitada."
- S6: "El PR ya creado del fork https://github.com/zhalker/gentle-shell/pull/1 tendra este cambio. Editamos el perfil, agregamos esa herramienta solo al worker y si agregamos esta herramienta para otros subagentes pues lo quitamos/revertimos eso"
- S7: "los que corregirias corrigelos y actualiza el PR"

## Tasks

- T1 [S2-S4] Implement guidance, documentation and tests; route: worker; status: done; commit: e494c161c, b4124b073 (follow-up).
- T2 [S1,S5] Verify representative live exchange, checks and review; route: parent and verifier; status: blocked (independent verifier did not deliver final verdict); commit: not applicable.
- T3 [S6] Allow worker parent notification for interim answers without changing other agents; route: parent; status: blocked (independent verifier did not deliver final verdict); commit: f5580b289, d57ae5644, e123a082c (merge).
- T4 [S4,S6,S7] Strengthen urgent-steering and worker-section tests; route: worker; status: blocked (urgent-idle RED result unavailable); commit: pending.
- T5 [S7] Verify and update the existing PR; route: parent; status: in progress; commit: pending.

## Log

- L1: dale hazlo. No abriremos PR hasta comprobar que funciona
- L2: Live control: explorer replied via `subagent_parent_message` before completion and continued reading; it reported notification accepted. This proves one current installed-runtime exchange, not the modified checkout.
- L3: Worker reported RED then GREEN for two focused steering tests; the description gives best-effort reply guidance, while successful responses, the child message and errors remain unchanged.
- L4: The initial verifier identified an overstatement of child receipt in the description. Worker corrected it and reported RED/GREEN; focused recheck is pending.
- L5: Selected checks: 37/39 files passed; package-manifest and gentle-agents failed. Isolated reruns on both candidate and base cd91ec471 reproduced the same failed cases. Typecheck and runtime module check passed before L4.
- L6: "si, seria para este mismo, https://github.com/Gentleman-Programming/gentle-shell/issues/3671 el otro que te pase fue un error mio\n\nahora si. El PR ya creado del fork https://github.com/zhalker/gentle-shell/pull/1 tendra este cambio. Editamos el perfil, agregamos esa herramienta solo al worker y si agregamos esta herramienta para otros subagentes pues lo quitamos/revertimos eso"
- L7: `lib/agents-runner.ts` already adds `subagent_parent_message` for nonempty child tool lists on the base; the PR does not change this behavior, so preserve it.
- L8: Worker T3 reported RED/GREEN on generic role tests; parent confirmed 6/6 role tests and 7/7 package profile/refresh checks. The history generator's child result was unavailable; parent confirmed no matching generator process, computed the worker body hash and appended only that hash. Independent verification returned no final verdict.
- L9: Native review approved and acknowledged e123a082c with eight non-blocking findings. CodeRabbit approved e123a082c. Selected checks passed 56/58 files; package-manifest and gentle-agents failed in the Windows environment, with corresponding failures reproduced on the preceding base. Two macOS CI jobs were cancelled without a runner or executed steps; Linux and Windows checks passed.
- L10: "los que corregirias corrigelos y actualiza el PR"
- L11: T4 worker strengthened both test assertions. Generic agent tests passed 6/6; focused send-message tests passed 2/2. Three worker-section mutants produced RED against the new test while passing the old test. The urgent-idle mutation run's log and scratch directory disappeared before its completion notice; its exit result and RED evidence remain unavailable. No production code was changed.
