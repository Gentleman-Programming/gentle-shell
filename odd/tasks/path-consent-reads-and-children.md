# Path consent: reads never ask, Super Yolo reaches subagents

Stop the "Allow access outside the session worktree?" dialog from firing every few seconds. Reading outside the worktree never asks in any mode; Super Yolo also covers subagents. The sensitive-path (secrets) guard keeps running first and unchanged.

## Specs

- S1 User, verbatim: "me pregunta cada dos segundos si doy access a un archivo, algo tenemos que hacer, y eso que estoy en super yolo, la otra vez para ver las dependencias de pi, que me importa que pueda ver las dependencias?" + choice "Leer nunca pregunta (recomendado)": in every permission mode, read-only path tools (`read`, `grep`, `find`, `ls`) outside the session worktree never ask, in the primary session and in subagents (in-process or child processes, background or task); only `write`/`edit` outside the worktree ask.
- S2 User, verbatim: "Y súper yolo a sub agentes también": when the primary session is in Super Yolo, its subagents (a child process takes the mode at launch; an in-process subagent follows the session's current mode) behave as Super Yolo for permission asks too: no outside-worktree asks (writes included) and no guarded-command confirmations, while sensitive-path denials (secrets), execution-surface and delivered-test guards still apply. Otherwise a subagent keeps today's behavior.
- S3 Unchanged: `evaluateSensitivePathTool` runs before the fence and denies secrets in every mode and every agent; tests that pin that (e.g. "Super Yolo waives outside permission asks, but not sensitive-path denials") stay green.
- S4 Docs and the prompts that describe these rules say the new behavior (docs/permission-modes.md, lib/yolo-session-policy.ts directive "Children ... receive no ... Super Yolo inheritance" and its mode label), without unrelated rewording.

## Tasks

- T1 S1-S4 implementation + tests + docs — worker — pending
- T2 Independent verification (Risk: item 2 permissions/guards) — gentle-ai-verify — pending
- T3 PR, CI, native review, merge, install locally — parent — pending

## Log

- L1 (user) "una cosa mas que quiero arreglar, esto es insano [screenshot of the path consent dialog for `find` on a sibling worktree path] me pregunta cada dos segundos si doy access a un archivo, algo tenemos que hacer, y eso que estoy en super yolo, la otra vez para ver las dependencias de pi, que me importa que pueda ver las dependencias?"
- L2 Evidence (explorer): primary session already skips the fence in Super Yolo (`extensions/gentle-ai.ts:13614-13615`, `superYoloActive = primaryToolCall && settledMode === "super-yolo"`, `:13549-13553`); children (`GENTLE_PI_AGENTS_CHILD=1`) and in-process subagents (depth > 0) are not primary, run as Normal, and relay the confirm to the parent UI (`lib/agents-runner.ts:1439`, `extensions/gentle-agents.ts:2849-2850`); grants are per exact path or read subtree (`lib/path-consent-fence.ts:182-234`), so each new sibling directory asks again. By design: `lib/yolo-session-policy.ts:20`.
- L3 (user choice) "Leer nunca pregunta (recomendado)".
- L4 (user) "Y súper yolo a sub agentes también".
- L5 Evidence (T2 verify): S1-S3 met; S4 blocker (docs/yolo-mode.md:29, assets/orchestrator.md:85); A1 in-process follows the live mode — accepted, wording aligned; A2 directive now names the child destructive-command block.
