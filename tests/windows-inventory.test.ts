import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, delimiter } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const hasPwsh = spawnSync("pwsh", ["-NoProfile", "-Command", "exit 0"], { timeout: 30_000 }).status === 0;
// On Windows CI pwsh must exist: fail instead of skipping, so a green step proves the run.
if (process.platform === "win32" && !hasPwsh) throw new Error("pwsh is required on Windows");
const skip = hasPwsh ? false : "pwsh is not available";
const script = fileURLToPath(new URL("../scripts/windows-inventory.ps1", import.meta.url));
function fixture(t: TestContext) {
  // native expands Windows 8.3 short names (RUNNER~1), which the inventory reports in long form.
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "inventory [IT] ")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  function file(name: string) {
    const path = join(root, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, path);
    return path;
  }
  function run(paths: string[] = [], status = 0, pathEntries = [join(root, "bin"), join(root, "other"), join(root, "bin")]) {
    const result = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", `
      $env:PATH = $env:FixturePath
      $env:LOCALAPPDATA = $env:USERPROFILE = $env:FixtureRoot
      $items = @($env:FixtureItems | ConvertFrom-Json)
      if ($items.Count) { & $env:FixtureScript -LiteralPath $items } else { & $env:FixtureScript }
      exit $LASTEXITCODE`], {
      encoding: "utf8", cwd: root, timeout: 60_000,
      env: { ...process.env, POWERSHELL_TELEMETRY_OPTOUT: "1", POWERSHELL_UPDATECHECK: "Off", FixtureScript: script, FixtureRoot: root, FixtureItems: JSON.stringify(paths),
        FixturePath: pathEntries.join(delimiter) },
    });
    assert.ifError(result.error);
    assert.equal(result.stderr, "");
    assert.equal(result.status, status, result.stdout);
    return JSON.parse(result.stdout);
  }
  return { root, file, run };
}

test("literal staging excludes defaults, unrelated names and descendants; reports evidence once per path", { skip }, t => {
  const { root, file, run } = fixture(t);
  const exe = file("engram.exe");
  const setup = file("gentle-shell-gpui-0.1.35-windows-x86_64-setup.exe");
  file("gentle-shell-gpui-extra-windows-x86_64-setup.exe");
  file("bin/gentle-ai.exe");
  const report = run([root, exe]);
  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.files.map((f: {path:string}) => f.path).sort(), [exe, setup].sort());
  for (const row of report.files) {
    assert.equal(row.sha256, createHash("sha256").update(row.path).digest("hex").toUpperCase());
    assert.equal(row.fileVersion, null);
    assert.equal(row.productVersion, null);
    assert.equal(row.publisher, null);
    // Fixtures are text, not PE files: Windows reports UnknownError for them (observed on windows-latest).
    assert.equal(row.signature, process.platform === "win32" ? "UnknownError" : "Unavailable");
  }
});

test("defaults include retained bundle versions, desktop and every distinct PATH copy", { skip }, t => {
  const { file, run } = fixture(t);
  const expected = ["bin/engram.exe", "other/engram.exe", "Programs/Gentle Shell/gentle-shell-gpui.exe",
    "Programs/Gentle Shell/gentle-shell-server.exe", "gentle-shell/runtime/engram-3.7.0/engram.exe",
    ".gentle-shell-bundle/versions/old/node_modules/gentle-pi/.gentle-ai/1.2.3/gentle-ai.exe"].map(file);
  file("gentle-shell/runtime/unrelated/engram.exe");
  const report = run();
  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.files.map((f: {path:string}) => f.path).sort(), expected.sort());
});

test("empty results stay arrays; missing and unsupported inputs preserve successful rows", { skip }, t => {
  const { root, file, run } = fixture(t);
  assert.deepEqual(run([root]), { files: [], errors: [] });
  const good = file("gentle-ai.exe");
  const bad = [join(root, "missing"), file("other.exe")];
  const report = run([good, ...bad], 1);
  assert.deepEqual(report.files.map((f: {path:string}) => f.path), [good]);
  assert.deepEqual(report.errors.map((e: {path:string}) => e.path), bad);
});

test("default mode skips unusable PATH entries silently and keeps usable ones", { skip }, t => {
  const { root, file, run } = fixture(t);
  const good = file("bin/engram.exe");
  mkdirSync(join(root, "real"));
  file("real/gentle-ai.exe");
  symlinkSync(join(root, "real"), join(root, "linked"));
  const entries = ["relative/dir", "%FIXTURE_UNSET%/bin", join(root, "missing"), join(root, "linked"),
    join(root, "bin/engram.exe"), "//server/share", join(root, "bin")];
  const report = run([], 0, entries);
  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.files.map((f: {path:string}) => f.path), [good]);
});

test("default mode skips an inaccessible PATH directory but reports an unreadable found executable", { skip: skip || process.platform === "win32" || process.getuid?.() === 0 }, t => {
  const { root, file, run } = fixture(t);
  file("locked/engram.exe");
  const exe = join(root, "locked/engram.exe");
  chmodSync(join(root, "locked"), 0);
  try {
    assert.deepEqual(run([], 0, [join(root, "locked")]), { files: [], errors: [] });
  } finally { chmodSync(join(root, "locked"), 0o755); }
  chmodSync(exe, 0);
  const report = run([], 1, [join(root, "locked")]);
  assert.deepEqual(report.errors, [{ path: exe, reason: "File read failed" }]);
});

test("explicit inputs report the real reason of each rejection", { skip }, t => {
  const { root, file, run } = fixture(t);
  mkdirSync(join(root, "real"));
  symlinkSync(join(root, "real"), join(root, "linked"));
  const other = file("other.exe");
  const report = run(["relative/engram.exe", join(root, "missing"), join(root, "linked"), other], 1);
  assert.deepEqual(report.files, []);
  assert.deepEqual(report.errors, [
    { path: "relative/engram.exe", reason: "Local path required" },
    { path: join(root, "missing"), reason: "Missing path" },
    { path: join(root, "linked"), reason: "Link excluded" },
    { path: other, reason: "Unsupported file" },
  ]);
});

test("explicit inaccessible directory reports access denied", { skip: skip || process.platform === "win32" || process.getuid?.() === 0 }, t => {
  const { root, file, run } = fixture(t);
  file("locked/engram.exe");
  chmodSync(join(root, "locked"), 0);
  try {
    const report = run([join(root, "locked")], 1);
    assert.deepEqual(report.errors, [{ path: join(root, "locked"), reason: "Access denied" }]);
  } finally { chmodSync(join(root, "locked"), 0o755); }
});

test("Windows: a Microsoft-signed executable reports Valid, publisher and hash", { skip: process.platform !== "win32" ? "Windows only" : skip }, t => {
  const { root, run } = fixture(t);
  const source = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", "[Environment]::ProcessPath"],
    { encoding: "utf8", timeout: 60_000 }).stdout.trim();
  assert.ok(source, "pwsh path");
  const exe = join(root, "engram.exe");
  copyFileSync(source, exe);
  const { files, errors } = run([exe]);
  assert.deepEqual(errors, []);
  assert.equal(files.length, 1);
  assert.equal(files[0].signature, "Valid");
  assert.match(files[0].publisher.subject, /Microsoft/);
  assert.match(files[0].publisher.thumbprint, /^[0-9A-F]{40}$/i);
  assert.equal(files[0].sha256, createHash("sha256").update(readFileSync(source)).digest("hex").toUpperCase());
});
