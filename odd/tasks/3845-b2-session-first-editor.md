# B2: session-first profile editor (#3845)

Issue: #3845 (status:approved, type:feature), unit B2 of epic #2716. Branch: feat/3845-b2-session-first-editor off main 41c94c22e (includes B1 #3843/#3844 and #3852).

## Specs

Quoted from #3845.

- S1 (section 1): "The screen keeps its profile tabs. Since #1064 it already opens on the tab of the profile this session launches with. B2 changes **what that tab shows** when the session runs a private snapshot" with "Table = the session's copy marked 'edited snapshot (not saved)'".
- S2 (section 1): "Only the `◉` tab of a snapshot session changes. **Every other tab keeps showing the saved definition.**"
- S3 (section 1): "The button name stays **Use in this session**."
- S4 (section 2): "**Per process**: close and reopen the screen, the drafts are still there" and "Drafts are kept per session and per profile tab, in memory, keyed like the other in-process stores (`Symbol.for` registry), so every extension entrypoint sees the same drafts."
- S5 (section 2): "A resume starts with no drafts." and "Leaving the screen with unsaved drafts no longer asks to discard them, because they are kept. The footer still shows `● N unsaved`."
- S6 (section 3), Make default with unsaved edits asks, with exactly these results:

  | Choice | Result |
  |---|---|
  | **Save and make default** | Writes the draft into the profile, then runs the guarded global apply (today's behavior, now explicit) |
  | **Make the saved version default** | Applies the saved definition. The draft stays a draft |
  | **Cancel** | Nothing is written |

  "Without unsaved edits, Make default works exactly as today, with no new question."
- S7 (section 4): "`r` replaces the table of the current tab with the saved definition, discarding that tab's draft or shown copy. It writes nothing and does not change what the session runs". "The footer hints gain `r revert` only while the table differs from the saved definition."
- S8 (section 5): the `◉` tab shows "Used in this session as an edited snapshot (not saved)."; the snapshot notice stays "Use in this session adopts the saved X once no unsaved edits are on screen."; `docs/readme-reference.md` gains the draft lifetime, the `◉` tab behavior, `r`, and the Make default question.
- S9 (section 6): every test goes through public interfaces (the panel loop, the routing table render, Use in this session, Save, Make default and the session record), covering the cases listed there.

## Decisions taken since the spec

- D1 (approved by Juan, 2026-12-11): keep both questions. #3852 (merged 2026-12-11) changed Make default. It now runs the same conflict check with or without edits, saves the draft in the same write as the claim, and only after the confirmation. B2's question (S6) comes before that existing confirmation, and the "Save and make default" choice keeps #3852's behavior. "Make the saved version default" applies the saved definition and is refused like any other stale screen when that definition changed in another session.
- D2: the spec says ctrl+c discards unsaved edits silently today. With S4 that no longer loses anything, so no extra prompt is added.
- D3: the conflict refusal from #3852 keeps the rebased draft on screen. That draft is one of the per-process drafts of S4 and survives closing the screen.

## Tasks

- T1 [done] (S4, S5): drafts per process, keyed in the `Symbol.for` registry; closing the screen keeps them; resume starts clean. Route: worker. Commit: 4f0c83f0b.
- T2 [done] (S1, S2, S3, S8): the `◉` tab of a snapshot session shows the session's copy. Route: worker. Commits: 3469b6d23, 4bb61868c.
- T3 [done] (S7): `r` reverts the current tab to the saved definition; footer hint. Commits: 3641ff9c2, 26ae7bd78.
- T4 [done] (S6, D1): Make default with unsaved edits asks between the three choices. Commits: aae0a3601, 8947795d1.
- T5 [done] (S8): docs alongside T1–T4 in 4f0c83f0b, 3469b6d23, 3641ff9c2, 26ae7bd78, aae0a3601 and 8947795d1. Final reference clarifies the pin path and tab round trip.
- T6 [done] (S9): real Pi test with two or more live tmux sessions (snapshot tab after resume, drafts across close/reopen, `r`, the three Make default choices, regression of #3852 scenarios). Route: parent-run. Tested commit: 8947795d1.

## Log

- L1 (Juan, approval to start B2 after #3852): "si"
- L2: #3852 merged as 690d4434c. Its Make default changes apply here (D1). Its conflict refusal feeds the drafts (D3).
- L3 (Juan): "1. mangengamos las dos\n2. ok\n3. ok\n4. pasame mensaje y se lo mando"
- L4 (Juan): "listo ahora sigamos conk el 1064". Fast-forwarded to ebf0a6846. Review T1, T2, T3 and T4 separately with tests and T5 docs, aiming at 400 lines each. T6 spans all slices.
- L5: T1 boundary 4f0c83f0b (783 changed lines). Panel lifecycle and stale-write guards must land together to avoid losing drafts. Includes the public regression tests and docs. Independent RED on ebf0a6846, GREEN on T1; 311/311, typecheck clean, review-3d3ac0fbb1f6738f approved. T2 starts separately.
- L6: T2 boundary 3469b6d23 + 4bb61868c. Independent decline regression RED then GREEN, 314/314 and typecheck clean. Reviews review-92c305aa40979414 and review-4eada935630cd8e5 approved. T6: verify first edit after resume and Use on untouched resumed snapshot.
- L7: T3 boundary 3641ff9c2 + 26ae7bd78. External save probe RED then GREEN. 322/322, typecheck clean. Reviews review-020276f734862ddc and review-7ad2f3550f0aebb7 approved. T6: check workflow-only revert and tab round trip.
- L8: T4 boundary aae0a3601 + 8947795d1. Workflow-only confirmation independently RED then GREEN. 330/330, types clean. Reviews review-da649a5a51432d29 and review-5e6bdb357fadad8c approved.
- L9: T6 passed on 8947795d1 with two real tmux Pi processes, isolated HOME/XDG and loopback provider. Close/reopen kept medium, fresh resume recovered the bound medium instead of draft low or saved high. Use retained the snapshot; r then Use bound saved high without a snapshot marker. Workflow-only revert restored organic. Cancel and No preserved hashes. Saved-only applied high and retained medium; save applied medium. Workflow-only No retained both edits. Concurrent saves preserved the other tab, stale global and pin actions refused without writes, and the old snapshot tab returned to saved low after rebinding. A scratch check initially looked for workflow inside routing; the corrected check compared both top-level maps. Both sessions closed.
