# Git identity drift recovery guidance

Objective: a session whose Git repository is replaced mid-session (nested `git init`) keeps failing closed, but every guard names the supported recovery and a regression test proves `/reload` restores it.
Branch fix/git-identity-recovery-guidance · single PR · `pnpm test`, `pnpm run typecheck`, `pnpm run check:runtime-modules`.

## Specs

- S1. «arreglemos el problema de raiz con pr y merge» — the three guards that rejected writers, readers and review after a nested `git init` stay fail-closed and state how to recover:
  - `Writer session Git authority changed before admission.` (extensions/gentle-agents.ts)
  - `Session Git identity changed; cannot register a worktree.` (lib/session-worktree-registry.ts)
  - `Session Git authority or lifecycle changed; cannot prepare its review repository.` (extensions/gentle-ai.ts)
- S2. A session reload (shutdown, then startup) rebinds the session to the repository now at its cwd; a test proves it and fails without the reload.
- S3. The established-identity protection (#1567, #656; odd/tasks/rdd-non-git-bootstrap-parity.md) is unchanged: no in-place adoption of a replacement clone.
- S4. docs/gentle-shell.md describes the behavior and the recovery.

## Tasks

- T1 S1-S4 · inline · guidance constant, three guard messages, tests, docs · this commit

## Log

- L1 arreglemos el problema de raiz con pr y merge
- L2 Observed in the big-school-temario session: after `git init` inside ~/work/big-school-temario (enclosed by the ~/work repository), worker admission, explore/verify launches and committed-only review all failed for the rest of the session with no recovery hint.
- L3 RED: the three new message assertions failed with the original texts. GREEN after adding SESSION_GIT_DRIFT_RECOVERY. Control: removing the reload from the recovery test makes it fail.
- L4 Checks: `pnpm run typecheck` 0 diagnostics; `pnpm run check:runtime-modules` matches; focused suites 453/0; `pnpm test` 12550 pass, 0 fail, 90 skipped. Independent gentle-ai-verify: S1-S4 pass, no blocking findings (non-blocking: guidance is conditional noise on lifecycle races; review recovery after /reload covered by code reasoning, not an end-to-end test).
