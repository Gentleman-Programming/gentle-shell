# Windows deployment review for IT

**Decision: evaluate in a managed test environment before deployment.** This is a source review, not a certificate audit, malware verdict or approval to run. No production Authenticode signature was verified on a downloaded binary. A detection alone does not establish its cause. Keep endpoint protection and application control enabled.

## Inventory the actual installation

Record the release URL, version, architecture, installation method and SHA-256 for each delivered file. Include processes launched after installation: the installer signature does not establish the identity of its children.

| Component | Windows delivery and checks | What IT still needs to verify |
| --- | --- | --- |
| Engram | `engram.exe` in amd64 or arm64 ZIPs; `checksums.txt`. Installation docs describe unsigned builds. | Check the exact executable, including any copy found on PATH. Confirm the publisher and investigate any detection with endpoint security. |
| Gentle AI | `gentle-ai.exe` may be compiled locally by the Shell installation path. Gentle AI's release process uses Minisign to authenticate a checksum manifest. | Determine whether the installed file was built locally or downloaded. A signed release cannot confer its signature on a local rebuild. Minisign is not Windows Authenticode. |
| Gentle Shell CLI | Bundled installation uses Node, pnpm and a pinned Go toolchain on Windows. The separate installer is a different path. | Inventory scripts, runtimes, tools and their original suppliers. Do not assume the desktop signer covers them. Check which launcher actually starts. |
| Gentle Shell GPUI | Portable ZIP or per-user Inno Setup installer. The 0.1.35 release record confirms `gentle-shell-server.exe` alongside `gentle-shell-gpui.exe` in the Windows ZIP. | Verify **both executables and the setup EXE**. Local tabs need the server from 0.1.32 onward. Test launching a local agent, not just opening the window. |

## Compare installed and staged copies

From the repository root in PowerShell 7 on Windows, run as the account being evaluated. The script reads metadata and hashes without launching the files. Use a stable local snapshot; Windows trust services may perform certificate lookups under system policy. Use an isolated environment if network access is prohibited.

```powershell
.\scripts\windows-inventory.ps1 > installed.json
$LASTEXITCODE
.\scripts\windows-inventory.ps1 -LiteralPath 'C:\Review', 'D:\Stage\engram.exe' > staged.json
$LASTEXITCODE
$reports = 'installed.json', 'staged.json' | ForEach-Object { Get-Content -Raw $_ | ConvertFrom-Json }
$reports.errors
$reports.files | Sort-Object path | Format-List path,fileVersion,productVersion,sha256,signature,publisher
```

**Default scope:** immediate files in absolute PATH directories and `%LOCALAPPDATA%\Programs\Gentle Shell`, plus these retained copies under both `%LOCALAPPDATA%\gentle-shell` and `%USERPROFILE%\.gentle-shell-bundle`:

- `runtime\engram-*\engram.exe`
- `versions\*\node_modules\gentle-pi\.gentle-ai\*\gentle-ai.exe`

