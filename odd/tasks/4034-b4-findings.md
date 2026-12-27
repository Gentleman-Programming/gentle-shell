# 4034 B4 findings: small profiles fixes

Fixes found by the B4 live acceptance run (#4034) on main f1d22743b (evidence /tmp/b4live.Q2fZHU/ev). One small PR; KISS, no new state.

## Specs

- S1 Verifier: "Unsaved count misses an 'inherit' pick. On an unset row, pick `inherit` in the model picker. The footer count does not go up, but `v` lists `gentle-ai-explore: not set → inherit` and Save writes `"gentle-ai-explore": {}`." The unsaved count keeps its documented per-field count (model, effort, tier, mode, Controlled Engineering); the count includes a route added or removed without field changes (`{}` ↔ not set) as one change, so an inherit pick on an unset row shows `● 1 unsaved` and Save no longer reports Nothing to save: it writes the `{}` entry.
- S2 Verifier: "Missing `models.json` is called unreadable. With no models.json, the refresh dialog says `…models.json could not be read, so existing routes are not listed`." A missing models.json is not an unreadable one: the dialog must say there is no global routing yet; an invalid file keeps the current wording. Wording only.
- S3 Verifier: "Cursor jumps after Compare. Closing Compare puts the cursor back on the Orchestrator row." After Compare (dialog or footer), the panel reopens with the same row selected.
- S4 Docs (docs/readme-reference.md): the header list (around the `name (session)`, `name (local)`, `name (repo)` lines) also documents `name (snapshot)`; the stale-snapshot paragraph says that when another session changed the profile since this screen showed it, the first Save is refused and the next Save asks.

Out of scope (separate issues 4035 and 4036): the pin/orchestrator statement in readme-reference (~1316) versus a pinned session running the pin's orchestrator; Save and make default showing its confirmation before the other-session refusal.

## Tasks

- T1 [done] S1-S4 route: one writer, test-first. commit: see PR

## Log

- L1 Juan (2026-12-21): chose "Un PR chico con lo de perfiles" for the B4 findings; pin/orchestrator and the early confirmation go to issues.
- L2 Worker found the unsaved count is per field by design (docs and #3929 tests), so it cannot equal Compare's per-route lines. Parent chose option A: keep the per-field count and also count a route added or removed without field changes. This fixes the real defect (an inherit pick on an unset row was reported as "Nothing to save." and could not be saved) without changing the documented contract.
