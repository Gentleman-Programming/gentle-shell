import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse, relative } from "node:path";
import test from "node:test";
import {
	ADDITIONAL_DIRECTORIES_SCHEMA,
	additionalDirectoriesPolicyPath,
	canonicalAdditionalDirectory,
	parseAdditionalDirectoriesPolicyFile,
	resolveAdditionalDirectories,
	writeAdditionalDirectoriesPolicy,
} from "../lib/additional-directories-policy.ts";

function workspace(t: test.TestContext) {
	const root = realpathSync.native(mkdtempSync(join(tmpdir(), "additional-directories-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const config = join(root, "config"), allowed = join(root, "allowed");
	mkdirSync(config);
	mkdirSync(allowed);
	return { root, config, allowed, options: { gentlePiConfigHome: config } };
}

test("parse accepts only the exact schema and absolute string directories", () => {
	assert.deepEqual(parseAdditionalDirectoriesPolicyFile(JSON.stringify({ schema: ADDITIONAL_DIRECTORIES_SCHEMA, directories: ["/one", "/two"] })), ["/one", "/two"]);
	for (const raw of [
		"{",
		"null",
		"[]",
		JSON.stringify({ schema: "gentle-pi.additional-directories/v0", directories: ["/one"] }),
		JSON.stringify({ schema: ADDITIONAL_DIRECTORIES_SCHEMA, directories: ["/one"], extra: true }),
		JSON.stringify({ schema: ADDITIONAL_DIRECTORIES_SCHEMA, directories: "REL" }),
		JSON.stringify({ schema: ADDITIONAL_DIRECTORIES_SCHEMA, directories: ["relative"] }),
		JSON.stringify({ schema: ADDITIONAL_DIRECTORIES_SCHEMA, directories: [7] }),
		JSON.stringify({ schema: ADDITIONAL_DIRECTORIES_SCHEMA, directories: [""] }),
	]) assert.equal(parseAdditionalDirectoriesPolicyFile(raw), undefined, raw);
});

test("resolve fails closed for missing and malformed files and keeps inactive entries visible", t => {
	const { root, config, allowed, options } = workspace(t);
	const path = additionalDirectoriesPolicyPath(options);
	assert.equal(path, join(config, "additional-directories.json"));
	assert.deepEqual(resolveAdditionalDirectories(options), { directories: [], entries: [], malformed: false, path });

	const file = join(root, "notes.txt");
	writeFileSync(file, "fixture");
	const missing = join(root, "missing");
	writeFileSync(path, JSON.stringify({
		schema: ADDITIONAL_DIRECTORIES_SCHEMA,
		directories: [allowed, missing, file, parse(root).root],
	}));
	const resolved = resolveAdditionalDirectories(options);
	assert.deepEqual(resolved.directories, [allowed]);
	assert.deepEqual(resolved.entries, [
		{ path: allowed, active: true },
		{ path: missing, active: false, reason: "missing" },
		{ path: file, active: false, reason: "not-directory" },
		{ path: parse(root).root, active: false, reason: "root" },
	]);
	assert.equal(resolved.malformed, false);
	assert.equal(typeof resolved.revision, "string");

	writeFileSync(path, "{");
	const malformed = resolveAdditionalDirectories(options);
	assert.deepEqual(malformed, { directories: [], entries: [], malformed: true, revision: malformed.revision, path });
	assert.equal(typeof malformed.revision, "string");
});

test("relative config homes fail closed even when the file exists beside the checkout", t => {
	const { config, allowed } = workspace(t);
	writeFileSync(join(config, "additional-directories.json"), JSON.stringify({ schema: ADDITIONAL_DIRECTORIES_SCHEMA, directories: [allowed] }));
	const options = { gentlePiConfigHome: relative(process.cwd(), config) };
	const resolved = resolveAdditionalDirectories(options);
	assert.deepEqual(resolved.directories, []);
	assert.deepEqual(resolved.entries, []);
	assert.equal(resolved.malformed, true);
	assert.throws(() => writeAdditionalDirectoriesPolicy([allowed], options), /home must be absolute/);
});

test("resolve rejects non-canonical symlink entries and removes duplicates", { skip: process.platform === "win32" }, t => {
	const { root, config, allowed, options } = workspace(t);
	const alias = join(root, "alias");
	symlinkSync(allowed, alias, "dir");
	writeFileSync(join(config, "additional-directories.json"), JSON.stringify({ schema: ADDITIONAL_DIRECTORIES_SCHEMA, directories: [allowed, alias, allowed] }));
	const resolved = resolveAdditionalDirectories(options);
	assert.deepEqual(resolved.directories, [allowed]);
	assert.deepEqual(resolved.entries, [
		{ path: allowed, active: true },
		{ path: alias, active: false, reason: "changed" },
	]);
});

test("replacing an authorized directory with a symlink keeps the grant inactive", { skip: process.platform === "win32" }, t => {
	const { root, config, allowed, options } = workspace(t);
	const elsewhere = join(root, "elsewhere");
	mkdirSync(elsewhere);
	writeFileSync(join(config, "additional-directories.json"), JSON.stringify({ schema: ADDITIONAL_DIRECTORIES_SCHEMA, directories: [allowed] }));
	assert.deepEqual(resolveAdditionalDirectories(options).directories, [allowed]);
	rmSync(allowed, { recursive: true });
	symlinkSync(elsewhere, allowed, "dir");
	const resolved = resolveAdditionalDirectories(options);
	assert.deepEqual(resolved.directories, []);
	assert.deepEqual(resolved.entries, [{ path: allowed, active: false, reason: "changed" }]);
});

test("write persists canonical directories atomically, preserves inactive entries and refuses malformed config", t => {
	const { config, allowed, root, options } = workspace(t);
	const path = writeAdditionalDirectoriesPolicy([allowed, allowed], options);
	assert.equal(path, join(config, "additional-directories.json"));
	assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { schema: ADDITIONAL_DIRECTORIES_SCHEMA, directories: [allowed] });
	if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o777, 0o600);
	assert.deepEqual(resolveAdditionalDirectories(options).directories, [allowed]);

	const allowed2 = join(root, "allowed2");
	mkdirSync(allowed2);
	const missing = join(root, "missing");
	writeFileSync(path, JSON.stringify({ schema: ADDITIONAL_DIRECTORIES_SCHEMA, directories: [allowed, missing] }));
	writeAdditionalDirectoriesPolicy([allowed, missing, allowed2], options);
	assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).directories, [allowed, missing, allowed2]);
	assert.deepEqual(resolveAdditionalDirectories(options).directories, [allowed, allowed2]);
	assert.deepEqual(resolveAdditionalDirectories(options).entries.find(entry => entry.path === missing), { path: missing, active: false, reason: "missing" });

	writeFileSync(path, "{");
	assert.throws(() => writeAdditionalDirectoriesPolicy([], options), /malformed or unreadable/);
	assert.equal(readFileSync(path, "utf8"), "{");
});

