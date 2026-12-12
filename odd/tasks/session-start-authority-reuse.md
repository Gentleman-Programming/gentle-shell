# Session start performance

Objective: stop the session-profile integration from re-reading the session at startup without weakening its consistency checks.

Branch: built on `origin/main`. Test runner: the repository's own `node --experimental-strip-types --test` commands.

## Unit 1 — reuse one authority read for the startup warning

`readSessionProfileAuthority(manager, observed?)` publishes the outcome it already corroborated, and `notifySessionProfileProblem(ctx, outcome?)` uses it instead of refreshing again. A resume of a session that carries a profile record parses the session file twice instead of three times. On a session without a record the authority read returns early through `noProfile()`, so the warning keeps its own refresh; the saving does not apply there.

Scope: `extensions/gentle-ai.ts`, `lib/session-profile-authority.ts`, `tests/session-profile-extension.test.ts`.

Risk: low. The warning path only gains its outcome earlier; the fallback re-read is kept and covered by a test.

Evidence:
- RED before the change: `resuming a saved profile avoids redundant authority and warning refreshes` exited 1 with `expected at most 11 branch reads on resume, got 15`.
- New behaviour tests: a resumed session with an invalid record and one with a newer-version record each warn exactly once, with the exact message and `available: false`; tree navigation, which captures no outcome, still warns through the fallback re-read. Load-hook mutations showed each test fails when its behaviour breaks.
- `tests/session-profile-extension.test.ts`: 63 passed on this branch.
