# Voice dictation for the gpui desktop app

Add Claude-Desktop-style voice dictation to the Gentle Shell gpui desktop app: a mic toggle in the composer records, transcribes locally through the existing TS voice pipeline, and inserts the text into the prompt draft. Two repos: TS backend (gentle-shell) and Rust app (gentle-shell-gpui).

## Specs

- S1 (user, verbatim): «hay que agregar dictado por voz como claude desktop a gentle shell desktop gpui»
- S2 (user decision, verbatim): «Toggle, como Claude Desktop (Recomendado)» — answer to "¿Cómo querés activar el dictado en el desktop?"; mic button + shortcut: press to start recording, press again to stop and transcribe.

## Design (frozen contract — both sides implement exactly this)

Architecture: reuse the mature TS voice pipeline (`lib/voice-session.ts` → `scripts/voice-worker.cjs`, local Parakeet model via `lib/voice-install.ts`). No cloud, no new Rust audio crates. The gpui app talks to the backend through the existing Desktop RPC channel (`extensions/gentle-desktop-rpc.ts` domain router ↔ `crates/pi-rpc/src/desktop_rpc.rs`).

Wire methods (snake_case, mirroring `DESKTOP_JOBS_METHODS` conventions; envelope/response/error shapes follow the existing desktop-rpc domain conventions, e.g. `lib/desktop-rpc-jobs.ts`):

- `voice_status` {} → `{ installed: bool, installing: bool, download: { done_bytes, total_bytes } | null, recording: bool, error: string | null }`
- `voice_install` {} → `{ started: true }` | error `already_installed` / `already_installing`. Runs the existing pinned download in the background; progress via `voice_update` events. The app MUST show its own confirmation UI (size ~670 MB, local model) before calling this.
- `voice_start` {} → `{ ok: true }` | error `not_installed` / `already_recording` / `capture_failed`. Starts one dictation session (reuse `voice-session.ts` unmodified if possible; it never touches an editor).
- `voice_stop` {} → `{ text: string, truncated: bool }` | error `not_recording` / `decode_failed`. Blocks until decode finishes.
- `voice_cancel` {} → `{ ok: true }`. Discards audio without transcribing; ok even when not recording.

Event `voice_update` (mirroring `DESKTOP_JOBS_EVENT = "jobs_update"`): payload = same shape as `voice_status` result; emitted on install progress (throttled), recording auto-stop (maxRecordingMinutes cap from `voice-settings.ts`, default 2 min), and errors. The app also calls `voice_status` on demand (session attach / reconnect).

App behavior:
- Mic button in the composer action area (next to attach/send, `crates/app/src/features/session/view/composer.rs`). States: idle (mic icon) → recording (stop icon, red/recording indicator) → transcribing (spinner, disabled) → idle.
- Toggle keybinding while the composer is focused, default `ctrl-shift-space` (worker verifies no conflict in `crates/app/src/shared/keymap.rs` / `app/shortcuts.rs`; if taken, picks a free one and documents it). Esc while recording cancels (`voice_cancel`).
- Transcript insertion: existing insert/paste path in `features/session/submit.rs` (`paste_text` semantics: long text becomes a paste chip). Insert at cursor; NEVER auto-send.
- First use without model: confirmation UI → `voice_install` → progress chip → ready. Errors (no mic, decode failure) surface as non-blocking alerts; the draft is preserved.
- Recording state machine lives in `gentle-core` (pure, tested): idle → recording → transcribing → idle, plus installing and error transitions; cap auto-stop handled from `voice_update`.

Constraints:
- TUI voice behavior (`/gentle:voice`, push-to-talk) must not change. Prefer zero edits to existing `lib/voice-*.ts`; if a shared helper must change, add a differential check of TUI voice behavior.
- No new crates in the gpui workspace (AGENTS.md rule); no new npm dependencies.
- Recording only while explicitly toggled on; visible recording indicator; all audio stays local.

## Tasks

