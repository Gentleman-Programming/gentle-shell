# Anthropic usage refresh

With Pi's native `anthropic` provider on a Claude subscription (OAuth login),
the `/gentle:usage` refresh is a silent no-op: `refreshProvider` returns early
for any provider that is not Codex, NaN or a registered source, so Anthropic
usage only moves when a model response carries the unified headers.

## Specs

- S1 Refreshing usage for `anthropic` with a subscription OAuth token (`sk-ant-oat…`) fetches `GET https://api.anthropic.com/api/oauth/usage` with `Authorization: Bearer <token>` and `anthropic-beta: oauth-2025-04-20`, and records `five_hour` / `seven_day` utilization (already 0..100) as the same `claude` limit with `5h` / `week` windows that the headers produce.
- S2 Any other credential (API key, JWT, none) is never sent to that endpoint, and the provider keeps its pending note: no fetch-failure note.
- S3 A non-OK answer or an unexpected payload yields no snapshot and never throws; header capture keeps working as before.

## Tasks

- T1 S1-S3 RED tests in `tests/gentle-shell.test.ts` — inline — done (this commit)
- T2 S1-S3 GREEN in `lib/shell-usage.ts` and `extensions/gentle-shell.ts`, `docs/gentle-shell.md` — inline — done (this commit)
- T3 Verify: focused tests, typecheck, live endpoint shape — inline — done

## Log

- L1 User request (verbatim): "Anteriormente cambiamos al login de pi para modelos de claude, pero ahora mi botón de refrescar para ver el consumo actual de la ventana solo funciona 1 vez y no se refresca, investiga como podemos darle soporte para que funcione en gentle-pi"
- L2 User decision (verbatim): "Me gustaría una extensión mia para que no la pise otra actualización pero también subir el PR para ver si lo mergean."
- L3 Evidence: live call to the endpoint with a Max OAuth token returned 200 with `five_hour.utilization: 5`, `seven_day.utilization: 1`, ISO `resets_at`, and no rate-limit headers. The endpoint is undocumented (Claude Code's `/usage` reads it).
- L4 Evidence: RED — the refresh test failed with "session start fetches the subscription windows" while `refreshProvider` still skipped `anthropic`. GREEN — the two new tests pass. Focused suites (gentle-shell, shell-usage, shell-usage-view, desktop-rpc-usage, shell-bar): 505 tests, 482 pass, 23 fail; the same 23 fail on the unchanged base (Vim/TUI frame adapter tests, local install), so no new failures. Typecheck: the same 55 diagnostics before and after.
- L6 Native review (lineage review-eed7f8bbcb4fca95) approved with advisories. R3-002 + R3-003 fixed in a follow-up commit: a headers-only refresh clears an earlier failure, pinned by a panel test (RED observed). R3-001 (0..100 range check) not applied: the header parser applies none either, and an over-limit value is not malformed.
- L5 Out of scope: the desktop RPC still reports `anthropic` as not refreshable (`isRefreshableUsageProvider`). Changing that alters a consumed contract, so it is left for a follow-up.
