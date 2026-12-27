# Profiles B2/B3 follow-ups

Small follow-ups from the native reviews and live runs of B2 (#3845: #3948-#3951) and B3 PR1 (#3929: #3989). Track B of #2716. One PR; KISS: no new state, no new rules.

## Specs

- S1 B2 review R3-pin-saved-only-uncovered: "The repository-pin branch of apply-global now has new behavior that none of the supplied automated tests exercise. The saved-only path reads the profiles store, throws when it is invalid, and treats a missing store as an empty file. It then runs the revision check and returns without a write on conflict." Add tests for Make default in a pinned repo: Save and make default and Make the saved version default stay repo-scoped (pin rewritten, no global routing, models.json, settings.json or active marker written); a stale revision refuses with no write.
- S2 B2 live run: "In E and G the confirmation says '…and attempt to switch this session to that orchestrator model', but the session was explicitly bound, and its JSONL did not change after Yes." The Apply profile confirmation must not claim it will try to switch this session when that apply keeps the live session (bound session or winning pin, `keepLiveSession`). Wording only; behavior unchanged.
- S3 Juan dogfooding of B2 (pinned repo, Make default with edits asked only which version, no global confirmation): in a repository with a winning pin, the Make default version question says the choice applies only to this repository's pin.
- S4 B3 fix review R3-bind-tag-guard-untested: "The no-digest (legacy) branch is the one that should produce the 'cannot tell' wording from the spec, so it is the most valuable to cover." Add a test: same process, draft kept before Use on a legacy binding without a source digest, source changed from outside -> the next Save asks with the "cannot tell" wording, never claims unchanged/verified; Cancel leaves bytes.
- S5 Help text/docs updated where S2/S3 change user-visible text.

Out of scope (recorded, not fixed): after Overwrite plus a further edit, a later save of the plain snapshot copy asks again; fixing it would need new state.

## Tasks

- T1 [done] S1-S5 route: one writer, test-first; risk item 1 (stored profile/pin writes) -> independent verify + native review. commit: see below

## Log

- L1 Juan (2026-12-19): "2. encargate 3. encargate" (B2 and B3 follow-ups).
