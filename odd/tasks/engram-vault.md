# Engram Vault in Gentle Shell

Objective: unlock an Engram credential vault once from a human-only panel, switch entries on per session, and give the agent tools that use a switched-on entry without ever seeing a credential or a session token.
Branch: `feat/engram-vault` (worktree `C:\Users\devel\gentle-shell-worktrees\engram-vault`, base `main` 20da3c523). Delivery: `ask-on-risk`. Runner: `node --experimental-strip-types --test <file>` for focused tests, `pnpm test` for the suite.

## Specs

User requirements, verbatim:
- "que funcionen como secrets, digamos, pero que no se puedan de ninguna forma leer con el agente de inteligencia artificial ni filtrar de ninguna manera"
- "deberían funcionar como switches que le van permitiendo accesos. A ver, por defecto están todos apagados [...] si nosotros activamente los activamos y los permitimos, que los pueda utilizar"
- "Debería poder configurarla desde un panel que me debería permitir configurar qué permisos le doy a mis sesiones"
- "a mí tampoco me gusta que el agente de inteligencia artificial me ande molestando todo el tiempo diciéndome, ¿puedo usar esta contraseña?"
- "esto debe andar en los 3 OS"
- Accepted decision: the panel asks for the passphrase once, with hidden input; Gentle Shell starts the broker as a child process; afterwards switches change without more questions.

- **S1** Broker client (`lib/vault-broker.ts`, no Pi imports): starts `engram vault serve --stdio` through an injectable launcher, writes the passphrase line once and keeps it in no field, speaks stdio protocol version 2 (L5), awaits the ready or error line (bounded), matches answers by id (bounded per request), exposes session/grant/revoke/grants/entries, stops by closing stdin (kill after a grace period). A child that exits or errors fails pending and later requests and reports locked. No passphrase or token in any error.
- **S2** Process state (`lib/vault-state.ts`, globalThis Symbol): broker, vault directory, per-session vault session name (`gs-` + 32 hex of sha256(session id)) and lazily created token, in memory only, kept per session id for the life of the broker (cleared on lock or broker exit, L6); broker stopped on `session_shutdown` with reason `quit` and by stdin close on process exit.
- **S3** Human-only `/gentle:vault` (TUI): hidden passphrase input (bullets) when locked; entries with kind, destination and ON/OFF for the current session when unlocked; toggling grants or revokes; `changed` entries shown OFF with a note; "Lock vault" stops the broker. Arguments ignored and never echoed. Non-TUI reports that the panel needs the terminal UI. Customize → Editor has a Vault row that opens the same panel after its card closes.
- **S4** Agent tools `vault_entries` and `vault_ssh` (token only in the `engram vault ssh` child's environment, command as one argument after `--`, abort kills the child, output capped with Pi's `truncateTail`, refusal is a tool error, no permission prompt).
- **S5** Guard in the `tool_call` path right after the sensitive-path check, while unlocked: vault-directory paths and shell words, and direct `ssh`/`scp`/`sftp` in command position, blocked in every mode. Locked: nothing changes. Lexical, bypassable, documented as such.
- **S6** No `SSH_AUTH_SOCK`/`SSH_AGENT_PID` in Gentle Shell's process environment while unlocked (removed after the broker is ready, restored on any lock), so every shell started meanwhile lacks them (L6).
- **S7** Docs: README "Engram Vault", docs/permission-modes.md, capability table; honest limit as in Engram's VAULT-DESIGN.md.

## Tasks

| ID | Specs | Route | Status | Evidence |
|----|-------|-------|--------|----------|
| T1 | S1 | delegated writer | done | tests/vault-broker.test.ts RED (module missing) then 11/11 |
| T2 | S2-S4 | delegated writer | done | tests/gentle-vault.test.ts 13/13 (written after the extension code), tests/yolo-customize.test.ts Vault row |
| T3 | S5 | delegated writer | done | tests/vault-guard.test.ts: locked cases passed before the change, unlocked cases RED (4 failing) then 15/15 |
| T4 | S6 | delegated writer | done | tests/vault-env-scrub.test.ts: pi-pretty unlocked case RED then 4/4 |
| T5 | S7 | delegated writer | done | structural readback |
| T6 | S1-S7 | delegated writer (verifier correction batch) | done (commit 660cff728) | L6; B1 RED: tests/gentle-vault.test.ts sessions test failed against the Go-faithful fixture; F2 RED: heap-snapshot test failed before the unlock restructure |
| T7 | S2, S4 | delegated writer (review advisory follow-ups) | done | L7; tests/gentle-vault.test.ts (new tests failed on the missing export before the change) |

