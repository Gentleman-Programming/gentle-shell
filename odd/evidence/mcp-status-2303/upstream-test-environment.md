# Upstream test-environment remediation: partial

JS and pinned Rust prerequisites are built successfully, with native sources unchanged. Functional checks still fail, and safe full-suite execution under the current account has not been established. No full suite, daemon service or SSH fixture was executed.

## Verified preparation

- `npm ci --ignore-scripts`: exit 0, 288 packages, zero reported vulnerabilities.
- `npm run build`: exit 0, all 11 JS workspaces; CLI bundle 82 files / 9.1 MiB.
- Isolated Rust 1.96.0 with rustfmt/clippy installed via existing rustup 1.28.2; locked env daemon build: exit 0.
- Daemon: Mach-O arm64, 9,216,968 bytes, SHA256 `f3714ddd128855124daada97d5bab8c83998838a3e35946a99605189891982d7`. Embedded npm version 1.4.0; Cargo package version 0.1.0. Version was read from build output, not by running the daemon.
- Node 24.14.1, npm 11.9.0, TypeScript 7.0.2, esbuild 0.28.2, Bun 1.3.13, Darwin 25.5.0 arm64.
- All 2,950 tracked source hashes in candidate/original worktrees remained unchanged; all 53 protected Rust/MCP inputs matched. Both native worktrees remain `c8fb968ea8c5672e11217b02610a729a80cac881`, tree `d93ae646651ca5050e23faf52230003f1aaaf14f`.

No global toolchain, installed SDK, production code, manifest or lockfile was changed. Build preparation is not feature-verification approval.

## Controlled temp-path comparison

The same candidate and named three-case subset ran once per condition. Only owned synthetic HOME/config/temp state was used.

| Condition | Exit | Result |
|---|---:|---|
| Long logical TMPDIR: 85 logical / 93 physical bytes | 1 | 3 failures and one unhandled EINVAL |
| Short physical TMPDIR: 45 bytes | 1 | 2 passes, 1 failure |

The cross-root copied-prefix case and socket take/wait/release case pass with the short physical parent. The stale-lock/two-taker case no longer fails with EINVAL but times out at the existing 5000 ms limit; stderr also reports excess listening listeners. It is **not fixed**. The comparison proves a useful environment correction, not that every failure is environment-caused. No test was skipped, weakened or given a larger timeout; filtered non-target cases are reported separately in raw output.

## Bun fixture observation

Each original fixture mode ran once with Bun 1.3.13 and the short physical temp root:

| Mode | Exit | stdout | stderr |
|---|---:|---|---|
| abort | 0 | one result JSON: aborted, ~178 ms, workerExited false | empty |
| timeout | 0 | one result JSON: timeout, ~303 ms, workerExited false | empty |
| close | 0 | one result JSON: aborted, ~176 ms, workerExited false | empty |

The expected exit JSON is absent. This identifies the missing record but does not prove an exit-hook or buffering mechanism. No fixture or production fix was made. The diagnostic collector's exit 0 means collection completed; it does not mean the existing two-record tests passed.

## Private-material boundary

A single scoped read-only isolation challenge (`mvy033x1-7-0eu0`) found no safe command form for executing all six env files under the current account:

- `packages/env/test/ssh.test.ts:81-111` explicitly supplies generated host/client keys, sshd config, authorized keys, client config and known-hosts paths. `src/ssh.ts` adds identity/known-host restrictions; an absent agent variable removes that ambient channel.
- However, `ssh.test.ts:223-240` exercises `loginShell: true`; `src/ssh.ts:467-482` invokes the real account shell with `-lc`. Synthetic HOME alone is not proof that real account startup files cannot be read.
- Selected OpenSSH default-identity discovery and all platform-specific server defaults were not fully proven confined. No actual private files were inspected to investigate them.
- External SSH is gated by the absence of `PI_ENV_SSH_HOST`; it was not supplied. Parent/global ignore discovery in `daemon/src/list.rs:95-104` and interactive shell startup in `terminal.test.ts:74-81` need a clean execution boundary too.

No claim is made that private access occurred: no env suite or SSH session ran. Do not run the full suite against this account until a disposable execution environment with no access to real HOME/configuration is established. Reading real credentials or weakening assertions is not an acceptable remedy.

## Evidence and disposition

`upstream-test-environment.tar.gz` retains selected raw preparation logs, tracked-source hashes, exact diagnostic commands/environments, stdout/stderr/exits, summary and collector source. It excludes HOME data, caches, node_modules, toolchain files, daemon binary and target outputs. Its relative checksum manifest supports byte verification after extraction.

This records the partial host-stage outcome, not a terminal verification verdict. An existing local Docker engine (28.2.2) was subsequently reached only through explicit `unix:///var/run/docker.sock` with owned empty Docker config. T7 continues by provisioning a disposable CI-like container without host HOME/source/socket mounts, privilege or host namespaces. T4 remains pending behind it. WebSocket and real-watcher failures were not rechecked in the host stage; four historical both-pass failures remain unreplicated. The historical full-suite exit 1 still stands. No approval, publication, release or activation is implied.
