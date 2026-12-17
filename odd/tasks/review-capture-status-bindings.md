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
| T1 | S2, S3 | Add failing single/group tests that forward the exact public STATUS wrapper entries; observe RED | 617cf536e |
| T2 | S2, S3, S4 | Normalize only the one-key STATUS wrapper in single and group parsers; preserve strings and all authority comparisons | 617cf536e |
| T3 | S3, S4 | Run focused self-roundtrips, full suite, independent read-only validation and native assess | 7828819c5 |
| T4 | S1, S5 | Write sanitized defect-report draft and final evidence/rollback; no publication | 7828819c5 |

## Log
- **L1** (user): "vamos con ambos, corregir esa integracion y preparar un reporte con evidencias".
- **L2** (authorization): user selected `/tmp/gentle-shell-fix` for the source checkout. No write outside that checkout and the session temp area is authorized; no GitHub publication is authorized.
- **L3** (ownership): the defect is in gentle-pi's facade normalization, not native gentle-ai authority. The public STATUS wrapper and inner canonical string are both documented tool inputs, but only the inner string self-roundtrip was covered.
- **L4** (baseline): current main `a19353596`; 5 focused tests green after reusing installed dependencies. Initial runner failed because Node refuses type stripping under node_modules and production deps lacked pi-ai; the `/tmp` checkout plus existing Homebrew dev dependencies resolved the runner without installing packages.
- **L5** (T1): worker `mxry8p92-f-eg3y`; parent reproduced RED exit 1 in both suites. Single wrapper: `capture-binding-rejected` / `collectBinding is missing or stale for current STATUS` with wrapper digest vs inner digest. Group/refuter: `capture-group-rejected` / `collectBindings must be the complete distinct current reviewer group in exact provider order`. 4 wrapper cases fail; all 4 existing inner-string controls pass (neighbor one-slot + T8 single/group/refuter). Tests forward the facade's own STATUS objects, not hand-built fixtures; wrapper-vs-inner steps and normalized launches are pinned for post-fix equivalence.
- **L6** (T2): worker `mxrymg85-k-wqu0` en root canónico `/private/tmp/gentle-shell-fix` (la primera delegación heredó CRM y fue detenida; tres relanzamientos cancelados antes de escribir). Helper único de 10 líneas + 2 call-sites desenvuelve sólo `{collectBinding:string}` de una clave y delega todo lo demás al parser previo. Parent reprodujo GREEN 6/6 single/group/refuter, 2/2 native wrapper+inner y 15/15 JSON. Worker además observó 15/15 JSON, 49/49 closure/restart/sidebar, 233/233 routing/transport/controller y 64/64 host relay. En `tests/gentle-ai.test.ts` hay 18 fallos preexistentes de session-profile/routing, reproducidos por el worker con y sin el fix; se separan para T3. Commit T1+T2 `617cf536e` (145 líneas). Assess nativo medium, `reviewDue=false` (`under_budget`).
- **L7** (verify independiente T3): `mxryuqb9-l-lio8` aprobó S2/S3/S4 sin bloqueantes. Wrapper e inner producen requests idénticos; extra-key, `{}`, `{`, números/arrays y wrong-key conservan el path previo; 15/15 JSON en candidate y baseline. Advisory fuera de contrato: wrapper con inner vacío ahora rechaza antes por non-empty, antes por missing/stale — ambos fail-closed. `typecheck` no ejecutado: falta compilador TypeScript en las dependencias disponibles. No se duplica su probe porque T1/T8 ya cubren la equivalencia. Full unit candidate 12635: 12402 pass/124 fail; provider-contract y runtime-harness PASS. Baseline completo `job-3` en ejecución para atribución exacta.
- **L8** (diferencial T3): baseline `job-3` 12631 tests/12398 pass/124 fail; candidate `job-2` 12635/12402/124 fail. Mismos 124 fallos, cero nombres nuevos y cero desaparecidos; las 4 pruebas wrapper nuevas explican +4 pass. `provider-contract` y `runtime-harness` PASS en ambos. Los 124 son preexistentes, sin regresión del fix. `typecheck` sigue no ejecutado por compilador ausente. Assess nativo medium/not due ya registrado en L6; validación independiente pre-publicación aprobada.
- **L9** (T4): report drafted at `odd/reports/review-capture-status-bindings.md` (S1/S5, no publication, no production/test change). Sanitized English defect report: build context (gentle-pi 5.3.0 observed, 5.4.0 current main reproduced, macOS arm64, Node 26.13.0), operation shape without raw argv or absolute paths, minimal JSON reproduction with placeholder lineage, expected/actual behavior with exact public failure messages (`capture-binding-rejected` / `collectBinding is missing or stale for current STATUS`; `capture-group-rejected` / `collectBindings must be the complete distinct current reviewer group in exact provider order`), `mutation_performed=false` with preserved provider authority, existing inner-string controls, the one-key unwrap fix with focused GREEN evidence (4/4 wrapper cases, 6/6 relay, 2/2 native, 15/15 JSON, 49/49, 233/233, 64/64), full-suite failures explicitly not green with completed baseline differential (baseline 12631: 12398/124; candidate 12635: 12402/124; zero new failures), typecheck unavailable, out-of-scope caller mistakes (malformed JSON, `intendedUntracked requires select`, reviewer `inspection.findings`) and single-commit rollback. Privacy self-scan clean: no absolute paths, usernames, hostnames, session/worker ids, lineage ids, prompts, user quotes, env values, credentials or source diffs.
- **L10** (cierre): commit de evidencia T3/T4 `7828819c5` incluye el reporte sanitizado final y el diferencial baseline exacto. Privacy scan final limpio. No GitHub issue/comment/PR/release creado. El checkout y todos los tests se conservan por decisión del usuario; el baseline temporal también queda disponible como evidencia.
