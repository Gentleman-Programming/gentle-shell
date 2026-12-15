import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, delimiter } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../scripts/windows-inventory.ps1", import.meta.url));
function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "inventory [IT] ")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  function file(name: string) {
    const path = join(root, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, path);
    return path;
  }
  function run(paths: string[] = [], status = 0) {
    const result = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", `
      $env:PATH = $env:FixturePath
      $env:LOCALAPPDATA = $env:USERPROFILE = $env:FixtureRoot
      $items = @($env:FixtureItems | ConvertFrom-Json)
      if ($items.Count) { & $env:FixtureScript -LiteralPath $items } else { & $env:FixtureScript }
      exit $LASTEXITCODE`], {
      encoding: "utf8", cwd: root,
      env: { ...process.env, FixtureScript: script, FixtureRoot: root, FixtureItems: JSON.stringify(paths),
        FixturePath: [join(root, "bin"), join(root, "other"), join(root, "bin")].join(delimiter) },
    });
    assert.ifError(result.error);
    assert.equal(result.stderr, "");
    assert.equal(result.status, status, result.stdout);
    return JSON.parse(result.stdout);
  }
  return { root, file, run };
}

test("literal staging excludes defaults, unrelated names and descendants; reports evidence once per path", t => {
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
    assert.equal(row.signature, process.platform === "win32" ? "NotSigned" : "Unavailable");
  }
});

test("defaults include retained bundle versions, desktop and every distinct PATH copy", t => {
  const { file, run } = fixture(t);
  const expected = ["bin/engram.exe", "other/engram.exe", "Programs/Gentle Shell/gentle-shell-gpui.exe",
    "Programs/Gentle Shell/gentle-shell-server.exe", "gentle-shell/runtime/engram-3.7.0/engram.exe",
    ".gentle-shell-bundle/versions/old/node_modules/gentle-pi/.gentle-ai/1.2.3/gentle-ai.exe"].map(file);
  file("gentle-shell/runtime/unrelated/engram.exe");
  const report = run();
  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.files.map((f: {path:string}) => f.path).sort(), expected.sort());
});

test("empty results stay arrays; missing and unsupported inputs preserve successful rows", t => {
  const { root, file, run } = fixture(t);
  assert.deepEqual(run([root]), { files: [], errors: [] });
  const good = file("gentle-ai.exe");
  const bad = [join(root, "missing"), file("other.exe")];
  const report = run([good, ...bad], 1);
  assert.deepEqual(report.files.map((f: {path:string}) => f.path), [good]);
  assert.deepEqual(report.errors.map((e: {path:string}) => e.path), bad);
});
