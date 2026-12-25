# Session start performance

Objective: stop the session-profile integration from re-reading the session at startup without weakening its consistency checks.

Branch: built on `origin/main`. Test runner: the repository's own `node --experimental-strip-types --test` commands.

## Unit 2 — observe the branch twice per refresh, not four times

A profile `refresh()` captured the branch four times: `capture()`, the reader's pre-read read, the reader's post-read recheck, and `capture()` again inside `stable()`. Two of those pairs guard the same interval with no `await` between them.

The disk reader now exposes an internal `readCapturedSessionProfileDisk()` that takes the controller's pre-read capture and returns a post-read recheck; `refresh()` takes one capture before the disk read and one after it, and uses the second for both source stability and preflush. The append path keeps its own captures around the write, and `readSessionProfileDisk()` keeps its public contract and result shape.

Scope: `lib/session-profile-append-controller.ts`, `lib/session-profile-disk-reader.ts`, `tests/session-profile-append-controller.test.ts`.

Risk and assumption, stated in the code: this holds only if reading the session manager has no side effects. Between the dropped captures nothing awaits and the file read is synchronous, so no interleaving is possible, and Pi's `getBranch()` is a pure walk that returns a fresh array. A cheap proxy such as the leaf id cannot restore the guarantee: a getter that mutates what it reads makes every observation of the same source equally suspect. The post-read throw reason becomes `unobservable-source` instead of `unserializable-source`, still indeterminate and granting no authority.

Evidence:
- RED before the change: `a saved-session refresh reads the branch once before and once after the disk read` failed with `[before, before, after, after]`; GREEN gives `[before, after]`.
- Preserved behaviour: a session, file or same-length branch-content change during the read still returns `source-changed`; a throwing post-read capture returns `unobservable-source` and revokes a pending state.
- Suites on this branch: disk reader 33, append controller and integration 117, extension and authority 73, all passing. Thirteen `tests/session-profile-*.test.ts` files: 367 passing.
- Native review of this unit approved with no blocking findings.
