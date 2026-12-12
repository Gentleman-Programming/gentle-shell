import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { resolveSidebarTabs, writeSidebarTabs } from "../lib/sidebar-tabs-policy.ts";

test("destination preferences persist independently of global Tabs and a file without destinations enables them", t => {
 const home = mkdtempSync(join(tmpdir(), "sidebar-tabs-destinations-"));
 t.after(() => rmSync(home, { recursive: true, force: true }));
 const options = { gentlePiConfigHome: home };
 writeFileSync(join(home, "sidebar-tabs.json"), '{"schema":"gentle-pi.sidebar-tabs/v1","policy":"on"}\n');
 assert.equal(resolveSidebarTabs(options).main, "on");
 assert.equal(resolveSidebarTabs(options).git, "on");
 writeSidebarTabs("on", options, { main: "off", git: "on" });
 writeSidebarTabs("off", options);
 assert.deepEqual([resolveSidebarTabs(options).policy, resolveSidebarTabs(options).main, resolveSidebarTabs(options).git], ["off", "off", "on"]);
 writeSidebarTabs("on", options);
 assert.deepEqual([resolveSidebarTabs(options).policy, resolveSidebarTabs(options).main, resolveSidebarTabs(options).git], ["on", "off", "on"]);
});

test("Git card choices persist independently and a file without them enables both", t => {
 const home = mkdtempSync(join(tmpdir(), "sidebar-tabs-cards-"));
 t.after(() => rmSync(home, { recursive: true, force: true }));
 const options = { gentlePiConfigHome: home };
 const path = join(home, "sidebar-tabs.json");
 for (const raw of ['{"schema":"gentle-pi.sidebar-tabs/v1","policy":"on"}', '{"schema":"gentle-pi.sidebar-tabs/v1","policy":"on","main":"off","git":"on"}']) {
  writeFileSync(path, raw);
  const result = resolveSidebarTabs(options);
  assert.deepEqual([result.malformed, result.gitHistory, result.diff], [false, "on", "on"]);
 }
 writeSidebarTabs("on", options, { main: "off", git: "on", gitHistory: "off", diff: "on" });
 writeSidebarTabs("off", options);
 const result = resolveSidebarTabs(options);
 assert.deepEqual([result.policy, result.main, result.git, result.gitHistory, result.diff], ["off", "off", "on", "off", "on"]);
});

test("global Tabs defaults off, persists both choices, and refuses malformed files", (t) => {
 const home = mkdtempSync(join(tmpdir(), "sidebar-tabs-"));
 t.after(() => rmSync(home, { recursive: true, force: true }));
 const options = { gentlePiConfigHome: home };
 assert.equal(resolveSidebarTabs(options).policy, "off");
 writeSidebarTabs("on", options);
 assert.equal(resolveSidebarTabs(options).policy, "on");
 writeSidebarTabs("off", options);
 assert.equal(resolveSidebarTabs(options).policy, "off");
 const path = resolveSidebarTabs(options).globalFile;
 for (const raw of ["broken", "null", "[]", "{}", '{"schema":"future","policy":"on"}', '{"schema":"gentle-pi.sidebar-tabs/v1","policy":true}', '{"schema":"gentle-pi.sidebar-tabs/v1","policy":"invalid"}', '{"schema":"gentle-pi.sidebar-tabs/v1","policy":"on","git":"maybe"}', '{"schema":"gentle-pi.sidebar-tabs/v1","policy":"on","main":"on","git":"on","gitHistory":"on","diff":null}']) {
  writeFileSync(path, raw);
  const result = resolveSidebarTabs(options);
  assert.equal(result.malformed, true, raw);
  assert.equal(result.policy, "off", raw);
  assert.throws(() => writeSidebarTabs("on", options));
  assert.equal(readFileSync(path, "utf8"), raw);
 }
});

test("a file from a newer release stays readable and writable, and keeps the keys it does not know", t => {
 const home = mkdtempSync(join(tmpdir(), "sidebar-tabs-newer-"));
 t.after(() => rmSync(home, { recursive: true, force: true }));
 const options = { gentlePiConfigHome: home };
 const path = join(home, "sidebar-tabs.json");
 writeFileSync(path, '{"schema":"gentle-pi.sidebar-tabs/v1","policy":"on","main":"on","git":"off","gitHistory":"on","diff":"off","tree":"on","mem":{"local":true}}\n');
 const result = resolveSidebarTabs(options);
 assert.deepEqual([result.malformed, result.policy, result.main, result.git, result.gitHistory, result.diff], [false, "on", "on", "off", "on", "off"]);
 writeSidebarTabs("off", options, { main: "on", git: "on" });
 assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { schema: "gentle-pi.sidebar-tabs/v1", policy: "off", main: "on", git: "on", gitHistory: "on", diff: "off", tree: "on", mem: { local: true } });
});

test("a known destination missing from the file takes its default instead of invalidating the file", t => {
 const home = mkdtempSync(join(tmpdir(), "sidebar-tabs-partial-"));
 t.after(() => rmSync(home, { recursive: true, force: true }));
 const options = { gentlePiConfigHome: home };
 writeFileSync(join(home, "sidebar-tabs.json"), '{"schema":"gentle-pi.sidebar-tabs/v1","policy":"on","main":"off","git":"on","gitHistory":"off"}\n');
 const result = resolveSidebarTabs(options);
 assert.deepEqual([result.malformed, result.policy, result.main, result.git, result.gitHistory, result.diff], [false, "on", "off", "on", "off", "on"]);
 assert.doesNotThrow(() => writeSidebarTabs("on", options));
});