- T1 (S1,S2) TS: `voice` desktop-rpc domain (methods + event above) reusing voice-session/voice-install; fake-worker tests; docs/voice.md desktop section. Route: parent inline (writer delegation refused: foreign repo needs interactive parent). Commit: b42b86358 (TS worktree, feat/voice-dictation-desktop).
- T2 (S1,S2) gpui: pure recording/install state machine in gentle-core + pi-rpc desktop_rpc client surface (methods + voice_update event) with tests. Route: gentle-ai-worker (delegated, scope extended twice for no-op compile arms). Commit: 7e0e528a (gpui worktree, feat/voice-dictation).
- T3 (S1,S2) gpui app: composer mic button + states, keybinding toggle, Esc cancel, transcript insert via paste path, install confirmation + progress UI, error alerts; tests. Route: gentle-ai-worker (continued T2 session). Commit: f366f8d8 (gpui worktree, feat/voice-dictation).
- T4 (S1) Close: docs both repos, full checks (pnpm typecheck + focused tests; cargo fmt/clippy/test), functional e2e of the running app. Route: parent inline. Commit: _pending_.

## Log

- L1 (user, verbatim): «hay que agregar dictado por voz como claude desktop a gentle shell desktop gpui»
- L2 (user decision): toggle interaction, «Toggle, como Claude Desktop (Recomendado)».
- L3 (evidence): explorer report — TS pipeline complete but TUI-only; gpui has no voice code; desktop RPC is prompt/response JSONL with an event mechanism (`jobs_update`); composer insertion machinery exists (`submit.rs` paste_text/replace_with_token). Worktrees: gpui `C:/Users/devel/gentle-shell-gpui-worktrees/voice-dictation` (feat/voice-dictation from gentleman/main @1c88d113), TS `C:/Users/devel/gentle-shell-worktrees/voice-dictation` (feat/voice-dictation-desktop from origin/main @cd91ec471). Engram mirror unavailable this session (no memory tools); this file is the tracking source of truth.- L6 (T1 evidence): async-contract rework complete in the TS worktree — 21/21 voice domain tests green (RED observed first: module absent, exit 1); full desktop-rpc suite 572/573; the one failure (set_permission_mode persists the default only when explicitly requested, 438 !== 384 mode bits) reproduces on the clean base via git stash — pre-existing Windows failure, not caused by this feature. Typecheck narrowing fix: positive discriminant required (repo tsconfig strict:false).
- L7 (T1 close): commit b42b86358, 901 authored lines in one slice — over the ~400 guideline; boundary recorded: one behavior (domain + its 400 test lines + ~350 lines of mechanical capabilities-fixture updates across 16 files), tests and docs ship with the behavior; delivery shape (single PR vs chained) decided at publish time. Native assess: medium risk (executable_change), reviewDue false (under_budget), writerSelfVerification satisfied by the observed RED/GREEN + regression + typecheck; no independent verifier required, no escalation. Risk: none (additive domain; existing methods unchanged, proven by the full desktop-rpc suite vs base).
- L8 (T2 close): commit 7e0e528a, 1174 authored lines in one slice (one behavior: pure machine + wire surface + 21 tests + three granted no-op compile arms); base gentleman/main@1c88d113 — the commit-slice signal measured against a stale origin/main and overcounted; actual boundary recorded here. Full workspace cargo test 0 failed (core 822+13 voice, pi-rpc 155 desktop_rpc incl. 8 voice, app 1197), clippy -D warnings clean with CARGO_BUILD_JOBS=2 (Windows paging-file limit, environmental), fmt clean. Native assess: medium (executable_change), reviewDue false (under_budget), writerSelfVerification satisfied, no escalation. Risk: none (additive; no-op arms dead until T3).
- L9 (T3 close): commit f366f8d8, 1800 authored lines in one slice (one behavior: app feature + 22 tests ~950 test lines + 25 locale keys en/es); keybinding ctrl-shift-space verified free and pinned by a binding test. Full workspace cargo test 0 failed (app 1219, +22), clippy -D warnings clean, check-locales clean (3545 keys en/es). Native assess: medium (executable_change), reviewDue false (under_budget), writerSelfVerification satisfied, no escalation. Risk: none (shared composer/submit/Esc paths proven by the full app suite). Feature commits: TS b42b86358; gpui 7e0e528a + f366f8d8 (base gentleman/main@1c88d113; slice signal overcounts against stale origin/main). Delivery shape at publish time: gpui as two chained slices or one PR — user decides.
- L10 (user decision, delivery): asked «y papa?, revisaste si hay issue/pr?» — upstream check found issue #158 (same feature), draft PR #194 (Rust-side package bridge, no TS changes, +2039/-15), issue #263 (install from Desktop, covered by our T1), issue #675 (GPU transcribe.cpp + phone, claimed today by cv-darkend), PR #65/#64 (whisper/vosk). User chose «Contribuir al PR #194»: review the draft in detail and contribute our improvements there instead of opening a competing PR. Our implementation stays local (TS b42b86358; gpui 7e0e528a + f366f8d8); T4 e2e continues as evidence; T5 = review #194 + contribution. Process note: the upstream issue/PR check should have been part of initial exploration.
- L11 (T4 close): functional verification observed live — raw RPC harness against the dev backend opened the real microphone through the new domain (voice_update seq3: installed:true, recording:true, error:null, real Parakeet worker). Full chain covered by 64 automated tests (21 TS + 13 core + 8 wire + 22 app). UI click-through e2e blocked by the harness: gentle-screen launch sends CTRL_C_EVENT to its launched console process tree (app3.log ^C, exit 0xC000013A); bash-launched instances survive but screen input only reaches screen-launched apps. Manual mic check handed to the user (isolated instance command). Orphan test server (pid 13328) killed. T5: contribution comment posted on PR #194 (issuecomment-7505778631) offering keyboard affordances, truncated surfacing, locale keys, tests, and the TS install contract for #263; patches await author/maintainer coordination.
- L12 (user UX correction): «ah ya lo vi, queda incomodo ahi, deberia estar al lado de la flechita de envuar» — mic button moved from beside attach to beside the send/stop action in all five composer input styles (Card, Bar, Prompt, Pill, Soft); matches draft #194 placement. Checks + debug rebuild run; user restarts the isolated instance to see it.