test("a stale writer cannot overwrite a concurrent update and a lock refuses overlapping writes", t => {
	const { config, allowed, root, options } = workspace(t);
	const allowed2 = join(root, "allowed2");
	const allowed3 = join(root, "allowed3");
	mkdirSync(allowed2);
	mkdirSync(allowed3);
	const path = writeAdditionalDirectoriesPolicy([allowed], options, null);
	const first = resolveAdditionalDirectories(options).revision ?? null;
	writeAdditionalDirectoriesPolicy([allowed2], options, first);
	assert.throws(() => writeAdditionalDirectoriesPolicy([allowed3], options, first), /changed during the update/);
	assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).directories, [allowed2]);

	mkdirSync(`${path}.lock`);
	try {
		assert.throws(() => writeAdditionalDirectoriesPolicy([allowed3], options), /update is in progress/);
	} finally {
		rmSync(`${path}.lock`, { recursive: true, force: true });
	}
	assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).directories, [allowed2]);
});

test("canonicalAdditionalDirectory rejects the filesystem root, files and missing paths", t => {
	const { root, allowed } = workspace(t);
	const file = join(root, "file.txt");
	writeFileSync(file, "fixture");
	assert.equal(canonicalAdditionalDirectory(allowed), allowed);
	assert.equal(canonicalAdditionalDirectory(".", allowed), allowed);
	assert.throws(() => canonicalAdditionalDirectory(parse(root).root), /filesystem root/);
	assert.throws(() => canonicalAdditionalDirectory(file), /existing directory/);
	assert.throws(() => canonicalAdditionalDirectory(join(root, "missing")), /existing directory/);
	assert.throws(() => canonicalAdditionalDirectory("relative"), /absolute path/);
});
