# Optional local voice dictation

Voice dictation is optional. It transcribes speech locally on the CPU, with no
API key and no cloud inference: with NVIDIA Parakeet through sherpa-onnx, or
with the lighter [TinyASR](#speech-engine). In the terminal,
everything happens from `/gentle:voice`; the desktop app drives the same
pipeline through Desktop RPC (see [Desktop app](#desktop-app-desktop-rpc)).
Nothing described here runs at startup.

## Quick path

1. Run `/gentle:voice` and choose **Download voice dictation**. The
   confirmation lists each component, its size, the destination directory,
   the licenses and the platform limitations. Esc during the download cancels it.
2. Run `/gentle:voice` again and choose **Start dictation**. Speak, then press
   Enter to stop. Esc cancels at any point.
3. The transcript is pasted into the editor draft at the cursor. It is never
   sent automatically. Pi collapses pastes over 1,000 characters or 10 lines into
   a `[paste #N …]` marker; the full text is retained and expanded when you submit.
   Long transcripts are therefore not displayed as editable text in the draft.
4. Or hold Space in the editor: push-to-talk is turned on by a successful
   download. See [Push-to-talk](#push-to-talk-hold-space).

## The command

| Topic | Behavior |
|-------|----------|
| Menu | Built-in select and confirm dialogs. **Speech engine** chooses between [Parakeet and TinyASR](#speech-engine). **Show status and notices** reports the target, both components, limitations and licenses. **Disable push-to-talk (hold Space)** appears while it is on; **Enable push-to-talk (hold Space)** appears only when voice is installed. |
| Download | Only after the confirmation; runtime first, then the model. A cancelled download keeps components that already finished. |
| Dictation | A compact overlay shows preparing, recording, transcribing. Enter stops recording; the overlay stays until the transcript is ready. |
| Recording limit | Recording stops by itself after 2 minutes by default, and the transcript is pasted without a key press. See [Recording limit](#recording-limit) to set a different limit. |
| Insertion | The recognized text goes through Pi's editor paste pipeline, which may collapse long text into a paste marker. A blank result pastes nothing. |
| One at a time | A second `/gentle:voice` while a download or dictation runs is refused with a notice. A Space hold during either one types spaces as usual. |
| Cancel and shutdown | Esc, reload or session shutdown aborts the download or cancels the session. A transcript that arrives afterwards is dropped. |
| Where it runs | `/gentle:voice` runs in interactive TUI parent sessions only; print, JSON and delegated child sessions refuse it. The desktop app uses the separate Desktop RPC voice domain below. No model-callable tool exists. |
| Errors | Fixed messages with the action to take, such as installing ALSA or the Visual C++ runtime. Gentle AI never runs those installers. |

The command is tested with fake dialogs, downloads and sessions only. No real
download, native load or microphone recording has been exercised through it.

## Desktop app (Desktop RPC)

The Gentle Shell desktop app dictates through the `voice` Desktop RPC domain
(`lib/desktop-rpc-voice.ts`), which drives the same installer and dictation
session directly — the TUI command and its push-to-talk are not involved.

| Method | Behavior |
|--------|----------|
| `voice_status` | About the chosen [engine](#speech-engine): `{ installed, installing, download, recording, transcribing, error }`. `download` is `{ done_bytes, total_bytes }` or null; `error` is the last failure's code, never a raw message. |
| `voice_install` | Starts the pinned install of the chosen engine (runtime first, then the model) in the background and answers `{ started: true }`. The app shows its own download confirmation first. Refuses `already_installed` / `already_installing`. |
| `voice_start` | Answers `{ ok: true }` immediately after the synchronous checks; the microphone opens in the background. Wait for `voice_update` with `recording: true` before speaking. A failure carries an error code instead. Refuses `not_installed`, `already_recording`, `voice_unavailable`. |
| `voice_stop` | Answers `{ ok: true }` immediately (ends recording); the transcript arrives later in a `voice_update` event as `transcript: { text, truncated }`, or the failure as `error: "no_speech" | "decode_failed"`. Refuses `not_recording`. |
| `voice_cancel` | Discards the recording and releases the local worker, including an idle one. |
| `voice_settings` | `{ installed, microphone, microphones, vocabulary, vocabulary_limit, engine, engines }`. `engine` is the chosen `{ id, language? }`. `engines` lists each `{ id, model_installed, download_bytes, languages }`: the model's download without the shared runtime, and the languages to choose from, or null when the engine detects it. `microphone` is the chosen `{ id, name }`, connected or not, or null for the system default. `microphones` is null until a first listing finished; a new one starts with each call and arrives in `voice_microphone`. |
| `voice_set_settings` | Saves either `{ microphone }` (`{ id, name }` or null) or `{ vocabulary }` (the whole list) or `{ engine }` (`{ id: "parakeet" }` or `{ id: "tinyasr", language }`) and answers like `voice_settings`. Anything it cannot save as sent is `invalid_request`. The engine cannot change during an install (`already_installing`). |
| `voice_test_start` | Opens the chosen microphone to show its level; no audio is kept and no model is loaded. Closes by itself after a minute, and when a dictation starts. Refuses `not_installed`, `already_recording`. |
| `voice_test_stop` | Closes the microphone test, if one is running. |

The `voice_microphone` event carries `{ microphones, testing, level, error }`: the
list, whether a test has the microphone open, its level from 0 to 10, and why a
listing or test failed (`microphones_failed`, `microphone_missing`,
`no_microphone`, `capture_failed`).

**Desktop dictation stops after 15 consecutive seconds of quiet**, even if you
haven't started speaking. Speaking again before then restarts the countdown.
The app finishes dictation just like `voice_stop`: everything said before the
quiet goes into your draft without being sent, and a blank transcript reports `no_speech`. Only reaching the
recording limit marks the transcript as truncated, even if both stops coincide.
Terminal dictation is unchanged.

The worker measures the microphone level locally in 20 ms windows, not the time
between partial transcripts. Speech is what rises above twice the background
level, which it follows as the room changes. Sudden loud noise can restart the
countdown, and speech barely above the background can count as silence.

No voice method blocks the serial Desktop RPC channel on capture or decode.
While recording, the worker settles the text of finished segments (see
[Dictation session](#dictation-session)) and re-decodes only the audio after
them, resting 300 ms or as long as the last decode took, whichever is longer.
The text still open is shown without its closing punctuation, because the
recognizer ends every unfinished sentence with a period. Each text so far travels as a one-shot `partial` in
`voice_update` (the start request enables it; the TUI never does). Partials
pause while you are quiet and slow down when decoding is slow.
The `voice_update` event carries the same fields as `voice_status` plus the
one-shot `transcript`, `partial` and `level` (how loud the speech is, from 0 for
none to 10, at most ten times a second and only when it changes): install progress (throttled), recording
state changes, the recording-limit auto-stop (which delivers its transcript
the same way), transcript delivery, live partials, and failures. A session reset cancels any recording so no
microphone survives the session; an install in flight survives the reset and
the next session reads its progress through `voice_status`. The transcript
crosses only in `voice_update`; the app inserts it into the composer draft and
never sends it automatically. Like the TUI command, this domain is tested with
fake installers and sessions only.

## Speech engine

Parakeet is the default. TinyASR is a smaller download that uses less memory and
makes more mistakes, above all with technical words.

| | Parakeet | TinyASR |
|---|---|---|
| Model download | about 670 MB | about 34 MB |
| Languages | 25, detected | English, Spanish, Italian or Portuguese, chosen by you |
| While you speak | decodes segments again and again | one continuous pass |
| Runs as | native sherpa-onnx | WebAssembly shipped with Gentle Shell |

Choose it in `/gentle:voice` → **Speech engine**, from an app that sends
`voice_set_settings`, or in `voice-settings.json`:

```json
{
  "schema": "gentle-pi.voice-settings/v1",
  "pushToTalk": true,
  "engine": { "id": "tinyasr", "language": "es" }
}
```

Choosing downloads nothing: dictation is reported as not installed until you
download that engine's model. Models you already have stay, and changing back
needs no new download. An unknown engine or language means Parakeet. A Gentle
Shell older than this setting ignores the whole file while `engine` is in it.

TinyASR recognizes one language per recording and does not switch between them.
Both engines use the same runtime download, which provides the microphone.

## Recording limit

To change the limit, add `maxRecordingMinutes` to `voice-settings.json` in
the Gentle AI config home (by default `~/.pi/gentle-ai`). Keep the existing
`pushToTalk` value. For example, with push-to-talk enabled:

```json
{
  "schema": "gentle-pi.voice-settings/v1",
  "pushToTalk": true,
  "maxRecordingMinutes": 5
}
```

Use a whole number from 1 to 10. If the setting is missing or invalid, the
limit stays at 2 minutes without changing the push-to-talk toggle. The same
limit applies to **Start dictation** and holding Space. Changes apply when the
next recording starts. Toggling push-to-talk keeps a valid recording limit.

Longer terminal recordings use more memory; Desktop releases audio as its text
settles. The transcription timeout is unchanged.
Ten minutes is the supported setting ceiling, not a verified capture or
transcription duration on real hardware.

## Microphone

Dictation records from the system's default microphone. The desktop app's
Dictation page can choose another one, saved as `microphone` (`id` and `name`)
in the same `voice-settings.json`; terminal dictation uses it too. If the
chosen microphone is not connected, dictation reports `microphone_missing`
instead of recording from a different one. A Gentle Shell older than this
setting ignores the whole file while `microphone` or `vocabulary` is in it.

## Vocabulary

Names and technical terms the model does not know come out as similar common
words. List them in the desktop app's Dictation page, or in `vocabulary`, in the
same `voice-settings.json`, written the way you want to read them:

```json
{
  "schema": "gentle-pi.voice-settings/v1",
  "pushToTalk": true,
  "vocabulary": ["Gentle Shell", "engram", "codegraph", "clippy"]
}
```

Up to 100 entries of 40 characters at most, made of letters, digits, spaces and
`. ' + # _ -`; anything else is skipped. Changes apply when the next recording
starts, which loads the model again. The list makes a word more likely, it does
not force it. TinyASR takes the list with each recording, without loading again.

## Push-to-talk (hold Space)

Hold Space in the editor to record; release it to stop. The transcript is
pasted at the cursor and never sent. Esc cancels while recording or
transcribing. A one-line footer status shows preparing, recording and
transcribing; no overlay opens, so the editor keeps the focus.

| Topic | Behavior |
|-------|----------|
| Toggle | Stored as `voice-settings.json` (`gentle-pi.voice-settings/v1`) in the Gentle AI config home. A successful download turns it on; the `/gentle:voice` menu turns it off and on, effective immediately. A missing or malformed file means off. |
| When it is armed | Only with the toggle on, in an interactive TUI parent session. Delegated child sessions, RPC, print and JSON modes never arm it. Reload or shutdown disarms it and cancels a running dictation. |
| Startup | Reads the toggle file only. No voice files are checked, nothing is downloaded or loaded, and no worker starts. |
| First hold | Checks that the runtime and model are installed; the spaces keep typing meanwhile. If voice is not installed, a notice points to `/gentle:voice` and push-to-talk stays off for the session; the saved choice is kept. |
| One at a time | A hold while a download or dictation runs types spaces normally. |

### How a hold is recognized

With Pi's keyboard mode, terminals report Space as plain text and never report
its release, so push-to-talk relies on the operating system's key auto-repeat.
Pi lets an extension drop or replace a key as it arrives, but not type one
later, so every space reaches the editor unchanged:

- **Typing:** a tap, several spaces, an indent or Space then a letter are
  typed exactly as without push-to-talk, with no delay.
- **Hold:** auto-repeat has a long initial delay followed by short, regular
  repeats; typing does not. A hold needs a first gap of 180 to 1000 ms (macOS
  allows at least about 225 ms, X11 defaults to 660 ms), then three repeats
  each at most 250 ms apart and regular (the slowest at most 1.6 times the
  fastest), with the first gap at least 1.5 times the slowest repeat. Each
  space must have added exactly one space to the draft. The following repeats
  are turned into Backspace, through the editor's normal key path, until the
  spaces the hold typed are removed; when the hold followed a word, one space
  stays as the separator before the transcript. Later repeats are dropped.
  While recording starts, those spaces can be seen briefly.
- **Release:** no repeat for 2.5 times the observed repeat interval, between
  150 and 400 ms. The decision waits until input already queued is handled, so
  a repeat delayed by a busy moment is not taken for a release.
- **Guards:** only single-space input counts. Pastes, escape sequences and
  multi-character input pass through and end the attempt. If the draft changes
  in any other way, for example Vim NORMAL mode where Space only moves the
  cursor, autocomplete, or another key, the hold is not confirmed, or erasing
  stops, and nothing else is removed. Spaces that were in the draft before the
  hold are never removed.

Limitations: the timing depends on the keyboard repeat settings. An initial
repeat delay under 180 ms or over 1000 ms, or a repeat interval over 250 ms,
prevents a hold from being recognized. Five or more spaces typed with a pause
and then a very even fast rhythm could still look like a hold. Whether a space
precedes the hold is judged as if typing at the end of the draft; in the
middle of existing spaces the separator may be missing. Esc pressed while
repeats are still arriving, and a release right as the hold is confirmed, can
leave a stray space. Recording starts once the hold is confirmed and the
microphone is open; the model is verified while you speak (see below). A hold
while a dialog or overlay has the focus does not change the draft and is
ignored. Push-to-talk is tested with fake terminals, editors and sessions
only.

## What gets downloaded

All versions, sizes and digests are pinned in `lib/voice-artifacts.ts`.

| Component | Source | Size | Verified by |
|-----------|--------|------|-------------|
| `sherpa-onnx-node@1.13.8` | npm registry | 12 KB | `dist.integrity` (SHA-512) |
| `sherpa-onnx-<platform>-<arch>@1.13.8` | npm registry | 9–14 MB | `dist.integrity` (SHA-512) |
| `node-cpal@1.0.0` (microphone capture) | npm registry | 7.7 MB | `dist.integrity` (SHA-512) |
| Parakeet TDT 0.6B v3, int8 | Hugging Face, commit `2bda32ec70b0` | about 670 MB | per-file size and SHA-256 |
| TinyASR en, es, it, pt, instead of Parakeet when chosen | Hugging Face, commit `0b8ad96c026b` | about 34 MB | per-file size and SHA-256 |

The TinyASR engine is not downloaded: it ships as `assets/voice/tinyasr.wasm`,
which imports nothing from its host. To build it again, check out
[dkaraush/tinyasr](https://github.com/dkaraush/tinyasr) at
`c2e03f26442ab2e4b9e14c3919a85eede2f86d84` and run this with Rust 1.99.1 and the
`wasm32-unknown-unknown` target. The published bytes come from Windows; source
paths in them can differ on another system.

```bash
RUSTFLAGS="-C target-feature=+simd128,+relaxed-simd" cargo rustc --release \
  --features c-api --crate-type cdylib --target wasm32-unknown-unknown
```

The model is the sherpa-onnx export
`csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8`: `encoder.int8.onnx`,
`decoder.int8.onnx`, `joiner.int8.onnx` and `tokens.txt`.

## Where it is stored

Everything lives in `<Gentle AI config home>/voice` (by default
`~/.pi/gentle-ai/voice`; see `gentlePiConfigHome()`):

```text
voice/
  runtime/sherpa-onnx-1.13.8-node-cpal-1.0.0-<target>/node_modules/
    sherpa-onnx-node/
    sherpa-onnx-<platform>-<arch>/
    node-cpal/
  models/parakeet-tdt-0.6b-v3-int8-2bda32ec70b0/
  models/tinyasr-en-es-it-pt-0b8ad96c026b/
```

The platform package sits next to `sherpa-onnx-node` because its loader resolves
`../sherpa-onnx-<platform>-<arch>/sherpa-onnx.node`. node-cpal loads
`bin/<platform>-<arch>/index.node` from its own directory. The runtime directory
names both native versions, so a runtime installed with other pins is never
reported as the current one.

## How an install stays safe

- **Explicit only.** Importing the voice modules performs no filesystem or
  network access. Status checks never create the voice directory.
- **Streamed and bounded.** Each file is hashed while it streams to disk and is
  cut off as soon as it exceeds its pinned size. A wrong length or digest fails
  the install.
- **Pinned redirects.** npm tarballs are fetched without redirects. Hugging Face
  redirects are followed only over HTTPS to the paths observed for this revision:
  `huggingface.co/api/resolve-cache/...` and `us.aws.cdn.hf.co/xet-bridge-us/...`.
  Any other host, including other CDN regions, is refused.
- **Cancellable and time-bounded.** An install can be aborted. It also stops
  when no data arrives for 60 seconds, or when it runs past 20 minutes for the
  runtime or 2 hours for the model.
- **Checked archives.** Every tarball is validated before anything is
  extracted. Only regular files under `package/` are accepted, within the
  registry's file count and unpacked size. Links, directories, traversal,
  duplicates and Windows device names are refused. No package script runs, and
  no downloaded code is loaded during installation.
- **Atomic publication.** Work happens in a private `.staging-*` directory. The
  install marker is written last, and one rename publishes the component. A
  failure or cancellation removes only that staging directory. An existing
  installation is never partially overwritten: a valid one is kept as is, and an
  invalid one is replaced only by a complete, verified copy.

## Dictation session

`lib/voice-session.ts` returns a separate transcript for each recording. It never
submits the text or touches the editor; the caller decides what to do with it.

- **Separate process.** The first recording runs `scripts/voice-worker.cjs` with the same
  Node executable, from the runtime directory, with no shell. Microphone
  capture, the model load and the decode all happen in that process, so a
  native crash or a long decode cannot freeze Gentle AI. Importing the module or
  creating a session does nothing until a recording is requested.
- **Checked before loading.** Each recording requires both components to be
  reported installed. The worker then checks the files again before it loads
  the native code that uses them: every entry in the runtime and model
  directories must be a plain directory or regular file, owned by the current
  user and not writable by everyone (ownership and modes are not checked on
  Windows). Each required runtime file must be present, and each model file
  must match its pinned size and SHA-256. The digests are recomputed on every
  recording, which reads the whole model (about 670 MB). Directories above the
  voice home are not checked. These checks catch broken or swapped installs;
  they cannot stop someone with the same user account from replacing the files,
  which is the same as running code as that user.
- **Order.** So that the first words are recorded, the worker validates the
  runtime files, loads node-cpal and opens the microphone, then reports
  `recording` and verifies the model digests while recording, reading each
  file in chunks so capture keeps running. The model load and every decode run
  in the background for the same reason, one at a time. Both live and final decoding wait
  for verification. A mismatch closes capture and reports an invalid model.
- **Desktop.** `startDesktop()` loads the recognizer on the first live or final
  decode. After a successful take, the worker keeps the recognizer in memory
  for the next take, not the recording buffer or an open microphone. Each take
  opens a new stream and closes it before final decoding. If closing fails, as on
  Linux devices that cannot pause, the take still delivers its transcript, but
  the worker then exits to release the device and the next take uses a new one.
  Cancellation, failure or session reset releases the worker. Short takes may
  still wait for verification.
- **Terminal.** `start()` uses a new worker for each recording. It resolves once
  the microphone opens. `stop()` waits for exit and returns `{ text, truncated }`.
  On both paths, `cancel()` (or `dispose()`) discards late results. A worker that
  fails to shut down within 2 seconds is killed. If the parent disappears, the
  worker sees its input close and stops capturing.
- **Bounds.** Recording stops by itself after the configured limit (120 seconds
  by default), and the worker then transcribes what it has (`truncated: true`).
  Starting (runtime checks and
  opening the microphone) and transcribing (the rest of the model
  verification, the model load and the decode) each have a 120-second limit. Audio is kept in memory
  only up to the recording limit. All of these are options.
- **Audio.** The worker opens the default input device through node-cpal,
  preferring 32-bit float samples and otherwise using the device's default
  integer or float format. It mixes all channels down to mono and resamples to
  16 kHz in JavaScript (averaging when downsampling, linear interpolation when
  upsampling). No SoX or FFmpeg is used. Less than 0.1 seconds of audio is
  reported as empty, and a blank transcript as no speech.
- **Segments.** No decode gets more than 10 seconds of audio. Longer audio is cut
  at its quietest 200 ms between 5 and 10 seconds into the segment, and the
  transcript joins the segment texts. Desktop decodes finished segments while
  recording, so stopping decodes only the rest; the terminal decodes them all
  after stopping. A segment that fails while recording is decoded again at the
  end. Quiet audio is never dropped from the transcript.
- **TinyASR.** `scripts/voice-tinyasr.cjs` runs the engine in a thread of the
  worker process, because one step can take half a second and the main thread
  receives the microphone. Audio is fed as it arrives, at most a second at a time,
  and waits in memory while the engine is busy, so a slow computer finishes later
  instead of losing words. Segments, their cuts and repeated decodes do not apply.
- **Dropped audio.** If the computer is too busy and capture loses audio,
  dictation continues and the text shows `…` where 100 ms or more are missing,
  as in `La idea es… aparezca en la pantalla`. Audio from both sides is never
  decoded together. A loss at the very end of a recording cannot be placed, so
  it is not marked.
- **Errors.** The worker reports a fixed code only, and the session turns it
  into a fixed message. Native error text, file paths and environment values
  are never included, and the worker's stderr is discarded.
- **Environment.** The worker gets only home, temp, locale and audio-session
  variables (`HOME`, `USERPROFILE`, `SystemRoot`, `windir`, `TEMP`, `TMP`,
  `TMPDIR`, `XDG_RUNTIME_DIR`, `PULSE_SERVER`, `PULSE_COOKIE`, `LANG`, `LC_ALL`,
  `LC_CTYPE`). Credentials, `PATH`, `NODE_OPTIONS` and loader variables are
  dropped.
- **Protocol.** JSON lines with schema `gentle.voice/v1`. The parent sends
  `start` (terminal) or `start-desktop` (each desktop take) with paths computed
  from the pinned manifests, then `stop` or `cancel`. The worker reports
  `recording`, optional `partial` and `level` updates, `transcribing`, and one final
  `result` or `error`. Line bounds apply separately to each take.

The session has been tested only with scripted fake workers and with the real
worker driving fake capture and recognizer modules. It has not loaded the real
native modules, opened a real microphone or transcribed real speech.

## Platform support

All five targets get the pinned runtime and a `node-cpal@1.0.0` capture binary
built for their architecture (checked from the binary headers, not by loading).

| Target | Prerequisites (not checked before loading) |
|--------|--------------------------------------------|
| macOS arm64 | macOS 11 or newer |
| macOS x64 | macOS 10.12 or newer |
| Linux x64, glibc 2.34+ | ALSA `libasound.so.2`; under WSL, a PulseAudio server (WSLg provides one) |
| Linux arm64, glibc 2.34+ | ALSA `libasound.so.2`; under WSL, a PulseAudio server (WSLg provides one) |
| Windows x64 | Microsoft Visual C++ runtime (`vcruntime140.dll`) |

node-cpal requires Node 22 or newer, and a dictation session refuses to start
on an older Node. Gentle AI never downloads or installs the Visual C++ runtime;
a missing runtime is expected to surface as a runtime load failure, which has
not been observed on hardware. `/gentle:voice` then names the runtime to install.

None of these targets has been verified on real hardware yet: native loading,
library paths and microphone capture have not been executed. Linux with a glibc
older than 2.34 is unsupported and the diagnosis names the version found.
Windows ARM64 has no native sherpa-onnx package and is unsupported. musl Linux
is unsupported. On a Microsoft kernel (WSL) the worker selects node-cpal's
shipped PulseAudio backend instead of ALSA, because WSLg exposes audio through
a PulseAudio server and no ALSA device; the backend's own native file is
validated before loading.

## Licenses and attribution

- **Model:** Parakeet TDT 0.6B v3 by NVIDIA, licensed under CC-BY-4.0. The int8
  sherpa-onnx export is by csukuangfj. The export repository has no license file
  of its own; its license is taken from the upstream NVIDIA model.
- **TinyASR:** engine and models by Telegram Messenger, Apache-2.0; the license
  ships as `assets/voice/tinyasr.LICENSE`. The model download includes Silero VAD
  (MIT) without its license text.
- **Runtime:** sherpa-onnx, Apache-2.0. The npm tarballs ship no LICENSE or
  NOTICE file. The platform packages bundle onnxruntime (MIT) without its
  license text.
- **Capture:** node-cpal 1.0.0, ISC. The tarball ships no LICENSE or NOTICE file. Its prebuilt
  binaries link Rust crates whose notices are not included.

These gaps are unresolved and are listed in `VOICE_NOTICES`.
