# 3314 review consent policy
Issue Gentleman-Programming/gentle-shell#3314 (status:approved, narrowed scope by maintainer). Branch feat/3314-super-yolo-rdd-consent, PR from fork achede22/gentle-shell to upstream.
#3409 per-candidate skip is a follow-up, not in this PR.

## Specs
S1. "Do **not** change Super Yolo semantics (docs and `yolo-session-policy` promise review consent stays separate; Super Yolo is a session mode, not a policy)."
S2. "Add a single **review consent policy** in `/gentle:rdd` (global, overridable per clone), mapping risk level → `ask | approve | decline`. Default stays `ask` (today's behavior)."
S3. "Presets: `manual` (default), `risk-based` (#3624), `unattended` (#3314: approve medium/high). `unattended` is explicit opt-in."
S4. "Nothing changes for users who don't configure it."
S5. "Resolution clone > global, shown in `/gentle:rdd` and status with its source."
S6. "Auto-approve goes through the same consent envelope/digest and is recorded; no parallel path."
S7. "Unknown/unassessable risk always asks."
S8. "Opaque-token decisions and maintenance/recovery stay human; grants never cross repositories."
S9. "Approving a review never authorizes delivery or findings; kill switch and explicit decline still work."
S10. "Docs updated: `docs/yolo-mode.md`, `docs/permission-modes.md`, the "consent remains" label."
S11. "Tests for the three presets, the cross-repo boundary, and "approved review ≠ delivery authorization"."

## Tasks
- [x] T1 S2-S5,S7 policy store + resolution (clone>global, presets, unknown->ask) — inline — commit: 55746b3e4
- [x] T2 S6,S8,S9,S11 wire into consent flow at presentReviewConsentUi selection point, recorded, same digest — inline — commit: 5fc44a3d7
- [x] T3 S5,S10 /gentle:rdd UI + status source, docs, label wording — inline — commit: 914aeddc7
- [ ] T4 PR to upstream as achede22 (user decides push/PR timing: authorized by user "hazlo") — commit:

## Log
L1 (user) "Hazlo, te aviso, que al terminar, vamos a seguir con este otro issue, con su PR https://github.com/Gentleman-Programming/gentle-shell/issues/3318, sigo lo que recomiendas" (recommendation: #3409 as follow-up; 3 commits; PR as achede22).
L2 Maintainer comment on #3314 narrowed scope to S1-S11 (above).
L3 Independent verification (gentle-ai-verify, Risk: item 2): S1-S11 met; findings F1 (clone policy file writable by model tools), F2 (unsafe clone store fell through to global), F3 (global file trust, temp symlink), misleading notice on gated answers: fixed with regression tests. Native review: reviewer model nan/deepseek-v4-flash exhausted its output budget on reasoning for review-reliability (stopReason length), no verdict; not retried (automatic_retry false). Full suite: 3 failures also present on pristine origin/main (review-relay-transport-agent, package-files, verify-package-files: Node 26 runtime whitespace / local lens model).
L4 Slice note: ~1000 authored lines over 6 commits (about half tests); PR kept as one reviewable unit because policy, flow and UI only make sense together; #3409 left as follow-up.
