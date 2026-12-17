# Defect report (draft) — review capture tools reject the exact public STATUS collectBinding wrapper entries

Status: published as Gentleman-Programming/gentle-shell#3977 (OPEN). The target-host read-back confirmed the exact title and body. No labels, comments, PR or release were created; those remain separate decisions.

Issue: https://github.com/Gentleman-Programming/gentle-shell/issues/3977

Pull request: https://github.com/Gentleman-Programming/gentle-shell/pull/3978 (OPEN, base `main`, head `asael-ruvalcaba:fix/review-capture-status-bindings`). PR read-back confirmed title/body and no labels. No checks were reported at creation time; merge readiness is not claimed.

## Build and client context

- Defect first observed with an installed gentle-pi 5.3.0 client.
- Reproduced on the current gentle-shell `main` (gentle-pi 5.4.0) in a clean checkout.
- Platform: macOS arm64. Runtime: Node 26.13.0.

## Summary

The review STATUS tool publishes each collect binding as a one-key public wrapper object, `{collectBinding: "<canonical JSON>"}`. Both the wrapper entry and its inner canonical JSON string are documented tool inputs. The capture tools `gentle_review_capture` and `gentle_review_capture_group` accept the inner string but reject the exact public wrapper entries STATUS itself emits, so the documented capture step cannot be driven by forwarding STATUS's own output unchanged.

## Operation shape (sanitized; no raw argv or absolute paths)

1. A review lifecycle is opened; STATUS returns, among other fields, `collectBindings: [{collectBinding: "<canonical JSON>"}, ...]` — one wrapper entry per reviewer slot, in provider order.
2. The caller forecasts the review, then forwards the exact public wrapper entries to the capture tool: `gentle_review_capture` for a single slot, `gentle_review_capture_group` for the complete reviewer group.
3. The capture tool rejects the request. Nothing is captured and no review state changes; the caller must manually unwrap each entry to its inner string to proceed.

## Minimal JSON reproduction

STATUS output (abridged; the inner canonical JSON is shortened for readability):

```json
{
  "collectBindings": [
    { "collectBinding": "{\"name\":\"reviewer_result\", ...}" },
    { "collectBinding": "{\"name\":\"reviewer_result\", ...}" },
    { "collectBinding": "{\"name\":\"reviewer_result\", ...}" }
  ]
}
```

Caller forwards the exact entries above, with the lineageId from the same STATUS, to the group capture tool:

```json
{
  "lineageId": "<exact lineageId from the same STATUS>",
  "collectBindings": [
    { "collectBinding": "{\"name\":\"reviewer_result\", ...}" },
    { "collectBinding": "{\"name\":\"reviewer_result\", ...}" },
    { "collectBinding": "{\"name\":\"reviewer_result\", ...}" }
  ]
}
```

## Expected behavior

Forwarding the exact public STATUS wrapper entries must capture exactly like forwarding their inner canonical JSON strings: same request bytes, same capture result, same subsequent STATUS roundtrip — indistinguishable observable behavior.

## Actual behavior (exact public failure messages)

- Single (`gentle_review_capture`, one wrapper entry): rejected with status `capture-binding-rejected` and message `collectBinding is missing or stale for current STATUS`.
- Group/refuter (`gentle_review_capture_group`, the wrapper array): rejected with status `capture-group-rejected` and message `collectBindings must be the complete distinct current reviewer group in exact provider order`.

The rejection is fail-closed: `mutation_performed=false` and no state is stored or altered. Provider authority is preserved throughout; the mismatch is purely in facade normalization — the parser serializes the wrapper object while the authority comparison expects the inner collect-input JSON, so the wrapper's extra `collectBinding` layer makes the digests differ.

## Existing inner-string controls (unchanged and working)

- Forwarding `status.collectBindings.map(entry => entry.collectBinding)` — the inner strings — captures correctly; this path is covered by existing tests.
- The full STATUS→forecast→acknowledged capture→STATUS self-roundtrip with inner strings is unchanged.

## Proposed fix (small)

A single normalization helper used by both capture parsers: if the argument is a record with exactly one key `collectBinding` whose value is a string, unwrap it to that string; every other shape (inner strings, raw collect objects, malformed, multi-key or wrong-key values) keeps the previous serialization path. Only two call sites change (the single and group parsers). No authority, ordering, canonicalization, lineage, revision, consent or delivery logic is touched.

### Focused GREEN evidence

- The four previously failing wrapper cases — single/group/refuter relay scenarios plus the native single-capture case — now pass, and each is asserted equivalent to the inner-string path step by step and launch by launch.
- Existing inner-string controls pass unchanged: relay suite 6/6 (existing controls plus new wrapper equivalence), native capture suite 2/2 (existing one-slot control plus wrapper case), JSON argument parsing suite 15/15.
- Additional focused suites observed green after the change: 49/49 last-event closure/restart/sidebar, 233/233 routing/transport/controller, 64/64 host relay.
- Independent read-only validation confirmed: wrapper and inner inputs produce identical requests; extra-key objects, `{}`, `{`, numbers/arrays and wrong-key values keep their previous paths. Advisory (no action required): a wrapper with an empty inner string now rejects earlier via the non-empty check instead of the missing/stale check — both outcomes fail closed.

## Not claimed fixed — environment limitations

- The full unit suite is NOT green and this report does not claim otherwise: the baseline run reported 12631 tests, 12398 pass, 124 fail, while the candidate reported 12635 tests, 12402 pass, 124 fail. Both runs contain the same 124 pre-existing failures, with zero new and zero removed failing test names. The four new wrapper tests account for the four additional passes. Provider-contract and runtime-harness checks pass in both runs.
- Typecheck was not executed: no TypeScript compiler was available in the environment used.

## Existing issue and PR lookup (open + closed)

A completed open+closed lookup found no equivalent open issue and no open or merged PR for this exact public-wrapper normalization defect:

- **#3830 (open)** covers correction-plan and targeted-validation slots, not the ordinary public STATUS wrapper entries reproduced here.
- **#3677 and #1154 (closed)** cover retained-route, transcription and re-encoding families. #3677 was fixed by #3734 with mismatch digests; it does not accept or normalize the public wrapper object.
- **#2108 (closed, unmerged)** addressed array ordering, not the extra wrapper layer, and was withdrawn.
- **#693 and #694 (closed, not planned)** proposed file/group handles instead of full binding echoes. They do not fix the wrapper mismatch, although their closing notes explicitly invite a concrete bug report.

Conclusion: file this as a new, narrowly-scoped bug rather than a duplicate comment. Related issues may be linked for context without claiming shared causality.

## Out of scope (caller mistakes, not part of this defect)

- Malformed JSON arguments — `{`, `{}` — passed as collectBinding input are caller errors and fail closed both before and after the fix.
- The `intendedUntracked requires select` failure is a caller input error.
- Reviewer payload `inspection.findings` schema failures are a separate reviewer-schema issue.

## Rollback

Revert the single commit that adds the helper and its two call sites. The change is purely additive normalization at parser level; reverting restores the previous behavior exactly (inner strings only). No migrations, stored-data or configuration changes are involved.
