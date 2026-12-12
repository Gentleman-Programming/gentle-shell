# Steering reply guidance

Feature: clarify best-effort child replies using the existing notification channel.
Risk: item 3 (the successful tool response is a consumed contract).

## Specs

- S1: "dale hazlo. No abriremos PR hasta comprobar que funciona"
- S2: "1. Explique en `subagent_send_message` que el envío es unidireccional y que, para recibir una respuesta intermedia, hay que pedirle al hijo que use `subagent_parent_message`."
- S3: "2. Documente un ejemplo y aclare que la notificación es **de mejor esfuerzo**, no una entrega garantizada."
- S4: "3. Agregue pruebas para la descripción y el comportamiento existente, sin modificar silenciosamente el mensaje que recibe el hijo."
- S5: "4. Verifique que la herramienta esté efectivamente activa en una ejecución representativa, no solo incluida en la lista solicitada."

## Tasks

- T1 [S2-S4] Implement guidance, documentation and tests; route: worker; status: done; commit: e494c161c (initial; follow-up correction pending).
- T2 [S1,S5] Verify representative live exchange, checks and review; route: parent and verifier; status: in progress; commit: pending.

## Log

- L1: dale hazlo. No abriremos PR hasta comprobar que funciona
- L2: Live control: explorer replied via `subagent_parent_message` before completion and continued reading; it reported notification accepted. This proves one current installed-runtime exchange, not the modified checkout.
- L3: Worker reported RED then GREEN for two focused steering tests; description and successful responses now give best-effort reply guidance, preserving the child message and errors.
- L4: The initial verifier identified an overstatement of child receipt in the description. Worker corrected it and reported RED/GREEN; focused recheck is pending.
- L5: Selected checks: 37/39 files passed; package-manifest and gentle-agents failed. Isolated reruns on both candidate and base cd91ec471 reproduced the same failed cases. Typecheck and runtime module check passed before L4.