- S3 (user, verbatim): «cuando aprierto el microfono y está grabando, no me mostraba animacion ni nada que indique que me estaba escuchando, y me gustaria que funcione igual que en claude desktop, que va escribiendo lo que le vas diciendo como texto asi podes ir viendo qué decir en base a qué te ha reconocido del audio»

## Design addendum (S3, frozen before implementation)

- Recording indicator: the mic button pulses while recording (existing ui animation tokens), so listening is visible even before the first partial.
- Live partials with the EXISTING pinned offline model (no new engine, no new download): the worker, when the start request sets `partials: true`, re-decodes the accumulated audio during recording and emits `{schema, type:"partial", text}` (full text so far, trimmed). Adaptive cadence: next partial starts >=2.5s of new audio after the previous decode finished. TUI never sets the flag, so its behavior is unchanged.
- voice-session: optional `onPartial(text)` callback; accepts partial messages (text bounded like results); MAX_LINES raised 16 -> 1024 (partials exceed 16); state machine unchanged; partials only during recording.
- voice domain: voice_start enables partials; voice_update payload gains one-shot `partial?: string` (cleared after emit, like transcript); stop/cancel/reset clear it.
- gpui: core machine stores the live partial (apply_partial, cleared on stop/cancel/finish); the composer shows it as a live line above the input (quiet, replaces per partial) so the user sees recognized text while speaking; the final transcript still inserts through the paste path on stop. The draft itself is never touched by partials (no provisional-range risk to existing text).

## Tasks (addendum)

- T6 (S3) TS: worker partial decode loop + voice-session onPartial/MAX_LINES + domain partial field; tests; TUI voice regression suite. Route: parent inline. Commit: _pending_.
- T7 (S3) gpui: core partial state + live line above composer + pulsing recording indicator; tests + locales. Route: continued gentle-ai-worker session. Commit: _pending_.

- L13 (user requirement, verbatim in S3): recording indicator missing + Claude-style live recognized text. Design decision: chunked partial re-decode with the existing offline Parakeet model (partials every few seconds, sentence-level, not word-level streaming); live line above the composer instead of provisional draft text (protects existing draft). Tradeoff stated to the user.
- L14 (evidence): the two voice-worker failures (refuses runtime links…; an invalid model tree…) were already failing at the RED run before any worker edit — pre-existing Windows failures (symlink/ownership semantics), same class as the set_permission_mode mode-bits failure; not caused by this feature. Mic placement commit c66c7c6a (22 voice tests green).
