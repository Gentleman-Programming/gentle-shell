import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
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

test("resolve fails closed for missing and malformed files and drops unusable entries", t => {
	const { root, config, allowed, options } = workspace(t);
	assert.equal(additionalDirectoriesPolicyPath(options), join(config, "additional-directories.json"));
	assert.deepEqual(resolveAdditionalDirectories(options), { directories: [], malformed: false, path: join(config, "additional-directories.json") });

	const file = join(root, "notes.txt");
	writeFileSync(file, "fixture");
	writeFileSync(join(config, "additional-directories.json"), JSON.stringify({
		schema: ADDITIONAL_DIRECTORIES_SCHEMA,
		directories: [allowed, join(root, "missing"), file, parse(root).root],
	}));
	assert.deepEqual(resolveAdditionalDirectories(options).directories, [allowed]);

	writeFileSync(join(config, "additional-directories.json"), "{");
	assert.deepEqual(resolveAdditionalDirectories(options), { directories: [], malformed: true, path: join(config, "additional-directories.json") });
});

test("resolve canonicalizes symlinked directories and removes duplicates", { skip: process.platform === "win32" }, t => {
	const { root, config, allowed, options } = workspace(t);
	const alias = join(root, "alias");
	symlinkSync(allowed, alias, "dir");
	writeFileSync(join(config, "additional-directories.json"), JSON.stringify({ schema: ADDITIONAL_DIRECTORIES_SCHEMA, directories: [allowed, alias] }));
	assert.deepEqual(resolveAdditionalDirectories(options).directories, [allowed]);
});

test("write persists canonical directories atomically and refuses to overwrite malformed config", t => {
	const { config, allowed, options } = workspace(t);
	const path = writeAdditionalDirectoriesPolicy([allowed, allowed], options);
	assert.equal(path, join(config, "additional-directories.json"));
	assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { schema: ADDITIONAL_DIRECTORIES_SCHEMA, directories: [allowed] });
	if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o777, 0o600);
	assert.deepEqual(resolveAdditionalDirectories(options).directories, [allowed]);

	writeFileSync(path, "{");
	assert.throws(() => writeAdditionalDirectoriesPolicy([], options), /malformed or unreadable/);
	assert.equal(readFileSync(path, "utf8"), "{");
});

test("canonicalAdditionalDirectory rejects the filesystem root, files and missing paths", t => {
	const { root, allowed } = workspace(t);
	const file = join(root, "file.txt");
	writeFileSync(file, "fixture");
	assert.equal(canonicalAdditionalDirectory(allowed), allowed);
	assert.equal(canonicalAdditionalDirectory(".", allowed), allowed);
	assert.throws(() => canonicalAdditionalDirectory(parse(root).root), /filesystem root/);
	assert.throws(() => canonicalAdditionalDirectory(file), /existing directory/);
	assert.throws(() => canonicalAdditionalDirectory(join(root, "missing")), /ENOENT/);
	assert.throws(() => canonicalAdditionalDirectory("relative"), /absolute path/);
});
