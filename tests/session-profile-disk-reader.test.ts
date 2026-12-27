import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
	type DiskProfileIndeterminateReason,
	readSessionProfileDisk,
} from "../lib/session-profile-disk-reader.ts";
import { profileDefinitionDigest } from "../lib/agent-profiles.ts";
import {
	SESSION_PROFILE_CUSTOM_TYPE as customType,
	createSessionProfileSnapshotBind,
} from "../lib/session-profile-persistence.ts";

const header = { type: "session", id: "session", version: 3 };
function entry(id = "selected", data: unknown = { kind: "clear" }) {
	return {
		type: "custom",
		id,
		parentId: null,
		timestamp: "2026-10-05T00:00:00Z",
		customType,
		data,
	};
}
function fixture(
	t: TestContext,
	branch: unknown[] = [],
	rows: unknown[] = [header, ...branch],
) {
	const root = mkdtempSync(join(tmpdir(), "profile-reader-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const path = join(root, "session.jsonl");
	writeFileSync(
		path,
		rows
			.map((row) => (typeof row === "string" ? row : JSON.stringify(row)))
			.join("\n") + "\n",
	);
	const source = {
		getSessionId: () => "session",
		getSessionFile: (): string | undefined => path,
		getBranch: () => branch,
	};
	return { path, source, read: () => readSessionProfileDisk(source) };
}

test("header only establishes absence", (t) => {
	assert.deepEqual(fixture(t).read(), { status: "absent" });
});

test("ordinary branch without family remains absent despite disk sibling", (t) => {
	const message = {
		type: "message",
		id: "message",
		parentId: null,
		timestamp: "fixture",
	};
	assert.deepEqual(
		fixture(t, [message], [header, message, entry("sibling")]).read(),
		{ status: "absent" },
	);
});

test("omitted data is terminal invalid or unsupported, never older resurrection", (t) => {
	for (const identifier of [customType, "gentle-pi.session-profile/v9"]) {
		const selected = { ...entry(), customType: identifier, data: undefined };
		const result = fixture(t, [entry("older"), selected]).read();
		assert.equal(
			result.status,
			identifier === customType ? "invalid" : "unsupported",
		);
	}
});

for (const [label, data, status] of [
	["clear", { kind: "clear" }, "cleared"],
	[
		"empty",
		{ kind: "bind", origin: "user", name: "chosen", modelProfiles: {} },
		"bound",
	],
	["invalid", { kind: "broken" }, "invalid"],
] as const) {
	test(`corroborated ${label} retains semantic state and original positions`, (t) => {
		const selected = entry("selected", data);
		const message = {
			type: "message",
			id: "message",
			parentId: null,
			timestamp: "fixture",
		};
		const f = fixture(t, [message, selected], [header, "", message, selected]);
		const result = f.read();
		assert.equal(result.status, status);
		assert.equal(result.entryIndex, 1);
		assert.equal(result.lineNumber, 4);
	});
}

test("future newest is terminal; sibling records never win", (t) => {
	const older = entry("older");
	const future = {
		...entry("future"),
		customType: "gentle-pi.session-profile/v2",
	};
	const f = fixture(
		t,
		[older, future],
		[header, older, future, entry("sibling")],
	);
	assert.equal(f.read().status, "unsupported");
});

test("unknown unwritten newest never falls back; trusted failed evidence excludes only its ID", (t) => {
	const older = entry("older");
	const ghost = entry("ghost");
	const f = fixture(t, [older, ghost], [header, older]);
	assert.equal(f.read().status, "indeterminate");
	const options = { knownFailedEntryIds: new Set(["ghost"]) };
	assert.equal(readSessionProfileDisk(f.source, options).status, "cleared");
	writeFileSync(
		f.path,
		[header, older, ghost].map((row) => JSON.stringify(row)).join("\n"),
	);
	assert.equal(readSessionProfileDisk(f.source, options).entryIndex, 0);
	assert.equal(
		readSessionProfileDisk(f.source, {
			knownFailedEntryIds: new Set(["unrelated"]),
		}).entryIndex,
		1,
	);
});

for (const [label, rows] of [
	["wrong session", [{ ...header, id: "other" }, entry()]],
	["wrong header", [{ ...header, type: "message" }, entry()]],
	["duplicate ID", [header, entry(), entry()]],
	["malformed", [header, "{secret"]],
	["truncated", [header, '{"type":']],
	["data mismatch", [header, entry("selected", { kind: "broken" })]],
	["parent mismatch", [header, { ...entry(), parentId: "other" }]],
	["metadata mismatch", [header, { ...entry(), timestamp: "other" }]],
	["custom type mismatch", [header, { ...entry(), customType: "other" }]],
	["extra metadata mismatch", [header, { ...entry(), extra: "changed" }]],
	["nonobject record", [header, "null"]],
	["empty file", []],
	[
		"missing metadata",
		[
			header,
			{ type: "custom", id: "selected", customType, data: { kind: "clear" } },
		],
	],
] as const) {
	test(`${label} is explicitly indeterminate`, (t) => {
		const result = fixture(t, [entry()], [...rows]).read();
		assert.equal(result.status, "indeterminate");
		assert.ok(!JSON.stringify(result).includes("secret"));
	});
}

test("malformed lines are skipped like Pi's session parser, keeping physical line numbers", (t) => {
	const selected = entry();
	for (const rows of [
		[header, "{bad private contents", selected],
		["{bad private contents", header, selected],
		[header, selected, '{"type":"custom","id":"torn'],
	]) {
		const result = fixture(t, [selected], rows).read();
		assert.equal(result.status, "cleared");
		assert.equal(result.lineNumber, rows.indexOf(selected) + 1);
	}
});

test("malformed selected record is missing, never admitted", (t) => {
	const result = fixture(t, [entry()], [header, "{secret"]).read();
	assert.deepEqual(result, {
		status: "indeterminate",
		reason: "selected-record-missing",
	});
});

test("file with only blank or malformed lines has no header", (t) => {
	for (const rows of [[], ["", "{bad"]]) {
		assert.deepEqual(fixture(t, [entry()], rows).read(), {
			status: "indeterminate",
			reason: "missing-header",
		});
	}
});

test("non-string customType is ordinary, non-string kind and empty agent name are invalid", (t) => {
	const ordinary = { ...entry(), customType: 7 };
	assert.deepEqual(fixture(t, [ordinary]).read(), { status: "absent" });
	for (const data of [
		{ kind: 1 },
		{ kind: ["clear"] },
		{
			kind: "bind",
			origin: "user",
			name: "chosen",
			modelProfiles: { "": "provider/model" },
		},
	]) {
		const selected = entry("selected", data);
		assert.equal(fixture(t, [selected]).read().status, "invalid");
	}
});

test("every indeterminate reason is a named literal", () => {
	const reasons = {
		"missing-source": true,
		"invalid-candidate-metadata": true,
		"unreadable-file": true,
		"source-changed": true,
		"invalid-record": true,
		"session-header-mismatch": true,
		"duplicate-id": true,
		"missing-header": true,
		"selected-record-missing": true,
		"selected-record-mismatch": true,
		"unserializable-source": true,
	} satisfies Record<DiskProfileIndeterminateReason, true>;
	assert.equal(Object.keys(reasons).length, 11);
});

test("missing, undefined and unreadable paths are conservative", (t) => {
	const f = fixture(t);
	rmSync(f.path);
	assert.equal(f.read().status, "indeterminate");
	f.source.getSessionFile = () => undefined;
	assert.equal(f.read().status, "indeterminate");
	f.source.getSessionFile = () => f.path;
	assert.equal(
		readSessionProfileDisk(f.source, {
			readFile: () => {
				throw new Error("private");
			},
		}).status,
		"indeterminate",
	);
});

for (const change of ["id", "path", "branch"] as const) {
	test(`source ${change} change during read invalidates authority`, (t) => {
		const f = fixture(t, [entry()]);
		const result = readSessionProfileDisk(f.source, {
			readFile: (path) => {
				const text = readFileSync(path, "utf8");
				if (change === "id") f.source.getSessionId = () => "changed";
				if (change === "path") f.source.getSessionFile = () => "changed";
				if (change === "branch") f.source.getBranch().push(entry("changed"));
				return text;
			},
		});
		assert.equal(result.status, "indeterminate");
	});
}

test("JSON key order and omitted undefined follow serialization; orphan parent is allowed", (t) => {
	const selected = { ...entry(), parentId: "missing-failed", extra: undefined };
	const reversed = Object.fromEntries(Object.entries(selected).reverse());
	assert.equal(
		fixture(t, [selected], [header, reversed]).read().status,
		"cleared",
	);
});

test("unserializable memory and malformed own candidate metadata fail closed", (t) => {
	const circular: any = entry();
	circular.extra = circular;
	assert.equal(
		fixture(t, [circular], [header, entry()]).read().status,
		"indeterminate",
	);
	for (const field of ["id", "parentId", "timestamp"]) {
		const candidate: any = entry();
		delete candidate[field];
		assert.equal(
			fixture(t, [candidate], [header, candidate]).read().status,
			"indeterminate",
		);
	}
});

// B1 (gentle-shell#3840, section 4): a persisted snapshot replays from disk as
// the edited copy with its marker and source digest; no store lookup.
test("a persisted snapshot record reads back bound with its marker, digest and edited copy", (t) => {
	const edited = { worker: { model: "ollama/llama", thinking: "low" as const } };
	const sourceDigest = profileDefinitionDigest({ worker: { model: "ollama/qwen" } });
	const data = createSessionProfileSnapshotBind("local", edited, sourceDigest);
	const result = fixture(t, [entry("selected", data)]).read();
	assert.equal(result.status, "bound");
	if (result.status !== "bound") throw new Error("expected binding");
	assert.deepEqual(result.binding, data);
	assert.equal(result.binding.snapshot, true);
	assert.equal(result.binding.sourceDigest, sourceDigest);
	assert.deepEqual(result.binding.modelProfiles, edited);
});

test("all origins, legacy routes and orchestrator are detached and preserved", (t) => {
	for (const origin of ["user", "local", "repo", "global"]) {
		const selected = entry("selected", {
			kind: "bind",
			origin,
			name: "chosen",
			modelProfiles: {
				worker: "provider/model",
				orchestrator: { effort: "high" },
			},
		});
		const f = fixture(t, [selected]);
		const result = f.read();
		assert.equal(result.status, "bound");
		if (result.status !== "bound") throw new Error("expected binding");
		assert.equal(result.binding.origin, origin);
		assert.deepEqual(result.binding.modelProfiles.orchestrator, {
			thinking: "high",
		});
		result.binding.modelProfiles.worker = { model: "changed" };
		const next = f.read();
		assert.equal(next.status, "bound");
		if (next.status === "bound")
			assert.deepEqual(next.binding.modelProfiles.worker, {
				model: "provider/model",
			});
	}
});

// gentle-shell#4096: ordinary entries can carry megabytes of base64 image data.
test("ordinary image content is never stringified and the selected record still resolves", (t) => {
	const image = "iVBORw0KGgo".repeat(20_000);
	const message = {
		type: "message",
		id: "image",
		parentId: null,
		timestamp: "fixture",
		message: { role: "toolResult", content: [{ type: "image", data: image }] },
	};
	const f = fixture(t, [message, entry()]);
	const original = JSON.stringify;
	let longest = 0;
	JSON.stringify = ((...args: Parameters<typeof original>) => {
		const text = original(...args);
		longest = Math.max(longest, text?.length ?? 0);
		return text;
	}) as typeof original;
	let result: ReturnType<typeof f.read>;
	try {
		result = f.read();
	} finally {
		JSON.stringify = original;
	}
	assert.deepEqual(result, { status: "cleared", entryIndex: 1, lineNumber: 3 });
	assert.ok(longest > 0);
	assert.ok(longest < image.length, `stringified ${longest} characters`);
});
