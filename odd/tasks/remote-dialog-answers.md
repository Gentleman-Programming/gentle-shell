# remote-dialog-answers — answer every session dialog from the desktop feed

Objective: a client of the desktop feed (Neuros on the owner's phone or PC) answers every blocking dialog of a Gentle Shell TUI session, consent included, not only ask tool questions.
Branch `feat/remote-dialog-answers` from origin/main `06493d3ba`. Delivery: ask-on-risk, local commits only (push/PR are the owner's call). Runner: `node --experimental-strip-types --test tests/<file>.test.ts`; full suite `pnpm test`.
Companion feature in Neuros: `neuros/odd/tasks/remote-dialog-answers.md`.

## Specs

- **S1 Every dialog is published with an answerable id.** Owner (L1): "Eso está mal, debo poder manejar las sesiones desde cualquier lado". Every `ctx.ui.confirm`, `select` and `input` a session opens (an `editor` takes no signal, so it stays in the terminal) is published as `pendingQuestion` (`kind: "prompt"`) with a `toolCallId` naming that dialog, its title as `question`, its message (confirm) as `header`, its choices as `options` (confirm: `Yes`, `No`; select: its options), `custom: true` for input and editor, and `terminalOnly: false`.
- **S2 Answering a dialog.** `answer_question` with `via: "session"` and that `toolCallId` answers the dialog exactly as the terminal would (confirm Yes/No, a select option, input/editor text) and closes it in the terminal. A dialog answered once (from either side) is never answered again: a later answer gets `question_mismatch`.
- **S3 Consent too.** Owner (L3): "Dale, avanzá con todo en ambos repos" after the proposal "Los permisos de herramientas, el consentimiento de revisión y estas confirmaciones serían igual de contestables desde Neuros." Review consent (its TUI component and its select fallback) is published with its three choices and answered the same way; a provider consent relayed through an ask tool (`granted` / `declined`) is answerable through `via: "session"` too.
- **S4 Unchanged.** The ask tool key path (`answer_question` without `via`) and every other action keep today's behavior. A dialog closed by its own signal or timeout is withdrawn from the snapshot.
- **S5 Docs.** docs/desktop-feed.md describes the new publication and answer rules.

## Tasks

- T1 [x] S1, S2, S4 — dialog registry + `ctx.ui` wrapper in the desktop feed; publish and answer extension dialogs; tests. Route: inline. Risk: item 2 (an approval channel for guards). Commit: e761d9601
- T2 [x] S3 — review consent component/fallback and relayed consent answerable; tests. Route: inline. Risk: item 2. Commit: 752be1d80
- T3 [x] S5 — docs/desktop-feed.md, gentle-shell-desktop.md, desktop-rpc.md. Route: inline. Commit: 1cde0eea5
- T4 [x] all — independent verification (security guard change). Route: delegated verify. No blockers.

## Log

- L1 (2026-12-14, owner, verbatim): "Eso está mal, debo poder manejar las sesiones desde cualquier lado" — about Neuros showing "Authorize foreign clone subagent · Solo se responde en la terminal de la PC" and refusing a message with "Answer the open question first."
- L2 (2026-12-14): proposal accepted: add a remote answer action in Gentle Shell for confirmation dialogs, consent included, used by Neuros with its decision card.
- L3 (2026-12-14, owner, verbatim): "Dale, avanzá con todo en ambos repos".
- L4: map. Pi wraps the shared `ctx.ui` once (`runner.wrapUIPromptContext`) and every extension reads the same object (`ctx.ui` getter returns `runner.uiContext`); dialogs take `{ signal }`. Seam: wrap that object's `confirm/select/input/editor` in the desktop feed, race the real dialog with a remote answer, abort the loser. The main checkout holds another session's staged work, so this runs in its own worktree.
- L5: T1 committed `e761d9601`. While doing T2: the inbox cannot tell Neuros from any other process of the same user, the agent's own tools included (lib/desktop-feed-actions.ts header: the gentle-ai.ts path guard is best effort). Answering consent and confirmations through it lets a misbehaving agent approve its own dialog. Stopped T2 (uncommitted: relay detection removed, consent tokens accepted) to ask the owner how to handle it.
- L6 (2026-12-14, owner choice): "Aceptar el riesgo (Recommended)" — everything is answered from Neuros; same trust as today's ask answers and send_prompt; the gentle-ai.ts path guard stays. Docs must say so.
- L7: T2 `752be1d80`, T3 `1cde0eea5`. Tests: on this Windows host tests/desktop-feed.test.ts hangs and 8 feed/RPC tests fail on origin/main too (path and symlink tests); the same set fails with these changes, every new test passes. Typecheck: no regressions. Escalation confirmations stay local by construction: the inbox runs one action at a time, so an answer waits behind the escalation it would confirm.
- L8: verifier: all S# PASS, no blockers. Native review (risk, reliability) granted by the owner, approved and acknowledged; advisory follow-ups: a host dialog that rejects on abort would lose a remote answer (race), the process-wide registry is not filtered per session, maintenance authorizations relayed by ask tools are now answerable too (covered by L6).
