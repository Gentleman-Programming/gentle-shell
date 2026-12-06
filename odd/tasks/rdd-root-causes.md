# RDD root causes

Fix the open native-review (RDD) issue classes by root, reusing what the verifier work built (shared-clone materialization, liveness with a verdict, sanitized causes). Branch `fix/rdd-root-causes`, stacked on `fix/verifier-shared-preparation` (PR #3732) until it merges. Every issue body is the requirement source: read it with `gh issue view <n> --json body,comments` and quote its Expected/Proposed outcome.

## Specs

- S1 Candidate view materialization (#3374, #670, #1619, #3683, #3676): "candidate view left with a dangling gitdir after a reviewer failure, and inspect/start loop"; "Candidate view materialization fails on Windows for repositories with committed symlinks"; "START deterministically fails in candidate-view phase - git checkout-index fails"; "Pi candidate-view selection fails at checkout-index without stderr on Windows". The candidate view stops sharing the source repository's Git metadata (`git worktree add` in `lib/review-candidate-view.ts`) and uses an isolated shared-object clone (`git clone --shared --no-checkout` + index + `checkout-index`), like `scripts/prepare-verifier.mjs`; tracked symlinks are reproduced; nothing is registered in the source `.git/worktrees`, so a reviewer failure can leave no dangling gitdir and `inspect`/`start` never loop on leftover state; leftover views from older versions are cleaned once. A `checkout-index` failure reports Git's sanitized stderr. #3676 (owner preparation ETIMEDOUT on native Windows): fix only if the root is in this repo; otherwise record it as a gentle-ai (Go) follow-up.
- S2 Reviewer relay liveness (#3522, #1083): "review-validator relay slot stalls with no output while lens and refuter slots succeed"; "reviewer relay child emits zero bytes deterministically". `lib/review-host-relay.ts` replaces the fixed SIGKILL timeout with the liveness rule of `scripts/run-probe.mjs`: while the reviewer child produces output or uses CPU it keeps running within the total budget; when it is stuck it is stopped with a distinguishable `stalled` failure (and the existing bounded retry policy decides any rerun); zero-byte output reports its cause.
- S3 Visible cause and evidence (#1259, #3561, #3683): "an empty-output refusal discards the reviewer model and its token usage"; "a successful capture reports neither the reviewer model nor its token usage". Every reviewer capture outcome (success, empty, refusal, stall) carries the reviewer model and token usage when known and a sanitized cause (reuse `terminalErrorDetail`/`redactedLine` from `lib/agents-protocol.ts`).
- S4 Lens output limit (#1483, #1607, #3288): "readability/reliability lenses deterministically exhaust the relay output bound"; "reviewer at thinking:high exhausts the shared output budget and returns" empty; "lens_context_budget sits between ~450 and ~1.7k authored lines". Read each issue's proposed outcome and implement the smallest root fix in this repo (explicit output token budget separate from thinking, bounded lens output contract); anything owned by the gentle-ai provider is recorded as a follow-up with the exact provider field.
- S5 Lineage traps have an audited exit (#3677, #3482, #2379, #1596): "capture rejects a collect binding as missing or stale for current STATUS"; "lens dispatch refused with multiple current lineage bindings across target roots"; "bound STATUS loses committed-range selector after Pi restart"; "committed-range lineage in correction_required dead-ends". Fix the Pi-side root of each (binding resolution, selector persistence); every state reachable through Pi keeps an audited exit; provider-owned parts become gentle-ai follow-ups.
- S6 One consent prompt queue (#1466, #3679, #3657, #3631): "parallel sends show only one consent prompt; the other blocks"; "consent dialogs still don't emit herdr:blocked"; "subagent dialogs relayed to the parent UI never report Herdr blocked"; "An automatic verification must not displace a pending human decision". Human decisions go through one queue: every pending prompt is shown in turn, each emits `herdr:blocked` while waiting, and automatic work never displaces a pending decision.

## Tasks

- T1 S1 candidate view shared clone + sanitized checkout-index cause — worker — pending
- T2 S2+S3 relay liveness + evidence — worker — commit: 08f79c94b (redaction; #3522/#1083 already addressed by #2676 stream windows)
- T3 S6 consent queue — worker — commits: 5d12ce1d6, f31639096 (#3631 primary prompt rule)
- T4 S4 lens output limit — worker — commit: 0eecfe8c1 (explicit maxTokens + evidence; #3288 is provider-owned: gentle-ai follow-up to report effective budget and measured size in lens_context_budget_exceeded)
- T5 S5 lineage traps — worker after T1 — pending
- T6 Independent verification (Risk: item 2 review authority/isolation, item 4 concurrency) — gentle-ai-verify — pending
- T7 PR, CI (incl. Windows), merge, ask reporters to confirm — parent — pending

## Log

- L1 (user) "fijate si hay algunos issues de RDD que se nos haya escapado que tambien pueda solucionarse asi por raiz please, ahora me dijero nque anda mucho mejor por suerte"
- L2 (user choice) all four classes: "Candidate view con clone --shared", "Liveness en el relay del reviewer", "Causa visible en errores de review", "También los de diseño propio".
- L3 (user) "me voy temrina todo o que puedas sin mi, gracias"
- L4 (user, earlier) "cuando termines todo en vez de release, vamos a mergear los pr y en cada issue pedir probar si se replican"
- L5 Evidence: all listed issues OPEN on 2026-12-06 (gh).
- L6 Evidence (T2 worker): the reviewer is in-process since #311 (lib/inprocess-reviewer.ts); review-host-relay.ts:487/:501 SIGKILL is the gentle-ai materialize/submit child (120s), and the reviewer stream already has output-liveness windows (#2676, lib/reviewer-stream.ts: first-output/stream-idle 120s -> pi-timed-out + timeoutPhase). Model/usage on success and empty refusal already pinned (tests/review-reviewer-evidence.test.ts). Parent decision: no new `stalled` kind, no process-liveness extraction; deliver S3 secret redaction in PROVIDER_FAILED messages; check #3522/#1083 against current behavior and fix only a concrete remaining gap.
