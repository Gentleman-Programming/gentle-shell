# 3983 Desktop RPC profile actions (B2 over RPC)

Expose the terminal's existing B2 profile behavior over Desktop RPC so gentle-shell-gpui can consume it (gpui#1405). Reuse the panel code paths (`runProfilesPanelAction`, `updateProfilesFile`, `refreshSavedDefault`, revision checks); add no new rules. Issue: #3983. Tracking: #2716.

## Specs

- S1 `apply_profile` accepts an optional `draft` (the edited definition: routing config, orchestrator mode, Controlled Engineering) plus `base`, the saved definition it was edited against (`null` when there was none); the Shell derives the terminal's baseline and revision (`profileRevision`) from `base`. Requests without `draft` behave exactly as today, byte for byte (params, confirmation text, token, results).
- S2 `mode: "session"` with a `draft` whose routing differs from the saved profile binds the private snapshot, the same as terminal Use with unsaved edits; a routing-only draft writes nothing to `profiles.json`, `models.json` or `settings.json`. A changed orchestrator mode or Controlled Engineering is persisted first (saved routing, checked against `base`), like terminal Use.
- S3 `mode: "default"` with a `draft` requires `save: "draft"` (Save and make default: saves the draft, then the guarded global apply) or `save: "saved"` (Make the saved version default: applies the saved definition, writes no draft). The confirmation token covers the draft. When the profile changed in another session since the given revision, the request is refused with a stale result and nothing is written. Pinned repositories stay repo-scoped as in the terminal.
- S4 New `save_profile` saves one profile with the terminal's per-profile merge and stale refusal (#3739, #3852): other profiles in the store are untouched; a stale `base` is refused and nothing is written. When the profile is the current default, the save comes first (as in the terminal) and the answer offers the #3851 routing refresh as a token confirmation: approved (resend with the token) refreshes global routing; declined (no resend) keeps the save and reports that global routing was not refreshed (terminal text: "The global routing was not refreshed; Make default refreshes it.").
- S5 One new capability is advertised so clients send `draft` / `save_profile` only to a Shell that has them. Older request shapes keep working.
- S6 `docs/desktop-rpc.md` documents the new params, method, results and capability.

## Tasks

- T1 [done] S1-S6 route: one writer (gentle-ai-worker), test-first; risk item 3 -> independent verify + native review. commits: c22826e38, 0358506cf

## Log

- L1 Juan (2026-12-18): "si, estoy de acuerdo. Capaz los issues que crreemos allá que referencien nusetro tracking/epic de este laburo acá en gentle-shell?" / "si dale" (start the PR for #3983). Design agreed: gpui consumes the Shell instead of reimplementing; `apply_profile` gets an optional draft, a per-profile `save_profile`, one capability; no new rules.
- L2 Evidence: `applyDesktopProfile` (extensions/gentle-ai.ts:7328) passes only the saved config to `runProfilesPanelAction`; B2 draft paths (`saveDraft`, `checkSavedProfile`, `savedDefault`, `refreshSavedDefault`) live in `openProfilesPanelLoop` and are unreachable over RPC. `set_config` profiles is a whole-file revision guard.
- L3 Design decisions (parent, worker q1): draft carries `base` (the saved definition edited against) instead of an opaque revision, so the Shell derives the terminal's profileRevision and no new read surface is needed; session Use with a workflow toggle (orchestrator mode / Controlled Engineering) persists it revision-checked like terminal Use, routing-only drafts write nothing; save_profile saves first, then returns the refresh confirmation (approve = resend with token, decline = nothing), matching the terminal's #3851 order.
- L4 Independent verify (c22826e38): S1 S2 S4 S5 met; terminal unchanged (423/423). Defect: save_profile writes while the Desktop apply gate is held. Docs over-claim stale for routing-only session drafts and misstate omitted draft options. Worker risks (a) rollback after approved resend, (b) shared refresh token: acceptable, document; (c) no profile_applied event: acceptable. Fix round requested.
- L5 Native review approved: review-af5279f51fefc519 (advisory R3-001 refuted: normalizeModelConfig returns an object for every plain object, and parseDefinition checks isPlainObject first). Full suite 12738/0, types 0; maintainer desktop-rpc suite fails 10/13 identically on main (offline Pi without a model), so the save_profile entry there is unverified locally.
