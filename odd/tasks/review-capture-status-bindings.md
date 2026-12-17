# Fix — STATUS collectBinding wrappers in review capture tools

Accept the exact public STATUS wrapper `{collectBinding:"<canonical JSON>"}` in `gentle_review_capture` and `gentle_review_capture_group`, preserving every existing inner-string path and provider authority rule.
Base: clean `main` `a19353596` (gentle-pi 5.4.0); installed evidence came from gentle-pi/gentle-ai 5.3.0. Branch `fix/review-capture-status-bindings`; checkout authorized by the user at `/tmp/gentle-shell-fix`.

## Specs

- **S1** (user): "vamos con ambos, corregir esa integracion y preparar un reporte con evidencias"
- **S2** (observed public contract): STATUS emits `collectBindings: [{collectBinding: "<canonical JSON>"}, ...]`. Passing those exact public entries to the group tool currently fails with `collectBindings must be the complete distinct current reviewer group in exact provider order`.
- **S3** (compatibility): existing `entry.collectBinding` string inputs and every existing STATUS→forecast→acknowledged capture→STATUS self-roundtrip must remain unchanged.
- **S4** (authority): normalization only unwraps the public envelope. It must not alter canonical JSON, lens/provider order, lineage, revision, target, repository context, submission, correction, consent or delivery behavior.
- **S5** (report): prepare a privacy-scrubbed defect report with version/build, minimal reproduction, expected/actual behavior, evidence and rollback. Do not publish an issue, comment, PR or release without a separate user decision.

## Evidence and causal invariant

- Session record lines 670/703/739/751 show identical fresh STATUS payloads for `review-97c2339c5cf3c286`: three materialize bindings in risk/readability/reliability order.
- Session line 744 forwarded the exact public wrapper entries; line 747 rejected them. `parseReviewCaptureGroupParameters` serializes each object wrapper, while `selectExactReviewCaptureGroup` compares against the inner collect-input JSON. The wrapper adds an extra `collectBinding` layer.
- Existing tests map `status.collectBindings.map(entry => entry.collectBinding)` before capture, proving the inner-string path but leaving the public object path uncovered (`tests/review-one-call-reviewer-requests.test.ts:131-140`).
- Single capture has the same object-vs-wrapper normalization seam; malformed `{` and empty `{}` attempts are caller errors and are NOT part of this fix.
- `intendedUntracked requires select` was also caller input error and is explicitly out of scope.
- Reviewer payload `inspection.findings` is a separate reviewer-schema failure and is explicitly out of scope.
- Focused baseline on current main: 5 targeted tests pass, including single/group/refuter host-relay parity, public STATUS binding revalidation and unchanged one-slot capture.

## Tasks

| ID | Spec | Task | Commit |
|---|---|---|---|
| T1 | S2, S3 | Add failing single/group tests that forward the exact public STATUS wrapper entries; observe RED | se integra en T2 |
| T2 | S2, S3, S4 | Normalize only the one-key STATUS wrapper in single and group parsers; preserve strings and all authority comparisons | pending |
| T3 | S3, S4 | Run focused self-roundtrips, full suite, independent read-only validation and native assess | pending |
| T4 | S1, S5 | Write sanitized defect-report draft and final evidence/rollback; no publication | pending |

## Log

- **L1** (user): "vamos con ambos, corregir esa integracion y preparar un reporte con evidencias".
- **L2** (authorization): user selected `/tmp/gentle-shell-fix` for the source checkout. No write outside that checkout and the session temp area is authorized; no GitHub publication is authorized.
- **L3** (ownership): the defect is in gentle-pi's facade normalization, not native gentle-ai authority. The public STATUS wrapper and inner canonical string are both documented tool inputs, but only the inner string self-roundtrip was covered.
- **L4** (baseline): current main `a19353596`; 5 focused tests green after reusing installed dependencies. Initial runner failed because Node refuses type stripping under node_modules and production deps lacked pi-ai; the `/tmp` checkout plus existing Homebrew dev dependencies resolved the runner without installing packages.
- **L5** (T1): worker `mxry8p92-f-eg3y`; parent reproduced RED exit 1 in both suites. Single wrapper: `capture-binding-rejected` / `collectBinding is missing or stale for current STATUS` with wrapper digest vs inner digest. Group/refuter: `capture-group-rejected` / `collectBindings must be the complete distinct current reviewer group in exact provider order`. 4 wrapper cases fail; all 4 existing inner-string controls pass (neighbor one-slot + T8 single/group/refuter). Tests forward the facade's own STATUS objects, not hand-built fixtures; wrapper-vs-inner steps and normalized launches are pinned for post-fix equivalence.
