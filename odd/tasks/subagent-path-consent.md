# Subagent path consent: approvals reach children, background asks the human

Subagents are blocked outside their own repository even after the human approved the access in the orchestrator, and background children are refused silently. Refs gentle-shell#3612.
Branch `fix/subagent-path-consent`. High risk: item 2 (permissions/guards).

## Specs

- **S1 — Background children ask the human when there is a UI.** When a background subagent hits the outside-path confirmation (`confirmOutsidePath`, "Allow access outside the session worktree?") and the parent has an interactive UI, the dialog reaches the human and the child waits; the orchestrator keeps working. Human decision, verbatim: "Mostrarte el diálogo si hay UI (Recomendado)": "Si la shell está abierta, la confirmación te llega como diálogo y el hijo espera; el orquestador sigue trabajando. Headless sigue cancelando, pero con un mensaje claro." Scope: the path-consent confirmation; other background dialogs keep today's cancel behavior unless the same code path covers them by design (report which).
- **S2 — Headless refusal says why.** When no human can answer (headless parent, or the dialog cannot be shown), the child's block reason must not be the misleading "Gentle AI safety policy blocked the path access because it was not confirmed." It names that no human could be asked and that the parent must approve the path (or launch with access) first. The declined case (human said no) keeps "because it was not confirmed."
- **S3 — Approvals in the orchestrator reach children for read and write.** Human decision, verbatim: "Lectura + escritura en lo aprobado (Recomendado)": "El repo de repository_root y las rutas que aprobaste para escritura también valen para los writers hijos, no solo la lectura." Today only read roots flow (`GENTLE_PI_PATH_CONSENT_READ_ROOTS`, #3633, `extensions/gentle-agents.ts` ~2809) and `isGrantedPathTarget` honors inherited roots only for read-only tools. Write approvals (exact targets the human approved in the parent) and the human-approved `repository_root` must also be honored by the child for write/edit. A primary session never honors handed-over variables. Sensitive-path blocks and all other guards stay as they are.
- **S4 — A child reads the parent session scratch without a prompt, in task and background mode.** Reproduction (this session, Pi 1.8.0, macOS): the parent's `fetch_content` cloned a repo to `$TMPDIR/pi-github-repos/...` with parent `TMPDIR=/var/folders/k1/.../T/gp74z8Me`; a parent-created `$TMPDIR/repro-3612/probe.txt` was readable by a `gentle-ai-explore` child in `task` mode (`REPRO-OK`) but a `background` child got "Gentle AI safety policy blocked the path access because it was not confirmed." for the same `read`. Direct probe: `isParentScratchReadTarget("read", target, {GENTLE_PI_AGENTS_CHILD:"1", TMPDIR: "<gp74z8Me>/gaPROBE1"})` is `true`, with `TMPDIR: "<T>/gaPROBE1"` it is `false`, so the child's TMPDIR evidently was not nested under the parent scratch (`lib/agents-runner.ts` ~823 builds it from `request.env.TMPDIR`; `extensions/gentle-agents.ts` ~2806 builds `childEnv` from `deps.env`; `extensions/session-scratch.ts` ~240 sets the scratch on its `env`). Find the real cause with a RED test before fixing; the task-mode pass may only have come from a relayed confirmation.

## Tasks

- T1 — S1-S4 — gentle-ai-worker — commit: pending
- T2 — S1-S4 — gentle-ai-verify (Risk: item 2) — commit: n/a

## Log

- L1 (user, verbatim): "Cómo no puede ? Eso tenemos que revisarlo, Ya me pasó un proyecto donde los subagentes no pudieron trabajar en otro repositorio, por más que yo se lo he aceptado y le he dicho que sí al orquestador. Eso tenemos que arreglarlo urgente."
- L2 (context): a background `gentle-ai-explore` could not read the parent's `fetch_content` clone under the session scratch: "Gentle AI safety policy blocked the path access because it was not confirmed." No dialog was shown.
- L3 (evidence): `lib/agents-runner.ts` `answer()` relays child dialogs only for `request.mode === "task"`; background answers `{ cancelled: true }`. Parent write approvals are never exported to children.
- L4 (decisions, verbatim answers): background → "Mostrarte el diálogo si hay UI (Recomendado)"; inheritance → "Lectura + escritura en lo aprobado (Recomendado)".
