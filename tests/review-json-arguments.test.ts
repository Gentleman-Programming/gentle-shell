import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { stream as streamAnthropic } from "@earendil-works/pi-ai/api/anthropic-messages";
import { normalizeContext, validateToolArguments, type Model, type ToolCall } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { NativeReviewCli } from "../lib/native-review-cli.ts";
import { __testing, createGentleAiExtension } from "../extensions/gentle-ai.ts";

const metadata = join(dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-ai"))), "..", "package.json");
const version: string = JSON.parse(readFileSync(metadata, "utf8")).version;
assert.match(version, /^\d+\.\d+\.\d+$/);
const [major, minor] = version.split(".").map(Number);
assert.ok(major >= 1, `Pi AI >=1.0.0 required, installed ${version}`);
const coercesStringNull = major > 1 || (major === 1 && minor >= 5);

function registeredTools(): Map<string, any> {
	const tools = new Map<string, any>();
	createGentleAiExtension({ nativeReviewCli: null })({
		on() {}, registerCommand() {}, registerTool(tool: any) { tools.set(tool.name, tool); },
	} as unknown as ExtensionAPI);
	return tools;
}

const tools = registeredTools();
function validate(name: string, args: Record<string, unknown>): any {
	return validateToolArguments(tools.get(name), { type: "toolCall", id: "json-arguments", name, arguments: args as ToolCall["arguments"] });
}

test("registered review schemas have plain object parameters with no root-level union combinators (#1698)", () => {
	for (const [name, tool] of tools) {
		assert.equal(tool.parameters.type, "object", `${name} parameters must be an object`);
		assert.equal(tool.parameters.anyOf, undefined, `${name} parameters must not have root-level anyOf`);
		assert.equal(tool.parameters.oneOf, undefined, `${name} parameters must not have root-level oneOf`);
		assert.equal(tool.parameters.allOf, undefined, `${name} parameters must not have root-level allOf`);
	}
});

test("public Anthropic non-strict adapter preserves the complete review tool declarations", async () => {
	const model: Model<"anthropic-messages"> = {
		id: "claude-sonnet-4-20250514", name: "Payload-only model", api: "anthropic-messages", provider: "anthropic",
		baseUrl: "https://example.invalid", input: ["text"], reasoning: false,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200000, maxTokens: 1024,
		compat: { supportsStrictTools: false },
	};
	let payload: any;
	let transportCalls = 0;
	const sentinel = "PAYLOAD_CAPTURED_BEFORE_TRANSPORT";
	const result = await streamAnthropic(model, normalizeContext({ messages: [{ role: "user", content: "payload only", timestamp: 0 }], tools: [...tools.values()] }), {
		apiKey: "dummy-test-key", env: {},
		onPayload(value) { payload = value; throw new Error(sentinel); },
		fetch: async () => { transportCalls++; throw new Error("TRANSPORT_MUST_NOT_RUN"); },
	}).result();
	assert.equal(transportCalls, 0);
	assert.equal(result.stopReason, "error");
	assert.match(result.errorMessage ?? "", new RegExp(sentinel));
	assert.ok(payload, "adapter reached payload callback");
	const emitted = new Map<string, any>(payload.tools.map((tool: any) => [tool.name, tool.input_schema]));
	const controller = emitted.get("gentle_review");
	assert.equal(controller.type, "object");
	assert.deepEqual(controller.required, ["operation"]);
	assert.deepEqual(Object.keys(controller.properties).sort(), ["operation", "lineageId", "selectionBinding", "intendedUntracked", "untrackedScope", "changeName", "idempotencyKey", "transition", "input", "outputPath", "inputPath", "operationId", "lineageIds", "workspaceRoot"].sort());
	assert.ok(controller.properties.input.anyOf.some((schema: any) => schema.type === "object"));
	assert.match(controller.properties.input.description, /START\/ASSESS\/answer-consent\/abandon/);
	assert.deepEqual(controller.properties.operation.enum, tools.get("gentle_review").parameters.properties.operation.enum);
	for (const name of ["gentle_review_capture", "gentle_review_capture_group"]) {
		const schema = emitted.get(name);
		assert.deepEqual(schema.required, tools.get(name).parameters.required);
		assert.deepEqual(schema.properties, tools.get(name).parameters.properties);
	}
	assert.ok(emitted.get("gentle_review_capture_group").properties.collectBindings.items.anyOf.some((schema: any) => schema.type === "object"));
	// Anthropic omits the root operation constraints. Even its broader nullable
	// declaration cannot grant consent, maintenance, or native execution.
	let nativeCalls = 0;
	const native = new Proxy({}, { get() { return async () => { nativeCalls++; }; } }) as NativeReviewCli;
	for (const operation of ["start", "assess", "answer-consent", "inspect", "reset", "recover"]) {
		const inputs = operation === "start" || operation === "assess" || operation === "answer-consent" ? [null] : [null, { consentBinding: "opaque", answer: "granted" }];
		for (const input of inputs) {
			const args = validateToolArguments({ ...tools.get("gentle_review"), parameters: controller }, { type: "toolCall", id: "provider-shell", name: "gentle_review", arguments: { operation, input } });
			assert.deepEqual(args.input, input, "provider-shell validation accepts and retains this input");
			if (input === null) {
				await assert.rejects(__testing.executeReviewControllerOperation(args, process.cwd(), native));
			} else {
				const outcome: any = await __testing.executeReviewControllerOperation(args, process.cwd(), native);
				assert.equal(outcome.status, "blocked", `${operation}: a foreign object is refused by the operation's own input validation`);
				assert.equal(outcome.mutation_performed, false);
			}
		}
	}
	assert.equal(nativeCalls, 0);
});

const binding = { name: "reviewer_result", arguments: [] };

test("STATUS accepts object selectors and rejects malformed input before native access", async () => {
 const input = { baseRef: "HEAD", committedOnly: true };
 assert.equal(__testing.parseReviewControllerParameters(validate("gentle_review", { operation: "status", input })).input, JSON.stringify(input));
 let calls = 0;
 const native = new Proxy({}, { get: () => async () => { calls++; throw new Error("invalid input reached native"); } }) as NativeReviewCli;
 for (const malformed of [null, [], 42]) await assert.rejects(__testing.executeReviewControllerOperation({ operation: "status", input: malformed }, process.cwd(), native), /input|JSON|object/i);
 for (const malformed of [{ baseRef: "HEAD" }, { baseRef: "HEAD", committedOnly: false }, { unexpected: true }]) {
  const result = await __testing.executeReviewControllerOperation({ operation: "status", input: malformed }, process.cwd(), native);
  assert.equal(result.outcome, "native-status-input-invalid");
 }
 assert.equal(calls, 0);
});
test("registered review schemas admit START/ASSESS objects and ordered capture objects", () => {
	for (const operation of ["start", "assess"]) {
		const input = operation === "start" ? { mode: "ordinary" } : { committedOnly: true, baseRef: "HEAD" };
		assert.deepEqual(validate("gentle_review", { operation, input }).input, input);
		assert.equal(__testing.parseReviewControllerParameters(validate("gentle_review", { operation, input })).input, JSON.stringify(input));
	}
	assert.deepEqual(validate("gentle_review_capture", { lineageId: "l", collectBinding: binding }).collectBinding, binding);
	const ordered = [binding, ' { "name": "second", "arguments": [] } '];
	const args = validate("gentle_review_capture_group", { lineageId: "l", collectBindings: ordered });
	assert.deepEqual(__testing.parseReviewCaptureGroupParameters(args).collectBindings, [JSON.stringify(binding), ordered[1]]);
});

test("answer-consent admits JSON object input and coerces it cleanly (#2375)", async () => {
	const input = { consentBinding: "bound-1", answer: "granted" };
	assert.deepEqual(validate("gentle_review", { operation: "answer-consent", input }).input, input);
	assert.equal(
		__testing.parseReviewControllerParameters(validate("gentle_review", { operation: "answer-consent", input })).input,
		JSON.stringify(input),
	);
	const native = { targetStatus: async () => ({ targetIdentity: "t1" }) } as unknown as NativeReviewCli;
	const outcome = await __testing.executeReviewControllerOperation(
		validate("gentle_review", { operation: "answer-consent", input }),
		process.cwd(),
		native,
	);
	assert.equal(outcome.operation, "answer-consent");
	assert.match(String(outcome.outcome), /consent-binding-stale/);
});

test("abandon admits JSON object input and coerces it to a serialized string", () => {
	const input = { actor: "loonbac", reason: "operator_disposition" };
	const args = validate("gentle_review", { operation: "abandon", lineageId: "review-1", input });
	assert.deepEqual(args.input, input);
	assert.equal(__testing.parseReviewControllerParameters(args).input, JSON.stringify(input));
});

test("validated abandon objects reach the mocked native facade and still fail closed", async () => {
	let statusCalls = 0;
	let abandonCalls = 0;
	const native = {
		reviewStatus: async () => { statusCalls++; return { entries: [] }; },
		abandon: async () => { abandonCalls++; },
	} as unknown as NativeReviewCli;
	const bad = await __testing.executeReviewControllerOperation(validate("gentle_review", { operation: "abandon", lineageId: "review-1", input: { actor: "loonbac", reason: "not-a-reason" } }), process.cwd(), native);
	assert.equal(bad.outcome, "native-input-invalid");
	assert.equal(statusCalls, 0);
	const ineligible = await __testing.executeReviewControllerOperation(validate("gentle_review", { operation: "abandon", lineageId: "review-1", input: { actor: "loonbac", reason: "operator_disposition" } }), process.cwd(), native);
	assert.equal(ineligible.outcome, "native-abandon-ineligible");
	assert.equal(statusCalls, 1);
	assert.equal(abandonCalls, 0);
});

test("validated ASSESS objects reach the mocked native facade with parsed fields", async () => {
	const requests: unknown[] = [];
	const baseRef = execFileSync("git", ["rev-parse", "HEAD"], { cwd: process.cwd(), encoding: "utf8" }).trim();
	const native = { assess: async (request: unknown) => { requests.push(request); throw new Error("mock assessment unavailable"); } } as unknown as NativeReviewCli;
	for (const input of [{ baseRef: "HEAD", committedOnly: true, nativeReviewOutcome: "unknown" }, ' { "baseRef": "HEAD", "committedOnly": true, "nativeReviewOutcome": "unknown" } ']) {
		await __testing.executeReviewControllerOperation(validate("gentle_review", { operation: "assess", input }), process.cwd(), native);
	}
	assert.equal(requests.length, 2);
	assert.deepEqual(requests[0], { cwd: process.cwd(), baseRef, committedOnly: true });
	assert.deepEqual(requests[1], requests[0]);
});

test("ASSESS accepts empty and whitespace-only string input as an empty object (#1648)", async () => {
	const requests: unknown[] = [];
	const native = { assess: async (request: unknown) => { requests.push(request); throw new Error("mock assessment unavailable"); } } as unknown as NativeReviewCli;
	for (const input of ["", "   "]) {
		await __testing.executeReviewControllerOperation({ operation: "assess", input }, process.cwd(), native);
	}
	assert.deepEqual(requests, [{ cwd: process.cwd() }, { cwd: process.cwd() }]);
	await assert.rejects(
		() => __testing.executeReviewControllerOperation({ operation: "assess", input: "{" }, process.cwd(), native),
		/not valid JSON/,
	);
	assert.equal(requests.length, 2);
});

test("ASSESS ignores empty top-level selection defaults and targets the selected child repository (#2808)", async (t) => {
	const parent = realpathSync(mkdtempSync(join(tmpdir(), "assess-parent-")));
	t.after(() => rmSync(parent, { recursive: true, force: true }));
	const selected = join(parent, "selected");
	const other = join(parent, "other");
	for (const cwd of [selected, other]) {
		mkdirSync(cwd);
		execFileSync("git", ["init", "--initial-branch=fixture"], { cwd, stdio: "ignore" });
	}
	const requests: unknown[] = [];
	const native = { assess: async (request: unknown) => { requests.push(request); throw new Error("fixture assessment unavailable"); } } as unknown as NativeReviewCli;
	for (const defaults of [{}, { intendedUntracked: [] }, { untrackedScope: "select" }, { untrackedScope: "exclude" }, { intendedUntracked: [], untrackedScope: "select" }, { intendedUntracked: [], untrackedScope: "exclude" }]) {
		const args = validate("gentle_review", { operation: "assess", workspaceRoot: selected, input: "{}", ...defaults });
		const original = structuredClone(args);
		const parsed = __testing.parseReviewControllerParameters(args);
		assert.equal("intendedUntracked" in parsed, false);
		assert.equal("untrackedScope" in parsed, false);
		const result = await __testing.executeReviewControllerOperation(args, parent, native);
		assert.equal(result.operation, "assess");
		assert.deepEqual(args, original, "normalization must not mutate the caller input");
	}
	assert.deepEqual(requests, Array.from({ length: 6 }, () => ({ cwd: selected })), "all equivalent calls reach the selected repository; the fixture deliberately reports native unavailability");
});

test("ASSESS still rejects meaningful or malformed top-level untracked selection (#2808)", () => {
	for (const defaults of [
		{ intendedUntracked: ["new.ts"] },
		{ intendedUntracked: ["new.ts"], untrackedScope: "select" },
		{ intendedUntracked: null }, { intendedUntracked: "" }, { intendedUntracked: undefined },
		{ intendedUntracked: [], untrackedScope: "unknown" }, { untrackedScope: null },
	]) assert.throws(() => __testing.parseReviewControllerParameters({ operation: "assess", ...defaults }), /does not accept/);
	for (const operation of ["status", "start", "answer-consent", "reset"]) {
		assert.throws(() => __testing.parseReviewControllerParameters({ operation, intendedUntracked: [], untrackedScope: "select" }), /does not accept/);
	}
});

test("serialized inputs remain byte-for-byte unchanged at validation and facade parsing", () => {
	const input = ' \n{ "mode" : "ordinary" }\t';
	for (const operation of ["start", "assess", "answer-consent", "reset", "recover"]) {
		assert.equal(__testing.parseReviewControllerParameters(validate("gentle_review", { operation, input })).input, input);
	}
	const collectBinding = ' { "name": "reviewer_result", "arguments": [] }\n';
	assert.equal(__testing.parseReviewCaptureParameters(validate("gentle_review_capture", { lineageId: "l", collectBinding })).collectBinding, collectBinding);
});

test("validation and facade keep arrays, primitives and null fail-closed", async () => {
	const operations = ["start", "assess", "answer-consent", "inspect", "reset", "recover"];
	for (const value of [[], 123, true, "123", "[]"]) {
		for (const operation of operations) {
			assert.throws(() => validate("gentle_review", { operation, input: value }), /Validation failed/);
		}
		assert.throws(() => validate("gentle_review_capture", { lineageId: "l", collectBinding: value }), /Validation failed/);
		assert.throws(() => validate("gentle_review_capture_group", { lineageId: "l", collectBindings: [binding, value] }), /Validation failed/);
	}
	let calls = 0;
	const native = new Proxy({}, { get() { return async () => { calls++; throw new Error("unexpected native execution"); }; } }) as NativeReviewCli;
	// SDK coercion admits the nullable shell, not native operation input.
	for (const value of [null, false, "null"]) {
		for (const operation of operations) {
			if (value === "null" && !coercesStringNull) {
				assert.throws(() => validate("gentle_review", { operation, input: value }), /Validation failed/);
			} else {
				const validated = validate("gentle_review", { operation, input: value });
				assert.equal(validated.input, null, "nullable shell preserves null instead of stripping it to omitted");
				await assert.rejects(__testing.executeReviewControllerOperation(validated, process.cwd(), native));
			}
		}
		assert.throws(() => validate("gentle_review_capture", { lineageId: "l", collectBinding: value }), /Validation failed/);
		assert.throws(() => validate("gentle_review_capture_group", { lineageId: "l", collectBindings: [binding, value] }), /Validation failed/);
	}
	for (const operation of operations) {
		await assert.rejects(__testing.executeReviewControllerOperation({ operation, input: "null" }, process.cwd(), native), /input must be a JSON object/);
	}
	assert.equal(calls, 0);
});

test("every controller operation serializes a schema-admitted object input like its string form (#3023)", () => {
	const input = { actor: "maintainer", reason: "operator_disposition", nested: { values: [1, "two", null] } };
	const operations = (tools.get("gentle_review").parameters.properties.operation.enum as string[]).filter((operation) => operation !== "select-intended-untracked");
	for (const operation of operations) {
		const args = validate("gentle_review", { operation, lineageId: "review-1", input });
		assert.deepEqual(args.input, input, `${operation}: the tool schema admits the object`);
		assert.equal(__testing.parseReviewControllerParameters(args).input, JSON.stringify(input), `${operation}: the facade must not reject what its schema admitted`);
	}
	for (const operation of ["inspect", "reset", "recover"]) {
		assert.equal(
			__testing.parseReviewControllerParameters({ operation, lineageId: "review-1", input: JSON.stringify(input) }).input,
			__testing.parseReviewControllerParameters({ operation, lineageId: "review-1", input }).input,
			`${operation}: object and serialized forms reach native validation as the same bytes`,
		);
	}
});

test("repair names the input it never reads instead of silently ignoring it (#3023)", async () => {
	let statusCalls = 0;
	const native = { targetStatus: async () => { statusCalls++; return { targetIdentity: "t1" }; } } as unknown as NativeReviewCli;
	for (const input of [{ repairAuthorization: "caller-supplied" }, JSON.stringify({ repairAuthorization: "caller-supplied" })]) {
		await assert.rejects(
			__testing.executeReviewControllerOperation(validate("gentle_review", { operation: "repair", lineageId: "review-1", input }), process.cwd(), native),
			/Review repair does not accept input; call it with only lineageId and optional workspaceRoot/,
		);
	}
	assert.equal(statusCalls, 0);
});

test("facade rejects non-JSON runtime objects without lossy serialization or native execution", async () => {
	const cyclic: any = {}; cyclic.self = cyclic;
	const accessor = Object.defineProperty({}, "mode", { enumerable: true, get() { throw new Error("getter must not execute"); } });
	const hidden = Object.defineProperty({}, "hidden", { value: 1 });
	const extended: any[] = [1]; Object.assign(extended, { extra: 1 });
	const invalid = [null, [], 1, true, undefined, new Date(), cyclic, accessor, hidden, new Proxy({}, {}), { x: new Proxy({}, {}) },
		{ x: undefined }, { x: NaN }, { x: Infinity }, { x: -0 }, { x: 1n }, { x() {} },
		{ [Symbol("x")]: 1 }, { x: new Array(2) }, { x: extended }, { toJSON() { return {}; } }];
	let calls = 0;
	const native = new Proxy({}, { get() { return async () => { calls++; }; } }) as NativeReviewCli;
	for (const input of invalid) {
		for (const operation of ["start", "assess"]) {
			await assert.rejects(__testing.executeReviewControllerOperation({ operation, input }, process.cwd(), native), /Review JSON argument/);
		}
		assert.throws(() => __testing.parseReviewCaptureParameters({ lineageId: "l", collectBinding: input }), /Review JSON argument/);
		assert.throws(() => __testing.parseReviewCaptureGroupParameters({ lineageId: "l", collectBindings: [binding, input] }), /Review JSON argument/);
	}
	assert.equal(calls, 0);
});