**`-LiteralPath` replaces defaults.** Supply absolute file or directory paths, not wildcards. Directories are not searched recursively. Only the four executable names in the table and `gentle-shell-gpui-<major.minor.patch>-windows-x86_64-setup.exe` qualify. No archives, renamed files, other runtimes, network paths, non-fixed drives or reparse points (including junctions). Stage actual copies on a fixed disk for excluded layouts. In default mode, locations that cannot be used (relative or unexpanded `%VAR%` PATH entries, network paths, non-fixed or missing drives, linked directories, missing or inaccessible directories) are skipped without an error. A product executable that is found but cannot be read is still an error, and so is one that is itself a link (for example in WinGet's `Links` folder on PATH): it is reported as `Link excluded`, not followed; inspect its target with `-LiteralPath`.

**Exit 0** means the report completed, even with no matches or invalid signatures. **Exit 1** indicates an input or inspection failure; check `errors` (each has `path` and `reason`) and any partial rows. Reasons: `Missing path`, `Local path required`, `Fixed disk required`, `Link excluded`, `Unsupported file`, `Expected a file`, `Access denied`, `File read failed`, `Signature check failed`, `Signature check unavailable`, and `Unsupported or inaccessible path` for anything unexpected. With `-LiteralPath`, every rejected input is an error. Each distinct normalized path (case-insensitive) gets a row. `signature` preserves Windows status such as `NotSigned`. Signatures are checked only on Windows; elsewhere `Unavailable` is expected and not an error. On Windows, `Unavailable` means the Authenticode check could not run and is also reported as an error (exit 1); `Error` is a failed check. `publisher` is the signer certificate's subject, issuer and thumbprint, or null without a signer. Missing version resources are null.

Compare each product's paths and hashes with an independently authenticated version inventory. Different hashes warrant investigation, not an automatic age ranking. Versions can be absent or misleading; nothing here establishes currency or approval. Protect reports containing account paths.

## Check identity without running the file

In a managed Windows test environment, set `$file` to one actual downloaded or extracted executable. Repeat for the installer, installed files, updates and any repaired or replaced copies.

```powershell
$file = 'C:\Review\engram.exe'
Get-FileHash -LiteralPath $file -Algorithm SHA256
$sig = Get-AuthenticodeSignature -LiteralPath $file
$sig | Format-List Path, Status, StatusMessage
$sig.SignerCertificate | Format-List Subject, Issuer, Thumbprint, NotBefore, NotAfter
$sig.TimeStamperCertificate | Format-List Subject, Issuer
```

Compare the hash against independently authenticated release evidence. A checksum downloaded beside an archive can detect corruption but cannot alone prove who published it. Verify the certificate chain, timestamp, revocation status and expected signer under corporate policy. A valid signature does not guarantee safe behavior or application-control acceptance. Installer publisher text is not the certificate subject.

If the signature is missing, invalid, unexpected or unverifiable, hold rollout and ask security to review. Preserve the hash, source, timestamp, detection name, relevant Code Integrity or endpoint events and process tree through the approved incident channel. Do not upload proprietary data or grant a blanket publisher exception. Scope any approval to the intended product, version and binaries under IT policy.

## Review data, privileges and connections

- **Engram:** local SQLite memory defaults to `~/.engram/engram.db`. Treat stored project context as sensitive. Define access, encryption, backup, retention and deletion requirements; check optional sync settings. Verify the actual listening interfaces for the HTTP service (default port 7437, configurable with `ENGRAM_PORT`). `ENGRAM_NO_UPDATE_CHECK=1` disables its GitHub version lookup, not all networking.
- **Gentle AI and Shell:** review [telemetry](telemetry.md) before first launch. Gentle AI defaults to sending usage events to `https://telemetry.gentlemanprogramming.com/v1/events` unless disabled or reconfigured. Set `GENTLE_AI_TELEMETRY=0` or `DO_NOT_TRACK=1` in the launching environment and confirm with `gentle-ai telemetry status`. This does not disable model providers, MCP tools, package downloads or updates. Review each separately for data handling and approved destinations.
- **Installation:** test with a standard user. Inspect ownership and write permissions under `%LOCALAPPDATA%\gentle-shell` and the fallback `%USERPROFILE%\.gentle-shell-bundle` for the [bundled installation](bundled-install.md). Do not assume every installer uses these locations. Review agent access to files, commands and network resources under that account.
- **Desktop:** the inspected GPUI documentation describes remote access as off by default. When enabled its documented default listener is `0.0.0.0:47470`, not loopback only. Keep remote access off unless specifically reviewed; validate actual listeners, pairing and firewall rules for the deployed version. Verify update traffic to GitHub Releases and any repair downloads through the corporate proxy.

## Pilot and release gates

1. Test clean install, CLI startup, a local desktop agent, memory operations with synthetic data, upgrade, repair and uninstall. Check for stale launchers and missing or blocked server binaries. Validate rollback to an approved version and account for retained data.
2. Collect effective network destinations, filesystem changes and endpoint events under the organization's proxy, EDR and applicable App Control, AppLocker or Smart App Control policies. Compare against the approved inventory. Escalate discrepancies before rollout.
3. For maintainers: establish trusted build provenance and manual production signing approval. Sign project-owned executables **before** packaging, sign the resulting installer, then generate final checksums. Verify the published files and update path, not only CI outputs. Confirm publisher identity per project; a test certificate is not production evidence.

## Evidence boundaries

Local snapshots, not a live release inventory. Paths below are relative to each repository:

- Engram `11521f4f`: `.goreleaser.yaml`, `docs/INSTALLATION.md`, `README.md`, `internal/version/check.go`.
- Gentle AI `413c4f92d`: `docs/release-signing.md`, `.github/workflows/release.yml`, `internal/telemetry/killswitch.go`, `internal/telemetry/telemetry.go`.
- Gentle Shell `9cccb6218`: `package.json`, [bundled installation](bundled-install.md), [telemetry](telemetry.md).
- GPUI `6115f6bc` (0.1.30): `.github/workflows/release.yml`, `docs/security.md`, `crates/app/src/features/app_update/`. This snapshot predates the bundled server. The later 0.1.35 release record confirms packaging, not successful Windows self-repair or production signing. Recheck these details for the target version.
