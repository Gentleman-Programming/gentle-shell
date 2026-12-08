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

- T1 (S1,S2) TS: `voice` desktop-rpc domain (methods + event above) reusing voice-session/voice-install; fake-worker tests; docs/voice.md desktop section. Route: writer A (gentle-ai-worker, repo gentle-shell worktree). Commit: _pending_.
- T2 (S1,S2) gpui: pure recording/install state machine in gentle-core + pi-rpc desktop_rpc client surface (methods + voice_update event) with tests. Route: writer B (gentle-ai-worker, repo gpui worktree). Commit: _pending_.
- T3 (S1,S2) gpui app: composer mic button + states, keybinding toggle, Esc cancel, transcript insert via paste path, install confirmation + progress UI, error alerts; tests. Route: writer B after T2. Commit: _pending_.
- T4 (S1) Close: docs both repos, full checks (pnpm typecheck + focused tests; cargo fmt/clippy/test), functional e2e of the running app. Route: parent inline. Commit: _pending_.

## Log

- L1 (user, verbatim): «hay que agregar dictado por voz como claude desktop a gentle shell desktop gpui»
- L2 (user decision): toggle interaction, «Toggle, como Claude Desktop (Recomendado)».
- L3 (evidence): explorer report — TS pipeline complete but TUI-only; gpui has no voice code; desktop RPC is prompt/response JSONL with an event mechanism (`jobs_update`); composer insertion machinery exists (`submit.rs` paste_text/replace_with_token). Worktrees: gpui `C:/Users/devel/gentle-shell-gpui-worktrees/voice-dictation` (feat/voice-dictation from gentleman/main @1c88d113), TS `C:/Users/devel/gentle-shell-worktrees/voice-dictation` (feat/voice-dictation-desktop from origin/main @cd91ec471). Engram mirror unavailable this session (no memory tools); this file is the tracking source of truth.- L6 (T1 evidence): async-contract rework complete in the TS worktree — 21/21 voice domain tests green (RED observed first: module absent, exit 1); full desktop-rpc suite 572/573; the one failure (set_permission_mode persists the default only when explicitly requested, 438 !== 384 mode bits) reproduces on the clean base via git stash — pre-existing Windows failure, not caused by this feature. Typecheck narrowing fix: positive discriminant required (repo tsconfig strict:false).