Risk: item 2 (credentials, guards), item 3 (process environment and existing tool behavior), item 4 (child process handling).

## Log

- **L1** (2026-12-09, user, verbatim): the requirement strings quoted under Specs.
- **L2** (2026-12-09) Design decisions where the brief was silent:
  - The extension is a new top-level entry, `extensions/gentle-vault.ts`; it registers nothing in subagents (`GENTLE_PI_AGENTS_CHILD=1`).
  - `vault_ssh` pre-checks the grant list (granted and not `changed`) and the entry kind before starting a process, so "not switched on" and "locked" come back without a child; the broker still enforces.
  - `vault_ssh` returns a normal result with `exit status: N`, stdout and stderr for any remote exit status; only an `engram vault:` refusal (exit 1, empty stdout) becomes a tool error. Any occurrence of the token in the output is replaced by `[redacted]`.
  - The panel uses `ctx.ui.select` in a loop; the passphrase is a `ctx.ui.custom` overlay that renders bullets.
  - Session state follows `ForeignTargetGrants`: one current session per process; switching to another session id drops the in-memory names and tokens. Grants stay on the broker under the stable name until lock or exit.
  - The broker is stopped only on `session_shutdown` reason `quit`; reload, new, resume and fork keep it (the process keeps running). Process exit closes its stdin, which stops it.
  - Bounded waits: 30 s for the ready line (PBKDF2 on a slow machine), 15 s per request; a missing answer locks the vault, because answers are ordered and a stuck broker cannot be trusted.
  - The broker's stderr is ignored (`stdio: ignore`); its error line on stdout is what the user sees.
  - Guard: words are normalized with the desktop-folder guard's helper (`/c/...`, `//?/`, backslashes, case folded); `NAME=value` words before the program are skipped; the program's last `/` or `\` component, lowercased, without `.exe`, is compared to ssh/scp/sftp. Path tools without a path input (default cwd scope) are not checked.
  - Auto mode: `vault_ssh` is not added to the classifier's owned-control list; the independent check still looks at the remote command. It never prompts the user.
- **L3** (2026-12-09) Environment scrub coverage: covered are the background job tools (`bash_background`, `monitor`, through `withVaultEnvScrub` around Pi's local shell operations in `extensions/gentle-agents.ts`) and the bundled pi-pretty `bash` (spawn hook on the factory Gentle Shell already passes in a bundled install). Not covered: Pi's native `bash` (the default while quiet tools are on): replacing it would lose Pi's `shellPath`/`shellCommandPrefix` settings; pi-pretty outside a bundled install (its deps must stay unchanged, pinned by tests/pi-pretty.test.ts); subagent processes; the user's own `!` commands.
- **L4** (2026-12-09) Not covered: subagents (separate processes where the vault is locked; their tool calls are not guarded and keep the SSH agent variables); a guard for path tools scoped by default to a cwd inside the vault; Windows OpenSSH agent named pipe (no variable to remove).
- **L5** (2026-12-09, coordinator) The broker's stdio protocol changed to version 2 after a security finding (on Linux another process of the same user can open the pipe through `/proc/<pid>/fd`). Authoritative text: Engram docs/VAULT.md, "Driving the broker from a harness", checked against cmd/engram/vault_stdio.go. Implemented: stdin line 2 is a per-start channel key (32 random bytes, 64 lowercase hex, memory only); every later line both ways is `<mac> <json>` with HMAC-SHA256 over the raw 32 key bytes and the labels `engram-vault-stdio req
` / `engram-vault-stdio resp
`; replies verified with `timingSafeEqual`; an unverified line, or a verified one that answers no pending request (the broker's id-0 refusals), locks the vault and kills the broker without acting on it; a bare first line is a failed start; ids strictly increase from 1; `session` sends `token_sha256` and the client generates the token. Tests: tests/vault-broker.test.ts (19), tests/gentle-vault.test.ts updated. Observed against the real binary (scratchpad `bin/engram.exe`) with `ENGRAM_DATA_DIR` set to an empty temp directory: it answered a signed line `<mac> {"error":"no vault found; run \"engram vault init\""}`, and the client verified it and reported `Vault unlock failed: no vault found; run "engram vault init"`. Not added as a test: the repository has no convention for tests that skip when an external binary is absent (tests/devbinary is a separate, Gentle AI-specific lane).
- **L6** (2026-12-09) Correction batch after the independent verifier (blockers B1, B2; follow-ups F1-F6):
  - B1: the broker refuses a second `session` under the same name and Pi's `/resume` builds a new session manager, so names and tokens are now kept per Gentle Shell session id until lock or broker exit (no manager tracking). The fake broker refuses duplicate names like Go. Verifier probes G1/G1b are regression tests in tests/gentle-vault.test.ts.
  - B2: Pi's bash (native and the bundled pi-pretty one, which calls the same `createBashToolDefinition(cwd)` without options) and background jobs (`createLocalBashOperations` without `env`) all build their environment from `process.env` at call time (`getShellEnv()` in Pi's dist/utils/shell.js). So the per-tool scrub was removed and extensions/gentle-agents.ts and extensions/pi-pretty.ts are back to `main`; instead `SSH_AUTH_SOCK`/`SSH_AGENT_PID` are deleted from `process.env` after the broker is ready and restored on every lock (Lock, broken channel, timeout, broker exit). A failed unlock never removes them. Restore only fills a variable that is absent, so a value set meanwhile is kept. Tradeoff: while unlocked, subagents and the user's `!` commands lack them too; on Windows the OpenSSH agent service does not use them. The `vault ssh` child inherits the scrubbed environment (it needs only the token); the broker starts with the full one.
  - F1: `vault_ssh` keeps a rolling tail of the last DEFAULT_MAX_BYTES characters per stream, notes `[stdout cut: ...]`, and redacts both whole tokens and a token suffix at the start of a cut tail (decision: precise suffix match instead of dropping the leading line, so a single long line is not lost).
  - F2: `unlockVaultBroker` creates no closure; listeners live in `awaitReady`; the panel unlocks in its own function. Test: heap snapshot after unlock has no flat passphrase string.
  - F3: command position comes from the destructive recognizer's parser (`commandPositionWords` in lib/destructive-command-guard.ts, same tokenizer, reserved words, wrappers and backtick bodies) plus `time` and `nice`; `slogin` added. The destructive recognizer's behavior is unchanged (its wrapper list is the default). Bypasses kept and documented: `bash -c`, variables, interpreters, `rsync -e ssh`, git over SSH.
  - F4: README and docs/permission-modes.md say what the model is never given and why it is not a sandbox, list the guard and bypass classes, and document B2.
  - F5: tests for unlock errors without the passphrase (panel), an unsolicited verified line (lock + kill), token printed by the remote side, environment through Pi's real bash tool, job operations and pi-pretty bash.
  - F6: `stop()` waits for exit, bounded (grace 3 s, kill, at most 2 s more); `unlockVault` waits for the previous broker's exit, including self-lock paths.
  - Packed runner: scripts/test-packed-runner.mjs loads exactly two explicit extension paths with `noExtensions: true`, so the new top-level `extensions/gentle-vault.ts` does not affect that assertion; Pi's package discovery (`pi.extensions: ["./extensions"]`) loads it like other top-level entries. No change.
- **L7** (2026-12-10) L6 was committed as 660cff728. Native review: approved and acknowledged, lineage `review-4e27c4ae07db60d7`, four lenses, no correction opened; its advisory findings fixed in one follow-up change:
  - `vault_ssh` result: the exit status line and both stream headers are always present; each stream keeps its own bounded tail and the two share one budget (Pi's 50 KB / 2,000 lines minus a fixed reserve for the status, headers and notes), instead of tail-cutting the joined text.
  - Redaction of a cut-off leading token fragment only from 16 characters of the token's suffix; shorter fragments are ordinary output and stay. A full token anywhere is always redacted.
  - Abort escalates: SIGKILL if the child has not exited 3 s after the first signal (on Windows the first kill already terminates), and the call settles as aborted at most 3 s after that.
  - The "switched on" rule (granted minus changed) is one function, `vaultSwitches` in lib/vault-state.ts, used by the panel and the agent tools.
  - The stream cap counts UTF-8 bytes, cut on a character boundary; the note to the agent and the README say bytes.
  - A spawn ENOENT names a missing working directory when that is the cause, instead of "engram not found on PATH".
  - The guard comment lists `slogin`.
  - Not in this batch: a time limit for `vault_ssh` (a remote command may legitimately run long; the user can abort). The reviewer also raised that a same-user process can read the session token from the `engram vault ssh` child's environment; that stays a documented limit, and fixing it needs the Go side to take the token from a pipe instead of the environment.
